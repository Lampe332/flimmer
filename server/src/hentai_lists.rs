//! The user's own marks on AniList titles in the Hentais area: watchlist, favourites and "seen". Only this device's
//! own UI reads them (behind the PIN), and only the opt-in part of `POST /api/sync` carries them. The normal sync,
//! lists, history, export and recommendations never see these tables.

use std::sync::Arc;

use axum::{
    Extension, Json, Router,
    extract::{Path, State},
    http::StatusCode,
    middleware::from_fn,
    routing::{get, put},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::{
    api::AppState,
    db::{Db, Table, db_err, now_ms},
    error::{ApiError, ApiResult},
    guard::{Who, pc_only},
    sync::{self, Applied, CardChange, Tombstone},
};

/// The area name in `GET /api/events`.
pub const AREA: &str = "hentais";
const TABLES: [&str; 3] = ["hentai_saved", "hentai_favorites", "hentai_seen"];
const SEEN: &str = TABLES[2];
const KIND: &str = "anime";
/// Rows per sync round; cards are larger than the normal ones.
pub const LIMIT: usize = 200;
const TEXT_MAX: usize = 650;
const CARD_MAX: usize = 32 * 1024;
/// Whether the Hentais area is on here. Off: this device neither sends nor takes these rows.
const ON: &str = "sync_hentai";

pub(crate) fn create(conn: &Connection) -> rusqlite::Result<()> {
    for t in TABLES {
        conn.execute_batch(&format!(
            "CREATE TABLE IF NOT EXISTS {t} (
                 type       TEXT    NOT NULL,
                 id         INTEGER NOT NULL,
                 data       TEXT    NOT NULL,
                 added_at   INTEGER NOT NULL,
                 updated_at INTEGER NOT NULL DEFAULT 0,
                 seq        INTEGER NOT NULL DEFAULT 0,
                 PRIMARY KEY (type, id)
             );
             CREATE INDEX IF NOT EXISTS {t}_seq ON {t} (seq);"
        ))?;
    }
    Ok(())
}

/// What a reset runs.
pub(crate) fn wipe_sql() -> String {
    let rows: String = TABLES.iter().map(|t| format!("DELETE FROM {t};")).collect();
    format!("{rows}DELETE FROM sync_tombstones WHERE kind GLOB 'hentai_*';")
}

pub fn on(db: &Db) -> bool {
    db.blob_get(Table::Settings, ON).ok().flatten().is_some_and(|v| v == "true")
}

pub fn switch(db: &Db, to: bool) -> ApiResult<()> {
    if on(db) != to {
        db.blob_put(Table::Settings, ON, if to { "true" } else { "false" })?;
        // Waiting devices look again.
        db.version.send_modify(|v| *v = v.wrapping_add(1));
    }
    Ok(())
}

fn seen(id: i64) -> Value {
    json!({ "id": id, "type": "ANIME", "isAdult": true })
}

/// The card as it may be stored, or `None` if it does not belong here.
fn clean(table: &str, id: i64, data: &Value) -> Option<Value> {
    let card = data.as_object()?;
    if id <= 0 || card.get("id")?.as_i64()? != id || !crate::hentai::adult(data) {
        return None;
    }
    if table == SEEN {
        return Some(seen(id));
    }
    if !card.get("title")?.is_object() {
        return None;
    }
    let mut out: Map<String, Value> = card
        .iter()
        .filter(|(k, _)| !matches!(k.as_str(), "addedAt" | "characters" | "staff" | "relations" | "airingSchedule"))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    if let Some(Value::String(text)) = out.get_mut("description")
        && let Some((end, _)) = text.char_indices().nth(TEXT_MAX)
    {
        text.truncate(end);
    }
    if out.get("siteUrl").is_some_and(|u| !u.as_str().is_some_and(|u| u.starts_with("https://anilist.co/"))) {
        out.remove("siteUrl");
    }
    let out = Value::Object(out);
    (out.to_string().len() <= CARD_MAX).then_some(out)
}

// ---------- sync ----------

/// These rows in one sync round.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Rows {
    pub saved: Vec<CardChange>,
    pub favorites: Vec<CardChange>,
    pub seen: Vec<CardChange>,
    pub tombstones: Vec<Tombstone>,
    /// The cursor for the next call.
    pub max_seq: i64,
    pub more: bool,
}

impl Rows {
    fn lists(&mut self) -> [&mut Vec<CardChange>; 3] {
        [&mut self.saved, &mut self.favorites, &mut self.seen]
    }

    pub fn len(&self) -> usize {
        self.saved.len() + self.favorites.len() + self.seen.len() + self.tombstones.len()
    }

    /// From one device's clock to the other's.
    pub fn shift(&mut self, ms: i64) {
        for c in self.lists().into_iter().flatten() {
            sync::shift_time(&mut c.added_at, ms);
            sync::shift_time(&mut c.updated_at, ms);
        }
        self.tombstones.iter_mut().for_each(|t| sync::shift_time(&mut t.deleted_at, ms));
    }
}

fn top(conn: &Connection) -> rusqlite::Result<i64> {
    let mut top = conn.query_row("SELECT COALESCE(MAX(seq), 0) FROM sync_tombstones WHERE kind GLOB 'hentai_*'", [], |r| r.get(0))?;
    for t in TABLES {
        top = conn.query_row(&format!("SELECT MAX(?1, COALESCE(MAX(seq), 0)) FROM {t}"), [top], |r| r.get(0))?;
    }
    Ok(top)
}

pub fn newest(db: &Db) -> ApiResult<i64> {
    top(&db.lock()).map_err(db_err)
}

pub fn count_since(db: &Db, since: i64) -> ApiResult<i64> {
    let sum: String = TABLES.iter().map(|t| format!("(SELECT COUNT(*) FROM {t} WHERE seq > ?1) + ")).collect();
    db.lock()
        .query_row(&format!("SELECT {sum}(SELECT COUNT(*) FROM sync_tombstones WHERE seq > ?1 AND kind GLOB 'hentai_*')"), [since], |r| r.get(0))
        .map_err(db_err)
}

/// Every change with `seq > since`, at most `limit` rows in all (oldest first).
pub fn changes_since(db: &Db, since: i64, limit: usize) -> ApiResult<Rows> {
    let take = limit as i64 + 1;
    let conn = db.lock();
    let read = || -> rusqlite::Result<Rows> {
        let mut out = Rows::default();
        for (t, list) in TABLES.into_iter().zip(out.lists()) {
            *list = sync::cards_since(&conn, t, since, take)?;
        }
        let mut stmt = conn.prepare(
            "SELECT kind, key, deleted_at, seq FROM sync_tombstones WHERE seq > ?1 AND kind GLOB 'hentai_*' ORDER BY seq LIMIT ?2",
        )?;
        out.tombstones = stmt
            .query_map(params![since, take], |r| Ok(Tombstone { kind: r.get(0)?, key: r.get(1)?, deleted_at: r.get(2)?, seq: r.get(3)? }))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(out)
    };
    let mut out = read().map_err(db_err)?;
    let mut seqs: Vec<i64> = out.lists().into_iter().flatten().map(|c| c.seq).collect();
    seqs.extend(out.tombstones.iter().map(|t| t.seq));
    seqs.sort_unstable();
    out.more = seqs.len() > limit;
    seqs.truncate(limit);
    let last = seqs.last().copied().unwrap_or(since);
    out.lists().into_iter().for_each(|l| l.retain(|c| c.seq <= last));
    out.tombstones.retain(|t| t.seq <= last);
    out.max_seq = last;
    Ok(out)
}

/// Merges another device's rows by the same rules as the normal lists; anything that does not belong here is skipped.
pub fn apply(db: &Db, rows: &Rows) -> ApiResult<Applied> {
    let mut conn = db.lock();
    let tx = conn.transaction().map_err(db_err)?;
    let mut done = Applied { before: top(&tx).map_err(db_err)?, ..Applied::default() };
    let mut run = || -> rusqlite::Result<()> {
        for t in &rows.tombstones {
            let Some(table) = TABLES.into_iter().find(|n| *n == t.kind) else { continue };
            let Some(id) = t.key.strip_prefix("anime:").and_then(|n| n.parse::<i64>().ok()).filter(|id| *id > 0) else { continue };
            let gone = tx.execute(&format!("DELETE FROM {table} WHERE type = ?1 AND id = ?2 AND updated_at <= ?3"), params![KIND, id, t.deleted_at])?;
            done.note(AREA, sync::merge_tombstone(&tx, t, gone)?);
        }
        for (table, cards) in TABLES.into_iter().zip([&rows.saved, &rows.favorites, &rows.seen]) {
            for c in cards.iter().filter(|c| c.kind == KIND) {
                let Some(data) = clean(table, c.id, &c.data) else { continue };
                done.note(AREA, sync::merge_card(&tx, table, &CardChange { data, ..c.clone() })?);
            }
        }
        Ok(())
    };
    run().map_err(db_err)?;
    done.after = top(&tx).map_err(db_err)?;
    tx.commit().map_err(db_err)?;
    drop(conn);
    if done.taken > 0 {
        db.version.send_modify(|v| *v = v.wrapping_add(1));
    }
    Ok(done)
}

// ---------- this device's own UI ----------

/// Goes inside the PIN gate (`hub_lock`).
pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/hentai/lists", get(read))
        .route("/api/hentai/lists/{list}/{id}", put(add).delete(remove))
        .layer(from_fn(crate::hentai::desktop))
        .with_state(state)
}

fn table(list: &str) -> ApiResult<&'static str> {
    TABLES.into_iter().find(|t| t.strip_prefix("hentai_") == Some(list)).ok_or_else(|| ApiError::not_found("no such list"))
}

/// `{ saved, favorites: [card + addedAt], seen: { id: time } }`, the latest first.
async fn read(State(st): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock();
    let mut all = Vec::new();
    for t in TABLES {
        let mut cards = sync::cards_since(&conn, t, -1, -1).map_err(db_err)?;
        cards.sort_by_key(|c| std::cmp::Reverse(c.added_at));
        all.push(cards);
    }
    let seen: Map<String, Value> = all[2].iter().map(|c| (c.id.to_string(), json!(c.added_at))).collect();
    let cards = |list: &[CardChange]| -> Vec<Value> {
        let one = |c: &CardChange| {
            let mut card = c.data.clone();
            card["addedAt"] = json!(c.added_at);
            card
        };
        list.iter().map(one).collect()
    };
    Ok(Json(json!({ "saved": cards(&all[0]), "favorites": cards(&all[1]), "seen": seen })))
}

#[derive(Deserialize)]
struct Put {
    /// The AniList card; not needed for `seen`.
    #[serde(default)]
    card: Value,
    #[serde(default)]
    added_at: Option<i64>,
    /// An entry from before these lists lived here: it keeps its old time and never beats a newer change.
    #[serde(default)]
    moved: bool,
}

fn store(db: &Db, table: &'static str, id: i64, data: Value, body: &Put) -> ApiResult<()> {
    let now = now_ms();
    let added = body.added_at.map(|at| at.clamp(1, now));
    db.write(|c| {
        if body.moved {
            let at = added.unwrap_or(1);
            let row = CardChange { kind: KIND.into(), id, data: data.clone(), added_at: at, updated_at: at, seq: 0 };
            return sync::merge_card(c, table, &row).map(|_| ());
        }
        c.execute(
            &format!(
                "INSERT INTO {table} (type, id, data, added_at) VALUES (?1, ?2, ?3, COALESCE(?4, ?5))
                 ON CONFLICT(type, id) DO UPDATE SET data = excluded.data, added_at = COALESCE(?4, added_at)"
            ),
            params![KIND, id, data.to_string(), added, now],
        )?;
        sync::stamp(c, table, "type = ?1 AND id = ?2", &[&KIND, &id], &sync::card_key(KIND, id))
    })
}

fn delete(db: &Db, table: &'static str, id: i64) -> ApiResult<()> {
    db.write(|c| {
        let at: Option<i64> =
            c.query_row(&format!("DELETE FROM {table} WHERE type = ?1 AND id = ?2 RETURNING updated_at"), params![KIND, id], |r| r.get(0)).optional()?;
        at.map_or(Ok(()), |at| sync::tombstone(c, table, &sync::card_key(KIND, id), now_ms().max(at)))
    })
}

async fn add(State(st): State<Arc<AppState>>, Path((list, id)): Path<(String, i64)>, Json(body): Json<Put>) -> ApiResult<StatusCode> {
    let table = table(&list)?;
    let card = if table == SEEN { seen(id) } else { body.card.clone() };
    let data = clean(table, id, &card).ok_or_else(|| ApiError::bad_request("this is not a title for this list"))?;
    store(&st.db, table, id, data, &body)?;
    // Another window on this PC shows it too.
    st.sync_client.live.changed(vec![AREA], None);
    Ok(StatusCode::NO_CONTENT)
}

async fn remove(State(st): State<Arc<AppState>>, Path((list, id)): Path<(String, i64)>) -> ApiResult<StatusCode> {
    delete(&st.db, table(&list)?, id)?;
    st.sync_client.live.changed(vec![AREA], None);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub(crate) struct Switch {
    on: bool,
}

/// `PUT /api/sync/hentais {on}`: the UI says whether the Hentais area is on here. Outside the PIN gate: it shows nothing.
pub(crate) async fn share(State(st): State<Arc<AppState>>, Extension(who): Extension<Who>, Json(body): Json<Switch>) -> ApiResult<StatusCode> {
    pc_only(&who)?;
    {
        let _one = st.sync_client.run.lock().await;
        switch(&st.db, body.on)?;
    }
    st.sync_client.wake();
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card(id: i64) -> Value {
        json!({ "id": id, "type": "ANIME", "isAdult": true, "title": { "romaji": format!("Erfunden {id}") } })
    }

    fn put(added_at: Option<i64>, moved: bool) -> Put {
        Put { card: Value::Null, added_at, moved }
    }

    #[test]
    fn only_small_adult_cards_get_in() {
        let mut c = card(7);
        c["description"] = json!("ä".repeat(900));
        c["characters"] = json!({ "nodes": [1] });
        c["siteUrl"] = json!("https://example.org/7");
        let out = clean(TABLES[0], 7, &c).unwrap();
        assert_eq!(out["description"].as_str().unwrap().chars().count(), TEXT_MAX);
        assert!(out.get("characters").is_none() && out.get("siteUrl").is_none());
        assert_eq!(clean(TABLES[0], 7, &out).unwrap(), out, "a second pass changes nothing");
        assert_eq!(clean(SEEN, 7, &seen(7)).unwrap(), seen(7));
        assert!(clean(TABLES[0], 8, &c).is_none() && clean(TABLES[0], -7, &card(-7)).is_none());
        c["isAdult"] = json!(false);
        assert!(clean(TABLES[0], 7, &c).is_none());
        let mut barred = card(9);
        barred["tags"] = json!([{ "name": "Kids" }]);
        assert!(clean(TABLES[0], 9, &barred).is_none(), "the same filter as the catalogue");
        let mut big = card(9);
        big["synonyms"] = json!("x".repeat(CARD_MAX));
        assert!(clean(TABLES[0], 9, &big).is_none());
    }

    #[test]
    fn apart_from_the_normal_sync_and_moved_rows_lose() {
        let db = Db::open(std::path::Path::new(":memory:")).unwrap();
        let t = TABLES[0];
        store(&db, t, 1, card(1), &put(Some(50), true)).unwrap();
        delete(&db, t, 1).unwrap();
        store(&db, t, 1, card(1), &put(Some(50), true)).unwrap();
        store(&db, t, 2, card(2), &put(Some(60), false)).unwrap();
        let out = changes_since(&db, 0, LIMIT).unwrap();
        assert_eq!((out.saved.len(), out.saved[0].id, out.saved[0].added_at, out.tombstones.len()), (1, 2, 60, 1), "deleted stays deleted");
        assert_eq!(count_since(&db, 0).unwrap(), 2);

        assert!(db.changes_since(0, 100).unwrap().is_empty());
        assert_eq!((db.newest().unwrap(), db.count_since(0, true).unwrap().0), (0, 0));
        let sent = sync::Changes { tombstones: vec![Tombstone { kind: t.into(), key: "anime:2".into(), deleted_at: i64::MAX, seq: 1 }], ..Default::default() };
        assert_eq!(db.apply(&sent).unwrap(), 0);

        let page = changes_since(&db, 0, 1).unwrap();
        assert!(page.more && page.len() == 1);
        assert_eq!(changes_since(&db, page.max_seq, 1).unwrap().len(), 1);
        db.lock().execute_batch(&wipe_sql()).unwrap();
        assert_eq!(newest(&db).unwrap(), 0);
    }
}

//! Sync bookkeeping for watchlist, likes, progress, history and the extension lists. Every local write gets a change
//! number (`seq`, one counter for all four tables) and `updated_at`; deletions leave tombstones.
//! [`Db::changes_since`] hands changes out, [`Db::apply`] merges another device's changes:
//! the newer `updated_at` wins, a tie keeps the local row (so nothing bounces back and forth).

use std::{path::Path, sync::Arc};

use axum::{
    Extension, Json, Router,
    extract::{DefaultBodyLimit, State},
    http::StatusCode,
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{
    api::AppState,
    db::{Db, db_err},
    error::{ApiError, ApiResult},
    guard::{Access, Who, clean_name},
    model::MediaType,
};

/// Rows the PC hands out per `POST /api/sync` round; the client asks again while `more` is set.
pub const SYNC_LIMIT: usize = 2000;
/// Rows a client may send in one round (it should send at most [`SYNC_LIMIT`]).
const SYNC_IN_MAX: usize = 5000;
/// A round of 2000 rows with their card data is more than the API's usual 1 MiB.
pub(crate) const SYNC_BODY_MAX: usize = 16 * 1024 * 1024;

pub const WATCHLIST: &str = "watchlist";
pub const LIKES: &str = "likes";
pub const DISMISSED: &str = "dismissed";
/// Card tables in sync order.
const CARD_TABLES: [&str; 3] = [WATCHLIST, LIKES, DISMISSED];
pub const PROGRESS: &str = "progress";
pub const HISTORY: &str = "history";
/// "Verlauf leeren": one tombstone with key `*` drops every history row with `updated_at <= deleted_at`.
pub const HISTORY_ALL: &str = "history_all";
/// Marketplace links: one row, key `links`, data = the ordered list.
pub const EXT_MARKETPLACES: &str = "ext_marketplaces";
/// Installed extensions (id, version, on/off); deletions leave tombstones keyed by id.
pub const EXT_INSTALLED: &str = "ext_installed";
/// Every table with a `seq` column.
const SEQ_TABLES: [&str; 7] = [WATCHLIST, LIKES, DISMISSED, PROGRESS, HISTORY, EXT_MARKETPLACES, EXT_INSTALLED];

/// A watchlist, likes or dismissed row.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CardChange {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: i64,
    pub data: Value,
    pub added_at: i64,
    pub updated_at: i64,
    pub seq: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProgressChange {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: i64,
    pub season: i64,
    pub episode: i64,
    pub position: f64,
    pub duration: f64,
    pub finished: bool,
    pub hidden: bool,
    pub data: Value,
    pub updated_at: i64,
    pub seq: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HistoryChange {
    pub uid: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub id: i64,
    pub season: i64,
    pub episode: i64,
    pub position: f64,
    pub duration: f64,
    pub finished: bool,
    pub data: Value,
    pub watched_at: i64,
    pub updated_at: i64,
    pub seq: i64,
}

/// The marketplace links row.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExtLinksChange {
    pub key: String,
    pub data: Value,
    pub updated_at: i64,
    pub seq: i64,
}

/// One installed extension as every device should have it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExtInstalledChange {
    pub id: String,
    pub version: String,
    pub enabled: bool,
    pub source: String,
    pub updated_at: i64,
    pub seq: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Tombstone {
    pub kind: String,
    pub key: String,
    pub deleted_at: i64,
    pub seq: i64,
}

/// Changes after a cursor, oldest `seq` first. `max_seq` is the cursor for the next call;
/// `more` says the limit cut the list short.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Changes {
    pub watchlist: Vec<CardChange>,
    pub likes: Vec<CardChange>,
    pub dismissed: Vec<CardChange>,
    pub progress: Vec<ProgressChange>,
    pub history: Vec<HistoryChange>,
    /// Older devices skip these two fields (unknown fields are ignored).
    pub ext_marketplaces: Vec<ExtLinksChange>,
    pub ext_installed: Vec<ExtInstalledChange>,
    pub tombstones: Vec<Tombstone>,
    pub max_seq: i64,
    pub more: bool,
}

impl Changes {
    pub fn len(&self) -> usize {
        self.watchlist.len() + self.likes.len() + self.dismissed.len() + self.progress.len() + self.history.len()
            + self.ext_marketplaces.len()
            + self.ext_installed.len()
            + self.tombstones.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

pub fn card_key(kind: &str, id: i64) -> String {
    format!("{kind}:{id}")
}

pub fn progress_key(kind: &str, id: i64, season: i64, episode: i64) -> String {
    format!("{kind}:{id}:{season}:{episode}")
}

// ---------- schema ----------

fn has_table(conn: &Connection, table: &str) -> rusqlite::Result<bool> {
    conn.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1", [table], |r| r.get::<_, i64>(0))
        .map(|n| n > 0)
}

fn has_column(conn: &Connection, table: &str, column: &str) -> rusqlite::Result<bool> {
    conn.query_row("SELECT COUNT(*) FROM pragma_table_info(?1) WHERE name = ?2", [table, column], |r| r.get::<_, i64>(0))
        .map(|n| n > 0)
}

/// Before the first sync migration of an existing database: a copy `<db>.vor-sync` next to it (once).
/// Runs before the tables are created, so a fresh install gets no copy.
pub(crate) fn backup_before_migration(conn: &Connection, path: &Path) -> rusqlite::Result<()> {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else { return Ok(()) };
    if name == ":memory:" || !has_table(conn, "watchlist")? || has_column(conn, "watchlist", "seq")? {
        return Ok(());
    }
    let backup = path.with_file_name(format!("{name}.vor-sync"));
    if backup.exists() {
        return Ok(());
    }
    conn.execute("VACUUM INTO ?1", [backup.to_string_lossy().as_ref()])?;
    Ok(())
}

/// Adds the sync columns and tables where missing and numbers rows that have no `seq` yet. Idempotent.
pub(crate) fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS sync_state (
             id         INTEGER PRIMARY KEY CHECK (id = 1),
             install_id TEXT    NOT NULL,
             next_seq   INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS sync_tombstones (
             kind       TEXT    NOT NULL,
             key        TEXT    NOT NULL,
             deleted_at INTEGER NOT NULL,
             seq        INTEGER NOT NULL,
             PRIMARY KEY (kind, key)
         );
         CREATE INDEX IF NOT EXISTS sync_tombstones_seq ON sync_tombstones (seq);",
    )?;
    tx.execute(
        "INSERT OR IGNORE INTO sync_state (id, install_id, next_seq) VALUES (1, ?1, 1)",
        [format!("{:016x}", rand::random::<u64>())],
    )?;
    for table in CARD_TABLES {
        if !has_column(&tx, table, "updated_at")? {
            tx.execute_batch(&format!(
                "ALTER TABLE {table} ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
                 UPDATE {table} SET updated_at = added_at;"
            ))?;
        }
    }
    if !has_column(&tx, HISTORY, "uid")? {
        tx.execute_batch("ALTER TABLE history ADD COLUMN uid TEXT;")?;
    }
    if !has_column(&tx, HISTORY, "updated_at")? {
        tx.execute_batch(
            "ALTER TABLE history ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
             UPDATE history SET updated_at = watched_at;",
        )?;
    }
    tx.execute_batch(
        "UPDATE history SET uid = (SELECT install_id FROM sync_state WHERE id = 1) || '-' || entry WHERE uid IS NULL;
         CREATE UNIQUE INDEX IF NOT EXISTS history_uid ON history (uid);",
    )?;
    for table in SEQ_TABLES {
        if !has_column(&tx, table, "seq")? {
            tx.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN seq INTEGER NOT NULL DEFAULT 0;"))?;
        }
        tx.execute_batch(&format!("CREATE INDEX IF NOT EXISTS {table}_seq ON {table} (seq);"))?;
        // existing rows: distinct numbers from the shared counter (rowid is unique per table)
        let top: Option<i64> = tx.query_row(&format!("SELECT MAX(rowid) FROM {table} WHERE seq = 0"), [], |r| r.get(0))?;
        if let Some(top) = top {
            let base: i64 = tx.query_row("SELECT next_seq FROM sync_state WHERE id = 1", [], |r| r.get(0))?;
            tx.execute(&format!("UPDATE {table} SET seq = ?1 + rowid WHERE seq = 0"), [base])?;
            tx.execute("UPDATE sync_state SET next_seq = ?1 WHERE id = 1", [base + top + 1])?;
        }
    }
    tx.commit()
}

// ---------- bookkeeping for local writes ----------

/// Takes the next change number.
pub(crate) fn next_seq(conn: &Connection) -> rusqlite::Result<i64> {
    conn.query_row("UPDATE sync_state SET next_seq = next_seq + 1 WHERE id = 1 RETURNING next_seq - 1", [], |r| r.get(0))
}

pub(crate) fn install_id(conn: &Connection) -> rusqlite::Result<String> {
    conn.query_row("SELECT install_id FROM sync_state WHERE id = 1", [], |r| r.get(0))
}

/// Records a deletion with a new change number; an older tombstone never replaces a newer one's time.
pub(crate) fn tombstone(conn: &Connection, kind: &str, key: &str, deleted_at: i64) -> rusqlite::Result<()> {
    let seq = next_seq(conn)?;
    conn.execute(
        "INSERT INTO sync_tombstones (kind, key, deleted_at, seq) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(kind, key) DO UPDATE SET deleted_at = MAX(deleted_at, excluded.deleted_at), seq = excluded.seq",
        params![kind, key, deleted_at, seq],
    )?;
    Ok(())
}

/// A tombstone at least as new as `updated_at` blocks a row that is missing locally.
fn blocked(conn: &Connection, kind: &str, key: &str, updated_at: i64) -> rusqlite::Result<bool> {
    let hit = conn
        .query_row(
            "SELECT 1 FROM sync_tombstones WHERE kind = ?1 AND key = ?2 AND deleted_at >= ?3",
            params![kind, key, updated_at],
            |_| Ok(()),
        )
        .optional()?;
    if hit.is_some() {
        return Ok(true);
    }
    if kind == HISTORY {
        return blocked(conn, HISTORY_ALL, "*", updated_at);
    }
    Ok(false)
}

fn json(text: String) -> Value {
    serde_json::from_str(&text).unwrap_or(Value::Null)
}

fn valid(kind: &str, data: &Value) -> bool {
    MediaType::parse(kind).is_some() && !data.is_null()
}

fn split_key(key: &str, parts: usize) -> Option<(String, Vec<i64>)> {
    let mut it = key.split(':');
    let kind = it.next()?.to_string();
    MediaType::parse(&kind)?;
    let nums = it.map(|p| p.parse().ok()).collect::<Option<Vec<i64>>>()?;
    (nums.len() == parts).then_some((kind, nums))
}

// ---------- changes out ----------

enum Row {
    Card(&'static str, CardChange),
    Progress(ProgressChange),
    History(HistoryChange),
    Links(ExtLinksChange),
    Ext(ExtInstalledChange),
    Tomb(Tombstone),
}

impl Db {
    pub fn install_id(&self) -> ApiResult<String> {
        install_id(&self.lock()).map_err(db_err)
    }

    /// Every change with `seq > since`, at most `limit` rows in all (oldest first).
    pub fn changes_since(&self, since: i64, limit: usize) -> ApiResult<Changes> {
        let limit = limit.max(1);
        let take = limit as i64 + 1;
        let conn = self.lock();
        let mut rows: Vec<(i64, Row)> = Vec::new();
        let read = || -> rusqlite::Result<Vec<(i64, Row)>> {
            let mut out = Vec::new();
            for table in CARD_TABLES {
                let mut stmt = conn.prepare(&format!(
                    "SELECT type, id, data, added_at, updated_at, seq FROM {table} WHERE seq > ?1 ORDER BY seq LIMIT ?2"
                ))?;
                let found = stmt.query_map(params![since, take], |r| {
                    Ok(CardChange {
                        kind: r.get(0)?,
                        id: r.get(1)?,
                        data: json(r.get(2)?),
                        added_at: r.get(3)?,
                        updated_at: r.get(4)?,
                        seq: r.get(5)?,
                    })
                })?;
                for c in found {
                    let c = c?;
                    out.push((c.seq, Row::Card(table, c)));
                }
            }
            let mut stmt = conn.prepare(
                "SELECT type, id, season, episode, position, duration, finished, hidden, data, updated_at, seq
                 FROM progress WHERE seq > ?1 ORDER BY seq LIMIT ?2",
            )?;
            let found = stmt.query_map(params![since, take], |r| {
                Ok(ProgressChange {
                    kind: r.get(0)?,
                    id: r.get(1)?,
                    season: r.get(2)?,
                    episode: r.get(3)?,
                    position: r.get(4)?,
                    duration: r.get(5)?,
                    finished: r.get(6)?,
                    hidden: r.get(7)?,
                    data: json(r.get(8)?),
                    updated_at: r.get(9)?,
                    seq: r.get(10)?,
                })
            })?;
            for p in found {
                let p = p?;
                out.push((p.seq, Row::Progress(p)));
            }
            let mut stmt = conn.prepare(
                "SELECT uid, type, id, season, episode, position, duration, finished, data, watched_at, updated_at, seq
                 FROM history WHERE seq > ?1 ORDER BY seq LIMIT ?2",
            )?;
            let found = stmt.query_map(params![since, take], |r| {
                Ok(HistoryChange {
                    uid: r.get(0)?,
                    kind: r.get(1)?,
                    id: r.get(2)?,
                    season: r.get(3)?,
                    episode: r.get(4)?,
                    position: r.get(5)?,
                    duration: r.get(6)?,
                    finished: r.get(7)?,
                    data: json(r.get(8)?),
                    watched_at: r.get(9)?,
                    updated_at: r.get(10)?,
                    seq: r.get(11)?,
                })
            })?;
            for h in found {
                let h = h?;
                out.push((h.seq, Row::History(h)));
            }
            let mut stmt = conn.prepare("SELECT key, data, updated_at, seq FROM ext_marketplaces WHERE seq > ?1 ORDER BY seq LIMIT ?2")?;
            let found = stmt.query_map(params![since, take], |r| {
                Ok(ExtLinksChange { key: r.get(0)?, data: json(r.get(1)?), updated_at: r.get(2)?, seq: r.get(3)? })
            })?;
            for l in found {
                let l = l?;
                out.push((l.seq, Row::Links(l)));
            }
            let mut stmt =
                conn.prepare("SELECT id, version, enabled, source, updated_at, seq FROM ext_installed WHERE seq > ?1 ORDER BY seq LIMIT ?2")?;
            let found = stmt.query_map(params![since, take], |r| {
                Ok(ExtInstalledChange {
                    id: r.get(0)?,
                    version: r.get(1)?,
                    enabled: r.get(2)?,
                    source: r.get(3)?,
                    updated_at: r.get(4)?,
                    seq: r.get(5)?,
                })
            })?;
            for e in found {
                let e = e?;
                out.push((e.seq, Row::Ext(e)));
            }
            let mut stmt =
                conn.prepare("SELECT kind, key, deleted_at, seq FROM sync_tombstones WHERE seq > ?1 ORDER BY seq LIMIT ?2")?;
            let found = stmt.query_map(params![since, take], |r| {
                Ok(Tombstone { kind: r.get(0)?, key: r.get(1)?, deleted_at: r.get(2)?, seq: r.get(3)? })
            })?;
            for t in found {
                let t = t?;
                out.push((t.seq, Row::Tomb(t)));
            }
            Ok(out)
        };
        rows.extend(read().map_err(db_err)?);
        drop(conn);

        rows.sort_by_key(|(seq, _)| *seq);
        let more = rows.len() > limit;
        rows.truncate(limit);
        let mut out = Changes { max_seq: rows.last().map_or(since, |(seq, _)| *seq), more, ..Changes::default() };
        for (_, row) in rows {
            match row {
                Row::Card(LIKES, c) => out.likes.push(c),
                Row::Card(DISMISSED, c) => out.dismissed.push(c),
                Row::Card(_, c) => out.watchlist.push(c),
                Row::Progress(p) => out.progress.push(p),
                Row::History(h) => out.history.push(h),
                Row::Links(l) => out.ext_marketplaces.push(l),
                Row::Ext(e) => out.ext_installed.push(e),
                Row::Tomb(t) => out.tombstones.push(t),
            }
        }
        Ok(out)
    }

    /// Merges another device's changes; returns how many were taken over. Taken rows get a new local
    /// `seq` (so a hub passes them on) but keep their `updated_at`.
    pub fn apply(&self, changes: &Changes) -> ApiResult<usize> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(db_err)?;
        let mut taken = 0;
        let mut run = || -> rusqlite::Result<()> {
            for t in &changes.tombstones {
                taken += usize::from(apply_tombstone(&tx, t)?);
            }
            for (table, cards) in [(WATCHLIST, &changes.watchlist), (LIKES, &changes.likes), (DISMISSED, &changes.dismissed)] {
                for c in cards {
                    taken += usize::from(apply_card(&tx, table, c)?);
                }
            }
            for p in &changes.progress {
                taken += usize::from(apply_progress(&tx, p)?);
            }
            for h in &changes.history {
                taken += usize::from(apply_history(&tx, h)?);
            }
            for l in &changes.ext_marketplaces {
                taken += usize::from(apply_links(&tx, l)?);
            }
            for e in &changes.ext_installed {
                taken += usize::from(apply_ext(&tx, e)?);
            }
            Ok(())
        };
        run().map_err(db_err)?;
        tx.commit().map_err(db_err)?;
        Ok(taken)
    }
}

// ---------- the PC as hub ----------

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/sync", post(sync).layer(DefaultBodyLimit::max(SYNC_BODY_MAX)))
        .route("/api/sync/ping", get(ping))
        .with_state(state)
}

/// Only a paired device syncs with the PC; the PC itself has nothing to sync with itself.
fn device_only(who: &Who) -> ApiResult<&str> {
    match &who.access {
        Some(Access::Device(id)) => Ok(id),
        _ => Err(ApiError::coded(StatusCode::FORBIDDEN, "device_only", "only a paired device can sync with this PC")),
    }
}

/// What the PC calls itself in the app: the computer's name.
pub(crate) fn hub_name() -> String {
    ["COMPUTERNAME", "HOSTNAME"].iter().find_map(|k| std::env::var(k).ok().as_deref().and_then(clean_name)).unwrap_or_else(|| "Flimmer".to_owned())
}

#[derive(Deserialize)]
struct SyncBody {
    install_id: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    since: i64,
    #[serde(default)]
    changes: Changes,
}

/// `POST /api/sync {install_id, name?, since, changes}` (paired devices only): takes the device's changes,
/// then answers with the PC's changes after `since`: `{hub, changes, cursor, more}`.
async fn sync(State(st): State<Arc<AppState>>, Extension(who): Extension<Who>, Json(body): Json<SyncBody>) -> ApiResult<Json<Value>> {
    let id = device_only(&who)?;
    let hub = st.db.install_id()?;
    let install = body.install_id.trim();
    if install.is_empty() || install.len() > 64 || !install.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err(ApiError::bad_request("'install_id' must be 1 to 64 letters, digits or '-'"));
    }
    if install == hub {
        return Err(ApiError::bad_request("this is the PC's own install id"));
    }
    if body.changes.len() > SYNC_IN_MAX {
        return Err(ApiError::bad_request(format!("at most {SYNC_IN_MAX} changes per round")));
    }
    st.db.apply(&body.changes)?;
    // Fetch extensions the synced list asks for, in the background (cheap no-op when all is in step).
    crate::extensions::reconcile_soon(st.clone());
    let out = st.db.changes_since(body.since.max(0), SYNC_LIMIT)?;
    st.guard.note_sync(&st.db, id, body.name.as_deref(), install);
    let (cursor, more) = (out.max_seq, out.more);
    Ok(Json(json!({ "hub": hub, "changes": out, "cursor": cursor, "more": more })))
}

/// `GET /api/sync/ping` (paired devices only): the app checks its key and shows the PC's name.
async fn ping(State(st): State<Arc<AppState>>, Extension(who): Extension<Who>) -> ApiResult<Json<Value>> {
    let id = device_only(&who)?;
    Ok(Json(json!({ "ok": true, "name": hub_name(), "hub": st.db.install_id()?, "device": st.guard.device_label(id) })))
}

// ---------- changes in ----------

fn apply_tombstone(conn: &Connection, t: &Tombstone) -> rusqlite::Result<bool> {
    let removed = match t.kind.as_str() {
        WATCHLIST | LIKES | DISMISSED => match split_key(&t.key, 1) {
            Some((kind, n)) => conn.execute(
                &format!("DELETE FROM {} WHERE type = ?1 AND id = ?2 AND updated_at <= ?3", t.kind),
                params![kind, n[0], t.deleted_at],
            )?,
            None => return Ok(false),
        },
        PROGRESS => match split_key(&t.key, 3) {
            Some((kind, n)) => conn.execute(
                "DELETE FROM progress WHERE type = ?1 AND id = ?2 AND season = ?3 AND episode = ?4 AND updated_at <= ?5",
                params![kind, n[0], n[1], n[2], t.deleted_at],
            )?,
            None => return Ok(false),
        },
        HISTORY => conn.execute("DELETE FROM history WHERE uid = ?1 AND updated_at <= ?2", params![t.key, t.deleted_at])?,
        EXT_INSTALLED if crate::extensions::valid_id(&t.key) => {
            conn.execute("DELETE FROM ext_installed WHERE id = ?1 AND updated_at <= ?2", params![t.key, t.deleted_at])?
        }
        HISTORY_ALL if t.key == "*" => conn.execute("DELETE FROM history WHERE updated_at <= ?1", [t.deleted_at])?,
        _ => return Ok(false),
    };
    let local: Option<i64> = conn
        .query_row("SELECT deleted_at FROM sync_tombstones WHERE kind = ?1 AND key = ?2", params![t.kind, t.key], |r| r.get(0))
        .optional()?;
    let newer = local.is_none_or(|at| t.deleted_at > at);
    if newer {
        tombstone(conn, &t.kind, &t.key, t.deleted_at)?;
    }
    Ok(newer || removed > 0)
}

/// `Some(true)`: the incoming row wins; `Some(false)`: the local one wins; `None`: no local row.
/// The newer `updated_at` wins. On a tie (two devices changed it in the same second) the larger content
/// fingerprint wins on every side, so both ends settle on the same row; equal content keeps the local row.
fn incoming_newer(local: Option<(i64, String)>, incoming: i64, fingerprint: &str) -> Option<bool> {
    local.map(|(at, mine)| incoming > at || (incoming == at && fingerprint > mine.as_str()))
}

/// The row's content as one comparable text; `data` is re-encoded so both sides spell it the same way.
fn fingerprint(fields: &str, data: &str) -> String {
    let data = serde_json::from_str::<Value>(data).map(|v| v.to_string()).unwrap_or_else(|_| data.to_owned());
    format!("{fields}|{data}")
}

fn progress_fields(position: f64, duration: f64, finished: bool, hidden: bool) -> String {
    format!("{}|{}|{position}|{duration}", u8::from(finished), u8::from(hidden))
}

fn history_fields(position: f64, duration: f64, finished: bool, watched_at: i64) -> String {
    format!("{}|{watched_at}|{position}|{duration}", u8::from(finished))
}

fn apply_card(conn: &Connection, table: &str, c: &CardChange) -> rusqlite::Result<bool> {
    if !valid(&c.kind, &c.data) {
        return Ok(false);
    }
    let local: Option<(i64, String)> = conn
        .query_row(&format!("SELECT updated_at, added_at, data FROM {table} WHERE type = ?1 AND id = ?2"), params![c.kind, c.id], |r| {
            Ok((r.get(0)?, fingerprint(&r.get::<_, i64>(1)?.to_string(), &r.get::<_, String>(2)?)))
        })
        .optional()?;
    let take = match incoming_newer(local, c.updated_at, &fingerprint(&c.added_at.to_string(), &c.data.to_string())) {
        Some(newer) => newer,
        None => !blocked(conn, table, &card_key(&c.kind, c.id), c.updated_at)?,
    };
    if !take {
        return Ok(false);
    }
    let seq = next_seq(conn)?;
    conn.execute(
        &format!(
            "INSERT INTO {table} (type, id, data, added_at, updated_at, seq) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(type, id) DO UPDATE SET data = excluded.data, added_at = excluded.added_at,
                 updated_at = excluded.updated_at, seq = excluded.seq"
        ),
        params![c.kind, c.id, c.data.to_string(), c.added_at, c.updated_at, seq],
    )?;
    Ok(true)
}

fn apply_progress(conn: &Connection, p: &ProgressChange) -> rusqlite::Result<bool> {
    if !valid(&p.kind, &p.data) {
        return Ok(false);
    }
    let local: Option<(i64, String)> = conn
        .query_row(
            "SELECT updated_at, position, duration, finished, hidden, data FROM progress WHERE type = ?1 AND id = ?2 AND season = ?3 AND episode = ?4",
            params![p.kind, p.id, p.season, p.episode],
            |r| Ok((r.get(0)?, fingerprint(&progress_fields(r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?), &r.get::<_, String>(5)?))),
        )
        .optional()?;
    let mine = fingerprint(&progress_fields(p.position, p.duration, p.finished, p.hidden), &p.data.to_string());
    let take = match incoming_newer(local, p.updated_at, &mine) {
        Some(newer) => newer,
        None => !blocked(conn, PROGRESS, &progress_key(&p.kind, p.id, p.season, p.episode), p.updated_at)?,
    };
    if !take {
        return Ok(false);
    }
    let seq = next_seq(conn)?;
    conn.execute(
        "INSERT INTO progress (type, id, season, episode, position, duration, finished, hidden, data, updated_at, seq)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(type, id, season, episode) DO UPDATE SET
             position = excluded.position, duration = excluded.duration, finished = excluded.finished,
             hidden = excluded.hidden, data = excluded.data, updated_at = excluded.updated_at, seq = excluded.seq",
        params![
            p.kind,
            p.id,
            p.season,
            p.episode,
            p.position,
            p.duration,
            p.finished,
            p.hidden,
            p.data.to_string(),
            p.updated_at,
            seq
        ],
    )?;
    Ok(true)
}

fn apply_history(conn: &Connection, h: &HistoryChange) -> rusqlite::Result<bool> {
    if !valid(&h.kind, &h.data) || h.uid.is_empty() {
        return Ok(false);
    }
    let local: Option<(i64, String)> = conn
        .query_row("SELECT updated_at, position, duration, finished, watched_at, data FROM history WHERE uid = ?1", [&h.uid], |r| {
            Ok((r.get(0)?, fingerprint(&history_fields(r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?), &r.get::<_, String>(5)?)))
        })
        .optional()?;
    let mine = fingerprint(&history_fields(h.position, h.duration, h.finished, h.watched_at), &h.data.to_string());
    let take = match incoming_newer(local.clone(), h.updated_at, &mine) {
        Some(newer) => newer,
        None => !blocked(conn, HISTORY, &h.uid, h.updated_at)?,
    };
    if !take {
        return Ok(false);
    }
    let seq = next_seq(conn)?;
    let data = h.data.to_string();
    let args = params![
        h.uid,
        h.kind,
        h.id,
        h.season,
        h.episode,
        h.position,
        h.duration,
        h.finished,
        data,
        h.watched_at,
        h.updated_at,
        seq
    ];
    if local.is_some() {
        conn.execute(
            "UPDATE history SET type = ?2, id = ?3, season = ?4, episode = ?5, position = ?6, duration = ?7, finished = ?8,
                 data = ?9, watched_at = ?10, updated_at = ?11, seq = ?12
             WHERE uid = ?1",
            args,
        )?;
    } else {
        conn.execute(
            "INSERT INTO history (uid, type, id, season, episode, position, duration, finished, data, watched_at, updated_at, seq)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            args,
        )?;
    }
    Ok(true)
}

/// Takes the links list only when it is already clean (a valid, deduplicated list of links).
fn apply_links(conn: &Connection, l: &ExtLinksChange) -> rusqlite::Result<bool> {
    let Ok(links) = serde_json::from_value::<Vec<String>>(l.data.clone()) else { return Ok(false) };
    if l.key != "links" || crate::extensions::clean_links(&links).ok().as_ref() != Some(&links) {
        return Ok(false);
    }
    let local: Option<(i64, String)> = conn
        .query_row("SELECT updated_at, data FROM ext_marketplaces WHERE key = ?1", [&l.key], |r| {
            Ok((r.get(0)?, fingerprint("", &r.get::<_, String>(1)?)))
        })
        .optional()?;
    if !incoming_newer(local, l.updated_at, &fingerprint("", &l.data.to_string())).unwrap_or(true) {
        return Ok(false);
    }
    let seq = next_seq(conn)?;
    conn.execute(
        "INSERT INTO ext_marketplaces (key, data, updated_at, seq) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(key) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at, seq = excluded.seq",
        params![l.key, l.data.to_string(), l.updated_at, seq],
    )?;
    Ok(true)
}

fn ext_fields(version: &str, enabled: bool, source: &str) -> String {
    format!("{version}|{}|{source}", u8::from(enabled))
}

/// The newer row wins like a like; fetching the files is `extensions::reconcile`'s job.
fn apply_ext(conn: &Connection, e: &ExtInstalledChange) -> rusqlite::Result<bool> {
    if !crate::extensions::valid_id(&e.id) || crate::extensions::parse_version(&e.version).is_none() {
        return Ok(false);
    }
    let local: Option<(i64, String)> = conn
        .query_row("SELECT updated_at, version, enabled, source FROM ext_installed WHERE id = ?1", [&e.id], |r| {
            Ok((r.get(0)?, ext_fields(&r.get::<_, String>(1)?, r.get(2)?, &r.get::<_, String>(3)?)))
        })
        .optional()?;
    let take = match incoming_newer(local, e.updated_at, &ext_fields(&e.version, e.enabled, &e.source)) {
        Some(newer) => newer,
        None => !blocked(conn, EXT_INSTALLED, &e.id, e.updated_at)?,
    };
    if !take {
        return Ok(false);
    }
    let seq = next_seq(conn)?;
    conn.execute(
        "INSERT INTO ext_installed (id, version, enabled, source, updated_at, seq) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(id) DO UPDATE SET version = excluded.version, enabled = excluded.enabled, source = excluded.source,
             updated_at = excluded.updated_at, seq = excluded.seq",
        params![e.id, e.version, e.enabled, e.source, e.updated_at, seq],
    )?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        db::{Cards, Key},
        model::{Item, WatchMeta},
    };

    fn mem() -> Db {
        Db::open(Path::new(":memory:")).unwrap()
    }

    fn item(id: u64) -> Item {
        Item {
            id,
            kind: MediaType::Movie,
            title: format!("Film {id}"),
            year: Some(2020),
            poster: None,
            backdrop: None,
            rating: None,
            overview: String::new(),
        }
    }

    fn meta(id: u64) -> WatchMeta {
        WatchMeta { item: item(id), episode_name: None, still: None, manual: false, prior: None }
    }

    fn key(id: u64) -> Key {
        Key { kind: MediaType::Movie, id, season: 0, episode: 0 }
    }

    /// Everything `from` has after `since` goes into `to`; returns the new cursor.
    fn push(from: &Db, to: &Db, since: i64) -> i64 {
        let ch = from.changes_since(since, 1000).unwrap();
        assert!(!ch.more);
        to.apply(&ch).unwrap();
        ch.max_seq
    }

    fn pause() {
        std::thread::sleep(std::time::Duration::from_millis(3));
    }

    #[test]
    fn same_second_changes_settle_on_one_row() {
        let (a, b) = (mem(), mem());
        a.progress_put(&key(7), 300.0, 5000.0, false, &meta(7)).unwrap();
        b.progress_put(&key(7), 400.0, 5000.0, false, &meta(7)).unwrap();
        for db in [&a, &b] {
            db.lock().execute("UPDATE progress SET updated_at = 1700000000", []).unwrap();
        }
        let (mut ca, mut cb) = (0, 0);
        for _ in 0..3 {
            ca = push(&a, &b, ca);
            cb = push(&b, &a, cb);
        }
        let pos = |db: &Db| db.progress_all().unwrap()[0].position;
        assert_eq!(pos(&a), pos(&b));
        // Settled: another exchange changes nothing on either side.
        assert_eq!(b.apply(&a.changes_since(0, 1000).unwrap()).unwrap(), 0);
        assert_eq!(a.apply(&b.changes_since(0, 1000).unwrap()).unwrap(), 0);
    }

    #[test]
    fn migration_keeps_old_rows_and_backs_up() {
        let dir = std::env::temp_dir().join(format!("flimmer-sync-{:016x}", rand::random::<u64>()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("flimmer.db");
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(
                "CREATE TABLE watchlist (type TEXT NOT NULL, id INTEGER NOT NULL, data TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (type, id));
                 CREATE TABLE likes (type TEXT NOT NULL, id INTEGER NOT NULL, data TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (type, id));
                 CREATE TABLE progress (type TEXT NOT NULL, id INTEGER NOT NULL, season INTEGER NOT NULL, episode INTEGER NOT NULL,
                     position REAL NOT NULL, duration REAL NOT NULL, finished INTEGER NOT NULL, hidden INTEGER NOT NULL DEFAULT 0,
                     data TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (type, id, season, episode));
                 CREATE TABLE history (entry INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, id INTEGER NOT NULL,
                     season INTEGER NOT NULL, episode INTEGER NOT NULL, position REAL NOT NULL, duration REAL NOT NULL,
                     finished INTEGER NOT NULL, data TEXT NOT NULL, watched_at INTEGER NOT NULL);",
            )
            .unwrap();
            let card = serde_json::to_string(&item(1)).unwrap();
            let watch = serde_json::to_string(&meta(1)).unwrap();
            c.execute("INSERT INTO watchlist VALUES ('movie', 1, ?1, 111)", [&card]).unwrap();
            c.execute("INSERT INTO watchlist VALUES ('movie', 2, ?1, 112)", [&card]).unwrap();
            c.execute("INSERT INTO likes VALUES ('movie', 1, ?1, 113)", [&card]).unwrap();
            c.execute("INSERT INTO progress VALUES ('movie', 1, 0, 0, 5.0, 100.0, 0, 0, ?1, 114)", [&watch]).unwrap();
            c.execute("INSERT INTO history (type, id, season, episode, position, duration, finished, data, watched_at)
                       VALUES ('movie', 1, 0, 0, 5.0, 100.0, 0, ?1, 115)", [&watch])
                .unwrap();
        }

        let db = Db::open(&path).unwrap();
        assert!(dir.join("flimmer.db.vor-sync").exists());
        assert_eq!(db.list().unwrap().len(), 2);
        assert_eq!(db.history_list(10).unwrap().len(), 1);
        let ch = db.changes_since(0, 100).unwrap();
        assert_eq!((ch.watchlist.len(), ch.likes.len(), ch.progress.len(), ch.history.len()), (2, 1, 1, 1));
        let wl1 = ch.watchlist.iter().find(|c| c.id == 1).unwrap();
        assert_eq!(wl1.updated_at, 111);
        assert_eq!(ch.history[0].updated_at, 115);
        let id = db.install_id().unwrap();
        assert_eq!(id.len(), 16);
        assert_eq!(ch.history[0].uid, format!("{id}-1"));
        let mut seqs: Vec<i64> = ch.watchlist.iter().chain(&ch.likes).map(|c| c.seq).collect();
        seqs.extend(ch.progress.iter().map(|p| p.seq));
        seqs.extend(ch.history.iter().map(|h| h.seq));
        seqs.sort();
        seqs.dedup();
        assert_eq!(seqs.len(), 5);
        assert!(seqs[0] > 0);
        drop(db);

        // opening again changes nothing
        let db = Db::open(&path).unwrap();
        assert_eq!(db.changes_since(0, 100).unwrap(), ch);
        assert_eq!(db.install_id().unwrap(), id);
        // new writes continue the counter
        db.put(&item(3)).unwrap();
        assert!(db.changes_since(ch.max_seq, 100).unwrap().watchlist[0].seq > ch.max_seq);
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_writes_take_seq_and_deletes_leave_tombstones() {
        let db = mem();
        db.put(&item(5)).unwrap();
        db.card_put(Cards::Likes, &item(6)).unwrap();
        db.card_put(Cards::Dismissed, &item(7)).unwrap();
        db.progress_put(&key(5), 10.0, 100.0, false, &meta(5)).unwrap();
        db.history_touch(&key(5), 10.0, 100.0, false, &meta(5)).unwrap();
        let ch = db.changes_since(0, 100).unwrap();
        assert_eq!((ch.watchlist.len(), ch.likes.len(), ch.dismissed.len(), ch.progress.len(), ch.history.len()), (1, 1, 1, 1, 1));
        assert_eq!(ch.max_seq, 5);
        assert!(ch.watchlist[0].updated_at > 0);
        let uid = ch.history[0].uid.clone();
        assert_eq!(uid, format!("{}-1", db.install_id().unwrap()));

        // the 6 h merge updates the same row with a new seq
        db.history_touch(&key(5), 20.0, 100.0, false, &meta(5)).unwrap();
        let ch2 = db.changes_since(ch.max_seq, 100).unwrap();
        assert_eq!((ch2.history.len(), ch2.history[0].uid.as_str(), ch2.history[0].position), (1, uid.as_str(), 20.0));

        db.progress_hide(MediaType::Movie, 5).unwrap();
        let ch3 = db.changes_since(ch2.max_seq, 100).unwrap();
        assert!(ch3.progress[0].hidden);

        db.delete(MediaType::Movie, 5).unwrap();
        db.card_delete(Cards::Likes, MediaType::Movie, 6).unwrap();
        db.card_delete(Cards::Dismissed, MediaType::Movie, 7).unwrap();
        db.progress_delete(&key(5)).unwrap();
        db.history_delete(db.history_list(1).unwrap()[0].entry).unwrap();
        db.history_clear().unwrap();
        let ch4 = db.changes_since(ch3.max_seq, 100).unwrap();
        assert!(ch4.watchlist.is_empty() && ch4.progress.is_empty() && ch4.history.is_empty());
        let tombs: Vec<(&str, &str)> = ch4.tombstones.iter().map(|t| (t.kind.as_str(), t.key.as_str())).collect();
        assert_eq!(
            tombs,
            [(WATCHLIST, "movie:5"), (LIKES, "movie:6"), (DISMISSED, "movie:7"), (PROGRESS, "movie:5:0:0"), (HISTORY, uid.as_str()), (HISTORY_ALL, "*")]
        );
        let seqs: Vec<i64> = ch4.tombstones.iter().map(|t| t.seq).collect();
        assert!(seqs.windows(2).all(|w| w[0] < w[1]) && seqs[0] > ch3.max_seq);
        // deleting what is not there writes nothing
        db.delete(MediaType::Movie, 99).unwrap();
        assert!(db.changes_since(ch4.max_seq, 100).unwrap().is_empty());
    }

    #[test]
    fn two_devices_sync_both_ways() {
        let (a, b) = (mem(), mem());
        let (mut ca, mut cb) = (0, 0);

        // watchlist: add on A, delete on B
        a.put(&item(1)).unwrap();
        ca = push(&a, &b, ca);
        assert_eq!(b.list().unwrap().len(), 1);
        pause();
        b.delete(MediaType::Movie, 1).unwrap();
        cb = push(&b, &a, cb);
        assert!(a.list().unwrap().is_empty());
        ca = push(&a, &b, ca);
        assert!(b.list().unwrap().is_empty());
        // an older copy of the row does not come back over the tombstone
        a.apply(&Changes {
            watchlist: vec![CardChange {
                kind: "movie".into(),
                id: 1,
                data: serde_json::to_value(item(1)).unwrap(),
                added_at: 1,
                updated_at: 1,
                seq: 1,
            }],
            ..Changes::default()
        })
        .unwrap();
        assert!(a.list().unwrap().is_empty());

        // dismissed: "Kein Interesse" on A reaches B, taking it back on B removes it on A
        a.card_put(Cards::Dismissed, &item(4)).unwrap();
        ca = push(&a, &b, ca);
        assert_eq!(b.cards_dated(Cards::Dismissed).unwrap().len(), 1);
        pause();
        b.card_delete(Cards::Dismissed, MediaType::Movie, 4).unwrap();
        cb = push(&b, &a, cb);
        assert!(a.cards_dated(Cards::Dismissed).unwrap().is_empty());
        ca = push(&a, &b, ca);
        assert!(b.cards_dated(Cards::Dismissed).unwrap().is_empty());

        // progress conflict: the newer save wins on both sides
        a.progress_put(&key(2), 10.0, 100.0, false, &meta(2)).unwrap();
        pause();
        b.progress_put(&key(2), 20.0, 100.0, false, &meta(2)).unwrap();
        ca = push(&a, &b, ca);
        cb = push(&b, &a, cb);
        ca = push(&a, &b, ca);
        assert_eq!(a.progress_of(MediaType::Movie, 2).unwrap()[0].position, 20.0);
        assert_eq!(b.progress_of(MediaType::Movie, 2).unwrap()[0].position, 20.0);

        // history: one row per uid, no duplicates when it comes back
        a.history_touch(&key(3), 5.0, 100.0, false, &meta(3)).unwrap();
        ca = push(&a, &b, ca);
        cb = push(&b, &a, cb);
        assert_eq!(a.history_list(10).unwrap().len(), 1);
        assert_eq!(b.history_list(10).unwrap().len(), 1);
        pause();
        b.history_touch(&key(3), 50.0, 100.0, false, &meta(3)).unwrap(); // merged into A's row
        cb = push(&b, &a, cb);
        let rows = a.history_list(10).unwrap();
        assert_eq!((rows.len(), rows[0].position), (1, 50.0));

        // clearing the history on A clears B, later rows on B survive
        pause();
        a.history_clear().unwrap();
        pause();
        b.history_touch(&key(4), 1.0, 100.0, false, &meta(4)).unwrap();
        ca = push(&a, &b, ca);
        cb = push(&b, &a, cb);
        let (ha, hb) = (a.history_list(10).unwrap(), b.history_list(10).unwrap());
        assert_eq!((ha.len(), hb.len()), (1, 1));
        assert_eq!((ha[0].key.id, hb[0].key.id), (4, 4));
        let _ = (ca, cb);
    }

    #[test]
    fn a_tie_takes_no_new_seq() {
        let (a, b) = (mem(), mem());
        a.put(&item(1)).unwrap();
        a.progress_put(&key(1), 10.0, 100.0, false, &meta(1)).unwrap();
        a.history_touch(&key(1), 10.0, 100.0, false, &meta(1)).unwrap();
        a.history_clear().unwrap();
        let ca = push(&a, &b, 0);
        // B passes A's rows on with its own numbers ...
        let back = b.changes_since(0, 100).unwrap();
        assert_eq!(back.len(), 3);
        // ... but sending them back to A is a tie everywhere: nothing taken, no new seq
        assert_eq!(a.apply(&back).unwrap(), 0);
        assert!(a.changes_since(ca, 100).unwrap().is_empty());
        assert_eq!(b.apply(&a.changes_since(0, 100).unwrap()).unwrap(), 0);
        assert_eq!(b.changes_since(back.max_seq, 100).unwrap().max_seq, back.max_seq);
    }

    #[test]
    fn limit_splits_into_rounds() {
        let (a, b) = (mem(), mem());
        for id in 1..=5 {
            a.put(&item(id)).unwrap();
        }
        a.delete(MediaType::Movie, 5).unwrap();
        let (mut since, mut rounds, mut seen) = (0, 0, 0);
        loop {
            let ch = a.changes_since(since, 2).unwrap();
            assert!(ch.len() <= 2);
            seen += ch.len();
            b.apply(&ch).unwrap();
            since = ch.max_seq;
            rounds += 1;
            if !ch.more {
                break;
            }
        }
        assert_eq!((seen, rounds), (5, 3));
        assert_eq!(b.list().unwrap().len(), 4);
        assert!(a.changes_since(since, 2).unwrap().is_empty());

        let json = serde_json::to_string(&a.changes_since(0, 10).unwrap()).unwrap();
        let back: Changes = serde_json::from_str(&json).unwrap();
        assert_eq!(back, a.changes_since(0, 10).unwrap());
    }
}

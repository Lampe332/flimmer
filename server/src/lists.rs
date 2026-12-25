//! Own lists: named collections of titles besides the watchlist. The answers are typed in `web/src/lib/extra.ts`.
//! A list is known by its `uid` on every device; the numeric `id` in the addresses is local to this one.

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, put};
use axum::{Json, Router};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::api::{AppState, Params, St, localize, media_type, numeric_id};
use crate::db::{Db, db_err, now_ms};
use crate::error::{ApiError, ApiResult};
use crate::model::{Item, MediaType};
use crate::sync;

pub(crate) const LISTS_MAX: usize = 100;
pub(crate) const ITEMS_MAX: usize = 2000;
const NAME_MAX: usize = 60;
const COVERS: usize = 4;

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/lists", get(all).post(create))
        .route("/api/lists/{id}", get(one).put(rename).delete(remove))
        .route("/api/lists/{id}/items/{type}/{tmdb}", put(item_put).delete(item_remove))
        .layer(axum::middleware::from_fn(crate::watch::request_language))
        .with_state(state)
}

#[derive(Debug, Serialize)]
pub struct ListInfo {
    id: i64,
    name: String,
    count: u32,
    /// Posters of the newest titles.
    covers: Vec<String>,
    updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    has: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct ListFull {
    id: i64,
    name: String,
    items: Vec<Item>,
}

/// A list in the settings export.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListExport {
    uid: String,
    name: String,
    /// Newest first, like the list itself.
    items: Vec<Item>,
}

impl ListExport {
    /// Checks a list from an import file and brings it into the stored shape; `None`: damaged.
    pub(crate) fn checked(mut self) -> Option<Self> {
        let uid_ok = self.uid.len() == 32 && self.uid.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        if !uid_ok || self.items.len() > ITEMS_MAX {
            return None;
        }
        self.name = clean_name(&self.name).ok()?;
        self.items.iter_mut().for_each(Item::clean);
        Some(self)
    }
}

fn clean_name(name: &str) -> ApiResult<String> {
    let name = name.split(|c: char| c.is_whitespace() || c.is_control()).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    if name.is_empty() || name.chars().count() > NAME_MAX {
        return Err(ApiError::bad_request(format!("the name of a list needs 1 to {NAME_MAX} characters")));
    }
    Ok(name)
}

fn gone() -> ApiError {
    ApiError::not_found("this list does not exist")
}

fn full() -> ApiError {
    ApiError::bad_request(format!("a list holds at most {ITEMS_MAX} titles"))
}

fn too_many() -> ApiError {
    ApiError::bad_request(format!("at most {LISTS_MAX} lists"))
}

fn uid_of(c: &Connection, id: i64) -> rusqlite::Result<Option<String>> {
    c.query_row("SELECT uid FROM lists WHERE id = ?1", [id], |r| r.get(0)).optional()
}

fn lists_count(c: &Connection) -> rusqlite::Result<usize> {
    c.query_row("SELECT COUNT(*) FROM lists", [], |r| r.get::<_, i64>(0)).map(|n| n as usize)
}

fn items_count(c: &Connection, uid: &str) -> rusqlite::Result<usize> {
    c.query_row("SELECT COUNT(*) FROM list_items WHERE list_uid = ?1", [uid], |r| r.get::<_, i64>(0)).map(|n| n as usize)
}

fn has_item(c: &Connection, uid: &str, kind: MediaType, tmdb: u64) -> rusqlite::Result<bool> {
    c.prepare_cached("SELECT 1 FROM list_items WHERE list_uid = ?1 AND type = ?2 AND tmdb = ?3")?.exists(params![uid, kind.as_str(), tmdb as i64])
}

fn insert_list(c: &Connection, uid: &str, name: &str) -> rusqlite::Result<i64> {
    let id = c.query_row(
        "INSERT INTO lists (uid, id, name, created_at) VALUES (?1, (SELECT COALESCE(MAX(id), 0) + 1 FROM lists), ?2, ?3) RETURNING id",
        params![uid, name, now_ms()],
        |r| r.get(0),
    )?;
    sync::note_list(c, uid)?;
    Ok(id)
}

fn upsert_item(c: &Connection, uid: &str, item: &Item, data: &str, added_at: i64) -> rusqlite::Result<()> {
    c.prepare_cached(
        "INSERT INTO list_items (list_uid, type, tmdb, data, added_at) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(list_uid, type, tmdb) DO UPDATE SET data = excluded.data",
    )?
    .execute(params![uid, item.kind.as_str(), item.id as i64, data, added_at])?;
    sync::note_list_item(c, uid, item.kind.as_str(), item.id as i64)
}

fn encode(item: &Item) -> ApiResult<String> {
    serde_json::to_string(item).map_err(|_| ApiError::internal("could not encode item"))
}

/// The cards of a list, newest first.
fn items_of(c: &Connection, uid: &str) -> rusqlite::Result<Vec<Item>> {
    let mut stmt = c.prepare_cached("SELECT data FROM list_items WHERE list_uid = ?1 ORDER BY added_at DESC, rowid DESC")?;
    let rows = stmt.query_map([uid], |r| r.get::<_, String>(0))?;
    let mut items = Vec::new();
    for row in rows {
        items.extend(serde_json::from_str::<Item>(&row?).ok());
    }
    Ok(items)
}

/// Overview entry of one list; `updated_at` counts the newest change to the list or its titles.
fn info(c: &Connection, id: i64, uid: &str, name: String, updated: i64, has: Option<(MediaType, u64)>) -> rusqlite::Result<ListInfo> {
    let (count, newest): (u32, Option<i64>) = c
        .prepare_cached("SELECT COUNT(*), MAX(updated_at) FROM list_items WHERE list_uid = ?1")?
        .query_row([uid], |r| Ok((r.get(0)?, r.get(1)?)))?;
    let mut stmt = c.prepare_cached("SELECT data FROM list_items WHERE list_uid = ?1 ORDER BY added_at DESC, rowid DESC LIMIT 20")?;
    let mut covers = Vec::new();
    for row in stmt.query_map([uid], |r| r.get::<_, String>(0))? {
        covers.extend(serde_json::from_str::<Item>(&row?).ok().and_then(|i| i.poster));
        if covers.len() == COVERS {
            break;
        }
    }
    let has = has.map(|(kind, tmdb)| has_item(c, uid, kind, tmdb)).transpose()?;
    Ok(ListInfo { id, name, count, covers, updated_at: crate::scan::iso(newest.map_or(updated, |n| n.max(updated))), has })
}

impl Db {
    /// All lists, the last changed first; `has` asks for each list whether it holds this title.
    pub fn lists(&self, has: Option<(MediaType, u64)>) -> ApiResult<Vec<ListInfo>> {
        let c = self.lock();
        let read = || -> rusqlite::Result<Vec<ListInfo>> {
            let mut stmt = c.prepare("SELECT id, uid, name, updated_at FROM lists ORDER BY id DESC")?;
            let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get::<_, String>(1)?, r.get(2)?, r.get(3)?)))?;
            rows.map(|row| row.and_then(|(id, uid, name, updated)| info(&c, id, &uid, name, updated, has))).collect()
        };
        let mut lists = read().map_err(db_err)?;
        lists.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        Ok(lists)
    }

    pub fn list_create(&self, name: &str) -> ApiResult<ListInfo> {
        let name = clean_name(name)?;
        let uid = format!("{:032x}", rand::random::<u128>());
        self.write(|c| {
            if lists_count(c)? >= LISTS_MAX {
                return Ok(Err(too_many()));
            }
            let id = insert_list(c, &uid, &name)?;
            info(c, id, &uid, name, now_ms(), None).map(Ok)
        })?
    }

    pub fn list_full(&self, id: i64) -> ApiResult<ListFull> {
        let c = self.lock();
        let row = c.query_row("SELECT uid, name FROM lists WHERE id = ?1", [id], |r| Ok((r.get::<_, String>(0)?, r.get(1)?)));
        let (uid, name) = row.optional().map_err(db_err)?.ok_or_else(gone)?;
        Ok(ListFull { id, name, items: items_of(&c, &uid).map_err(db_err)? })
    }

    pub fn list_rename(&self, id: i64, name: &str) -> ApiResult<()> {
        let name = clean_name(name)?;
        self.write(|c| {
            let Some(uid) = uid_of(c, id)? else { return Ok(Err(gone())) };
            c.execute("UPDATE lists SET name = ?2 WHERE uid = ?1", params![uid, name])?;
            sync::note_list(c, &uid).map(Ok)
        })?
    }

    /// Removes a list with its titles, on every device.
    pub fn list_remove(&self, id: i64) -> ApiResult<()> {
        self.write(|c| {
            let Some(uid) = uid_of(c, id)? else { return Ok(Err(gone())) };
            sync::forget_list(c, &uid)?;
            Ok(Ok(()))
        })?
    }

    pub fn list_item_put(&self, id: i64, item: &Item) -> ApiResult<()> {
        let data = encode(item)?;
        self.write(|c| {
            let Some(uid) = uid_of(c, id)? else { return Ok(Err(gone())) };
            if !has_item(c, &uid, item.kind, item.id)? && items_count(c, &uid)? >= ITEMS_MAX {
                return Ok(Err(full()));
            }
            upsert_item(c, &uid, item, &data, now_ms()).map(Ok)
        })?
    }

    pub fn list_item_remove(&self, id: i64, kind: MediaType, tmdb: u64) -> ApiResult<()> {
        self.write(|c| {
            let Some(uid) = uid_of(c, id)? else { return Ok(Err(gone())) };
            sync::forget_list_item(c, &uid, kind.as_str(), tmdb as i64)?;
            Ok(Ok(()))
        })?
    }

    /// All lists for the settings export, oldest first.
    pub fn lists_export(&self) -> ApiResult<Vec<ListExport>> {
        let c = self.lock();
        let read = || -> rusqlite::Result<Vec<ListExport>> {
            let mut stmt = c.prepare("SELECT uid, name FROM lists ORDER BY id")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get(1)?)))?;
            rows.map(|row| row.and_then(|(uid, name)| Ok(ListExport { items: items_of(&c, &uid)?, uid, name }))).collect()
        };
        read().map_err(db_err)
    }

    /// Merges checked lists: into the same list (by uid, else by name), new ones are created, nothing is removed.
    /// All or nothing.
    pub fn lists_import(&self, lists: &[ListExport]) -> ApiResult<()> {
        if lists.is_empty() {
            return Ok(());
        }
        let encoded = lists.iter().map(|l| l.items.iter().map(encode).collect::<ApiResult<Vec<_>>>()).collect::<ApiResult<Vec<_>>>()?;
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(db_err)?;
        for (list, data) in lists.iter().zip(&encoded) {
            let known: Option<String> = tx
                .query_row(
                    "SELECT uid FROM lists WHERE uid = ?1 OR name = ?2 ORDER BY uid = ?1 DESC, id LIMIT 1",
                    params![list.uid, list.name],
                    |r| r.get(0),
                )
                .optional()
                .map_err(db_err)?;
            let uid = match known {
                Some(uid) => uid,
                None if lists_count(&tx).map_err(db_err)? >= LISTS_MAX => return Err(too_many()),
                None => {
                    insert_list(&tx, &list.uid, &list.name).map_err(db_err)?;
                    list.uid.clone()
                }
            };
            let now = now_ms();
            for (n, (item, data)) in list.items.iter().zip(data).enumerate() {
                if !has_item(&tx, &uid, item.kind, item.id).map_err(db_err)? {
                    // one millisecond apart keeps the order of the file
                    upsert_item(&tx, &uid, item, data, now - n as i64).map_err(db_err)?;
                }
            }
            if items_count(&tx, &uid).map_err(db_err)? > ITEMS_MAX {
                return Err(full());
            }
        }
        tx.commit().map_err(db_err)?;
        self.touched.notify_one();
        self.version.send_modify(|v| *v = v.wrapping_add(1));
        Ok(())
    }
}

// ---------- handlers ----------

#[derive(Deserialize)]
struct NameBody {
    name: String,
}

fn name_of(body: &Bytes) -> ApiResult<String> {
    serde_json::from_slice::<NameBody>(body).map(|b| b.name).map_err(|_| ApiError::bad_request("body must be {\"name\": \"...\"}"))
}

fn list_id(s: &str) -> ApiResult<i64> {
    i64::try_from(numeric_id(s)?).map_err(|_| gone())
}

/// `?has=movie:693134`
fn has_param(s: &str) -> ApiResult<(MediaType, u64)> {
    let (kind, id) = s.split_once(':').ok_or_else(|| ApiError::bad_request("'has' must look like 'movie:123'"))?;
    Ok((media_type(kind)?, numeric_id(id)?))
}

async fn all(State(st): St, Query(q): Params) -> ApiResult<Json<Vec<ListInfo>>> {
    let has = q.get("has").map(|s| has_param(s)).transpose()?;
    st.db.lists(has).map(Json)
}

async fn create(State(st): St, body: Bytes) -> ApiResult<Json<ListInfo>> {
    st.db.list_create(&name_of(&body)?).map(Json)
}

async fn one(State(st): St, Path(id): Path<String>) -> ApiResult<Json<ListFull>> {
    let mut list = st.db.list_full(list_id(&id)?)?;
    localize(&st.tmdb, list.items.iter_mut().collect()).await;
    Ok(Json(list))
}

async fn rename(State(st): St, Path(id): Path<String>, body: Bytes) -> ApiResult<StatusCode> {
    st.db.list_rename(list_id(&id)?, &name_of(&body)?)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn remove(State(st): St, Path(id): Path<String>) -> ApiResult<StatusCode> {
    st.db.list_remove(list_id(&id)?)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn item_put(State(st): St, Path((id, ty, tmdb)): Path<(String, String, String)>, body: Bytes) -> ApiResult<StatusCode> {
    let (id, kind, tmdb) = (list_id(&id)?, media_type(&ty)?, numeric_id(&tmdb)?);
    let mut item: Item = serde_json::from_slice(&body).map_err(|e| ApiError::bad_request(format!("invalid Item body: {e}")))?;
    // The path is authoritative for the key.
    item.kind = kind;
    item.id = tmdb;
    item.clean();
    st.db.list_item_put(id, &item)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn item_remove(State(st): St, Path((id, ty, tmdb)): Path<(String, String, String)>) -> ApiResult<StatusCode> {
    st.db.list_item_remove(list_id(&id)?, media_type(&ty)?, numeric_id(&tmdb)?)?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Db {
        Db::open(std::path::Path::new(":memory:")).unwrap()
    }

    fn item(id: u64) -> Item {
        serde_json::from_value(serde_json::json!({
            "id": id, "type": "movie", "title": format!("T{id}"), "overview": "",
            "poster": format!("https://image.tmdb.org/t/p/w342/{id}.jpg")
        }))
        .unwrap()
    }

    fn tombstones(db: &Db, kind: &str) -> Vec<String> {
        let c = db.lock();
        let mut stmt = c.prepare("SELECT key FROM sync_tombstones WHERE kind = ?1 ORDER BY key").unwrap();
        stmt.query_map([kind], |r| r.get(0)).unwrap().collect::<Result<_, _>>().unwrap()
    }

    fn uid(db: &Db, id: i64) -> String {
        uid_of(&db.lock(), id).unwrap().unwrap()
    }

    #[test]
    fn lists_hold_titles_and_leave_tombstones() {
        let db = db();
        let a = db.list_create("  Sci  Fi ").unwrap();
        assert_eq!((a.name.as_str(), a.count), ("Sci Fi", 0));
        for id in 1..=6 {
            db.list_item_put(a.id, &item(id)).unwrap();
        }
        db.list_item_put(a.id, &item(6)).unwrap();
        let all = db.lists(Some((MediaType::Movie, 6))).unwrap();
        assert_eq!((all[0].count, all[0].covers.len(), all[0].has), (6, 4, Some(true)));
        assert_eq!(all[0].covers[0], "https://image.tmdb.org/t/p/w342/6.jpg", "newest first");
        assert_eq!(db.lists(Some((MediaType::Tv, 6))).unwrap()[0].has, Some(false));
        assert_eq!(db.lists(None).unwrap()[0].has, None);

        let uid = uid(&db, a.id);
        assert_eq!(uid.len(), 32);
        db.list_item_remove(a.id, MediaType::Movie, 3).unwrap();
        db.list_item_remove(a.id, MediaType::Movie, 99).unwrap();
        assert_eq!(tombstones(&db, "list_items"), [format!("{uid}:movie:3")], "only what was there");
        db.list_rename(a.id, "Neu").unwrap();
        assert_eq!(db.list_full(a.id).unwrap().name, "Neu");
        assert_eq!(db.list_full(a.id).unwrap().items.len(), 5);

        db.list_remove(a.id).unwrap();
        assert_eq!(tombstones(&db, "lists"), [uid]);
        assert_eq!(tombstones(&db, "list_items").len(), 1, "the list's own tombstone covers its titles");
        assert!(db.lists(None).unwrap().is_empty());
        for e in [db.list_full(a.id).err(), db.list_rename(a.id, "x").err(), db.list_remove(a.id).err(), db.list_item_put(a.id, &item(1)).err()] {
            assert!(e.is_some(), "a removed list is gone");
        }
    }

    #[test]
    fn every_write_takes_a_new_change_number() {
        let db = db();
        let seq = || -> i64 {
            db.lock().query_row("SELECT MAX((SELECT MAX(seq) FROM lists), COALESCE((SELECT MAX(seq) FROM list_items), 0))", [], |r| r.get(0)).unwrap()
        };
        let a = db.list_create("A").unwrap();
        let s1 = seq();
        db.put(&item(1)).unwrap();
        db.list_item_put(a.id, &item(1)).unwrap();
        let s2 = seq();
        db.list_rename(a.id, "B").unwrap();
        assert!(s1 > 0 && s2 >= s1 + 2 && seq() > s2, "one counter with the other tables");
    }

    fn send(from: &Db, to: &Db) {
        to.apply_from(&from.changes_since(0, 1000).unwrap(), true).unwrap();
    }

    /// Names with the ids of their titles, without the local numbers.
    fn state(db: &Db) -> Vec<(String, Vec<u64>)> {
        let mut all: Vec<_> = db
            .lists_export()
            .unwrap()
            .into_iter()
            .map(|l| {
                let mut ids: Vec<u64> = l.items.iter().map(|i| i.id).collect();
                ids.sort_unstable();
                (l.name, ids)
            })
            .collect();
        all.sort();
        all
    }

    fn later() {
        std::thread::sleep(std::time::Duration::from_millis(3));
    }

    #[test]
    fn another_device_follows_every_change() {
        let (a, b) = (db(), db());
        // B has a list of its own, so the local numbers differ.
        b.list_create("B").unwrap();
        let l = a.list_create("Abend").unwrap();
        for id in [1, 2, 3] {
            a.list_item_put(l.id, &item(id)).unwrap();
        }
        send(&a, &b);
        assert_eq!(state(&b), [("Abend".to_owned(), vec![1, 2, 3]), ("B".to_owned(), vec![])]);

        later();
        a.list_rename(l.id, "Nacht").unwrap();
        a.list_item_remove(l.id, MediaType::Movie, 2).unwrap();
        send(&a, &b);
        assert_eq!(state(&b), [("B".to_owned(), vec![]), ("Nacht".to_owned(), vec![1, 3])]);

        // Taken out and put back at once: the newer change counts, on both sides.
        a.list_item_remove(l.id, MediaType::Movie, 1).unwrap();
        a.list_item_put(l.id, &item(1)).unwrap();
        send(&a, &b);
        send(&b, &a);
        assert_eq!(state(&a), state(&b));
        assert_eq!(state(&b)[1].1, [1, 3]);

        // B deletes the list it got from A.
        let there = b.lists(None).unwrap().into_iter().find(|x| x.name == "Nacht").unwrap();
        later();
        b.list_remove(there.id).unwrap();
        send(&b, &a);
        send(&a, &b);
        assert_eq!(state(&a), [("B".to_owned(), vec![])]);
        assert_eq!(state(&a), state(&b));
    }

    #[test]
    fn a_rename_on_both_devices_ends_the_same() {
        for tie in [false, true] {
            let (a, b) = (db(), db());
            let l = a.list_create("Start").unwrap();
            send(&a, &b);
            let there = b.lists(None).unwrap()[0].id;
            a.list_rename(l.id, "Von A").unwrap();
            later();
            b.list_rename(there, "Von B").unwrap();
            if tie {
                for db in [&a, &b] {
                    db.lock().execute("UPDATE lists SET updated_at = 9000000000000", []).unwrap();
                }
            }
            let (from_a, from_b) = (a.changes_since(0, 100).unwrap(), b.changes_since(0, 100).unwrap());
            a.apply_from(&from_b, true).unwrap();
            b.apply_from(&from_a, true).unwrap();
            assert_eq!(state(&a), state(&b), "tie: {tie}");
            if !tie {
                assert_eq!(state(&a)[0].0, "Von B", "the later one wins");
            }
        }
    }

    #[test]
    fn an_import_wakes_waiting_devices() {
        let a = db();
        let mut seen = a.version.subscribe();
        a.lists_import(&[ListExport { uid: "a".repeat(32), name: "Neu".into(), items: vec![item(1)] }]).unwrap();
        assert!(seen.has_changed().unwrap());
        seen.mark_unchanged();
        let b = db();
        send(&a, &b);
        assert_eq!(state(&b), [("Neu".to_owned(), vec![1])]);
    }

    #[test]
    fn names_and_limits() {
        let db = db();
        assert!(db.list_create(" \n ").is_err());
        assert!(db.list_create(&"x".repeat(61)).is_err());
        assert!(db.list_create(&"ü".repeat(60)).is_ok());
        for n in 1..LISTS_MAX {
            db.list_create(&format!("L{n}")).unwrap();
        }
        assert!(db.list_create("one more").is_err());
        assert!(has_param("movie:12").is_ok() && has_param("movie").is_err() && has_param("book:1").is_err());
    }

    #[test]
    fn export_and_import_round_trip() {
        let a = db();
        let l = a.list_create("Abend").unwrap();
        for id in [1, 2, 3] {
            a.list_item_put(l.id, &item(id)).unwrap();
        }
        let text = serde_json::to_string(&a.lists_export().unwrap()).unwrap();
        let read = || serde_json::from_str::<Vec<ListExport>>(&text).unwrap().into_iter().map(|l| l.checked().unwrap()).collect::<Vec<_>>();

        let b = db();
        b.lists_import(&read()).unwrap();
        b.lists_import(&read()).unwrap();
        let all = b.lists(None).unwrap();
        assert_eq!((all.len(), all[0].count), (1, 3), "a second import adds nothing");
        assert_eq!(uid(&b, all[0].id), uid(&a, l.id), "stays the same list for the sync");
        let ids: Vec<u64> = b.list_full(all[0].id).unwrap().items.iter().map(|i| i.id).collect();
        assert_eq!(ids, a.list_full(l.id).unwrap().items.iter().map(|i| i.id).collect::<Vec<_>>(), "order kept");

        // another list of the same name takes the titles
        let c = db();
        let own = c.list_create("Abend").unwrap();
        c.list_item_put(own.id, &item(9)).unwrap();
        c.lists_import(&read()).unwrap();
        assert_eq!((c.lists(None).unwrap().len(), c.list_full(own.id).unwrap().items.len()), (1, 4));

        // too many lists: nothing of the file is applied
        let d = db();
        for n in 0..LISTS_MAX - 1 {
            d.list_create(&format!("L{n}")).unwrap();
        }
        let two: Vec<ListExport> = ["0", "1"].iter().map(|n| ListExport { uid: n.repeat(32), name: format!("N{n}"), items: vec![] }).collect();
        assert!(d.lists_import(&two).is_err());
        assert_eq!(d.lists(None).unwrap().len(), LISTS_MAX - 1);

        let bad = |uid: &str, name: &str| ListExport { uid: uid.into(), name: name.into(), items: vec![] }.checked().is_none();
        assert!(bad("x", "A") && bad(&"g".repeat(32), "A") && bad(&"a".repeat(32), " "));
    }
}

use std::{
    collections::HashMap,
    path::Path,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use rusqlite::{Connection, OptionalExtension, params};

use crate::{
    error::{ApiError, ApiResult},
    model::{Item, MediaType, Prior, WatchMeta},
    sync,
};

/// JSON blob tables next to the watchlist (same shape: key, data, updated_at).
#[derive(Clone, Copy)]
pub enum Table {
    Scans,
    Streams,
    Settings,
    Torrents,
    /// Torrent notifications (finished / failed / grabbed).
    Events,
    /// Auto-download rules, keyed `"<type>:<tmdb id>"`.
    Rules,
    /// What the auto-download job queued, keyed like a rule plus `":<season>:<episode>"` for episodes.
    Grabs,
}

impl Table {
    fn name(self) -> &'static str {
        match self {
            Self::Scans => "scans",
            Self::Streams => "streams",
            Self::Settings => "settings",
            Self::Torrents => "torrents",
            Self::Events => "torrent_events",
            Self::Rules => "autodl_rules",
            Self::Grabs => "autodl_grabs",
        }
    }
}

/// Card tables (type, id, Item JSON, added_at).
#[derive(Clone, Copy)]
pub enum Cards {
    Watchlist,
    Likes,
    /// "Kein Interesse": hidden from recommendations, similar titles ranked lower.
    Dismissed,
}

impl Cards {
    fn name(self) -> &'static str {
        match self {
            Self::Watchlist => "watchlist",
            Self::Likes => "likes",
            Self::Dismissed => "dismissed",
        }
    }
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// SQLite-backed store. Queries are tiny, so a mutex around one connection is enough.
pub struct Db {
    conn: Mutex<Connection>,
    /// Fires after every local write to the synced lists; the sync client rounds up 5 s later.
    pub(crate) touched: tokio::sync::Notify,
    /// Counts up with every write and every merge; devices that wait for news watch it.
    pub(crate) version: tokio::sync::watch::Sender<u64>,
}

impl Db {
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        let conn = Connection::open(path)?;
        sync::backup_before_migration(&conn, path)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE IF NOT EXISTS watchlist (
                 type     TEXT    NOT NULL,
                 id       INTEGER NOT NULL,
                 data     TEXT    NOT NULL,
                 added_at INTEGER NOT NULL,
                 PRIMARY KEY (type, id)
             );
             CREATE TABLE IF NOT EXISTS likes (
                 type     TEXT    NOT NULL,
                 id       INTEGER NOT NULL,
                 data     TEXT    NOT NULL,
                 added_at INTEGER NOT NULL,
                 PRIMARY KEY (type, id)
             );
             CREATE TABLE IF NOT EXISTS dismissed (
                 type     TEXT    NOT NULL,
                 id       INTEGER NOT NULL,
                 data     TEXT    NOT NULL,
                 added_at INTEGER NOT NULL,
                 PRIMARY KEY (type, id)
             );
             CREATE TABLE IF NOT EXISTS scans    (key TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS streams  (key TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS torrents (key TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS torrent_events (key TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS autodl_rules (key TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS autodl_grabs (key TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS progress (
                 type       TEXT    NOT NULL,
                 id         INTEGER NOT NULL,
                 season     INTEGER NOT NULL,
                 episode    INTEGER NOT NULL,
                 position   REAL    NOT NULL,
                 duration   REAL    NOT NULL,
                 finished   INTEGER NOT NULL,
                 hidden     INTEGER NOT NULL DEFAULT 0,
                 data       TEXT    NOT NULL,
                 updated_at INTEGER NOT NULL,
                 PRIMARY KEY (type, id, season, episode)
             );
             CREATE TABLE IF NOT EXISTS history (
                 entry      INTEGER PRIMARY KEY AUTOINCREMENT,
                 type       TEXT    NOT NULL,
                 id         INTEGER NOT NULL,
                 season     INTEGER NOT NULL,
                 episode    INTEGER NOT NULL,
                 position   REAL    NOT NULL,
                 duration   REAL    NOT NULL,
                 finished   INTEGER NOT NULL,
                 data       TEXT    NOT NULL,
                 watched_at INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS history_key ON history (type, id, season, episode, watched_at);
             CREATE TABLE IF NOT EXISTS provider_health (
                 key         TEXT    PRIMARY KEY,
                 ok          INTEGER NOT NULL,
                 fail        INTEGER NOT NULL,
                 fail_streak INTEGER NOT NULL,
                 avg_ms      INTEGER,
                 last_ok     INTEGER,
                 last_try    INTEGER NOT NULL,
                 last_error  INTEGER NOT NULL,
                 last_reason TEXT
             );
             CREATE TABLE IF NOT EXISTS intro_prints (
                 type       TEXT    NOT NULL,
                 id         INTEGER NOT NULL,
                 season     INTEGER NOT NULL,
                 episode    INTEGER NOT NULL,
                 data       BLOB    NOT NULL,
                 created_at INTEGER NOT NULL,
                 PRIMARY KEY (type, id, season, episode)
             );
             CREATE TABLE IF NOT EXISTS intros (
                 type       TEXT    NOT NULL,
                 id         INTEGER NOT NULL,
                 season     INTEGER NOT NULL,
                 episode    INTEGER NOT NULL,
                 start_s    REAL    NOT NULL,
                 end_s      REAL    NOT NULL,
                 confidence REAL    NOT NULL,
                 partner    INTEGER NOT NULL,
                 found_at   INTEGER NOT NULL,
                 PRIMARY KEY (type, id, season, episode)
             );
             CREATE TABLE IF NOT EXISTS ext_marketplaces (
                 key        TEXT    PRIMARY KEY,
                 data       TEXT    NOT NULL,
                 updated_at INTEGER NOT NULL,
                 seq        INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE IF NOT EXISTS ext_installed (
                 id         TEXT    PRIMARY KEY,
                 version    TEXT    NOT NULL,
                 enabled    INTEGER NOT NULL,
                 source     TEXT    NOT NULL,
                 updated_at INTEGER NOT NULL,
                 seq        INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE IF NOT EXISTS lists (
                 uid        TEXT    PRIMARY KEY,
                 id         INTEGER UNIQUE,
                 name       TEXT,
                 created_at INTEGER,
                 updated_at INTEGER NOT NULL DEFAULT 0,
                 seq        INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE IF NOT EXISTS list_items (
                 list_uid   TEXT    NOT NULL,
                 type       TEXT    NOT NULL,
                 tmdb       INTEGER NOT NULL,
                 data       TEXT,
                 added_at   INTEGER,
                 updated_at INTEGER NOT NULL DEFAULT 0,
                 seq        INTEGER NOT NULL DEFAULT 0,
                 PRIMARY KEY (list_uid, type, tmdb)
             );
             CREATE TABLE IF NOT EXISTS prefs_sync (
                 key        TEXT    PRIMARY KEY,
                 data       TEXT    NOT NULL,
                 updated_at INTEGER NOT NULL,
                 seq        INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE IF NOT EXISTS learned_credits (
                 type       TEXT    NOT NULL,
                 id         INTEGER NOT NULL,
                 season     INTEGER NOT NULL,
                 episode    INTEGER NOT NULL,
                 start_s    REAL,
                 end_s      REAL,
                 confidence REAL    NOT NULL,
                 checked_at INTEGER NOT NULL,
                 PRIMARY KEY (type, id, season, episode)
             );
             CREATE TABLE IF NOT EXISTS lists (
                 uid        TEXT PRIMARY KEY,
                 id         INTEGER UNIQUE,
                 name       TEXT    NOT NULL,
                 created_at INTEGER NOT NULL,
                 updated_at INTEGER NOT NULL,
                 seq        INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE IF NOT EXISTS list_items (
                 list_uid   TEXT    NOT NULL,
                 type       TEXT    NOT NULL,
                 tmdb       INTEGER NOT NULL,
                 data       TEXT    NOT NULL,
                 added_at   INTEGER NOT NULL,
                 updated_at INTEGER NOT NULL,
                 seq        INTEGER NOT NULL DEFAULT 0,
                 PRIMARY KEY (list_uid, type, tmdb)
             );
             CREATE INDEX IF NOT EXISTS lists_seq ON lists (seq);
             CREATE INDEX IF NOT EXISTS list_items_seq ON list_items (seq);",
        )?;
        sync::migrate(&conn)?;
        sync::seed_prefs(&conn)?;
        Ok(Self { conn: Mutex::new(conn), touched: tokio::sync::Notify::new(), version: tokio::sync::watch::Sender::new(0) })
    }

    pub(crate) fn lock(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Runs `f` in one transaction (sync bookkeeping and the write itself stay together).
    pub(crate) fn write<T>(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> ApiResult<T> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(db_err)?;
        let out = f(&tx).map_err(db_err)?;
        tx.commit().map_err(db_err)?;
        self.touched.notify_one();
        self.version.send_modify(|v| *v = v.wrapping_add(1));
        Ok(out)
    }

    pub fn list(&self) -> ApiResult<Vec<Item>> {
        Ok(self.cards_dated(Cards::Watchlist)?.into_iter().map(|(i, _)| i).collect())
    }

    pub fn put(&self, item: &Item) -> ApiResult<()> {
        self.card_put(Cards::Watchlist, item)
    }

    pub fn delete(&self, kind: MediaType, id: u64) -> ApiResult<()> {
        self.card_delete(Cards::Watchlist, kind, id)
    }

    /// Cards of `table`, newest first, with the time they were added.
    pub fn cards_dated(&self, table: Cards) -> ApiResult<Vec<(Item, i64)>> {
        let conn = self.lock();
        let sql = format!("SELECT data, added_at FROM {} ORDER BY added_at DESC, rowid DESC", table.name());
        let mut stmt = conn.prepare(&sql).map_err(db_err)?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))).map_err(db_err)?;
        let mut items = Vec::new();
        for row in rows {
            let (data, at) = row.map_err(db_err)?;
            if let Ok(item) = serde_json::from_str::<Item>(&data) {
                items.push((item, at));
            }
        }
        Ok(items)
    }

    pub fn card_put(&self, table: Cards, item: &Item) -> ApiResult<()> {
        let data = serde_json::to_string(item).map_err(|_| ApiError::internal("could not encode item"))?;
        let t = table.name();
        let sql = format!(
            "INSERT INTO {t} (type, id, data, added_at, updated_at, seq) VALUES (?1, ?2, ?3, ?4, ?4, ?5)
             ON CONFLICT(type, id) DO UPDATE SET data = excluded.data,
                 updated_at = MAX(excluded.updated_at, {t}.updated_at + 1), seq = excluded.seq"
        );
        self.write(|c| {
            let seq = sync::next_seq(c)?;
            c.execute(&sql, params![item.kind.as_str(), item.id as i64, data, now_ms(), seq])
        })?;
        Ok(())
    }

    pub fn card_delete(&self, table: Cards, kind: MediaType, id: u64) -> ApiResult<()> {
        let (t, k, id) = (table.name(), kind.as_str(), id as i64);
        self.write(|c| {
            let args = params![k, id];
            let at: Option<i64> =
                c.query_row(&format!("SELECT updated_at FROM {t} WHERE type = ?1 AND id = ?2"), args, |r| r.get(0)).optional()?;
            let Some(at) = at else { return Ok(()) };
            c.execute(&format!("DELETE FROM {t} WHERE type = ?1 AND id = ?2"), args)?;
            sync::tombstone(c, t, &sync::card_key(k, id), now_ms().max(at))
        })
    }

    pub fn blob_get(&self, table: Table, key: &str) -> ApiResult<Option<String>> {
        let sql = format!("SELECT data FROM {} WHERE key = ?1", table.name());
        match self.lock().query_row(&sql, params![key], |r| r.get::<_, String>(0)) {
            Ok(data) => Ok(Some(data)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(db_err(e)),
        }
    }

    pub fn blob_put(&self, table: Table, key: &str, data: &str) -> ApiResult<()> {
        let sql = format!(
            "INSERT INTO {} (key, data, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
            table.name()
        );
        self.lock().execute(&sql, params![key, data, now_ms()]).map_err(db_err)?;
        Ok(())
    }

    pub fn blob_delete(&self, table: Table, key: &str) -> ApiResult<()> {
        let sql = format!("DELETE FROM {} WHERE key = ?1", table.name());
        self.lock().execute(&sql, params![key]).map_err(db_err)?;
        Ok(())
    }

    pub fn blob_all(&self, table: Table) -> ApiResult<Vec<String>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(&format!("SELECT data FROM {} ORDER BY rowid", table.name())).map_err(db_err)?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(db_err)?;
        rows.collect::<Result<_, _>>().map_err(db_err)
    }

    /// Drops rows not written since `before_ms`.
    pub fn blob_prune(&self, table: Table, before_ms: i64) -> ApiResult<()> {
        let sql = format!("DELETE FROM {} WHERE updated_at < ?1", table.name());
        self.lock().execute(&sql, params![before_ms]).map_err(db_err)?;
        Ok(())
    }

    // ---------- extensions (rows carry updated_at + seq like the synced lists) ----------

    /// Marketplace links in the user's order.
    pub fn ext_links(&self) -> ApiResult<Vec<String>> {
        let data: Option<String> = self
            .lock()
            .query_row("SELECT data FROM ext_marketplaces WHERE key = 'links'", [], |r| r.get(0))
            .optional()
            .map_err(db_err)?;
        Ok(data.and_then(|d| serde_json::from_str(&d).ok()).unwrap_or_default())
    }

    pub fn ext_links_put(&self, links: &[String]) -> ApiResult<()> {
        let data = serde_json::to_string(links).map_err(|_| ApiError::internal("could not encode links"))?;
        self.write(|c| {
            let seq = sync::next_seq(c)?;
            c.execute(
                "INSERT INTO ext_marketplaces (key, data, updated_at, seq) VALUES ('links', ?1, ?2, ?3)
                 ON CONFLICT(key) DO UPDATE SET data = excluded.data,
                     updated_at = MAX(excluded.updated_at, ext_marketplaces.updated_at + 1), seq = excluded.seq",
                params![data, now_ms(), seq],
            )
        })?;
        Ok(())
    }

    pub fn ext_state_all(&self) -> ApiResult<Vec<crate::extensions::ExtState>> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT id, version, enabled, source FROM ext_installed ORDER BY id").map_err(db_err)?;
        let rows = stmt
            .query_map([], |r| {
                Ok(crate::extensions::ExtState { id: r.get(0)?, version: r.get(1)?, enabled: r.get::<_, i64>(2)? != 0, source: r.get(3)? })
            })
            .map_err(db_err)?;
        rows.collect::<Result<_, _>>().map_err(db_err)
    }

    pub fn ext_state_put(&self, s: &crate::extensions::ExtState) -> ApiResult<()> {
        self.write(|c| {
            let seq = sync::next_seq(c)?;
            c.execute(
                "INSERT INTO ext_installed (id, version, enabled, source, updated_at, seq) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(id) DO UPDATE SET version = excluded.version, enabled = excluded.enabled, source = excluded.source,
                     updated_at = MAX(excluded.updated_at, ext_installed.updated_at + 1), seq = excluded.seq",
                params![s.id, s.version, s.enabled as i64, s.source, now_ms(), seq],
            )
        })?;
        Ok(())
    }

    pub fn ext_state_delete(&self, id: &str) -> ApiResult<()> {
        self.write(|c| {
            let at: Option<i64> = c.query_row("SELECT updated_at FROM ext_installed WHERE id = ?1", params![id], |r| r.get(0)).optional()?;
            let Some(at) = at else { return Ok(()) };
            c.execute("DELETE FROM ext_installed WHERE id = ?1", params![id])?;
            sync::tombstone(c, sync::EXT_INSTALLED, id, now_ms().max(at))
        })
    }

    /// Whether a deletion of `id` was recorded here or synced from another device.
    pub fn ext_tombstoned(&self, id: &str) -> ApiResult<bool> {
        let conn = self.lock();
        let hit = conn
            .query_row("SELECT 1 FROM sync_tombstones WHERE kind = ?1 AND key = ?2", params![sync::EXT_INSTALLED, id], |_| Ok(()))
            .optional()
            .map_err(db_err)?;
        Ok(hit.is_some())
    }

    // ---------- watch progress ----------

    /// Saves a playback position; a save always brings the title back into "Weiterschauen".
    pub fn progress_put(&self, key: &Key, position: f64, duration: f64, finished: bool, meta: &WatchMeta) -> ApiResult<()> {
        let data = encode(meta)?;
        self.write(|c| {
            let seq = sync::next_seq(c)?;
            c.execute(
                "INSERT INTO progress (type, id, season, episode, position, duration, finished, hidden, data, updated_at, seq)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9, ?10)
                 ON CONFLICT(type, id, season, episode) DO UPDATE SET
                     position = excluded.position, duration = excluded.duration, finished = excluded.finished,
                     hidden = 0, data = excluded.data, updated_at = MAX(excluded.updated_at, progress.updated_at + 1),
                     seq = excluded.seq",
                params![key.kind.as_str(), key.id as i64, key.season, key.episode, position, duration, finished, data, now_ms(), seq],
            )
        })?;
        Ok(())
    }

    /// "Als gesehen markieren": finished, position at the end. The state before the first mark goes
    /// into `prior`, so unmarking restores a real resume point.
    pub fn progress_mark_watched(&self, key: &Key, meta: &WatchMeta) -> ApiResult<()> {
        let mut meta = meta.clone();
        meta.manual = true;
        meta.prior = match self.progress_one(key)? {
            Some(old) if old.meta.manual => old.meta.prior,
            Some(old) => Some(Prior { position: old.position, duration: old.duration, finished: old.finished }),
            None => None,
        };
        let data = encode(&meta)?;
        self.write(|c| {
            let seq = sync::next_seq(c)?;
            c.execute(
                "INSERT INTO progress (type, id, season, episode, position, duration, finished, hidden, data, updated_at, seq)
                 VALUES (?1, ?2, ?3, ?4, 0, 0, 1, 0, ?5, ?6, ?7)
                 ON CONFLICT(type, id, season, episode) DO UPDATE SET
                     position = progress.duration, finished = 1, data = excluded.data,
                     updated_at = MAX(excluded.updated_at, progress.updated_at + 1), seq = excluded.seq",
                params![key.kind.as_str(), key.id as i64, key.season, key.episode, data, now_ms(), seq],
            )
        })?;
        Ok(())
    }

    /// "Als ungesehen markieren" for one row: only a state set by a hand mark goes. Played since the
    /// mark: stays. Marked over real progress: that progress comes back. Marked only: deleted.
    pub fn progress_unmark(&self, key: &Key) -> ApiResult<()> {
        let Some(row) = self.progress_one(key)? else { return Ok(()) };
        if !row.meta.manual {
            return Ok(());
        }
        let Some(prior) = row.meta.prior else { return self.progress_delete(key) };
        let mut meta = row.meta;
        meta.manual = false;
        meta.prior = None;
        let data = encode(&meta)?;
        self.write(|c| {
            let seq = sync::next_seq(c)?;
            c.execute(
                "UPDATE progress SET position = ?1, duration = ?2, finished = ?3, data = ?4,
                     updated_at = MAX(?5, updated_at + 1), seq = ?6
                 WHERE type = ?7 AND id = ?8 AND season = ?9 AND episode = ?10",
                params![
                    prior.position, prior.duration, prior.finished, data, now_ms(), seq,
                    key.kind.as_str(), key.id as i64, key.season, key.episode
                ],
            )
        })?;
        Ok(())
    }

    fn progress_one(&self, key: &Key) -> ApiResult<Option<ProgressRow>> {
        Ok(self
            .progress_query(
                "SELECT type, id, season, episode, position, duration, finished, hidden, data, updated_at
                 FROM progress WHERE type = ?1 AND id = ?2 AND season = ?3 AND episode = ?4",
                params![key.kind.as_str(), key.id as i64, key.season, key.episode],
            )?
            .pop())
    }

    pub fn progress_delete(&self, key: &Key) -> ApiResult<()> {
        let (kind, id) = (key.kind.as_str(), key.id as i64);
        self.write(|c| {
            let args = params![kind, id, key.season, key.episode];
            let at: Option<i64> = c
                .query_row(
                    "SELECT updated_at FROM progress WHERE type = ?1 AND id = ?2 AND season = ?3 AND episode = ?4",
                    args,
                    |r| r.get(0),
                )
                .optional()?;
            let Some(at) = at else { return Ok(()) };
            c.execute("DELETE FROM progress WHERE type = ?1 AND id = ?2 AND season = ?3 AND episode = ?4", args)?;
            let k = sync::progress_key(kind, id, key.season.into(), key.episode.into());
            sync::tombstone(c, sync::PROGRESS, &k, now_ms().max(at))
        })
    }

    /// Removes a title from "Weiterschauen" without forgetting its positions.
    pub fn progress_hide(&self, kind: MediaType, id: u64) -> ApiResult<()> {
        self.write(|c| {
            let mut stmt = c.prepare("SELECT season, episode FROM progress WHERE type = ?1 AND id = ?2 AND hidden = 0")?;
            let rows = stmt
                .query_map(params![kind.as_str(), id as i64], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let now = now_ms();
            for (season, episode) in rows {
                let seq = sync::next_seq(c)?;
                c.execute(
                    "UPDATE progress SET hidden = 1, updated_at = MAX(?1, updated_at + 1), seq = ?2
                     WHERE type = ?3 AND id = ?4 AND season = ?5 AND episode = ?6",
                    params![now, seq, kind.as_str(), id as i64, season, episode],
                )?;
            }
            Ok(())
        })
    }

    /// All rows of one title, in episode order.
    pub fn progress_of(&self, kind: MediaType, id: u64) -> ApiResult<Vec<ProgressRow>> {
        self.progress_query(
            "SELECT type, id, season, episode, position, duration, finished, hidden, data, updated_at
             FROM progress WHERE type = ?1 AND id = ?2 ORDER BY season, episode",
            params![kind.as_str(), id as i64],
        )
    }

    /// Every row, most recently watched first.
    pub fn progress_all(&self) -> ApiResult<Vec<ProgressRow>> {
        self.progress_query(
            "SELECT type, id, season, episode, position, duration, finished, hidden, data, updated_at
             FROM progress ORDER BY updated_at DESC, season DESC, episode DESC",
            params![],
        )
    }

    fn progress_query(&self, sql: &str, args: &[&dyn rusqlite::ToSql]) -> ApiResult<Vec<ProgressRow>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(sql).map_err(db_err)?;
        let rows = stmt
            .query_map(args, |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, u32>(2)?,
                    r.get::<_, u32>(3)?,
                    r.get::<_, f64>(4)?,
                    r.get::<_, f64>(5)?,
                    r.get::<_, bool>(6)?,
                    r.get::<_, bool>(7)?,
                    r.get::<_, String>(8)?,
                    r.get::<_, i64>(9)?,
                ))
            })
            .map_err(db_err)?;
        let mut out = Vec::new();
        for row in rows {
            let (kind, id, season, episode, position, duration, finished, hidden, data, updated_at) = row.map_err(db_err)?;
            let (Some(kind), Ok(meta)) = (MediaType::parse(&kind), serde_json::from_str::<WatchMeta>(&data)) else {
                continue;
            };
            out.push(ProgressRow {
                key: Key { kind, id: id as u64, season, episode },
                position,
                duration,
                finished,
                hidden,
                meta,
                updated_at,
            });
        }
        Ok(out)
    }

    // ---------- history ----------

    /// Records watching in the history. Watching the same movie/episode again within
    /// `SESSION_MS` updates that entry instead of adding a new one.
    pub fn history_touch(&self, key: &Key, position: f64, duration: f64, finished: bool, meta: &WatchMeta) -> ApiResult<()> {
        const SESSION_MS: i64 = 6 * 60 * 60 * 1000;
        let data = encode(meta)?;
        let now = now_ms();
        self.write(|conn| {
            let recent = conn
                .query_row(
                    "SELECT entry FROM history WHERE type = ?1 AND id = ?2 AND season = ?3 AND episode = ?4 AND watched_at > ?5
                     ORDER BY watched_at DESC LIMIT 1",
                    params![key.kind.as_str(), key.id as i64, key.season, key.episode, now - SESSION_MS],
                    |r| r.get::<_, i64>(0),
                )
                .optional()?;
            let seq = sync::next_seq(conn)?;
            match recent {
                Some(entry) => {
                    conn.execute(
                        "UPDATE history SET position = ?1, duration = ?2, finished = MAX(finished, ?3), data = ?4, watched_at = ?5,
                             updated_at = MAX(?5, updated_at + 1), seq = ?6
                         WHERE entry = ?7",
                        params![position, duration, finished, data, now, seq, entry],
                    )?;
                }
                None => {
                    conn.execute(
                        "INSERT INTO history (type, id, season, episode, position, duration, finished, data, watched_at, updated_at, seq)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, ?10)",
                        params![key.kind.as_str(), key.id as i64, key.season, key.episode, position, duration, finished, data, now, seq],
                    )?;
                    // `<install_id>-<entry>`: unique across devices, entries never repeat (AUTOINCREMENT)
                    let entry = conn.last_insert_rowid();
                    let uid = format!("{}-{entry}", sync::install_id(conn)?);
                    conn.execute("UPDATE history SET uid = ?1 WHERE entry = ?2", params![uid, entry])?;
                }
            }
            Ok(())
        })
    }

    /// "Als gesehen markieren" in the history: a `manual` entry without watch time. Played within
    /// `SESSION_MS` already: that entry just counts as finished (its real time stays).
    pub fn history_mark(&self, key: &Key, meta: &WatchMeta) -> ApiResult<()> {
        const SESSION_MS: i64 = 6 * 60 * 60 * 1000;
        let mut meta = meta.clone();
        meta.manual = true;
        let data = encode(&meta)?;
        let now = now_ms();
        self.write(|conn| {
            let recent = conn
                .query_row(
                    "SELECT entry, data, finished FROM history WHERE type = ?1 AND id = ?2 AND season = ?3 AND episode = ?4 AND watched_at > ?5
                     ORDER BY watched_at DESC LIMIT 1",
                    params![key.kind.as_str(), key.id as i64, key.season, key.episode, now - SESSION_MS],
                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, bool>(2)?)),
                )
                .optional()?
                // Ok(entry): an earlier hand mark; Err(finished): a real viewing
                .map(|(entry, old, finished)| {
                    if serde_json::from_str::<WatchMeta>(&old).is_ok_and(|m| m.manual) { Ok(entry) } else { Err(finished) }
                });
            let seq = sync::next_seq(conn)?;
            match recent {
                Some(Ok(entry)) => {
                    conn.execute(
                        "UPDATE history SET finished = 1, data = ?1, watched_at = ?2, updated_at = MAX(?2, updated_at + 1), seq = ?3
                         WHERE entry = ?4",
                        params![data, now, seq, entry],
                    )?;
                }
                // Real viewings are never changed by a mark (unmarking could not undo it).
                Some(Err(true)) => {}
                None | Some(Err(false)) => {
                    conn.execute(
                        "INSERT INTO history (type, id, season, episode, position, duration, finished, data, watched_at, updated_at, seq)
                         VALUES (?1, ?2, ?3, ?4, 0, 0, 1, ?5, ?6, ?6, ?7)",
                        params![key.kind.as_str(), key.id as i64, key.season, key.episode, data, now, seq],
                    )?;
                    let entry = conn.last_insert_rowid();
                    let uid = format!("{}-{entry}", sync::install_id(conn)?);
                    conn.execute("UPDATE history SET uid = ?1 WHERE entry = ?2", params![uid, entry])?;
                }
            }
            Ok(())
        })
    }

    /// A viewing from an imported file, at the time the file gives: a `manual` entry like [`Self::history_mark`]'s.
    /// Nothing happens when the history already has this title within `SAME_MS` of that time.
    pub fn history_import(&self, key: &Key, meta: &WatchMeta, watched_at: i64) -> ApiResult<()> {
        const SAME_MS: i64 = 24 * 60 * 60 * 1000;
        let mut meta = meta.clone();
        meta.manual = true;
        let data = encode(&meta)?;
        let now = now_ms();
        self.write(|conn| {
            let there: bool = conn.query_row(
                "SELECT EXISTS (SELECT 1 FROM history WHERE type = ?1 AND id = ?2 AND season = ?3 AND episode = ?4 AND watched_at BETWEEN ?5 AND ?6)",
                params![key.kind.as_str(), key.id as i64, key.season, key.episode, watched_at - SAME_MS, watched_at + SAME_MS],
                |r| r.get(0),
            )?;
            if there {
                return Ok(());
            }
            let seq = sync::next_seq(conn)?;
            conn.execute(
                "INSERT INTO history (type, id, season, episode, position, duration, finished, data, watched_at, updated_at, seq)
                 VALUES (?1, ?2, ?3, ?4, 0, 0, 1, ?5, ?6, ?7, ?8)",
                params![key.kind.as_str(), key.id as i64, key.season, key.episode, data, watched_at, now, seq],
            )?;
            let entry = conn.last_insert_rowid();
            let uid = format!("{}-{entry}", sync::install_id(conn)?);
            conn.execute("UPDATE history SET uid = ?1 WHERE entry = ?2", params![uid, entry])?;
            Ok(())
        })
    }

    /// "Als ungesehen markieren": drops the `manual` history entries of a title (`season`/`episode`
    /// narrow it down); real watching stays.
    pub fn history_unmark(&self, kind: MediaType, id: u64, season: Option<u32>, episode: Option<u32>) -> ApiResult<()> {
        self.write(|c| {
            let mut stmt = c.prepare("SELECT entry, uid, updated_at, data, season, episode FROM history WHERE type = ?1 AND id = ?2")?;
            let rows = stmt
                .query_map(params![kind.as_str(), id as i64], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, u32>(4)?,
                        r.get::<_, u32>(5)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            for (entry, uid, at, data, s, e) in rows {
                let hit = season.is_none_or(|x| x == s) && episode.is_none_or(|x| x == e);
                if !hit || !serde_json::from_str::<WatchMeta>(&data).is_ok_and(|m| m.manual) {
                    continue;
                }
                c.execute("DELETE FROM history WHERE entry = ?1", [entry])?;
                if let Some(uid) = uid {
                    sync::tombstone(c, sync::HISTORY, &uid, now_ms().max(at))?;
                }
            }
            Ok(())
        })
    }

    /// Newest first.
    pub fn history_list(&self, limit: u32) -> ApiResult<Vec<HistoryRow>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT entry, type, id, season, episode, position, duration, finished, data, watched_at
                 FROM history ORDER BY watched_at DESC, entry DESC LIMIT ?1",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![limit], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, u32>(3)?,
                    r.get::<_, u32>(4)?,
                    r.get::<_, f64>(5)?,
                    r.get::<_, f64>(6)?,
                    r.get::<_, bool>(7)?,
                    r.get::<_, String>(8)?,
                    r.get::<_, i64>(9)?,
                ))
            })
            .map_err(db_err)?;
        let mut out = Vec::new();
        for row in rows {
            let (entry, kind, id, season, episode, position, duration, finished, data, watched_at) = row.map_err(db_err)?;
            let (Some(kind), Ok(meta)) = (MediaType::parse(&kind), serde_json::from_str::<WatchMeta>(&data)) else {
                continue;
            };
            out.push(HistoryRow {
                entry,
                key: Key { kind, id: id as u64, season, episode },
                position,
                duration,
                finished,
                meta,
                watched_at,
            });
        }
        Ok(out)
    }

    pub fn history_delete(&self, entry: i64) -> ApiResult<()> {
        self.write(|c| {
            let row: Option<(String, i64)> = c
                .query_row("SELECT uid, updated_at FROM history WHERE entry = ?1", [entry], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()?;
            let Some((uid, at)) = row else { return Ok(()) };
            c.execute("DELETE FROM history WHERE entry = ?1", [entry])?;
            sync::tombstone(c, sync::HISTORY, &uid, now_ms().max(at))
        })
    }

    pub fn history_clear(&self) -> ApiResult<()> {
        self.write(|c| {
            let newest: Option<i64> = c.query_row("SELECT MAX(updated_at) FROM history", [], |r| r.get(0))?;
            c.execute("DELETE FROM history", [])?;
            sync::tombstone(c, sync::HISTORY_ALL, "*", now_ms().max(newest.unwrap_or(0)))
        })
    }

    // ---------- provider health (scan order and skipping) ----------

    /// All rows whose key starts with `prefix` (`"movie:"` / `"tv:"`), keyed by the rest (provider id).
    pub fn health_all(&self, prefix: &str) -> ApiResult<HashMap<String, Health>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT key, fail_streak, avg_ms, last_try, last_error, last_reason
                 FROM provider_health WHERE substr(key, 1, ?1) = ?2",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![prefix.len() as i64, prefix], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    Health {
                        fail_streak: r.get(1)?,
                        avg_ms: r.get(2)?,
                        last_try: r.get(3)?,
                        last_error: r.get(4)?,
                        last_reason: r.get(5)?,
                    },
                ))
            })
            .map_err(db_err)?;
        let mut out = HashMap::new();
        for row in rows {
            let (key, health) = row.map_err(db_err)?;
            out.insert(key[prefix.len()..].to_string(), health);
        }
        Ok(out)
    }

    /// Adds the outcomes of one scan, keyed `"<movie|tv>:<provider id>"`.
    pub fn health_record(&self, outcomes: &[(String, Outcome)]) -> ApiResult<()> {
        let now = now_ms();
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(db_err)?;
        for (key, outcome) in outcomes {
            match outcome {
                Ok(ms) => tx.execute(
                    "INSERT INTO provider_health (key, ok, fail, fail_streak, avg_ms, last_ok, last_try, last_error)
                     VALUES (?1, 1, 0, 0, ?2, ?3, ?3, 0)
                     ON CONFLICT(key) DO UPDATE SET
                         ok = ok + 1, fail_streak = 0, avg_ms = (COALESCE(avg_ms, ?2) * 2 + ?2) / 3,
                         last_ok = ?3, last_try = ?3, last_error = 0, last_reason = NULL",
                    params![key, *ms as i64, now],
                ),
                Err((is_error, reason)) => tx.execute(
                    "INSERT INTO provider_health (key, ok, fail, fail_streak, last_try, last_error, last_reason)
                     VALUES (?1, 0, 1, 1, ?2, ?3, ?4)
                     ON CONFLICT(key) DO UPDATE SET
                         fail = fail + 1, fail_streak = fail_streak + 1, last_try = ?2, last_error = ?3, last_reason = ?4",
                    params![key, now, is_error, reason],
                ),
            }
            .map_err(db_err)?;
        }
        tx.commit().map_err(db_err)
    }
}

/// One scan outcome of a provider: `Ok(ms)` = stream found after `ms`, `Err((is_error, reason))` = none
/// (`is_error`: the page was unreachable, not just without a stream).
pub type Outcome = Result<u64, (bool, Option<String>)>;

/// What the scans so far say about one provider (per media type). The table also counts `ok` / `fail`
/// and keeps `last_ok` for looking at it by hand.
#[derive(Debug, Clone, Default)]
pub struct Health {
    /// Scans without a stream since the last one with a stream.
    pub fail_streak: u32,
    /// Smoothed time until the stream was captured.
    pub avg_ms: Option<i64>,
    pub last_try: i64,
    /// The last failure was an unreachable page (`error`), not a page without stream (`no_stream`).
    pub last_error: bool,
    pub last_reason: Option<String>,
}

/// A movie (`season = episode = 0`) or one episode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Key {
    pub kind: MediaType,
    pub id: u64,
    pub season: u32,
    pub episode: u32,
}

#[derive(Debug, Clone)]
pub struct ProgressRow {
    pub key: Key,
    pub position: f64,
    pub duration: f64,
    pub finished: bool,
    pub hidden: bool,
    pub meta: WatchMeta,
    pub updated_at: i64,
}

#[derive(Debug, Clone)]
pub struct HistoryRow {
    pub entry: i64,
    pub key: Key,
    pub position: f64,
    pub duration: f64,
    pub finished: bool,
    pub meta: WatchMeta,
    pub watched_at: i64,
}

/// Learned intros ([`crate::detect`]): audio fingerprints per episode (expire) and the intro found.
#[cfg_attr(not(test), allow(dead_code))]
impl Db {
    pub fn print_put(&self, kind: MediaType, id: u64, season: u32, episode: u32, data: &[u8], at: i64) -> ApiResult<()> {
        self.lock()
            .execute(
                "INSERT INTO intro_prints (type, id, season, episode, data, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(type, id, season, episode) DO UPDATE SET data = excluded.data, created_at = excluded.created_at",
                params![kind.as_str(), id as i64, season, episode, data, at],
            )
            .map_err(db_err)?;
        Ok(())
    }

    /// Stored prints of one season: (episode, data).
    pub fn prints_season(&self, kind: MediaType, id: u64, season: u32) -> ApiResult<Vec<(u32, Vec<u8>)>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare("SELECT episode, data FROM intro_prints WHERE type = ?1 AND id = ?2 AND season = ?3 ORDER BY episode")
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![kind.as_str(), id as i64, season], |r| Ok((r.get::<_, u32>(0)?, r.get::<_, Vec<u8>>(1)?)))
            .map_err(db_err)?;
        rows.collect::<Result<_, _>>().map_err(db_err)
    }

    /// Drops prints made before `before` (ms); returns how many.
    pub fn prints_prune(&self, before: i64) -> ApiResult<usize> {
        self.lock().execute("DELETE FROM intro_prints WHERE created_at < ?1", params![before]).map_err(db_err)
    }

    /// Saves an intro unless the episode already has one found with higher confidence.
    pub fn intro_put(&self, kind: MediaType, id: u64, season: u32, episode: u32, intro: &crate::detect::Intro, at: i64) -> ApiResult<()> {
        self.lock()
            .execute(
                "INSERT INTO intros (type, id, season, episode, start_s, end_s, confidence, partner, found_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(type, id, season, episode) DO UPDATE SET start_s = excluded.start_s, end_s = excluded.end_s,
                     confidence = excluded.confidence, partner = excluded.partner, found_at = excluded.found_at
                 WHERE excluded.confidence >= intros.confidence",
                params![kind.as_str(), id as i64, season, episode, intro.start, intro.end, intro.confidence, intro.partner, at],
            )
            .map_err(db_err)?;
        Ok(())
    }

    pub fn intro_get(&self, kind: MediaType, id: u64, season: u32, episode: u32) -> ApiResult<Option<crate::detect::Intro>> {
        let row = self.lock().query_row(
            "SELECT start_s, end_s, confidence, partner FROM intros WHERE type = ?1 AND id = ?2 AND season = ?3 AND episode = ?4",
            params![kind.as_str(), id as i64, season, episode],
            |r| Ok(crate::detect::Intro { start: r.get(0)?, end: r.get(1)?, confidence: r.get(2)?, partner: r.get(3)? }),
        );
        match row {
            Ok(intro) => Ok(Some(intro)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(db_err(e)),
        }
    }
}

/// Learned credits ([`crate::detect`]): one row per checked title, `start_s` NULL when none was found.
impl Db {
    pub fn credits_put(&self, kind: MediaType, id: u64, season: u32, episode: u32, found: Option<&crate::detect::Credits>, at: i64) -> ApiResult<()> {
        self.lock()
            .execute(
                "INSERT OR REPLACE INTO learned_credits (type, id, season, episode, start_s, end_s, confidence, checked_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![kind.as_str(), id as i64, season, episode, found.map(|c| c.start), found.map(|c| c.end), found.map_or(0.0, |c| c.confidence), at],
            )
            .map(|_| ())
            .map_err(db_err)
    }

    /// `None`: not checked yet; `Some(None)`: checked at `checked_at` (ms), nothing found.
    pub fn credits_get(&self, kind: MediaType, id: u64, season: u32, episode: u32) -> ApiResult<Option<(Option<crate::detect::Credits>, i64)>> {
        let row = self.lock().query_row(
            "SELECT start_s, end_s, confidence, checked_at FROM learned_credits WHERE type = ?1 AND id = ?2 AND season = ?3 AND episode = ?4",
            params![kind.as_str(), id as i64, season, episode],
            |r| {
                let (start, end): (Option<f64>, Option<f64>) = (r.get(0)?, r.get(1)?);
                let found = start.zip(end).map(|(start, end)| crate::detect::Credits { start, end, confidence: r.get(2).unwrap_or(0.0) });
                Ok((found, r.get(3)?))
            },
        );
        match row {
            Ok(v) => Ok(Some(v)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(db_err(e)),
        }
    }
}

fn encode(meta: &WatchMeta) -> ApiResult<String> {
    serde_json::to_string(meta).map_err(|_| ApiError::internal("could not encode item"))
}

pub(crate) fn db_err(e: rusqlite::Error) -> ApiError {
    eprintln!("database error: {e}");
    ApiError::internal("database error")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn health_counts_streaks_per_media_type() {
        let db = Db::open(Path::new(":memory:")).expect("in-memory db");
        let rec = |key: &str, outcome: Outcome| db.health_record(&[(key.to_string(), outcome)]).unwrap();
        rec("movie:a", Ok(900));
        rec("movie:a", Ok(300));
        rec("movie:b", Err((false, None)));
        db.health_record(&[
            ("movie:b".to_string(), Err((true, Some("provider host not found".to_string())))),
            ("tv:a".to_string(), Err((false, Some("hint".to_string())))),
        ])
        .unwrap();

        let movie = db.health_all("movie:").unwrap();
        assert_eq!(movie.len(), 2);
        assert_eq!((movie["a"].fail_streak, movie["a"].avg_ms), (0, Some(700)));
        assert_eq!((movie["b"].fail_streak, movie["b"].last_error), (2, true));
        assert_eq!(movie["b"].last_reason.as_deref(), Some("provider host not found"));

        // a stream ends the streak and clears the reason
        rec("movie:b", Ok(1200));
        let b = &db.health_all("movie:").unwrap()["b"];
        assert_eq!((b.fail_streak, b.avg_ms, b.last_error, b.last_reason.as_deref()), (0, Some(1200), false, None));

        let tv = db.health_all("tv:").unwrap();
        assert_eq!((tv.len(), tv["a"].fail_streak), (1, 1));
    }
}

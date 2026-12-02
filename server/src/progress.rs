//! Watch progress, "Weiterschauen", history and "Neue Folgen".

use std::collections::{HashMap, HashSet};

use axum::{
    Json,
    body::Bytes,
    extract::{Path, Query, State},
    http::StatusCode,
};
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    api::{AppState, Params, St, media_type, numeric_id, title_ref},
    db::{Db, Key, Table, now_ms},
    error::{ApiError, ApiResult},
    model::{self, Item, MediaType, WatchMeta},
    scan::iso,
    tmdb::TTL_SHOW,
};

/// Below this a position counts as "just opened": no history entry, no "Weiterschauen" for movies.
const MIN_WATCHED_S: f64 = 30.0;
const CONTINUE_MAX: usize = 20;
const HISTORY_MAX: u32 = 500;
const NEW_SERIES_MAX: usize = 60;
/// Episodes that aired within this many days count as new.
const NEW_WINDOW_DAYS: i64 = 30;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;

/// ≥ 90 % watched, or less than 3 minutes left (only for titles of 10 minutes or more).
fn is_finished(position: f64, duration: f64) -> bool {
    duration > 0.0 && (position >= 0.9 * duration || (duration >= 600.0 && duration - position < 180.0))
}

fn key_of(ty: &str, id: &str, q: &HashMap<String, String>) -> ApiResult<Key> {
    let t = title_ref(ty, id, q)?;
    let (season, episode) = t.episode.unwrap_or((0, 0));
    Ok(Key { kind: t.kind, id: t.id, season, episode })
}

fn episode_of(key: &Key) -> (Option<u32>, Option<u32>) {
    match key.kind {
        MediaType::Movie => (None, None),
        MediaType::Tv => (Some(key.season), Some(key.episode)),
    }
}

fn meta_from(body: &[u8], key: &Key) -> ApiResult<WatchMeta> {
    let mut meta: WatchMeta =
        serde_json::from_slice(body).map_err(|e| ApiError::bad_request(format!("invalid body: {e}")))?;
    // The path is authoritative for the title.
    meta.item.kind = key.kind;
    meta.item.id = key.id;
    meta.clean();
    Ok(meta)
}

// ---------- history settings ----------

/// `GET/PUT /api/history/settings`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct HistorySettings {
    /// No history entries (and so no statistics) while on; the resume position is still saved.
    #[serde(default)]
    pub paused: bool,
    /// "Weiterschauen" leaves out titles not played for this many days (0 = never). They stay stored.
    #[serde(default)]
    pub continue_days: u32,
}

const HISTORY_SETTINGS_KEY: &str = "history";
const CONTINUE_DAYS: [u32; 3] = [0, 30, 90];

pub fn load_history_settings(db: &Db) -> HistorySettings {
    db.blob_get(Table::Settings, HISTORY_SETTINGS_KEY)
        .ok()
        .flatten()
        .and_then(|d| serde_json::from_str::<HistorySettings>(&d).ok())
        .filter(|s| CONTINUE_DAYS.contains(&s.continue_days))
        .unwrap_or_default()
}

pub async fn history_settings_get(State(st): St) -> ApiResult<Json<HistorySettings>> {
    Ok(Json(load_history_settings(&st.db)))
}

pub async fn history_settings_put(State(st): St, body: Bytes) -> ApiResult<StatusCode> {
    let s: HistorySettings =
        serde_json::from_slice(&body).map_err(|e| ApiError::bad_request(format!("invalid body: {e}")))?;
    if !CONTINUE_DAYS.contains(&s.continue_days) {
        return Err(ApiError::bad_request("continue_days must be 0, 30 or 90"));
    }
    let data = serde_json::to_string(&s).map_err(|_| ApiError::internal("could not encode settings"))?;
    st.db.blob_put(Table::Settings, HISTORY_SETTINGS_KEY, &data)?;
    Ok(StatusCode::NO_CONTENT)
}

/// A history entry, unless the history is paused.
fn history_add(db: &Db, key: &Key, position: f64, duration: f64, finished: bool, meta: &WatchMeta) -> ApiResult<()> {
    if load_history_settings(db).paused {
        return Ok(());
    }
    db.history_touch(key, position, duration, finished, meta)
}

/// Still under "Weiterschauen" with the setting `continue_days` (0 = always).
fn recent_enough(updated_at: i64, now: i64, days: u32) -> bool {
    days == 0 || updated_at >= now - i64::from(days) * DAY_MS
}

// ---------- progress ----------

#[derive(Serialize)]
pub struct Progress {
    #[serde(rename = "type")]
    kind: MediaType,
    id: u64,
    season: Option<u32>,
    episode: Option<u32>,
    position: f64,
    duration: f64,
    finished: bool,
    updated_at: String,
}

pub async fn of_title(State(st): St, Path((ty, id)): Path<(String, String)>) -> ApiResult<Json<Vec<Progress>>> {
    let kind = media_type(&ty)?;
    let id = numeric_id(&id)?;
    let rows = st.db.progress_of(kind, id)?;
    Ok(Json(
        rows.into_iter()
            .map(|r| {
                let (season, episode) = episode_of(&r.key);
                Progress {
                    kind: r.key.kind,
                    id: r.key.id,
                    season,
                    episode,
                    position: r.position,
                    duration: r.duration,
                    finished: r.finished,
                    updated_at: iso(r.updated_at),
                }
            })
            .collect(),
    ))
}

#[derive(Deserialize)]
struct ProgressBody {
    position: f64,
    duration: f64,
    #[serde(flatten)]
    meta: WatchMeta,
}

pub async fn put(
    State(st): St,
    Path((ty, id)): Path<(String, String)>,
    Query(q): Params,
    body: Bytes,
) -> ApiResult<StatusCode> {
    let key = key_of(&ty, &id, &q)?;
    let mut b: ProgressBody =
        serde_json::from_slice(&body).map_err(|e| ApiError::bad_request(format!("invalid body: {e}")))?;
    let valid = |v: f64| v.is_finite() && (0.0..=172_800.0).contains(&v);
    if !valid(b.position) || !valid(b.duration) {
        return Err(ApiError::bad_request("'position' and 'duration' must be seconds between 0 and 48 h"));
    }
    b.meta.item.kind = key.kind;
    b.meta.item.id = key.id;
    b.meta.manual = false;
    b.meta.prior = None;
    b.meta.clean();
    let position = if b.duration > 0.0 { b.position.min(b.duration) } else { b.position };
    let finished = is_finished(position, b.duration);
    st.db.progress_put(&key, position, b.duration, finished, &b.meta)?;
    // An episode shows under "Weiterschauen" from the first second, so it belongs in the history too.
    if finished || position >= MIN_WATCHED_S || key.kind == MediaType::Tv {
        history_add(&st.db, &key, position, b.duration, finished, &b.meta)?;
    }
    if key.kind == MediaType::Tv {
        // Playing from a season pack: get the next episode's file ready for auto-next.
        tokio::spawn(crate::torrent::on_progress(st.clone(), key.id, key.season, key.episode, position, b.duration));
    }
    Ok(StatusCode::NO_CONTENT)
}

/// What `/api/watched/{type}/{id}` covers: a movie or one episode (`?s=&e=`), a whole season (`?s=`)
/// or a whole series (no `s`/`e`).
enum Scope {
    One(Key),
    Season(u64, u32),
    Series(u64),
}

fn scope_of(ty: &str, id: &str, q: &HashMap<String, String>) -> ApiResult<Scope> {
    let kind = media_type(ty)?;
    if kind == MediaType::Movie || q.contains_key("e") {
        return Ok(Scope::One(key_of(ty, id, q)?));
    }
    let id = numeric_id(id)?;
    match q.get("s") {
        None => Ok(Scope::Series(id)),
        Some(s) => match s.parse::<u32>() {
            Ok(s) if (1..=1000).contains(&s) => Ok(Scope::Season(id, s)),
            _ => Err(ApiError::bad_request("'s' must be a season number")),
        },
    }
}

/// "Als gesehen markieren" by hand: finished progress plus a `manual` history entry (no watch time).
fn mark_one(db: &Db, key: &Key, meta: &WatchMeta) -> ApiResult<()> {
    let mut meta = meta.clone();
    meta.manual = true;
    db.progress_mark_watched(key, &meta)?;
    if !load_history_settings(db).paused {
        db.history_mark(key, &meta)?;
    }
    Ok(())
}

/// The aired episodes of `season`, in order, with name and still for the history.
async fn aired_episodes(st: &AppState, id: u64, season: u32) -> ApiResult<Vec<(u32, Option<String>, Option<String>)>> {
    let today = iso(now_ms());
    let eps = season_episodes(st, id, season).await?;
    Ok(eps
        .iter()
        .filter(|x| x.get("air_date").and_then(Value::as_str).is_some_and(|d| d.len() >= 10 && d[..10] <= today[..10]))
        .filter_map(|x| {
            let n = num(x, "episode_number")?;
            let name = x.get("name").and_then(Value::as_str).map(str::to_owned);
            Some((n, name, model::image("w300", x, "still_path")))
        })
        .collect())
}

pub async fn watched(
    State(st): St,
    Path((ty, id)): Path<(String, String)>,
    Query(q): Params,
    body: Bytes,
) -> ApiResult<StatusCode> {
    let (id, seasons) = match scope_of(&ty, &id, &q)? {
        Scope::One(key) => {
            mark_one(&st.db, &key, &meta_from(&body, &key)?)?;
            crate::reco::invalidate();
            return Ok(StatusCode::NO_CONTENT);
        }
        Scope::Season(id, s) => (id, vec![s]),
        Scope::Series(id) => (id, show(&st, id).await?.seasons.into_iter().map(|(s, _)| s).collect()),
    };
    let base = meta_from(&body, &Key { kind: MediaType::Tv, id, season: 0, episode: 0 })?;
    for season in seasons {
        // in episode order, so the newest mark is the furthest episode
        for (episode, name, still) in aired_episodes(&st, id, season).await? {
            let meta = WatchMeta { episode_name: name, still, ..base.clone() };
            mark_one(&st.db, &Key { kind: MediaType::Tv, id, season, episode }, &meta)?;
        }
    }
    crate::reco::invalidate();
    Ok(StatusCode::NO_CONTENT)
}

pub async fn unwatched(State(st): St, Path((ty, id)): Path<(String, String)>, Query(q): Params) -> ApiResult<StatusCode> {
    unmark(&st.db, scope_of(&ty, &id, &q)?)?;
    crate::reco::invalidate();
    Ok(StatusCode::NO_CONTENT)
}

/// Not watched: undoes only what hand marks set (progress and history); real viewings and resume points stay.
fn unmark(db: &Db, scope: Scope) -> ApiResult<()> {
    match scope {
        Scope::One(key) => {
            db.progress_unmark(&key)?;
            let (s, e) = episode_of(&key);
            db.history_unmark(key.kind, key.id, s, e)?;
        }
        Scope::Season(id, season) => {
            for r in db.progress_of(MediaType::Tv, id)?.into_iter().filter(|r| r.key.season == season) {
                db.progress_unmark(&r.key)?;
            }
            db.history_unmark(MediaType::Tv, id, Some(season), None)?;
        }
        Scope::Series(id) => {
            for r in db.progress_of(MediaType::Tv, id)? {
                db.progress_unmark(&r.key)?;
            }
            db.history_unmark(MediaType::Tv, id, None, None)?;
        }
    }
    Ok(())
}

// ---------- TMDB show data (6 h cache) ----------

struct Show {
    /// (season_number, episode_count), without specials.
    seasons: Vec<(u32, u32)>,
    /// (season, episode, air_date) of the newest aired episode.
    last_aired: Option<(u32, u32, String)>,
}

fn num(v: &Value, key: &str) -> Option<u32> {
    v.get(key).and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok())
}

async fn show(st: &AppState, id: u64) -> ApiResult<Show> {
    let v = st.tmdb.get(&format!("/tv/{id}"), &[], Some(TTL_SHOW)).await?;
    let seasons = v
        .get("seasons")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|s| Some((num(s, "season_number")?, num(s, "episode_count").unwrap_or(0))))
                .filter(|(n, _)| *n != 0)
                .collect()
        })
        .unwrap_or_default();
    let last_aired = v.get("last_episode_to_air").and_then(|e| {
        let date = e.get("air_date").and_then(Value::as_str).filter(|d| d.len() >= 10)?;
        Some((num(e, "season_number")?, num(e, "episode_number")?, date[..10].to_owned()))
    });
    Ok(Show { seasons, last_aired })
}

/// (season, episode) of the newest aired episode of a series.
pub(crate) async fn last_aired(st: &AppState, id: u64) -> ApiResult<Option<(u32, u32)>> {
    Ok(show(st, id).await?.last_aired.map(|(s, e, _)| (s, e)))
}

pub(crate) async fn season_episodes(st: &AppState, id: u64, season: u32) -> ApiResult<Vec<Value>> {
    let v = st.tmdb.get(&format!("/tv/{id}/season/{season}"), &[], Some(TTL_SHOW)).await?;
    Ok(v.get("episodes").and_then(Value::as_array).cloned().unwrap_or_default())
}

impl Show {
    /// The episode after `(s, e)`, if it has aired already.
    fn next(&self, s: u32, e: u32) -> Option<(u32, u32)> {
        if s == 0 {
            return None;
        }
        let count = self.seasons.iter().find(|(n, _)| *n == s).map(|(_, c)| *c)?;
        let cand = if e < count {
            (s, e + 1)
        } else {
            let n = self.seasons.iter().filter(|(n, c)| *n > s && *c > 0).map(|(n, _)| *n).min()?;
            (n, 1)
        };
        let (ls, le, _) = self.last_aired.as_ref()?;
        (cand <= (*ls, *le)).then_some(cand)
    }
}

// ---------- continue watching ----------

#[derive(Serialize)]
pub struct ContinueEntry {
    item: Item,
    season: Option<u32>,
    episode: Option<u32>,
    episode_name: Option<String>,
    still: Option<String>,
    position: f64,
    duration: f64,
    up_next: bool,
    updated_at: String,
}

pub async fn continue_list(State(st): St) -> ApiResult<Json<Vec<ContinueEntry>>> {
    let rows = st.db.progress_all()?;
    let (days, now) = (load_history_settings(&st.db).continue_days, now_ms());
    let by_key: HashMap<Key, (f64, f64, bool)> =
        rows.iter().map(|r| (r.key, (r.position, r.duration, r.finished))).collect();
    let mut seen = HashSet::new();
    let latest: Vec<_> = rows
        .iter()
        .filter(|r| seen.insert((r.key.kind, r.key.id)))
        .filter(|r| !r.hidden && recent_enough(r.updated_at, now, days))
        // finished or barely started films never show up, so they must not use up the slots below
        .filter(|r| !matches!(r.key.kind, MediaType::Movie) || (!r.finished && r.position >= MIN_WATCHED_S))
        .take(CONTINUE_MAX * 2)
        .collect();

    let (app, by_key): (&AppState, _) = (&st, &by_key);
    let entries = join_all(latest.into_iter().map(|r| async move {
        let base = ContinueEntry {
            item: r.meta.item.clone(),
            season: None,
            episode: None,
            episode_name: r.meta.episode_name.clone(),
            still: r.meta.still.clone(),
            position: r.position,
            duration: r.duration,
            up_next: false,
            updated_at: iso(r.updated_at),
        };
        match r.key.kind {
            MediaType::Movie => (!r.finished && r.position >= MIN_WATCHED_S).then_some(base),
            MediaType::Tv if !r.finished => Some(ContinueEntry {
                season: Some(r.key.season),
                episode: Some(r.key.episode),
                // barely started: show it as the next episode rather than at 0 %
                up_next: r.position < MIN_WATCHED_S,
                ..base
            }),
            MediaType::Tv => {
                let show = show(app, r.key.id).await.ok()?;
                let (mut s, mut e) = show.next(r.key.season, r.key.episode)?;
                // skip episodes that are already marked as watched (a whole series can be marked)
                for _ in 0..5000 {
                    match by_key.get(&Key { season: s, episode: e, ..r.key }) {
                        Some((_, _, true)) => (s, e) = show.next(s, e)?,
                        _ => break,
                    }
                }
                let own = by_key.get(&Key { season: s, episode: e, ..r.key });
                let (position, duration) = own.map(|(p, d, _)| (*p, *d)).unwrap_or((0.0, 0.0));
                let eps = season_episodes(app, r.key.id, s).await.unwrap_or_default();
                let ep = eps.iter().find(|x| num(x, "episode_number") == Some(e));
                Some(ContinueEntry {
                    season: Some(s),
                    episode: Some(e),
                    episode_name: ep.and_then(|x| x.get("name")).and_then(Value::as_str).map(str::to_owned),
                    still: ep.and_then(|x| model::image("w300", x, "still_path")),
                    position,
                    duration,
                    up_next: position < MIN_WATCHED_S,
                    ..base
                })
            }
        }
    }))
    .await;
    let mut out: Vec<ContinueEntry> = entries.into_iter().flatten().take(CONTINUE_MAX).collect();
    crate::api::localize(&st.tmdb, out.iter_mut().map(|e| &mut e.item).collect()).await;
    Ok(Json(out))
}

pub async fn continue_hide(State(st): St, Path((ty, id)): Path<(String, String)>) -> ApiResult<StatusCode> {
    let kind = media_type(&ty)?;
    let id = numeric_id(&id)?;
    st.db.progress_hide(kind, id)?;
    Ok(StatusCode::NO_CONTENT)
}

// ---------- history ----------

#[derive(Serialize)]
pub struct HistoryEntry {
    entry: i64,
    item: Item,
    season: Option<u32>,
    episode: Option<u32>,
    episode_name: Option<String>,
    still: Option<String>,
    position: f64,
    duration: f64,
    finished: bool,
    /// Marked as watched by hand: counts as watched, never as watch time.
    manual: bool,
    watched_at: String,
}

fn history_entries(rows: Vec<crate::db::HistoryRow>) -> Vec<HistoryEntry> {
    rows.into_iter()
            .map(|r| {
                let (season, episode) = episode_of(&r.key);
                HistoryEntry {
                    entry: r.entry,
                    item: r.meta.item,
                    season,
                    episode,
                    episode_name: r.meta.episode_name,
                    still: r.meta.still,
                    position: r.position,
                    duration: r.duration,
                    finished: r.finished,
                    manual: r.meta.manual,
                    watched_at: iso(r.watched_at),
                }
            })
            .collect()
}

pub async fn history(State(st): St) -> ApiResult<Json<Vec<HistoryEntry>>> {
    let mut out = history_entries(st.db.history_list(HISTORY_MAX)?);
    crate::api::localize(&st.tmdb, out.iter_mut().map(|e| &mut e.item).collect()).await;
    Ok(Json(out))
}

#[derive(Serialize)]
pub struct HistoryAll {
    total: usize,
    entries: Vec<HistoryEntry>,
}

/// `GET /api/history/stats[?since=<unix ms>]`: every history entry (no 500 cap), newest first, for the statistics.
/// Titles as stored when watched (no TMDB calls, so a long history answers quickly).
pub async fn history_stats(State(st): St, Query(q): Params) -> ApiResult<Json<HistoryAll>> {
    let since = match q.get("since") {
        Some(v) => v.parse::<i64>().map_err(|_| ApiError::bad_request("'since' must be unix milliseconds"))?,
        None => 0,
    };
    let rows: Vec<_> = st.db.history_list(u32::MAX)?.into_iter().filter(|r| r.watched_at >= since).collect();
    let entries = history_entries(rows);
    Ok(Json(HistoryAll { total: entries.len(), entries }))
}

pub async fn history_delete(State(st): St, Path(entry): Path<String>) -> ApiResult<StatusCode> {
    let entry = numeric_id(&entry)?;
    st.db.history_delete(entry as i64)?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn history_clear(State(st): St) -> ApiResult<StatusCode> {
    st.db.history_clear()?;
    Ok(StatusCode::NO_CONTENT)
}

// ---------- new episodes ----------

#[derive(Serialize)]
pub struct NewEpisode {
    item: Item,
    season: u32,
    episode: u32,
    name: String,
    still: Option<String>,
    air_date: String,
    /// New episodes of this series, this one included.
    count: usize,
}

pub async fn new_episodes(State(st): St) -> ApiResult<Json<Vec<NewEpisode>>> {
    // Series from the history (newest first, with the furthest episode seen), then the watchlist.
    let mut order: Vec<u64> = Vec::new();
    let mut series: HashMap<u64, (Item, (u32, u32))> = HashMap::new();
    for r in st.db.progress_all()?.into_iter().filter(|r| r.key.kind == MediaType::Tv) {
        let here = (r.key.season, r.key.episode);
        series
            .entry(r.key.id)
            .and_modify(|(_, furthest)| *furthest = (*furthest).max(here))
            .or_insert_with(|| {
                order.push(r.key.id);
                (r.meta.item.clone(), here)
            });
    }
    for item in st.db.list()?.into_iter().filter(|i| i.kind == MediaType::Tv) {
        if let std::collections::hash_map::Entry::Vacant(slot) = series.entry(item.id) {
            order.push(item.id);
            slot.insert((item, (0, 0)));
        }
    }
    order.truncate(NEW_SERIES_MAX);

    let now = now_ms();
    let today = iso(now)[..10].to_owned();
    let from = iso(now - NEW_WINDOW_DAYS * DAY_MS)[..10].to_owned();
    let found = join_all(order.into_iter().filter_map(|id| series.remove(&id).map(|s| (id, s))).map(
        |(id, (item, after))| {
            let (st, today, from): (&AppState, _, _) = (&st, &today, &from);
            async move {
                let show = show(st, id).await.ok()?;
                let (ls, le, date) = show.last_aired?;
                if date < *from {
                    return None;
                }
                let eps = season_episodes(st, id, ls).await.ok()?;
                let fresh: Vec<(u32, &Value, &str)> = eps
                    .iter()
                    .filter_map(|x| {
                        let n = num(x, "episode_number")?;
                        let d = x.get("air_date").and_then(Value::as_str)?;
                        (n <= le && (ls, n) > after && d >= from.as_str() && d <= today.as_str()).then_some((n, x, d))
                    })
                    .collect();
                let (n, first, d) = *fresh.iter().min_by_key(|(n, _, _)| *n)?;
                Some(NewEpisode {
                    item,
                    season: ls,
                    episode: n,
                    name: first.get("name").and_then(Value::as_str).unwrap_or_default().to_owned(),
                    still: model::image("w300", first, "still_path"),
                    air_date: d.to_owned(),
                    count: fresh.len(),
                })
            }
        },
    ))
    .await;
    let mut out: Vec<NewEpisode> = found.into_iter().flatten().collect();
    out.sort_by(|a, b| b.air_date.cmp(&a.air_date));
    Ok(Json(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn movie(id: u64) -> (Key, WatchMeta) {
        let key = Key { kind: MediaType::Movie, id, season: 0, episode: 0 };
        let item = serde_json::json!({"id": id, "type": "movie", "title": format!("T{id}"), "year": null,
            "poster": null, "backdrop": null, "rating": null, "overview": ""});
        let body = serde_json::to_vec(&serde_json::json!({ "item": item })).unwrap();
        (key, meta_from(&body, &key).unwrap())
    }

    fn episode(id: u64, season: u32, episode: u32) -> (Key, WatchMeta) {
        let key = Key { kind: MediaType::Tv, id, season, episode };
        let item = serde_json::json!({"id": id, "type": "tv", "title": format!("S{id}"), "year": null,
            "poster": null, "backdrop": null, "rating": null, "overview": ""});
        let body = serde_json::to_vec(&serde_json::json!({ "item": item })).unwrap();
        (key, meta_from(&body, &key).unwrap())
    }

    fn mem() -> Db {
        Db::open(std::path::Path::new(":memory:")).unwrap()
    }

    #[test]
    fn unmark_restores_real_viewing_and_position() {
        let db = mem();
        // A movie watched for real up to 40 min, then marked and unmarked.
        let (k, m) = movie(7);
        db.progress_put(&k, 2400.0, 5400.0, false, &m).unwrap();
        history_add(&db, &k, 2400.0, 5400.0, false, &m).unwrap();
        mark_one(&db, &k, &m).unwrap();
        let marked = db.progress_of(MediaType::Movie, 7).unwrap();
        assert!(marked[0].finished && marked[0].meta.manual);
        unmark(&db, Scope::One(k)).unwrap();
        let rows = db.progress_of(MediaType::Movie, 7).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!((rows[0].position, rows[0].duration, rows[0].finished), (2400.0, 5400.0, false));
        assert!(!rows[0].meta.manual && rows[0].meta.prior.is_none());
        let hist = history_entries(db.history_list(u32::MAX).unwrap());
        assert_eq!(hist.len(), 1);
        assert!(!hist[0].manual && !hist[0].finished && hist[0].position == 2400.0);

        // A series: one episode with a resume point, one finished for real, the series marked and unmarked.
        let (e1, m1) = episode(5, 1, 1);
        db.progress_put(&e1, 3000.0, 3000.0, true, &m1).unwrap();
        history_add(&db, &e1, 3000.0, 3000.0, true, &m1).unwrap();
        let (e2, m2) = episode(5, 1, 2);
        db.progress_put(&e2, 600.0, 3000.0, false, &m2).unwrap();
        history_add(&db, &e2, 600.0, 3000.0, false, &m2).unwrap();
        for e in 1..=3 {
            let (k, m) = episode(5, 1, e);
            mark_one(&db, &k, &m).unwrap();
        }
        unmark(&db, Scope::Series(5)).unwrap();
        let rows = db.progress_of(MediaType::Tv, 5).unwrap();
        assert_eq!(rows.len(), 2, "the mark-only episode goes, real progress stays");
        assert!(rows[0].finished && rows[0].position == 3000.0);
        assert!(!rows[1].finished && rows[1].position == 600.0);
        let hist: Vec<_> = history_entries(db.history_list(u32::MAX).unwrap()).into_iter().filter(|h| h.item.id == 5).collect();
        assert_eq!(hist.len(), 2);
        assert!(hist.iter().all(|h| !h.manual));
        assert_eq!(hist.iter().filter(|h| h.finished).count(), 1);
    }

    #[test]
    fn mark_season_and_unmark_it() {
        let db = mem();
        for e in 1..=3 {
            let (key, meta) = episode(9, 1, e);
            mark_one(&db, &key, &meta).unwrap();
        }
        let rows = db.progress_of(MediaType::Tv, 9).unwrap();
        assert_eq!(rows.len(), 3);
        assert!(rows.iter().all(|r| r.finished && r.key.season == 1));
        let hist = history_entries(db.history_list(u32::MAX).unwrap());
        assert_eq!(hist.len(), 3);
        assert!(hist.iter().all(|h| h.manual && h.finished && h.duration == 0.0 && h.position == 0.0));

        unmark(&db, Scope::Season(9, 1)).unwrap();
        assert!(db.progress_of(MediaType::Tv, 9).unwrap().is_empty());
        assert!(db.history_list(u32::MAX).unwrap().is_empty());
    }

    #[test]
    fn unmark_keeps_real_viewings() {
        let db = mem();
        let (k1, m1) = episode(4, 1, 1);
        history_add(&db, &k1, 1500.0, 1500.0, true, &m1).unwrap();
        let (k2, m2) = episode(4, 1, 2);
        mark_one(&db, &k2, &m2).unwrap();
        unmark(&db, Scope::Series(4)).unwrap();
        let hist = history_entries(db.history_list(u32::MAX).unwrap());
        assert_eq!(hist.len(), 1);
        assert!(!hist[0].manual && hist[0].episode == Some(1));
    }

    #[test]
    fn marks_add_no_watch_time_and_no_views() {
        let db = mem();
        // A real viewing, then the same movie marked by hand: the real entry and its time stay.
        let (k1, m1) = movie(1);
        history_add(&db, &k1, 6000.0, 6000.0, true, &m1).unwrap();
        mark_one(&db, &k1, &m1).unwrap();
        // Another movie only marked.
        let (k2, m2) = movie(2);
        mark_one(&db, &k2, &m2).unwrap();

        let hist = history_entries(db.history_list(u32::MAX).unwrap());
        assert_eq!(hist.len(), 2);
        let real: Vec<_> = hist.iter().filter(|h| !h.manual).collect();
        assert_eq!(real.len(), 1);
        assert_eq!(real[0].item.id, 1);
        // Watch time as the stats count it: manual entries add nothing.
        let secs: f64 = hist.iter().filter(|h| !h.manual).map(|h| if h.finished { h.duration } else { h.position }).sum();
        assert_eq!(secs, 6000.0);
        let manual_secs: f64 = hist.iter().filter(|h| h.manual).map(|h| h.duration.max(h.position)).sum();
        assert_eq!(manual_secs, 0.0);
        // Views: finished and not marked by hand.
        assert_eq!(hist.iter().filter(|h| h.finished && !h.manual).count(), 1);
        // Both count as watched titles.
        assert_eq!(hist.iter().filter(|h| h.finished).count(), 2);
    }

    #[test]
    fn whole_history_beyond_500() {
        let db = Db::open(std::path::Path::new(":memory:")).unwrap();
        for id in 1..=620 {
            let (key, meta) = movie(id);
            history_add(&db, &key, 100.0, 200.0, false, &meta).unwrap();
        }
        assert_eq!(db.history_list(HISTORY_MAX).unwrap().len(), 500);
        let all = history_entries(db.history_list(u32::MAX).unwrap());
        assert_eq!(all.len(), 620);
    }

    #[test]
    fn paused_history_keeps_the_position() {
        let db = Db::open(std::path::Path::new(":memory:")).unwrap();
        let (key, meta) = movie(7);
        let on = HistorySettings { paused: true, continue_days: 0 };
        db.blob_put(Table::Settings, HISTORY_SETTINGS_KEY, &serde_json::to_string(&on).unwrap()).unwrap();
        assert!(load_history_settings(&db).paused);
        db.progress_put(&key, 300.0, 6000.0, false, &meta).unwrap();
        history_add(&db, &key, 300.0, 6000.0, false, &meta).unwrap();
        assert!(db.history_list(HISTORY_MAX).unwrap().is_empty(), "nothing in the history");
        assert_eq!(db.progress_all().unwrap()[0].position, 300.0, "the resume position is saved");
        let off = serde_json::to_string(&HistorySettings::default()).unwrap();
        db.blob_put(Table::Settings, HISTORY_SETTINGS_KEY, &off).unwrap();
        history_add(&db, &key, 300.0, 6000.0, false, &meta).unwrap();
        assert_eq!(db.history_list(HISTORY_MAX).unwrap().len(), 1);
    }

    #[test]
    fn continue_leaves_out_old_titles() {
        let now = 1_000 * DAY_MS;
        assert!(recent_enough(now - 400 * DAY_MS, now, 0), "never: everything stays");
        assert!(recent_enough(now - 29 * DAY_MS, now, 30));
        assert!(!recent_enough(now - 31 * DAY_MS, now, 30));
        assert!(recent_enough(now - 31 * DAY_MS, now, 90));
        let db = Db::open(std::path::Path::new(":memory:")).unwrap();
        db.blob_put(Table::Settings, HISTORY_SETTINGS_KEY, r#"{"paused":false,"continue_days":45}"#).unwrap();
        assert_eq!(load_history_settings(&db), HistorySettings::default(), "an unknown value counts as never");
    }

    #[test]
    fn finished_rule() {
        assert!(!is_finished(0.0, 0.0));
        assert!(!is_finished(600.0, 2700.0));
        assert!(is_finished(2430.0, 2700.0)); // 90 %
        assert!(is_finished(2530.0, 2700.0)); // < 3 min left
        assert!(!is_finished(10.0, 150.0)); // short clip: only the 90 % rule
        assert!(is_finished(140.0, 150.0));
    }

    #[test]
    fn next_episode() {
        let show = Show { seasons: vec![(1, 3), (2, 2), (3, 8)], last_aired: Some((3, 2, "2026-11-01".into())) };
        assert_eq!(show.next(1, 1), Some((1, 2)));
        assert_eq!(show.next(1, 3), Some((2, 1)));
        assert_eq!(show.next(3, 1), Some((3, 2)));
        assert_eq!(show.next(3, 2), None); // not aired yet
        assert_eq!(show.next(0, 1), None);
    }

    #[test]
    fn specials_are_no_regular_season() {
        let show = Show { seasons: vec![(0, 4), (1, 3), (2, 2)], last_aired: Some((2, 2, "2026-11-01".into())) };
        assert_eq!(show.next(1, 3), Some((2, 1)));
        assert_eq!(show.next(2, 2), None, "after the last regular episode: not season 0");
        assert_eq!(show.next(0, 1), None);
        assert_eq!(show.next(0, 4), None);
    }
}

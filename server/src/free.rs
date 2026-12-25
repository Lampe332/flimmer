//! Free and legal sources: public broadcasters' libraries (MediathekViewWeb) and public domain films (Internet Archive).
//! The answers are typed in `web/src/lib/extra.ts`.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use axum::extract::{Path, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::{StreamExt, stream};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::api::{AppState, Params, St, media_type, numeric_id};
use crate::db::{Table, db_err, now_ms};
use crate::error::{ApiError, ApiResult};
use crate::model::{Item, MediaType, item_from};
use crate::stream::{StreamKind, StreamRow};
use crate::tmdb::{REQUEST_LANG, TTL_SHOW, TTL_TITLE, valid_language};

mod archive;
mod mediathek;
mod net;
mod titles;
mod ttml;

use net::{Failure, Service, USER_AGENT, allowed};
use titles::{Episode, Note, Wanted};

const HOUR: Duration = Duration::from_secs(3600);
/// How long one source may take for a title.
const SOURCE_LIMIT: Duration = Duration::from_secs(4);
const PAGE: usize = 20;
/// Copies of a film kept as a replacement when the best one is gone.
const COPIES: usize = 4;
const GERMAN: &str = "de-DE";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Mediathek,
    Archive,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FreeHit {
    pub id: String,
    pub source: Source,
    pub channel: String,
    pub title: String,
    pub topic: String,
    pub description: String,
    pub minutes: u32,
    pub height: Option<u32>,
    pub language: Option<String>,
    pub note: Option<Note>,
    pub subtitles: bool,
    /// When it was broadcast.
    pub date: Option<String>,
    pub website: Option<String>,
    pub item: Option<Item>,
    pub season: Option<u32>,
    pub episode: Option<u32>,
    /// Shown from this age, as the broadcaster writes it into the file name. Such films are often closed by day.
    #[serde(default)]
    pub age: Option<u32>,
}

/// One copy: its addresses, best quality first.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct File {
    pub urls: Vec<String>,
    pub subtitle: Option<String>,
}

/// What a hit's id stands for. The addresses never leave the server.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Stored {
    pub hit: FreeHit,
    pub files: Vec<File>,
    /// Internet Archive items whose file is looked up when it is opened.
    pub archive: Vec<String>,
}

/// A hit before copies are merged.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Candidate {
    pub stored: Stored,
    pub years: Vec<u32>,
    /// Candidates with the same group are the same film or episode.
    pub group: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Film,
    Serie,
    Doku,
    Kinder,
    Klassiker,
}

impl Kind {
    const ALL: [(Self, &'static str); 5] =
        [(Self::Film, "film"), (Self::Serie, "serie"), (Self::Doku, "doku"), (Self::Kinder, "kinder"), (Self::Klassiker, "klassiker")];

    fn parse(s: &str) -> Option<Self> {
        Self::ALL.iter().find(|(_, name)| *name == s).map(|(k, _)| *k)
    }

    fn name(self) -> &'static str {
        Self::ALL.iter().find(|(k, _)| *k == self).map_or("", |(_, name)| name)
    }

    /// How long a list counts as fresh. Afterwards it is still shown while a new one is fetched.
    fn fresh(self) -> Duration {
        if self == Self::Klassiker { 24 * HOUR } else { HOUR }
    }
}

type Pool = Arc<Vec<Candidate>>;

#[derive(Default)]
struct Shelf {
    list: Mutex<Option<(Instant, Pool)>>,
    /// Held while the list is fetched, so that it happens once.
    fetching: tokio::sync::Mutex<()>,
}

struct Free {
    mediathek: Service,
    archive: Service,
    /// Broadcasters' and archive file servers.
    files: Service,
    titles: Mutex<HashMap<String, (Instant, Vec<FreeHit>)>>,
    shelves: Mutex<HashMap<String, Arc<Shelf>>>,
    subtitles: Mutex<HashMap<String, Arc<str>>>,
}

static FREE: LazyLock<Free> = LazyLock::new(|| Free {
    mediathek: Service::new("MediathekViewWeb"),
    archive: Service::new("Internet Archive"),
    files: Service::new("File server"),
    titles: Mutex::default(),
    shelves: Mutex::default(),
    subtitles: Mutex::default(),
});

pub fn router(state: Arc<AppState>) -> Router {
    if let Err(e) = prepare(&state) {
        eprintln!("free sources: {e:?}");
    }
    if !cfg!(test) && tokio::runtime::Handle::try_current().is_ok() {
        tokio::spawn(prewarm(state.clone()));
    }
    Router::new()
        .route("/api/free/title/{type}/{id}", get(title))
        .route("/api/free/open", post(open))
        .route("/api/free/subtitle/{id}", get(subtitle))
        .route("/api/free/browse", get(browse))
        .with_state(state)
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn hit_id(source: &str, address: &str, version: &str) -> String {
    let hash = Sha256::digest(format!("{source}\n{address}\n{version}"));
    hash.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

fn unreachable(f: &Failure) -> ApiError {
    ApiError::coded(StatusCode::BAD_GATEWAY, "source_unreachable", &f.text)
}

/// Like the other routes: `?lang=` picks the language of the TMDB texts for this request.
async fn in_language<T>(q: &HashMap<String, String>, work: impl Future<Output = ApiResult<T>>) -> ApiResult<T> {
    match q.get("lang") {
        Some(lang) if !valid_language(lang) => Err(ApiError::bad_request("'lang' must look like 'de-DE' or 'en-US'")),
        Some(lang) => REQUEST_LANG.scope(lang.clone(), work).await,
        None => work.await,
    }
}

// ---- storage: hits stay openable after a restart ----

fn prepare(st: &AppState) -> ApiResult<()> {
    const KEEP_MS: i64 = 30 * 24 * 3600 * 1000;
    let c = st.db.lock();
    c.execute_batch("CREATE TABLE IF NOT EXISTS free_hits (id TEXT PRIMARY KEY, data TEXT NOT NULL, at INTEGER NOT NULL)").map_err(db_err)?;
    c.execute("DELETE FROM free_hits WHERE at < ?1", [now_ms() - KEEP_MS]).map_err(db_err)?;
    Ok(())
}

fn save(st: &AppState, rows: &[(String, String)]) -> ApiResult<()> {
    let c = st.db.lock();
    let tx = c.unchecked_transaction().map_err(db_err)?;
    for (id, data) in rows {
        tx.execute("INSERT OR REPLACE INTO free_hits (id, data, at) VALUES (?1, ?2, ?3)", (id, data, now_ms())).map_err(db_err)?;
    }
    tx.commit().map_err(db_err)
}

fn save_hits<'a>(st: &AppState, hits: impl Iterator<Item = &'a Stored>) -> ApiResult<()> {
    let rows = hits.map(|s| Ok((s.hit.id.clone(), serde_json::to_string(s)?))).collect::<Result<Vec<_>, serde_json::Error>>();
    save(st, &rows.map_err(|e| ApiError::internal(e.to_string()))?)
}

fn load(st: &AppState, id: &str) -> ApiResult<Option<(String, i64)>> {
    match st.db.lock().query_row("SELECT data, at FROM free_hits WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?))) {
        Ok(row) => Ok(Some(row)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(db_err(e)),
    }
}

fn stored(st: &AppState, id: &str) -> ApiResult<Stored> {
    let known = id.len() == 16 && id.bytes().all(|b| b.is_ascii_hexdigit());
    let row = if known { load(st, id)? } else { None };
    row.and_then(|(data, _)| serde_json::from_str(&data).ok()).ok_or_else(|| ApiError::not_found("unknown title"))
}

// ---- merging ----

/// Lower is better. ORF and SRF only play inside their own country.
fn rank(c: &Candidate) -> (bool, u32, bool, std::cmp::Reverse<Option<String>>) {
    let h = &c.stored.hit;
    (matches!(h.channel.as_str(), "ORF" | "SRF"), 2160 - h.height.unwrap_or(600).min(2160), !h.subtitles, std::cmp::Reverse(h.date.clone()))
}

fn same(a: &Candidate, b: &Candidate) -> bool {
    let (x, y) = (f64::from(a.stored.hit.minutes), f64::from(b.stored.hit.minutes));
    let years = a.years.is_empty() || b.years.is_empty() || a.years.iter().any(|y| titles::year_near(&b.years, *y));
    a.group == b.group && years && (x - y).abs() <= x.max(y) * 0.1
}

/// One hit per film or episode and version, the best copy first and the others behind it. With `one_version` the
/// special versions disappear where a normal one exists.
pub fn merge(mut list: Vec<Candidate>, one_version: bool) -> Vec<Candidate> {
    list.sort_by_cached_key(|c| (c.stored.hit.season, c.stored.hit.episode, c.stored.hit.note, rank(c)));
    let mut out: Vec<Candidate> = Vec::new();
    let mut groups: HashMap<String, Vec<usize>> = HashMap::new();
    for c in list {
        let members = groups.entry(c.group.clone()).or_default();
        let version = |o: &Candidate| (o.stored.hit.note, o.stored.hit.note.and(o.stored.hit.language.clone()));
        let twin = members.iter().copied().find(|i| same(&out[*i], &c) && (one_version || version(&out[*i]) == version(&c)));
        let Some(i) = twin else {
            members.push(out.len());
            out.push(c);
            continue;
        };
        let best = &mut out[i];
        if version(best) == version(&c) && best.stored.files.len().max(best.stored.archive.len()) < COPIES {
            best.stored.files.extend(c.stored.files);
            best.stored.archive.extend(c.stored.archive);
        }
        if best.years.is_empty() {
            best.years = c.years;
        }
    }
    out
}

/// A series row shows each series once, with its newest episode.
fn newest_per_group(mut list: Vec<Candidate>) -> Vec<Candidate> {
    list.sort_by(|a, b| b.stored.hit.date.cmp(&a.stored.hit.date).then_with(|| b.stored.hit.episode.cmp(&a.stored.hit.episode)));
    let mut seen = HashSet::new();
    list.retain(|c| c.stored.hit.note.is_none() && seen.insert(c.group.clone()));
    list
}

// ---- what is on for a title ----

fn str_at<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn year_of(v: &Value, key: &str) -> Option<u32> {
    str_at(v, key)?.get(..4)?.parse().ok()
}

fn number(v: &Value) -> Option<u32> {
    v.as_u64().and_then(|n| n.try_into().ok()).filter(|n| *n > 0)
}

/// Local, original and English title and the further German ones, without duplicates.
fn names_of(v: &Value, title: &str, original: &str) -> Vec<String> {
    let translated = |lang: &'static str| {
        v["translations"]["translations"].as_array().into_iter().flatten().filter(move |t| str_at(t, "iso_639_1") == Some(lang)).filter_map(|t| str_at(&t["data"], title))
    };
    let other = ["titles", "results"]
        .into_iter()
        .filter_map(|k| v["alternative_titles"][k].as_array())
        .flatten()
        .filter(|t| matches!(str_at(t, "iso_3166_1"), Some("DE" | "AT" | "CH")))
        .filter_map(|t| str_at(t, "title"));
    let mut seen = HashSet::new();
    [str_at(v, title), str_at(v, original)]
        .into_iter()
        .flatten()
        .chain(translated("de"))
        .chain(translated("en"))
        .chain(other)
        .filter(|t| {
            let k = titles::key(t);
            !k.is_empty() && seen.insert(k)
        })
        .take(8)
        .map(Into::into)
        .collect()
}

async fn wanted(st: &AppState, kind: MediaType, id: u64, episode: Option<(u32, u32)>) -> ApiResult<Wanted> {
    let more = [("append_to_response", "translations,alternative_titles".to_owned())];
    if kind == MediaType::Movie {
        let v = st.tmdb.get_in(GERMAN, &format!("/movie/{id}"), &more, Some(TTL_TITLE)).await?;
        return Ok(Wanted { titles: names_of(&v, "title", "original_title"), year: year_of(&v, "release_date"), minutes: number(&v["runtime"]), episode: None });
    }
    let v = st.tmdb.get_in(GERMAN, &format!("/tv/{id}"), &more, Some(TTL_SHOW)).await?;
    let mut w = Wanted {
        titles: names_of(&v, "name", "original_name"),
        year: year_of(&v, "first_air_date"),
        minutes: number(&v["episode_run_time"][0]).or_else(|| number(&v["last_episode_to_air"]["runtime"])),
        episode: None,
    };
    if let Some((season, number_)) = episode {
        let path = format!("/tv/{id}/season/{season}");
        let (german, english) = tokio::join!(st.tmdb.get_in(GERMAN, &path, &[], Some(TTL_SHOW)), st.tmdb.get_in("en-US", &path, &[], Some(TTL_SHOW)));
        let mut e = Episode { season, number: number_, ..Episode::default() };
        // A season TMDB does not know still has its number to go by.
        for v in [german, english].into_iter().flatten() {
            let list = v["episodes"].as_array().map(Vec::as_slice).unwrap_or_default();
            e.count = e.count.max(u32::try_from(list.len()).unwrap_or(0));
            if let Some(found) = list.iter().find(|x| x["episode_number"].as_u64() == Some(number_.into())) {
                e.names.extend(str_at(found, "name").map(Into::into));
                w.minutes = number(&found["runtime"]).or(w.minutes);
            }
        }
        w.episode = Some(e);
    }
    Ok(w)
}

fn small(q: &HashMap<String, String>, key: &str) -> ApiResult<Option<u32>> {
    match q.get(key).filter(|v| !v.is_empty()) {
        None => Ok(None),
        Some(v) => v.parse().ok().filter(|n| *n < 10_000).map(Some).ok_or_else(|| ApiError::bad_request(format!("'{key}' must be a number"))),
    }
}

/// The broadcaster names no year: does another well-known film of the same title fit the length better?
async fn has_closer_namesake(st: &AppState, id: &str, minutes: u32, hit: &FreeHit) -> bool {
    let params = [("query", hit.title.clone()), ("include_adult", "false".into())];
    let Ok(v) = st.tmdb.get_in(GERMAN, "/search/movie", &params, Some(TTL_TITLE)).await else { return false };
    let key = titles::key(&hit.title);
    let others = v["results"].as_array().into_iter().flatten().filter(|r| {
        r["vote_count"].as_u64().unwrap_or(0) >= 20 && ["title", "original_title"].iter().filter_map(|k| str_at(r, k)).any(|t| titles::key(t) == key)
    });
    for other in others.filter_map(|r| r["id"].as_u64()).map(|n| n.to_string()).filter(|n| n != id).take(4) {
        let Ok(film) = st.tmdb.get_in(GERMAN, &format!("/movie/{other}"), &[], Some(TTL_TITLE)).await else { continue };
        if number(&film["runtime"]).is_some_and(|m| m.abs_diff(hit.minutes) < minutes.abs_diff(hit.minutes)) {
            return true;
        }
    }
    false
}

async fn title(State(st): St, Path((kind, id)): Path<(String, String)>, Query(q): Params) -> ApiResult<Json<Value>> {
    let (kind, id) = (media_type(&kind)?, numeric_id(&id)?);
    let episode = small(&q, "s")?.zip(small(&q, "e")?).filter(|_| kind == MediaType::Tv);
    let key = format!("{}/{id}/{episode:?}", kind.as_str());
    if let Some((until, hits)) = lock(&FREE.titles).get(&key)
        && *until > Instant::now()
    {
        return Ok(Json(json!({ "results": hits })));
    }
    let w = wanted(&st, kind, id, episode).await?;
    let http = &st.streams.http;
    let (library, archive) = if kind == MediaType::Movie {
        tokio::join!(mediathek::find_film(&FREE.mediathek, http, &w, SOURCE_LIMIT), archive::find(&FREE.archive, http, &w, SOURCE_LIMIT))
    } else {
        (mediathek::find_episode(&FREE.mediathek, http, &w, SOURCE_LIMIT).await, Ok(Vec::new()))
    };
    let complete = library.is_ok() && archive.is_ok();
    let mut found = Vec::new();
    let mut failure = None;
    for (name, answer) in [("mediathek", library), ("archive", archive)] {
        match answer {
            Ok(list) => found.extend(merge(list, false)),
            Err(f) => {
                eprintln!("free sources: {name}: {}", f.text);
                failure = failure.or(Some(f));
            }
        }
    }
    if let Some(f) = failure.filter(|_| found.is_empty()) {
        return Err(unreachable(&f));
    }
    if let (MediaType::Movie, Some(minutes)) = (kind, w.minutes)
        && let Some(undated) = found.iter().find(|c| c.years.is_empty())
        && has_closer_namesake(&st, &id.to_string(), minutes, &undated.stored.hit).await
    {
        found.retain(|c| !c.years.is_empty());
    }
    // the asked title is what these are: without it the player could not keep the spot for the other devices
    if !found.is_empty() {
        let known = st.tmdb.get(&format!("/{}/{id}", kind.as_str()), &[], Some(TTL_TITLE)).await.ok().and_then(|v| item_from(&v, Some(kind)));
        for c in &mut found {
            c.stored.hit.item = known.clone();
            if let Some((season, number)) = episode {
                c.stored.hit.season = Some(season);
                c.stored.hit.episode = Some(number);
            }
        }
    }
    save_hits(&st, found.iter().map(|c| &c.stored))?;
    let hits: Vec<FreeHit> = found.into_iter().map(|c| c.stored.hit).collect();
    let keep = match (complete, hits.is_empty()) {
        (false, _) => HOUR / 12,
        (true, true) => HOUR,
        (true, false) => 6 * HOUR,
    };
    let mut cache = lock(&FREE.titles);
    if cache.len() >= 1000 {
        let now = Instant::now();
        cache.retain(|_, (until, _)| *until > now);
        if cache.len() >= 1000 {
            cache.clear();
        }
    }
    let answer = json!({ "results": hits });
    cache.insert(key, (Instant::now() + keep, hits));
    Ok(Json(answer))
}

// ---- playing ----

#[derive(Deserialize)]
struct OpenBody {
    id: String,
}

/// The first address that answers, and the number of its copy.
async fn reachable(st: &AppState, s: &Stored) -> Result<(url::Url, usize), Failure> {
    let http = &st.streams.http;
    let mut last = Failure { status: Some(StatusCode::NOT_FOUND), text: "no playable file".into() };
    for (n, file) in s.files.iter().enumerate() {
        for address in file.urls.iter().filter_map(|u| allowed(u)) {
            match FREE.files.probe(http, &address, Duration::from_secs(5)).await {
                Ok(url) => return Ok((url, n)),
                Err(f) => last = f,
            }
        }
    }
    if s.files.is_empty() {
        for id in &s.archive {
            let found = match archive::film(&FREE.archive, http, id, Duration::from_secs(8)).await {
                Ok(f) => allowed(&f.url),
                Err(f) => {
                    last = f;
                    continue;
                }
            };
            let Some(url) = found else { continue };
            match FREE.files.probe(http, &url, Duration::from_secs(8)).await {
                Ok(url) => return Ok((url, 0)),
                Err(f) => last = f,
            }
        }
    }
    Err(last)
}

async fn open(State(st): St, Json(body): Json<OpenBody>) -> ApiResult<Json<Value>> {
    let s = stored(&st, &body.id)?;
    let (url, n) = tokio::time::timeout(Duration::from_secs(25), reachable(&st, &s))
        .await
        .unwrap_or_else(|_| Err(Failure { status: None, text: "no file server answered in time".into() }))
        .map_err(|f| match f.status {
            Some(StatusCode::NOT_FOUND | StatusCode::GONE) => ApiError::coded(StatusCode::NOT_FOUND, "gone", "this title is no longer available"),
            Some(StatusCode::FORBIDDEN | StatusCode::UNAVAILABLE_FOR_LEGAL_REASONS) => {
                ApiError::coded(StatusCode::BAD_GATEWAY, "not_here", "the broadcaster does not play this title in your country or at this time of day")
            }
            _ => unreachable(&f),
        })?;
    let kind = if url.path().ends_with(".m3u8") { StreamKind::Hls } else { StreamKind::Mp4 };
    let row = StreamRow { id: crate::scan::new_id(url.as_str()), url: url.into(), headers: vec![("User-Agent".into(), USER_AGENT.into())], kind };
    st.db.blob_put(Table::Streams, &row.id, &serde_json::to_string(&row).map_err(|e| ApiError::internal(e.to_string()))?)?;
    let subtitle = s.files.get(n).is_some_and(|f| f.subtitle.is_some()).then(|| format!("/api/free/subtitle/{}?n={n}", s.hit.id));
    Ok(Json(json!({ "stream_id": row.id, "kind": kind, "hit": s.hit, "subtitle_url": subtitle })))
}

async fn subtitle(State(st): St, Path(id): Path<String>, Query(q): Params) -> ApiResult<Response> {
    const MAX: usize = 5 * 1024 * 1024;
    let n = small(&q, "n")?.unwrap_or(0);
    let answer = |vtt: &str| ([(header::CONTENT_TYPE, "text/vtt; charset=utf-8"), (header::CACHE_CONTROL, "private, max-age=3600")], vtt.to_owned()).into_response();
    let key = format!("{id}/{n}");
    if let Some(vtt) = lock(&FREE.subtitles).get(&key) {
        return Ok(answer(vtt));
    }
    let s = stored(&st, &id)?;
    let none = || ApiError::not_found("no subtitles for this title");
    let url = s.files.get(n as usize).and_then(|f| f.subtitle.as_deref()).and_then(allowed).ok_or_else(none)?;
    let file = FREE.files.text(st.streams.http.get(url), Duration::from_secs(10), MAX).await.map_err(|f| unreachable(&f))?;
    let vtt: Arc<str> = tokio::task::spawn_blocking(move || ttml::to_vtt(&file)).await.map_err(|e| ApiError::internal(e.to_string()))?.ok_or_else(none)?.into();
    let mut cache = lock(&FREE.subtitles);
    if cache.len() >= 20 {
        cache.clear();
    }
    cache.insert(key, vtt.clone());
    Ok(answer(&vtt))
}

// ---- browsing ----

const CLASSICS: &str = "shelf:klassiker";

async fn fetch_shelf(st: &AppState, kind: Kind, q: &str, channel: &str) -> Result<Vec<Candidate>, Failure> {
    let http = &st.streams.http;
    let mut list = if kind == Kind::Klassiker {
        // Sorting its whole catalogue takes the archive ten seconds and more.
        let limit = Duration::from_secs(if q.is_empty() { 60 } else { 10 });
        let mut list = archive::browse(&FREE.archive, http, q, limit).await?;
        // `merge` sorts by quality; here the archive's order (popularity) counts.
        let order: HashMap<String, usize> = list.iter().rev().enumerate().map(|(i, c)| (c.group.clone(), i)).collect();
        list = merge(list, true);
        list.sort_by_key(|c| std::cmp::Reverse(order.get(&c.group).copied()));
        list
    } else {
        let list = mediathek::browse(&FREE.mediathek, http, kind, q, channel, Duration::from_secs(8)).await?;
        if kind == Kind::Serie {
            newest_per_group(list)
        } else {
            let mut list = merge(list, true);
            list.sort_by(|a, b| b.stored.hit.date.cmp(&a.stored.hit.date));
            list
        }
    };
    list.truncate(400);
    Ok(list)
}

/// The list for a row: from memory if there is one, however old; then a new one is fetched behind it.
async fn shelf(st: &Arc<AppState>, kind: Kind, q: &str, channel: &str) -> ApiResult<Pool> {
    let key = format!("{}|{}|{}", kind.name(), channel.to_lowercase(), q.to_lowercase());
    let shelf = {
        let mut all = lock(&FREE.shelves);
        if all.len() >= 200 && !all.contains_key(&key) {
            all.clear();
        }
        all.entry(key).or_default().clone()
    };
    let kept = kind == Kind::Klassiker && q.is_empty();
    if kept
        && lock(&shelf.list).is_none()
        && let Some((data, at)) = load(st, CLASSICS)?
        && let Ok(list) = serde_json::from_str::<Vec<Candidate>>(&data)
    {
        let age = Duration::from_millis(u64::try_from(now_ms() - at).unwrap_or(0));
        // `Instant` cannot go back before the start of the machine: an old list then counts as stale at once.
        let since = Instant::now().checked_sub(age).or_else(|| Instant::now().checked_sub(kind.fresh()));
        if let Some(since) = since {
            *lock(&shelf.list) = Some((since, Arc::new(list)));
        }
    }
    let current = lock(&shelf.list).clone();
    let (q, channel) = (q.to_owned(), channel.to_owned());
    if let Some((at, list)) = current {
        if at.elapsed() > kind.fresh() {
            let st = st.clone();
            tokio::spawn(async move {
                // Someone else is already fetching it.
                if let Ok(_busy) = shelf.fetching.try_lock() {
                    refill(&st, &shelf, kind, &q, &channel).await.unwrap_or_else(|f| eprintln!("free sources: {}: {}", kind.name(), f.text));
                }
            });
        }
        return Ok(list);
    }
    let _busy = shelf.fetching.lock().await;
    if let Some((_, list)) = &*lock(&shelf.list) {
        return Ok(list.clone());
    }
    refill(st, &shelf, kind, &q, &channel).await.map_err(|f| unreachable(&f))?;
    Ok(lock(&shelf.list).as_ref().map(|(_, l)| l.clone()).unwrap_or_default())
}

async fn refill(st: &AppState, shelf: &Shelf, kind: Kind, q: &str, channel: &str) -> Result<(), Failure> {
    let list = Arc::new(fetch_shelf(st, kind, q, channel).await?);
    if kind == Kind::Klassiker
        && q.is_empty()
        && let Ok(data) = serde_json::to_string(&*list)
        && let Err(e) = save(st, &[(CLASSICS.into(), data)])
    {
        eprintln!("free sources: {e:?}");
    }
    *lock(&shelf.list) = Some((Instant::now(), list));
    Ok(())
}

/// The TMDB entry of a browse hit. `None` rather than a guess.
async fn item(st: &AppState, c: &Candidate) -> Option<Item> {
    let hit = &c.stored.hit;
    let series = hit.season.is_some();
    let (kind, path, name) = if series { (MediaType::Tv, "/search/tv", &hit.topic) } else { (MediaType::Movie, "/search/movie", &hit.title) };
    let name = match hit.source {
        Source::Archive => name.rsplit_once(" (").map_or(name.as_str(), |(t, _)| t),
        Source::Mediathek => name,
    };
    let (title, original, date) = if series { ("name", "original_name", "first_air_date") } else { ("title", "original_title", "release_date") };
    let full = titles::key(name);
    let short = titles::head(name).map(titles::key);
    let mut fitting: Vec<Value> = Vec::new();
    // With the year first: a common title fills the first page with others.
    for year in c.years.iter().copied().map(Some).take(2).chain([None]) {
        let mut params = vec![("query", name.to_owned()), ("include_adult", "false".into())];
        if let Some(y) = year {
            params.push(("year", y.to_string()));
        }
        let v = st.tmdb.get_in(GERMAN, path, &params, Some(TTL_TITLE)).await.ok()?;
        fitting = v["results"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|r| {
                let dated = !c.years.is_empty() && year_of(r, date).is_some_and(|y| titles::year_near(&c.years, y));
                [title, original].iter().filter_map(|k| str_at(r, k)).any(|t| {
                    let k = titles::key(t);
                    k == full || (dated && (short.as_ref() == Some(&k) || titles::head(t).is_some_and(|h| titles::key(h) == full)))
                }) && (dated || c.years.is_empty())
            })
            .cloned()
            .collect();
        if !fitting.is_empty() {
            break;
        }
    }
    let votes = |r: &Value| r["vote_count"].as_u64().unwrap_or(0);
    fitting.sort_by_key(|r| std::cmp::Reverse(votes(r)));
    let chosen = if series {
        let clear = fitting.len() < 2 || votes(&fitting[0]) >= 5 * votes(&fitting[1]).max(1);
        fitting.first().filter(|_| clear)?
    } else {
        // The length decides, strictly so when no year does. Films with one title share it more often than one thinks.
        let mut right = None;
        for r in fitting.iter().take(4) {
            let v = st.tmdb.get_in(GERMAN, &format!("/movie/{}", r["id"].as_u64()?), &[], Some(TTL_TITLE)).await.ok()?;
            let fits = match number(&v["runtime"]) {
                Some(m) => titles::length_fits(hit.minutes, m, !c.years.is_empty()),
                None => !c.years.is_empty() && fitting.len() == 1,
            };
            if fits {
                if right.is_some() && c.years.is_empty() {
                    return None;
                }
                right = right.or(Some(r));
            }
        }
        right?
    };
    if st.tmdb.language() == GERMAN {
        return item_from(chosen, Some(kind));
    }
    let v = st.tmdb.get(&format!("/{}/{}", kind.as_str(), chosen["id"].as_u64()?), &[], Some(TTL_TITLE)).await.ok()?;
    item_from(&v, Some(kind))
}

async fn browse_page(st: &Arc<AppState>, kind: Kind, q: &str, channel: &str, page: usize) -> ApiResult<Value> {
    let pool = shelf(st, kind, q, channel).await?;
    let from = (page - 1).saturating_mul(PAGE);
    let part: Vec<Candidate> = pool.iter().skip(from).take(PAGE).cloned().collect();
    let hits: Vec<Stored> = stream::iter(part)
        .map(|c| async move {
            let item = item(st, &c).await;
            let mut s = c.stored;
            s.hit.item = item;
            s
        })
        .buffered(8)
        .collect()
        .await;
    save_hits(st, hits.iter())?;
    let results: Vec<&FreeHit> = hits.iter().map(|s| &s.hit).collect();
    Ok(json!({ "page": page, "more": pool.len() > from.saturating_add(PAGE), "results": results }))
}

async fn browse(State(st): St, Query(q): Params) -> ApiResult<Json<Value>> {
    let text = |k: &str| q.get(k).map(|v| v.trim().chars().take(100).collect::<String>()).unwrap_or_default();
    let kind = match text("kind").as_str() {
        "" => Kind::Film,
        k => Kind::parse(k).ok_or_else(|| ApiError::bad_request("'kind' must be film, serie, doku, kinder or klassiker"))?,
    };
    let page = small(&q, "page")?.unwrap_or(1).max(1) as usize;
    let (search, channel) = (text("q"), text("channel"));
    in_language(&q, browse_page(&st, kind, &search, &channel, page)).await.map(Json)
}

/// Fetches the first page of every row shortly after the start, so that opening the area does not wait.
async fn prewarm(st: Arc<AppState>) {
    tokio::time::sleep(Duration::from_secs(3)).await;
    if !st.tmdb.has_token() {
        return;
    }
    for (kind, name) in Kind::ALL {
        if let Err(e) = browse_page(&st, kind, "", "", 1).await {
            eprintln!("free sources: {name}: {e:?}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_of_a_film() {
        let v = json!({ "title": "King's Land", "original_title": "Bastarden",
            "translations": { "translations": [
                { "iso_639_1": "en", "data": { "title": "The Promised Land" } }, { "iso_639_1": "de", "data": { "title": "King’s Land" } },
                { "iso_639_1": "fr", "data": { "title": "Le bâtard" } }, { "iso_639_1": "en", "data": { "title": "" } } ] },
            "alternative_titles": { "titles": [{ "iso_3166_1": "DE", "title": "Das gelobte Land" }, { "iso_3166_1": "BR", "title": "O Bastardo" }] } });
        assert_eq!(names_of(&v, "title", "original_title"), ["King's Land", "Bastarden", "The Promised Land", "Das gelobte Land"]);
    }

    #[test]
    fn ids_are_stable_and_opaque() {
        let id = hit_id("mediathek", "https://a/b.mp4", "x");
        assert_eq!(id, hit_id("mediathek", "https://a/b.mp4", "x"));
        assert_ne!(id, hit_id("mediathek", "https://a/b.mp4", "y"));
        assert!(id.len() == 16 && id.bytes().all(|b| b.is_ascii_hexdigit()));
    }

    #[test]
    fn answers_have_the_shape_the_ui_expects() {
        assert_eq!(json!([Source::Mediathek, Source::Archive, Note::Ad, Note::Ov, Note::Sign]), json!(["mediathek", "archive", "ad", "ov", "sign"]));
        assert_eq!(json!([StreamKind::Hls, StreamKind::Mp4]), json!(["hls", "mp4"]));
        assert_eq!(Kind::parse("doku"), Some(Kind::Doku));
        assert_eq!(Kind::parse("local"), None);
    }
}

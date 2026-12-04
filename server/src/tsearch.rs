//! Torrent search: every installed, turned-on torrent-provider extension (JavaScript, run by [`crate::ext_js`])
//! in parallel over the normal network (no torrent traffic), merged and ranked by [`crate::release`]. Flimmer ships
//! no source of its own: without an installed extension the search answers empty with `no_sources`.

use std::{
    collections::HashMap,
    future::Future,
    pin::Pin,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Json,
    extract::{Path, Query, State},
};
use regex::Regex;
use serde::Serialize;
use serde_json::{Value, json};

use crate::{
    api::{AppState, Params, St, TitleRef, title_ref},
    db::now_ms,
    error::{ApiError, ApiResult},
    model::MediaType,
    extensions::TorrentProvider,
    release::{self, Hit, clean_hash, normalize},
    scan::load_settings,
    tmdb::TTL_TITLE,
};

const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const SOURCE_TIMEOUT: Duration = Duration::from_secs(12);
const CACHE_TTL: Duration = Duration::from_secs(300);
/// A source that answered "blocked" (403/429/503) is left alone this long.
const COOLDOWN: Duration = Duration::from_secs(600);
/// A source that ran into the timeout this often in a row rests like a blocked one.
const SLOW_STRIKES: u32 = 3;
/// `partial=1`: how long a search waits before it answers with what it has.
const PARTIAL_WAIT: Duration = Duration::from_millis(3000);
const TOO_SLOW: &str = "timed out 3 times in a row";
const MAX_RESULTS: usize = 120;

/// What to look for. Title lookups carry the IMDb id and the titles used to verify text hits.
#[derive(Default)]
pub struct Search {
    /// Free-text queries (first = main).
    pub texts: Vec<String>,
    /// The bare titles (no year or episode), for sources that take those (hash indexes, anime sites).
    pub names: Vec<String>,
    pub imdb: Option<String>,
    pub kind: Option<MediaType>,
    pub episode: Option<(u32, u32)>,
    /// Normalized accepted titles; empty for a free search (nothing is filtered then).
    pub titles: Vec<String>,
    pub year: Option<u32>,
    /// Anime (TMDB animation from Japan, China or Korea, or a free search marked as anime): asks the anime sites too.
    pub anime: bool,
}

enum Fail {
    Error(String),
    /// Ran into the time limit (of the request or of the whole source).
    Timeout,
    /// Turned off in the settings.
    Off,
    /// Resting (why); minutes until it is asked again.
    Resting(&'static str, u64),
}

type Hits = Result<Vec<Hit>, Fail>;

/// The merged, unfiltered and unranked result of one search.
pub struct Found {
    pub torrents: Vec<release::Torrent>,
    statuses: Vec<SourceStatus>,
}

/// What a search has at one moment: `pending` sources have not answered yet (0 = final).
pub struct Snapshot {
    pub found: Arc<Found>,
    pub pending: usize,
}

/// Last answer time of a source and how often in a row it timed out.
#[derive(Clone, Copy, Default)]
struct Timing {
    ms: u64,
    timeouts: u32,
}

/// What the searches share with their background jobs.
#[derive(Default)]
struct Shared {
    cache: Mutex<HashMap<String, (Instant, Arc<Found>)>>,
    /// Extension id → until when it is not asked, and why (it kept timing out).
    cooldown: Mutex<HashMap<String, (Instant, &'static str)>>,
    timing: Mutex<HashMap<String, Timing>>,
    /// Searches whose sources are still being asked, by cache key.
    running: Mutex<HashMap<String, Arc<Job>>>,
    /// Counts up when the cache is cleared: a job started before no longer writes into it.
    epoch: std::sync::atomic::AtomicU64,
}

/// One search in flight: every source fills its slot, the merged result goes out through `done`.
struct Job {
    sources: Vec<Arc<TorrentProvider>>,
    start: Instant,
    slots: Mutex<Vec<Option<(SourceStatus, Vec<Hit>)>>>,
    done: tokio::sync::watch::Sender<Option<Arc<Found>>>,
}

impl Job {
    /// Merges what has arrived, sources in list order. Open slots count as pending; at the `end` of the job
    /// (a source task died) they are errors.
    fn found(&self, end: bool) -> (Found, usize) {
        let slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        let (mut hits, mut statuses, mut pending) = (Vec::new(), Vec::new(), 0);
        for (info, slot) in self.sources.iter().zip(slots.iter()) {
            match slot {
                Some((status, list)) => {
                    statuses.push(status.clone());
                    hits.extend(list.iter().cloned());
                }
                None => {
                    pending += 1;
                    let (status, error) = if end { ("error", Some("search stopped early".to_owned())) } else { ("pending", None) };
                    statuses.push(SourceStatus { id: info.id.clone(), name: info.name.clone(), status, count: 0, ms: self.start.elapsed().as_millis() as u64, error });
                }
            }
        }
        (Found { torrents: release::merge(hits, now_ms() / 1000), statuses }, if end { 0 } else { pending })
    }
}

/// Ends a job when its task ends (also when it panics): result into the cache, waiters woken.
struct Finish {
    shared: Arc<Shared>,
    key: String,
    job: Arc<Job>,
    /// `Shared::epoch` when the job started.
    epoch: u64,
}

impl Drop for Finish {
    fn drop(&mut self) {
        let found = Arc::new(self.job.found(true).0);
        let mut running = self.shared.running.lock().unwrap_or_else(|e| e.into_inner());
        // The cache was cleared since (the set of sources changed): this answer is for the old set.
        if self.epoch == self.shared.epoch.load(std::sync::atomic::Ordering::SeqCst) {
            let mut cache = self.shared.cache.lock().unwrap_or_else(|e| e.into_inner());
            cache.retain(|_, (at, _)| at.elapsed() < CACHE_TTL);
            cache.insert(self.key.clone(), (Instant::now(), found.clone()));
        }
        if running.get(&self.key).is_some_and(|job| Arc::ptr_eq(job, &self.job)) {
            running.remove(&self.key);
        }
        self.job.done.send_replace(Some(found));
    }
}

/// Asks one extension: (extension, search) → its hits.
type Runner = Arc<dyn Fn(Arc<TorrentProvider>, Arc<Search>) -> Pin<Box<dyn Future<Output = Hits> + Send>> + Send + Sync>;

pub struct Searcher {
    http: reqwest::Client,
    shared: Arc<Shared>,
    /// Time limit of one source and how long a refused or slow one rests.
    timeout: Duration,
    rest: Duration,
}

impl Searcher {
    pub fn new() -> Result<Self, String> {
        let http = reqwest::Client::builder()
            .user_agent(UA)
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| format!("http client: {e}"))?;
        Ok(Self { http, shared: Arc::default(), timeout: SOURCE_TIMEOUT, rest: COOLDOWN })
    }

    /// Forgets cached searches (the set of sources changed).
    pub fn clear_cache(&self) {
        // Running jobs still ask the old set: nobody joins them any more, and they do not write into the cache.
        let mut running = self.shared.running.lock().unwrap_or_else(|e| e.into_inner());
        self.shared.epoch.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        running.clear();
        self.shared.cache.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }

    /// The search behind `key`: from the 5-minute cache, the job already asking the sources, or a new job.
    /// `wait` = None waits for every source; else the answer comes after that time at the latest, with what
    /// is there (`pending` > 0), and the job goes on into the cache.
    async fn run(&self, key: String, s: Search, sources: &[Arc<TorrentProvider>], off: impl FnOnce() -> Vec<String>, wait: Option<Duration>, ask: Runner) -> Snapshot {
        let job = {
            let mut running = self.shared.running.lock().unwrap();
            if let Some((at, found)) = self.shared.cache.lock().unwrap().get(&key)
                && at.elapsed() < CACHE_TTL
            {
                return Snapshot { found: found.clone(), pending: 0 };
            }
            match running.get(&key) {
                Some(job) => job.clone(),
                None => {
                    let job = self.start(key.clone(), s, sources, off(), ask);
                    running.insert(key, job.clone());
                    job
                }
            }
        };
        let mut done = job.done.subscribe();
        let finished = async { done.wait_for(Option::is_some).await.ok().and_then(|f| f.clone()) };
        let found = match wait {
            None => finished.await,
            Some(limit) => tokio::time::timeout(limit, finished).await.ok().flatten(),
        };
        match found {
            Some(found) => Snapshot { found, pending: 0 },
            None => {
                let (found, pending) = job.found(false);
                Snapshot { found: Arc::new(found), pending }
            }
        }
    }

    /// Starts the background job that asks every source once.
    fn start(&self, key: String, s: Search, sources: &[Arc<TorrentProvider>], off: Vec<String>, ask: Runner) -> Arc<Job> {
        let shared = self.shared.clone();
        let (limit, rest) = (self.timeout, self.rest);
        let resting: HashMap<String, (&'static str, u64)> = {
            let mut cd = shared.cooldown.lock().unwrap();
            cd.retain(|_, (until, _)| *until > Instant::now());
            cd.iter().map(|(id, (until, why))| (id.clone(), (*why, until.saturating_duration_since(Instant::now()).as_secs() / 60 + 1))).collect()
        };
        let job = Arc::new(Job {
            sources: sources.to_vec(),
            start: Instant::now(),
            slots: Mutex::new(vec![None; sources.len()]),
            done: tokio::sync::watch::channel(None).0,
        });
        let s = Arc::new(s);
        let epoch = shared.epoch.load(std::sync::atomic::Ordering::SeqCst);
        let finish = Finish { shared: shared.clone(), key, job: job.clone(), epoch };
        tokio::spawn(async move {
            let finish = finish;
            let job = &finish.job;
            let asks = job.sources.iter().enumerate().map(|(i, info)| {
                let (s, ask, shared) = (s.clone(), ask.clone(), shared.clone());
                let info = info.clone();
                let skip = if off.iter().any(|o| *o == info.id) {
                    Some(Fail::Off)
                } else {
                    resting.get(&info.id).map(|(why, min)| Fail::Resting(why, *min))
                };
                async move {
                    let (found, ms) = match skip {
                        Some(why) => (Err(why), 0),
                        None => {
                            let start = Instant::now();
                            let found = tokio::time::timeout(limit, ask(info.clone(), s.clone())).await.unwrap_or(Err(Fail::Timeout));
                            (found, start.elapsed().as_millis() as u64)
                        }
                    };
                    let slot = settle(&shared, rest, &s, &info, found, ms);
                    job.slots.lock().unwrap()[i] = Some(slot);
                }
            });
            futures_util::future::join_all(asks).await;
        });
        job
    }
}

/// Turns one extension's answer into its status and wanted hits; keeps the timing and rests a slow one.
fn settle(shared: &Shared, rest: Duration, s: &Search, info: &TorrentProvider, found: Hits, ms: u64) -> (SourceStatus, Vec<Hit>) {
    let id = info.id.as_str();
    if !matches!(found, Err(Fail::Off | Fail::Resting(..))) {
        let mut timing = shared.timing.lock().unwrap();
        let t = timing.entry(id.to_owned()).or_default();
        t.ms = ms;
        t.timeouts = if matches!(found, Err(Fail::Timeout)) { t.timeouts + 1 } else { 0 };
        if t.timeouts >= SLOW_STRIKES {
            t.timeouts = 0;
            shared.cooldown.lock().unwrap().insert(id.to_owned(), (Instant::now() + rest, TOO_SLOW));
        }
    }
    let mut hits = Vec::new();
    let (status, error) = match found {
        Ok(list) => {
            hits = list.into_iter().filter(|h| wanted(s, h)).collect();
            ("ok", None)
        }
        Err(Fail::Resting(why, min)) => ("blocked", Some(format!("{why}, asked again in {min} min"))),
        Err(Fail::Off) => ("off", Some("turned off in the settings".to_owned())),
        Err(Fail::Timeout) => ("error", Some("timeout".to_owned())),
        Err(Fail::Error(why)) => ("error", Some(why)),
    };
    (SourceStatus { id: id.to_owned(), name: info.name.clone(), status, count: hits.len(), ms, error }, hits)
}

/// A language code as a source writes it ("de", "German", "multi") → the release code.
pub(crate) fn lang_code(code: &str) -> Option<&'static str> {
    let c = code.trim().to_lowercase();
    ["de", "en", "fr", "it", "es", "ru", "uk", "hi", "zh", "ja", "ko", "pl", "nl", "pt", "tr", "sv", "da", "no", "fi", "cs", "hu", "ar", "multi"]
        .into_iter()
        .find(|l| *l == c)
        .or_else(|| release::languages_in(&c).first().copied())
}

/// Names some sites store twice encoded ("Ð¡Ð¸Ð½Ñ‚ÐµÐ»" for "Синтел"): UTF-8 bytes read as Windows-1252.
/// Turned back when every character maps to one byte and those bytes are valid UTF-8; anything else stays.
fn fix_mojibake(s: &str) -> String {
    const CP1252: [char; 32] = [
        '€', '\u{81}', '‚', 'ƒ', '„', '…', '†', '‡', 'ˆ', '‰', 'Š', '‹', 'Œ', '\u{8d}', 'Ž', '\u{8f}', '\u{90}', '‘', '’', '“', '”', '•', '–', '—',
        '˜', '™', 'š', '›', 'œ', '\u{9d}', 'ž', 'Ÿ',
    ];
    if s.is_ascii() {
        return s.to_owned();
    }
    let bytes: Option<Vec<u8>> = s
        .chars()
        .map(|c| match c as u32 {
            n @ (0..=0x7f | 0xa0..=0xff) => Some(n as u8),
            _ => CP1252.iter().position(|x| *x == c).map(|i| 0x80 + i as u8),
        })
        .collect();
    bytes.and_then(|b| String::from_utf8(b).ok()).filter(|fixed| fixed.chars().count() < s.chars().count()).unwrap_or_else(|| s.to_owned())
}

pub(crate) fn hit(source: &str, hash: &str, name: &str, size: u64, seeders: u64, leechers: u64) -> Option<Hit> {
    Some(Hit {
        source: source.to_owned(),
        infohash: clean_hash(hash)?,
        name: fix_mojibake(name.trim()),
        size,
        seeders: seeders.min(u64::from(u32::MAX)) as u32,
        leechers: leechers.min(u64::from(u32::MAX)) as u32,
        ..Hit::default()
    })
    .filter(|h| !h.name.is_empty())
}

// ---------- orchestration ----------

#[derive(Clone, Serialize)]
struct SourceStatus {
    /// Extension id and its display name.
    id: String,
    name: String,
    /// "ok" | "blocked" (resting) | "error" | "off" (turned off in the settings) | "pending" (partial answer: not done yet)
    status: &'static str,
    count: usize,
    ms: u64,
    error: Option<String>,
}

/// The HTTP client the extensions use.
#[doc(hidden)]
pub fn http_client() -> Result<reqwest::Client, String> {
    Searcher::new().map(|s| s.http)
}

/// Anime hits name episodes "Show - 05", "Show S2 - 01-10" or "[29-38]": (season, first, last).
fn anime_episodes(name: &str) -> Option<(u32, u32, u32)> {
    static DASH: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?:^|[\s_\]])-\s*(\d{1,4})(?:\s*[-~]\s*(\d{1,4}))?(?:v\d)?(?:[\s_\[(.]|$)").expect("static regex"));
    static BRACKET: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[(\d{1,4})(?:\s*[-~]\s*(\d{1,4}))?(?:v\d)?(?:\s*END)?\]").expect("static regex"));
    static SEASON: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)\b(?:s(\d{1,2})|season\s*(\d{1,2})|(\d{1,2})(?:st|nd|rd|th)\s+season)\b").expect("static regex"));
    let c = DASH.captures(name).or_else(|| BRACKET.captures(name))?;
    let first: u32 = c[1].parse().ok()?;
    let last = c.get(2).and_then(|m| m.as_str().parse().ok()).unwrap_or(first);
    let season = SEASON
        .captures(name)
        .and_then(|s| s.get(1).or(s.get(2)).or(s.get(3)).and_then(|m| m.as_str().parse().ok()))
        .unwrap_or(1);
    Some((season, first, last.max(first)))
}

/// Anime naming has no "S01E05": the title must appear somewhere in the name, the episode as an absolute number.
fn wanted_anime(s: &Search, h: &Hit) -> bool {
    let name = format!(" {} ", fold(&h.name));
    if !s.titles.iter().any(|t| name.contains(&format!(" {t} "))) {
        return false;
    }
    let Some((season, episode)) = s.episode else { return true };
    let r = release::parse(&h.name);
    if let (Some(rs), Some(re)) = (r.season, r.episode) {
        return rs == season && re == episode;
    }
    if let Some((se, a, z)) = anime_episodes(&h.name) {
        return se == season && (a..=z).contains(&episode);
    }
    r.pack && r.season == Some(season)
}

/// Whether a text hit really is the requested movie/episode (IMDb hits are trusted).
fn wanted(s: &Search, h: &Hit) -> bool {
    if h.exact || s.titles.is_empty() {
        return true;
    }
    // Anime naming ("Show - 05") is checked besides the normal one when the search is for anime.
    if s.anime && wanted_anime(s, h) {
        return true;
    }
    let r = release::parse(&h.name);
    let title = fold(&r.title);
    if !s.titles.iter().any(|t| title == *t || title.ends_with(&format!(" {t}"))) {
        return false;
    }
    match s.episode {
        Some((season, episode)) => r.season == Some(season) && (r.episode == Some(episode) || r.pack),
        None => r.season.is_none() && s.year.is_none_or(|y| r.year.is_none_or(|ry| ry.abs_diff(y) <= 1)),
    }
}

/// Normalized title without accents, so "Amélie" and "Amelie" compare equal.
pub fn fold(title: &str) -> String {
    let plain: String = title
        .chars()
        .filter(|c| !matches!(c, '\'' | '’'))
        .map(|c| match c.to_lowercase().next().unwrap_or(c) {
            'á' | 'à' | 'â' | 'ä' | 'ã' | 'å' => 'a',
            'é' | 'è' | 'ê' | 'ë' => 'e',
            'í' | 'ì' | 'î' | 'ï' => 'i',
            'ó' | 'ò' | 'ô' | 'ö' | 'õ' | 'ø' => 'o',
            'ú' | 'ù' | 'û' | 'ü' => 'u',
            'ç' => 'c',
            'ñ' => 'n',
            c => c,
        })
        .collect();
    normalize(&plain.replace('ß', "ss").replace('&', " and "))
}

/// What an extension's `search(q)` gets: `query` (main text) plus everything the search knows.
fn request(s: &Search) -> Value {
    json!({
        "query": s.texts.first().or(s.names.first()).cloned().unwrap_or_default(),
        "texts": s.texts, "names": s.names, "titles": s.titles, "imdb": s.imdb,
        "type": s.kind.map(MediaType::as_str), "season": s.episode.map(|e| e.0), "episode": s.episode.map(|e| e.1),
        "year": s.year, "anime": s.anime,
    })
}

/// Asks one extension through the JavaScript runtime.
fn ask_extension(http: reqwest::Client, limit: Duration) -> Runner {
    Arc::new(move |ext: Arc<TorrentProvider>, s: Arc<Search>| {
        let http = http.clone();
        Box::pin(async move {
            let limits = crate::ext_js::Limits { time: limit, ..Default::default() };
            crate::ext_js::run_search(&http, &ext.id, &ext.code, &request(&s), &limits)
                .await
                .map_err(|e| if e == crate::ext_js::TIME_LIMIT { Fail::Timeout } else { Fail::Error(e) })
        })
    })
}

/// Runs all installed torrent extensions (or takes the 5-minute cache or the running job) and merges their hits;
/// see [`Searcher::run`].
async fn collect(st: &AppState, key: String, s: Search, wait: Option<Duration>) -> Snapshot {
    let searcher = &st.torrents.searcher;
    let exts: Vec<Arc<TorrentProvider>> = st.extensions.installed_torrent_providers().into_iter().map(Arc::new).collect();
    // The set of extensions (and their code) is part of the key: installing or updating one asks anew.
    let set: Vec<String> = exts.iter().map(|e| format!("{}:{}", e.id, e.code.len())).collect();
    let off = || crate::torrent::load_settings(st).map(|x| x.sources_off).unwrap_or_default();
    let ask = ask_extension(searcher.http.clone(), searcher.timeout);
    searcher.run(format!("{}|{key}", set.join(",")), s, &exts, off, wait, ask).await
}

/// `partial=1` (3 s) or `partial=<ms>` (100 to 12000): answer after that time with the sources that are done.
fn partial_wait(q: &HashMap<String, String>) -> ApiResult<Option<Duration>> {
    match q.get("partial").map(String::as_str) {
        None | Some("" | "0" | "false") => Ok(None),
        Some("1" | "true") => Ok(Some(PARTIAL_WAIT)),
        Some(v) => match v.parse::<u64>() {
            Ok(ms) if (100..=SOURCE_TIMEOUT.as_millis() as u64).contains(&ms) => Ok(Some(Duration::from_millis(ms))),
            _ => Err(ApiError::bad_request("'partial' must be 1 or a time in ms (100 to 12000)")),
        },
    }
}

/// Filters (`language`, `res`, `source` …; not `lang`: that is the TMDB language of every request), facets and ranking (`mode=fast|quality`) of one request.
fn respond(st: &AppState, snap: &Snapshot, q: &HashMap<String, String>) -> ApiResult<Json<Value>> {
    let found = &snap.found;
    let query = release::Query::from_params(q).map_err(ApiError::bad_request)?;
    let mode = match q.get("mode").map(String::as_str) {
        None => None,
        Some(m @ ("fast" | "quality")) => Some(m),
        Some(_) => return Err(ApiError::bad_request("'mode' must be 'fast' or 'quality'")),
    };
    let filter = load_settings(st)?.filter;
    let (mut results, facets) = release::filter_with_facets(&found.torrents, &query);
    release::rank(&mut results, &release::Ranking { filter: &filter, mode });
    let matched = results.len();
    results.truncate(MAX_RESULTS);
    Ok(Json(json!({
        "results": results, "sources": found.statuses, "facets": facets,
        "total": found.torrents.len(), "matched": matched,
        "pending": snap.pending, "complete": snap.pending == 0,
        // No torrent extension installed (or all turned off in the extension list): nothing can be searched.
        "no_sources": found.statuses.is_empty(),
    })))
}

/// `GET /api/torrents/search?q=`
pub async fn free(State(st): St, Query(q): Params) -> ApiResult<Json<Value>> {
    let text = q.get("q").map(|s| s.trim()).unwrap_or_default();
    if text.len() < 2 {
        return Err(ApiError::bad_request("'q' is required (at least 2 characters)"));
    }
    // `anime=1`: the free search also asks the anime sites.
    let anime = q.get("anime").is_some_and(|v| v == "1" || v == "true");
    let search = Search { texts: vec![text.to_owned()], names: vec![text.to_owned()], anime, ..Search::default() };
    let wait = partial_wait(&q)?;
    let snap = collect(&st, format!("q:{}:{anime}", text.to_lowercase()), search, wait).await;
    respond(&st, &snap, &q)
}

/// `GET /api/torrents/sources`: every installed, turned-on torrent extension with its name, whether the search
/// settings leave it on, its last answer time (`ms`), its timeouts in a row and the minutes it still rests.
pub async fn list_sources(State(st): St) -> ApiResult<Json<Value>> {
    let off = crate::torrent::load_settings(&st)?.sources_off;
    let shared = &st.torrents.searcher.shared;
    let timing = shared.timing.lock().unwrap().clone();
    let resting: HashMap<String, u64> = shared
        .cooldown
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, (until, _))| *until > Instant::now())
        .map(|(id, (until, _))| (id.clone(), until.saturating_duration_since(Instant::now()).as_secs() / 60 + 1))
        .collect();
    let list: Vec<Value> = st
        .extensions
        .installed_torrent_providers()
        .iter()
        .map(|e| {
            let t = timing.get(&e.id);
            json!({
                "id": e.id, "name": e.name, "on": !off.contains(&e.id),
                "ms": t.map(|t| t.ms), "timeouts": t.map_or(0, |t| t.timeouts), "resting_min": resting.get(&e.id),
            })
        })
        .collect();
    Ok(Json(json!(list)))
}

/// `GET /api/torrents/:type/:id?s=&e=`: torrents of one movie / episode.
pub async fn by_title(State(st): St, Path((ty, id)): Path<(String, String)>, Query(q): Params) -> ApiResult<Json<Value>> {
    let t = title_ref(&ty, &id, &q)?;
    let snap = title_snapshot(&st, &t, partial_wait(&q)?).await?;
    respond(&st, &snap, &q)
}

/// All torrents of one movie / episode (merged, unfiltered); also what the auto-download job searches.
pub async fn search_title(st: &AppState, t: &TitleRef) -> ApiResult<Arc<Found>> {
    Ok(title_snapshot(st, t, None).await?.found)
}

async fn title_snapshot(st: &AppState, t: &TitleRef, wait: Option<Duration>) -> ApiResult<Snapshot> {
    let params = [("append_to_response", "external_ids,alternative_titles".to_owned())];
    let v = st.tmdb.get(&format!("/{}/{}", t.kind.as_str(), t.id), &params, Some(TTL_TITLE)).await?;
    // Anime: TMDB animation from Japan, China or Korea. Their release names use the romaji title.
    let animation = v.get("genres").and_then(Value::as_array).into_iter().flatten().any(|g| g["id"].as_u64() == Some(16));
    let anime = animation && matches!(v["original_language"].as_str(), Some("ja" | "zh" | "ko"));
    let romaji: Vec<String> = if anime {
        let alt = v.pointer("/alternative_titles/results").or(v.pointer("/alternative_titles/titles"));
        alt.and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|a| matches!(a["iso_3166_1"].as_str(), Some("JP" | "US" | "GB")))
            .filter_map(|a| a["title"].as_str())
            .filter(|n| n.is_ascii())
            .take(3)
            .map(str::to_owned)
            .collect()
    } else {
        Vec::new()
    };
    let pick = |keys: [&str; 2]| keys.iter().find_map(|k| v.get(*k).and_then(Value::as_str)).unwrap_or_default().to_owned();
    let (local, original) = (pick(["title", "name"]), pick(["original_title", "original_name"]));
    let year = pick(["release_date", "first_air_date"]).get(..4).and_then(|y| y.parse().ok());
    let imdb = [v.get("imdb_id"), v.pointer("/external_ids/imdb_id")]
        .into_iter()
        .flatten()
        .find_map(Value::as_str)
        .filter(|s| s.starts_with("tt"))
        .map(str::to_owned);

    let mut names = vec![original];
    if !names.contains(&local) {
        names.push(local);
    }
    names.retain(|n| !n.is_empty());
    let suffix = match t.episode {
        Some((s, e)) => format!("S{s:02}E{e:02}"),
        None => year.map(|y: u32| y.to_string()).unwrap_or_default(),
    };
    // Romaji alternative titles come first for the anime sites; Latin-script names before others.
    let mut bare: Vec<String> = romaji.clone();
    for n in &names {
        if !bare.contains(n) {
            bare.push(n.clone());
        }
    }
    bare.sort_by_key(|n| !n.is_ascii());
    let search = Search {
        texts: names.iter().map(|n| format!("{n} {suffix}").trim().to_owned()).collect(),
        titles: names.iter().chain(&romaji).map(|n| fold(n)).filter(|n| !n.is_empty()).collect(),
        names: bare,
        imdb,
        kind: Some(t.kind),
        episode: t.episode,
        year,
        anime,
    };
    Ok(collect(st, t.key(), search, wait).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hit(source: &str, hash: &str) -> Hit {
        Hit { source: source.to_owned(), infohash: hash.repeat(40), name: format!("Sintel 2010 1080p {source}"), size: 1 << 30, seeders: 5, ..Hit::default() }
    }

    type Asked = Arc<[std::sync::atomic::AtomicUsize; 2]>;

    /// A searcher with short limits and two made-up sources: "fast" answers at once, "slow" after `slow_ms`.
    /// The counters tell how often each one was asked.
    fn rig(timeout_ms: u64, rest_ms: u64, slow_ms: u64) -> (Searcher, Runner, Asked) {
        use std::sync::atomic::Ordering::SeqCst;
        let mut searcher = Searcher::new().unwrap();
        searcher.timeout = Duration::from_millis(timeout_ms);
        searcher.rest = Duration::from_millis(rest_ms);
        let asked: Asked = Arc::default();
        let count = asked.clone();
        let ask: Runner = Arc::new(move |ext: Arc<TorrentProvider>, _| {
            let count = count.clone();
            Box::pin(async move {
                if ext.id == "fast" {
                    count[0].fetch_add(1, SeqCst);
                    return Ok(vec![hit("fast", "a")]);
                }
                count[1].fetch_add(1, SeqCst);
                tokio::time::sleep(Duration::from_millis(slow_ms)).await;
                Ok(vec![hit("slow", "b")])
            })
        });
        (searcher, ask, asked)
    }

    fn ext(id: &str, code: &str) -> Arc<TorrentProvider> {
        Arc::new(TorrentProvider { id: id.to_owned(), name: format!("Test {id}"), code: Arc::from(code) })
    }

    async fn ask(x: &Searcher, key: &str, sources: &[Arc<TorrentProvider>], wait: Option<u64>, run: &Runner) -> Snapshot {
        x.run(key.to_owned(), Search::default(), sources, Vec::new, wait.map(Duration::from_millis), run.clone()).await
    }

    fn two() -> [Arc<TorrentProvider>; 2] {
        [ext("fast", ""), ext("slow", "")]
    }

    fn status(snap: &Snapshot, id: &str) -> &'static str {
        snap.found.statuses.iter().find(|s| s.id == id).unwrap().status
    }

    #[tokio::test]
    async fn job_from_before_a_cleared_cache_does_not_write_into_it() {
        use std::sync::atomic::Ordering::SeqCst;
        let (x, run, asked) = rig(5000, 5000, 300);
        let first = ask(&x, "k", &two(), Some(50), &run).await;
        assert_eq!(first.pending, 1, "slow is still being asked");
        x.clear_cache(); // sources_off changed
        assert!(x.shared.running.lock().unwrap().is_empty(), "nobody joins the old job");
        tokio::time::sleep(Duration::from_millis(700)).await;
        assert!(!x.shared.cache.lock().unwrap().contains_key("k"), "the old job wrote into the cache");
        let again = ask(&x, "k", &two(), None, &run).await;
        assert_eq!(again.pending, 0);
        assert_eq!((asked[0].load(SeqCst), asked[1].load(SeqCst)), (2, 2), "the sources are asked anew");
        assert!(x.shared.cache.lock().unwrap().contains_key("k"), "the new job does write");
    }

    #[tokio::test]
    async fn partial_answer_comes_after_the_wait_and_the_rest_from_the_job() {
        use std::sync::atomic::Ordering::SeqCst;
        let (x, run, asked) = rig(5000, 5000, 600);
        let start = Instant::now();
        let first = ask(&x, "k", &two(), Some(100), &run).await;
        assert!(start.elapsed() < Duration::from_millis(450), "partial answer took {:?}", start.elapsed());
        assert_eq!((first.pending, first.found.torrents.len()), (1, 1));
        assert_eq!((status(&first, "fast"), status(&first, "slow")), ("ok", "pending"));
        // The second request waits for the same job: nothing is asked twice.
        let second = ask(&x, "k", &two(), None, &run).await;
        assert_eq!((second.pending, second.found.torrents.len()), (0, 2));
        assert_eq!((status(&second, "fast"), status(&second, "slow")), ("ok", "ok"));
        assert!(second.found.torrents.iter().any(|t| t.infohash == first.found.torrents[0].infohash));
        // And a third one takes the cache.
        let third = ask(&x, "k", &two(), Some(100), &run).await;
        assert_eq!((third.pending, third.found.torrents.len()), (0, 2));
        assert_eq!((asked[0].load(SeqCst), asked[1].load(SeqCst)), (1, 1));
    }

    #[tokio::test]
    async fn partial_answer_does_not_wait_when_all_sources_are_done() {
        let (x, run, _) = rig(5000, 5000, 600);
        let start = Instant::now();
        let snap = ask(&x, "k", &[ext("fast", "")], Some(3000), &run).await;
        assert!(start.elapsed() < Duration::from_millis(1500));
        assert_eq!((snap.pending, snap.found.torrents.len()), (0, 1));
    }

    #[tokio::test]
    async fn without_a_wait_the_search_waits_for_every_source() {
        let (x, run, _) = rig(5000, 5000, 300);
        let start = Instant::now();
        let snap = ask(&x, "k", &two(), None, &run).await;
        assert!(start.elapsed() >= Duration::from_millis(300));
        assert_eq!((snap.pending, snap.found.torrents.len()), (0, 2));
    }

    #[tokio::test]
    async fn three_timeouts_in_a_row_rest_a_source() {
        use std::sync::atomic::Ordering::SeqCst;
        // "slow" needs 10 s, the limit is 40 ms, a rest lasts 500 ms.
        let (x, run, asked) = rig(40, 500, 10_000);
        for n in 0..3 {
            let snap = ask(&x, &format!("k{n}"), &two(), None, &run).await;
            assert_eq!((status(&snap, "slow"), snap.found.statuses[1].error.as_deref()), ("error", Some("timeout")));
        }
        assert_eq!(asked[1].load(SeqCst), 3);
        let fourth = ask(&x, "k3", &two(), None, &run).await;
        assert_eq!((status(&fourth, "fast"), status(&fourth, "slow")), ("ok", "blocked"));
        assert!(fourth.found.statuses[1].error.as_deref().unwrap().starts_with(TOO_SLOW));
        assert_eq!((asked[0].load(SeqCst), asked[1].load(SeqCst)), (4, 3));
        tokio::time::sleep(Duration::from_millis(550)).await;
        let fifth = ask(&x, "k4", &two(), None, &run).await;
        assert_eq!(status(&fifth, "slow"), "error");
        assert_eq!(asked[1].load(SeqCst), 4);
    }

    #[test]
    fn an_answer_in_time_clears_the_timeout_count() {
        let (x, _, _) = rig(5000, 5000, 0);
        let (s, slow) = (Search::default(), ext("slow", ""));
        for _ in 0..2 {
            settle(&x.shared, x.rest, &s, &slow, Err(Fail::Timeout), 40);
        }
        settle(&x.shared, x.rest, &s, &slow, Ok(Vec::new()), 7);
        settle(&x.shared, x.rest, &s, &slow, Err(Fail::Timeout), 40);
        assert!(x.shared.cooldown.lock().unwrap().is_empty());
        let t = x.shared.timing.lock().unwrap()["slow"];
        assert_eq!((t.ms, t.timeouts), (40, 1));
    }

    #[test]
    fn reads_the_partial_parameter() {
        let q = |v: &str| HashMap::from([("partial".to_owned(), v.to_owned())]);
        assert!(partial_wait(&HashMap::new()).unwrap().is_none());
        assert_eq!(partial_wait(&q("1")).unwrap(), Some(PARTIAL_WAIT));
        assert_eq!(partial_wait(&q("1500")).unwrap(), Some(Duration::from_millis(1500)));
        assert!(partial_wait(&q("50")).is_err() && partial_wait(&q("soon")).is_err());
    }

    #[test]
    fn anime_hits_match_by_title_and_absolute_episode() {
        let s = Search { titles: vec![fold("Sousou no Frieren"), fold("Frieren")], episode: Some((1, 5)), anime: true, ..Search::default() };
        let named = |name: &str| Hit { source: "anime".into(), name: name.into(), ..Hit::default() };
        assert!(wanted(&s, &named("[Group] Sousou no Frieren - 05 (1080p) [1AB2C3D4].mkv")));
        assert!(wanted(&s, &named("[Group] Sousou no Frieren [01-28][1080p]")));
        assert!(!wanted(&s, &named("[Group] Sousou no Frieren - 06 (1080p)")));
        assert!(!wanted(&s, &named("[Group] Sousou no Frieren S2 - 05 (1080p)")));
        assert!(!wanted(&s, &named("[Group] Dungeon Meshi - 05 (1080p)")));
        assert_eq!(anime_episodes("Sousou no Frieren S2 (01-10) (480p) [Batch]"), None);
        assert_eq!(anime_episodes("Sousou no Frieren S2 - 01-10 (480p)"), Some((2, 1, 10)));
    }

    #[test]
    fn repairs_double_encoded_names() {
        assert_eq!(fix_mojibake("Ð¡Ð¸Ð½Ñ‚ÐµÐ» / Sintel (2010)"), "Синтел / Sintel (2010)");
        assert_eq!(fix_mojibake("[philosophy-raws][è¾›ç‰¹å°”][sintel]"), "[philosophy-raws][辛特尔][sintel]");
        assert_eq!(fix_mojibake("Die fabelhafte Welt der Amélie"), "Die fabelhafte Welt der Amélie");
        assert_eq!(fix_mojibake("Sintel"), "Sintel");
    }

    #[tokio::test]
    async fn without_an_installed_extension_the_search_is_empty() {
        let (x, run, _) = rig(5000, 5000, 0);
        let snap = ask(&x, "k", &[], Some(3000), &run).await;
        assert_eq!((snap.pending, snap.found.torrents.len(), snap.found.statuses.len()), (0, 0, 0));
    }

    /// A local index: answers `/q` with one torrent named after the query, `/hang` never.
    async fn index() -> u16 {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((mut c, _)) = listener.accept().await {
                let mut buf = vec![0u8; 4096];
                let n = c.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                if req.starts_with("GET /hang") {
                    held.push(c);
                    continue;
                }
                let body = r#"[{"hash":"0123456789abcdef0123456789abcdef01234567","title":"Sintel 2010 1080p","bytes":1000,"seed":7}]"#;
                let head = format!("HTTP/1.1 200 OK
content-type: application/json
content-length: {}
connection: close

", body.len());
                let _ = c.write_all(format!("{head}{body}").as_bytes()).await;
            }
        });
        port
    }

    fn provider(port: u16, path: &str) -> String {
        format!(
            r#"class Provider {{ async search(q) {{
                const res = await fetch('http://127.0.0.1:{port}{path}?x=' + encodeURIComponent(q.query));
                return (await res.json()).map(t => ({{ infohash: t.hash, name: t.title, size: t.bytes, seeders: t.seed }}));
            }} }}"#
        )
    }

    #[tokio::test]
    async fn installed_extensions_are_searched_and_a_broken_or_slow_one_does_not_hold_the_others() {
        let port = index().await;
        let mut x = Searcher::new().unwrap();
        x.timeout = Duration::from_millis(1500);
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let run = ask_extension(http, x.timeout);
        let exts = [
            ext("one", &provider(port, "/q")),
            ext("two", &provider(port, "/q")),
            ext("broken", "class Provider { async search(q) { throw new Error('site changed'); } }"),
            ext("hangs", &provider(port, "/hang")),
        ];
        let s = Search { texts: vec!["Sintel 2010".into()], ..Search::default() };
        let start = Instant::now();
        let first = x.run("k".into(), s, &exts, Vec::new, Some(Duration::from_millis(800)), run.clone()).await;
        assert!(start.elapsed() < Duration::from_millis(1400), "the first answer waited for the slow one");
        assert_eq!((status(&first, "one"), status(&first, "two"), status(&first, "broken"), status(&first, "hangs")), ("ok", "ok", "error", "pending"));
        let t = &first.found.torrents;
        assert_eq!((t.len(), t[0].sources.len(), t[0].seeders), (1, 2, 14), "same hash from two extensions merges");
        assert_eq!(first.found.statuses[0].name, "Test one");
        let all = x.run("k".into(), Search::default(), &exts, Vec::new, None, run).await;
        assert_eq!((all.pending, status(&all, "hangs")), (0, "error"));
        assert_eq!(all.found.statuses[3].error.as_deref(), Some("timeout"));
    }

    #[test]
    fn text_hits_must_be_the_requested_title() {
        let movie = Search { titles: vec![fold("Amélie"), fold("Die fabelhafte Welt der Amélie")], year: Some(2001), kind: Some(MediaType::Movie), ..Search::default() };
        let named = |name: &str| Hit { name: name.into(), ..Hit::default() };
        assert!(wanted(&movie, &named("Amelie.2001.German.DL.1080p.BluRay.x264")));
        assert!(wanted(&movie, &named("Die.fabelhafte.Welt.der.Amelie.2001.German.720p")));
        assert!(!wanted(&movie, &named("Amelie.1996.DVDRip")));
        assert!(!wanted(&movie, &named("Amelie.Returns.2001.1080p")));

        let ep = Search { titles: vec![fold("Dark")], episode: Some((1, 3)), kind: Some(MediaType::Tv), ..Search::default() };
        assert!(wanted(&ep, &named("Dark.S01E03.German.1080p.WEB.x264")));
        assert!(wanted(&ep, &named("Dark.S01.German.1080p.WEB.x264")));
        assert!(!wanted(&ep, &named("Dark.S01E04.German.1080p.WEB.x264")));
        assert!(!wanted(&ep, &named("Dark.Matter.S01E03.1080p.WEB.x264")));
        assert!(wanted(&ep, &Hit { name: "anything".into(), exact: true, ..Hit::default() }));
    }
}

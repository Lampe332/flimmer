use std::{
    collections::{HashMap, HashSet},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, MutexGuard, RwLock, Weak,
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

use axum::http::{HeaderMap, StatusCode, header};
use rusqlite::{Connection, ErrorCode, OptionalExtension, params};
use serde::Serialize;
use serde_json::Value;

use crate::{
    db::now_ms,
    error::{ApiError, ApiResult},
};

const BASE: &str = "https://api.themoviedb.org/3";
const MAX_CACHE_ENTRIES: usize = 2000;
/// When the cache is full, the least recently used entries are dropped until this many remain.
const CACHE_KEEP_AFTER_EVICT: usize = MAX_CACHE_ENTRIES * 9 / 10;
/// How long a successful token check answers `/api/status` before it is refreshed in the background.
const STATUS_OK_FOR: Duration = Duration::from_secs(3 * 60 * 60);
/// How long a failed (or unanswered) check is kept before the next background try.
const STATUS_RETRY_AFTER: Duration = Duration::from_secs(60);

pub const TTL_LIST: Duration = Duration::from_secs(30 * 60);
pub const TTL_TITLE: Duration = Duration::from_secs(24 * 60 * 60);
/// TV details / seasons for "Weiterschauen" and "Neue Folgen": new episodes show up within 6 h.
pub const TTL_SHOW: Duration = Duration::from_secs(6 * 60 * 60);

/// An expired answer up to this age is still shown while a new one is fetched (requests only, see `allow_stale`).
const STALE_MS: i64 = 14 * 24 * 60 * 60 * 1000;
/// Requests to TMDB at the same time, over all callers.
const PARALLEL: usize = 20;
/// TMDB answers 429 when it is asked too often: how often a request is repeated, and the longest wait before it.
const RETRIES_429: u32 = 2;
const RETRY_WAIT_MAX: Duration = Duration::from_secs(5);
/// Largest answer that is unpacked (TMDB's own are below 2 MB).
const BODY_MAX: u64 = 32 * 1024 * 1024;

tokio::task_local! {
    /// TMDB language of the current request (`?lang=`), set by the API middleware.
    pub static REQUEST_LANG: String;
    /// Set while expired answers are welcome; raised when the answer used one (or misses an extra that is on its way).
    static STALE: Arc<AtomicBool>;
}

/// Runs `f` with expired answers allowed: they come at once and are renewed in the background. The second value
/// tells whether that happened, so the answer can be marked. Work outside of this always gets current data.
pub async fn allow_stale<F: Future>(f: F) -> (F::Output, bool) {
    let flag = Arc::new(AtomicBool::new(false));
    let out = STALE.scope(flag.clone(), f).await;
    (out, flag.load(Ordering::Relaxed))
}

/// Marks the current answer as not final: better data will be there in a moment.
pub fn mark_stale() {
    let _ = STALE.try_with(|s| s.store(true, Ordering::Relaxed));
}

/// Accepts `xx` or `xx-YY` (ISO 639-1, optional ISO 3166-1 region), e.g. `de-DE`, `en-US`.
pub fn valid_language(s: &str) -> bool {
    let b = s.as_bytes();
    match b.len() {
        2 => b.iter().all(u8::is_ascii_lowercase),
        5 => b[..2].iter().all(u8::is_ascii_lowercase) && b[2] == b'-' && b[3..].iter().all(u8::is_ascii_uppercase),
        _ => false,
    }
}

/// Thin TMDB v3 client with a small in-memory TTL cache and a second stage on the disk (`with_disk`).
/// The key only ever goes to TMDB, see `signed`.
pub struct Tmdb {
    http: reqwest::Client,
    /// Empty until the first-run setup stored one (`needs_setup`).
    token: RwLock<String>,
    pub language: String,
    pub region: String,
    /// The language the last request asked for; background work and calls without `?lang=` use it.
    last_language: RwLock<String>,
    cache: Mutex<HashMap<String, CacheEntry>>,
    /// Use counter for the cache: every hit and insert takes the next number, the smallest is evicted first.
    tick: AtomicU64,
    /// Last token check for `/api/status`: when and with which result.
    status: Mutex<Option<StatusCheck>>,
    status_refreshing: AtomicBool,
    /// Cache keys a background fill is fetching right now (see `claim`).
    pending: Mutex<HashSet<String>>,
    /// Told whenever a background fill ends (see `get_within`).
    filled: tokio::sync::Notify,
    slots: tokio::sync::Semaphore,
    /// Counts `clear_cache`: an answer asked for before it is not stored after it. Changed under the `cache` lock.
    generation: AtomicU64,
    disk: Option<Arc<Disk>>,
    /// Itself, for background renewals. Empty without `with_disk`: then nothing expired is ever answered.
    me: Weak<Tmdb>,
    /// Offline measuring only (`examples/search_eval.rs`): answers recorded to / replayed from files. `None` in the app.
    dump: Option<Dump>,
}

/// Record/replay of TMDB answers, one file per cache key (`sha256(key).json`). Replay never touches the network; a
/// missing file is an error and counted. Record answers from the file when present, else asks TMDB and stores the answer.
pub struct Dump {
    pub dir: std::path::PathBuf,
    pub record: bool,
    /// Answers asked for (past the in-memory cache) and replay misses.
    pub calls: AtomicU64,
    pub misses: AtomicU64,
}

impl Dump {
    fn file(&self, key: &str) -> std::path::PathBuf {
        use sha2::Digest;
        let hash = sha2::Sha256::digest(key.as_bytes());
        self.dir.join(format!("{}.json", hash.iter().map(|b| format!("{b:02x}")).collect::<String>()))
    }

    /// The stored answer: `Ok(Some)` with status and body, `Ok(None)` when not recorded.
    fn read(&self, key: &str) -> Option<(u16, Value)> {
        let text = std::fs::read_to_string(self.file(key)).ok()?;
        let v: Value = serde_json::from_str(&text).ok()?;
        Some((v.get("status").and_then(Value::as_u64).unwrap_or(200) as u16, v.get("body").cloned().unwrap_or(Value::Null)))
    }

    fn write(&self, key: &str, status: u16, body: &Value) {
        let v = serde_json::json!({ "key": key, "status": status, "body": body });
        let _ = std::fs::write(self.file(key), v.to_string());
    }
}

impl Tmdb {
    pub fn new(token: String, language: String, region: String) -> Self {
        let http = reqwest::Client::builder()
            .user_agent(concat!("flimmer/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(15))
            .build()
            .expect("HTTP client must build");
        Self { http, token: RwLock::new(token), last_language: RwLock::new(language.clone()), language, region, cache: Mutex::new(HashMap::new()),
            tick: AtomicU64::new(0),
            status: Mutex::new(None),
            status_refreshing: AtomicBool::new(false),
            pending: Mutex::new(HashSet::new()),
            filled: tokio::sync::Notify::new(),
            slots: tokio::sync::Semaphore::new(PARALLEL),
            generation: AtomicU64::new(0),
            disk: None,
            me: Weak::new(),
            dump: None }
    }

    /// Keeps answers in the SQLite file `path` as well, so they survive a restart. A file that cannot be used is
    /// left out (the app then works from memory).
    pub fn with_disk(self, path: PathBuf) -> Arc<Self> {
        self.with_disk_of(path, DISK_MAX)
    }

    fn with_disk_of(mut self, path: PathBuf, max: i64) -> Arc<Self> {
        self.disk = Disk::open(path, max).map(Arc::new);
        Arc::new_cyclic(|me| {
            self.me = me.clone();
            self
        })
    }

    /// A client that records to / replays from `dump` (offline measuring, never used by the app).
    pub fn with_dump(mut self, dump: Dump) -> Self {
        self.dump = Some(dump);
        self
    }

    pub fn dump(&self) -> Option<&Dump> {
        self.dump.as_ref()
    }

    pub fn has_token(&self) -> bool {
        !self.token.read().expect("token lock").is_empty()
    }

    /// Swaps the token (first-run setup, settings, reset) and drops everything cached with the old one.
    pub fn set_token(&self, token: String) {
        *self.token.write().expect("token lock") = token;
        *self.status.lock().expect("status lock") = None;
        self.clear_cache();
    }

    /// Forgets every answer, in memory and on the disk. The file is emptied by its writer a moment later; nothing is
    /// read from it until then.
    pub fn clear_cache(&self) {
        let mut cache = self.cache.lock().expect("cache lock");
        self.generation.fetch_add(1, Ordering::Relaxed);
        cache.clear();
        if let Some(d) = &self.disk {
            d.clear();
        }
    }

    /// Waits (at most 2 s) until a `clear_cache` has reached the file.
    pub async fn cleared(&self) {
        let until = Instant::now() + Duration::from_secs(2);
        while self.disk.as_ref().is_some_and(|d| d.shared.clearing.load(Ordering::Acquire) > 0) && Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// The request's language (`?lang=`), else the one the last request asked for (at start the stored UI
    /// language, else `config.language`). Spawned tasks lose the request scope but keep the language this way.
    pub fn language(&self) -> String {
        match REQUEST_LANG.try_with(Clone::clone) {
            Ok(lang) => {
                if *self.last_language.read().expect("language lock") != lang {
                    *self.last_language.write().expect("language lock") = lang.clone();
                }
                lang
            }
            Err(_) => self.last_language.read().expect("language lock").clone(),
        }
    }

    /// Sets the fallback language (the UI language stored with the preferences).
    pub fn remember_language(&self, lang: &str) {
        if valid_language(lang) {
            *self.last_language.write().expect("language lock") = lang.to_string();
        }
    }

    /// GET `path` with `language` plus `params`. `ttl = None` bypasses the cache.
    /// The language is part of the cache key, so each language is cached separately.
    pub async fn get(&self, path: &str, params: &[(&str, String)], ttl: Option<Duration>) -> ApiResult<Value> {
        self.get_in(&self.language(), path, params, ttl).await
    }

    /// Like `get`, in the given `language` instead of the request's.
    pub async fn get_in(&self, language: &str, path: &str, params: &[(&str, String)], ttl: Option<Duration>) -> ApiResult<Value> {
        let query = query_of(language, params);
        let key = key_of(path, &query);

        let token = self.token.read().expect("token lock").clone();
        if token.is_empty() && self.dump.as_ref().is_none_or(|d| d.record) {
            return Err(ApiError::needs_setup());
        }
        if let Some(ttl) = ttl
            && let Some(hit) = self.lookup(&key).await
        {
            if hit.expires > now_ms() {
                return Ok(hit.value);
            }
            if STALE.try_with(|_| ()).is_ok() && self.renew(path, &query, &key, ttl) {
                mark_stale();
                return Ok(hit.value);
            }
        }
        if let Some(d) = &self.dump {
            d.calls.fetch_add(1, Ordering::Relaxed);
            match d.read(&key) {
                Some((404, _)) => return Err(ApiError::not_found("not found on TMDB")),
                Some((_, value)) => {
                    if let Some(ttl) = ttl {
                        self.cache_put(key, ttl, value.clone());
                    }
                    return Ok(value);
                }
                None if !d.record => {
                    d.misses.fetch_add(1, Ordering::Relaxed);
                    return Err(ApiError::bad_gateway(format!("replay miss: {key}")));
                }
                None => {}
            }
        }

        self.fetch(&token, path, &query, key, ttl).await
    }

    /// An extra (logo, English title) for an answer that must not wait: a stored one at once, else what TMDB sends
    /// within `wait`. Later than that, the answer goes out without it, is marked, and the fetch goes on.
    pub async fn get_within(&self, wait: Duration, language: &str, path: &str, params: &[(&str, String)], ttl: Duration) -> Option<Value> {
        let query = query_of(language, params);
        let key = key_of(path, &query);
        if !self.has_token() {
            return None;
        }
        if self.me.strong_count() == 0 {
            return tokio::time::timeout(wait, self.get_in(language, path, params, Some(ttl))).await.ok()?.ok();
        }
        if let Some(hit) = self.lookup(&key).await {
            if hit.expires <= now_ms() && self.renew(path, &query, &key, ttl) {
                mark_stale();
            }
            return Some(hit.value);
        }
        self.renew(path, &query, &key, ttl);
        let filled = async {
            loop {
                let next = self.filled.notified();
                tokio::pin!(next);
                next.as_mut().enable();
                if let Some(v) = self.cache_hit(&key) {
                    return Some(v);
                }
                if !self.pending.lock().expect("pending lock").contains(&key) {
                    return None; // TMDB has none, or could not be asked
                }
                next.await;
            }
        };
        match tokio::time::timeout(wait, filled).await {
            Ok(v) => v,
            Err(_) => {
                mark_stale();
                None
            }
        }
    }

    /// Fetches `key` in the background, unless that is already going on. False if this client cannot do that.
    fn renew(&self, path: &str, query: &[(&str, String)], key: &str, ttl: Duration) -> bool {
        let Some(me) = self.me.upgrade() else { return false };
        if !self.pending.lock().expect("pending lock").insert(key.to_string()) {
            return true;
        }
        let query: Vec<(String, String)> = query.iter().map(|(k, v)| (k.to_string(), v.clone())).collect();
        let (path, key) = (path.to_string(), key.to_string());
        tokio::spawn(async move {
            let token = me.token.read().expect("token lock").clone();
            let _ = me.fetch(&token, &path, &query, key.clone(), Some(ttl)).await;
            me.unclaim(&key);
        });
        true
    }

    /// Asks TMDB and stores the answer under `key` for `ttl`.
    async fn fetch<Q: Serialize + ?Sized>(&self, token: &str, path: &str, query: &Q, key: String, ttl: Option<Duration>) -> ApiResult<Value> {
        let unreachable = || ApiError::bad_gateway("TMDB is not reachable");
        let invalid = || ApiError::bad_gateway("TMDB returned an invalid response");
        let generation = self.generation.load(Ordering::Relaxed);
        // Held while waiting after a 429 as well, so fewer requests go out just then.
        let _slot = self.slots.acquire().await.map_err(|_| unreachable())?;
        let mut tries = 0;
        let resp = loop {
            let resp = signed(self.http.get(format!("{BASE}{path}")), token)
                // Unpacked here: reqwest's own switch would change every other client of the app, streams included.
                .header(header::ACCEPT_ENCODING, "gzip")
                .query(query)
                .send()
                .await
                .map_err(|_| unreachable())?;
            if resp.status() != StatusCode::TOO_MANY_REQUESTS || tries == RETRIES_429 {
                break resp;
            }
            tries += 1;
            tokio::time::sleep(retry_wait(resp.headers(), tries)).await;
        };

        let status = resp.status();
        if status == StatusCode::NOT_FOUND {
            if let Some(d) = &self.dump {
                d.write(&key, 404, &Value::Null);
            }
            return Err(ApiError::not_found("not found on TMDB"));
        }
        if !status.is_success() {
            return Err(ApiError::bad_gateway(format!("TMDB responded with status {}", status.as_u16())));
        }
        let gzip = resp.headers().get(header::CONTENT_ENCODING).is_some_and(|v| v.as_bytes().eq_ignore_ascii_case(b"gzip"));
        let body = resp.bytes().await.map_err(|_| invalid())?;
        let body = if gzip { unpack(flate2::read::GzDecoder::new(&body[..])).ok_or_else(invalid)? } else { body.to_vec() };
        let value: Value = serde_json::from_slice(&body).map_err(|_| invalid())?;
        if let Some(d) = &self.dump {
            d.write(&key, 200, &value);
        }

        if let Some(ttl) = ttl {
            self.store(key, ttl, value.clone(), body, generation);
        }
        Ok(value)
    }

    /// The stored answer for `key`, expired ones up to `STALE_MS` old included: from memory, else from the disk.
    async fn lookup(&self, key: &str) -> Option<Hit> {
        let usable = |h: &Hit| h.expires > now_ms() || now_ms() - h.fetched <= STALE_MS;
        if let Some(hit) = self.in_memory(key) {
            return Some(hit).filter(usable);
        }
        self.load_keys(vec![key.to_string()]).await;
        self.in_memory(key).filter(usable)
    }

    /// Brings the stored answers for `keys` from the disk into memory.
    async fn load_keys(&self, keys: Vec<String>) {
        let Some(disk) = self.disk.clone() else { return };
        let generation = self.generation.load(Ordering::Relaxed);
        let read = move || keys.into_iter().filter_map(|k| disk.read(&k).map(|h| (k, h))).collect::<Vec<_>>();
        for (key, hit) in tokio::task::spawn_blocking(read).await.unwrap_or_default() {
            let mut cache = self.cache.lock().expect("cache lock");
            if self.generation.load(Ordering::Relaxed) == generation && !cache.contains_key(&key) {
                self.insert(&mut cache, key, hit);
            }
        }
    }

    /// Reads the plain answers for `paths` from the disk, for the `cached_in` calls that follow.
    pub async fn load(&self, language: &str, paths: &[String]) {
        let query = query_of(language, &[]);
        let missing: Vec<String> = {
            let cache = self.cache.lock().expect("cache lock");
            paths.iter().map(|p| key_of(p, &query)).filter(|k| !cache.contains_key(k)).collect()
        };
        if !missing.is_empty() {
            self.load_keys(missing).await;
        }
    }

    /// The value in memory for `key`, expired or not; marks it as just used.
    fn in_memory(&self, key: &str) -> Option<Hit> {
        let mut cache = self.cache.lock().expect("cache lock");
        let e = cache.get_mut(key)?;
        e.used = self.tick.fetch_add(1, Ordering::Relaxed);
        Some(e.hit.clone())
    }

    /// The unexpired cached value for `key`; marks it as just used.
    fn cache_hit(&self, key: &str) -> Option<Value> {
        self.in_memory(key).filter(|h| h.expires > now_ms()).map(|h| h.value)
    }

    fn cache_put(&self, key: String, ttl: Duration, value: Value) {
        let fetched = now_ms();
        let mut cache = self.cache.lock().expect("cache lock");
        self.insert(&mut cache, key, Hit { fetched, expires: fetched + ttl.as_millis() as i64, value });
    }

    /// Stores a fresh answer in memory and on the disk (`body`: its JSON text), unless the cache was cleared since.
    fn store(&self, key: String, ttl: Duration, value: Value, body: Vec<u8>, generation: u64) {
        let fetched = now_ms();
        let expires = fetched + ttl.as_millis() as i64;
        let mut cache = self.cache.lock().expect("cache lock");
        if self.generation.load(Ordering::Relaxed) != generation {
            return;
        }
        if let Some(d) = &self.disk {
            // Under the cache lock, so a clear that comes next is also next in the writer's queue.
            d.put(Row { key: key.clone(), fetched, expires, body });
        }
        self.insert(&mut cache, key, Hit { fetched, expires, value });
    }

    /// A full cache first drops expired entries, then the least recently used ones down to
    /// `CACHE_KEEP_AFTER_EVICT`, so the titles in use (watchlist, history) stay cached.
    fn insert(&self, cache: &mut HashMap<String, CacheEntry>, key: String, hit: Hit) {
        let used = self.tick.fetch_add(1, Ordering::Relaxed);
        if cache.len() >= MAX_CACHE_ENTRIES && !cache.contains_key(&key) {
            let now = now_ms();
            cache.retain(|_, e| e.hit.expires > now);
            if cache.len() > CACHE_KEEP_AFTER_EVICT {
                let mut ticks: Vec<u64> = cache.values().map(|e| e.used).collect();
                let drop = cache.len() - CACHE_KEEP_AFTER_EVICT;
                let cut = *ticks.select_nth_unstable(drop - 1).1;
                cache.retain(|_, e| e.used > cut);
            }
        }
        cache.insert(key, CacheEntry { used, hit });
    }

    /// Like `cached_in`, but an expired answer up to 14 days old counts too.
    pub fn stale_in(&self, language: &str, path: &str) -> Option<Value> {
        let hit = self.in_memory(&key_of(path, &query_of(language, &[])))?;
        (now_ms() - hit.fetched <= STALE_MS).then_some(hit.value)
    }

    /// The cached, unexpired answer for `path` in `language`; never asks TMDB.
    pub fn cached_in(&self, language: &str, path: &str) -> Option<Value> {
        self.cache_hit(&key_of(path, &query_of(language, &[])))
    }

    /// Marks `path` in `language` as being fetched in the background. False if another fill already has it.
    pub fn claim(&self, language: &str, path: &str) -> bool {
        self.pending.lock().expect("pending lock").insert(key_of(path, &query_of(language, &[])))
    }

    pub fn release(&self, language: &str, path: &str) {
        self.unclaim(&key_of(path, &query_of(language, &[])));
    }

    fn unclaim(&self, key: &str) {
        self.pending.lock().expect("pending lock").remove(key);
        self.filled.notify_waiters();
    }

    #[cfg(test)]
    pub fn put_cached(&self, language: &str, path: &str, value: Value) {
        self.cache_put(key_of(path, &query_of(language, &[])), TTL_TITLE, value);
    }

    #[cfg(test)]
    fn cache_len(&self) -> usize {
        self.cache.lock().expect("cache lock").len()
    }

    /// True if the token is accepted by TMDB. Asks TMDB every time; `/api/status` uses `status_ok`.
    pub async fn check(&self) -> bool {
        self.has_token() && self.get("/configuration", &[], None).await.is_ok()
    }

    /// `tmdb_ok` for `/api/status` without a TMDB round trip per call: the last check's result.
    /// Only the first call (and the first after a token change) waits for TMDB; a stale result
    /// (3 h if fine, 1 min if not) is answered as is and refreshed in the background.
    pub async fn status_ok(self: &Arc<Self>) -> bool {
        if !self.has_token() {
            return false;
        }
        let known = self.status.lock().expect("status lock").clone();
        match known {
            None => self.refresh_status().await,
            Some(s) => {
                if Instant::now() >= s.until &&!self.status_refreshing.swap(true, Ordering::AcqRel) {
                    let bg = self.clone();
                    tokio::spawn(async move {
                        bg.refresh_status().await;
                        bg.status_refreshing.store(false, Ordering::Release);
                    });
                }
                s.ok
            }
        }
    }

    /// Asks TMDB once and stores the answer. When TMDB cannot be reached (offline, timeout, 5xx), the
    /// last known result stays (false if there is none) and is retried after `STATUS_RETRY_AFTER`.
    async fn refresh_status(&self) -> bool {
        let token = self.token.read().expect("token lock").clone();
        if token.is_empty() {
            return false;
        }
        let answer = match signed(self.http.get(format!("{BASE}/configuration")), &token).send().await {
            Ok(r) if r.status().is_success() => Some(true),
            Ok(r) if matches!(r.status(), StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) => Some(false),
            _ => None,
        };
        self.store_status(&token, answer)
    }

    /// Records a check made with `token` (`None`: TMDB did not answer); ignored if the token changed meanwhile.
    fn store_status(&self, token: &str, answer: Option<bool>) -> bool {
        if *self.token.read().expect("token lock") != token {
            return answer.unwrap_or(false);
        }
        let mut status = self.status.lock().expect("status lock");
        let ok = answer.or(status.as_ref().map(|s| s.ok)).unwrap_or(false);
        // A good answer holds for 3 h; a bad or missing one (old result kept) is retried after a minute.
        let fresh_for = if answer == Some(true) { STATUS_OK_FOR } else { STATUS_RETRY_AFTER };
        *status = Some(StatusCheck { until: Instant::now() + fresh_for, ok });
        ok
    }

    /// Tries a token without storing it: `Ok` if TMDB accepts it, else why not.
    pub async fn try_token(&self, token: &str) -> Result<(), TokenProblem> {
        let resp = signed(self.http.get(format!("{BASE}/authentication")), token)
            .send()
            .await
            .map_err(|_| TokenProblem::Unreachable)?;
        match resp.status() {
            s if s.is_success() => Ok(()),
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Err(TokenProblem::Rejected),
            _ => Err(TokenProblem::Unreachable),
        }
    }
}

/// TMDB hands out two keys side by side: the short "API key" and the long "read access token". Both work here.
pub(crate) fn is_short_key(token: &str) -> bool {
    token.len() == 32 && token.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The long token goes into the header, the short key can only go into the address (which is never logged).
fn signed(req: reqwest::RequestBuilder, token: &str) -> reqwest::RequestBuilder {
    if is_short_key(token) { req.query(&[("api_key", token)]) } else { req.bearer_auth(token) }
}

struct CacheEntry {
    /// Value of `Tmdb::tick` at the last use; smaller means longer unused.
    used: u64,
    hit: Hit,
}

/// A stored answer. Times in Unix ms, so they hold across a restart.
#[derive(Clone)]
struct Hit {
    fetched: i64,
    expires: i64,
    value: Value,
}

/// How long to wait after a 429: what TMDB asks for, else a second more with every try.
fn retry_wait(headers: &HeaderMap, tries: u32) -> Duration {
    let asked = headers.get(header::RETRY_AFTER).and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse().ok());
    Duration::from_secs(asked.unwrap_or(u64::from(tries)).max(1)).min(RETRY_WAIT_MAX)
}

/// Everything `r` unpacks to; `None` if it is damaged or larger than `BODY_MAX`.
fn unpack(r: impl Read) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    r.take(BODY_MAX + 1).read_to_end(&mut out).ok()?;
    (out.len() as u64 <= BODY_MAX).then_some(out)
}

// ---------- second stage: answers on the disk ----------

/// Most the file may hold. With the write-ahead log (`journal_size_limit`) and a batch on top it stays below 80 MB.
const DISK_MAX: i64 = 68 * 1024 * 1024;
/// Answers are written together: after this time, or once this many wait.
const BATCH_WAIT: Duration = Duration::from_millis(300);
const BATCH_MAX: usize = 64;
/// Raised when the table changes; a file of another version is made anew (it is only a cache).
const DISK_VERSION: i64 = 1;

/// TMDB answers in an SQLite file of their own, zlib-compressed. Read on a blocking thread, written in batches by
/// one thread that ends with the `Disk`. The keys hold path and parameters, never the token.
struct Disk {
    shared: Arc<DiskShared>,
    jobs: mpsc::Sender<Job>,
}

struct DiskShared {
    path: PathBuf,
    max: i64,
    /// `None` while the file cannot be used.
    read: Mutex<Option<Connection>>,
    /// Clears the writer has not done yet; nothing is read meanwhile.
    clearing: AtomicU64,
}

struct Row {
    key: String,
    fetched: i64,
    expires: i64,
    body: Vec<u8>,
}

enum Job {
    Put(Row),
    Clear,
    /// The file turned out to be damaged while reading.
    Renew,
    #[cfg(test)]
    Flush(mpsc::Sender<()>),
}

impl Disk {
    fn open(path: PathBuf, max: i64) -> Option<Self> {
        let (write, read) = match open_disk(&path) {
            Ok(c) => c,
            Err(e) => {
                eprintln!("film data cache: {e}; starting with an empty one");
                remove_disk(&path);
                open_disk(&path).inspect_err(|e| eprintln!("film data cache is off: {e}")).ok()?
            }
        };
        // The stream cache deletes what was not touched for a day from the same folder; writes go to the log first.
        if let Ok(f) = std::fs::File::options().write(true).open(&path) {
            let _ = f.set_modified(std::time::SystemTime::now());
        }
        let shared = Arc::new(DiskShared { path, max, read: Mutex::new(Some(read)), clearing: AtomicU64::new(0) });
        let (jobs, queue) = mpsc::channel();
        let own = shared.clone();
        std::thread::Builder::new().name("tmdb-cache".into()).spawn(move || write_loop(&own, write, &queue)).ok()?;
        Some(Self { shared, jobs })
    }

    fn put(&self, row: Row) {
        let _ = self.jobs.send(Job::Put(row));
    }

    fn clear(&self) {
        self.shared.clearing.fetch_add(1, Ordering::AcqRel);
        if self.jobs.send(Job::Clear).is_err() {
            // No writer: nothing may be read any more either.
            *self.shared.reader() = None;
        }
    }

    /// Blocking (a file read), so only from a blocking thread.
    fn read(&self, key: &str) -> Option<Hit> {
        if self.shared.clearing.load(Ordering::Acquire) > 0 {
            return None;
        }
        let row = {
            let conn = self.shared.reader();
            let mut stmt = conn.as_ref()?.prepare_cached("SELECT fetched_at, expires_at, data FROM answers WHERE key = ?1").ok()?;
            stmt.query_row([key], |r| Ok((r.get(0)?, r.get(1)?, r.get::<_, Vec<u8>>(2)?))).optional()
        };
        let (fetched, expires, data) = match row {
            Ok(row) => row?,
            Err(e) => {
                if damaged(&e) {
                    let _ = self.jobs.send(Job::Renew);
                }
                return None;
            }
        };
        let value = serde_json::from_slice(&unpack(flate2::read::ZlibDecoder::new(&data[..]))?).ok()?;
        Some(Hit { fetched, expires, value })
    }

    #[cfg(test)]
    fn flush(&self) {
        let (tx, rx) = mpsc::channel();
        self.jobs.send(Job::Flush(tx)).unwrap();
        rx.recv_timeout(Duration::from_secs(20)).unwrap();
    }
}

impl DiskShared {
    fn reader(&self) -> MutexGuard<'_, Option<Connection>> {
        self.read.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Deletes the file and starts an empty one.
    fn renew(&self, write: &mut Option<Connection>) {
        let mut read = self.reader();
        // Closed first: Windows does not delete an open file.
        (*read, *write) = (None, None);
        remove_disk(&self.path);
        match open_disk(&self.path) {
            Ok((w, r)) => (*write, *read) = (Some(w), Some(r)),
            Err(e) => eprintln!("film data cache is off: {e}"),
        }
    }
}

/// The writer's and the readers' connection to the file at `path`, created if needed.
fn open_disk(path: &Path) -> rusqlite::Result<(Connection, Connection)> {
    let write = Connection::open(path)?;
    let version: i64 = write.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if version != 0 && version != DISK_VERSION {
        return Err(rusqlite::Error::InvalidQuery);
    }
    // `auto_vacuum` only takes effect before the first table: the file shrinks again after a clear.
    write.execute_batch(&format!(
        "PRAGMA auto_vacuum = INCREMENTAL;
         PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA journal_size_limit = 4194304;
         CREATE TABLE IF NOT EXISTS answers (
             key        TEXT    PRIMARY KEY,
             fetched_at INTEGER NOT NULL,
             expires_at INTEGER NOT NULL,
             data       BLOB    NOT NULL
         );
         CREATE INDEX IF NOT EXISTS answers_age ON answers (fetched_at);
         PRAGMA user_version = {DISK_VERSION};"
    ))?;
    let read = Connection::open(path)?;
    read.execute_batch("PRAGMA query_only = ON;")?;
    read.query_row("SELECT data FROM answers ORDER BY fetched_at LIMIT 1", [], |_| Ok(())).optional()?;
    Ok((write, read))
}

fn remove_disk(path: &Path) {
    for end in ["", "-wal", "-shm"] {
        let mut p = path.as_os_str().to_owned();
        p.push(end);
        let _ = std::fs::remove_file(p);
    }
}

fn damaged(e: &rusqlite::Error) -> bool {
    matches!(e.sqlite_error_code(), Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase))
}

fn write_loop(shared: &DiskShared, write: Connection, jobs: &mpsc::Receiver<Job>) {
    let mut write = Some(write);
    // What is too old to be shown goes at the start.
    if let Some(c) = &write {
        let now = now_ms();
        let _ = c.execute("DELETE FROM answers WHERE fetched_at < ?1 AND expires_at < ?2", params![now - STALE_MS, now]);
    }
    while let Ok(first) = jobs.recv() {
        let until = Instant::now() + BATCH_WAIT;
        let mut batch = vec![first];
        while batch.len() < BATCH_MAX && matches!(batch.last(), Some(Job::Put(_))) {
            match jobs.recv_timeout(until.saturating_duration_since(Instant::now())) {
                Ok(job) => batch.push(job),
                Err(_) => break,
            }
        }
        // "Clear cache" may have deleted the file below the open connection (not on Windows).
        if !shared.path.exists() {
            shared.renew(&mut write);
        }
        let mut rows = Vec::new();
        for job in batch {
            match job {
                Job::Put(row) => rows.push(row),
                Job::Clear => {
                    rows.clear();
                    if write.as_ref().is_none_or(|c| empty(c).is_err()) {
                        shared.renew(&mut write);
                    }
                    shared.clearing.fetch_sub(1, Ordering::AcqRel);
                }
                Job::Renew => shared.renew(&mut write),
                #[cfg(test)]
                Job::Flush(done) => {
                    save(shared, &mut write, &std::mem::take(&mut rows));
                    let _ = done.send(());
                }
            }
        }
        save(shared, &mut write, &rows);
    }
}

fn empty(c: &Connection) -> rusqlite::Result<()> {
    c.execute("DELETE FROM answers", [])?;
    shrink(c)
}

/// Writes `rows` in one transaction; into a new file if this one is damaged.
fn save(shared: &DiskShared, write: &mut Option<Connection>, rows: &[Row]) {
    if rows.is_empty() {
        return;
    }
    let packed: Vec<(&Row, Vec<u8>)> = rows.iter().filter_map(|r| Some((r, pack(&r.body).ok()?))).collect();
    for _ in 0..2 {
        let Some(c) = write.as_mut() else { return };
        match put_rows(c, &packed).and_then(|()| trim(c, shared.max)) {
            Err(e) if damaged(&e) => shared.renew(write),
            Err(e) => return eprintln!("film data cache: {e}"),
            Ok(()) => return,
        }
    }
}

fn pack(body: &[u8]) -> std::io::Result<Vec<u8>> {
    let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    z.write_all(body)?;
    z.finish()
}

fn put_rows(c: &mut Connection, rows: &[(&Row, Vec<u8>)]) -> rusqlite::Result<()> {
    let tx = c.transaction()?;
    {
        let mut stmt = tx.prepare_cached("INSERT OR REPLACE INTO answers (key, fetched_at, expires_at, data) VALUES (?1, ?2, ?3, ?4)")?;
        for (r, data) in rows {
            stmt.execute(params![r.key, r.fetched, r.expires, data])?;
        }
    }
    tx.commit()
}

/// Deletes the oldest answers, a tenth at a time, until at most `max` bytes are in use.
fn trim(c: &Connection, max: i64) -> rusqlite::Result<()> {
    let num = |sql: &str| c.query_row(sql, [], |r| r.get::<_, i64>(0));
    let page = num("PRAGMA page_size")?;
    let mut dropped = false;
    while (num("PRAGMA page_count")? - num("PRAGMA freelist_count")?) * page > max {
        let some = (num("SELECT count(*) FROM answers")? / 10).max(1);
        if c.execute("DELETE FROM answers WHERE rowid IN (SELECT rowid FROM answers ORDER BY fetched_at LIMIT ?1)", [some])? == 0 {
            break;
        }
        dropped = true;
    }
    if dropped {
        shrink(c)?;
    }
    Ok(())
}

/// Gives freed pages back to the disk. The vacuum frees one page per step, so it has to be read to its end.
fn shrink(c: &Connection) -> rusqlite::Result<()> {
    for sql in ["PRAGMA incremental_vacuum", "PRAGMA wal_checkpoint(TRUNCATE)"] {
        let mut stmt = c.prepare(sql)?;
        let mut rows = stmt.raw_query();
        while rows.next()?.is_some() {}
    }
    Ok(())
}

#[derive(Clone)]
struct StatusCheck {
    /// Answered from memory until then, afterwards refreshed in the background.
    until: Instant,
    ok: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum TokenProblem {
    /// TMDB said no (wrong or revoked token).
    Rejected,
    /// TMDB could not be asked (offline, timeout, server error).
    Unreachable,
}

fn query_of<'a>(language: &str, params: &[(&'a str, String)]) -> Vec<(&'a str, String)> {
    let mut query: Vec<(&str, String)> = Vec::with_capacity(params.len() + 1);
    query.push(("language", language.to_string()));
    query.extend(params.iter().cloned());
    query
}

fn key_of(path: &str, query: &[(&str, String)]) -> String {
    format!("{path}?{}", query.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn language_codes() {
        for ok in ["de", "en", "de-DE", "en-US"] {
            assert!(valid_language(ok), "{ok}");
        }
        for bad in ["", "e", "EN", "en_US", "en-us", "english", "de-DE&x=1"] {
            assert!(!valid_language(bad), "{bad}");
        }
    }

    #[tokio::test]
    async fn request_language_overrides_config() {
        let t = Tmdb::new(String::new(), "de-DE".into(), "DE".into());
        assert_eq!(t.language(), "de-DE");
        let inner = REQUEST_LANG.scope("en-US".into(), async { t.language() }).await;
        assert_eq!(inner, "en-US");
    }

    #[tokio::test]
    async fn background_work_keeps_the_last_request_language() {
        let t = std::sync::Arc::new(Tmdb::new(String::new(), "en-US".into(), "US".into()));
        t.remember_language("de");
        assert_eq!(t.language(), "de");
        t.remember_language("<bad>");
        assert_eq!(t.language(), "de");
        let _ = REQUEST_LANG.scope("es-ES".into(), async { t.language() }).await;
        let bg = t.clone();
        let spawned = tokio::spawn(async move { bg.language() }).await.unwrap();
        assert_eq!(spawned, "es-ES");
        assert_eq!(t.language(), "es-ES");
    }

    #[tokio::test]
    async fn without_token_every_call_asks_for_setup() {
        let t = Tmdb::new(String::new(), "de-DE".into(), "DE".into());
        assert!(!t.has_token());
        assert!(!t.check().await, "no network call without a token");
        let err = t.get("/movie/popular", &[], None).await.unwrap_err();
        assert!(format!("{err:?}").contains("needs_setup"));
        t.set_token("x".into());
        assert!(t.has_token());
    }

    #[test]
    fn a_full_cache_drops_the_least_recently_used_entries() {
        let t = Tmdb::new("x".into(), "de-DE".into(), "DE".into());
        for i in 0..MAX_CACHE_ENTRIES {
            t.put_cached("de-DE", &format!("/movie/{i}"), serde_json::json!({ "id": i }));
        }
        // The watchlist reads its first 50 titles again, so they are the most recently used old ones.
        for i in 0..50 {
            assert!(t.cached_in("de-DE", &format!("/movie/{i}")).is_some());
        }
        for i in 0..1000 {
            t.put_cached("de-DE", &format!("/tv/{i}"), serde_json::json!({ "id": i }));
        }
        assert!(t.cache_len() <= MAX_CACHE_ENTRIES);
        assert!(t.cache_len() >= CACHE_KEEP_AFTER_EVICT, "never emptied completely: {}", t.cache_len());
        for i in 0..50 {
            assert!(t.cached_in("de-DE", &format!("/movie/{i}")).is_some(), "recently used /movie/{i} kept");
        }
        for i in 0..1000 {
            assert!(t.cached_in("de-DE", &format!("/tv/{i}")).is_some(), "new /tv/{i} kept");
        }
        assert!(t.cached_in("de-DE", "/movie/60").is_none(), "an old unused entry went first");
    }

    #[tokio::test]
    async fn status_answers_from_the_last_check_without_asking_tmdb() {
        // "x" is no valid token: asking TMDB would give 401 (or fail offline), i.e. false.
        let t = Arc::new(Tmdb::new("x".into(), "de-DE".into(), "DE".into()));
        assert!(t.store_status("x", Some(true)));
        let t0 = Instant::now();
        for _ in 0..100 {
            assert!(t.status_ok().await, "fresh result answered from memory");
        }
        assert!(t0.elapsed() < Duration::from_millis(50), "no network round trip: {:?}", t0.elapsed());
        assert!(!t.status_refreshing.load(Ordering::Acquire), "a fresh result starts no refresh");
        // TMDB not reachable: the last known result stays, retried after STATUS_RETRY_AFTER.
        assert!(t.store_status("x", None));
        let s = t.status.lock().unwrap().clone().unwrap();
        assert!(s.ok && s.until <= Instant::now() + STATUS_RETRY_AFTER);
        // A token change forgets the result; a check made with the old token is not stored.
        t.set_token("y".into());
        assert!(t.status.lock().unwrap().is_none());
        t.store_status("x", Some(true));
        assert!(t.status.lock().unwrap().is_none());
        t.set_token(String::new());
        assert!(!t.status_ok().await, "no token, no check");
    }

    /// A folder of its own per test; the file's connections close with the client, a moment later.
    fn disk_file(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("flimmer-tmdb-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("tmdb.db")
    }

    fn on_disk(path: &Path, max: i64) -> Arc<Tmdb> {
        Tmdb::new("geheim-token".into(), "de-DE".into(), "DE".into()).with_disk_of(path.to_path_buf(), max)
    }

    /// Stores an answer that was fetched `age` ago and held for an hour.
    fn stored(t: &Tmdb, path: &str, age: Duration, body: &str) {
        let fetched = now_ms() - age.as_millis() as i64;
        let key = key_of(path, &query_of("de-DE", &[]));
        t.disk.as_ref().unwrap().put(Row { key, fetched, expires: fetched + 3_600_000, body: body.into() });
        t.disk.as_ref().unwrap().flush();
    }

    const HOUR: Duration = Duration::from_secs(3600);

    #[tokio::test]
    async fn an_expired_answer_is_shown_and_renewed_once() {
        let file = disk_file("stale");
        {
            let t = on_disk(&file, DISK_MAX);
            stored(&t, "/movie/1", Duration::ZERO, r#"{"title":"frisch"}"#);
            stored(&t, "/movie/2", 5 * HOUR, r#"{"title":"alt"}"#);
            stored(&t, "/movie/3", 15 * 24 * HOUR, r#"{"title":"zu alt"}"#);
        }
        // "Restart": a new client on the same file. All permits taken, so no renewal reaches the network.
        let t = on_disk(&file, DISK_MAX);
        let block = t.slots.acquire_many(PARALLEL as u32).await.unwrap();
        let (v, stale) = allow_stale(t.get("/movie/1", &[], Some(HOUR))).await;
        assert_eq!((v.unwrap()["title"].as_str(), stale), (Some("frisch"), false));
        assert!(t.pending.lock().unwrap().is_empty(), "a fresh answer is not renewed");
        for _ in 0..3 {
            let (v, stale) = allow_stale(t.get("/movie/2", &[], Some(HOUR))).await;
            assert_eq!((v.unwrap()["title"].as_str(), stale), (Some("alt"), true));
        }
        assert_eq!(t.pending.lock().unwrap().len(), 1, "one renewal for three requests");
        // Background work does not take the expired one, and nobody the one that is too old.
        let wait = Duration::from_millis(100);
        assert!(tokio::time::timeout(wait, t.get("/movie/2", &[], Some(HOUR))).await.is_err(), "waits for a current answer");
        assert!(tokio::time::timeout(wait, allow_stale(t.get("/movie/3", &[], Some(HOUR)))).await.is_err());
        // The renewed answer replaces the old one, in memory and on the disk.
        let key = key_of("/movie/2", &query_of("de-DE", &[]));
        let new = serde_json::json!({ "title": "neu" });
        t.store(key.clone(), HOUR, new.clone(), new.to_string().into_bytes(), 0);
        let (v, stale) = allow_stale(t.get("/movie/2", &[], Some(HOUR))).await;
        assert_eq!((v.unwrap()["title"].as_str(), stale), (Some("neu"), false));
        let disk = t.disk.clone().unwrap();
        disk.flush();
        assert_eq!(disk.read(&key).unwrap().value, new);
        drop(block);
    }

    #[tokio::test]
    async fn an_extra_never_holds_up_the_answer() {
        let t = on_disk(&disk_file("extra"), DISK_MAX);
        let block = t.slots.acquire_many(PARALLEL as u32).await.unwrap();
        let wait = Duration::from_millis(60);
        let t0 = Instant::now();
        let (v, stale) = allow_stale(t.get_within(wait, "de-DE", "/movie/1/images", &[], HOUR)).await;
        assert!(v.is_none() && stale && t0.elapsed() < Duration::from_secs(1), "{:?}", t0.elapsed());
        // Arrives while waiting: taken at once.
        let key = key_of("/movie/1/images", &query_of("de-DE", &[]));
        let bg = t.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            bg.store(key.clone(), HOUR, serde_json::json!(7), b"7".to_vec(), 0);
            bg.unclaim(&key);
        });
        let (v, stale) = allow_stale(t.get_within(Duration::from_secs(10), "de-DE", "/movie/1/images", &[], HOUR)).await;
        assert_eq!((v, stale), (Some(serde_json::json!(7)), false));
        drop(block);
    }

    #[tokio::test]
    async fn the_file_stays_below_its_limit_and_loses_the_oldest() {
        let file = disk_file("limit");
        let max = 1024 * 1024;
        let t = on_disk(&file, max);
        let disk = t.disk.clone().unwrap();
        // Digests do not compress: 200 answers of 32 kB each, six times the limit.
        for i in 0..200i64 {
            use sha2::Digest;
            let text: String = (0..512).map(|n| format!("{:x?}", sha2::Sha256::digest(format!("{i}-{n}").as_bytes()))).collect();
            let body = serde_json::json!({ "x": text.replace([',', ' '], "") }).to_string().into_bytes();
            disk.put(Row { key: format!("k{i}"), fetched: now_ms() - 200 + i, expires: now_ms() + 3_600_000, body });
        }
        disk.flush();
        let size = std::fs::metadata(&file).unwrap().len() as i64;
        assert!(size <= max + 64 * 1024 && size > max / 2, "{size} bytes");
        assert!(disk.read("k199").is_some() && disk.read("k0").is_none(), "the oldest went first");
    }

    #[tokio::test]
    async fn a_new_token_empties_the_file_and_no_token_is_in_it() {
        let file = disk_file("token");
        let t = on_disk(&file, DISK_MAX);
        for i in 0..100 {
            stored(&t, &format!("/movie/{i}"), Duration::ZERO, &format!("[\"{}\"]", "abcdefgh ".repeat(50 + i)));
        }
        let mut raw = std::fs::read(&file).unwrap();
        raw.extend(std::fs::read(file.with_file_name("tmdb.db-wal")).unwrap());
        assert!(raw.windows(8).any(|w| w == b"/movie/9"), "the keys are readable");
        assert!(!raw.windows(6).any(|w| w == b"geheim"), "no token in the file");
        assert!(t.lookup("/movie/9?language=de-DE").await.is_some());
        let generation = t.generation.load(Ordering::Relaxed);
        t.set_token("anderer".into());
        assert!(t.lookup("/movie/9?language=de-DE").await.is_none(), "gone at once");
        // An answer still on its way with the old token is not stored any more.
        t.store("spät".into(), HOUR, Value::Null, b"null".to_vec(), generation);
        t.cleared().await;
        t.disk.as_ref().unwrap().flush();
        let left: i64 = Connection::open(&file).unwrap().query_row("SELECT count(*) FROM answers", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 0);
        assert!(t.in_memory("spät").is_none());
    }

    #[tokio::test]
    async fn a_damaged_file_is_made_anew() {
        let file = disk_file("damaged");
        std::fs::write(&file, vec![b'x'; 20_000]).unwrap();
        {
            let t = on_disk(&file, DISK_MAX);
            stored(&t, "/movie/1", Duration::ZERO, "1");
            assert!(t.lookup("/movie/1?language=de-DE").await.is_some(), "works again");
        }
        // Damaged while in use: rows are written into a new file, the client goes on.
        let t = on_disk(&file, DISK_MAX);
        let disk = t.disk.clone().unwrap();
        disk.jobs.send(Job::Renew).unwrap();
        stored(&t, "/movie/2", Duration::ZERO, "2");
        assert!(t.lookup("/movie/2?language=de-DE").await.is_some());
        assert!(t.lookup("/movie/1?language=de-DE").await.is_none());
    }

    #[test]
    fn waits_as_long_as_tmdb_asks_but_not_forever() {
        let mut h = HeaderMap::new();
        assert_eq!(retry_wait(&h, 2), Duration::from_secs(2));
        h.insert(header::RETRY_AFTER, "3".parse().unwrap());
        assert_eq!(retry_wait(&h, 1), Duration::from_secs(3));
        h.insert(header::RETRY_AFTER, "600".parse().unwrap());
        assert_eq!(retry_wait(&h, 1), RETRY_WAIT_MAX);
    }
}

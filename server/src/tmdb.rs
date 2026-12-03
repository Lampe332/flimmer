use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex, RwLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use axum::http::StatusCode;
use serde_json::Value;

use crate::error::{ApiError, ApiResult};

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

tokio::task_local! {
    /// TMDB language of the current request (`?lang=`), set by the API middleware.
    pub static REQUEST_LANG: String;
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

/// Thin TMDB v3 client with a small in-memory TTL cache.
/// The bearer token is only ever placed in the Authorization header.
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
            pending: Mutex::new(HashSet::new()), dump: None }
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

    pub fn clear_cache(&self) {
        self.cache.lock().expect("cache lock").clear();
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
        if ttl.is_some()
            && let Some(value) = self.cache_hit(&key)
        {
            return Ok(value);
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

        let resp = self
            .http
            .get(format!("{BASE}{path}"))
            .bearer_auth(&token)
            .query(&query)
            .send()
            .await
            .map_err(|_| ApiError::bad_gateway("TMDB is not reachable"))?;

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
        let value: Value = resp
            .json()
            .await
            .map_err(|_| ApiError::bad_gateway("TMDB returned an invalid response"))?;
        if let Some(d) = &self.dump {
            d.write(&key, 200, &value);
        }

        if let Some(ttl) = ttl {
            self.cache_put(key, ttl, value.clone());
        }
        Ok(value)
    }

    /// The unexpired cached value for `key`; marks it as just used.
    fn cache_hit(&self, key: &str) -> Option<Value> {
        let mut cache = self.cache.lock().expect("cache lock");
        let e = cache.get_mut(key).filter(|e| e.expires > Instant::now())?;
        e.used = self.tick.fetch_add(1, Ordering::Relaxed);
        Some(e.value.clone())
    }

    /// Stores `value`. A full cache first drops expired entries, then the least recently used ones
    /// down to `CACHE_KEEP_AFTER_EVICT`, so the titles in use (watchlist, history) stay cached.
    fn cache_put(&self, key: String, ttl: Duration, value: Value) {
        let used = self.tick.fetch_add(1, Ordering::Relaxed);
        let mut cache = self.cache.lock().expect("cache lock");
        if cache.len() >= MAX_CACHE_ENTRIES && !cache.contains_key(&key) {
            let now = Instant::now();
            cache.retain(|_, e| e.expires > now);
            if cache.len() > CACHE_KEEP_AFTER_EVICT {
                let mut ticks: Vec<u64> = cache.values().map(|e| e.used).collect();
                let drop = cache.len() - CACHE_KEEP_AFTER_EVICT;
                let cut = *ticks.select_nth_unstable(drop - 1).1;
                cache.retain(|_, e| e.used > cut);
            }
        }
        cache.insert(key, CacheEntry { expires: Instant::now() + ttl, used, value });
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
        self.pending.lock().expect("pending lock").remove(&key_of(path, &query_of(language, &[])));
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
        let answer = match self.http.get(format!("{BASE}/configuration")).bearer_auth(&token).send().await {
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
        let resp = self
            .http
            .get(format!("{BASE}/authentication"))
            .bearer_auth(token)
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

struct CacheEntry {
    expires: Instant,
    /// Value of `Tmdb::tick` at the last use; smaller means longer unused.
    used: u64,
    value: Value,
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
}

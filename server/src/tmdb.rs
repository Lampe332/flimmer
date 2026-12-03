use std::{
    collections::{HashMap, HashSet},
    sync::{Mutex, RwLock},
    time::{Duration, Instant},
};

use axum::http::StatusCode;
use serde_json::Value;

use crate::error::{ApiError, ApiResult};

const BASE: &str = "https://api.themoviedb.org/3";
const MAX_CACHE_ENTRIES: usize = 2000;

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
    cache: Mutex<HashMap<String, (Instant, Value)>>,
    /// Cache keys a background fill is fetching right now (see `claim`).
    pending: Mutex<HashSet<String>>,
}

impl Tmdb {
    pub fn new(token: String, language: String, region: String) -> Self {
        let http = reqwest::Client::builder()
            .user_agent(concat!("flimmer/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(15))
            .build()
            .expect("HTTP client must build");
        Self { http, token: RwLock::new(token), last_language: RwLock::new(language.clone()), language, region, cache: Mutex::new(HashMap::new()), pending: Mutex::new(HashSet::new()) }
    }

    pub fn has_token(&self) -> bool {
        !self.token.read().expect("token lock").is_empty()
    }

    /// Swaps the token (first-run setup, settings, reset) and drops everything cached with the old one.
    pub fn set_token(&self, token: String) {
        *self.token.write().expect("token lock") = token;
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
        if token.is_empty() {
            return Err(ApiError::needs_setup());
        }
        if ttl.is_some()
            && let Some((expires, value)) = self.cache.lock().expect("cache lock").get(&key)
            && *expires > Instant::now()
        {
            return Ok(value.clone());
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
            return Err(ApiError::not_found("not found on TMDB"));
        }
        if !status.is_success() {
            return Err(ApiError::bad_gateway(format!("TMDB responded with status {}", status.as_u16())));
        }
        let value: Value = resp
            .json()
            .await
            .map_err(|_| ApiError::bad_gateway("TMDB returned an invalid response"))?;

        if let Some(ttl) = ttl {
            let mut cache = self.cache.lock().expect("cache lock");
            if cache.len() >= MAX_CACHE_ENTRIES {
                let now = Instant::now();
                cache.retain(|_, (exp, _)| *exp > now);
                if cache.len() >= MAX_CACHE_ENTRIES {
                    cache.clear();
                }
            }
            cache.insert(key, (Instant::now() + ttl, value.clone()));
        }
        Ok(value)
    }

    /// The cached, unexpired answer for `path` in `language`; never asks TMDB.
    pub fn cached_in(&self, language: &str, path: &str) -> Option<Value> {
        let key = key_of(path, &query_of(language, &[]));
        let cache = self.cache.lock().expect("cache lock");
        cache.get(&key).filter(|(expires, _)| *expires > Instant::now()).map(|(_, v)| v.clone())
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
        let key = key_of(path, &query_of(language, &[]));
        self.cache.lock().expect("cache lock").insert(key, (Instant::now() + TTL_TITLE, value));
    }

    /// True if the token is accepted by TMDB.
    pub async fn check(&self) -> bool {
        self.has_token() && self.get("/configuration", &[], None).await.is_ok()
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
}

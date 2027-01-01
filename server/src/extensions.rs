//! Extensions from marketplaces (format v1, see `docs/EXTENSIONS.md`): marketplace links, the joined list of
//! what they offer, install / update / delete / on-off, and the daily update check. An installed extension is
//! `<data>/extensions/<id>.json` (manifest with its code); on-off state and the links live in the database.
//! Both database lists sync between devices; [`Extensions::reconcile`] then fetches, updates or removes the
//! files here so they match the synced list (only files, never the list itself, so nothing syncs back).

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, RwLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    extract::{Path as UrlPath, Query, State},
    http::StatusCode,
    routing::{get, post, put},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{
    api::{AppState, St},
    db::{self, Db},
    error::{ApiError, ApiResult},
};

/// Largest marketplace list, manifest or payload we read.
pub const MAX_BYTES: usize = 1 << 20;
const FETCH_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_LINKS: usize = 20;
const CHECK_EVERY_MS: i64 = 24 * 3600 * 1000;
const CHECK_KEY: &str = "extensions.update_check";
/// Settings key: what the marketplaces offered last, so their list shows at once.
const MARKET_KEY: &str = "extensions.market";
/// Installs right after the list was loaded do not load it again.
const MARKET_FRESH: Duration = Duration::from_secs(60);
/// Longest `changes` text of a manifest.
const MAX_CHANGES: usize = 2000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Kind {
    StreamProvider,
    TorrentProvider,
}

/// A stream provider's data: URL templates with `{tmdb}`, `{imdb}`, `{s}`, `{e}`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct StreamData {
    pub no_ads: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lookup: Option<crate::stream_lookup::Lookup>,
    #[serde(default)]
    pub movie: String,
    #[serde(default)]
    pub tv: String,
}

/// One line of a `marketplace.json`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MarketplaceEntry {
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(rename = "type")]
    pub kind: Kind,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub lang: String,
    #[serde(rename = "manifestURI")]
    pub manifest_uri: String,
    /// SHA-256 of the manifest file. When given, a file that differs is not installed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

/// `<id>.json`. Once installed, a torrent provider's code always sits in `payload`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Manifest {
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(rename = "type")]
    pub kind: Kind,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub lang: String,
    #[serde(rename = "minAppVersion", default, skip_serializing_if = "Option::is_none")]
    pub min_app_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<String>,
    #[serde(rename = "payloadURI", default, skip_serializing_if = "Option::is_none")]
    pub payload_uri: Option<String>,
    /// SHA-256 of the file behind `payloadURI`.
    #[serde(rename = "payloadSha256", default, skip_serializing_if = "Option::is_none")]
    pub payload_sha256: Option<String>,
    /// What is new in this version, in the author's words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<StreamData>,
    /// `"local"`: installed from the extension builder on this device only (never synced, never touched by a
    /// marketplace install, update or synced deletion).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// On-off of a local extension; marketplace ones keep it in the synced database list.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

/// [`Manifest::source`] of an extension from the builder.
pub const LOCAL: &str = "local";

impl Manifest {
    pub fn is_local(&self) -> bool {
        self.source.as_deref() == Some(LOCAL)
    }

    /// The websites its links and code name, sorted. A script can still put an address together while it runs.
    pub fn hosts(&self) -> Vec<String> {
        let mut texts: Vec<&str> = self.data.iter().flat_map(|d| [d.movie.as_str(), d.tv.as_str()]).collect();
        texts.extend(self.payload.as_deref());
        let mut out: Vec<String> = texts.into_iter().flat_map(hosts_in).collect();
        if let Some(lookup) = self.data.as_ref().and_then(|d| d.lookup) {
            out.extend(lookup.hosts().iter().map(|s| s.to_string()));
        }
        out.sort();
        out.dedup();
        out
    }
}

/// Host names after `http://` or `https://` in `text`.
fn hosts_in(text: &str) -> Vec<String> {
    text.match_indices("://")
        .filter(|(i, _)| {
            let before = text[..*i].to_ascii_lowercase();
            before.ends_with("http") || before.ends_with("https")
        })
        .filter_map(|(i, m)| {
            let host: String = text[i + m.len()..].chars().take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-')).collect();
            let host = host.trim_matches(['.', '-']).to_ascii_lowercase();
            (host.contains('.') || host == "localhost").then_some(host)
        })
        .collect()
}

fn sha256_hex(text: &str) -> String {
    Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// The file must be the one the marketplace (or manifest) names; without a sum there is nothing to compare.
fn check_sum(id: &str, text: &str, want: Option<&String>) -> ApiResult<()> {
    match want {
        Some(want) if !want.trim().eq_ignore_ascii_case(&sha256_hex(text)) => {
            Err(ApiError::coded(StatusCode::BAD_GATEWAY, "ext_changed", format!("{id}: the file differs from its published SHA-256")))
        }
        _ => Ok(()),
    }
}

/// What Package 2 (torrent search) runs.
#[derive(Clone, Debug)]
pub struct TorrentProvider {
    pub id: String,
    pub name: String,
    pub code: Arc<str>,
}

/// What Package 3 (stream scan) opens.
#[derive(Clone, Debug)]
pub struct StreamProvider {
    pub id: String,
    pub name: String,
    pub data: StreamData,
}

#[derive(Clone, Debug)]
struct Installed {
    manifest: Manifest,
    enabled: bool,
}

/// One row of `ext_installed`.
#[derive(Clone, Debug)]
pub struct ExtState {
    pub id: String,
    pub version: String,
    pub enabled: bool,
    pub source: String,
}

/// Outcome of the last background check: newest versions seen per id.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct Check {
    at: i64,
    latest: HashMap<String, String>,
}

pub struct Extensions {
    dir: PathBuf,
    http: reqwest::Client,
    installed: RwLock<Vec<Installed>>,
    /// Install, update and delete one at a time.
    busy: tokio::sync::Mutex<()>,
    /// Synced extensions this device could not fetch yet: id -> (wanted version, status, reason).
    pending: RwLock<HashMap<String, Pending>>,
    /// A background reconcile is running.
    syncing: AtomicBool,
    /// The marketplaces as the list in the app loaded them last, with their links.
    market: Mutex<Option<(Instant, Vec<String>, Market)>>,
    /// Deleted since the start, for "undo": the manifest and its row of the synced list (none for a local one).
    removed: Mutex<HashMap<String, (Manifest, Option<ExtState>)>>,
}

/// What all links gave.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Market {
    sources: Vec<Source>,
    offers: Vec<Offer>,
}

/// What an install or update led to.
#[derive(Debug)]
pub enum Outcome {
    Done(Box<Manifest>),
    /// The new version names websites the installed one does not: nothing was changed, the user has to agree.
    NewHosts { version: String, hosts: Vec<String> },
}

/// Why a synced extension is not here (yet).
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Pending {
    pub version: String,
    /// `waiting`: no marketplace offers that version (yet); `error`: offline, broken link or bad manifest.
    pub status: &'static str,
    pub reason: String,
}

// ---------- validation ----------

pub fn valid_id(id: &str) -> bool {
    let b = id.as_bytes();
    (2..=41).contains(&b.len())
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// `x.y.z` as numbers.
pub fn parse_version(v: &str) -> Option<(u64, u64, u64)> {
    let mut it = v.split('.').map(|p| {
        if p.is_empty() || p.len() > 9 || !p.bytes().all(|c| c.is_ascii_digit()) {
            None
        } else {
            p.parse().ok()
        }
    });
    let out = (it.next()??, it.next()??, it.next()??);
    it.next().is_none().then_some(out)
}

fn newer(candidate: &str, than: &str) -> bool {
    matches!((parse_version(candidate), parse_version(than)), (Some(a), Some(b)) if a > b)
}

fn http_url(s: &str) -> Result<url::Url, String> {
    let u = url::Url::parse(s.trim()).map_err(|_| format!("not a link: {s}"))?;
    if !matches!(u.scheme(), "http" | "https") || u.host_str().is_none() {
        return Err(format!("only http and https links: {s}"));
    }
    Ok(u)
}

/// One thing wrong with a manifest: the field and why.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Problem {
    pub field: String,
    pub reason: String,
}

fn problem(field: &str, reason: impl Into<String>) -> Problem {
    Problem { field: field.to_owned(), reason: reason.into() }
}

fn first_problem(id: &str, problems: Vec<Problem>) -> Result<(), String> {
    match problems.into_iter().next() {
        Some(p) => Err(format!("{id}: {} {}", p.field, p.reason)),
        None => Ok(()),
    }
}

fn head_problems(id: &str, name: &str, version: &str) -> Vec<Problem> {
    let mut out = Vec::new();
    if !valid_id(id) {
        out.push(problem("id", format!("{id:?} is not allowed: 2-41 of a-z, 0-9 and '-', not starting with '-'")));
    }
    if name.trim().is_empty() {
        out.push(problem("name", "is missing"));
    }
    if parse_version(version).is_none() {
        out.push(problem("version", format!("{version:?} is not x.y.z (three numbers)")));
    }
    out
}

fn check_head(id: &str, name: &str, version: &str) -> Result<(), String> {
    first_problem(id, head_problems(id, name, version))
}

pub fn validate_entry(e: &MarketplaceEntry) -> Result<(), String> {
    check_head(&e.id, &e.name, &e.version)?;
    if e.manifest_uri.trim().is_empty() {
        return Err(format!("{}: manifestURI is missing", e.id));
    }
    Ok(())
}

const NEEDS_NEWER: &str = "needs Flimmer";

/// Everything wrong with a manifest as published (`payload` or `payloadURI` for torrent providers). The one check
/// for installs, loading the files and the extension builder.
pub fn manifest_problems(m: &Manifest) -> Vec<Problem> {
    let mut out = head_problems(&m.id, &m.name, &m.version);
    if let Some(min) = &m.min_app_version {
        match parse_version(min) {
            None => out.push(problem("minAppVersion", format!("{min:?} is not x.y.z"))),
            Some(need) if parse_version(env!("CARGO_PKG_VERSION")).is_some_and(|have| have < need) => {
                out.push(problem("minAppVersion", format!("{NEEDS_NEWER} {min} or newer")))
            }
            Some(_) => {}
        }
    }
    if m.changes.as_ref().is_some_and(|c| c.len() > MAX_CHANGES) {
        out.push(problem("changes", format!("is longer than {MAX_CHANGES} bytes")));
    }
    match m.kind {
        Kind::TorrentProvider => {
            let code = m.payload.as_deref().is_some_and(|p| !p.trim().is_empty());
            let link = m.payload_uri.as_deref().is_some_and(|p| !p.trim().is_empty());
            if code == link {
                out.push(problem("payload", "a torrent provider needs either payload (the code) or payloadURI (a link to it), not both"));
            }
            if m.payload.as_ref().is_some_and(|p| p.len() > MAX_BYTES) {
                out.push(problem("payload", "is larger than 1 MB"));
            }
        }
        Kind::StreamProvider => match &m.data {
            None => out.push(problem("data", "a stream provider needs data with its link templates")),
            Some(d) => {
                if let Some(lookup) = d.lookup {
                    let (movie, tv) = lookup.templates();
                    if d.movie != movie || (!d.tv.is_empty() && d.tv != tv) {
                        out.push(problem("data.lookup", "catalogue templates do not match the lookup"));
                    }
                    if !d.tv.is_empty() && matches!(lookup, crate::stream_lookup::Lookup::ZonaHd | crate::stream_lookup::Lookup::GoKino)
                        && m.min_app_version.as_deref().and_then(parse_version).is_none_or(|v| v < (1, 5, 5)) {
                        out.push(problem("minAppVersion", "episode selection requires Flimmer 1.5.5 or later"));
                    } else if m.min_app_version.as_deref().and_then(parse_version).is_none_or(|v| v < (1, 5, 4)) {
                        out.push(problem("minAppVersion", "catalogue lookups require Flimmer 1.5.4 or later"));
                    }
                }
                if d.movie.is_empty() && d.tv.is_empty() {
                    out.push(problem("data", "needs a movie or tv link template"));
                }
                for (field, t) in [("data.movie", &d.movie), ("data.tv", &d.tv)].into_iter().filter(|(_, t)| !t.is_empty()) {
                    let sample = t.replace("{tmdb}", "1").replace("{imdb}", "tt1").replace("{s}", "1").replace("{e}", "1");
                    if let Err(e) = http_url(&sample) {
                        out.push(problem(field, e));
                    }
                }
            }
        },
    }
    out
}

/// [`manifest_problems`] as one error (the first problem).
pub fn validate_manifest(m: &Manifest) -> Result<(), String> {
    first_problem(&m.id, manifest_problems(m))
}

/// A manifest the extension builder sent: the JSON shape first, then [`manifest_problems`].
pub fn parse_manifest(v: &Value) -> Result<Manifest, Vec<Problem>> {
    let m: Manifest = serde_json::from_value(v.clone()).map_err(|e| {
        let text = e.to_string();
        let field = if text.starts_with("unknown variant") {
            "type"
        } else if text.starts_with("missing field") {
            text.split('`').nth(1).unwrap_or("manifest")
        } else {
            "manifest"
        };
        vec![problem(field, text.clone())]
    })?;
    let problems = manifest_problems(&m);
    if problems.is_empty() { Ok(m) } else { Err(problems) }
}

/// [`parse_manifest`] plus what the builder needs: a torrent provider's code inline in `payload`.
pub fn builder_manifest(v: &Value) -> Result<Manifest, Vec<Problem>> {
    let m = parse_manifest(v)?;
    if m.kind == Kind::TorrentProvider && m.payload.is_none() {
        return Err(vec![problem("payload", "the builder needs the code inline in payload; payloadURI is for marketplaces")]);
    }
    Ok(m)
}

/// `https://github.com/<user>/<repo>` points at that repo's `marketplace.json`; any other link is used as is.
pub fn marketplace_url(link: &str) -> Result<String, String> {
    let u = http_url(link)?;
    if matches!(u.host_str(), Some("github.com" | "www.github.com")) && u.query().is_none() {
        let parts: Vec<&str> = u.path().split('/').filter(|p| !p.is_empty()).collect();
        if let [user, repo] = parts[..] {
            let repo = repo.strip_suffix(".git").unwrap_or(repo);
            return Ok(format!("https://raw.githubusercontent.com/{user}/{repo}/HEAD/marketplace.json"));
        }
    }
    Ok(u.to_string())
}

/// Clean list of links: trimmed, valid, no doubles, at most 20.
pub fn clean_links(links: &[String]) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    for l in links.iter().map(|l| l.trim()).filter(|l| !l.is_empty()) {
        http_url(l)?;
        if !out.iter().any(|o| o == l) {
            out.push(l.to_owned());
        }
    }
    if out.len() > MAX_LINKS {
        return Err(format!("at most {MAX_LINKS} marketplace links"));
    }
    Ok(out)
}

// ---------- fetching ----------

async fn fetch_text(http: &reqwest::Client, url: &str) -> Result<String, String> {
    let mut resp = http
        .get(url)
        .timeout(FETCH_TIMEOUT)
        .send()
        .await
        .map_err(|e| if e.is_timeout() { format!("{url}: timed out") } else { format!("{url}: request failed") })?;
    if !resp.status().is_success() {
        return Err(format!("{url}: HTTP {}", resp.status().as_u16()));
    }
    let mut body = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|_| format!("{url}: read failed"))? {
        body.extend_from_slice(&chunk);
        if body.len() > MAX_BYTES {
            return Err(format!("{url}: larger than 1 MB"));
        }
    }
    String::from_utf8(body).map_err(|_| format!("{url}: not UTF-8 text"))
}

/// What one marketplace link gave.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Source {
    pub link: String,
    pub url: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub count: usize,
    /// Entries left out because they broke the format.
    pub skipped: usize,
}

/// An offered extension with the link its manifest comes from (already absolute).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Offer {
    pub entry: MarketplaceEntry,
    pub link: String,
}

async fn load_one(http: &reqwest::Client, link: &str) -> (Source, Vec<Offer>) {
    let mut src = Source { link: link.to_owned(), url: String::new(), ok: false, error: None, count: 0, skipped: 0 };
    let res = async {
        let url = marketplace_url(link)?;
        src.url = url.clone();
        let text = fetch_text(http, &url).await?;
        let list: Vec<Value> = serde_json::from_str(&text).map_err(|_| format!("{url}: not a JSON list"))?;
        let base = url::Url::parse(&url).map_err(|e| e.to_string())?;
        let mut offers = Vec::new();
        for v in list {
            let entry = serde_json::from_value::<MarketplaceEntry>(v).ok().filter(|e| validate_entry(e).is_ok());
            match entry.and_then(|mut e| {
                e.manifest_uri = base.join(e.manifest_uri.trim()).ok().filter(|u| matches!(u.scheme(), "http" | "https"))?.to_string();
                Some(e)
            }) {
                Some(entry) => offers.push(Offer { entry, link: link.to_owned() }),
                None => src.skipped += 1,
            }
        }
        Ok::<_, String>(offers)
    }
    .await;
    match res {
        Ok(offers) => {
            src.ok = true;
            src.count = offers.len();
            (src, offers)
        }
        Err(e) => {
            src.error = Some(e);
            (src, Vec::new())
        }
    }
}

/// Loads every link at once; a broken link only fails itself. The first link offering an id wins.
pub async fn load_marketplaces(http: &reqwest::Client, links: &[String]) -> (Vec<Source>, Vec<Offer>) {
    let all = futures_util::future::join_all(links.iter().map(|l| load_one(http, l))).await;
    let (mut sources, mut offers) = (Vec::new(), Vec::<Offer>::new());
    for (src, list) in all {
        sources.push(src);
        for o in list {
            if !offers.iter().any(|x| x.entry.id == o.entry.id) {
                offers.push(o);
            }
        }
    }
    (sources, offers)
}

// ---------- installed extensions ----------

impl Extensions {
    pub fn new(dir: PathBuf, http: reqwest::Client) -> Self {
        Self {
            dir,
            http,
            installed: RwLock::default(),
            busy: tokio::sync::Mutex::new(()),
            pending: RwLock::default(),
            syncing: AtomicBool::new(false),
            market: Mutex::default(),
            removed: Mutex::default(),
        }
    }

    /// Loads every link and keeps the answer: for the installs that follow and for the next start.
    async fn load_market(&self, db: &Db) -> ApiResult<Market> {
        let links = db.ext_links()?;
        let (sources, offers) = load_marketplaces(&self.http, &links).await;
        save_check(db, &offers)?;
        let market = Market { sources, offers };
        // Offline the list from before stays good for looking.
        if market.sources.iter().any(|s| s.ok)
            && let Ok(text) = serde_json::to_string(&(&links, &market))
        {
            db.blob_put(db::Table::Settings, MARKET_KEY, &text)?;
        }
        *lock(&self.market) = Some((Instant::now(), links, market.clone()));
        Ok(market)
    }

    /// The offers for an install: the list the app has just shown, else loaded now.
    async fn offers(&self, db: &Db) -> ApiResult<Market> {
        let links = db.ext_links()?;
        let kept = lock(&self.market).as_ref().filter(|(at, l, _)| at.elapsed() < MARKET_FRESH && *l == links).map(|(_, _, m)| m.clone());
        if let Some(m) = kept {
            return Ok(m);
        }
        let (sources, offers) = load_marketplaces(&self.http, &links).await;
        Ok(Market { sources, offers })
    }

    /// The offer for `id`, or why there is none.
    async fn offer(&self, db: &Db, id: &str) -> ApiResult<Offer> {
        let Market { sources, offers } = self.offers(db).await?;
        offers.into_iter().find(|o| o.entry.id == id).ok_or_else(|| {
            let failed = sources.iter().filter(|s| !s.ok).count();
            if failed > 0 {
                ApiError::coded(StatusCode::NOT_FOUND, "ext_unreachable", format!("no marketplace offers {id} ({failed} marketplace link(s) failed)"))
            } else {
                ApiError::coded(StatusCode::NOT_FOUND, "ext_not_offered", format!("no marketplace offers {id}"))
            }
        })
    }

    /// Client with the default timeouts, for the app.
    pub fn client() -> Result<reqwest::Client, String> {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(FETCH_TIMEOUT)
            .user_agent(concat!("Flimmer/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| format!("cannot build HTTP client: {e}"))
    }

    fn file(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.json"))
    }

    /// Reads `extensions/*.json` again and joins the on-off state from the database.
    pub fn reload(&self, db: &Db) {
        let state: HashMap<String, ExtState> = db.ext_state_all().unwrap_or_default().into_iter().map(|s| (s.id.clone(), s)).collect();
        let mut list = Vec::new();
        for entry in std::fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            let path = entry.path();
            let Some(id) = path.file_stem().and_then(|s| s.to_str()).filter(|_| path.extension().is_some_and(|e| e == "json")) else {
                continue;
            };
            let parsed = std::fs::read_to_string(&path)
                .map_err(|e| e.to_string())
                .and_then(|t| serde_json::from_str::<Manifest>(&t).map_err(|e| e.to_string()))
                .and_then(|m| if m.id == id { validate_manifest(&m).map(|_| m) } else { Err("id differs from file name".into()) });
            match parsed {
                Ok(manifest) => {
                    let enabled = if manifest.is_local() { manifest.enabled.unwrap_or(true) } else { state.get(id).is_none_or(|s| s.enabled) };
                    list.push(Installed { manifest, enabled });
                }
                Err(e) => eprintln!("extension {}: {e}", path.display()),
            }
        }
        list.sort_by(|a, b| a.manifest.id.cmp(&b.manifest.id));
        *self.installed.write().unwrap_or_else(|e| e.into_inner()) = list;
    }

    fn snapshot(&self) -> Vec<Installed> {
        self.installed.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn local(&self, id: &str) -> Option<Installed> {
        self.snapshot().into_iter().find(|i| i.manifest.id == id && i.manifest.is_local())
    }

    /// Installed marketplace extensions and the ids of the local ones.
    fn split_local(&self) -> (Vec<Installed>, Vec<String>) {
        let (local, market): (Vec<Installed>, Vec<Installed>) = self.snapshot().into_iter().partition(|i| i.manifest.is_local());
        (market, local.into_iter().map(|i| i.manifest.id).collect())
    }

    fn version_of(&self, id: &str) -> Option<String> {
        self.snapshot().into_iter().find(|i| i.manifest.id == id).map(|i| i.manifest.version)
    }

    /// Enabled torrent providers with their JavaScript.
    pub fn installed_torrent_providers(&self) -> Vec<TorrentProvider> {
        self.snapshot()
            .into_iter()
            .filter(|i| i.enabled && i.manifest.kind == Kind::TorrentProvider)
            .filter_map(|i| {
                let m = i.manifest;
                Some(TorrentProvider { code: Arc::from(m.payload?), id: m.id, name: m.name })
            })
            .collect()
    }

    /// Enabled stream providers with their URL templates.
    pub fn installed_stream_providers(&self) -> Vec<StreamProvider> {
        self.snapshot()
            .into_iter()
            .filter(|i| i.enabled && i.manifest.kind == Kind::StreamProvider)
            .filter_map(|i| {
                let m = i.manifest;
                Some(StreamProvider { data: m.data?, id: m.id, name: m.name })
            })
            .collect()
    }

    /// Fetches `offer`'s manifest (and payload), checks it and writes `extensions/<id>.json`.
    async fn fetch_manifest(&self, offer: &Offer) -> Result<Manifest, ApiError> {
        let id = &offer.entry.id;
        let unreachable = |e: String| ApiError::coded(StatusCode::BAD_GATEWAY, "ext_unreachable", e);
        let broken = |e: String| ApiError::coded(StatusCode::BAD_GATEWAY, "ext_broken", e);
        let text = fetch_text(&self.http, &offer.entry.manifest_uri).await.map_err(unreachable)?;
        check_sum(id, &text, offer.entry.sha256.as_ref())?;
        let mut m: Manifest = serde_json::from_str(&text).map_err(|e| broken(format!("{id}: bad manifest: {e}")))?;
        if m.id != *id {
            return Err(broken(format!("manifest says id {:?}, marketplace says {id:?}", m.id)));
        }
        if let Some(p) = manifest_problems(&m).into_iter().next() {
            let code = if p.reason.starts_with(NEEDS_NEWER) { "ext_newer_app" } else { "ext_broken" };
            return Err(ApiError::coded(StatusCode::BAD_GATEWAY, code, format!("{id}: {} {}", p.field, p.reason)));
        }
        if let Some(link) = m.payload_uri.take().filter(|_| m.kind == Kind::TorrentProvider) {
            let base = url::Url::parse(&offer.entry.manifest_uri).map_err(|e| ApiError::internal(e.to_string()))?;
            let url = base
                .join(link.trim())
                .ok()
                .filter(|u| matches!(u.scheme(), "http" | "https"))
                .ok_or_else(|| broken(format!("{id}: bad payloadURI")))?;
            let code = fetch_text(&self.http, url.as_str()).await.map_err(unreachable)?;
            check_sum(id, &code, m.payload_sha256.as_ref())?;
            m.payload = Some(code);
        }
        if m.kind == Kind::StreamProvider {
            m.payload = None;
            m.payload_uri = None;
        } else {
            m.data = None;
        }
        // A marketplace cannot make its extension look local.
        m.source = None;
        m.enabled = None;
        Ok(m)
    }

    fn write_file(&self, m: &Manifest) -> ApiResult<()> {
        let io = |e: std::io::Error| ApiError::internal(format!("cannot save extension: {e}"));
        std::fs::create_dir_all(&self.dir).map_err(io)?;
        let text = serde_json::to_string_pretty(m).map_err(|e| ApiError::internal(e.to_string()))?;
        let tmp = self.dir.join(format!("{}.json.part", m.id));
        std::fs::write(&tmp, text).map_err(io)?;
        std::fs::rename(&tmp, self.file(&m.id)).map_err(io)
    }

    /// Installs `id` from the marketplaces (`update`: only when it is installed and the offer is newer). An update that
    /// names new websites changes nothing until all of them are in `agreed`. Downloads run side by side.
    pub async fn install(&self, db: &Db, id: &str, update: bool, agreed: &[String]) -> ApiResult<Outcome> {
        if !valid_id(id) {
            return Err(ApiError::bad_request("bad extension id"));
        }
        self.may_install(id, update)?;
        let offer = self.offer(db, id).await?;
        let m = self.fetch_manifest(&offer).await?;
        let _busy = self.busy.lock().await;
        // Something else may have installed or removed it during the download.
        if let Some(have) = self.may_install(id, update)? {
            if !newer(&m.version, &have.version) {
                return Err(ApiError::new(StatusCode::CONFLICT, format!("{id}: no newer version than {}", have.version)));
            }
            let known = have.hosts();
            let hosts: Vec<String> = m.hosts().into_iter().filter(|h| !known.contains(h)).collect();
            if hosts.iter().any(|h| !agreed.contains(h)) {
                return Ok(Outcome::NewHosts { version: m.version, hosts });
            }
        }
        self.write_file(&m)?;
        let enabled = db.ext_state_all()?.into_iter().find(|s| s.id == id).is_none_or(|s| s.enabled);
        db.ext_state_put(&ExtState { id: id.to_owned(), version: m.version.clone(), enabled, source: offer.link })?;
        self.pending.write().unwrap_or_else(|e| e.into_inner()).remove(id);
        lock(&self.removed).remove(id);
        self.reload(db);
        Ok(Outcome::Done(Box::new(m)))
    }

    /// Whether a marketplace may install (or update) `id` here; the installed manifest if there is one.
    fn may_install(&self, id: &str, update: bool) -> ApiResult<Option<Manifest>> {
        let have = self.snapshot().into_iter().find(|i| i.manifest.id == id).map(|i| i.manifest);
        match &have {
            Some(m) if m.is_local() => Err(ApiError::coded(
                StatusCode::CONFLICT,
                "ext_local",
                format!("{id} is a local extension from the builder; marketplaces do not install or update it"),
            )),
            None if update => Err(ApiError::not_found(format!("{id} is not installed"))),
            Some(_) if !update => Err(ApiError::new(StatusCode::CONFLICT, format!("{id} is already installed"))),
            _ => Ok(have),
        }
    }

    /// What the app shows about one extension: the installed version, else (or for `offered`) the marketplace's.
    async fn details(&self, db: &Db, id: &str, offered: bool) -> ApiResult<Value> {
        let have = self.snapshot().into_iter().find(|i| i.manifest.id == id).map(|i| i.manifest);
        let (m, source, checked) = match &have {
            Some(m) if !offered => {
                let source = db.ext_state_all()?.into_iter().find(|s| s.id == id).map(|s| s.source);
                (m.clone(), source, None)
            }
            _ => {
                let offer = self.offer(db, id).await?;
                let m = self.fetch_manifest(&offer).await?;
                (m, Some(offer.link), Some(offer.entry.sha256.is_some()))
            }
        };
        let hosts = m.hosts();
        let known = have.map(|h| h.hosts());
        let fresh: Vec<&String> = known.iter().flat_map(|k| hosts.iter().filter(|h| !k.contains(h))).collect();
        Ok(json!({
            "id": m.id, "name": m.name, "version": m.version, "type": m.kind, "author": m.author, "description": m.description,
            "lang": m.lang, "changes": m.changes, "hosts": hosts, "newHosts": fresh, "source": source, "checked": checked,
            "size": m.payload.as_ref().map(String::len), "local": m.is_local(),
        }))
    }

    /// Takes back a deletion made since the start, without the network.
    pub async fn restore(&self, db: &Db, id: &str) -> ApiResult<Manifest> {
        let _busy = self.busy.lock().await;
        if self.version_of(id).is_some() {
            return Err(ApiError::new(StatusCode::CONFLICT, format!("{id} is already installed")));
        }
        let Some((m, state)) = lock(&self.removed).get(id).cloned() else {
            return Err(ApiError::not_found(format!("{id} was not deleted since the start")));
        };
        self.write_file(&m)?;
        if let Some(state) = &state {
            db.ext_state_put(state)?;
        }
        lock(&self.removed).remove(id);
        self.reload(db);
        Ok(m)
    }

    /// Installs a manifest from the extension builder as a local extension of this device (again: replaces it).
    /// An id a marketplace extension has (installed here, in the synced list or offered) is refused.
    pub async fn install_local(&self, db: &Db, mut m: Manifest) -> ApiResult<Manifest> {
        validate_manifest(&m).map_err(ApiError::bad_request)?;
        if m.kind == Kind::TorrentProvider && m.payload.is_none() {
            return Err(ApiError::bad_request(format!("{}: the builder needs the code inline in payload", m.id)));
        }
        let id = m.id.clone();
        let _busy = self.busy.lock().await;
        let have = self.snapshot().into_iter().find(|i| i.manifest.id == id);
        let taken = |why: String| ApiError::new(StatusCode::CONFLICT, format!("{why}; give the local extension another id"));
        if have.as_ref().is_some_and(|h| !h.manifest.is_local()) || db.ext_state_all()?.iter().any(|s| s.id == id) {
            return Err(taken(format!("{id} is already installed from a marketplace")));
        }
        let (_, offers) = load_marketplaces(&self.http, &db.ext_links()?).await;
        if offers.iter().any(|o| o.entry.id == id) {
            return Err(taken(format!("a marketplace offers {id}")));
        }
        m.source = Some(LOCAL.to_owned());
        m.enabled = Some(have.is_none_or(|h| h.enabled));
        m.payload_uri = None;
        if m.kind == Kind::StreamProvider {
            m.payload = None;
        } else {
            m.data = None;
        }
        self.write_file(&m)?;
        self.reload(db);
        Ok(m)
    }

    pub async fn delete(&self, db: &Db, id: &str) -> ApiResult<()> {
        let _busy = self.busy.lock().await;
        let Some(old) = self.snapshot().into_iter().find(|i| i.manifest.id == id) else {
            return Err(ApiError::not_found(format!("{id} is not installed")));
        };
        let local = old.manifest.is_local();
        let state = if local { None } else { db.ext_state_all()?.into_iter().find(|s| s.id == id) };
        std::fs::remove_file(self.file(id)).map_err(|e| ApiError::internal(format!("cannot delete extension: {e}")))?;
        if !local {
            // Local ones never were in the synced list: no tombstone either.
            db.ext_state_delete(id)?;
        }
        lock(&self.removed).insert(id.to_owned(), (old.manifest, state));
        self.reload(db);
        Ok(())
    }

    pub async fn set_enabled(&self, db: &Db, id: &str, enabled: bool) -> ApiResult<()> {
        let _busy = self.busy.lock().await;
        let Some(version) = self.version_of(id) else {
            return Err(ApiError::not_found(format!("{id} is not installed")));
        };
        if let Some(mut m) = self.local(id).map(|i| i.manifest) {
            m.enabled = Some(enabled);
            self.write_file(&m)?;
            self.reload(db);
            return Ok(());
        }
        let source = db.ext_state_all()?.into_iter().find(|s| s.id == id).map(|s| s.source).unwrap_or_default();
        db.ext_state_put(&ExtState { id: id.to_owned(), version, enabled, source })?;
        self.reload(db);
        Ok(())
    }

    /// Without network: does the synced list differ from the files here (missing, other version,
    /// on-off not loaded, or a synced deletion whose file is still here)?
    /// Local extensions are not part of it: their ids are left out on both sides.
    pub fn out_of_step(&self, db: &Db) -> bool {
        let (have, local) = self.split_local();
        let want: Vec<ExtState> = db.ext_state_all().unwrap_or_default().into_iter().filter(|w| !local.contains(&w.id)).collect();
        let differs = want.iter().any(|w| {
            have.iter().find(|h| h.manifest.id == w.id).is_none_or(|h| h.manifest.version != w.version || h.enabled != w.enabled)
        });
        differs
            || have.iter().any(|h| !want.iter().any(|w| w.id == h.manifest.id) && db.ext_tombstoned(&h.manifest.id).unwrap_or(false))
    }

    /// Brings the files here in line with the synced list: fetches missing ones and other versions from the
    /// (synced) marketplaces when they offer exactly the synced version, removes deleted ones, loads on-off.
    /// Never writes the list, so the same version twice changes nothing and nothing syncs back.
    /// Returns how many files were written or removed; what could not be done lands in [`Self::pending`].
    pub async fn reconcile(&self, db: &Db) -> ApiResult<usize> {
        let _busy = self.busy.lock().await;
        self.reload(db);
        // Local extensions stay as they are: a synced row or deletion with their id does not touch them.
        let (have, local) = self.split_local();
        let want: Vec<ExtState> = db.ext_state_all()?.into_iter().filter(|w| !local.contains(&w.id)).collect();
        let mut done = 0;
        for h in &have {
            let id = &h.manifest.id;
            if !want.iter().any(|w| &w.id == id) && db.ext_tombstoned(id)? {
                match std::fs::remove_file(self.file(id)) {
                    Ok(()) => done += 1,
                    Err(e) => eprintln!("extension sync: cannot delete {id}: {e}"),
                }
            }
        }
        let missing: Vec<&ExtState> =
            want.iter().filter(|w| have.iter().find(|h| h.manifest.id == w.id).is_none_or(|h| h.manifest.version != w.version)).collect();
        let mut pending = HashMap::new();
        if !missing.is_empty() {
            let (sources, offers) = load_marketplaces(&self.http, &db.ext_links()?).await;
            let failed = sources.iter().filter(|s| !s.ok).count();
            for w in missing {
                let res = match offers.iter().find(|o| o.entry.id == w.id) {
                    Some(o) if o.entry.version == w.version => match self.fetch_manifest(o).await {
                        Ok(m) if m.version == w.version => self.write_file(&m).map_err(|e| ("error", format!("{e:?}"))),
                        Ok(m) => Err(("waiting", format!("manifest has version {} instead of {}", m.version, w.version))),
                        Err(e) => Err(("error", format!("{e:?}"))),
                    },
                    Some(o) => Err(("waiting", format!("marketplace offers {} instead of {}", o.entry.version, w.version))),
                    None if failed > 0 => Err(("error", format!("not offered; {failed} marketplace link(s) failed"))),
                    None => Err(("waiting", "no marketplace offers it".to_owned())),
                };
                match res {
                    Ok(()) => done += 1,
                    Err((status, reason)) => {
                        eprintln!("extension sync: {} {}: {status}: {reason}", w.id, w.version);
                        pending.insert(w.id.clone(), Pending { version: w.version.clone(), status, reason });
                    }
                }
            }
        }
        *self.pending.write().unwrap_or_else(|e| e.into_inner()) = pending;
        self.reload(db);
        Ok(done)
    }

    pub fn pending(&self) -> HashMap<String, Pending> {
        self.pending.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Installed extensions as the API shows them (no code).
    fn installed_json(&self, check: &Check) -> Vec<Value> {
        self.snapshot()
            .into_iter()
            .map(|i| {
                let m = &i.manifest;
                let latest = check.latest.get(&m.id).filter(|v| !m.is_local() && newer(v, &m.version));
                json!({
                    "id": m.id, "name": m.name, "version": m.version, "type": m.kind, "author": m.author,
                    "description": m.description, "lang": m.lang, "enabled": i.enabled,
                    "updateAvailable": latest.is_some(), "latestVersion": latest,
                    "local": m.is_local(), "source": if m.is_local() { LOCAL } else { "marketplace" },
                })
            })
            .collect()
    }

    /// Looks at every marketplace and remembers the newest version per id.
    pub async fn check_updates(&self, db: &Db) -> ApiResult<()> {
        let (_, offers) = load_marketplaces(&self.http, &db.ext_links()?).await;
        save_check(db, &offers)
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// After a sync: reconcile in the background when the synced list and the files differ; one run at a time.
/// Errors are only logged; the next sync tries again.
pub fn reconcile_soon(st: Arc<AppState>) {
    if !st.extensions.out_of_step(&st.db) || st.extensions.syncing.swap(true, Ordering::SeqCst) {
        return;
    }
    tokio::spawn(async move {
        if let Err(e) = st.extensions.reconcile(&st.db).await {
            eprintln!("extension sync: {e:?}");
        }
        st.extensions.syncing.store(false, Ordering::SeqCst);
    });
}

/// Every full marketplace load counts as an update check.
fn save_check(db: &Db, offers: &[Offer]) -> ApiResult<()> {
    let check = Check { at: db::now_ms(), latest: offers.iter().map(|o| (o.entry.id.clone(), o.entry.version.clone())).collect() };
    let text = serde_json::to_string(&check).map_err(|e| ApiError::internal(e.to_string()))?;
    db.blob_put(db::Table::Settings, CHECK_KEY, &text)
}

fn last_check(db: &Db) -> Check {
    db.blob_get(db::Table::Settings, CHECK_KEY).ok().flatten().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

/// Update check at start and then at most once a day.
pub fn spawn(state: Arc<AppState>) {
    tokio::spawn(async move {
        loop {
            if db::now_ms() - last_check(&state.db).at >= CHECK_EVERY_MS
                && !state.db.ext_links().unwrap_or_default().is_empty()
                && let Err(e) = state.extensions.check_updates(&state.db).await
            {
                eprintln!("extension update check: {e:?}");
            }
            tokio::time::sleep(Duration::from_secs(3600)).await;
        }
    });
}

/// `<data>/extensions`.
pub fn dir(data: &Path) -> PathBuf {
    data.join("extensions")
}

// ---------- API ----------

/// Merged into `api::router`.
pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/extensions", get(list))
        .route("/api/extensions/marketplaces", get(links_get).put(links_put))
        .route("/api/extensions/marketplace", get(marketplace))
        .route("/api/extensions/{id}/install", post(install))
        .route("/api/extensions/{id}/update", post(update))
        .route("/api/extensions/{id}/restore", post(restore))
        .route("/api/extensions/{id}/details", get(details))
        .route("/api/extensions/marketplaces/share", post(share))
        .route("/api/extensions/{id}", axum::routing::delete(remove))
        .route("/api/extensions/{id}/enabled", put(enabled))
        // The extension builder; POST like install, so a paired device may not use it (`guard::device_allowed`).
        .route("/api/extensions/playground/validate", post(playground_validate))
        .route("/api/extensions/playground/run", post(playground_run))
        .route("/api/extensions/playground/install", post(playground_install))
        .route("/api/extensions/playground/export", post(playground_export))
}

async fn list(State(s): St) -> ApiResult<Json<Value>> {
    Ok(Json(json!({ "extensions": s.extensions.installed_json(&last_check(&s.db)), "pending": s.extensions.pending() })))
}

#[derive(Deserialize)]
struct Links {
    links: Vec<String>,
}

async fn links_get(State(s): St) -> ApiResult<Json<Value>> {
    Ok(Json(json!({ "links": s.db.ext_links()? })))
}

async fn links_put(State(s): St, Json(body): Json<Links>) -> ApiResult<Json<Value>> {
    let links = clean_links(&body.links).map_err(ApiError::bad_request)?;
    s.db.ext_links_put(&links)?;
    Ok(Json(json!({ "links": links })))
}

#[derive(Deserialize)]
struct MarketQuery {
    #[serde(default)]
    kept: bool,
}

/// Everything the links offer, with what is installed and what can be updated. `?kept=true` answers at once with the
/// list from last time (empty when there is none for these links).
async fn marketplace(State(s): St, Query(q): Query<MarketQuery>) -> ApiResult<Json<Value>> {
    let Market { sources, offers } = if q.kept { kept_market(&s.db)? } else { s.extensions.load_market(&s.db).await? };
    let installed = s.extensions.snapshot();
    let list: Vec<Value> = offers
        .into_iter()
        .map(|o| {
            let e = o.entry;
            let have = installed.iter().find(|i| i.manifest.id == e.id);
            json!({
                "id": e.id, "name": e.name, "version": e.version, "type": e.kind, "author": e.author,
                "description": e.description, "lang": e.lang, "source": o.link,
                "installed": have.is_some(),
                "installedVersion": have.map(|i| i.manifest.version.clone()),
                "enabled": have.map(|i| i.enabled),
                "local": have.is_some_and(|i| i.manifest.is_local()),
                "updateAvailable": have.is_some_and(|i| !i.manifest.is_local() && newer(&e.version, &i.manifest.version)),
            })
        })
        .collect();
    let check = last_check(&s.db);
    Ok(Json(json!({
        "sources": sources,
        "extensions": list,
        "lastCheck": (check.at > 0).then_some(check.at),
    })))
}

fn kept_market(db: &Db) -> ApiResult<Market> {
    let links = db.ext_links()?;
    let kept = db.blob_get(db::Table::Settings, MARKET_KEY)?.and_then(|t| serde_json::from_str::<(Vec<String>, Market)>(&t).ok());
    Ok(kept.filter(|(l, _)| *l == links).map(|(_, m)| m).unwrap_or_default())
}

#[derive(Deserialize)]
struct Share {
    link: String,
}

/// A marketplace link as a QR code: the Flimmer app on a phone opens it and asks before it adds the link.
async fn share(Json(body): Json<Share>) -> ApiResult<Json<Value>> {
    let link = clean_links(&[body.link]).map_err(ApiError::bad_request)?.pop().ok_or_else(|| ApiError::bad_request("link is missing"))?;
    let mut url = url::Url::parse("flimmer://marketplace").map_err(|e| ApiError::internal(e.to_string()))?;
    url.query_pairs_mut().append_pair("u", &link);
    Ok(Json(json!({ "link": url.as_str(), "qr": crate::guard::qr_svg(url.as_str()) })))
}

fn summary(m: &Manifest) -> Json<Value> {
    Json(json!({ "id": m.id, "name": m.name, "version": m.version, "type": m.kind }))
}

fn outcome(o: Outcome) -> Json<Value> {
    match o {
        Outcome::Done(m) => summary(&m),
        Outcome::NewHosts { version, hosts } => Json(json!({ "version": version, "newHosts": hosts })),
    }
}

async fn install(State(s): St, UrlPath(id): UrlPath<String>) -> ApiResult<Json<Value>> {
    Ok(outcome(s.extensions.install(&s.db, &id, false, &[]).await?))
}

#[derive(Default, Deserialize)]
struct Agreed {
    /// New websites the user said yes to.
    #[serde(default)]
    hosts: Vec<String>,
}

async fn update(State(s): St, UrlPath(id): UrlPath<String>, body: Option<Json<Agreed>>) -> ApiResult<Json<Value>> {
    let agreed = body.map(|Json(a)| a.hosts).unwrap_or_default();
    Ok(outcome(s.extensions.install(&s.db, &id, true, &agreed).await?))
}

async fn restore(State(s): St, UrlPath(id): UrlPath<String>) -> ApiResult<Json<Value>> {
    Ok(summary(&s.extensions.restore(&s.db, &id).await?))
}

#[derive(Deserialize)]
struct DetailsQuery {
    #[serde(default)]
    offered: bool,
}

async fn details(State(s): St, UrlPath(id): UrlPath<String>, Query(q): Query<DetailsQuery>) -> ApiResult<Json<Value>> {
    Ok(Json(s.extensions.details(&s.db, &id, q.offered).await?))
}

async fn remove(State(s): St, UrlPath(id): UrlPath<String>) -> ApiResult<StatusCode> {
    s.extensions.delete(&s.db, &id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct Enabled {
    enabled: bool,
}

async fn enabled(State(s): St, UrlPath(id): UrlPath<String>, Json(body): Json<Enabled>) -> ApiResult<StatusCode> {
    s.extensions.set_enabled(&s.db, &id, body.enabled).await?;
    Ok(StatusCode::NO_CONTENT)
}

// ---------- extension builder ----------

const LINK_CHECK_TIMEOUT: Duration = Duration::from_secs(8);
const LINK_CHECKS_AT_ONCE: usize = 6;
const MAX_TEST_TITLES: usize = 20;

/// A title a stream provider's templates are filled for.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TestTitle {
    pub tmdb: u64,
    /// `movie` or `tv`.
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub season: Option<u32>,
    #[serde(default)]
    pub episode: Option<u32>,
    #[serde(default)]
    pub imdb: Option<String>,
}

impl TestTitle {
    fn template<'a>(&self, d: &'a StreamData) -> Result<&'a str, String> {
        let t = match self.kind.as_str() {
            "movie" => &d.movie,
            "tv" => &d.tv,
            k => return Err(format!("type {k:?}: use movie or tv")),
        };
        if t.is_empty() { Err(format!("no {} link template", self.kind)) } else { Ok(t) }
    }
}

/// The link the app would open for `t`, filled by the same function as the scan (`api::provider_url`).
pub fn test_link(d: &StreamData, t: &TestTitle, imdb: Option<&str>) -> Result<String, String> {
    let episode = match (t.kind.as_str(), t.season, t.episode) {
        ("tv", Some(s), Some(e)) => Some((s, e)),
        _ => None,
    };
    crate::api::provider_url(t.template(d)?, t.tmdb, imdb, episode).ok_or_else(|| "the template needs an IMDb id: give imdb or set up TMDB".to_owned())
}

/// GETs every link (8 s each, 6 at a time) and reports its HTTP status, in the order given.
pub async fn check_links(http: &reqwest::Client, urls: &[String]) -> Vec<Result<u16, String>> {
    use futures_util::stream::{self, StreamExt};
    stream::iter(urls.iter().cloned())
        .map(|url| async move {
            match http.get(&url).timeout(LINK_CHECK_TIMEOUT).send().await {
                Ok(r) => Ok(r.status().as_u16()),
                Err(e) if e.is_timeout() => Err("timed out".to_owned()),
                Err(_) => Err("request failed".to_owned()),
            }
        })
        .buffered(LINK_CHECKS_AT_ONCE)
        .collect()
        .await
}

#[derive(Deserialize)]
struct PlaygroundBody {
    manifest: Value,
    /// Torrent provider: the search text, and optionally the full request a real search sends.
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    search: Option<Value>,
    /// Stream provider: one title or several.
    #[serde(default)]
    title: Option<TestTitle>,
    #[serde(default)]
    titles: Vec<TestTitle>,
    /// Stream provider: request every link and report its HTTP status.
    #[serde(default)]
    check: bool,
}

fn problems_json(problems: &[Problem]) -> Json<Value> {
    Json(json!({ "ok": false, "problems": problems }))
}

async fn playground_validate(Json(body): Json<PlaygroundBody>) -> Json<Value> {
    match parse_manifest(&body.manifest) {
        Ok(m) => Json(json!({ "ok": true, "problems": [], "id": m.id, "type": m.kind })),
        Err(p) => problems_json(&p),
    }
}

async fn playground_run(State(s): St, Json(body): Json<PlaygroundBody>) -> ApiResult<Json<Value>> {
    let m = match builder_manifest(&body.manifest) {
        Ok(m) => m,
        Err(p) => return Ok(problems_json(&p)),
    };
    match m.kind {
        Kind::TorrentProvider => {
            let mut q = match body.search {
                Some(Value::Object(o)) => Value::Object(o),
                _ => json!({}),
            };
            if let Some(text) = body.query {
                q["query"] = Value::from(text);
            }
            if q["query"].as_str().is_none_or(|t| t.trim().is_empty()) {
                return Err(ApiError::bad_request("query is missing"));
            }
            let code = m.payload.as_deref().unwrap_or_default();
            let run = crate::ext_js::test_search(&s.extensions.http, &m.id, code, &q, &crate::ext_js::Limits::default()).await;
            let mut out = serde_json::to_value(&run).map_err(|e| ApiError::internal(e.to_string()))?;
            out["ok"] = Value::from(run.error.is_none());
            out["problems"] = json!([]);
            out["type"] = json!(m.kind);
            Ok(Json(out))
        }
        Kind::StreamProvider => {
            let data = m.data.clone().unwrap_or(StreamData { no_ads: false, lookup: None, movie: String::new(), tv: String::new() });
            let titles: Vec<TestTitle> = body.title.into_iter().chain(body.titles).collect();
            if titles.is_empty() || titles.len() > MAX_TEST_TITLES {
                return Err(ApiError::bad_request(format!("give 1 to {MAX_TEST_TITLES} test titles")));
            }
            let mut filled = Vec::new();
            for t in &titles {
                let mut imdb = t.imdb.clone().filter(|i| !i.trim().is_empty());
                // Like the scan: the IMDb id comes from TMDB when a template needs it.
                if imdb.is_none() && t.template(&data).is_ok_and(|x| x.contains("{imdb}")) && matches!(t.kind.as_str(), "movie" | "tv") {
                    let ids = s.tmdb.get(&format!("/{}/{}/external_ids", t.kind, t.tmdb), &[], None).await.ok();
                    imdb = ids.and_then(|v| v.get("imdb_id").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned));
                }
                filled.push(test_link(&data, t, imdb.as_deref()));
            }
            let urls: Vec<String> = filled.iter().filter_map(|r| r.as_ref().ok().cloned()).collect();
            let mut checked = if body.check { check_links(&s.extensions.http, &urls).await } else { Vec::new() }.into_iter();
            let links: Vec<Value> = titles
                .iter()
                .zip(filled)
                .map(|(t, r)| match r {
                    Ok(url) => {
                        let mut v = json!({ "title": t, "url": url });
                        match body.check.then(|| checked.next()).flatten() {
                            Some(Ok(status)) => v["status"] = Value::from(status),
                            Some(Err(e)) => v["checkError"] = Value::from(e),
                            None => {}
                        }
                        v
                    }
                    Err(e) => json!({ "title": t, "error": e }),
                })
                .collect();
            Ok(Json(json!({ "ok": true, "problems": [], "type": m.kind, "links": links })))
        }
    }
}

async fn playground_install(State(s): St, Json(body): Json<PlaygroundBody>) -> ApiResult<Json<Value>> {
    let m = builder_manifest(&body.manifest).map_err(|p| {
        ApiError::bad_request(p.iter().map(|p| format!("{}: {}", p.field, p.reason)).collect::<Vec<_>>().join("; "))
    })?;
    let m = s.extensions.install_local(&s.db, m).await?;
    let Json(mut out) = summary(&m);
    out["local"] = Value::from(true);
    Ok(Json(out))
}

/// `POST /api/extensions/playground/export {manifest}`: writes `<id>.json` next to the settings export and answers
/// with its path. A browser download does not work in the app windows (Android WebView has no download handler).
async fn playground_export(Json(body): Json<PlaygroundBody>) -> ApiResult<Json<Value>> {
    let m = builder_manifest(&body.manifest).map_err(|p| {
        ApiError::bad_request(p.iter().map(|p| format!("{}: {}", p.field, p.reason)).collect::<Vec<_>>().join("; "))
    })?;
    let dir = crate::setup::export_dir();
    let path = (1..1000)
        .map(|n| dir.join(if n == 1 { format!("{}.json", m.id) } else { format!("{}-{n}.json", m.id) }))
        .find(|p| !p.exists())
        .unwrap_or_else(|| dir.join(format!("{}.json", m.id)));
    let text = serde_json::to_string_pretty(&body.manifest).map_err(|_| ApiError::internal("could not encode the manifest"))?;
    std::fs::write(&path, format!("{text}
")).map_err(|_| ApiError::internal("cannot write the manifest file"))?;
    Ok(Json(json!({ "path": path.to_string_lossy() })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::response::IntoResponse;
    use std::sync::Mutex;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    type Files = Arc<Mutex<HashMap<String, String>>>;

    /// Tiny HTTP server on 127.0.0.1 answering from `files` (404 for anything else).
    async fn serve(files: Files) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                let files = files.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 2048];
                    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                        match sock.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => buf.extend_from_slice(&chunk[..n]),
                        }
                    }
                    let head = String::from_utf8_lossy(&buf).to_string();
                    let path = head.split_whitespace().nth(1).unwrap_or("/").to_owned();
                    let body = files.lock().unwrap().get(&path).cloned();
                    let (status, body) = match body {
                        Some(b) => ("200 OK", b),
                        None => ("404 Not Found", "missing".to_owned()),
                    };
                    let resp = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                    let _ = sock.write_all(resp.as_bytes()).await;
                });
            }
        });
        format!("http://{addr}")
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let d = std::env::temp_dir().join(format!("flimmer-ext-{tag}-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn client() -> reqwest::Client {
        reqwest::Client::builder().no_proxy().build().unwrap()
    }

    fn stream_manifest(version: &str) -> String {
        json!({ "id": "demo-stream", "name": "Demo Stream", "version": version, "type": "stream-provider",
                "author": "test", "lang": "en",
                "data": { "no_ads": true, "movie": "https://example.com/movie/{tmdb}", "tv": "https://example.com/tv/{tmdb}/{s}/{e}" } })
        .to_string()
    }

    fn torrent_manifest(version: &str) -> String {
        json!({ "id": "demo-torrent", "name": "Demo Torrent", "version": version, "type": "torrent-provider",
                "payloadURI": "demo-torrent.js" })
        .to_string()
    }

    fn market(version_stream: &str, version_torrent: &str) -> String {
        json!([
            { "id": "demo-stream", "name": "Demo Stream", "version": version_stream, "type": "stream-provider", "manifestURI": "demo-stream.json" },
            { "id": "demo-torrent", "name": "Demo Torrent", "version": version_torrent, "type": "torrent-provider", "manifestURI": "/m/demo-torrent.json" },
            { "id": "Bad Id", "name": "x", "version": "1.0.0", "type": "stream-provider", "manifestURI": "x.json" },
        ])
        .to_string()
    }

    fn done(r: ApiResult<Outcome>) -> Manifest {
        match r.unwrap() {
            Outcome::Done(m) => *m,
            Outcome::NewHosts { hosts, .. } => panic!("asks for {hosts:?}"),
        }
    }

    #[test]
    fn websites_are_read_from_links_and_code() {
        let m: Manifest = serde_json::from_value(json!({ "id": "t1", "name": "T", "version": "1.0.0", "type": "torrent-provider",
            "payload": "fetch(\"https://API.example.com/x?u=http://b.example.org:8080\"); // ftp://no.example\nconst u = `https://${host}/a`" })).unwrap();
        assert_eq!(m.hosts(), ["api.example.com", "b.example.org"]);
        let m: Manifest = serde_json::from_str(&stream_manifest("1.0.0")).unwrap();
        assert_eq!(m.hosts(), ["example.com"]);
    }

    /// A changed file is refused, new websites need a yes, and a deletion can be taken back without the network.
    #[tokio::test]
    async fn sums_new_websites_and_undo() {
        let files: Files = Arc::default();
        let base = serve(files.clone()).await;
        let home = temp_dir("safe");
        let db = Db::open(&home.join("t.db")).unwrap();
        db.ext_links_put(&[format!("{base}/market.json")]).unwrap();
        let ext = Extensions::new(dir(&home), client());
        let publish = |version: &str, code: &str, sum: Option<String>| {
            let manifest = json!({ "id": "demo", "name": "Demo", "version": version, "type": "torrent-provider", "payloadURI": "demo.js",
                "payloadSha256": sha256_hex(code), "changes": "Faster" }).to_string();
            let sum = sum.unwrap_or_else(|| sha256_hex(&manifest).to_uppercase());
            let entry = json!([{ "id": "demo", "name": "Demo", "version": version, "type": "torrent-provider", "manifestURI": "demo.json", "sha256": sum }]);
            let mut f = files.lock().unwrap();
            f.insert("/market.json".into(), entry.to_string());
            f.insert("/demo.json".into(), manifest);
            f.insert("/demo.js".into(), code.into());
        };
        let code = |e: ApiError| format!("{e:?}");

        publish("1.0.0", "class Provider {} // https://a.example.com", Some("00".into()));
        assert!(code(ext.install(&db, "demo", false, &[]).await.unwrap_err()).contains("ext_changed"));
        publish("1.0.0", "class Provider {} // https://a.example.com", None);
        files.lock().unwrap().insert("/demo.js".into(), "something else".into());
        assert!(code(ext.install(&db, "demo", false, &[]).await.unwrap_err()).contains("ext_changed"));
        assert!(ext.version_of("demo").is_none());

        publish("1.0.0", "class Provider {} // https://a.example.com", None);
        let d = ext.details(&db, "demo", true).await.unwrap();
        assert_eq!((&d["hosts"], &d["changes"], &d["checked"], &d["newHosts"]), (&json!(["a.example.com"]), &json!("Faster"), &json!(true), &json!([])));
        done(ext.install(&db, "demo", false, &[]).await);

        publish("1.1.0", "class Provider {} // https://a.example.com https://b.example.com", None);
        assert_eq!(ext.details(&db, "demo", true).await.unwrap()["newHosts"], json!(["b.example.com"]));
        for agreed in [vec![], vec!["c.example.com".to_owned()]] {
            let Outcome::NewHosts { version, hosts } = ext.install(&db, "demo", true, &agreed).await.unwrap() else { panic!("did not ask") };
            assert_eq!((version.as_str(), hosts), ("1.1.0", vec!["b.example.com".to_owned()]));
        }
        assert_eq!(ext.version_of("demo").unwrap(), "1.0.0");
        assert_eq!(done(ext.install(&db, "demo", true, &["b.example.com".to_owned()]).await).version, "1.1.0");

        ext.set_enabled(&db, "demo", false).await.unwrap();
        files.lock().unwrap().clear();
        ext.delete(&db, "demo").await.unwrap();
        assert!(ext.version_of("demo").is_none() && db.ext_tombstoned("demo").unwrap());
        ext.restore(&db, "demo").await.unwrap();
        assert!(!ext.out_of_step(&db) && !ext.snapshot()[0].enabled, "back as it was: switched off");
        assert!(ext.restore(&db, "demo").await.is_err(), "only once");
    }

    /// The list from last time shows without the network, and only for the same links.
    #[tokio::test]
    async fn the_last_list_is_kept() {
        let files: Files = Arc::default();
        files.lock().unwrap().insert("/market.json".into(), market("1.0.0", "1.0.0"));
        let base = serve(files.clone()).await;
        let home = temp_dir("kept");
        let db = Db::open(&home.join("t.db")).unwrap();
        db.ext_links_put(&[format!("{base}/market.json")]).unwrap();
        let ext = Extensions::new(dir(&home), client());
        assert!(kept_market(&db).unwrap().offers.is_empty());
        ext.load_market(&db).await.unwrap();
        files.lock().unwrap().clear();
        assert!(!ext.load_market(&db).await.unwrap().sources[0].ok);
        assert_eq!(kept_market(&db).unwrap().offers.len(), 2, "a failed load keeps the old list");
        db.ext_links_put(&[format!("{base}/other.json")]).unwrap();
        assert!(kept_market(&db).unwrap().offers.is_empty());
    }

    #[test]
    fn github_links_point_at_the_marketplace_file() {
        assert_eq!(
            marketplace_url("https://github.com/someone/some-ext").unwrap(),
            "https://raw.githubusercontent.com/someone/some-ext/HEAD/marketplace.json"
        );
        assert_eq!(
            marketplace_url("https://github.com/someone/some-ext.git/").unwrap(),
            "https://raw.githubusercontent.com/someone/some-ext/HEAD/marketplace.json"
        );
        let deep = "https://github.com/someone/some-ext/blob/main/list.json";
        assert_eq!(marketplace_url(deep).unwrap(), deep);
        assert_eq!(marketplace_url("https://example.com/m.json").unwrap(), "https://example.com/m.json");
        assert!(marketplace_url("file:///c:/x.json").is_err());
        assert!(marketplace_url("not a link").is_err());
        assert!(clean_links(&["https://example.com/a".into(), " https://example.com/a ".into(), "".into()]).unwrap().len() == 1);
    }

    #[test]
    fn validation_accepts_good_and_rejects_bad_manifests() {
        let ok = |s: &str| validate_manifest(&serde_json::from_str::<Manifest>(s).unwrap());
        assert!(ok(&stream_manifest("1.0.0")).is_ok());
        assert!(ok(&torrent_manifest("1.2.3")).is_ok());
        let code = json!({ "id": "t1", "name": "T", "version": "0.1.0", "type": "torrent-provider", "payload": "class Provider {}" });
        assert!(ok(&code.to_string()).is_ok());

        let bad = |patch: Value, base: &str| {
            let mut v: Value = serde_json::from_str(base).unwrap();
            for (k, x) in patch.as_object().unwrap() {
                if x.is_null() { v.as_object_mut().unwrap().remove(k); } else { v[k] = x.clone(); }
            }
            serde_json::from_value::<Manifest>(v).map_err(|e| e.to_string()).and_then(|m| validate_manifest(&m))
        };
        let s = stream_manifest("1.0.0");
        let t = torrent_manifest("1.0.0");
        assert!(bad(json!({ "id": "-x" }), &s).is_err());
        assert!(bad(json!({ "id": "UPPER" }), &s).is_err());
        assert!(bad(json!({ "version": "1.0" }), &s).is_err());
        assert!(bad(json!({ "version": "1.0.0-beta" }), &s).is_err());
        assert!(bad(json!({ "name": " " }), &s).is_err());
        assert!(bad(json!({ "type": "plugin" }), &s).is_err());
        assert!(bad(json!({ "data": null }), &s).is_err());
        assert!(bad(json!({ "data": { "no_ads": true, "movie": "", "tv": "" } }), &s).is_err());
        assert!(bad(json!({ "data": { "no_ads": true, "movie": "javascript:alert(1)" } }), &s).is_err());
        assert!(bad(json!({ "payloadURI": null }), &t).is_err());
        assert!(bad(json!({ "payload": "class Provider {}" }), &t).is_err(), "payload and payloadURI together");
        assert!(bad(json!({ "minAppVersion": "999.0.0" }), &t).is_err());
        assert!(bad(json!({ "payloadURI": null, "payload": "x".repeat(MAX_BYTES + 1) }), &t).is_err());
        assert!(valid_id("ab") && !valid_id("a") && !valid_id(&"a".repeat(42)));
        assert!(newer("1.10.0", "1.9.9") && !newer("1.0.0", "1.0.0"));
    }

    #[tokio::test]
    async fn install_update_toggle_delete() {
        let files: Files = Arc::default();
        {
            let mut f = files.lock().unwrap();
            f.insert("/market.json".into(), market("1.0.0", "1.0.0"));
            f.insert("/demo-stream.json".into(), stream_manifest("1.0.0"));
            f.insert("/m/demo-torrent.json".into(), torrent_manifest("1.0.0"));
            f.insert("/m/demo-torrent.js".into(), "class Provider { async search(q) { return []; } }".into());
        }
        let base = serve(files.clone()).await;
        let home = temp_dir("life");
        let db = Db::open(&home.join("t.db")).unwrap();
        db.ext_links_put(&[format!("{base}/market.json")]).unwrap();
        let ext = Extensions::new(dir(&home), client());

        let (sources, offers) = load_marketplaces(&ext.http, &db.ext_links().unwrap()).await;
        assert!(sources[0].ok && sources[0].count == 2 && sources[0].skipped == 1);
        assert_eq!(offers.len(), 2);

        ext.install(&db, "demo-stream", false, &[]).await.unwrap();
        ext.install(&db, "demo-torrent", false, &[]).await.unwrap();
        assert!(ext.install(&db, "demo-torrent", false, &[]).await.is_err(), "twice");
        assert!(ext.install(&db, "nothing-here", false, &[]).await.is_err());
        assert!(home.join("extensions/demo-torrent.json").exists());
        let t = ext.installed_torrent_providers();
        assert_eq!(t.len(), 1);
        assert!(t[0].code.contains("class Provider"));
        assert_eq!(ext.installed_stream_providers()[0].data.movie, "https://example.com/movie/{tmdb}");

        // Same version: no update. Newer one: update, seen by the check first.
        assert_eq!(ext.install(&db, "demo-stream", true, &[]).await.unwrap_err().into_response().status(), StatusCode::CONFLICT);
        {
            let mut f = files.lock().unwrap();
            f.insert("/market.json".into(), market("1.1.0", "1.0.0"));
            f.insert("/demo-stream.json".into(), stream_manifest("1.1.0"));
        }
        ext.check_updates(&db).await.unwrap();
        let listed = ext.installed_json(&last_check(&db));
        let s = listed.iter().find(|v| v["id"] == "demo-stream").unwrap();
        assert_eq!(s["updateAvailable"], true);
        assert_eq!(s["latestVersion"], "1.1.0");
        assert_eq!(done(ext.install(&db, "demo-stream", true, &[]).await).version, "1.1.0");
        assert_eq!(ext.version_of("demo-stream").unwrap(), "1.1.0");

        // Off: gone from the provider lists, also after a fresh load.
        ext.set_enabled(&db, "demo-torrent", false).await.unwrap();
        assert!(ext.installed_torrent_providers().is_empty());
        let again = Extensions::new(dir(&home), client());
        again.reload(&db);
        assert!(again.installed_torrent_providers().is_empty());
        assert_eq!(again.installed_stream_providers().len(), 1);
        ext.set_enabled(&db, "demo-torrent", true).await.unwrap();
        assert_eq!(ext.installed_torrent_providers().len(), 1);

        ext.delete(&db, "demo-torrent").await.unwrap();
        assert!(ext.installed_torrent_providers().is_empty());
        assert!(!home.join("extensions/demo-torrent.json").exists());
        assert!(db.ext_state_all().unwrap().iter().all(|s| s.id != "demo-torrent"));
        assert_eq!(ext.delete(&db, "demo-torrent").await.unwrap_err().into_response().status(), StatusCode::NOT_FOUND);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// The stream websites come only from installed, enabled stream extensions, read on every call.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stream_websites_come_from_extensions() {
        use axum::extract::{Path as P, Query, State};
        let root = temp_dir("streams");
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let opts = crate::Options { root: root.clone(), home: root.clone(), port, sniffer: None, dev: false };
        let st = crate::bind(opts).await.unwrap().state.clone();
        let list = || async { crate::scan::providers_list(State(st.clone())).await.unwrap().0 };
        let scan = || async {
            let path = P(("movie".to_owned(), "603".to_owned()));
            crate::scan::start(State(st.clone()), path, Query(HashMap::new())).await.unwrap().1.0
        };

        // Nothing installed: no websites, the scan answers at once with no sources.
        assert_eq!(list().await, json!([]));
        let empty = scan().await;
        assert_eq!(empty["no_sources"], true);
        assert_eq!(empty["results"], json!([]));
        assert!(crate::api::build_sources(&st, &crate::api::title_ref("movie", "603", &HashMap::new()).unwrap()).await.unwrap().is_empty());

        let manifest = |id: &str, movie: &str| {
            json!({ "id": id, "name": format!("Site {id}"), "version": "1.0.0", "type": "stream-provider",
                    "data": { "no_ads": false, "movie": movie, "tv": "https://example.com/tv/{tmdb}/{s}/{e}" } })
            .to_string()
        };
        let ext_dir = st.extensions.dir.clone();
        std::fs::create_dir_all(&ext_dir).unwrap();
        std::fs::write(ext_dir.join("site-a.json"), manifest("site-a", "https://example.com/a/{tmdb}")).unwrap();
        std::fs::write(ext_dir.join("site-b.json"), manifest("site-b", "")).unwrap();
        st.extensions.reload(&st.db);

        let l = list().await;
        let ids: Vec<&str> = l.as_array().unwrap().iter().map(|p| p["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["site-a", "site-b"]);
        assert_eq!(l[1]["movie"], false);
        assert_eq!(l[1]["tv"], true);
        assert_eq!(scan().await["no_sources"], false);
        let t = crate::api::title_ref("movie", "603", &HashMap::new()).unwrap();
        let src = crate::api::build_sources(&st, &t).await.unwrap();
        assert_eq!(src.len(), 1);
        assert_eq!(src[0].url, "https://example.com/a/603");

        // Switched off: gone at once; both off: no sources again.
        st.extensions.set_enabled(&st.db, "site-a", false).await.unwrap();
        assert_eq!(list().await.as_array().unwrap().len(), 1);
        assert!(crate::api::build_sources(&st, &t).await.unwrap().is_empty());
        st.extensions.set_enabled(&st.db, "site-b", false).await.unwrap();
        assert_eq!(list().await, json!([]));
        assert_eq!(scan().await["no_sources"], true);
        st.extensions.set_enabled(&st.db, "site-a", true).await.unwrap();
        assert_eq!(list().await[0]["id"], "site-a");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Two devices with their own files, synced like `sync.rs` does; a marketplace on 127.0.0.1.
    #[tokio::test]
    async fn synced_list_brings_extensions_to_the_other_device() {
        let files: Files = Arc::default();
        let put = |path: &str, body: String| files.lock().unwrap().insert(path.into(), body);
        put("/market.json", market("1.0.0", "1.0.0"));
        put("/demo-stream.json", stream_manifest("1.0.0"));
        put("/m/demo-torrent.json", torrent_manifest("1.0.0"));
        put("/m/demo-torrent.js", "class Provider { async search(q) { return []; } }".into());
        let base = serve(files.clone()).await;
        let (ha, hb) = (temp_dir("sync-a"), temp_dir("sync-b"));
        let (a, b) = (Db::open(&ha.join("t.db")).unwrap(), Db::open(&hb.join("t.db")).unwrap());
        let (ea, eb) = (Extensions::new(dir(&ha), client()), Extensions::new(dir(&hb), client()));
        let (mut ca, mut cb) = (0, 0);
        let push = |from: &Db, to: &Db, since: i64| {
            let ch = from.changes_since(since, 1000).unwrap();
            (to.apply(&ch).unwrap(), ch.max_seq)
        };
        let seq = |db: &Db| db.changes_since(0, 1000).unwrap().max_seq;
        let pause = || std::thread::sleep(Duration::from_millis(3));

        // A adds a link (order kept) and installs both; B gets link + both after one sync.
        let links = vec![format!("{base}/market.json"), "https://example.com/other.json".to_owned()];
        a.ext_links_put(&links).unwrap();
        ea.install(&a, "demo-stream", false, &[]).await.unwrap();
        ea.install(&a, "demo-torrent", false, &[]).await.unwrap();
        ca = push(&a, &b, ca).1;
        assert_eq!(b.ext_links().unwrap(), links);
        assert!(eb.out_of_step(&b));
        assert_eq!(eb.reconcile(&b).await.unwrap(), 2);
        assert_eq!(eb.installed_torrent_providers().len(), 1);
        assert_eq!(eb.installed_stream_providers().len(), 1);
        assert!(eb.pending().is_empty());

        // No double installs, no new local writes, nothing bounces back.
        let before = seq(&b);
        assert!(!eb.out_of_step(&b));
        assert_eq!(eb.reconcile(&b).await.unwrap(), 0);
        assert_eq!(seq(&b), before);
        let (taken, c) = push(&b, &a, cb);
        cb = c;
        assert_eq!(taken, 0);

        // A switches off: off on B, without fetching anything.
        pause();
        ea.set_enabled(&a, "demo-torrent", false).await.unwrap();
        ca = push(&a, &b, ca).1;
        assert!(eb.out_of_step(&b));
        assert_eq!(eb.reconcile(&b).await.unwrap(), 0);
        assert!(eb.installed_torrent_providers().is_empty());

        // A updates; while the marketplace offers another version B waits, then catches up.
        put("/market.json", market("1.1.0", "1.0.0"));
        put("/demo-stream.json", stream_manifest("1.1.0"));
        ea.install(&a, "demo-stream", true, &[]).await.unwrap();
        ca = push(&a, &b, ca).1;
        put("/market.json", market("1.0.0", "1.0.0"));
        assert_eq!(eb.reconcile(&b).await.unwrap(), 0);
        assert_eq!(eb.pending()["demo-stream"].status, "waiting");
        assert_eq!(eb.version_of("demo-stream").unwrap(), "1.0.0");
        put("/market.json", market("1.1.0", "1.0.0"));
        assert_eq!(eb.reconcile(&b).await.unwrap(), 1);
        assert_eq!(eb.version_of("demo-stream").unwrap(), "1.1.0");
        assert!(eb.pending().is_empty());

        // A deletes: gone on B (file and row).
        pause();
        ea.delete(&a, "demo-torrent").await.unwrap();
        ca = push(&a, &b, ca).1;
        assert_eq!(eb.reconcile(&b).await.unwrap(), 1);
        assert!(!hb.join("extensions/demo-torrent.json").exists());
        assert!(b.ext_state_all().unwrap().iter().all(|s| s.id != "demo-torrent"));

        // A installs it again while B cannot reach the marketplace: B retries on the next sync.
        pause();
        ea.install(&a, "demo-torrent", false, &[]).await.unwrap();
        ca = push(&a, &b, ca).1;
        let saved = files.lock().unwrap().remove("/m/demo-torrent.json").unwrap();
        assert_eq!(eb.reconcile(&b).await.unwrap(), 0);
        assert_eq!(eb.pending()["demo-torrent"].status, "error");
        assert!(eb.out_of_step(&b));
        put("/m/demo-torrent.json", saved);
        assert_eq!(eb.reconcile(&b).await.unwrap(), 1);
        assert_eq!(eb.installed_torrent_providers().len(), 1);
        assert!(!eb.out_of_step(&b) && eb.pending().is_empty());

        // B's own change goes back to A like a like (newest wins).
        pause();
        eb.set_enabled(&b, "demo-stream", false).await.unwrap();
        push(&b, &a, cb);
        assert!(ea.out_of_step(&a));
        assert_eq!(ea.reconcile(&a).await.unwrap(), 0);
        assert!(ea.installed_stream_providers().is_empty());
        let _ = (ca, std::fs::remove_dir_all(&ha), std::fs::remove_dir_all(&hb));
    }

    #[tokio::test]
    async fn one_broken_marketplace_does_not_stop_the_others() {
        let files: Files = Arc::default();
        files.lock().unwrap().insert("/market.json".into(), market("1.0.0", "1.0.0"));
        files.lock().unwrap().insert("/garbage.json".into(), "<html>nope</html>".into());
        let base = serve(files).await;
        let links = vec![format!("{base}/gone.json"), format!("{base}/garbage.json"), format!("{base}/market.json")];
        let (sources, offers) = load_marketplaces(&client(), &links).await;
        assert_eq!(sources.len(), 3);
        assert!(!sources[0].ok && sources[0].error.as_deref().unwrap().contains("404"));
        assert!(!sources[1].ok && sources[1].error.as_deref().unwrap().contains("JSON"));
        assert!(sources[2].ok);
        assert_eq!(offers.len(), 2);
        assert!(offers[1].entry.manifest_uri.ends_with("/m/demo-torrent.json"));
    }

    // ---------- extension builder ----------

    const HASH: &str = "0123456789abcdef0123456789abcdef01234567";

    fn builder_torrent(code: &str) -> Value {
        json!({ "id": "my-local", "name": "My Local", "version": "0.1.0", "type": "torrent-provider", "payload": code })
    }

    #[test]
    fn builder_validate_names_field_and_reason() {
        assert!(parse_manifest(&builder_torrent("class Provider {}")).is_ok());
        assert!(parse_manifest(&serde_json::from_str(&stream_manifest("1.0.0")).unwrap()).is_ok());
        assert!(parse_manifest(&serde_json::from_str(&torrent_manifest("1.0.0")).unwrap()).is_ok(), "published form is valid");

        let bad = json!({ "id": "-x", "name": " ", "version": "1.0", "type": "stream-provider",
                          "data": { "no_ads": false, "movie": "javascript:alert(1)", "tv": "" } });
        let p = parse_manifest(&bad).unwrap_err();
        assert_eq!(p.iter().map(|p| p.field.as_str()).collect::<Vec<_>>(), ["id", "name", "version", "data.movie"]);
        assert!(p.iter().all(|p| !p.reason.is_empty()));
        // The same check as install and loading the files.
        assert!(validate_manifest(&serde_json::from_value(bad).unwrap()).is_err());

        assert_eq!(parse_manifest(&json!({ "id": "ab", "version": "1.0.0", "type": "stream-provider" })).unwrap_err()[0].field, "name");
        assert_eq!(parse_manifest(&json!({ "id": "ab", "name": "A", "version": "1.0.0", "type": "plugin" })).unwrap_err()[0].field, "type");
        let both = json!({ "id": "ab", "name": "A", "version": "1.0.0", "type": "torrent-provider", "payload": "x", "payloadURI": "x.js" });
        assert_eq!(parse_manifest(&both).unwrap_err()[0].field, "payload");
        let linked = serde_json::from_str(&torrent_manifest("1.0.0")).unwrap();
        assert_eq!(builder_manifest(&linked).unwrap_err()[0].field, "payload", "the builder needs the code inline");
    }

    #[tokio::test]
    async fn builder_run_torrent_returns_hits_logs_and_time() {
        let code = format!(
            "class Provider {{\n  async search(q) {{\n    console.log('searching', q.query);\n    console.warn({{ careful: true }});\n    console.error('bad');\n    return [{{ infohash: '{HASH}', name: 'Some Movie 2020 1080p', size: '1.4 GB', seeders: 12, leechers: 3 }}, {{ name: 'no hash' }}];\n  }}\n}}"
        );
        let m = builder_manifest(&builder_torrent(&code)).unwrap();
        let run = crate::ext_js::test_search(&client(), &m.id, m.payload.as_deref().unwrap(), &json!({ "query": "some movie" }), &crate::ext_js::Limits::default()).await;
        assert!(run.error.is_none(), "{:?}", run.error);
        assert_eq!((run.hits.len(), run.skipped), (1, 1));
        assert_eq!((run.hits[0].source.as_str(), run.hits[0].infohash.as_str(), run.hits[0].seeders), ("my-local", HASH, 12));
        assert_eq!(run.logs.iter().map(|l| l.level).collect::<Vec<_>>(), ["info", "warn", "error"]);
        assert_eq!(run.logs[0].text, "searching some movie");
        assert_eq!(run.logs[1].text, r#"{"careful":true}"#);
        let v = serde_json::to_value(&run).unwrap();
        assert!(v["hits"][0]["infohash"] == HASH && v["ms"].is_u64());
    }

    #[tokio::test]
    async fn builder_run_torrent_reports_script_errors_instead_of_failing() {
        let limits = crate::ext_js::Limits::default();
        let q = json!({ "query": "x" });
        let syntax = "class Provider {\n  async search(q) {\n    return [;\n  }\n}";
        let run = crate::ext_js::test_search(&client(), "my-local", syntax, &q, &limits).await;
        let e = run.error.expect("syntax error");
        assert!(e.message.contains("unexpected token"), "{e:?}");
        assert_eq!(e.line, Some(3), "{e:?}");
        assert_eq!(e.column, Some(13), "{e:?}");

        let throws = "class Provider {\n  async search(q) {\n    console.log('before');\n    throw new Error('boom');\n  }\n}";
        let run = crate::ext_js::test_search(&client(), "my-local", throws, &q, &limits).await;
        assert!(run.error.as_ref().unwrap().message.contains("boom"), "{:?}", run.error);
        assert_eq!(run.logs.len(), 1, "the log up to the error stays");

        let t = std::time::Instant::now();
        let short = crate::ext_js::Limits { time: Duration::from_millis(300), ..Default::default() };
        let run = crate::ext_js::test_search(&client(), "my-local", "class Provider { async search(q) { for (;;) {} } }", &q, &short).await;
        let msg = run.error.unwrap().message;
        assert!(msg.contains("interrupted") || msg.contains("time limit"), "{msg}");
        assert!(t.elapsed() < Duration::from_secs(5));
    }

    #[tokio::test]
    async fn builder_run_stream_fills_links_like_the_app_and_checks_them() {
        let files: Files = Arc::default();
        files.lock().unwrap().insert("/movie/27205".into(), "ok".into());
        let base = serve(files).await;
        let v = json!({ "id": "my-stream", "name": "My Stream", "version": "0.1.0", "type": "stream-provider",
                        "data": { "no_ads": true, "movie": format!("{base}/movie/{{tmdb}}"), "tv": "https://example.com/tv/{tmdb}/{s}/{e}?i={imdb}" } });
        let d = builder_manifest(&v).unwrap().data.unwrap();
        let movie = TestTitle { tmdb: 27205, kind: "movie".into(), season: None, episode: None, imdb: None };
        let tv = TestTitle { tmdb: 1396, kind: "tv".into(), season: Some(2), episode: Some(13), imdb: Some("tt0903747".into()) };
        let movie_url = test_link(&d, &movie, None).unwrap();
        assert_eq!(movie_url, format!("{base}/movie/27205"));
        assert_eq!(test_link(&d, &tv, tv.imdb.as_deref()).unwrap(), "https://example.com/tv/1396/2/13?i=tt0903747");
        assert!(test_link(&d, &tv, None).is_err(), "needs an IMDb id");
        assert!(test_link(&d, &TestTitle { kind: "book".into(), ..movie.clone() }, None).is_err());
        let checked = check_links(&client(), &[movie_url, format!("{base}/movie/1")]).await;
        assert_eq!(checked, [Ok(200), Ok(404)]);
    }

    #[tokio::test]
    async fn builder_install_is_local_never_synced_and_left_alone_by_marketplaces() {
        let files: Files = Arc::default();
        {
            let mut f = files.lock().unwrap();
            f.insert("/market.json".into(), market("1.0.0", "1.0.0"));
            f.insert("/demo-stream.json".into(), stream_manifest("1.0.0"));
        }
        let base = serve(files.clone()).await;
        let home = temp_dir("local");
        let db = Db::open(&home.join("t.db")).unwrap();
        db.ext_links_put(&[format!("{base}/market.json")]).unwrap();
        let ext = Extensions::new(dir(&home), client());
        ext.install(&db, "demo-stream", false, &[]).await.unwrap();
        let status = |e: ApiError| e.into_response().status();

        // Ids of marketplace extensions are refused: installed here, or only offered.
        let installed = serde_json::from_str::<Value>(&stream_manifest("1.0.0")).unwrap();
        assert_eq!(status(ext.install_local(&db, builder_manifest(&installed).unwrap()).await.unwrap_err()), StatusCode::CONFLICT);
        let mut offered = builder_torrent("class Provider { async search(q) { return []; } }");
        offered["id"] = json!("demo-torrent");
        assert_eq!(status(ext.install_local(&db, builder_manifest(&offered).unwrap()).await.unwrap_err()), StatusCode::CONFLICT);

        let code = "class Provider { async search(q) { return []; } }";
        let m = ext.install_local(&db, builder_manifest(&builder_torrent(code)).unwrap()).await.unwrap();
        assert!(m.is_local());
        let file = home.join("extensions/my-local.json");
        assert!(std::fs::read_to_string(&file).unwrap().contains(r#""source": "local""#));
        let row = |ext: &Extensions| ext.installed_json(&last_check(&db)).into_iter().find(|v| v["id"] == "my-local").unwrap();
        let r = row(&ext);
        assert!(r["local"] == true && r["source"] == "local" && r["enabled"] == true && r["updateAvailable"] == false);
        assert_eq!(row(&ext.clone_fresh(&db))["local"], true, "also after a fresh load");
        assert!(ext.installed_torrent_providers().iter().any(|t| t.id == "my-local"));

        // Not in the synced list, so a sync never carries it.
        assert!(db.ext_state_all().unwrap().iter().all(|s| s.id != "my-local"));
        assert!(db.changes_since(0, 2000).unwrap().ext_installed.iter().all(|e| e.id != "my-local"));
        assert!(!ext.out_of_step(&db));

        // A marketplace that later offers the id cannot install or update over it.
        {
            let mut f = files.lock().unwrap();
            let mut list: Vec<Value> = serde_json::from_str(&market("1.0.0", "1.0.0")).unwrap();
            list.push(json!({ "id": "my-local", "name": "Other", "version": "9.0.0", "type": "torrent-provider", "manifestURI": "my-local.json" }));
            f.insert("/market.json".into(), Value::from(list).to_string());
            f.insert("/my-local.json".into(), json!({ "id": "my-local", "name": "Other", "version": "9.0.0", "type": "torrent-provider", "payload": "class Provider {}" }).to_string());
        }
        assert_eq!(status(ext.install(&db, "my-local", true, &[]).await.unwrap_err()), StatusCode::CONFLICT);
        assert_eq!(status(ext.install(&db, "my-local", false, &[]).await.unwrap_err()), StatusCode::CONFLICT);
        ext.check_updates(&db).await.unwrap();
        assert_eq!(row(&ext)["updateAvailable"], false);
        // Nor can a synced row or a synced deletion with the same id from another device.
        db.ext_state_put(&ExtState { id: "my-local".into(), version: "9.0.0".into(), enabled: true, source: format!("{base}/market.json") }).unwrap();
        assert!(!ext.out_of_step(&db));
        ext.reconcile(&db).await.unwrap();
        assert_eq!(ext.version_of("my-local").unwrap(), "0.1.0");
        db.ext_state_delete("my-local").unwrap();
        ext.reconcile(&db).await.unwrap();
        assert!(file.exists() && ext.local("my-local").is_some());

        // On-off and removal like any other.
        ext.set_enabled(&db, "my-local", false).await.unwrap();
        assert!(ext.installed_torrent_providers().iter().all(|t| t.id != "my-local"));
        assert_eq!(row(&ext.clone_fresh(&db))["enabled"], false);
        assert!(db.ext_state_all().unwrap().iter().all(|s| s.id != "my-local"));
        ext.delete(&db, "my-local").await.unwrap();
        assert!(!file.exists() && ext.version_of("my-local").is_none());
        assert_eq!(ext.version_of("demo-stream").unwrap(), "1.0.0", "the marketplace one is untouched");
    }

    impl Extensions {
        /// A second instance over the same folder, loaded from the files.
        fn clone_fresh(&self, db: &Db) -> Extensions {
            let e = Extensions::new(self.dir.clone(), client());
            e.reload(db);
            e
        }
    }
}

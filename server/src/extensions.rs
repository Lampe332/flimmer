//! Extensions from marketplaces (format v1, see `docs/EXTENSIONS.md`): marketplace links, the joined list of
//! what they offer, install / update / delete / on-off, and the daily update check. An installed extension is
//! `<data>/extensions/<id>.json` (manifest with its code); on-off state and the links live in the database.
//! Both database lists sync between devices; [`Extensions::reconcile`] then fetches, updates or removes the
//! files here so they match the synced list (only files, never the list itself, so nothing syncs back).

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        Arc, RwLock,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use axum::{
    Json, Router,
    extract::{Path as UrlPath, State},
    http::StatusCode,
    routing::{get, post, put},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<StreamData>,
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

fn check_head(id: &str, name: &str, version: &str) -> Result<(), String> {
    if !valid_id(id) {
        return Err(format!("bad id {id:?} (2-41 of a-z, 0-9, '-', not starting with '-')"));
    }
    if name.trim().is_empty() {
        return Err(format!("{id}: name is missing"));
    }
    if parse_version(version).is_none() {
        return Err(format!("{id}: version {version:?} is not x.y.z"));
    }
    Ok(())
}

pub fn validate_entry(e: &MarketplaceEntry) -> Result<(), String> {
    check_head(&e.id, &e.name, &e.version)?;
    if e.manifest_uri.trim().is_empty() {
        return Err(format!("{}: manifestURI is missing", e.id));
    }
    Ok(())
}

/// Checks a manifest as published (`payload` or `payloadURI` for torrent providers).
pub fn validate_manifest(m: &Manifest) -> Result<(), String> {
    check_head(&m.id, &m.name, &m.version)?;
    if let Some(min) = &m.min_app_version {
        let need = parse_version(min).ok_or_else(|| format!("{}: minAppVersion {min:?} is not x.y.z", m.id))?;
        if parse_version(env!("CARGO_PKG_VERSION")).is_some_and(|have| have < need) {
            return Err(format!("{} needs Flimmer {min} or newer", m.id));
        }
    }
    match m.kind {
        Kind::TorrentProvider => {
            let code = m.payload.as_deref().is_some_and(|p| !p.trim().is_empty());
            let link = m.payload_uri.as_deref().is_some_and(|p| !p.trim().is_empty());
            if code == link {
                return Err(format!("{}: a torrent provider needs either payload or payloadURI", m.id));
            }
            if m.payload.as_ref().is_some_and(|p| p.len() > MAX_BYTES) {
                return Err(format!("{}: payload is larger than 1 MB", m.id));
            }
        }
        Kind::StreamProvider => {
            let d = m.data.as_ref().ok_or_else(|| format!("{}: a stream provider needs data", m.id))?;
            if d.movie.is_empty() && d.tv.is_empty() {
                return Err(format!("{}: data needs a movie or tv link template", m.id));
            }
            for t in [&d.movie, &d.tv].into_iter().filter(|t| !t.is_empty()) {
                let sample = t.replace("{tmdb}", "1").replace("{imdb}", "tt1").replace("{s}", "1").replace("{e}", "1");
                http_url(&sample).map_err(|e| format!("{}: {e}", m.id))?;
            }
        }
    }
    Ok(())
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
#[derive(Clone, Debug, Serialize)]
pub struct Source {
    pub link: String,
    pub url: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub count: usize,
    /// Entries left out because they broke the format.
    pub skipped: usize,
}

/// An offered extension with the link its manifest comes from (already absolute).
#[derive(Clone, Debug)]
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
        }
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
                    let enabled = state.get(id).is_none_or(|s| s.enabled);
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
        let text = fetch_text(&self.http, &offer.entry.manifest_uri).await.map_err(ApiError::bad_gateway)?;
        let mut m: Manifest = serde_json::from_str(&text).map_err(|e| ApiError::bad_gateway(format!("{id}: bad manifest: {e}")))?;
        if m.id != *id {
            return Err(ApiError::bad_gateway(format!("manifest says id {:?}, marketplace says {id:?}", m.id)));
        }
        validate_manifest(&m).map_err(ApiError::bad_gateway)?;
        if let Some(link) = m.payload_uri.take().filter(|_| m.kind == Kind::TorrentProvider) {
            let base = url::Url::parse(&offer.entry.manifest_uri).map_err(|e| ApiError::internal(e.to_string()))?;
            let url = base
                .join(link.trim())
                .ok()
                .filter(|u| matches!(u.scheme(), "http" | "https"))
                .ok_or_else(|| ApiError::bad_gateway(format!("{id}: bad payloadURI")))?;
            m.payload = Some(fetch_text(&self.http, url.as_str()).await.map_err(ApiError::bad_gateway)?);
        }
        if m.kind == Kind::StreamProvider {
            m.payload = None;
            m.payload_uri = None;
        } else {
            m.data = None;
        }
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

    /// Installs `id` from the marketplaces (`update`: only when it is installed and the offer is newer).
    pub async fn install(&self, db: &Db, id: &str, update: bool) -> ApiResult<Manifest> {
        if !valid_id(id) {
            return Err(ApiError::bad_request("bad extension id"));
        }
        let _busy = self.busy.lock().await;
        let have = self.version_of(id);
        match (&have, update) {
            (None, true) => return Err(ApiError::not_found(format!("{id} is not installed"))),
            (Some(_), false) => return Err(ApiError::new(StatusCode::CONFLICT, format!("{id} is already installed"))),
            _ => {}
        }
        let (sources, offers) = load_marketplaces(&self.http, &db.ext_links()?).await;
        let Some(offer) = offers.into_iter().find(|o| o.entry.id == id) else {
            let failed = sources.iter().filter(|s| !s.ok).count();
            let hint = if failed > 0 { format!(" ({failed} marketplace link(s) failed)") } else { String::new() };
            return Err(ApiError::not_found(format!("no marketplace offers {id}{hint}")));
        };
        let m = self.fetch_manifest(&offer).await?;
        if let Some(have) = &have
            && !newer(&m.version, have)
        {
            return Err(ApiError::new(StatusCode::CONFLICT, format!("{id}: no newer version than {have}")));
        }
        self.write_file(&m)?;
        let enabled = db.ext_state_all()?.into_iter().find(|s| s.id == id).is_none_or(|s| s.enabled);
        db.ext_state_put(&ExtState { id: id.to_owned(), version: m.version.clone(), enabled, source: offer.link })?;
        self.pending.write().unwrap_or_else(|e| e.into_inner()).remove(id);
        self.reload(db);
        Ok(m)
    }

    pub async fn delete(&self, db: &Db, id: &str) -> ApiResult<()> {
        let _busy = self.busy.lock().await;
        if self.version_of(id).is_none() {
            return Err(ApiError::not_found(format!("{id} is not installed")));
        }
        std::fs::remove_file(self.file(id)).map_err(|e| ApiError::internal(format!("cannot delete extension: {e}")))?;
        db.ext_state_delete(id)?;
        self.reload(db);
        Ok(())
    }

    pub async fn set_enabled(&self, db: &Db, id: &str, enabled: bool) -> ApiResult<()> {
        let _busy = self.busy.lock().await;
        let Some(version) = self.version_of(id) else {
            return Err(ApiError::not_found(format!("{id} is not installed")));
        };
        let source = db.ext_state_all()?.into_iter().find(|s| s.id == id).map(|s| s.source).unwrap_or_default();
        db.ext_state_put(&ExtState { id: id.to_owned(), version, enabled, source })?;
        self.reload(db);
        Ok(())
    }

    /// Without network: does the synced list differ from the files here (missing, other version,
    /// on-off not loaded, or a synced deletion whose file is still here)?
    pub fn out_of_step(&self, db: &Db) -> bool {
        let want = db.ext_state_all().unwrap_or_default();
        let have = self.snapshot();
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
        let want = db.ext_state_all()?;
        let have = self.snapshot();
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
                let latest = check.latest.get(&m.id).filter(|v| newer(v, &m.version));
                json!({
                    "id": m.id, "name": m.name, "version": m.version, "type": m.kind, "author": m.author,
                    "description": m.description, "lang": m.lang, "enabled": i.enabled,
                    "updateAvailable": latest.is_some(), "latestVersion": latest,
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
        .route("/api/extensions/{id}", axum::routing::delete(remove))
        .route("/api/extensions/{id}/enabled", put(enabled))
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

/// Everything the links offer, with what is installed and what can be updated.
async fn marketplace(State(s): St) -> ApiResult<Json<Value>> {
    let (sources, offers) = load_marketplaces(&s.extensions.http, &s.db.ext_links()?).await;
    save_check(&s.db, &offers)?;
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
                "updateAvailable": have.is_some_and(|i| newer(&e.version, &i.manifest.version)),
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

fn summary(m: &Manifest) -> Json<Value> {
    Json(json!({ "id": m.id, "name": m.name, "version": m.version, "type": m.kind }))
}

async fn install(State(s): St, UrlPath(id): UrlPath<String>) -> ApiResult<Json<Value>> {
    Ok(summary(&s.extensions.install(&s.db, &id, false).await?))
}

async fn update(State(s): St, UrlPath(id): UrlPath<String>) -> ApiResult<Json<Value>> {
    Ok(summary(&s.extensions.install(&s.db, &id, true).await?))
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

        ext.install(&db, "demo-stream", false).await.unwrap();
        ext.install(&db, "demo-torrent", false).await.unwrap();
        assert!(ext.install(&db, "demo-torrent", false).await.is_err(), "twice");
        assert!(ext.install(&db, "nothing-here", false).await.is_err());
        assert!(home.join("extensions/demo-torrent.json").exists());
        let t = ext.installed_torrent_providers();
        assert_eq!(t.len(), 1);
        assert!(t[0].code.contains("class Provider"));
        assert_eq!(ext.installed_stream_providers()[0].data.movie, "https://example.com/movie/{tmdb}");

        // Same version: no update. Newer one: update, seen by the check first.
        assert_eq!(ext.install(&db, "demo-stream", true).await.unwrap_err().into_response().status(), StatusCode::CONFLICT);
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
        assert_eq!(ext.install(&db, "demo-stream", true).await.unwrap().version, "1.1.0");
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
        ea.install(&a, "demo-stream", false).await.unwrap();
        ea.install(&a, "demo-torrent", false).await.unwrap();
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
        ea.install(&a, "demo-stream", true).await.unwrap();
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
        ea.install(&a, "demo-torrent", false).await.unwrap();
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
}

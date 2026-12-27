//! Flimmer's own updates: finds a newer release on GitHub, loads it on request, checks size and SHA-256 and hands
//! the file to the host's installer (`desktop/src/update.rs`, `android/src/update.rs`). Without an installer
//! (`flimmer-server`) or without a repository nothing here ever touches the network.

use std::{
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::State,
    http::{StatusCode, header},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use tokio_util::sync::CancellationToken;

use crate::{
    api::{AppState, St},
    db::{Db, Table, now_ms},
    error::{ApiError, ApiResult},
    guard::{Who, pc_only},
    lock,
};

/// Where the releases come from. `None` switches the whole feature off.
const REPO: Option<&str> = Some("Lampe332/flimmer");
const CURRENT: &str = env!("CARGO_PKG_VERSION");
const KEY: &str = "app_update";

const FIRST_CHECK_AFTER: Duration = Duration::from_secs(20);
const CHECK_EVERY_MS: i64 = 12 * 3600 * 1000;
/// How often the loop looks whether a check is due (also the retry pause while offline).
const TICK: Duration = Duration::from_secs(30 * 60);
const CHECK_LIMIT: Duration = Duration::from_secs(15);
/// An installer that has not come back by then counts as cancelled.
const INSTALL_LIMIT: Duration = Duration::from_secs(30 * 60);
const NOTES_MAX: usize = 20_000;

pub type InstallFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;

/// How an installation went on, as far as this process can tell.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Handover {
    /// The installer runs and Flimmer is closing for it.
    Leaving,
    /// The user backed out; the file stays ready.
    Cancelled,
    Failed,
}

/// The host's way to install a checked file. It gets nothing else than files that passed the check.
pub trait Installer: Send + Sync + 'static {
    /// Whether the system lets Flimmer install files.
    fn allowed(&self) -> InstallFuture<bool> {
        Box::pin(async { true })
    }
    /// Asks the user for that permission; whether it is there afterwards.
    fn ask(&self) -> InstallFuture<bool> {
        Box::pin(async { true })
    }
    fn install(&self, file: PathBuf) -> InstallFuture<Handover>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
    Idle,
    Checking,
    Downloading,
    Verifying,
    Ready,
    Permission,
    Installing,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Fault {
    Offline,
    NoDigest,
    Mismatch,
    Disk,
    Install,
}

/// A release this device can install.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Release {
    version: String,
    notes: Option<String>,
    name: String,
    url: String,
    size: u64,
    /// SHA-256 in lower-case hex; `None` when GitHub gave none.
    digest: Option<String>,
}

/// What survives a restart.
#[derive(Serialize, Deserialize)]
struct Stored {
    auto: bool,
    seen: Option<String>,
    found: Option<Release>,
}

struct Inner {
    stored: Stored,
    phase: Phase,
    error: Option<Fault>,
    bytes: u64,
    etag: Option<String>,
    /// Nobody asked for the running check, so its failure is not shown.
    quiet: bool,
    checked: Option<i64>,
    /// The running download; it only reports while this is not cancelled.
    stop: CancellationToken,
}

pub struct Update {
    dir: PathBuf,
    http: reqwest::Client,
    installer: OnceLock<Arc<dyn Installer>>,
    inner: Mutex<Inner>,
    /// Held by whoever works on the files in `dir`.
    files: tokio::sync::Mutex<()>,
    #[cfg(test)]
    base: OnceLock<String>,
}

// ---------- which release ----------

#[derive(Deserialize)]
struct RawRelease {
    tag_name: String,
    #[serde(default = "yes")]
    draft: bool,
    #[serde(default = "yes")]
    prerelease: bool,
    body: Option<String>,
    #[serde(default)]
    assets: Vec<RawAsset>,
}

#[derive(Deserialize)]
struct RawAsset {
    name: String,
    browser_download_url: String,
    size: u64,
    digest: Option<String>,
}

fn yes() -> bool {
    true
}

/// Strictly `1.2.3`.
fn version(text: &str) -> Option<[u32; 3]> {
    let mut parts = text.split('.').map(|p| p.bytes().all(|b| b.is_ascii_digit()).then(|| p.parse().ok()).flatten());
    let v = [parts.next()??, parts.next()??, parts.next()??];
    parts.next().is_none().then_some(v)
}

fn newer(text: &str, than: &str) -> bool {
    version(text).is_some_and(|v| version(than).is_some_and(|t| v > t))
}

/// The release file for this platform.
fn file_name(version: &str) -> Option<String> {
    if cfg!(target_os = "android") {
        Some(format!("Flimmer-{version}.apk"))
    } else if cfg!(any(windows, test)) {
        Some(format!("Flimmer_{version}_x64-setup.exe"))
    } else {
        None
    }
}

/// Files this module may delete.
fn own_file(name: &str) -> bool {
    let name = name.strip_suffix(".part").unwrap_or(name);
    let exe = name.strip_prefix("Flimmer_").and_then(|n| n.strip_suffix("_x64-setup.exe"));
    exe.or_else(|| name.strip_prefix("Flimmer-").and_then(|n| n.strip_suffix(".apk"))).and_then(version).is_some()
}

fn sha256_hex(digest: &str) -> Option<String> {
    let (kind, hex) = digest.split_once(':')?;
    (kind.eq_ignore_ascii_case("sha256") && hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit())).then(|| hex.to_ascii_lowercase())
}

/// The highest real release above `current` that has this platform's file at its expected address.
fn pick(releases: Vec<RawRelease>, current: &str, files: &str) -> Option<Release> {
    releases
        .into_iter()
        .filter(|r| !r.draft && !r.prerelease)
        .filter_map(|r| {
            let v = r.tag_name.strip_prefix('v').unwrap_or(&r.tag_name);
            if !newer(v, current) {
                return None;
            }
            let name = file_name(v)?;
            let url = format!("{files}/{}/{name}", r.tag_name);
            let asset = r.assets.iter().find(|a| a.name == name && a.browser_download_url == url && a.size > 0)?;
            let notes = r.body.as_deref().map(str::trim).filter(|b| !b.is_empty());
            Some(Release {
                notes: notes.map(|b| b.chars().take(NOTES_MAX).collect()),
                digest: asset.digest.as_deref().and_then(sha256_hex),
                size: asset.size,
                version: v.to_owned(),
                name,
                url,
            })
        })
        .max_by_key(|r| version(&r.version))
}

/// Compares the file on the disk with what GitHub says about it.
async fn verify(file: PathBuf, rel: &Release) -> Result<(), Fault> {
    let want = rel.digest.clone().ok_or(Fault::NoDigest)?;
    let size = rel.size;
    let same = tokio::task::spawn_blocking(move || -> std::io::Result<bool> {
        let mut f = std::fs::File::open(file)?;
        if f.metadata()?.len() != size {
            return Ok(false);
        }
        let mut hash = Sha256::new();
        std::io::copy(&mut f, &mut hash)?;
        Ok(format!("{:x}", hash.finalize()) == want)
    });
    match same.await {
        Ok(Ok(true)) => Ok(()),
        _ => Err(Fault::Mismatch),
    }
}

// ---------- state ----------

impl Update {
    pub fn new(db: &Db, data: &Path) -> Result<Self, String> {
        let stored = db.blob_get(Table::Settings, KEY).ok().flatten().and_then(|s| serde_json::from_str(&s).ok());
        let http = reqwest::Client::builder()
            .user_agent("app-updater")
            .https_only(!cfg!(test))
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| format!("cannot build HTTP client: {e}"))?;
        let up = Self {
            dir: data.join("updates"),
            http,
            installer: OnceLock::new(),
            inner: Mutex::new(Inner {
                stored: stored.unwrap_or(Stored { auto: true, seen: None, found: None }),
                phase: Phase::Idle,
                error: None,
                bytes: 0,
                etag: None,
                quiet: true,
                checked: None,
                stop: CancellationToken::new(),
            }),
            files: tokio::sync::Mutex::new(()),
            #[cfg(test)]
            base: OnceLock::new(),
        };
        up.settle(&mut lock(&up.inner));
        Ok(up)
    }

    pub(crate) fn set_installer(&self, installer: Arc<dyn Installer>) {
        let _ = self.installer.set(installer);
    }

    /// `(release list, folder of the release files)`
    fn addresses(&self) -> Option<(String, String)> {
        let repo = REPO.filter(|_| self.installer.get().is_some())?;
        #[cfg(test)]
        if let Some(base) = self.base.get() {
            return Some((format!("{base}/repos/{repo}/releases"), format!("{base}/{repo}/releases/download")));
        }
        Some((format!("https://api.github.com/repos/{repo}/releases"), format!("https://github.com/{repo}/releases/download")))
    }

    fn offer(inner: &Inner) -> Option<&Release> {
        inner.stored.found.as_ref().filter(|r| newer(&r.version, CURRENT))
    }

    /// Nothing runs any more: ready if the found version already lies here, else idle.
    fn settle(&self, inner: &mut Inner) {
        let size = Self::offer(inner)
            .filter(|r| std::fs::metadata(self.dir.join(&r.name)).is_ok_and(|m| m.len() == r.size))
            .map(|r| r.size);
        inner.phase = if size.is_some() { Phase::Ready } else { Phase::Idle };
        inner.bytes = size.unwrap_or(0);
        inner.error = None;
    }

    fn fail(inner: &mut Inner, fault: Fault) {
        inner.phase = Phase::Failed;
        inner.bytes = 0;
        inner.error = Some(fault);
    }

    fn view(&self) -> Value {
        let inner = lock(&self.inner);
        let supported = self.addresses().is_some();
        let offer = Self::offer(&inner).filter(|_| supported);
        json!({
            "supported": supported,
            "current": CURRENT,
            "auto": inner.stored.auto,
            "version": offer.map(|r| &r.version),
            "notes": offer.and_then(|r| r.notes.as_ref()),
            "seen": offer.is_some_and(|r| inner.stored.seen.as_ref() == Some(&r.version)),
            "state": if supported { inner.phase } else { Phase::Idle },
            "bytes": inner.bytes,
            "total": offer.map_or(0, |r| r.size),
            "error": inner.error,
        })
    }

    fn save(db: &Db, inner: &Inner) -> ApiResult<()> {
        let text = serde_json::to_string(&inner.stored).map_err(|_| ApiError::internal("could not encode the update state"))?;
        db.blob_put(Table::Settings, KEY, &text)
    }

    /// Deletes this module's files except `keep`. One that is still in use goes the next time.
    fn sweep(&self, keep: Option<&str>) {
        for entry in std::fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            let name = entry.file_name();
            if name.to_str().is_some_and(|n| own_file(n) && Some(n) != keep) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }

    // ---------- check ----------

    /// Claims the check; `false` when there is nothing to do.
    fn begin_check(&self, quiet: bool) -> bool {
        if self.addresses().is_none() {
            return false;
        }
        let mut inner = lock(&self.inner);
        match inner.phase {
            Phase::Idle | Phase::Ready | Phase::Failed => {
                inner.phase = Phase::Checking;
                inner.error = None;
                inner.quiet = quiet;
                true
            }
            Phase::Checking => {
                inner.quiet &= quiet;
                false
            }
            _ => false,
        }
    }

    async fn run_check(&self, db: &Db) {
        let etag = lock(&self.inner).etag.clone();
        let answer = self.ask_github(etag).await;
        let mut inner = lock(&self.inner);
        // A download started meanwhile: it keeps the release it began with.
        if inner.phase != Phase::Checking {
            return;
        }
        match answer {
            Ok(news) => {
                inner.checked = Some(now_ms());
                if let Some((found, etag)) = news {
                    inner.etag = etag;
                    if inner.stored.found != found {
                        inner.stored.found = found;
                        let _ = Self::save(db, &inner);
                    }
                }
                self.settle(&mut inner);
            }
            Err(fault) => {
                self.settle(&mut inner);
                if !inner.quiet {
                    if inner.phase == Phase::Ready {
                        inner.error = Some(fault);
                    } else {
                        Self::fail(&mut inner, fault);
                    }
                }
            }
        }
    }

    /// The best release and the list's ETag; `None` when the list did not change since `etag`.
    async fn ask_github(&self, etag: Option<String>) -> Result<Option<(Option<Release>, Option<String>)>, Fault> {
        let (list, files) = self.addresses().ok_or(Fault::Offline)?;
        let mut req = self.http.get(format!("{list}?per_page=30")).header(header::ACCEPT, "application/vnd.github+json").timeout(CHECK_LIMIT);
        if let Some(tag) = etag {
            req = req.header(header::IF_NONE_MATCH, tag);
        }
        let res = req.send().await.map_err(|_| Fault::Offline)?;
        if res.status() == StatusCode::NOT_MODIFIED {
            return Ok(None);
        }
        let res = res.error_for_status().map_err(|_| Fault::Offline)?;
        let etag = res.headers().get(header::ETAG).and_then(|v| v.to_str().ok()).map(str::to_owned);
        let releases: Vec<RawRelease> = res.json().await.map_err(|_| Fault::Offline)?;
        Ok(Some((pick(releases, CURRENT, &files), etag)))
    }

    /// One round of the automatic search.
    async fn auto_check(&self, db: &Db) {
        let due = {
            let inner = lock(&self.inner);
            inner.stored.auto && inner.checked.is_none_or(|t| now_ms() - t >= CHECK_EVERY_MS)
        };
        if due && self.begin_check(true) {
            self.run_check(db).await;
        }
    }

    // ---------- download ----------

    fn begin_download(&self) -> Option<(Release, CancellationToken)> {
        self.addresses()?;
        let mut inner = lock(&self.inner);
        if !matches!(inner.phase, Phase::Idle | Phase::Failed | Phase::Checking) {
            return None;
        }
        let rel = Self::offer(&inner)?.clone();
        if rel.digest.is_none() {
            Self::fail(&mut inner, Fault::NoDigest);
            return None;
        }
        inner.phase = Phase::Downloading;
        inner.error = None;
        inner.bytes = 0;
        inner.stop = CancellationToken::new();
        Some((rel, inner.stop.clone()))
    }

    async fn run_download(&self, rel: Release, stop: CancellationToken) {
        let _files = self.files.lock().await;
        let part = self.dir.join(format!("{}.part", rel.name));
        let done = tokio::select! {
            r = self.fetch(&rel, &part, &stop) => r,
            _ = stop.cancelled() => Err(Fault::Offline),
        };
        if done.is_err() {
            let _ = tokio::fs::remove_file(&part).await;
        }
        let mut inner = lock(&self.inner);
        if stop.is_cancelled() {
            return;
        }
        match done {
            Ok(()) => self.settle(&mut inner),
            Err(fault) => Self::fail(&mut inner, fault),
        }
    }

    async fn fetch(&self, rel: &Release, part: &Path, stop: &CancellationToken) -> Result<(), Fault> {
        self.sweep(None);
        tokio::fs::create_dir_all(&self.dir).await.map_err(|_| Fault::Disk)?;
        let mut res = self.http.get(&rel.url).send().await.and_then(|r| r.error_for_status()).map_err(|_| Fault::Offline)?;
        let mut file = tokio::fs::File::create(part).await.map_err(|_| Fault::Disk)?;
        let report = |phase, bytes| {
            let mut inner = lock(&self.inner);
            if !stop.is_cancelled() {
                inner.phase = phase;
                inner.bytes = bytes;
            }
        };
        let mut bytes = 0;
        while let Some(chunk) = res.chunk().await.map_err(|_| Fault::Offline)? {
            bytes += chunk.len() as u64;
            if bytes > rel.size {
                return Err(Fault::Mismatch);
            }
            file.write_all(&chunk).await.map_err(|_| Fault::Disk)?;
            report(Phase::Downloading, bytes);
        }
        file.sync_all().await.map_err(|_| Fault::Disk)?;
        drop(file);
        report(Phase::Verifying, bytes);
        verify(part.to_owned(), rel).await?;
        tokio::fs::rename(part, self.dir.join(&rel.name)).await.map_err(|_| Fault::Disk)
    }

    fn cancel_download(&self) {
        let mut inner = lock(&self.inner);
        if matches!(inner.phase, Phase::Downloading | Phase::Verifying) {
            inner.stop.cancel();
            inner.phase = Phase::Idle;
            inner.bytes = 0;
        }
    }

    // ---------- install ----------

    fn begin_install(&self) -> Option<Release> {
        self.addresses()?;
        let mut inner = lock(&self.inner);
        // After a failed installer the checked file is still there for another try.
        if inner.phase == Phase::Failed && inner.error == Some(Fault::Install) {
            self.settle(&mut inner);
        }
        let rel = Self::offer(&inner).filter(|_| inner.phase == Phase::Ready)?.clone();
        inner.phase = Phase::Installing;
        inner.error = None;
        Some(rel)
    }

    async fn run_install(&self, rel: Release) {
        let _files = self.files.lock().await;
        let Some(installer) = self.installer.get() else { return };
        let path = self.dir.join(&rel.name);
        if let Err(fault) = verify(path.clone(), &rel).await {
            let _ = tokio::fs::remove_file(&path).await;
            return Self::fail(&mut lock(&self.inner), fault);
        }
        let run = async {
            if !installer.allowed().await {
                lock(&self.inner).phase = Phase::Permission;
                if !installer.ask().await {
                    return Handover::Cancelled;
                }
                lock(&self.inner).phase = Phase::Installing;
            }
            installer.install(path).await
        };
        match tokio::time::timeout(INSTALL_LIMIT, run).await.unwrap_or(Handover::Cancelled) {
            Handover::Leaving => {}
            Handover::Cancelled => self.settle(&mut lock(&self.inner)),
            Handover::Failed => Self::fail(&mut lock(&self.inner), Fault::Install),
        }
    }
}

/// Tidies the folder and searches by itself, shortly after the start and then twice a day.
pub fn spawn(st: Arc<AppState>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        tokio::time::sleep(FIRST_CHECK_AFTER).await;
        let up = &st.update;
        if let Ok(_files) = up.files.try_lock() {
            let keep = {
                let inner = lock(&up.inner);
                Update::offer(&inner).filter(|_| inner.phase == Phase::Ready).map(|r| r.name.clone())
            };
            up.sweep(keep.as_deref());
        }
        loop {
            up.auto_check(&st.db).await;
            tokio::time::sleep(TICK).await;
        }
    })
}

// ---------- API ----------

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/update", get(show).put(put))
        .route("/api/update/check", post(check))
        .route("/api/update/download", post(download).delete(cancel))
        .route("/api/update/install", post(install))
        .with_state(state)
}

/// `GET /api/update`
async fn show(State(st): St, Extension(who): Extension<Who>) -> ApiResult<Json<Value>> {
    pc_only(&who)?;
    Ok(Json(st.update.view()))
}

#[derive(Deserialize)]
struct Change {
    auto: Option<bool>,
    seen: Option<String>,
}

fn change(st: &AppState, c: Change) -> ApiResult<()> {
    if c.seen.as_deref().is_some_and(|v| version(v).is_none()) {
        return Err(ApiError::bad_request("seen must be a version like 1.5.0"));
    }
    let mut inner = lock(&st.update.inner);
    if let Some(auto) = c.auto {
        inner.stored.auto = auto;
    }
    if c.seen.is_some() {
        inner.stored.seen = c.seen;
    }
    Update::save(&st.db, &inner)
}

/// `PUT /api/update`
async fn put(State(st): St, Extension(who): Extension<Who>, body: Bytes) -> ApiResult<Json<Value>> {
    pc_only(&who)?;
    change(&st, serde_json::from_slice(&body).map_err(|_| ApiError::bad_request("expected { auto?, seen? }"))?)?;
    Ok(Json(st.update.view()))
}

/// `POST /api/update/check`
async fn check(State(st): St, Extension(who): Extension<Who>) -> ApiResult<Json<Value>> {
    pc_only(&who)?;
    if st.update.begin_check(false) {
        let st = st.clone();
        tokio::spawn(async move { st.update.run_check(&st.db).await });
    }
    Ok(Json(st.update.view()))
}

/// `POST /api/update/download`
async fn download(State(st): St, Extension(who): Extension<Who>) -> ApiResult<Json<Value>> {
    pc_only(&who)?;
    if let Some((rel, stop)) = st.update.begin_download() {
        let st = st.clone();
        tokio::spawn(async move { st.update.run_download(rel, stop).await });
    }
    Ok(Json(st.update.view()))
}

/// `DELETE /api/update/download`
async fn cancel(State(st): St, Extension(who): Extension<Who>) -> ApiResult<Json<Value>> {
    pc_only(&who)?;
    st.update.cancel_download();
    Ok(Json(st.update.view()))
}

/// `POST /api/update/install`
async fn install(State(st): St, Extension(who): Extension<Who>) -> ApiResult<Json<Value>> {
    pc_only(&who)?;
    if let Some(rel) = st.update.begin_install() {
        let st = st.clone();
        tokio::spawn(async move { st.update.run_install(rel).await });
    }
    Ok(Json(st.update.view()))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use axum::response::IntoResponse;

    use super::*;

    const FILE: &[u8] = b"a new Flimmer";

    fn sha(data: &[u8]) -> String {
        format!("sha256:{:x}", Sha256::digest(data))
    }

    /// GitHub as far as the updater knows it: a list with an ETag and one file, sent in two halves.
    #[derive(Default)]
    struct Hub {
        list: Mutex<Value>,
        asked: AtomicUsize,
        unchanged: AtomicUsize,
        loaded: AtomicUsize,
        /// The second half never comes.
        stuck: std::sync::atomic::AtomicBool,
    }

    struct TestInstaller {
        got: Arc<Mutex<Vec<PathBuf>>>,
        allowed: bool,
        granted: bool,
        result: Handover,
    }

    impl Installer for TestInstaller {
        fn allowed(&self) -> InstallFuture<bool> {
            let v = self.allowed;
            Box::pin(async move { v })
        }
        fn ask(&self) -> InstallFuture<bool> {
            let v = self.granted;
            Box::pin(async move { v })
        }
        fn install(&self, file: PathBuf) -> InstallFuture<Handover> {
            lock(&self.got).push(file);
            let r = self.result;
            Box::pin(async move { r })
        }
    }

    struct Rig {
        home: PathBuf,
        base: String,
        hub: Arc<Hub>,
        got: Arc<Mutex<Vec<PathBuf>>>,
        db: Db,
        up: Arc<Update>,
    }

    impl Rig {
        async fn new(name: &str) -> Self {
            let hub = Arc::new(Hub { list: Mutex::new(json!([])), ..Default::default() });
            let list = |State(h): State<Arc<Hub>>, headers: axum::http::HeaderMap| async move {
                h.asked.fetch_add(1, Ordering::SeqCst);
                let body = lock(&h.list).to_string();
                let tag = format!("\"{}\"", sha(body.as_bytes()));
                if headers.get(header::IF_NONE_MATCH).is_some_and(|v| v.as_bytes() == tag.as_bytes()) {
                    h.unchanged.fetch_add(1, Ordering::SeqCst);
                    return StatusCode::NOT_MODIFIED.into_response();
                }
                ([(header::ETAG, tag), (header::CONTENT_TYPE, "application/json".to_owned())], body).into_response()
            };
            let file = |State(h): State<Arc<Hub>>| async move {
                h.loaded.fetch_add(1, Ordering::SeqCst);
                let stuck = h.stuck.load(Ordering::SeqCst);
                let (a, b) = FILE.split_at(5);
                axum::body::Body::from_stream(futures_util::stream::unfold(0, move |n| async move {
                    match n {
                        0 => Some((Ok::<_, std::io::Error>(a), 1)),
                        1 if stuck => std::future::pending().await,
                        1 => Some((Ok(b), 2)),
                        _ => None,
                    }
                }))
            };
            let app = Router::new()
                .route("/repos/Lampe332/flimmer/releases", get(list))
                .route("/Lampe332/flimmer/releases/download/{tag}/{name}", get(file))
                .with_state(hub.clone());
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            tokio::spawn(async move { axum::serve(listener, app).await });

            let home = std::env::temp_dir().join(format!("flimmer-update-{name}-{}-{}", std::process::id(), now_ms()));
            std::fs::create_dir_all(&home).unwrap();
            let db = Db::open(&home.join("test.db")).unwrap();
            let got = Arc::new(Mutex::new(Vec::new()));
            let up = Self::start(&db, &home, &base, &got, true, true, Handover::Cancelled);
            Self { home, base, hub, got, db, up }
        }

        fn start(db: &Db, home: &Path, base: &str, got: &Arc<Mutex<Vec<PathBuf>>>, allowed: bool, granted: bool, result: Handover) -> Arc<Update> {
            let up = Update::new(db, home).unwrap();
            up.base.set(base.to_owned()).unwrap();
            up.set_installer(Arc::new(TestInstaller { got: got.clone(), allowed, granted, result }));
            Arc::new(up)
        }

        /// The same data folder in a new process.
        fn restart(&mut self, allowed: bool, granted: bool, result: Handover) {
            self.up = Self::start(&self.db, &self.home, &self.base, &self.got, allowed, granted, result);
        }

        fn release(&self, v: &str) -> Value {
            let name = file_name(v).unwrap();
            json!({
                "tag_name": format!("v{v}"), "draft": false, "prerelease": false, "body": format!("News in {v}"),
                "assets": [{
                    "name": name, "size": FILE.len(), "digest": sha(FILE),
                    "browser_download_url": format!("{}/Lampe332/flimmer/releases/download/v{v}/{name}", self.base),
                }],
            })
        }

        fn publish(&self, list: Vec<Value>) {
            *lock(&self.hub.list) = Value::Array(list);
        }

        async fn check(&self) -> Value {
            assert!(self.up.begin_check(false));
            self.up.run_check(&self.db).await;
            self.up.view()
        }

        async fn download(&self) -> Value {
            if let Some((rel, stop)) = self.up.begin_download() {
                self.up.run_download(rel, stop).await;
            }
            self.up.view()
        }

        async fn install(&self) -> Value {
            let rel = self.up.begin_install().expect("ready to install");
            self.up.run_install(rel).await;
            self.up.view()
        }

        fn files(&self) -> Vec<String> {
            let dir = std::fs::read_dir(self.home.join("updates")).into_iter().flatten().flatten();
            dir.map(|e| e.file_name().into_string().unwrap()).collect()
        }
    }

    impl Drop for Rig {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.home);
        }
    }

    #[test]
    fn versions_are_numbers() {
        assert!(newer("1.10.0", "1.9.0") && !newer("1.9.0", "1.10.0") && !newer("1.4.0", "1.4.0"));
        for bad in ["1.5", "1.5.0.1", "1.5.0-beta", "1.+5.0", "1..0", "", "99999999999.0.0"] {
            assert!(version(bad).is_none(), "{bad}");
        }
        assert!(own_file("Flimmer_1.5.0_x64-setup.exe") && own_file("Flimmer-1.5.0.apk.part"));
        assert!(!own_file("Flimmer.exe") && !own_file("notes.apk") && !own_file("Flimmer_x_x64-setup.exe"));
    }

    #[tokio::test]
    async fn finds_only_real_newer_releases() {
        let r = Rig::new("find").await;
        r.publish(vec![r.release(CURRENT), r.release("0.9.0")]);
        let v = r.check().await;
        assert_eq!((&v["version"], &v["state"]), (&Value::Null, &json!("idle")));

        let (mut draft, mut pre, mut foreign, mut other) = (r.release("99.9.1"), r.release("99.9.2"), r.release("99.9.3"), r.release("99.9.4"));
        draft["draft"] = json!(true);
        pre["prerelease"] = json!(true);
        let url = foreign["assets"][0]["browser_download_url"].as_str().unwrap().replace("Lampe332", "someone");
        foreign["assets"][0]["browser_download_url"] = json!(url);
        other["assets"][0]["name"] = json!("Flimmer.zip");
        r.publish(vec![draft, pre, foreign, other]);
        assert_eq!(r.check().await["version"], Value::Null);

        r.publish(vec![r.release("99.9.0"), r.release("99.10.0"), r.release("99.2.0")]);
        let v = r.check().await;
        assert_eq!((&v["version"], &v["notes"], &v["total"]), (&json!("99.10.0"), &json!("News in 99.10.0"), &json!(FILE.len())));
        // The unchanged list comes back as 304 and the find stays.
        assert_eq!(r.check().await["version"], "99.10.0");
        assert_eq!(r.hub.unchanged.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_checked_file_is_kept_and_handed_over() {
        let mut r = Rig::new("good").await;
        r.publish(vec![r.release("99.0.0")]);
        r.check().await;
        let dir = r.home.join("updates");
        std::fs::create_dir_all(&dir).unwrap();
        for old in ["Flimmer_1.0.0_x64-setup.exe", "Flimmer_99.0.0_x64-setup.exe.part", "mine.txt"] {
            std::fs::write(dir.join(old), "x").unwrap();
        }
        let v = r.download().await;
        assert_eq!((&v["state"], &v["bytes"], &v["error"]), (&json!("ready"), &json!(FILE.len()), &Value::Null));
        let mut files = r.files();
        files.sort();
        assert_eq!(files, ["Flimmer_99.0.0_x64-setup.exe", "mine.txt"]);

        // Backing out keeps the file, and a restart finds it again without asking or loading.
        assert_eq!(r.install().await["state"], "ready");
        let asked = r.hub.asked.load(Ordering::SeqCst);
        r.restart(false, false, Handover::Failed);
        assert_eq!((&r.up.view()["state"], &r.up.view()["version"]), (&json!("ready"), &json!("99.0.0")));
        assert_eq!(r.install().await["state"], "ready", "permission refused");
        assert_eq!(lock(&r.got).len(), 1, "no installer without the permission");
        r.restart(false, true, Handover::Failed);
        let v = r.install().await;
        assert_eq!((&v["state"], &v["error"]), (&json!("failed"), &json!("install")));
        assert_eq!(r.install().await["error"], "install", "it can be tried again");
        r.restart(true, true, Handover::Leaving);
        assert_eq!(r.install().await["state"], "installing");
        assert_eq!((r.hub.asked.load(Ordering::SeqCst), r.hub.loaded.load(Ordering::SeqCst)), (asked, 1));

        // Changed on the disk after the check: refused and deleted.
        r.restart(true, true, Handover::Leaving);
        let handed = lock(&r.got).len();
        std::fs::write(dir.join("Flimmer_99.0.0_x64-setup.exe"), b"A new Flimmer").unwrap();
        let v = r.install().await;
        assert_eq!((&v["state"], &v["error"]), (&json!("failed"), &json!("mismatch")));
        assert_eq!((r.files(), lock(&r.got).len()), (vec!["mine.txt".to_owned()], handed));
    }

    #[tokio::test]
    async fn wrong_files_are_deleted() {
        let r = Rig::new("bad").await;
        for (field, value, error) in [
            ("digest", json!(sha(b"something else")), "mismatch"),
            ("size", json!(FILE.len() + 1), "mismatch"),
            ("size", json!(FILE.len() - 1), "mismatch"),
            ("digest", Value::Null, "no_digest"),
            ("digest", json!("md5:abc"), "no_digest"),
        ] {
            let mut rel = r.release("99.0.0");
            rel["assets"][0][field] = value.clone();
            r.publish(vec![rel]);
            r.check().await;
            let loaded = r.hub.loaded.load(Ordering::SeqCst);
            let v = r.download().await;
            assert_eq!((&v["state"], &v["error"]), (&json!("failed"), &json!(error)), "{field} {value}");
            assert_eq!(r.files(), Vec::<String>::new(), "{field} {value}");
            assert_eq!(r.hub.loaded.load(Ordering::SeqCst) - loaded, usize::from(error == "mismatch"));
            assert!(r.up.begin_install().is_none());
        }
    }

    #[tokio::test]
    async fn a_download_can_be_cancelled_and_started_again() {
        let r = Rig::new("cancel").await;
        r.publish(vec![r.release("99.0.0")]);
        r.check().await;
        r.hub.stuck.store(true, Ordering::SeqCst);
        let (rel, stop) = r.up.begin_download().unwrap();
        assert!(r.up.begin_download().is_none(), "one at a time");
        let up = r.up.clone();
        let job = tokio::spawn(async move { up.run_download(rel, stop).await });
        tokio::time::timeout(Duration::from_secs(10), async {
            while r.up.view()["bytes"] != 5 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the first half arrives");
        assert_eq!(r.files(), ["Flimmer_99.0.0_x64-setup.exe.part"]);
        r.up.cancel_download();
        assert_eq!((&r.up.view()["state"], &r.up.view()["bytes"]), (&json!("idle"), &json!(0)));
        job.await.unwrap();
        assert_eq!(r.files(), Vec::<String>::new());
        assert_eq!(r.up.view()["state"], "idle");
        r.hub.stuck.store(false, Ordering::SeqCst);
        assert_eq!(r.download().await["state"], "ready");
    }

    #[tokio::test]
    async fn auto_and_seen_survive_a_restart() {
        let home = std::env::temp_dir().join(format!("flimmer-update-seen-{}-{}", std::process::id(), now_ms()));
        std::fs::create_dir_all(&home).unwrap();
        let mut r = Rig::new("auto").await;
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let server = crate::bind(crate::Options { root: home.clone(), home: home.clone(), port, sniffer: None, dev: false }).await.unwrap();
        let st = server.state.clone();
        // Without an installer (flimmer-server) nothing runs.
        assert_eq!(st.update.view()["supported"], false);
        assert!(!st.update.begin_check(false) && st.update.begin_download().is_none());
        assert!(change(&st, Change { auto: None, seen: Some("soon".into()) }).is_err());
        change(&st, Change { auto: Some(false), seen: Some("99.0.0".into()) }).unwrap();
        let again = Rig::start(&st.db, &home, &r.base, &r.got, true, true, Handover::Leaving);
        assert_eq!((&again.view()["auto"], &again.view()["seen"]), (&json!(false), &json!(false)));
        r.publish(vec![r.release("99.0.0")]);
        again.auto_check(&st.db).await;
        assert_eq!(r.hub.asked.load(Ordering::SeqCst), 0, "auto is off");
        assert!(again.begin_check(false));
        again.run_check(&st.db).await;
        assert_eq!(again.view()["seen"], true);

        // On by default, once per interval, and silent when GitHub does not answer.
        r.up.auto_check(&r.db).await;
        r.up.auto_check(&r.db).await;
        assert_eq!((r.hub.asked.load(Ordering::SeqCst), &r.up.view()["version"]), (2, &json!("99.0.0")));
        r.base = "http://127.0.0.1:9".into();
        r.restart(true, true, Handover::Leaving);
        r.up.auto_check(&r.db).await;
        assert_eq!((&r.up.view()["state"], &r.up.view()["error"]), (&json!("idle"), &Value::Null));
        assert_eq!(r.check().await["error"], "offline");
        drop(server);
        let _ = std::fs::remove_dir_all(&home);
    }
}

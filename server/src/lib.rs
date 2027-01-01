//! Flimmer server as a library: the standalone binary and the desktop app both start it,
//! the desktop app additionally injects a [`sniff::Sniffer`].

mod api;
mod autodl;
mod benc;
mod chapters;
mod clip;
mod concepts;
mod container;
mod db;
mod detect;
mod dht;
mod error;
pub mod ext_js;
mod extensions;
mod fingerprint;
mod firewall;
mod guard;
mod hentai;
mod hentai_lists;
mod hentai_tracking;
mod hls;
mod hub_lock;
mod known;
mod lists;
mod live;
mod local_delete;
pub mod host;
mod model;
mod person;
pub mod paths;
mod play;
mod progress;
mod reco;
mod release;
mod scan;
mod search;
#[doc(hidden)]
pub mod search_eval;
mod segments;
pub mod setup;
pub mod sniff;
mod speech;
mod stream;
mod stream_lookup;
mod subs;
mod sync;
mod sync_client;
mod tmdb;
mod torrent;
mod tracker;
mod tsearch;
pub mod update;
mod vault;
mod vpn;
mod watch;
mod wg;

/// First thing in `main` of every program that holds this server.
pub use firewall::run_if_asked;
/// For `examples/ext_try.rs` (runs one extension file); not a server API.
#[doc(hidden)]
pub use release::Hit;
#[doc(hidden)]
pub use tsearch::http_client;

/// For the offline measurement of the recommendations (`examples/reco_eval.rs`); not a server API.
#[doc(hidden)]
pub mod reco_eval {
    pub use crate::model::{Item, MediaType, item_from};
    pub use crate::reco::{
        Seed, TUNING, Tuning, WEIGHT_FINISHED, WEIGHT_LIKE, WEIGHT_STARTED, Why, for_you, for_you_explained, pick_for_details,
    };
}

use std::{
    future::Future,
    net::{Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    sync::Arc,
};

use axum::{Extension, Router, extract::DefaultBodyLimit};
use serde::Deserialize;
use tokio_util::sync::CancellationToken;
use tower_http::services::{ServeDir, ServeFile};

pub const DEFAULT_PORT: u16 = 43300;
/// No request body is larger than an export file with a long watchlist.
const BODY_MAX: usize = 1024 * 1024;
/// A declared body over the limit gets a clean `413` before anything else runs. `DefaultBodyLimit` only covers
/// handlers that read a body; the others answered without reading and the upload ended in a dropped connection.
async fn body_cap(req: axum::extract::Request, next: axum::middleware::Next) -> axum::response::Response {
    use axum::{http::{StatusCode, header}, response::IntoResponse};
    let max = if req.uri().path() == "/api/sync" { sync::SYNC_BODY_MAX } else { BODY_MAX };
    let declared = req.headers().get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse::<u64>().ok());
    if let Some(n) = declared.filter(|&n| n > max as u64) {
        // Read and drop a moderate upload first: answering mid-upload resets the connection and most clients
        // (fetch, browsers) then report a network error instead of the 413. Larger ones just get cut off.
        if n <= BODY_DRAIN_MAX {
            use futures_util::StreamExt;
            let mut body = req.into_body().into_data_stream();
            let _ = tokio::time::timeout(std::time::Duration::from_secs(30), async { while let Some(Ok(_)) = body.next().await {} }).await;
        }
        return error::ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "request body too large").into_response();
    }
    next.run(req).await
}

/// Too-large bodies up to this size are read and dropped before the 413 (see [`body_cap`]).
const BODY_DRAIN_MAX: u64 = 64 * 1024 * 1024;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;

/// Locks `m`, also after a panic in another holder (the data is still usable for everything here).
fn lock<T>(m: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Legacy `config.json` (installs before 1.0). Optional now: the token lives in the database, set by the
/// first-run setup; an old file's token is copied over once.
#[derive(Deserialize)]
struct Config {
    #[serde(default)]
    tmdb_read_token: String,
    #[serde(default = "default_language")]
    language: String,
    #[serde(default = "default_region")]
    region: String,
}

impl Default for Config {
    fn default() -> Self {
        Self { tmdb_read_token: String::new(), language: default_language(), region: default_region() }
    }
}

fn default_language() -> String {
    "de-DE".into()
}

fn default_region() -> String {
    "DE".into()
}

pub struct Options {
    /// Read-only resources: `web/dist`, `tools/` (see [`paths`]).
    pub root: PathBuf,
    /// Per-user data: `data/` below it, plus an optional legacy `config.json`. Development: same as `root`.
    pub home: PathBuf,
    pub port: u16,
    pub sniffer: Option<Arc<dyn sniff::Sniffer>>,
    /// Development only: also accept the Vite dev server (`localhost:5173`, which proxies `/api`) as host and origin.
    pub dev: bool,
}

/// A bound, not yet serving server.
pub struct Server {
    listener: tokio::net::TcpListener,
    app: Router,
    state: Arc<api::AppState>,
    pub url: String,
}

/// The legacy `config.json` in `home` (else `root`), or defaults when there is none.
/// A file that is not valid JSON still stops the start, so a typo does not silently drop the token.
fn load_config(root: &Path, home: &Path) -> Result<Config, String> {
    let Some(path) = [home, root].iter().map(|d| d.join("config.json")).find(|p| p.is_file()) else {
        return Ok(Config::default());
    };
    let text = std::fs::read_to_string(&path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    // Deliberately do not include serde's message: it could quote parts of the token.
    serde_json::from_str(&text).map_err(|_| format!("{} is not valid config JSON", path.display()))
}

/// The token to use: the stored one, else a real one from a legacy `config.json` (copied into the database once).
fn initial_token(db: &db::Db, cfg: &Config) -> String {
    if let Some(t) = setup::stored_token(db) {
        return t;
    }
    let legacy = cfg.tmdb_read_token.trim();
    if legacy.is_empty() || legacy.starts_with("PUT_YOUR") {
        return String::new();
    }
    let _ = setup::store_token(db, legacy);
    // An install from before the first-run flow: it is set up already, so no onboarding and no tour.
    setup::mark_set_up(db);
    legacy.to_owned()
}

/// Keep personal files outside the public web root. ServeDir handles byte ranges for seeking.
fn local_media(data: &Path) -> Router {
    use axum::{extract::Request, http::StatusCode, middleware::{Next, from_fn}, response::{IntoResponse, Response}};
    async fn desktop(Extension(who): Extension<guard::Who>, req: Request, next: Next) -> Result<Response, StatusCode> {
        if who.via != guard::Via::Loopback || guard::pc_only(&who).is_err() {
            return Err(StatusCode::FORBIDDEN);
        }
        let name = req.uri().path().rsplit('/').next().unwrap_or_default();
        if name != "library.json" && ![".mp4", ".en.vtt", ".webp", ".jpg"].iter().any(|ext| name.ends_with(ext)) {
            return Err(StatusCode::NOT_FOUND);
        }
        let library = name == "library.json";
        let mut response = next.run(req).await;
        // No library yet is an empty one, not an error.
        if library && response.status() == StatusCode::NOT_FOUND {
            response = axum::Json(serde_json::json!([])).into_response();
        }
        response.headers_mut().insert(axum::http::header::CACHE_CONTROL, axum::http::HeaderValue::from_static("private, no-store"));
        Ok(response)
    }
    Router::new()
        .nest_service("/api/local", ServeDir::new(data.join("local")).append_index_html_on_directories(false))
        .layer(from_fn(desktop))
}

fn web_service(root: &Path) -> Router {
    let dist = root.join("web").join("dist");
    let index = dist.join("index.html");
    if index.is_file() {
        Router::new()
            .fallback_service(ServeDir::new(&dist).fallback(ServeFile::new(index)))
            .layer(axum::middleware::from_fn(web_cache_headers))
    } else {
        Router::new().fallback(|| async { "Flimmer UI not built yet (run npm run build in web/)" })
    }
}

/// The cache rule for a UI path: Vite's hashed `/assets/` files never change, everything else (index.html, SPA
/// fallback, icons) is revalidated so an updated app never runs an old page against new files.
fn web_cache_control(path: &str) -> &'static str {
    if path.starts_with("/assets/") { "public, max-age=31536000, immutable" } else { "no-cache" }
}

async fn web_cache_headers(req: axum::extract::Request, next: axum::middleware::Next) -> axum::response::Response {
    let rule = web_cache_control(req.uri().path());
    let mut res = next.run(req).await;
    // A missing asset falls back to index.html: that must not be cached for a year.
    let rule = if res.status().is_success() && !is_html(&res) { rule } else { "no-cache" };
    res.headers_mut().insert(axum::http::header::CACHE_CONTROL, axum::http::HeaderValue::from_static(rule));
    res
}

fn is_html(res: &axum::response::Response) -> bool {
    res.headers()
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("text/html"))
}

/// Loads config and data, cleans old cache and binds `127.0.0.1:port`.
pub async fn bind(opts: Options) -> Result<Server, String> {
    paths::init(&opts.root, &opts.home);
    let cfg = load_config(&opts.root, &opts.home)?;

    // Same as `paths::data()`, but per server: a test runs a hub and a client in one process.
    let data_dir = opts.home.join("data");
    let cache_dir = data_dir.join("cache");
    std::fs::create_dir_all(&cache_dir).map_err(|e| format!("cannot create {}: {e}", cache_dir.display()))?;
    let db_path = data_dir.join("flimmer.db");
    let db = db::Db::open(&db_path).map_err(|e| format!("cannot open {}: {e}", db_path.display()))?;

    let token = initial_token(&db, &cfg);
    // Opened before the housekeeping below, which deletes what lay untouched in this folder for a day.
    let tmdb = tmdb::Tmdb::new(token, cfg.language, cfg.region).with_disk(cache_dir.join("tmdb.db"));
    let streams = stream::Streams::new(cache_dir)?;
    streams.housekeeping();
    // Captured stream URLs carry short-lived tokens; day-old rows are dead weight.
    for table in [db::Table::Scans, db::Table::Streams] {
        let _ = db.blob_prune(table, db::now_ms() - DAY_MS);
    }

    // The engine keeps its state below `<home>/data` (torrents, default VPN file).
    let torrents = torrent::Torrents::new(opts.home.clone(), opts.port, &torrent::initial_settings(&db, &opts.home)).await?;

    let guard = guard::Guard::new(&db, opts.port, opts.dev);
    let update = update::Update::new(&db, &data_dir)?;
    let state = Arc::new(api::AppState {
        guard,
        tmdb,
        db,
        sniffer: opts.sniffer,
        scans: scan::Scans::default(),
        streams,
        torrents,
        autodl: autodl::JobState::default(),
        known: Arc::new(known::Known::default()),
        sync_client: sync_client::Client::new()?,
        extensions: extensions::Extensions::new(extensions::dir(&data_dir), extensions::Extensions::client()?),
        update,
    });
    state.extensions.reload(&state.db);
    if let Some(lang) = setup::stored_language(&state.db) {
        state.tmdb.remember_language(&lang);
    }
    // A test would fetch 36 MB of titles from TMDB for every server it starts, and leave them behind.
    if !cfg!(test) {
        known::spawn(state.known.clone(), data_dir.clone());
    }
    if let Ok(s) = scan::load_settings(&state) {
        state.scans.set_parallel(s.parallel as usize);
    }
    torrent::spawn_manager(state.clone());
    autodl::spawn(state.clone());
    extensions::spawn(state.clone());

    // No CORS headers at all: the UI is served from the same origin, so no other origin gets to read answers.
    let app = guard::router(state.clone())
        .merge(setup::router(state.clone()))
        .merge(api::router(state.clone()))
        .merge(watch::router(state.clone()))
        .merge(lists::router(state.clone()))
        .merge(sync::router(state.clone()))
        .merge(sync_client::router(state.clone()))
        .merge(live::router(state.clone()))
        .merge(speech::router(state.clone()))
        .merge(update::router(state.clone()))
        .merge(hub_lock::router(&data_dir, state.guard.session_cookie(), hentai_lists::router(state.clone())))
        .layer(Extension(hentai_tracking::Account::default()))
        .merge(web_service(&opts.root))
        .layer(DefaultBodyLimit::max(BODY_MAX))
        .layer(axum::middleware::from_fn_with_state(state.clone(), guard::middleware))
        .layer(axum::middleware::from_fn(body_cap));

    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, opts.port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("cannot bind {addr}: {e}"))?;
    api::prewarm(&state, setup::stored_language(&state.db));
    Ok(Server { listener, app, state, url: format!("http://{addr}") })
}

type Service = axum::extract::connect_info::IntoMakeServiceWithConnectInfo<Router, SocketAddr>;

fn service(app: &Router, via: guard::Via) -> Service {
    app.clone().layer(Extension(via)).into_make_service_with_connect_info::<SocketAddr>()
}

/// "Handy & Tablet im WLAN": listens on the PC's private LAN addresses while the setting is on, and follows
/// the setting and the addresses (DHCP, cable or WLAN) while the server runs. Never binds `0.0.0.0`.
async fn lan_listener(state: Arc<api::AppState>, app: Router, port: u16) {
    let guard = &state.guard;
    // Dropping an entry closes that address; the others go on undisturbed.
    let mut open: std::collections::HashMap<Ipv4Addr, tokio_util::sync::DropGuard> = Default::default();
    let publish = |ips: Vec<Ipv4Addr>, error| {
        if guard.set_bound(ips, error) {
            state.sync_client.live.lan_changed();
        }
    };
    loop {
        let want = guard.lan_targets();
        if open.keys().any(|ip| !want.contains(ip)) {
            open.retain(|ip, _| want.contains(ip));
            publish(want.iter().copied().filter(|ip| open.contains_key(ip)).collect(), None);
            // A closed listener lets go of its socket a moment after the signal.
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
        let mut failed = None;
        for &ip in &want {
            if open.contains_key(&ip) {
                continue;
            }
            match tokio::net::TcpListener::bind(SocketAddr::from((ip, port))).await {
                Ok(listener) => {
                    let stop = CancellationToken::new();
                    let signal = stop.clone();
                    let svc = service(&app.clone().layer(Extension(guard::OwnIp(ip))), guard::Via::Lan);
                    tokio::spawn(async move {
                        let _ = axum::serve(listener, svc).with_graceful_shutdown(async move { signal.cancelled().await }).await;
                    });
                    open.insert(ip, stop.drop_guard());
                }
                Err(e) => failed = Some(format!("cannot listen on the network address: {}", e.kind())),
            }
        }
        // A new address is often not ready at once: try again soon.
        let pause = if failed.is_some() { 1 } else { 5 };
        publish(want.into_iter().filter(|ip| open.contains_key(ip)).collect(), failed.filter(|_| open.is_empty()));
        tokio::select! {
            _ = guard.changed.notified() => {}
            _ = tokio::time::sleep(std::time::Duration::from_secs(pause)) => {}
        }
    }
}

/// Stops scans from outside the server (the Android app, once it is in the background).
#[derive(Clone)]
pub struct ScanControl(std::sync::Weak<api::AppState>);

impl ScanControl {
    /// Cancels every running scan; how many there were.
    pub fn cancel_all(&self) -> usize {
        self.0.upgrade().map_or(0, |st| scan::cancel_all(&st))
    }
}

/// How many provider pages a scan loads at once on this host while no setting is stored.
pub fn set_scan_parallel_default(n: usize) {
    scan::set_host_default(n);
}

impl Server {
    /// A handle that cancels scans; it stays usable after the server is handed to serve.
    pub fn scan_control(&self) -> ScanControl {
        ScanControl(Arc::downgrade(&self.state))
    }

    /// Lets this server install new versions of Flimmer; without it `/api/update` reports `supported: false`.
    pub fn set_installer(&self, installer: Arc<dyn update::Installer>) {
        self.state.update.set_installer(installer);
    }

    /// Cancels every running scan; how many there were.
    pub fn cancel_scans(&self) -> usize {
        scan::cancel_all(&self.state)
    }

    /// The address to open the UI with: a one-time ticket that gives the page its session cookie.
    /// Without it (or a paired device token) the API answers `401`.
    pub fn entry_url(&self, valid: std::time::Duration) -> String {
        format!("{}/api/auth/enter?t={}", self.url, self.state.guard.ticket(valid))
    }

    pub async fn serve(self, shutdown: impl Future<Output = ()> + Send + 'static) -> Result<(), String> {
        let port = self.listener.local_addr().map_err(|e| format!("server error: {e}"))?.port();
        let lan = tokio::spawn(lan_listener(self.state.clone(), self.app.clone(), port));
        let client = sync_client::spawn(self.state.clone());
        let update = update::spawn(self.state.clone());
        // Open event streams and waiting devices would keep the server from stopping.
        let stop = self.state.sync_client.live.stop.clone();
        let res = axum::serve(self.listener, service(&self.app, guard::Via::Loopback))
            .with_graceful_shutdown(async move {
                shutdown.await;
                stop.cancel();
            })
            .await
            .map_err(|e| format!("server error: {e}"));
        lan.abort();
        client.abort();
        update.abort();
        res
    }
}

#[cfg(test)]
mod tests {
    use super::web_cache_control;

    #[test]
    fn hashed_assets_are_immutable_and_pages_revalidate() {
        assert_eq!(web_cache_control("/assets/index-abc123.js"), "public, max-age=31536000, immutable");
        assert_eq!(web_cache_control("/"), "no-cache");
        assert_eq!(web_cache_control("/index.html"), "no-cache");
        assert_eq!(web_cache_control("/library/42"), "no-cache");
    }
}

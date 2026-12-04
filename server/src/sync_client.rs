//! The app as sync client: once connected to Flimmer on the PC (the hub, `sync.rs`), it trades watchlist,
//! likes, progress and history with it on its own. Rounds run at start, every 120 s, 5 s after a local
//! change and on `POST /api/sync/now`; never two at once. Failures stay quiet and only show in the status.
//! The key the hub handed out lives in the settings blob `sync_client` and never leaves this server.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use axum::{Extension, Json, Router, extract::State, http::StatusCode, routing::{get, post}};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use tokio::{sync::Notify, time::Instant};

use crate::{
    api::AppState,
    db::{Db, Table, now_ms},
    error::{ApiError, ApiResult},
    guard::{Who, clean_name, pc_only},
    sync::{Changes, SYNC_LIMIT},
};

const KEY: &str = "sync_client";
/// Per request to the hub.
const TIMEOUT: Duration = Duration::from_secs(5);
const EVERY: Duration = Duration::from_secs(120);
/// Quiet time after a local change before a round starts.
const SETTLE: Duration = Duration::from_secs(5);
/// A stream of changes (the player saves progress while it runs) still syncs at least this often.
const SETTLE_MAX: Duration = Duration::from_secs(30);
/// Safety stop for `more` ping-pong within one round (2000 rows each way per request).
const MAX_REQUESTS: usize = 500;

/// Runtime side of the client; what it is connected to lives in the database.
pub struct Client {
    http: reqwest::Client,
    run: tokio::sync::Mutex<()>,
    running: AtomicBool,
    kick: Notify,
}

impl Client {
    pub fn new() -> Result<Self, String> {
        // The hub is a PC in the home network: no system proxy, no redirects to elsewhere.
        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(TIMEOUT)
            .timeout(TIMEOUT)
            .build()
            .map_err(|e| format!("cannot build the sync client: {e}"))?;
        Ok(Self { http, run: tokio::sync::Mutex::new(()), running: AtomicBool::new(false), kick: Notify::new() })
    }
}

/// The stored link to the hub. No `Debug`: it holds the key.
#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct Link {
    hub_url: String,
    token: String,
    hub_id: String,
    hub_name: String,
    /// The hub's cursor: its changes up to here are applied.
    hub_cursor: i64,
    /// Own changes up to this `seq` reached the hub.
    pushed_seq: i64,
    /// Last successful round (ms), 0 = never.
    last_ok: i64,
    last_error: Option<String>,
    /// The hub answered 401: it removed this device. The key is dropped; status says `revoked` until a new pairing.
    revoked: bool,
}

/// What a round reports when the hub no longer knows the key.
const GONE: &str = "the PC no longer knows this device; connect again";
const UNREACHABLE: &str = "cannot reach the PC";
const SLOW: &str = "the PC did not answer in time";
const NETWORK: &str = "network error while talking to the PC";
const BAD_ANSWER: &str = "the PC's answer is not what Flimmer expects";

/// The kind of a round's error for the UI, which words it in the user's language (`last_error` stays English):
/// `unreachable`, `timeout`, `network` (Wi-Fi or PC), `refused` (the PC said no), `gone` (removed), `local` (this device).
fn error_code(msg: &str) -> &'static str {
    match msg {
        UNREACHABLE => "unreachable",
        SLOW => "timeout",
        NETWORK => "network",
        GONE => "gone",
        BAD_ANSWER => "refused",
        m if m.starts_with("the PC answered") => "refused",
        _ => "local",
    }
}

impl Link {
    fn connected(&self) -> bool {
        !self.hub_url.is_empty() && !self.token.is_empty()
    }
}

fn load(db: &Db) -> Link {
    db.blob_get(Table::Settings, KEY).ok().flatten().and_then(|d| serde_json::from_str(&d).ok()).unwrap_or_default()
}

fn save(db: &Db, link: &Link) -> ApiResult<()> {
    let data = serde_json::to_string(link).map_err(|_| ApiError::internal("could not encode the sync state"))?;
    db.blob_put(Table::Settings, KEY, &data)
}

/// The loop behind the triggers; idle (one settings read per wake-up) while not connected.
pub fn spawn(st: Arc<AppState>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            round(&st).await;
            tokio::select! {
                _ = tokio::time::sleep(EVERY) => {}
                _ = st.sync_client.kick.notified() => {}
                _ = st.db.touched.notified() => settle(&st.db).await,
            }
        }
    })
}

/// Waits until local writes pause for [`SETTLE`], at most [`SETTLE_MAX`].
async fn settle(db: &Db) {
    let end = Instant::now() + SETTLE_MAX;
    loop {
        tokio::select! {
            _ = tokio::time::sleep(SETTLE) => return,
            _ = db.touched.notified() => if Instant::now() >= end { return },
        }
    }
}

/// One full exchange with the hub, if connected. Errors land in `last_error` only.
async fn round(st: &Arc<AppState>) {
    let c = &st.sync_client;
    let _one = c.run.lock().await;
    let mut link = load(&st.db);
    if !link.connected() {
        return;
    }
    c.running.store(true, Ordering::SeqCst);
    let res = exchange(st, &mut link).await;
    c.running.store(false, Ordering::SeqCst);
    match res {
        Ok(()) => {
            link.last_ok = now_ms();
            link.last_error = None;
            // Extensions the synced list asks for are fetched in the background; failures retry next round.
            crate::extensions::reconcile_soon(st.clone());
            // the PC may have got its TMDB token only after pairing
            if !st.tmdb.has_token() {
                take_tmdb(st, &link.hub_url, &link.token).await;
            }
        }
        Err(e) => {
            if e == GONE {
                link.token.clear();
                link.revoked = true;
            }
            link.last_error = Some(e);
        }
    }
    let _ = save(&st.db, &link);
}

#[derive(Deserialize)]
struct Answer {
    hub: String,
    changes: Changes,
    cursor: i64,
    #[serde(default)]
    more: bool,
}

/// Sends own changes after `pushed_seq`, applies the hub's after `hub_cursor`; repeats while either side has more.
/// Both cursors move only after the hub answered and its changes are applied.
async fn exchange(st: &AppState, link: &mut Link) -> Result<(), String> {
    let install = st.db.install_id().map_err(|_| "cannot read this device's install id".to_owned())?;
    for _ in 0..MAX_REQUESTS {
        let out = st.db.changes_since(link.pushed_seq, SYNC_LIMIT).map_err(|_| "cannot read the local changes".to_owned())?;
        let body = json!({ "install_id": install, "since": link.hub_cursor, "changes": out });
        let resp = st.sync_client.http.post(format!("{}/api/sync", link.hub_url)).bearer_auth(&link.token).json(&body).send().await.map_err(net_err)?;
        let a: Answer = answer(resp).await?;
        if a.hub != link.hub_id {
            // Another install answers at this address (the PC was set up anew): start over against it.
            link.hub_id = a.hub;
            link.hub_cursor = 0;
            link.pushed_seq = 0;
            save(&st.db, link).map_err(|_| "cannot save the sync state".to_owned())?;
            continue;
        }
        st.db.apply(&a.changes).map_err(|_| "cannot store the PC's changes".to_owned())?;
        link.pushed_seq = out.max_seq;
        link.hub_cursor = a.cursor;
        save(&st.db, link).map_err(|_| "cannot save the sync state".to_owned())?;
        if !out.more && !a.more {
            return Ok(());
        }
    }
    Ok(())
}

async fn answer<T: DeserializeOwned>(resp: reqwest::Response) -> Result<T, String> {
    let status = resp.status().as_u16();
    if status == 401 {
        return Err(GONE.to_owned());
    }
    if !(200..300).contains(&status) {
        return Err(format!("the PC answered {status}"));
    }
    resp.json().await.map_err(|_| BAD_ANSWER.to_owned())
}

/// Without the URL (reqwest puts it in its messages); the key is in a header, never in the URL anyway.
fn net_err(e: reqwest::Error) -> String {
    if e.is_timeout() {
        SLOW.to_owned()
    } else if e.is_connect() {
        UNREACHABLE.to_owned()
    } else {
        NETWORK.to_owned()
    }
}

// ---------- local endpoints (this device's own UI only) ----------

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/sync/status", get(status))
        .route("/api/sync/now", post(now))
        .route("/api/sync/connect", post(connect).delete(disconnect))
        .route("/api/sync/discover", get(discover))
        .with_state(state)
}

fn status_of(st: &AppState) -> Value {
    let l = load(&st.db);
    let some = |s: String| (!s.is_empty()).then_some(s);
    json!({
        "connected": l.connected(),
        "hub_name": some(l.hub_name),
        "hub_url": some(l.hub_url),
        "last_ok": (l.last_ok > 0).then_some(l.last_ok),
        "last_error_code": l.last_error.as_deref().map(error_code),
        "last_error": l.last_error,
        "running": st.sync_client.running.load(Ordering::SeqCst),
        "revoked": l.revoked,
        // Whether this device has a TMDB token (its own or the PC's); never the token itself.
        "tmdb": st.tmdb.has_token(),
    })
}

/// `GET /api/sync/status`: `{connected, hub_name, hub_url, last_ok, last_error, last_error_code, running, revoked}`, never the key.
async fn status(State(st): State<Arc<AppState>>, Extension(who): Extension<Who>) -> ApiResult<Json<Value>> {
    pc_only(&who)?;
    Ok(Json(status_of(&st)))
}

/// `POST /api/sync/now`: runs a round (or waits for the running one plus a new one), then answers the status.
async fn now(State(st): State<Arc<AppState>>, Extension(who): Extension<Who>) -> ApiResult<Json<Value>> {
    pc_only(&who)?;
    if !load(&st.db).connected() {
        return Err(ApiError::coded(StatusCode::CONFLICT, "not_connected", "this device is not connected to a PC"));
    }
    round(&st).await;
    Ok(Json(status_of(&st)))
}

#[derive(Deserialize)]
struct ConnectBody {
    #[serde(default)]
    link: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    pin: Option<String>,
    /// What the PC's device list calls this device.
    #[serde(default)]
    name: Option<String>,
}

/// `http(s)://host[:port]` from what the user typed or the QR code held; a bare `host:port` means `http`.
fn hub_base(text: &str) -> ApiResult<String> {
    let text = text.trim();
    let text = if text.contains("://") { text.to_owned() } else { format!("http://{text}") };
    let bad = || ApiError::bad_request("'url' must be the PC's address, like http://192.168.1.20:43300");
    let url = url::Url::parse(&text).map_err(|_| bad())?;
    if !matches!(url.scheme(), "http" | "https") || !url.username().is_empty() || url.password().is_some() {
        return Err(bad());
    }
    let host = url.host_str().ok_or_else(bad)?;
    Ok(match url.port() {
        Some(p) => format!("{}://{host}:{p}", url.scheme()),
        None => format!("{}://{host}", url.scheme()),
    })
}

/// `<url>/pair#t=<token>` → (`<url>`, token).
fn parse_link(link: &str) -> ApiResult<(String, String)> {
    let bad = || ApiError::bad_request("'link' must be the pairing link from the PC's QR code");
    let (base, frag) = link.trim().split_once("/pair#").ok_or_else(bad)?;
    let token = url::form_urlencoded::parse(frag.as_bytes()).find(|(k, _)| k == "t").map(|(_, v)| v.into_owned()).filter(|t| !t.is_empty()).ok_or_else(bad)?;
    Ok((hub_base(base)?, token))
}

/// `m:ss` for a wait in seconds, at least `0:01`.
fn wait_text(secs: u64) -> String {
    let secs = secs.max(1);
    format!("{}:{:02}", secs / 60, secs % 60)
}

/// The hub's refusal as this device's error. `retry_after` (seconds, from the body or the header) goes into
/// the lockout message as "try again in m:ss"; the UI reads the time from there.
fn pair_error(status: u16, code: &str, retry_after: Option<u64>) -> ApiError {
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    match code {
        "wrong_pin" => ApiError::coded(status, "wrong_pin", "this PIN is not right"),
        "closed" => ApiError::coded(status, "closed", "no pairing is open; start one in Flimmer on the PC"),
        "self_pair" => ApiError::coded(status, "self_pair", "that is this device itself (or a copy of its data); pick the other PC"),
        "full" => ApiError::coded(status, "full", "too many devices are paired; remove one on the PC"),
        "locked" => match retry_after {
            Some(s) => ApiError::coded(status, "locked", format!("too many wrong tries; try again in {}", wait_text(s))),
            None => ApiError::coded(status, "locked", "too many wrong tries; wait a moment"),
        },
        _ => ApiError::coded(StatusCode::BAD_GATEWAY, "pair_failed", "the PC refused the pairing"),
    }
}

fn unreachable(e: reqwest::Error) -> ApiError {
    ApiError::coded(StatusCode::BAD_GATEWAY, "hub_unreachable", net_err(e))
}

/// `POST /api/sync/connect {link}` or `{url, pin}` (plus optional `name`): pairs with the PC as the app,
/// checks the key with a ping, stores the link and starts the first round. Answers the status.
async fn connect(State(st): State<Arc<AppState>>, Extension(who): Extension<Who>, Json(b): Json<ConnectBody>) -> ApiResult<Json<Value>> {
    pc_only(&who)?;
    let link = b.link.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let (url, pin, token) = match (link, b.url.as_deref()) {
        (Some(link), _) => {
            let (url, token) = parse_link(link)?;
            (url, None, Some(token))
        }
        (None, Some(url)) => {
            let pin = b.pin.as_deref().map(str::trim).filter(|p| !p.is_empty()).ok_or_else(|| ApiError::bad_request("'pin' is missing"))?;
            (hub_base(url)?, Some(pin.to_owned()), None)
        }
        _ => return Err(ApiError::bad_request("send 'link', or 'url' and 'pin'")),
    };
    let name = b.name.as_deref().and_then(clean_name);
    let c = &st.sync_client;

    // The install id lets the hub refuse itself before it uses up the PIN; older hubs ignore it (the ping check below stays).
    let install_id = st.db.install_id()?;
    let resp = c.http.post(format!("{url}/api/pair")).json(&json!({ "pin": pin, "token": token, "client": "app", "name": name, "install_id": install_id })).send().await.map_err(unreachable)?;
    let code = resp.status().as_u16();
    let header_wait = resp.headers().get(reqwest::header::RETRY_AFTER).and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse::<u64>().ok());
    // The device cookie of the pairing (`name=<id>.<token>`): the hub's logout takes it, the `Bearer` key only works for sync.
    let cookie = resp.headers().get(reqwest::header::SET_COOKIE).and_then(|v| v.to_str().ok()).and_then(|v| v.split(';').next()).map(str::to_owned);
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    if !(200..300).contains(&code) {
        return Err(pair_error(code, body["code"].as_str().unwrap_or_default(), body["retry_after"].as_u64().or(header_wait)));
    }
    let key = body["token"].as_str().filter(|t| !t.is_empty()).ok_or_else(|| ApiError::coded(StatusCode::BAD_GATEWAY, "hub_too_old", "Flimmer on the PC is too old to sync; update it"))?.to_owned();

    let resp = c.http.get(format!("{url}/api/sync/ping")).bearer_auth(&key).send().await.map_err(unreachable)?;
    let ping: Value = answer(resp).await.map_err(|e| ApiError::coded(StatusCode::BAD_GATEWAY, "hub_refused", e))?;
    let hub_id = ping["hub"].as_str().unwrap_or_default().to_owned();
    if hub_id.is_empty() {
        return Err(ApiError::coded(StatusCode::BAD_GATEWAY, "hub_refused", "the PC's answer is not what Flimmer expects"));
    }
    if hub_id == install_id {
        // This device itself, or a copy of its data folder (same install id): it would sync with itself.
        // Take the device entry the pairing just made off the hub's list again, so nothing is left behind.
        if let Some(cookie) = cookie {
            let _ = c.http.post(format!("{url}/api/pair/logout")).header(reqwest::header::COOKIE, cookie).send().await;
        }
        return Err(ApiError::coded(StatusCode::CONFLICT, "self_pair", "that is this device itself (or a copy of its data); pick the other PC"));
    }
    let hub_name = ping["name"].as_str().and_then(clean_name).unwrap_or_default();

    {
        let _one = c.run.lock().await;
        save(&st.db, &Link { hub_url: url.clone(), token: key.clone(), hub_id, hub_name, ..Link::default() })?;
    }
    if !st.tmdb.has_token() {
        take_tmdb(&st, &url, &key).await;
    }
    c.kick.notify_one();
    Ok(Json(status_of(&st)))
}

/// A device without a TMDB token of its own takes the PC's, over the key the PIN pairing just gave it.
/// The token is stored like a typed one and never logged or answered; without it the status says `tmdb: false`.
async fn take_tmdb(st: &AppState, url: &str, key: &str) {
    let Ok(resp) = st.sync_client.http.get(format!("{url}/api/sync/tmdb")).bearer_auth(key).send().await else { return };
    if !resp.status().is_success() {
        return;
    }
    let Ok(body) = resp.json::<Value>().await else { return };
    let token: String = body["token"].as_str().unwrap_or_default().chars().filter(|c| !c.is_whitespace()).collect();
    if crate::setup::token_shape(&token).is_ok() && crate::setup::store_token(&st.db, &token).is_ok() {
        st.tmdb.set_token(token);
    }
}

/// `DELETE /api/sync/connect`: forgets the PC (link, key and cursors) and, if the PC answers, takes this
/// device off its list, so pairing again does not leave a dead entry there. Local data stays.
async fn disconnect(State(st): State<Arc<AppState>>, Extension(who): Extension<Who>) -> ApiResult<StatusCode> {
    pc_only(&who)?;
    let _one = st.sync_client.run.lock().await;
    let link = load(&st.db);
    if link.connected() {
        hub_logout(&st.sync_client.http, &link.hub_url, &link.token).await;
    }
    st.db.blob_delete(Table::Settings, KEY)?;
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /api/pair/logout` on the hub with the key as the device cookie (`flimmer_d_<port>`, the same `<id>.<token>`
/// value). Best effort: an unreachable PC keeps the entry until it is removed there.
async fn hub_logout(http: &reqwest::Client, hub_url: &str, key: &str) {
    let Some(port) = url::Url::parse(hub_url).ok().and_then(|u| u.port_or_known_default()) else { return };
    let _ = http.post(format!("{hub_url}/api/pair/logout")).header(reqwest::header::COOKIE, format!("flimmer_d_{port}={key}")).send().await;
}

// ---------- finding Flimmer on the PC in the home network ----------

/// The port Flimmer on the PC listens on; `FLIMMER_SYNC_PORT` overrides it (test servers).
const HUB_PORT: u16 = 43300;
/// Per address: the PCs answer within a few ms in a home network.
const PROBE_TIMEOUT: Duration = Duration::from_millis(600);
/// Hard stop for the whole search.
const DISCOVER_MAX: Duration = Duration::from_millis(3500);

fn hub_port() -> u16 {
    std::env::var("FLIMMER_SYNC_PORT").ok().and_then(|p| p.trim().parse().ok()).filter(|p| *p > 0).unwrap_or(HUB_PORT)
}

/// This device's own address in the home network: a UDP socket "connected" to a public address
/// picks the route without sending anything. Only private IPv4 counts.
fn own_lan_ip() -> Option<std::net::Ipv4Addr> {
    let sock = std::net::UdpSocket::bind((std::net::Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    sock.connect((std::net::Ipv4Addr::new(192, 0, 2, 1), 9)).ok()?;
    match sock.local_addr().ok()?.ip() {
        std::net::IpAddr::V4(ip) if ip.is_private() => Some(ip),
        _ => None,
    }
}

/// The other addresses of `ip`'s /24.
fn neighbours(ip: std::net::Ipv4Addr) -> Vec<std::net::Ipv4Addr> {
    let [a, b, c, own] = ip.octets();
    (1..=254u8).filter(|d| *d != own).map(|d| std::net::Ipv4Addr::new(a, b, c, d)).collect()
}

/// Whether a `GET /api/session` answer comes from Flimmer: `{role, via, device}` with known values.
fn is_flimmer_session(v: &Value) -> bool {
    matches!(v["role"].as_str(), Some("pc" | "device" | "none")) && matches!(v["via"].as_str(), Some("local" | "lan")) && v.get("device").is_some()
}

/// `Some({url, name})` when Flimmer answers at `base` (`http://host:port`). The open session answer
/// carries no PC name, so `name` stays `null` until pairing (the ping then names the PC).
async fn probe(http: &reqwest::Client, base: &str) -> Option<Value> {
    let resp = http.get(format!("{base}/api/session")).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let v: Value = resp.json().await.ok()?;
    is_flimmer_session(&v).then(|| json!({ "url": base, "name": Value::Null }))
}

/// Probes all `bases` at once; the answers come back in address order, late ones are dropped.
async fn scan(http: &reqwest::Client, bases: Vec<String>) -> Vec<Value> {
    let mut set = tokio::task::JoinSet::new();
    for (i, base) in bases.into_iter().enumerate() {
        let http = http.clone();
        set.spawn(async move { probe(&http, &base).await.map(|v| (i, v)) });
    }
    let mut found = Vec::new();
    let _ = tokio::time::timeout(DISCOVER_MAX, async {
        while let Some(r) = set.join_next().await {
            if let Ok(Some(hit)) = r {
                found.push(hit);
            }
        }
    })
    .await;
    set.abort_all();
    found.sort_by_key(|(i, _)| *i);
    found.into_iter().map(|(_, v)| v).collect()
}

/// `GET /api/sync/discover`: Flimmer PCs in this device's /24 on the hub port → `[{ url, name }]`
/// (`name` may be `null`). Takes under 4 s; an empty list when there is no home network.
async fn discover(Extension(who): Extension<Who>) -> ApiResult<Json<Value>> {
    pc_only(&who)?;
    let Some(ip) = own_lan_ip() else { return Ok(Json(json!([]))) };
    let port = hub_port();
    let http = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(PROBE_TIMEOUT)
        .timeout(PROBE_TIMEOUT * 2)
        .build()
        .map_err(|e| ApiError::internal(format!("cannot build the search client: {e}")))?;
    let bases = neighbours(ip).into_iter().map(|a| format!("http://{a}:{port}")).collect();
    Ok(Json(Value::Array(scan(&http, bases).await)))
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use axum::http::header;
    use tokio_util::sync::CancellationToken;

    use super::*;
    use crate::{
        db::{Cards, Key},
        model::{Item, MediaType, WatchMeta},
    };

    #[test]
    fn links_and_addresses() {
        assert_eq!(hub_base("192.168.1.20:43300").unwrap(), "http://192.168.1.20:43300");
        assert_eq!(hub_base(" http://pc.local:43300/ ").unwrap(), "http://pc.local:43300");
        assert!(hub_base("ftp://pc").is_err() && hub_base("http://u:p@pc").is_err());
        let (url, t) = parse_link("http://192.168.1.20:43300/pair#t=abc123").unwrap();
        assert_eq!((url.as_str(), t.as_str()), ("http://192.168.1.20:43300", "abc123"));
        assert!(parse_link("http://192.168.1.20:43300/pair").is_err() && parse_link("http://x/pair#t=").is_err());
    }

    struct Running {
        st: Arc<AppState>,
        base: String,
        cookie: String,
        stop: CancellationToken,
        task: tokio::task::JoinHandle<Result<(), String>>,
    }

    async fn start(home: &Path, port: u16, http: &reqwest::Client) -> Running {
        let mut tries = 0;
        let server = loop {
            match crate::bind(crate::Options { root: home.to_path_buf(), home: home.to_path_buf(), port, sniffer: None, dev: false }).await {
                Ok(s) => break s,
                Err(e) if tries < 50 => {
                    tries += 1;
                    let _ = e;
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                Err(e) => panic!("{e}"),
            }
        };
        let st = server.state.clone();
        let entry = server.entry_url(Duration::from_secs(60));
        let stop = CancellationToken::new();
        let signal = stop.clone();
        let task = tokio::spawn(server.serve(async move { signal.cancelled().await }));
        let a = http.get(&entry).send().await.unwrap();
        let cookie = a.headers()[header::SET_COOKIE].to_str().unwrap().split(';').next().unwrap().to_owned();
        Running { st, base: format!("http://127.0.0.1:{port}"), cookie, stop, task }
    }

    fn home(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("flimmer-synctest-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn free_port() -> u16 {
        std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap().local_addr().unwrap().port()
    }

    /// Two real servers on loopback: the hub (PC) and the client (app), syncing over HTTP.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_app_syncs_with_the_pc_over_http() {
        let item = |id: u64| Item { id, kind: MediaType::Movie, title: format!("Film {id}"), year: None, poster: None, backdrop: None, rating: None, overview: String::new() };
        let key = |id: u64| Key { kind: MediaType::Movie, id, season: 0, episode: 0 };
        let meta = |id: u64| WatchMeta { item: item(id), episode_name: None, still: None, manual: false, prior: None };
        let has = |db: &Db, id: u64| db.cards_dated(Cards::Watchlist).unwrap().iter().any(|(i, _)| i.id == id);
        let position = |db: &Db, id: u64| db.progress_of(MediaType::Movie, id).unwrap().first().map(|r| r.position);
        let history = |db: &Db, id: u64| db.history_list(100).unwrap().iter().filter(|h| h.key.id == id).count();

        let http = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap();
        let (hub_home, app_home) = (home("hub"), home("app"));
        let hub_port = free_port();
        let mut hub = start(&hub_home, hub_port, &http).await;
        let app = start(&app_home, free_port(), &http).await;
        let call = |method: reqwest::Method, path: &str, body: Option<Value>| {
            let mut req = http.request(method, format!("{}{path}", app.base)).header(header::COOKIE, &app.cookie);
            if let Some(b) = body {
                req = req.json(&b);
            }
            req.send()
        };
        let now = || async { call(reqwest::Method::POST, "/api/sync/now", None).await.unwrap().json::<Value>().await.unwrap() };

        // Not connected: status says so, nothing to sync, and the endpoints are the device's own.
        let s: Value = call(reqwest::Method::GET, "/api/sync/status", None).await.unwrap().json().await.unwrap();
        assert_eq!(s["connected"], false);
        assert_eq!(call(reqwest::Method::POST, "/api/sync/now", None).await.unwrap().status(), 409);
        assert_eq!(http.get(format!("{}/api/sync/status", app.base)).send().await.unwrap().status(), 401);

        // Pairing with itself: refused before the PIN is used up, so the same PIN still works for the real PC.
        let own_pin = app.st.guard.open_pairing();
        let a = call(reqwest::Method::POST, "/api/sync/connect", Some(json!({ "url": app.base, "pin": own_pin }))).await.unwrap();
        assert_eq!(a.status(), 409);
        assert_eq!(a.json::<Value>().await.unwrap()["code"], "self_pair");
        assert!(app.st.guard.pairing_pin().as_deref() == Some(own_pin.as_str()));

        // The PC has a TMDB token, the new device none.
        let fake = format!("eyJ{}.{}.{}", "a".repeat(40), "b".repeat(40), "c".repeat(30));
        crate::setup::store_token(&hub.st.db, &fake).unwrap();
        assert!(!app.st.tmdb.has_token() && crate::setup::stored_token(&app.st.db).is_none());

        // Wrong PIN (no token for that), then the right one.
        let pin = hub.st.guard.open_pairing();
        let wrong = if pin == "000000" { "111111" } else { "000000" };
        let a = call(reqwest::Method::POST, "/api/sync/connect", Some(json!({ "url": hub.base, "pin": wrong }))).await.unwrap();
        assert_eq!(a.status(), 403);
        assert!(crate::setup::stored_token(&app.st.db).is_none());
        let a = call(reqwest::Method::POST, "/api/sync/connect", Some(json!({ "url": format!("127.0.0.1:{hub_port}"), "pin": pin, "name": "Pixel 8" }))).await.unwrap();
        assert_eq!(a.status(), 200);
        let s: Value = a.json().await.unwrap();
        assert_eq!((s["connected"].as_bool(), s["hub_url"].as_str()), (Some(true), Some(hub.base.as_str())));
        assert!(s.get("token").is_none() && !s.to_string().contains(&load(&app.st.db).token));
        assert!(load(&app.st.db).hub_id == hub.st.db.install_id().unwrap());
        // After the PIN pairing the device has the PC's token, but no answer ever shows it.
        assert_eq!(s["tmdb"], true);
        assert!(!s.to_string().contains(&fake));
        assert!(app.st.tmdb.has_token() && crate::setup::stored_token(&app.st.db).as_deref() == Some(fake.as_str()));

        // Watchlist: added on the app, it reaches the PC; deleted on the PC, it leaves the app.
        app.st.db.card_put(Cards::Watchlist, &item(1)).unwrap();
        let s = now().await;
        assert!(s["last_error"].is_null() && s["last_ok"].is_i64(), "{s}");
        assert!(has(&hub.st.db, 1));
        hub.st.db.card_delete(Cards::Watchlist, MediaType::Movie, 1).unwrap();
        now().await;
        assert!(!has(&app.st.db, 1) && !has(&hub.st.db, 1));

        // Progress conflict: the newest write wins, on both sides.
        app.st.db.progress_put(&key(7), 100.0, 1000.0, false, &meta(7)).unwrap();
        tokio::time::sleep(Duration::from_millis(5)).await;
        hub.st.db.progress_put(&key(7), 300.0, 1000.0, false, &meta(7)).unwrap();
        now().await;
        assert_eq!((position(&app.st.db, 7), position(&hub.st.db, 7)), (Some(300.0), Some(300.0)));
        tokio::time::sleep(Duration::from_millis(5)).await;
        app.st.db.progress_put(&key(7), 500.0, 1000.0, false, &meta(7)).unwrap();
        now().await;
        assert_eq!((position(&app.st.db, 7), position(&hub.st.db, 7)), (Some(500.0), Some(500.0)));

        // History: one entry stays one entry, however often both sides sync.
        app.st.db.history_touch(&key(8), 60.0, 1000.0, false, &meta(8)).unwrap();
        now().await;
        now().await;
        now().await;
        assert_eq!((history(&app.st.db, 8), history(&hub.st.db, 8)), (1, 1));

        // The PC goes away: the app notices, keeps its data, and catches up once the PC is back.
        hub.stop.cancel();
        let _ = tokio::time::timeout(Duration::from_secs(10), &mut hub.task).await;
        app.st.db.card_put(Cards::Watchlist, &item(5)).unwrap();
        let s = now().await;
        assert!(s["last_error"].is_string() && s["connected"] == true, "{s}");
        assert!(has(&app.st.db, 5));
        hub = start(&hub_home, hub_port, &http).await;
        assert!(!has(&hub.st.db, 5));
        let s = now().await;
        assert!(s["last_error"].is_null(), "{s}");
        assert!(has(&hub.st.db, 5) && has(&app.st.db, 5));

        // The PC removes the app: the next round sees the 401 and reports "revoked" instead of connected.
        let lan = |r: &Running| http.get(format!("{}/api/lan", r.base)).header(header::COOKIE, &r.cookie).send();
        let devices = |v: Value| v["devices"].as_array().cloned().unwrap_or_default();
        let device = devices(lan(&hub).await.unwrap().json().await.unwrap())[0]["id"].as_str().unwrap().to_owned();
        assert!(hub.st.guard.revoke(&hub.st.db, &device));
        let s = now().await;
        assert_eq!((s["connected"].as_bool(), s["revoked"].as_bool()), (Some(false), Some(true)), "{s}");
        assert!(load(&app.st.db).token.is_empty());

        // Pairing with itself: refused, and the device entry the pairing made is gone again.
        let own = app.st.guard.open_pairing();
        let a = call(reqwest::Method::POST, "/api/sync/connect", Some(json!({ "url": app.base, "pin": own }))).await.unwrap();
        assert_eq!(a.status(), 409);
        assert_eq!(a.json::<Value>().await.unwrap()["code"], "self_pair");
        assert!(devices(lan(&app).await.unwrap().json().await.unwrap()).is_empty());

        // Wrong PINs until the hub locks: the message names the wait.
        let mut last = None;
        for _ in 0..8 {
            let pin = hub.st.guard.open_pairing();
            let wrong = if pin == "000000" { "111111" } else { "000000" };
            let a = call(reqwest::Method::POST, "/api/sync/connect", Some(json!({ "url": hub.base, "pin": wrong }))).await.unwrap();
            if a.status() == 429 {
                last = Some(a.json::<Value>().await.unwrap());
                break;
            }
        }
        let locked = last.expect("the hub locks after a few wrong PINs");
        assert_eq!(locked["code"], "locked");
        assert!(locked["error"].as_str().unwrap().contains("try again in 5:00") || locked["error"].as_str().unwrap().contains("try again in 4:5"), "{locked}");

        // Disconnect: the link is gone, the data stays.
        assert_eq!(call(reqwest::Method::DELETE, "/api/sync/connect", None).await.unwrap().status(), 204);
        let s: Value = call(reqwest::Method::GET, "/api/sync/status", None).await.unwrap().json().await.unwrap();
        assert_eq!(s["connected"], false);
        assert!(has(&app.st.db, 5) && load(&app.st.db).token.is_empty());

        hub.stop.cancel();
        app.stop.cancel();
        let _ = std::fs::remove_dir_all(&hub_home);
        let _ = std::fs::remove_dir_all(&app_home);
    }

    async fn call(http: &reqwest::Client, r: &Running, method: reqwest::Method, path: &str, body: Option<Value>) -> reqwest::Response {
        let mut req = http.request(method, format!("{}{path}", r.base)).header(header::COOKIE, &r.cookie);
        if let Some(b) = body {
            req = req.json(&b);
        }
        req.send().await.unwrap()
    }

    async fn sync_now(http: &reqwest::Client, r: &Running) -> Value {
        call(http, r, reqwest::Method::POST, "/api/sync/now", None).await.json().await.unwrap()
    }

    async fn pair_with(http: &reqwest::Client, r: &Running, hub: &Running, name: &str) -> Value {
        let pin = hub.st.guard.open_pairing();
        call(http, r, reqwest::Method::POST, "/api/sync/connect", Some(json!({ "url": hub.base, "pin": pin, "name": name }))).await.json().await.unwrap()
    }

    /// What the PC's device list shows, in pairing order.
    async fn device_names(http: &reqwest::Client, hub: &Running) -> Vec<String> {
        let v: Value = call(http, hub, reqwest::Method::GET, "/api/lan", None).await.json().await.unwrap();
        v["devices"].as_array().unwrap().iter().map(|d| d["name"].as_str().unwrap_or_default().to_owned()).collect()
    }

    async fn stop(r: &mut Running) {
        r.stop.cancel();
        let _ = tokio::time::timeout(Duration::from_secs(10), &mut r.task).await;
    }

    /// Phone first, then the tablet: both pair with the one PC, sync one after the other and at the same time,
    /// get through the PC being away and an app restart, and a disconnect takes the device off the PC's list.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn phone_then_tablet_sync_through_one_pc() {
        let item = |id: u64| Item { id, kind: MediaType::Movie, title: format!("Film {id}"), year: None, poster: None, backdrop: None, rating: None, overview: String::new() };
        let has = |db: &Db, id: u64| db.cards_dated(Cards::Watchlist).unwrap().iter().any(|(i, _)| i.id == id);
        let ok = |s: &Value| s["connected"] == true && s["last_error"].is_null() && s["last_ok"].is_i64();
        let http = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap();
        let (hub_home, phone_home, tablet_home) = (home("hub2"), home("phone2"), home("tablet2"));
        let (hub_port, tablet_port) = (free_port(), free_port());
        let mut hub = start(&hub_home, hub_port, &http).await;
        let mut phone = start(&phone_home, free_port(), &http).await;
        let mut tablet = start(&tablet_home, tablet_port, &http).await;

        // The phone pairs and syncs.
        assert_eq!(pair_with(&http, &phone, &hub, "Handy").await["connected"], true);
        phone.st.db.card_put(Cards::Watchlist, &item(1)).unwrap();
        let s = sync_now(&http, &phone).await;
        assert!(ok(&s), "{s}");

        // The phone's PIN is used up; the tablet needs a new pairing, and then it gets the phone's rows.
        let s = pair_with(&http, &tablet, &hub, "Tablet").await;
        assert_eq!(s["connected"], true, "{s}");
        let s = sync_now(&http, &tablet).await;
        assert!(ok(&s) && has(&tablet.st.db, 1), "{s}");
        let s = sync_now(&http, &phone).await;
        assert!(ok(&s), "the phone still syncs after the tablet joined: {s}");
        assert_eq!(device_names(&http, &hub).await, ["Handy", "Tablet"]);

        // Both at once, each with a new row: afterwards everybody has everything.
        phone.st.db.card_put(Cards::Watchlist, &item(2)).unwrap();
        tablet.st.db.card_put(Cards::Watchlist, &item(3)).unwrap();
        let (a, b) = tokio::join!(sync_now(&http, &phone), sync_now(&http, &tablet));
        assert!(ok(&a) && ok(&b), "{a} {b}");
        let (a, b) = tokio::join!(sync_now(&http, &phone), sync_now(&http, &tablet));
        assert!(ok(&a) && ok(&b), "{a} {b}");
        for id in 1..=3 {
            assert!(has(&hub.st.db, id) && has(&phone.st.db, id) && has(&tablet.st.db, id), "row {id}");
        }

        // The PC is away for a moment: the status says why with a code the app translates, the link stays.
        stop(&mut hub).await;
        let s = sync_now(&http, &tablet).await;
        assert_eq!(s["connected"], true, "{s}");
        assert!(matches!(s["last_error_code"].as_str(), Some("unreachable" | "timeout")), "{s}");
        hub = start(&hub_home, hub_port, &http).await;

        // App restart: the tablet reads its link from the database and goes on where it was.
        stop(&mut tablet).await;
        tablet = start(&tablet_home, tablet_port, &http).await;
        let s: Value = call(&http, &tablet, reqwest::Method::GET, "/api/sync/status", None).await.json().await.unwrap();
        assert_eq!(s["connected"], true, "{s}");
        tablet.st.db.card_put(Cards::Watchlist, &item(4)).unwrap();
        let s = sync_now(&http, &tablet).await;
        assert!(ok(&s) && s["last_error_code"].is_null(), "{s}");
        let s = sync_now(&http, &phone).await;
        assert!(ok(&s) && has(&phone.st.db, 4), "{s}");

        // Disconnecting on the phone takes it off the PC's list; pairing again leaves one entry, not two.
        assert_eq!(call(&http, &phone, reqwest::Method::DELETE, "/api/sync/connect", None).await.status(), 204);
        assert_eq!(device_names(&http, &hub).await, ["Tablet"]);
        assert_eq!(pair_with(&http, &phone, &hub, "Handy").await["connected"], true);
        assert_eq!(device_names(&http, &hub).await, ["Tablet", "Handy"]);
        let s = sync_now(&http, &phone).await;
        assert!(ok(&s), "{s}");
        let s = sync_now(&http, &tablet).await;
        assert!(ok(&s), "{s}");

        for r in [&mut hub, &mut phone, &mut tablet] {
            stop(r).await;
        }
        for dir in [hub_home, phone_home, tablet_home] {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
    #[test]
    fn lockout_message_names_the_wait() {
        let e = |w| format!("{:?}", pair_error(429, "locked", w));
        assert!(e(Some(252)).contains("try again in 4:12"));
        assert!(e(Some(0)).contains("try again in 0:01"));
        assert!(e(None).contains("wait a moment"));
        assert!(format!("{:?}", pair_error(403, "wrong_pin", Some(9))).contains("PIN"));
    }

    #[test]
    fn session_answers_and_neighbours() {
        assert!(is_flimmer_session(&json!({ "role": "none", "via": "lan", "device": null })));
        assert!(!is_flimmer_session(&json!({ "role": "admin", "via": "lan", "device": null })));
        assert!(!is_flimmer_session(&json!({ "status": "ok" })));
        let n = neighbours(std::net::Ipv4Addr::new(192, 168, 1, 20));
        assert_eq!(n.len(), 253);
        assert!(!n.contains(&std::net::Ipv4Addr::new(192, 168, 1, 20)) && n[0] == std::net::Ipv4Addr::new(192, 168, 1, 1));
    }

    /// The search finds a real Flimmer and skips addresses where nothing (or something else) answers.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_search_finds_flimmer() {
        let http = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap();
        let dir = home("find");
        let pc = start(&dir, free_port(), &http).await;
        let probe_http = reqwest::Client::builder().no_proxy().connect_timeout(PROBE_TIMEOUT).timeout(PROBE_TIMEOUT * 2).build().unwrap();
        let dead = format!("http://127.0.0.1:{}", free_port());
        let started = Instant::now();
        let found = scan(&probe_http, vec![dead, pc.base.clone()]).await;
        assert!(started.elapsed() < DISCOVER_MAX + Duration::from_millis(500));
        assert_eq!(found, vec![json!({ "url": pc.base, "name": null })]);
        pc.stop.cancel();
        let _ = std::fs::remove_dir_all(&dir);
    }
}

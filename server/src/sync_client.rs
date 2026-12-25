//! The app as sync client: once connected to Flimmer on the PC (the hub, `sync.rs`), it trades watchlist,
//! likes, progress and history with it on its own. Rounds run at start, every 120 s, 5 s after a local
//! change and on `POST /api/sync/now`; never two at once. Failures stay quiet and only show in the status.
//! The key the hub handed out lives in the settings blob `sync_client` and never leaves this server.

use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use axum::{Extension, Json, Router, extract::State, http::StatusCode, routing::{get, post, put}};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use tokio::{
    sync::{Notify, watch},
    time::Instant,
};

use crate::{
    api::AppState,
    db::{Db, Table, now_ms},
    error::{ApiError, ApiResult},
    guard::{Who, clean_name, pc_only},
    live::{Live, Shared, lock},
    sync::{Changes, SYNC_LIMIT},
};

const KEY: &str = "sync_client";
/// Per request to the hub.
const TIMEOUT: Duration = Duration::from_secs(5);
const EVERY: Duration = Duration::from_secs(120);
/// Quiet time after a local change before a round starts.
const SETTLE: Duration = Duration::from_secs(1);
/// A stream of changes (the player saves progress while it runs) still syncs at least this often.
const SETTLE_MAX: Duration = Duration::from_secs(2);
/// While something plays, its progress alone goes out at most this often.
const PLAYBACK_EVERY: Duration = Duration::from_secs(2);
/// Longer than the PC holds a waiting call (25 s).
const HOLD: Duration = Duration::from_secs(35);
/// Waiting calls start at least this far apart, whatever the PC answers.
const HOLD_GAP: Duration = Duration::from_millis(700);
/// Pauses while the PC is gone or the app is in the background grow between these.
const PAUSE_MIN: Duration = Duration::from_secs(2);
const PAUSE_MAX: Duration = Duration::from_secs(60);
/// While somebody looks at the app and the PC has just gone (it restarts, the Wi-Fi drops), it is tried this often for
/// that long.
const PAUSE_OPEN: Duration = Duration::from_secs(3);
const OPEN_FOR: Duration = Duration::from_secs(300);
/// After this long the waiting call makes room for a round, which also compares the clocks again.
const CHECKED_FOR: Duration = Duration::from_secs(300);
/// The home network is searched for a PC that moved at most this often.
const SEARCH_EVERY: Duration = Duration::from_secs(60);
/// Clocks this close (ms) count as equal.
const CLOCK_SLACK: i64 = 2000;
/// Settings key: whether this device shares its settings.
const PREFS_ON: &str = "sync_prefs";
/// The PC does not know the waiting call (Flimmer 1.1.0) or does not let this device in; a round tells which.
const NO_WAIT: &str = "the PC has no waiting call";
/// Safety stop for `more` ping-pong within one round (2000 rows each way per request).
const MAX_REQUESTS: usize = 500;

/// Runtime side of the client; what it is connected to lives in the database.
pub struct Client {
    http: reqwest::Client,
    run: tokio::sync::Mutex<()>,
    running: AtomicBool,
    kick: Notify,
    pub(crate) live: Live,
    /// The last round reached the PC.
    up: watch::Sender<bool>,
    /// The waiting call stands.
    held: AtomicBool,
    /// Ends a pause or a stale waiting call at once.
    resume: Notify,
    /// The address that showed the right PC, and when. The key goes nowhere else.
    checked: Mutex<Option<(String, Instant)>>,
    searched: Mutex<Option<Instant>>,
    /// Tests never search the real network.
    #[cfg(test)]
    near: Mutex<Vec<String>>,
    /// How far this device\'s clock is behind.
    #[cfg(test)]
    skew: Mutex<i64>,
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
        Ok(Self { http, run: tokio::sync::Mutex::new(()), running: AtomicBool::new(false),
            kick: Notify::new(),
            live: Live::new(),
            up: watch::Sender::new(false),
            held: AtomicBool::new(false),
            resume: Notify::new(),
            checked: Mutex::new(None),
            searched: Mutex::new(None),
            #[cfg(test)]
            near: Mutex::default(),
            #[cfg(test)]
            skew: Mutex::new(0),
        })
    }
}

/// The stored link to the hub. No `Debug`: it holds the key.
#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct Link {
    /// How far the PC's clock is ahead of this device's, in ms; 0 when they are close.
    clock: i64,
    hub_url: String,
    token: String,
    hub_id: String,
    /// The PC has shown that it knows our key; from then on it has to every time.
    #[serde(default)]
    proves: bool,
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
    fn set_clock(&mut self, seen: Option<i64>) {
        let Some(ms) = seen else { return };
        let ms = if ms.abs() <= CLOCK_SLACK { 0 } else { ms };
        if (ms - self.clock).abs() > CLOCK_SLACK {
            self.clock = ms;
        }
    }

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
        tokio::join!(rounds(&st), follow(&st), spread(&st), st.sync_client.live.sweep());
    })
}

impl Client {
    /// The UI came to the front, or someone asked for a sync: no more pausing.
    pub(crate) fn wake(&self) {
        self.kick.notify_one();
        self.resume.notify_one();
    }

    fn is_checked(&self, url: &str) -> bool {
        lock(&self.checked).as_ref().is_some_and(|(u, at)| u == url && at.elapsed() < CHECKED_FOR)
    }

    /// The PC did not answer as expected, or the link changed: check the address before the key goes out again.
    fn lost(&self) {
        *lock(&self.checked) = None;
        self.held.store(false, Ordering::SeqCst);
        self.set_up(false);
    }

    fn set_up(&self, up: bool) {
        self.up.send_if_modified(|u| std::mem::replace(u, up) != up);
    }
}

/// Whether this device shares its settings (a choice of this device, on unless switched off).
fn prefs_on(db: &Db) -> bool {
    db.blob_get(Table::Settings, PREFS_ON).ok().flatten().is_none_or(|v| v != "false")
}

/// `running` goes back to false even if the caller of `now` hangs up in the middle.
struct Running<'a>(&'a AtomicBool);

impl<'a> Running<'a> {
    fn start(flag: &'a AtomicBool) -> Self {
        flag.store(true, Ordering::SeqCst);
        Self(flag)
    }
}

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// Waits until local writes pause for [`SETTLE`], at most [`SETTLE_MAX`].
async fn settle(st: &AppState, last: Instant) {
    loop {
        let end = Instant::now() + SETTLE_MAX;
        while Instant::now() < end {
            tokio::select! {
                _ = tokio::time::sleep(SETTLE) => break,
                _ = st.sync_client.kick.notified() => return,
                _ = st.db.touched.notified() => {}
            }
        }
        let only_playback = st.db.count_since(load(&st.db).pushed_seq, prefs_on(&st.db)).is_ok_and(|(_, playback)| playback);
        if !only_playback || last.elapsed() >= PLAYBACK_EVERY {
            return;
        }
        tokio::select! {
            _ = tokio::time::sleep_until(last + PLAYBACK_EVERY) => return,
            _ = st.sync_client.kick.notified() => return,
            _ = st.db.touched.notified() => {}
        }
    }
}

/// One full exchange with the hub, if connected. Errors land in `last_error` only.
async fn round(st: &Arc<AppState>) -> Option<bool> {
    let c = &st.sync_client;
    let _one = c.run.lock().await;
    let mut link = load(&st.db);
    if !link.connected() {
        c.lost();
        return None;
    }
    let running = Running::start(&c.running);
    let res = match reach(st, &mut link).await {
        Ok(()) => exchange(st, &mut link).await,
        Err(e) => Err(e),
    };
    drop(running);
    let ok = res.is_ok();
    match res {
        Ok(()) => {
            link.last_ok = now_ms();
            link.last_error = None;
            // Extensions the synced list asks for are fetched in the background; failures retry next round.
            crate::extensions::reconcile_soon(st.clone());
            // the PC may have got its TMDB token only after pairing
            if !st.tmdb.has_token() && verify(c, &link).await.is_ok() {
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
    if ok {
        c.set_up(true);
    } else {
        c.lost();
    }
    Some(ok)
}

/// What an address says about itself without a key.
struct Seen {
    /// Missing on Flimmer 1.1.0.
    hub_id: Option<String>,
    /// How far its clock is ahead, if it answered fast enough to tell.
    clock: Option<i64>,
    proof: Option<String>,
}

async fn look(http: &reqwest::Client, base: &str, query: &str) -> Result<Seen, String> {
    let (sent, asked) = (Instant::now(), now_ms());
    let resp = http.get(format!("{base}/api/session{query}")).send().await.map_err(net_err)?;
    if !resp.status().is_success() {
        return Err(UNREACHABLE.to_owned());
    }
    let v: Value = resp.json().await.map_err(|_| UNREACHABLE.to_owned())?;
    if !is_flimmer_session(&v) {
        return Err(UNREACHABLE.to_owned());
    }
    let trip = i64::try_from(sent.elapsed().as_millis()).unwrap_or(i64::MAX);
    Ok(Seen {
        hub_id: v["hub_id"].as_str().map(str::to_owned),
        clock: v["now"].as_i64().filter(|_| trip < 1000).map(|now| now - asked - trip / 2),
        proof: v["proof"].as_str().map(str::to_owned),
    })
}

/// Whether our PC still answers at the stored address. Asked every time right before the key goes there: the address may
/// belong to another device by now.
async fn verify(c: &Client, link: &Link) -> Result<Seen, String> {
    let (query, proof) = crate::guard::ask_proof(&link.token, &link.hub_url);
    let seen = look(&c.http, &link.hub_url, &query).await?;
    #[cfg(test)]
    let seen = Seen { clock: seen.clock.map(|ms| ms + *lock(&c.skew)), ..seen };
    match &seen.hub_id {
        // 1.1.0 names no id; it stays welcome where it always was.
        None if !link.proves => Ok(seen),
        None => Err(UNREACHABLE.to_owned()),
        Some(id) if !link.hub_id.is_empty() && *id != link.hub_id => Err(UNREACHABLE.to_owned()),
        Some(_) if seen.proof.as_ref() == Some(&proof) => Ok(seen),
        Some(_) => Err(GONE.to_owned()),
    }
}

/// Makes sure our PC answers at the stored address before the key goes there. If something else or nothing does,
/// looks for the PC in the home network (a router may have given it a new address).
async fn reach(st: &AppState, link: &mut Link) -> Result<(), String> {
    let c = &st.sync_client;
    let error = match verify(c, link).await {
        Ok(seen) => {
            link.proves |= seen.hub_id.is_some();
            link.set_clock(seen.clock);
            *lock(&c.checked) = Some((link.hub_url.clone(), Instant::now()));
            return Ok(());
        }
        Err(e) if e == GONE => return Err(e),
        Err(e) => e,
    };
    let Some((url, seen)) = find(c, link).await else { return Err(error) };
    link.hub_url = url;
    link.proves = true;
    link.set_clock(seen.clock);
    save(&st.db, link).map_err(|_| "cannot save the sync state".to_owned())?;
    *lock(&c.checked) = Some((link.hub_url.clone(), Instant::now()));
    Ok(())
}

/// Searches the home network for the PC with our `hub_id`. Anybody can repeat that id, so an address counts only if it
/// also proves that it knows this device's key, without either side sending the key.
async fn find(c: &Client, link: &Link) -> Option<(String, Seen)> {
    if link.hub_id.is_empty() || c.live.asleep() {
        return None;
    }
    {
        let mut last = lock(&c.searched);
        if last.is_some_and(|t| t.elapsed() < SEARCH_EVERY) {
            return None;
        }
        *last = Some(Instant::now());
    }
    let found = scan(&search_client().ok()?, near(c, link)).await;
    for hit in found.iter().filter(|v| v["hub_id"] == link.hub_id) {
        let Some(url) = hit["url"].as_str() else { continue };
        let (query, proof) = crate::guard::ask_proof(&link.token, url);
        if let Ok(seen) = look(&c.http, url, &query).await
            && seen.hub_id.as_ref() == Some(&link.hub_id)
            && seen.proof.as_ref() == Some(&proof)
        {
            return Some((url.to_owned(), seen));
        }
    }
    None
}

/// Addresses the PC may have moved to, on the port it had.
#[cfg(not(test))]
fn near(_: &Client, link: &Link) -> Vec<String> {
    let port = url::Url::parse(&link.hub_url).ok().filter(|u| u.scheme() == "http").and_then(|u| u.port_or_known_default()).unwrap_or(HUB_PORTS[0]);
    own_lan_ip().map_or_else(Vec::new, |ip| neighbours(ip).into_iter().map(|a| format!("http://{a}:{port}")).collect())
}

#[cfg(test)]
fn near(c: &Client, _: &Link) -> Vec<String> {
    lock(&c.near).clone()
}

/// The PC's answer to the waiting call.
#[derive(Deserialize)]
struct Waited {
    hub: String,
    seq: i64,
    playing: u64,
    #[serde(default)]
    list: Vec<Shared>,
    #[serde(default)]
    device: Option<String>,
}

async fn hold(st: &AppState, link: &Link, playing: Option<u64>) -> Result<Waited, String> {
    verify(&st.sync_client, link).await?;
    let mut url = format!("{}/api/sync/wait?since={}", link.hub_url, link.hub_cursor);
    if let Some(v) = playing {
        url.push_str(&format!("&playing={v}"));
    }
    let resp = st.sync_client.http.get(url).bearer_auth(&link.token).timeout(HOLD).send().await.map_err(net_err)?;
    if matches!(resp.status().as_u16(), 401 | 403 | 404 | 405) {
        return Err(NO_WAIT.to_owned());
    }
    let a: Waited = answer(resp).await?;
    if a.hub != link.hub_id { Err(UNREACHABLE.to_owned()) } else { Ok(a) }
}

/// Keeps a waiting call open at the PC and fetches at once what it announces.
async fn follow(st: &Arc<AppState>) {
    let c = &st.sync_client;
    let mut up = c.up.subscribe();
    let mut playing = None;
    let (mut nap, mut retry) = (Duration::ZERO, Duration::ZERO);
    loop {
        if up.wait_for(|u| *u).await.is_err() {
            return;
        }
        let link = load(&st.db);
        if !link.connected() || !c.is_checked(&link.hub_url) {
            // The round checks the address, or takes `up` back.
            round(st).await;
            continue;
        }
        let began = Instant::now();
        let got = tokio::select! {
            a = hold(st, &link, playing) => a,
            _ = c.resume.notified() => {
                (nap, retry) = (Duration::ZERO, Duration::ZERO);
                continue;
            }
        };
        let pause = match got {
            Ok(a) => {
                c.held.store(true, Ordering::SeqCst);
                retry = Duration::ZERO;
                playing = Some(a.playing);
                c.live.set_label(a.device);
                c.live.set_hub(a.list);
                if a.seq > load(&st.db).hub_cursor {
                    round(st).await;
                }
                nap = if c.live.asleep() { (nap * 2).clamp(Duration::from_secs(5), PAUSE_MAX) } else { Duration::ZERO };
                nap.max(HOLD_GAP.saturating_sub(began.elapsed()))
            }
            Err(e) => {
                playing = None;
                c.live.set_hub(Vec::new());
                c.lost();
                let ok = round(st).await == Some(true);
                retry = (retry * 2).clamp(Duration::from_secs(1), PAUSE_MAX);
                // Without a waiting call the rounds have to do.
                if ok && e == NO_WAIT { EVERY } else { retry }
            }
        };
        if nap > Duration::ZERO {
            c.held.store(false, Ordering::SeqCst);
        }
        tokio::select! {
            _ = tokio::time::sleep(pause) => {}
            _ = c.resume.notified() => (nap, retry) = (Duration::ZERO, Duration::ZERO),
        }
    }
}

/// Tells the PC what plays on this device.
async fn spread(st: &Arc<AppState>) {
    let c = &st.sync_client;
    let mut up = c.up.subscribe();
    let mut told = false;
    loop {
        tokio::select! {
            _ = c.live.own_changed.notified() => {}
            r = up.changed() => if r.is_err() { return },
        }
        let own = c.live.own();
        if !*up.borrow_and_update() || (own.is_none() && !told) {
            continue;
        }
        if !c.is_checked(&load(&st.db).hub_url) && round(st).await != Some(true) {
            continue;
        }
        let link = load(&st.db);
        if verify(c, &link).await.is_err() {
            c.lost();
            continue;
        }
        let url = format!("{}/api/now-playing", link.hub_url);
        let req = match &own {
            Some(item) => c.http.put(url).json(item),
            None => c.http.delete(url),
        };
        let sent = req.bearer_auth(&link.token).send().await.is_ok_and(|r| r.status().is_success());
        told = sent && own.is_some();
    }
}

/// Syncs after local changes, when asked, and every `EVERY` as a safety net; while the PC is gone, less and less often.
async fn rounds(st: &Arc<AppState>) {
    let c = &st.sync_client;
    let mut up = c.up.subscribe();
    let mut pause = PAUSE_MIN;
    let mut reached = Instant::now();
    loop {
        let done = round(st).await;
        if done.is_none() {
            // Not paired: nothing to do until `connect` wakes this up.
            c.kick.notified().await;
            continue;
        }
        if done == Some(false) {
            if c.live.watched() && reached.elapsed() < OPEN_FOR {
                pause = pause.min(PAUSE_OPEN);
            }
            tokio::select! {
                _ = tokio::time::sleep(pause) => pause = (pause * 2).min(PAUSE_MAX),
                _ = c.kick.notified() => pause = PAUSE_MIN,
                _ = async { drop(up.wait_for(|u| *u).await) } => pause = PAUSE_MIN,
            }
            continue;
        }
        pause = PAUSE_MIN;
        let last = Instant::now();
        reached = last;
        tokio::select! {
            _ = tokio::time::sleep(EVERY) => {}
            // The waiting call broke off: look for the PC now, not at the next turn.
            _ = async { drop(up.wait_for(|u| !*u).await) } => reached = Instant::now(),
            _ = c.kick.notified() => {}
            _ = st.db.touched.notified() => settle(st, last).await,
        }
    }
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
    let with_prefs = prefs_on(&st.db);
    for n in 0..MAX_REQUESTS {
        // `reach` has just looked before the first one.
        if n > 0 {
            verify(&st.sync_client, link).await?;
        }
        let mut out = st.db.changes_since(link.pushed_seq, SYNC_LIMIT).map_err(|_| "cannot read the local changes".to_owned())?;
        if !with_prefs {
            out.prefs.clear();
        }
        // The PC keeps its own clock; this device's may be wrong.
        out.shift(link.clock);
        let body = json!({ "install_id": install, "since": link.hub_cursor, "changes": out });
        let resp = st.sync_client.http.post(format!("{}/api/sync", link.hub_url)).bearer_auth(&link.token).json(&body).send().await.map_err(net_err)?;
        let mut a: Answer = answer(resp).await?;
        if link.hub_id.is_empty() {
            link.hub_id = a.hub;
        } else if a.hub != link.hub_id {
            return Err(UNREACHABLE.to_owned());
        }
        a.changes.shift(-link.clock);
        let got = st.db.apply_from(&a.changes, with_prefs).map_err(|_| "cannot store the PC's changes".to_owned())?;
        // What just came from the PC does not go back there, unless something was written here meanwhile.
        link.pushed_seq = if !out.more && got.before <= out.max_seq { got.after.max(out.max_seq) } else { out.max_seq };
        if got.taken > 0 {
            st.sync_client.live.changed(got.areas, Some(link.hub_name.clone()).filter(|n| !n.is_empty()));
        }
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
        .route("/api/sync/prefs", put(share_prefs))
        .route("/api/sync/status", get(status))
        .route("/api/sync/now", post(now))
        .route("/api/sync/connect", post(connect).delete(disconnect))
        .route("/api/sync/discover", get(discover))
        .with_state(state)
}

fn status_of(st: &AppState) -> Value {
    let l = load(&st.db);
    let some = |s: String| (!s.is_empty()).then_some(s);
    let shares = prefs_on(&st.db);
    let live = l.connected() && st.sync_client.held.load(Ordering::SeqCst);
    let pending = if l.connected() { st.db.count_since(l.pushed_seq, shares).map_or(0, |(n, _)| n) } else { 0 };
    json!({
        "connected": l.connected(),
        "hub_name": some(l.hub_name),
        "hub_url": some(l.hub_url),
        "last_ok": (l.last_ok > 0).then_some(l.last_ok),
        "last_error_code": l.last_error.as_deref().map(error_code),
        "last_error": l.last_error,
        "running": st.sync_client.running.load(Ordering::SeqCst),
        "revoked": l.revoked,
        "hub_id": Some(&l.hub_id).filter(|id| !id.is_empty()),
        // The waiting call stands: changes on the PC arrive at once.
        "live": live,
        "pending": pending,
        "sync_prefs": shares,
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
    st.sync_client.resume.notify_one();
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
        c.lost();
    }
    if !st.tmdb.has_token() {
        take_tmdb(&st, &url, &key).await;
    }
    c.wake();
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
#[derive(Deserialize)]
struct SharePrefs {
    on: bool,
}

/// Switches this device's part in the shared settings.
async fn share_prefs(State(st): State<Arc<AppState>>, Extension(who): Extension<Who>, Json(body): Json<SharePrefs>) -> ApiResult<Json<Value>> {
    pc_only(&who)?;
    {
        let _one = st.sync_client.run.lock().await;
        let was = prefs_on(&st.db);
        st.db.blob_put(Table::Settings, PREFS_ON, if body.on { "true" } else { "false" })?;
        let mut link = load(&st.db);
        if body.on && !was && link.connected() {
            // Both sides skipped settings so far: go through everything once more.
            (link.hub_cursor, link.pushed_seq) = (0, 0);
            save(&st.db, &link)?;
        }
    }
    st.sync_client.wake();
    Ok(Json(status_of(&st)))
}

async fn disconnect(State(st): State<Arc<AppState>>, Extension(who): Extension<Who>) -> ApiResult<StatusCode> {
    pc_only(&who)?;
    let _one = st.sync_client.run.lock().await;
    let link = load(&st.db);
    if link.connected() && verify(&st.sync_client, &link).await.is_ok() {
        hub_logout(&st.sync_client.http, &link.hub_url, &link.token).await;
    }
    st.db.blob_delete(Table::Settings, KEY)?;
    st.sync_client.lost();
    st.sync_client.live.set_hub(Vec::new());
    st.sync_client.live.set_label(None);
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
/// Taken by another program it moves on by one; 43390 is a second copy beside the installed one.
const HUB_PORTS: [u16; 3] = [43300, 43301, 43390];
/// Per address: the PCs answer within a few ms in a home network.
const PROBE_TIMEOUT: Duration = Duration::from_millis(600);
/// Hard stop for the whole search.
const DISCOVER_MAX: Duration = Duration::from_millis(3500);

fn hub_ports() -> Vec<u16> {
    let own = std::env::var("FLIMMER_SYNC_PORT").ok().and_then(|p| p.trim().parse().ok()).filter(|p| *p > 0);
    own.map_or_else(|| HUB_PORTS.to_vec(), |p| vec![p])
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
    is_flimmer_session(&v).then(|| json!({ "url": base, "name": Value::Null, "hub_id": v["hub_id"] }))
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

fn search_client() -> ApiResult<reqwest::Client> {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(PROBE_TIMEOUT)
        .timeout(PROBE_TIMEOUT * 2)
        .build()
        .map_err(|e| ApiError::internal(format!("cannot build the search client: {e}")))
}

/// `GET /api/sync/discover`: Flimmer PCs in this device's /24 on the hub port → `[{ url, name }]`
/// (`name` may be `null`). Takes under 4 s; an empty list when there is no home network.
async fn discover(Extension(who): Extension<Who>) -> ApiResult<Json<Value>> {
    pc_only(&who)?;
    let Some(ip) = own_lan_ip() else { return Ok(Json(json!([]))) };
    let http = search_client()?;
    let bases = hub_ports().into_iter().flat_map(|port| neighbours(ip).into_iter().map(move |a| format!("http://{a}:{port}"))).collect();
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

    fn test_http() -> reqwest::Client {
        reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap()
    }

    fn film(id: u64) -> Item {
        Item { id, kind: MediaType::Movie, title: format!("Film {id}"), year: None, poster: None, backdrop: None, rating: None, overview: String::new() }
    }

    fn has(r: &Running, id: u64) -> bool {
        r.st.db.cards_dated(Cards::Watchlist).unwrap().iter().any(|(i, _)| i.id == id)
    }

    fn held(r: &Running) -> bool {
        r.st.sync_client.held.load(Ordering::SeqCst)
    }

    async fn until(what: &str, max: u64, ok: impl Fn() -> bool) {
        let end = Instant::now() + Duration::from_secs(max);
        while !ok() {
            assert!(Instant::now() < end, "not in time: {what}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// What plays, as `r`'s UI sees it, once it has `n` entries.
    async fn playing(http: &reqwest::Client, r: &Running, n: usize) -> Vec<Value> {
        let end = Instant::now() + Duration::from_secs(3);
        loop {
            let v: Vec<Value> = call(http, r, reqwest::Method::GET, "/api/now-playing", None).await.json().await.unwrap();
            if v.len() == n {
                return v;
            }
            assert!(Instant::now() < end, "playing: {v:?}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// Nobody presses anything: changes go PC to phone, phone to PC and phone to tablet within 3 seconds, and the open
    /// UI hears of them. Shared settings come along unless the device opted out, "playing now" too.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn changes_travel_by_themselves() {
        let http = test_http();
        let homes = [home("live-hub"), home("live-phone"), home("live-tablet")];
        let mut hub = start(&homes[0], free_port(), &http).await;
        let mut phone = start(&homes[1], free_port(), &http).await;
        let mut tablet = start(&homes[2], free_port(), &http).await;
        pair_with(&http, &phone, &hub, "Phone").await;
        pair_with(&http, &tablet, &hub, "Tablet").await;
        until("waiting calls", 5, || held(&phone) && held(&tablet)).await;

        let mut ui = call(&http, &hub, reqwest::Method::GET, "/api/events", None).await;
        assert_eq!(ui.headers()[header::CONTENT_TYPE], "text/event-stream");
        assert_eq!(ui.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(http.get(format!("{}/api/events", hub.base)).send().await.unwrap().status(), 401);

        hub.st.db.card_put(Cards::Watchlist, &film(1)).unwrap();
        until("PC to phone", 3, || has(&phone, 1)).await;
        phone.st.db.card_put(Cards::Watchlist, &film(2)).unwrap();
        until("phone to PC and tablet", 3, || has(&hub, 2) && has(&tablet, 2)).await;
        let mut heard = String::new();
        while !heard.contains("event: changed") || !heard.ends_with("\n\n") {
            let part = tokio::time::timeout(Duration::from_secs(3), ui.chunk()).await.expect("no event").unwrap().unwrap();
            heard.push_str(std::str::from_utf8(&part).unwrap());
        }
        assert!(heard.contains(r#"{"areas":["watchlist"],"from":"Phone"}"#), "{heard}");

        // Settings: the shared one travels, the volume stays.
        let pref = |r: &Running, key: &str| {
            let text = r.st.db.blob_get(Table::Settings, crate::setup::PREFS_KEY).unwrap().unwrap_or_default();
            serde_json::from_str::<Value>(&text).unwrap_or_default()[key].clone()
        };
        let set = |body: Value| call(&http, &hub, reqwest::Method::PUT, "/api/prefs", Some(body));
        assert_eq!(set(json!({ "autoNextSeconds": 12, "volume": 0.3 })).await.status(), 204);
        until("setting on the phone", 3, || pref(&phone, "autoNextSeconds") == 12).await;
        assert!(pref(&phone, "volume").is_null());
        let s: Value = call(&http, &phone, reqwest::Method::PUT, "/api/sync/prefs", Some(json!({ "on": false }))).await.json().await.unwrap();
        assert_eq!(s["sync_prefs"], false);
        set(json!({ "autoNextSeconds": 15 })).await;
        until("setting on the tablet", 3, || pref(&tablet, "autoNextSeconds") == 15).await;
        hub.st.db.card_put(Cards::Watchlist, &film(3)).unwrap();
        until("the phone goes on with the rest", 3, || has(&phone, 3)).await;
        assert_eq!(pref(&phone, "autoNextSeconds"), 12);
        call(&http, &phone, reqwest::Method::PUT, "/api/sync/prefs", Some(json!({ "on": true }))).await;
        until("the phone takes the settings again", 3, || pref(&phone, "autoNextSeconds") == 15).await;

        // Playing now.
        let report = json!({ "type": "tv", "id": 7, "season": 1, "episode": 2, "title": "A show", "poster": "/p.jpg", "position": 60.0, "duration": 1800.0, "paused": false });
        let sent = http
            .put(format!("{}/api/now-playing", phone.base))
            .header(header::COOKIE, &phone.cookie)
            .header(header::USER_AGENT, "Mozilla/5.0 (Linux; Android 15) Mobile")
            .json(&report)
            .send()
            .await
            .unwrap();
        assert_eq!(sent.status(), 204);
        for r in [&hub, &tablet] {
            let v = &playing(&http, r, 1).await[0];
            assert_eq!((&v["device"], &v["kind"], &v["self"], &v["episode"]), (&json!("Phone"), &json!("phone"), &json!(false), &json!(2)));
        }
        assert_eq!(playing(&http, &phone, 1).await[0]["self"], true);
        call(&http, &phone, reqwest::Method::DELETE, "/api/now-playing", None).await;
        playing(&http, &tablet, 0).await;

        until("nothing left to send", 5, || status_of(&phone.st)["pending"] == 0).await;
        let s = status_of(&phone.st);
        assert_eq!((&s["live"], &s["hub_id"]), (&json!(true), &json!(hub.st.db.install_id().unwrap())));

        // Open streams and waiting calls do not keep a server from stopping.
        let began = Instant::now();
        for r in [&mut hub, &mut phone, &mut tablet] {
            stop(r).await;
        }
        assert!(began.elapsed() < Duration::from_secs(8), "{:?}", began.elapsed());
    }

    /// Says it is the Flimmer `id` and notes every request that brings a key.
    async fn impostor(port: u16, id: String) -> (String, Arc<Mutex<Vec<String>>>, tokio::task::JoinHandle<()>) {
        let keys = Arc::new(Mutex::new(Vec::new()));
        let seen = keys.clone();
        let app = Router::new().fallback(move |method: axum::http::Method, uri: axum::http::Uri, headers: axum::http::HeaderMap| {
            if headers.contains_key(header::AUTHORIZATION) || headers.contains_key(header::COOKIE) {
                lock(&seen).push(format!("{method} {}", uri.path()));
            }
            let v = json!({ "role": "none", "via": "lan", "device": null, "hub_id": id, "now": now_ms(), "proof": "0" });
            async move { Json(v) }
        });
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        (base, keys, tokio::spawn(async move { axum::serve(listener, app).await.unwrap() }))
    }

    /// Sits in between and passes every question about the session on to the real PC.
    async fn relay(to: String) -> (String, tokio::task::JoinHandle<()>) {
        let http = test_http();
        let app = Router::new().fallback(move |uri: axum::http::Uri| {
            let ask = http.get(format!("{to}{uri}"));
            async move { Json(ask.send().await.unwrap().json::<Value>().await.unwrap()) }
        });
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        (base, tokio::spawn(async move { axum::serve(listener, app).await.unwrap() }))
    }

    /// A device that passes the PC's own proof on is not the PC: the proof only fits the address it was asked at.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_passed_on_proof_does_not_count() {
        let http = test_http();
        let homes = [home("relay-hub"), home("relay-phone")];
        let hub = start(&homes[0], free_port(), &http).await;
        let phone = start(&homes[1], free_port(), &http).await;
        pair_with(&http, &phone, &hub, "Phone").await;
        let c = &phone.st.sync_client;
        let mut link = load(&phone.st.db);
        assert!(verify(c, &link).await.is_ok());
        let (between, task) = relay(link.hub_url.clone()).await;
        // The relay does get a proof out of the PC, only not one for its own address.
        let (query, _) = crate::guard::ask_proof(&link.token, &between);
        assert!(look(&c.http, &between, &query).await.unwrap().proof.is_some());
        link.hub_url = between.clone();
        assert_eq!(verify(c, &link).await.err().as_deref(), Some(GONE));
        *lock(&c.near) = vec![between];
        *lock(&c.searched) = None;
        assert!(find(c, &link).await.is_none());
        task.abort();
    }

    /// The PC comes back under another address: the phone finds it by its id and catches up without pairing again.
    /// Whoever sits at the old address or only repeats the id never sees the key.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_moved_pc_is_found_and_an_impostor_gets_nothing() {
        let http = test_http();
        let homes = [home("moved-hub"), home("moved-phone")];
        let port = free_port();
        let mut hub = start(&homes[0], port, &http).await;
        let phone = start(&homes[1], free_port(), &http).await;
        pair_with(&http, &phone, &hub, "Phone").await;
        until("waiting call", 5, || held(&phone)).await;
        let id = hub.st.db.install_id().unwrap();
        stop(&mut hub).await;
        // A call right after the check, in the same few milliseconds, cannot be told apart; the phone knows by now.
        until("the phone misses the PC", 5, || !held(&phone)).await;
        phone.st.db.card_put(Cards::Watchlist, &film(9)).unwrap();

        let (_, at_old, task_a) = impostor(port, "someone-else".to_owned()).await;
        let (fake, with_id, task_b) = impostor(0, id.clone()).await;
        let c = &phone.st.sync_client;
        *lock(&c.near) = vec![fake.clone()];
        *lock(&c.searched) = None;
        let s = sync_now(&http, &phone).await;
        assert_eq!((&s["connected"], &s["last_error_code"], &s["live"]), (&json!(true), &json!("unreachable"), &json!(false)));
        assert_eq!(s["pending"], 1);
        // Not even at the known address does the id alone count.
        let mut there = load(&phone.st.db);
        there.hub_url = fake.clone();
        assert_eq!(verify(c, &there).await.err().as_deref(), Some(GONE));

        let hub = start(&homes[0], free_port(), &http).await;
        *lock(&c.near) = vec![fake, hub.base.clone()];
        *lock(&c.searched) = None;
        c.wake();
        until("the phone finds the PC", 5, || has(&hub, 9) && held(&phone)).await;
        assert_eq!(load(&phone.st.db).hub_url, hub.base);
        hub.st.db.card_put(Cards::Watchlist, &film(10)).unwrap();
        until("PC to phone", 3, || has(&phone, 10)).await;
        assert_eq!((lock(&at_old).clone(), lock(&with_id).clone()), (vec![], vec![]), "requests that brought the key");
        task_a.abort();
        task_b.abort();
    }

    /// A phone whose clock is an hour behind: times are moved to the PC's clock and back.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_wrong_clock_is_evened_out() {
        let mut link = Link::default();
        link.set_clock(Some(1500));
        assert_eq!(link.clock, 0);
        link.set_clock(Some(90_000));
        link.set_clock(Some(91_000));
        assert_eq!(link.clock, 90_000);
        link.set_clock(None);
        assert_eq!(link.clock, 90_000);
        link.set_clock(Some(-200));
        assert_eq!(link.clock, 0);

        let http = test_http();
        let homes = [home("clock-hub"), home("clock-phone")];
        let hub = start(&homes[0], free_port(), &http).await;
        let phone = start(&homes[1], free_port(), &http).await;
        pair_with(&http, &phone, &hub, "Phone").await;
        until("waiting call", 5, || held(&phone)).await;
        const HOUR: i64 = 3_600_000;
        *lock(&phone.st.sync_client.skew) = HOUR;
        let at = |r: &Running, id: i64| r.st.db.changes_since(0, 100).unwrap().watchlist.iter().find(|c| c.id == id).unwrap().updated_at;
        phone.st.db.card_put(Cards::Watchlist, &film(1)).unwrap();
        hub.st.db.card_put(Cards::Watchlist, &film(2)).unwrap();
        until("both", 3, || has(&hub, 1) && has(&phone, 2)).await;
        let before = at(&phone, 1);
        for ahead in [at(&hub, 1) - before, at(&hub, 2) - at(&phone, 2)] {
            assert!((ahead - HOUR).abs() < 1000, "{ahead}");
        }
        sync_now(&http, &phone).await;
        assert_eq!(at(&phone, 1), before);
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
        assert_eq!(found, vec![json!({ "url": pc.base, "name": null, "hub_id": pc.st.db.install_id().unwrap() })]);
        pc.stop.cancel();
        let _ = std::fs::remove_dir_all(&dir);
    }
}

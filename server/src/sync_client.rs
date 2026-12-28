//! The app as sync client: once connected to Flimmer on the PC (the hub, `sync.rs`), it trades watchlist,
//! likes, progress and history with it on its own. Rounds run at start, every 120 s, 5 s after a local
//! change and on `POST /api/sync/now`; never two at once. Failures stay quiet and only show in the status.
//! The key the hub handed out lives in the settings blob `sync_client` and never leaves this server.

use std::{
    collections::HashSet,
    net::Ipv4Addr,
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
use tokio_util::sync::CancellationToken;

use crate::{
    api::AppState,
    db::{Db, Table, now_ms},
    error::{ApiError, ApiResult},
    guard::{Who, clean_name, pc_only},
    live::{Live, Shared, lock},
    hentai_lists,
    sync::{Applied, Changes, SYNC_LIMIT},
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
/// The home network is searched for a PC that moved at most this often, more often while the UI is open. In a new
/// network it is searched at once; whether this is one is looked up every `MOVED_EVERY` while the PC is gone.
const SEARCH_EVERY: Duration = Duration::from_secs(60);
const SEARCH_OPEN: Duration = Duration::from_secs(15);
const MOVED_EVERY: Duration = Duration::from_secs(5);
/// Addresses of the PC that are remembered.
const MAX_URLS: usize = 8;
/// Longer than the PC holds the question whether it lets this device in (20 s).
const ASK_HOLD: Duration = Duration::from_secs(25);
/// Such questions start at least this far apart.
const ASK_GAP: Duration = Duration::from_secs(1);
/// An allowed device can still fetch its key this long after the request ran out.
const ASK_LATE: Duration = Duration::from_secs(30);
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
    pub(crate) run: tokio::sync::Mutex<()>,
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
    /// When the home network was last searched, and which one.
    searched: Mutex<Option<(Instant, Vec<Net>)>>,
    /// When the PC last named its addresses.
    pinged: Mutex<Option<Instant>>,
    asked: Mutex<Option<Asked>>,
    /// One `ask` or its end at a time.
    asking: tokio::sync::Mutex<()>,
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
            pinged: Mutex::new(None),
            asked: Mutex::new(None),
            asking: tokio::sync::Mutex::new(()),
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
    /// Every address the PC named, the latest first: tried when `hub_url` is silent.
    urls: Vec<String>,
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
    /// The same two for the Hentais lists; no cursor while the PC does not take part in them.
    hentai_cursor: Option<i64>,
    hentai_pushed: i64,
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
        *lock(&self.pinged) = None;
        self.held.store(false, Ordering::SeqCst);
        self.set_up(false);
    }

    /// Ends this device's request, here and at the PC.
    fn drop_ask(&self) {
        if let Some(a) = lock(&self.asked).take() {
            a.stop.cancel();
        }
    }

    fn set_up(&self, up: bool) {
        self.up.send_if_modified(|u| std::mem::replace(u, up) != up);
    }
}

/// Whether this device shares its settings (a choice of this device, on unless switched off).
fn prefs_on(db: &Db) -> bool {
    db.blob_get(Table::Settings, PREFS_ON).ok().flatten().is_none_or(|v| v != "false")
}

/// Own changes to the Hentais lists that the PC would take but does not have yet.
fn hentai_pending(db: &Db, link: &Link) -> i64 {
    if link.hentai_cursor.is_some() && hentai_lists::on(db) { hentai_lists::count_since(db, link.hentai_pushed).unwrap_or(0) } else { 0 }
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
        let link = load(&st.db);
        let only_playback =
            hentai_pending(&st.db, &link) == 0 && st.db.count_since(link.pushed_seq, prefs_on(&st.db)).is_ok_and(|(_, playback)| playback);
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
            let due = lock(&c.pinged).is_none_or(|t| t.elapsed() >= CHECKED_FOR);
            if due
                && verify(c, &link).await.is_ok()
                && let Ok(a) = ping(c, &link.hub_url, &link.token).await
            {
                link.urls = known_urls(&a["urls"], &link.urls);
                *lock(&c.pinged) = Some(Instant::now());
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
/// looks for the PC at its other addresses and in the home network (a router may have given it a new address).
async fn reach(st: &AppState, link: &mut Link) -> Result<(), String> {
    let c = &st.sync_client;
    let error = match verify(c, link).await {
        Ok(seen) => {
            link.proves |= seen.hub_id.is_some();
            link.set_clock(seen.clock);
            *lock(&c.checked) = Some((link.hub_url.clone(), Instant::now()));
            *lock(&c.searched) = None;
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

/// Looks for the PC with our `hub_id`, first where it once was, then in the whole home network.
async fn find(c: &Client, link: &Link) -> Option<(String, Seen)> {
    if link.hub_id.is_empty() {
        return None;
    }
    let search = async |bases: Vec<String>, wait: Duration| {
        let http = search_client(wait).ok()?;
        let ask = |url| prove(http.clone(), url, link.hub_id.clone(), link.token.clone());
        scan(bases, Duration::ZERO, ask).await.into_iter().next()
    };
    let known = link.urls.iter().filter(|u| **u != link.hub_url).cloned().collect();
    if let Some(hit) = search(known, PROBE_TIMEOUT * 3).await {
        return Some(hit);
    }
    let nets = home_nets();
    {
        let mut last = lock(&c.searched);
        if !search_due(last.as_ref(), &nets, c.live.watched()) {
            return None;
        }
        *last = Some((Instant::now(), nets.clone()));
    }
    search(near(c, link, &nets), PROBE_TIMEOUT).await
}

/// Whether the PC `id` answers at `url`. Anybody can repeat that id, so an address counts only if it also proves that
/// it knows this device's key, without either side sending the key.
async fn prove(http: reqwest::Client, url: String, id: String, key: String) -> Option<(String, Seen)> {
    let same = |seen: &Seen| seen.hub_id.as_ref() == Some(&id);
    look(&http, &url, "").await.ok().filter(same)?;
    let (query, proof) = crate::guard::ask_proof(&key, &url);
    let seen = look(&http, &url, &query).await.ok().filter(same)?;
    (seen.proof.as_ref() == Some(&proof)).then_some((url, seen))
}

fn search_due(last: Option<&(Instant, Vec<Net>)>, nets: &[Net], open: bool) -> bool {
    last.is_none_or(|(at, was)| was != nets || at.elapsed() >= if open { SEARCH_OPEN } else { SEARCH_EVERY })
}

/// Returns once this device is in another network than the one searched last.
async fn moved(c: &Client) {
    loop {
        tokio::time::sleep(MOVED_EVERY).await;
        let nets = home_nets();
        if lock(&c.searched).as_ref().is_some_and(|(_, was)| *was != nets) {
            return;
        }
    }
}

/// Addresses the PC may have moved to, on the port it had and the usual ones.
#[cfg(not(test))]
fn near(_: &Client, link: &Link, nets: &[Net]) -> Vec<String> {
    let had = url::Url::parse(&link.hub_url).ok().filter(|u| u.scheme() == "http").and_then(|u| u.port_or_known_default());
    let mut ports: Vec<u16> = had.into_iter().collect();
    ports.extend(hub_ports().into_iter().filter(|p| Some(*p) != had));
    bases(nets, &ports)
}

#[cfg(test)]
fn near(c: &Client, _: &Link, _: &[Net]) -> Vec<String> {
    lock(&c.near).clone()
}

/// The addresses to remember: those the PC names now, then older ones. Only plain ones in a home network count.
fn known_urls(named: &Value, old: &[String]) -> Vec<String> {
    let named = named.as_array().into_iter().flatten().filter_map(Value::as_str);
    let mut out: Vec<String> = Vec::new();
    for text in named.chain(old.iter().map(String::as_str)) {
        let Ok(url) = url::Url::parse(text) else { continue };
        let (Some(url::Host::Ipv4(ip)), Some(port)) = (url.host(), url.port_or_known_default()) else { continue };
        let base = format!("http://{ip}:{port}");
        if url.scheme() == "http" && ip.is_private() && !out.contains(&base) && out.len() < MAX_URLS {
            out.push(base);
        }
    }
    out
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
    /// The newest change of the Hentais lists, if the PC takes part.
    #[serde(default)]
    hentai: Option<i64>,
}

async fn hold(st: &AppState, link: &Link, playing: Option<u64>) -> Result<Waited, String> {
    verify(&st.sync_client, link).await?;
    let mut url = format!("{}/api/sync/wait?since={}", link.hub_url, link.hub_cursor);
    if let Some(v) = playing {
        url.push_str(&format!("&playing={v}"));
    }
    if hentai_lists::on(&st.db) {
        url.push_str(&format!("&hentai={}", link.hentai_cursor.unwrap_or(-1)));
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
                let link = load(&st.db);
                if a.seq > link.hub_cursor || a.hentai.is_some_and(|newest| newest > link.hentai_cursor.unwrap_or(-1)) {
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
            if c.live.watched() {
                pause = pause.min(if reached.elapsed() < OPEN_FOR { PAUSE_OPEN } else { SEARCH_OPEN });
            }
            tokio::select! {
                _ = tokio::time::sleep(pause) => pause = (pause * 2).min(PAUSE_MAX),
                _ = c.kick.notified() => pause = PAUSE_MIN,
                _ = moved(c) => pause = PAUSE_MIN,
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
    /// Missing on older versions and while the area is off there.
    #[serde(default)]
    hentai: Option<hentai_lists::Rows>,
}

/// What just came from the PC does not go back there, unless something was written here meanwhile.
fn pushed(more: bool, sent: i64, got: &Applied) -> i64 {
    if !more && got.before <= sent { got.after.max(sent) } else { sent }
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
        let mut body = json!({ "install_id": install, "since": link.hub_cursor, "changes": out });
        let own = if !hentai_lists::on(&st.db) {
            None
        } else if link.hentai_cursor.is_some() {
            Some(hentai_lists::changes_since(&st.db, link.hentai_pushed, hentai_lists::LIMIT).map_err(|_| "cannot read the local changes".to_owned())?)
        } else {
            // The PC has to show first that it takes part; until then it gets no titles.
            Some(hentai_lists::Rows { max_seq: link.hentai_pushed, more: true, ..Default::default() })
        };
        if let Some(own) = &own {
            let mut rows = own.clone();
            rows.shift(link.clock);
            body["hentai"] = json!({ "since": link.hentai_cursor.unwrap_or(0), "changes": rows });
        }
        let resp = st.sync_client.http.post(format!("{}/api/sync", link.hub_url)).bearer_auth(&link.token).json(&body).send().await.map_err(net_err)?;
        let mut a: Answer = answer(resp).await?;
        if link.hub_id.is_empty() {
            link.hub_id = a.hub;
        } else if a.hub != link.hub_id {
            return Err(UNREACHABLE.to_owned());
        }
        a.changes.shift(-link.clock);
        let got = st.db.apply_from(&a.changes, with_prefs).map_err(|_| "cannot store the PC's changes".to_owned())?;
        link.pushed_seq = pushed(out.more, out.max_seq, &got);
        let from = Some(link.hub_name.clone()).filter(|n| !n.is_empty());
        if got.taken > 0 {
            st.sync_client.live.changed(got.areas, from.clone());
        }
        link.hub_cursor = a.cursor;
        let mut more = out.more || a.more;
        if let Some(own) = own {
            link.hentai_cursor = match a.hentai {
                Some(mut rows) => {
                    rows.shift(-link.clock);
                    let got = hentai_lists::apply(&st.db, &rows).map_err(|_| "cannot store the PC's changes".to_owned())?;
                    link.hentai_pushed = pushed(own.more, own.max_seq, &got);
                    if got.taken > 0 {
                        st.sync_client.live.changed(got.areas, from);
                    }
                    more |= own.more || rows.more;
                    Some(rows.max_seq)
                }
                None => None,
            };
        }
        save(&st.db, link).map_err(|_| "cannot save the sync state".to_owned())?;
        if !more {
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
        .route("/api/sync/hentais", put(hentai_lists::share))
        .route("/api/sync/status", get(status))
        .route("/api/sync/now", post(now))
        .route("/api/sync/connect", post(connect).delete(disconnect))
        .route("/api/sync/ask", post(ask).get(ask_state).delete(ask_cancel))
        .route("/api/sync/discover", get(discover))
        .with_state(state)
}

fn status_of(st: &AppState) -> Value {
    let l = load(&st.db);
    let some = |s: String| (!s.is_empty()).then_some(s);
    let shares = prefs_on(&st.db);
    let live = l.connected() && st.sync_client.held.load(Ordering::SeqCst);
    let pending = if l.connected() { st.db.count_since(l.pushed_seq, shares).map_or(0, |(n, _)| n) + hentai_pending(&st.db, &l) } else { 0 };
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

/// The same for a request without a PIN.
fn ask_error(status: u16, code: &str, retry_after: Option<u64>) -> ApiError {
    let text = match (code, retry_after) {
        ("busy", _) => return ApiError::coded(StatusCode::TOO_MANY_REQUESTS, "busy", "too many devices are asking this PC right now"),
        ("locked", Some(s)) => format!("the PC refused this device; try again in {}", wait_text(s)),
        ("locked", None) => "the PC refused this device; wait a moment".to_owned(),
        // Before 1.5 the PC does not know these requests.
        ("pairing_required" | "not_found", _) => return ApiError::coded(StatusCode::BAD_GATEWAY, "hub_too_old", "Flimmer on the PC only connects with a PIN; update it"),
        _ => return pair_error(status, code, retry_after),
    };
    ApiError::coded(StatusCode::TOO_MANY_REQUESTS, "locked", text)
}

/// Status, body and `retry_after` (from the body or the header) of the PC's answer to a pairing.
async fn pair_answer(resp: reqwest::Response) -> (u16, Value, Option<u64>) {
    let code = resp.status().as_u16();
    let header_wait = resp.headers().get(reqwest::header::RETRY_AFTER).and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse::<u64>().ok());
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    let wait = body["retry_after"].as_u64().or(header_wait);
    (code, body, wait)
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
    let (code, body, wait) = pair_answer(resp).await;
    if !(200..300).contains(&code) {
        return Err(pair_error(code, body["code"].as_str().unwrap_or_default(), wait));
    }
    let key = body["token"].as_str().filter(|t| !t.is_empty()).ok_or_else(|| ApiError::coded(StatusCode::BAD_GATEWAY, "hub_too_old", "Flimmer on the PC is too old to sync; update it"))?;
    finish(&st, &url, key).await.map_err(|(status, code, message)| ApiError::coded(status, code, message))?;
    c.drop_ask();
    Ok(Json(status_of(&st)))
}

async fn ping(c: &Client, url: &str, key: &str) -> Result<Value, String> {
    answer(c.http.get(format!("{url}/api/sync/ping")).bearer_auth(key).send().await.map_err(net_err)?).await
}

/// The end of every pairing: checks the new key with a ping, stores the link and starts the first round.
async fn finish(st: &AppState, url: &str, key: &str) -> Result<(), (StatusCode, &'static str, String)> {
    let c = &st.sync_client;
    fn local<E>(_: E) -> (StatusCode, &'static str, String) {
        (StatusCode::INTERNAL_SERVER_ERROR, "internal", "cannot store the connection".to_owned())
    }
    let install_id = st.db.install_id().map_err(local)?;
    let ping = ping(c, url, key).await.map_err(|e| {
        let code = if matches!(error_code(&e), "unreachable" | "timeout" | "network") { "hub_unreachable" } else { "hub_refused" };
        (StatusCode::BAD_GATEWAY, code, e)
    })?;
    let hub_id = ping["hub"].as_str().unwrap_or_default().to_owned();
    if hub_id.is_empty() {
        return Err((StatusCode::BAD_GATEWAY, "hub_refused", BAD_ANSWER.to_owned()));
    }
    if hub_id == install_id {
        // This device itself, or a copy of its data folder (same install id): it would sync with itself.
        // Take the device entry the pairing just made off the hub's list again, so nothing is left behind.
        hub_logout(&c.http, url, key).await;
        return Err((StatusCode::CONFLICT, "self_pair", "that is this device itself (or a copy of its data); pick the other PC".to_owned()));
    }
    let hub_name = ping["name"].as_str().and_then(clean_name).unwrap_or_default();
    {
        let _one = c.run.lock().await;
        let urls = known_urls(&ping["urls"], &[]);
        save(&st.db, &Link { hub_url: url.to_owned(), urls, token: key.to_owned(), hub_id, hub_name, ..Link::default() }).map_err(local)?;
        c.lost();
    }
    if !st.tmdb.has_token() {
        take_tmdb(st, url, key).await;
    }
    c.wake();
    Ok(())
}

/// This device's request to a PC, as its own page may see it.
struct Asked {
    id: String,
    code: String,
    state: &'static str,
    error: Option<Value>,
    /// Ends the task that waits for the PC.
    stop: CancellationToken,
}

#[derive(Deserialize)]
struct AskBody {
    url: String,
    #[serde(default)]
    name: Option<String>,
}

/// `POST /api/sync/ask {url, name}`: asks the PC to let this device in without a PIN, in place of an earlier request.
/// Answers the code both screens show; the rest happens in the background ([`wait_for_key`]).
async fn ask(State(st): State<Arc<AppState>>, Extension(who): Extension<Who>, Json(b): Json<AskBody>) -> ApiResult<Json<Value>> {
    pc_only(&who)?;
    let url = hub_base(&b.url)?;
    let c = &st.sync_client;
    let _one = c.asking.lock().await;
    c.drop_ask();
    let body = json!({ "client": "app", "name": b.name.as_deref().and_then(clean_name).unwrap_or_default(), "install_id": st.db.install_id()? });
    let (status, body, wait) = pair_answer(c.http.post(format!("{url}/api/pair/ask")).json(&body).send().await.map_err(unreachable)?).await;
    if !(200..300).contains(&status) {
        return Err(ask_error(status, body["code"].as_str().unwrap_or_default(), wait));
    }
    let word = |k: &str| body[k].as_str().filter(|t| !t.is_empty() && t.bytes().all(|b| b.is_ascii_alphanumeric())).map(str::to_owned);
    let (Some(id), Some(secret), Some(code)) = (word("id"), word("secret"), word("code")) else {
        return Err(ApiError::coded(StatusCode::BAD_GATEWAY, "hub_refused", BAD_ANSWER));
    };
    let secs = body["expires_in"].as_u64().unwrap_or(120).min(600);
    let stop = c.live.stop.child_token();
    *lock(&c.asked) = Some(Asked { id: id.clone(), code: code.clone(), state: "waiting", error: None, stop: stop.clone() });
    let until = Instant::now() + Duration::from_secs(secs) + ASK_LATE;
    let st = st.clone();
    tokio::spawn(async move { wait_for_key(&st, &url, &id, &secret, until, stop).await });
    Ok(Json(json!({ "code": code, "expires_in": secs })))
}

/// Waits for the click on the PC, through short network failures, and connects this device whether or not a page looks on.
async fn wait_for_key(st: &AppState, url: &str, id: &str, secret: &str, until: Instant, stop: CancellationToken) {
    let c = &st.sync_client;
    let call = |method| c.http.request(method, format!("{url}/api/pair/ask/{id}")).header("X-Flimmer-Secret", secret);
    let answered = async {
        loop {
            let began = Instant::now();
            let body = match call(reqwest::Method::GET).timeout(ASK_HOLD).send().await {
                Ok(r) if r.status() == StatusCode::NOT_FOUND => return Err("expired"),
                Ok(r) if r.status().is_success() => r.json().await.unwrap_or(Value::Null),
                _ => Value::Null,
            };
            match body["state"].as_str() {
                Some("ok") => return body["token"].as_str().filter(|t| !t.is_empty()).map(str::to_owned).ok_or("expired"),
                Some("denied") => return Err("denied"),
                Some("expired") => return Err("expired"),
                _ if Instant::now() >= until => return Err("expired"),
                _ => tokio::time::sleep(ASK_GAP.saturating_sub(began.elapsed())).await,
            }
        }
    };
    let got = tokio::select! {
        biased;
        got = answered => got,
        _ = stop.cancelled() => {
            let _ = call(reqwest::Method::DELETE).send().await;
            return;
        }
    };
    let (state, error) = match got {
        Err(state) => (state, None),
        Ok(key) => {
            // The PC hands the key out once: a failure right now must not lose it.
            let mut tries = 0;
            let done = loop {
                if stop.is_cancelled() {
                    return hub_logout(&c.http, url, &key).await;
                }
                match finish(st, url, &key).await {
                    Err((_, "hub_unreachable", _)) if tries < 10 => tries += 1,
                    done => break done,
                }
                tokio::time::sleep(ASK_GAP).await;
            };
            match done {
                Ok(()) => ("ok", None),
                Err((_, code, message)) => ("error", Some(json!({ "code": code, "message": message }))),
            }
        }
    };
    if let Some(a) = lock(&c.asked).as_mut().filter(|a| a.id == id) {
        (a.state, a.error) = (state, error);
    }
}

/// `GET /api/sync/ask`: what became of the request; never its secret or the key.
async fn ask_state(State(st): State<Arc<AppState>>, Extension(who): Extension<Who>) -> ApiResult<Json<Value>> {
    pc_only(&who)?;
    let asked = lock(&st.sync_client.asked);
    let Some(a) = asked.as_ref() else { return Ok(Json(json!({ "state": "none" }))) };
    let mut out = json!({ "state": a.state, "code": a.code });
    if let Some(e) = &a.error {
        out["error"] = e.clone();
    }
    Ok(Json(out))
}

/// `DELETE /api/sync/ask`: gives up, here and on the PC.
async fn ask_cancel(State(st): State<Arc<AppState>>, Extension(who): Extension<Who>) -> ApiResult<StatusCode> {
    pc_only(&who)?;
    let _one = st.sync_client.asking.lock().await;
    st.sync_client.drop_ask();
    Ok(StatusCode::NO_CONTENT)
}

/// A device without a TMDB token of its own takes the PC's, over the key the pairing just gave it.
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
    st.sync_client.drop_ask();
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
/// Addresses asked at the same time: a /24 per wave, and well below the 1024 open sockets a phone may allow.
const PROBES: usize = 256;
/// After the first PC answered, others get this long.
const DISCOVER_MORE: Duration = Duration::from_millis(500);

/// This device's address in a home network and the length of its netmask.
type Net = (Ipv4Addr, u8);

/// A network card with an IPv4 address.
struct Card {
    name: String,
    net: Net,
    p2p: bool,
}

fn hub_ports() -> Vec<u16> {
    let own = std::env::var("FLIMMER_SYNC_PORT").ok().and_then(|p| p.trim().parse().ok()).filter(|p| *p > 0);
    own.map_or_else(|| HUB_PORTS.to_vec(), |p| vec![p])
}

/// This device's own address in the home network: a UDP socket "connected" to a public address
/// picks the route without sending anything. Only private IPv4 counts.
fn own_lan_ip() -> Option<Ipv4Addr> {
    let sock = std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    sock.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).ok()?;
    match sock.local_addr().ok()?.ip() {
        std::net::IpAddr::V4(ip) if ip.is_private() => Some(ip),
        _ => None,
    }
}

/// The home networks this device is in; empty without Wi-Fi or cable. With a VPN on, the default route is the tunnel, so
/// the cards are looked at instead; only if the system does not list them the route has to do.
fn home_nets() -> Vec<Net> {
    let cards: Vec<Card> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter(|i| !i.is_loopback() && i.oper_status != if_addrs::IfOperStatus::Down)
        .filter_map(|i| match &i.addr {
            if_addrs::IfAddr::V4(a) => Some(Card { net: (a.ip, a.prefixlen), p2p: i.is_p2p(), name: i.name }),
            _ => None,
        })
        .collect();
    if cards.is_empty() {
        return own_lan_ip().map(|ip| (ip, 24)).into_iter().collect();
    }
    home_cards(&cards, cfg!(target_os = "android"))
}

/// The real Wi-Fi and cable networks among `cards`; this device's own hotspot only if there is nothing else.
fn home_cards(cards: &[Card], android: bool) -> Vec<Net> {
    let starts = |name: &str, with: &[&str]| with.iter().any(|w| name.starts_with(w));
    let mut found: Vec<(bool, Net)> = cards
        .iter()
        .filter(|c| c.net.0.is_private() && c.net.1 < 30 && !c.p2p)
        .filter_map(|c| {
            let name = c.name.to_lowercase();
            let real = if android {
                starts(&name, &["wlan", "eth"])
            } else {
                // As in guard.rs; 192.168.56.x is VirtualBox's own network.
                let tunnel = ["vpn", "wireguard", "wintun", "proton", "tailscale", "zerotier", "nordlynx", "mullvad", "vethernet", "hyper-v", "wsl", "docker", "virtualbox", "vboxnet", "vmware", "vmnet", "virbr"];
                !starts(&name, &["tap", "tun", "wg", "ppp", "veth", "br-"]) && !tunnel.iter().any(|w| name.contains(w)) && c.net.0.octets()[..3] != [192, 168, 56]
            };
            let hotspot = android && starts(&name, &["ap", "swlan", "softap", "rndis", "usb", "bt-pan"]);
            (real || hotspot).then_some((!real, c.net))
        })
        .collect();
    found.sort_unstable();
    let spare = found.first().is_some_and(|f| f.0);
    found.into_iter().filter(|f| f.0 == spare).map(|f| f.1).collect()
}

/// Where to look for a PC, likeliest first: this device's /24 on every port, the first port once more (Wi-Fi drops
/// single packets), then the rest of a larger network, up to a /22.
fn bases(nets: &[Net], ports: &[u16]) -> Vec<String> {
    let mut seen: HashSet<Ipv4Addr> = nets.iter().map(|n| n.0).collect();
    let near: Vec<Ipv4Addr> = nets.iter().flat_map(|n| neighbours(n.0)).filter(|a| seen.insert(*a)).collect();
    let rest = nets.iter().flat_map(|&(ip, prefix)| {
        let hosts = u32::MAX >> prefix.clamp(22, 24);
        let first = u32::from(ip) & !hosts;
        (first + 1..first + hosts).map(Ipv4Addr::from)
    });
    let far: Vec<Ipv4Addr> = rest.filter(|a| seen.insert(*a)).collect();
    let on = |list: &[Ipv4Addr], ports: &[u16]| ports.iter().flat_map(|p| list.iter().map(move |a| format!("http://{a}:{p}"))).collect::<Vec<_>>();
    [on(&near, ports), on(&near, &ports[..ports.len().min(1)]), on(&far, ports)].concat()
}

/// The other addresses of `ip`'s /24.
fn neighbours(ip: Ipv4Addr) -> Vec<Ipv4Addr> {
    let [a, b, c, own] = ip.octets();
    (1..=254u8).filter(|d| *d != own).map(|d| Ipv4Addr::new(a, b, c, d)).collect()
}

/// Whether a `GET /api/session` answer comes from Flimmer: `{role, via, device}` with known values.
fn is_flimmer_session(v: &Value) -> bool {
    matches!(v["role"].as_str(), Some("pc" | "device" | "none")) && matches!(v["via"].as_str(), Some("local" | "lan")) && v.get("device").is_some()
}

/// What the search says about the Flimmer at `base` (`http://host:port`). Before 1.5 a PC tells neither its name nor
/// takes requests without a PIN.
async fn probe(http: &reqwest::Client, base: &str) -> Option<Value> {
    let resp = http.get(format!("{base}/api/session")).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let v: Value = resp.json().await.ok()?;
    is_flimmer_session(&v).then(|| json!({ "url": base, "name": v["name"].as_str().and_then(clean_name), "hub_id": v["hub_id"], "ask": v["ask"] == true }))
}

/// Asks `bases` in turn, [`PROBES`] at a time, until `grace` after the first hit. The hits come back in the order of `bases`.
async fn scan<T: Send + 'static, F: Future<Output = Option<T>> + Send + 'static>(bases: Vec<String>, grace: Duration, ask: impl Fn(String) -> F) -> Vec<T> {
    let mut left = bases.into_iter().enumerate();
    let mut set = tokio::task::JoinSet::new();
    let mut found = Vec::new();
    let mut end: Option<Instant> = None;
    loop {
        while set.len() < PROBES
            && let Some((i, base)) = left.next()
        {
            let asked = ask(base);
            set.spawn(async move { asked.await.map(|v| (i, v)) });
        }
        let next = match end {
            Some(end) => tokio::time::timeout_at(end, set.join_next()).await.ok().flatten(),
            None => set.join_next().await,
        };
        match next {
            Some(Ok(Some(hit))) => {
                end.get_or_insert(Instant::now() + grace);
                found.push(hit);
            }
            Some(_) => {}
            None => break,
        }
    }
    found.sort_by_key(|(i, _)| *i);
    found.into_iter().map(|(_, v)| v).collect()
}

/// Every PC once, whatever number of addresses it answered at, and never this device itself.
fn each_once(mut found: Vec<Value>, own: &str) -> Vec<Value> {
    let mut seen = HashSet::new();
    found.retain(|v| v["hub_id"] != own && seen.insert(v["hub_id"].as_str().or(v["url"].as_str()).unwrap_or_default().to_owned()));
    found
}

fn search_client(wait: Duration) -> ApiResult<reqwest::Client> {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(wait)
        .timeout(wait * 2)
        .build()
        .map_err(|e| ApiError::internal(format!("cannot build the search client: {e}")))
}

/// `GET /api/sync/discover`: the Flimmer PCs in this device's home network → `{ pcs: [{ url, name, hub_id, ask }], network }`.
/// `network` is `none` without Wi-Fi or cable.
async fn discover(State(st): State<Arc<AppState>>, Extension(who): Extension<Who>) -> ApiResult<Json<Value>> {
    pc_only(&who)?;
    let nets = home_nets();
    let http = search_client(PROBE_TIMEOUT)?;
    let ask = |base: String| {
        let http = http.clone();
        async move { probe(&http, &base).await }
    };
    let found = scan(bases(&nets, &hub_ports()), DISCOVER_MORE, ask).await;
    let network = if nets.is_empty() { "none" } else { "ok" };
    Ok(Json(json!({ "pcs": each_once(found, &st.db.install_id()?), "network": network })))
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
        let n = neighbours(Ipv4Addr::new(192, 168, 1, 20));
        assert_eq!(n.len(), 253);
        assert!(!n.contains(&Ipv4Addr::new(192, 168, 1, 20)) && n[0] == Ipv4Addr::new(192, 168, 1, 1));
    }

    /// The search finds a real Flimmer and skips addresses where nothing (or something else) answers.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_search_finds_flimmer() {
        let http = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap();
        let dir = home("find");
        let pc = start(&dir, free_port(), &http).await;
        let dead = format!("http://127.0.0.1:{}", free_port());
        let probe_http = search_client(PROBE_TIMEOUT).unwrap();
        let ask = |base: String| {
            let http = probe_http.clone();
            async move { probe(&http, &base).await }
        };
        let found = scan(vec![dead, pc.base.clone()], DISCOVER_MORE, ask).await;
        assert_eq!(found.len(), 1);
        assert_eq!((&found[0]["url"], &found[0]["hub_id"], &found[0]["ask"]), (&json!(pc.base), &json!(pc.st.db.install_id().unwrap()), &json!(true)));
        assert!(found[0]["name"].is_string());
        pc.stop.cancel();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_real_cards_are_searched() {
        let ip = |d| Ipv4Addr::new(192, 168, 1, d);
        let card = |name: &str, ip: Ipv4Addr, prefix| Card { name: name.to_owned(), net: (ip, prefix), p2p: name.starts_with("tun") };
        let vpn = Ipv4Addr::new(10, 8, 0, 2);
        // A VPN next to the Wi-Fi, and mobile data with a private address.
        let phone = [card("tun0", vpn, 24), card("rmnet_data0", Ipv4Addr::new(10, 90, 3, 4), 24), card("wlan0", ip(7), 22), card("ap0", Ipv4Addr::new(192, 168, 43, 1), 24)];
        assert_eq!(home_cards(&phone, true), [(ip(7), 22)]);
        assert_eq!(home_cards(&phone[..2], true), []);
        assert_eq!(home_cards(&[card("swlan0", ip(1), 24), card("ccmni1", vpn, 24)], true), [(ip(1), 24)]);
        let pc = [
            card("Ethernet", ip(20), 24),
            card("ProtonVPN", vpn, 24),
            card("vEthernet (WSL)", Ipv4Addr::new(172, 20, 0, 1), 20),
            card("Ethernet 2", Ipv4Addr::new(192, 168, 56, 1), 24),
            card("WLAN", Ipv4Addr::new(169, 254, 3, 3), 16),
        ];
        assert_eq!(home_cards(&pc, false), [(ip(20), 24)]);
        assert_eq!(home_cards(&[], false), []);
    }

    #[test]
    fn the_own_part_of_the_network_is_searched_first() {
        let me = Ipv4Addr::new(192, 168, 5, 20);
        let small = bases(&[(me, 24)], &[43300, 43301]);
        assert_eq!(small.len(), 253 * 3);
        assert_eq!((small[0].as_str(), small[253].as_str(), &small[506]), ("http://192.168.5.1:43300", "http://192.168.5.1:43301", &small[0]));
        // 192.168.4.0/22: the other three /24 follow, without the network's first and last address.
        let large = bases(&[(me, 22)], &[43300]);
        assert_eq!(large[..506], bases(&[(me, 24)], &[43300])[..]);
        assert_eq!(large.len(), 506 + 1022 - 254);
        assert_eq!((large[506].as_str(), large.last().unwrap().as_str()), ("http://192.168.4.1:43300", "http://192.168.7.254:43300"));
        assert!(!large.iter().any(|b| b.contains("//192.168.5.20:")));
        // Never more than a /22, and nothing without a network.
        assert_eq!(bases(&[(me, 16)], &[43300]).len(), large.len());
        assert!(bases(&[], &[43300]).is_empty());
        // Wi-Fi and cable in the same network: nothing twice.
        let both = bases(&[(me, 24), (Ipv4Addr::new(192, 168, 5, 21), 24)], &[43300]);
        assert_eq!(both.len(), 252 * 2);
    }

    #[test]
    fn a_new_network_is_searched_at_once() {
        let (home, other) = (vec![(Ipv4Addr::new(192, 168, 1, 5), 24)], vec![(Ipv4Addr::new(10, 0, 0, 5), 24)]);
        let last = (Instant::now() - Duration::from_secs(20), home.clone());
        assert!(search_due(None, &home, false) && search_due(Some(&last), &other, false));
        assert!(search_due(Some(&last), &home, true) && !search_due(Some(&last), &home, false));
        assert!(!search_due(Some(&(Instant::now(), home.clone())), &home, true));
    }

    #[test]
    fn a_pc_is_listed_once_and_its_addresses_are_kept() {
        let pc = |url: &str, id: Option<&str>| json!({ "url": url, "hub_id": id });
        let found = each_once(vec![pc("a", Some("x")), pc("b", Some("me")), pc("c", Some("x")), pc("d", None), pc("e", None)], "me");
        assert_eq!(found.iter().map(|v| v["url"].as_str().unwrap()).collect::<Vec<_>>(), ["a", "d", "e"]);

        let old: Vec<String> = (1..=8).map(|n| format!("http://192.168.1.{n}:43300")).collect();
        let named = json!(["http://10.0.0.7:43300/", "http://192.168.1.2:43300", "https://10.0.0.8:43300", "http://8.8.8.8:43300", "http://pc.local:43300", 5]);
        let urls = known_urls(&named, &old);
        assert_eq!((urls.len(), &urls[..3]), (MAX_URLS, &["http://10.0.0.7:43300".to_owned(), old[1].clone(), old[0].clone()][..]));
        // A PC that names none, and a link stored before there were any.
        assert_eq!(known_urls(&Value::Null, &old), old);
        let link: Link = serde_json::from_value(json!({ "hub_url": "http://192.168.1.20:43300", "token": "a.b", "hub_id": "x" })).unwrap();
        assert!(link.urls.is_empty() && link.token == "a.b");
    }

    /// A PC whose home network is 127.0.0.2, so that no test opens a port to the real one.
    struct Desk {
        st: Arc<AppState>,
        own: String,
        base: String,
        cookie: String,
        inner: std::net::SocketAddr,
    }

    const DESK: Ipv4Addr = Ipv4Addr::new(127, 0, 0, 2);

    async fn desk(home: &Path, http: &reqwest::Client) -> Desk {
        use crate::guard::{OwnIp, Via};
        use axum::{extract::{ConnectInfo, Request}, middleware::{Next, from_fn}};
        async fn peer(mut req: Request, next: Next) -> axum::response::Response {
            req.extensions_mut().insert(ConnectInfo(std::net::SocketAddr::from((Ipv4Addr::new(192, 168, 1, 50), 5000))));
            next.run(req).await
        }
        let port = free_port();
        let server = crate::bind(crate::Options { root: home.to_path_buf(), home: home.to_path_buf(), port, sniffer: None, dev: false }).await.unwrap();
        let (st, entry) = (server.state.clone(), server.entry_url(Duration::from_secs(60)));
        let lan = server.app.clone().layer(Extension(Via::Lan)).layer(Extension(OwnIp(DESK))).layer(from_fn(peer));
        let own = server.app.layer(Extension(Via::Loopback)).layer(Extension(OwnIp(Ipv4Addr::LOCALHOST))).layer(from_fn(peer));
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let inner = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, lan).await });
        tokio::spawn(async move { axum::serve(server.listener, own).await });
        let a = http.get(&entry).send().await.unwrap();
        let cookie = a.headers()[header::SET_COOKIE].to_str().unwrap().split(';').next().unwrap().to_owned();
        let d = Desk { st, own: format!("http://127.0.0.1:{port}"), base: format!("http://{DESK}:{port}"), cookie, inner };
        let on = http.put(format!("{}/api/lan", d.own)).header(header::COOKIE, &d.cookie).json(&json!({ "enabled": true })).send().await.unwrap();
        assert!(on.status().is_success());
        d.st.guard.set_bound(vec![DESK], None);
        d
    }

    impl Desk {
        /// The Wi-Fi to this PC; aborted, every connection through it breaks.
        async fn wifi(&self) -> tokio::task::JoinHandle<()> {
            let at = self.base.trim_start_matches("http://").to_owned();
            let listener = tokio::net::TcpListener::bind(at).await.unwrap();
            let inner = self.inner;
            tokio::spawn(async move {
                let mut open = tokio::task::JoinSet::new();
                while let Ok((mut a, _)) = listener.accept().await {
                    open.spawn(async move {
                        let mut b = tokio::net::TcpStream::connect(inner).await.unwrap();
                        let _ = tokio::io::copy_bidirectional(&mut a, &mut b).await;
                    });
                }
            })
        }

        async fn requests(&self, http: &reqwest::Client) -> Vec<Value> {
            let v: Value = http.get(format!("{}/api/lan", self.own)).header(header::COOKIE, &self.cookie).send().await.unwrap().json().await.unwrap();
            v["requests"].as_array().cloned().unwrap()
        }

        async fn decide(&self, http: &reqwest::Client, allow: bool) {
            let asked = self.requests(http).await;
            assert_eq!(asked.len(), 1);
            let url = format!("{}/api/lan/requests/{}", self.own, asked[0]["id"].as_str().unwrap());
            let a = http.post(url).header(header::COOKIE, &self.cookie).json(&json!({ "allow": allow })).send().await.unwrap();
            assert_eq!(a.status(), 200);
        }
    }

    async fn ask_pc(http: &reqwest::Client, phone: &Running, url: &str) -> (u16, Value) {
        let a = call(http, phone, reqwest::Method::POST, "/api/sync/ask", Some(json!({ "url": url, "name": "Galaxy S22" }))).await;
        (a.status().as_u16(), a.json().await.unwrap())
    }

    async fn asked(http: &reqwest::Client, phone: &Running) -> Value {
        call(http, phone, reqwest::Method::GET, "/api/sync/ask", None).await.json().await.unwrap()
    }

    async fn asked_until(http: &reqwest::Client, phone: &Running, state: &str) -> Value {
        for _ in 0..100 {
            let v = asked(http, phone).await;
            if v["state"] == state {
                return v;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("never {state}: {}", asked(http, phone).await);
    }

    /// Asking, a dropped Wi-Fi, the click on the PC: connected without a PIN and without a page looking on; then the
    /// PC is found again at an address it named earlier.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn asking_connects_without_a_pin() {
        let http = test_http();
        let homes = [home("ask-pc"), home("ask-phone")];
        let pc = desk(&homes[0], &http).await;
        let wifi = pc.wifi().await;
        let phone = start(&homes[1], free_port(), &http).await;
        assert_eq!(asked(&http, &phone).await, json!({ "state": "none" }));

        let (status, first) = ask_pc(&http, &phone, &pc.base).await;
        assert_eq!((status, &first["expires_in"]), (200, &json!(120)), "{first}");
        assert_eq!(first.as_object().unwrap().len(), 2);
        assert_eq!(asked(&http, &phone).await, json!({ "state": "waiting", "code": first["code"] }));
        let at_pc = pc.requests(&http).await;
        assert_eq!((at_pc.len(), &at_pc[0]["code"], &at_pc[0]["name"]), (1, &first["code"], &json!("Galaxy S22")));

        wifi.abort();
        let _ = wifi.await;
        pc.decide(&http, true).await;
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert_eq!(asked(&http, &phone).await["state"], "waiting");
        assert!(load(&phone.st.db).token.is_empty());
        let _wifi = pc.wifi().await;
        until("connected", 10, || !load(&phone.st.db).token.is_empty()).await;
        let done = asked_until(&http, &phone, "ok").await;
        assert_eq!(done, json!({ "state": "ok", "code": first["code"] }));

        let link = load(&phone.st.db);
        assert_eq!((&link.hub_url, &link.hub_id), (&pc.base, &pc.st.db.install_id().unwrap()));
        phone.st.db.card_put(Cards::Watchlist, &film(3)).unwrap();
        until("phone to PC", 10, || pc.st.db.cards_dated(Cards::Watchlist).unwrap().iter().any(|(i, _)| i.id == 3)).await;

        let c = &phone.st.sync_client;
        let mut old = Link { hub_url: format!("http://127.0.0.1:{}", free_port()), urls: vec![pc.base.clone()], ..load(&phone.st.db) };
        reach(&phone.st, &mut old).await.unwrap();
        assert_eq!(old.hub_url, pc.base);
        assert!(lock(&c.near).is_empty());
    }

    /// Giving up, asking again and "Ablehnen", each heard on the other side.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_request_can_be_replaced_dropped_and_denied() {
        let http = test_http();
        let homes = [home("deny-pc"), home("deny-phone")];
        let pc = desk(&homes[0], &http).await;
        let _wifi = pc.wifi().await;
        let phone = start(&homes[1], free_port(), &http).await;

        let (_, first) = ask_pc(&http, &phone, &pc.base).await;
        let (_, second) = ask_pc(&http, &phone, &pc.base).await;
        let at_pc = pc.requests(&http).await;
        assert_eq!((at_pc.len(), &at_pc[0]["code"]), (1, &second["code"]), "{first}");
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(asked(&http, &phone).await, json!({ "state": "waiting", "code": second["code"] }));
        assert_eq!(pc.requests(&http).await.len(), 1);

        assert_eq!(call(&http, &phone, reqwest::Method::DELETE, "/api/sync/ask", None).await.status(), 204);
        assert_eq!(asked(&http, &phone).await["state"], "none");
        for _ in 0..50 {
            if pc.requests(&http).await.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(pc.requests(&http).await.is_empty(), "the PC still asks");

        let (_, third) = ask_pc(&http, &phone, &pc.base).await;
        pc.decide(&http, false).await;
        assert_eq!(asked_until(&http, &phone, "denied").await, json!({ "state": "denied", "code": third["code"] }));
        assert!(load(&phone.st.db).token.is_empty());
        let (status, body) = ask_pc(&http, &phone, &pc.base).await;
        assert_eq!((status, &body["code"]), (429, &json!("locked")));
        assert!(body["error"].as_str().unwrap().contains("try again in "), "{body}");

        // Nobody there, and this device itself.
        let (status, body) = ask_pc(&http, &phone, &format!("http://127.0.0.1:{}", free_port())).await;
        assert_eq!((status, &body["code"]), (502, &json!("hub_unreachable")));
        assert_eq!(http.post(format!("{}/api/sync/ask", phone.base)).json(&json!({ "url": pc.base })).send().await.unwrap().status(), 401);
    }

    fn title(id: i64) -> Value {
        json!({ "id": id, "type": "ANIME", "isAdult": true, "title": { "romaji": format!("Erfunden {id}") } })
    }

    /// The ids of the Hentais lists on a device: watchlist, favourites, seen.
    fn marks(r: &Running) -> [Vec<i64>; 3] {
        let rows = hentai_lists::changes_since(&r.st.db, 0, 1000).unwrap();
        [rows.saved, rows.favorites, rows.seen].map(|l| {
            let mut ids: Vec<i64> = l.iter().map(|c| c.id).collect();
            ids.sort_unstable();
            ids
        })
    }

    /// The Hentais lists travel both ways, but only while the area is on at both ends.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn hentai_lists_travel_only_when_switched_on() {
        use reqwest::Method;
        let http = test_http();
        let homes = [home("marks-hub"), home("marks-phone")];
        let mut hub = start(&homes[0], free_port(), &http).await;
        let mut phone = start(&homes[1], free_port(), &http).await;
        let put = async |r: &Running, path: &str, body: Value| {
            let a = call(&http, r, Method::PUT, &format!("/api/hentai/lists/{path}"), Some(body)).await;
            assert_eq!(a.status(), 204, "{path}");
        };
        let remove = async |r: &Running, path: &str| {
            assert_eq!(call(&http, r, Method::DELETE, &format!("/api/hentai/lists/{path}"), None).await.status(), 204);
        };
        let tab = async |r: &Running, on: bool| {
            assert_eq!(call(&http, r, Method::PUT, "/api/sync/hentais", Some(json!({ "on": on }))).await.status(), 204);
        };
        // Marked before anything is connected or switched on.
        put(&hub, "saved/1", json!({ "card": title(1), "added_at": 5000 })).await;
        put(&hub, "seen/1", json!({})).await;
        put(&phone, "favorites/2", json!({ "card": title(2) })).await;
        hub.st.db.card_put(Cards::Watchlist, &film(1)).unwrap();
        pair_with(&http, &phone, &hub, "Phone").await;
        until("normal lists", 5, || has(&phone, 1) && held(&phone)).await;
        assert_eq!(marks(&phone), [vec![], vec![2], vec![]], "off at both ends");

        // On at one end only: the other one behaves like an older version, without the field.
        tab(&phone, true).await;
        sync_now(&http, &phone).await;
        phone.st.db.card_put(Cards::Watchlist, &film(2)).unwrap();
        until("the rest goes on", 5, || has(&hub, 2)).await;
        assert_eq!((marks(&hub), marks(&phone)), ([vec![1], vec![], vec![1]], [vec![], vec![2], vec![]]));
        assert_eq!(load(&phone.st.db).hentai_cursor, None);

        let before = load(&phone.st.db);
        tab(&hub, true).await;
        until("everything comes later", 5, || marks(&phone) == [vec![1], vec![2], vec![1]] && marks(&hub) == marks(&phone)).await;
        let after = load(&phone.st.db);
        assert_eq!((after.hub_cursor, after.pushed_seq), (before.hub_cursor, before.pushed_seq), "normal data does not run again");
        let lists: Value = call(&http, &phone, Method::GET, "/api/hentai/lists", None).await.json().await.unwrap();
        assert_eq!((&lists["saved"][0]["addedAt"], &lists["saved"][0]["title"]["romaji"]), (&json!(5000), &json!("Erfunden 1")));

        // Live, both ways.
        let mut ui = call(&http, &hub, Method::GET, "/api/events", None).await;
        put(&phone, "saved/3", json!({ "card": title(3) })).await;
        put(&phone, "seen/3", json!({})).await;
        until("phone to PC", 3, || marks(&hub) == [vec![1, 3], vec![2], vec![1, 3]]).await;
        let mut heard = String::new();
        while !heard.contains(r#"{"areas":["hentais"],"from":"Phone"}"#) {
            let part = tokio::time::timeout(Duration::from_secs(3), ui.chunk()).await.expect("no event").unwrap().unwrap();
            heard.push_str(std::str::from_utf8(&part).unwrap());
        }
        remove(&hub, "saved/3").await;
        remove(&hub, "seen/1").await;
        put(&hub, "favorites/4", json!({ "card": title(4) })).await;
        until("PC to phone", 3, || marks(&phone) == [vec![1], vec![2, 4], vec![3]]).await;
        remove(&phone, "favorites/2").await;
        until("removed on the phone", 3, || marks(&hub) == [vec![1], vec![4], vec![3]]).await;
        assert_eq!(sync_now(&http, &phone).await["pending"], 0);

        // Off: nothing is deleted and nothing arrives; on again: both sides catch up.
        tab(&phone, false).await;
        put(&hub, "saved/5", json!({ "card": title(5) })).await;
        put(&phone, "saved/6", json!({ "card": title(6) })).await;
        sync_now(&http, &phone).await;
        assert_eq!((marks(&hub), marks(&phone)), ([vec![1, 5], vec![4], vec![3]], [vec![1, 6], vec![4], vec![3]]));
        tab(&phone, true).await;
        until("caught up", 5, || marks(&hub)[0] == [1, 5, 6] && marks(&phone) == marks(&hub)).await;

        // Not in anything else the server hands out.
        for path in ["/api/watchlist", "/api/history", "/api/stats", "/api/setup/export"] {
            let text = call(&http, &hub, Method::GET, path, None).await.text().await.unwrap();
            assert!(!text.contains("Erfunden"), "{path}");
        }

        // An older app asks without the field; a paired browser gets neither the rows nor the lists.
        let key = load(&phone.st.db).token.clone();
        let ask = |body: Value| http.post(format!("{}/api/sync", hub.base)).json(&body);
        let a: Value = ask(json!({ "install_id": "old-app", "since": 0 })).bearer_auth(&key).send().await.unwrap().json().await.unwrap();
        assert!(a.get("hentai").is_none() && !a.to_string().contains("hentai") && !a.to_string().contains("Erfunden"));
        let pin = hub.st.guard.open_pairing();
        let paired = http.post(format!("{}/api/pair", hub.base)).json(&json!({ "pin": pin, "name": "Browser" })).send().await.unwrap();
        let cookie = paired.headers()[header::SET_COOKIE].to_str().unwrap().split(';').next().unwrap().to_owned();
        let a = ask(json!({ "install_id": "browser", "since": 0, "hentai": { "since": 0 } })).header(header::COOKIE, &cookie).send().await.unwrap();
        assert_eq!(a.status(), 200);
        assert!(!a.text().await.unwrap().contains("Erfunden"));
        for path in ["/api/hentai/lists", "/api/hentai/lists/saved/1"] {
            let method = if path.ends_with('1') { Method::DELETE } else { Method::GET };
            let a = http.request(method, format!("{}{path}", hub.base)).header(header::COOKIE, &cookie).send().await.unwrap();
            assert_eq!(a.status(), 403, "{path}");
        }

        // Behind the PIN; the lists still sync.
        assert_eq!(call(&http, &hub, Method::PUT, "/api/hentai/lists/saved/8", Some(json!({ "card": title(9) }))).await.status(), 400);
        let lock = json!({ "action": "enable", "pin": format!("{:06}", rand::random_range(0..1_000_000u32)) });
        assert!(call(&http, &hub, Method::POST, "/api/private-lock", Some(lock)).await.status().is_success());
        for (method, path) in [(Method::GET, ""), (Method::PUT, "/saved/8"), (Method::DELETE, "/saved/1")] {
            let body = (method == Method::PUT).then(|| json!({ "card": title(8) }));
            assert_eq!(call(&http, &hub, method, &format!("/api/hentai/lists{path}"), body).await.status(), 423);
        }
        stop(&mut phone).await;
        stop(&mut hub).await;
    }
}

//! What the open UI hears at once: `GET /api/events` (Server-Sent Events), and "playing now" on every device.
//! Nothing here is stored; a restart starts empty.

use std::{
    collections::HashMap,
    convert::Infallible,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use axum::{
    Extension, Json, Router,
    extract::State,
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{
        IntoResponse, Response,
        sse::{Event, KeepAlive, Sse},
    },
    routing::get,
};
use futures_util::stream;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
    sync::{Notify, broadcast, watch},
    time::Instant,
};
use tokio_util::sync::CancellationToken;

use crate::{
    api::AppState,
    db::now_ms,
    error::{ApiError, ApiResult},
    guard::{Access, Via, Who},
    hentai_lists,
    model::MediaType,
};

/// "Playing now" without a new report disappears after this long.
const PLAYING_FOR: Duration = Duration::from_secs(90);
/// A report that only moves the position on as expected is passed on at most this often.
const SPREAD_EVERY: Duration = Duration::from_secs(5);
/// A position this far (seconds) from where playback should be counts as a jump.
const JUMP: f64 = 3.0;
/// How often an open event stream checks whether its device may still listen.
const TICK: Duration = Duration::from_secs(15);
/// The UI was open and is gone this long: the device counts as asleep and polls less.
const ASLEEP_AFTER: Duration = Duration::from_secs(60);
/// The key of this server's own screen in the map; devices use their pairing id.
const HERE: &str = "";

/// Everything a merge can touch; also what a listener that fell behind is told to reload.
pub const AREAS: [&str; 9] = ["watchlist", "likes", "dismissed", "progress", "history", "lists", "prefs", "extensions", hentai_lists::AREA];

#[derive(Debug, Clone)]
enum Note {
    Changed { areas: Vec<&'static str>, from: Option<String> },
    Playing,
    /// A request, the pairing or the device list of the phone mode changed; only for the PC's own page.
    Lan,
}

impl Note {
    fn event(&self) -> Event {
        match self {
            Note::Changed { areas, from } => Event::default().event("changed").data(json!({ "areas": areas, "from": from }).to_string()),
            Note::Playing => Event::default().event("playing").data("{}"),
            Note::Lan => Event::default().event("lan").data("{}"),
        }
    }
}

/// What a player reports.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Item {
    #[serde(rename = "type")]
    pub media: String,
    pub id: i64,
    #[serde(default)]
    pub season: Option<i64>,
    #[serde(default)]
    pub episode: Option<i64>,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub poster: Option<String>,
    #[serde(default)]
    pub position: f64,
    #[serde(default)]
    pub duration: f64,
    #[serde(default)]
    pub paused: bool,
}

impl Item {
    /// The report with its texts cut to size, or `None` if it names no title or has impossible numbers.
    fn clean(mut self) -> Option<Self> {
        let whole = |n: Option<i64>| n.is_none_or(|n| (0..=100_000).contains(&n));
        let time = |n: f64| n.is_finite() && n >= 0.0;
        if MediaType::parse(&self.media).is_none() || self.id <= 0 || !whole(self.season) || !whole(self.episode) || !time(self.position) || !time(self.duration) {
            return None;
        }
        self.title = self.title.trim().chars().filter(|c| !c.is_control()).take(300).collect();
        self.poster = self.poster.filter(|p| p.len() <= 500 && (p.starts_with('/') || p.starts_with("https://")));
        Some(self)
    }

    fn same_title(&self, o: &Self) -> bool {
        (&self.media, self.id, self.season, self.episode) == (&o.media, o.id, o.season, o.episode)
    }
}

/// A device's report as servers pass it on. `age` instead of a time: the clocks of two devices may differ.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Shared {
    #[serde(default)]
    pub device: String,
    #[serde(default)]
    pub kind: String,
    #[serde(flatten)]
    pub item: Item,
    #[serde(default)]
    pub age: i64,
}

#[derive(Debug, Clone)]
struct Entry {
    device: String,
    kind: &'static str,
    item: Item,
    at: Instant,
    /// When the others last heard of it.
    spread: Instant,
}

impl Entry {
    fn age(&self) -> i64 {
        i64::try_from(self.at.elapsed().as_millis()).unwrap_or(i64::MAX)
    }

    fn fresh(&self) -> bool {
        self.at.elapsed() < PLAYING_FOR
    }

    fn shared(&self) -> Shared {
        Shared { device: self.device.clone(), kind: self.kind.to_owned(), item: self.item.clone(), age: self.age() }
    }

    fn public(&self, own: bool) -> Value {
        let mut v = serde_json::to_value(&self.item).unwrap_or_default();
        v["device"] = json!(self.device);
        v["kind"] = json!(self.kind);
        v["updated_at"] = json!(now_ms() - self.age());
        v["self"] = json!(own);
        v
    }

    /// Whether the others should hear of `new` right away.
    fn differs(&self, new: &Item) -> bool {
        let moved = if self.item.paused { 0.0 } else { self.at.elapsed().as_secs_f64() };
        !self.item.same_title(new)
            || self.item.paused != new.paused
            || (self.item.position + moved - new.position).abs() > JUMP
            || self.spread.elapsed() >= SPREAD_EVERY
    }
}

#[derive(Default)]
struct Playing {
    /// This server's own screen and, on the PC, every device that reports to it.
    here: HashMap<String, Entry>,
    /// On a device: what the PC says plays elsewhere.
    hub: Vec<Entry>,
}

#[derive(Default)]
struct Watchers {
    open: usize,
    left: Option<Instant>,
}

pub struct Live {
    notes: broadcast::Sender<Note>,
    playing: Mutex<Playing>,
    watchers: Mutex<Watchers>,
    /// Counts up with every change to "playing now"; waiting devices watch it.
    pub(crate) version: watch::Sender<u64>,
    /// This device's own report changed and should go to the PC.
    pub(crate) own_changed: Notify,
    /// How the PC calls this device.
    label: Mutex<Option<String>>,
    /// Ends every open event stream and every waiting call, so the server can stop.
    pub(crate) stop: CancellationToken,
}

pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Live {
    pub fn new() -> Self {
        Self {
            notes: broadcast::channel(64).0,
            playing: Mutex::default(),
            watchers: Mutex::default(),
            version: watch::Sender::new(0),
            own_changed: Notify::new(),
            label: Mutex::new(None),
            stop: CancellationToken::new(),
        }
    }

    /// Tells the open UI that changes of another device were merged.
    pub fn changed(&self, areas: Vec<&'static str>, from: Option<String>) {
        // Nobody listening is fine.
        let _ = self.notes.send(Note::Changed { areas, from });
    }

    /// Tells the PC's page that `GET /api/lan` has something new.
    pub fn lan_changed(&self) {
        let _ = self.notes.send(Note::Lan);
    }

    fn playing_changed(&self) {
        self.version.send_modify(|v| *v = v.wrapping_add(1));
        let _ = self.notes.send(Note::Playing);
    }

    fn report(&self, key: &str, device: String, kind: &'static str, item: Item) {
        let mut p = lock(&self.playing);
        let now = Instant::now();
        let old = p.here.get(key);
        let tell = old.is_none_or(|e| e.differs(&item));
        let spread = old.filter(|_| !tell).map_or(now, |e| e.spread);
        p.here.insert(key.to_owned(), Entry { device, kind, item, at: now, spread });
        drop(p);
        if tell {
            self.playing_changed();
            if key == HERE {
                self.own_changed.notify_one();
            }
        }
    }

    fn end(&self, key: &str) {
        let gone = lock(&self.playing).here.remove(key).is_some();
        if gone {
            self.playing_changed();
            if key == HERE {
                self.own_changed.notify_one();
            }
        }
    }

    /// What a waiting device gets: everything that plays here except its own report.
    pub(crate) fn for_device(&self, id: &str) -> Vec<Shared> {
        lock(&self.playing).here.iter().filter(|(k, e)| *k != id && e.fresh()).map(|(_, e)| e.shared()).collect()
    }

    /// This device's own report, for the PC.
    pub(crate) fn own(&self) -> Option<Shared> {
        lock(&self.playing).here.get(HERE).filter(|e| e.fresh()).map(Entry::shared)
    }

    /// Replaces what the PC said about the other devices.
    pub(crate) fn set_hub(&self, list: Vec<Shared>) {
        let now = Instant::now();
        let new: Vec<Entry> = list
            .into_iter()
            .take(50)
            .filter_map(|s| {
                let age = Duration::from_millis(u64::try_from(s.age).unwrap_or(0));
                let at = now.checked_sub(age).unwrap_or(now);
                let device = s.device.chars().filter(|c| !c.is_control()).take(80).collect();
                Some(Entry { device, kind: known_kind(&s.kind).unwrap_or("pc"), item: s.item.clean()?, at, spread: now })
            })
            .filter(Entry::fresh)
            .collect();
        let mut p = lock(&self.playing);
        if p.hub.is_empty() && new.is_empty() {
            return;
        }
        p.hub = new;
        drop(p);
        let _ = self.notes.send(Note::Playing);
    }

    fn list(&self, key: &str) -> Vec<Value> {
        let p = lock(&self.playing);
        let here = p.here.iter().map(|(k, e)| (k == key, e));
        let mut all: Vec<(bool, &Entry)> = here.chain(p.hub.iter().map(|e| (false, e))).filter(|(_, e)| e.fresh()).collect();
        all.sort_by_key(|(own, e)| (*own, e.at.elapsed()));
        all.into_iter().map(|(own, e)| e.public(own)).collect()
    }

    /// Drops reports nobody renewed; runs for as long as the server does.
    pub(crate) async fn sweep(&self) {
        loop {
            tokio::time::sleep(Duration::from_secs(5)).await;
            let mut p = lock(&self.playing);
            let before = p.here.len() + p.hub.len();
            p.here.retain(|_, e| e.fresh());
            p.hub.retain(Entry::fresh);
            let gone = before != p.here.len() + p.hub.len();
            drop(p);
            if gone {
                self.playing_changed();
            }
        }
    }

    pub(crate) fn set_label(&self, name: Option<String>) {
        *lock(&self.label) = name;
    }

    /// The UI is open on this device right now.
    pub(crate) fn watched(&self) -> bool {
        lock(&self.watchers).open > 0
    }

    /// The UI was open on this device and is closed or in the background now. A server that never had a UI stays awake.
    pub(crate) fn asleep(&self) -> bool {
        let w = lock(&self.watchers);
        w.open == 0 && w.left.is_some_and(|t| t.elapsed() > ASLEEP_AFTER)
    }
}

/// Counts an open event stream of this device's own UI.
struct Watcher(Arc<AppState>);

impl Watcher {
    fn new(st: &Arc<AppState>) -> Self {
        lock(&st.sync_client.live.watchers).open += 1;
        // The app came to the front: catch up now, whatever pause was running.
        st.sync_client.wake();
        Self(st.clone())
    }
}

impl Drop for Watcher {
    fn drop(&mut self) {
        let mut w = lock(&self.0.sync_client.live.watchers);
        w.open = w.open.saturating_sub(1);
        w.left = Some(Instant::now());
    }
}

fn known_kind(s: &str) -> Option<&'static str> {
    ["pc", "phone", "tablet"].into_iter().find(|k| *k == s)
}

/// Android browsers and WebViews name phones "Mobile"; tablets leave it out.
fn kind_of(headers: &HeaderMap) -> &'static str {
    let ua = headers.get(header::USER_AGENT).and_then(|v| v.to_str().ok()).unwrap_or_default();
    if ua.contains("iPad") || (ua.contains("Android") && !ua.contains("Mobile")) {
        "tablet"
    } else if ua.contains("Android") || ua.contains("iPhone") {
        "phone"
    } else {
        "pc"
    }
}

/// The map key of the caller and, for a paired device, its name.
fn caller(st: &AppState, who: &Who) -> (String, Option<String>) {
    match &who.access {
        Some(Access::Device(id)) => (id.clone(), Some(st.guard.device_label(id).unwrap_or_default())),
        _ => (HERE.to_owned(), None),
    }
}

/// Whether an open stream may go on: the device is still paired and the phone mode still on.
fn may_listen(st: &AppState, who: &Who) -> bool {
    let paired = match &who.access {
        Some(Access::Device(id)) => st.guard.device_label(id).is_some(),
        Some(_) => true,
        None => false,
    };
    paired && (who.via == Via::Loopback || !st.guard.lan_targets().is_empty())
}

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/events", get(events))
        .route("/api/now-playing", get(playing).put(report).delete(end))
        .with_state(state)
}

async fn events(State(st): State<Arc<AppState>>, Extension(who): Extension<Who>) -> Response {
    let live = &st.sync_client.live;
    let rx = live.notes.subscribe();
    let stop = live.stop.clone();
    let own_ui = who.via == Via::Loopback && !matches!(who.access, Some(Access::Device(_)));
    let watcher = own_ui.then(|| Watcher::new(&st));
    let stream = stream::unfold((rx, stop, watcher, st.clone(), who), |(mut rx, stop, watcher, st, who)| async move {
        let event = loop {
            let note = tokio::select! {
                _ = stop.cancelled() => return None,
                _ = tokio::time::sleep(TICK) => None,
                n = rx.recv() => Some(n),
            };
            if !may_listen(&st, &who) {
                return None;
            }
            // Paired browsers and other PCs hear nothing about the Hentais area.
            let here = who.via == Via::Loopback && who.access == Some(Access::Pc);
            match note {
                None => {}
                Some(Ok(Note::Lan)) if who.access != Some(Access::Pc) => {}
                Some(Ok(Note::Changed { areas, .. })) if !here && areas.contains(&hentai_lists::AREA) => {}
                Some(Ok(n)) => break n.event(),
                Some(Err(broadcast::error::RecvError::Lagged(_))) => {
                    let areas = AREAS.into_iter().filter(|a| here || *a != hentai_lists::AREA).collect();
                    break Note::Changed { areas, from: None }.event();
                }
                Some(Err(broadcast::error::RecvError::Closed)) => return None,
            }
        };
        Some((Ok::<_, Infallible>(event), (rx, stop, watcher, st, who)))
    });
    let mut res = Sse::new(stream).keep_alive(KeepAlive::new().interval(TICK)).into_response();
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

async fn playing(State(st): State<Arc<AppState>>, Extension(who): Extension<Who>) -> Json<Value> {
    Json(Value::Array(st.sync_client.live.list(&caller(&st, &who).0)))
}

async fn report(State(st): State<Arc<AppState>>, Extension(who): Extension<Who>, headers: HeaderMap, Json(body): Json<Shared>) -> ApiResult<StatusCode> {
    let live = &st.sync_client.live;
    let (key, name) = caller(&st, &who);
    // The app's own server passes on what kind of device it runs on; a browser is told by its user agent.
    let kind = name.as_ref().and_then(|_| known_kind(&body.kind)).unwrap_or_else(|| kind_of(&headers));
    let name = name.or_else(|| lock(&live.label).clone()).unwrap_or_else(crate::sync::hub_name);
    let item = body.item.clean().ok_or_else(|| ApiError::bad_request("'type' must be movie or tv, 'id' a TMDB id, times 0 or more"))?;
    live.report(&key, name, kind, item);
    Ok(StatusCode::NO_CONTENT)
}

async fn end(State(st): State<Arc<AppState>>, Extension(who): Extension<Who>) -> StatusCode {
    st.sync_client.live.end(&caller(&st, &who).0);
    StatusCode::NO_CONTENT
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(position: f64) -> Item {
        Item { media: "movie".into(), id: 7, season: None, episode: None, title: "A film".into(), poster: Some("/p.jpg".into()), position, duration: 100.0, paused: false }
    }

    /// Lets `by` pass for every report.
    fn pass(live: &Live, by: Duration) {
        for e in lock(&live.playing).here.values_mut() {
            e.at = e.at.checked_sub(by).unwrap();
            e.spread = e.spread.checked_sub(by).unwrap();
        }
    }

    #[test]
    fn playing_spreads_changes_and_runs_out() {
        let live = Live::new();
        live.report(HERE, "PC".into(), "pc", item(1.0));
        live.report("a", "Phone".into(), "phone", item(5.0));
        assert_eq!(*live.version.borrow(), 2);
        // Nothing new: the position moved as expected.
        pass(&live, Duration::from_secs(1));
        live.report("a", "Phone".into(), "phone", item(6.0));
        assert_eq!(*live.version.borrow(), 2);
        // A jump and a pause go out at once.
        live.report("a", "Phone".into(), "phone", item(60.0));
        live.report("a", "Phone".into(), "phone", Item { paused: true, ..item(60.0) });
        assert_eq!(*live.version.borrow(), 4);

        // A device hears of the others, never of itself.
        let heard = live.for_device("a");
        assert_eq!(heard.iter().map(|s| s.device.as_str()).collect::<Vec<_>>(), ["PC"]);
        let mine = live.list("a");
        assert_eq!(mine.iter().filter(|v| v["self"] == true).count(), 1);
        assert_eq!(mine.iter().find(|v| v["self"] == true).unwrap()["kind"], "phone");

        pass(&live, PLAYING_FOR);
        assert!(live.list(HERE).is_empty() && live.for_device("a").is_empty() && live.own().is_none());
    }

    #[test]
    fn a_report_is_checked() {
        assert!(item(1.0).clean().is_some());
        assert!(Item { media: "song".into(), ..item(1.0) }.clean().is_none());
        assert!(Item { id: 0, ..item(1.0) }.clean().is_none());
        assert!(item(f64::NAN).clean().is_none());
        assert_eq!(Item { poster: Some("javascript:1".into()), ..item(1.0) }.clean().unwrap().poster, None);
        let ua = |s: &str| kind_of(&HeaderMap::from_iter([(header::USER_AGENT, s.parse().unwrap())]));
        assert_eq!(ua("Mozilla/5.0 (Linux; Android 15) Mobile Safari"), "phone");
        assert_eq!(ua("Mozilla/5.0 (Linux; Android 15) Safari"), "tablet");
        assert_eq!(ua("Mozilla/5.0 (Windows NT 10.0)"), "pc");
    }
}

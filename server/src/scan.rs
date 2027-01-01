//! Provider scan (through the injected sniffer), capabilities and settings.

use std::{
    collections::{HashMap, HashSet},
    future::Future,
    hash::{Hash, Hasher},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Json,
    body::Bytes,
    extract::{Path, Query, State},
    http::StatusCode,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc};

use crate::{
    lock,
    api::{self, AppState, Source},
    db::{Db, Health, Outcome, Table, now_ms},
    error::{ApiError, ApiResult},
    hls::{self, Track, Variant},
    sniff::{Candidate, CandidateKind, Sniffer},
    stream::{self, StreamKind, StreamRow},
    stream_lookup::{Lookup, Resolved, Runtime},
};

const REUSE_MS: i64 = 6 * 60 * 60 * 1000;
/// Pages loading at the same time (default; the setting allows 2..=12, see [`Limits`]). More finish a scan sooner,
/// but pages that normally have a stream then fail to start more often (tried: 8, 10, 12; see docs/scan-speed.md).
const PARALLEL: usize = 10;
const PARALLEL_MIN: usize = 2;
const PARALLEL_MAX: usize = 12;
/// The default the surrounding app asked for (a phone: fewer than a PC); see [`set_host_default`].
static HOST_DEFAULT: std::sync::OnceLock<usize> = std::sync::OnceLock::new();

/// Range and default of `Settings.parallel` on this host.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Limits {
    min: usize,
    default: usize,
    max: usize,
}

impl Limits {
    /// From what the host app says; without it the desktop values (2..=12, default 10).
    fn of(host_default: Option<usize>, host_max: Option<usize>) -> Self {
        let max = host_max.map_or(PARALLEL_MAX, |m| m.clamp(PARALLEL_MIN, PARALLEL_MAX));
        Self { min: PARALLEL_MIN, default: host_default.unwrap_or(PARALLEL).clamp(PARALLEL_MIN, max), max }
    }

    fn clamp(&self, n: usize) -> usize {
        n.clamp(self.min, self.max)
    }
}

fn limits() -> Limits {
    Limits::of(HOST_DEFAULT.get().copied(), crate::host::get().map(|h| h.max_parallel))
}

/// The host app's default for pages loading at the same time. First call wins; before [`crate::bind`].
pub fn set_host_default(n: usize) {
    let _ = HOST_DEFAULT.set(n);
}
/// The sniffer gives up on its own after at most ~25 s, behind a Cloudflare check after 40 s; this
/// only guards against one that hangs.
const PROBE_LIMIT: Duration = Duration::from_secs(16);
/// A retry of a proven provider only starts with at least this much of its time limit left.
const RETRY_MIN: Duration = Duration::from_secs(2);
/// Hint when checking a found stream runs past the provider's time limit.
const LATE_CHECK: &str = "no stream within the scan time limit";
/// Choices for the time one provider gets (setting `source_seconds`); the last one is [`PROBE_LIMIT`].
const SOURCE_SECONDS: [u32; 4] = [4, 6, 12, 16];
/// A whole scan: every provider is through or cut off by then (streams show up within ~6 s; pages without the title
/// used to hold the scan for up to 80 s).
const SCAN_LIMIT: Duration = Duration::from_secs(20);
/// No new page opens later than this before [`SCAN_LIMIT`]: it could not finish.
const LAST_START: Duration = Duration::from_secs(4);
/// A provider without a stream in this many scans in a row is skipped ...
const SKIP_AFTER: u32 = 3;
/// ... and tried again once this much time has passed since its last try.
const RETEST_MS: i64 = 24 * 60 * 60 * 1000;
/// One that had a stream before is tried again sooner: a good provider is often only down for a moment, and a
/// day without it costs its resolution (the 4K source of a film) for that long.
const RETEST_PROVEN_MS: i64 = 60 * 60 * 1000;
/// After something less than a master playlist showed up (media playlist, plain mp4, DASH
/// manifest), wait this long for a master before settling for what there is.
const MP4_GRACE: Duration = Duration::from_secs(3);
/// Init/media segments are `video/mp4` too; a real film file is far bigger than one of those.
const MP4_MIN_BYTES: u64 = 30 * 1024 * 1024;
/// Request headers of the page that the upstream may check.
const KEEP_HEADERS: [&str; 5] = ["referer", "origin", "user-agent", "cookie", "authorization"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    Pending,
    Running,
    Ok,
    NoStream,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ScanResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    film_page: Option<String>,
    provider_id: String,
    name: String,
    status: Status,
    ms: Option<u64>,
    max_width: Option<u32>,
    max_height: Option<u32>,
    max_bandwidth: Option<u64>,
    variants: Vec<Variant>,
    audio: Vec<Track>,
    subtitles: Vec<Track>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    watchly_servers: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    watchly_active: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    watchly_caption: Option<String>,
    stream_id: Option<String>,
    kind: Option<StreamKind>,
    error: Option<String>,
    /// `scan_skipped` for a provider left out for now; other errors are `scan_failed` to the UI.
    #[serde(default)]
    error_code: Option<String>,
    /// Best height this provider ever delivered (any title), `null` when none is on record. The player waits for a
    /// provider that is still open and known for more than the best source found so far.
    #[serde(default)]
    known_height: Option<u32>,
    /// Picture quality in kbit/s as [`quality`] rates it: the automatic choice ranks by this, not by height alone.
    #[serde(default)]
    quality: Option<u64>,
}

impl ScanResult {
    fn pending(src: &Source) -> Self {
        Self {
            film_page: None,
            provider_id: src.id.clone(),
            name: src.name.clone(),
            status: Status::Pending,
            ms: None,
            max_width: None,
            max_height: None,
            max_bandwidth: None,
            variants: Vec::new(),
            audio: Vec::new(),
            subtitles: Vec::new(),
            watchly_servers: Vec::new(),
            watchly_active: None,
            watchly_caption: None,
            stream_id: None,
            kind: None,
            error: None,
            error_code: None,
            known_height: None,
            quality: None,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct ScanData {
    #[serde(skip)]
    running: bool,
    started_at: i64,
    finished_at: Option<i64>,
    /// Stopped before every provider was through: shown as it is, but never reused as the 6 h result.
    #[serde(default)]
    cancelled: bool,
    /// Halted with enough good sources (`stop_at`): the providers still `pending` are scanned on `more`.
    #[serde(default)]
    paused: bool,
    /// The height asked for with `stop_at`; `more` keeps the queue order that went with it.
    #[serde(default)]
    target_height: Option<u32>,
    results: Vec<ScanResult>,
}

impl ScanData {
    fn new(target_height: Option<u32>) -> Self {
        Self {
            running: false,
            started_at: now_ms(),
            finished_at: None,
            cancelled: false,
            paused: false,
            target_height,
            results: Vec::new(),
        }
    }

    fn body(&self) -> Value {
        let state = match (self.running, self.cancelled, self.paused) {
            (true, ..) => "running",
            (false, true, _) => "cancelled",
            (false, false, true) => "paused",
            (false, false, false) => "done",
        };
        json!({
            "state": state,
            "started_at": iso(self.started_at),
            "finished_at": self.finished_at.map(iso),
            "pending_count": self.results.iter().filter(|r| r.status == Status::Pending).count(),
            "target_height": self.target_height,
            "results": self.results,
        })
    }

    /// The halt rule of `stop_at`: two sources are checked and playable (one is the spare), and either the best
    /// reaches `target` or every provider that could reach it (`capable`, slots) is through.
    fn enough(&self, target: u32, capable: &[usize]) -> bool {
        let ok = || self.results.iter().filter(|r| r.status == Status::Ok);
        if ok().count() < 2 {
            return false;
        }
        ok().any(|r| r.max_height.unwrap_or(0) >= target)
            || capable.iter().all(|&slot| !matches!(self.results[slot].status, Status::Pending | Status::Running))
    }

    /// Whether `more` goes on with this scan: halted with providers left, or stopped early (the providers that were
    /// not through are scanned, the finished ones stay).
    fn resumable(&self) -> bool {
        !self.running && (self.paused || self.cancelled)
    }

    /// Whether `POST` answers with this scan instead of starting a new one.
    fn reusable(&self, force: bool) -> bool {
        self.running || (!force && !self.cancelled)
    }

    /// Running, or finished less than 6 h before `now`.
    fn fresh(&self, now: i64) -> bool {
        self.running || now - self.finished_at.unwrap_or(self.started_at) < REUSE_MS
    }
}

type Shared = Arc<Mutex<ScanData>>;

struct Entry {
    scan: Shared,
    /// The task driving the scan; aborting it drops every provider job (their pages close).
    task: tokio::task::AbortHandle,
}

pub struct Scans {
    map: Mutex<HashMap<String, Entry>>,
    /// `PARALLEL_MAX` permits; the ones above the setting are parked, so a change never cuts running pages short.
    slots: Arc<Semaphore>,
    parked: Arc<Mutex<Vec<OwnedSemaphorePermit>>>,
    want_parked: Arc<std::sync::atomic::AtomicUsize>,
}

impl Default for Scans {
    fn default() -> Self {
        let slots = Arc::new(Semaphore::new(PARALLEL_MAX));
        let parked = (0..PARALLEL_MAX - PARALLEL).filter_map(|_| slots.clone().try_acquire_owned().ok()).collect();
        Self {
            map: Mutex::new(HashMap::new()),
            slots,
            parked: Arc::new(Mutex::new(parked)),
            want_parked: Arc::new((PARALLEL_MAX - PARALLEL).into()),
        }
    }
}

impl Scans {
    /// Pages that may load at the same time from now on. Fewer: free slots are parked at once, busy ones as their
    /// page finishes. More: parked slots are released at once.
    pub fn set_parallel(&self, n: usize) {
        use std::sync::atomic::Ordering;
        let want = PARALLEL_MAX - limits().clamp(n);
        self.want_parked.store(want, Ordering::SeqCst);
        let mut parked = lock(&self.parked);
        parked.truncate(want);
        while parked.len() < want {
            match self.slots.clone().try_acquire_owned() {
                Ok(p) => parked.push(p),
                Err(_) => {
                    let (slots, parked, target) = (self.slots.clone(), self.parked.clone(), self.want_parked.clone());
                    tokio::spawn(async move {
                        while let Ok(p) = slots.clone().acquire_owned().await {
                            let mut list = lock(&parked);
                            if list.len() >= target.load(Ordering::SeqCst) {
                                break;
                            }
                            list.push(p);
                        }
                    });
                    break;
                }
            }
        }
    }

    /// Pages that may load at the same time right now.
    pub fn parallel(&self) -> usize {
        PARALLEL_MAX - lock(&self.parked).len()
    }

    /// Stops the running scan of `key` (`TitleRef::key`): its provider jobs are dropped, what is not through yet is
    /// reported as `scan_cancelled`, and the scan is stored as cancelled. The health of the providers that were
    /// through is already recorded by then. `false` when no scan of `key` is running.
    pub fn cancel(&self, db: &Db, key: &str) -> bool {
        let Some((scan, task)) = lock(&self.map).get(key).map(|e| (e.scan.clone(), e.task.clone())) else {
            return false;
        };
        let stored = {
            let mut d = lock(&scan);
            if !d.running {
                return false;
            }
            d.running = false;
            d.cancelled = true;
            d.paused = false;
            d.finished_at = Some(now_ms());
            for r in d.results.iter_mut().filter(|r| matches!(r.status, Status::Pending | Status::Running)) {
                if r.provider_id == "watchly" && r.stream_id.is_some() {
                    r.status = Status::Ok;
                    continue;
                }
                r.status = Status::Error;
                r.error = Some("scan cancelled".into());
                r.error_code = Some("scan_cancelled".into());
            }
            serde_json::to_string(&*d).unwrap_or_default()
        };
        task.abort();
        let _ = db.blob_put(Table::Scans, key, &stored);
        true
    }

    /// Stops every running scan, each like [`Scans::cancel`]; how many there were. For a host whose pages are all
    /// gone at once (the Android app in the background): what the open pages would report from then on says
    /// nothing about their providers, so it must not end up in a result or in the provider health.
    pub fn cancel_all(&self, db: &Db) -> usize {
        let keys: Vec<String> = lock(&self.map).keys().cloned().collect();
        keys.iter().filter(|key| self.cancel(db, key)).count()
    }

    /// Drops finished scans older than 6 h; they are no longer served anyway.
    fn prune(map: &mut HashMap<String, Entry>, now: i64) {
        map.retain(|_, e| lock(&e.scan).fresh(now));
    }
}

/// Stops the running scan of `key` (`TitleRef::key`) from anywhere in the server; see [`Scans::cancel`].
pub fn cancel(st: &AppState, key: &str) -> bool {
    st.scans.cancel(&st.db, key)
}

/// Stops every running scan; see [`Scans::cancel_all`].
pub fn cancel_all(st: &AppState) -> usize {
    st.scans.cancel_all(&st.db)
}

/// What a scan needs from the app (the tests run one without a whole `AppState`).
trait Host: Send + Sync + 'static {
    fn db(&self) -> &Db;
    fn scans(&self) -> &Scans;
    fn check_hls(&self, c: &Candidate, runtime: Option<Runtime>) -> impl Future<Output = Result<Tracks, String>> + Send;
    fn check_mp4(&self, c: &Candidate, runtime: Option<Runtime>) -> impl Future<Output = Result<(), String>> + Send;
    /// Drops a stream of the scan this one replaces.
    fn forget(&self, stream_id: &str) -> impl Future<Output = ()> + Send;
    /// The time one provider gets (setting `source_seconds`).
    fn probe_limit(&self) -> Duration {
        PROBE_LIMIT
    }
}

impl Host for AppState {
    fn db(&self) -> &Db {
        &self.db
    }
    fn scans(&self) -> &Scans {
        &self.scans
    }
    fn check_hls(&self, c: &Candidate, runtime: Option<Runtime>) -> impl Future<Output = Result<Tracks, String>> + Send {
        check_hls(self, c, runtime)
    }
    fn check_mp4(&self, c: &Candidate, runtime: Option<Runtime>) -> impl Future<Output = Result<(), String>> + Send {
        check_mp4(self, c, runtime)
    }
    fn forget(&self, stream_id: &str) -> impl Future<Output = ()> + Send {
        stream::forget(self, stream_id)
    }
    fn probe_limit(&self) -> Duration {
        load_settings(self).map_or(PROBE_LIMIT, |s| Duration::from_secs(s.source_seconds.into()))
    }
}

type Tracks = (Vec<Variant>, Vec<Track>, Vec<Track>);

/// Health outcomes of one run. A stream is recorded as soon as its provider is through; a failure only once
/// something else worked in the same run: with the network down (or a single provider re-scanned) "no stream"
/// says nothing about the provider.
struct Tally {
    multi: bool,
    any_ok: bool,
    held: Vec<(String, Outcome)>,
    /// `TitleRef::key` of the scan: a counted "no stream" also marks the title as missing at that provider.
    title: String,
}

impl Tally {
    fn add(&mut self, db: &Db, key: String, outcome: Outcome) {
        self.any_ok |= outcome.is_ok();
        self.held.push((key, outcome));
        let all = self.multi && self.any_ok;
        let (now, later): (Vec<_>, Vec<_>) = std::mem::take(&mut self.held).into_iter().partition(|(_, o)| all || o.is_ok());
        self.held = later;
        if !now.is_empty() {
            // The page loaded and showed nothing at all (no hint either): the title is not there.
            let gone: Vec<&str> = now
                .iter()
                .filter(|(_, o)| matches!(o, Err((false, None))))
                .filter_map(|(k, _)| k.split_once(':').map(|(_, id)| id))
                .collect();
            if !gone.is_empty() {
                mark_missing(db, &self.title, &gone);
            }
            let _ = db.health_record(&now);
        }
    }
}

/// How long "title not found at this provider" holds.
const MISSING_MS: i64 = 24 * 60 * 60 * 1000;
/// Settings blob: best height each provider ever delivered, keyed like the health table (`"movie:<provider>"`).
const HEIGHTS_KEY: &str = "scan_heights";
/// Guards the read-change-write of the two blobs below.
static NOTES: Mutex<()> = Mutex::new(());

/// Kept next to the scans: cleared with them, and dropped on start once a day old.
fn missing_key(title: &str) -> String {
    format!("missing:{title}")
}

/// Providers where `title` was not found less than 24 h ago, with the time of the mark.
fn missing(db: &Db, title: &str, now: i64) -> HashMap<String, i64> {
    let stored = db.blob_get(Table::Scans, &missing_key(title)).ok().flatten();
    let mut marks: HashMap<String, i64> = stored.and_then(|d| serde_json::from_str(&d).ok()).unwrap_or_default();
    marks.retain(|_, at| now - *at < MISSING_MS);
    marks
}

fn mark_missing(db: &Db, title: &str, ids: &[&str]) {
    let _guard = lock(&NOTES);
    let now = now_ms();
    let mut marks = missing(db, title, now);
    marks.extend(ids.iter().map(|id| (id.to_string(), now)));
    let _ = db.blob_put(Table::Scans, &missing_key(title), &serde_json::to_string(&marks).unwrap_or_default());
}

/// `force=1`: forgets the marks of `title`, or only the one of provider `only`.
fn unmark_missing(db: &Db, title: &str, only: Option<&str>) {
    let _guard = lock(&NOTES);
    let Some(id) = only else {
        let _ = db.blob_delete(Table::Scans, &missing_key(title));
        return;
    };
    let mut marks = missing(db, title, now_ms());
    if marks.remove(id).is_some() {
        let _ = db.blob_put(Table::Scans, &missing_key(title), &serde_json::to_string(&marks).unwrap_or_default());
    }
}

fn heights(db: &Db) -> HashMap<String, u32> {
    let stored = db.blob_get(Table::Settings, HEIGHTS_KEY).ok().flatten();
    stored.and_then(|d| serde_json::from_str(&d).ok()).unwrap_or_default()
}

/// Remembers the best height of a provider (0: a stream without a known height).
fn note_height(db: &Db, health_key: &str, height: u32) {
    let _guard = lock(&NOTES);
    let mut best = heights(db);
    if best.get(health_key).is_none_or(|old| *old < height) {
        best.insert(health_key.to_string(), height);
        let _ = db.blob_put(Table::Settings, HEIGHTS_KEY, &serde_json::to_string(&best).unwrap_or_default());
    }
}

fn title_missing(src: &Source) -> ScanResult {
    let mut r = ScanResult::pending(src);
    r.status = Status::NoStream;
    r.error = Some("skipped: this title was not found here in the last 24 hours".into());
    r.error_code = Some("title_missing".into());
    r
}

fn outcome(r: &ScanResult) -> Outcome {
    match r.status {
        Status::Ok => Ok(r.ms.unwrap_or(0)),
        _ => Err((r.status == Status::Error, r.error.clone())),
    }
}

/// `2026-11-20T18:04:05Z` from Unix milliseconds.
pub(crate) fn iso(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // civil-from-days (Howard Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

/// How a provider is treated in a full scan, in queue order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Plan {
    /// Had a stream in its last scan: first in line, and tried a second time if it has none now.
    Proven,
    /// Never scanned.
    Unknown,
    /// No stream in its last scan(s), but not often enough to skip it.
    Failing,
    /// Would be skipped, but its last try is a day old (an hour, if it ever had a stream): tried again at the end.
    Retest,
    /// No stream in the last `SKIP_AFTER` scans: not opened, reported with its last outcome.
    Skip,
}

fn plan(h: Option<&Health>, now: i64) -> Plan {
    match h {
        None => Plan::Unknown,
        Some(h) if h.fail_streak == 0 => Plan::Proven,
        Some(h) if h.fail_streak < SKIP_AFTER => Plan::Failing,
        Some(h) if now - h.last_try >= if h.avg_ms.is_some() { RETEST_PROVEN_MS } else { RETEST_MS } => Plan::Retest,
        Some(_) => Plan::Skip,
    }
}

/// Indexes into `ids` in the order the providers are scanned: by plan, proven ones fastest first,
/// otherwise in list order (the installed extensions' order). `tall`: proven providers known to reach the height
/// asked for with `stop_at`; they go before the other proven ones.
fn queue(ids: &[&str], health: &HashMap<String, Health>, now: i64, tall: &HashSet<&str>) -> Vec<(usize, Plan)> {
    let mut q: Vec<(usize, Plan, bool, i64)> = ids
        .iter()
        .enumerate()
        .map(|(i, id)| {
            let h = health.get(*id);
            let p = plan(h, now);
            let proven = p == Plan::Proven;
            let speed = if proven { h.and_then(|h| h.avg_ms).unwrap_or(0) } else { 0 };
            (i, p, proven && !tall.contains(id), speed)
        })
        .collect();
    q.sort_by_key(|&(i, p, short, speed)| (p, short, speed, i));
    q.into_iter().map(|(i, p, ..)| (i, p)).collect()
}

fn skipped(src: &Source, h: Option<&Health>) -> ScanResult {
    let mut r = ScanResult::pending(src);
    let (is_error, streak) = h.map_or((false, SKIP_AFTER), |h| (h.last_error, h.fail_streak));
    let why = match h.and_then(|h| h.last_reason.as_deref()) {
        Some(reason) if is_error => reason,
        _ if is_error => "not reachable",
        _ => "no stream",
    };
    r.status = if is_error { Status::Error } else { Status::NoStream };
    r.error = Some(format!("skipped: {why} in the last {streak} scans (tried again once a day)"));
    r.error_code = Some("scan_skipped".into());
    r
}

struct Job {
    slot: usize,
    src: Source,
    plan: Plan,
    /// Could reach the height asked for with `stop_at`: its best height so far does, or it has none on record and
    /// is not failing. The scan does not halt below that height before these are through.
    capable: bool,
}

/// What one run of a scan works through.
struct Work {
    jobs: Vec<Job>,
    /// Streams of the scan this one replaces.
    replaced: Vec<String>,
    health_prefix: String,
    /// `stop_at`: halt as soon as [`ScanData::enough`] holds for this height.
    halt: Option<u32>,
    /// The scan already has a stream from an earlier run (`more`): failures count from the start.
    had_ok: bool,
}

/// Results (in `sources` order) and jobs (in queue order) of a scan of all `sources` for `title`.
fn planned(
    db: &Db,
    title: &str,
    sources: Vec<Source>,
    health_prefix: &str,
    target: Option<u32>,
) -> ApiResult<(Vec<ScanResult>, Vec<Job>)> {
    let now = now_ms();
    let health = db.health_all(health_prefix)?;
    let best = heights(db);
    let best_of = |id: &str| best.get(&format!("{health_prefix}{id}")).copied();
    let known = |src: &Source, mut r: ScanResult| {
        r.known_height = best_of(&src.id).filter(|h| *h > 0);
        r
    };
    let mut results: Vec<ScanResult> = sources.iter().map(|s| known(s, ScanResult::pending(s))).collect();
    let gone = missing(db, title, now);
    let order = {
        let ids: Vec<&str> = sources.iter().map(|s| s.id.as_str()).collect();
        let tall: HashSet<&str> = match target {
            Some(t) => ids.iter().copied().filter(|id| best_of(id).is_some_and(|h| h >= t)).collect(),
            None => HashSet::new(),
        };
        queue(&ids, &health, now, &tall)
    };
    let mut sources: Vec<Option<Source>> = sources.into_iter().map(Some).collect();
    let mut jobs = Vec::new();
    for (slot, plan) in order {
        let Some(src) = sources[slot].take() else { continue };
        // A catalogue can miss one series while serving another through a different host.
        // Keep these providers at the back of the queue instead of suppressing all titles.
        let plan = if plan == Plan::Skip && src.lookup.is_some() { Plan::Retest } else { plan };
        if plan == Plan::Skip {
            results[slot] = known(&src, skipped(&src, health.get(&src.id)));
        } else if gone.contains_key(&src.id) {
            results[slot] = known(&src, title_missing(&src));
        } else {
            let capable = target.is_some_and(|t| match best_of(&src.id) {
                Some(h) => h >= t,
                None => matches!(plan, Plan::Proven | Plan::Unknown),
            });
            jobs.push(Job { slot, src, plan, capable });
        }
    }
    Ok((results, jobs))
}

/// How a scan of all providers is asked for.
struct Full {
    /// `force=1`: the "title missing" marks are dropped first.
    force: bool,
    /// `stop_at=<height>`.
    target: Option<u32>,
    replaced: Vec<String>,
}

/// Starts a scan of all `sources` as the scan of `key`.
fn start_full<H: Host>(
    host: &Arc<H>,
    sniffer: Arc<dyn Sniffer>,
    key: String,
    sources: Vec<Source>,
    health_prefix: String,
    ask: Full,
) -> ApiResult<Value> {
    if ask.force {
        unmark_missing(host.db(), &key, None);
    }
    let mut data = ScanData::new(ask.target);
    let (results, jobs) = planned(host.db(), &key, sources, &health_prefix, ask.target)?;
    data.results = results;
    let work = Work { jobs, replaced: ask.replaced, health_prefix, halt: ask.target, had_ok: false };
    Ok(launch(host.clone(), sniffer, key, data, work))
}

/// `more`: scans providers a paused scan left `pending` (the next `parallel` ones, or `all`) and keeps the rest of
/// its results. Still `paused` afterwards while some are left. A cancelled scan goes on the same way with the
/// providers that were not through (`scan_cancelled`).
fn resume<H: Host>(
    host: &Arc<H>,
    sniffer: Arc<dyn Sniffer>,
    key: String,
    old: &Shared,
    sources: Vec<Source>,
    health_prefix: String,
    all: bool,
) -> ApiResult<Value> {
    let mut data = lock(old).clone();
    data.cancelled = false;
    for r in data.results.iter_mut().filter(|r| r.error_code.as_deref() == Some("scan_cancelled")) {
        r.status = Status::Pending;
        r.error = None;
        r.error_code = None;
    }
    let (results, jobs) = planned(host.db(), &key, sources, &health_prefix, data.target_height)?;
    let open = |d: &ScanData, id: &str| d.results.iter().position(|r| r.provider_id == id && r.status == Status::Pending);
    // skipped by now (health, or the title is known to be missing there)
    for r in results.into_iter().filter(|r| r.status != Status::Pending) {
        if let Some(slot) = open(&data, &r.provider_id) {
            data.results[slot] = r;
        }
    }
    let mut jobs: Vec<Job> = jobs
        .into_iter()
        .filter_map(|mut j| {
            j.slot = open(&data, &j.src.id)?;
            Some(j)
        })
        .collect();
    let listed: HashSet<usize> = jobs.iter().map(|j| j.slot).collect();
    for (slot, r) in data.results.iter_mut().enumerate() {
        if r.status == Status::Pending && !listed.contains(&slot) {
            r.status = Status::Error;
            r.error = Some("provider is no longer listed".into());
        }
    }
    if !all {
        jobs.truncate(host.scans().parallel());
    }
    let had_ok = data.results.iter().any(|r| r.status == Status::Ok);
    let work = Work { jobs, replaced: Vec::new(), health_prefix, halt: None, had_ok };
    Ok(launch(host.clone(), sniffer, key, data, work))
}

type St = State<Arc<AppState>>;
type Params = Query<HashMap<String, String>>;

/// `GET /api/caps`: what this host can do. `external_player`: files the built-in player cannot play are handed to
/// another app; `open_folder`: a file manager can be opened on a download; `parallel_*`: see the scan settings.
pub async fn caps(State(st): St) -> Json<Value> {
    let host = crate::host::get().is_some();
    let l = limits();
    Json(json!({
        "sniffer": st.sniffer.is_some(),
        "external_player": host,
        "open_folder": !host,
        "parallel_min": l.min,
        "parallel_default": l.default,
        "parallel_max": l.max,
    }))
}

/// The running scan, or the last finished (or cancelled) one if it is younger than 6 h.
fn current(scans: &Scans, db: &Db, key: &str) -> ApiResult<Option<Shared>> {
    let now = now_ms();
    let fresh = |d: &ScanData| d.running || now - d.finished_at.unwrap_or(0) < REUSE_MS;
    let cached = lock(&scans.map).get(key).map(|e| e.scan.clone());
    if let Some(scan) = cached {
        let is_fresh = fresh(&lock(&scan));
        return Ok(is_fresh.then_some(scan));
    }
    let stored = db.blob_get(Table::Scans, key)?.and_then(|d| serde_json::from_str::<ScanData>(&d).ok());
    Ok(stored.filter(fresh).map(|d| Arc::new(Mutex::new(d))))
}

fn idle(st: &AppState, existing: Option<Shared>) -> Json<Value> {
    let mut body = match existing {
        Some(scan) => lock(&scan).body(),
        None => json!({ "state": "idle", "started_at": null, "finished_at": null, "results": [] }),
    };
    if st.sniffer.is_none() {
        body["state"] = json!("unavailable");
    }
    body["no_sources"] = json!(st.providers().is_empty());
    Json(body)
}

pub async fn get(State(st): St, Path((ty, id)): Path<(String, String)>, Query(q): Params) -> ApiResult<Json<Value>> {
    let t = api::title_ref(&ty, &id, &q)?;
    Ok(idle(&st, current(&st.scans, &st.db, &t.key())?))
}

/// `DELETE /api/scan/:type/:id`: stops the running scan (nothing happens without one) and answers with the scan as
/// it stands.
pub async fn stop(State(st): St, Path((ty, id)): Path<(String, String)>, Query(q): Params) -> ApiResult<Json<Value>> {
    let key = api::title_ref(&ty, &id, &q)?.key();
    cancel(&st, &key);
    Ok(idle(&st, current(&st.scans, &st.db, &key)?))
}

/// `POST /api/scan/:type/:id`. Without an installed stream extension it answers at once: no results, `no_sources`.
pub async fn start(
    State(st): St,
    Path((ty, id)): Path<(String, String)>,
    Query(q): Params,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let t = api::title_ref(&ty, &id, &q)?;
    if st.providers().is_empty() {
        let mut body = idle(&st, None).0;
        body["state"] = json!("done");
        return Ok((StatusCode::OK, Json(body)));
    }
    let (code, Json(mut body)) = start_scan(&st, &t, &q).await?;
    if body.get("no_sources").is_none() {
        body["no_sources"] = json!(false);
    }
    Ok((code, Json(body)))
}

async fn start_scan(st: &Arc<AppState>, t: &api::TitleRef, q: &HashMap<String, String>) -> ApiResult<(StatusCode, Json<Value>)> {
    let key = t.key();
    let existing = current(&st.scans, &st.db, &key)?;
    let Some(sniffer) = st.sniffer.clone() else {
        return Ok((StatusCode::OK, idle(st, existing)));
    };
    let force = q.get("force").is_some_and(|v| v == "1");
    let only = q.get("provider").filter(|_| force);
    // `stop_at=<height>`: halt once two sources are there and the best reaches that height.
    let target = q.get("stop_at").and_then(|v| v.parse::<u32>().ok()).filter(|h| *h > 0);
    // `more=1` / `more=all`: go on with a paused or cancelled scan.
    let more = q.get("more").map(String::as_str).filter(|_| !force);
    let paused = existing.clone().filter(|scan| {
        let d = lock(scan);
        more.is_some() && d.resumable()
    });
    if let Some(scan) = &existing
        && paused.is_none()
    {
        let d = lock(scan);
        if d.reusable(force) {
            return Ok((StatusCode::ACCEPTED, Json(d.body())));
        }
    }

    let mut sources = api::build_sources(st, t).await?;
    if let Some(server) = q.get("watchly_server") {
        if only.map(String::as_str) != Some("watchly") || !crate::sniff::SERVERS.contains(&server.as_str()) {
            return Err(ApiError::bad_request("invalid Watchly server"));
        }
        if let Some(src) = sources.iter_mut().find(|s| s.id == "watchly" && s.url.starts_with("https://watchly.bz/")) {
            // Fragment is local to the scan webview, never sent to the website.
            src.url.push('#');
            src.url.push_str(server);
        }
    }
    let health_prefix = format!("{}:", t.kind.as_str());
    if let Some(old) = paused {
        let body = resume(st, sniffer, key, &old, sources, health_prefix, more == Some("all"))?;
        return Ok((StatusCode::ACCEPTED, Json(body)));
    }
    let mut replaced = Vec::new();
    match (&existing, only) {
        // `provider=<id>` re-scans one provider and keeps the other results.
        (Some(old), Some(pid)) => {
            let mut data = lock(old).clone();
            let src = sources
                .into_iter()
                .find(|s| &s.id == pid)
                .ok_or_else(|| ApiError::bad_request("unknown provider"))?;
            let slot = match data.results.iter().position(|r| &r.provider_id == pid) {
                Some(i) => i,
                None => {
                    data.results.push(ScanResult::pending(&src));
                    data.results.len() - 1
                }
            };
            let previous = &mut data.results[slot];
            if q.contains_key("watchly_server") && previous.status == Status::Ok {
                // Keep the old stream playable until the requested server is verified.
                previous.status = Status::Pending;
            } else {
                replaced.extend(previous.stream_id.take());
                let known = previous.known_height;
                *previous = ScanResult::pending(&src);
                previous.known_height = known;
            }
            // asked for by name: never skipped, and no longer "missing" for this title
            unmark_missing(&st.db, &key, Some(pid.as_str()));
            let jobs = vec![Job { slot, src, plan: Plan::Unknown, capable: false }];
            let work = Work { jobs, replaced, health_prefix, halt: None, had_ok: false };
            Ok((StatusCode::ACCEPTED, Json(launch(st.clone(), sniffer, key, data, work))))
        }
        _ => {
            if let Some(old) = &existing {
                replaced.extend(lock(old).results.iter().filter_map(|r| r.stream_id.clone()));
            }
            let body = start_full(st, sniffer, key, sources, health_prefix, Full { force, target, replaced })?;
            Ok((StatusCode::ACCEPTED, Json(body)))
        }
    }
}

/// Makes `data` the running scan of `key` and starts its jobs.
fn launch<H: Host>(host: Arc<H>, sniffer: Arc<dyn Sniffer>, key: String, mut data: ScanData, work: Work) -> Value {
    data.running = true;
    data.paused = false;
    data.finished_at = None;
    let body = data.body();
    let scan = Arc::new(Mutex::new(data));
    let mut map = lock(&host.scans().map);
    Scans::prune(&mut map, now_ms());
    let task = tokio::spawn(run(host.clone(), sniffer, key.clone(), scan.clone(), work));
    map.insert(key, Entry { scan, task: task.abort_handle() });
    body
}

async fn run<H: Host>(host: Arc<H>, sniffer: Arc<dyn Sniffer>, key: String, scan: Shared, work: Work) {
    let Work { jobs, replaced, health_prefix, halt, had_ok } = work;
    for id in replaced {
        host.forget(&id).await;
    }
    let tally = Tally { multi: jobs.len() > 1, any_ok: had_ok, held: Vec::new(), title: key.clone() };
    let tally = Arc::new(Mutex::new(tally));
    let capable: Vec<usize> = jobs.iter().filter(|j| j.capable).map(|j| j.slot).collect();
    let enough = |scan: &Shared| halt.is_some_and(|target| lock(scan).enough(target, &capable));
    let mut opened: Vec<(usize, String)> = Vec::new();
    let mut halted = false;
    let deadline = Instant::now() + SCAN_LIMIT;
    let probe_limit = host.probe_limit();

    // Dropped with this task (a cancelled scan): that aborts every job, and a dropped job closes its page.
    // The pages loading at once are the wave: a slot only frees when a provider is through, and that is when the
    // halt rule is looked at, before the next page opens.
    let mut tasks = tokio::task::JoinSet::new();
    // Providers not opened yet: a retry only gets a slot when nobody waits for one, so every provider gets its turn.
    let waiting = Arc::new(std::sync::atomic::AtomicUsize::new(jobs.len()));
    for job in jobs {
        // Past the last start the providers left stay `pending` (the scan ends `paused`, `more` goes on with them).
        let slot = tokio::time::timeout_at((deadline - LAST_START).into(), host.scans().slots.clone().acquire_owned());
        let Ok(Ok(permit)) = slot.await else { break };
        if enough(&scan) {
            halted = true;
            break;
        }
        waiting.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
        let (host, sniffer, scan, tally, waiting) = (host.clone(), sniffer.clone(), scan.clone(), tally.clone(), waiting.clone());
        let health_key = format!("{health_prefix}{}", job.src.id);
        opened.push((job.slot, health_key.clone()));
        tasks.spawn(async move {
            let _permit = permit;
            {
                let mut d = lock(&scan);
                if !d.running {
                    return;
                }
                d.results[job.slot].status = Status::Running;
            }
            // the time limit is per provider: a retry only gets what is left of it
            let until = deadline.min(Instant::now() + probe_limit);
            let mut result = ScanResult::pending(&job.src);
            probe(host.as_ref(), sniffer.as_ref(), &job.src, &mut result, until, probe_limit).await;
            if job.plan == Plan::Proven
                && result.status == Status::NoStream
                && deadline > Instant::now() + LAST_START
                && until > Instant::now() + RETRY_MIN
                && waiting.load(std::sync::atomic::Ordering::Relaxed) == 0
            {
                // It had a stream last time, and pages do fail to get going now and then (they
                // nearly always work when loaded on their own): one more try.
                result = ScanResult::pending(&job.src);
                probe(host.as_ref(), sniffer.as_ref(), &job.src, &mut result, until, probe_limit).await;
            }
            let mut d = lock(&scan);
            if !d.running || d.results[job.slot].status != Status::Running {
                return; // cancelled or halted meanwhile
            }
            let previous = &mut d.results[job.slot];
            if previous.stream_id.is_some() && previous.provider_id == "watchly"
                && (result.status != Status::Ok || result.watchly_active.as_deref() != job.src.url.split_once('#').map(|(_, name)| name))
            {
                previous.status = Status::Ok;
                previous.error_code = Some("watchly_unavailable".into());
                return;
            }
            // Recorded at once and under the lock: it survives a cancel, and whoever sees the result (or the
            // end of the scan) can rely on the next scan seeing it too.
            if result.status == Status::Ok {
                note_height(host.db(), &health_key, result.max_height.unwrap_or(0));
            }
            lock(&tally).add(host.db(), health_key, outcome(&result));
            result.known_height = d.results[job.slot].known_height.max(result.max_height.filter(|h| *h > 0));
            d.results[job.slot] = result;
        });
        // The sniffer starts its pages one after the other; give this one time to get in line so
        // that they start in queue order.
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    while !halted && tasks.join_next().await.is_some() {
        halted = enough(&scan);
    }
    if halted {
        // Enough is there: the pages still loading close, and their providers wait for `more` like the rest.
        {
            let mut d = lock(&scan);
            if !d.running {
                return; // cancelled meanwhile
            }
            for (slot, _) in &opened {
                if d.results[*slot].status == Status::Running {
                    d.results[*slot].status = Status::Pending;
                }
            }
        }
        tasks.shutdown().await;
    }
    let stored = {
        let mut d = lock(&scan);
        if !d.running {
            return; // cancelled meanwhile
        }
        // a provider task that died must not stay "running" forever
        for (slot, health_key) in opened {
            let r = &mut d.results[slot];
            if r.status == Status::Running || (!halted && r.status == Status::Pending) {
                r.status = Status::Error;
                r.error = Some("scan task failed".into());
                lock(&tally).add(host.db(), health_key, outcome(r));
            }
        }
        d.running = false;
        d.paused = d.results.iter().any(|r| r.status == Status::Pending);
        d.finished_at = Some(now_ms());
        serde_json::to_string(&*d).unwrap_or_default()
    };
    let _ = host.db().blob_put(Table::Scans, &key, &stored);
}

struct Found {
    kind: StreamKind,
    candidate: Candidate,
    ms: u64,
    variants: Vec<Variant>,
    audio: Vec<Track>,
    subtitles: Vec<Track>,
}

async fn probe<H: Host>(st: &H, sniffer: &dyn Sniffer, src: &Source, out: &mut ScanResult, deadline: Instant, probe_limit: Duration) {
    let t0 = Instant::now();
    // Resolve only when this provider gets a scan slot. A slow catalogue must
    // never delay the first results from other providers or extend the deadline.
    let resolved = if let Some(lookup) = src.lookup {
        let limit = (t0 + probe_limit).min(deadline);
        match tokio::time::timeout_at(limit.into(), lookup.resolve(&src.url)).await {
            Ok(Ok(url)) => url,
            Ok(Err(reason)) => {
                out.status = Status::NoStream;
                out.error = Some(reason.into());
                return;
            }
            Err(_) => {
                out.status = Status::NoStream;
                out.error = Some("catalogue lookup timed out".into());
                out.error_code = Some("scan_timeout".into());
                return;
            }
        }
    } else {
        Resolved { sources: vec![src.url.clone()], runtime: None }
    };
    let limit = (t0 + probe_limit).min(deadline);
    let mut pages = resolved.sources.into_iter().peekable();
    while let Some(url) = pages.next() {
        if src.lookup == Some(Lookup::KellerKino) {
            out.film_page = Some(url.clone());
        }
        let remaining = limit.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            out.status = Status::NoStream;
            out.error_code = Some("scan_timeout".into());
            out.error = Some("provider timed out".into());
            break;
        }
        // Allow time for a second HUHU host if the first one stalls.
        let end = if pages.peek().is_some() && remaining > Duration::from_secs(12) {
            limit - Duration::from_secs(7)
        } else {
            limit
        };
        probe_page(st, sniffer, src, out, t0, end, url, resolved.runtime).await;
        if out.status == Status::Ok || pages.peek().is_none() || limit.saturating_duration_since(Instant::now()) < Duration::from_secs(2) {
            break;
        }
        *out = ScanResult::pending(src);
    }
}

async fn probe_page<H: Host>(st: &H, sniffer: &dyn Sniffer, src: &Source, out: &mut ScanResult,
    t0: Instant, limit: Instant, url: String, runtime: Option<Runtime>) {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut task = Some(tokio::spawn(sniffer.sniff(url, tx)));
    let mut seen = HashSet::new();
    let watchly = src.id == "watchly" && src.url.starts_with("https://watchly.bz/");
    let mut metadata = None;
    let mut found: Option<Found> = None;
    let mut settle_at: Option<Instant> = None;
    let mut hint: Option<String> = None;
    let mut timed_out = false;

    loop {
        let until = settle_at.unwrap_or(limit).min(limit);
        let Ok(next) = tokio::time::timeout_at(until.into(), rx.recv()).await else {
            if found.is_none() && settle_at.is_none() {
                hint = hint.or(Some("no stream within the scan time limit".into()));
                timed_out = true;
            }
            break;
        };
        let Some(c) = next else {
            // the sniffer ended on its own: page failure or its time is up
            if found.is_none()
                && let Some(t) = task.take()
                && let Ok(Err(e)) = t.await
            {
                out.status = Status::Error;
                out.error = Some(e);
                return;
            }
            break;
        };
        if let CandidateKind::Watchly(info) = c.kind {
            if watchly {
                metadata = Some(info);
                if found.is_some() { break; }
            }
            continue;
        }
        if !seen.insert(c.url.clone()) {
            continue;
        }
        let ms = t0.elapsed().as_millis() as u64;
        match c.kind {
            CandidateKind::Hls => match tokio::time::timeout_at(limit.into(), st.check_hls(&c, runtime)).await.unwrap_or_else(|_| Err(LATE_CHECK.into())) {
                Ok((variants, audio, subtitles)) => {
                    let master = variants.iter().any(|v| v.bandwidth.is_some() || v.height.is_some());
                    // A bare media playlist beats a plain file, but a master may still follow it.
                    if master || !matches!(&found, Some(f) if f.kind == StreamKind::Hls) {
                        found = Some(Found { kind: StreamKind::Hls, candidate: c, ms, variants, audio, subtitles });
                    }
                    if master {
                        if !watchly || metadata.is_some() { break; }
                        // The site may start a default master before the selected server responds.
                        // Retain the last verified master if the menu or subtitles never load.
                        settle_at = Some(Instant::now() + Duration::from_secs(8));
                        continue;
                    }
                    if watchly && found.as_ref().is_some_and(|f| f.variants.iter().any(|v| v.height.is_some())) {
                        continue;
                    }
                    settle_at.get_or_insert(Instant::now() + MP4_GRACE);
                }
                Err(e) => hint = Some(e),
            },
            CandidateKind::Mp4 if found.is_none() => match tokio::time::timeout_at(limit.into(), st.check_mp4(&c, runtime)).await.unwrap_or_else(|_| Err(LATE_CHECK.into())) {
                Ok(()) => {
                    let single = Variant { width: None, height: None, bandwidth: None, codecs: None };
                    found = Some(Found {
                        kind: StreamKind::Mp4,
                        candidate: c,
                        ms,
                        variants: vec![single],
                        audio: Vec::new(),
                        subtitles: Vec::new(),
                    });
                    settle_at = Some(Instant::now() + MP4_GRACE);
                }
                Err(e) => hint = Some(e),
            },
            CandidateKind::Mp4 | CandidateKind::Watchly(_) => {}
            CandidateKind::Dash => {
                hint.get_or_insert_with(|| "provider only offers a DASH stream (not supported)".into());
                // These pages may advertise DASH long before HLS or MP4 loads.
                if src.lookup.is_none() {
                    settle_at.get_or_insert(Instant::now() + MP4_GRACE);
                }
            }
        }
    }
    drop(rx); // tells the sniffer to close its page

    let Some(f) = found else {
        out.status = Status::NoStream;
        out.error = hint.or_else(|| src.lookup.map(|_| "no playable source on the matched page".to_owned()));
        // The page gave no answer in time: not the same as a provider without the film.
        if out.film_page.is_some() {
            out.error_code = Some("manual_film_page".into());
        } else if timed_out {
            out.error_code = Some("scan_timeout".into());
        }
        return;
    };
    let row = StreamRow {
        id: new_id(&src.url),
        url: f.candidate.url,
        headers: kept(&f.candidate.headers),
        kind: f.kind,
    };
    let saved = serde_json::to_string(&row)
        .map_err(|_| ApiError::internal("could not encode stream"))
        .and_then(|data| st.db().blob_put(Table::Streams, &row.id, &data));
    if saved.is_err() {
        out.status = Status::Error;
        out.error = Some("could not store the stream".into());
        return;
    }
    out.status = Status::Ok;
    out.ms = Some(f.ms);
    out.max_width = f.variants.first().and_then(|v| v.width);
    // 3840x1600 (a wide film) is 4K, as releases name it: the class follows the width too.
    out.max_height = f.variants.first().and_then(|v| class_height(v.width, v.height));
    out.quality = quality(&f.variants);
    out.max_bandwidth = f.variants.iter().filter_map(|v| v.bandwidth).max();
    out.variants = f.variants;
    out.audio = f.audio;
    out.subtitles = f.subtitles;
    if let Some(info) = metadata {
        out.watchly_caption = crate::subs::save_watchly(&row.id, &info).await;
        out.watchly_servers = info.servers;
        out.watchly_active = Some(info.active);
    }
    out.film_page = None;
    out.stream_id = Some(row.id);
    out.kind = Some(f.kind);
}

/// Resolution class of a picture: the height, or what the width stands for at 16:9 when that is more (3840x1600 is 2160).
fn class_height(width: Option<u32>, height: Option<u32>) -> Option<u32> {
    let from_width = width.map(|w| w * 9 / 16);
    let raw = match (height, from_width) {
        (Some(h), Some(w)) => Some(h.max(w)),
        (h, w) => h.or(w),
    };
    // A scope encode a few pixels short of the width (3832x1600) is still that class: snap up within 5 %. Anything
    // else in between is the class below (2422x1362 plays as 1080p): only the standard steps are named.
    const CLASSES: [u32; 5] = [2160, 1440, 1080, 720, 480];
    raw.map(|r| {
        CLASSES
            .into_iter()
            .find(|c| r <= *c && r * 100 >= c * 95)
            .or_else(|| CLASSES.into_iter().find(|c| r >= *c))
            .unwrap_or(r)
    })
}

/// Kbit/s past which a resolution class shows no more detail; more bits only count from a higher class.
fn useful_kbps(class: u32) -> u64 {
    match class {
        2160.. => u64::MAX,
        1440.. => 16_000,
        1080.. => 10_000,
        720.. => 5_000,
        480.. => 2_500,
        _ => 1_200,
    }
}

/// Typical kbit/s of a class, for a variant whose playlist names no bitrate.
fn typical_kbps(class: u32) -> u64 {
    match class {
        2160.. => 15_000,
        1440.. => 9_000,
        1080.. => 6_000,
        720.. => 3_000,
        480.. => 1_500,
        _ => 800,
    }
}

/// Real picture quality of a stream: the best variant's bitrate, counted up to what its resolution can show.
/// A 4K at 9 Mbit/s so rates below a 1080p at 12 Mbit/s; without a bitrate the resolution decides. `None` when
/// neither is known (a plain file).
fn quality(variants: &[Variant]) -> Option<u64> {
    variants
        .iter()
        .filter_map(|v| {
            let class = class_height(v.width, v.height);
            match (v.bandwidth, class) {
                (Some(b), c) => Some((b / 1000).min(useful_kbps(c.unwrap_or(1080)))),
                (None, Some(c)) => Some(typical_kbps(c)),
                (None, None) => None,
            }
        })
        .max()
}

fn kept(headers: &[(String, String)]) -> Vec<(String, String)> {
    headers.iter().filter(|(k, _)| KEEP_HEADERS.contains(&k.to_ascii_lowercase().as_str())).cloned().collect()
}

/// Fetches the candidate the way the proxy will and reads its tracks.
async fn check_hls(st: &AppState, c: &Candidate, runtime: Option<Runtime>) -> Result<Tracks, String> {
    let headers = kept(&c.headers);
    let base = reqwest::Url::parse(&c.url).map_err(|_| "captured URL is not a playlist".to_string())?;
    let body = playlist(st, &headers, &base).await?;
    if !hls::is_playlist(&body) {
        return Err("captured URL is not a playlist".into());
    }
    // A playlist alone proves little: some hosts hand it out but refuse every segment ("expired" at once on
    // some CDNs). The stream only counts once the server gets the first piece of picture as well.
    match hls::parse_master(&body) {
        Some(m) => {
            let first = m.variants.first().ok_or("playlist has no variants or segments")?;
            let media_url = base.join(&first.uri).map_err(|_| "variant URL is not valid".to_string())?;
            let media = playlist(st, &headers, &media_url).await?;
            check_segments(st, &headers, &media_url, &media, runtime).await?;
            Ok((m.variants.into_iter().map(|v| v.info).collect(), m.audio, m.subtitles))
        }
        None if !hls::parse_media(&body).is_empty() => {
            check_segments(st, &headers, &base, &body, runtime).await?;
            Ok((vec![Variant { width: None, height: None, bandwidth: None, codecs: None }], Vec::new(), Vec::new()))
        }
        None => Err("playlist has no variants or segments".into()),
    }
}

async fn playlist(st: &AppState, headers: &[(String, String)], url: &reqwest::Url) -> Result<String, String> {
    if !crate::guard::outbound_url_ok(url) {
        return Err("playlist URL is not allowed".into());
    }
    let resp = st
        .streams
        .request(headers, url.as_str(), None)
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .map_err(|_| "playlist not reachable from the server".to_string())?;
    if !resp.status().is_success() {
        return Err(format!("playlist answered HTTP {} to the server", resp.status().as_u16()));
    }
    resp.text().await.map_err(|_| "playlist transfer failed".to_string())
}

/// Some hosts return HTTP 200 and a tiny WebP in place of video. A real first segment
/// can still be followed by placeholders. Limit the second check to image-labelled VOD.
async fn check_segments(st: &AppState, headers: &[(String, String)], base: &reqwest::Url, media: &str, runtime: Option<Runtime>) -> Result<(), String> {
    let segments = hls::parse_media(media);
    if let Some(expected) = runtime {
        let seconds = segments.last().map(|s| s.start + s.duration);
        expected.check(seconds)?;
    }
    let first = segments.first().ok_or("playlist has no variants or segments")?;
    if probe_segment(st, headers, base, first).await?
        && let Some(middle) = follow_up_segment(&segments, media)
    {
        probe_segment(st, headers, base, middle).await?;
    }
    Ok(())
}

fn follow_up_segment<'a>(segments: &'a [hls::Segment], media: &str) -> Option<&'a hls::Segment> {
    if !media.lines().any(|line| line.trim() == "#EXT-X-ENDLIST") {
        return None;
    }
    let first = segments.first()?;
    let middle = &segments[segments.len() / 2];
    (middle.uri != first.uri && middle.range.is_none() && first.range.is_none()).then_some(middle)
}

async fn probe_segment(st: &AppState, headers: &[(String, String)], base: &reqwest::Url, seg: &hls::Segment) -> Result<bool, String> {
    let url = base.join(&seg.uri).map_err(|_| "segment URL is not valid".to_string())?;
    if !crate::guard::outbound_url_ok(&url) {
        return Err("segment URL is not allowed".into());
    }
    let resp = st
        .streams
        .request(headers, url.as_str(), Some("bytes=0-1023"))
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .map_err(|_| "segment not reachable from the server".to_string())?;
    check_segment_reply(resp).await
}

/// Only reject a complete small WebP. Image MIME types alone also occur on playable streams.
async fn check_segment_reply(mut resp: reqwest::Response) -> Result<bool, String> {
    if !resp.status().is_success() {
        return Err(format!("segment answered HTTP {} to the server", resp.status().as_u16()));
    }
    let image = resp
        .headers()
        .get("content-type")
        .and_then(|h| h.to_str().ok())
        .is_some_and(|t| t.to_ascii_lowercase().starts_with("image/"));
    const LIMIT: usize = 256;
    let mut buf = [0; LIMIT];
    let mut len = 0;
    while let Some(chunk) = resp.chunk().await.map_err(|_| "segment transfer failed".to_string())? {
        if chunk.len() > LIMIT - len {
            return Ok(image);
        }
        buf[len..len + chunk.len()].copy_from_slice(&chunk);
        len += chunk.len();
    }
    if len == 0 {
        return Err("empty video segment".into());
    }
    if len >= 12
        && &buf[..4] == b"RIFF"
        && &buf[8..12] == b"WEBP"
        && u32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]) as usize == len - 8
    {
        return Err("video segment is a WebP placeholder".into());
    }
    Ok(image)
}

async fn check_mp4(st: &AppState, c: &Candidate, runtime: Option<Runtime>) -> Result<(), String> {
    let range = if runtime.is_some() { "bytes=0-65535" } else { "bytes=0-0" };
    let mut resp = st
        .streams
        .request(&kept(&c.headers), &c.url, Some(range))
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .map_err(|_| "file not reachable from the server".to_string())?;
    if !resp.status().is_success() {
        return Err(format!("file answered HTTP {} to the server", resp.status().as_u16()));
    }
    let header = |n: &str| resp.headers().get(n).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let total = header("content-range")
        .rsplit('/')
        .next()
        .and_then(|t| t.parse::<u64>().ok())
        .or_else(|| header("content-length").parse().ok())
        .unwrap_or(0);
    if !header("content-type").starts_with("video/") || total < MP4_MIN_BYTES {
        return Err("mp4 request is not a full video file".into());
    }
    if let Some(expected) = runtime {
        let mut head = Vec::new();
        while head.len() < 65536 {
            let Some(bytes) = resp.chunk().await.map_err(|_| "cannot read MP4 header")? else { break };
            head.extend_from_slice(&bytes[..bytes.len().min(65536 - head.len())]);
            if head.len() >= 1024 && head[..head.len()-32].windows(4).any(|w| w == b"mvhd") { break; }
        }
        let mut duration = crate::container::read("mp4", &head, &[]).duration;
        if duration.is_some_and(|v| v <= 0.0) && resp.status() == reqwest::StatusCode::OK && total > head.len() as u64
            && head.windows(4).any(|w| w == b"sidx") {
            // A DASH initialization fragment can claim the length of the entire track.
            return Err("DASH index is not a standalone video".into());
        }
        if duration.is_none() && matches!(expected, Runtime::Episode(_)) {
            let mut tail = st.streams.request(&kept(&c.headers), &c.url, Some("bytes=-262144"))
                .timeout(Duration::from_secs(3)).send().await.map_err(|_| "cannot verify episode length")?;
            if tail.status() == reqwest::StatusCode::PARTIAL_CONTENT {
                let mut bytes = Vec::new();
                while let Some(chunk) = tail.chunk().await.map_err(|_| "cannot read MP4 trailer")? {
                    if bytes.len() + chunk.len() > 262144 { break; }
                    bytes.extend_from_slice(&chunk);
                }
                duration = crate::container::read("mp4", &bytes, &[]).duration;
            }
        }
        expected.check(duration)?;
    }
    Ok(())
}

pub(crate) fn new_id(seed: &str) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut h = std::collections::hash_map::DefaultHasher::new();
    seed.hash(&mut h);
    std::time::SystemTime::now().hash(&mut h);
    COUNTER.fetch_add(1, Ordering::Relaxed).hash(&mut h);
    format!("{:016x}", h.finish())
}

// ---------- settings ----------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Filter {
    pub min_height: u32,
    pub audio_lang: String,
    pub sort: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Settings {
    pub filter: Filter,
    pub prefetch_minutes: u32,
    /// Provider pages loading at the same time during a scan (2..=12, a phone: 2..=4).
    #[serde(default = "default_parallel")]
    pub parallel: u32,
    /// Ids of the stream providers turned off; every other one (also one added by an update) is asked.
    #[serde(default)]
    pub providers_off: Vec<String>,
    /// Seconds one provider gets before the scan moves on (4, 6, 12 or 16).
    #[serde(default = "default_source_seconds")]
    pub source_seconds: u32,
}

fn default_source_seconds() -> u32 {
    PROBE_LIMIT.as_secs() as u32
}

/// Keeps only known ids, once each; refuses a list that turns every provider off.
fn check_providers_off(off: &mut Vec<String>, all: &[api::Provider]) -> ApiResult<()> {
    off.retain(|id| all.iter().any(|p| &p.id == id));
    off.sort();
    off.dedup();
    if !all.is_empty() && off.len() >= all.len() {
        return Err(ApiError::bad_request("at least one website must stay on"));
    }
    Ok(())
}

/// `GET /api/providers`: every stream website with what it has (movies, shows) and whether it is on.
pub async fn providers_list(State(st): St) -> ApiResult<Json<Value>> {
    let off = load_settings(&st)?.providers_off;
    let list: Vec<Value> = st
        .providers()
        .into_iter()
        .map(|p| {
            json!({
                "id": p.id,
                "name": p.name,
                "no_ads": p.no_ads,
                "movie": !p.movie.is_empty(),
                "tv": !p.tv.is_empty(),
                "on": !off.contains(&p.id),
            })
        })
        .collect();
    Ok(Json(json!(list)))
}

fn default_parallel() -> u32 {
    limits().default as u32
}

impl Settings {
    /// With `parallel` inside what this host allows (a value from another device, or from before a limit changed).
    fn fit(mut self, l: Limits) -> Self {
        self.parallel = l.clamp(self.parallel as usize) as u32;
        self
    }
}

/// Stored settings; without a stored `parallel` the host's default.
fn parse_settings(stored: Option<&str>, l: Limits) -> Settings {
    #[derive(Deserialize)]
    struct Stored {
        filter: Filter,
        prefetch_minutes: u32,
        parallel: Option<u32>,
        #[serde(default)]
        providers_off: Vec<String>,
        #[serde(default = "default_source_seconds")]
        source_seconds: u32,
    }
    match stored.and_then(|d| serde_json::from_str::<Stored>(d).ok()) {
        Some(s) => {
            let parallel = s.parallel.unwrap_or(l.default as u32);
            let providers_off = s.providers_off;
            let source_seconds = if SOURCE_SECONDS.contains(&s.source_seconds) { s.source_seconds } else { default_source_seconds() };
            Settings { filter: s.filter, prefetch_minutes: s.prefetch_minutes, parallel, providers_off, source_seconds }.fit(l)
        }
        None => Settings { parallel: l.default as u32, ..Settings::default() },
    }
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            filter: Filter { min_height: 0, audio_lang: "any".into(), sort: "quality".into() },
            prefetch_minutes: 10,
            parallel: default_parallel(),
            providers_off: Vec::new(),
            source_seconds: default_source_seconds(),
        }
    }
}

const SETTINGS_KEY: &str = "settings";

pub fn load_settings(st: &AppState) -> ApiResult<Settings> {
    Ok(parse_settings(st.db.blob_get(Table::Settings, SETTINGS_KEY)?.as_deref(), limits()))
}

pub async fn settings_get(State(st): St) -> ApiResult<Json<Settings>> {
    load_settings(&st).map(Json)
}

pub async fn settings_put(State(st): St, body: Bytes) -> ApiResult<StatusCode> {
    let s: Settings =
        serde_json::from_slice(&body).map_err(|e| ApiError::bad_request(format!("invalid Settings body: {e}")))?;
    // Out of this host's range (a page with another device's value): moved into it, the rest is still saved.
    let mut s = s.fit(limits());
    check_providers_off(&mut s.providers_off, &st.providers())?;
    if ![0, 480, 720, 1080, 2160].contains(&s.filter.min_height) {
        return Err(ApiError::bad_request("filter.min_height must be 0, 480, 720, 1080 or 2160"));
    }
    if !["any", "de", "en"].contains(&s.filter.audio_lang.as_str()) {
        return Err(ApiError::bad_request("filter.audio_lang must be 'any', 'de' or 'en'"));
    }
    if !["quality", "bitrate", "speed"].contains(&s.filter.sort.as_str()) {
        return Err(ApiError::bad_request("filter.sort must be 'quality', 'bitrate' or 'speed'"));
    }
    if !(1..=120).contains(&s.prefetch_minutes) {
        return Err(ApiError::bad_request("prefetch_minutes must be between 1 and 120"));
    }
    if !SOURCE_SECONDS.contains(&s.source_seconds) {
        return Err(ApiError::bad_request("source_seconds must be 4, 6, 12 or 16"));
    }
    let data = serde_json::to_string(&s).map_err(|_| ApiError::internal("could not encode settings"))?;
    st.db.blob_put(Table::Settings, SETTINGS_KEY, &data)?;
    st.scans.set_parallel(s.parallel as usize);
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::{Plan, RETEST_MS, RETEST_PROVEN_MS, SKIP_AFTER, Status, plan, queue, skipped};

    fn segment_reply(status: u16, mime: &str, data: Vec<u8>) -> reqwest::Response {
        axum::http::Response::builder().status(status).header("Content-Type", mime).body(data).unwrap().into()
    }

    #[tokio::test]
    async fn webp_placeholders_do_not_make_a_playable_stream() {
        let mut image = vec![0; 72];
        image[..12].copy_from_slice(b"RIFF@\0\0\0WEBP");
        for (status, mime) in [(200, "image/webp"), (206, "application/octet-stream")] {
            let error = super::check_segment_reply(segment_reply(status, mime, image.clone())).await.unwrap_err();
            assert!(error.contains("WebP"));
        }
    }

    #[tokio::test]
    async fn segment_probe_preserves_video_and_http_errors() {
        use super::check_segment_reply as check;
        assert!(check(segment_reply(200, "image/png", vec![0; 1024])).await.unwrap());
        assert!(!check(segment_reply(206, "video/mp2t", vec![0x47; 188])).await.unwrap());
        assert!(check(segment_reply(200, "video/mp2t", vec![])).await.is_err());
        assert!(check(segment_reply(403, "text/plain", vec![0])).await.unwrap_err().contains("403"));
    }

    #[test]
    fn only_probe_a_distinct_middle_segment_of_complete_vod() {
        let media = "#EXTM3U\n#EXTINF:4,\na.ts\n#EXTINF:4,\nb.ts\n#EXTINF:4,\nc.ts\n";
        let mut parts = crate::hls::parse_media(media);
        assert!(super::follow_up_segment(&parts, media).is_none());
        let vod = format!("{media}#EXT-X-ENDLIST\n");
        assert_eq!(super::follow_up_segment(&parts, &vod).unwrap().uri, "b.ts");
        assert!(super::follow_up_segment(&parts[..1], &vod).is_none());
        parts[1].range = Some((8192, 512));
        assert!(super::follow_up_segment(&parts, &vod).is_none());
    }

    fn v(width: u32, height: u32, kbps: Option<u64>) -> crate::hls::Variant {
        crate::hls::Variant { width: Some(width), height: Some(height), bandwidth: kbps.map(|k| k * 1000), codecs: None }
    }

    /// The choice rule: a 4K with less bitrate than a 1080p loses to it; resolution counts when the bitrate fits.
    #[test]
    fn quality_ranks_by_real_picture() {
        use super::quality;
        let thin_4k = quality(&[v(3840, 2160, Some(9_348)), v(1920, 1080, Some(9_000))]);
        let full_1080 = quality(&[v(1920, 1080, Some(12_000))]);
        let wide_4k = quality(&[v(3840, 1600, Some(16_153)), v(1920, 800, Some(6_168))]);
        let low_1080 = quality(&[v(1920, 1080, Some(5_000))]);
        assert!(thin_4k < full_1080, "a thin 4K loses to a 1080p with more bits");
        assert!(wide_4k > full_1080, "a 3840x1600 at 16 Mbit/s is 4K and wins");
        assert!(thin_4k > low_1080, "a 4K with more bits than the 1080p wins");
        // a 720p does not win with bits its resolution cannot show
        assert!(quality(&[v(1280, 720, Some(15_000))]) < full_1080);
        // without a bitrate the resolution decides
        assert!(quality(&[v(3840, 2160, None)]) > quality(&[v(1920, 1080, None)]));
        assert_eq!(quality(&[crate::hls::Variant { width: None, height: None, bandwidth: None, codecs: None }]), None);
        assert_eq!(super::class_height(Some(3840), Some(1600)), Some(2160));
        assert_eq!(super::class_height(Some(3832), Some(1600)), Some(2160));
        assert_eq!(super::class_height(None, Some(1362)), Some(1080));
        assert_eq!(super::class_height(Some(2422), Some(1362)), Some(1080));
        assert_eq!(super::class_height(Some(1920), Some(1036)), Some(1080));
        assert_eq!(super::class_height(None, Some(720)), Some(720));
    }
    use crate::{api::Source, db::Health};

    const NOW: i64 = 10 * RETEST_MS;

    fn ok(avg_ms: i64) -> Health {
        Health { avg_ms: Some(avg_ms), last_try: NOW - 1000, ..Health::default() }
    }

    fn failed(streak: u32, age_ms: i64) -> Health {
        Health { fail_streak: streak, last_try: NOW - age_ms, ..Health::default() }
    }

    #[test]
    fn plan_by_fail_streak_and_age() {
        assert_eq!(plan(None, NOW), Plan::Unknown);
        assert_eq!(plan(Some(&ok(900)), NOW), Plan::Proven);
        assert_eq!(plan(Some(&failed(1, 1000)), NOW), Plan::Failing);
        assert_eq!(plan(Some(&failed(SKIP_AFTER - 1, 5 * RETEST_MS)), NOW), Plan::Failing);
        assert_eq!(plan(Some(&failed(SKIP_AFTER, 1000)), NOW), Plan::Skip);
        assert_eq!(plan(Some(&failed(SKIP_AFTER + 4, RETEST_MS - 1)), NOW), Plan::Skip);
        assert_eq!(plan(Some(&failed(SKIP_AFTER, RETEST_MS)), NOW), Plan::Retest);
        // one that had a stream before comes back after an hour
        let proven = |age| crate::db::Health { avg_ms: Some(900), ..failed(SKIP_AFTER, age) };
        assert_eq!(plan(Some(&proven(RETEST_PROVEN_MS - 1)), NOW), Plan::Skip);
        assert_eq!(plan(Some(&proven(RETEST_PROVEN_MS)), NOW), Plan::Retest);
    }

    #[test]
    fn queue_order() {
        let ids = ["new_a", "slow", "dead", "failing", "fast", "new_b", "retest"];
        let health = HashMap::from([
            ("slow".to_string(), ok(9000)),
            ("fast".to_string(), ok(400)),
            ("dead".to_string(), failed(SKIP_AFTER, 1000)),
            ("failing".to_string(), failed(1, 1000)),
            ("retest".to_string(), failed(SKIP_AFTER, 2 * RETEST_MS)),
        ]);
        // "slow" is known to reach the height asked for: before the other proven one
        let tall: Vec<&str> = queue(&ids, &health, NOW, &HashSet::from(["slow", "failing"])).into_iter().map(|(i, _)| ids[i]).collect();
        assert_eq!(tall, ["slow", "fast", "new_a", "new_b", "failing", "retest", "dead"]);
        let order: Vec<(&str, Plan)> = queue(&ids, &health, NOW, &HashSet::new()).into_iter().map(|(i, p)| (ids[i], p)).collect();
        assert_eq!(
            order,
            [
                ("fast", Plan::Proven),
                ("slow", Plan::Proven),
                ("new_a", Plan::Unknown),
                ("new_b", Plan::Unknown),
                ("failing", Plan::Failing),
                ("retest", Plan::Retest),
                ("dead", Plan::Skip),
            ]
        );
    }

    #[test]
    fn queue_without_health_keeps_list_order() {
        let ids = ["a", "b", "c"];
        let order: Vec<usize> = queue(&ids, &HashMap::new(), NOW, &HashSet::new()).into_iter().map(|(i, _)| i).collect();
        assert_eq!(order, [0, 1, 2]);
    }

    #[test]
    fn skipped_result_keeps_the_last_outcome() {
        let src = Source { id: "x".into(), name: "X".into(), no_ads: false, lookup: None, url: "https://x.example/1".into() };
        let r = skipped(&src, Some(&failed(SKIP_AFTER, 1000)));
        assert_eq!(r.status, Status::NoStream);
        assert_eq!(r.error.as_deref(), Some("skipped: no stream in the last 3 scans (tried again once a day)"));

        let offline = Health { last_error: true, last_reason: Some("provider host not found".into()), ..failed(5, 1000) };
        let r = skipped(&src, Some(&offline));
        assert_eq!(r.status, Status::Error);
        assert_eq!(
            r.error.as_deref(),
            Some("skipped: provider host not found in the last 5 scans (tried again once a day)")
        );
        assert!(r.stream_id.is_none());
    }

    #[test]
    fn iso_dates() {
        assert_eq!(super::iso(0), "1970-01-01T00:00:00Z");
        assert_eq!(super::iso(1_795_197_845_000), "2026-11-20T18:04:05Z");
        assert_eq!(super::iso(951_782_400_000), "2000-02-29T00:00:00Z");
    }

    #[tokio::test]
    async fn parallel_setting_resizes_without_cutting_running_pages() {
        let s = super::Scans::default();
        assert_eq!(s.parallel(), 10);
        s.set_parallel(12);
        assert_eq!(s.parallel(), 12);
        s.set_parallel(1);
        assert_eq!(s.parallel(), 2, "clamped to the minimum");
        s.set_parallel(2);
        assert_eq!(s.parallel(), 2, "the minimum itself is taken");
        s.set_parallel(4);
        // Four pages busy, then down to 4 is already true; up to 6 frees two slots at once.
        let busy: Vec<_> = (0..4).map(|_| s.slots.clone().try_acquire_owned().unwrap()).collect();
        s.set_parallel(6);
        assert_eq!(s.slots.available_permits(), 2);
        // Down to 4 while six are busy: the slots park as soon as pages finish.
        let more: Vec<_> = (0..2).map(|_| s.slots.clone().try_acquire_owned().unwrap()).collect();
        s.set_parallel(4);
        drop(more);
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert_eq!(s.parallel(), 4);
        assert_eq!(s.slots.available_permits(), 0);
        drop(busy);
    }

    #[test]
    fn parallel_limits_come_from_the_host() {
        use super::{Limits, Settings, parse_settings};
        let pc = Limits::of(None, None);
        assert_eq!((pc.min, pc.default, pc.max), (2, 10, 12));
        let phone = Limits::of(Some(3), Some(4));
        assert_eq!((phone.min, phone.default, phone.max), (2, 3, 4));
        assert_eq!(Limits::of(Some(9), Some(4)).default, 4, "never above the host's maximum");

        let with = |parallel: u32, l: Limits| Settings { parallel, ..Settings::default() }.fit(l).parallel;
        assert_eq!(with(2, phone), 2, "2 is allowed");
        assert_eq!(with(1, phone), 2, "1 is raised to the minimum");
        assert_eq!(with(1, pc), 2);
        assert_eq!(with(10, phone), 4);
        assert_eq!(with(12, pc), 12);

        // Nothing stored, or settings from before `parallel`: the host's default.
        assert_eq!(parse_settings(None, phone).parallel, 3);
        assert_eq!(parse_settings(None, pc).parallel, 10);
        let old = r#"{"filter":{"min_height":720,"audio_lang":"de","sort":"speed"},"prefetch_minutes":5}"#;
        let s = parse_settings(Some(old), phone);
        assert_eq!((s.parallel, s.filter.min_height, s.prefetch_minutes), (3, 720, 5));
        // A stored value stays, inside the host's range.
        let stored = |n: u32| format!(r#"{{"filter":{{"min_height":0,"audio_lang":"any","sort":"quality"}},"prefetch_minutes":10,"parallel":{n}}}"#);
        assert_eq!(parse_settings(Some(&stored(2)), phone).parallel, 2);
        assert_eq!(parse_settings(Some(&stored(1)), phone).parallel, 2);
        assert_eq!(parse_settings(Some(&stored(10)), phone).parallel, 4);
    }

    #[test]
    fn turned_off_providers_are_saved_and_skipped() {
        use super::{Limits, Settings, check_providers_off, parse_settings};
        use crate::api::{Provider, enabled};
        let p = |id: &str, tv: &str| Provider { id: id.into(), name: id.to_uppercase(), no_ads: false, lookup: None, movie: "m/{tmdb}".into(), tv: tv.into() };
        let all = vec![p("a", "t/{tmdb}"), p("b", ""), p("c", "t/{tmdb}")];
        let l = Limits::of(None, None);

        // Settings from before the switch: every provider on.
        let old = r#"{"filter":{"min_height":0,"audio_lang":"any","sort":"quality"},"prefetch_minutes":10,"parallel":4}"#;
        assert!(parse_settings(Some(old), l).providers_off.is_empty());
        assert_eq!(enabled(&all, &[]).count(), 3);

        // Unknown ids (a provider removed by an update) and doubles are dropped; the rest is stored and read back.
        let mut off = vec!["c".to_owned(), "gone".to_owned(), "c".to_owned()];
        check_providers_off(&mut off, &all).unwrap();
        assert_eq!(off, ["c"]);
        let s = Settings { providers_off: off, ..Settings::default() };
        let back = parse_settings(Some(&serde_json::to_string(&s).unwrap()), l);
        assert_eq!(back.providers_off, ["c"]);
        let ids: Vec<&str> = enabled(&all, &back.providers_off).map(|p| p.id.as_str()).collect();
        assert_eq!(ids, ["a", "b"], "c is skipped, a provider added later (b here) stays on");

        // Not every one may be off.
        let mut every = vec!["a".to_owned(), "b".to_owned(), "c".to_owned()];
        assert!(check_providers_off(&mut every, &all).is_err());
    }

    // ---------- whole scans against a sniffer that only counts its open pages ----------

    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

    use super::*;

    struct TestHost {
        db: Db,
        scans: Scans,
    }

    impl Host for TestHost {
        fn db(&self) -> &Db {
            &self.db
        }
        fn scans(&self) -> &Scans {
            &self.scans
        }
        async fn check_hls(&self, _: &Candidate, _: Option<crate::stream_lookup::Runtime>) -> Result<Tracks, String> {
            let master = Variant { width: Some(1920), height: Some(1080), bandwidth: Some(5_000_000), codecs: None };
            Ok((vec![master], Vec::new(), Vec::new()))
        }
        async fn check_mp4(&self, _: &Candidate, _: Option<crate::stream_lookup::Runtime>) -> Result<(), String> {
            Err("no file".into())
        }
        async fn forget(&self, _: &str) {}
    }

    /// The page behaves as its URL says: `fast` shows a playlist at once, `dead` does not load, `none` ends
    /// without a stream, `late` does the same once `go` is set, `gone` is closed under the scan once `go` is set
    /// (the Android app in the background: all scans are cancelled, then the page reports an error), anything else
    /// stays open until the scan lets go of it.
    #[derive(Default)]
    struct Pages {
        open: Arc<AtomicUsize>,
        /// Every page opened so far, by URL.
        log: Mutex<Vec<String>>,
        go: Arc<std::sync::atomic::AtomicBool>,
        /// For `gone` pages: whose scans to cancel.
        host: Mutex<Option<Arc<TestHost>>>,
    }

    impl Pages {
        /// The providers opened since the last call.
        fn opened(&self) -> Vec<String> {
            let urls = std::mem::take(&mut *lock(&self.log));
            urls.iter().map(|u| u.trim_start_matches("https://").trim_end_matches(".example/1").to_string()).collect()
        }
    }

    struct OpenPage(Arc<AtomicUsize>);

    impl Drop for OpenPage {
        fn drop(&mut self) {
            self.0.fetch_sub(1, SeqCst);
        }
    }

    impl Sniffer for Pages {
        fn sniff(&self, url: String, out: mpsc::UnboundedSender<Candidate>) -> crate::sniff::SniffFuture {
            self.open.fetch_add(1, SeqCst);
            lock(&self.log).push(url.clone());
            let page = OpenPage(self.open.clone());
            let go = self.go.clone();
            let host = lock(&self.host).clone();
            Box::pin(async move {
                let _page = page;
                if url.contains("gone") {
                    while !go.load(SeqCst) {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                    if let Some(host) = host {
                        host.scans.cancel_all(&host.db);
                    }
                    return Err("scan aborted: app in background".to_string());
                }
                if url.contains("late") {
                    while !go.load(SeqCst) && !out.is_closed() {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                    return Ok(());
                }
                if url.contains("dead") {
                    return Err("page did not load".to_string());
                }
                if url.contains("none") {
                    return Ok(());
                }
                if url.contains("fast") {
                    let _ = out.send(Candidate { url: format!("{url}/master.m3u8"), kind: CandidateKind::Hls, headers: Vec::new() });
                }
                out.closed().await;
                Ok(())
            })
        }
    }

    fn setup() -> (Arc<TestHost>, Arc<Pages>) {
        let db = Db::open(std::path::Path::new(":memory:")).expect("in-memory db");
        (Arc::new(TestHost { db, scans: Scans::default() }), Arc::new(Pages::default()))
    }

    /// Starts a scan of the providers `ids` the way `start` does.
    fn begin(host: &Arc<TestHost>, pages: &Arc<Pages>, key: &str, ids: &[&str]) -> Shared {
        let sources = sources(ids);
        let mut data = ScanData::new(None);
        data.results = sources.iter().map(ScanResult::pending).collect();
        let jobs = sources.into_iter().enumerate().map(|(slot, src)| Job { slot, src, plan: Plan::Unknown, capable: false }).collect();
        let work = Work { jobs, replaced: Vec::new(), health_prefix: "movie:".to_string(), halt: None, had_ok: false };
        launch(host.clone(), pages.clone(), key.to_string(), data, work);
        lock(&host.scans.map)[key].scan.clone()
    }

    fn sources(ids: &[&str]) -> Vec<Source> {
        ids.iter()
            .map(|id| Source { id: id.to_string(), name: id.to_string(), no_ads: false, lookup: None, url: format!("https://{id}.example/1") })
            .collect()
    }

    /// `POST /api/scan` for all providers `ids`, the way `start` does it (`stop_at` = `target`).
    fn full(host: &Arc<TestHost>, pages: &Arc<Pages>, key: &str, ids: &[&str], target: Option<u32>, force: bool) -> Shared {
        let ask = Full { force, target, replaced: Vec::new() };
        start_full(host, pages.clone(), key.to_string(), sources(ids), "movie:".to_string(), ask).expect("scan starts");
        lock(&host.scans.map)[key].scan.clone()
    }

    /// `POST /api/scan?more=1` (or `more=all`) on the paused scan of `key`.
    fn more(host: &Arc<TestHost>, pages: &Arc<Pages>, key: &str, ids: &[&str], all: bool) -> Shared {
        let old = current(&host.scans, &host.db, key).unwrap().expect("a scan");
        assert!(lock(&old).paused);
        resume(host, pages.clone(), key.to_string(), &old, sources(ids), "movie:".to_string(), all).expect("scan goes on");
        lock(&host.scans.map)[key].scan.clone()
    }

    const TWELVE_SLOW: [&str; 12] =
        ["fast_a", "fast_b", "slow_1", "slow_2", "slow_3", "slow_4", "slow_5", "slow_6", "slow_7", "slow_8", "slow_9", "slow_10"];
    const TWELVE_LATE: [&str; 12] =
        ["fast_a", "fast_b", "late_1", "late_2", "late_3", "late_4", "late_5", "late_6", "late_7", "late_8", "late_9", "late_10"];
    const TWELVE_NONE: [&str; 12] =
        ["fast_a", "fast_b", "none_1", "none_2", "none_3", "none_4", "none_5", "none_6", "none_7", "none_8", "none_9", "none_10"];

    fn count(scan: &Shared, status: Status) -> usize {
        lock(scan).results.iter().filter(|r| r.status == status).count()
    }

    #[tokio::test]
    async fn source_time_limit_cuts_a_slow_page() {
        let (host, pages) = setup();
        let src = sources(&["slow_1"]).remove(0);
        let mut result = ScanResult::pending(&src);
        let t0 = Instant::now();
        probe(host.as_ref(), pages.as_ref(), &src, &mut result, t0 + SCAN_LIMIT, Duration::from_secs(1)).await;
        let took = t0.elapsed();
        assert!(took >= Duration::from_millis(900) && took < Duration::from_secs(4), "cut after the set second: {took:?}");
        assert!(result.status != Status::Ok, "no stream from a page that never shows one");
        until("the page is closed", || pages.open.load(SeqCst) == 0).await;

        // stored value: old settings get today's 16 s, an unknown one falls back to it
        let l = limits();
        let old = r#"{"filter":{"min_height":0,"audio_lang":"any","sort":"quality"},"prefetch_minutes":10}"#;
        assert_eq!(parse_settings(Some(old), l).source_seconds, 16);
        assert_eq!(Settings::default().source_seconds, PROBE_LIMIT.as_secs() as u32);
        let odd = r#"{"filter":{"min_height":0,"audio_lang":"any","sort":"quality"},"prefetch_minutes":10,"source_seconds":99}"#;
        assert_eq!(parse_settings(Some(odd), l).source_seconds, 16);
        let six = Settings { source_seconds: 6, ..Settings::default() };
        assert_eq!(parse_settings(Some(&serde_json::to_string(&six).unwrap()), l).source_seconds, 6);
    }

    #[tokio::test]
    async fn stop_at_halts_in_the_first_wave() {
        let (host, pages) = setup();
        let scan = full(&host, &pages, "movie:10", &TWELVE_SLOW, Some(1080), false);
        until("the scan halts", || !lock(&scan).running).await;
        until("the open pages are closed", || pages.open.load(SeqCst) == 0).await;

        let opened = pages.opened();
        assert!(opened.len() >= 2 && opened.len() <= PARALLEL, "only the first wave was opened: {opened:?}");
        let d = lock(&scan);
        let body = d.body();
        assert_eq!(body["state"], "paused");
        assert_eq!(body["pending_count"], 10);
        assert_eq!(body["target_height"], 1080);
        assert!(d.paused && d.finished_at.is_some() && d.reusable(false), "kept as the result of this title");
        assert!(d.results[..2].iter().all(|r| r.status == Status::Ok && r.stream_id.is_some()));
        assert!(d.results[2..].iter().all(|r| r.status == Status::Pending && r.error_code.is_none()));
        let health = host.db.health_all("movie:").unwrap();
        assert_eq!(health.len(), 2, "only the providers that were through have an outcome");
        assert_eq!(heights(&host.db)["movie:fast_a"], 1080);
        // the same after a restart, from the database
        drop(d);
        lock(&host.scans.map).clear();
        let stored = current(&host.scans, &host.db, "movie:10").unwrap().expect("stored");
        assert_eq!(lock(&stored).body()["state"], "paused");
    }

    #[tokio::test]
    async fn more_opens_only_the_pending_providers() {
        let (host, pages) = setup();
        host.scans.set_parallel(4);
        let scan = full(&host, &pages, "movie:11", &TWELVE_LATE, Some(1080), false);
        until("the scan halts", || !lock(&scan).running).await;
        assert!(pages.opened().len() <= 4, "a wave is as many pages as load at once");
        assert_eq!(lock(&scan).body()["pending_count"], 10);
        pages.go.store(true, SeqCst);

        // the next wave
        let scan = more(&host, &pages, "movie:11", &TWELVE_LATE, false);
        assert_eq!(lock(&scan).body()["state"], "running");
        until("the wave is through", || !lock(&scan).running).await;
        assert_eq!(pages.opened(), ["late_1", "late_2", "late_3", "late_4"]);
        assert_eq!(lock(&scan).body()["state"], "paused");
        assert_eq!(lock(&scan).body()["pending_count"], 6);
        assert_eq!(count(&scan, Status::NoStream), 4);

        // the rest
        let scan = more(&host, &pages, "movie:11", &TWELVE_LATE, true);
        until("the rest is through", || !lock(&scan).running).await;
        assert_eq!(pages.opened(), ["late_5", "late_6", "late_7", "late_8", "late_9", "late_10"]);
        let d = lock(&scan);
        assert_eq!(d.body()["state"], "done");
        assert_eq!(d.body()["pending_count"], 0);
        assert!(d.results[..2].iter().all(|r| r.status == Status::Ok && r.stream_id.is_some()), "the streams stay");
        assert!(d.results[2..].iter().all(|r| r.status == Status::NoStream));
    }

    #[tokio::test]
    async fn without_stop_at_every_provider_is_scanned() {
        let (host, pages) = setup();
        let scan = full(&host, &pages, "movie:12", &TWELVE_NONE, None, false);
        until("the scan ends", || !lock(&scan).running).await;
        let mut opened = pages.opened();
        opened.sort_unstable();
        let mut all = TWELVE_NONE.to_vec();
        all.sort_unstable();
        assert_eq!(opened, all);
        let body = lock(&scan).body();
        assert_eq!(body["state"], "done");
        assert_eq!(body["pending_count"], 0);
        assert!(body["target_height"].is_null());
        assert_eq!((count(&scan, Status::Ok), count(&scan, Status::NoStream)), (2, 10));
    }

    #[tokio::test]
    async fn title_missing_is_remembered_per_title() {
        let (host, pages) = setup();
        let ids = ["fast", "none_a"];
        let scan = full(&host, &pages, "movie:13", &ids, None, false);
        until("the scan ends", || !lock(&scan).running).await;
        assert_eq!(pages.opened().len(), 2);
        assert_eq!(lock(&scan).results[1].status, Status::NoStream);
        assert!(lock(&scan).results[1].error_code.is_none());

        // the same title again: the provider without it is not opened
        let scan = full(&host, &pages, "movie:13", &ids, None, false);
        until("the scan ends", || !lock(&scan).running).await;
        assert_eq!(pages.opened(), ["fast"]);
        {
            let d = lock(&scan);
            assert_eq!(d.body()["state"], "done");
            assert_eq!(d.results[1].status, Status::NoStream);
            assert_eq!(d.results[1].error_code.as_deref(), Some("title_missing"));
        }
        assert_eq!(host.db.health_all("movie:").unwrap()["none_a"].fail_streak, 1, "a skip is not another failure");

        // another title: scanned there
        let scan = full(&host, &pages, "movie:14", &ids, None, false);
        until("the scan ends", || !lock(&scan).running).await;
        assert_eq!(pages.opened().len(), 2);

        // force=1 lifts the mark
        let scan = full(&host, &pages, "movie:13", &ids, None, true);
        until("the scan ends", || !lock(&scan).running).await;
        assert_eq!(pages.opened().len(), 2);
        assert!(lock(&scan).results[1].error_code.is_none());

        // a mark older than 24 h no longer counts
        let old = now_ms() - MISSING_MS - 1;
        host.db.blob_put(Table::Scans, &missing_key("movie:13"), &json!({ "none_a": old }).to_string()).unwrap();
        assert!(missing(&host.db, "movie:13", now_ms()).is_empty());
    }

    #[tokio::test]
    async fn a_hit_below_the_target_height_does_not_halt() {
        let (host, pages) = setup();
        // nothing on record: every provider might reach 2160, so all of them are tried
        let scan = full(&host, &pages, "movie:15", &TWELVE_NONE, Some(2160), false);
        until("the scan ends", || !lock(&scan).running).await;
        assert_eq!(pages.opened().len(), 12);
        assert_eq!(lock(&scan).body()["state"], "done");
        assert_eq!(count(&scan, Status::Ok), 2);
        assert!(lock(&scan).results.iter().all(|r| r.max_height.unwrap_or(0) < 2160));
    }

    #[tokio::test]
    async fn halts_below_the_target_once_no_provider_can_reach_it() {
        let (host, pages) = setup();
        let scan = full(&host, &pages, "movie:16", &TWELVE_NONE, None, false);
        until("the scan ends", || !lock(&scan).running).await;
        pages.opened();

        // Now on record: the two with a stream top out at 1080, the others are failing. Two sources are enough.
        let ids: Vec<&str> = TWELVE_NONE.iter().rev().copied().collect();
        let scan = full(&host, &pages, "movie:17", &ids, Some(2160), false);
        until("the scan halts", || !lock(&scan).running).await;
        let opened = pages.opened();
        assert!(opened[..2].iter().all(|id| id.starts_with("fast")), "proven providers go first: {opened:?}");
        assert!(opened.len() < 12);
        let d = lock(&scan);
        assert_eq!(d.body()["state"], "paused");
        assert_eq!(count_of(&d, Status::Ok), 2);
        assert_eq!(d.body()["pending_count"], 12 - opened.len());
    }

    fn count_of(d: &ScanData, status: Status) -> usize {
        d.results.iter().filter(|r| r.status == status).count()
    }

    async fn until(what: &str, mut done: impl FnMut() -> bool) {
        for _ in 0..300 {
            if done() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("timed out waiting until {what}");
    }

    #[tokio::test]
    async fn cancel_drops_open_jobs_and_keeps_finished_health() {
        let (host, pages) = setup();
        let scan = begin(&host, &pages, "movie:1", &["fast", "dead", "slow_a", "slow_b"]);
        let status = |i: usize| lock(&scan).results[i].status;
        until("fast and dead are through", || status(0) == Status::Ok && status(1) == Status::Error).await;
        until("only the slow pages are open", || {
            pages.open.load(SeqCst) == 2 && status(2) == Status::Running && status(3) == Status::Running
        })
        .await;

        assert!(host.scans.cancel(&host.db, "movie:1"));
        let t0 = Instant::now();
        until("the open pages are closed", || pages.open.load(SeqCst) == 0).await;
        assert!(t0.elapsed() < Duration::from_secs(1), "pages close within a second");
        until("the slots are free", || host.scans.slots.available_permits() == PARALLEL).await;

        let health = host.db.health_all("movie:").unwrap();
        assert_eq!(health["fast"].fail_streak, 0);
        assert!(health["fast"].avg_ms.is_some());
        assert_eq!(health["dead"].fail_streak, 1, "a failure counts: another provider had a stream");
        assert!(!health.contains_key("slow_a") && !health.contains_key("slow_b"), "not through: no outcome");

        {
            let d = lock(&scan);
            assert!(!d.running && d.cancelled && d.finished_at.is_some());
            assert_eq!(d.body()["state"], "cancelled");
            assert!(d.results[0].stream_id.is_some(), "the stream found so far stays");
            for r in &d.results[2..] {
                assert_eq!(r.status, Status::Error);
                assert_eq!(r.error_code.as_deref(), Some("scan_cancelled"));
            }
        }
        assert!(!host.scans.cancel(&host.db, "movie:1"), "nothing left to cancel");
        assert!(!host.scans.cancel(&host.db, "movie:404"));
    }

    #[tokio::test]
    async fn more_on_a_cancelled_scan_checks_only_the_open_providers() {
        let (host, pages) = setup();
        let ids = ["fast", "dead", "late_a", "late_b"];
        let scan = begin(&host, &pages, "movie:2", &ids);
        let status = |i: usize| lock(&scan).results[i].status;
        until("fast and dead are through", || status(0) == Status::Ok && status(1) == Status::Error).await;
        until("the late pages are open", || status(2) == Status::Running && status(3) == Status::Running).await;
        assert!(host.scans.cancel(&host.db, "movie:2"));
        until("the open pages are closed", || pages.open.load(SeqCst) == 0).await;
        let stream = lock(&scan).results[0].stream_id.clone();
        assert!(stream.is_some());
        assert_eq!(pages.opened().len(), 4, "every provider was opened once");

        let old = current(&host.scans, &host.db, "movie:2").unwrap().expect("the cancelled scan");
        assert!(lock(&old).cancelled && lock(&old).resumable());
        pages.go.store(true, SeqCst);
        resume(&host, pages.clone(), "movie:2".to_string(), &old, sources(&ids), "movie:".to_string(), true).expect("goes on");
        let scan = lock(&host.scans.map)["movie:2"].scan.clone();
        {
            let d = lock(&scan);
            assert_eq!(d.body()["state"], "running");
            assert_eq!(d.results[0].status, Status::Ok, "finished results stay while the rest is scanned");
            assert_eq!(d.results[1].status, Status::Error);
        }
        until("the rest is through", || !lock(&scan).running).await;
        let mut again = pages.opened();
        again.sort();
        assert_eq!(again, ["late_a", "late_b"], "only the providers that were not through");
        let d = lock(&scan);
        assert_eq!(d.body()["state"], "done");
        assert!(!d.cancelled && d.reusable(false));
        assert_eq!(d.results[0].stream_id, stream, "the stream found before the cancel stays");
        assert_eq!(d.results[1].status, Status::Error);
        assert!(d.results[2..].iter().all(|r| r.status == Status::NoStream && r.error_code.is_none()));
    }

    #[tokio::test]
    async fn results_name_the_best_known_height_of_each_provider() {
        let (host, pages) = setup();
        let ids = ["fast_a", "fast_b", "none_1"];
        let scan = full(&host, &pages, "movie:3", &ids, None, false);
        assert!(lock(&scan).body()["results"][0]["known_height"].is_null(), "nothing on record yet");
        until("the scan is done", || !lock(&scan).running).await;
        assert_eq!(lock(&scan).body()["results"][0]["known_height"], 1080, "its own find counts");

        // another title: known before the provider is through
        let scan = full(&host, &pages, "movie:4", &ids, Some(2160), false);
        let body = lock(&scan).body();
        assert_eq!(body["results"][0]["known_height"], 1080);
        assert_eq!(body["results"][1]["known_height"], 1080);
        assert!(body["results"][2]["known_height"].is_null(), "never delivered a stream");
        until("the scan is done", || !lock(&scan).running).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn cancel_all_stops_every_scan_without_a_trace_in_the_health() {
        let (host, pages) = setup();
        *lock(&pages.host) = Some(host.clone());
        let a = begin(&host, &pages, "movie:20", &["fast", "gone_a", "gone_b"]);
        let b = begin(&host, &pages, "movie:21", &["gone_c", "slow"]);
        let done = begin(&host, &pages, "movie:22", &["fast", "none"]);
        until("the finished scan ends", || !lock(&done).running).await;
        until("fast is through, the rest is open", || {
            lock(&a).results[0].status == Status::Ok && pages.open.load(SeqCst) == 4 && count(&a, Status::Running) == 2 && count(&b, Status::Running) == 2
        })
        .await;

        // The app goes to the background: every page is closed, and each one cancels the scans before it reports.
        pages.go.store(true, SeqCst);
        until("both scans stop", || !lock(&a).running && !lock(&b).running).await;
        until("the pages are closed", || pages.open.load(SeqCst) == 0).await;
        until("the slots are free", || host.scans.slots.available_permits() == PARALLEL).await;
        assert_eq!(host.scans.cancel_all(&host.db), 0, "nothing left to cancel");

        let health = host.db.health_all("movie:").unwrap();
        assert!(health["fast"].avg_ms.is_some(), "what was through before stays");
        for id in ["gone_a", "gone_b", "gone_c", "slow"] {
            assert!(!health.contains_key(id), "{id}: closed under the scan, no outcome");
        }
        assert!(health.values().all(|h| h.fail_streak == 0 || h.last_reason.as_deref() != Some("scan aborted: app in background")));

        for (key, scan) in [("movie:20", &a), ("movie:21", &b)] {
            {
                let d = lock(scan);
                assert!(d.cancelled && !d.reusable(false), "{key}: the next POST starts a new scan, without force");
                assert_eq!(d.body()["state"], "cancelled");
                assert!(d.results.iter().all(|r| r.status == Status::Ok || r.error_code.as_deref() == Some("scan_cancelled")));
            }
            // the same from the database
            lock(&host.scans.map).remove(key);
            let stored = current(&host.scans, &host.db, key).unwrap().expect("stored");
            assert!(lock(&stored).cancelled && !lock(&stored).reusable(false));
        }
        // a scan that was through before is not touched
        assert!(lock(&done).reusable(false) && !lock(&done).cancelled);

        // back in the foreground: a plain start runs again
        pages.go.store(false, SeqCst);
        let again = full(&host, &pages, "movie:21", &["fast", "none"], None, false);
        until("the new scan ends", || !lock(&again).running).await;
        assert_eq!(lock(&again).body()["state"], "done");
    }

    #[tokio::test]
    async fn cancelled_scan_is_not_reused() {
        let (host, pages) = setup();
        let scan = begin(&host, &pages, "movie:2", &["fast", "slow"]);
        until("fast is through", || lock(&scan).results[0].status == Status::Ok).await;
        assert!(lock(&scan).reusable(false), "a running scan is handed out");
        assert!(host.scans.cancel(&host.db, "movie:2"));

        let cached = current(&host.scans, &host.db, "movie:2").unwrap().expect("still shown");
        {
            let d = lock(&cached);
            assert_eq!(d.body()["state"], "cancelled");
            assert!(!d.reusable(false), "the next POST starts a new scan");
        }
        // the same after a restart, from the database
        lock(&host.scans.map).clear();
        let stored = current(&host.scans, &host.db, "movie:2").unwrap().expect("stored");
        {
            let d = lock(&stored);
            assert!(d.cancelled && !d.reusable(false));
            assert_eq!(d.body()["state"], "cancelled");
            assert!(d.results[0].stream_id.is_some());
        }

        // a scan that got through all providers is the 6 h result
        let done = begin(&host, &pages, "movie:3", &["fast", "none"]);
        until("the scan ends", || !lock(&done).running).await;
        let d = lock(&done);
        assert_eq!(d.body()["state"], "done");
        assert!(d.reusable(false) && !d.reusable(true));
    }

    #[tokio::test]
    async fn old_scans_leave_the_table() {
        let (host, pages) = setup();
        for i in 0..50 {
            let scan = begin(&host, &pages, &format!("movie:{i}"), &["none"]);
            until("the scan ends", || !lock(&scan).running).await;
            if i < 49 {
                let mut d = lock(&scan);
                d.finished_at = d.finished_at.map(|t| t - REUSE_MS - 1);
            }
            assert!(lock(&host.scans.map).len() <= 2, "only the scan before this one may still be there");
        }
        begin(&host, &pages, "movie:50", &["none"]);
        let map = lock(&host.scans.map);
        let mut keys: Vec<&str> = map.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["movie:49", "movie:50"], "the fresh one stays, the 49 old ones are gone");
        assert!(map.values().all(|e| lock(&e.scan).fresh(now_ms())));
    }
}

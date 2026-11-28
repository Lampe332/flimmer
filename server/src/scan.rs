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
};

const REUSE_MS: i64 = 6 * 60 * 60 * 1000;
/// Pages loading at the same time (default; the setting allows 4..=12). More finish a scan sooner, but pages
/// that normally have a stream then fail to start more often (tried: 8, 10, 12; see docs/scan-speed.md).
const PARALLEL: usize = 10;
const PARALLEL_MIN: usize = 4;
const PARALLEL_MAX: usize = 12;
/// The sniffer gives up on its own after at most ~25 s; this only guards against one that hangs.
const PROBE_LIMIT: Duration = Duration::from_secs(32);
/// A provider without a stream in this many scans in a row is skipped ...
const SKIP_AFTER: u32 = 3;
/// ... and tried again once this much time has passed since its last try.
const RETEST_MS: i64 = 24 * 60 * 60 * 1000;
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
    stream_id: Option<String>,
    kind: Option<StreamKind>,
    error: Option<String>,
    /// `scan_skipped` for a provider left out for now; other errors are `scan_failed` to the UI.
    #[serde(default)]
    error_code: Option<String>,
}

impl ScanResult {
    fn pending(src: &Source) -> Self {
        Self {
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
            stream_id: None,
            kind: None,
            error: None,
            error_code: None,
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
    results: Vec<ScanResult>,
}

impl ScanData {
    fn body(&self) -> Value {
        let state = match (self.running, self.cancelled) {
            (true, _) => "running",
            (false, true) => "cancelled",
            (false, false) => "done",
        };
        json!({
            "state": state,
            "started_at": iso(self.started_at),
            "finished_at": self.finished_at.map(iso),
            "results": self.results,
        })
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
        let want = PARALLEL_MAX - n.clamp(PARALLEL_MIN, parallel_max());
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
            d.finished_at = Some(now_ms());
            for r in d.results.iter_mut().filter(|r| matches!(r.status, Status::Pending | Status::Running)) {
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

    /// Drops finished scans older than 6 h; they are no longer served anyway.
    fn prune(map: &mut HashMap<String, Entry>, now: i64) {
        map.retain(|_, e| lock(&e.scan).fresh(now));
    }
}

/// Stops the running scan of `key` (`TitleRef::key`) from anywhere in the server; see [`Scans::cancel`].
pub fn cancel(st: &AppState, key: &str) -> bool {
    st.scans.cancel(&st.db, key)
}

/// What a scan needs from the app (the tests run one without a whole `AppState`).
trait Host: Send + Sync + 'static {
    fn db(&self) -> &Db;
    fn scans(&self) -> &Scans;
    fn check_hls(&self, c: &Candidate) -> impl Future<Output = Result<Tracks, String>> + Send;
    fn check_mp4(&self, c: &Candidate) -> impl Future<Output = Result<(), String>> + Send;
    /// Drops a stream of the scan this one replaces.
    fn forget(&self, stream_id: &str) -> impl Future<Output = ()> + Send;
}

impl Host for AppState {
    fn db(&self) -> &Db {
        &self.db
    }
    fn scans(&self) -> &Scans {
        &self.scans
    }
    fn check_hls(&self, c: &Candidate) -> impl Future<Output = Result<Tracks, String>> + Send {
        check_hls(self, c)
    }
    fn check_mp4(&self, c: &Candidate) -> impl Future<Output = Result<(), String>> + Send {
        check_mp4(self, c)
    }
    fn forget(&self, stream_id: &str) -> impl Future<Output = ()> + Send {
        stream::forget(self, stream_id)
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
}

impl Tally {
    fn add(&mut self, db: &Db, key: String, outcome: Outcome) {
        self.any_ok |= outcome.is_ok();
        self.held.push((key, outcome));
        let all = self.multi && self.any_ok;
        let (now, later): (Vec<_>, Vec<_>) = std::mem::take(&mut self.held).into_iter().partition(|(_, o)| all || o.is_ok());
        self.held = later;
        if !now.is_empty() {
            let _ = db.health_record(&now);
        }
    }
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
    /// Would be skipped, but its last try is a day old: tried again at the end.
    Retest,
    /// No stream in the last `SKIP_AFTER` scans: not opened, reported with its last outcome.
    Skip,
}

fn plan(h: Option<&Health>, now: i64) -> Plan {
    match h {
        None => Plan::Unknown,
        Some(h) if h.fail_streak == 0 => Plan::Proven,
        Some(h) if h.fail_streak < SKIP_AFTER => Plan::Failing,
        Some(h) if now - h.last_try >= RETEST_MS => Plan::Retest,
        Some(_) => Plan::Skip,
    }
}

/// Indexes into `ids` in the order the providers are scanned: by plan, proven ones fastest first,
/// otherwise in list order (`providers.json` is best first).
fn queue(ids: &[&str], health: &HashMap<String, Health>, now: i64) -> Vec<(usize, Plan)> {
    let mut q: Vec<(usize, Plan, i64)> = ids
        .iter()
        .enumerate()
        .map(|(i, id)| {
            let h = health.get(*id);
            let p = plan(h, now);
            let speed = if p == Plan::Proven { h.and_then(|h| h.avg_ms).unwrap_or(0) } else { 0 };
            (i, p, speed)
        })
        .collect();
    q.sort_by_key(|&(i, p, speed)| (p, speed, i));
    q.into_iter().map(|(i, p, _)| (i, p)).collect()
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
}

type St = State<Arc<AppState>>;
type Params = Query<HashMap<String, String>>;

/// The most pages this host loads at once (a phone: fewer than the desktop app).
fn parallel_max() -> usize {
    crate::host::get().map_or(PARALLEL_MAX, |h| h.max_parallel.clamp(PARALLEL_MIN, PARALLEL_MAX))
}

/// `GET /api/caps`: what this host can do. `external_player`: files the built-in player cannot play are handed to
/// another app; `open_folder`: a file manager can be opened on a download; `parallel_max`: see the scan settings.
pub async fn caps(State(st): St) -> Json<Value> {
    let host = crate::host::get().is_some();
    Json(json!({
        "sniffer": st.sniffer.is_some(),
        "external_player": host,
        "open_folder": !host,
        "parallel_max": parallel_max(),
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

pub async fn start(
    State(st): St,
    Path((ty, id)): Path<(String, String)>,
    Query(q): Params,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let t = api::title_ref(&ty, &id, &q)?;
    let key = t.key();
    let existing = current(&st.scans, &st.db, &key)?;
    let Some(sniffer) = st.sniffer.clone() else {
        return Ok((StatusCode::OK, idle(&st, existing)));
    };
    let force = q.get("force").is_some_and(|v| v == "1");
    let only = q.get("provider").filter(|_| force);
    if let Some(scan) = &existing {
        let d = lock(scan);
        if d.reusable(force) {
            return Ok((StatusCode::ACCEPTED, Json(d.body())));
        }
    }

    let sources = api::build_sources(&st, &t).await?;
    let health_prefix = format!("{}:", t.kind.as_str());
    // `provider=<id>` re-scans one provider and keeps the other results.
    let mut data = match (&existing, only) {
        (Some(old), Some(_)) => lock(old).clone(),
        _ => ScanData { running: false, started_at: now_ms(), finished_at: None, cancelled: false, results: Vec::new() },
    };
    let mut jobs = Vec::new();
    let mut replaced = Vec::new();
    match only {
        Some(pid) if existing.is_some() => {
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
            replaced.extend(data.results[slot].stream_id.take());
            data.results[slot] = ScanResult::pending(&src);
            // asked for by name: never skipped
            jobs.push(Job { slot, src, plan: Plan::Unknown });
        }
        _ => {
            if let Some(old) = &existing {
                replaced.extend(lock(old).results.iter().filter_map(|r| r.stream_id.clone()));
            }
            data.results = sources.iter().map(ScanResult::pending).collect();
            let health = st.db.health_all(&health_prefix)?;
            let ids: Vec<&str> = sources.iter().map(|s| s.id.as_str()).collect();
            let order = queue(&ids, &health, now_ms());
            let mut sources: Vec<Option<Source>> = sources.into_iter().map(Some).collect();
            for (slot, plan) in order {
                let Some(src) = sources[slot].take() else { continue };
                if plan == Plan::Skip {
                    data.results[slot] = skipped(&src, health.get(&src.id));
                } else {
                    jobs.push(Job { slot, src, plan });
                }
            }
        }
    }
    let body = launch(st.clone(), sniffer, key, data, jobs, replaced, health_prefix);
    Ok((StatusCode::ACCEPTED, Json(body)))
}

/// Makes `data` the running scan of `key` and starts its jobs.
fn launch<H: Host>(
    host: Arc<H>,
    sniffer: Arc<dyn Sniffer>,
    key: String,
    mut data: ScanData,
    jobs: Vec<Job>,
    replaced: Vec<String>,
    health_prefix: String,
) -> Value {
    data.running = true;
    data.finished_at = None;
    let body = data.body();
    let scan = Arc::new(Mutex::new(data));
    let mut map = lock(&host.scans().map);
    Scans::prune(&mut map, now_ms());
    let task = tokio::spawn(run(host.clone(), sniffer, key.clone(), scan.clone(), jobs, replaced, health_prefix));
    map.insert(key, Entry { scan, task: task.abort_handle() });
    body
}

async fn run<H: Host>(
    host: Arc<H>,
    sniffer: Arc<dyn Sniffer>,
    key: String,
    scan: Shared,
    jobs: Vec<Job>,
    replaced: Vec<String>,
    health_prefix: String,
) {
    for id in replaced {
        host.forget(&id).await;
    }
    let tried: Vec<(usize, String)> = jobs.iter().map(|j| (j.slot, format!("{health_prefix}{}", j.src.id))).collect();
    let tally = Arc::new(Mutex::new(Tally { multi: jobs.len() > 1, any_ok: false, held: Vec::new() }));

    // Dropped with this task (a cancelled scan): that aborts every job, and a dropped job closes its page.
    let mut tasks = tokio::task::JoinSet::new();
    for job in jobs {
        let Ok(permit) = host.scans().slots.clone().acquire_owned().await else { break };
        let (host, sniffer, scan, tally) = (host.clone(), sniffer.clone(), scan.clone(), tally.clone());
        let health_key = format!("{health_prefix}{}", job.src.id);
        tasks.spawn(async move {
            let _permit = permit;
            {
                let mut d = lock(&scan);
                if !d.running {
                    return;
                }
                d.results[job.slot].status = Status::Running;
            }
            let mut result = ScanResult::pending(&job.src);
            probe(host.as_ref(), sniffer.as_ref(), &job.src, &mut result).await;
            if job.plan == Plan::Proven && result.status == Status::NoStream {
                // It had a stream last time, and pages do fail to get going now and then (they
                // nearly always work when loaded on their own): one more try.
                result = ScanResult::pending(&job.src);
                probe(host.as_ref(), sniffer.as_ref(), &job.src, &mut result).await;
            }
            let mut d = lock(&scan);
            if !d.running {
                return; // cancelled meanwhile
            }
            // Recorded at once and under the lock: it survives a cancel, and whoever sees the result (or the
            // end of the scan) can rely on the next scan seeing it too.
            lock(&tally).add(host.db(), health_key, outcome(&result));
            d.results[job.slot] = result;
        });
        // The sniffer starts its pages one after the other; give this one time to get in line so
        // that they start in queue order.
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    while tasks.join_next().await.is_some() {}
    let stored = {
        let mut d = lock(&scan);
        if !d.running {
            return; // cancelled meanwhile
        }
        // a provider task that died must not stay "running" forever
        for (slot, health_key) in tried {
            let r = &mut d.results[slot];
            if matches!(r.status, Status::Pending | Status::Running) {
                r.status = Status::Error;
                r.error = Some("scan task failed".into());
                lock(&tally).add(host.db(), health_key, outcome(r));
            }
        }
        d.running = false;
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

async fn probe<H: Host>(st: &H, sniffer: &dyn Sniffer, src: &Source, out: &mut ScanResult) {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let t0 = Instant::now();
    let mut task = Some(tokio::spawn(sniffer.sniff(src.url.clone(), tx)));
    let mut seen = HashSet::new();
    let mut found: Option<Found> = None;
    let mut settle_at: Option<Instant> = None;
    let mut hint: Option<String> = None;

    loop {
        let until = settle_at.unwrap_or(t0 + PROBE_LIMIT).min(t0 + PROBE_LIMIT);
        let Ok(next) = tokio::time::timeout_at(until.into(), rx.recv()).await else { break };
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
        if !seen.insert(c.url.clone()) {
            continue;
        }
        let ms = t0.elapsed().as_millis() as u64;
        match c.kind {
            CandidateKind::Hls => match st.check_hls(&c).await {
                Ok((variants, audio, subtitles)) => {
                    let master = variants.iter().any(|v| v.bandwidth.is_some() || v.height.is_some());
                    // A bare media playlist beats a plain file, but a master may still follow it.
                    if master || !matches!(&found, Some(f) if f.kind == StreamKind::Hls) {
                        found = Some(Found { kind: StreamKind::Hls, candidate: c, ms, variants, audio, subtitles });
                    }
                    if master {
                        break;
                    }
                    settle_at.get_or_insert(Instant::now() + MP4_GRACE);
                }
                Err(e) => hint = Some(e),
            },
            CandidateKind::Mp4 if found.is_none() => match st.check_mp4(&c).await {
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
                Err(e) => hint = hint.or(Some(e)),
            },
            CandidateKind::Mp4 => {}
            CandidateKind::Dash => {
                hint = Some("provider only offers a DASH stream (not supported)".into());
                settle_at.get_or_insert(Instant::now() + MP4_GRACE);
            }
        }
    }
    drop(rx); // tells the sniffer to close its page

    let Some(f) = found else {
        out.status = Status::NoStream;
        out.error = hint;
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
    out.max_height = f.variants.first().and_then(|v| v.height);
    out.max_bandwidth = f.variants.iter().filter_map(|v| v.bandwidth).max();
    out.variants = f.variants;
    out.audio = f.audio;
    out.subtitles = f.subtitles;
    out.stream_id = Some(row.id);
    out.kind = Some(f.kind);
}

fn kept(headers: &[(String, String)]) -> Vec<(String, String)> {
    headers.iter().filter(|(k, _)| KEEP_HEADERS.contains(&k.to_ascii_lowercase().as_str())).cloned().collect()
}

/// Fetches the candidate the way the proxy will and reads its tracks.
async fn check_hls(st: &AppState, c: &Candidate) -> Result<Tracks, String> {
    let resp = st
        .streams
        .request(&kept(&c.headers), &c.url, None)
        .timeout(Duration::from_secs(12))
        .send()
        .await
        .map_err(|_| "playlist not reachable from the server".to_string())?;
    if !resp.status().is_success() {
        return Err(format!("playlist answered HTTP {} to the server", resp.status().as_u16()));
    }
    let body = resp.text().await.map_err(|_| "playlist transfer failed".to_string())?;
    if !hls::is_playlist(&body) {
        return Err("captured URL is not a playlist".into());
    }
    match hls::parse_master(&body) {
        Some(m) => Ok((m.variants.into_iter().map(|v| v.info).collect(), m.audio, m.subtitles)),
        None if !hls::parse_media(&body).is_empty() => {
            Ok((vec![Variant { width: None, height: None, bandwidth: None, codecs: None }], Vec::new(), Vec::new()))
        }
        None => Err("playlist has no variants or segments".into()),
    }
}

async fn check_mp4(st: &AppState, c: &Candidate) -> Result<(), String> {
    let resp = st
        .streams
        .request(&kept(&c.headers), &c.url, Some("bytes=0-0"))
        .timeout(Duration::from_secs(12))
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
    Ok(())
}

fn new_id(seed: &str) -> String {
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
    /// Provider pages loading at the same time during a scan (4..=12).
    #[serde(default = "default_parallel")]
    pub parallel: u32,
}

fn default_parallel() -> u32 {
    PARALLEL.min(parallel_max()) as u32
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            filter: Filter { min_height: 0, audio_lang: "any".into(), sort: "quality".into() },
            prefetch_minutes: 10,
            parallel: default_parallel(),
        }
    }
}

const SETTINGS_KEY: &str = "settings";

pub fn load_settings(st: &AppState) -> ApiResult<Settings> {
    Ok(st
        .db
        .blob_get(Table::Settings, SETTINGS_KEY)?
        .and_then(|d| serde_json::from_str(&d).ok())
        .unwrap_or_default())
}

pub async fn settings_get(State(st): St) -> ApiResult<Json<Settings>> {
    load_settings(&st).map(Json)
}

pub async fn settings_put(State(st): St, body: Bytes) -> ApiResult<StatusCode> {
    let s: Settings =
        serde_json::from_slice(&body).map_err(|e| ApiError::bad_request(format!("invalid Settings body: {e}")))?;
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
    if !(PARALLEL_MIN as u32..=parallel_max() as u32).contains(&s.parallel) {
        return Err(ApiError::bad_request(format!("parallel must be between 4 and {}", parallel_max())));
    }
    let data = serde_json::to_string(&s).map_err(|_| ApiError::internal("could not encode settings"))?;
    st.db.blob_put(Table::Settings, SETTINGS_KEY, &data)?;
    st.scans.set_parallel(s.parallel as usize);
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::{Plan, RETEST_MS, SKIP_AFTER, Status, plan, queue, skipped};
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
        let order: Vec<(&str, Plan)> = queue(&ids, &health, NOW).into_iter().map(|(i, p)| (ids[i], p)).collect();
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
        let order: Vec<usize> = queue(&ids, &HashMap::new(), NOW).into_iter().map(|(i, _)| i).collect();
        assert_eq!(order, [0, 1, 2]);
    }

    #[test]
    fn skipped_result_keeps_the_last_outcome() {
        let src = Source { id: "x".into(), name: "X".into(), no_ads: false, url: "https://x.example/1".into() };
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
        assert_eq!(s.parallel(), 4, "clamped to the minimum");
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
        async fn check_hls(&self, _: &Candidate) -> Result<Tracks, String> {
            let master = Variant { width: Some(1920), height: Some(1080), bandwidth: Some(5_000_000), codecs: None };
            Ok((vec![master], Vec::new(), Vec::new()))
        }
        async fn check_mp4(&self, _: &Candidate) -> Result<(), String> {
            Err("no file".into())
        }
        async fn forget(&self, _: &str) {}
    }

    /// The page behaves as its URL says: `fast` shows a playlist at once, `dead` does not load, `none` ends
    /// without a stream, anything else stays open until the scan lets go of it.
    #[derive(Default)]
    struct Pages {
        open: Arc<AtomicUsize>,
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
            let page = OpenPage(self.open.clone());
            Box::pin(async move {
                let _page = page;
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
        let sources: Vec<Source> = ids
            .iter()
            .map(|id| Source { id: id.to_string(), name: id.to_string(), no_ads: false, url: format!("https://{id}.example/1") })
            .collect();
        let data = ScanData {
            running: false,
            started_at: now_ms(),
            finished_at: None,
            cancelled: false,
            results: sources.iter().map(ScanResult::pending).collect(),
        };
        let jobs = sources.into_iter().enumerate().map(|(slot, src)| Job { slot, src, plan: Plan::Unknown }).collect();
        launch(host.clone(), pages.clone(), key.to_string(), data, jobs, Vec::new(), "movie:".to_string());
        lock(&host.scans.map)[key].scan.clone()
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

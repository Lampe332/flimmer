//! Intro detection by comparing two episodes of a season (PC only, nothing sent anywhere), in the
//! spirit of Jellyfin's Intro Skipper. Every shift between the two [`Fingerprint`]s is tried; at each
//! shift a frame pair is a hit when the words differ in at most [`MATCH_BITS`] bits. The best shifts'
//! densest hit run is the shared part; at 15..=120 s it is the intro of both episodes.
//!
//! Thresholds:
//! - [`MATCH_BITS`] = 10: unrelated frames differ like coin flips (Binomial(32, ½), mean 16, sd 2.8), so
//!   ≤ 10 happens for ~2.5 % of them; the same audio through AAC/Opus and another level stays mostly ≤ 6.
//! - [`DENSE`] = half of a [`WIN`] window (~3 s) must be hits: random 2.5 % reaches that with p < 1e-12,
//!   a shared intro sits at 70..95 %.
//! - Length 15..=120 s as in Intro Skipper; longer shared stretches are a re-upload or recap, not an intro.
//! - [`MIN_CONFIDENCE`] = 0.5 hit share inside the found span.
//!
//! Learning runs while the user watches ([`learn`]): at most one job, idle priority, stopped when the
//! player leaves. It reads the file on disk, a torrent the user already plays, or an HLS stream's
//! lowest variant (its separate sound when it has one); segments the prefetch holds are reused.

use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Instant,
};

use axum::{
    Json,
    extract::{Query, State},
    http::StatusCode,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::task::JoinHandle;

use crate::{
    api::{AppState, Params, St},
    db::{Db, Table, now_ms},
    error::{ApiError, ApiResult},
    fingerprint::{self, Fingerprint},
    lock,
    model::MediaType,
    segments::Segment,
    stream::{IntroFetch, StreamKind, StreamRow},
};

pub const MATCH_BITS: u32 = 10;
/// Density window in frames (~3 s).
pub const WIN: usize = 24;
pub const DENSE: usize = WIN / 2;
/// Hit-free stretches up to ~2 s (a quiet beat inside the intro) do not split a span.
const GAP: usize = 16;
pub const MIN_SECONDS: f64 = 15.0;
pub const MAX_SECONDS: f64 = 120.0;
pub const MIN_CONFIDENCE: f64 = 0.5;
/// Shifts looked at closely after the hit count over all shifts.
const CANDIDATES: usize = 8;
/// Stored prints expire after this; a season watched later is learned again.
pub const PRINT_TTL_MS: i64 = 90 * 24 * 60 * 60 * 1000;
/// Other episodes of the season a new print is compared with (nearest episode numbers first).
const PARTNERS: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Span {
    pub start: f64,
    pub end: f64,
}

/// A shared part of two episodes: where it is in `a`, where in `b`, and the hit share inside it.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Match {
    pub a: Span,
    pub b: Span,
    pub confidence: f64,
}

/// One episode of a series.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EpisodeKey {
    pub kind: MediaType,
    pub id: u64,
    pub season: u32,
    pub episode: u32,
}

/// The learned intro of an episode; `partner` is the episode it was found with.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Intro {
    pub start: f64,
    pub end: f64,
    pub confidence: f64,
    pub partner: u32,
}

impl Intro {
    /// As a skip segment next to the public sources ([`crate::segments`]).
    pub fn segment(&self) -> Segment {
        Segment { kind: "intro", start: self.start, end: self.end }
    }
}

fn hit(a: &Fingerprint, i: usize, b: &Fingerprint, j: usize) -> bool {
    !a.quiet[i] && !b.quiet[j] && (a.points[i] ^ b.points[j]).count_ones() <= MATCH_BITS
}

/// The longest dense hit run of one shift: (first hit, last hit, hits) as indices into `hits`.
fn densest(hits: &[bool]) -> Option<(usize, usize, usize)> {
    if hits.len() < WIN {
        return None;
    }
    let mut prefix = vec![0usize; hits.len() + 1];
    for (k, &h) in hits.iter().enumerate() {
        prefix[k + 1] = prefix[k] + h as usize;
    }
    let dense = |k: usize| {
        let lo = k.saturating_sub(WIN / 2);
        let hi = (lo + WIN).min(hits.len());
        prefix[hi] - prefix[hi - WIN.min(hi)] >= DENSE
    };
    let mut best: Option<(usize, usize, usize)> = None;
    let mut run: Option<(usize, usize)> = None;
    let close = |run: (usize, usize), best: &mut Option<(usize, usize, usize)>| {
        // trim to real hits so the window does not widen the span
        let first = (run.0..=run.1).find(|&k| hits[k]);
        let last = (run.0..=run.1).rev().find(|&k| hits[k]);
        if let (Some(f), Some(l)) = (first, last) {
            let n = prefix[l + 1] - prefix[f];
            if best.is_none_or(|b| l - f > b.1 - b.0) {
                *best = Some((f, l, n));
            }
        }
    };
    for k in 0..hits.len() {
        if dense(k) {
            run = Some(match run {
                Some((s, e)) if k <= e + GAP => (s, k),
                Some(r) => {
                    close(r, &mut best);
                    (k, k)
                }
                None => (k, k),
            });
        }
    }
    if let Some(r) = run {
        close(r, &mut best);
    }
    best
}

/// The shared part of two prints, or `None` when they share nothing intro-like.
pub fn compare(a: &Fingerprint, b: &Fingerprint) -> Option<Match> {
    let (na, nb) = (a.len() as isize, b.len() as isize);
    if na < WIN as isize || nb < WIN as isize {
        return None;
    }
    // frame i of a lies against frame i + s of b
    let mut counts: Vec<(usize, isize)> = (-(na - 1)..nb)
        .map(|s| {
            let (i0, i1) = ((-s).max(0), na.min(nb - s));
            let n = (i0..i1).filter(|&i| hit(a, i as usize, b, (i + s) as usize)).count();
            (n, s)
        })
        .collect();
    counts.sort_unstable_by(|x, y| y.0.cmp(&x.0));
    let hop = Fingerprint::hop();
    let mut best: Option<(Match, usize)> = None;
    for &(_, s) in counts.iter().take(CANDIDATES) {
        let i0 = (-s).max(0);
        let i1 = na.min(nb - s);
        let hits: Vec<bool> = (i0..i1).map(|i| hit(a, i as usize, b, (i + s) as usize)).collect();
        let Some((f, l, n)) = densest(&hits) else { continue };
        let (fa, la) = ((i0 as usize) + f, (i0 as usize) + l);
        let span = Span { start: Fingerprint::time(fa) - hop / 2.0, end: Fingerprint::time(la) + hop / 2.0 };
        let shift = s as f64 * hop;
        let m = Match {
            a: Span { start: span.start.max(0.0), end: span.end },
            b: Span { start: (span.start + shift).max(0.0), end: span.end + shift },
            confidence: n as f64 / (l - f + 1) as f64,
        };
        if best.as_ref().is_none_or(|(_, bn)| n > *bn) {
            best = Some((m, n));
        }
    }
    let (m, _) = best?;
    let len = m.a.end - m.a.start;
    (MIN_SECONDS..=MAX_SECONDS).contains(&len).then_some(m).filter(|m| m.confidence >= MIN_CONFIDENCE)
}

/// Stores an episode's print and compares it with the season's other stored episodes. A found intro is
/// saved for both episodes.
pub fn learn_print(db: &Db, key: EpisodeKey, fp: &Fingerprint) -> ApiResult<Option<Intro>> {
    let now = now_ms();
    db.prints_prune(now - PRINT_TTL_MS)?;
    db.print_put(key.kind, key.id, key.season, key.episode, &fp.to_bytes(), now)?;
    let mut others = db.prints_season(key.kind, key.id, key.season)?;
    others.retain(|(ep, _)| *ep != key.episode);
    others.sort_by_key(|(ep, _)| ep.abs_diff(key.episode));
    for (ep, data) in others.into_iter().take(PARTNERS) {
        let Some(other) = Fingerprint::from_bytes(&data) else { continue };
        let Some(m) = compare(fp, &other) else { continue };
        let mine = Intro { start: m.a.start, end: m.a.end, confidence: m.confidence, partner: ep };
        let theirs = Intro { start: m.b.start, end: m.b.end, confidence: m.confidence, partner: key.episode };
        db.intro_put(key.kind, key.id, key.season, key.episode, &mine, now)?;
        db.intro_put(key.kind, key.id, key.season, ep, &theirs, now)?;
        return Ok(intro_for(db, key)?.or(Some(mine)));
    }
    Ok(None)
}

/// The learned intro of an episode, if any.
pub fn intro_for(db: &Db, key: EpisodeKey) -> ApiResult<Option<Intro>> {
    db.intro_get(key.kind, key.id, key.season, key.episode)
}

// ---- learning while the user watches (PC only) ----

const SETTINGS_KEY: &str = "intro_learn";
/// The PC app learns; the Android build never does (its CPU and data are the phone's).
const SUPPORTED: bool = !cfg!(target_os = "android");

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct LearnSettings {
    pub enabled: bool,
    /// Read only: false on Android.
    #[serde(default = "supported")]
    pub supported: bool,
}

fn supported() -> bool {
    SUPPORTED
}

impl Default for LearnSettings {
    fn default() -> Self {
        Self { enabled: SUPPORTED, supported: SUPPORTED }
    }
}

pub fn load_settings(db: &Db) -> LearnSettings {
    let stored: Option<LearnSettings> =
        db.blob_get(Table::Settings, SETTINGS_KEY).ok().flatten().and_then(|s| serde_json::from_str(&s).ok());
    let enabled = stored.map_or(SUPPORTED, |s| s.enabled) && SUPPORTED;
    LearnSettings { enabled, supported: SUPPORTED }
}

/// `GET /api/intro/settings`
pub async fn settings_get(State(st): St) -> Json<LearnSettings> {
    Json(load_settings(&st.db))
}

/// `PUT /api/intro/settings`: turning it off also stops a running job.
pub async fn settings_put(State(st): St, Json(s): Json<LearnSettings>) -> ApiResult<Json<LearnSettings>> {
    st.db.blob_put(Table::Settings, SETTINGS_KEY, &json!({ "enabled": s.enabled }).to_string())?;
    if !s.enabled {
        stop_job(None);
    }
    Ok(Json(load_settings(&st.db)))
}

/// What the last (or running) job did, for the player and for measuring.
#[derive(Debug, Clone, Default, Serialize)]
pub struct Status {
    pub running: bool,
    pub key: Option<String>,
    /// running, found, none, stopped, failed
    pub state: &'static str,
    pub intro: Option<Intro>,
    pub fetched: Option<IntroFetch>,
    pub seconds: f64,
    pub error: Option<String>,
}

struct Job {
    key: EpisodeKey,
    task: JoinHandle<()>,
}

fn job() -> &'static Mutex<Option<Job>> {
    static J: OnceLock<Mutex<Option<Job>>> = OnceLock::new();
    J.get_or_init(|| Mutex::new(None))
}

fn status() -> &'static Mutex<Status> {
    static S: OnceLock<Mutex<Status>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(Status::default()))
}

fn key_str(k: EpisodeKey) -> String {
    format!("{}:{}:{}:{}", k.kind.as_str(), k.id, k.season, k.episode)
}

/// Stops the running job (only the one for `key` when given).
fn stop_job(key: Option<EpisodeKey>) -> bool {
    let mut j = lock(job());
    if j.as_ref().is_some_and(|cur| key.is_none_or(|k| cur.key == k))
        && let Some(cur) = j.take()
    {
        let was_running = !cur.task.is_finished();
        cur.task.abort();
        let mut s = lock(status());
        if was_running && s.key.as_deref() == Some(key_str(cur.key).as_str()) {
            s.running = false;
            s.state = "stopped";
        }
        return was_running;
    }
    false
}

enum Source {
    /// A file path or loopback URL ffmpeg reads itself.
    Ready(String),
    Hls(StreamRow),
}

/// The temporary sound file of an HLS job; removed also when the job is aborted.
struct TempFile(PathBuf);

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

async fn run(st: &Arc<AppState>, ffmpeg: &Path, key: EpisodeKey, src: Source) -> Result<(Option<Intro>, Option<IntroFetch>), String> {
    let mut fetched = None;
    let _tmp;
    let input = match src {
        Source::Ready(i) => i,
        Source::Hls(row) => {
            let path = std::env::temp_dir().join(format!("flimmer-intro-{}.bin", row.id));
            _tmp = TempFile(path.clone());
            fetched = Some(crate::stream::intro_audio(st, &row, fingerprint::DEFAULT_SECONDS, &path).await?);
            path.to_string_lossy().into_owned()
        }
    };
    let fp = fingerprint::fingerprint(ffmpeg, &input, None, fingerprint::DEFAULT_SECONDS).await?;
    if fp.is_empty() {
        return Err("no sound".into());
    }
    let st2 = st.clone();
    let intro = tokio::task::spawn_blocking(move || learn_print(&st2.db, key, &fp))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:?}"))?;
    Ok((intro, fetched))
}

#[derive(Debug, Deserialize)]
pub struct LearnReq {
    #[serde(rename = "type")]
    kind: String,
    id: u64,
    season: u32,
    episode: u32,
    /// A captured provider stream ...
    stream: Option<String>,
    /// ... or a torrent's file.
    torrent: Option<String>,
    file: Option<usize>,
}

fn answer(state: &str) -> ApiResult<Json<Value>> {
    Ok(Json(json!({ "state": state })))
}

/// `POST /api/intro/learn`: learn the intro of the episode being watched, in the background.
/// Answers `off`, `known` (intro found already), `printed` (start already stored, waits for another
/// episode), `unavailable` (nothing readable without starting a download), `running` or `started`.
pub async fn learn(State(st): St, Json(r): Json<LearnReq>) -> ApiResult<Json<Value>> {
    let kind = MediaType::parse(&r.kind).filter(|k| *k == MediaType::Tv).ok_or_else(|| ApiError::bad_request("only episodes"))?;
    let key = EpisodeKey { kind, id: r.id, season: r.season, episode: r.episode };
    if !load_settings(&st.db).enabled {
        return answer("off");
    }
    if intro_for(&st.db, key)?.is_some() {
        return answer("known");
    }
    if st.db.prints_season(kind, key.id, key.season)?.iter().any(|(ep, _)| *ep == key.episode) {
        return answer("printed");
    }
    let mut j = lock(job());
    if j.as_ref().is_some_and(|cur| cur.key == key && !cur.task.is_finished()) {
        return answer("running");
    }
    let ffmpeg = fingerprint::bundled_ffmpeg().ok_or_else(|| ApiError::new(StatusCode::CONFLICT, "ffmpeg is missing"))?;
    let src = match (r.torrent, r.stream) {
        (Some(t), _) => match crate::play::intro_input(&st, &t, r.file.unwrap_or(0))? {
            Some(input) => Source::Ready(input),
            None => return answer("unavailable"),
        },
        (None, Some(s)) => {
            let row = crate::stream::load(&st, &s)?;
            match row.kind {
                StreamKind::Hls => Source::Hls(row),
                StreamKind::Mp4 => match crate::stream::intro_file_url(&st, &row) {
                    Some(url) => Source::Ready(url),
                    None => return answer("unavailable"),
                },
            }
        }
        (None, None) => return Err(ApiError::bad_request("'stream' or 'torrent' is needed")),
    };
    if let Some(old) = j.take() {
        old.task.abort();
    }
    let name = key_str(key);
    *lock(status()) = Status { running: true, key: Some(name.clone()), state: "running", ..Default::default() };
    let st2 = st.clone();
    let task = tokio::spawn(async move {
        let t0 = Instant::now();
        let res = run(&st2, &ffmpeg, key, src).await;
        let mut s = lock(status());
        if s.key.as_deref() != Some(name.as_str()) {
            return;
        }
        s.running = false;
        s.seconds = t0.elapsed().as_secs_f64();
        match res {
            Ok((intro, fetched)) => {
                s.state = if intro.is_some() { "found" } else { "none" };
                s.intro = intro;
                s.fetched = fetched;
            }
            Err(e) => {
                s.state = "failed";
                s.error = Some(e);
            }
        }
    });
    *j = Some(Job { key, task });
    answer("started")
}

/// `GET /api/intro/learn`
pub async fn learn_status() -> Json<Status> {
    Json(lock(status()).clone())
}

/// `DELETE /api/intro/learn?type=&id=&season=&episode=`: the player left; without a key every job stops.
pub async fn learn_stop(Query(q): Params) -> StatusCode {
    let num = |k: &str| q.get(k).and_then(|v| v.parse::<u64>().ok());
    let key = match (q.get("type").and_then(|t| MediaType::parse(t)), num("id"), num("season"), num("episode")) {
        (Some(kind), Some(id), Some(s), Some(e)) => Some(EpisodeKey { kind, id, season: s as u32, episode: e as u32 }),
        _ => None,
    };
    stop_job(key);
    StatusCode::NO_CONTENT
}

#[cfg(test)]
mod tests {
    use std::{path::PathBuf, time::Instant};

    use super::*;
    use crate::fingerprint::RATE;

    /// Music-like test sound: a few tones per 0.4 s note plus a little noise, all from `seed`.
    fn tune(seed: u64, seconds: f64) -> Vec<f32> {
        let mut x = seed.wrapping_mul(2862933555777941757).wrapping_add(3037000493);
        let mut next = move || {
            x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (x >> 33) as f32 / (1u64 << 31) as f32
        };
        let n = (seconds * RATE as f64) as usize;
        let note = (RATE as f32 * 0.4) as usize;
        let mut out = Vec::with_capacity(n);
        let mut freqs = [0f32; 3];
        for k in 0..n {
            if k % note == 0 {
                freqs.iter_mut().for_each(|f| *f = 300.0 + next() * 2500.0);
            }
            let t = k as f32 / RATE as f32;
            let s: f32 = freqs.iter().map(|f| (2.0 * std::f32::consts::PI * f * t).sin()).sum();
            out.push(0.2 * s / 3.0 + 0.02 * (next() - 0.5));
        }
        out
    }

    /// ffmpeg + [`learn_print`] in one, as a learning job does it.
    async fn learn_episode(db: &Db, ffmpeg: &Path, key: EpisodeKey, input: &str, audio: Option<usize>) -> Result<Option<Intro>, String> {
        let fp = fingerprint::fingerprint(ffmpeg, input, audio, fingerprint::DEFAULT_SECONDS).await?;
        learn_print(db, key, &fp).map_err(|e| format!("{e:?}"))
    }

    fn episode(parts: &[Vec<f32>]) -> Fingerprint {
        Fingerprint::from_samples(&parts.concat())
    }

    #[test]
    fn synthetic_intro_found_and_unrelated_rejected() {
        let intro = tune(1, 70.0);
        let a = episode(&[tune(2, 45.0), intro.clone(), tune(3, 200.0)]);
        let b = episode(&[tune(4, 130.0), intro.iter().map(|s| s * 0.6).collect(), tune(5, 150.0)]);
        let m = compare(&a, &b).expect("shared intro");
        assert!((m.a.start - 45.0).abs() <= 1.5 && (m.a.end - 115.0).abs() <= 1.5, "{m:?}");
        assert!((m.b.start - 130.0).abs() <= 1.5 && (m.b.end - 200.0).abs() <= 1.5, "{m:?}");
        assert_eq!(compare(&episode(&[tune(6, 300.0)]), &episode(&[tune(7, 300.0)])), None);
        // the same file twice shares everything: too long for an intro
        assert_eq!(compare(&a, &a), None);
    }

    #[test]
    fn learning_stores_prints_and_intros_for_both_episodes() {
        let db = Db::open(Path::new(":memory:")).unwrap();
        let key = |episode| EpisodeKey { kind: MediaType::Tv, id: 1399, season: 2, episode };
        let intro = tune(11, 60.0);
        let e1 = episode(&[tune(12, 30.0), intro.clone(), tune(13, 120.0)]);
        let e2 = episode(&[tune(14, 90.0), intro, tune(15, 120.0)]);
        assert_eq!(learn_print(&db, key(1), &e1).unwrap(), None);
        assert_eq!(intro_for(&db, key(1)).unwrap(), None);
        let found = learn_print(&db, key(2), &e2).unwrap().expect("intro on 2nd episode");
        assert_eq!(found.partner, 1);
        assert!((found.start - 90.0).abs() <= 1.5, "{found:?}");
        let back = intro_for(&db, key(1)).unwrap().expect("retroactive intro for episode 1");
        assert!((back.start - 30.0).abs() <= 1.5 && (back.end - 90.0).abs() <= 1.5, "{back:?}");
        assert_eq!(back.segment().kind, "intro");
        // other season, other title: nothing
        assert_eq!(intro_for(&db, EpisodeKey { season: 3, ..key(1) }).unwrap(), None);
    }

    /// Real free audio (Blender open movies), built by the scratch script; set `FLIMMER_INTRO_DATA`
    /// to the folder with `truth.tsv` and `FLIMMER_FFMPEG` if ffmpeg is not on PATH.
    #[tokio::test]
    async fn real_episodes_from_free_films() {
        let Some(dir) = std::env::var_os("FLIMMER_INTRO_DATA").map(PathBuf::from) else {
            eprintln!("FLIMMER_INTRO_DATA not set: real-audio test skipped");
            return;
        };
        let ffmpeg = std::env::var_os("FLIMMER_FFMPEG").map(PathBuf::from).unwrap_or_else(|| "ffmpeg".into());
        let truth = std::fs::read_to_string(dir.join("truth.tsv")).expect("truth.tsv");
        let mut eps = std::collections::HashMap::new();
        for line in truth.lines().skip(1) {
            let cols: Vec<&str> = line.split('\t').collect();
            let input = dir.join(cols[0]).to_string_lossy().into_owned();
            let fp = fingerprint::fingerprint(&ffmpeg, &input, None, fingerprint::DEFAULT_SECONDS).await.unwrap();
            let span = cols[1].parse::<f64>().ok().map(|s| Span { start: s, end: cols[2].parse().unwrap() });
            eps.insert(cols[0].to_string(), (fp, span));
        }
        let pairs = [
            ("e1_aac.m4a", "e2_coldopen_aac.m4a"),
            ("e1_aac.m4a", "e3_quiet_opus.mka"),
            ("e2_coldopen_aac.m4a", "e3_quiet_opus.mka"),
            ("n1_opus.mka", "n2_aac.m4a"),
            ("e1_aac.m4a", "n1_opus.mka"),
            ("e2_coldopen_aac.m4a", "n2_aac.m4a"),
        ];
        for (x, y) in pairs {
            let ((fa, ta), (fb, tb)) = (&eps[x], &eps[y]);
            let started = Instant::now();
            let m = compare(fa, fb);
            let took = started.elapsed();
            match (ta, tb) {
                (Some(ta), Some(tb)) => {
                    let m = m.unwrap_or_else(|| panic!("{x} / {y}: no intro found"));
                    let dev = [m.a.start - ta.start, m.a.end - ta.end, m.b.start - tb.start, m.b.end - tb.end];
                    eprintln!("{x} / {y}: {m:?} deviation {dev:.2?} s, compare {took:?}");
                    assert!(dev.iter().all(|d| d.abs() <= 1.5), "{x} / {y}: {dev:?}");
                }
                _ => {
                    eprintln!("{x} / {y}: {m:?}, compare {took:?}");
                    assert_eq!(m, None, "{x} / {y}: false alarm");
                }
            }
        }
        // the whole path as playback will call it: ffmpeg, store, compare, intro for both episodes
        let db = Db::open(Path::new(":memory:")).unwrap();
        let key = |episode| EpisodeKey { kind: MediaType::Tv, id: 45790, season: 1, episode };
        let path = |f: &str| dir.join(f).to_string_lossy().into_owned();
        assert_eq!(learn_episode(&db, &ffmpeg, key(1), &path("e1_aac.m4a"), None).await.unwrap(), None);
        let third = learn_episode(&db, &ffmpeg, key(3), &path("e3_quiet_opus.mka"), Some(0)).await.unwrap().unwrap();
        let first = intro_for(&db, key(1)).unwrap().unwrap();
        assert!((third.start - 30.0).abs() <= 1.5 && (first.end - 140.0).abs() <= 1.5, "{first:?} {third:?}");
        assert!(learn_episode(&db, &ffmpeg, key(2), &path("missing.m4a"), None).await.is_err());
        // timing for a 10-minute episode start
        let long = dir.join("long10_aac.m4a").to_string_lossy().into_owned();
        let started = Instant::now();
        let samples = fingerprint::decode(&ffmpeg, &long, None, 600.0).await.unwrap();
        let decoded = started.elapsed();
        let fp = Fingerprint::from_samples(&samples);
        let total = started.elapsed();
        let started = Instant::now();
        let _ = compare(&fp, &eps["e2_coldopen_aac.m4a"].0);
        let cmp = started.elapsed();
        let self_cmp = {
            let s = Instant::now();
            let _ = compare(&fp, &fp);
            s.elapsed()
        };
        eprintln!(
            "10 min: decode {decoded:?}, fingerprint {:?}, total {total:?}, {} frames, {} bytes; compare 10 min vs 7 min {cmp:?}, 10 vs 10 min {self_cmp:?}",
            total - decoded,
            fp.len(),
            fp.to_bytes().len()
        );
    }
}

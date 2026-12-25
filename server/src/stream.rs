//! Captured streams: proxy with the captured request headers, disk prefetch, cache.

use std::{
    collections::{HashMap, HashSet},
    hash::{Hash, Hasher},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime},
};

use axum::{
    Json,
    body::{Body, Bytes},
    extract::{Path, Query, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Redirect, Response},
};
use serde::{Deserialize, Serialize};
use tokio::{io::AsyncWriteExt, task::JoinHandle};
use url::Url;

use crate::{
    lock,
    api::AppState,
    db::Table,
    error::{ApiError, ApiResult},
    hls::{self, ByteRange},
    scan,
};

const CACHE_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);
const CACHE_HEADER: &str = "x-flimmer-cache";
/// Pause between prefetch downloads so the upstream sees no burst.
const POLITE_PAUSE: Duration = Duration::from_millis(60);
/// A playlist is text; anything bigger is not one.
const PLAYLIST_MAX: usize = 8 * 1024 * 1024;
/// One cached segment. The cache is read back into memory, so a "segment" may not be a whole film.
const SEGMENT_MAX: u64 = 512 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StreamKind {
    Hls,
    Mp4,
}

/// A captured stream as stored in SQLite.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StreamRow {
    pub id: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub kind: StreamKind,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct BufferState {
    pub variant: usize,
    /// Where the player last said it is.
    pub position: f64,
    /// The stored stretch the position is in: from `from_seconds`, `ahead_seconds` long, up to `until_seconds`.
    pub from_seconds: f64,
    pub ahead_seconds: f64,
    pub until_seconds: f64,
    /// The window is loaded up to here (the film's end at the latest).
    pub window_end: f64,
    /// Stored stretches of the picture, in seconds.
    pub ranges: Vec<(f64, f64)>,
    /// Segment files on disk now and their size.
    pub files: usize,
    pub bytes: u64,
    /// Segments deleted since the start (watched, or left the window).
    pub dropped: u64,
    /// Everything in the window is stored.
    pub done: bool,
}

/// The sliding window of one stream: a task that follows the reported position.
struct Prefetch {
    task: JoinHandle<()>,
    state: Arc<Mutex<BufferState>>,
    pos: tokio::sync::watch::Sender<f64>,
    variant: usize,
    minutes: u32,
}

pub struct Streams {
    pub http: reqwest::Client,
    cache_dir: PathBuf,
    prefetch: Mutex<HashMap<String, Prefetch>>,
    /// Streams a player asked for since the start: a re-scan does not take them away mid-film.
    served: Mutex<HashSet<String>>,
}

enum Upstream {
    Expired,
    Status(u16),
    Net(String),
    /// Not an address the proxy may fetch (private network, loopback, no http).
    Blocked,
}

impl From<Upstream> for ApiError {
    fn from(e: Upstream) -> Self {
        match e {
            Upstream::Expired => ApiError::new(StatusCode::GONE, "expired"),
            Upstream::Status(s) => ApiError::bad_gateway(format!("upstream answered HTTP {s}")),
            Upstream::Net(m) => ApiError::bad_gateway(format!("upstream not reachable: {m}")),
            Upstream::Blocked => ApiError::forbidden("this address is not allowed"),
        }
    }
}

fn range_header((off, len): ByteRange) -> String {
    format!("bytes={off}-{}", off + len.max(1) - 1)
}

/// What an upstream may claim to be. Anything a browser would render or run as a page (HTML, SVG, XML, scripts)
/// is handed on as plain bytes, so a hostile stream host cannot put a page into Flimmer's origin.
fn safe_type(upstream: &str) -> Option<&str> {
    let kind = upstream.split(';').next().unwrap_or_default().trim().to_ascii_lowercase();
    let ok = kind.starts_with("video/")
        || kind.starts_with("audio/")
        || matches!(kind.as_str(), "application/octet-stream" | "application/vnd.apple.mpegurl" | "application/x-mpegurl" | "text/vtt" | "application/mp4" | "image/jpeg" | "image/png" | "image/webp");
    ok.then_some(upstream)
}

fn content_type(url: &str, upstream: Option<&str>) -> String {
    let path = url.split(['?', '#']).next().unwrap_or(url).to_ascii_lowercase();
    let by_ext = match path.rsplit('.').next().unwrap_or("") {
        "ts" => Some("video/mp2t"),
        "m4s" | "mp4" | "m4v" | "cmfv" => Some("video/mp4"),
        "m4a" | "cmfa" => Some("audio/mp4"),
        "aac" => Some("audio/aac"),
        "vtt" | "webvtt" => Some("text/vtt; charset=utf-8"),
        "key" => Some("application/octet-stream"),
        _ => None,
    };
    by_ext.or(upstream.and_then(safe_type)).unwrap_or("application/octet-stream").to_string()
}

impl Streams {
    pub fn new(cache_dir: PathBuf) -> Result<Self, String> {
        // Public addresses only, on every redirect hop (see `guard`).
        let http = crate::guard::outbound_client()?;
        Ok(Self { http, cache_dir, prefetch: Mutex::new(HashMap::new()), served: Mutex::new(HashSet::new()) })
    }

    /// Deletes cache folders that were not written to for 24 h.
    pub fn housekeeping(&self) {
        let Ok(entries) = std::fs::read_dir(&self.cache_dir) else { return };
        for entry in entries.flatten() {
            let old = entry
                .metadata()
                .and_then(|m| m.modified())
                .map(|t| SystemTime::now().duration_since(t).unwrap_or_default() > CACHE_MAX_AGE)
                .unwrap_or(false);
            if old {
                let path = entry.path();
                let _ = if path.is_dir() { std::fs::remove_dir_all(&path) } else { std::fs::remove_file(&path) };
            }
        }
    }

    fn dir(&self, id: &str) -> PathBuf {
        self.cache_dir.join(id)
    }

    fn cache_file(&self, id: &str, url: &str, range: Option<&str>) -> PathBuf {
        // DefaultHasher::new() uses fixed keys, so names are stable across restarts.
        let mut h = std::collections::hash_map::DefaultHasher::new();
        url.hash(&mut h);
        range.unwrap_or("").hash(&mut h);
        self.dir(id).join(format!("{:016x}.bin", h.finish()))
    }

    pub fn request(&self, headers: &[(String, String)], url: &str, range: Option<&str>) -> reqwest::RequestBuilder {
        let mut rb = self.http.get(url).header("Accept", "*/*");
        for (k, v) in headers {
            rb = rb.header(k, v);
        }
        if let Some(r) = range {
            rb = rb.header("Range", r);
        }
        rb
    }

    async fn send(&self, row: &StreamRow, url: &str, range: Option<&str>) -> Result<reqwest::Response, Upstream> {
        if !Url::parse(url).is_ok_and(|u| crate::guard::outbound_url_ok(&u)) {
            return Err(Upstream::Blocked);
        }
        let resp = self.request(&row.headers, url, range).send().await.map_err(|e| Upstream::Net(net_msg(&e)))?;
        match resp.status().as_u16() {
            401 | 403 | 410 => Err(Upstream::Expired),
            _ => Ok(resp),
        }
    }

    async fn text(&self, row: &StreamRow, url: &str) -> Result<(Url, String), Upstream> {
        let resp = self.send(row, url, None).await?;
        if !resp.status().is_success() {
            return Err(Upstream::Status(resp.status().as_u16()));
        }
        let base = resp.url().clone();
        let mut resp = resp;
        let mut body = Vec::new();
        while let Some(chunk) = resp.chunk().await.map_err(|e| Upstream::Net(net_msg(&e)))? {
            if body.len() + chunk.len() > PLAYLIST_MAX {
                return Err(Upstream::Net("the playlist is too large".into()));
            }
            body.extend_from_slice(&chunk);
        }
        Ok((base, String::from_utf8_lossy(&body).into_owned()))
    }

    /// Downloads `url` into the cache unless it is there already. Returns the file size.
    async fn fetch_to_cache(&self, row: &StreamRow, url: &str, range: Option<ByteRange>) -> Result<u64, Upstream> {
        let range = range.map(range_header);
        let dest = self.cache_file(&row.id, url, range.as_deref());
        if let Ok(meta) = tokio::fs::metadata(&dest).await {
            return Ok(meta.len());
        }
        let io = |e: std::io::Error| Upstream::Net(format!("cache write failed: {e}"));
        let mut resp = self.send(row, url, range.as_deref()).await?;
        // A server that ignores Range would hand us the whole file under a range key.
        let wanted = if range.is_some() { resp.status().as_u16() == 206 } else { resp.status().is_success() };
        if !wanted {
            return Err(Upstream::Status(resp.status().as_u16()));
        }
        tokio::fs::create_dir_all(self.dir(&row.id)).await.map_err(io)?;
        let part = dest.with_extension("part");
        let mut file = tokio::fs::File::create(&part).await.map_err(io)?;
        let mut size = 0u64;
        while let Some(chunk) = resp.chunk().await.map_err(|e| Upstream::Net(net_msg(&e)))? {
            file.write_all(&chunk).await.map_err(io)?;
            size += chunk.len() as u64;
            if size > SEGMENT_MAX {
                drop(file);
                let _ = tokio::fs::remove_file(&part).await;
                return Err(Upstream::Net("the segment is too large".into()));
            }
        }
        file.flush().await.map_err(io)?;
        drop(file);
        tokio::fs::rename(&part, &dest).await.map_err(io)?;
        Ok(size)
    }

    fn stop_prefetch(&self, id: &str) {
        if let Some(p) = lock(&self.prefetch).remove(id) {
            p.task.abort();
        }
    }

    /// Stops the prefetch and deletes the cache folder (the stream itself stays usable).
    pub async fn clear(&self, id: &str) {
        self.stop_prefetch(id);
        let _ = tokio::fs::remove_dir_all(self.dir(id)).await;
    }
}

/// reqwest errors can quote the URL (with tokens); keep only the reason.
fn net_msg(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "timeout".into()
    } else if e.is_connect() {
        "connection failed".into()
    } else {
        "transfer failed".into()
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn load(st: &AppState, id: &str) -> ApiResult<StreamRow> {
    if !valid_id(id) {
        return Err(ApiError::not_found("unknown stream"));
    }
    let row: StreamRow = st
        .db
        .blob_get(Table::Streams, id)?
        .and_then(|data| serde_json::from_str(&data).ok())
        .ok_or_else(|| ApiError::not_found("unknown stream"))?;
    lock(&st.streams.served).insert(id.to_string());
    Ok(row)
}

/// What intro learning ([`crate::detect`]) loaded for one episode's start.
#[derive(Debug, Clone, Copy, Default, Serialize)]
pub struct IntroFetch {
    /// Fetched from the source now.
    pub downloaded: u64,
    /// Taken from the prefetch cache (already loaded for playback).
    pub reused: u64,
}

/// Writes the first `seconds` of an HLS stream's sound to `out` for intro learning: the separate audio
/// playlist of the lowest variant when there is one, else the lowest variant itself. Segments the
/// prefetch already holds are read from disk; the rest is fetched once, politely, and not kept.
pub async fn intro_audio(st: &AppState, row: &StreamRow, seconds: f64, out: &std::path::Path) -> Result<IntroFetch, String> {
    hls_part(st, row, false, Reach::Start(seconds), out).await.map(|(got, _, _)| got)
}

/// Which stretch of an HLS stream [`hls_part`] loads.
#[derive(Debug, Clone, Copy)]
pub enum Reach {
    /// The first seconds.
    Start(f64),
    /// The last part, as long as the given rule says for the stream's length.
    End(fn(f64) -> f64),
}

/// Writes the end of an HLS stream's lowest video variant to `out` for credits detection. Gives what
/// was loaded, where the written part starts in the stream (s) and the stream's length (s).
pub async fn credits_video(st: &AppState, row: &StreamRow, window: fn(f64) -> f64, out: &std::path::Path) -> Result<(IntroFetch, f64, f64), String> {
    hls_part(st, row, true, Reach::End(window), out).await
}

async fn hls_part(st: &AppState, row: &StreamRow, video: bool, part: Reach, out: &std::path::Path) -> Result<(IntroFetch, f64, f64), String> {
    let s = &st.streams;
    let up = |e: Upstream| match e {
        Upstream::Expired => "the stream expired".to_string(),
        Upstream::Status(c) => format!("upstream status {c}"),
        Upstream::Net(m) => m,
        Upstream::Blocked => "address not allowed".to_string(),
    };
    let (mut base, mut text) = s.text(row, &row.url).await.map_err(up)?;
    if let Some(master) = hls::parse_master(&text) {
        // sorted best first: the last one is the smallest
        let v = master.variants.last().ok_or("the master playlist has no variants")?;
        let uri = if video { &v.uri } else { master.audio_uri(v, "").unwrap_or(&v.uri) };
        let url = base.join(uri).map_err(|e| e.to_string())?;
        (base, text) = s.text(row, url.as_str()).await.map_err(up)?;
    }
    let segs = hls::parse_media(&text);
    if segs.is_empty() {
        return Err("the media playlist has no segments".into());
    }
    if segs.iter().any(|g| g.key.is_some()) {
        return Err("the segments are encrypted".into());
    }
    let total = segs.last().map_or(0.0, |g| g.start + g.duration);
    let (from, to) = match part {
        Reach::Start(seconds) => (0.0, seconds),
        Reach::End(window) => ((total - window(total)).max(0.0), f64::INFINITY),
    };
    let wanted: Vec<_> = segs.iter().filter(|g| g.start + g.duration > from && g.start < to).collect();
    let first = wanted.first().map_or(0.0, |g| g.start);
    let mut parts: Vec<(String, Option<ByteRange>)> = Vec::new();
    for g in wanted {
        if let Some((uri, range)) = &g.map {
            let m = (base.join(uri).map_err(|e| e.to_string())?.to_string(), *range);
            if !parts.contains(&m) {
                parts.push(m);
            }
        }
        parts.push((base.join(&g.uri).map_err(|e| e.to_string())?.to_string(), g.range));
    }
    let io = |e: std::io::Error| format!("temp file: {e}");
    let mut file = tokio::fs::File::create(out).await.map_err(io)?;
    let mut got = IntroFetch::default();
    for (url, range) in parts {
        let rh = range.map(range_header);
        if let Ok(data) = tokio::fs::read(s.cache_file(&row.id, &url, rh.as_deref())).await {
            file.write_all(&data).await.map_err(io)?;
            got.reused += data.len() as u64;
            continue;
        }
        let mut resp = s.send(row, &url, rh.as_deref()).await.map_err(up)?;
        let ok = if rh.is_some() { resp.status().as_u16() == 206 } else { resp.status().is_success() };
        if !ok {
            return Err(format!("upstream status {}", resp.status().as_u16()));
        }
        let mut size = 0u64;
        while let Some(chunk) = resp.chunk().await.map_err(|e| net_msg(&e))? {
            size += chunk.len() as u64;
            if size > SEGMENT_MAX {
                return Err("the segment is too large".into());
            }
            file.write_all(&chunk).await.map_err(io)?;
        }
        got.downloaded += size;
        tokio::time::sleep(POLITE_PAUSE).await;
    }
    file.flush().await.map_err(io)?;
    Ok((got, first, total))
}

/// Flimmer's own proxy address of a plain-file stream, as ffmpeg reads it (`ik`: it has no session cookie).
pub fn intro_file_url(st: &AppState, row: &StreamRow) -> Option<String> {
    let base = Url::parse(&row.url).ok()?;
    Some(format!("http://127.0.0.1:{}{}&ik={}", st.torrents.port, hls::wrap(&row.id, &base, &row.url), st.guard.internal_key()))
}

type St = State<Arc<AppState>>;
type Params = Query<HashMap<String, String>>;

/// Largest segment the proxy takes into memory to move its timestamps ("sound earlier").
const SHIFT_BYTES_MAX: usize = 96 * 1024 * 1024;

/// "Sound earlier" as the player asks for it: `ad` = -1..-2000 ms (anything else: no shift), `vt` = the picture
/// track `<id>.<timescale>` the rewritten playlist put on an fMP4 segment address.
fn shift_of(q: &HashMap<String, String>) -> Option<hls::Shift> {
    let ad: i64 = q.get("ad")?.parse().ok()?;
    if !(-i64::from(hls::SHIFT_MAX_MS)..0).contains(&ad) {
        return None;
    }
    let track = q
        .get("vt")
        .and_then(|v| v.split_once('.'))
        .and_then(|(id, scale)| Some((id.parse().ok()?, scale.parse().ok()?)));
    Some(hls::Shift { ms: ad.unsigned_abs() as u32, track })
}

fn apply_shift(body: &mut [u8], shift: Option<hls::Shift>) {
    if let Some(s) = shift {
        hls::shift_segment(body, &s);
    }
}

/// One file of this stream (or a byte range of it) in memory; `None` when it fails or is too large.
async fn fetch_bytes(st: &AppState, row: &StreamRow, url: &str, range: Option<ByteRange>) -> Option<Vec<u8>> {
    let range = range.map(range_header);
    let mut resp = st.streams.send(row, url, range.as_deref()).await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let mut body = Vec::new();
    while let Some(chunk) = resp.chunk().await.ok()? {
        if body.len() + chunk.len() > SHIFT_BYTES_MAX {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    Some(body)
}

/// Whether the proxy can play this stream with the sound earlier: its first segment is MPEG-TS or fMP4 with a
/// picture track whose timestamps are readable.
async fn can_shift(st: &AppState, row: &StreamRow) -> Option<bool> {
    let (mut base, mut text) = st.streams.text(row, &row.url).await.ok()?;
    if let Some(master) = hls::parse_master(&text) {
        let uri = base.join(&master.variants.first()?.uri).ok()?;
        (base, text) = st.streams.text(row, uri.as_str()).await.ok()?;
    }
    let seg = hls::parse_media(&text).into_iter().next()?;
    let track = match &seg.map {
        Some((uri, range)) => {
            let init = fetch_bytes(st, row, base.join(uri).ok()?.as_str(), *range).await?;
            Some(hls::mp4_track(&init, hls::Kind::Video)?)
        }
        None => None,
    };
    let mut data = fetch_bytes(st, row, base.join(&seg.uri).ok()?.as_str(), seg.range).await?;
    Some(hls::shift_segment(&mut data, &hls::Shift { ms: 1000, track }) > 0)
}

/// `GET /api/stream/{id}/shift`: can `ad=-<ms>` ("sound earlier") be applied to this stream?
pub async fn shift_probe(State(st): St, Path(id): Path<String>) -> ApiResult<Json<serde_json::Value>> {
    let row = load(&st, &id)?;
    let ok = row.kind == StreamKind::Hls && can_shift(&st, &row).await.unwrap_or(false);
    Ok(Json(serde_json::json!({ "audio_early": ok })))
}

pub async fn master(
    State(st): St,
    Path(id): Path<String>,
    Query(q): Params,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let row = load(&st, &id)?;
    if row.kind == StreamKind::Mp4 {
        // A plain file has no playlist: `<video src>` follows this to the proxied file.
        let base = Url::parse(&row.url).map_err(|_| ApiError::not_found("unknown stream"))?;
        return Ok(Redirect::temporary(&hls::wrap(&id, &base, &row.url)).into_response());
    }
    let url = row.url.clone();
    proxy(&st, &row, &url, &headers, shift_of(&q)).await
}

/// `GET /api/stream/{id}/file`: a plain file under an address that does not end in `.m3u8`. Chromium takes the
/// name of the first address for the type, even across the redirect of `master`, and then fails to parse the film.
pub async fn file(State(st): St, Path(id): Path<String>, headers: HeaderMap) -> ApiResult<Response> {
    let row = load(&st, &id)?;
    if row.kind != StreamKind::Mp4 {
        return Err(ApiError::bad_request("this stream is a playlist"));
    }
    let url = row.url.clone();
    proxy(&st, &row, &url, &headers, None).await
}

pub async fn resource(
    State(st): St,
    Path(id): Path<String>,
    Query(q): Params,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let row = load(&st, &id)?;
    let url = q.get("u").ok_or_else(|| ApiError::bad_request("'u' is required"))?;
    // Only what the server itself wrote into this stream's playlists: the signature covers stream id and URL.
    // So the proxy cannot be pointed at other hosts, and the captured headers go nowhere else.
    if !q.get("s").is_some_and(|sig| crate::guard::stream_signed(&id, url, sig)) {
        return Err(ApiError::forbidden("this address does not belong to the stream"));
    }
    if !Url::parse(url).is_ok_and(|u| crate::guard::outbound_url_ok(&u)) {
        return Err(ApiError::forbidden("this address is not allowed"));
    }
    let range = headers.get(header::RANGE).and_then(|v| v.to_str().ok()).map(str::trim);
    let shift = shift_of(&q);
    if let Some(resp) = from_cache(&st.streams, &id, url, range, shift).await {
        return Ok(resp);
    }
    proxy(&st, &row, url, &headers, shift).await
}

/// `bytes=a-b` / `bytes=a-` against a body of `len` bytes.
fn slice_range(range: &str, len: u64) -> Option<(u64, u64)> {
    let (a, b) = range.strip_prefix("bytes=")?.split_once('-')?;
    let start: u64 = a.trim().parse().ok()?;
    let end = match b.trim() {
        "" => len.checked_sub(1)?,
        b => b.parse::<u64>().ok()?.min(len.checked_sub(1)?),
    };
    (start <= end).then_some((start, end))
}

async fn from_cache(
    streams: &Streams,
    id: &str,
    url: &str,
    range: Option<&str>,
    shift: Option<hls::Shift>,
) -> Option<Response> {
    let ctype = content_type(url, None);
    let build = |status: StatusCode, body: Vec<u8>, content_range: Option<String>| {
        let mut resp = (status, body).into_response();
        let h = resp.headers_mut();
        h.insert(header::CONTENT_TYPE, HeaderValue::from_str(&ctype).ok()?);
        h.insert(CACHE_HEADER, HeaderValue::from_static("hit"));
        h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
        if let Some(cr) = content_range {
            h.insert(header::CONTENT_RANGE, HeaderValue::from_str(&cr).ok()?);
        }
        Some(resp)
    };
    // the cache holds the files as they came; a shift is applied to what goes out
    if let Some(r) = range {
        // exactly this byte range was prefetched (EXT-X-BYTERANGE playlists)
        if let Ok(mut body) = tokio::fs::read(streams.cache_file(id, url, Some(r))).await {
            apply_shift(&mut body, shift);
            let cr = format!("{}/*", r.replacen('=', " ", 1));
            return build(StatusCode::PARTIAL_CONTENT, body, Some(cr));
        }
    }
    let mut body = tokio::fs::read(streams.cache_file(id, url, None)).await.ok()?;
    match range {
        None => {
            apply_shift(&mut body, shift);
            build(StatusCode::OK, body, None)
        }
        Some(r) => {
            let len = body.len() as u64;
            let (a, b) = slice_range(r, len)?;
            let mut part = body[a as usize..=b as usize].to_vec();
            apply_shift(&mut part, shift);
            build(StatusCode::PARTIAL_CONTENT, part, Some(format!("bytes {a}-{b}/{len}")))
        }
    }
}

async fn proxy(
    st: &AppState,
    row: &StreamRow,
    url: &str,
    req_headers: &HeaderMap,
    shift: Option<hls::Shift>,
) -> ApiResult<Response> {
    let range = req_headers.get(header::RANGE).and_then(|v| v.to_str().ok());
    let mut resp = st.streams.send(row, url, range).await?;
    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let base = resp.url().clone();
    let up = |name: header::HeaderName| resp.headers().get(&name).and_then(|v| v.to_str().ok()).map(str::to_owned);
    let (ctype, clen, crange) =
        (up(header::CONTENT_TYPE), up(header::CONTENT_LENGTH), up(header::CONTENT_RANGE));
    let encoded = resp.headers().contains_key(header::CONTENT_ENCODING);

    let first = resp.chunk().await.map_err(|e| Upstream::Net(net_msg(&e)))?.unwrap_or_default();
    let head = String::from_utf8_lossy(&first[..first.len().min(64)]).into_owned();
    if status.is_success() && hls::is_playlist(&head) {
        let mut body = first.to_vec();
        while let Some(chunk) = resp.chunk().await.map_err(|e| Upstream::Net(net_msg(&e)))? {
            if body.len() + chunk.len() > PLAYLIST_MAX {
                return Err(ApiError::bad_gateway("the playlist is too large"));
            }
            body.extend_from_slice(&chunk);
        }
        let body = String::from_utf8_lossy(&body);
        let text = match shift {
            None => hls::rewrite(&row.id, &base, &body),
            Some(shift) => {
                // fMP4: the picture track of every init file, so the segment addresses can name it
                let mut seen: HashMap<String, Option<(u32, u32)>> = HashMap::new();
                for seg in hls::parse_media(&body) {
                    let Some((uri, range)) = seg.map else { continue };
                    if seen.contains_key(&uri) {
                        continue;
                    }
                    let track = match base.join(&uri) {
                        Ok(abs) => fetch_bytes(st, row, abs.as_str(), range)
                            .await
                            .and_then(|init| hls::mp4_track(&init, hls::Kind::Video)),
                        Err(_) => None,
                    };
                    seen.insert(uri, track);
                }
                let tracks: HashMap<String, (u32, u32)> =
                    seen.into_iter().filter_map(|(k, v)| Some((k, v?))).collect();
                hls::rewrite_shift(&row.id, &base, &body, shift.ms, &tracks)
            }
        };
        return Ok((
            [
                (header::CONTENT_TYPE, "application/vnd.apple.mpegurl"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            text,
        )
            .into_response());
    }

    let body = match shift {
        // "sound earlier": the whole segment in memory, the picture's timestamps moved, same size
        Some(shift) if status.is_success() => {
            let mut all = first.to_vec();
            while let Some(chunk) = resp.chunk().await.map_err(|e| Upstream::Net(net_msg(&e)))? {
                if all.len() + chunk.len() > SHIFT_BYTES_MAX {
                    return Err(ApiError::bad_gateway("the segment is too large"));
                }
                all.extend_from_slice(&chunk);
            }
            hls::shift_segment(&mut all, &shift);
            Body::from(all)
        }
        _ => {
            let stream = futures_util::stream::unfold((Some(first), Some(resp)), |(first, resp)| async move {
                if let Some(b) = first {
                    return Some((Ok::<Bytes, reqwest::Error>(b), (None, resp)));
                }
                let mut resp = resp?;
                match resp.chunk().await {
                    Ok(Some(b)) => Some((Ok(b), (None, Some(resp)))),
                    Ok(None) => None,
                    Err(e) => Some((Err(e), (None, None))),
                }
            });
            Body::from_stream(stream)
        }
    };
    let mut out = Response::new(body);
    *out.status_mut() = status;
    let h = out.headers_mut();
    let mut set = |name: header::HeaderName, value: Option<String>| {
        if let Some(v) = value.and_then(|v| HeaderValue::from_str(&v).ok()) {
            h.insert(name, v);
        }
    };
    set(header::CONTENT_TYPE, Some(content_type(url, ctype.as_deref())));
    set(header::CONTENT_RANGE, crange);
    if !encoded {
        set(header::CONTENT_LENGTH, clen);
    }
    set(header::ACCEPT_RANGES, Some("bytes".into()));
    h.insert(CACHE_HEADER, HeaderValue::from_static("miss"));
    Ok(out)
}

#[derive(Deserialize)]
pub struct PrefetchParams {
    #[serde(default)]
    variant: usize,
    #[serde(default)]
    from: f64,
}

/// `POST /api/stream/{id}/prefetch?variant=&from=`: the player's position. The first report starts the window,
/// later ones move it; another quality or window length starts it over.
pub async fn prefetch(
    State(st): St,
    Path(id): Path<String>,
    Query(p): Query<PrefetchParams>,
) -> ApiResult<StatusCode> {
    let row = load(&st, &id)?;
    // A single file has no segments to place in time.
    if row.kind != StreamKind::Hls {
        return Err(ApiError::bad_request("prefetch needs an HLS stream"));
    }
    if !p.from.is_finite() || p.from < 0.0 {
        return Err(ApiError::bad_request("'from' must be seconds >= 0"));
    }
    let settings = scan::load_settings(&st)?;
    let minutes = settings.prefetch_minutes;
    if let Some(run) = lock(&st.streams.prefetch).get(&id) {
        if run.variant == p.variant && run.minutes == minutes && !run.task.is_finished() {
            let _ = run.pos.send(p.from);
            return Ok(StatusCode::NO_CONTENT);
        }
    }

    // Resolve the playlists first so a bad index or an expired stream is answered here.
    let (base, body) = st.streams.text(&row, &row.url).await?;
    let mut playlists = Vec::with_capacity(2);
    match hls::parse_master(&body) {
        Some(master) => {
            let variant =
                master.variants.get(p.variant).ok_or_else(|| ApiError::bad_request("'variant' is out of range"))?;
            // the video, plus its audio when that is a playlist of its own
            let audio = master.audio_uri(variant, &settings.filter.audio_lang);
            for uri in std::iter::once(variant.uri.as_str()).chain(audio) {
                let url = base.join(uri).map_err(|_| ApiError::bad_gateway("playlist URI is not a URL"))?;
                playlists.push(st.streams.text(&row, url.as_str()).await?);
            }
        }
        None if p.variant == 0 => playlists.push((base, body)),
        None => return Err(ApiError::bad_request("'variant' is out of range")),
    }
    let units = units_of(&playlists);

    // What is stored for another quality is of no use any more.
    let old = lock(&st.streams.prefetch).get(&id).map(|r| r.variant);
    if old.is_some_and(|v| v != p.variant) {
        st.streams.clear(&id).await;
    } else {
        st.streams.stop_prefetch(&id);
    }
    let (tx, rx) = tokio::sync::watch::channel(p.from);
    let state = Arc::new(Mutex::new(BufferState { variant: p.variant, position: p.from, ..Default::default() }));
    let task = tokio::spawn(run_window(st.clone(), row, units, minutes, rx, state.clone()));
    let run = Prefetch { task, state, pos: tx, variant: p.variant, minutes };
    if let Some(earlier) = lock(&st.streams.prefetch).insert(id, run) {
        earlier.task.abort();
    }
    Ok(StatusCode::NO_CONTENT)
}

/// One file a segment needs: (absolute URL, byte range).
type Part = (String, Option<ByteRange>);
/// (track, start, end) of one segment, in seconds.
type Span = (usize, f64, f64);

/// Kept behind the position, so a short jump back still plays from disk.
const BACK_SECONDS: f64 = 30.0;
/// Stored segments this far past the window stay when the window moves back a little.
const AHEAD_SLACK: f64 = 120.0;
/// One stream's store on disk at most (the server also runs on phones).
const STORE_MAX: u64 = 1024 * 1024 * 1024;
/// A player that stopped reporting without a goodbye frees the store after this.
const IDLE: Duration = Duration::from_secs(20 * 60);
/// Longest pause before a failed download is tried again (unstable connection).
const RETRY_MAX: Duration = Duration::from_secs(30);
/// Segment boundaries closer than this count as touching.
const GAP: f64 = 0.05;

struct Unit {
    span: Span,
    /// Key and init file: shared by many segments, small, they stay.
    shared: Vec<Part>,
    media: Part,
}

/// All segments of all playlists, by start time (video and audio interleaved, so both are stored equally far).
fn units_of(playlists: &[(Url, String)]) -> Vec<Unit> {
    let mut units = Vec::new();
    for (track, (base, body)) in playlists.iter().enumerate() {
        let abs = |uri: &str| base.join(uri).map(String::from).ok();
        for seg in hls::parse_media(body) {
            let Some(url) = abs(&seg.uri) else { continue };
            let mut shared = Vec::with_capacity(2);
            shared.extend(seg.key.as_deref().and_then(abs).map(|u| (u, None)));
            shared.extend(seg.map.as_ref().and_then(|(u, r)| Some((abs(u)?, *r))));
            units.push(Unit { span: (track, seg.start, seg.start + seg.duration), shared, media: (url, seg.range) });
        }
    }
    units.sort_by(|a, b| a.span.1.total_cmp(&b.span.1).then(a.span.0.cmp(&b.span.0)));
    units
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct Window {
    keep_from: f64,
    load_from: f64,
    load_to: f64,
    keep_to: f64,
}

/// Loaded: from the position `minutes` ahead. Kept: a little behind it and a little past the end.
fn window(pos: f64, minutes: u32) -> Window {
    let pos = pos.max(0.0);
    let load_to = pos + f64::from(minutes) * 60.0;
    Window { keep_from: (pos - BACK_SECONDS).max(0.0), load_from: pos, load_to, keep_to: load_to + AHEAD_SLACK }
}

fn in_load(s: &Span, w: &Window) -> bool {
    s.2 > w.load_from && s.1 < w.load_to
}

/// The earliest segment of the window that is not stored; none while the store is full.
fn next_missing(spans: &[Span], have: &[Option<u64>], w: &Window, max: u64) -> Option<usize> {
    if have.iter().flatten().sum::<u64>() >= max {
        return None;
    }
    (0..spans.len()).find(|&i| have[i].is_none() && in_load(&spans[i], w))
}

/// Stored segments outside what is kept: watched ones, and those far past a window that moved back.
fn to_drop(spans: &[Span], have: &[Option<u64>], w: &Window) -> Vec<usize> {
    (0..spans.len()).filter(|&i| have[i].is_some() && (spans[i].2 <= w.keep_from || spans[i].1 >= w.keep_to)).collect()
}

/// Stored stretches of one track, merged.
fn ranges(spans: &[Span], have: &[Option<u64>], track: usize) -> Vec<(f64, f64)> {
    let mut out: Vec<(f64, f64)> = Vec::new();
    for (s, h) in spans.iter().zip(have) {
        if s.0 != track || h.is_none() {
            continue;
        }
        match out.last_mut() {
            Some(last) if s.1 <= last.1 + GAP => last.1 = last.1.max(s.2),
            _ => out.push((s.1, s.2)),
        }
    }
    out
}

/// The stretch around `pos` that every track has stored.
fn stretch_at(spans: &[Span], have: &[Option<u64>], pos: f64) -> Option<(f64, f64)> {
    let tracks: HashSet<usize> = spans.iter().map(|s| s.0).collect();
    let mut acc: Option<(f64, f64)> = None;
    for t in tracks {
        let r = ranges(spans, have, t).into_iter().find(|r| r.0 <= pos + GAP && pos < r.1)?;
        acc = Some(acc.map_or(r, |a| (a.0.max(r.0), a.1.min(r.1))));
    }
    acc
}

fn publish(state: &Mutex<BufferState>, spans: &[Span], have: &[Option<u64>], at: f64, w: &Window, dropped: u64) {
    let (from, until) = stretch_at(spans, have, at).unwrap_or((at, at));
    let end = spans.iter().map(|s| s.2).fold(0.0, f64::max);
    let mut s = lock(state);
    s.position = at;
    s.from_seconds = from;
    s.until_seconds = until;
    s.ahead_seconds = (until - from).max(0.0);
    s.window_end = w.load_to.min(end);
    s.ranges = ranges(spans, have, 0);
    s.files = have.iter().flatten().count();
    s.bytes = have.iter().flatten().sum();
    s.dropped = dropped;
    s.done = next_missing(spans, have, w, STORE_MAX).is_none();
}

async fn fetch_unit(streams: &Streams, row: &StreamRow, unit: &Unit) -> Result<u64, Upstream> {
    for (url, range) in &unit.shared {
        streams.fetch_to_cache(row, url, *range).await?;
    }
    streams.fetch_to_cache(row, &unit.media.0, unit.media.1).await
}

/// Holds the window around the reported position: one download at a time, the earliest missing segment first;
/// a jump cancels a download that left the window, watched segments are deleted.
async fn run_window(
    st: Arc<AppState>,
    row: StreamRow,
    units: Vec<Unit>,
    minutes: u32,
    mut pos: tokio::sync::watch::Receiver<f64>,
    state: Arc<Mutex<BufferState>>,
) {
    let streams = &st.streams;
    let file = |u: &Unit| streams.cache_file(&row.id, &u.media.0, u.media.1.map(range_header).as_deref());
    let spans: Vec<Span> = units.iter().map(|u| u.span).collect();
    // what an earlier window of the same quality left on disk counts
    let mut have: Vec<Option<u64>> = Vec::with_capacity(units.len());
    for u in &units {
        have.push(tokio::fs::metadata(file(u)).await.ok().map(|m| m.len()));
    }
    let mut dropped = 0u64;
    let mut retry = Duration::from_secs(2);
    let idle = 'run: loop {
        let at = *pos.borrow_and_update();
        let w = window(at, minutes);
        for i in to_drop(&spans, &have, &w) {
            let _ = tokio::fs::remove_file(file(&units[i])).await;
            have[i] = None;
            dropped += 1;
        }
        publish(&state, &spans, &have, at, &w, dropped);
        let Some(i) = next_missing(&spans, &have, &w, STORE_MAX) else {
            match tokio::time::timeout(IDLE, pos.changed()).await {
                Ok(Ok(())) => continue,
                Ok(Err(_)) => break false,
                Err(_) => break true,
            }
        };
        let unit = &units[i];
        let fetch = fetch_unit(streams, &row, unit);
        tokio::pin!(fetch);
        let res = loop {
            tokio::select! {
                r = &mut fetch => break Some(r),
                ch = pos.changed() => {
                    if ch.is_err() {
                        break 'run false;
                    }
                    if !in_load(&unit.span, &window(*pos.borrow(), minutes)) {
                        break None;
                    }
                }
            }
        };
        match res {
            // jumped away: start over at the new position
            None => {
                let _ = tokio::fs::remove_file(file(unit).with_extension("part")).await;
            }
            Some(Ok(n)) => {
                have[i] = Some(n);
                retry = Duration::from_secs(2);
                tokio::time::sleep(POLITE_PAUSE).await;
            }
            // expired or refused: what is stored still plays, nothing more comes
            Some(Err(Upstream::Expired | Upstream::Blocked | Upstream::Status(400..=499))) => break false,
            // connection trouble: try again a little later, at once when the player jumps
            Some(Err(_)) => {
                if let Ok(Err(_)) = tokio::time::timeout(retry, pos.changed()).await {
                    break false;
                }
                retry = (retry * 2).min(RETRY_MAX);
            }
        }
    };
    if idle {
        // nobody reported for a long time: let go, unless a newer window took over meanwhile
        let mine = {
            let mut map = lock(&streams.prefetch);
            let mine = map.get(&row.id).is_some_and(|p| Arc::ptr_eq(&p.state, &state));
            if mine {
                map.remove(&row.id);
            }
            mine
        };
        if mine {
            let _ = tokio::fs::remove_dir_all(streams.dir(&row.id)).await;
        }
    }
}

pub async fn buffer(State(st): St, Path(id): Path<String>) -> ApiResult<Json<BufferState>> {
    load(&st, &id)?;
    let state = lock(&st.streams.prefetch).get(&id).map(|p| lock(&p.state).clone());
    Ok(Json(state.unwrap_or_default()))
}

pub async fn delete(State(st): St, Path(id): Path<String>) -> ApiResult<StatusCode> {
    if !valid_id(&id) {
        return Err(ApiError::not_found("unknown stream"));
    }
    st.streams.clear(&id).await;
    Ok(StatusCode::NO_CONTENT)
}

/// Removes a stream completely (replaced by a re-scan). One a player already uses stays (the film on stage goes on
/// with it); it ages out with the day-old rows.
pub async fn forget(st: &AppState, id: &str) {
    if valid_id(id) && !lock(&st.streams.served).contains(id) {
        st.streams.clear(id).await;
        let _ = st.db.blob_delete(Table::Streams, id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One track of `n` segments of 6 s each.
    fn track(n: usize) -> Vec<Span> {
        (0..n).map(|i| (0, i as f64 * 6.0, (i + 1) as f64 * 6.0)).collect()
    }

    #[test]
    fn window_starts_at_the_position_not_at_zero() {
        let w = window(23.0 * 60.0, 10);
        assert_eq!((w.load_from, w.load_to), (1380.0, 1980.0));
        assert_eq!(w.keep_from, 1350.0);
        assert_eq!(window(10.0, 2).keep_from, 0.0);
        // a 12-minute film, at 5:00 with a 2-minute window: the first missing segment is the one playing
        let spans = track(120);
        let have = vec![None; spans.len()];
        assert_eq!(next_missing(&spans, &have, &window(300.0, 2), u64::MAX), Some(50));
        assert_eq!(next_missing(&spans, &have, &window(303.0, 2), u64::MAX), Some(50));
    }

    #[test]
    fn loads_in_order_and_stops_at_the_window_end() {
        let spans = track(120);
        let mut have = vec![None; spans.len()];
        let w = window(300.0, 2);
        let mut got = Vec::new();
        while let Some(i) = next_missing(&spans, &have, &w, u64::MAX) {
            have[i] = Some(1);
            got.push(i);
        }
        assert_eq!(got, (50..70).collect::<Vec<_>>());
        assert_eq!(stretch_at(&spans, &have, 300.0), Some((300.0, 420.0)));
        assert_eq!(ranges(&spans, &have, 0), vec![(300.0, 420.0)]);
    }

    #[test]
    fn watched_segments_are_dropped_behind_the_back_buffer() {
        let spans = track(120);
        let mut have = vec![None; spans.len()];
        (50..70).for_each(|i| have[i] = Some(1));
        // playing on to 6:00: everything before 5:30 goes, 5:30.. stays
        let drop = to_drop(&spans, &have, &window(360.0, 2));
        assert_eq!(drop, (50..55).collect::<Vec<_>>());
        // a jump back to 1:00: the stretch far past the new window goes too
        let back = window(60.0, 2);
        assert!(to_drop(&spans, &have, &back).iter().all(|&i| spans[i].1 >= back.keep_to));
        assert_eq!(to_drop(&spans, &have, &back).len(), 20);
        assert_eq!(next_missing(&spans, &have, &back, u64::MAX), Some(10));
    }

    #[test]
    fn a_gap_ends_the_stretch_and_the_store_has_a_limit() {
        let spans = track(20);
        let mut have = vec![None; spans.len()];
        [2, 3, 5].iter().for_each(|&i| have[i] = Some(100));
        assert_eq!(ranges(&spans, &have, 0), vec![(12.0, 24.0), (30.0, 36.0)]);
        assert_eq!(stretch_at(&spans, &have, 13.0), Some((12.0, 24.0)));
        assert_eq!(stretch_at(&spans, &have, 25.0), None);
        let w = window(12.0, 10);
        assert_eq!(next_missing(&spans, &have, &w, u64::MAX), Some(4));
        assert_eq!(next_missing(&spans, &have, &w, 300), None);
    }

    #[test]
    fn video_and_audio_are_stored_equally_far() {
        // video 6 s, audio 4 s segments
        let mut spans: Vec<Span> = track(10);
        spans.extend((0..15).map(|i| (1, i as f64 * 4.0, (i + 1) as f64 * 4.0)));
        spans.sort_by(|a, b| a.1.total_cmp(&b.1).then(a.0.cmp(&b.0)));
        let mut have = vec![None; spans.len()];
        let w = window(0.0, 1);
        for _ in 0..6 {
            let i = next_missing(&spans, &have, &w, u64::MAX).unwrap();
            have[i] = Some(1);
        }
        // first six by start time: v0 a0 a1 v1 a2 v2 → both tracks reach 12 s
        assert_eq!(stretch_at(&spans, &have, 0.0), Some((0.0, 12.0)));
    }
}

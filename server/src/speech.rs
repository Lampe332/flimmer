//! Subtitles made while watching: a short window of the running video's sound goes through a local Whisper model
//! (whisper.cpp) and comes back as timed lines in the wanted language.
//!
//! Neither the program nor a model ships with Flimmer. The viewer downloads both in the settings: fixed files from
//! the whisper.cpp project, kept only when their SHA-256 matches, below `data/speech`.
//!
//! The player asks for one window after the other, so nothing runs while nobody watches, and a dropped request
//! stops its programs. Sound and text only pass through pipes: no part of a video is written to disk.
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};

use axum::{
    Extension, Json, Router,
    extract::{Path as UrlPath, Query, State},
    http::{HeaderMap, StatusCode, header},
    routing::{delete, get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{io::AsyncWriteExt, process::Command, sync::Semaphore, time::timeout};
use tokio_util::sync::CancellationToken;

use crate::{
    api::{AppState, St},
    db::Table,
    error::{ApiError, ApiResult},
    guard, subs,
};

const RATE: usize = 16_000;
/// Whisper reads 30 s at once; a little less keeps a window within one pass.
const WINDOW: f64 = 28.0;
const LIMIT: Duration = Duration::from_secs(120);
/// The model takes many cores: one window at a time.
static SLOT: Semaphore = Semaphore::const_new(1);

// ---------- what can be downloaded ----------

/// A file of a fixed version: address, size and SHA-256 as the project publishes them.
struct Asset {
    file: &'static str,
    url: &'static str,
    size: u64,
    sha256: &'static str,
}

const PROGRAM: Asset = Asset {
    file: "whisper-b5907.zip",
    url: "https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip",
    size: 9_168_428,
    sha256: "ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b",
};
/// Finds the stretches with speech; without it the model invents sentences over music and noise.
const VAD: Asset = Asset {
    file: "ggml-silero-v5.1.2.bin",
    url: "https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/ggml-silero-v5.1.2.bin",
    size: 885_098,
    sha256: "29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf",
};
/// From quick to exact; the id is what the UI and the settings use.
const MODELS: [(&str, Asset); 3] = [
    (
        "small",
        Asset {
            file: "ggml-small-q5_1.bin",
            url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small-q5_1.bin",
            size: 190_085_487,
            sha256: "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb",
        },
    ),
    (
        "turbo",
        Asset {
            file: "ggml-large-v3-turbo-q5_0.bin",
            url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo-q5_0.bin",
            size: 574_041_195,
            sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
        },
    ),
    (
        "full",
        Asset {
            file: "ggml-large-v3-turbo.bin",
            url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo.bin",
            size: 1_624_555_275,
            sha256: "1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69",
        },
    ),
];

/// The published program is a Windows build; elsewhere the feature is not offered.
const SUPPORTED: bool = cfg!(all(windows, target_arch = "x86_64"));
const SETTINGS_KEY: &str = "speech";

fn asset(id: &str) -> Option<&'static Asset> {
    MODELS.iter().find(|(m, _)| *m == id).map(|(_, a)| a)
}

fn dir() -> PathBuf {
    crate::paths::data().join("speech")
}

fn cli(dir: &Path) -> PathBuf {
    dir.join("whisper-b5907").join("whisper-cli.exe")
}

/// Complete as far as the size tells; the checksum was compared before the file got its name.
fn there(dir: &Path, a: &Asset) -> bool {
    dir.join(a.file).metadata().is_ok_and(|m| m.is_file() && m.len() == a.size)
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct Settings {
    model: String,
}

/// The chosen model when it is on the PC, else the best one that is.
fn active(st: &AppState, dir: &Path) -> Option<&'static str> {
    if !SUPPORTED || !cli(dir).is_file() || !there(dir, &VAD) {
        return None;
    }
    let want: Settings = st.db.blob_get(Table::Settings, SETTINGS_KEY).ok().flatten().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    let have = |id: &str| asset(id).is_some_and(|a| there(dir, a));
    let ids = MODELS.map(|(id, _)| id);
    ids.into_iter().find(|id| *id == want.model && have(id)).or_else(|| ids.into_iter().rev().find(|id| have(id)))
}

fn choose(st: &AppState, id: &str) -> ApiResult<()> {
    let data = serde_json::to_string(&Settings { model: id.to_owned() }).map_err(|_| ApiError::internal("could not encode settings"))?;
    st.db.blob_put(Table::Settings, SETTINGS_KEY, &data)
}

// ---------- download ----------

struct Job {
    model: &'static str,
    done: u64,
    total: u64,
    /// A code for the UI once it failed: `network`, `checksum`, `disk`.
    error: Option<&'static str>,
    stop: CancellationToken,
}
static JOB: Mutex<Option<Job>> = Mutex::new(None);

fn job<T>(f: impl FnOnce(&mut Option<Job>) -> T) -> T {
    f(&mut JOB.lock().unwrap_or_else(|e| e.into_inner()))
}

/// One file into `dir`: written under a `.part` name and renamed only when size and SHA-256 match.
async fn fetch(client: &reqwest::Client, dir: &Path, a: &Asset, progress: impl Fn(u64)) -> Result<(), &'static str> {
    let part = dir.join(format!("{}.part", a.file));
    let run = async {
        let mut res = client.get(a.url).send().await.map_err(|_| "network")?;
        if !res.status().is_success() {
            return Err("network");
        }
        let mut out = tokio::fs::File::create(&part).await.map_err(|_| "disk")?;
        let (mut hash, mut len) = (Sha256::new(), 0u64);
        while let Some(chunk) = res.chunk().await.map_err(|_| "network")? {
            len += chunk.len() as u64;
            if len > a.size {
                return Err("checksum");
            }
            hash.update(&chunk);
            out.write_all(&chunk).await.map_err(|_| "disk")?;
            progress(chunk.len() as u64);
        }
        out.flush().await.map_err(|_| "disk")?;
        drop(out);
        let sum: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
        if len != a.size || sum != a.sha256 {
            return Err("checksum");
        }
        tokio::fs::rename(&part, dir.join(a.file)).await.map_err(|_| "disk")
    };
    let done = run.await;
    if done.is_err() {
        let _ = tokio::fs::remove_file(&part).await;
    }
    done
}

/// The program's files out of the checked archive, with the `tar` that Windows brings along.
async fn unpack(dir: &Path) -> Result<(), &'static str> {
    let target = cli(dir).parent().map(Path::to_path_buf).ok_or("disk")?;
    let fresh = dir.join("unpack.part");
    let _ = tokio::fs::remove_dir_all(&fresh).await;
    tokio::fs::create_dir_all(&fresh).await.map_err(|_| "disk")?;
    let tar = PathBuf::from(std::env::var_os("SystemRoot").ok_or("disk")?).join("System32").join("tar.exe");
    let mut cmd = Command::new(tar);
    cmd.arg("-xf").arg(dir.join(PROGRAM.file)).arg("-C").arg(&fresh).args(["--strip-components", "1"]);
    cmd.args(["Release/whisper-cli.exe", "Release/whisper.dll", "Release/ggml.dll", "Release/ggml-base.dll", "Release/ggml-cpu-*.dll"]);
    cmd.stdin(Stdio::null());
    quiet(&mut cmd);
    if !cmd.output().await.is_ok_and(|o| o.status.success()) {
        return Err("disk");
    }
    let _ = tokio::fs::remove_dir_all(&target).await;
    tokio::fs::rename(&fresh, &target).await.map_err(|_| "disk")?;
    let _ = tokio::fs::remove_file(dir.join(PROGRAM.file)).await;
    Ok(())
}

async fn download(id: &'static str, dir: &Path) -> Result<(), &'static str> {
    tokio::fs::create_dir_all(dir).await.map_err(|_| "disk")?;
    let client = reqwest::Client::builder()
        .user_agent(concat!("Flimmer v", env!("CARGO_PKG_VERSION")))
        .https_only(true)
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(60))
        .build()
        .map_err(|_| "network")?;
    let add = |n| job(|j| if let Some(j) = j { j.done += n });
    if !cli(dir).is_file() {
        fetch(&client, dir, &PROGRAM, add).await?;
        unpack(dir).await?;
    }
    for a in [Some(&VAD), asset(id)].into_iter().flatten() {
        if !there(dir, a) {
            fetch(&client, dir, a, add).await?;
        }
    }
    Ok(())
}

fn state_json(st: &AppState) -> Value {
    let dir = dir();
    let job = job(|j| j.as_ref().map(|j| json!({ "model": j.model, "done": j.done, "total": j.total, "error": j.error })));
    json!({
        "supported": SUPPORTED,
        "active": active(st, &dir),
        "models": MODELS.iter().map(|(id, a)| json!({ "id": id, "size": a.size, "installed": there(&dir, a) })).collect::<Vec<_>>(),
        "job": job,
    })
}

/// `GET /api/speech/status`: the models, which one is in use and a running download.
async fn status(State(st): St, Extension(who): Extension<guard::Who>) -> Json<Value> {
    let mut state = state_json(&st);
    // A paired phone watches through the PC, but listening is offered at the PC only.
    if guard::pc_only(&who).is_err() {
        state["supported"] = json!(false);
        state["active"] = Value::Null;
    }
    Json(state)
}

#[derive(Debug, Deserialize)]
struct Pick {
    model: String,
}

/// `POST /api/speech/model` `{model}`: uses a model; what is missing for it is downloaded in the background.
async fn use_model(State(st): St, Extension(who): Extension<guard::Who>, Json(p): Json<Pick>) -> ApiResult<Json<Value>> {
    guard::pc_only(&who)?;
    let (id, a) = MODELS.iter().find(|(m, _)| *m == p.model).ok_or_else(|| ApiError::bad_request("unknown model"))?;
    if !SUPPORTED {
        return Err(ApiError::coded(StatusCode::NOT_FOUND, "speech_missing", "not available on this system"));
    }
    let dir = dir();
    let missing: u64 = [(!cli(&dir).is_file(), PROGRAM.size), (!there(&dir, &VAD), VAD.size), (!there(&dir, a), a.size)].iter().filter(|(m, _)| *m).map(|(_, n)| n).sum();
    if missing == 0 {
        choose(&st, id)?;
        return Ok(Json(state_json(&st)));
    }
    let stop = CancellationToken::new();
    let fresh = Job { model: id, done: 0, total: missing, error: None, stop: stop.clone() };
    let busy = job(|j| {
        let busy = j.as_ref().is_some_and(|j| j.error.is_none());
        if !busy {
            *j = Some(fresh);
        }
        busy
    });
    if busy {
        return Err(ApiError::coded(StatusCode::CONFLICT, "speech_busy", "another download is running"));
    }
    let state = st.clone();
    tokio::spawn(async move {
        let done = tokio::select! {
            r = download(id, &dir) => r,
            _ = stop.cancelled() => {
                for f in [PROGRAM.file, VAD.file, a.file] {
                    let _ = tokio::fs::remove_file(dir.join(format!("{f}.part"))).await;
                }
                Ok(())
            }
        };
        if done.is_ok() && !stop.is_cancelled() {
            let _ = choose(&state, id);
        }
        job(|j| match done {
            Ok(()) => *j = None,
            Err(code) => if let Some(j) = j { j.error = Some(code) },
        });
    });
    Ok(Json(state_json(&st)))
}

/// `DELETE /api/speech/download`: stops a running download or clears a failed one.
async fn cancel(State(st): St, Extension(who): Extension<guard::Who>) -> ApiResult<Json<Value>> {
    guard::pc_only(&who)?;
    job(|j| {
        if j.as_ref().is_some_and(|j| j.error.is_some()) {
            *j = None;
        } else if let Some(j) = j {
            j.stop.cancel();
        }
    });
    Ok(Json(state_json(&st)))
}

/// `DELETE /api/speech/model/{id}`: frees its space; with the last model the program goes too.
async fn remove(State(st): St, Extension(who): Extension<guard::Who>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<Value>> {
    guard::pc_only(&who)?;
    let a = asset(&id).ok_or_else(|| ApiError::not_found("unknown model"))?;
    if job(|j| j.as_ref().is_some_and(|j| j.error.is_none())) {
        return Err(ApiError::coded(StatusCode::CONFLICT, "speech_busy", "a download is running"));
    }
    // Not while a window is being listened to: Windows keeps the file open.
    let _slot = SLOT.acquire().await.map_err(|_| ApiError::internal("closed"))?;
    let dir = dir();
    if there(&dir, a) {
        tokio::fs::remove_file(dir.join(a.file)).await.map_err(|_| ApiError::internal("the model could not be deleted"))?;
    }
    if !MODELS.iter().any(|(_, m)| there(&dir, m)) {
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }
    Ok(Json(state_json(&st)))
}

// ---------- listening ----------

/// Where a video's sound may come from: addresses of Flimmer's own player, so nothing else can be read this way.
const MEDIA: [&str; 2] = ["/api/local/", "/api/stream/"];

fn media_ok(path: &str) -> bool {
    MEDIA.iter().any(|p| path.starts_with(p))
        && path.len() <= 512
        && path.split('/').skip(1).all(|p| !p.is_empty() && !p.starts_with('.') && p.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)))
}

fn quiet(cmd: &mut Command) {
    cmd.stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
    // CREATE_NO_WINDOW, BELOW_NORMAL_PRIORITY_CLASS: the picture comes first.
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000 | 0x0000_4000);
}

/// Out of a playlist of playlists the one with the least to load that still has the sound: a separate audio track (the
/// default one, else the first), else the smallest variant. ffmpeg alone would open every quality and language first.
fn lightest(master: &str) -> Option<&str> {
    let attr = |line: &'_ str, key: &str| -> Option<String> {
        let (_, rest) = line.split_once(&format!("{key}="))?;
        Some(match rest.strip_prefix('"') {
            Some(q) => q.split('"').next().unwrap_or_default().to_owned(),
            None => rest.split(',').next().unwrap_or_default().trim().to_owned(),
        })
    };
    let own = |uri: &str| MEDIA.iter().any(|p| uri.starts_with(p));
    let mut audio: Option<(bool, &str)> = None;
    let mut variant: Option<(u64, &str)> = None;
    let mut lines = master.lines().map(str::trim).filter(|l| !l.is_empty());
    while let Some(line) = lines.next() {
        if line.starts_with("#EXT-X-MEDIA:") && line.contains("TYPE=AUDIO") {
            let uri = line.split_once("URI=\"").and_then(|(_, r)| r.split('"').next()).filter(|u| own(u));
            let default = attr(line, "DEFAULT").as_deref() == Some("YES");
            if let Some(uri) = uri
                && audio.is_none_or(|(d, _)| default && !d)
            {
                audio = Some((default, uri));
            }
        } else if line.starts_with("#EXT-X-STREAM-INF:") {
            // "AVERAGE-BANDWIDTH" ends in the same word
            let rate = line.split([':', ',']).find_map(|a| a.strip_prefix("BANDWIDTH=")).and_then(|b| b.trim().parse().ok()).unwrap_or(u64::MAX);
            if let Some(uri) = lines.next().filter(|u| own(u))
                && variant.is_none_or(|(least, _)| rate < least)
            {
                variant = Some((rate, uri));
            }
        }
    }
    audio.map(|(_, u)| u).or(variant.map(|(_, u)| u))
}

/// The address ffmpeg reads for a playlist; the player's own one when there is nothing to choose from.
async fn playlist(port: u16, media: &str, cookie: &str) -> String {
    static CLIENT: LazyLock<Option<reqwest::Client>> = LazyLock::new(|| reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(20)).build().ok());
    let text = async {
        let res = CLIENT.as_ref()?.get(format!("http://127.0.0.1:{port}{media}")).header(header::COOKIE, cookie).send().await.ok()?;
        res.error_for_status().ok()?.text().await.ok()
    };
    text.await.as_deref().and_then(lightest).unwrap_or(media).to_owned()
}

/// The window's sound as 16 kHz mono samples (16 bit); less than asked for at the end of the video.
async fn sound(port: u16, q: &Window, cookie: &str) -> ApiResult<Vec<u8>> {
    let failed = || ApiError::coded(StatusCode::BAD_GATEWAY, "speech_audio", "the sound of this source cannot be read");
    let ffmpeg = crate::fingerprint::bundled_ffmpeg().ok_or_else(failed)?;
    let media = if q.hls { playlist(port, &q.media, cookie).await } else { q.media.clone() };
    let mut cmd = Command::new(ffmpeg);
    // The viewer's own session: the private lock applies to this request like to the player's.
    cmd.args(["-nostdin", "-v", "error", "-headers", &format!("Cookie: {cookie}\r\n")]);
    if q.hls {
        // The proxy's segment addresses have no file extension.
        cmd.args(["-extension_picky", "0", "-allowed_extensions", "ALL", "-allowed_segment_extensions", "ALL"]);
    }
    cmd.args(["-ss", &format!("{:.3}", q.from), "-t", &format!("{WINDOW:.3}"), "-i", &format!("http://127.0.0.1:{port}{media}")]);
    cmd.args(["-map", "0:a:0", "-vn", "-ac", "1", "-ar", &RATE.to_string(), "-f", "s16le", "-"]);
    cmd.stdin(Stdio::null());
    quiet(&mut cmd);
    let out = timeout(LIMIT, cmd.output()).await.map_err(|_| failed())?.map_err(|_| failed())?;
    if out.status.success() { Ok(out.stdout) } else { Err(failed()) }
}

fn wav(pcm: &[u8]) -> Vec<u8> {
    let (len, rate) = (pcm.len() as u32, RATE as u32);
    let mut out = Vec::with_capacity(44 + pcm.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + len).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt \x10\0\0\0\x01\0\x01\0");
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * 2).to_le_bytes());
    out.extend_from_slice(b"\x02\0\x10\0data");
    out.extend_from_slice(&len.to_le_bytes());
    out.extend_from_slice(pcm);
    out
}

/// The lines and, where the language was not given, what the model took it for (with how sure it is).
async fn listen(dir: &Path, model: &Asset, pcm: &[u8], lang: &str) -> ApiResult<(String, String)> {
    let failed = || ApiError::coded(StatusCode::BAD_GATEWAY, "speech_model", "the speech model did not run");
    let threads = std::thread::available_parallelism().map_or(4, |n| n.get() / 2).clamp(2, 16);
    let mut cmd = Command::new(cli(dir));
    cmd.arg("-m").arg(dir.join(model.file)).arg("-vm").arg(dir.join(VAD.file));
    // "-of" only keeps the lines on stdout: with sound from stdin the program prints nothing without it.
    cmd.args(["--vad", "-f", "-", "-of", "stdout", "-l", lang, "-sns", "-bs", "1", "-bo", "1", "-mc", "0", "-t", &threads.to_string()]);
    cmd.stdin(Stdio::piped());
    quiet(&mut cmd);
    cmd.stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|_| failed())?;
    let mut input = child.stdin.take().ok_or_else(failed)?;
    let data = wav(pcm);
    let run = async {
        input.write_all(&data).await?;
        drop(input);
        child.wait_with_output().await
    };
    let out = timeout(LIMIT, run).await.map_err(|_| failed())?.map_err(|_| failed())?;
    if !out.status.success() {
        return Err(failed());
    }
    Ok((String::from_utf8_lossy(&out.stdout).into_owned(), String::from_utf8_lossy(&out.stderr).into_owned()))
}

/// `auto-detected language: ja (p = 0.998417)`: only an answer the model is sure of.
fn detected(log: &str) -> Option<String> {
    let (_, rest) = log.split_once("auto-detected language: ")?;
    let (lang, rest) = rest.split_once(" (p = ")?;
    let sure: f64 = rest.split_once(')')?.0.trim().parse().ok()?;
    (sure >= 0.6 && lang_ok(lang)).then(|| lang.to_owned())
}

fn lang_ok(lang: &str) -> bool {
    (2..=4).contains(&lang.len()) && lang.bytes().all(|b| b.is_ascii_lowercase())
}

#[derive(Debug, Clone, PartialEq)]
struct Line {
    start: f64,
    end: f64,
    text: String,
}

/// Sentences the model is known to invent over music and breathing (sign-offs from its training videos).
const INVENTED: [&str; 8] = [
    "ご視聴ありがとう", "ご清聴ありがとう", "チャンネル登録", "字幕作成", "Amara.org", "Untertitel im Auftrag", "Untertitelung des ZDF", "Thanks for watching",
];

/// `[00:00:01.000 --> 00:00:02.500]  text` lines, times within the window; loops and invented sentences left out.
fn lines(out: &str) -> Vec<Line> {
    let mut v: Vec<Line> = Vec::new();
    for raw in out.lines() {
        let Some((time, text)) = raw.trim().strip_prefix('[').and_then(|s| s.split_once(']')) else { continue };
        let Some((a, b)) = subs::parse_timing(time) else { continue };
        let text = text.trim();
        if b <= a || !text.chars().any(char::is_alphanumeric) || INVENTED.iter().any(|x| text.contains(x)) {
            continue;
        }
        // A sentence said twice is speech, the third time in a row the model is stuck.
        if v.len() >= 2 && v[v.len() - 2..].iter().all(|l| l.text == text) {
            continue;
        }
        v.push(Line { start: a as f64 / 1000.0, end: b as f64 / 1000.0, text: text.to_owned() });
    }
    v
}

/// Where the next window starts: a sentence cut off by this one's end is left to the next.
fn cut(v: &mut Vec<Line>, heard: f64) -> f64 {
    if heard >= WINDOW - 0.5
        && let Some(last) = v.last()
        && last.end > heard - 0.7
        && last.start > WINDOW / 3.0
    {
        let next = last.start - 0.1;
        v.pop();
        return next;
    }
    WINDOW
}

#[derive(Debug, Deserialize)]
struct Window {
    media: String,
    from: f64,
    to: String,
    #[serde(default)]
    hls: bool,
    /// Spoken language, or left out: the model finds it (which takes it a second look at every window).
    lang: Option<String>,
}

/// `GET /api/speech?media=&from=&to=&hls=&lang=`: the lines from `from` on (seconds into the video), `until` where they
/// reach and the spoken language.
async fn window(
    State(st): St,
    Extension(who): Extension<guard::Who>,
    headers: HeaderMap,
    Query(q): Query<Window>,
) -> ApiResult<Json<Value>> {
    guard::pc_only(&who)?;
    if !media_ok(&q.media) || !q.from.is_finite() || !(0.0..=86_400.0).contains(&q.from) {
        return Err(ApiError::bad_request("'media' or 'from' is not valid"));
    }
    let to = subs::target_lang(&q.to)?;
    let lang = q.lang.as_deref().filter(|l| lang_ok(l)).unwrap_or("auto");
    let _slot = SLOT.acquire().await.map_err(|_| ApiError::internal("closed"))?;
    let dir = dir();
    let model = active(&st, &dir).and_then(asset).ok_or_else(|| ApiError::coded(StatusCode::NOT_FOUND, "speech_missing", "no speech model on this PC"))?;
    let cookie = headers.get(header::COOKIE).and_then(|v| v.to_str().ok()).unwrap_or_default();
    let pcm = sound(st.guard.port(), &q, cookie).await?;
    let heard = pcm.len() as f64 / (RATE * 2) as f64;
    let (out, log) = if heard < 0.3 { Default::default() } else { listen(&dir, model, &pcm, lang).await? };
    let mut found = lines(&out);
    // A guess from a window without speech means nothing.
    let spoken = if lang != "auto" { Some(lang.to_owned()) } else if found.is_empty() { None } else { detected(&log) };
    let until = q.from + cut(&mut found, heard);
    if spoken.as_deref() != Some(to.as_str()) && !found.is_empty() {
        let texts: Vec<String> = found.iter().map(|l| l.text.clone()).collect();
        let texts = subs::translate_lines(&st, &texts, &to)
            .await
            .map_err(|e| ApiError::coded(StatusCode::BAD_GATEWAY, "speech_translate", e))?;
        for (l, text) in found.iter_mut().zip(texts) {
            l.text = subs::rewrap(&text, if text.chars().count() > 42 { 2 } else { 1 }).join("\n");
        }
    }
    let cues: Vec<Value> = found.iter().map(|l| json!({ "start": q.from + l.start, "end": q.from + l.end, "text": l.text })).collect();
    Ok(Json(json!({ "until": until, "cues": cues, "lang": spoken })))
}

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/speech", get(window))
        .route("/api/speech/status", get(status))
        .route("/api/speech/model", post(use_model))
        .route("/api/speech/model/{id}", delete(remove))
        .route("/api/speech/download", delete(cancel))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn speech_reads_only_the_players_own_addresses() {
        assert!(media_ok("/api/local/show-s01e01.mp4"));
        assert!(media_ok("/api/stream/0123abc/master.m3u8"));
        for bad in ["/api/local/../x", "/api/local//x", "/api/torrents/a/file/1", "http://example.com/a", "/api/local/a?b=c", "/api/local/a b", "/api/local/", "@evil/api/local/a"] {
            assert!(!media_ok(bad), "{bad}");
        }
    }

    #[test]
    fn speech_lines_drop_loops_and_invented_text() {
        let out = "load_backend: x\n[00:00:00.030 --> 00:00:02.830]  荷物持ち?\n[00:00:03.000 --> 00:00:04.000]  はい\n[00:00:04.000 --> 00:00:05.000]  はい\n[00:00:05.000 --> 00:00:06.000]  はい\n[00:00:06.000 --> 00:00:07.000]  ♪\n[00:00:07.000 --> 00:00:07.000]  空\n[00:00:08.000 --> 00:00:09.000]  ご視聴ありがとうございました\n";
        let v = lines(out);
        assert_eq!(v.iter().map(|l| l.text.as_str()).collect::<Vec<_>>(), ["荷物持ち?", "はい", "はい"]);
        assert_eq!((v[0].start, v[0].end), (0.03, 2.83));
    }

    #[test]
    fn speech_leaves_a_cut_sentence_to_the_next_window() {
        let line = |start, end| Line { start, end, text: "x".into() };
        let mut v = vec![line(1.0, 3.0), line(25.0, 27.9)];
        assert_eq!(cut(&mut v, 28.0), 24.9);
        assert_eq!(v.len(), 1);
        // finished before the end, the video's last window, and one long sentence stay whole
        for (row, heard) in [(line(20.0, 26.0), 28.0), (line(10.0, 12.0), 12.1), (line(0.0, 28.0), 28.0)] {
            let mut v = vec![row];
            assert_eq!((cut(&mut v, heard), v.len()), (WINDOW, 1));
        }
    }

    #[test]
    fn speech_reads_the_lightest_playlist() {
        let audio = "#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,URI=\"/api/stream/a/r?u=x,1\",LANGUAGE=\"en\"\n#EXT-X-MEDIA:TYPE=AUDIO,DEFAULT=YES,URI=\"/api/stream/a/r?u=2\"\n#EXT-X-STREAM-INF:BANDWIDTH=5\n/api/stream/a/r?u=3\n";
        assert_eq!(lightest(audio), Some("/api/stream/a/r?u=2"));
        let video = "#EXTM3U\n#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=1,BANDWIDTH=900,CODECS=\"a,b\"\n/api/stream/a/r?u=1\n#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=300\n/api/stream/a/r?u=2\n";
        assert_eq!(lightest(video), Some("/api/stream/a/r?u=2"));
        // a plain playlist, and addresses that are not Flimmer's
        assert_eq!(lightest("#EXTM3U\n#EXTINF:4,\n/api/stream/a/r?u=1\n"), None);
        assert_eq!(lightest("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3\nhttp://127.0.0.1/x\n"), None);
    }

    #[test]
    fn speech_trusts_only_a_sure_language() {
        assert_eq!(detected("x\nwhisper_full: auto-detected language: ja (p = 0.998417)\n").as_deref(), Some("ja"));
        assert_eq!(detected("auto-detected language: cy (p = 0.31)"), None);
        assert_eq!(detected("nothing"), None);
        assert!(lang_ok("yue") && !lang_ok("-m") && !lang_ok("j") && !lang_ok("DE"));
    }

    #[test]
    fn speech_downloads_are_fixed_files_with_checksums() {
        let all = MODELS.iter().map(|(_, a)| a).chain([&PROGRAM, &VAD]);
        for a in all {
            assert!(a.url.starts_with("https://github.com/ggml-org/whisper.cpp/") || a.url.starts_with("https://huggingface.co/gg"), "{}", a.url);
            assert!(!a.url.contains("/main/") && !a.url.contains("/latest/"), "{}", a.url);
            assert_eq!((a.sha256.len(), a.size > 0), (64, true));
        }
    }

    #[test]
    fn speech_wav_header_matches_the_samples() {
        let w = wav(&[1, 2, 3, 4]);
        assert_eq!((w.len(), &w[..4], &w[36..40]), (48, b"RIFF".as_slice(), b"data".as_slice()));
        assert_eq!(u32::from_le_bytes(w[24..28].try_into().unwrap()), 16_000);
        assert_eq!(u32::from_le_bytes(w[40..44].try_into().unwrap()), 4);
    }
}

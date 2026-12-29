//! Subtitles for a movie or an episode: the torrent file's own text tracks plus two outside
//! databases (Stremio's OpenSubtitles v3 mirror without a key, the OpenSubtitles REST API with the
//! user's key), each served as WebVTT and translatable into another language (cached on disk).
//!
//! Outside requests go out directly like the TMDB ones (not through the VPN tunnel).

use std::{
    collections::{HashMap, HashSet},
    future::Future,
    path::PathBuf,
    sync::{Arc, OnceLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{
    Json,
    extract::{Path, Query, State},
    http::header,
    response::{IntoResponse, Response},
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{
    api::{AppState, Params, St},
    db::Table,
    error::{ApiError, ApiResult},
};

const SETTINGS_KEY: &str = "subtitles";
const LIST_TTL: u64 = 24 * 3600;
const SOURCE_TIMEOUT: Duration = Duration::from_secs(6);
/// Outside tracks kept per language: the list stays short.
const PER_LANG: usize = 8;
const STREMIO_FILE: &str = "https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/";
const OS_API: &str = "https://api.opensubtitles.com/api/v1";
pub const DEFAULT_LMSTUDIO: &str = "http://127.0.0.1:1234/v1";

// ---------- model ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Embedded,
    Opensubtitles,
    Stremio,
    Translated,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SubtitleTrack {
    pub id: String,
    pub source: Source,
    /// ISO 639-1 where one exists ("de", "en"), else the code as given.
    pub lang: String,
    pub label: String,
    pub forced: bool,
    /// For the hearing impaired (sound descriptions).
    pub hi: bool,
    /// Higher is better within one source (downloads, or the database's own order).
    pub score: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release: Option<String>,
    /// WebVTT of this track.
    pub url: String,
}

fn track(id: String, source: Source, raw_lang: &str, forced: bool, hi: bool, score: f64, release: Option<String>) -> SubtitleTrack {
    let lang = norm_lang(raw_lang);
    let mut label = lang_label(raw_lang);
    if forced {
        label.push_str(" (erzwungen)");
    }
    if hi {
        label.push_str(" (SDH)");
    }
    let url = format!("/api/subtitles/file/{id}");
    SubtitleTrack { id, source, lang, label, forced, hi, score, release, url }
}

// ---------- languages ----------

/// (ISO 639-1, other codes seen in the wild (639-2/B, 639-2/T, 639-3, database quirks), German name)
const LANGS: &[(&str, &[&str], &str)] = &[
    ("en", &["eng"], "Englisch"),
    ("de", &["ger", "deu", "gsw"], "Deutsch"),
    ("fr", &["fre", "fra"], "Französisch"),
    ("es", &["spa", "spn", "ea", "spl"], "Spanisch"),
    ("it", &["ita"], "Italienisch"),
    ("pt", &["por", "pob", "pb", "pom"], "Portugiesisch"),
    ("nl", &["dut", "nld"], "Niederländisch"),
    ("sv", &["swe"], "Schwedisch"),
    ("da", &["dan"], "Dänisch"),
    ("no", &["nor", "nob", "nno", "nb", "nn"], "Norwegisch"),
    ("fi", &["fin"], "Finnisch"),
    ("pl", &["pol"], "Polnisch"),
    ("cs", &["cze", "ces"], "Tschechisch"),
    ("sk", &["slo", "slk"], "Slowakisch"),
    ("hu", &["hun"], "Ungarisch"),
    ("ro", &["rum", "ron", "mol"], "Rumänisch"),
    ("bg", &["bul"], "Bulgarisch"),
    ("hr", &["hrv", "scr"], "Kroatisch"),
    ("sr", &["srp", "scc"], "Serbisch"),
    ("sl", &["slv"], "Slowenisch"),
    ("bs", &["bos"], "Bosnisch"),
    ("mk", &["mac", "mkd"], "Mazedonisch"),
    ("sq", &["alb", "sqi"], "Albanisch"),
    ("el", &["gre", "ell"], "Griechisch"),
    ("tr", &["tur"], "Türkisch"),
    ("ru", &["rus"], "Russisch"),
    ("uk", &["ukr"], "Ukrainisch"),
    ("be", &["bel"], "Belarussisch"),
    ("et", &["est"], "Estnisch"),
    ("lv", &["lav"], "Lettisch"),
    ("lt", &["lit"], "Litauisch"),
    ("is", &["ice", "isl"], "Isländisch"),
    ("ga", &["gle"], "Irisch"),
    ("cy", &["wel", "cym"], "Walisisch"),
    ("lb", &["ltz"], "Luxemburgisch"),
    ("ca", &["cat"], "Katalanisch"),
    ("eu", &["baq", "eus"], "Baskisch"),
    ("gl", &["glg"], "Galicisch"),
    ("la", &["lat"], "Latein"),
    ("eo", &["epo"], "Esperanto"),
    ("ar", &["ara"], "Arabisch"),
    ("he", &["heb", "iw"], "Hebräisch"),
    ("fa", &["per", "fas"], "Persisch"),
    ("ur", &["urd"], "Urdu"),
    ("hi", &["hin"], "Hindi"),
    ("bn", &["ben"], "Bengalisch"),
    ("ta", &["tam"], "Tamil"),
    ("te", &["tel"], "Telugu"),
    ("ml", &["mal"], "Malayalam"),
    ("si", &["sin"], "Singhalesisch"),
    ("ne", &["nep"], "Nepali"),
    ("ja", &["jpn"], "Japanisch"),
    ("ko", &["kor"], "Koreanisch"),
    ("zh", &["chi", "zho", "zht", "zhe", "ze", "cmn", "yue"], "Chinesisch"),
    ("vi", &["vie"], "Vietnamesisch"),
    ("th", &["tha"], "Thai"),
    ("id", &["ind", "in"], "Indonesisch"),
    ("ms", &["may", "msa"], "Malaiisch"),
    ("tl", &["tgl", "fil"], "Tagalog"),
    ("km", &["khm"], "Khmer"),
    ("mn", &["mon"], "Mongolisch"),
    ("ka", &["geo", "kat"], "Georgisch"),
    ("hy", &["arm", "hye"], "Armenisch"),
    ("kk", &["kaz"], "Kasachisch"),
    ("az", &["aze"], "Aserbaidschanisch"),
    ("sw", &["swa"], "Suaheli"),
    ("af", &["afr"], "Afrikaans"),
];

/// Any language code ("ger", "deu", "pt-BR", "EN") as ISO 639-1 where one exists; "und" for none.
pub fn norm_lang(code: &str) -> String {
    let c = code.trim().to_ascii_lowercase();
    if c.is_empty() {
        return "und".into();
    }
    if LANGS.iter().any(|(_, other, _)| other.contains(&c.as_str())) || LANGS.iter().any(|(two, ..)| *two == c) {
        return LANGS.iter().find(|(two, other, _)| *two == c || other.contains(&c.as_str())).map(|l| l.0.to_string()).unwrap_or(c);
    }
    let base = c.split(['-', '_']).next().unwrap_or_default();
    if base != c {
        return norm_lang(base);
    }
    c
}

pub fn lang_name(code: &str) -> Option<&'static str> {
    let two = norm_lang(code);
    LANGS.iter().find(|l| l.0 == two).map(|l| l.2)
}

fn lang_label(raw: &str) -> String {
    let r = raw.trim().to_ascii_lowercase();
    let name = lang_name(&r).map(str::to_string).unwrap_or_else(|| norm_lang(&r).to_uppercase());
    if matches!(r.as_str(), "pob" | "pb" | "pt-br" | "pt_br") {
        return format!("{name} (Brasilien)");
    }
    name
}

/// Words of a release or file name that mark forced or hearing-impaired subtitles.
fn name_flags(name: &str) -> (bool, bool) {
    let lower = name.to_ascii_lowercase();
    let words: Vec<&str> = lower.split(|c: char| !c.is_ascii_alphanumeric()).collect();
    let forced = words.contains(&"forced");
    let hi = words.iter().any(|w| matches!(*w, "sdh" | "hi" | "cc" | "hearing"));
    (forced, hi)
}

// ---------- sorting ----------

fn source_rank(s: Source) -> u8 {
    match s {
        Source::Embedded => 0,
        Source::Opensubtitles => 1,
        Source::Stremio => 2,
        Source::Translated => 3,
    }
}

/// Wanted language first, then the fallback, then the rest by language; inside each language
/// full subtitles before forced ones, without sound descriptions first, then source and score.
pub fn sort_tracks(v: &mut [SubtitleTrack], lang: &str, fallback: &str) {
    let rank = |t: &SubtitleTrack| {
        if !lang.is_empty() && t.lang == lang {
            0
        } else if !fallback.is_empty() && t.lang == fallback {
            1
        } else {
            2
        }
    };
    v.sort_by(|a, b| {
        rank(a)
            .cmp(&rank(b))
            .then_with(|| a.lang.cmp(&b.lang))
            .then(a.forced.cmp(&b.forced))
            .then(a.hi.cmp(&b.hi))
            .then(source_rank(a.source).cmp(&source_rank(b.source)))
            .then(b.score.total_cmp(&a.score))
    });
}

/// Drops repeated ids and keeps at most [`PER_LANG`] outside tracks per language (list must be sorted).
fn trim_list(v: Vec<SubtitleTrack>) -> Vec<SubtitleTrack> {
    let mut seen = HashSet::new();
    let mut per: HashMap<String, usize> = HashMap::new();
    v.into_iter()
        .filter(|t| seen.insert(t.id.clone()))
        .filter(|t| {
            if t.source == Source::Embedded {
                return true;
            }
            let n = per.entry(t.lang.clone()).or_default();
            *n += 1;
            *n <= PER_LANG
        })
        .collect()
}

// ---------- text formats ----------

#[derive(Debug, Clone, PartialEq)]
pub struct Cue {
    pub start: u64,
    pub end: u64,
    pub lines: Vec<String>,
}

/// Bytes of a subtitle file as text: a BOM wins, then UTF-8, then the detector's guess (e.g. Windows-1252).
pub fn decode(bytes: &[u8]) -> String {
    if let Some((enc, len)) = encoding_rs::Encoding::for_bom(bytes) {
        return enc.decode_without_bom_handling(&bytes[len..]).0.into_owned();
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_owned();
    }
    let mut det = chardetng::EncodingDetector::new(chardetng::Iso2022JpDetection::Deny);
    det.feed(bytes, true);
    let enc = det.guess(None, chardetng::Utf8Detection::Deny);
    enc.decode_without_bom_handling(bytes).0.into_owned()
}

/// "01:02:03,456", "02:03.456", "0:02:03.45" (ASS centiseconds) as milliseconds.
fn parse_time(s: &str) -> Option<u64> {
    let s = s.trim();
    let (hms, frac) = match s.rfind([',', '.']) {
        Some(i) => (&s[..i], &s[i + 1..]),
        None => (s, ""),
    };
    let parts: Vec<&str> = hms.split(':').collect();
    if parts.len() < 2 || parts.len() > 3 || parts.iter().any(|p| p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit())) {
        return None;
    }
    let mut secs = 0u64;
    for p in &parts {
        secs = secs * 60 + p.parse::<u64>().ok()?;
    }
    if !frac.bytes().all(|b| b.is_ascii_digit()) || frac.len() > 9 {
        return None;
    }
    let ms = if frac.is_empty() { 0 } else { format!("{frac:0<3}")[..3].parse::<u64>().ok()? };
    Some(secs * 1000 + ms)
}

pub(crate) fn parse_timing(line: &str) -> Option<(u64, u64)> {
    let (a, b) = line.split_once("-->")?;
    let start = parse_time(a)?;
    let end = parse_time(b.split_whitespace().next()?)?;
    Some((start, end))
}

/// SRT, WebVTT or ASS/SSA text as cues.
pub fn parse_subs(text: &str) -> Vec<Cue> {
    let text = text.trim_start_matches('\u{feff}').replace("\r\n", "\n").replace('\r', "\n");
    if text.contains("[Events]") && text.contains("Dialogue:") {
        return parse_ass(&text);
    }
    let mut cues: Vec<Cue> = Vec::new();
    let mut cur: Option<Cue> = None;
    let close = |c: Cue, cues: &mut Vec<Cue>| {
        let mut c = c;
        // A missing blank line leaves the next cue's number behind as text.
        if c.lines.len() > 1 && c.lines.last().is_some_and(|l| l.bytes().all(|b| b.is_ascii_digit())) {
            c.lines.pop();
        }
        while c.lines.last().is_some_and(|l| l.is_empty()) {
            c.lines.pop();
        }
        if c.end > c.start && !c.lines.is_empty() {
            cues.push(c);
        }
    };
    for raw in text.lines() {
        if let Some((start, end)) = parse_timing(raw) {
            if let Some(c) = cur.take() {
                close(c, &mut cues);
            }
            cur = Some(Cue { start, end, lines: Vec::new() });
        } else if let Some(c) = cur.as_mut() {
            let line = clean_line(raw.trim());
            if line.is_empty() {
                if !c.lines.is_empty() {
                    c.lines.push(String::new());
                }
            } else {
                c.lines.push(line);
            }
        }
    }
    if let Some(c) = cur.take() {
        close(c, &mut cues);
    }
    // Blank lines inside a cue would end it in WebVTT: anything after one was a stray index or noise.
    for c in &mut cues {
        if let Some(i) = c.lines.iter().position(String::is_empty) {
            let tail: Vec<String> = c.lines.split_off(i).into_iter().filter(|l| !l.is_empty() && !l.bytes().all(|b| b.is_ascii_digit())).collect();
            c.lines.extend(tail);
        }
    }
    cues
}

fn parse_ass(text: &str) -> Vec<Cue> {
    let mut in_events = false;
    let mut format: Vec<String> = Vec::new();
    let mut cues = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            in_events = line.eq_ignore_ascii_case("[events]");
            continue;
        }
        if !in_events {
            continue;
        }
        if let Some(f) = line.strip_prefix("Format:") {
            format = f.split(',').map(|s| s.trim().to_ascii_lowercase()).collect();
        } else if let Some(d) = line.strip_prefix("Dialogue:") {
            let n = if format.is_empty() { 10 } else { format.len() };
            let fields: Vec<&str> = d.splitn(n, ',').collect();
            let at = |name: &str, default: usize| format.iter().position(|f| f == name).unwrap_or(default);
            let (Some(s), Some(e), Some(t)) = (fields.get(at("start", 1)), fields.get(at("end", 2)), fields.get(at("text", 9))) else {
                continue;
            };
            let (Some(start), Some(end)) = (parse_time(s), parse_time(e)) else { continue };
            let plain = strip_braces(t).replace("\\N", "\n").replace("\\n", "\n").replace("\\h", " ");
            let lines: Vec<String> = plain.split('\n').map(|l| clean_line(l.trim())).filter(|l| !l.is_empty()).collect();
            if end > start && !lines.is_empty() {
                cues.push(Cue { start, end, lines });
            }
        }
    }
    cues.sort_by_key(|c| (c.start, c.end));
    cues
}

fn strip_braces(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut depth = 0;
    for ch in s.chars() {
        match ch {
            '{' => depth += 1,
            '}' if depth > 0 => depth -= 1,
            _ if depth == 0 => out.push(ch),
            _ => {}
        }
    }
    out
}

/// One text line made safe for WebVTT: `<i> <b> <u>` stay, other tags and `{\an8}` codes go,
/// a bare `&` or `<` is escaped.
fn clean_line(s: &str) -> String {
    let s = strip_braces(s);
    let mut out = String::with_capacity(s.len());
    let mut rest = s.as_str();
    while let Some(ch) = rest.chars().next() {
        if ch == '<' {
            if let Some(end) = rest.find('>') {
                let tag = &rest[1..end];
                let name = tag.trim_start_matches('/').split([' ', '.']).next().unwrap_or_default().to_ascii_lowercase();
                let looks_tag = tag.chars().next().is_some_and(|c| c.is_ascii_alphabetic() || c == '/');
                if looks_tag {
                    if matches!(name.as_str(), "i" | "b" | "u") {
                        out.push('<');
                        if tag.starts_with('/') {
                            out.push('/');
                        }
                        out.push_str(&name);
                        out.push('>');
                    }
                    rest = &rest[end + 1..];
                    continue;
                }
            }
            out.push_str("&lt;");
        } else if ch == '&' {
            let known = ["amp;", "lt;", "gt;", "nbsp;", "lrm;", "rlm;"].iter().any(|e| rest[1..].starts_with(e));
            out.push_str(if known { "&" } else { "&amp;" });
        } else {
            out.push(ch);
        }
        rest = &rest[ch.len_utf8()..];
    }
    out.trim().to_string()
}

fn fmt_time(ms: u64) -> String {
    format!("{:02}:{:02}:{:02}.{:03}", ms / 3_600_000, ms / 60_000 % 60, ms / 1000 % 60, ms % 1000)
}

pub fn to_vtt(cues: &[Cue]) -> String {
    let mut out = String::from("WEBVTT\n\n");
    for (i, c) in cues.iter().enumerate() {
        out.push_str(&format!("{}\n{} --> {}\n{}\n\n", i + 1, fmt_time(c.start), fmt_time(c.end), c.lines.join("\n")));
    }
    out
}

/// A cue's text without tags and entities, on one line, for a translator.
fn plain(lines: &[String]) -> String {
    let mut s = String::new();
    for l in lines {
        let mut depth = false;
        let mut t = String::new();
        for ch in l.chars() {
            match ch {
                '<' => depth = true,
                '>' if depth => depth = false,
                _ if !depth => t.push(ch),
                _ => {}
            }
        }
        let t = t.replace("&nbsp;", " ").replace("&lt;", "<").replace("&gt;", ">").replace("&lrm;", "").replace("&rlm;", "").replace("&amp;", "&");
        if !s.is_empty() {
            s.push(' ');
        }
        s.push_str(t.trim());
    }
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A translated cue back onto `n` lines of about equal length (fewer if there are not enough words).
pub fn rewrap(text: &str, n: usize) -> Vec<String> {
    let words: Vec<&str> = text.split_whitespace().collect();
    if words.is_empty() {
        return Vec::new();
    }
    if n <= 1 || words.len() < 2 {
        return vec![words.join(" ")];
    }
    let n = n.min(words.len());
    let mut lines = Vec::with_capacity(n);
    let mut rest: &[&str] = &words;
    for left in (1..=n).rev() {
        if left == 1 {
            lines.push(rest.join(" "));
            break;
        }
        let remaining: usize = rest.iter().map(|w| w.len() + 1).sum();
        let target = remaining / left;
        let mut len = 0;
        let mut take = 0;
        while take < rest.len() - (left - 1) {
            len += rest[take].len() + 1;
            take += 1;
            if len >= target {
                break;
            }
        }
        lines.push(rest[..take].join(" "));
        rest = &rest[take..];
    }
    lines
}

// ---------- translation ----------

/// Contiguous groups of the non-empty units, each within `max_chars` (joined) and `max_lines`.
pub fn blocks(units: &[String], max_chars: usize, max_lines: usize) -> Vec<Vec<usize>> {
    let mut out: Vec<Vec<usize>> = Vec::new();
    let mut cur: Vec<usize> = Vec::new();
    let mut chars = 0;
    for (i, u) in units.iter().enumerate() {
        if u.trim().is_empty() {
            continue;
        }
        let len = u.len() + 1;
        if !cur.is_empty() && (chars + len > max_chars || cur.len() >= max_lines) {
            out.push(std::mem::take(&mut cur));
            chars = 0;
        }
        cur.push(i);
        chars += len;
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// Translates one block with `f`; a reply with the wrong number of lines splits the block in halves
/// until it fits (a single line that still does not fit keeps its original). An `Err` stops everything.
async fn translate_block<F, Fut>(idx: Vec<usize>, units: &[String], f: &F) -> Result<Vec<(usize, String)>, String>
where
    F: Fn(Vec<String>) -> Fut,
    Fut: Future<Output = Result<Vec<String>, String>>,
{
    let mut stack = vec![idx];
    let mut done = Vec::new();
    while let Some(g) = stack.pop() {
        let input: Vec<String> = g.iter().map(|&i| units[i].clone()).collect();
        let out = f(input).await?;
        if out.len() == g.len() {
            done.extend(g.into_iter().zip(out.into_iter().map(|s| s.trim().to_string())));
        } else if g.len() > 1 {
            let (a, b) = g.split_at(g.len() / 2);
            stack.push(b.to_vec());
            stack.push(a.to_vec());
        } else {
            let joined = out.join(" ");
            done.push((g[0], if joined.trim().is_empty() { units[g[0]].clone() } else { joined }));
        }
    }
    Ok(done)
}

/// All units through `f` in blocks, `parallel` blocks at a time; empty units stay empty.
pub async fn translate_units<F, Fut>(units: &[String], max_chars: usize, max_lines: usize, parallel: usize, f: F) -> Result<Vec<String>, String>
where
    F: Fn(Vec<String>) -> Fut,
    Fut: Future<Output = Result<Vec<String>, String>>,
{
    let groups = blocks(units, max_chars, max_lines);
    let f = &f;
    let results: Vec<_> =
        futures_util::stream::iter(groups.into_iter().map(|g| translate_block(g, units, f))).buffered(parallel.max(1)).collect().await;
    let mut out = units.to_vec();
    for r in results {
        for (i, s) in r? {
            out[i] = s;
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Engine {
    Google,
    LmStudio,
    DeepL,
}

impl Engine {
    fn parse(s: &str) -> Option<Self> {
        match s {
            "google" => Some(Self::Google),
            "lmstudio" => Some(Self::LmStudio),
            "deepl" => Some(Self::DeepL),
            _ => None,
        }
    }
    fn as_str(self) -> &'static str {
        match self {
            Self::Google => "google",
            Self::LmStudio => "lmstudio",
            Self::DeepL => "deepl",
        }
    }
}

fn http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent(concat!("Flimmer v", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(30))
            .build()
            .expect("HTTP client must build")
    })
}

/// Google's free web endpoint (lines joined by newlines); when it refuses (it rate-limits an address
/// for a while with 429), the browser-extension endpoint that takes one `q` per line.
async fn google(lines: Vec<String>, to: &str) -> Result<Vec<String>, String> {
    let resp = http()
        .post("https://translate.googleapis.com/translate_a/single")
        .query(&[("client", "gtx"), ("sl", "auto"), ("tl", to), ("dt", "t")])
        .form(&[("q", lines.join("\n"))])
        .send()
        .await;
    if let Ok(resp) = resp
        && resp.status().is_success()
        && let Ok(v) = resp.json::<Value>().await
    {
        let text: String = v[0].as_array().into_iter().flatten().filter_map(|seg| seg[0].as_str()).collect();
        return Ok(text.split('\n').map(|l| l.trim().to_string()).collect());
    }
    google_each(&lines, to).await
}

async fn google_each(lines: &[String], to: &str) -> Result<Vec<String>, String> {
    let form: Vec<(&str, &str)> = lines.iter().map(|l| ("q", l.as_str())).collect();
    let resp = http()
        .post("https://clients5.google.com/translate_a/t")
        .query(&[("client", "dict-chrome-ex"), ("sl", "auto"), ("tl", to)])
        .form(&form)
        .send()
        .await
        .map_err(|e| format!("Google Übersetzer nicht erreichbar: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Google Übersetzer antwortet mit {}", resp.status()));
    }
    let v: Value = resp.json().await.map_err(|_| "Google Übersetzer: unlesbare Antwort".to_string())?;
    Ok(parse_google_each(&v))
}

/// One entry per `q`: a string, or `[text, detected language]`.
fn parse_google_each(v: &Value) -> Vec<String> {
    v.as_array().into_iter().flatten().filter_map(|item| item.as_str().or_else(|| item[0].as_str())).map(|s| s.trim().to_string()).collect()
}

async fn lmstudio_model(base: &str) -> Result<String, String> {
    let v: Value = http()
        .get(format!("{base}/models"))
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .map_err(|e| format!("LM Studio nicht erreichbar: {e}"))?
        .json()
        .await
        .map_err(|_| "LM Studio: unlesbare Antwort".to_string())?;
    v["data"][0]["id"].as_str().map(str::to_string).ok_or_else(|| "LM Studio: kein Modell geladen".to_string())
}

/// Numbered lines in, `n|text` lines out; the caller checks the count.
async fn lmstudio(base: &str, model: &str, lines: &[String], to: &str) -> Result<Vec<String>, String> {
    let name = lang_name(to).unwrap_or(to);
    let numbered: String = lines.iter().enumerate().map(|(i, l)| format!("{}|{}\n", i + 1, l)).collect();
    let body = json!({
        "model": model,
        "temperature": 0.2,
        "messages": [
            { "role": "system", "content": format!("You translate film subtitles into the language with ISO 639-1 code '{to}' ({name}). Each input line is 'number|text'. Reply with exactly one line 'number|translation' per input line, same numbers, same order, nothing else.") },
            { "role": "user", "content": numbered },
        ],
    });
    let v: Value = http()
        .post(format!("{base}/chat/completions"))
        .timeout(Duration::from_secs(120))
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("LM Studio nicht erreichbar: {e}"))?
        .json()
        .await
        .map_err(|_| "LM Studio: unlesbare Antwort".to_string())?;
    let content = v["choices"][0]["message"]["content"].as_str().unwrap_or_default();
    let mut out: Vec<Option<String>> = vec![None; lines.len()];
    for line in content.lines() {
        if let Some((n, t)) = line.trim().split_once('|')
            && let Ok(n) = n.trim().parse::<usize>()
            && (1..=lines.len()).contains(&n)
        {
            out[n - 1] = Some(t.trim().to_string());
        }
    }
    Ok(out.into_iter().flatten().collect())
}

async fn deepl(key: &str, lines: &[String], to: &str) -> Result<Vec<String>, String> {
    let host = if key.ends_with(":fx") { "https://api-free.deepl.com" } else { "https://api.deepl.com" };
    let target = match to {
        "en" => "EN-US".to_string(),
        "pt" => "PT-PT".to_string(),
        other => other.to_ascii_uppercase(),
    };
    let resp = http()
        .post(format!("{host}/v2/translate"))
        .header(header::AUTHORIZATION, format!("DeepL-Auth-Key {key}"))
        .json(&json!({ "text": lines, "target_lang": target }))
        .send()
        .await
        .map_err(|_| "DeepL nicht erreichbar".to_string())?;
    if !resp.status().is_success() {
        return Err(format!("DeepL antwortet mit {}", resp.status()));
    }
    let v: Value = resp.json().await.map_err(|_| "DeepL: unlesbare Antwort".to_string())?;
    Ok(v["translations"].as_array().into_iter().flatten().filter_map(|t| t["text"].as_str().map(str::to_string)).collect())
}

/// Cue texts translated with `engine`; LM Studio and DeepL fall back to Google for a block they get wrong.
async fn translate_texts(units: &[String], to: &str, engine: Engine, cfg: &Settings) -> Result<Vec<String>, String> {
    match engine {
        Engine::Google => translate_units(units, 4000, 120, 4, |b| google(b, to)).await,
        Engine::LmStudio => {
            let base = cfg.lmstudio_base();
            let model = if cfg.lmstudio_model.trim().is_empty() { lmstudio_model(&base).await.ok() } else { Some(cfg.lmstudio_model.trim().to_string()) };
            let (base, model) = (&base, &model);
            translate_units(units, 3000, 40, 1, |b| async move {
                if let Some(m) = model
                    && let Ok(out) = lmstudio(base, m, &b, to).await
                    && out.len() == b.len()
                {
                    return Ok(out);
                }
                google(b, to).await
            })
            .await
        }
        Engine::DeepL => {
            let key = &cfg.deepl_key;
            translate_units(units, 20000, 50, 2, |b| async move {
                match deepl(key, &b, to).await {
                    Ok(out) if out.len() == b.len() => Ok(out),
                    _ => google(b, to).await,
                }
            })
            .await
        }
    }
}

/// Single lines through the engine of the settings; as many come back.
pub(crate) async fn translate_lines(st: &AppState, lines: &[String], to: &str) -> Result<Vec<String>, String> {
    let cfg = load_settings(st);
    translate_texts(lines, to, cfg.engine(), &cfg).await
}

/// The cues with their text translated, times untouched, each cue on as many lines as before.
pub fn apply_translation(cues: &[Cue], texts: &[String]) -> Vec<Cue> {
    cues.iter()
        .zip(texts)
        .map(|(c, t)| {
            let mut lines: Vec<String> = rewrap(t, c.lines.len()).iter().map(|l| clean_line(l)).filter(|l| !l.is_empty()).collect();
            if lines.is_empty() {
                lines = c.lines.clone();
            }
            Cue { start: c.start, end: c.end, lines }
        })
        .collect()
}

// ---------- settings ----------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub engine: String,
    pub lmstudio_url: String,
    pub lmstudio_model: String,
    pub opensubtitles_key: String,
    pub deepl_key: String,
}

impl Settings {
    fn engine(&self) -> Engine {
        match Engine::parse(&self.engine).unwrap_or(Engine::Google) {
            Engine::DeepL if self.deepl_key.trim().is_empty() => Engine::Google,
            e => e,
        }
    }
    fn lmstudio_base(&self) -> String {
        let u = self.lmstudio_url.trim().trim_end_matches('/');
        if u.is_empty() { DEFAULT_LMSTUDIO.to_string() } else { u.to_string() }
    }
    /// What the UI sees: never the keys themselves.
    fn public(&self) -> Value {
        json!({
            "engine": self.engine().as_str(),
            "lmstudio_url": self.lmstudio_base(),
            "lmstudio_model": self.lmstudio_model,
            "opensubtitles_key_set": !self.opensubtitles_key.trim().is_empty(),
            "deepl_key_set": !self.deepl_key.trim().is_empty(),
        })
    }
}

fn load_settings(st: &AppState) -> Settings {
    st.db.blob_get(Table::Settings, SETTINGS_KEY).ok().flatten().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

#[derive(Debug, Deserialize)]
pub struct SettingsPut {
    engine: Option<String>,
    lmstudio_url: Option<String>,
    lmstudio_model: Option<String>,
    /// Left out keeps the stored key, "" removes it.
    opensubtitles_key: Option<String>,
    deepl_key: Option<String>,
}

/// `GET /api/subtitles/settings`
pub async fn settings_get(State(st): St) -> Json<Value> {
    Json(load_settings(&st).public())
}

/// `PUT /api/subtitles/settings`
pub async fn settings_put(State(st): St, Json(p): Json<SettingsPut>) -> ApiResult<Json<Value>> {
    let mut s = load_settings(&st);
    if let Some(e) = p.engine {
        Engine::parse(&e).ok_or_else(|| ApiError::bad_request("'engine' must be google, lmstudio or deepl"))?;
        s.engine = e;
    }
    if let Some(u) = p.lmstudio_url {
        let u = u.trim().to_string();
        if !u.is_empty() && !(u.starts_with("http://") || u.starts_with("https://")) {
            return Err(ApiError::bad_request("'lmstudio_url' must start with http:// or https://"));
        }
        s.lmstudio_url = u;
    }
    if let Some(m) = p.lmstudio_model {
        s.lmstudio_model = m.trim().to_string();
    }
    if let Some(k) = p.opensubtitles_key {
        s.opensubtitles_key = k.trim().to_string();
    }
    if let Some(k) = p.deepl_key {
        s.deepl_key = k.trim().to_string();
    }
    let data = serde_json::to_string(&s).map_err(|_| ApiError::internal("could not encode settings"))?;
    st.db.blob_put(Table::Settings, SETTINGS_KEY, &data)?;
    Ok(Json(s.public()))
}

// ---------- sources ----------

/// Cache only validated text cues. No provider URLs or website markup reach the UI.
pub(crate) async fn save_watchly(stream: &str, info: &crate::sniff::Watchly) -> Option<String> {
    let cues: Vec<Cue> = info.cues.iter().filter_map(|(start, end, text)| {
        if end <= start || *end > 86_400_000 || text.len() > 8192 { return None; }
        let lines: Vec<_> = text.lines().filter(|s| !s.trim().is_empty()).map(|s| s.replace("-->", "→")).collect();
        (!lines.is_empty()).then_some(Cue { start: *start, end: *end, lines })
    }).collect();
    if cues.is_empty() { return None; }
    let dir = cache_dir("files");
    tokio::fs::create_dir_all(&dir).await.ok()?;
    tokio::fs::write(dir.join(format!("watchly-{stream}.vtt")), to_vtt(&cues)).await.ok()?;
    Some(info.lang.clone())
}

fn cache_dir(kind: &str) -> PathBuf {
    crate::paths::data().join("subtitles").join(kind)
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

fn safe_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 200 && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

async fn imdb_id(st: &AppState, kind: &str, id: &str) -> Option<String> {
    if id.starts_with("tt") {
        return Some(id.to_string());
    }
    let v = st.tmdb.get(&format!("/{kind}/{id}/external_ids"), &[], Some(Duration::from_secs(7 * 86400))).await.ok()?;
    v["imdb_id"].as_str().filter(|s| s.starts_with("tt")).map(str::to_string)
}

pub fn parse_stremio(v: &Value) -> Vec<SubtitleTrack> {
    let list = v["subtitles"].as_array().cloned().unwrap_or_default();
    let n = list.len();
    list.iter()
        .enumerate()
        .filter_map(|(i, s)| {
            let num = s["url"].as_str()?.strip_prefix(STREMIO_FILE)?;
            if num.is_empty() || !num.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let name = s["subtitleFileName"].as_str().map(str::to_string);
            let (forced, hi) = name_flags(name.as_deref().unwrap_or_default());
            Some(track(format!("st-{num}"), Source::Stremio, s["lang"].as_str().unwrap_or_default(), forced, hi, (n - i) as f64, name))
        })
        .collect()
}

async fn stremio(st: &AppState, kind: &str, id: &str, se: Option<(u32, u32)>) -> Result<Vec<SubtitleTrack>, String> {
    let imdb = imdb_id(st, kind, id).await.ok_or("no IMDb id")?;
    let url = match se {
        Some((s, e)) => format!("https://opensubtitles-v3.strem.io/subtitles/series/{imdb}:{s}:{e}.json"),
        None => format!("https://opensubtitles-v3.strem.io/subtitles/movie/{imdb}.json"),
    };
    let v: Value = http().get(url).send().await.map_err(|e| e.to_string())?.error_for_status().map_err(|e| e.to_string())?.json().await.map_err(|e| e.to_string())?;
    Ok(parse_stremio(&v))
}

pub fn parse_opensubtitles(v: &Value) -> Vec<SubtitleTrack> {
    v["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|d| {
            let a = &d["attributes"];
            let file = a["files"][0]["file_id"].as_u64()?;
            let release = a["release"].as_str().map(str::to_string);
            let (forced_name, hi_name) = name_flags(release.as_deref().unwrap_or_default());
            let forced = a["foreign_parts_only"].as_bool().unwrap_or(forced_name);
            let hi = a["hearing_impaired"].as_bool().unwrap_or(hi_name);
            let score = a["download_count"].as_f64().unwrap_or(0.0);
            Some(track(format!("os-{file}"), Source::Opensubtitles, a["language"].as_str().unwrap_or_default(), forced, hi, score, release))
        })
        .collect()
}

async fn opensubtitles(key: &str, id: &str, se: Option<(u32, u32)>) -> Result<Vec<SubtitleTrack>, String> {
    let (field, value) = match id.strip_prefix("tt") {
        Some(num) => ("imdb_id", num.trim_start_matches('0').to_string()),
        None => ("tmdb_id", id.to_string()),
    };
    let mut q: Vec<(String, String)> = Vec::new();
    match se {
        Some((s, e)) => {
            q.push((format!("parent_{field}"), value));
            q.push(("season_number".into(), s.to_string()));
            q.push(("episode_number".into(), e.to_string()));
        }
        None => q.push((field.to_string(), value)),
    }
    let v: Value = http()
        .get(format!("{OS_API}/subtitles"))
        .query(&q)
        .header("Api-Key", key)
        .send()
        .await
        .map_err(|e| e.to_string())?
        .error_for_status()
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    Ok(parse_opensubtitles(&v))
}

#[derive(Serialize, Deserialize)]
struct CachedList {
    at: u64,
    tracks: Vec<SubtitleTrack>,
}

/// Both outside databases at once, each within [`SOURCE_TIMEOUT`]; a failing one is left out.
/// Kept for a day unless one of them failed.
async fn external(st: &AppState, kind: &str, id: &str, se: Option<(u32, u32)>) -> Vec<SubtitleTrack> {
    let key = load_settings(st).opensubtitles_key;
    let name = match se {
        Some((s, e)) => format!("{kind}-{id}-{s}-{e}-{}.json", !key.is_empty() as u8),
        None => format!("{kind}-{id}-{}.json", !key.is_empty() as u8),
    };
    let path = cache_dir("lists").join(name);
    if let Ok(bytes) = tokio::fs::read(&path).await
        && let Ok(c) = serde_json::from_slice::<CachedList>(&bytes)
        && now().saturating_sub(c.at) < LIST_TTL
    {
        return c.tracks;
    }
    let a = tokio::time::timeout(SOURCE_TIMEOUT, stremio(st, kind, id, se));
    let b = async {
        if key.is_empty() {
            Ok(Ok(Vec::new()))
        } else {
            tokio::time::timeout(SOURCE_TIMEOUT, opensubtitles(&key, id, se)).await
        }
    };
    let (a, b) = tokio::join!(a, b);
    let mut ok = true;
    let mut tracks = Vec::new();
    for r in [a, b] {
        match r {
            Ok(Ok(v)) => tracks.extend(v),
            _ => ok = false,
        }
    }
    if ok {
        let _ = tokio::fs::create_dir_all(cache_dir("lists")).await;
        if let Ok(data) = serde_json::to_vec(&CachedList { at: now(), tracks: tracks.clone() }) {
            let _ = tokio::fs::write(&path, data).await;
        }
    }
    tracks
}

async fn embedded(st: &Arc<AppState>, q: &HashMap<String, String>) -> Vec<SubtitleTrack> {
    let Some(torrent) = q.get("torrent").filter(|t| !t.is_empty() && t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')) else {
        return Vec::new();
    };
    let Ok((index, list)) = crate::play::text_subtitles(st, torrent, q).await else { return Vec::new() };
    list.into_iter()
        .map(|s| {
            let (forced_name, hi) = name_flags(s.title.as_deref().unwrap_or_default());
            let mut t = track(format!("emb.{torrent}.{index}.{}", s.index), Source::Embedded, s.lang.as_deref().unwrap_or_default(), s.forced || forced_name, hi, if s.default { 1.0 } else { 0.0 }, s.title);
            if let Some(r) = t.release.as_deref().filter(|r| !r.is_empty()) {
                t.label = format!("{} – {r}", t.label);
            }
            t
        })
        .collect()
}

/// `GET /api/subtitles/{type}/{id}?s=&e=&lang=&fallback=&torrent=&file=`: subtitles for a movie or an
/// episode, best first. `torrent` (and `file`) add the tracks inside that torrent's video file.
pub async fn list(State(st): St, Path((kind, id)): Path<(String, String)>, Query(q): Params) -> ApiResult<Json<Value>> {
    if kind != "movie" && kind != "tv" {
        return Err(ApiError::bad_request("type must be movie or tv"));
    }
    let id_ok = id.bytes().all(|b| b.is_ascii_digit()) || id.strip_prefix("tt").is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
    if id.is_empty() || !id_ok {
        return Err(ApiError::bad_request("id must be a TMDB or IMDb id"));
    }
    let num = |k: &str| q.get(k).map(|v| v.parse::<u32>()).transpose().map_err(|_| ApiError::bad_request(format!("'{k}' must be a number")));
    let se = match (kind.as_str(), num("s")?, num("e")?) {
        ("tv", Some(s), Some(e)) => Some((s, e)),
        ("tv", ..) => return Err(ApiError::bad_request("episodes need 's' and 'e'")),
        _ => None,
    };
    let lang = q.get("lang").filter(|l| !l.is_empty()).map(|l| norm_lang(l)).unwrap_or_default();
    let fallback = q.get("fallback").filter(|l| !l.is_empty()).map(|l| norm_lang(l)).unwrap_or_default();
    let (inside, outside) = tokio::join!(embedded(&st, &q), external(&st, &kind, &id, se));
    let mut tracks: Vec<SubtitleTrack> = inside.into_iter().chain(outside).collect();
    sort_tracks(&mut tracks, &lang, &fallback);
    let mut tracks = trim_list(tracks);
    if lang_name(&lang).is_some()
        && !tracks.iter().any(|t| t.lang == lang && !t.forced)
        && let Some(base) = tracks.iter().find(|t| !t.forced && (t.lang == fallback || t.lang == "en")).or_else(|| tracks.iter().find(|t| !t.forced))
    {
        let name = lang_name(&lang).map(str::to_string).unwrap_or_else(|| lang.to_uppercase());
        let id = format!("tr.{lang}.{}", base.id);
        let label = format!("{name} (übersetzt aus {})", base.label);
        let url = format!("/api/subtitles/file/{id}");
        tracks.insert(0, SubtitleTrack { id, source: Source::Translated, lang: lang.clone(), label, forced: false, hi: base.hi, score: 0.0, release: None, url });
    }
    Ok(Json(json!({ "tracks": tracks })))
}

async fn fetch_bytes(req: reqwest::RequestBuilder) -> ApiResult<Vec<u8>> {
    let resp = req.send().await.map_err(|_| ApiError::bad_gateway("subtitle download failed"))?;
    if !resp.status().is_success() {
        return Err(ApiError::bad_gateway(format!("subtitle download failed ({})", resp.status())));
    }
    Ok(resp.bytes().await.map_err(|_| ApiError::bad_gateway("subtitle download failed"))?.to_vec())
}

/// The original text of a track as WebVTT, from the disk cache or its source.
async fn source_vtt(st: &Arc<AppState>, id: &str) -> ApiResult<String> {
    let path = cache_dir("files").join(format!("{id}.vtt"));
    if let Ok(s) = tokio::fs::read_to_string(&path).await {
        return Ok(s);
    }
    let text = if let Some(num) = id.strip_prefix("st-").filter(|n| n.bytes().all(|b| b.is_ascii_digit())) {
        decode(&fetch_bytes(http().get(format!("{STREMIO_FILE}{num}"))).await?)
    } else if let Some(num) = id.strip_prefix("os-").filter(|n| n.bytes().all(|b| b.is_ascii_digit())) {
        let key = load_settings(st).opensubtitles_key;
        if key.is_empty() {
            return Err(ApiError::bad_request("no OpenSubtitles key in the settings"));
        }
        let file_id: u64 = num.parse().map_err(|_| ApiError::not_found("unknown subtitle"))?;
        let v: Value = http()
            .post(format!("{OS_API}/download"))
            .header("Api-Key", &key)
            .json(&json!({ "file_id": file_id }))
            .send()
            .await
            .map_err(|_| ApiError::bad_gateway("OpenSubtitles not reachable"))?
            .json()
            .await
            .map_err(|_| ApiError::bad_gateway("OpenSubtitles: unreadable answer"))?;
        let link = v["link"].as_str().filter(|l| l.starts_with("https://")).ok_or_else(|| ApiError::bad_gateway("OpenSubtitles gave no download (daily limit?)"))?;
        decode(&fetch_bytes(http().get(link)).await?)
    } else if let Some(rest) = id.strip_prefix("emb.") {
        let parts: Vec<&str> = rest.split('.').collect();
        let [torrent, index, track] = parts[..] else { return Err(ApiError::not_found("unknown subtitle")) };
        let index: usize = index.parse().map_err(|_| ApiError::not_found("unknown subtitle"))?;
        let track: usize = track.parse().map_err(|_| ApiError::not_found("unknown subtitle"))?;
        crate::play::subtitle_text(st, torrent, index, track).await?
    } else {
        return Err(ApiError::not_found("unknown subtitle"));
    };
    let cues = parse_subs(&text);
    if cues.is_empty() {
        return Err(ApiError::bad_gateway("the subtitle file has no readable cues"));
    }
    let vtt = to_vtt(&cues);
    let _ = tokio::fs::create_dir_all(cache_dir("files")).await;
    let _ = tokio::fs::write(&path, &vtt).await;
    Ok(vtt)
}

async fn translated_vtt(st: &Arc<AppState>, base: &str, to: &str, engine: Option<Engine>) -> ApiResult<String> {
    let cfg = load_settings(st);
    let engine = engine.unwrap_or_else(|| cfg.engine());
    let path = cache_dir("translated").join(format!("{base}.{to}.{}.vtt", engine.as_str()));
    if let Ok(s) = tokio::fs::read_to_string(&path).await {
        return Ok(s);
    }
    let cues = parse_subs(&source_vtt(st, base).await?);
    let units: Vec<String> = cues.iter().map(|c| plain(&c.lines)).collect();
    let texts = translate_texts(&units, to, engine, &cfg).await.map_err(ApiError::bad_gateway)?;
    let vtt = to_vtt(&apply_translation(&cues, &texts));
    let _ = tokio::fs::create_dir_all(cache_dir("translated")).await;
    let _ = tokio::fs::write(&path, &vtt).await;
    Ok(vtt)
}

fn vtt_response(vtt: String) -> Response {
    ([(header::CONTENT_TYPE, "text/vtt; charset=utf-8"), (header::CACHE_CONTROL, "private, max-age=86400")], vtt).into_response()
}

pub(crate) fn target_lang(to: &str) -> ApiResult<String> {
    let to = norm_lang(to);
    if !(2..=3).contains(&to.len()) || !to.bytes().all(|b| b.is_ascii_lowercase()) || to == "und" {
        return Err(ApiError::bad_request("'to' must be a language code"));
    }
    Ok(to)
}

/// `GET /api/subtitles/file/{id}`: one track as WebVTT (a `tr.<lang>.<id>` id is translated on the way).
pub async fn file(State(st): St, Path(id): Path<String>) -> ApiResult<Response> {
    if !safe_id(&id) {
        return Err(ApiError::not_found("unknown subtitle"));
    }
    if let Some(rest) = id.strip_prefix("tr.") {
        let (to, base) = rest.split_once('.').ok_or_else(|| ApiError::not_found("unknown subtitle"))?;
        return Ok(vtt_response(translated_vtt(&st, base, &target_lang(to)?, None).await?));
    }
    Ok(vtt_response(source_vtt(&st, &id).await?))
}

/// `GET /api/subtitles/translate/{id}?to=de&engine=`: the track translated, same times and cue lines.
pub async fn translate(State(st): St, Path(id): Path<String>, Query(q): Params) -> ApiResult<Response> {
    if !safe_id(&id) || id.starts_with("tr.") {
        return Err(ApiError::not_found("unknown subtitle"));
    }
    let to = target_lang(q.get("to").map_or("de", String::as_str))?;
    let engine = match q.get("engine").filter(|e| !e.is_empty()) {
        Some(e) => Some(Engine::parse(e).ok_or_else(|| ApiError::bad_request("'engine' must be google, lmstudio or deepl"))?),
        None => None,
    };
    Ok(vtt_response(translated_vtt(&st, &id, &to, engine).await?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(id: &str, lang: &str, source: Source, hi: bool, forced: bool, score: f64) -> SubtitleTrack {
        track(id.into(), source, lang, forced, hi, score, None)
    }

    #[test]
    fn language_codes_become_639_1() {
        for (code, want) in [("eng", "en"), ("ger", "de"), ("deu", "de"), ("DE", "de"), ("pob", "pt"), ("pt-BR", "pt"), ("fre", "fr"), ("chi", "zh"), ("zht", "zh"), ("scc", "sr"), ("nob", "no"), ("en_US", "en"), ("", "und"), ("xyz", "xyz")] {
            assert_eq!(norm_lang(code), want, "{code}");
        }
        assert_eq!(lang_label("ger"), "Deutsch");
        assert_eq!(lang_label("pob"), "Portugiesisch (Brasilien)");
        assert_eq!(lang_label("xyz"), "XYZ");
    }

    #[test]
    fn flags_from_release_names() {
        assert_eq!(name_flags("Movie.2010.FORCED.srt"), (true, false));
        assert_eq!(name_flags("Show.S01E01.SDH.eng.srt"), (false, true));
        assert_eq!(name_flags("Show.S01E01.HI.srt"), (false, true));
        assert_eq!(name_flags("Chihiro.720p.srt"), (false, false));
    }

    #[test]
    fn srt_to_vtt() {
        let srt = "\u{feff}1\r\n00:00:01,000 --> 00:00:02,500\r\n<i>Hello</i> & <font color=\"red\">you</font>\r\nsecond {\\an8}line\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000 X1:10 X2:20\r\n1 < 2\r\n3\r\n00:00:05,00 --> 00:00:06,000\r\nno blank line before\r\n\r\n\r\n4\r\n00:00:07,000 --> 00:00:06,000\r\nbackwards\r\n";
        let cues = parse_subs(srt);
        assert_eq!(cues.len(), 3);
        assert_eq!(cues[0].lines, vec!["<i>Hello</i> &amp; you", "second line"]);
        assert_eq!(cues[1].lines, vec!["1 &lt; 2"]);
        assert_eq!((cues[2].start, cues[2].end), (5000, 6000));
        let vtt = to_vtt(&cues);
        assert!(vtt.starts_with("WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.500\n<i>Hello</i> &amp; you\nsecond line\n\n"));
        assert_eq!(parse_subs(&vtt), cues, "own output reads back the same");
    }

    #[test]
    fn times_in_all_forms() {
        assert_eq!(parse_time("01:02:03,456"), Some(3_723_456));
        assert_eq!(parse_time("02:03.4"), Some(123_400));
        assert_eq!(parse_time("0:00:01.25"), Some(1250));
        assert_eq!(parse_time("1:2"), Some(62_000));
        assert_eq!(parse_time("a:00:01,000"), None);
        assert_eq!(fmt_time(3_723_456), "01:02:03.456");
    }

    #[test]
    fn ass_to_cues() {
        let ass = "[Script Info]\nTitle: x\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:05.00,0:00:06.50,Default,,0,0,0,,{\\i1}Later{\\i0}, with comma\\Nline two\nComment: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,hidden\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,First\n";
        let cues = parse_subs(ass);
        assert_eq!(cues.len(), 2);
        assert_eq!(cues[0], Cue { start: 1000, end: 2000, lines: vec!["First".into()] });
        assert_eq!(cues[1].lines, vec!["Later, with comma", "line two"]);
    }

    #[test]
    fn non_utf8_is_detected() {
        let (bytes, _, _) = encoding_rs::WINDOWS_1252.encode("1\n00:00:01,000 --> 00:00:02,000\nÄrger über Größe, señor\n");
        let cues = parse_subs(&decode(&bytes));
        assert_eq!(cues[0].lines, vec!["Ärger über Größe, señor"]);
        let mut utf16 = vec![0xFF, 0xFE];
        for u in "Grüße".encode_utf16() {
            utf16.extend(u.to_le_bytes());
        }
        assert_eq!(decode(&utf16), "Grüße");
        assert_eq!(decode("plain ü".as_bytes()), "plain ü");
    }

    #[test]
    fn sorting_prefers_wanted_language_full_and_popular() {
        let mut v = vec![
            t("a", "en", Source::Stremio, false, false, 5.0),
            t("b", "ger", Source::Stremio, true, false, 9.0),
            t("c", "de", Source::Stremio, false, false, 1.0),
            t("d", "fr", Source::Stremio, false, false, 9.0),
            t("e", "deu", Source::Opensubtitles, false, true, 99.0),
            t("f", "de", Source::Opensubtitles, false, false, 50.0),
            t("g", "eng", Source::Embedded, false, false, 0.0),
        ];
        sort_tracks(&mut v, "de", "en");
        let ids: Vec<&str> = v.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, vec!["f", "c", "b", "e", "g", "a", "d"]);
    }

    #[test]
    fn list_is_trimmed_per_language() {
        let v: Vec<SubtitleTrack> = (0..12).map(|i| t(&format!("st-{i}"), "en", Source::Stremio, false, false, i as f64)).chain([t("st-0", "en", Source::Stremio, false, false, 0.0)]).collect();
        assert_eq!(trim_list(v).len(), PER_LANG);
    }

    #[test]
    fn stremio_answer_parses() {
        let v = json!({ "subtitles": [
            { "id": "1", "url": format!("{STREMIO_FILE}123"), "lang": "ger", "subtitleFileName": "Sintel.2010.SDH.srt" },
            { "id": "2", "url": "https://evil.example/file/1", "lang": "eng" },
            { "id": "3", "url": format!("{STREMIO_FILE}456"), "lang": "pob" },
        ]});
        let list = parse_stremio(&v);
        assert_eq!(list.len(), 2);
        assert_eq!((list[0].id.as_str(), list[0].lang.as_str(), list[0].hi, list[0].score), ("st-123", "de", true, 3.0));
        assert_eq!(list[0].url, "/api/subtitles/file/st-123");
        assert_eq!(list[1].label, "Portugiesisch (Brasilien)");
    }

    #[test]
    fn opensubtitles_answer_parses() {
        let v = json!({ "data": [{ "attributes": { "language": "pt-BR", "download_count": 1200, "hearing_impaired": false, "foreign_parts_only": true, "release": "X", "files": [{ "file_id": 77 }] } }] });
        let list = parse_opensubtitles(&v);
        assert_eq!((list[0].id.as_str(), list[0].lang.as_str(), list[0].forced, list[0].score), ("os-77", "pt", true, 1200.0));
    }

    #[test]
    fn blocks_respect_limits_and_skip_empty() {
        let units: Vec<String> = ["aaaa", "", "bbbb", "cccc", "dddd", "eeee"].iter().map(|s| s.to_string()).collect();
        assert_eq!(blocks(&units, 10, 100), vec![vec![0, 2], vec![3, 4], vec![5]]);
        assert_eq!(blocks(&units, 1000, 2), vec![vec![0, 2], vec![3, 4], vec![5]]);
    }

    #[test]
    fn rewrap_keeps_line_count() {
        assert_eq!(rewrap("eins zwei drei vier", 2), vec!["eins zwei", "drei vier"]);
        assert_eq!(rewrap("ein langer satz hier und da noch mehr", 3).len(), 3);
        assert_eq!(rewrap("eins", 2), vec!["eins"]);
        assert_eq!(rewrap("eins zwei", 1), vec!["eins zwei"]);
    }

    #[tokio::test]
    async fn translation_splits_blocks_on_wrong_line_count() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let units: Vec<String> = (0..10).map(|i| format!("line {i}")).collect();
        let calls = AtomicUsize::new(0);
        // Test double: merges the first two lines of any block longer than 3, like a translator that joins sentences.
        let fake = |b: Vec<String>| {
            calls.fetch_add(1, Ordering::SeqCst);
            async move {
                let mut out: Vec<String> = b.iter().map(|l| l.replace("line", "Zeile")).collect();
                if out.len() > 3 {
                    let second = out.remove(1);
                    out[0] = format!("{} {second}", out[0]);
                }
                Ok(out)
            }
        };
        let out = translate_units(&units, 1000, 100, 2, fake).await.unwrap();
        assert_eq!(out.len(), 10);
        assert_eq!(out, (0..10).map(|i| format!("Zeile {i}")).collect::<Vec<_>>());
        assert!(calls.load(Ordering::SeqCst) > 1);
        let failing = |_b: Vec<String>| async { Err::<Vec<String>, String>("offline".into()) };
        assert!(translate_units(&units, 1000, 100, 2, failing).await.is_err());
    }

    #[test]
    fn translation_keeps_times_and_lines() {
        let cues = parse_subs("1\n00:00:01,000 --> 00:00:02,000\n<i>Hello there,</i>\nmy friend &amp; you\n\n2\n00:00:03,000 --> 00:00:04,000\nBye\n");
        let units: Vec<String> = cues.iter().map(|c| plain(&c.lines)).collect();
        assert_eq!(units, vec!["Hello there, my friend & you", "Bye"]);
        let out = apply_translation(&cues, &["Hallo, mein Freund & du".to_string(), "Tschüss".to_string()]);
        assert_eq!(out[0].lines, vec!["Hallo, mein", "Freund &amp; du"]);
        assert_eq!((out[0].start, out[0].end, out[1].lines.len()), (1000, 2000, 1));
    }

    #[test]
    fn google_each_answer_parses() {
        assert_eq!(parse_google_each(&json!([["Hallo", "en"], ["Gute Nacht", "en"]])), vec!["Hallo", "Gute Nacht"]);
        assert_eq!(parse_google_each(&json!(["Hallo", " Tschüss "])), vec!["Hallo", "Tschüss"]);
    }

    #[test]
    fn ids_are_checked() {
        assert!(safe_id("st-123") && safe_id("emb.abc123.0.2") && safe_id("tr.de.st-1"));
        assert!(!safe_id("../x") && !safe_id("a/b") && !safe_id(""));
    }
}

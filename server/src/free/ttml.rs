//! Broadcasters' subtitles (EBU-TT, EBU-TT-D, TTML) as WebVTT. Colours and positions are left out.

use std::fmt::Write;
use std::sync::LazyLock;

use regex::Regex;

const HOUR: u64 = 3_600_000;

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("constant pattern")
}

static BEGIN: LazyLock<Regex> = LazyLock::new(|| re(r#"\bbegin\s*=\s*["']([^"']*)["']"#));
static END: LazyLock<Regex> = LazyLock::new(|| re(r#"\bend\s*=\s*["']([^"']*)["']"#));
static DUR: LazyLock<Regex> = LazyLock::new(|| re(r#"\bdur\s*=\s*["']([^"']*)["']"#));
static FRAME_RATE: LazyLock<Regex> = LazyLock::new(|| re(r#"\bframeRate\s*=\s*["'](\d+)["']"#));
static TICK_RATE: LazyLock<Regex> = LazyLock::new(|| re(r#"\btickRate\s*=\s*["'](\d+)["']"#));
static ENTITY: LazyLock<Regex> = LazyLock::new(|| re(r"&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|lt|gt|amp|quot|apos|nbsp);"));
/// Markup that was escaped into the text ("&lt;br/&gt;").
static INNER_BREAK: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\s*<br\s*/?>\s*"));
static INNER_TAG: LazyLock<Regex> = LazyLock::new(|| re(r"</?[a-zA-Z][^<>]*>"));

struct Rates {
    frames: f64,
    ticks: f64,
}

struct Cue {
    begin: u64,
    end: u64,
    text: String,
}

/// "00:01:02.500", "10:00:01:12" (frames), "12.5s", "250ms", "9000000t".
fn millis(s: &str, r: &Rates) -> Option<u64> {
    let s = s.trim();
    let ms = if s.contains(':') {
        let parts: Vec<f64> = s.split(':').map(|p| p.parse::<f64>().ok()).collect::<Option<_>>()?;
        match parts[..] {
            [h, m, s] => (h * 3600.0 + m * 60.0 + s) * 1000.0,
            [h, m, s, f] => (h * 3600.0 + m * 60.0 + s + f / r.frames) * 1000.0,
            _ => return None,
        }
    } else {
        let split = s.find(|c: char| c.is_ascii_alphabetic())?;
        let n: f64 = s[..split].parse().ok()?;
        n * match &s[split..] {
            "h" => 3_600_000.0,
            "m" => 60_000.0,
            "s" => 1000.0,
            "ms" => 1.0,
            "f" => 1000.0 / r.frames,
            "t" => 1000.0 / r.ticks,
            _ => return None,
        }
    };
    // `as` saturates; a negative or absurd time is refused here.
    (ms.is_finite() && (0.0..=1e10).contains(&ms)).then(|| ms.round() as u64)
}

fn times(attrs: &str, r: &Rates) -> Option<(u64, u64)> {
    let get = |re: &Regex| re.captures(attrs).and_then(|m| millis(&m[1], r));
    let begin = get(&BEGIN)?;
    let end = get(&END).or_else(|| get(&DUR).map(|d| begin + d))?;
    (end > begin).then_some((begin, end))
}

fn decode(s: &str) -> String {
    ENTITY
        .replace_all(s, |c: &regex::Captures| {
            match &c[1] {
                "lt" => Some('<'),
                "gt" => Some('>'),
                "amp" => Some('&'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                "nbsp" => Some(' '),
                n => match n.strip_prefix("#x") {
                    Some(hex) => u32::from_str_radix(hex, 16).ok(),
                    None => n[1..].parse().ok(),
                }
                .and_then(char::from_u32),
            }
            .map(String::from)
            .unwrap_or_default()
        })
        .into_owned()
}

/// Whitespace of the file folded, one line per break, escaped for WebVTT.
fn tidy(text: &str) -> String {
    let text = INNER_BREAK.replace_all(text, "\n");
    let text = INNER_TAG.replace_all(&text, "");
    text.split('\n')
        .map(|l| l.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|l| !l.is_empty())
        .map(|l| l.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;"))
        .collect::<Vec<_>>()
        .join("\n")
}

fn stamp(ms: u64) -> String {
    format!("{:02}:{:02}:{:02}.{:03}", ms / HOUR, ms / 60_000 % 60, ms / 1000 % 60, ms % 1000)
}

fn cues(xml: &str) -> Vec<Cue> {
    let number = |re: &Regex| re.captures(xml).and_then(|m| m[1].parse::<f64>().ok()).filter(|n| *n > 0.0);
    let rates = Rates { frames: number(&FRAME_RATE).unwrap_or(25.0), ticks: number(&TICK_RATE).unwrap_or(10_000_000.0) };
    let mut out: Vec<Cue> = Vec::new();
    // The open paragraph with its times (some files put them on the spans instead) and the open spans.
    let mut paragraph: Option<(Option<(u64, u64)>, String)> = None;
    let mut spans: Vec<Option<(u64, u64)>> = Vec::new();
    let mut rest = xml;
    while let Some(lt) = rest.find('<') {
        if let Some((_, text)) = &mut paragraph {
            // A line break of the file is a space, only <br/> breaks the line.
            text.push_str(&decode(&rest[..lt].replace(['\n', '\r'], " ")));
        }
        rest = &rest[lt..];
        if rest.starts_with("<!--") {
            rest = rest.find("-->").map_or("", |i| &rest[i + 3..]);
            continue;
        }
        let Some(gt) = rest.find('>') else { break };
        let tag = &rest[1..gt];
        rest = &rest[gt + 1..];
        let closed = tag.ends_with('/');
        let (closing, tag) = tag.strip_prefix('/').map_or((false, tag), |t| (true, t));
        let end = tag.find(|c: char| c.is_whitespace() || c == '/').unwrap_or(tag.len());
        let (name, attrs) = tag.split_at(end);
        match (name.rsplit(':').next().unwrap_or(name), closing) {
            ("p", false) if !closed => {
                paragraph = Some((times(attrs, &rates), String::new()));
                spans.clear();
            }
            ("p", true) => {
                if let Some((Some((begin, end)), text)) = paragraph.take() {
                    out.push(Cue { begin, end, text });
                }
            }
            ("br", _) => {
                if let Some((_, text)) = &mut paragraph {
                    text.push('\n');
                }
            }
            ("span", false) if !closed => {
                let own = match &mut paragraph {
                    Some((None, text)) => times(attrs, &rates).inspect(|_| text.clear()),
                    _ => None,
                };
                spans.push(own);
            }
            ("span", true) => {
                if let (Some(Some((begin, end))), Some((None, text))) = (spans.pop(), &mut paragraph) {
                    out.push(Cue { begin, end, text: std::mem::take(text) });
                }
            }
            _ => {}
        }
    }
    out
}

/// `None` when there is nothing to show in it. A file that already is WebVTT is passed on.
pub fn to_vtt(file: &str) -> Option<String> {
    let file = file.trim_start_matches('\u{feff}').trim_start();
    if file.starts_with("WEBVTT") {
        return file.contains("-->").then(|| file.to_owned());
    }
    let mut cues = cues(file);
    for c in &mut cues {
        c.text = tidy(&c.text);
    }
    cues.retain(|c| !c.text.is_empty());
    cues.sort_by_key(|c| c.begin);
    // Broadcast time codes start at 10:00:00 (or another full hour).
    let offset = cues.first()?.begin / HOUR * HOUR;
    let mut out = String::from("WEBVTT\n");
    for c in &cues {
        let _ = write!(out, "\n{} --> {}\n{}\n", stamp(c.begin - offset), stamp(c.end - offset), c.text);
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ebu_tt_d_with_prefixes() {
        let xml = r#"<?xml version="1.0"?><!-- <tt:p begin="1s" end="2s">no</tt:p> -->
<tt:tt xmlns:tt="http://www.w3.org/ns/ttml"><tt:body><tt:div>
  <tt:p xml:id="s0" region="b" begin="00:00:00.000" end="00:00:01.000" />
  <tt:p xml:id="s1" region="b" begin="00:00:35.320" end="00:00:38.120">
    <tt:span style="textWhite">Müller &amp; Söhne,</tt:span><tt:br />
    <tt:span style="textYellow">5 &lt; 6?</tt:span>
  </tt:p>
</tt:div></tt:body></tt:tt>"#;
        assert_eq!(to_vtt(xml).unwrap(), "WEBVTT\n\n00:00:35.320 --> 00:00:38.120\nMüller &amp; Söhne,\n5 &lt; 6?\n");
    }

    #[test]
    fn broadcast_offset_and_frames() {
        let xml = r#"<tt ttp:frameRate="25"><body><p begin="10:00:05:00" end="10:00:07:05"><span tts:color="red">Hallo</span></p>
            <p begin="10:00:08:00" dur="2s">Welt</p></body></tt>"#;
        assert_eq!(
            to_vtt(xml).unwrap(),
            "WEBVTT\n\n00:00:05.000 --> 00:00:07.200\nHallo\n\n00:00:08.000 --> 00:00:10.000\nWelt\n"
        );
    }

    #[test]
    fn second_times_and_escaped_breaks() {
        let xml = r#"<tt><body><div><p begin="0.10s" end="3.10s">* Titelmusik *</p><p begin="3.50s" end="5.80s">mit Untertiteln  &lt;br/&gt;ZDF</p></div></body></tt>"#;
        assert_eq!(
            to_vtt(xml).unwrap(),
            "WEBVTT\n\n00:00:00.100 --> 00:00:03.100\n* Titelmusik *\n\n00:00:03.500 --> 00:00:05.800\nmit Untertiteln\nZDF\n"
        );
    }

    #[test]
    fn times_on_spans_and_foreign_files() {
        let xml = r#"<tt><body><p> <span begin="1s" end="2s">eins</span> <span begin="3s" end="4s">zwei</span></p></body></tt>"#;
        assert_eq!(to_vtt(xml).unwrap(), "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\neins\n\n00:00:03.000 --> 00:00:04.000\nzwei\n");
        assert_eq!(to_vtt("\u{feff}WEBVTT\n\n00:01.000 --> 00:02.000\na\n").unwrap(), "WEBVTT\n\n00:01.000 --> 00:02.000\na\n");
        assert!(to_vtt("<html><body><p>Not found</p></body></html>").is_none());
        assert!(to_vtt("").is_none());
    }
}

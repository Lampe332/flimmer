//! Chapter marks of a video file (Matroska `Chapters`, MP4 Nero `chpl`, or ffprobe's list) and the skip buttons
//! their names give: "Opening" → intro, "Previously" → recap, "Abspann" → credits. Only named marks count, nothing is
//! guessed, and skipping stays a button press.

use serde::Serialize;
use serde_json::Value;

use crate::container::{be32, be64, positions};

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Chapter {
    /// Seconds.
    pub start: f64,
    /// Seconds; Matroska files often leave it out (then the next chapter's start).
    pub end: Option<f64>,
    /// All display names of the chapter, joined with " / ".
    pub title: String,
}

/// A stretch the player offers to skip, like a segment of the public databases (`segments.rs`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Skip {
    /// "intro" | "recap" | "credits"
    pub kind: &'static str,
    pub start: f64,
    pub end: f64,
}

const RECAP: &[&str] = &["recap", "previously", "rückblick", "rueckblick", "ruckblick", "zusammenfassung", "arasuji", "zenkai"];
const INTRO: &[&str] = &["intro", "opening", "op", "vorspann", "titelsequenz", "openingcredits"];
const CREDITS: &[&str] = &["credits", "ending", "ed", "abspann", "nachspann", "outro", "endcredits", "credit"];
const RECAP_PHRASES: &[&str] = &["was bisher geschah", "bisher bei", "zuvor bei", "last time on", "last time"];
const INTRO_PHRASES: &[&str] = &["title sequence", "main title", "main titles", "opening theme"];
const CREDITS_PHRASES: &[&str] = &["end titles", "closing credits", "end credits"];
/// Japanese titles have no spaces: these count as parts of a word.
const RECAP_JA: &[&str] = &["あらすじ", "前回"];
const INTRO_JA: &[&str] = &["オープニング", "オープニングテーマ"];
const CREDITS_JA: &[&str] = &["エンディング", "スタッフロール"];

/// What a chapter's name marks, if anything.
pub fn kind(title: &str) -> Option<&'static str> {
    let lower = title.to_lowercase();
    let words: Vec<&str> = lower
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        // "OP1", "ED02", "Opening2"
        .map(|w| {
            let base = w.trim_end_matches(|c: char| c.is_ascii_digit());
            if base.is_empty() { w } else { base }
        })
        .collect();
    let phrase = format!(" {} ", words.join(" "));
    let has = |list: &[&str], phrases: &[&str], ja: &[&str]| {
        words.iter().any(|w| list.contains(w))
            || phrases.iter().any(|p| phrase.contains(&format!(" {p} ")))
            || ja.iter().any(|j| title.contains(j))
    };
    // "Opening Credits" is the intro, "Previously on" never a credit roll.
    if has(RECAP, RECAP_PHRASES, RECAP_JA) {
        Some("recap")
    } else if has(INTRO, INTRO_PHRASES, INTRO_JA) {
        Some("intro")
    } else if has(CREDITS, CREDITS_PHRASES, CREDITS_JA) {
        Some("credits")
    } else {
        None
    }
}

/// The skip buttons of a file's chapters. A marked chapter runs to its end, else to the next chapter or the file's
/// end; neighbouring chapters of one kind become one stretch. Marks over half the film long are no intro or credits.
pub fn skips(chapters: &[Chapter], duration: Option<f64>) -> Vec<Skip> {
    let mut sorted: Vec<&Chapter> = chapters.iter().filter(|c| c.start.is_finite() && c.start >= 0.0).collect();
    sorted.sort_by(|a, b| a.start.total_cmp(&b.start));
    let duration = duration.filter(|d| d.is_finite() && *d > 0.0);
    let mut out: Vec<Skip> = Vec::new();
    for (i, c) in sorted.iter().enumerate() {
        let Some(kind) = kind(&c.title) else { continue };
        let next = sorted.get(i + 1).map(|n| n.start).filter(|n| *n > c.start);
        let Some(end) = c.end.filter(|e| e.is_finite() && *e > c.start).or(next).or(duration) else { continue };
        let end = duration.map_or(end, |d| end.min(d));
        if end - c.start < 1.0 || duration.is_some_and(|d| end - c.start > d / 2.0) {
            continue;
        }
        match out.last_mut() {
            Some(last) if last.kind == kind && (c.start - last.end).abs() < 1.0 => last.end = last.end.max(end),
            _ => out.push(Skip { kind, start: c.start, end }),
        }
    }
    out
}

/// ffprobe's `-show_chapters` list.
pub fn from_ffprobe(json: &Value) -> Vec<Chapter> {
    let secs = |c: &Value, k: &str| c.get(k).and_then(Value::as_str).and_then(|s| s.parse::<f64>().ok());
    json.get("chapters")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|c| {
                    Some(Chapter {
                        start: secs(c, "start_time")?,
                        end: secs(c, "end_time"),
                        title: c.pointer("/tags/title").and_then(Value::as_str).unwrap_or_default().to_owned(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// An EBML variable-size integer at `at`: (value, length). `marker` keeps the length bits (element ids).
fn vint(b: &[u8], at: usize, marker: bool) -> Option<(u64, usize)> {
    let first = *b.get(at)?;
    if first == 0 {
        return None;
    }
    let len = first.leading_zeros() as usize + 1;
    let rest = b.get(at + 1..at + len)?;
    let mut v = if marker { first as u64 } else { (first as u64) & (0xFF >> len) };
    for x in rest {
        v = v << 8 | *x as u64;
    }
    Some((v, len))
}

/// The data of the element whose size starts at `at`: (start, end), within `b`.
pub(crate) fn ebml_data(b: &[u8], at: usize, to: usize) -> Option<(usize, usize)> {
    let (size, len) = vint(b, at, false)?;
    let start = at + len;
    // all ones: unknown size, runs to the parent's end
    let end = if size == (1u64 << (7 * len)) - 1 { to } else { start.checked_add(usize::try_from(size).ok()?)? };
    (end <= to).then_some((start, end))
}

/// The child elements in `b[from..to]`: (id, data start, data end). None if one does not fit (cut off or no EBML).
pub(crate) fn ebml_children(b: &[u8], from: usize, to: usize) -> Option<Vec<(u64, usize, usize)>> {
    let mut out = Vec::new();
    let mut at = from;
    while at < to {
        let (id, len) = vint(b, at, true)?;
        let (start, end) = ebml_data(b, at + len, to)?;
        out.push((id, start, end));
        at = end;
    }
    Some(out)
}

pub(crate) fn ebml_uint(b: &[u8]) -> u64 {
    b.iter().take(8).fold(0, |v, x| v << 8 | *x as u64)
}

fn matroska_edition(b: &[u8], from: usize, to: usize) -> Option<Vec<Chapter>> {
    let secs = |s: usize, e: usize| ebml_uint(&b[s..e]) as f64 / 1e9;
    for (id, s, e) in ebml_children(b, from, to)? {
        if id != 0x45B9 {
            continue;
        }
        let mut list = Vec::new();
        for (id, s, e) in ebml_children(b, s, e)? {
            if id != 0xB6 {
                continue;
            }
            let (mut start, mut end, mut hidden, mut names) = (None, None, false, Vec::new());
            for (id, s, e) in ebml_children(b, s, e)? {
                match id {
                    0x91 => start = Some(secs(s, e)),
                    0x92 => end = Some(secs(s, e)),
                    0x98 => hidden = ebml_uint(&b[s..e]) == 1,
                    0x80 => {
                        for (id, s, e) in ebml_children(b, s, e)? {
                            if id == 0x85 {
                                names.push(String::from_utf8_lossy(&b[s..e]).trim_end_matches('\0').trim().to_owned());
                            }
                        }
                    }
                    _ => {}
                }
            }
            if let Some(start) = start
                && !hidden
            {
                list.push(Chapter { start, end, title: names.join(" / ") });
            }
        }
        if !list.is_empty() {
            return Some(list);
        }
    }
    Some(Vec::new())
}

/// The chapters of the first edition in a Matroska file's start (`Chapters` sits before the clusters).
pub fn from_matroska(head: &[u8]) -> Vec<Chapter> {
    // The id also appears in the SeekHead: only a match that parses as chapters counts.
    for at in positions(head, &[0x10, 0x43, 0xA7, 0x70]) {
        let Some((start, end)) = ebml_data(head, at + 4, head.len()) else { continue };
        if let Some(list) = matroska_edition(head, start, end)
            && !list.is_empty()
        {
            return list;
        }
    }
    Vec::new()
}

/// Nero chapters (`moov/udta/chpl`, what ffmpeg and most muxers write): start in 100 ns units and a name each.
pub fn from_mp4(part: &[u8]) -> Vec<Chapter> {
    for at in positions(part, b"chpl") {
        let Some(size) = at.checked_sub(4).and_then(|s| be32(part, s)) else { continue };
        let box_end = (at - 4).saturating_add(size as usize).min(part.len());
        let Some(&version) = part.get(at + 4) else { continue };
        let mut p = at + 8 + if version == 1 { 4 } else { 0 };
        let Some(&count) = part.get(p) else { continue };
        p += 1;
        let mut raw: Vec<(f64, String)> = Vec::new();
        for _ in 0..count {
            let (Some(start), Some(&len)) = (be64(part, p), part.get(p + 8)) else { break };
            let end = p + 9 + len as usize;
            if end > box_end {
                break;
            }
            raw.push((start as f64 / 1e7, String::from_utf8_lossy(&part[p + 9..end]).trim().to_owned()));
            p = end;
        }
        if count > 0 && raw.len() == count as usize {
            let starts: Vec<f64> = raw.iter().map(|(s, _)| *s).collect();
            return raw
                .into_iter()
                .enumerate()
                .map(|(i, (start, title))| Chapter { start, end: starts.get(i + 1).copied(), title })
                .collect();
        }
    }
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The first 921 bytes (up to the first cluster) of a Matroska file ffmpeg wrote with chapters
    /// "Previously" 0–4 s, "Opening" 4–12 s, "Teil A" 12–30 s, "Abspann" 30–40 s.
    const MKV_HEAD: &str = "1a45dfa3a34286810142f7810142f2810442f381084282886d6174726f736b61428781044285810218538067010000000033\
        e3c9114d9b74d0bf84f4eb2b8b4dbb8b53ab841549a96653ac81a14dbb8b53ab841654ae6b53ac81f14dbb8c53ab841043a7\
        7053ac8201dc4dbb8c53ab841254c36753ac8202864dbb8d53ab841c53bb6b53ac8333e373ec010000000000004300000000\
        0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000\
        000000000000000000000000001549a966cbbf8410b9f7952ad7b1830f42404d808d4c61766636322e31322e31303157418d\
        4c61766636322e31322e31303173a490765a6f76c3b9bf8a0716b41a5451821744898840e38ae0000000001654ae6b40e5bf\
        840b7a9bf1ae0100000000000082d7810173c588d7df64d9954df1839c810022b59c83756e64888100868f565f4d50454734\
        2f49534f2f41564383810123e38384027bc86ae091b0820140ba81b49a810255b08455b9810155ee8100ec01000000000000\
        02000063a2a60142c00cffe100176742c00cda05067e7c0440000003004000000c03c50aa801000468ce0fc8ae0100000000\
        00004bd7810273c58804ae3a3fdc2c28999c810022b59c83756e648881008685415f41414356aa8401624ef3838102e1919f\
        8101b58840e58880000000006264812055ee810063a285120856e5001043a77040a4bf84cb9c058e45b90100000000000094\
        45db8101b6a173c481019181009284ee6b28008092858a50726576696f75736c79437c83756e64b6a273c481029184ee6b28\
        00928502cb417800808f85874f70656e696e67437c83756e64b6a273c48103918502cb417800928506fc23ac00808e858654\
        65696c2041437c83756e64b6a373c48104918506fc23ac00928509502f9000808f858741627370616e6e437c83756e641254\
        c36740d9bf84a1e6b5b97373a063c08067c89a45a387454e434f44455244878d4c61766636322e31322e3130317373d763c0\
        8b63c588d7df64d9954df18367c8a245a387454e434f4445524487954c61766336322e32382e313031206c69627832363467\
        c8a145a3884455524154494f4e44879330303a30303a34302e303030303030303030007373d363c08b63c58804ae3a3fdc2c\
        289967c89e45a387454e434f4445524487914c61766336322e32382e3130312061616367c8a145a3884455524154494f4e44\
        879330303a30303a34302e30323330303030303000";
    /// The `chpl` box of the same file remuxed to MP4.
    const MP4_CHPL: &str = "000000536368706c01000000000000000400000000000000000a50726576696f75736c790000000002625a00074f70656e69\
        6e670000000007270e00065465696c20410000000011e1a3000741627370616e6e";

    fn bytes(hex: &str) -> Vec<u8> {
        (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap()).collect()
    }

    fn titles(list: &[Chapter]) -> Vec<(f64, &str)> {
        list.iter().map(|c| ((c.start * 1000.0).round() / 1000.0, c.title.as_str())).collect()
    }

    const EXPECTED: &[(f64, &str)] = &[(0.0, "Previously"), (4.0, "Opening"), (12.0, "Teil A"), (30.0, "Abspann")];

    fn expected_skips() -> Vec<Skip> {
        vec![
            Skip { kind: "recap", start: 0.0, end: 4.0 },
            Skip { kind: "intro", start: 4.0, end: 12.0 },
            Skip { kind: "credits", start: 30.0, end: 40.0 },
        ]
    }

    #[test]
    fn reads_matroska_chapters() {
        let head = bytes(MKV_HEAD);
        let list = from_matroska(&head);
        assert_eq!(titles(&list), EXPECTED);
        assert_eq!(list[1].end, Some(12.0));
        assert_eq!(skips(&list, None), expected_skips());
        // cut off inside the chapters: nothing rather than half
        assert!(from_matroska(&head[..600]).is_empty());
        // what a host without ffprobe reads: codecs, the segment's duration and the chapters
        let codecs = crate::container::read("mkv", &head, &[]);
        assert_eq!(codecs.video.as_deref(), Some("h264"));
        assert!(codecs.duration.is_some_and(|d| (d - 40.0).abs() < 0.5), "{:?}", codecs.duration);
        assert_eq!(codecs.chapters, list);
    }

    #[test]
    fn reads_mp4_chapters() {
        let list = from_mp4(&bytes(MP4_CHPL));
        assert_eq!(titles(&list), EXPECTED);
        assert_eq!(list[3].end, None);
        // the last chapter runs to the file's end
        assert_eq!(skips(&list, Some(40.0)), expected_skips());
    }

    #[test]
    fn reads_ffprobe_chapters() {
        let json = serde_json::json!({ "chapters": [
            { "start_time": "0.000000", "end_time": "90.000000", "tags": { "title": "OP" } },
            { "start_time": "90.000000", "end_time": "1300.000000", "tags": { "title": "Part A" } },
            { "start_time": "1300.000000", "end_time": "1390.000000", "tags": { "title": "ED" } },
        ] });
        let list = from_ffprobe(&json);
        assert_eq!(list.len(), 3);
        assert_eq!(
            skips(&list, Some(1420.0)),
            vec![Skip { kind: "intro", start: 0.0, end: 90.0 }, Skip { kind: "credits", start: 1300.0, end: 1390.0 }]
        );
    }

    #[test]
    fn names_in_several_languages() {
        let cases = [
            ("Intro", Some("intro")),
            ("Opening", Some("intro")),
            ("OP", Some("intro")),
            ("OP1", Some("intro")),
            ("Opening Credits", Some("intro")),
            ("Vorspann", Some("intro")),
            ("オープニング", Some("intro")),
            ("Recap", Some("recap")),
            ("Previously on Breaking Bad", Some("recap")),
            ("Rückblick", Some("recap")),
            ("Was bisher geschah", Some("recap")),
            ("Arasuji", Some("recap")),
            ("Credits", Some("credits")),
            ("End Credits", Some("credits")),
            ("Ending", Some("credits")),
            ("ED", Some("credits")),
            ("ED2 - Song Title", Some("credits")),
            ("Abspann", Some("credits")),
            ("Nachspann", Some("credits")),
            ("Outro", Some("credits")),
            ("エンディング", Some("credits")),
            ("Chapter 01", None),
            ("Kapitel 3", None),
            ("Part A", None),
            ("Teil B", None),
            ("Episode", None),
            ("Preview", None),
            ("Opener", None),
            ("Edward", None),
            ("", None),
        ];
        for (name, want) in cases {
            assert_eq!(kind(name), want, "{name}");
        }
    }

    #[test]
    fn unnamed_chapters_give_no_pill() {
        let list: Vec<Chapter> = (0..6).map(|i| Chapter { start: i as f64 * 300.0, end: None, title: format!("Chapter {:02}", i + 1) }).collect();
        assert!(skips(&list, Some(1800.0)).is_empty());
        assert!(skips(&[], Some(1800.0)).is_empty());
    }

    #[test]
    fn joins_neighbours_and_drops_implausible_marks() {
        let ch = |start: f64, title: &str| Chapter { start, end: None, title: title.to_owned() };
        let list = [ch(0.0, "Cold Open"), ch(60.0, "Opening"), ch(100.0, "Opening Part 2"), ch(150.0, "Story")];
        assert_eq!(skips(&list, Some(1400.0)), vec![Skip { kind: "intro", start: 60.0, end: 150.0 }]);
        // one "Intro" chapter over the whole film is no intro
        assert!(skips(&[ch(0.0, "Intro")], Some(1400.0)).is_empty());
    }
}

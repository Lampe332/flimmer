//! Minimal HLS playlist parsing and URI rewriting.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use url::Url;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Variant {
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub bandwidth: Option<u64>,
    pub codecs: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Track {
    pub lang: Option<String>,
    pub name: Option<String>,
}

pub struct MasterVariant {
    pub info: Variant,
    /// Playlist URI as written in the master.
    pub uri: String,
    audio_group: Option<String>,
}

/// An `EXT-X-MEDIA TYPE=AUDIO` entry that has its own playlist (audio not muxed into the video).
struct AudioRendition {
    group: String,
    lang: Option<String>,
    default: bool,
    uri: String,
}

pub struct Master {
    /// Sorted best first.
    pub variants: Vec<MasterVariant>,
    pub audio: Vec<Track>,
    pub subtitles: Vec<Track>,
    renditions: Vec<AudioRendition>,
}

impl Master {
    /// Playlist URI of the separate audio that plays with `variant`: the rendition in
    /// `lang` ("de" / "en", anything else = no preference), else the default, else the first.
    pub fn audio_uri(&self, variant: &MasterVariant, lang: &str) -> Option<&str> {
        let group = variant.audio_group.as_deref()?;
        let codes: &[&str] = match lang {
            "de" => &["de", "ger", "deu"],
            "en" => &["en", "eng"],
            _ => &[],
        };
        let in_group = || self.renditions.iter().filter(|r| r.group == group);
        let wanted = |r: &&AudioRendition| {
            let l = r.lang.as_deref().unwrap_or("").to_ascii_lowercase();
            codes.iter().any(|c| l == *c || l.starts_with(&format!("{c}-")))
        };
        in_group()
            .find(wanted)
            .or_else(|| in_group().find(|r| r.default))
            .or_else(|| in_group().next())
            .map(|r| r.uri.as_str())
    }
}

/// `(offset, length)` of an `EXT-X-BYTERANGE`.
pub type ByteRange = (u64, u64);

pub struct Segment {
    pub start: f64,
    pub duration: f64,
    pub uri: String,
    pub range: Option<ByteRange>,
    pub key: Option<String>,
    pub map: Option<(String, Option<ByteRange>)>,
}

pub fn is_playlist(body: &str) -> bool {
    body.trim_start_matches('\u{feff}').trim_start().starts_with("#EXTM3U")
}

/// Parses an attribute list (`A=1,B="x,y"`).
fn attrs(s: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let mut rest = s;
    while let Some(eq) = rest.find('=') {
        let key = rest[..eq].trim().trim_start_matches(',').trim().to_string();
        let after = &rest[eq + 1..];
        let (value, next) = if let Some(q) = after.strip_prefix('"') {
            match q.find('"') {
                Some(end) => (&q[..end], &q[end + 1..]),
                None => (q, ""),
            }
        } else {
            match after.find(',') {
                Some(end) => (&after[..end], &after[end..]),
                None => (after, ""),
            }
        };
        out.insert(key, value.trim().to_string());
        rest = next;
    }
    out
}

fn non_empty(v: Option<&String>) -> Option<String> {
    v.filter(|s| !s.is_empty()).cloned()
}

/// `None` when the playlist has no `EXT-X-STREAM-INF` (it is a media playlist then).
pub fn parse_master(body: &str) -> Option<Master> {
    let mut variants = Vec::new();
    let (mut audio, mut subtitles): (Vec<Track>, Vec<Track>) = (Vec::new(), Vec::new());
    let mut renditions = Vec::new();
    let mut pending: Option<(Variant, Option<String>)> = None;
    for line in body.lines().map(str::trim) {
        if let Some(a) = line.strip_prefix("#EXT-X-STREAM-INF:") {
            let a = attrs(a);
            let (width, height) = a
                .get("RESOLUTION")
                .and_then(|r| r.split_once(['x', 'X']))
                .map(|(w, h)| (w.parse().ok(), h.parse().ok()))
                .unwrap_or((None, None));
            let info = Variant {
                width,
                height,
                bandwidth: a.get("BANDWIDTH").and_then(|b| b.parse().ok()),
                codecs: non_empty(a.get("CODECS")),
            };
            pending = Some((info, non_empty(a.get("AUDIO"))));
        } else if let Some(a) = line.strip_prefix("#EXT-X-MEDIA:") {
            let a = attrs(a);
            let track = Track { lang: non_empty(a.get("LANGUAGE")), name: non_empty(a.get("NAME")) };
            let list = match a.get("TYPE").map(String::as_str) {
                Some("AUDIO") => {
                    if let (Some(group), Some(uri)) = (non_empty(a.get("GROUP-ID")), non_empty(a.get("URI"))) {
                        let default = a.get("DEFAULT").is_some_and(|d| d == "YES");
                        renditions.push(AudioRendition { group, lang: track.lang.clone(), default, uri });
                    }
                    &mut audio
                }
                Some("SUBTITLES") => &mut subtitles,
                _ => continue,
            };
            if !list.contains(&track) {
                list.push(track);
            }
        } else if !line.is_empty()
            && !line.starts_with('#')
            && let Some((info, audio_group)) = pending.take()
        {
            variants.push(MasterVariant { info, uri: line.to_string(), audio_group });
        }
    }
    if variants.is_empty() {
        return None;
    }
    // Stable sort: pixels, then bitrate. `prefetch?variant=<i>` indexes this order.
    variants.sort_by_key(|v| {
        let v = &v.info;
        let px = u64::from(v.width.unwrap_or(0)) * u64::from(v.height.unwrap_or(0));
        std::cmp::Reverse((px.max(u64::from(v.height.unwrap_or(0))), v.bandwidth.unwrap_or(0)))
    });
    Some(Master { variants, audio, subtitles, renditions })
}

fn byte_range(spec: &str, prev_end: u64) -> Option<ByteRange> {
    let (len, off) = match spec.split_once('@') {
        Some((l, o)) => (l.trim().parse().ok()?, o.trim().parse().ok()?),
        None => (spec.trim().parse().ok()?, prev_end),
    };
    Some((off, len))
}

pub fn parse_media(body: &str) -> Vec<Segment> {
    let mut out = Vec::new();
    let (mut t, mut dur) = (0.0f64, None::<f64>);
    let mut range = None::<ByteRange>;
    let mut prev_end = 0u64;
    let mut key = None::<String>;
    let mut map = None::<(String, Option<ByteRange>)>;
    for line in body.lines().map(str::trim) {
        if let Some(d) = line.strip_prefix("#EXTINF:") {
            dur = d.split(',').next().and_then(|d| d.trim().parse().ok());
        } else if let Some(r) = line.strip_prefix("#EXT-X-BYTERANGE:") {
            range = byte_range(r, prev_end);
        } else if let Some(a) = line.strip_prefix("#EXT-X-KEY:") {
            key = non_empty(attrs(a).get("URI")).filter(|u| !u.starts_with("data:"));
        } else if let Some(a) = line.strip_prefix("#EXT-X-MAP:") {
            let a = attrs(a);
            map = non_empty(a.get("URI")).map(|u| (u, a.get("BYTERANGE").and_then(|r| byte_range(r, 0))));
        } else if !line.is_empty() && !line.starts_with('#') {
            let duration = dur.take().unwrap_or(0.0);
            if let Some((off, len)) = range {
                prev_end = off + len;
            }
            out.push(Segment {
                start: t,
                duration,
                uri: line.to_string(),
                range: range.take(),
                key: key.clone(),
                map: map.clone(),
            });
            t += duration;
        }
    }
    out
}

/// Local URL that proxies `target` (resolved against `base`) for stream `id`.
pub fn wrap(id: &str, base: &Url, target: &str) -> String {
    let abs = base.join(target).map(String::from).unwrap_or_else(|_| target.to_string());
    let enc: String = url::form_urlencoded::byte_serialize(abs.as_bytes()).collect();
    // The signature is what `/r` accepts: it only fetches addresses that came out of this function.
    format!("/api/stream/{id}/r?u={enc}&s={}", crate::guard::sign_stream(id, &abs))
}

/// Rewrites every URI of a master or media playlist (variant / segment lines and all
/// `URI="..."` attributes: keys, maps, audio and subtitle renditions) to go through the proxy.
pub fn rewrite(id: &str, base: &Url, body: &str) -> String {
    rewrite_shift(id, base, body, 0, &HashMap::new())
}

/// `rewrite` for "sound earlier" by `ms`: every address carries `ad=-<ms>`, so sub-playlists and segments pass
/// it on, and a segment after an `EXT-X-MAP` listed in `tracks` (map URI as written -> picture track id and
/// timescale from that init file) also carries `vt=<id>.<timescale>`.
pub fn rewrite_shift(id: &str, base: &Url, body: &str, ms: u32, tracks: &HashMap<String, (u32, u32)>) -> String {
    let ad = if ms > 0 { format!("&ad=-{ms}") } else { String::new() };
    let mut track: Option<(u32, u32)> = None;
    let mut out = String::with_capacity(body.len() * 2);
    for line in body.lines() {
        let t = line.trim();
        if t.starts_with('#') {
            let is_map = t.starts_with("#EXT-X-MAP:");
            let mut rest = t;
            while let Some(i) = rest.find("URI=\"") {
                let after = &rest[i + 5..];
                let Some(end) = after.find('"') else { break };
                out.push_str(&rest[..i + 5]);
                let uri = &after[..end];
                if is_map {
                    track = tracks.get(uri).copied();
                }
                if uri.starts_with("data:") {
                    out.push_str(uri);
                } else {
                    out.push_str(&wrap(id, base, uri));
                    out.push_str(&ad);
                }
                rest = &after[end..];
            }
            out.push_str(rest);
        } else if !t.is_empty() {
            out.push_str(&wrap(id, base, t));
            out.push_str(&ad);
            if let (true, Some((tid, scale))) = (ms > 0, track) {
                out.push_str(&format!("&vt={tid}.{scale}"));
            }
        }
        out.push('\n');
    }
    out
}

// ---- "sound earlier": the proxy moves timestamps inside the segments, their size stays the same ----
// The picture goes later instead of the sound earlier, so no time can fall below 0.

/// Largest shift the proxy applies (ms).
pub const SHIFT_MAX_MS: u32 = 2000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Video,
    Audio,
}

/// What a segment address asks for: picture later by `ms`; `track` = (id, timescale) of the picture track (fMP4).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Shift {
    pub ms: u32,
    pub track: Option<(u32, u32)>,
}

fn be32(data: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(data.get(at..at + 4)?.try_into().ok()?))
}

fn be64(data: &[u8], at: usize) -> Option<u64> {
    Some(u64::from_be_bytes(data.get(at..at + 8)?.try_into().ok()?))
}

/// The MP4 boxes in `data[from..to]`: (type, payload start, box end). Stops at a box that does not fit.
fn boxes(data: &[u8], from: usize, to: usize) -> Vec<([u8; 4], usize, usize)> {
    let mut out = Vec::new();
    let to = to.min(data.len());
    let mut p = from;
    while p + 8 <= to {
        let kind = [data[p + 4], data[p + 5], data[p + 6], data[p + 7]];
        let (head, size) = match be32(data, p) {
            Some(0) => (8usize, (to - p) as u64),
            Some(1) => match be64(data, p + 8) {
                Some(n) if p + 16 <= to => (16usize, n),
                _ => break,
            },
            Some(n) => (8usize, u64::from(n)),
            None => break,
        };
        if size < head as u64 || size > (to - p) as u64 {
            break;
        }
        out.push((kind, p + head, p + size as usize));
        p += size as usize;
    }
    out
}

/// (payload start, box end) of the boxes called `name` in `data[from..to]`.
fn child(data: &[u8], from: usize, to: usize, name: &[u8; 4]) -> Vec<(usize, usize)> {
    boxes(data, from, to).into_iter().filter(|b| &b.0 == name).map(|b| (b.1, b.2)).collect()
}

/// fMP4 init file: (track id, timescale) of the first track of `kind`.
pub fn mp4_track(init: &[u8], kind: Kind) -> Option<(u32, u32)> {
    let want: &[u8] = if kind == Kind::Video { b"vide" } else { b"soun" };
    // version 1 has 64-bit creation and modification times in front
    let after_times = |s: usize| s + 4 + if init.get(s) == Some(&1) { 16 } else { 8 };
    for (ms, me) in child(init, 0, init.len(), b"moov") {
        for (ts, te) in child(init, ms, me, b"trak") {
            let id = child(init, ts, te, b"tkhd").first().and_then(|b| be32(init, after_times(b.0)));
            let Some(&(ds, de)) = child(init, ts, te, b"mdia").first() else { continue };
            let scale = child(init, ds, de, b"mdhd").first().and_then(|b| be32(init, after_times(b.0)));
            let handler = child(init, ds, de, b"hdlr").first().and_then(|b| init.get(b.0 + 8..b.0 + 12));
            if let (Some(id), Some(scale), true) = (id, scale, handler == Some(want)) {
                if scale > 0 {
                    return Some((id, scale));
                }
            }
        }
    }
    None
}

/// fMP4 media segment: adds `delta` (in the track's timescale) to the `tfdt` of every fragment of `track`.
/// Returns how many were changed; a time never goes below 0.
pub fn shift_mp4(data: &mut [u8], track: u32, delta: i64) -> usize {
    let mut spots = Vec::new();
    for (ms, me) in child(data, 0, data.len(), b"moof") {
        for (ts, te) in child(data, ms, me, b"traf") {
            let id = child(data, ts, te, b"tfhd").first().and_then(|b| be32(data, b.0 + 4));
            if id == Some(track) {
                spots.extend(child(data, ts, te, b"tfdt").first().map(|b| b.0));
            }
        }
    }
    let moved = |old: u64| (i128::from(old) + i128::from(delta)).max(0);
    let mut n = 0;
    for s in spots {
        if data.get(s) == Some(&1) {
            let Some(old) = be64(data, s + 4) else { continue };
            let Ok(new) = u64::try_from(moved(old)) else { continue };
            data[s + 4..s + 12].copy_from_slice(&new.to_be_bytes());
        } else {
            let Some(old) = be32(data, s + 4) else { continue };
            let Ok(new) = u32::try_from(moved(u64::from(old))) else { continue };
            data[s + 4..s + 8].copy_from_slice(&new.to_be_bytes());
        }
        n += 1;
    }
    n
}

const TS_PACKET: usize = 188;
const TS_WRAP: i64 = 1 << 33;

/// The 33-bit time of a PES header (5 bytes, marker bits in between).
fn pes_time(b: &[u8]) -> i64 {
    (i64::from((b[0] >> 1) & 7) << 30)
        | (i64::from(b[1]) << 22)
        | (i64::from(b[2] >> 1) << 15)
        | (i64::from(b[3]) << 7)
        | i64::from(b[4] >> 1)
}

fn set_pes_time(b: &mut [u8], v: i64) {
    b[0] = (b[0] & 0xf1) | ((((v >> 30) & 7) as u8) << 1);
    b[1] = ((v >> 22) & 0xff) as u8;
    b[2] = ((((v >> 15) & 0x7f) as u8) << 1) | 1;
    b[3] = ((v >> 7) & 0xff) as u8;
    b[4] = (((v & 0x7f) as u8) << 1) | 1;
}

fn pid13(hi: u8, lo: u8) -> u16 {
    (u16::from(hi & 0x1f) << 8) | u16::from(lo)
}

fn len12(hi: u8, lo: u8) -> usize {
    (usize::from(hi & 0x0f) << 8) | usize::from(lo)
}

/// MPEG-TS segment: adds `delta` (90 kHz ticks) to PTS and DTS in the PES headers of every `kind` stream the
/// PAT/PMT of this segment lists, wrapping at 33 bits. Returns how many headers were changed.
pub fn shift_ts(data: &mut [u8], kind: Kind, delta: i64) -> usize {
    if data.len() < 2 * TS_PACKET || data[0] != 0x47 || data[TS_PACKET] != 0x47 {
        return 0;
    }
    let mut pmt_pid: Option<u16> = None;
    let mut pids: Vec<u16> = Vec::new();
    let mut n = 0;
    for p in data.chunks_exact_mut(TS_PACKET) {
        if p[0] != 0x47 {
            continue;
        }
        let pid = pid13(p[1], p[2]);
        let start_unit = p[1] & 0x40 != 0;
        let field = (p[3] >> 4) & 3;
        let start = 4 + if field & 2 != 0 { 1 + usize::from(p[4]) } else { 0 };
        if field & 1 == 0 || !start_unit || start >= TS_PACKET {
            continue;
        }
        if pid == 0 || Some(pid) == pmt_pid {
            // a table: pointer byte, then table id and a 12-bit length that ends with a 4-byte CRC
            let sec = start + 1 + usize::from(p[start]);
            if sec + 12 > TS_PACKET {
                continue;
            }
            let end = (sec + 3 + len12(p[sec + 1], p[sec + 2])).saturating_sub(4).min(TS_PACKET);
            if pid == 0 && p[sec] == 0 {
                let mut at = sec + 8;
                while at + 4 <= end {
                    if p[at] != 0 || p[at + 1] != 0 {
                        pmt_pid = Some(pid13(p[at + 2], p[at + 3]));
                        break;
                    }
                    at += 4;
                }
            } else if pid != 0 && p[sec] == 2 {
                pids.clear();
                let mut at = sec + 12 + len12(p[sec + 10], p[sec + 11]);
                while at + 5 <= end {
                    let is = match p[at] {
                        0x01 | 0x02 | 0x10 | 0x1b | 0x24 | 0x33 => Some(Kind::Video),
                        0x03 | 0x04 | 0x0f | 0x11 | 0x81 | 0x87 => Some(Kind::Audio),
                        _ => None,
                    };
                    if is == Some(kind) {
                        pids.push(pid13(p[at + 1], p[at + 2]));
                    }
                    at += 5 + len12(p[at + 3], p[at + 4]);
                }
            }
            continue;
        }
        if !pids.contains(&pid) || start + 14 > TS_PACKET || p[start..start + 3] != [0u8, 0, 1] {
            continue;
        }
        let flags = p[start + 7];
        if flags & 0x80 == 0 {
            continue;
        }
        let mut spots = vec![start + 9];
        if flags & 0x40 != 0 && start + 19 <= TS_PACKET {
            spots.push(start + 14);
        }
        for s in spots {
            let moved = (pes_time(&p[s..s + 5]) + delta).rem_euclid(TS_WRAP);
            set_pes_time(&mut p[s..s + 5], moved);
        }
        n += 1;
    }
    n
}

/// Moves the picture of one segment (MPEG-TS, or fMP4 when the picture track is known) later by `shift.ms`.
/// Returns how many timestamps were changed: 0 = nothing this can shift (init file, key, sound only, encrypted).
pub fn shift_segment(data: &mut [u8], shift: &Shift) -> usize {
    let ms = i64::from(shift.ms.min(SHIFT_MAX_MS));
    let n = shift_ts(data, Kind::Video, ms * 90);
    if n > 0 {
        return n;
    }
    match shift.track {
        Some((id, scale)) => shift_mp4(data, id, (ms * i64::from(scale) + 500) / 1000),
        None => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bx(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut v = ((payload.len() + 8) as u32).to_be_bytes().to_vec();
        v.extend_from_slice(kind);
        v.extend_from_slice(payload);
        v
    }

    fn cat(parts: &[&[u8]]) -> Vec<u8> {
        parts.concat()
    }

    fn trak(id: u32, scale: u32, handler: &[u8; 4]) -> Vec<u8> {
        let head = |value: u32| cat(&[&[0u8; 12], &value.to_be_bytes(), &[0u8; 8]]);
        let hdlr = cat(&[&[0u8; 8], handler, &[0u8; 13]]);
        let mdia = cat(&[&bx(b"mdhd", &head(scale)), &bx(b"hdlr", &hdlr)]);
        bx(b"trak", &cat(&[&bx(b"tkhd", &head(id)), &bx(b"mdia", &mdia)]))
    }

    fn traf(id: u32, time: u64, wide: bool) -> Vec<u8> {
        let tfhd = cat(&[&[0u8; 4], &id.to_be_bytes()]);
        let tfdt = if wide {
            cat(&[&[1u8, 0, 0, 0], &time.to_be_bytes()])
        } else {
            cat(&[&[0u8; 4], &(time as u32).to_be_bytes()])
        };
        bx(b"traf", &cat(&[&bx(b"tfhd", &tfhd), &bx(b"tfdt", &tfdt), &bx(b"trun", &[0u8; 12])]))
    }

    /// (track id, decode time) of every fragment, read back with the fixed layout the builders above write.
    fn mp4_times(data: &[u8]) -> Vec<(u32, u64)> {
        let mut out = Vec::new();
        for (s, e) in child(data, 0, data.len(), b"moof") {
            for (s, e) in child(data, s, e, b"traf") {
                let t = child(data, s, e, b"tfdt")[0].0;
                let time = if data[t] == 1 { be64(data, t + 4).unwrap() } else { u64::from(be32(data, t + 4).unwrap()) };
                out.push((be32(data, child(data, s, e, b"tfhd")[0].0 + 4).unwrap(), time));
            }
        }
        out
    }

    #[test]
    fn mp4_shift_moves_one_track() {
        let moov = cat(&[&bx(b"mvhd", &[0u8; 100]), &trak(1, 24000, b"vide"), &trak(2, 48000, b"soun")]);
        let init = cat(&[&bx(b"ftyp", b"iso5"), &bx(b"moov", &moov)]);
        assert_eq!(mp4_track(&init, Kind::Video), Some((1, 24000)));
        assert_eq!(mp4_track(&init, Kind::Audio), Some((2, 48000)));

        // two fragments: 64-bit times in the first, 32-bit in the second
        let frag = |v: u64, a: u64, wide: bool| {
            let moof = cat(&[&bx(b"mfhd", &[0u8; 8]), &traf(1, v, wide), &traf(2, a, wide)]);
            cat(&[&bx(b"moof", &moof), &bx(b"mdat", &[7u8; 64])])
        };
        let seg = cat(&[&bx(b"styp", b"msdh"), &frag(240_000, 480_000, true), &frag(384_000, 768_000, false)]);
        let mut out = seg.clone();
        let shift = Shift { ms: 950, track: mp4_track(&init, Kind::Video) };
        assert_eq!(shift_segment(&mut out, &shift), 2);
        assert_eq!(out.len(), seg.len());
        // 950 ms at 24000/s = 22800; the sound track keeps its times
        assert_eq!(mp4_times(&out), vec![(1u32, 262_800u64), (2, 480_000), (1, 406_800), (2, 768_000)]);
        // nothing but the two picture times changed
        let diff = seg.iter().zip(&out).filter(|(a, b)| a != b).count();
        assert!(diff > 0 && diff <= 12, "{diff} bytes differ");

        // the other direction on the sound track, never below 0
        let mut back = seg.clone();
        assert_eq!(shift_mp4(&mut back, 2, -500_000), 2);
        assert_eq!(mp4_times(&back), vec![(1u32, 240_000u64), (2, 0), (1, 384_000), (2, 268_000)]);
        // the init file itself and a segment without a known picture track stay as they are
        let mut same = init.clone();
        assert_eq!(shift_segment(&mut same, &shift), 0);
        assert_eq!(same, init);
        let mut same = seg.clone();
        assert_eq!(shift_segment(&mut same, &Shift { ms: 950, track: None }), 0);
        assert_eq!(same, seg);
    }

    fn ts_packet(pid: u16, payload: &[u8]) -> Vec<u8> {
        let mut p = vec![0x47u8, 0x40 | (pid >> 8) as u8, (pid & 0xff) as u8];
        let stuff = 184 - payload.len();
        if stuff == 0 {
            p.push(0x10);
        } else {
            p.push(0x30);
            p.push((stuff - 1) as u8);
            if stuff > 1 {
                p.push(0);
                p.extend(vec![0xffu8; stuff - 2]);
            }
        }
        p.extend_from_slice(payload);
        assert_eq!(p.len(), 188);
        p
    }

    fn psi(table: u8, body: &[u8]) -> Vec<u8> {
        let len = body.len() + 4;
        cat(&[&[0, table, 0xb0 | (len >> 8) as u8, (len & 0xff) as u8], body, &[0u8; 4]])
    }

    fn pes(stream_id: u8, pts: i64, dts: Option<i64>) -> Vec<u8> {
        let both = dts.is_some();
        let mut v: Vec<u8> = vec![0, 0, 1, stream_id, 0, 0, 0x80, if both { 0xc0 } else { 0x80 }, if both { 10 } else { 5 }];
        let time = |prefix: u8, t: i64| {
            let mut b = [prefix << 4, 0, 0, 0, 0];
            set_pes_time(&mut b, t);
            b
        };
        v.extend(time(if both { 3 } else { 2 }, pts));
        if let Some(d) = dts {
            v.extend(time(1, d));
        }
        v.extend([0xaau8; 40]);
        v
    }

    /// (pid, PTS, DTS) of every PES start, read with the fixed layout the builder above writes.
    fn ts_times(data: &[u8]) -> Vec<(u16, i64, Option<i64>)> {
        let mut out = Vec::new();
        for p in data.chunks(188) {
            let pid = pid13(p[1], p[2]);
            if pid != 0x100 && pid != 0x101 {
                continue;
            }
            let s = 5 + usize::from(p[4]);
            let dts = if p[s + 7] & 0x40 != 0 { Some(pes_time(&p[s + 14..s + 19])) } else { None };
            out.push((pid, pes_time(&p[s + 9..s + 14]), dts));
        }
        out
    }

    #[test]
    fn ts_shift_moves_one_stream_and_wraps() {
        let pat = ts_packet(0, &psi(0, &[0, 1, 0xc1, 0, 0, 0, 1, 0xf0, 0x00]));
        let pmt = ts_packet(
            0x1000,
            &psi(2, &[0, 1, 0xc1, 0, 0, 0xe1, 0x00, 0xf0, 0, 0x1b, 0xe1, 0x00, 0xf0, 0, 0x0f, 0xe1, 0x01, 0xf0, 0]),
        );
        let top: i64 = (1i64 << 33) - 10;
        let seg = cat(&[
            &pat,
            &pmt,
            &ts_packet(0x100, &pes(0xe0, 900_000, Some(896_246))),
            &ts_packet(0x101, &pes(0xc0, 900_000, None)),
            &ts_packet(0x100, &pes(0xe0, top, Some(top - 3754))),
            &ts_packet(0x101, &pes(0xc0, top, None)),
        ]);
        assert_eq!(seg.len(), 6 * 188);
        assert_eq!(ts_times(&seg)[0], (0x100u16, 900_000i64, Some(896_246i64)));

        let mut out = seg.clone();
        // 950 ms = 85500 ticks
        assert_eq!(shift_segment(&mut out, &Shift { ms: 950, track: None }), 2);
        assert_eq!(out.len(), seg.len());
        assert_eq!(
            ts_times(&out),
            vec![
                (0x100u16, 985_500i64, Some(981_746i64)),
                (0x101, 900_000, None),
                // past 2^33 the time starts again at 0; the DTS wraps too
                (0x100, 85_490, Some(81_736)),
                (0x101, top, None),
            ]
        );
        // tables, sound packets and every byte outside the ten time bytes are the same
        assert_eq!(out[..2 * 188], seg[..2 * 188]);
        assert_eq!(out[3 * 188..4 * 188], seg[3 * 188..4 * 188]);
        assert_eq!(out[5 * 188..], seg[5 * 188..]);
        let pes_at = 2 * 188 + 188 - 59;
        assert_eq!(out[2 * 188..pes_at + 9], seg[2 * 188..pes_at + 9]);
        assert_eq!(out[pes_at + 19..3 * 188], seg[pes_at + 19..3 * 188]);
        assert_ne!(out[pes_at + 9..pes_at + 19], seg[pes_at + 9..pes_at + 19]);

        // the sound stream backwards wraps below 0
        let mut back = seg.clone();
        assert_eq!(shift_ts(&mut back, Kind::Audio, -900_090), 2);
        assert_eq!(ts_times(&back)[1], (0x101u16, (1i64 << 33) - 90, None));
        assert_eq!(ts_times(&back)[0], ts_times(&seg)[0]);
        // not a transport stream
        let mut junk = vec![0x11u8; 600];
        assert_eq!(shift_ts(&mut junk, Kind::Video, 90), 0);
    }

    #[test]
    fn rewrite_passes_the_shift_on() {
        let base = Url::parse("https://cdn.example/v/index.m3u8").unwrap();
        let body = "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:4,\nseg1.m4s\n";
        let tracks = HashMap::from([("init.mp4".to_string(), (1u32, 24000u32))]);
        let out = rewrite_shift("ab12", &base, body, 950, &tracks);
        let lines: Vec<&str> = out.lines().collect();
        assert!(lines[1].ends_with("&ad=-950\""), "{}", lines[1]);
        assert!(lines[3].ends_with("&ad=-950&vt=1.24000"), "{}", lines[3]);
        assert_eq!(rewrite_shift("ab12", &base, body, 0, &tracks), rewrite("ab12", &base, body));
        assert!(!rewrite("ab12", &base, body).contains("ad="));
    }

    const MASTER: &str = "#EXTM3U\n\
        #EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"English, 5.1\",LANGUAGE=\"eng\",URI=\"a/en.m3u8\"\n\
        #EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=\"s\",NAME=\"Deutsch\",LANGUAGE=\"ger\",URI=\"s/de.m3u8\"\n\
        #EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS=\"avc1.4d401e,mp4a.40.2\"\n360.m3u8\n\
        #EXT-X-STREAM-INF:BANDWIDTH=6800000,RESOLUTION=1920x1080\n/hd/1080.m3u8?t=1&x=2\n\
        #EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\n1080b.m3u8\n";

    #[test]
    fn master_sorted_best_first() {
        let m = parse_master(MASTER).unwrap();
        let v: Vec<_> = m.variants.iter().map(|v| (v.info.height, v.info.bandwidth, v.uri.as_str())).collect();
        assert_eq!(
            v,
            [
                (Some(1080), Some(6_800_000), "/hd/1080.m3u8?t=1&x=2"),
                (Some(1080), Some(5_000_000), "1080b.m3u8"),
                (Some(360), Some(800_000), "360.m3u8")
            ]
        );
        assert_eq!(m.variants[2].info.codecs.as_deref(), Some("avc1.4d401e,mp4a.40.2"));
        assert_eq!(m.audio_uri(&m.variants[0], "any"), None); // no AUDIO group on that variant
        assert_eq!(m.audio, [Track { lang: Some("eng".into()), name: Some("English, 5.1".into()) }]);
        assert_eq!(m.subtitles[0].lang.as_deref(), Some("ger"));
        assert!(parse_master("#EXTM3U\n#EXTINF:4,\na.ts\n").is_none());
    }

    #[test]
    fn separate_audio_by_language() {
        let m = parse_master(
            "#EXTM3U\n\
             #EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"Italiano\",LANGUAGE=\"ita\",DEFAULT=YES,URI=\"it.m3u8\"\n\
             #EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"English\",LANGUAGE=\"eng\",URI=\"en.m3u8\"\n\
             #EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720,AUDIO=\"a\"\nv.m3u8\n",
        )
        .unwrap();
        let v = &m.variants[0];
        assert_eq!(m.audio_uri(v, "en"), Some("en.m3u8"));
        assert_eq!(m.audio_uri(v, "de"), Some("it.m3u8")); // not offered: the default
        assert_eq!(m.audio_uri(v, "any"), Some("it.m3u8"));
    }

    #[test]
    fn media_segments_keys_ranges() {
        let body = "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\",BYTERANGE=\"700@0\"\n\
            #EXT-X-KEY:METHOD=AES-128,URI=\"k.key\"\n\
            #EXTINF:4.0,\n#EXT-X-BYTERANGE:1000@700\nmain.mp4\n\
            #EXTINF:6.5,\n#EXT-X-BYTERANGE:500\nmain.mp4\n#EXT-X-ENDLIST\n";
        let s = parse_media(body);
        assert_eq!(s.len(), 2);
        assert_eq!((s[0].start, s[0].duration, s[0].range), (0.0, 4.0, Some((700, 1000))));
        assert_eq!((s[1].start, s[1].duration, s[1].range), (4.0, 6.5, Some((1700, 500))));
        assert_eq!(s[1].key.as_deref(), Some("k.key"));
        assert_eq!(s[0].map, Some(("init.mp4".to_string(), Some((0, 700)))));
    }

    #[test]
    fn rewrite_all_uris() {
        let base = Url::parse("https://cdn.example/x/y/master.m3u8?tok=1").unwrap();
        // Every rewritten address carries the signature of (stream, target).
        let local = |target: &str| {
            let enc: String = url::form_urlencoded::byte_serialize(target.as_bytes()).collect();
            format!("/api/stream/ab12/r?u={enc}&s={}", crate::guard::sign_stream("ab12", target))
        };
        let out = rewrite("ab12", &base, MASTER);
        assert!(out.contains(&format!("URI=\"{}\"", local("https://cdn.example/x/y/a/en.m3u8"))));
        assert!(out.contains("r?u=https%3A%2F%2Fcdn.example%2Fx%2Fy%2Fa%2Fen.m3u8&s="));
        assert!(out.contains(&format!("
{}
", local("https://cdn.example/hd/1080.m3u8?t=1&x=2"))));
        assert!(out.contains("NAME=\"English, 5.1\",LANGUAGE=\"eng\""));
        let key = rewrite("ab12", &base, "#EXT-X-KEY:METHOD=AES-128,URI=\"https://k.example/k\",IV=0x1
seg.ts");
        assert_eq!(
            key,
            format!("#EXT-X-KEY:METHOD=AES-128,URI=\"{}\",IV=0x1
{}
", local("https://k.example/k"), local("https://cdn.example/x/y/seg.ts"))
        );
    }
}

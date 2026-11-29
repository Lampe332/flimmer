//! Audio fingerprint for intro detection (PC only, nothing leaves the machine).
//! ffmpeg decodes the first minutes of an episode to mono 11025 Hz; 4096-sample frames (hop 1365,
//! ~0.124 s) give 33 log-spaced band energies between 300 and 3400 Hz, and every frame becomes one
//! 32-bit word. Bit i says whether the band step `ln E[i] - ln E[i+1]` lies above its own running
//! average (±6 frames, ~0.75 s). Log energies make it level-proof, the long frames and the average make
//! it robust to the codec (AAC/Opus) and to the sub-frame offset between two files.
//! Comparing two prints is [`crate::detect`].

use std::{path::Path, process::Stdio, time::Duration};

use rustfft::{FftPlanner, num_complex::Complex};
use tokio::process::Command;

pub const RATE: u32 = 11025;
pub const FRAME: usize = 4096;
pub const HOP: usize = 1365;
const BANDS: usize = 33;
const LOW_HZ: f32 = 300.0;
const HIGH_HZ: f32 = 3400.0;
/// Half width of the running average in frames (~0.75 s): short enough that intro edges stay sharp.
const AVG: usize = 6;
/// Frames below -55 dBFS RMS carry no usable bits (digital silence would match everywhere).
const QUIET_RMS: f32 = 0.0018;
/// Bumped when the algorithm changes; stored prints of another version are ignored.
pub const VERSION: u32 = 1;
/// How much of an episode is fingerprinted by default (intros sit in the first minutes).
pub const DEFAULT_SECONDS: f64 = 600.0;
/// Decoding 10 min takes a few seconds; a stuck source must not hold a task forever.
const DECODE_TIMEOUT: Duration = Duration::from_secs(180);

#[derive(Debug, Clone, PartialEq)]
pub struct Fingerprint {
    pub points: Vec<u32>,
    /// Frames too quiet to compare; they never count as a match.
    pub quiet: Vec<bool>,
}

impl Fingerprint {
    /// Seconds between two frames.
    pub fn hop() -> f64 {
        HOP as f64 / RATE as f64
    }

    /// Time of a frame's centre.
    pub fn time(frame: usize) -> f64 {
        (frame * HOP + FRAME / 2) as f64 / RATE as f64
    }

    pub fn len(&self) -> usize {
        self.points.len()
    }

    pub fn is_empty(&self) -> bool {
        self.points.is_empty()
    }

    /// Fingerprint of mono samples at [`RATE`] (range -1..1).
    pub fn from_samples(samples: &[f32]) -> Self {
        if samples.len() < FRAME {
            return Self { points: Vec::new(), quiet: Vec::new() };
        }
        let frames = (samples.len() - FRAME) / HOP + 1;
        let fft = FftPlanner::<f32>::new().plan_fft_forward(FRAME);
        let window: Vec<f32> = (0..FRAME)
            .map(|n| 0.5 - 0.5 * (2.0 * std::f32::consts::PI * n as f32 / FRAME as f32).cos())
            .collect();
        let bin_hz = RATE as f32 / FRAME as f32;
        let edges: Vec<usize> = (0..=BANDS)
            .map(|b| (LOW_HZ * (HIGH_HZ / LOW_HZ).powf(b as f32 / BANDS as f32) / bin_hz).round() as usize)
            .collect();
        let mut buf = vec![Complex::new(0f32, 0f32); FRAME];
        let mut scratch = vec![Complex::new(0f32, 0f32); fft.get_inplace_scratch_len()];
        let mut steps = vec![[0f32; 32]; frames];
        let mut quiet = vec![false; frames];
        for f in 0..frames {
            let s = &samples[f * HOP..f * HOP + FRAME];
            let rms = (s.iter().map(|x| x * x).sum::<f32>() / FRAME as f32).sqrt();
            quiet[f] = rms < QUIET_RMS;
            for (c, (x, w)) in buf.iter_mut().zip(s.iter().zip(&window)) {
                *c = Complex::new(x * w, 0.0);
            }
            fft.process_with_scratch(&mut buf, &mut scratch);
            let mut level = [0f32; BANDS];
            for (b, l) in level.iter_mut().enumerate() {
                let hi = edges[b + 1].max(edges[b] + 1);
                let e: f32 = buf[edges[b]..hi].iter().map(|c| c.norm_sqr()).sum();
                *l = (e + 1e-9).ln();
            }
            for i in 0..32 {
                steps[f][i] = level[i] - level[i + 1];
            }
        }
        let mut prefix = vec![[0f64; 32]; frames + 1];
        for f in 0..frames {
            for i in 0..32 {
                prefix[f + 1][i] = prefix[f][i] + steps[f][i] as f64;
            }
        }
        let points = (0..frames)
            .map(|f| {
                let (lo, hi) = (f.saturating_sub(AVG), (f + AVG + 1).min(frames));
                let n = (hi - lo) as f64;
                (0..32).fold(0u32, |w, i| {
                    let mean = (prefix[hi][i] - prefix[lo][i]) / n;
                    if steps[f][i] as f64 > mean { w | 1 << i } else { w }
                })
            })
            .collect();
        Self { points, quiet }
    }

    /// Storage form: version, frame count, words (LE), quiet flags packed 8 per byte.
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(8 + self.len() * 4 + self.len() / 8 + 1);
        out.extend_from_slice(&VERSION.to_le_bytes());
        out.extend_from_slice(&(self.len() as u32).to_le_bytes());
        for p in &self.points {
            out.extend_from_slice(&p.to_le_bytes());
        }
        for chunk in self.quiet.chunks(8) {
            out.push(chunk.iter().enumerate().fold(0u8, |b, (i, &q)| if q { b | 1 << i } else { b }));
        }
        out
    }

    /// `None` for damaged data or a print of another [`VERSION`].
    pub fn from_bytes(data: &[u8]) -> Option<Self> {
        let word = |at: usize| data.get(at..at + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]));
        if word(0)? != VERSION {
            return None;
        }
        let n = word(4)? as usize;
        if data.len() != 8 + n * 4 + n.div_ceil(8) {
            return None;
        }
        let points = (0..n).map(|i| word(8 + i * 4)).collect::<Option<Vec<_>>>()?;
        let flags = &data[8 + n * 4..];
        let quiet = (0..n).map(|i| flags[i / 8] & (1 << (i % 8)) != 0).collect();
        Some(Self { points, quiet })
    }
}

/// Decodes up to `seconds` of `input` (file path or Flimmer's own loopback URL) to mono [`RATE`] samples.
/// `audio` picks the n-th audio track (default: ffmpeg's choice).
pub async fn decode(ffmpeg: &Path, input: &str, audio: Option<usize>, seconds: f64) -> Result<Vec<f32>, String> {
    let mut cmd = Command::new(ffmpeg);
    // One thread and (below) idle priority: learning runs next to playback and must not take its CPU.
    cmd.args(["-nostdin", "-v", "error", "-threads", "1", "-t", &format!("{seconds:.3}"), "-i", input, "-vn", "-sn", "-dn"]);
    if let Some(n) = audio {
        cmd.args(["-map".to_string(), format!("0:a:{n}")]);
    }
    cmd.args(["-ac", "1", "-ar", &RATE.to_string(), "-f", "s16le", "-"]);
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    // No console window flashing up under the desktop app (CREATE_NO_WINDOW), IDLE_PRIORITY_CLASS.
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000 | 0x0000_0040);
    let out = tokio::time::timeout(DECODE_TIMEOUT, cmd.output())
        .await
        .map_err(|_| "ffmpeg took too long".to_string())?
        .map_err(|e| format!("ffmpeg did not start: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!("ffmpeg failed: {}", err.lines().last().unwrap_or("no output")));
    }
    Ok(out.stdout.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect())
}

/// Small grey pictures for credits detection ([`crate::detect`]): `fps` per second of `input` from `from`
/// on (s), each [`PIC_W`]×[`PIC_H`] bytes. Non-reference frames are skipped while decoding (the picture
/// is only looked at small), with the same one thread and idle priority as [`decode`].
pub async fn pictures(ffmpeg: &Path, input: &str, from: f64, fps: u32) -> Result<Vec<u8>, String> {
    let mut cmd = Command::new(ffmpeg);
    cmd.args(["-nostdin", "-v", "error", "-threads", "1", "-skip_frame:v", "noref", "-skip_loop_filter:v", "all"]);
    if from > 0.0 {
        cmd.args(["-ss", &format!("{from:.3}")]);
    }
    let vf = format!("fps={fps},scale={PIC_W}:{PIC_H}:flags=area,format=gray");
    cmd.args(["-i", input, "-map", "0:v:0", "-an", "-sn", "-dn", "-vf", &vf, "-f", "rawvideo", "-"]);
    run(cmd, PICTURES_TIMEOUT).await
}

/// Decoding up to 15 min of picture (a full HD file decodes at a few times real time on one thread).
const PICTURES_TIMEOUT: Duration = Duration::from_secs(900);

pub const PIC_W: usize = 320;
pub const PIC_H: usize = 180;

/// The length of `input` (s) as ffmpeg reads it from the container.
pub async fn duration(ffmpeg: &Path, input: &str) -> Option<f64> {
    let mut cmd = Command::new(ffmpeg);
    cmd.args(["-nostdin", "-hide_banner", "-i", input]);
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000 | 0x0000_0040);
    let out = tokio::time::timeout(Duration::from_secs(60), cmd.output()).await.ok()?.ok()?;
    let err = String::from_utf8_lossy(&out.stderr);
    let d = err.split("Duration: ").nth(1)?.split(',').next()?;
    let mut secs = 0.0;
    for p in d.trim().split(':') {
        secs = secs * 60.0 + p.parse::<f64>().ok()?;
    }
    (secs > 0.0).then_some(secs)
}

async fn run(mut cmd: Command, limit: Duration) -> Result<Vec<u8>, String> {
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000 | 0x0000_0040);
    let out = tokio::time::timeout(limit, cmd.output())
        .await
        .map_err(|_| "ffmpeg took too long".to_string())?
        .map_err(|e| format!("ffmpeg did not start: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!("ffmpeg failed: {}", err.lines().last().unwrap_or("no output")));
    }
    Ok(out.stdout)
}

/// Decode plus fingerprint; the FFT work runs off the async threads.
pub async fn fingerprint(ffmpeg: &Path, input: &str, audio: Option<usize>, seconds: f64) -> Result<Fingerprint, String> {
    let samples = decode(ffmpeg, input, audio, seconds).await?;
    tokio::task::spawn_blocking(move || Fingerprint::from_samples(&samples)).await.map_err(|e| e.to_string())
}

/// The bundled ffmpeg (`tools/ffmpeg`), as playback uses it.
pub fn bundled_ffmpeg() -> Option<std::path::PathBuf> {
    let dir = crate::paths::tools().join("ffmpeg");
    let name = if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" };
    [dir.join("bin").join(name), dir.join(name)].into_iter().find(|p| p.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn noise(seed: u64, n: usize) -> Vec<f32> {
        let mut x = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (0..n)
            .map(|_| {
                x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                ((x >> 33) as f32 / (1u64 << 31) as f32 - 0.5) * 0.5
            })
            .collect()
    }

    #[test]
    fn bytes_round_trip_and_reject_other_versions() {
        let fp = Fingerprint::from_samples(&noise(7, RATE as usize * 20));
        assert_eq!(fp.len(), (RATE as usize * 20 - FRAME) / HOP + 1);
        let bytes = fp.to_bytes();
        assert_eq!(Fingerprint::from_bytes(&bytes), Some(fp));
        let mut other = bytes.clone();
        other[0] ^= 0xff;
        assert_eq!(Fingerprint::from_bytes(&other), None);
        assert_eq!(Fingerprint::from_bytes(&bytes[..bytes.len() - 1]), None);
    }

    #[test]
    fn silence_is_quiet_and_level_does_not_change_bits() {
        let fp = Fingerprint::from_samples(&vec![0.0; RATE as usize * 5]);
        assert!(fp.quiet.iter().all(|&q| q));
        let loud = noise(3, RATE as usize * 10);
        let soft: Vec<f32> = loud.iter().map(|x| x * 0.5).collect();
        let (a, b) = (Fingerprint::from_samples(&loud), Fingerprint::from_samples(&soft));
        let differing: u32 = a.points.iter().zip(&b.points).map(|(x, y)| (x ^ y).count_ones()).sum();
        assert!(differing as usize <= a.len(), "{differing} bits differ over {} frames", a.len());
    }
}

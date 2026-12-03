//! Well-known titles from TMDB's free daily id export, kept small on disk and in memory. Search uses them to fix
//! typos ("interstelar"). The list refreshes in the background at most once a week; without it search still works.

use std::{
    cmp::Reverse,
    collections::{BinaryHeap, HashMap},
    io::{BufRead, BufReader, BufWriter, Write},
    path::{Path, PathBuf},
    sync::{Arc, RwLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::Deserialize;

use crate::model::MediaType;

const FILE: &str = "known_titles.tsv";
const EXPORTS: &str = "https://files.tmdb.org/p/exports";
const MAX_AGE: Duration = Duration::from_secs(7 * 24 * 3600);
/// The most popular works kept per kind (about 1.2 M movies and 240 k shows in the export).
const KEEP_MOVIES: usize = 50_000;
const KEEP_TV: usize = 20_000;

pub struct Entry {
    pub kind: MediaType,
    pub id: u32,
    pub popularity: f32,
    pub title: Box<str>,
    norm: Box<str>,
}

impl Entry {
    fn new(kind: MediaType, id: u32, popularity: f32, title: &str) -> Self {
        let title: Box<str> = title.replace(['\t', '\n', '\r'], " ").trim().into();
        let norm = normalize(&title).into();
        Self { kind, id, popularity, title, norm }
    }
}

#[derive(Default)]
pub struct Known(RwLock<Arc<Vec<Entry>>>);

impl Known {
    fn set(&self, list: Vec<Entry>) {
        *self.0.write().expect("known lock") = Arc::new(list);
    }

    fn list(&self) -> Arc<Vec<Entry>> {
        self.0.read().expect("known lock").clone()
    }

    /// How rare each query word is among the well-known titles: 1 / (titles holding it + 1). Empty without a list.
    pub fn word_weights(&self, queries: &[String]) -> HashMap<String, f64> {
        word_weights_in(&self.list(), queries)
    }

    /// A list read from a stored `known_titles.tsv` (offline measuring with a frozen list).
    pub(crate) fn from_file(path: &Path) -> std::io::Result<Self> {
        let k = Self::default();
        k.set(load(path)?);
        Ok(k)
    }

    /// The well-known title closest to `query` by spelling, when the query is not itself one.
    pub fn closest(&self, query: &str) -> Option<String> {
        closest_in(&self.list(), query)
    }
}

/// Lowercase, common Latin accents folded, everything but letters and digits turned into single spaces.
pub fn normalize(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut space = true;
    for c in s.chars().flat_map(char::to_lowercase) {
        let folded: &str = match c {
            'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' => "a",
            'è' | 'é' | 'ê' | 'ë' | 'ē' => "e",
            'ì' | 'í' | 'î' | 'ï' => "i",
            'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' => "o",
            'ù' | 'ú' | 'û' | 'ü' | 'ū' => "u",
            'ñ' => "n",
            'ç' => "c",
            'ß' => "ss",
            '&' => "and",
            _ if c.is_alphanumeric() => {
                out.push(c);
                space = false;
                continue;
            }
            '\'' | '’' => continue,
            _ => {
                if !space {
                    out.push(' ');
                    space = true;
                }
                continue;
            }
        };
        if folded == "and" && !space {
            out.push(' ');
        }
        out.push_str(folded);
        space = false;
    }
    while out.ends_with(' ') {
        out.pop();
    }
    out
}

/// Optimal-string-alignment distance (Damerau-Levenshtein with adjacent swaps), `None` once it exceeds `max`.
pub(crate) fn distance(a: &[char], b: &[char], max: usize) -> Option<usize> {
    if a.len().abs_diff(b.len()) > max {
        return None;
    }
    let w = b.len() + 1;
    let mut prev2 = vec![0usize; w];
    let mut prev: Vec<usize> = (0..w).collect();
    let mut cur = vec![0usize; w];
    for i in 1..=a.len() {
        cur[0] = i;
        let mut row_min = i;
        for j in 1..=b.len() {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            let mut d = (prev[j] + 1).min(cur[j - 1] + 1).min(prev[j - 1] + cost);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                d = d.min(prev2[j - 2] + 1);
            }
            cur[j] = d;
            row_min = row_min.min(d);
        }
        if row_min > max {
            return None;
        }
        std::mem::swap(&mut prev2, &mut prev);
        std::mem::swap(&mut prev, &mut cur);
    }
    Some(prev[b.len()]).filter(|d| *d <= max)
}

fn word_weights_in(list: &[Entry], queries: &[String]) -> HashMap<String, f64> {
    if list.is_empty() {
        return HashMap::new();
    }
    let mut df: HashMap<&str, u32> = queries.iter().flat_map(|q| q.split(' ')).filter(|w| !w.is_empty()).map(|w| (w, 0)).collect();
    for e in list {
        for t in e.norm.split(' ') {
            if let Some(n) = df.get_mut(t) {
                *n += 1;
            }
        }
    }
    df.into_iter().map(|(w, n)| (w.to_owned(), 1.0 / f64::from(n + 1))).collect()
}

/// Leading articles a typed title may leave out (normalized, with the space after them).
const ARTICLES: [&str; 8] = ["the ", "a ", "an ", "der ", "die ", "das ", "le ", "la "];

fn closest_in(list: &[Entry], query: &str) -> Option<String> {
    let norm = normalize(query);
    let q: Vec<char> = norm.chars().collect();
    if q.len() < 4 {
        return None;
    }
    let words = norm.split(' ').count();
    let max = (q.len() / 4).clamp(1, 3);
    // (edits, a title's leading words only, popularity, what to ask for)
    let mut best: Option<(usize, bool, f32, String)> = None;
    let mut buf = Vec::new();
    for e in list {
        // a leading article may be left out ("matrx" for "The Matrix")
        let bare = ARTICLES.iter().find_map(|a| e.norm.strip_prefix(a));
        for form in std::iter::once(&*e.norm).chain(bare) {
            // the title's first words alone: the export holds original titles with extras ("NARUTO -ナルト-")
            let lead = form.match_indices(' ').nth(words - 1).map(|(i, _)| &form[..i]);
            for (piece, part) in std::iter::once((form, false)).chain(lead.map(|l| (l, true))) {
                let n = piece.chars().count();
                if n.abs_diff(q.len()) > max || n < 3 {
                    continue;
                }
                buf.clear();
                buf.extend(piece.chars());
                let Some(d) = distance(&q, &buf, max) else { continue };
                if d == 0 {
                    // the query is a title; a title's first words exactly say nothing about a typo
                    if part {
                        continue;
                    }
                    return None;
                }
                if best.as_ref().is_none_or(|(bd, bp, pop, _)| (d, part) < (*bd, *bp) || ((d, part) == (*bd, *bp) && e.popularity > *pop)) {
                    best = Some((d, part, e.popularity, if part { piece.to_owned() } else { e.title.to_string() }));
                }
            }
        }
    }
    best.map(|(_, _, _, t)| t)
}

#[derive(Deserialize)]
struct ExportLine {
    id: u64,
    #[serde(default)]
    adult: bool,
    original_title: Option<String>,
    original_name: Option<String>,
    #[serde(default)]
    popularity: f64,
}

/// Keeps the `keep` most popular lines of one export file (one JSON object per line).
fn parse_export(reader: impl BufRead, kind: MediaType, keep: usize) -> Vec<Entry> {
    let mut heap: BinaryHeap<Reverse<(u32, u32, String)>> = BinaryHeap::with_capacity(keep + 1);
    for line in reader.lines().map_while(Result::ok) {
        let Ok(l) = serde_json::from_str::<ExportLine>(&line) else { continue };
        let Some(title) = l.original_title.or(l.original_name).filter(|t| !t.trim().is_empty()) else { continue };
        let Ok(id) = u32::try_from(l.id) else { continue };
        if l.adult || !l.popularity.is_finite() || l.popularity <= 0.0 {
            continue;
        }
        let pop = (l.popularity as f32).to_bits();
        if heap.len() >= keep && heap.peek().is_some_and(|Reverse((p, _, _))| *p >= pop) {
            continue;
        }
        heap.push(Reverse((pop, id, title)));
        if heap.len() > keep {
            heap.pop();
        }
    }
    heap.into_iter().map(|Reverse((p, id, t))| Entry::new(kind, id, f32::from_bits(p), &t)).collect()
}

fn load(path: &Path) -> std::io::Result<Vec<Entry>> {
    let f = std::fs::File::open(path)?;
    let mut out = Vec::new();
    for line in BufReader::new(f).lines() {
        let line = line?;
        let mut parts = line.splitn(4, '\t');
        let (Some(k), Some(id), Some(pop), Some(title)) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        let kind = if k == "m" { MediaType::Movie } else { MediaType::Tv };
        if let (Ok(id), Ok(pop)) = (id.parse(), pop.parse()) {
            out.push(Entry::new(kind, id, pop, title));
        }
    }
    out.shrink_to_fit();
    Ok(out)
}

fn save(path: &Path, list: &[Entry]) -> std::io::Result<()> {
    let tmp = path.with_extension("tsv.part");
    let mut w = BufWriter::new(std::fs::File::create(&tmp)?);
    for e in list {
        let k = if e.kind == MediaType::Movie { "m" } else { "t" };
        writeln!(w, "{k}\t{}\t{:.3}\t{}", e.id, e.popularity, e.title)?;
    }
    w.into_inner().map_err(|e| e.into_error())?.sync_all()?;
    std::fs::rename(tmp, path)
}

/// `MM_DD_YYYY` of a day counted from 1970-01-01 (proleptic Gregorian, UTC).
fn export_date(days: i64) -> String {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{m:02}_{d:02}_{y}")
}

/// Streams one export to `dest` (never held in memory); tries today's file, then the two days before.
async fn download(http: &reqwest::Client, name: &str, dest: &Path) -> Result<(), String> {
    let today = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|e| e.to_string())?.as_secs() as i64 / 86_400;
    let mut last = String::new();
    for back in 0..3 {
        let url = format!("{EXPORTS}/{name}_{}.json.gz", export_date(today - back));
        let mut resp = match http.get(&url).send().await {
            Ok(r) if r.status().is_success() => r,
            Ok(r) => {
                last = format!("{url}: status {}", r.status().as_u16());
                continue;
            }
            Err(e) => {
                last = format!("{url}: {e}");
                continue;
            }
        };
        let mut file = tokio::fs::File::create(dest).await.map_err(|e| e.to_string())?;
        while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
            tokio::io::AsyncWriteExt::write_all(&mut file, &chunk).await.map_err(|e| e.to_string())?;
        }
        return Ok(());
    }
    Err(last)
}

async fn refresh(dir: &Path) -> Result<Vec<Entry>, String> {
    let http = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(900))
        .build()
        .map_err(|e| e.to_string())?;
    let movies = dir.join("known_movies.json.gz.part");
    let shows = dir.join("known_tv.json.gz.part");
    let res = async {
        download(&http, "movie_ids", &movies).await?;
        download(&http, "tv_series_ids", &shows).await?;
        let (m, t, out) = (movies.clone(), shows.clone(), dir.join(FILE));
        tokio::task::spawn_blocking(move || -> Result<Vec<Entry>, String> {
            let read = |p: &Path, kind, keep| -> Result<Vec<Entry>, String> {
                let f = std::fs::File::open(p).map_err(|e| e.to_string())?;
                Ok(parse_export(BufReader::new(flate2::read::GzDecoder::new(BufReader::new(f))), kind, keep))
            };
            let mut list = read(&m, MediaType::Movie, KEEP_MOVIES)?;
            list.extend(read(&t, MediaType::Tv, KEEP_TV)?);
            if list.len() < 1000 {
                return Err(format!("export too small ({} titles)", list.len()));
            }
            list.shrink_to_fit();
            save(&out, &list).map_err(|e| e.to_string())?;
            Ok(list)
        })
        .await
        .map_err(|e| e.to_string())?
    }
    .await;
    let _ = tokio::fs::remove_file(&movies).await;
    let _ = tokio::fs::remove_file(&shows).await;
    res
}

fn age(path: &Path) -> Option<Duration> {
    let modified = std::fs::metadata(path).and_then(|m| m.modified()).ok()?;
    Some(SystemTime::now().duration_since(modified).unwrap_or_default())
}

/// Loads the stored list, then keeps it fresh: a download only when the file is a week old (or missing).
pub fn spawn(known: Arc<Known>, dir: PathBuf) {
    tokio::spawn(async move {
        let path = dir.join(FILE);
        let p = path.clone();
        if let Ok(Ok(list)) = tokio::task::spawn_blocking(move || load(&p)).await {
            known.set(list);
        }
        loop {
            if age(&path).is_none_or(|a| a >= MAX_AGE) {
                match refresh(&dir).await {
                    Ok(list) => known.set(list),
                    Err(e) => eprintln!("known titles: refresh failed: {e}"),
                }
            }
            tokio::time::sleep(Duration::from_secs(24 * 3600)).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXPORT: &str = r#"{"adult":false,"id":157336,"original_title":"Interstellar","popularity":57.1395,"video":false}
{"adult":false,"id":254,"original_title":"King Kong","popularity":11.4394,"video":false}
{"adult":false,"id":244,"original_title":"King Kong","popularity":4.2,"video":false}
{"adult":false,"id":19995,"original_title":"Avatar","popularity":31.1506,"video":false}
{"adult":false,"id":293167,"original_title":"Kong: Skull Island","popularity":15.3015,"video":false}
{"adult":true,"id":999,"original_title":"Interstellr","popularity":90.0,"video":false}
{"adult":false,"id":5,"original_title":"Obscure Thing","popularity":0.01,"video":false}
not json
{"adult":false,"id":45745,"original_title":"Sintel","popularity":2.2207,"video":false}"#;

    fn list() -> Vec<Entry> {
        let mut l = parse_export(EXPORT.as_bytes(), MediaType::Movie, 6);
        l.extend(parse_export(r#"{"id":1396,"original_name":"Breaking Bad","popularity":147.9562}"#.as_bytes(), MediaType::Tv, 5));
        l.extend(parse_export(r#"{"id":603,"original_title":"The Matrix","popularity":20.5}"#.as_bytes(), MediaType::Movie, 5));
        l.extend(parse_export(r#"{"id":46260,"original_name":"NARUTO -ナルト-","popularity":90.0}"#.as_bytes(), MediaType::Tv, 5));
        l.extend(parse_export(r#"{"id":268,"original_title":"Batman","popularity":10.0}
{"id":272,"original_title":"Batman Begins","popularity":30.0}"#.as_bytes(), MediaType::Movie, 5));
        l
    }

    #[test]
    fn export_keeps_most_popular_and_drops_adult() {
        let l = parse_export(EXPORT.as_bytes(), MediaType::Movie, 6);
        let mut ids: Vec<u32> = l.iter().map(|e| e.id).collect();
        ids.sort_unstable();
        assert_eq!(ids, vec![244, 254, 19995, 45745, 157336, 293167]);
        let l = parse_export(EXPORT.as_bytes(), MediaType::Movie, 2);
        let mut ids: Vec<u32> = l.iter().map(|e| e.id).collect();
        ids.sort_unstable();
        assert_eq!(ids, vec![19995, 157336]);
    }

    #[test]
    fn typos_find_the_known_title() {
        let l = list();
        assert_eq!(closest_in(&l, "interstelar").as_deref(), Some("Interstellar"));
        assert_eq!(closest_in(&l, "kign kong").as_deref(), Some("King Kong"));
        assert_eq!(closest_in(&l, "brakng bad").as_deref(), Some("Breaking Bad"));
        assert_eq!(closest_in(&l, "matrx").as_deref(), Some("The Matrix"));
        assert_eq!(closest_in(&l, "Kong Skul Island").as_deref(), Some("Kong: Skull Island"));
        // Known titles and nonsense are left alone.
        assert_eq!(closest_in(&l, "avatar"), None);
        // the export's original titles carry extras: their first words count too, whole titles first
        assert_eq!(closest_in(&l, "naurto").as_deref(), Some("naruto"));
        assert_eq!(closest_in(&l, "batmann").as_deref(), Some("Batman"));
        assert_eq!(closest_in(&l, "Sintel"), None);
        assert_eq!(closest_in(&l, "qwertzuiop"), None);
        assert_eq!(closest_in(&l, "abc"), None);
        assert_eq!(closest_in(&[], "interstelar"), None);
    }

    #[test]
    fn rare_words_weigh_more() {
        let w = word_weights_in(&list(), &["king kong".into()]);
        assert_eq!(w["king"], 1.0 / 3.0);
        assert_eq!(w["kong"], 1.0 / 4.0);
        assert!(word_weights_in(&[], &["king".into()]).is_empty());
    }

    #[test]
    fn normalize_and_distance() {
        assert_eq!(normalize("  Kong: Skull Island! "), "kong skull island");
        assert_eq!(normalize("Amélie & Ödön's"), "amelie and odons");
        let c = |s: &str| s.chars().collect::<Vec<_>>();
        assert_eq!(distance(&c("kign"), &c("king"), 2), Some(1));
        assert_eq!(distance(&c("brakng bad"), &c("breaking bad"), 2), Some(2));
        assert_eq!(distance(&c("abcdef"), &c("uvwxyz"), 2), None);
    }

    #[test]
    fn stored_list_round_trips() {
        let dir = std::env::temp_dir().join(format!("flimmer-known-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(FILE);
        save(&path, &list()).unwrap();
        let back = load(&path).unwrap();
        assert_eq!(back.len(), list().len());
        assert!(back.iter().any(|e| e.id == 1396 && e.kind == MediaType::Tv && &*e.title == "Breaking Bad"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn export_dates() {
        assert_eq!(export_date(0), "01_01_1970");
        assert_eq!(export_date(20_786), "11_29_2026");
    }
}

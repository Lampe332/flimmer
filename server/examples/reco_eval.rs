//! Offline-Messplatz für "Für dich" (keine Netz-Aufrufe; liest nur den Dump von `reco_dump`).
//!
//! Start (in `server/`): `cargo run --release --example reco_eval [-- --write messung_neu.md]`
//! Daten: env `RECO_DATA`, Standard `../../flimmer-scratch-data/reco` (`nick_likes.json`, `tmdb/`, `tmdb/cand/`).
//!
//! Neuen Algorithmus einhängen:
//! 1. `fn mein_algo(inp: &Input) -> Vec<Key>` schreiben: Rangliste, beste zuerst.
//!    Erlaubt: `inp.seeds` (Trainings-Likes mit Details, recommendations, similar, added_at),
//!    `inp.pool(similar)` (Kandidaten der Seeds), `inp.detail(key)` (keywords/credits eines Kandidaten, falls im Dump).
//!    Der versteckte Like ist nie Seed und nie in `inp.exclude`; Details enthalten keine recs/similar-Listen.
//! 2. In `SCORERS` eintragen. Der Messplatz filtert die Ausgabe auf den Pool (recs ∪ similar der Seeds),
//!    ohne Trainings-Likes, und rechnet für alle Einträge dieselben Splits (gepaart) und dieselbe Tabelle.
//! 3. Δ-Spalte: gepaarter Bootstrap (1000 Ziehungen, 50 Läufe Split B) gegen `SCORERS[REFERENCE]` (heute).

use std::{
    collections::{HashMap, HashSet},
    fmt::Write as _,
    path::PathBuf,
};

use flimmer::reco_eval::{Item, MediaType, Seed, TUNING, Tuning, for_you, item_from, pick_for_details};
use serde_json::Value;

pub type Key = (MediaType, u64);
pub type ScoreFn = fn(&Input) -> Vec<Key>;

const K: usize = 40;
/// Wie in reco.rs (`MAX_SEEDS`, `WEIGHT_LIKE`).
const SERVER_MAX_SEEDS: usize = 20;
const SERVER_WEIGHT_LIKE: f64 = 3.0;

const SCORERS: &[(&str, ScoreFn)] = &[
    ("V0 heute (20 neueste, recs)", v0_heute),
    ("V0 alle Seeds (recs)", v0_alle),
    ("Zufall (Pool recs)", zufall),
    ("Popularität (Pool recs)", popularitaet),
    ("vote_count (Pool recs)", stimmen),
    ("Bayes-Bewertung (Pool recs)", bayes),
    ("Popularität (Pool recs+similar)", popularitaet_alle),
    ("NEU reco::for_you (≤150 Details)", neu),
];
const REFERENCE: usize = 0;
/// Zweite Δ-Spalte in Split B: gegen die vote_count-Sortierung.
const VOTES_REF: usize = 4;
/// Für diese Scorer wird die Top 40 mit allen Likes als Titelliste ausgegeben.
const TOP_LIST: &[&str] = &["NEU reco::for_you (≤150 Details)"];

// ---------- Daten ----------

/// Ein Eintrag einer recommendations-/similar-Liste.
pub struct Entry {
    pub key: Key,
    pub item: Item,
    pub genres: Vec<u64>,
    pub popularity: f64,
    pub vote_count: u64,
    pub vote_average: f64,
}

pub struct Like {
    pub key: Key,
    pub title: String,
    pub added_at: i64,
    pub genres: Vec<u64>,
    /// TMDB-Details mit keywords und credits (ohne recommendations/similar).
    pub detail: Value,
    pub recs: Vec<Entry>,
    pub similar: Vec<Entry>,
    /// Die volle TMDB-Antwort (keywords, credits, recommendations, similar), wie sie der Server pro Seed holt.
    pub full: Value,
}

pub struct Dump {
    likes: Vec<Like>,
    /// keywords/credits je Titel (Likes und Kandidaten), ohne recs/similar.
    details: HashMap<Key, Value>,
}

pub struct Input<'a> {
    pub seeds: Vec<&'a Like>,
    pub exclude: &'a HashSet<Key>,
    details: &'a HashMap<Key, Value>,
}

impl<'a> Input<'a> {
    pub fn detail(&self, k: Key) -> Option<&'a Value> {
        self.details.get(&k)
    }

    /// recs (und optional similar) aller Seeds, ohne `exclude`, jeder Titel einmal (erstes Vorkommen).
    pub fn pool(&self, similar: bool) -> Vec<&'a Entry> {
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for s in &self.seeds {
            let s: &'a Like = s;
            let extra: &'a [Entry] = if similar { &s.similar } else { &[] };
            for l in [&s.recs[..], extra] {
                for e in l {
                    if !self.exclude.contains(&e.key) && seen.insert(e.key) {
                        out.push(e);
                    }
                }
            }
        }
        out
    }
}

fn genre_ids(v: &Value) -> Vec<u64> {
    if let Some(a) = v.get("genre_ids").and_then(Value::as_array) {
        return a.iter().filter_map(Value::as_u64).collect();
    }
    v.get("genres")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|g| g.get("id").and_then(Value::as_u64)).collect())
        .unwrap_or_default()
}

fn entries(v: &Value, list: &str, kind: MediaType) -> Vec<Entry> {
    v.get(list)
        .and_then(|r| r.get("results"))
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|r| {
                    let item = item_from(r, Some(kind))?;
                    Some(Entry {
                        key: (item.kind, item.id),
                        item,
                        genres: genre_ids(r),
                        popularity: r.get("popularity").and_then(Value::as_f64).unwrap_or(0.0),
                        vote_count: r.get("vote_count").and_then(Value::as_u64).unwrap_or(0),
                        vote_average: r.get("vote_average").and_then(Value::as_f64).unwrap_or(0.0),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn read_json(p: &std::path::Path) -> Value {
    let text = std::fs::read_to_string(p).unwrap_or_else(|e| panic!("{}: {e}", p.display()));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("{}: {e}", p.display()))
}

fn data_dir() -> PathBuf {
    std::env::var_os("RECO_DATA").map_or_else(|| PathBuf::from("../../flimmer-scratch-data/reco"), PathBuf::from)
}

fn load(dir: &std::path::Path) -> Dump {
    let tmdb = dir.join("tmdb");
    let mut details = HashMap::new();
    let mut likes = Vec::new();
    for l in read_json(&dir.join("nick_likes.json")).as_array().expect("likes array") {
        let kind = MediaType::parse(l["type"].as_str().expect("type")).expect("movie|tv");
        let id = l["id"].as_u64().expect("id");
        let mut detail = read_json(&tmdb.join(format!("{}_{id}.json", kind.as_str())));
        let full = detail.clone();
        let recs = entries(&detail, "recommendations", kind);
        let similar = entries(&detail, "similar", kind);
        if let Some(o) = detail.as_object_mut() {
            o.remove("recommendations");
            o.remove("similar");
        }
        details.insert((kind, id), detail.clone());
        likes.push(Like {
            key: (kind, id),
            title: l["title"].as_str().unwrap_or_default().to_owned(),
            added_at: l["added_at"].as_i64().unwrap_or(0),
            genres: genre_ids(&detail),
            detail,
            recs,
            similar,
            full,
        });
    }
    for f in std::fs::read_dir(tmdb.join("cand")).expect("tmdb/cand").flatten() {
        let name = f.file_name().to_string_lossy().trim_end_matches(".json").to_owned();
        let Some((t, id)) = name.split_once('_') else { continue };
        let (Some(kind), Ok(id)) = (MediaType::parse(t), id.parse::<u64>()) else { continue };
        details.entry((kind, id)).or_insert_with(|| read_json(&f.path()));
    }
    Dump { likes, details }
}

// ---------- Scorer ----------

fn v0(inp: &Input, max: Option<usize>) -> Vec<Key> {
    let mut seeds = inp.seeds.clone();
    seeds.sort_by(|a, b| b.added_at.cmp(&a.added_at).then(a.key.1.cmp(&b.key.1)));
    if let Some(m) = max {
        seeds.truncate(m);
    }
    v0_score(&seeds, inp.exclude)
}

/// Eingefrorene Kopie des bisherigen `reco::score` (Referenz "heute"): Σ Seed-Gewicht × Rangfaktor
/// über die recommendations, plus 0.6 × Anteil der Kandidaten-Genres unter den Seeds.
fn v0_score(seeds: &[&Like], exclude: &HashSet<Key>) -> Vec<Key> {
    let total = SERVER_WEIGHT_LIKE * seeds.len() as f64;
    let mut share: HashMap<u64, f64> = HashMap::new();
    for s in seeds {
        for g in s.genres.iter().collect::<HashSet<_>>() {
            *share.entry(*g).or_default() += SERVER_WEIGHT_LIKE / total;
        }
    }
    let mut acc: HashMap<Key, (f64, &[u64])> = HashMap::new();
    for s in seeds {
        for (rank, e) in s.recs.iter().enumerate() {
            if e.item.poster.is_none() || exclude.contains(&e.key) {
                continue;
            }
            acc.entry(e.key).or_insert((0.0, &e.genres)).0 += SERVER_WEIGHT_LIKE / (1.0 + rank as f64 / 10.0);
        }
    }
    let mut out: Vec<(Key, f64)> = acc
        .into_iter()
        .map(|(k, (base, g))| {
            let bonus: f64 = g.iter().collect::<HashSet<_>>().into_iter().map(|g| share.get(g).copied().unwrap_or(0.0)).sum();
            (k, base + 0.6 * bonus)
        })
        .collect();
    out.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.1.cmp(&b.0.1)));
    out.into_iter().map(|(k, _)| k).collect()
}

/// Der neue Algorithmus, genau wie der Server ihn aufruft: Seeds mit voller Antwort, dann Details nur für
/// die von `pick_for_details` gewählten Kandidaten (höchstens `detail_cap`), dann `for_you`.
fn neu_with(inp: &Input, t: &Tuning) -> Vec<Key> {
    let seeds: Vec<Seed> = inp
        .seeds
        .iter()
        .map(|l| Seed { kind: l.key.0, id: l.key.1, title: l.title.clone(), weight: SERVER_WEIGHT_LIKE, liked: true })
        .collect();
    let pairs: Vec<(&Seed, &Value)> = seeds.iter().zip(&inp.seeds).map(|(s, l)| (s, &l.full)).collect();
    let picks = pick_for_details(&pairs, inp.exclude, t);
    assert!(picks.len() <= t.detail_cap);
    let details: HashMap<Key, &Value> = picks.into_iter().filter_map(|k| inp.detail(k).map(|v| (k, v))).collect();
    for_you(&pairs, &details, inp.exclude, t).into_iter().map(|i| (i.kind, i.id)).collect()
}

fn neu(inp: &Input) -> Vec<Key> {
    neu_with(inp, &TUNING)
}

fn v0_heute(inp: &Input) -> Vec<Key> {
    v0(inp, Some(SERVER_MAX_SEEDS))
}

fn v0_alle(inp: &Input) -> Vec<Key> {
    v0(inp, None)
}

fn sorted_by(pool: Vec<&Entry>, f: impl Fn(&Entry) -> f64) -> Vec<Key> {
    let mut v: Vec<(f64, Key)> = pool.into_iter().map(|e| (f(e), e.key)).collect();
    v.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.1.cmp(&b.1.1)));
    v.into_iter().map(|(_, k)| k).collect()
}

fn zufall(inp: &Input) -> Vec<Key> {
    // Fest aus der Seed-Menge abgeleitet: gleiche Eingabe, gleiche Reihenfolge.
    let h = inp.seeds.iter().fold(0u64, |h, l| h ^ mix(l.key.1 * 2 + u64::from(l.key.0 == MediaType::Tv)));
    let mut rng = Rng(h);
    let mut v: Vec<Key> = inp.pool(false).iter().map(|e| e.key).collect();
    rng.shuffle(&mut v);
    v
}

fn popularitaet(inp: &Input) -> Vec<Key> {
    sorted_by(inp.pool(false), |e| e.popularity)
}

fn popularitaet_alle(inp: &Input) -> Vec<Key> {
    sorted_by(inp.pool(true), |e| e.popularity)
}

fn stimmen(inp: &Input) -> Vec<Key> {
    sorted_by(inp.pool(false), |e| e.vote_count as f64)
}

/// IMDb-Formel: (v·R + m·C)/(v+m), C = Ø-Bewertung im Pool, m = Median der Stimmen im Pool.
fn bayes(inp: &Input) -> Vec<Key> {
    let pool = inp.pool(false);
    if pool.is_empty() {
        return Vec::new();
    }
    let c = pool.iter().map(|e| e.vote_average).sum::<f64>() / pool.len() as f64;
    let m = median(pool.iter().map(|e| e.vote_count).collect()).max(1) as f64;
    sorted_by(pool, |e| {
        let v = e.vote_count as f64;
        (v * e.vote_average + m * c) / (v + m)
    })
}

// ---------- Messung ----------

fn mix(mut z: u64) -> u64 {
    z = z.wrapping_add(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        mix(self.0)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
    fn shuffle<T>(&mut self, v: &mut [T]) {
        for i in (1..v.len()).rev() {
            v.swap(i, self.below(i + 1));
        }
    }
}

fn median(mut v: Vec<u64>) -> u64 {
    v.sort_unstable();
    v.get(v.len() / 2).copied().unwrap_or(0)
}

#[derive(Default, Clone, Copy)]
struct M {
    hit10: f64,
    hit20: f64,
    hit40: f64,
    mrr: f64,
    recall: f64,
    ndcg: f64,
    pool: f64,
    pop_share: f64,
    len: f64,
}

fn mean(ms: &[M]) -> M {
    let n = ms.len().max(1) as f64;
    let mut s = M::default();
    for m in ms {
        s.hit10 += m.hit10 / n;
        s.hit20 += m.hit20 / n;
        s.hit40 += m.hit40 / n;
        s.mrr += m.mrr / n;
        s.recall += m.recall / n;
        s.ndcg += m.ndcg / n;
        s.pool += m.pool / n;
        s.pop_share += m.pop_share / n;
        s.len += m.len / n;
    }
    s
}

/// Trainings-Indizes und versteckte Likes.
struct Case {
    train: Vec<usize>,
    hidden: Vec<Key>,
}

fn eval_case(d: &Dump, f: &dyn Fn(&Input) -> Vec<Key>, c: &Case) -> M {
    let seeds: Vec<&Like> = c.train.iter().map(|&i| &d.likes[i]).collect();
    let exclude: HashSet<Key> = seeds.iter().map(|l| l.key).collect();
    assert!(c.hidden.iter().all(|h| !exclude.contains(h)), "Daten-Leck: versteckter Like ist Seed");
    let inp = Input { seeds, exclude: &exclude, details: &d.details };
    let pool: HashMap<Key, u64> = inp.pool(true).iter().map(|e| (e.key, e.vote_count)).collect();
    let med = median(pool.values().copied().collect());
    let mut seen = HashSet::new();
    let ranked: Vec<Key> = f(&inp).into_iter().filter(|k| pool.contains_key(k) && seen.insert(*k)).collect();
    let hidden: HashSet<Key> = c.hidden.iter().copied().collect();
    let top = &ranked[..ranked.len().min(K)];
    let first = ranked.iter().position(|k| hidden.contains(k));
    let hit = |n: usize| f64::from(u8::from(first.is_some_and(|p| p < n)));
    let dcg: f64 = top.iter().enumerate().filter(|(_, k)| hidden.contains(*k)).map(|(i, _)| 1.0 / (i as f64 + 2.0).log2()).sum();
    let idcg: f64 = (0..hidden.len().min(K)).map(|i| 1.0 / (i as f64 + 2.0).log2()).sum();
    let found = top.iter().filter(|k| hidden.contains(*k)).count();
    M {
        hit10: hit(10),
        hit20: hit(20),
        hit40: hit(K),
        mrr: first.map_or(0.0, |p| 1.0 / (p as f64 + 1.0)),
        recall: found as f64 / hidden.len() as f64,
        ndcg: if idcg > 0.0 { dcg / idcg } else { 0.0 },
        pool: ranked.iter().filter(|k| hidden.contains(*k)).count() as f64 / hidden.len() as f64,
        pop_share: if top.is_empty() { 0.0 } else { top.iter().filter(|k| pool[*k] > med).count() as f64 / top.len() as f64 },
        len: ranked.len() as f64,
    }
}

fn split_a(d: &Dump) -> Vec<Case> {
    (0..d.likes.len())
        .map(|i| Case { train: (0..d.likes.len()).filter(|&j| j != i).collect(), hidden: vec![d.likes[i].key] })
        .collect()
}

/// 10 Wiederholungen × 5 Folds (je ~20 % versteckt), feste Seeds.
fn split_b(d: &Dump) -> Vec<Case> {
    let n = d.likes.len();
    let mut out = Vec::new();
    for rep in 0..10u64 {
        let mut idx: Vec<usize> = (0..n).collect();
        Rng(1000 + rep).shuffle(&mut idx);
        for f in 0..5 {
            let (test, train): (Vec<(usize, usize)>, Vec<(usize, usize)>) = idx.iter().copied().enumerate().partition(|(p, _)| p % 5 == f);
            out.push(Case { train: train.into_iter().map(|(_, i)| i).collect(), hidden: test.into_iter().map(|(_, i)| d.likes[i].key).collect() });
        }
    }
    out
}

/// Zeitlich: ältere 80 % Training, neueste 20 % versteckt.
fn split_c(d: &Dump) -> Vec<Case> {
    let mut idx: Vec<usize> = (0..d.likes.len()).collect();
    idx.sort_by(|&a, &b| d.likes[a].added_at.cmp(&d.likes[b].added_at).then(d.likes[a].key.1.cmp(&d.likes[b].key.1)));
    let cut = idx.len() - (idx.len() as f64 * 0.2).round() as usize;
    vec![Case { train: idx[..cut].to_vec(), hidden: idx[cut..].iter().map(|&i| d.likes[i].key).collect() }]
}

/// Mittelwert und 95 %-Intervall der gepaarten Differenzen (Bootstrap, 1000 Ziehungen).
fn bootstrap(diffs: &[f64]) -> (f64, f64, f64) {
    let n = diffs.len();
    let mut rng = Rng(7);
    let mut means: Vec<f64> = (0..1000).map(|_| (0..n).map(|_| diffs[rng.below(n)]).sum::<f64>() / n as f64).collect();
    means.sort_by(f64::total_cmp);
    (diffs.iter().sum::<f64>() / n as f64, means[25], means[974])
}

fn main() {
    let write = std::env::args().skip_while(|a| a != "--write").nth(1);
    let dir = data_dir();
    let d = load(&dir);
    let (a, b, c) = (split_a(&d), split_b(&d), split_c(&d));
    let run = |cases: &[Case]| -> Vec<Vec<M>> { SCORERS.iter().map(|(_, f)| cases.iter().map(|cs| eval_case(&d, f, cs)).collect()).collect() };
    if std::env::args().any(|a| a == "--sweep") {
        sweep(&d, &b);
        return;
    }
    let (ra, rb, rc) = (run(&a), run(&b), run(&c));

    let mut o = String::new();
    let _ = writeln!(o, "# Messung Für-dich-Algorithmus\n");
    let _ = writeln!(
        o,
        "Daten: {} Likes, {} Titel mit Details im Dump. K = {K}. Pool = recs ∪ similar der Trainings-Seeds ohne Trainings-Likes; \
         Pool-Recall = Anteil versteckter Likes, die der Scorer überhaupt liefert. Pop-Anteil = Anteil der Top 40 mit vote_count > Pool-Median.\n",
        d.likes.len(),
        d.details.len()
    );
    let _ = writeln!(o, "## Split A: Leave-one-out ({} Fälle)\n", a.len());
    let _ = writeln!(o, "| Variante | Hit@10 | Hit@20 | Hit@40 | MRR | nDCG@40 | Pool-Recall | Pop-Anteil | Ø Listenlänge |");
    let _ = writeln!(o, "|---|---|---|---|---|---|---|---|---|");
    for (i, (name, _)) in SCORERS.iter().enumerate() {
        let m = mean(&ra[i]);
        let _ = writeln!(
            o,
            "| {name} | {:.3} | {:.3} | {:.3} | {:.3} | {:.3} | {:.3} | {:.3} | {:.0} |",
            m.hit10, m.hit20, m.hit40, m.mrr, m.ndcg, m.pool, m.pop_share, m.len
        );
    }
    let _ = writeln!(o, "\n## Split B: 80/20, 10 Wiederholungen × 5 Folds ({} Läufe)\n", b.len());
    let _ = writeln!(o, "| Variante | HitRate@40 | Recall@40 [95 %-KI] | nDCG@40 | Pool-Recall | Δ Recall@40 vs. {} [95 %-KI] | Δ vs. {} [95 %-KI] |", SCORERS[REFERENCE].0, SCORERS[VOTES_REF].0);
    let _ = writeln!(o, "|---|---|---|---|---|---|---|");
    for (i, (name, _)) in SCORERS.iter().enumerate() {
        let m = mean(&rb[i]);
        let diffs: Vec<f64> = rb[i].iter().zip(&rb[REFERENCE]).map(|(x, y)| x.recall - y.recall).collect();
        let (dm, lo, hi) = bootstrap(&diffs);
        let vdiffs: Vec<f64> = rb[i].iter().zip(&rb[VOTES_REF]).map(|(x, y)| x.recall - y.recall).collect();
        let (vm, vlo, vhi) = bootstrap(&vdiffs);
        let (_, rlo, rhi) = bootstrap(&rb[i].iter().map(|x| x.recall).collect::<Vec<_>>());
        let _ = writeln!(
            o,
            "| {name} | {:.3} | {:.3} [{rlo:.3}, {rhi:.3}] | {:.3} | {:.3} | {dm:+.3} [{lo:+.3}, {hi:+.3}] | {vm:+.3} [{vlo:+.3}, {vhi:+.3}] |",
            m.hit40, m.recall, m.ndcg, m.pool
        );
    }
    let _ = writeln!(o, "\n## Split C: zeitlich (älteste 80 % → neueste {} Likes, ein Lauf, nur Gegenprobe)\n", c[0].hidden.len());
    let _ = writeln!(o, "| Variante | Recall@40 | nDCG@40 | Pool-Recall |");
    let _ = writeln!(o, "|---|---|---|---|");
    for (i, (name, _)) in SCORERS.iter().enumerate() {
        let m = mean(&rc[i]);
        let _ = writeln!(o, "| {name} | {:.3} | {:.3} | {:.3} |", m.recall, m.ndcg, m.pool);
    }

    // Titelliste zum Sichttest: alle Likes als Seeds.
    let names: HashMap<Key, &Item> = d.likes.iter().flat_map(|l| l.recs.iter().chain(&l.similar)).map(|e| (e.key, &e.item)).collect();
    let all = Case { train: (0..d.likes.len()).collect(), hidden: Vec::new() };
    let exclude: HashSet<Key> = d.likes.iter().map(|l| l.key).collect();
    for (name, f) in SCORERS.iter().filter(|(n, _)| TOP_LIST.contains(n)) {
        let inp = Input { seeds: all.train.iter().map(|&i| &d.likes[i]).collect(), exclude: &exclude, details: &d.details };
        let _ = writeln!(o, "\n## Top {K}: {name}, alle {} Likes als Seeds\n", d.likes.len());
        for (r, k) in f(&inp).into_iter().filter(|k| !exclude.contains(k)).take(K).enumerate() {
            let (title, year) = names.get(&k).map_or(("?".into(), None), |i| (i.title.clone(), i.year));
            let _ = writeln!(o, "{}. {title} ({}, {})", r + 1, year.map_or("-".into(), |y| y.to_string()), k.0.as_str());
        }
    }
    print!("{o}");
    if let Some(file) = write {
        let p = dir.join(file);
        std::fs::write(&p, &o).expect("write report");
        eprintln!("geschrieben: {}", p.display());
    }
}

/// Abstimmung nur auf Split B: Koordinatensuche über die Gewichte (zwei Runden), Ausgabe auf stdout.
fn sweep(d: &Dump, b: &[Case]) {
    type Set = fn(&mut Tuning, f64);
    let knobs: &[(&str, Set, &[f64])] = &[
        ("w_collection", |t, x| t.w_collection = x, &[0.0, 0.25, 0.5, 1.0, 2.0]),
        ("per_collection", |t, x| t.per_collection = x as usize, &[2.0, 3.0, 100.0]),
        ("w_votes", |t, x| t.w_votes = x, &[1.5, 2.0, 2.5, 3.0]),
        ("w_quality", |t, x| t.w_quality = x, &[0.6, 1.0, 1.5]),
        ("w_content", |t, x| t.w_content = x, &[0.75, 1.0, 1.5]),
        ("knn", |t, x| t.knn = x as usize, &[1.0, 2.0, 3.0]),
        ("lambda", |t, x| t.lambda = x, &[0.8, 0.85, 0.9, 1.0]),
        ("w_genre", |t, x| t.w_genre = x, &[0.0, 0.25, 0.5]),
    ];
    let recall = |t: &Tuning| {
        let f = |inp: &Input| neu_with(inp, t);
        b.iter().map(|c| eval_case(d, &f, c).recall).sum::<f64>() / b.len() as f64
    };
    let mut best = TUNING;
    let mut best_r = recall(&best);
    println!("start {best_r:.4}");
    // Nur Diagnose (nicht Produktion): wie viel kosten die 150 Details?
    println!("diag alle Details: {:.4}", recall(&Tuning { detail_cap: 100_000, ..best }));
    for round in 0..1 {
        for (name, set, vals) in knobs {
            for &x in *vals {
                let mut t = best;
                set(&mut t, x);
                let r = recall(&t);
                if r > best_r + 1e-9 {
                    best_r = r;
                    best = t;
                    println!("runde {round} {name}={x} -> {r:.4}");
                }
            }
        }
    }
    println!("bestes {best_r:.4}: {best:?}");
}

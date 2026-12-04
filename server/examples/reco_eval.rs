//! Offline-Messplatz für "Für dich" (keine Netz-Aufrufe; liest nur den Dump von `reco_dump`).
//!
//! Start (in `server/`): `cargo run --release --example reco_eval [-- --write messung_neu.md]`
//! Daten: env `RECO_DATA`, Standard `../../flimmer-scratch-data/reco` (`nick_likes.json`, `tmdb/`, `tmdb/cand/`;
//! optional `nick_watched.json` = gesehene Titel als Kontext-Seeds, `nick_dismissed.json` = "Kein Interesse").
//! `--try w_votes=1,w_era=0.5 …`: Varianten der Gewichte auf Split B messen, ohne neu zu bauen.
//! `--sweep`: Koordinatensuche über die Gewichte auf Split B (Ziel: Like-Recall@40 − Kein-Interesse-Anteil@40).
//!
//! Neuen Algorithmus einhängen:
//! 1. `fn mein_algo(inp: &Input) -> Vec<Key>` schreiben: Rangliste, beste zuerst.
//!    Erlaubt: `inp.seeds` (Trainings-Likes mit Details, recommendations, similar, added_at),
//!    `inp.pool(similar)` (Kandidaten der Seeds), `inp.detail(key)` (keywords/credits eines Kandidaten, falls im Dump).
//!    Der versteckte Like ist nie Seed und nie in `inp.exclude`; Details enthalten keine recs/similar-Listen.
//! 2. In `SCORERS` eintragen. Der Messplatz filtert die Ausgabe auf den Pool (recs ∪ similar der Seeds),
//!    ohne Trainings-Likes, und rechnet für alle Einträge dieselben Splits (gepaart) und dieselbe Tabelle.
//! 3. Δ-Spalte: gepaarter Bootstrap (1000 Ziehungen, 50 Läufe Split B) gegen `SCORERS[REFERENCE]` (heute).
//!
//! Negatives Feedback ohne Daten-Leck: ein versteckter "Kein Interesse"-Titel ist weder ausgeschlossen noch
//! Teil der Abzugs-Liste; gemessen wird, wie oft er trotzdem in den Top 40 landet (soll niedrig sein).
//! Gesehene Titel sind nie versteckt: sie sind immer Kontext-Seeds und ausgeschlossen, wie im Server.

use std::{
    collections::{HashMap, HashSet},
    fmt::Write as _,
    path::PathBuf,
};

use flimmer::reco_eval::{
    Item, MediaType, Seed, TUNING, Tuning, WEIGHT_FINISHED, WEIGHT_LIKE, WEIGHT_STARTED, Why, for_you_explained, item_from,
    pick_for_details,
};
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
    ("ALT reco::for_you (Stand 93eb543)", alt),
    ("NEU reco::for_you (≤150 Details)", neu),
];
/// Der Stand vor der Überarbeitung: gesehen zählt 2 (fertig) / 1 (angefangen), Stimmen dominieren, schwacher Abzug.
const ALT: Tuning = Tuning {
    similar: 0.25,
    w_seeds: 0.0,
    w_votes: 2.0,
    votes_pow: 0.0,
    w_quality: 1.0,
    w_genre: 0.25,
    w_content: 1.0,
    w_collection: 0.0,
    per_collection: 3,
    no_detail: 0.5,
    knn: 3,
    m_votes: 200.0,
    lambda: 0.8,
    detail_cap: 150,
    blocks: [0.25, 0.8, 0.6, 0.3, 0.2, 0.6, 0.3, 0.2, 0.2],
    w_era: 0.0,
    w_dismiss: 0.35,
    dismiss_floor: 0.3,
    knn_dismiss: 1,
    min_votes: 0.0,
    min_rating: 0.0,
    seed_cap: f64::INFINITY,
};
const ALT_WATCH: (f64, f64) = (2.0, 1.0);
const NEU_WATCH: (f64, f64) = (WEIGHT_FINISHED, WEIGHT_STARTED);
const REFERENCE: usize = 0;
/// Zweite Δ-Spalte in Split B: gegen die vote_count-Sortierung.
const VOTES_REF: usize = 4;
/// Für diese Scorer wird die Top 40 mit allen Likes als Titelliste ausgegeben.
const TOP_LIST: &[(&str, &Tuning, (f64, f64))] = &[("ALT (Stand 93eb543)", &ALT, ALT_WATCH), ("NEU", &TUNING, NEU_WATCH)];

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
    pub liked: bool,
    /// Gesehen: (fertig, zuletzt in ms).
    pub watch: Option<(bool, i64)>,
}

pub struct Dump {
    likes: Vec<Like>,
    /// Gesehen, aber nicht geliked: immer Kontext-Seeds.
    watched: Vec<Like>,
    /// "Kein Interesse" (ohne Titel, die auch geliked oder gesehen sind).
    dismissed: Vec<(Key, String)>,
    /// keywords/credits je Titel (Likes und Kandidaten), ohne recs/similar.
    details: HashMap<Key, Value>,
    /// Jüngster Zeitstempel der Daten (für das Abklingen der gesehenen Titel).
    now: i64,
}

pub struct Input<'a> {
    pub seeds: Vec<&'a Like>,
    /// Gesehene Titel ohne Like.
    pub context: Vec<&'a Like>,
    /// Details der bekannten "Kein Interesse"-Titel.
    pub dismissed: Vec<(MediaType, &'a Value)>,
    pub now: i64,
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
        for s in self.seeds.iter().chain(&self.context) {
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

fn read_list(p: &std::path::Path) -> Vec<Value> {
    if p.is_file() { read_json(p).as_array().cloned().unwrap_or_default() } else { Vec::new() }
}

fn key_of(l: &Value) -> Key {
    (MediaType::parse(l["type"].as_str().expect("type")).expect("movie|tv"), l["id"].as_u64().expect("id"))
}

fn load(dir: &std::path::Path) -> Dump {
    let tmdb = dir.join("tmdb");
    let mut details = HashMap::new();
    let watched_raw = read_list(&dir.join("nick_watched.json"));
    let watch: HashMap<Key, (bool, i64)> = watched_raw
        .iter()
        .map(|w| (key_of(w), (w["finished"].as_bool().unwrap_or(false), w["updated_at"].as_i64().unwrap_or(0))))
        .collect();
    let mut read = |l: &Value, liked: bool| {
        let (kind, id) = key_of(l);
        let mut detail = read_json(&tmdb.join(format!("{}_{id}.json", kind.as_str())));
        let full = detail.clone();
        let recs = entries(&detail, "recommendations", kind);
        let similar = entries(&detail, "similar", kind);
        if let Some(o) = detail.as_object_mut() {
            o.remove("recommendations");
            o.remove("similar");
        }
        details.insert((kind, id), detail.clone());
        Like {
            key: (kind, id),
            title: l["title"].as_str().unwrap_or_default().to_owned(),
            added_at: l["added_at"].as_i64().unwrap_or(0),
            genres: genre_ids(&detail),
            detail,
            recs,
            similar,
            full,
            liked,
            watch: watch.get(&(kind, id)).copied(),
        }
    };
    let likes: Vec<Like> = read_list(&dir.join("nick_likes.json")).iter().map(|l| read(l, true)).collect();
    let liked: HashSet<Key> = likes.iter().map(|l| l.key).collect();
    let watched: Vec<Like> = watched_raw.iter().filter(|w| !liked.contains(&key_of(w))).map(|w| read(w, false)).collect();
    for f in std::fs::read_dir(tmdb.join("cand")).expect("tmdb/cand").flatten() {
        let name = f.file_name().to_string_lossy().trim_end_matches(".json").to_owned();
        let Some((t, id)) = name.split_once('_') else { continue };
        let (Some(kind), Ok(id)) = (MediaType::parse(t), id.parse::<u64>()) else { continue };
        details.entry((kind, id)).or_insert_with(|| read_json(&f.path()));
    }
    let dismissed = read_list(&dir.join("nick_dismissed.json"))
        .iter()
        .map(|l| (key_of(l), l["title"].as_str().unwrap_or_default().to_owned()))
        .filter(|(k, _)| !liked.contains(k) && !watch.contains_key(k))
        .collect();
    let now = likes.iter().map(|l| l.added_at).chain(watch.values().map(|w| w.1)).max().unwrap_or(0);
    Dump { likes, watched, dismissed, details, now }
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

/// Wie `decay` in reco.rs.
fn decay(age_ms: i64) -> f64 {
    0.5f64.powf(age_ms.max(0) as f64 / 86_400_000.0 / 120.0).max(0.25)
}

/// Die Seeds, wie der Server sie baut: Likes, dann nur gesehene Titel; `watch` = Gewicht (fertig, angefangen).
/// Titel mit Gewicht 0 sind keine Seeds (nur ausgeschlossen).
fn server_seeds<'a>(inp: &Input<'a>, watch: (f64, f64)) -> Vec<(Seed, &'a Like)> {
    inp.seeds
        .iter()
        .chain(&inp.context)
        .filter_map(|l| {
            let l: &'a Like = l;
            let seen = l.watch.map_or(0.0, |(fin, at)| if fin { watch.0 } else { watch.1 } * decay(inp.now - at));
            let weight = if l.liked { WEIGHT_LIKE } else { 0.0 } + seen;
            (weight > 0.0).then(|| (Seed { kind: l.key.0, id: l.key.1, title: l.title.clone(), weight, liked: l.liked }, l))
        })
        .collect()
}

/// Seeds mit ihrem Like und die Rangliste mit Begründung.
type Explained<'a> = (Vec<(Seed, &'a Like)>, Vec<(Item, Why)>);
/// (Platz in der gemischten Reihenfolge, Index).
type Picks = Vec<(usize, usize)>;

/// Der Algorithmus, genau wie der Server ihn aufruft: Seeds mit voller Antwort, dann Details nur für die von
/// `pick_for_details` gewählten Kandidaten (höchstens `detail_cap`), dann die Rangliste mit Begründung.
fn explain<'a>(inp: &Input<'a>, t: &Tuning, watch: (f64, f64)) -> Explained<'a> {
    let seeds = server_seeds(inp, watch);
    let pairs: Vec<(&Seed, &Value)> = seeds.iter().map(|(s, l)| (s, &l.full)).collect();
    let picks = pick_for_details(&pairs, inp.exclude, t);
    assert!(picks.len() <= t.detail_cap);
    let details: HashMap<Key, &Value> = picks.into_iter().filter_map(|k| inp.detail(k).map(|v| (k, v))).collect();
    let out = for_you_explained(&pairs, &details, inp.exclude, &inp.dismissed, t);
    (seeds, out)
}

fn neu_with(inp: &Input, t: &Tuning, watch: (f64, f64)) -> Vec<Key> {
    explain(inp, t, watch).1.into_iter().map(|(i, _)| (i.kind, i.id)).collect()
}

fn neu(inp: &Input) -> Vec<Key> {
    neu_with(inp, &TUNING, NEU_WATCH)
}

fn alt(inp: &Input) -> Vec<Key> {
    neu_with(inp, &ALT, ALT_WATCH)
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
    /// Anteil der versteckten "Kein Interesse"-Titel in den Top 40 / Top 100, Rang des ersten.
    neg: f64,
    neg100: f64,
    neg_rank: f64,
    /// Ø Bayes-Bewertung und Median der Stimmen der Top 40.
    quality: f64,
    votes: f64,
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
        s.neg += m.neg / n;
        s.neg100 += m.neg100 / n;
        s.neg_rank += m.neg_rank / n;
        s.quality += m.quality / n;
        s.votes += m.votes / n;
    }
    s
}

/// Trainings-Indizes und versteckte Likes.
struct Case {
    train: Vec<usize>,
    hidden: Vec<Key>,
    /// Bekannte und versteckte "Kein Interesse"-Titel.
    neg_train: Vec<usize>,
    neg_hidden: Vec<Key>,
}

type Scorer<'a> = &'a (dyn Fn(&Input) -> Vec<Key> + Sync);

fn par_eval(d: &Dump, f: Scorer, cases: &[Case]) -> Vec<M> {
    let n = std::thread::available_parallelism().map_or(4, |n| n.get());
    let chunk = cases.len().div_ceil(n).max(1);
    std::thread::scope(|s| {
        let hs: Vec<_> = cases.chunks(chunk).map(|cs| s.spawn(move || cs.iter().map(|c| eval_case(d, f, c)).collect::<Vec<M>>())).collect();
        hs.into_iter().flat_map(|h| h.join().expect("thread")).collect()
    })
}

fn eval_case(d: &Dump, f: Scorer, c: &Case) -> M {
    let seeds: Vec<&Like> = c.train.iter().map(|&i| &d.likes[i]).collect();
    let mut exclude: HashSet<Key> = seeds.iter().map(|l| l.key).collect();
    exclude.extend(d.watched.iter().map(|l| l.key));
    exclude.extend(c.neg_train.iter().map(|&i| d.dismissed[i].0));
    assert!(c.hidden.iter().chain(&c.neg_hidden).all(|h| !exclude.contains(h)), "Daten-Leck: versteckter Titel ist Seed oder ausgeschlossen");
    let dismissed = c.neg_train.iter().filter_map(|&i| d.details.get(&d.dismissed[i].0).map(|v| (d.dismissed[i].0.0, v))).collect();
    let inp = Input { seeds, context: d.watched.iter().collect(), dismissed, now: d.now, exclude: &exclude, details: &d.details };
    let pool: HashMap<Key, &Entry> = inp.pool(true).into_iter().map(|e| (e.key, e)).collect();
    let med = median(pool.values().map(|e| e.vote_count).collect());
    let prior = pool.values().map(|e| e.vote_average).sum::<f64>() / pool.len().max(1) as f64;
    let mut seen = HashSet::new();
    let ranked: Vec<Key> = f(&inp).into_iter().filter(|k| pool.contains_key(k) && seen.insert(*k)).collect();
    let hidden: HashSet<Key> = c.hidden.iter().copied().collect();
    let neg: HashSet<Key> = c.neg_hidden.iter().copied().collect();
    let top = &ranked[..ranked.len().min(K)];
    let first = ranked.iter().position(|k| hidden.contains(k));
    let hit = |n: usize| f64::from(u8::from(first.is_some_and(|p| p < n)));
    let dcg: f64 = top.iter().enumerate().filter(|(_, k)| hidden.contains(*k)).map(|(i, _)| 1.0 / (i as f64 + 2.0).log2()).sum();
    let idcg: f64 = (0..hidden.len().min(K)).map(|i| 1.0 / (i as f64 + 2.0).log2()).sum();
    let found = top.iter().filter(|k| hidden.contains(*k)).count();
    let share = |n: usize, of: &HashSet<Key>| ranked.iter().take(n).filter(|k| of.contains(*k)).count() as f64 / of.len().max(1) as f64;
    let n_top = top.len().max(1) as f64;
    M {
        hit10: hit(10),
        hit20: hit(20),
        hit40: hit(K),
        mrr: first.map_or(0.0, |p| 1.0 / (p as f64 + 1.0)),
        recall: found as f64 / hidden.len().max(1) as f64,
        ndcg: if idcg > 0.0 { dcg / idcg } else { 0.0 },
        pool: share(usize::MAX, &hidden),
        pop_share: top.iter().filter(|k| pool[*k].vote_count > med).count() as f64 / n_top,
        len: ranked.len() as f64,
        neg: share(K, &neg),
        neg100: share(100, &neg),
        neg_rank: ranked.iter().position(|k| neg.contains(k)).unwrap_or(ranked.len()) as f64 + 1.0,
        quality: top.iter().map(|k| (pool[k].vote_count as f64 * pool[k].vote_average + 200.0 * prior) / (pool[k].vote_count as f64 + 200.0)).sum::<f64>() / n_top,
        votes: median(top.iter().map(|k| pool[k].vote_count).collect()) as f64,
    }
}

fn split_a(d: &Dump) -> Vec<Case> {
    (0..d.likes.len())
        .map(|i| Case {
            train: (0..d.likes.len()).filter(|&j| j != i).collect(),
            hidden: vec![d.likes[i].key],
            neg_train: (0..d.dismissed.len()).collect(),
            neg_hidden: Vec::new(),
        })
        .collect()
}

/// Leave-one-out über "Kein Interesse": alle Likes sind Seeds, ein Titel ist versteckt.
fn split_n(d: &Dump) -> Vec<Case> {
    (0..d.dismissed.len())
        .map(|i| Case {
            train: (0..d.likes.len()).collect(),
            hidden: Vec::new(),
            neg_train: (0..d.dismissed.len()).filter(|&j| j != i).collect(),
            neg_hidden: vec![d.dismissed[i].0],
        })
        .collect()
}

/// 10 Wiederholungen × 5 Folds (je ~20 % versteckt), feste Seeds.
fn split_b(d: &Dump) -> Vec<Case> {
    let n = d.likes.len();
    let mut out = Vec::new();
    for rep in 0..10u64 {
        let mut idx: Vec<usize> = (0..n).collect();
        Rng(1000 + rep).shuffle(&mut idx);
        let mut nidx: Vec<usize> = (0..d.dismissed.len()).collect();
        Rng(2000 + rep).shuffle(&mut nidx);
        for f in 0..5 {
            let (ntest, ntrain): (Picks, Picks) = nidx.iter().copied().enumerate().partition(|(p, _)| p % 5 == f);
            let (test, train): (Picks, Picks) = idx.iter().copied().enumerate().partition(|(p, _)| p % 5 == f);
            out.push(Case {
                train: train.into_iter().map(|(_, i)| i).collect(),
                hidden: test.into_iter().map(|(_, i)| d.likes[i].key).collect(),
                neg_train: ntrain.into_iter().map(|(_, i)| i).collect(),
                neg_hidden: ntest.into_iter().map(|(_, i)| d.dismissed[i].0).collect(),
            });
        }
    }
    out
}

/// Zeitlich: ältere 80 % Training, neueste 20 % versteckt.
fn split_c(d: &Dump) -> Vec<Case> {
    let mut idx: Vec<usize> = (0..d.likes.len()).collect();
    idx.sort_by(|&a, &b| d.likes[a].added_at.cmp(&d.likes[b].added_at).then(d.likes[a].key.1.cmp(&d.likes[b].key.1)));
    let cut = idx.len() - (idx.len() as f64 * 0.2).round() as usize;
    vec![Case {
        train: idx[..cut].to_vec(),
        hidden: idx[cut..].iter().map(|&i| d.likes[i].key).collect(),
        neg_train: (0..d.dismissed.len()).collect(),
        neg_hidden: Vec::new(),
    }]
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
    let args: Vec<String> = std::env::args().collect();
    let write = args.iter().position(|a| a == "--write").and_then(|i| args.get(i + 1)).cloned();
    let dir = data_dir();
    let d = load(&dir);
    let (a, b, c, n) = (split_a(&d), split_b(&d), split_c(&d), split_n(&d));
    if args.iter().any(|a| a == "--sweep") {
        sweep(&d, &b);
        return;
    }
    if let Some(i) = args.iter().position(|a| a == "--try") {
        try_variants(&d, &b, &args[i + 1..]);
        return;
    }
    let run = |cases: &[Case]| -> Vec<Vec<M>> { SCORERS.iter().map(|(_, f)| par_eval(&d, f, cases)).collect() };
    let (ra, rb, rc, rn) = (run(&a), run(&b), run(&c), run(&n));

    let mut o = String::new();
    let _ = writeln!(o, "# Messung Für-dich-Algorithmus\n");
    let _ = writeln!(
        o,
        "Daten: {} Likes, {} nur gesehene Titel (Kontext-Seeds, nie versteckt), {} Kein Interesse, {} Titel mit Details im Dump. K = {K}. \
         Pool = recs ∪ similar der Seeds ohne Likes/Gesehenes/bekanntes Kein Interesse; Pool-Recall = Anteil versteckter Likes, die der Scorer überhaupt liefert. \
         Pop-Anteil = Anteil der Top 40 mit vote_count > Pool-Median. KI@40 = Anteil der versteckten Kein-Interesse-Titel in den Top 40 (soll niedrig sein). \
         Qualität = Ø Bayes-Bewertung der Top 40 (m = 200), Stimmen = Median vote_count der Top 40.\n",
        d.likes.len(),
        d.watched.len(),
        d.dismissed.len(),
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
    let _ = writeln!(o, "\n## Split B: 80/20, 10 Wiederholungen × 5 Folds ({} Läufe; Likes und Kein Interesse je 20 % versteckt)\n", b.len());
    let _ = writeln!(o, "| Variante | Recall@40 [95 %-KI] | nDCG@40 | Pool-Recall | Δ Recall@40 vs. {} [95 %-KI] | Δ vs. {} [95 %-KI] | KI@40 | KI@100 | Qualität | Stimmen |", SCORERS[REFERENCE].0, SCORERS[VOTES_REF].0);
    let _ = writeln!(o, "|---|---|---|---|---|---|---|---|---|---|");
    for (i, (name, _)) in SCORERS.iter().enumerate() {
        let m = mean(&rb[i]);
        let diffs: Vec<f64> = rb[i].iter().zip(&rb[REFERENCE]).map(|(x, y)| x.recall - y.recall).collect();
        let (dm, lo, hi) = bootstrap(&diffs);
        let vdiffs: Vec<f64> = rb[i].iter().zip(&rb[VOTES_REF]).map(|(x, y)| x.recall - y.recall).collect();
        let (vm, vlo, vhi) = bootstrap(&vdiffs);
        let (_, rlo, rhi) = bootstrap(&rb[i].iter().map(|x| x.recall).collect::<Vec<_>>());
        let _ = writeln!(
            o,
            "| {name} | {:.3} [{rlo:.3}, {rhi:.3}] | {:.3} | {:.3} | {dm:+.3} [{lo:+.3}, {hi:+.3}] | {vm:+.3} [{vlo:+.3}, {vhi:+.3}] | {:.3} | {:.3} | {:.2} | {:.0} |",
            m.recall, m.ndcg, m.pool, m.neg, m.neg100, m.quality, m.votes
        );
    }
    let _ = writeln!(o, "\n## Split C: zeitlich (älteste 80 % → neueste {} Likes, ein Lauf, nur Gegenprobe)\n", c[0].hidden.len());
    let _ = writeln!(o, "| Variante | Recall@40 | nDCG@40 | Pool-Recall |");
    let _ = writeln!(o, "|---|---|---|---|");
    for (i, (name, _)) in SCORERS.iter().enumerate() {
        let m = mean(&rc[i]);
        let _ = writeln!(o, "| {name} | {:.3} | {:.3} | {:.3} |", m.recall, m.ndcg, m.pool);
    }
    if !n.is_empty() {
        let _ = writeln!(o, "\n## Split N: Kein Interesse, Leave-one-out ({} Fälle, alle Likes als Seeds)\n", n.len());
        let _ = writeln!(o, "| Variante | in Top 40 | in Top 100 | Median-Rang | Qualität | Stimmen |");
        let _ = writeln!(o, "|---|---|---|---|---|---|");
        for (i, (name, _)) in SCORERS.iter().enumerate() {
            let m = mean(&rn[i]);
            let rank = median(rn[i].iter().map(|x| x.neg_rank as u64).collect());
            let cnt = |f: fn(&M) -> f64| rn[i].iter().map(f).sum::<f64>();
            let _ = writeln!(o, "| {name} | {:.0} von {} | {:.0} von {} | {rank} | {:.2} | {:.0} |", cnt(|x| x.neg), n.len(), cnt(|x| x.neg100), n.len(), m.quality, m.votes);
        }
    }

    // Titelliste zum Sichttest: alle Likes, alles Gesehene und alles Kein Interesse.
    let all: Vec<&Like> = d.likes.iter().collect();
    let mut exclude: HashSet<Key> = d.likes.iter().chain(&d.watched).map(|l| l.key).collect();
    exclude.extend(d.dismissed.iter().map(|x| x.0));
    let dismissed: Vec<(MediaType, &Value)> = d.dismissed.iter().filter_map(|(k, _)| d.details.get(k).map(|v| (k.0, v))).collect();
    for (name, t, watch) in TOP_LIST {
        let inp = Input { seeds: all.clone(), context: d.watched.iter().collect(), dismissed: dismissed.clone(), now: d.now, exclude: &exclude, details: &d.details };
        let stats: HashMap<Key, &Entry> = inp.pool(true).into_iter().map(|e| (e.key, e)).collect();
        let (seeds, rows) = explain(&inp, t, *watch);
        let rows: Vec<&(Item, Why)> = rows.iter().filter(|(i, _)| !exclude.contains(&(i.kind, i.id))).take(K).collect();
        let _ = writeln!(o, "\n## Top {K}: {name}, {} Seeds ({} Likes), {} Kein Interesse\n", seeds.len(), d.likes.len(), dismissed.len());
        let _ = writeln!(o, "Spalten: Stimmen, Ø-Bewertung | Score-Anteile Inhalt / Stimmen / Qualität / Genre / Ära / Abzug | nächster Seed\n");
        let (mut years, mut old, mut tv, mut seen_only) = (0.0, 0, 0, 0);
        for (r, (item, w)) in rows.iter().enumerate() {
            let e = stats.get(&(item.kind, item.id));
            let seed = w.seed.and_then(|i| seeds.get(i));
            let year = item.year.unwrap_or(0);
            years += f64::from(year);
            old += usize::from(year < 2000);
            tv += usize::from(item.kind == MediaType::Tv);
            seen_only += usize::from(seed.is_some_and(|(s, _)| !s.liked));
            let _ = writeln!(
                o,
                "{}. {} ({year}, {}) | {} · {:.1} | {:.2} / {:.2} / {:.2} / {:.2} / {:.2} / -{:.2} | {}{}",
                r + 1,
                item.title,
                item.kind.as_str(),
                e.map_or(0, |e| e.vote_count),
                e.map_or(0.0, |e| e.vote_average),
                w.content,
                w.votes,
                w.quality,
                w.genre,
                w.era,
                w.dismiss + w.floor,
                seed.map_or("-", |(s, _)| s.title.as_str()),
                if seed.is_some_and(|(s, _)| !s.liked) { " (nur gesehen)" } else { "" }
            );
        }
        let nr = rows.len().max(1);
        let _ = writeln!(o, "\nØ Jahr {:.0}, vor 2000: {old} von {}, Serien: {tv}, nächster Seed nur gesehen: {seen_only}", years / nr as f64, rows.len());
    }
    print!("{o}");
    if let Some(file) = write {
        let p = dir.join(file);
        std::fs::write(&p, &o).expect("write report");
        eprintln!("geschrieben: {}", p.display());
    }
}

type Set = fn(&mut Tuning, f64);
/// Die Gewichte, die `--sweep` absucht und `--try` setzen kann.
const KNOBS: &[(&str, Set, &[f64])] = &[
    ("w_votes", |t, x| t.w_votes = x, &[0.5, 0.75, 1.0, 1.5, 2.0]),
    ("w_era", |t, x| t.w_era = x, &[0.0, 0.5, 1.0, 1.5, 2.0]),
    ("w_dismiss", |t, x| t.w_dismiss = x, &[0.35, 1.0, 2.0, 3.0]),
    ("dismiss_floor", |t, x| t.dismiss_floor = x, &[0.1, 0.2, 0.3, 0.4]),
    ("knn_dismiss", |t, x| t.knn_dismiss = x as usize, &[1.0, 2.0, 3.0]),
    ("w_content", |t, x| t.w_content = x, &[1.0, 1.5, 2.0, 3.0]),
    ("w_genre", |t, x| t.w_genre = x, &[0.0, 0.25, 0.5, 1.0]),
    ("w_quality", |t, x| t.w_quality = x, &[0.6, 1.0, 1.5]),
    ("w_seeds", |t, x| t.w_seeds = x, &[0.0, 0.5, 1.0]),
    ("min_votes", |t, x| t.min_votes = x, &[0.0, 50.0, 200.0]),
    ("knn", |t, x| t.knn = x as usize, &[1.0, 3.0, 5.0]),
    ("lambda", |t, x| t.lambda = x, &[0.7, 0.8, 0.9]),
];

/// `--try w_votes=1,w_era=0.5 …`: jedes Argument ist eine Variante von `TUNING`, gemessen auf ganz Split B.
fn try_variants(d: &Dump, b: &[Case], specs: &[String]) {
    for spec in specs {
        let mut t = TUNING;
        for kv in spec.split(',') {
            let (k, v) = kv.split_once('=').expect("name=wert");
            let set = KNOBS.iter().find(|x| x.0 == k).unwrap_or_else(|| panic!("unbekanntes Gewicht {k}")).1;
            set(&mut t, v.parse().expect("zahl"));
        }
        let f = move |inp: &Input| neu_with(inp, &t, NEU_WATCH);
        let m = mean(&par_eval(d, &f, b));
        println!("{spec}: Recall@40 {:.3} | KI@40 {:.3} KI@100 {:.3} | Qualität {:.2} Stimmen {:.0}", m.recall, m.neg, m.neg100, m.quality, m.votes);
    }
}

/// Abstimmung nur auf Split B (erste 25 Läufe): Koordinatensuche über die Gewichte, Ausgabe auf stdout.
/// Ziel = Like-Recall@40 − Anteil versteckter "Kein Interesse"-Titel in den Top 40.
fn sweep(d: &Dump, b: &[Case]) {
    let cases = &b[..b.len().min(25)];
    let knobs = KNOBS;
    let measure = |t: &Tuning, watch: (f64, f64)| {
        let f = move |inp: &Input| neu_with(inp, t, watch);
        mean(&par_eval(d, &f, cases))
    };
    let show = |name: &str, m: &M| println!("{name}: Ziel {:.4} = Recall {:.4} − KI@40 {:.4} | Qualität {:.2} Stimmen {:.0}", m.recall - m.neg, m.recall, m.neg, m.quality, m.votes);
    show("ALT", &measure(&ALT, ALT_WATCH));
    for watch in [(2.0, 1.0), (1.0, 0.5), (0.5, 0.25), (0.0, 0.0)] {
        show(&format!("ALT, gesehen {watch:?}"), &measure(&ALT, watch));
        show(&format!("NEU, gesehen {watch:?}"), &measure(&TUNING, watch));
    }
    let mut best = TUNING;
    let m = measure(&best, NEU_WATCH);
    let mut best_j = m.recall - m.neg;
    show("start NEU", &m);
    for round in 0..2 {
        for (name, set, vals) in knobs {
            for &x in *vals {
                let mut t = best;
                set(&mut t, x);
                let m = measure(&t, NEU_WATCH);
                if m.recall - m.neg > best_j + 1e-9 {
                    best_j = m.recall - m.neg;
                    best = t;
                    show(&format!("runde {round} {name}={x}"), &m);
                }
            }
        }
    }
    println!("bestes {best_j:.4}: {best:?}");
}

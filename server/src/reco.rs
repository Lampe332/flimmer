//! Personal recommendations from likes and watch progress ("Für dich", "Weil du X mochtest").
//!
//! "Für dich" runs in two steps so the server stays within a fixed TMDB budget:
//! 1. [`pick_for_details`]: from the recommendations + similar lists of all seeds, choose at most
//!    [`Tuning::detail_cap`] candidates by a cheap score from list data (how many seeds point there,
//!    votes, rating, genres). Only these need a detail call (keywords, credits).
//! 2. [`for_you`]: every candidate gets the cheap score plus a content match: mean similarity to its
//!    `knn` closest seeds (TF-IDF vectors of keywords, genres, director, cast, studio, collection,
//!    language, decade, type), i.e. the taste group it belongs to. Then MMR for variety, at most
//!    [`Tuning::per_collection`] per collection, films and series in the ratio of the seeds.

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Json,
    body::Bytes,
    extract::{Path, Query, State},
    http::StatusCode,
};
use futures_util::StreamExt;
use serde::Serialize;
use serde_json::Value;

use crate::{
    api::{AppState, Params, St, media_type, numeric_id},
    db::{Cards, now_ms},
    error::{ApiError, ApiResult},
    model::{self, Item, MediaType},
};

pub type Key = (MediaType, u64);

pub const WEIGHT_LIKE: f64 = 3.0;
pub const WEIGHT_FINISHED: f64 = 1.0;
pub const WEIGHT_STARTED: f64 = 0.5;
const MAX_SEEDS: usize = 200;
const PARALLEL: usize = 6;
const FOR_YOU: usize = 40;
const BECAUSE_ROWS: usize = 3;
const BECAUSE_MIN: usize = 6;
const BECAUSE_MAX: usize = 20;
/// Watching counts half after this many days.
const HALF_LIFE_DAYS: f64 = 120.0;
const CACHE_TTL: Duration = Duration::from_secs(6 * 60 * 60);
/// MMR picks the row from this many best-scored candidates.
const MMR_POOL: usize = 150;
/// "Mix again" (`refresh` ≠ 0): the row is drawn from this many best candidates ...
const MIX_POOL: usize = 100;
/// ... this many per draw, so the collection and film/series rules still have a choice.
const MIX_DRAW: usize = 60;
/// Gumbel temperature on the score scaled to 0..1: lower keeps the best ones more often.
const MIX_TEMP: f64 = 0.25;
/// "Liked, not watched yet": at most this many, newest likes first.
const LIKED_UNWATCHED: usize = 40;
/// "Kein Interesse": a candidate loses up to this much score by its closest dismissed title ...
const DISMISS_PENALTY: f64 = 1.5;
/// ... counted from this cosine on (0 below, full at 1).
const DISMISS_FLOOR: f64 = 0.1;
/// Dismissed titles (newest first) whose details are fetched for the penalty.
const DISMISS_MAX: usize = 100;

/// Feature blocks of a title vector.
const B_KEYWORD: u8 = 0;
const B_GENRE: u8 = 1;
const B_DIRECTOR: u8 = 2;
const B_CAST: u8 = 3;
const B_STUDIO: u8 = 4;
const B_COLLECTION: u8 = 5;
const B_LANG: u8 = 6;
const B_DECADE: u8 = 7;
const B_TYPE: u8 = 8;
pub const BLOCKS: usize = 9;
/// Years around a candidate's year that count as the same era as a seed.
const ERA_SPAN: i32 = 5;
/// Share of the seeds (by weight) in that window from which the era fit is full.
const ERA_SHARE: f64 = 0.15;
/// Score loss of a candidate below the quality floor (`min_votes`, `min_rating`): it ranks behind all others.
const QUALITY_DROP: f64 = 10.0;
/// Structural TMDB keywords (based on novel or book, after/during credits stinger, woman director) count little.
const WEAK_KEYWORDS: [u64; 4] = [818, 179_430, 179_431, 187_056];

/// Weights of the "Für dich" score; tuned offline on the 80/20 split (`examples/reco_eval.rs`).
#[derive(Debug, Clone, Copy)]
pub struct Tuning {
    /// A `similar` entry relative to a `recommendations` entry; 0 leaves the similar lists out of the pool.
    pub similar: f64,
    /// Consensus: weighted number of seeds pointing at the candidate (rank-damped), log-scaled.
    pub w_seeds: f64,
    /// Vote count (how well known; a strong signal for mainstream taste).
    pub w_votes: f64,
    /// Vote term: 0 = ln(1+v)/ln(1+max), else (v/max)^votes_pow.
    pub votes_pow: f64,
    /// Bayesian rating, (WR − 5.5) / 3 clamped to 0..1.
    pub w_quality: f64,
    /// Mean share of the candidate's genres among the seeds.
    pub w_genre: f64,
    /// Content match with the closest seeds.
    pub w_content: f64,
    /// Bonus when the candidate belongs to a collection (franchise) of a seed; needs details.
    pub w_collection: f64,
    /// At most this many titles of one collection in the row.
    pub per_collection: usize,
    /// Content match of candidates without details (list data only) is scaled by this.
    pub no_detail: f64,
    /// Number of closest seeds for the content match.
    pub knn: usize,
    /// Bayesian prior in votes.
    pub m_votes: f64,
    /// MMR: 1 = pure score, lower = more variety.
    pub lambda: f64,
    /// Detail calls per request.
    pub detail_cap: usize,
    /// Block weights, index = `B_*`.
    pub blocks: [f64; BLOCKS],    /// Weight of the era fit: share of the seeds released within [`ERA_SPAN`] years of the candidate.
    pub w_era: f64,
    /// "Kein Interesse": score loss at cosine 1 to the nearest dismissed titles, 0 at `dismiss_floor`.
    pub w_dismiss: f64,
    pub dismiss_floor: f64,
    /// Mean over this many nearest dismissed titles.
    pub knn_dismiss: usize,
    /// Quality floor: candidates with fewer votes or a lower average rank behind all others.
    pub min_votes: f64,
    pub min_rating: f64,
    /// A seed counts at most this much (a like that is also watched is not worth more than a like).
    pub seed_cap: f64,
}

/// The weighted score parts of one ranked title, for the offline report (`examples/reco_eval.rs`).
#[derive(Debug, Clone, Copy, Default)]
pub struct Why {
    pub content: f64,
    pub votes: f64,
    pub quality: f64,
    pub genre: f64,
    pub era: f64,
    /// Loss by "Kein Interesse" and by the quality floor.
    pub dismiss: f64,
    pub floor: f64,
    /// Index of the nearest seed.
    pub seed: Option<usize>,
}


pub const TUNING: Tuning = Tuning {
    similar: 0.25,
    w_seeds: 0.0,
    w_votes: 0.75,
    votes_pow: 0.0,
    w_quality: 1.5,
    w_genre: 1.0,
    w_content: 3.0,
    w_collection: 0.0,
    per_collection: 3,
    no_detail: 0.5,
    knn: 5,
    m_votes: 200.0,
    lambda: 0.9,
    detail_cap: 150,
    blocks: [0.25, 0.8, 0.6, 0.3, 0.2, 0.6, 0.3, 0.2, 0.2],
    w_era: 0.5,
    w_dismiss: DISMISS_PENALTY,
    dismiss_floor: DISMISS_FLOOR,
    knn_dismiss: 2,
    min_votes: 50.0,
    min_rating: 6.0,
    seed_cap: WEIGHT_LIKE,
};

/// A starting point: something liked or watched.
#[derive(Debug, Clone)]
pub struct Seed {
    pub kind: MediaType,
    pub id: u64,
    pub title: String,
    pub weight: f64,
    /// Liked by hand (a like is only "I like it", never a watch); false for titles that are only watched.
    pub liked: bool,
}

fn rank_factor(rank: usize) -> f64 {
    1.0 / (1.0 + rank as f64 / 10.0)
}

fn results<'a>(v: &'a Value, list: &str) -> &'a [Value] {
    v.get(list)
        .and_then(|r| r.get("results"))
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn year_of(v: &Value) -> Option<i32> {
    ["release_date", "first_air_date"].iter().find_map(|k| v.get(k)?.as_str()?.get(..4)?.parse().ok())
}

fn f64_of(v: &Value, k: &str) -> f64 {
    v.get(k).and_then(Value::as_f64).unwrap_or(0.0)
}

// ---------- pool and cheap score ----------

/// A title from the recommendations/similar lists of the seeds.
struct Cand<'a> {
    item: Item,
    list: &'a Value,
    /// Σ over seeds of the best (seed weight × list weight × rank factor).
    consensus: f64,
    cheap: f64,
    /// Weighted parts of `cheap`: votes, quality, genre, era, loss by the quality floor.
    parts: [f64; 5],
}

struct Pool<'a> {
    cands: Vec<Cand<'a>>,
    /// Share of series among the seeds (by weight).
    tv_share: f64,
}

/// Pool of all seeds' lists without `exclude`, posterless and adult titles, scored from list data only.
fn pool<'a>(seeds: &[(&Seed, &'a Value)], exclude: &HashSet<Key>, t: &Tuning) -> Pool<'a> {
    let weight = |s: &Seed| s.weight.min(t.seed_cap);
    let wmax = seeds.iter().map(|(s, _)| weight(s)).fold(0.0, f64::max);
    let wsum: f64 = seeds.iter().map(|(s, _)| weight(s)).sum();
    let mut genre_share: HashMap<u64, f64> = HashMap::new();
    let mut years: Vec<(i32, f64)> = Vec::new();
    let mut tv = 0.0;
    for (s, v) in seeds {
        for g in genre_ids(v).into_iter().collect::<HashSet<_>>() {
            *genre_share.entry(g).or_default() += weight(s) / wsum;
        }
        if s.kind == MediaType::Tv {
            tv += weight(s);
        }
        if let Some(y) = year_of(v) {
            years.push((y, weight(s)));
        }
    }
    let ysum: f64 = years.iter().map(|y| y.1).sum();
    let yn = ysum / wmax.max(1e-9);
    let mut at: HashMap<Key, usize> = HashMap::new();
    let mut cands: Vec<Cand> = Vec::new();
    for (s, v) in seeds {
        let mut best: HashMap<usize, f64> = HashMap::new();
        for (list, lw) in [("recommendations", 1.0), ("similar", t.similar)] {
            if lw <= 0.0 {
                continue;
            }
            for (rank, r) in results(v, list).iter().enumerate() {
                if r.get("adult").and_then(Value::as_bool) == Some(true) {
                    continue;
                }
                let Some(item) = model::item_from(r, Some(s.kind)) else {
                    continue;
                };
                let key = (item.kind, item.id);
                if item.poster.is_none() || exclude.contains(&key) {
                    continue;
                }
                let i = *at.entry(key).or_insert_with(|| {
                    cands.push(Cand {
                        item,
                        list: r,
                        consensus: 0.0,
                        cheap: 0.0,
                        parts: [0.0; 5],
                    });
                    cands.len() - 1
                });
                let c = weight(s) / wmax.max(1e-9) * lw * rank_factor(rank);
                let b = best.entry(i).or_default();
                *b = b.max(c);
            }
        }
        for (i, c) in best {
            cands[i].consensus += c;
        }
    }
    let max_cons = cands.iter().map(|c| c.consensus).fold(0.0, f64::max);
    let max_votes = cands
        .iter()
        .map(|c| f64_of(c.list, "vote_count"))
        .fold(0.0, f64::max);
    let mean_rating = cands
        .iter()
        .map(|c| f64_of(c.list, "vote_average"))
        .sum::<f64>()
        / cands.len().max(1) as f64;
    for c in &mut cands {
        let votes = f64_of(c.list, "vote_count");
        let rating = f64_of(c.list, "vote_average");
        let wr = (votes * rating + t.m_votes * mean_rating)
            / (votes + t.m_votes).max(1e-9);
        let genres: HashSet<u64> = genre_ids(c.list).into_iter().collect();
        let genre = genres
            .iter()
            .map(|g| genre_share.get(g).copied().unwrap_or(0.0))
            .sum::<f64>()
            / genres.len().max(1) as f64;
        // The era fit is smoothed: with few seeds it stays near 1 for every year.
        let era = match year_of(c.list) {
            _ if ysum <= 0.0 => 1.0,
            Some(y) => {
                let near: f64 = years.iter().filter(|(sy, _)| (sy - y).abs() <= ERA_SPAN).map(|x| x.1).sum();
                ((near / ysum * yn + 1.0) / (ERA_SHARE * yn + 1.0)).min(1.0)
            }
            None => 0.5,
        };
        let low = votes < t.min_votes || rating < t.min_rating;
        c.parts = [
            t.w_votes
                * if t.votes_pow > 0.0 {
                    (votes / max_votes.max(1.0)).powf(t.votes_pow)
                } else {
                    (1.0 + votes).ln() / (1.0 + max_votes).ln().max(1e-9)
                },
            t.w_quality * ((wr - 5.5) / 3.0).clamp(0.0, 1.0),
            t.w_genre * genre,
            t.w_era * era,
            if low { QUALITY_DROP } else { 0.0 },
        ];
        c.cheap = t.w_seeds * (1.0 + c.consensus).ln() / (1.0 + max_cons).ln().max(1e-9) + c.parts[0] + c.parts[1] + c.parts[2] + c.parts[3]
            - c.parts[4];
    }
    Pool {
        cands,
        tv_share: if wsum > 0.0 { tv / wsum } else { 0.0 },
    }
}

/// Order by score, keep `n` of which about `tv_share` are series (the other type fills up if one runs out).
fn split_take(
    order: &[usize],
    is_tv: impl Fn(usize) -> bool,
    tv_share: f64,
    n: usize,
) -> Vec<usize> {
    let n = n.min(order.len());
    let tv_avail = order.iter().filter(|&&i| is_tv(i)).count();
    let tv_n = ((n as f64 * tv_share).round() as usize)
        .min(tv_avail)
        .max(n.saturating_sub(order.len() - tv_avail));
    let mut out: Vec<usize> = order
        .iter()
        .copied()
        .filter(|&i| is_tv(i))
        .take(tv_n)
        .collect();
    out.extend(order.iter().copied().filter(|&i| !is_tv(i)).take(n - tv_n));
    out
}

fn by_score(scores: &[f64], items: &[&Item]) -> Vec<usize> {
    let mut order: Vec<usize> = (0..scores.len()).collect();
    order.sort_by(|&a, &b| {
        scores[b]
            .total_cmp(&scores[a])
            .then(items[a].id.cmp(&items[b].id))
    });
    order
}

/// Candidates worth a detail call (`/{type}/{id}?append_to_response=keywords,credits`), best first.
/// `seeds`: each seed with its TMDB answer including `recommendations` and `similar`.
pub fn pick_for_details(seeds: &[(&Seed, &Value)], exclude: &HashSet<Key>, t: &Tuning) -> Vec<Key> {
    let p = pool(seeds, exclude, t);
    let scores: Vec<f64> = p.cands.iter().map(|c| c.cheap).collect();
    let items: Vec<&Item> = p.cands.iter().map(|c| &c.item).collect();
    let order = by_score(&scores, &items);
    split_take(
        &order,
        |i| items[i].kind == MediaType::Tv,
        p.tv_share,
        t.detail_cap,
    )
    .into_iter()
    .map(|i| (items[i].kind, items[i].id))
    .collect()
}

// ---------- content vectors ----------

type Token = (u8, u64);
type Vector = HashMap<Token, f64>;

fn hash_str(s: &str) -> u64 {
    s.bytes().fold(0xcbf2_9ce4_8422_2325, |h, b| {
        (h ^ u64::from(b)).wrapping_mul(0x100_0000_01b3)
    })
}

fn ids_at(v: &Value, path: &[&str]) -> Vec<u64> {
    let mut cur = v;
    for p in path {
        let Some(n) = cur.get(p) else {
            return Vec::new();
        };
        cur = n;
    }
    cur.as_array()
        .map(|a| {
            a.iter()
                .filter_map(|x| x.get("id").and_then(Value::as_u64))
                .collect()
        })
        .unwrap_or_default()
}

/// Raw term weights of a title (details or a list entry; a list entry only yields genres, language, decade, type).
fn features(v: &Value, kind: MediaType) -> Vec<(Token, f64)> {
    let mut f = Vec::new();
    for g in genre_ids(v) {
        f.push(((B_GENRE, g), 1.0));
    }
    let kws = [
        ids_at(v, &["keywords", "keywords"]),
        ids_at(v, &["keywords", "results"]),
    ]
    .concat();
    for k in kws {
        f.push((
            (B_KEYWORD, k),
            if WEAK_KEYWORDS.contains(&k) { 0.2 } else { 1.0 },
        ));
    }
    if let Some(crew) = v
        .get("credits")
        .and_then(|c| c.get("crew"))
        .and_then(Value::as_array)
    {
        for c in crew
            .iter()
            .filter(|c| c.get("job").and_then(Value::as_str) == Some("Director"))
        {
            if let Some(id) = c.get("id").and_then(Value::as_u64) {
                f.push(((B_DIRECTOR, id), 1.0));
            }
        }
    }
    for id in ids_at(v, &["created_by"]) {
        f.push(((B_DIRECTOR, id), 1.0));
    }
    for (pos, id) in ids_at(v, &["credits", "cast"])
        .into_iter()
        .take(5)
        .enumerate()
    {
        f.push(((B_CAST, id), 1.0 / (1.0 + 0.3 * pos as f64)));
    }
    for id in ids_at(v, &["production_companies"]).into_iter().take(3) {
        f.push(((B_STUDIO, id), 1.0));
    }
    if let Some(id) = v
        .get("belongs_to_collection")
        .and_then(|c| c.get("id"))
        .and_then(Value::as_u64)
    {
        f.push(((B_COLLECTION, id), 1.0));
    }
    if let Some(l) = v.get("original_language").and_then(Value::as_str) {
        f.push(((B_LANG, hash_str(l)), 1.0));
    }
    let date = model::str_of(v, "release_date")
        .or_else(|| model::str_of(v, "first_air_date"))
        .unwrap_or_default();
    if let Some(dec) = date
        .get(..4)
        .and_then(|y| y.parse::<u64>().ok())
        .map(|y| y / 10)
    {
        f.push(((B_DECADE, dec), 1.0));
        f.push(((B_DECADE, dec + 1), 0.5));
        f.push(((B_DECADE, dec - 1), 0.5));
    }
    f.push(((B_TYPE, u64::from(kind == MediaType::Tv)), 1.0));
    f
}

/// TF-IDF over the given corpus, each block L2-normalised and weighted, then the whole vector normalised.
/// Vectors of `corpus`, then of `extra`; the IDF comes from `corpus` alone, so `extra` changes no other vector.
fn vectorize(corpus: &[Vec<(Token, f64)>], extra: &[Vec<(Token, f64)>], blocks: &[f64; BLOCKS]) -> Vec<Vector> {
    let n = corpus.len() as f64;
    let mut df: HashMap<Token, f64> = HashMap::new();
    for doc in corpus {
        for t in doc.iter().map(|(t, _)| *t).collect::<HashSet<_>>() {
            *df.entry(t).or_default() += 1.0;
        }
    }
    corpus
        .iter()
        .chain(extra)
        .map(|doc| {
            let mut v: Vector = HashMap::new();
            for (t, w) in doc {
                let idf = ((n + 1.0) / (df.get(t).copied().unwrap_or(0.0) + 1.0)).ln() + 1.0;
                let e = v.entry(*t).or_default();
                *e = e.max(w * idf);
            }
            let mut norm = [0.0; BLOCKS];
            for ((b, _), x) in &v {
                norm[*b as usize] += x * x;
            }
            for ((b, _), x) in v.iter_mut() {
                *x *= blocks[*b as usize] / norm[*b as usize].sqrt();
            }
            let total = v.values().map(|x| x * x).sum::<f64>().sqrt();
            if total > 0.0 {
                v.values_mut().for_each(|x| *x /= total);
            }
            v
        })
        .collect()
}

fn dot(a: &Vector, b: &Vector) -> f64 {
    let (s, l) = if a.len() <= b.len() { (a, b) } else { (b, a) };
    s.iter().map(|(t, x)| l.get(t).map_or(0.0, |y| x * y)).sum()
}

/// Score loss of a candidate by its nearest dismissed titles: `w_dismiss · max(0, cos − floor) / (1 − floor)`,
/// cos = mean cosine to the `knn_dismiss` nearest ones.
fn dismiss_penalty(v: &Vector, dismissed: &[Vector], t: &Tuning) -> f64 {
    let mut sims: Vec<f64> = dismissed.iter().map(|d| dot(v, d)).collect();
    sims.sort_by(|a, b| b.total_cmp(a));
    let k = t.knn_dismiss.clamp(1, sims.len().max(1));
    let near = sims.iter().take(k).sum::<f64>() / k as f64;
    t.w_dismiss * (near - t.dismiss_floor).max(0.0) / (1.0 - t.dismiss_floor)
}

/// "Für dich": all candidates, best first; the first [`FOR_YOU`] are diversified.
/// `seeds`: each seed with its TMDB answer (`append_to_response=keywords,credits,recommendations,similar`).
/// `details`: TMDB details (with keywords and credits) of the candidates from [`pick_for_details`]; missing
/// ones are scored from list data only.
pub fn for_you(
    seeds: &[(&Seed, &Value)],
    details: &HashMap<Key, &Value>,
    exclude: &HashSet<Key>,
    t: &Tuning,
) -> Vec<Item> {
    for_you_mixed(seeds, details, exclude, &[], t, 0)
}

/// A uniform number in (0, 1) from `x` (splitmix64).
fn unit(x: u64) -> f64 {
    let mut z = x.wrapping_add(0x9e37_79b9_7f4a_7c15);
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^= z >> 31;
    ((z >> 11) as f64 + 0.5) / (1u64 << 53) as f64
}

/// Gumbel-top-k: a weighted draw without replacement of [`MIX_DRAW`] from `pool` (best first), seeded by `mix`.
/// `rel` gets each drawn candidate's perturbed key, so the order within the row changes with the draw too.
fn draw(pool: &[usize], rel: &mut [f64], items: &[&Item], mix: u64) -> Vec<usize> {
    let (lo, hi) = pool.iter().fold((f64::MAX, f64::MIN), |(lo, hi), &i| {
        (lo.min(rel[i]), hi.max(rel[i]))
    });
    let mut keyed: Vec<(usize, f64)> = pool
        .iter()
        .map(|&i| {
            let s = if hi > lo { (rel[i] - lo) / (hi - lo) } else { 1.0 };
            let tv = u64::from(items[i].kind == MediaType::Tv) << 63;
            let u = unit(mix.wrapping_mul(0xd1b5_4a32_d192_ed03) ^ items[i].id.wrapping_mul(0x9e37_79b9_7f4a_7c15) ^ tv);
            (i, s / MIX_TEMP - (-u.ln()).ln())
        })
        .collect();
    keyed.sort_by(|a, b| b.1.total_cmp(&a.1));
    keyed.truncate(MIX_DRAW);
    for &(i, k) in &keyed {
        rel[i] = k;
    }
    keyed.into_iter().map(|(i, _)| i).collect()
}

/// [`for_you`]; with `mix` ≠ 0 the diversified head is drawn (see [`draw`]) from the best [`MIX_POOL`], one
/// draw per `mix`. `mix` = 0 without `dismissed` is exactly [`for_you`]. `dismissed`: TMDB details (keywords,
/// credits) of titles marked "Kein Interesse"; similar candidates lose score ([`dismiss_penalty`]).
pub fn for_you_mixed(
    seeds: &[(&Seed, &Value)],
    details: &HashMap<Key, &Value>,
    exclude: &HashSet<Key>,
    dismissed: &[(MediaType, &Value)],
    t: &Tuning,
    mix: u64,
) -> Vec<Item> {
    ranked(seeds, details, exclude, dismissed, t, mix).into_iter().map(|(i, _)| i).collect()
}

/// [`for_you_mixed`] without a draw, each title with its score parts.
pub fn for_you_explained(
    seeds: &[(&Seed, &Value)],
    details: &HashMap<Key, &Value>,
    exclude: &HashSet<Key>,
    dismissed: &[(MediaType, &Value)],
    t: &Tuning,
) -> Vec<(Item, Why)> {
    ranked(seeds, details, exclude, dismissed, t, 0)
}

fn ranked(
    seeds: &[(&Seed, &Value)],
    details: &HashMap<Key, &Value>,
    exclude: &HashSet<Key>,
    dismissed: &[(MediaType, &Value)],
    t: &Tuning,
    mix: u64,
) -> Vec<(Item, Why)> {
    let p = pool(seeds, exclude, t);
    if p.cands.is_empty() {
        return Vec::new();
    }
    let detail_of = |c: &Cand| details.get(&(c.item.kind, c.item.id)).copied();
    let mut corpus: Vec<Vec<(Token, f64)>> =
        seeds.iter().map(|(s, v)| features(v, s.kind)).collect();
    corpus.extend(
        p.cands
            .iter()
            .map(|c| features(detail_of(c).unwrap_or(c.list), c.item.kind)),
    );
    let extra: Vec<Vec<(Token, f64)>> = dismissed.iter().map(|(kind, v)| features(v, *kind)).collect();
    let vecs = vectorize(&corpus, &extra, &t.blocks);
    let (vecs, dismissed_vecs) = vecs.split_at(corpus.len());
    let (seed_vecs, cand_vecs) = vecs.split_at(seeds.len());
    let wmax = seeds
        .iter()
        .map(|(s, _)| s.weight.min(t.seed_cap))
        .fold(0.0, f64::max)
        .max(1e-9);
    let k = t.knn.max(1);
    let collection_of = |v: &Value| {
        v.get("belongs_to_collection")
            .and_then(|c| c.get("id"))
            .and_then(Value::as_u64)
    };
    let seed_collections: HashSet<u64> =
        seeds.iter().filter_map(|(_, v)| collection_of(v)).collect();
    let scored: Vec<(f64, Why)> = p
        .cands
        .iter()
        .zip(cand_vecs)
        .map(|(c, v)| {
            let mut sims: Vec<(f64, usize)> = seed_vecs
                .iter()
                .zip(seeds)
                .enumerate()
                .map(|(i, (sv, (s, _)))| (dot(v, sv) * s.weight.min(t.seed_cap) / wmax, i))
                .collect();
            sims.sort_by(|a, b| b.0.total_cmp(&a.0));
            let kk = k.min(sims.len()).max(1);
            let content = sims.iter().take(kk).map(|x| x.0).sum::<f64>() / kk as f64;
            let (content, franchise) = match detail_of(c) {
                Some(d) => (
                    content,
                    collection_of(d).is_some_and(|x| seed_collections.contains(&x)),
                ),
                None => (content * t.no_detail, false),
            };
            let dismiss = if dismissed_vecs.is_empty() { 0.0 } else { dismiss_penalty(v, dismissed_vecs, t) };
            let score = c.cheap + t.w_content * content + t.w_collection * f64::from(u8::from(franchise));
            let why = Why {
                content: t.w_content * content,
                votes: c.parts[0],
                quality: c.parts[1],
                genre: c.parts[2],
                era: c.parts[3],
                dismiss,
                floor: c.parts[4],
                seed: sims.first().filter(|x| x.0 > 0.0).map(|x| x.1),
            };
            (if dismissed_vecs.is_empty() { score } else { score - dismiss }, why)
        })
        .collect();
    let scores: Vec<f64> = scored.iter().map(|x| x.0).collect();
    let items: Vec<&Item> = p.cands.iter().map(|c| &c.item).collect();
    let order = by_score(&scores, &items);
    let collection = |i: usize| detail_of(&p.cands[i]).and_then(collection_of);

    // MMR over the best candidates, with a cap per collection and the film/series ratio of the seeds.
    let mut rel = scores.clone();
    let drawn: Vec<usize>;
    let top: &[usize] = if mix == 0 {
        &order[..order.len().min(MMR_POOL)]
    } else {
        drawn = draw(&order[..order.len().min(MIX_POOL)], &mut rel, &items, mix);
        &drawn
    };
    let (lo, hi) = top.iter().fold((f64::MAX, f64::MIN), |(lo, hi), &i| {
        (lo.min(rel[i]), hi.max(rel[i]))
    });
    let norm = |i: usize| {
        if hi > lo {
            (rel[i] - lo) / (hi - lo)
        } else {
            1.0
        }
    };
    let is_tv = |i: usize| items[i].kind == MediaType::Tv;
    let want = FOR_YOU.min(top.len());
    let tv_target = (want as f64 * p.tv_share).round() as usize;
    let mut used = vec![false; scores.len()];
    let mut max_sim = vec![0.0f64; scores.len()];
    let mut per_coll: HashMap<u64, usize> = HashMap::new();
    let mut chosen: Vec<usize> = Vec::new();
    let mut tv_count = 0;
    while chosen.len() < want {
        let open = |i: usize| {
            !used[i]
                && collection(i)
                    .is_none_or(|c| per_coll.get(&c).copied().unwrap_or(0) < t.per_collection)
        };
        let tv_left = top.iter().any(|&i| open(i) && is_tv(i));
        let movie_left = top.iter().any(|&i| open(i) && !is_tv(i));
        let tv_full = tv_count >= tv_target && movie_left;
        let movie_full = chosen.len() - tv_count >= want - tv_target && tv_left;
        let best = top
            .iter()
            .copied()
            .filter(|&i| open(i) && if is_tv(i) { !tv_full } else { !movie_full })
            .map(|i| (i, t.lambda * norm(i) - (1.0 - t.lambda) * max_sim[i]))
            .max_by(|a, b| a.1.total_cmp(&b.1).then(items[b.0].id.cmp(&items[a.0].id)));
        let Some((pick, _)) = best else { break };
        used[pick] = true;
        chosen.push(pick);
        tv_count += usize::from(is_tv(pick));
        if let Some(c) = collection(pick) {
            *per_coll.entry(c).or_default() += 1;
        }
        for &i in top {
            if !used[i] {
                max_sim[i] = max_sim[i].max(dot(&cand_vecs[i], &cand_vecs[pick]));
            }
        }
    }
    chosen.extend(order.iter().copied().filter(|&i| !used[i]));
    chosen.into_iter().map(|i| (items[i].clone(), scored[i].1)).collect()
}

#[derive(Debug, Clone, Serialize)]
pub struct SeedRef {
    #[serde(rename = "type")]
    kind: MediaType,
    id: u64,
    title: String,
    /// The row is "because you liked", not "because you watched".
    liked: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct Row {
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    seed: Option<SeedRef>,
    items: Vec<Item>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Recommendations {
    needs_onboarding: bool,
    rows: Vec<Row>,
    /// A fuller answer is being built right now: ask again shortly.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    updating: bool,
}

/// Builds the rows. `seeds` in seed order with their TMDB answers, `details` as for [`for_you`].
/// `mix` picks the draw of the "For you" row ([`for_you_mixed`]).
pub fn build(
    seeds: &[(&Seed, &Value)],
    details: &HashMap<Key, &Value>,
    exclude: &HashSet<Key>,
    dismissed: &[(MediaType, &Value)],
    mix: u64,
) -> Recommendations {
    if seeds.is_empty() {
        return Recommendations {
            needs_onboarding: true,
            rows: Vec::new(),
            updating: false,
        };
    }
    let mut rows = Vec::new();
    let mut picked = for_you_mixed(seeds, details, exclude, dismissed, &TUNING, mix);
    picked.truncate(FOR_YOU);
    if !picked.is_empty() {
        rows.push(Row {
            kind: "for_you",
            seed: None,
            items: picked,
        });
    }
    // Stable sort keeps the newer seed first among equal weights.
    let mut strongest: Vec<&(&Seed, &Value)> = seeds.iter().collect();
    strongest.sort_by(|a, b| b.0.weight.total_cmp(&a.0.weight));
    let mut because = 0;
    for (seed, v) in strongest {
        if because == BECAUSE_ROWS {
            break;
        }
        let items: Vec<Item> = results(v, "recommendations")
            .iter()
            .filter_map(|r| model::item_from(r, Some(seed.kind)))
            .filter(|i| i.poster.is_some() && !exclude.contains(&(i.kind, i.id)))
            .take(BECAUSE_MAX)
            .collect();
        if items.len() >= BECAUSE_MIN {
            because += 1;
            rows.push(Row {
                kind: "because",
                seed: Some(SeedRef {
                    kind: seed.kind,
                    id: seed.id,
                    title: seed.title.clone(),
                    liked: seed.liked,
                }),
                items,
            });
        }
    }
    Recommendations {
        needs_onboarding: false,
        rows,
        updating: false,
    }
}

/// A finished progress row: type, id, season, episode (0, 0 for a movie).
type Done = (MediaType, u64, u32, u32);

/// The aired episodes of a show from its TMDB details: every season (not the specials) up to the last aired
/// episode. `None` without a last aired episode.
fn aired_of(v: &Value) -> Option<Vec<(u32, u32)>> {
    let num = |v: &Value, k: &str| v.get(k).and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok());
    let last = v.get("last_episode_to_air")?;
    let (ls, le) = (num(last, "season_number")?, num(last, "episode_number")?);
    let mut out = Vec::new();
    for s in v.get("seasons")?.as_array()? {
        let (Some(n), Some(count)) = (num(s, "season_number"), num(s, "episode_count")) else {
            continue;
        };
        if n == 0 || n > ls {
            continue;
        }
        out.extend((1..=if n == ls { le } else { count }).map(|e| (n, e)));
    }
    Some(out)
}

/// "Liked, not watched yet": likes (newest first) without posterless titles and without the watched ones. A movie
/// counts as watched with a finished row, a show once every aired episode is finished; `aired` knows a show's aired
/// episodes when TMDB answered before (else the show stays in).
fn liked_unwatched(
    mut likes: Vec<(Item, i64)>,
    finished: &HashSet<Done>,
    aired: impl Fn(u64) -> Option<Vec<(u32, u32)>>,
    only: Option<MediaType>,
) -> Option<Row> {
    likes.sort_by_key(|l| std::cmp::Reverse(l.1));
    let seen = |i: &Item| match i.kind {
        MediaType::Movie => finished.iter().any(|d| d.0 == MediaType::Movie && d.1 == i.id),
        MediaType::Tv => aired(i.id).is_some_and(|eps| {
            !eps.is_empty() && eps.iter().all(|&(s, e)| finished.contains(&(MediaType::Tv, i.id, s, e)))
        }),
    };
    let items: Vec<Item> = likes
        .into_iter()
        .map(|(i, _)| i)
        .filter(|i| only.is_none_or(|o| o == i.kind) && i.poster.is_some() && !seen(i))
        .take(LIKED_UNWATCHED)
        .collect();
    (!items.is_empty()).then_some(Row {
        kind: "liked_unwatched",
        seed: None,
        items,
    })
}

/// `row` right after "For you" (first without one).
fn with_liked(mut r: Recommendations, row: Option<Row>) -> Recommendations {
    if let Some(row) = row {
        let at = r.rows.iter().position(|x| x.kind == "for_you").map_or(0, |i| i + 1);
        r.rows.insert(at, row);
    }
    r
}

// ---------- cache ----------

/// Seed answers (details with recommendations and similar); the lists change slowly.
const TTL_SEED: Duration = Duration::from_secs(7 * 24 * 60 * 60);
/// Keywords and credits of a candidate barely change.
const TTL_DETAIL: Duration = Duration::from_secs(14 * 24 * 60 * 60);
const SEED_APPEND: &str = "keywords,credits,recommendations,similar";
const DETAIL_APPEND: &str = "keywords,credits";
/// The newest seeds make a quick first answer while the full one is still being fetched.
const QUICK_SEEDS: usize = 20;
/// A request without any earlier answer waits at most this long for the first one.
const FIRST_WAIT: Duration = Duration::from_secs(30);

struct Cached {
    at: Instant,
    /// The seeds (and weights) the answer was built from.
    key: String,
    out: Recommendations,
    /// False for the quick answer from the newest seeds only.
    complete: bool,
    dirty: bool,
}

/// One answer per language and type filter; served at once and rebuilt in the background when outdated.
static CACHE: LazyLock<Mutex<HashMap<String, Cached>>> = LazyLock::new(Default::default);
/// Slots being rebuilt right now.
static RUNNING: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);
/// The last "mix again" number per slot: later requests without one keep showing that draw.
static MIX: LazyLock<Mutex<HashMap<String, u64>>> = LazyLock::new(Default::default);
/// Aired episodes per show, from the seed answers of the last rebuilds (for "liked, not watched yet").
type Episodes = Vec<(u32, u32)>;
static AIRED: LazyLock<Mutex<HashMap<u64, Episodes>>> = LazyLock::new(Default::default);

/// Likes or the watch history changed: the next request gets the old answer and starts a rebuild.
pub fn invalidate() {
    for c in CACHE.lock().unwrap_or_else(|e| e.into_inner()).values_mut() {
        c.dirty = true;
    }
}

struct Running(String);

impl Drop for Running {
    fn drop(&mut self) {
        RUNNING.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0);
    }
}

/// The answer without titles that were liked or watched since it was built, marked while `slot` is rebuilt.
fn without(mut r: Recommendations, exclude: &HashSet<Key>, slot: &str) -> Recommendations {
    r.updating = RUNNING.lock().unwrap_or_else(|e| e.into_inner()).contains(slot);
    for row in &mut r.rows {
        row.items.retain(|i| !exclude.contains(&(i.kind, i.id)));
    }
    r.rows.retain(|row| !row.items.is_empty());
    r
}

fn store(slot: &str, key: &str, out: &Recommendations, complete: bool) {
    CACHE.lock().unwrap_or_else(|e| e.into_inner()).insert(
        slot.to_owned(),
        Cached {
            at: Instant::now(),
            key: key.to_owned(),
            out: out.clone(),
            complete,
            dirty: false,
        },
    );
}

/// The seeds that TMDB answered, with the TMDB title.
fn answered(seeds: &[Seed], fetched: &[ApiResult<Value>]) -> Vec<(Seed, Value)> {
    let mut groups = Vec::new();
    for (seed, v) in seeds.iter().zip(fetched) {
        let Ok(v) = v else { continue };
        if seed.kind == MediaType::Tv
            && let Some(eps) = aired_of(v)
        {
            AIRED.lock().unwrap_or_else(|e| e.into_inner()).insert(seed.id, eps);
        }
        let mut seed = seed.clone();
        let field = if seed.kind == MediaType::Movie { "title" } else { "name" };
        if let Some(name) = model::str_of(v, field)
            && !name.is_empty()
        {
            seed.title = name;
        }
        groups.push((seed, v.clone()));
    }
    groups
}

type Reply = tokio::sync::oneshot::Sender<ApiResult<Recommendations>>;

/// What a rebuild leaves out: liked, watched and dismissed titles, plus the newest dismissed ones for the penalty.
struct Avoid {
    exclude: HashSet<Key>,
    dismissed: Vec<Key>,
}

/// Starts a rebuild of `slot` unless one runs already. `first` gets the first answer (quick or full).
fn spawn_rebuild(
    st: &Arc<AppState>,
    slot: &str,
    key: String,
    seeds: Vec<Seed>,
    avoid: Avoid,
    mix: u64,
    first: Option<Reply>,
) -> bool {
    if !RUNNING.lock().unwrap_or_else(|e| e.into_inner()).insert(slot.to_owned()) {
        return false;
    }
    let guard = Running(slot.to_owned());
    let st = st.clone();
    tokio::spawn(async move {
        // What TMDB recommends hardly changes: expired answers do, their renewal serves the next rebuild.
        crate::tmdb::allow_stale(rebuild(&st, &guard.0, &key, &seeds, &avoid, mix, first)).await;
        drop(guard);
    });
    true
}

/// Fetches every seed (`SEED_APPEND`), then details for the best candidates, and stores the answer.
async fn rebuild(
    st: &AppState,
    slot: &str,
    key: &str,
    seeds: &[Seed],
    avoid: &Avoid,
    mix: u64,
    mut first: Option<Reply>,
) {
    let (exclude, dismissed) = (&avoid.exclude, &avoid.dismissed);
    let started = Instant::now();
    // Owned futures, collected first: borrowing closures inside a spawned task do not compile.
    let jobs: Vec<_> = seeds
        .iter()
        .map(|s| {
            let tmdb = st.tmdb.clone();
            let path = format!("/{}/{}", s.kind.as_str(), s.id);
            async move {
                tmdb.get(&path, &[("append_to_response", SEED_APPEND.to_owned())], Some(TTL_SEED))
                    .await
            }
        })
        .collect();
    let mut stream = futures_util::stream::iter(jobs).buffered(PARALLEL);
    let mut fetched: Vec<ApiResult<Value>> = Vec::with_capacity(seeds.len());
    while let Some(v) = stream.next().await {
        fetched.push(v);
        if fetched.len() == QUICK_SEEDS && seeds.len() > QUICK_SEEDS && first.is_some() {
            let groups = answered(seeds, &fetched);
            if !groups.is_empty() {
                let refs: Vec<(&Seed, &Value)> = groups.iter().map(|(s, v)| (s, v)).collect();
                let out = build(&refs, &HashMap::new(), exclude, &[], mix);
                store(slot, key, &out, false);
                if let Some(tx) = first.take() {
                    let _ = tx.send(Ok(out));
                }
            }
        }
    }
    drop(stream);
    let groups = answered(seeds, &fetched);
    if groups.is_empty() {
        // TMDB unreachable (or no token): report it instead of caching an empty answer.
        if let (Some(tx), Some(Err(e))) = (first.take(), fetched.into_iter().next()) {
            let _ = tx.send(Err(e));
        }
        return;
    }
    let refs: Vec<(&Seed, &Value)> = groups.iter().map(|(s, v)| (s, v)).collect();
    let picks = pick_for_details(&refs, exclude, &TUNING);
    let jobs: Vec<_> = picks
        .iter()
        .chain(dismissed)
        .map(|&(kind, id)| {
            let tmdb = st.tmdb.clone();
            let path = format!("/{}/{}", kind.as_str(), id);
            async move {
                let v = tmdb
                    .get(&path, &[("append_to_response", DETAIL_APPEND.to_owned())], Some(TTL_DETAIL))
                    .await;
                ((kind, id), v)
            }
        })
        .collect();
    let fetched: Vec<(Key, ApiResult<Value>)> =
        futures_util::stream::iter(jobs).buffered(PARALLEL).collect().await;
    let (fetched, fetched_dismissed) = fetched.split_at(picks.len());
    let details: HashMap<Key, &Value> = fetched
        .iter()
        .filter_map(|(k, v)| v.as_ref().ok().map(|v| (*k, v)))
        .collect();
    let dismissed_details: Vec<(MediaType, &Value)> =
        fetched_dismissed.iter().filter_map(|((kind, _), v)| v.as_ref().ok().map(|v| (*kind, v))).collect();
    let out = build(&refs, &details, exclude, &dismissed_details, mix);
    eprintln!(
        "recommendations: {} seeds, {} details in {} ms",
        groups.len(),
        details.len(),
        started.elapsed().as_millis()
    );
    store(slot, key, &out, true);
    if let Some(tx) = first.take() {
        let _ = tx.send(Ok(out));
    }
}

// ---------- handlers ----------

pub async fn likes_list(State(st): St) -> ApiResult<Json<Vec<Item>>> {
    Ok(Json(
        st.db
            .cards_dated(Cards::Likes)?
            .into_iter()
            .map(|(i, _)| i)
            .collect(),
    ))
}

pub async fn like_put(
    State(st): St,
    Path((ty, id)): Path<(String, String)>,
    body: Bytes,
) -> ApiResult<StatusCode> {
    let kind = media_type(&ty)?;
    let id = numeric_id(&id)?;
    let mut item: Item = serde_json::from_slice(&body)
        .map_err(|e| ApiError::bad_request(format!("invalid Item body: {e}")))?;
    item.kind = kind;
    item.id = id;
    item.clean();
    st.db.card_put(Cards::Likes, &item)?;
    invalidate();
    Ok(StatusCode::NO_CONTENT)
}

pub async fn like_delete(
    State(st): St,
    Path((ty, id)): Path<(String, String)>,
) -> ApiResult<StatusCode> {
    let kind = media_type(&ty)?;
    let id = numeric_id(&id)?;
    st.db.card_delete(Cards::Likes, kind, id)?;
    invalidate();
    Ok(StatusCode::NO_CONTENT)
}

/// `GET /api/dismissed`: titles marked "Kein Interesse", newest first.
pub async fn dismissed_list(State(st): St) -> ApiResult<Json<Vec<Item>>> {
    Ok(Json(st.db.cards_dated(Cards::Dismissed)?.into_iter().map(|(i, _)| i).collect()))
}

/// `PUT /api/dismissed/{type}/{id}` (body: the Item): never recommended again, similar titles rank lower.
pub async fn dismiss_put(State(st): St, Path((ty, id)): Path<(String, String)>, body: Bytes) -> ApiResult<StatusCode> {
    let kind = media_type(&ty)?;
    let id = numeric_id(&id)?;
    let mut item: Item =
        serde_json::from_slice(&body).map_err(|e| ApiError::bad_request(format!("invalid Item body: {e}")))?;
    item.kind = kind;
    item.id = id;
    item.clean();
    st.db.card_put(Cards::Dismissed, &item)?;
    invalidate();
    Ok(StatusCode::NO_CONTENT)
}

/// `DELETE /api/dismissed/{type}/{id}`: takes "Kein Interesse" back.
pub async fn dismiss_delete(State(st): St, Path((ty, id)): Path<(String, String)>) -> ApiResult<StatusCode> {
    let kind = media_type(&ty)?;
    let id = numeric_id(&id)?;
    st.db.card_delete(Cards::Dismissed, kind, id)?;
    invalidate();
    Ok(StatusCode::NO_CONTENT)
}

fn decay(age_ms: i64) -> f64 {
    let days = age_ms.max(0) as f64 / 86_400_000.0;
    0.5f64.powf(days / HALF_LIFE_DAYS).max(0.25)
}

fn genre_ids(v: &Value) -> Vec<u64> {
    if let Some(a) = v.get("genre_ids").and_then(Value::as_array) {
        return a.iter().filter_map(Value::as_u64).collect();
    }
    v.get("genres")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|g| g.get("id").and_then(Value::as_u64))
                .collect()
        })
        .unwrap_or_default()
}

pub async fn recommendations(State(st): St, Query(q): Params) -> ApiResult<Json<Recommendations>> {
    let only = q.get("type").map(|t| media_type(t)).transpose()?;
    let refresh = q
        .get("refresh")
        .map(|r| r.parse::<u64>().map_err(|_| ApiError::bad_request("refresh must be a number".to_owned())))
        .transpose()?;
    let now = now_ms();

    // Merge likes and progress per title: weights add up, the newest time counts.
    let mut seeds: HashMap<(MediaType, u64), (String, f64, i64, bool)> = HashMap::new();
    let mut exclude: HashSet<(MediaType, u64)> = HashSet::new();
    let likes = st.db.cards_dated(Cards::Likes)?;
    // "Kein Interesse": never shown; the newest ones also rank similar titles lower (see `dismiss_penalty`)
    let dismissed: Vec<Key> = st
        .db
        .cards_dated(Cards::Dismissed)?
        .into_iter()
        .map(|(i, _)| (i.kind, i.id))
        .collect();
    exclude.extend(dismissed.iter().copied());
    let dismissed: Vec<Key> = dismissed.into_iter().take(DISMISS_MAX).collect();
    let mut finished: HashSet<Done> = HashSet::new();
    for (item, at) in likes.iter().cloned() {
        exclude.insert((item.kind, item.id));
        let e = seeds
            .entry((item.kind, item.id))
            .or_insert((item.title.clone(), 0.0, at, true));
        e.1 += WEIGHT_LIKE;
        e.3 = true;
        e.2 = e.2.max(at);
    }
    let mut watched: HashMap<(MediaType, u64), (String, bool, i64)> = HashMap::new();
    for r in st.db.progress_all()? {
        let k = (r.key.kind, r.key.id);
        exclude.insert(k);
        if r.finished {
            finished.insert((r.key.kind, r.key.id, r.key.season, r.key.episode));
        }
        let e = watched
            .entry(k)
            .or_insert((r.meta.item.title.clone(), false, r.updated_at));
        e.1 |= r.finished;
        e.2 = e.2.max(r.updated_at);
    }
    for (k, (title, finished, at)) in watched {
        let w = if finished {
            WEIGHT_FINISHED
        } else {
            WEIGHT_STARTED
        };
        let e = seeds.entry(k).or_insert((title, 0.0, at, false));
        e.1 += w * decay(now - at);
        e.2 = e.2.max(at);
    }
    let seeds: Vec<Seed> = {
        let mut v: Vec<_> = seeds
            .into_iter()
            .filter(|((kind, _), _)| only.is_none_or(|o| o == *kind))
            .collect();
        // likes first, so the cap and the quick first answer keep the strongest signal
        v.sort_by(|a, b| b.1.3.cmp(&a.1.3).then(b.1.2.cmp(&a.1.2)).then(a.0.1.cmp(&b.0.1)));
        v.truncate(MAX_SEEDS);
        v.into_iter()
            .map(|((kind, id), (title, weight, _, liked))| Seed {
                kind,
                id,
                title,
                weight,
                liked,
            })
            .collect()
    };

    let lang = st.tmdb.language();
    let slot = format!("{lang}|{}", only.map_or("all", MediaType::as_str));
    // a new number rebuilds with a new draw; later requests without one keep it
    let mix = {
        let mut m = MIX.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(n) = refresh {
            m.insert(slot.clone(), n);
        }
        m.get(&slot).copied().unwrap_or(0)
    };
    // a show's aired episodes: a fresh TMDB answer from the cache (a show marked as watched asked it), else the seeds'
    let liked = liked_unwatched(
        likes,
        &finished,
        |id| {
            st.tmdb
                .cached_in(&lang, &format!("/tv/{id}"))
                .and_then(|v| aired_of(&v))
                .or_else(|| AIRED.lock().unwrap_or_else(|e| e.into_inner()).get(&id).cloned())
        },
        only,
    );
    let key = seeds
        .iter()
        .map(|s| format!("{}:{}:{:.1}", s.kind.as_str(), s.id, s.weight))
        .chain(dismissed.iter().map(|(kind, id)| format!("x{}:{id}", kind.as_str())))
        .chain([format!("mix:{mix}")])
        .collect::<Vec<_>>()
        .join(",");
    if seeds.is_empty() {
        return Ok(Json(build(&[], &HashMap::new(), &exclude, &[], 0)));
    }
    let cached = CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&slot)
        .map(|c| {
            let current = c.key == key && c.complete && !c.dirty && c.at.elapsed() < CACHE_TTL;
            (c.out.clone(), current)
        });
    match cached {
        Some((out, true)) => Ok(Json(with_liked(out, liked))),
        Some((out, false)) => {
            spawn_rebuild(&st, &slot, key, seeds, Avoid { exclude: exclude.clone(), dismissed }, mix, None);
            Ok(Json(with_liked(without(out, &exclude, &slot), liked)))
        }
        None => {
            let (tx, rx) = tokio::sync::oneshot::channel();
            if spawn_rebuild(&st, &slot, key, seeds, Avoid { exclude: exclude.clone(), dismissed }, mix, Some(tx))
                && let Ok(Ok(r)) = tokio::time::timeout(FIRST_WAIT, rx).await
            {
                return r.map(|out| Json(with_liked(without(out, &exclude, &slot), liked)));
            }
            // Another request is building the first answer: wait for it.
            let until = Instant::now() + FIRST_WAIT;
            while Instant::now() < until {
                if let Some(c) = CACHE.lock().unwrap_or_else(|e| e.into_inner()).get(&slot) {
                    return Ok(Json(with_liked(without(c.out.clone(), &exclude, &slot), liked)));
                }
                if !RUNNING.lock().unwrap_or_else(|e| e.into_inner()).contains(&slot) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            Err(ApiError::bad_gateway("recommendations are not ready, try again"))
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn seed(kind: MediaType, id: u64) -> Seed {
        Seed {
            kind,
            id,
            title: format!("s{id}"),
            weight: 3.0,
            liked: true,
        }
    }
    /// A list entry; same data for every id unless changed.
    fn entry(id: u64, genres: &[u64], votes: u64) -> Value {
        json!({
            "id": id, "title": format!("t{id}"), "name": format!("t{id}"), "poster_path": "/x.jpg",
            "genre_ids": genres, "vote_count": votes, "vote_average": 7.0, "popularity": 10.0,
            "original_language": "en", "release_date": "2010-01-01", "first_air_date": "2010-01-01"
        })
    }
    fn answer(genres: &[u64], recs: Vec<Value>, similar: Vec<Value>) -> Value {
        let g: Vec<Value> = genres.iter().map(|g| json!({"id": g})).collect();
        json!({"genres": g, "recommendations": {"results": recs}, "similar": {"results": similar}})
    }
    fn ids(v: &[Item]) -> Vec<u64> {
        v.iter().map(|i| i.id).collect()
    }
    fn pairs<'a>(s: &'a [Seed], v: &'a [Value]) -> Vec<(&'a Seed, &'a Value)> {
        s.iter().zip(v).collect()
    }
    const NONE: &[u64] = &[];

    #[test]
    fn well_known_ranks_first() {
        let s = [seed(MediaType::Movie, 1), seed(MediaType::Movie, 2)];
        // 30 is very well known; 10 and 20 are not.
        let v = [
            answer(
                &[28],
                vec![entry(20, &[28], 100), entry(10, &[28], 100)],
                vec![],
            ),
            answer(
                &[28],
                vec![entry(30, &[28], 50_000), entry(10, &[28], 100)],
                vec![],
            ),
        ];
        let r = ids(&for_you(
            &pairs(&s, &v),
            &HashMap::new(),
            &HashSet::new(),
            &TUNING,
        ));
        assert_eq!(r.len(), 3);
        assert_eq!(r[0], 30);
    }

    #[test]
    fn excluded_posterless_and_adult_are_dropped() {
        let s = [seed(MediaType::Movie, 1)];
        let mut no_poster = entry(11, &[28], 10);
        no_poster["poster_path"] = Value::Null;
        let mut adult = entry(12, &[28], 10);
        adult["adult"] = json!(true);
        let v = [answer(
            &[28],
            vec![entry(10, &[28], 10), no_poster, adult],
            vec![entry(13, &[28], 10)],
        )];
        let exclude = HashSet::from([(MediaType::Movie, 10)]);
        let r = ids(&for_you(&pairs(&s, &v), &HashMap::new(), &exclude, &TUNING));
        assert_eq!(r, vec![13]);
    }

    /// Seed 1 points at 10, 20 and 30 (20 a bit better known); 10 and 20 differ only in keywords and director.
    fn dismiss_setup() -> ([Seed; 1], [Value; 1], [Value; 2]) {
        let s = [seed(MediaType::Movie, 1)];
        let v = [answer(
            &[18],
            vec![entry(20, &[18], 1000), entry(10, &[18], 900), entry(30, &[18], 500)],
            vec![],
        )];
        let detail = |kw: [u64; 2], director: u64| {
            json!({"genres": [{"id": 18}], "keywords": {"keywords": [{"id": kw[0]}, {"id": kw[1]}]},
                   "credits": {"crew": [{"id": director, "job": "Director"}], "cast": []},
                   "original_language": "en", "release_date": "2010-01-01"})
        };
        (s, v, [detail([8, 9], 78), detail([5, 6], 77)])
    }

    #[test]
    fn dismissed_title_never_shows_and_similar_ones_sink() {
        let (s, v, [d10, d20]) = dismiss_setup();
        let details = HashMap::from([((MediaType::Movie, 10), &d10), ((MediaType::Movie, 20), &d20)]);
        let p = pairs(&s, &v);
        let none = ids(&for_you(&p, &details, &HashSet::new(), &TUNING));
        assert_eq!(&none[..2], [20, 10]);
        // title 99 is dismissed and looks just like 20: 20 drops behind 10
        let d99 = d20.clone();
        let r = ids(&for_you_mixed(&p, &details, &HashSet::new(), &[(MediaType::Movie, &d99)], &TUNING, 0));
        assert_eq!(&r[..2], [10, 20]);
        // the dismissed title itself is gone from "for you" and "because"
        let ex = HashSet::from([(MediaType::Movie, 20)]);
        let out = build(&p, &details, &ex, &[(MediaType::Movie, &d20)], 0);
        assert!(out.rows.iter().all(|row| row.items.iter().all(|i| i.id != 20)));
        assert!(!ids(&for_you_mixed(&p, &details, &ex, &[(MediaType::Movie, &d20)], &TUNING, 3)).contains(&20));
    }

    #[test]
    fn unrelated_dismissal_changes_nothing() {
        let (s, v, [d10, d20]) = dismiss_setup();
        let details = HashMap::from([((MediaType::Movie, 10), &d10), ((MediaType::Movie, 20), &d20)]);
        let p = pairs(&s, &v);
        let far = json!({"genres": [{"id": 99}], "keywords": {"keywords": [{"id": 4242}]},
                         "credits": {"crew": [{"id": 4343, "job": "Director"}], "cast": []},
                         "original_language": "ja", "release_date": "1960-01-01"});
        let base = ids(&for_you(&p, &details, &HashSet::new(), &TUNING));
        let with = ids(&for_you_mixed(&p, &details, &HashSet::new(), &[(MediaType::Tv, &far)], &TUNING, 0));
        assert_eq!(base, with);
    }

    #[test]
    fn details_decide_between_equal_candidates() {
        let s = [seed(MediaType::Movie, 1)];
        let mut v = [answer(
            &[16],
            vec![entry(10, &[16], 100), entry(20, &[16], 100)],
            vec![],
        )];
        let shared = json!({"keywords": {"keywords": [{"id": 5}, {"id": 6}]}, "credits": {"crew": [{"id": 77, "job": "Director"}], "cast": []}});
        v[0]["keywords"] = shared["keywords"].clone();
        v[0]["credits"] = shared["credits"].clone();
        let mut d20 = entry(20, &[16], 100);
        d20["keywords"] = shared["keywords"].clone();
        d20["credits"] = shared["credits"].clone();
        let d10 = json!({"genres": [{"id": 16}], "keywords": {"keywords": [{"id": 9}]}, "original_language": "en", "release_date": "2010-01-01"});
        let details = HashMap::from([
            ((MediaType::Movie, 10), &d10),
            ((MediaType::Movie, 20), &d20),
        ]);
        let r = ids(&for_you(&pairs(&s, &v), &details, &HashSet::new(), &TUNING));
        assert_eq!(r, vec![20, 10]);
    }

    #[test]
    fn collection_is_capped() {
        let n = TUNING.per_collection as u64 + 1;
        let s = [seed(MediaType::Movie, 1)];
        let v = [answer(
            &[12],
            (1..=n + 1)
                .map(|i| entry(i * 10, &[12], 1000 - i))
                .collect(),
            vec![],
        )];
        let d: Vec<Value> = (1..=n)
            .map(|i| json!({"genres": [{"id": 12}], "belongs_to_collection": {"id": 99}, "id": i * 10}))
            .collect();
        let details: HashMap<Key, &Value> = d
            .iter()
            .zip(1..=n)
            .map(|(x, i)| ((MediaType::Movie, i * 10), x))
            .collect();
        let r = ids(&for_you(&pairs(&s, &v), &details, &HashSet::new(), &TUNING));
        assert_eq!(r.len() as u64, n + 1);
        assert_eq!(
            *r.last().unwrap(),
            n * 10,
            "one title too many of the collection goes behind the row: {r:?}"
        );
    }

    #[test]
    fn films_and_series_follow_the_seeds() {
        let s = [
            seed(MediaType::Movie, 1),
            seed(MediaType::Movie, 2),
            seed(MediaType::Movie, 3),
            seed(MediaType::Tv, 4),
        ];
        let films: Vec<Value> = (100..160).map(|i| entry(i, &[28], 5000)).collect();
        let shows: Vec<Value> = (200..260).map(|i| entry(i, &[28], 10)).collect();
        let v = [
            answer(&[28], films.clone(), vec![]),
            answer(&[28], films.clone(), vec![]),
            answer(&[28], films, vec![]),
            answer(&[28], shows, vec![]),
        ];
        let p = pairs(&s, &v);
        let r = for_you(&p, &HashMap::new(), &HashSet::new(), &TUNING);
        assert_eq!(
            r[..FOR_YOU]
                .iter()
                .filter(|i| i.kind == MediaType::Tv)
                .count(),
            10
        );
        let picks = pick_for_details(
            &p,
            &HashSet::new(),
            &Tuning {
                detail_cap: 20,
                ..TUNING
            },
        );
        assert_eq!(picks.len(), 20);
        assert_eq!(picks.iter().filter(|k| k.0 == MediaType::Tv).count(), 5);
    }

    #[test]
    fn empty_needs_onboarding() {
        let r = build(&[], &HashMap::new(), &HashSet::new(), &[], 0);
        assert!(r.needs_onboarding);
        assert!(r.rows.is_empty());
    }

    #[test]
    fn rows_for_you_and_because() {
        let s = [seed(MediaType::Movie, 1), seed(MediaType::Movie, 2)];
        let v = [
            answer(
                &[28],
                (100..125).map(|i| entry(i, &[28], 10)).collect(),
                vec![],
            ),
            answer(
                &[28],
                (200..203).map(|i| entry(i, &[28], 10)).collect(),
                vec![entry(300, NONE, 1)],
            ),
        ];
        let r = build(&pairs(&s, &v), &HashMap::new(), &HashSet::new(), &[], 0);
        assert!(!r.needs_onboarding);
        let kinds: Vec<&str> = r.rows.iter().map(|r| r.kind).collect();
        // Seed 2 has too few recommendations for its own row.
        assert_eq!(kinds, vec!["for_you", "because"]);
        assert_eq!(r.rows[0].items.len(), 29);
        assert_eq!(r.rows[1].items.len(), BECAUSE_MAX);
        assert_eq!(r.rows[1].seed.as_ref().unwrap().id, 1);
    }

    #[test]
    fn mix_draws_again_and_zero_is_today() {
        let s = [seed(MediaType::Movie, 1)];
        // 150 candidates, better ones (more votes) first
        let v = [answer(
            &[28],
            (100..250).map(|i| entry(i, &[28], 10_000 - i * 30)).collect(),
            vec![],
        )];
        let p = pairs(&s, &v);
        let (d, ex) = (HashMap::new(), HashSet::new());
        let head = |mix: u64| ids(&for_you_mixed(&p, &d, &ex, &[], &TUNING, mix)[..FOR_YOU]);
        assert_eq!(head(0), ids(&for_you(&p, &d, &ex, &TUNING)[..FOR_YOU]));
        assert_eq!(head(7), head(7));
        assert_ne!(head(7), head(8));
        assert_ne!(head(7), head(0));
        // the draw comes from the best MIX_POOL and keeps the best ones more often than not
        let best: HashSet<u64> = head(0).into_iter().take(10).collect();
        let mut kept = 0;
        for mix in 1..=20 {
            let h = head(mix);
            assert!(h.iter().all(|&id| id < 100 + MIX_POOL as u64));
            kept += h.iter().filter(|id| best.contains(id)).count();
        }
        assert!(kept > 20 * 10 / 2, "best kept {kept} of 200");
        // build passes the draw on; the row is complete either way
        let r = build(&p, &d, &ex, &[], 7);
        assert_eq!(ids(&r.rows[0].items), head(7));
    }

    #[test]
    fn liked_unwatched_drops_watched_and_keeps_order() {
        let item = |kind, id, poster: bool| Item {
            id,
            kind,
            title: format!("t{id}"),
            year: None,
            poster: poster.then(|| "/p.jpg".to_owned()),
            backdrop: None,
            rating: None,
            overview: String::new(),
        };
        let likes = vec![
            (item(MediaType::Movie, 1, true), 10), // watched
            (item(MediaType::Movie, 2, true), 30),
            (item(MediaType::Tv, 3, true), 20), // all aired episodes finished
            (item(MediaType::Tv, 4, true), 40), // one episode left
            (item(MediaType::Tv, 5, true), 5),  // aired episodes unknown: stays
            (item(MediaType::Movie, 6, false), 50), // no poster
        ];
        let finished: HashSet<Done> = [
            (MediaType::Movie, 1, 0, 0),
            (MediaType::Tv, 3, 1, 1),
            (MediaType::Tv, 3, 1, 2),
            (MediaType::Tv, 4, 1, 1),
            (MediaType::Tv, 5, 1, 1),
        ]
        .into();
        let show = json!({"last_episode_to_air": {"season_number": 1, "episode_number": 2},
            "seasons": [{"season_number": 0, "episode_count": 3}, {"season_number": 1, "episode_count": 8}]});
        let aired = |id: u64| (id == 3 || id == 4).then(|| aired_of(&show).unwrap_or_default());
        let row = liked_unwatched(likes.clone(), &finished, aired, None).unwrap();
        assert_eq!(row.kind, "liked_unwatched");
        assert_eq!(ids(&row.items), vec![4, 2, 5]);
        let movies = liked_unwatched(likes, &finished, aired, Some(MediaType::Movie)).unwrap();
        assert_eq!(ids(&movies.items), vec![2]);
        // right after "For you"
        let r = Recommendations {
            needs_onboarding: false,
            rows: vec![
                Row { kind: "for_you", seed: None, items: vec![] },
                Row { kind: "because", seed: None, items: vec![] },
            ],
            updating: false,
        };
        let kinds: Vec<&str> = with_liked(r, Some(movies)).rows.iter().map(|r| r.kind).collect();
        assert_eq!(kinds, vec!["for_you", "liked_unwatched", "because"]);
    }

    #[test]
    fn older_watching_counts_less() {
        assert!((decay(0) - 1.0).abs() < 1e-9);
        assert!(decay(120 * 86_400_000) < 0.51);
        assert!(decay(10_000 * 86_400_000) >= 0.25);
    }

    #[test]
    fn era_of_the_seeds_beats_fame() {
        // eight seeds from 2012; 10 is older and better known, 20 is from the seeds' years
        let s: Vec<Seed> = (1..=8).map(|i| seed(MediaType::Movie, i)).collect();
        let mut old = entry(10, &[28], 20_000);
        old["release_date"] = json!("1975-01-01");
        let mut new = entry(20, &[28], 5_000);
        new["release_date"] = json!("2012-01-01");
        let mut a = answer(&[28], vec![old, new], vec![]);
        a["release_date"] = json!("2012-05-01");
        let v = vec![a; 8];
        let p = pairs(&s, &v);
        let first = |t: &Tuning| for_you(&p, &HashMap::new(), &HashSet::new(), t)[0].id;
        assert_eq!(first(&Tuning { w_content: 0.0, ..TUNING }), 20);
        assert_eq!(first(&Tuning { w_content: 0.0, w_era: 0.0, ..TUNING }), 10);
        assert_eq!(first(&TUNING), 20);
    }

    #[test]
    fn weak_titles_rank_behind_all_others() {
        let s = [seed(MediaType::Movie, 1)];
        // 10 has hardly any votes, 20 is well known but badly rated
        let mut bad = entry(20, &[28], 50_000);
        bad["vote_average"] = json!(5.0);
        let v = [answer(&[28], vec![entry(10, &[28], 20), bad, entry(30, &[28], 300)], vec![])];
        let r = for_you_explained(&pairs(&s, &v), &HashMap::new(), &HashSet::new(), &[], &TUNING);
        assert_eq!(r.len(), 3);
        assert_eq!(r[0].0.id, 30);
        assert!(r[0].1.floor <= 0.0 && r[1].1.floor > 0.0 && r[2].1.floor > 0.0);
        // without the floor (and the rating) the well-known one leads
        let open = Tuning { min_votes: 0.0, min_rating: 0.0, w_quality: 0.0, ..TUNING };
        assert_eq!(for_you(&pairs(&s, &v), &HashMap::new(), &HashSet::new(), &open)[0].id, 20);
    }

    #[test]
    fn explained_matches_the_row_and_shows_the_dismissal() {
        let (s, v, [d10, d20]) = dismiss_setup();
        let details = HashMap::from([((MediaType::Movie, 10), &d10), ((MediaType::Movie, 20), &d20)]);
        let p = pairs(&s, &v);
        let d99 = d20.clone();
        let gone = [(MediaType::Movie, &d99)];
        let why = for_you_explained(&p, &details, &HashSet::new(), &gone, &TUNING);
        let row = for_you_mixed(&p, &details, &HashSet::new(), &gone, &TUNING, 0);
        assert_eq!(why.iter().map(|w| w.0.id).collect::<Vec<_>>(), ids(&row));
        let of = |id: u64| why.iter().find(|w| w.0.id == id).expect("ranked").1;
        assert!(of(20).dismiss > of(10).dismiss);
        assert_eq!(of(20).seed, Some(0));
    }

    #[test]
    fn a_watched_like_counts_like_a_like() {
        // seed 1 is liked and watched, seed 2 is only liked
        let mut s = [seed(MediaType::Movie, 1), seed(MediaType::Movie, 2)];
        s[0].weight = WEIGHT_LIKE + WEIGHT_FINISHED;
        let v = [
            answer(&[28], vec![entry(10, &[28], 100)], vec![]),
            answer(&[35], vec![entry(20, &[35], 100)], vec![]),
        ];
        let p = pairs(&s, &v);
        let genre = |t: &Tuning| {
            let r = for_you_explained(&p, &HashMap::new(), &HashSet::new(), &[], t);
            let of = |id: u64| r.iter().find(|w| w.0.id == id).expect("ranked").1.genre;
            of(10) - of(20)
        };
        assert!(genre(&TUNING).abs() < 1e-9);
        assert!(genre(&Tuning { seed_cap: f64::INFINITY, ..TUNING }) > 0.01);
    }
}

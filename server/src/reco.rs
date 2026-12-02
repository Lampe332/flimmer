//! Personal recommendations from likes and watch progress ("Für dich", "Weil du X mochtest").

use std::{
    collections::{HashMap, HashSet},
    sync::{LazyLock, Mutex},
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
    api::{Params, St, media_type, numeric_id},
    db::{Cards, now_ms},
    error::{ApiError, ApiResult},
    model::{self, Item, MediaType},
    tmdb::TTL_TITLE,
};

const WEIGHT_LIKE: f64 = 3.0;
const WEIGHT_FINISHED: f64 = 2.0;
const WEIGHT_STARTED: f64 = 1.0;
const MAX_SEEDS: usize = 20;
const PARALLEL: usize = 6;
const FOR_YOU: usize = 40;
const BECAUSE_ROWS: usize = 3;
const BECAUSE_MIN: usize = 6;
const BECAUSE_MAX: usize = 20;
/// Bonus for a candidate genre that every seed shares; scaled by how common the genre is among seeds.
const GENRE_BONUS: f64 = 0.6;
/// Watching counts half after this many days.
const HALF_LIFE_DAYS: f64 = 120.0;
const CACHE_TTL: Duration = Duration::from_secs(6 * 60 * 60);

/// A starting point: something liked or watched.
#[derive(Debug, Clone)]
pub struct Seed {
    pub kind: MediaType,
    pub id: u64,
    pub title: String,
    pub weight: f64,
    pub genres: Vec<u64>,
    /// Liked by hand (a like is only "I like it", never a watch); false for titles that are only watched.
    pub liked: bool,
}

/// A TMDB recommendation of one seed, in TMDB order.
#[derive(Debug, Clone)]
pub struct Candidate {
    pub item: Item,
    pub genres: Vec<u64>,
}

fn rank_factor(rank: usize) -> f64 {
    1.0 / (1.0 + rank as f64 / 10.0)
}

fn keep(c: &Candidate, exclude: &HashSet<(MediaType, u64)>) -> bool {
    c.item.poster.is_some() && !exclude.contains(&(c.item.kind, c.item.id))
}

/// Scores every candidate: Σ seed weight × rank factor, plus a bonus for genres common among the seeds.
/// Liked/watched titles (`exclude`) and titles without a poster are dropped. Best first.
pub fn score(
    groups: &[(Seed, Vec<Candidate>)],
    exclude: &HashSet<(MediaType, u64)>,
) -> Vec<(Item, f64)> {
    let total: f64 = groups.iter().map(|(s, _)| s.weight).sum();
    let mut share: HashMap<u64, f64> = HashMap::new();
    if total > 0.0 {
        for (s, _) in groups {
            for g in s.genres.iter().collect::<HashSet<_>>() {
                *share.entry(*g).or_default() += s.weight / total;
            }
        }
    }
    let mut acc: HashMap<(MediaType, u64), (Item, f64, Vec<u64>)> = HashMap::new();
    for (seed, cands) in groups {
        for (rank, c) in cands.iter().enumerate() {
            if !keep(c, exclude) {
                continue;
            }
            let e = acc
                .entry((c.item.kind, c.item.id))
                .or_insert_with(|| (c.item.clone(), 0.0, c.genres.clone()));
            e.1 += seed.weight * rank_factor(rank);
        }
    }
    let mut out: Vec<(Item, f64)> = acc
        .into_values()
        .map(|(item, base, genres)| {
            let bonus: f64 = genres
                .iter()
                .collect::<HashSet<_>>()
                .into_iter()
                .map(|g| share.get(g).copied().unwrap_or(0.0))
                .sum();
            (item, base + GENRE_BONUS * bonus)
        })
        .collect();
    out.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.id.cmp(&b.0.id)));
    out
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
}

/// Builds the rows from fetched candidates. `groups` are in seed order (strongest seeds first is not required).
pub fn build(
    groups: &[(Seed, Vec<Candidate>)],
    exclude: &HashSet<(MediaType, u64)>,
) -> Recommendations {
    if groups.is_empty() {
        return Recommendations {
            needs_onboarding: true,
            rows: Vec::new(),
        };
    }
    let mut rows = Vec::new();
    let for_you: Vec<Item> = score(groups, exclude)
        .into_iter()
        .take(FOR_YOU)
        .map(|(i, _)| i)
        .collect();
    if !for_you.is_empty() {
        rows.push(Row {
            kind: "for_you",
            seed: None,
            items: for_you,
        });
    }
    // Stable sort keeps the newer seed first among equal weights.
    let mut strongest: Vec<&(Seed, Vec<Candidate>)> = groups.iter().collect();
    strongest.sort_by(|a, b| b.0.weight.total_cmp(&a.0.weight));
    let mut because = 0;
    for (seed, cands) in strongest {
        if because == BECAUSE_ROWS {
            break;
        }
        let items: Vec<Item> = cands
            .iter()
            .filter(|c| keep(c, exclude))
            .take(BECAUSE_MAX)
            .map(|c| c.item.clone())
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
    }
}

// ---------- cache ----------

static CACHE: LazyLock<Mutex<HashMap<String, (Instant, Recommendations)>>> =
    LazyLock::new(Default::default);

/// Likes or the watch history changed.
pub fn invalidate() {
    CACHE.lock().unwrap_or_else(|e| e.into_inner()).clear();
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
    let now = now_ms();

    // Merge likes and progress per title: weights add up, the newest time counts.
    let mut seeds: HashMap<(MediaType, u64), (String, f64, i64, bool)> = HashMap::new();
    let mut exclude: HashSet<(MediaType, u64)> = HashSet::new();
    for (item, at) in st.db.cards_dated(Cards::Likes)? {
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
    let mut seeds: Vec<Seed> = {
        let mut v: Vec<_> = seeds
            .into_iter()
            .filter(|((kind, _), _)| only.is_none_or(|o| o == *kind))
            .collect();
        v.sort_by(|a, b| b.1.2.cmp(&a.1.2).then(a.0.1.cmp(&b.0.1)));
        v.truncate(MAX_SEEDS);
        v.into_iter()
            .map(|((kind, id), (title, weight, _, liked))| Seed {
                kind,
                id,
                title,
                weight,
                genres: Vec::new(),
                liked,
            })
            .collect()
    };

    let lang = st.tmdb.language();
    let key = format!(
        "{lang}|{}|{}",
        only.map_or("all", MediaType::as_str),
        seeds
            .iter()
            .map(|s| format!("{}:{}:{:.1}", s.kind.as_str(), s.id, s.weight))
            .collect::<Vec<_>>()
            .join(",")
    );
    if let Some((at, r)) = CACHE.lock().unwrap_or_else(|e| e.into_inner()).get(&key)
        && at.elapsed() < CACHE_TTL
    {
        return Ok(Json(r.clone()));
    }
    if seeds.is_empty() {
        return Ok(Json(build(&[], &exclude)));
    }

    // One call per seed: details (genres) with the recommendations appended.
    let jobs: Vec<_> = seeds
        .iter()
        .map(|s| {
            let st = st.clone();
            let path = format!("/{}/{}", s.kind.as_str(), s.id);
            async move {
                st.tmdb
                    .get(
                        &path,
                        &[("append_to_response", "recommendations".to_string())],
                        Some(TTL_TITLE),
                    )
                    .await
            }
        })
        .collect();
    let mut fetched: Vec<ApiResult<Value>> = futures_util::stream::iter(jobs)
        .buffered(PARALLEL)
        .collect()
        .await;
    if fetched.iter().all(Result::is_err) {
        // TMDB unreachable (or no token): report it instead of caching an empty answer.
        return Err(fetched.swap_remove(0).expect_err("all failed"));
    }
    let mut groups = Vec::new();
    for (seed, v) in seeds.iter_mut().zip(fetched) {
        let Ok(v) = v else { continue };
        seed.genres = genre_ids(&v);
        if let Some(name) = model::str_of(
            &v,
            if seed.kind == MediaType::Movie {
                "title"
            } else {
                "name"
            },
        ) && !name.is_empty()
        {
            seed.title = name;
        }
        let cands = v
            .get("recommendations")
            .and_then(|r| r.get("results"))
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|r| {
                        Some(Candidate {
                            item: model::item_from(r, Some(seed.kind))?,
                            genres: genre_ids(r),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        groups.push((seed.clone(), cands));
    }
    let out = build(&groups, &exclude);
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    cache.retain(|_, (at, _)| at.elapsed() < CACHE_TTL);
    cache.insert(key, (Instant::now(), out.clone()));
    Ok(Json(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: u64, poster: bool) -> Item {
        Item {
            id,
            kind: MediaType::Movie,
            title: format!("t{id}"),
            year: None,
            poster: poster.then(|| "https://image.tmdb.org/t/p/w500/x.jpg".into()),
            backdrop: None,
            rating: None,
            overview: String::new(),
        }
    }
    fn seed(id: u64, weight: f64, genres: &[u64]) -> Seed {
        Seed {
            kind: MediaType::Movie,
            id,
            title: format!("s{id}"),
            weight,
            genres: genres.to_vec(),
            liked: true,
        }
    }
    fn cand(id: u64, genres: &[u64]) -> Candidate {
        Candidate {
            item: item(id, true),
            genres: genres.to_vec(),
        }
    }
    fn ids(v: &[(Item, f64)]) -> Vec<u64> {
        v.iter().map(|(i, _)| i.id).collect()
    }

    #[test]
    fn weight_and_rank_count() {
        // 100 is recommended by the liked seed (weight 3), 200 only by the started one (weight 1).
        let groups = vec![
            (seed(1, 3.0, &[]), vec![cand(100, &[])]),
            (seed(2, 1.0, &[]), vec![cand(200, &[])]),
        ];
        let s = score(&groups, &HashSet::new());
        assert_eq!(ids(&s), vec![100, 200]);
        assert!((s[0].1 - 3.0).abs() < 1e-9);
        // A lower rank counts less; showing up for two seeds adds up.
        let groups = vec![
            (seed(1, 2.0, &[]), vec![cand(10, &[]), cand(20, &[])]),
            (seed(2, 2.0, &[]), vec![cand(30, &[]), cand(20, &[])]),
        ];
        let s = score(&groups, &HashSet::new());
        assert_eq!(s[0].0.id, 20);
        assert!((s[0].1 - 2.0 * 2.0 * rank_factor(1)).abs() < 1e-9);
    }

    #[test]
    fn liked_watched_and_posterless_are_dropped() {
        let mut no_poster = cand(300, &[]);
        no_poster.item.poster = None;
        let groups = vec![(
            seed(1, 3.0, &[]),
            vec![cand(100, &[]), cand(200, &[]), no_poster, cand(400, &[])],
        )];
        let exclude: HashSet<_> = [(MediaType::Movie, 100), (MediaType::Movie, 200)].into();
        assert_eq!(ids(&score(&groups, &exclude)), vec![400]);
        // Same id as a TV show is a different title.
        let exclude: HashSet<_> = [(MediaType::Tv, 400)].into();
        assert!(ids(&score(&groups, &exclude)).contains(&400));
    }

    #[test]
    fn common_genres_win_ties() {
        // Both seeds are action (28); 100 is action, 200 is romance at the same rank and weight.
        let groups = vec![
            (seed(1, 1.0, &[28]), vec![cand(200, &[10749])]),
            (seed(2, 1.0, &[28, 35]), vec![cand(100, &[28, 28])]),
        ];
        let s = score(&groups, &HashSet::new());
        assert_eq!(ids(&s), vec![100, 200]);
        assert!(
            (s[0].1 - (1.0 + GENRE_BONUS)).abs() < 1e-9,
            "duplicate genre ids count once"
        );
        assert!((s[1].1 - 1.0).abs() < 1e-9);
    }

    #[test]
    fn empty_needs_onboarding() {
        let r = build(&[], &HashSet::new());
        assert!(r.needs_onboarding && r.rows.is_empty());
        assert!(score(&[], &HashSet::new()).is_empty());
    }

    #[test]
    fn rows_for_you_and_because() {
        let many = |base: u64, n: u64| (0..n).map(|i| cand(base + i, &[])).collect::<Vec<_>>();
        let groups = vec![
            (seed(1, 1.0, &[]), many(100, 10)),
            (seed(2, 3.0, &[]), many(200, 8)),
            (seed(3, 2.0, &[]), many(300, 5)),
        ];
        let r = build(&groups, &HashSet::new());
        assert!(!r.needs_onboarding);
        let kinds: Vec<_> = r
            .rows
            .iter()
            .map(|x| (x.kind, x.seed.as_ref().map(|s| s.id)))
            .collect();
        // Seed 3 has fewer than 6 candidates: no row.
        assert_eq!(
            kinds,
            vec![
                ("for_you", None),
                ("because", Some(2)),
                ("because", Some(1))
            ]
        );
        assert_eq!(r.rows[0].items.len(), 23);
    }

    #[test]
    fn older_watching_counts_less() {
        assert!((decay(0) - 1.0).abs() < 1e-9);
        assert!(decay(120 * 86_400_000) < 0.51);
        assert!(decay(10_000 * 86_400_000) >= 0.25);
    }
}

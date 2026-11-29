//! Ranks TMDB search hits: well-known works whose title fits the query first, posterless or barely voted works
//! ("minor") last.

use std::collections::{HashMap, HashSet};

use serde::Serialize;
use serde_json::Value;

use crate::{known::normalize, model::{self, Item, MediaType}};

/// TMDB pages fetched for one page of Flimmer's search.
pub const TMDB_PAGES: u32 = 5;
/// Below this many votes a work without real popularity counts as minor.
const MINOR_VOTES: u64 = 15;
const MINOR_POPULARITY: f64 = 5.0;
/// Bonus by title fit: none, some words (scaled by their share), all words, prefix, exact.
const FIT_BONUS: [f64; 5] = [0.0, 0.3, 0.8, 1.2, 1.5];

#[derive(Debug, Serialize)]
pub struct Hit {
    #[serde(flatten)]
    pub item: Item,
    pub votes: u64,
    /// Posterless or barely known; the UI may fold these away.
    #[serde(skip_serializing_if = "is_false")]
    pub minor: bool,
}

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Debug, Serialize)]
pub struct SearchPage {
    pub results: Vec<Hit>,
    pub page: u64,
    pub total_pages: u64,
    /// The spelling-fixed query whose hits were merged in.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub corrected_query: Option<String>,
}

pub struct Candidate {
    hit: Hit,
    names: Vec<String>,
    popularity: f64,
}

/// Movies and shows of several TMDB result pages, people dropped, each work once.
pub fn candidates<'a>(pages: impl IntoIterator<Item = &'a Value>, seen: &mut HashSet<(MediaType, u64)>) -> Vec<Candidate> {
    let mut out = Vec::new();
    for v in pages.into_iter().filter_map(|p| p.get("results").and_then(Value::as_array)).flatten() {
        let Some(item) = model::item_from(v, None) else { continue };
        if !seen.insert((item.kind, item.id)) {
            continue;
        }
        let votes = v.get("vote_count").and_then(Value::as_u64).unwrap_or(0);
        let popularity = v.get("popularity").and_then(Value::as_f64).filter(|p| p.is_finite()).unwrap_or(0.0).max(0.0);
        let mut names = vec![normalize(&item.title)];
        for key in ["original_title", "original_name"] {
            if let Some(n) = model::str_of(v, key).map(|s| normalize(&s))
                && !names.contains(&n)
            {
                names.push(n);
            }
        }
        let minor = item.poster.is_none() || (votes < MINOR_VOTES && popularity < MINOR_POPULARITY);
        out.push(Candidate { hit: Hit { item, votes, minor }, names, popularity });
    }
    out
}

/// 4 exact, 3 title starts with the query, 2 all query words in the title, 1 some word, 0 none.
pub fn fit(query: &str, name: &str) -> u8 {
    if query.is_empty() {
        return 0;
    }
    if name == query {
        return 4;
    }
    if name.starts_with(query) {
        return 3;
    }
    let words: Vec<&str> = name.split(' ').collect();
    let q: Vec<&str> = query.split(' ').collect();
    let has = |i: usize, w: &str| words.iter().any(|t| *t == w || (i + 1 == q.len() && t.starts_with(w)));
    let found = q.iter().enumerate().filter(|(i, w)| has(*i, w)).count();
    match found {
        n if n == q.len() => 2,
        0 => 0,
        _ => 1,
    }
}

/// Rarity-weighted share of the query words found in `name` (rare "kong" counts more than common "king").
fn share(query: &str, name: &str, weights: &HashMap<String, f64>) -> f64 {
    let words: Vec<&str> = name.split(' ').collect();
    let w = |q: &str| weights.get(q).copied().unwrap_or(1.0);
    let (mut hit, mut all) = (0.0, 0.0);
    for q in query.split(' ') {
        all += w(q);
        if words.contains(&q) {
            hit += w(q);
        }
    }
    if all > 0.0 { hit / all } else { 0.0 }
}

/// Fame (votes strongly, popularity weakly) scaled by how much of the title fits, plus a bonus for the fit.
fn score(c: &Candidate, queries: &[String], weights: &HashMap<String, f64>) -> f64 {
    let fame = 1.2 * (c.hit.votes as f64).ln_1p() + 0.4 * c.popularity.ln_1p();
    let mut best = 0.4 * fame;
    for q in queries {
        for n in &c.names {
            let level = fit(q, n);
            let strength = match level {
                0 => 0.0,
                1 => share(q, n, weights),
                _ => 1.0,
            };
            let bonus = if level == 1 { FIT_BONUS[1] * strength } else { FIT_BONUS[level as usize] };
            best = f64::max(best, (0.4 + 0.6 * strength) * fame + bonus);
        }
    }
    best
}

/// Whether TMDB found a real work whose title holds every query word.
pub fn good_match(cands: &[Candidate], query: &str) -> bool {
    cands.iter().any(|c| !c.hit.minor && c.names.iter().any(|n| fit(query, n) >= 2))
}

/// Best first; minor hits after all others. `queries` are normalized; `weights` from `Known::word_weights`.
pub fn rank(cands: Vec<Candidate>, queries: &[String], weights: &HashMap<String, f64>) -> Vec<Hit> {
    let mut scored: Vec<(f64, Candidate)> = cands.into_iter().map(|c| (score(&c, queries, weights), c)).collect();
    scored.sort_by(|(sa, a), (sb, b)| a.hit.minor.cmp(&b.hit.minor).then(sb.total_cmp(sa)));
    scored.into_iter().map(|(_, c)| c.hit).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Shaped like `/search/multi` for "king kong" (numbers rounded from TMDB).
    const KING_KONG: &str = r#"{"page":1,"total_pages":3,"results":[
 {"media_type":"movie","id":254,"title":"King Kong","original_title":"King Kong","release_date":"2005-12-12","poster_path":"/a.jpg","vote_count":7300,"vote_average":6.9,"popularity":6.1},
 {"media_type":"movie","id":244,"title":"King Kong","original_title":"King Kong","release_date":"1933-03-15","poster_path":"/b.jpg","vote_count":1500,"vote_average":7.6,"popularity":3.0},
 {"media_type":"movie","id":10730,"title":"King Kong","original_title":"King Kong","release_date":"1976-12-17","poster_path":"/c.jpg","vote_count":900,"vote_average":5.9,"popularity":2.5},
 {"media_type":"tv","id":65930,"name":"Kong: König der Affen","original_name":"Kong: King of the Apes","first_air_date":"2016-04-15","poster_path":"/d.jpg","vote_count":40,"vote_average":5.0,"popularity":2.0},
 {"media_type":"person","id":1,"name":"King Kong Bundy","popularity":0.5},
 {"media_type":"movie","id":999001,"title":"King Kong Fan Film","release_date":"2019-01-01","poster_path":null,"vote_count":0,"popularity":0.2},
 {"media_type":"movie","id":999002,"title":"King Kong Lives Again","release_date":"2020-01-01","poster_path":"/e.jpg","vote_count":2,"popularity":0.4}
]}"#;
    const KING_KONG_2: &str = r#"{"page":2,"total_pages":3,"results":[
 {"media_type":"movie","id":293167,"title":"Kong: Skull Island","original_title":"Kong: Skull Island","release_date":"2017-03-08","poster_path":"/f.jpg","vote_count":11500,"vote_average":6.5,"popularity":7.0},
 {"media_type":"movie","id":399566,"title":"Godzilla vs. Kong","original_title":"Godzilla vs. Kong","release_date":"2021-03-24","poster_path":"/g.jpg","vote_count":10200,"vote_average":7.6,"popularity":9.0},
 {"media_type":"movie","id":254,"title":"King Kong","release_date":"2005-12-12","poster_path":"/a.jpg","vote_count":7300,"popularity":6.1}
]}"#;

    fn pages(json: &[&str]) -> Vec<Value> {
        json.iter().map(|j| serde_json::from_str(j).unwrap()).collect()
    }

    #[test]
    fn known_works_rank_first_and_people_go() {
        let p = pages(&[KING_KONG, KING_KONG_2]);
        let cands = candidates(&p, &mut HashSet::new());
        assert_eq!(cands.len(), 8, "person dropped, duplicate 254 merged");
        let weights = HashMap::from([("king".to_owned(), 1.0 / 207.0), ("kong".to_owned(), 1.0 / 30.0)]);
        let hits = rank(cands, &[normalize("king kong")], &weights);
        let ids: Vec<u64> = hits.iter().map(|h| h.item.id).collect();
        assert_eq!(&ids[..3], &[254, 293167, 399566]);
        assert!(ids[..6].contains(&244) && ids[..6].contains(&10730));
        // A work matching only the common word stays below the Kong films.
        let lotr = r#"{"results":[{"media_type":"movie","id":122,"title":"Die Rückkehr des Königs","original_title":"The Return of the King","poster_path":"/h.jpg","vote_count":27900,"popularity":12.0}]}"#;
        let mut p = p;
        p.push(serde_json::from_str(lotr).unwrap());
        let hits = rank(candidates(&p, &mut HashSet::new()), &[normalize("king kong")], &weights);
        let pos = hits.iter().position(|h| h.item.id == 122).unwrap();
        assert!(pos >= 5, "LOTR at {pos}");
    }

    #[test]
    fn minor_hits_are_marked_and_last() {
        let p = pages(&[KING_KONG]);
        let hits = rank(candidates(&p, &mut HashSet::new()), &[normalize("king kong")], &HashMap::new());
        let minor: Vec<u64> = hits.iter().filter(|h| h.minor).map(|h| h.item.id).collect();
        assert_eq!(minor.len(), 2);
        assert!(minor.contains(&999001) && minor.contains(&999002));
        assert!(hits[hits.len() - 2..].iter().all(|h| h.minor));
        let json = serde_json::to_value(&hits[0]).unwrap();
        assert_eq!(json["type"], "movie");
        assert_eq!(json["votes"], 7300);
        assert!(json.get("minor").is_none());
        assert_eq!(serde_json::to_value(hits.last().unwrap()).unwrap()["minor"], true);
    }

    #[test]
    fn title_fit_levels() {
        assert_eq!(fit("avatar", "avatar"), 4);
        assert_eq!(fit("avatar", "avatar the way of water"), 3);
        assert_eq!(fit("bad breaking", "breaking bad"), 2);
        assert_eq!(fit("king kong", "kong skull island"), 1);
        assert_eq!(fit("interstelar", "interstellar"), 0);
        assert_eq!(fit("star wa", "the star wars holiday special"), 2);
    }

    #[test]
    fn spelling_fix_is_needed_only_without_a_fitting_work() {
        let p = pages(&[KING_KONG]);
        let cands = candidates(&p, &mut HashSet::new());
        assert!(good_match(&cands, "king kong"));
        assert!(!good_match(&cands, "kign kong"));
        // Scored against the fixed query too, the fixed title wins.
        let hits = rank(cands, &["kign kong".into(), "king kong".into()], &HashMap::new());
        assert_eq!(hits[0].item.id, 254);
    }
}

//! Ranks TMDB search hits by how well a visible title (localized or original) covers the query: typo-tolerant and
//! blind to words written apart or together. Titles holding every query word come first, well-known recent works
//! first within that, posterless or barely voted works ("minor") last. TMDB itself matches words exactly (only the last one
//! as a prefix), so for typos `variants` builds shorter, joined and cut queries whose hits are judged here.

use std::collections::{HashMap, HashSet};

use serde::Serialize;
use serde_json::Value;

use crate::{known::{distance, normalize}, model::{self, Item, MediaType}};

/// TMDB pages fetched for one page of Flimmer's search.
pub const TMDB_PAGES: u32 = 5;
/// TMDB queries tried besides the original one when it finds no fitting work.
pub const MAX_VARIANTS: usize = 12;
/// Below this many votes a work without real popularity counts as minor.
const MINOR_VOTES: u64 = 15;
const MINOR_POPULARITY: f64 = 5.0;
/// Votes a direct hit needs to stop the search for spelling variants.
const KNOWN_VOTES: u64 = 100;
/// Coverage TMDB's own match earns when no visible title shares a query word (it matched a title in another language).
const ALIAS_SHARE: f64 = 0.7;
/// Highest share a spelling-fix query earns, below a typed query's full match.
const FIX_SHARE: f64 = 0.9;
/// Hits of variant or spelling-fix queries covering less of the query are noise.
const MIN_SHARE: f64 = 0.5;
/// Longest query passed on to TMDB, in characters; longer input is cut at a word end.
pub const MAX_QUERY: usize = 100;
/// Score bonus by title fit (see `judge`): a title that is the query beats a far better known one holding more words
/// ("Superman" 1978 before "Batman v Superman"), not every obscure namesake ("Superman" 1941 after it).
const FIT: [f64; 5] = [0.0, 0.0, 0.5, 2.5, 3.0];
/// Works older than this many years lose `AGE_COST` per further year: of many namesakes the recent well-known ones
/// come first ("dracula": the 2020 series and "Dracula Untold" before the film of 1931).
const AGE_FREE: i32 = 20;
const AGE_COST: f64 = 0.04;

#[derive(Debug, Serialize)]
pub struct Hit {
    #[serde(flatten)]
    pub item: Item,
    pub votes: u64,
    /// Posterless or barely known; the UI may fold these away.
    #[serde(skip_serializing_if = "is_false")]
    pub minor: bool,
    /// Found only by a variant or spelling-fix query, yet its title holds every query word: what the user meant.
    #[serde(skip)]
    pub guess: bool,
}

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Debug, Default, Serialize)]
pub struct SearchPage {
    pub results: Vec<Hit>,
    pub page: u64,
    pub total_pages: u64,
    /// The spelling-fixed query whose hits were merged in.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub corrected_query: Option<String>,
    /// Genres and themes named in the query (page 1 only).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub concepts: Vec<crate::concepts::Tag>,
    /// "description" when the query describes what to watch rather than naming a title, "title" when a title
    /// fits it as well (the concept works are then a side row); absent without concepts.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub concept_mode: Option<&'static str>,
    /// Movies and shows that fit the concepts (TMDB discover), mixed, best first; the same shape as `results`.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub concept_results: Vec<Hit>,
}

pub struct Candidate {
    hit: Hit,
    names: Vec<String>,
    popularity: f64,
    /// Returned by TMDB for the query as typed.
    direct: bool,
}

/// Movies and shows of several TMDB result pages, people dropped, each work once.
pub fn candidates<'a>(
    pages: impl IntoIterator<Item = &'a Value>,
    seen: &mut HashSet<(MediaType, u64)>,
    direct: bool,
) -> Vec<Candidate> {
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
        out.push(Candidate { hit: Hit { item, votes, minor, guess: false }, names, popularity, direct });
    }
    out
}

/// Adds the titles a work carries in another language (pages of the same queries asked in that language), so a
/// query typed in a third language still finds it: German "zuruk in die zukumft" in an English UI.
pub fn add_names<'a>(cands: &mut [Candidate], pages: impl IntoIterator<Item = &'a Value>) {
    let at: HashMap<(MediaType, u64), usize> = cands.iter().enumerate().map(|(i, c)| ((c.hit.item.kind, c.hit.item.id), i)).collect();
    for v in pages.into_iter().filter_map(|p| p.get("results").and_then(Value::as_array)).flatten() {
        let Some(item) = model::item_from(v, None) else { continue };
        if let Some(&i) = at.get(&(item.kind, item.id)) {
            let n = normalize(&item.title);
            if !n.is_empty() && !cands[i].names.contains(&n) {
                cands[i].names.push(n);
            }
        }
    }
}

/// The works, so their shown titles can be made readable before ranking.
pub fn items_mut(cands: &mut [Candidate]) -> Vec<&mut Item> {
    cands.iter_mut().map(|c| &mut c.hit.item).collect()
}

/// After shown titles were replaced (a readable one for a title in a foreign script): the shown title is judged as
/// the UI's ("Die blutigen Fäuste des Ching King Kong" in fr-FR holds both words of "king kong").
pub fn retitled(cands: &mut [Candidate]) {
    for c in cands {
        let n = normalize(&c.hit.item.title);
        if !n.is_empty() && c.names.first() != Some(&n) {
            c.names.retain(|x| *x != n);
            c.names.insert(0, n);
        }
    }
}

/// The query cut to `MAX_QUERY` characters, at the last space inside when there is one.
pub fn clip(q: &str) -> &str {
    let Some((end, _)) = q.char_indices().nth(MAX_QUERY) else { return q };
    let head = &q[..end];
    head.rfind(' ').map_or(head, |i| &head[..i]).trim_end()
}

/// How much of a query one title covers.
#[derive(Debug, Default, Clone, Copy)]
pub struct Cover {
    /// Rarity-weighted share of the query words found (rare "kong" counts more than common "king").
    pub share: f64,
    /// Every query word found.
    pub all: bool,
    /// Typo edits spent on the found words.
    pub edits: usize,
    /// Every word found unchanged and the title has no others.
    pub exact: bool,
    /// Every word found (typos allowed) and the title has no others: the title is what was typed.
    pub full: bool,
    /// Every word found unchanged, the title's first word among them.
    pub prefix: bool,
}

/// Typo edits allowed between pieces of this many letters.
fn tolerance(len: usize) -> usize {
    match len {
        0..=4 => 0,
        5..=8 => 1,
        9..=12 => 2,
        _ => 3,
    }
}

/// Edits from query piece `q` to title piece `t` when close enough; the query's last word may be unfinished. Pieces
/// joined from several words get at most the tolerance of their shortest word, at least one edit ("kign kong" is
/// "king kong", "stranger tings" is not "stranger tides").
fn close(q: &[char], t: &[char], last: bool, shortest: usize) -> Option<(usize, bool)> {
    if q == t {
        return Some((0, false));
    }
    if last && q.len() >= 2 && t.starts_with(q) {
        return Some((0, true));
    }
    let tol = tolerance(q.len().min(t.len())).min(if shortest == usize::MAX { usize::MAX } else { tolerance(shortest).max(1) });
    if tol == 0 {
        return None;
    }
    distance(q, t, tol).map(|d| (d, false))
}

/// Matches the normalized query's words against the normalized title's, each title word used once. One to three
/// query words written together may match one title word or two neighbouring ones ("koch buch" = "kochbuch").
pub fn coverage(query: &str, name: &str, weights: &HashMap<String, f64>) -> Cover {
    let q: Vec<&str> = query.split(' ').filter(|w| !w.is_empty()).collect();
    let n: Vec<Vec<char>> = name.split(' ').filter(|w| !w.is_empty()).map(|w| w.chars().collect()).collect();
    if q.is_empty() || n.is_empty() {
        return Cover::default();
    }
    let w = |s: &str| weights.get(s).copied().unwrap_or(1.0);
    let total: f64 = q.iter().map(|s| w(s)).sum();
    let mut used = vec![false; n.len()];
    let (mut got, mut found, mut edits, mut unfinished) = (0.0, 0, 0, false);
    let mut i = 0;
    while i < q.len() {
        // the longest span of query words that matches somewhere, with its fewest edits
        let mut step: Option<(usize, usize, usize, usize, bool)> = None;
        for span in (1..=3.min(q.len() - i)).rev() {
            let piece: Vec<char> = q[i..i + span].concat().chars().collect();
            let q_short = if span > 1 { q[i..i + span].iter().map(|s| s.chars().count()).min().unwrap_or(0) } else { usize::MAX };
            let last = i + span == q.len();
            for k in 1..=2 {
                for j in 0..n.len().saturating_sub(k - 1) {
                    if used[j..j + k].iter().any(|u| *u) {
                        continue;
                    }
                    let t: Vec<char> = n[j..j + k].concat();
                    let t_short = if k > 1 { n[j..j + k].iter().map(Vec::len).min().unwrap_or(0) } else { usize::MAX };
                    if let Some((e, cut)) = close(&piece, &t, last, q_short.min(t_short))
                        && step.is_none_or(|s| e < s.3)
                    {
                        step = Some((span, j, k, e, cut));
                    }
                }
            }
            if step.is_some() {
                break;
            }
        }
        match step {
            Some((span, j, k, e, cut)) => {
                used[j..j + k].iter_mut().for_each(|u| *u = true);
                got += q[i..i + span].iter().map(|s| w(s)).sum::<f64>();
                found += span;
                edits += e;
                unfinished |= cut;
                i += span;
            }
            None => i += 1,
        }
    }
    let all = found == q.len();
    Cover {
        share: if total > 0.0 { got / total } else { 0.0 },
        all,
        edits,
        exact: all && edits == 0 && !unfinished && used.iter().all(|u| *u),
        full: all && used.iter().all(|u| *u),
        prefix: all && edits == 0 && used[0],
    }
}

/// (title fit: 4 the shown title is the typed words and nothing else, 3 another title is, 2 every query word in the
/// shown title, 1 in another one, 0 not all; score; share): fame (votes strongly, popularity weakly) scaled by the
/// covered share, plus bonuses for the words and the fit (`FIT`). A title that is the query beats a better known one
/// with more words, and a title in the UI's language an equally fitting one in another language.
fn judge(c: &Candidate, queries: &[String], weights: &HashMap<String, f64>) -> (u8, f64, f64) {
    let fame = 1.2 * (c.hit.votes as f64).ln_1p() + 0.4 * c.popularity.ln_1p();
    let mut best = (0, 0.4 * fame, 0.0);
    for (qi, q) in queries.iter().enumerate() {
        for (i, n) in c.names.iter().enumerate() {
            let mut cv = coverage(q, n, weights);
            // a spelling fix is a guess: it never fits as well as the typed words ("los anillos" -> "los cielos")
            if qi > 0 {
                cv.share = cv.share.min(FIX_SHARE);
                (cv.exact, cv.prefix, cv.all) = (false, false, false);
            }
            let bonus = if cv.exact {
                1.5
            } else if cv.prefix {
                1.2
            } else if cv.all {
                0.8 - 0.15 * cv.edits.min(3) as f64
            } else {
                0.3 * cv.share
            };
            // the fit counts for what was typed only: a spelling fix may guess wrong ("los anillos" -> "los cielos")
            let tier = if !cv.all || qi > 0 {
                0
            } else {
                u8::from(i == 0) + if cv.full { 3 } else { 1 }
            };
            let s = ((0.4 + 0.6 * cv.share) * fame + bonus + FIT[usize::from(tier)], cv.share);
            if (tier > 0, s.0) > (best.0 > 0, best.1) {
                best = (tier, s.0, s.1);
            }
        }
    }
    // TMDB matched a title not at hand; a stray short word of a shown title ("de") must not stand for that match
    if c.direct && best.0 == 0 && best.2 < ALIAS_SHARE / 2.0 {
        let alias = (0.4 + 0.6 * ALIAS_SHARE) * fame + 0.3 * ALIAS_SHARE;
        if alias > best.1 {
            best = (0, alias, ALIAS_SHARE);
        }
    }
    best
}

/// Whether TMDB found a well-known work whose visible title holds every query word
/// (an obscure exact hit like the short film "Interstelar" does not rule out a typo).
pub fn good_match(cands: &[Candidate], query: &str) -> bool {
    let none = HashMap::new();
    cands.iter().any(|c| c.direct && c.hit.votes >= KNOWN_VOTES && c.names.iter().any(|n| coverage(query, n, &none).all))
}

/// Score lost for age: nothing up to `AGE_FREE` years, then `AGE_COST` per year (unknown or future years none).
fn age_cost(year: Option<i32>, this_year: i32) -> f64 {
    year.map_or(0.0, |y| f64::from((this_year - y - AGE_FREE).max(0)) * AGE_COST)
}

/// Titles holding every query word first, best first within (fit, fame, age); minor hits after all others; variant
/// hits covering too little dropped, and once some title holds every query word, variant hits that do not
/// ("stranger tings" -> "On Stranger Tides"). `queries` are normalized (the first as typed); `weights` from
/// `Known::word_weights`; `this_year` ages the works.
pub fn rank(cands: Vec<Candidate>, queries: &[String], weights: &HashMap<String, f64>, this_year: i32) -> Vec<Hit> {
    let mut scored: Vec<((bool, f64), Candidate)> = cands
        .into_iter()
        .filter_map(|mut c| {
            let (fit, score, share) = judge(&c, queries, weights);
            if !c.direct && share < MIN_SHARE {
                return None;
            }
            c.hit.guess = !c.direct && fit > 0;
            let score = score - age_cost(c.hit.item.year, this_year);
            Some(((fit > 0, score), c))
        })
        .collect();
    if scored.iter().any(|((all, _), c)| *all && !c.hit.minor) {
        scored.retain(|((all, _), c)| c.direct || *all);
    }
    scored.sort_by(|((fa, sa), a), ((fb, sb), b)| a.hit.minor.cmp(&b.hit.minor).then(fb.cmp(fa)).then(sb.total_cmp(sa)));
    scored.into_iter().map(|(_, c)| c.hit).collect()
}

/// First letters of a word for TMDB's prefix match on the last word: half of it, at least four.
fn stem(word: &str) -> String {
    let c: Vec<char> = word.chars().collect();
    if c.len() < 6 { word.to_owned() } else { c[..c.len().div_ceil(2).max(4)].iter().collect() }
}

/// TMDB queries that can still find a work despite typos or words written apart: the query with its last word cut,
/// its longest pieces (neighbours joined) alone and cut, its tails ("in die zuku"), neighbours joined. Normalized.
pub fn variants(query: &str) -> Vec<String> {
    let w: Vec<&str> = query.split(' ').filter(|s| !s.is_empty()).collect();
    let mut out: Vec<String> = Vec::new();
    let mut add = |s: String| {
        if s.chars().count() >= 3 && s != query && !out.contains(&s) {
            out.push(s);
        }
    };
    let cut_last = |ws: &[&str]| -> String {
        let mut v: Vec<String> = ws.iter().map(|s| (*s).to_owned()).collect();
        if let Some(l) = v.last_mut() {
            *l = stem(l);
        }
        v.join(" ")
    };
    if w.is_empty() {
        return out;
    }
    add(cut_last(&w));
    // neighbours written apart ("koch buch"), then the two longest words, each alone
    for p in w.windows(2).filter(|p| p[0].chars().count() >= 4 && p[1].chars().count() >= 4).take(3) {
        add(p.concat());
    }
    let mut long: Vec<&str> = w.iter().copied().filter(|s| s.chars().count() >= 4).collect();
    long.sort_by_key(|s| std::cmp::Reverse(s.chars().count()));
    for p in long.iter().take(2) {
        add((*p).to_owned());
        add(stem(p));
    }
    for i in 1..w.len() {
        add(cut_last(&w[i..]));
    }
    for i in 0..w.len().saturating_sub(1) {
        let mut j: Vec<String> = w.iter().map(|s| (*s).to_owned()).collect();
        let second = j.remove(i + 1);
        j[i].push_str(&second);
        add(j.join(" "));
    }
    out.truncate(MAX_VARIANTS);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Ranked as in 2026, so the fixtures age the same way every year.
    fn rank(cands: Vec<Candidate>, queries: &[String], weights: &HashMap<String, f64>) -> Vec<Hit> {
        super::rank(cands, queries, weights, 2026)
    }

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
 {"media_type":"movie","id":8587,"title":"Der König der Löwen","original_title":"The Lion King","release_date":"1994-06-15","poster_path":"/l.jpg","vote_count":18900,"vote_average":8.3,"popularity":20.0},
 {"media_type":"movie","id":254,"title":"King Kong","release_date":"2005-12-12","poster_path":"/a.jpg","vote_count":7300,"popularity":6.1}
]}"#;
    /// Hits of the variant query "kochbuch" (the typed query found nothing).
    const KOCHBUCH: &str = r#"{"results":[
 {"media_type":"tv","id":62904,"name":"Das geheimnisvolle Kochbuch","original_name":"Just Add Magic","first_air_date":"2016-01-14","poster_path":"/k.jpg","vote_count":94,"popularity":9.0},
 {"media_type":"tv","id":98078,"name":"Das geheimnisvolle Kochbuch: Mystery City","original_name":"Just Add Magic: Mystery City","first_air_date":"2020-01-17","poster_path":"/m.jpg","vote_count":33,"popularity":4.0},
 {"media_type":"movie","id":1065980,"title":"Alices Buch: Wie die Nazis das Kochbuch meiner Großmutter raubten","release_date":"2022-01-01","poster_path":"/n.jpg","vote_count":2,"popularity":0.5},
 {"media_type":"movie","id":5,"title":"Kochen mit Paul","poster_path":"/p.jpg","vote_count":500,"popularity":8.0}
]}"#;

    fn pages(json: &[&str]) -> Vec<Value> {
        json.iter().map(|j| serde_json::from_str(j).unwrap()).collect()
    }

    fn kk_weights() -> HashMap<String, f64> {
        HashMap::from([("king".to_owned(), 1.0 / 207.0), ("kong".to_owned(), 1.0 / 30.0)])
    }

    #[test]
    fn titles_with_every_word_come_first_and_people_go() {
        let p = pages(&[KING_KONG, KING_KONG_2]);
        let cands = candidates(&p, &mut HashSet::new(), true);
        assert_eq!(cands.len(), 9, "person dropped, duplicate 254 merged");
        let hits = rank(cands, &[normalize("king kong")], &kk_weights());
        let ids: Vec<u64> = hits.iter().map(|h| h.item.id).collect();
        // of the equal titles the 1933 film, better known than the one of 1976, comes after it for its age
        assert_eq!(&ids[..4], &[254, 10730, 244, 65930]);
        // then Kong-only titles, the famous Lion King (only "king") after them, minor hits last
        assert_eq!(&ids[4..7], &[293167, 399566, 8587]);
        assert!(hits.iter().all(|h| !h.guess));
    }

    #[test]
    fn minor_hits_are_marked_and_last() {
        let p = pages(&[KING_KONG]);
        let hits = rank(candidates(&p, &mut HashSet::new(), true), &[normalize("king kong")], &HashMap::new());
        let minor: Vec<u64> = hits.iter().filter(|h| h.minor).map(|h| h.item.id).collect();
        assert_eq!(minor.len(), 2);
        assert!(minor.contains(&999001) && minor.contains(&999002));
        assert!(hits[hits.len() - 2..].iter().all(|h| h.minor));
        let json = serde_json::to_value(&hits[0]).unwrap();
        assert_eq!(json["type"], "movie");
        assert_eq!(json["votes"], 7300);
        assert!(json.get("minor").is_none() && json.get("guess").is_none());
        assert_eq!(serde_json::to_value(hits.last().unwrap()).unwrap()["minor"], true);
    }

    #[test]
    fn coverage_tolerates_typos_and_split_or_joined_words() {
        let none = HashMap::new();
        let c = |q: &str, n: &str| coverage(&normalize(q), &normalize(n), &none);
        assert!(c("avatar", "Avatar").exact);
        assert!(c("avatar", "Avatar: The Way of Water").prefix);
        assert!(c("bad breaking", "Breaking Bad").all);
        assert!(c("star wa", "The Star Wars Holiday Special").all);
        let kong = c("king kong", "Kong: Skull Island");
        assert!(!kong.all && kong.share == 0.5, "short words need exact spelling: {kong:?}");
        assert!(c("king kong", "Kong: King of the Apes").all);
        assert!(c("das geheimnes volle koch buch", "Das geheimnisvolle Kochbuch").all);
        assert!(c("geheimnisvole kochbuch", "Das geheimnisvolle Kochbuch").all);
        assert!(c("eiskönigen", "Die Eiskönigin - Völlig unverfroren").all);
        assert!(c("zuruk in die zukumft", "Zurück in die Zukunft").all);
        assert!(c("harry poter stein der weisen", "Harry Potter und der Stein der Weisen").all);
        assert!(c("the dark knight", "Batman: The Dark Knight").all);
        assert_eq!(c("interstelar", "Interstellar").edits, 1);
        assert_eq!(c("qwertzuiop", "Interstellar").share, 0.0);
        assert_eq!(c("", "Interstellar").share, 0.0);
    }

    #[test]
    fn variant_hits_are_judged_by_their_titles() {
        let q = normalize("das geheimnes volle koch buch");
        let p = pages(&[KOCHBUCH]);
        let hits = rank(candidates(&p, &mut HashSet::new(), false), std::slice::from_ref(&q), &HashMap::new());
        let ids: Vec<u64> = hits.iter().map(|h| h.item.id).collect();
        assert_eq!(&ids[..2], &[62904, 98078]);
        assert!(hits[0].guess && !ids.contains(&5), "a hit sharing too little is dropped: {ids:?}");
    }

    #[test]
    fn aliases_in_other_languages_count_as_matches() {
        // "le seigneur des anneaux": TMDB matched French alternative titles nobody sees
        let p = pages(&[r#"{"results":[
 {"media_type":"tv","id":84773,"name":"Der Herr der Ringe: Die Ringe der Macht","original_name":"The Lord of the Rings: The Rings of Power","poster_path":"/r.jpg","vote_count":4166,"popularity":40.0},
 {"media_type":"movie","id":120,"title":"Der Herr der Ringe - Die Gefährten","original_title":"The Lord of the Rings: The Fellowship of the Ring","poster_path":"/f.jpg","vote_count":28987,"popularity":30.0},
 {"media_type":"movie","id":1542461,"title":"El Señor de los Anillos","poster_path":null,"vote_count":1,"popularity":0.1}
]}"#]);
        let cands = candidates(&p, &mut HashSet::new(), true);
        let q = normalize("le seigneur des anneaux");
        assert!(!good_match(&cands, &q));
        let hits = rank(cands, &[q], &HashMap::new());
        assert_eq!(hits[0].item.id, 120);
        assert_eq!(hits.len(), 3);
    }

    #[test]
    fn spelling_fix_is_needed_only_without_a_fitting_work() {
        let p = pages(&[KING_KONG]);
        let cands = candidates(&p, &mut HashSet::new(), true);
        assert!(good_match(&cands, "king kong"));
        assert!(good_match(&cands, "kign kong"), "typo-close titles count");
        assert!(!good_match(&cands, "skull island"));
        let hits = rank(cands, &["kign kong".into(), "king kong".into()], &HashMap::new());
        assert_eq!(hits[0].item.id, 254);
    }

    #[test]
    fn a_title_that_is_the_query_beats_fame() {
        let p = pages(&[r#"{"results":[
 {"media_type":"movie","id":209112,"title":"Batman v Superman: Dawn of Justice","original_title":"Batman v Superman: Dawn of Justice","poster_path":"/b.jpg","vote_count":18500,"popularity":12.0},
 {"media_type":"movie","id":1061474,"title":"Superman","original_title":"Superman","poster_path":"/s.jpg","vote_count":3600,"popularity":30.0},
 {"media_type":"movie","id":1865,"title":"Pirates of the Caribbean: On Stranger Tides","poster_path":"/p.jpg","vote_count":14000,"popularity":9.0},
 {"media_type":"tv","id":66732,"name":"Stranger Things","original_name":"Stranger Things","poster_path":"/t.jpg","vote_count":19000,"popularity":90.0}
]}"#]);
        for q in ["superman", "supermaan"] {
            let hits = rank(candidates(&p, &mut HashSet::new(), q == "superman"), &[normalize(q)], &HashMap::new());
            assert_eq!(hits[0].item.id, 1061474, "{q}");
            assert_eq!(hits[1].item.id, 209112, "{q}");
        }
        let hits = rank(candidates(&p, &mut HashSet::new(), false), &[normalize("stranger tings")], &HashMap::new());
        let ids: Vec<u64> = hits.iter().map(|h| h.item.id).collect();
        assert_eq!(ids, [66732], "half-covering variant noise dropped");
    }

    #[test]
    fn recent_well_known_namesakes_come_before_old_ones() {
        // votes and popularity from TMDB (de-DE, 11/2026)
        let p = pages(&[r#"{"results":[
 {"media_type":"movie","id":138,"title":"Dracula","original_title":"Dracula","release_date":"1931-02-12","poster_path":"/a.jpg","vote_count":1452,"popularity":4.9},
 {"media_type":"tv","id":86848,"name":"Dracula","original_name":"Dracula","first_air_date":"2020-01-01","poster_path":"/b.jpg","vote_count":883,"popularity":8.4},
 {"media_type":"movie","id":11868,"title":"Dracula","original_title":"Dracula","release_date":"1958-05-08","poster_path":"/c.jpg","vote_count":752,"popularity":3.7},
 {"media_type":"movie","id":6114,"title":"Bram Stokers Dracula","original_title":"Bram Stoker's Dracula","release_date":"1992-11-13","poster_path":"/d.jpg","vote_count":6081,"popularity":9.8},
 {"media_type":"movie","id":49849,"title":"Dracula Untold","original_title":"Dracula Untold","release_date":"2014-10-01","poster_path":"/e.jpg","vote_count":6720,"popularity":5.2},
 {"media_type":"movie","id":900001,"title":"Dracula","original_title":"Dracula","release_date":"2025-03-01","poster_path":"/f.jpg","vote_count":24,"popularity":1.8}
]}"#]);
        let hits = rank(candidates(&p, &mut HashSet::new(), true), &[normalize("dracula")], &HashMap::new());
        let ids: Vec<u64> = hits.iter().map(|h| h.item.id).collect();
        assert_eq!(ids, [86848, 49849, 6114, 11868, 138, 900001]);
        let p = pages(&[r#"{"results":[
 {"media_type":"movie","id":1924,"title":"Superman","original_title":"Superman","release_date":"1978-12-14","poster_path":"/a.jpg","vote_count":4525,"popularity":12.7},
 {"media_type":"movie","id":209112,"title":"Batman v Superman: Dawn of Justice","original_title":"Batman v Superman: Dawn of Justice","release_date":"2016-03-23","poster_path":"/b.jpg","vote_count":19610,"popularity":18.9},
 {"media_type":"movie","id":13861,"title":"Superman","original_title":"Superman","release_date":"1941-09-26","poster_path":"/c.jpg","vote_count":132,"popularity":1.3},
 {"media_type":"movie","id":1061474,"title":"Superman","original_title":"Superman","release_date":"2025-07-09","poster_path":"/d.jpg","vote_count":5817,"popularity":26.6},
 {"media_type":"movie","id":1452,"title":"Superman Returns","original_title":"Superman Returns","release_date":"2006-06-28","poster_path":"/e.jpg","vote_count":4796,"popularity":8.8}
]}"#]);
        let hits = rank(candidates(&p, &mut HashSet::new(), true), &[normalize("superman")], &HashMap::new());
        let ids: Vec<u64> = hits.iter().map(|h| h.item.id).collect();
        assert_eq!(ids, [1061474, 1924, 209112, 1452, 13861], "the famous 1978 film stays before Batman v Superman");
    }

    #[test]
    fn titles_in_other_languages_are_judged_too() {
        // English UI, German typo: the variant found "Back to the Future"; the German pages lend its German title
        let en = pages(&[r#"{"results":[
 {"media_type":"movie","id":105,"title":"Back to the Future","original_title":"Back to the Future","poster_path":"/z.jpg","vote_count":20000,"popularity":20.0},
 {"media_type":"movie","id":7,"title":"Chariots of the Gods","poster_path":"/c.jpg","vote_count":40,"popularity":6.0}
]}"#]);
        let de = pages(&[r#"{"results":[{"media_type":"movie","id":105,"title":"Zurück in die Zukunft","poster_path":"/z.jpg"}]}"#]);
        let q = normalize("zuruk in die zukumft");
        let mut cands = candidates(&en, &mut HashSet::new(), false);
        assert!(rank(candidates(&en, &mut HashSet::new(), false), std::slice::from_ref(&q), &HashMap::new()).is_empty());
        add_names(&mut cands, &de);
        let hits = rank(cands, &[q], &HashMap::new());
        assert_eq!(hits.len(), 1);
        assert!(hits[0].item.id == 105 && hits[0].guess && hits[0].item.title == "Back to the Future");
    }

    #[test]
    fn long_queries_are_cut_at_a_word() {
        let long = "der herr der ringe ".repeat(30);
        let c = clip(&long);
        assert!(c.chars().count() <= MAX_QUERY && c.len() > 80 && !c.ends_with(' '), "{c}");
        assert_eq!(clip("avatar"), "avatar");
        assert_eq!(clip(&"ü".repeat(150)).chars().count(), MAX_QUERY);
    }

    #[test]
    fn variants_cut_split_and_join() {
        let v = |q: &str| variants(&normalize(q));
        assert!(v("das geheimnes volle koch buch").contains(&"kochbuch".to_owned()));
        assert!(v("geheimnisvole kochbuch").contains(&"kochbuch".to_owned()));
        assert!(v("zuruk in die zukumft").contains(&"in die zuku".to_owned()));
        assert!(v("eiskönigen").contains(&"eisko".to_owned()));
        assert!(v("interstelar").contains(&"inters".to_owned()));
        assert!(v("das geheimnes volle koch buch").len() <= MAX_VARIANTS);
        assert!(v("").is_empty());
        assert!(!v("avatar").contains(&"avatar".to_owned()));
    }
}

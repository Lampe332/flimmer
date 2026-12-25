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
/// Score for the year asked for ("dune 2024"): the work's year or a title holding it, a year off, any other year.
const YEAR_HIT: f64 = 2.5;
const YEAR_NEAR: f64 = 1.0;
const YEAR_MISS: f64 = -1.5;
/// Score for the number asked for ("toy story 3"): a title holding it, a title holding only other numbers.
const NUM_HIT: f64 = 1.5;
const NUM_MISS: f64 = -2.0;
/// Score on top for works found through a person, studio or series rather than by title: a lead role or directing,
/// the asked part of a series.
const LEAD: f64 = 2.0;
pub const PART: f64 = 3.0;
/// A person result needs this popularity to stand for the query, and this many of their works are shown.
const PERSON_POPULARITY: f64 = 2.0;
const PERSON_WORKS: usize = 12;
/// TMDB genres of works that are not what a person is known for: documentary, news, talk.
const NOT_WORKS: [u64; 3] = [99, 10763, 10767];

/// Abbreviations film fans type for series and franchises, spelled out as TMDB knows the title (English titles match
/// in every UI language). Whole words only.
const ALIASES: &[(&str, &str)] = &[
    ("lotr", "lord of the rings"),
    ("hdr", "herr der ringe"),
    ("hp", "harry potter"),
    ("got", "game of thrones"),
    ("hotd", "house of the dragon"),
    ("sw", "star wars"),
    ("potc", "pirates of the caribbean"),
    ("fdk", "fluch der karibik"),
    ("bttf", "back to the future"),
    ("zidz", "zuruck in die zukunft"),
    ("gotg", "guardians of the galaxy"),
    ("tdk", "the dark knight"),
    ("mib", "men in black"),
    ("jp", "jurassic park"),
    ("jw", "jurassic world"),
    ("tmnt", "teenage mutant ninja turtles"),
    ("twd", "the walking dead"),
    ("tlou", "the last of us"),
    ("bb", "breaking bad"),
    ("bcs", "better call saul"),
    ("himym", "how i met your mother"),
    ("tbbt", "the big bang theory"),
    ("b99", "brooklyn nine nine"),
    ("ahs", "american horror story"),
    ("oitnb", "orange is the new black"),
    ("tng", "star trek the next generation"),
    ("ds9", "star trek deep space nine"),
    ("gzsz", "gute zeiten schlechte zeiten"),
    ("aot", "attack on titan"),
    ("snk", "shingeki no kyojin"),
    ("mha", "my hero academia"),
    ("bnha", "my hero academia"),
    ("jjk", "jujutsu kaisen"),
    ("fma", "fullmetal alchemist"),
    ("fmab", "fullmetal alchemist brotherhood"),
    ("dbz", "dragon ball z"),
    ("dbs", "dragon ball super"),
    ("dbgt", "dragon ball gt"),
    ("hxh", "hunter x hunter"),
    ("kny", "demon slayer"),
    ("opm", "one punch man"),
    ("csm", "chainsaw man"),
    ("sao", "sword art online"),
    ("nge", "neon genesis evangelion"),
    ("eva", "evangelion"),
    ("jojo", "jojo s bizarre adventure"),
];

/// Studios whose name alone stands for their films: TMDB company ids (their films by votes, `/discover/movie`).
const STUDIOS: &[(&str, u32)] = &[
    ("pixar", 3),
    ("ghibli", 10342),
    ("studio ghibli", 10342),
    ("marvel", 420),
    ("marvel studios", 420),
    ("mcu", 420),
    ("dreamworks", 521),
    ("lucasfilm", 1),
    ("a24", 41077),
    ("blumhouse", 3172),
    ("illumination", 6704),
    ("disney", 2),
];

const ROMAN: [(&str, &str); 9] = [("ii", "2"), ("iii", "3"), ("iv", "4"), ("v", "5"), ("vi", "6"), ("vii", "7"), ("viii", "8"), ("ix", "9"), ("x", "10")];
const NUMBER_WORDS: [(&str, &str); 19] = [
    ("zwei", "2"), ("drei", "3"), ("vier", "4"), ("funf", "5"), ("fuenf", "5"), ("sechs", "6"), ("sieben", "7"), ("acht", "8"),
    ("neun", "9"), ("zehn", "10"), ("two", "2"), ("three", "3"), ("four", "4"), ("five", "5"), ("six", "6"), ("seven", "7"),
    ("eight", "8"), ("nine", "9"), ("ten", "10"),
];
/// Words that only announce the number after them ("teil 2" = "2").
const PART_WORDS: [&str; 7] = ["teil", "part", "vol", "volume", "kapitel", "chapter", "episode"];

fn is_num(w: &str) -> bool {
    !w.is_empty() && w.chars().all(|c| c.is_ascii_digit())
}

/// A normalized title or query with its sequel numbers as digits: roman numerals after the first word ("v" and "x"
/// only at the end: "batman v superman"), number words at the end ("toy story drei"), "teil"/"part" before a number
/// dropped. Applied to queries and titles alike, so both meet in one form.
pub fn canon(s: &str) -> String {
    let w: Vec<&str> = s.split(' ').filter(|x| !x.is_empty()).collect();
    let mut out: Vec<String> = Vec::with_capacity(w.len());
    for (i, x) in w.iter().enumerate() {
        let last = i + 1 == w.len();
        let num = if i == 0 {
            None
        } else if let Some((_, d)) = ROMAN.iter().find(|(r, _)| r == x) {
            (last || !matches!(*x, "v" | "x")).then_some(*d)
        } else if last {
            NUMBER_WORDS.iter().find(|(n, _)| n == x).map(|(_, d)| *d)
        } else {
            None
        };
        let tok = num.unwrap_or(x).to_owned();
        if is_num(&tok) && out.len() >= 2 && out.last().is_some_and(|p| PART_WORDS.contains(&p.as_str())) {
            out.pop();
        }
        out.push(tok);
    }
    out.join(" ")
}

/// What one typed query asks TMDB for and is judged by.
#[derive(Debug, Default, PartialEq)]
pub struct Plan {
    /// Judged against titles: normalized, abbreviations spelled out, numbers as digits, a trailing year cut off.
    pub query: String,
    /// Asked for the main result pages: the typed text, or `query` when it was rewritten.
    pub ask: String,
    /// Further queries asked alongside (page 1): the typed text when `ask` differs, a German genitive form.
    pub extra: Vec<String>,
    /// The year typed after the title ("superman 1978"), a ranking hint only.
    pub year: Option<i32>,
    /// An abbreviation was spelled out.
    pub alias: bool,
    /// TMDB company id when the query names a studio.
    pub studio: Option<u32>,
    /// Series name and part number when the query ends with a small number ("harry potter 3").
    pub part: Option<(String, usize)>,
}

/// The search plan of a typed query (`this_year` bounds what counts as a year).
pub fn plan(text: &str, this_year: i32) -> Plan {
    let typed = normalize(text);
    let mut words: Vec<&str> = typed.split(' ').filter(|w| !w.is_empty()).collect();
    let mut year = None;
    if words.len() >= 2
        && let Some(y) = words.last().filter(|w| w.len() == 4 && is_num(w)).and_then(|w| w.parse::<i32>().ok())
        && (1900..=this_year + 1).contains(&y)
    {
        year = Some(y);
        words.pop();
    }
    let mut alias = false;
    let mut out: Vec<&str> = Vec::new();
    for w in &words {
        match ALIASES.iter().find(|(k, _)| k == w) {
            Some((_, full)) => {
                out.extend(full.split(' '));
                alias = true;
            }
            None => out.push(w),
        }
    }
    let query = canon(&out.join(" "));
    let ask = if query == typed { text.to_owned() } else { query.clone() };
    let mut extra = Vec::new();
    if !alias && query != typed {
        extra.push(text.to_owned());
    }
    // German titles name the owner ("Kikis kleiner Lieferservice", "Chihiros Reise"); TMDB matches whole words only
    if !alias && words.len() == 1 && (4..=10).contains(&typed.chars().count()) && typed.chars().all(char::is_alphabetic) && !typed.ends_with('s') {
        extra.push(format!("{typed}s"));
    }
    let studio = STUDIOS.iter().find(|(k, _)| *k == query).map(|(_, id)| *id);
    let q: Vec<&str> = query.split(' ').collect();
    let part = match q.split_last() {
        Some((n, rest)) if !rest.is_empty() && n.len() <= 2 && is_num(n) => n.parse().ok().filter(|n| (1..=10).contains(n)).map(|n| (rest.join(" "), n)),
        _ => None,
    };
    Plan { query, ask, extra, year, alias, studio, part }
}

/// Score for the asked year (`year_fit`): a title holding the year counts as the year ("Wonder Woman 1984").
fn year_fit(year: Option<i32>, item: Option<i32>, names: &[String]) -> f64 {
    let Some(y) = year else { return 0.0 };
    let ys = y.to_string();
    if names.iter().any(|n| n.split(' ').any(|w| w == ys)) {
        return YEAR_HIT;
    }
    match item {
        Some(i) if i == y => YEAR_HIT,
        Some(i) if (i - y).abs() == 1 => YEAR_NEAR,
        Some(_) => YEAR_MISS,
        None => 0.0,
    }
}

/// Score for a number the query ends with: a title holding it, or one holding only other small numbers.
fn number_fit(query: &str, names: &[String]) -> f64 {
    let Some((rest, n)) = query.rsplit_once(' ') else { return 0.0 };
    if rest.is_empty() || n.len() > 3 || !is_num(n) {
        return 0.0;
    }
    let nums = |s: &String| s.split(' ').filter(|w| w.len() <= 2 && is_num(w)).map(str::to_owned).collect::<Vec<_>>();
    if names.iter().any(|s| nums(s).iter().any(|x| x == n)) {
        NUM_HIT
    } else if names.iter().any(|s| !nums(s).is_empty()) {
        NUM_MISS
    } else {
        0.0
    }
}

/// The well-known person whose name is the query (TMDB id), from the first result page, unless a well-known title is
/// the query itself.
pub fn person(pages: &[Value], cands: &[Candidate], query: &str) -> Option<u64> {
    let none = HashMap::new();
    if cands.iter().any(|c| c.direct && c.hit.votes >= KNOWN_VOTES && c.names.iter().any(|n| coverage(query, n, &none).full)) {
        return None;
    }
    pages
        .first()?
        .get("results")?
        .as_array()?
        .iter()
        .filter(|v| v.get("media_type").and_then(Value::as_str) == Some("person"))
        .filter(|v| v.get("popularity").and_then(Value::as_f64).unwrap_or(0.0) >= PERSON_POPULARITY)
        .find(|v| {
            model::str_of(v, "name").is_some_and(|n| {
                let c = coverage(query, &normalize(&n), &none);
                c.full && c.edits <= 1
            })
        })
        .and_then(|v| v.get("id")?.as_u64())
}

/// A person's best-known works from `/person/{id}/combined_credits`, most voted first, with their bonus: lead roles
/// and directing count more; appearances as themselves, talk shows, news and documentaries are left out.
pub fn person_works(credits: &Value) -> Vec<(Value, f64)> {
    let mut best: Vec<(Value, f64)> = Vec::new();
    for (list, crew) in [("cast", false), ("crew", true)] {
        for v in credits.get(list).and_then(Value::as_array).into_iter().flatten() {
            let bonus = if crew {
                if model::str_of(v, "job").as_deref() != Some("Director") {
                    continue;
                }
                LEAD
            } else {
                let role = model::str_of(v, "character").unwrap_or_default().to_lowercase();
                if role.contains("self") {
                    continue;
                }
                match v.get("order").and_then(Value::as_u64).unwrap_or(99) {
                    0..=2 => LEAD,
                    3..=6 => LEAD / 2.0,
                    _ => 0.0,
                }
            };
            let genres = v.get("genre_ids").and_then(Value::as_array);
            if genres.into_iter().flatten().filter_map(Value::as_u64).any(|g| NOT_WORKS.contains(&g)) {
                continue;
            }
            let key = |x: &Value| (x.get("media_type").cloned(), x.get("id").and_then(Value::as_u64));
            match best.iter_mut().find(|(b, _)| key(b) == key(v)) {
                Some(b) => b.1 = b.1.max(bonus),
                None => best.push((v.clone(), bonus)),
            }
        }
    }
    let votes = |v: &Value| v.get("vote_count").and_then(Value::as_u64).unwrap_or(0);
    best.sort_by_key(|(v, _)| std::cmp::Reverse(votes(v)));
    best.truncate(PERSON_WORKS);
    best
}

/// The series of `/search/collection` results whose name holds every word of `name` (TMDB id).
pub fn series(found: &Value, name: &str) -> Option<u64> {
    let none = HashMap::new();
    found
        .get("results")?
        .as_array()?
        .iter()
        .find(|v| model::str_of(v, "name").is_some_and(|n| coverage(name, &canon(&normalize(&n)), &none).all))
        .and_then(|v| v.get("id")?.as_u64())
}

/// Part `n` (from 1) of a `/collection/{id}` answer, by release date; unreleased parts do not count.
pub fn series_part(collection: &Value, n: usize) -> Option<Value> {
    let mut parts: Vec<&Value> = collection
        .get("parts")?
        .as_array()?
        .iter()
        .filter(|v| model::str_of(v, "release_date").is_some_and(|d| !d.is_empty()))
        .collect();
    parts.sort_by_key(|v| model::str_of(v, "release_date"));
    parts.get(n.checked_sub(1)?).map(|v| (*v).clone())
}

/// Adds works found through a person, studio or series; they count as fitting the query with `bonus` on top. A work
/// already found by title keeps its place and gains the bonus.
pub fn add_picked(cands: &mut Vec<Candidate>, seen: &mut HashSet<(MediaType, u64)>, works: Vec<(Value, f64)>) {
    for (v, bonus) in works {
        let Some(item) = model::item_from(&v, Some(MediaType::Movie)) else { continue };
        if let Some(c) = cands.iter_mut().find(|c| c.hit.item.kind == item.kind && c.hit.item.id == item.id) {
            c.pick = Some(c.pick.unwrap_or(0.0).max(bonus));
            c.direct = true;
            continue;
        }
        let mut more = candidates([&serde_json::json!({ "results": [v] })], seen, true);
        for c in &mut more {
            c.pick = Some(bonus);
        }
        cands.append(&mut more);
    }
}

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
    /// People whose name is what was typed (page 1 only), the best known first.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub people: Vec<Person>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Person {
    pub id: u64,
    pub name: String,
    pub photo: Option<String>,
    /// Up to three titles, joined with ", ".
    pub known_for: String,
}

/// At most this many people beside the titles.
const PEOPLE: usize = 5;

/// People whose name carries every word of `query`, from `/search/person` and the person entries of `/search/multi`.
/// One typo is allowed from two words on. Entries without a photo or a title are left out.
pub fn people<'a>(pages: impl IntoIterator<Item = &'a Value>, query: &str) -> Vec<Person> {
    let none = HashMap::new();
    let words = query.split_whitespace().count();
    if query.chars().filter(|c| c.is_alphabetic()).count() < 3 {
        return Vec::new();
    }
    let mut seen = HashSet::new();
    let mut out: Vec<(f64, Person)> = Vec::new();
    for v in pages.into_iter().filter_map(|p| p.get("results")?.as_array()).flatten() {
        // `/search/person` answers carry the type only sometimes
        if v.get("media_type").and_then(Value::as_str).is_some_and(|t| t != "person") {
            continue;
        }
        let (Some(id), Some(name)) = (v.get("id").and_then(Value::as_u64), model::str_of(v, "name")) else { continue };
        let c = coverage(query, &normalize(&name), &none);
        if !c.all || c.edits > usize::from(words > 1) {
            continue;
        }
        let works = v.get("known_for").and_then(Value::as_array).into_iter().flatten();
        let known_for: Vec<String> = works.filter_map(|w| model::str_of(w, "title").or_else(|| model::str_of(w, "name"))).take(3).collect();
        let photo = model::image("w300", v, "profile_path");
        if known_for.is_empty() || photo.is_none() || !seen.insert(id) {
            continue;
        }
        let popularity = v.get("popularity").and_then(Value::as_f64).unwrap_or(0.0);
        out.push((popularity, Person { id, name, photo, known_for: known_for.join(", ") }));
    }
    out.sort_by(|a, b| b.0.total_cmp(&a.0));
    out.into_iter().take(PEOPLE).map(|(_, p)| p).collect()
}

pub struct Candidate {
    hit: Hit,
    names: Vec<String>,
    popularity: f64,
    /// Returned by TMDB for the query as typed.
    direct: bool,
    /// Found through a person, studio or series, with this bonus.
    pick: Option<f64>,
}

fn push_name(names: &mut Vec<String>, n: String) {
    let c = canon(&n);
    for x in [n, c] {
        if !x.is_empty() && !names.contains(&x) {
            names.push(x);
        }
    }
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
        let mut names = Vec::new();
        push_name(&mut names, normalize(&item.title));
        for key in ["original_title", "original_name"] {
            if let Some(n) = model::str_of(v, key) {
                push_name(&mut names, normalize(&n));
            }
        }
        let minor = item.poster.is_none() || (votes < MINOR_VOTES && popularity < MINOR_POPULARITY);
        out.push(Candidate { hit: Hit { item, votes, minor, guess: false }, names, popularity, direct, pick: None });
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
            push_name(&mut cands[i].names, normalize(&item.title));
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
fn close(q: &[char], t: &[char], last: bool, shortest: usize, long: bool) -> Option<(usize, bool)> {
    if q == t || same_word(q, t) {
        return Some((0, false));
    }
    if last && q.len() >= 2 && t.starts_with(q) {
        return Some((0, true));
    }
    let tol = tolerance(q.len().min(t.len())).min(if shortest == usize::MAX { usize::MAX } else { tolerance(shortest).max(1) });
    // in a query of three or more words a four-letter word may have one wrong letter ("alles steht kopp")
    if tol == 0 && long && shortest == usize::MAX && q.len() == 4 && t.len() == 4 {
        return (q.iter().zip(t).filter(|(a, b)| a != b).count() == 1).then_some((1, false));
    }
    // umlauts typed as two letters ("koenig" = "konig"), on both sides; at least one edit ("michael" stays itself)
    let folded = || {
        let (fq, ft) = (fold(q), fold(t));
        (fq != q || ft != t).then(|| distance(&fq, &ft, tol).map(|d| (d.max(1), false))).flatten()
    };
    if tol == 0 {
        return if shortest == usize::MAX { folded().filter(|(d, _)| *d == 1) } else { None };
    }
    distance(q, t, tol).map(|d| (d, false)).or_else(folded)
}

/// Common abbreviations that stand for the whole word in titles ("dr strange" = "doctor strange").
const SHORT_FORMS: [(&str, &str); 7] = [("dr", "doctor"), ("dr", "doktor"), ("mr", "mister"), ("st", "saint"), ("st", "sankt"), ("vs", "versus"), ("jr", "junior")];

fn same_word(q: &[char], t: &[char]) -> bool {
    let (q, t): (String, String) = (q.iter().collect(), t.iter().collect());
    SHORT_FORMS.iter().any(|(a, b)| (q == *a && t == *b) || (q == *b && t == *a))
}

/// A word with "ae", "oe", "ue" as the umlaut's plain letter ("koenig" -> "konig"; "ue" after "q" stays).
fn fold(w: &[char]) -> Vec<char> {
    let mut out: Vec<char> = Vec::with_capacity(w.len());
    for (i, c) in w.iter().enumerate() {
        if *c == 'e' && i > 0 && matches!(w[i - 1], 'a' | 'o' | 'u') && !(w[i - 1] == 'u' && i > 1 && w[i - 2] == 'q') {
            continue;
        }
        out.push(*c);
    }
    out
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
    let long = q.len() >= 3;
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
                    if let Some((e, cut)) = close(&piece, &t, last, q_short.min(t_short), long)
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
    // found through a person, studio or series: fits like a title that is the query, its bonus on top
    if let Some(bonus) = c.pick {
        let s = fame + 1.5 + FIT[3] + bonus;
        if (true, s) > (best.0 > 0, best.1) {
            best = (if bonus >= PART { 4 } else { 3 }, s, 1.0);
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

/// Whether a well-known work's title is exactly the typed words, none of them changed: only then a spelling fix
/// from the local list cannot help ("batmann" finds "The New Batman Adventures", "ironman" "Tetsuo: The Iron Man").
pub fn plain_match(cands: &[Candidate], query: &str) -> bool {
    let none = HashMap::new();
    cands.iter().any(|c| {
        c.direct && c.hit.votes >= KNOWN_VOTES && c.names.iter().any(|n| {
            let cv = coverage(query, n, &none);
            cv.full && cv.edits == 0
        })
    })
}

/// Score lost for age: nothing up to `AGE_FREE` years, then `AGE_COST` per year (unknown or future years none).
fn age_cost(year: Option<i32>, this_year: i32) -> f64 {
    year.map_or(0.0, |y| f64::from((this_year - y - AGE_FREE).max(0)) * AGE_COST)
}

/// Titles holding every query word first, best first within (fit, fame, age); minor hits after all others; variant
/// hits covering too little dropped, and once some title holds every query word, variant hits that do not
/// ("stranger tings" -> "On Stranger Tides"). `queries` are normalized (the first as typed); `weights` from
/// `Known::word_weights`; `this_year` ages the works.
/// `year` is the year typed after the title (see `Plan`).
pub fn rank(cands: Vec<Candidate>, queries: &[String], weights: &HashMap<String, f64>, this_year: i32, year: Option<i32>) -> Vec<Hit> {
    let mut scored: Vec<((bool, f64), Candidate)> = cands
        .into_iter()
        .filter_map(|mut c| {
            let (fit, score, share) = judge(&c, queries, weights);
            if !c.direct && share < MIN_SHARE {
                return None;
            }
            c.hit.guess = !c.direct && fit > 0;
            let num = queries.first().map_or(0.0, |q| number_fit(q, &c.names));
            let score = score - age_cost(c.hit.item.year, this_year) + year_fit(year, c.hit.item.year, &c.names) + num;
            Some(((fit > 0, score), c))
        })
        .collect();
    if scored.iter().any(|((all, _), c)| *all && !c.hit.minor) {
        // a series part ("toy story 2") asks for that series: a direct hit without every word is off-topic
        let part = queries.first().is_some_and(|q| q.split(' ').count() >= 2 && q.rsplit(' ').next().is_some_and(|n| n.len() <= 2 && is_num(n)));
        scored.retain(|((all, _), c)| (c.direct && !part) || *all);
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
    // umlauts typed as two letters: TMDB only knows "konig der lowen" ("koenig der loewen")
    let chars: Vec<char> = query.chars().collect();
    add(fold(&chars).into_iter().collect());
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

    #[test]
    fn people_only_when_the_name_is_typed() {
        let who = |id: u64, name: &str, popularity: f64, photo: Option<&str>, film: &str| {
            serde_json::json!({ "id": id, "name": name, "popularity": popularity, "profile_path": photo, "known_for": [{ "title": film }, { "name": "Serie" }] })
        };
        let v = serde_json::json!({ "results": [
            who(1, "Timothée Lambert", 1.0, Some("/a.jpg"), "A"),
            who(2, "Timothée Chalamet", 20.0, Some("/b.jpg"), "Dune"),
            who(3, "Timothée Ohne Bild", 30.0, None, "B"),
            { "id": 4, "media_type": "movie", "name": "Timothée" }
        ] });
        let ids = |q: &str| people([&v, &v], &normalize(q)).iter().map(|p| p.id).collect::<Vec<_>>();
        assert_eq!(ids("Timothée"), [2, 1], "best known first, never twice");
        assert_eq!(ids("timothee chalamt"), [2], "one typo in a full name");
        assert!(ids("dune").is_empty() && ids("ti").is_empty() && ids("timothee dune").is_empty());
        assert_eq!(people([&v], "timothee chalamet")[0].known_for, "Dune, Serie");
    }

    /// Ranked as in 2026, so the fixtures age the same way every year.
    fn rank(cands: Vec<Candidate>, queries: &[String], weights: &HashMap<String, f64>) -> Vec<Hit> {
        super::rank(cands, queries, weights, 2026, None)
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
    #[test]
    fn plan_cuts_the_year_and_spells_out_abbreviations() {
        let p = plan("Superman 1978", 2026);
        assert_eq!((p.query.as_str(), p.ask.as_str(), p.year), ("superman", "superman", Some(1978)));
        assert_eq!(p.extra, vec!["Superman 1978".to_owned()], "titles holding the year are still asked for");
        // a lone number and a future year are titles
        assert_eq!(plan("1917", 2026).year, None);
        assert_eq!(plan("blade runner 2049", 2026).year, None);
        let hp = plan("hp 3", 2026);
        assert!(hp.alias && hp.extra.is_empty());
        assert_eq!(hp.query, "harry potter 3");
        assert_eq!(hp.part, Some(("harry potter".to_owned(), 3)));
        assert_eq!(plan("lotr", 2026).ask, "lord of the rings");
        // only whole words: "hope" is no abbreviation
        assert!(!plan("hope", 2026).alias);
        assert_eq!(plan("ghibli", 2026).studio, Some(10342));
        assert_eq!(plan("pixar", 2026).studio, Some(3));
        assert_eq!(plan("kiki", 2026).extra, vec!["kikis".to_owned()]);
        assert_eq!(plan("toy story", 2026), Plan { query: "toy story".into(), ask: "toy story".into(), ..Default::default() });
    }

    #[test]
    fn numbers_meet_in_one_form() {
        assert_eq!(canon("toy story drei"), "toy story 3");
        assert_eq!(canon("toy story iii"), "toy story 3");
        assert_eq!(canon("der hobbit teil 2"), "der hobbit 2");
        assert_eq!(canon("dune part two"), "dune 2");
        assert_eq!(canon("rocky v"), "rocky 5");
        // not the first word, "v"/"x" only at the end, number words only at the end
        assert_eq!(canon("drei haselnusse fur aschenbrodel"), "drei haselnusse fur aschenbrodel");
        assert_eq!(canon("batman v superman"), "batman v superman");
        assert_eq!(canon("ii"), "ii");
    }

    #[test]
    fn year_and_number_steer_the_ranking() {
        let names = |s: &str| vec![canon(&normalize(s))];
        assert_eq!(year_fit(Some(1978), Some(1978), &names("Superman")), YEAR_HIT);
        assert_eq!(year_fit(Some(1978), Some(2025), &names("Superman")), YEAR_MISS);
        assert_eq!(year_fit(Some(1984), Some(2020), &names("Wonder Woman 1984")), YEAR_HIT);
        assert_eq!(year_fit(None, Some(2020), &names("Superman")), 0.0);
        assert_eq!(number_fit("toy story 4", &names("Toy Story 4")), NUM_HIT);
        assert_eq!(number_fit("toy story 4", &names("Toy Story 3")), NUM_MISS);
        assert_eq!(number_fit("toy story 4", &names("Toy Story")), 0.0);
        assert_eq!(number_fit("1917", &names("1917")), 0.0);
        let p = pages(&[r#"{"results":[
 {"media_type":"movie","id":10193,"title":"Toy Story 3","release_date":"2010-06-16","poster_path":"/a.jpg","vote_count":15000,"popularity":20.0},
 {"media_type":"movie","id":301528,"title":"A Toy Story: Alles hört auf kein Kommando","original_title":"Toy Story 4","release_date":"2019-06-19","poster_path":"/b.jpg","vote_count":10000,"popularity":15.0}]}"#]);
        let hits = rank(candidates(&p, &mut HashSet::new(), true), &[plan("toy story vier", 2026).query], &HashMap::new());
        assert_eq!(hits[0].item.id, 301528);
    }

    #[test]
    fn a_name_brings_the_persons_works() {
        let p = pages(&[r#"{"results":[
 {"media_type":"person","id":3223,"name":"Robert Downey Jr.","popularity":30.0},
 {"media_type":"movie","id":185444,"title":"Evocateur: The Morton Downey Jr. Movie","poster_path":"/e.jpg","vote_count":20,"popularity":1.0}]}"#]);
        let mut seen = HashSet::new();
        let mut cands = candidates(&p, &mut seen, true);
        let q = plan("robert downey jr", 2026).query;
        assert_eq!(person(&p, &cands, &q), Some(3223));
        assert_eq!(person(&p, &cands, "robert"), None, "a part of the name is not the person");
        let credits: Value = serde_json::from_str(r#"{"cast":[
 {"media_type":"movie","id":1726,"title":"Iron Man","order":0,"character":"Tony Stark","poster_path":"/i.jpg","vote_count":27000,"popularity":10.0,"genre_ids":[28]},
 {"media_type":"tv","id":59941,"name":"The Tonight Show","order":0,"character":"Self","poster_path":"/t.jpg","vote_count":40000,"popularity":10.0,"genre_ids":[10767]},
 {"media_type":"movie","id":299534,"title":"Avengers: Endgame","order":0,"character":"Tony Stark","poster_path":"/v.jpg","vote_count":20000,"popularity":12.0,"genre_ids":[28]}],
 "crew":[{"media_type":"movie","id":1726,"title":"Iron Man","job":"Executive Producer","vote_count":27000}]}"#).unwrap();
        let works = person_works(&credits);
        assert_eq!(works.iter().map(|(v, _)| v["id"].as_u64().unwrap()).collect::<Vec<_>>(), vec![1726, 299534]);
        add_picked(&mut cands, &mut seen, works);
        let hits = rank(cands, &[q], &HashMap::new());
        assert_eq!(hits[0].item.id, 1726);
        assert_eq!(hits[2].item.id, 185444);
    }

    #[test]
    fn a_numbered_series_finds_its_part() {
        let found: Value = serde_json::from_str(r#"{"results":[{"id":1,"name":"Harry Potter Ghost"},{"id":1241,"name":"Harry Potter Filmreihe"}]}"#).unwrap();
        assert_eq!(series(&found, "harry potter"), Some(1));
        assert_eq!(series(&found, "der hobbit"), None);
        let c: Value = serde_json::from_str(r#"{"parts":[{"id":672,"release_date":"2002-11-13"},{"id":671,"release_date":"2001-11-16"},{"id":9,"release_date":""},{"id":673,"release_date":"2004-05-31"}]}"#).unwrap();
        assert_eq!(series_part(&c, 3).and_then(|v| v["id"].as_u64()), Some(673));
        assert!(series_part(&c, 4).is_none() && series_part(&c, 0).is_none());
    }

    #[test]
    fn coverage_knows_umlaut_digraphs_short_forms_and_short_typos() {
        let none = HashMap::new();
        let c = |q: &str, n: &str| coverage(&normalize(q), &normalize(n), &none);
        // "oe" for "ö" on either side, "ue" for "ü" even in a short word
        assert!(c("der koenig der loewen", "Der König der Löwen").full);
        assert!(c("ein fall fuer zwei", "Ein Fall für Zwei").full);
        assert!(c("fur", "Für").all);
        // folding never makes a different word equal for free
        let m = c("michael", "Michal");
        assert!(m.all && m.edits >= 1 && !m.exact);
        assert!(!c("quest", "Qust").exact);
        // abbreviations stand for the word
        assert!(c("dr strange", "Doctor Strange").exact);
        assert!(c("doctor who", "Dr. Who").exact);
        // one wrong letter in a four-letter word only inside a longer query
        assert!(c("alles steht kopp", "Alles steht Kopf").full);
        assert!(!c("kopp", "Kopf").all);
        assert!(!c("star kind", "Star Kong").all);
        assert!(!c("alles steht kopa", "Alles steht Kopf Kopf").full);
    }

    #[test]
    fn umlaut_digraphs_are_asked_first() {
        assert_eq!(variants("der koenig der loewen").first().map(String::as_str), Some("der konig der lowen"));
        assert!(!variants("king kong").iter().any(|v| v == "king kong"));
        assert_eq!(fold(&"queen blue".chars().collect::<Vec<_>>()).into_iter().collect::<String>(), "queen blu");
    }

    /// Shaped like `/search/multi` for "toy story 2": the film, a short, an unrelated side story.
    const TOY_STORY_2: &str = r#"{"results":[
 {"media_type":"movie","id":863,"title":"Toy Story 2","release_date":"1999-10-30","poster_path":"/t.jpg","vote_count":14000,"popularity":12.0},
 {"media_type":"movie","id":77887,"title":"Toy Story Toons: Kleine Portion","original_title":"Small Fry","release_date":"2011-11-23","poster_path":"/s.jpg","vote_count":400,"popularity":2.0},
 {"media_type":"movie","id":900,"title":"Crayon Shin-chan Side Story","release_date":"2016-01-01","poster_path":"/c.jpg","vote_count":20,"popularity":1.0}
]}"#;

    #[test]
    fn a_series_part_keeps_only_titles_of_the_series() {
        let p = pages(&[TOY_STORY_2]);
        let hits = rank(candidates(&p, &mut HashSet::new(), true), &[canon(&normalize("toy story 2"))], &HashMap::new());
        let ids: Vec<u64> = hits.iter().map(|h| h.item.id).collect();
        assert_eq!(ids, vec![863, 77887]);
        // without a part number the loosely fitting hit stays
        let hits = rank(candidates(&p, &mut HashSet::new(), true), &[normalize("toy story")], &HashMap::new());
        assert_eq!(hits.len(), 3);
    }

    #[test]
    fn a_typo_hit_inside_a_longer_title_is_no_plain_match() {
        let p = pages(&[r#"{"results":[{"media_type":"tv","id":4625,"name":"The New Batman Adventures","first_air_date":"1997-09-13","poster_path":"/b.jpg","vote_count":500,"popularity":9.0}]}"#]);
        let cands = candidates(&p, &mut HashSet::new(), true);
        assert!(good_match(&cands, "batmann"));
        assert!(!plain_match(&cands, "batmann"));
        assert!(!plain_match(&cands, "new batman"));
        assert!(plain_match(&cands, "the new batman adventures"));
    }
}

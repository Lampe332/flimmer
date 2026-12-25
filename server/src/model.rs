use serde::{Deserialize, Serialize};
use serde_json::Value;

const IMG: &str = "https://image.tmdb.org/t/p";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaType {
    Movie,
    Tv,
}

impl MediaType {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "movie" => Some(Self::Movie),
            "tv" => Some(Self::Tv),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Movie => "movie",
            Self::Tv => "tv",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Item {
    pub id: u64,
    #[serde(rename = "type")]
    pub kind: MediaType,
    pub title: String,
    pub year: Option<i32>,
    pub poster: Option<String>,
    pub backdrop: Option<String>,
    pub rating: Option<f64>,
    pub overview: String,
}

/// Cuts a text to `max` characters.
fn clip(text: &mut String, max: usize) {
    if let Some((at, _)) = text.char_indices().nth(max) {
        text.truncate(at);
    }
}

/// Stored pictures are TMDB pictures. Anything else (an import file, a foreign request) is dropped, so the UI
/// never loads an image from an address someone slipped in.
fn tmdb_image(url: Option<String>) -> Option<String> {
    url.filter(|u| u.starts_with("https://image.tmdb.org/t/p/") && u.len() <= 300 && !u.contains(['"', '<', '>', ' ', '\\']))
}

impl Item {
    /// Brings a card that came from outside (request body, import file) into the shape Flimmer stores.
    pub fn clean(&mut self) {
        clip(&mut self.title, 300);
        clip(&mut self.overview, 4000);
        self.poster = tmdb_image(self.poster.take());
        self.backdrop = tmdb_image(self.backdrop.take());
        self.year = self.year.filter(|y| (1870..=2200).contains(y));
        self.rating = self.rating.filter(|r| r.is_finite() && (0.0..=10.0).contains(r));
    }
}

impl WatchMeta {
    pub fn clean(&mut self) {
        self.item.clean();
        if let Some(name) = self.episode_name.as_mut() {
            clip(name, 300);
        }
        self.still = tmdb_image(self.still.take());
    }
}

/// What the UI hands over with a progress save, kept so lists render without TMDB calls.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WatchMeta {
    pub item: Item,
    #[serde(default)]
    pub episode_name: Option<String>,
    #[serde(default)]
    pub still: Option<String>,
    /// Marked as watched by hand (no watch time). Lives in the JSON `data`, so sync carries it and
    /// older devices just ignore it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub manual: bool,
    /// Progress before the first hand mark, so "not watched" can put the real resume point back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prior: Option<Prior>,
}

/// A progress row's state as it was before marking by hand.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Prior {
    pub position: f64,
    pub duration: f64,
    pub finished: bool,
}

#[derive(Debug, Serialize)]
pub struct Genre {
    pub id: u64,
    pub name: String,
}

#[derive(Debug, Serialize)]
pub struct CastMember {
    pub id: u64,
    pub name: String,
    pub character: String,
    pub profile: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct Season {
    pub season_number: u32,
    pub name: String,
    pub episode_count: u32,
    pub poster: Option<String>,
    pub air_date: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct Details {
    #[serde(flatten)]
    pub item: Item,
    pub original_title: String,
    pub imdb_id: Option<String>,
    pub genres: Vec<Genre>,
    pub runtime: Option<u32>,
    pub tagline: Option<String>,
    pub trailer_youtube_key: Option<String>,
    pub seasons: Vec<Season>,
    pub cast: Vec<CastMember>,
    pub recommendations: Vec<Item>,
    pub facts: Facts,
    /// Age rating of the user's region ("12", "PG-13"), see [`certification`].
    pub certification: Option<String>,
}

/// The age rating from `release_dates` (movies) or `content_ratings` (series) of a title answer: the first of
/// `regions` that has one. A movie carries one per release; the cinema's counts before the others.
pub fn certification(v: &Value, kind: MediaType, regions: &[&str]) -> Option<String> {
    let key = if kind == MediaType::Movie { "release_dates" } else { "content_ratings" };
    let all = v.get(key)?.get("results")?.as_array()?;
    regions.iter().find_map(|region| {
        let here = all.iter().filter(|r| r.get("iso_3166_1").and_then(Value::as_str) == Some(region));
        let given = |x: &Value, key: &str| str_of(x, key).map(|s| s.trim().to_owned()).filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("nr"));
        if kind == MediaType::Tv {
            return here.filter_map(|r| given(r, "rating")).next();
        }
        let releases: Vec<&Value> = here.filter_map(|r| r.get("release_dates")?.as_array()).flatten().collect();
        let cinema = releases.iter().filter(|r| r.get("type").and_then(Value::as_u64) == Some(3));
        cinema.chain(releases.iter()).find_map(|r| given(r, "certification"))
    })
}

#[derive(Debug, Serialize)]
pub struct Collection {
    pub id: u64,
    pub name: String,
    pub poster: Option<String>,
    pub backdrop: Option<String>,
    /// The movies of the collection by release (filled from `/collection/{id}`), empty when that is unknown.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub parts: Vec<Item>,
}

/// The movies of a TMDB collection, oldest first; unreleased ones (no date) last.
pub fn collection_parts(v: &Value) -> Vec<Item> {
    let mut parts: Vec<(Option<String>, Item)> = v
        .get("parts")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|p| Some((str_of(p, "release_date"), item_from(p, Some(MediaType::Movie))?)))
        .collect();
    parts.sort_by(|a, b| match (&a.0, &b.0) {
        (Some(x), Some(y)) => x.cmp(y),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => std::cmp::Ordering::Equal,
    });
    parts.into_iter().map(|(_, i)| i).collect()
}

/// The plain facts of a title for the "About" card. Every field is left out when TMDB has nothing for it.
/// Countries are ISO 3166-1 codes and languages ISO 639-1 codes, so the app names them in its own language.
#[derive(Debug, Default, Serialize)]
pub struct Facts {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub directors: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub writers: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub creators: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub networks: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub studios: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub countries: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_language: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub spoken_languages: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub budget: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revenue: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// Movie: release date. Show: first air date.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_air_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub number_of_seasons: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub number_of_episodes: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collection: Option<Collection>,
}

#[derive(Debug, Serialize)]
pub struct Episode {
    pub episode_number: u32,
    pub name: String,
    pub overview: String,
    pub still: Option<String>,
    pub air_date: Option<String>,
    pub runtime: Option<u32>,
}

#[derive(Debug, Serialize)]
pub struct SeasonDetails {
    pub season_number: u32,
    pub name: String,
    pub episodes: Vec<Episode>,
}

#[derive(Debug, Serialize)]
pub struct Page {
    pub results: Vec<Item>,
    pub page: u64,
    pub total_pages: u64,
    /// all matches, also those past the last page TMDB hands out
    pub total_results: u64,
}

// ---------- helpers ----------

pub(crate) fn str_of(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned)
}

fn string_or_empty(v: &Value, key: &str) -> String {
    str_of(v, key).unwrap_or_default()
}

fn u32_of(v: &Value, key: &str) -> Option<u32> {
    v.get(key).and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok())
}

pub fn image(size: &str, v: &Value, key: &str) -> Option<String> {
    str_of(v, key).map(|p| format!("{IMG}/{size}{p}"))
}

fn year_of(date: Option<String>) -> Option<i32> {
    date.and_then(|d| d.get(..4).and_then(|y| y.parse().ok()))
}

/// Maps a TMDB movie/tv object to an `Item`. Uses `media_type` when present,
/// otherwise `fallback`. Returns `None` for people or unknown types.
pub fn item_from(v: &Value, fallback: Option<MediaType>) -> Option<Item> {
    let kind = match v.get("media_type").and_then(Value::as_str) {
        Some(t) => MediaType::parse(t)?,
        None => fallback?,
    };
    let id = v.get("id")?.as_u64()?;
    let (title, date) = match kind {
        MediaType::Movie => (string_or_empty(v, "title"), str_of(v, "release_date")),
        MediaType::Tv => (string_or_empty(v, "name"), str_of(v, "first_air_date")),
    };
    let votes = v.get("vote_count").and_then(Value::as_u64).unwrap_or(0);
    let rating = if votes == 0 {
        None
    } else {
        v.get("vote_average").and_then(Value::as_f64).map(|r| (r * 10.0).round() / 10.0)
    };
    Some(Item {
        id,
        kind,
        title,
        year: year_of(date),
        poster: image("w500", v, "poster_path"),
        backdrop: image("w1280", v, "backdrop_path"),
        rating,
        overview: string_or_empty(v, "overview"),
    })
}

pub fn items_from(v: &Value, fallback: Option<MediaType>) -> Vec<Item> {
    v.get("results")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(|r| item_from(r, fallback)).collect())
        .unwrap_or_default()
}

pub fn page_from(v: &Value, fallback: Option<MediaType>) -> Page {
    Page {
        results: items_from(v, fallback),
        page: v.get("page").and_then(Value::as_u64).unwrap_or(1),
        // TMDB refuses pages above 500.
        total_pages: v.get("total_pages").and_then(Value::as_u64).unwrap_or(0).min(500),
        total_results: v.get("total_results").and_then(Value::as_u64).unwrap_or(0),
    }
}

pub fn genres_from(v: &Value) -> Vec<Genre> {
    v.get("genres")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|g| Some(Genre { id: g.get("id")?.as_u64()?, name: string_or_empty(g, "name") }))
                .collect()
        })
        .unwrap_or_default()
}

/// Picks a YouTube trailer: `pref` language first (e.g. "de"), then English, then any language.
fn trailer_key(v: &Value, pref: &str) -> Option<String> {
    let videos = v.pointer("/videos/results")?.as_array()?;
    let trailers: Vec<&Value> = videos
        .iter()
        .filter(|x| {
            x.get("site").and_then(Value::as_str) == Some("YouTube")
                && x.get("type").and_then(Value::as_str) == Some("Trailer")
        })
        .collect();
    let lang = |l: &str| {
        trailers
            .iter()
            .filter(|x| x.get("iso_639_1").and_then(Value::as_str) == Some(l))
            // official trailers first
            .max_by_key(|x| x.get("official").and_then(Value::as_bool).unwrap_or(false))
            .copied()
    };
    lang(pref)
        .or_else(|| lang("en"))
        .or_else(|| lang("de"))
        .or_else(|| trailers.first().copied())
        .and_then(|x| str_of(x, "key"))
}

/// `trailer_lang`: ISO 639-1 code of the preferred trailer language.
pub fn details_from(v: &Value, kind: MediaType, trailer_lang: &str) -> Option<Details> {
    let item = item_from(v, Some(kind))?;

    let (original_title, imdb_id, runtime) = match kind {
        MediaType::Movie => (
            string_or_empty(v, "original_title"),
            str_of(v, "imdb_id"),
            u32_of(v, "runtime").filter(|r| *r > 0),
        ),
        MediaType::Tv => (
            string_or_empty(v, "original_name"),
            v.get("external_ids").and_then(|e| str_of(e, "imdb_id")),
            v.get("episode_run_time")
                .and_then(Value::as_array)
                .and_then(|a| a.first())
                .and_then(Value::as_u64)
                .and_then(|n| u32::try_from(n).ok()),
        ),
    };

    let seasons = match kind {
        MediaType::Movie => Vec::new(),
        MediaType::Tv => seasons_from(v),
    };

    let cast = v
        .pointer("/credits/cast")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .take(12)
                .map(|c| CastMember {
                    id: c.get("id").and_then(Value::as_u64).unwrap_or(0),
                    name: string_or_empty(c, "name"),
                    character: string_or_empty(c, "character"),
                    profile: image("w300", c, "profile_path"),
                })
                .collect()
        })
        .unwrap_or_default();

    let recommendations = v
        .get("recommendations")
        .map(|r| items_from(r, Some(kind)).into_iter().take(20).collect())
        .unwrap_or_default();

    Some(Details {
        item,
        original_title,
        imdb_id,
        genres: genres_from(v),
        runtime,
        tagline: str_of(v, "tagline"),
        trailer_youtube_key: trailer_key(v, trailer_lang),
        seasons,
        cast,
        recommendations,
        facts: facts_from(v, kind),
        certification: None,
    })
}

/// `name` of each object in the array `key`, without empty or repeated names, at most `max`.
fn names_of(v: &Value, key: &str, max: usize) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for n in v.get(key).and_then(Value::as_array).into_iter().flatten().filter_map(|x| str_of(x, "name")) {
        if out.len() < max && !out.contains(&n) {
            out.push(n);
        }
    }
    out
}

/// Crew names with one of `jobs`, in credit order, without repeats, at most three.
fn crew_with(v: &Value, jobs: &[&str]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let crew = v.pointer("/credits/crew").and_then(Value::as_array).into_iter().flatten();
    for c in crew.filter(|c| c.get("job").and_then(Value::as_str).is_some_and(|j| jobs.contains(&j))) {
        if let Some(n) = str_of(c, "name")
            && out.len() < 3
            && !out.contains(&n)
        {
            out.push(n);
        }
    }
    out
}

fn codes_of(v: &Value, key: &str, code: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for c in v.get(key).and_then(Value::as_array).into_iter().flatten().filter_map(|x| str_of(x, code)) {
        if !out.contains(&c) {
            out.push(c);
        }
    }
    out
}

fn positive(v: &Value, key: &str) -> Option<u64> {
    v.get(key).and_then(Value::as_u64).filter(|n| *n > 0)
}

pub fn facts_from(v: &Value, kind: MediaType) -> Facts {
    let mut countries = codes_of(v, "production_countries", "iso_3166_1");
    if countries.is_empty() {
        countries = v
            .get("origin_country")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned).collect())
            .unwrap_or_default();
    }
    let mut f = Facts {
        studios: names_of(v, "production_companies", 4),
        countries,
        original_language: str_of(v, "original_language").filter(|l| l != "xx"),
        spoken_languages: codes_of(v, "spoken_languages", "iso_639_1").into_iter().filter(|l| l != "xx").collect(),
        status: str_of(v, "status"),
        ..Facts::default()
    };
    match kind {
        MediaType::Movie => {
            f.directors = crew_with(v, &["Director"]);
            f.writers = crew_with(v, &["Screenplay", "Writer"]);
            if f.writers.is_empty() {
                f.writers = crew_with(v, &["Story", "Novel", "Author", "Original Story"]);
            }
            f.budget = positive(v, "budget");
            f.revenue = positive(v, "revenue");
            f.release_date = str_of(v, "release_date");
            f.collection = v.get("belongs_to_collection").filter(|c| c.is_object()).and_then(|c| {
                Some(Collection {
                    id: c.get("id")?.as_u64()?,
                    name: str_of(c, "name")?,
                    poster: image("w500", c, "poster_path"),
                    backdrop: image("w1280", c, "backdrop_path"),
                    parts: Vec::new(),
                })
            });
        }
        MediaType::Tv => {
            f.creators = names_of(v, "created_by", 3);
            f.networks = names_of(v, "networks", 3);
            f.release_date = str_of(v, "first_air_date");
            f.last_air_date = str_of(v, "last_air_date");
            f.number_of_seasons = u32_of(v, "number_of_seasons").filter(|n| *n > 0);
            f.number_of_episodes = u32_of(v, "number_of_episodes").filter(|n| *n > 0);
        }
    }
    f
}

#[cfg(test)]
mod facts_tests {
    use super::{MediaType, certification, facts_from};
    use serde_json::json;

    #[test]
    fn age_ratings_follow_the_region() {
        let v = json!({ "release_dates": { "results": [
            { "iso_3166_1": "US", "release_dates": [{ "certification": "PG-13", "type": 3 }] },
            { "iso_3166_1": "DE", "release_dates": [{ "certification": "16", "type": 4 }, { "certification": "12", "type": 3 }] },
            { "iso_3166_1": "CH", "release_dates": [{ "certification": "", "type": 3 }] }
        ] } });
        let of = |regions: &[&str]| certification(&v, MediaType::Movie, regions);
        assert_eq!(of(&["CH", "DE", "US"]).as_deref(), Some("12"), "an empty value is none, the cinema's comes first");
        assert_eq!(of(&["US", "CH", "DE"]).as_deref(), Some("PG-13"));
        assert_eq!(of(&["FR"]), None);
        let v = json!({ "content_ratings": { "results": [{ "iso_3166_1": "US", "rating": "TV-MA" }, { "iso_3166_1": "DE", "rating": "16" }] } });
        assert_eq!(certification(&v, MediaType::Tv, &["CH", "DE", "US"]).as_deref(), Some("16"));
        assert_eq!(certification(&json!({}), MediaType::Tv, &["DE"]), None);
    }

    #[test]
    fn movie_facts() {
        let v = json!({
            "id": 27205, "title": "Inception", "original_language": "en", "status": "Released",
            "release_date": "2010-07-15", "budget": 160000000, "revenue": 0,
            "production_companies": [{"name": "Legendary Pictures"}, {"name": "Syncopy"}, {"name": "Syncopy"}],
            "production_countries": [{"iso_3166_1": "GB"}, {"iso_3166_1": "US"}],
            "spoken_languages": [{"iso_639_1": "en"}, {"iso_639_1": "ja"}, {"iso_639_1": "xx"}],
            "belongs_to_collection": {"id": 7, "name": "Some Collection", "poster_path": "/p.jpg", "backdrop_path": null},
            "credits": {"crew": [
                {"name": "Christopher Nolan", "job": "Director"},
                {"name": "Christopher Nolan", "job": "Screenplay"},
                {"name": "Hans Zimmer", "job": "Original Music Composer"},
                {"name": "Christopher Nolan", "job": "Director"}
            ]}
        });
        let f = facts_from(&v, MediaType::Movie);
        assert_eq!(f.directors, vec!["Christopher Nolan"]);
        assert_eq!(f.writers, vec!["Christopher Nolan"]);
        assert_eq!(f.studios, vec!["Legendary Pictures", "Syncopy"]);
        assert_eq!(f.countries, vec!["GB", "US"]);
        assert_eq!(f.spoken_languages, vec!["en", "ja"]);
        assert_eq!(f.budget, Some(160_000_000));
        assert_eq!(f.revenue, None, "zero means unknown");
        let c = f.collection.as_ref().expect("collection");
        assert_eq!((c.id, c.name.as_str(), c.backdrop.is_none()), (7, "Some Collection", true));
        assert!(c.poster.as_deref().is_some_and(|p| p.ends_with("/w500/p.jpg")));
        let s = serde_json::to_value(&f).unwrap();
        assert!(s.get("creators").is_none() && s.get("number_of_seasons").is_none(), "empty fields are left out");
        assert_eq!(s["release_date"], "2010-07-15");
    }

    #[test]
    fn show_facts() {
        let v = json!({
            "id": 1396, "name": "Breaking Bad", "original_language": "en", "status": "Ended",
            "first_air_date": "2008-01-20", "last_air_date": "2013-09-29",
            "number_of_seasons": 5, "number_of_episodes": 62, "origin_country": ["US"],
            "created_by": [{"name": "Vince Gilligan"}], "networks": [{"name": "AMC"}],
            "belongs_to_collection": null, "budget": 5
        });
        let f = facts_from(&v, MediaType::Tv);
        assert_eq!(f.creators, vec!["Vince Gilligan"]);
        assert_eq!(f.networks, vec!["AMC"]);
        assert_eq!(f.countries, vec!["US"], "origin_country when there are no production countries");
        assert_eq!((f.number_of_seasons, f.number_of_episodes), (Some(5), Some(62)));
        assert_eq!(f.last_air_date.as_deref(), Some("2013-09-29"));
        assert!(f.budget.is_none() && f.collection.is_none() && f.directors.is_empty());
        assert!(serde_json::to_value(&f).unwrap().get("budget").is_none());
    }

    #[test]
    fn collection_parts_by_release() {
        let v = json!({ "parts": [
            {"id": 3, "title": "Third", "release_date": "2024-03-01"},
            {"id": 9, "title": "Someday"},
            {"id": 1, "title": "First", "release_date": "2014-05-14"},
            {"id": 2, "media_type": "person", "name": "Not a movie"}
        ]});
        let ids: Vec<u64> = super::collection_parts(&v).iter().map(|i| i.id).collect();
        assert_eq!(ids, vec![1, 3, 9]);
        assert!(super::collection_parts(&json!({})).is_empty());
    }
}

pub fn season_from(v: &Value) -> Option<SeasonDetails> {
    let episodes = v
        .get("episodes")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|e| {
                    Some(Episode {
                        episode_number: u32_of(e, "episode_number")?,
                        name: string_or_empty(e, "name"),
                        overview: string_or_empty(e, "overview"),
                        still: image("w300", e, "still_path"),
                        air_date: str_of(e, "air_date"),
                        runtime: u32_of(e, "runtime"),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Some(SeasonDetails {
        season_number: u32_of(v, "season_number")?,
        name: string_or_empty(v, "name"),
        episodes,
    })
}

fn is_latin(c: char) -> bool {
    c.is_ascii_alphabetic() || ('\u{00C0}'..='\u{024F}').contains(&c) || ('\u{1E00}'..='\u{1EFF}').contains(&c)
}

/// True when `title` has letters of a script the app language `lang` ("de-DE") does not use: Chinese or Korean on a
/// German page. Russian also reads Latin; Japanese, Chinese and Korean pages keep every title.
/// A readable title from TMDB's `alternative_titles` (movies: `titles`, shows: `results`): the app region's first,
/// then the US, then the UK, then any readable one.
pub fn readable_alternative(v: &Value, lang: &str) -> Option<String> {
    let list = v.get("titles").or_else(|| v.get("results"))?.as_array()?;
    let region = lang.split('-').nth(1).unwrap_or("");
    let ok: Vec<(&str, &str)> = list
        .iter()
        .filter_map(|t| Some((t.get("iso_3166_1")?.as_str()?, t.get("title")?.as_str()?)))
        .filter(|(_, t)| !t.trim().is_empty() && !foreign_script(t, lang))
        .collect();
    [region, "US", "GB"]
        .iter()
        .find_map(|c| ok.iter().find(|(r, _)| !c.is_empty() && r == c))
        .or_else(|| ok.first())
        .map(|(_, t)| t.to_string())
}

pub fn foreign_script(title: &str, lang: &str) -> bool {
    let readable: fn(char) -> bool = match lang.split('-').next().unwrap_or("") {
        "ja" | "zh" | "ko" => return false,
        "ru" => |c| is_latin(c) || ('\u{0400}'..='\u{04FF}').contains(&c),
        _ => is_latin,
    };
    title.chars().any(|c| c.is_alphabetic() && !readable(c))
}

#[cfg(test)]
mod script_tests {
    use super::foreign_script;

    #[test]
    fn foreign_titles() {
        assert!(foreign_script("两京十五日", "de-DE"));
        assert!(foreign_script("굿파트너", "en-US"));
        assert!(!foreign_script("Die Schöne und das Biest: Ça, 2", "de-DE"));
        assert!(!foreign_script("Брат", "ru-RU"));
        assert!(foreign_script("Брат", "fr-FR"));
        assert!(!foreign_script("굿파트너", "ja-JP"));
    }

    #[test]
    fn alternative_titles() {
        let v = serde_json::json!({ "titles": [
            { "iso_3166_1": "IN", "title": "\u{0C15}\u{0C32}\u{0C4D}\u{0C15}\u{0C3F}" },
            { "iso_3166_1": "DE", "title": "Kalki 2898 n. Chr." },
            { "iso_3166_1": "US", "title": "Kalki 2898 AD" }
        ]});
        assert_eq!(super::readable_alternative(&v, "en-US").as_deref(), Some("Kalki 2898 AD"));
        assert_eq!(super::readable_alternative(&v, "de-DE").as_deref(), Some("Kalki 2898 n. Chr."));
        assert_eq!(super::readable_alternative(&v, "fr-FR").as_deref(), Some("Kalki 2898 AD"));
        assert!(super::readable_alternative(&serde_json::json!({ "results": [] }), "en-US").is_none());
    }
}

/// The seasons of a show: the regular ones as listed, then the specials (season 0) if they have episodes. Last, so
/// that the first entry stays the first regular season. A show with nothing but specials keeps them.
fn seasons_from(v: &Value) -> Vec<Season> {
    let all: Vec<Season> = v
        .get("seasons")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|s| {
                    Some(Season {
                        season_number: u32_of(s, "season_number")?,
                        name: string_or_empty(s, "name"),
                        episode_count: u32_of(s, "episode_count").unwrap_or(0),
                        poster: image("w500", s, "poster_path"),
                        air_date: str_of(s, "air_date"),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let (specials, mut regular): (Vec<Season>, Vec<Season>) = all.into_iter().partition(|s| s.season_number == 0);
    if regular.is_empty() {
        return specials;
    }
    regular.extend(specials.into_iter().filter(|s| s.episode_count > 0));
    regular
}

#[cfg(test)]
mod season_tests {
    use super::seasons_from;
    use serde_json::json;

    #[test]
    fn specials_come_last_and_only_with_episodes() {
        let s = |n: u32, eps: u32| json!({"season_number": n, "episode_count": eps, "name": "x"});
        let nums = |v: serde_json::Value| seasons_from(&v).iter().map(|s| (s.season_number, s.episode_count)).collect::<Vec<(u32, u32)>>();
        assert_eq!(nums(json!({"seasons": [s(0, 4), s(1, 3), s(2, 2)]})), vec![(1, 3), (2, 2), (0, 4)]);
        assert_eq!(nums(json!({"seasons": [s(0, 0), s(1, 3)]})), vec![(1, 3)], "empty specials are left out");
        assert_eq!(nums(json!({"seasons": [s(0, 4)]})), vec![(0, 4)], "nothing but specials");
        assert!(nums(json!({})).is_empty());
    }
}

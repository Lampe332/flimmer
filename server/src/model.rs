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
}

#[derive(Debug, Serialize)]
pub struct Genre {
    pub id: u64,
    pub name: String,
}

#[derive(Debug, Serialize)]
pub struct CastMember {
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
    })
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

//! A person (actor, director) with their films and shows, for the cast side panel.

use std::collections::HashMap;

use serde::Serialize;
use serde_json::Value;

use crate::model::{MediaType, image};

/// TMDB genres for talk and news shows: guest spots there are not roles.
const TALK_NEWS: [u64; 2] = [10767, 10763];

#[derive(Debug, Serialize)]
pub struct Person {
    pub id: u64,
    pub name: String,
    pub profile: Option<String>,
    pub biography: String,
    pub birthday: Option<String>,
    pub deathday: Option<String>,
    pub place_of_birth: Option<String>,
    pub known_for_department: Option<String>,
    pub also_known_as: Vec<String>,
    pub imdb: Option<String>,
    pub credits: Vec<Credit>,
}

#[derive(Debug, Serialize)]
pub struct Credit {
    pub id: u64,
    #[serde(rename = "type")]
    pub kind: MediaType,
    pub title: String,
    pub year: Option<i32>,
    /// Full date, for sorting by newest.
    pub date: Option<String>,
    pub poster: Option<String>,
    pub backdrop: Option<String>,
    pub rating: Option<f64>,
    pub votes: u64,
    pub popularity: f64,
    /// Character(s) played, or the job(s) behind the camera.
    pub role: String,
    /// True when the person is in front of the camera here.
    pub acting: bool,
    /// Episodes the person is in (shows only).
    pub episodes: Option<u32>,
}

fn text(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)
}

fn credit_from(v: &Value, cast: bool) -> Option<Credit> {
    let kind = MediaType::parse(v.get("media_type")?.as_str()?)?;
    let id = v.get("id")?.as_u64()?;
    let genres = v.get("genre_ids").and_then(Value::as_array);
    if kind == MediaType::Tv && genres.is_some_and(|g| g.iter().any(|x| x.as_u64().is_some_and(|x| TALK_NEWS.contains(&x)))) {
        return None;
    }
    let (title, date) = match kind {
        MediaType::Movie => (text(v, "title"), text(v, "release_date")),
        MediaType::Tv => (text(v, "name"), text(v, "first_air_date")),
    };
    let votes = v.get("vote_count").and_then(Value::as_u64).unwrap_or(0);
    let rating = (votes > 0)
        .then(|| v.get("vote_average").and_then(Value::as_f64).map(|r| (r * 10.0).round() / 10.0))
        .flatten();
    Some(Credit {
        id,
        kind,
        title: title?,
        year: date.as_deref().and_then(|d| d.get(..4)).and_then(|y| y.parse().ok()),
        date,
        poster: image("w342", v, "poster_path"),
        backdrop: image("w780", v, "backdrop_path"),
        rating,
        votes,
        popularity: v.get("popularity").and_then(Value::as_f64).unwrap_or(0.0),
        role: text(v, if cast { "character" } else { "job" }).unwrap_or_default(),
        acting: cast,
        episodes: v.get("episode_count").and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok()),
    })
}

/// One entry per title: several characters or jobs on the same title are joined, sorted by votes (most known first).
pub fn credits_from(v: &Value) -> Vec<Credit> {
    let mut out: Vec<Credit> = Vec::new();
    let mut at: HashMap<(MediaType, u64), usize> = HashMap::new();
    for (key, cast) in [("cast", true), ("crew", false)] {
        let list = v.get(key).and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
        for c in list.iter().filter_map(|c| credit_from(c, cast)) {
            match at.get(&(c.kind, c.id)) {
                Some(&i) => {
                    let e = &mut out[i];
                    if !c.role.is_empty() && !e.role.split(" / ").any(|r| r == c.role) {
                        // Acting roles stay in front of crew jobs.
                        e.role = if e.role.is_empty() { c.role } else { format!("{} / {}", e.role, c.role) };
                    }
                    e.episodes = e.episodes.max(c.episodes);
                }
                None => {
                    at.insert((c.kind, c.id), out.len());
                    out.push(c);
                }
            }
        }
    }
    out.sort_by(|a, b| b.votes.cmp(&a.votes).then(b.popularity.total_cmp(&a.popularity)));
    out
}

pub fn person_from(v: &Value) -> Option<Person> {
    let also = v
        .get("also_known_as")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).filter(|s| s.chars().count() <= 40).take(4).map(str::to_owned).collect())
        .unwrap_or_default();
    Some(Person {
        id: v.get("id")?.as_u64()?,
        name: text(v, "name")?,
        profile: image("w500", v, "profile_path"),
        biography: text(v, "biography").unwrap_or_default(),
        birthday: text(v, "birthday"),
        deathday: text(v, "deathday"),
        place_of_birth: text(v, "place_of_birth"),
        known_for_department: text(v, "known_for_department"),
        also_known_as: also,
        imdb: v.get("external_ids").and_then(|e| text(e, "imdb_id")),
        credits: v.get("combined_credits").map(credits_from).unwrap_or_default(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn person_merges_and_sorts_credits() {
        let v = json!({
            "id": 17604, "name": "Jeremy Renner", "profile_path": "/r.jpg", "biography": " ",
            "birthday": "1971-01-07", "deathday": null, "place_of_birth": "Modesto, California, USA",
            "known_for_department": "Acting",
            "also_known_as": ["Джереми Реннер", "A name that is far too long to be shown in the small info line"],
            "external_ids": { "imdb_id": "nm0719637" },
            "combined_credits": {
                "cast": [
                    { "id": 1, "media_type": "movie", "title": "Small", "release_date": "2001-05-01", "vote_count": 10, "vote_average": 6.04, "character": "Bob", "poster_path": "/s.jpg" },
                    { "id": 2, "media_type": "movie", "title": "Big", "release_date": "", "vote_count": 900, "vote_average": 7.5, "character": "Clint" },
                    { "id": 2, "media_type": "movie", "title": "Big", "vote_count": 900, "character": "Hawkeye" },
                    { "id": 3, "media_type": "tv", "name": "Show", "first_air_date": "2021-11-24", "vote_count": 300, "character": "Mike", "episode_count": 8 },
                    { "id": 4, "media_type": "tv", "name": "Late Night", "genre_ids": [10767], "vote_count": 5000, "character": "Self" },
                    { "id": 5, "media_type": "movie", "vote_count": 1 }
                ],
                "crew": [
                    { "id": 3, "media_type": "tv", "name": "Show", "vote_count": 300, "job": "Executive Producer", "episode_count": 10 },
                    { "id": 6, "media_type": "movie", "title": "Made", "vote_count": 50, "job": "Producer" }
                ]
            }
        });
        let p = person_from(&v).unwrap();
        assert_eq!(p.name, "Jeremy Renner");
        assert_eq!(p.biography, "");
        assert_eq!(p.also_known_as, vec!["Джереми Реннер"]);
        assert_eq!(p.imdb.as_deref(), Some("nm0719637"));
        assert!(p.profile.as_deref().is_some_and(|u| u.ends_with("/w500/r.jpg")));
        let ids: Vec<u64> = p.credits.iter().map(|c| c.id).collect();
        assert_eq!(ids, vec![2, 3, 6, 1]);
        assert_eq!(p.credits[0].role, "Clint / Hawkeye");
        assert_eq!(p.credits[0].year, None);
        assert_eq!(p.credits[1].role, "Mike / Executive Producer");
        assert!(p.credits[1].acting);
        assert_eq!(p.credits[1].episodes, Some(10));
        assert!(!p.credits[2].acting);
        assert_eq!(p.credits[3].rating, Some(6.0));
        assert_eq!(p.credits[3].year, Some(2001));
    }
}

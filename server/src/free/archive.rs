//! Public domain films from the Internet Archive.

use std::time::{Duration, Instant};

use futures_util::future::join_all;
use serde_json::Value;
use url::Url;

use super::net::{Failure, Service};
use super::titles::{self, Wanted};
use super::{Candidate, File, FreeHit, Source, Stored, hit_id};
use crate::model::str_of;

/// Uploads are not checked by anyone, so a licence alone is not trusted: only films from before this year count.
pub const BEFORE: u32 = 1973;
const LICENCES: &[&str] = &["publicdomain/mark", "publicdomain/zero"];
const COLLECTIONS: &str = "feature_films OR silent_films OR SciFi_Horror OR Film_Noir OR Comedy_Films OR prelinger";
const FIELDS: &[&str] = &["identifier", "title", "year", "licenseurl", "downloads", "runtime", "description", "language"];

#[derive(Debug, Clone)]
struct Entry {
    id: String,
    title: String,
    year: u32,
    minutes: Option<u32>,
    description: String,
    language: Option<&'static str>,
}

/// Fields that are a single value or a list, depending on the upload.
fn text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Array(a) => a.iter().map(text).collect::<Vec<_>>().join(" "),
        _ => String::new(),
    }
}

/// Descriptions are HTML.
fn plain(html: &str) -> String {
    let mut out = String::new();
    let mut inside = false;
    for c in html.chars() {
        match c {
            '<' => inside = true,
            '>' if inside => {
                inside = false;
                out.push(' ');
            }
            c if !inside => out.push(c),
            _ => {}
        }
    }
    for (from, to) in [("&nbsp;", " "), ("&quot;", "\""), ("&#39;", "'"), ("&lt;", "<"), ("&gt;", ">"), ("&amp;", "&")] {
        out = out.replace(from, to);
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(600).collect()
}

/// "1:28:12", "20:33", "72 min.", "1 hour 8 minutes", "95"
fn minutes(runtime: &str) -> Option<u32> {
    let s = runtime.trim().to_lowercase();
    if s.contains(':') {
        let parts: Vec<u32> = s.split(':').map(|p| p.trim().split('.').next().unwrap_or_default().parse().ok()).collect::<Option<_>>()?;
        return match parts[..] {
            [h, m, _] => Some(h * 60 + m),
            [m, _] => Some(m),
            _ => None,
        };
    }
    let mut total = 0;
    let mut number = String::new();
    let mut unit = String::new();
    let mut add = |number: &mut String, unit: &mut String| {
        if let Ok(n) = number.parse::<u32>() {
            total += match unit.chars().next() {
                Some('h') => n * 60,
                Some('s') => 0,
                _ => n,
            };
        }
        number.clear();
        unit.clear();
    };
    for c in s.chars() {
        if c.is_ascii_digit() {
            if !unit.is_empty() {
                add(&mut number, &mut unit);
            }
            number.push(c);
        } else if c.is_alphabetic() {
            unit.push(c);
        } else if c == '.' && !number.is_empty() && unit.is_empty() {
            return None;
        }
    }
    add(&mut number, &mut unit);
    (1..=400).contains(&total).then_some(total)
}

fn language(s: &str) -> Option<Option<&'static str>> {
    match s.trim().to_lowercase().as_str() {
        "" | "zxx" | "und" | "none" | "silent" | "no language" => Some(None),
        "eng" | "en" | "english" | "en-us" => Some(Some("en")),
        "ger" | "deu" | "de" | "german" => Some(Some("de")),
        "fre" | "fra" | "fr" | "french" => Some(Some("fr")),
        "ita" | "it" | "italian" => Some(Some("it")),
        "jpn" | "ja" | "japanese" => Some(Some("ja")),
        _ => None,
    }
}

impl Entry {
    /// `None` for everything that is not clearly one old film in the public domain.
    fn read(v: &Value) -> Option<Self> {
        let id = str_of(v, "identifier").filter(|i| valid_id(i))?;
        let licence = text(&v["licenseurl"]);
        if !LICENCES.iter().any(|l| licence.contains(l)) {
            return None;
        }
        let raw = text(&v["title"]);
        let lower = raw.to_lowercase();
        let other = ["doblad", "colori", "double feature", "drive-in", "trailer", "fps", "subtitulad", "dubbed", "compilation", "collection", "episode", "commentary"];
        if other.iter().any(|w| lower.contains(w)) {
            return None;
        }
        let mut p = titles::parse(&raw);
        // "His Girl Friday - 1940", "Nosferatu 1922"
        let tail = p.title.len().checked_sub(4).and_then(|at| Some((p.title.get(..at)?, p.title.get(at..)?)));
        if let Some((rest, y)) = tail
            && let Ok(y) = y.parse::<u32>()
            && (1890..BEFORE).contains(&y)
            && !rest.trim_matches([' ', '-', '–', ',']).is_empty()
            && rest.ends_with([' ', '-'])
        {
            p.years.push(y);
            p.title = rest.trim_end_matches([' ', '-', '–', ',']).to_owned();
        }
        // An upload's year field is sometimes the year of the upload: the title's own counts first.
        let year = p.years.first().copied().or_else(|| text(&v["year"]).parse().ok()).filter(|y| (1890..BEFORE).contains(y))?;
        Some(Self { id, title: p.title, year, minutes: minutes(&text(&v["runtime"])), description: plain(&text(&v["description"])), language: language(&text(&v["language"]))? })
    }

    fn candidate(&self, minutes: u32, height: Option<u32>, files: Vec<File>, group: String) -> Candidate {
        Candidate {
            group,
            years: vec![self.year],
            stored: Stored {
                hit: FreeHit {
                    id: hit_id("archive", &self.id, ""),
                    source: Source::Archive,
                    channel: "Internet Archive".into(),
                    title: format!("{} ({})", self.title, self.year),
                    topic: String::new(),
                    description: self.description.clone(),
                    minutes,
                    height,
                    language: self.language.map(Into::into),
                    note: None,
                    subtitles: false,
                    date: None,
                    website: Some(format!("https://archive.org/details/{}", self.id)),
                    item: None,
                    season: None,
                    episode: None,
                    age: None,
                },
                files,
                archive: vec![self.id.clone()],
            },
        }
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 200 && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

async fn search(service: &Service, http: &reqwest::Client, title: Option<&[String]>, rows: u32, limit: Duration) -> Result<Vec<Entry>, Failure> {
    let mut q = format!("mediatype:movies AND licenseurl:(*publicdomain\\/mark* OR *publicdomain\\/zero*) AND collection:({COLLECTIONS})");
    if let Some(titles) = title {
        let phrase = |t: &String| format!("\"{}\"", t.chars().map(|c| if c.is_alphanumeric() || c == '\'' { c } else { ' ' }).collect::<String>().trim());
        q = format!("title:({}) AND {q}", titles.iter().map(phrase).collect::<Vec<_>>().join(" OR "));
    }
    let mut params: Vec<(&str, String)> = vec![("q", q), ("rows", rows.to_string()), ("output", "json".into()), ("sort[]", "downloads desc".into())];
    params.extend(FIELDS.iter().map(|f| ("fl[]", (*f).to_owned())));
    let v = service.json(http.get("https://archive.org/advancedsearch.php").query(&params), limit).await?;
    match v["response"]["docs"].as_array() {
        Some(docs) => Ok(docs.iter().filter_map(Entry::read).collect()),
        None => Err(Failure { status: None, text: "the Internet Archive sent no list".into() }),
    }
}

#[derive(Debug)]
pub struct Film {
    pub url: String,
    pub height: Option<u32>,
    pub minutes: Option<u32>,
}

/// The best file browsers play: H.264 in mp4 up to 1080p, the largest first.
fn best_file(id: &str, v: &Value) -> Option<Film> {
    let licence = text(&v["metadata"]["licenseurl"]);
    if !LICENCES.iter().any(|l| licence.contains(l)) || text(&v["metadata"]["access-restricted-item"]) == "true" {
        return None;
    }
    let number = |f: &Value, k: &str| text(&f[k]).parse::<u64>().unwrap_or(0);
    let best = v["files"]
        .as_array()?
        .iter()
        .filter(|f| text(&f["private"]) != "true" && text(&f["name"]).to_lowercase().ends_with(".mp4") && number(f, "height") <= 1080)
        .filter_map(|f| {
            let format = text(&f["format"]).to_lowercase();
            let rank = if format.contains("h.264") {
                2
            } else if format == "mpeg4" {
                1
            } else if format.contains("mpeg4") {
                0
            } else {
                return None;
            };
            Some((rank, number(f, "size"), f))
        })
        .max_by_key(|(rank, size, _)| (*rank, *size))?
        .2;
    let mut url = Url::parse("https://archive.org/download/").ok()?;
    url.path_segments_mut().ok()?.pop_if_empty().push(id).extend(text(&best["name"]).split('/'));
    let length = text(&best["length"]);
    let minutes = if length.contains(':') { minutes(&length) } else { length.parse::<f64>().ok().map(|s| (s / 60.0).round() as u32) };
    Some(Film { url: url.into(), height: u32::try_from(number(best, "height")).ok().filter(|h| *h > 0), minutes: minutes.filter(|m| *m > 0) })
}

pub async fn film(service: &Service, http: &reqwest::Client, id: &str, limit: Duration) -> Result<Film, Failure> {
    let gone = || Failure { status: Some(reqwest::StatusCode::NOT_FOUND), text: "the Internet Archive has no playable file of it".into() };
    if !valid_id(id) {
        return Err(gone());
    }
    let v = service.json(http.get(format!("https://archive.org/metadata/{id}")), limit).await?;
    best_file(id, &v).ok_or_else(gone)
}

pub async fn find(service: &Service, http: &reqwest::Client, w: &Wanted, limit: Duration) -> Result<Vec<Candidate>, Failure> {
    let deadline = Instant::now() + limit;
    let Some(year) = w.year.filter(|y| *y < BEFORE) else { return Ok(Vec::new()) };
    let entries = search(service, http, Some(&w.titles[..w.titles.len().min(4)]), 40, limit).await?;
    let good = entries.into_iter().filter(|e| {
        let title = titles::key(&e.title);
        titles::year_near(&[e.year], year)
            && w.titles.iter().any(|t| titles::key(t) == title)
            && e.minutes.zip(w.minutes).is_none_or(|(m, wanted)| titles::length_fits(m, wanted, true))
    });
    let looked = join_all(good.take(3).map(|e| async move {
        let f = film(service, http, &e.id, deadline.saturating_duration_since(Instant::now())).await;
        (e, f)
    }))
    .await;
    let mut out = Vec::new();
    for (e, f) in looked {
        let Ok(f) = f else { continue };
        let Some(m) = f.minutes.or(e.minutes) else { continue };
        if w.minutes.is_none_or(|wanted| titles::length_fits(m, wanted, true)) {
            out.push(e.candidate(m, f.height, vec![File { urls: vec![f.url], subtitle: None }], String::new()));
        }
    }
    Ok(out)
}

/// Nudist and burlesque films, popular in the archive.
fn risque(title: &str) -> bool {
    title
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .any(|w| matches!(w, "nudist" | "nudists" | "nude" | "nudes" | "burlesque" | "striptease" | "sex"))
}

/// The most watched ones, or those with `q` in the title.
pub async fn browse(service: &Service, http: &reqwest::Client, q: &str, limit: Duration) -> Result<Vec<Candidate>, Failure> {
    let wanted = [q.to_owned()];
    let entries = search(service, http, (!q.is_empty()).then_some(&wanted[..]), 500, limit).await?;
    Ok(entries
        .iter()
        // The front row is for everyone; a search still finds these.
        .filter(|e| !q.is_empty() || !risque(&e.title))
        .filter_map(|e| {
            // Short films and unknown lengths stay out of the row.
            let m = e.minutes.filter(|m| *m >= 40)?;
            Some(e.candidate(m, None, Vec::new(), titles::key(&e.title)))
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const PD: &str = "http://creativecommons.org/licenses/publicdomain/mark/1.0/";

    #[test]
    fn front_row_is_for_everyone() {
        assert!(risque("Diary of a Nudist"));
        assert!(!risque("The Naked City"));
        assert!(!risque("Sextette"));
    }

    #[test]
    fn runtimes() {
        for (s, m) in [("1:28:12", Some(88)), ("20:33", Some(20)), ("72 min.", Some(72)), ("68 mins", Some(68)), ("1 hour 8 minutes", Some(68)), ("1h32m", Some(92)), ("95", Some(95)), ("", None), ("unknown", None)] {
            assert_eq!(minutes(s), m, "{s}");
        }
    }

    #[test]
    fn only_old_films_with_a_free_licence() {
        let read = |title: &str, year: Value, licence: &str| Entry::read(&json!({ "identifier": "x", "title": title, "year": year, "licenseurl": licence, "language": "eng" })).map(|e| (e.title, e.year));
        assert_eq!(read("Nosferatu (1922)", Value::Null, PD), Some(("Nosferatu".into(), 1922)));
        assert_eq!(read("His Girl Friday - 1940", json!("2016"), PD), Some(("His Girl Friday".into(), 1940)));
        assert_eq!(read("Night of the Living Dead", json!(1968), PD), Some(("Night of the Living Dead".into(), 1968)));
        assert_eq!(read("Nosferatu (1922)", Value::Null, "https://creativecommons.org/licenses/by-nc/4.0/"), None);
        assert_eq!(read("Alien", json!(1979), PD), None);
        assert_eq!(read("Undated", Value::Null, PD), None);
        assert_eq!(read("Nosferatu (1922) Doblada Al Español", Value::Null, PD), None);
        assert_eq!(read("Metropolis (1927) [colorised, 4k, 60FPS]", Value::Null, PD), None);
    }

    #[test]
    fn takes_the_largest_h264_file_up_to_1080p() {
        let v = json!({ "metadata": { "licenseurl": PD }, "files": [
            { "name": "film.mpeg", "format": "MPEG2", "size": "9000", "height": "480" },
            { "name": "film_4k.mp4", "format": "h.264", "size": "8000", "height": "2160" },
            { "name": "a dir/film 1080.mp4", "format": "h.264 HD", "size": "5000", "height": "1080", "length": "5740.74" },
            { "name": "film.mp4", "format": "h.264", "size": "700", "height": "480", "length": "95:41" },
            { "name": "film_512kb.mp4", "format": "512Kb MPEG4", "size": "6000", "height": "240" },
        ]});
        let f = best_file("some-film", &v).unwrap();
        assert_eq!((f.url.as_str(), f.height, f.minutes), ("https://archive.org/download/some-film/a%20dir/film%201080.mp4", Some(1080), Some(96)));
        assert!(best_file("x", &json!({ "metadata": { "licenseurl": "by-nc" }, "files": v["files"] })).is_none());
        assert!(best_file("x", &json!({})).is_none());
    }

    #[test]
    fn descriptions_lose_their_markup() {
        assert_eq!(plain("<div>A &quot;film&quot;<br />by <b>X</b></div>"), "A \"film\" by X");
    }
}

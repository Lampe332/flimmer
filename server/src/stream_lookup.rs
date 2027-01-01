//! Optional, built-in lookups for stream extensions that do not have a direct player URL.
//! Only runs for a scheduled scan job. No code from the marketplace is executed here.
use dom_query::Document;
use regex::Regex;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{sync::LazyLock, time::Duration};
use url::Url;

const LIMIT: usize = 4 * 1024 * 1024;
const HOSTERS: &[&str] = &[
    "dood.to",
    "vidsonic.net",
    "voe.sx",
    "dood.yt",
    "filemoon.to",
    "supervideo.cc",
    "veev.to",
    "streamtape.com",
    "vidoza.net",
];

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum Lookup {
    #[serde(rename = "huhu")]
    Huhu,
    #[serde(rename = "gokino")]
    GoKino,
    #[serde(rename = "zona-hd")]
    ZonaHd,
    #[serde(rename = "kellerkino")]
    KellerKino,
}

impl Lookup {
    pub fn hosts(self) -> &'static [&'static str] {
        match self {
            Self::Huhu => HOSTERS,
            Self::GoKino => &["gokino.tv"],
            Self::ZonaHd => &["zona-hd.org"],
            Self::KellerKino => &["www.kellerkino.com"],
        }
    }

    pub fn templates(self) -> (&'static str, &'static str) {
        match self {
            Self::Huhu => (
                "https://huhu.to/vod/source/video/tmdb:{tmdb}.json",
                "https://huhu.to/vod/source/video/tmdb:{tmdb}:{s}:{e}.json",
            ),
            Self::GoKino | Self::ZonaHd => ("https://www.mhub.mx/tmdb/item/video/tmdb:{tmdb}.json?language=ru", ""),
            Self::KellerKino => ("https://www.mhub.mx/tmdb/item/video/tmdb:{tmdb}.json?language=de", ""),
        }
    }

    pub async fn resolve(self, input: &str) -> Result<String, &'static str> {
        let url = Url::parse(input).map_err(|_| "invalid catalogue URL")?;
        let expected = if self == Self::Huhu { "huhu.to" } else { "www.mhub.mx" };
        if !safe_host(&url, &[expected]) {
            return Err("unexpected catalogue host");
        }
        let meta: Value = serde_json::from_str(&page(&url).await?).map_err(|_| "invalid catalogue response")?;
        if self == Self::Huhu {
            return huhu(&meta).ok_or("no supported German source");
        }
        let id = meta["id"].as_str().ok_or("missing TMDB ID")?;
        if meta["type"] != "video" || url.path() != format!("/tmdb/item/video/tmdb:{id}.json") {
            return Err("catalogue title mismatch");
        }
        let movie = Movie::read(&meta).ok_or("missing film title or release year")?;
        let host = self.hosts()[0];
        let mut terms = vec![movie.title, movie.original];
        if self == Self::KellerKino {
            let imdb = movie.imdb.ok_or("missing IMDb ID")?;
            terms.insert(0, imdb);
        }
        for (pos, term) in terms.iter().enumerate() {
            if term.is_empty() || terms[..pos].contains(term) {
                continue;
            }
            let mut search = Url::parse(&format!("https://{host}/")).unwrap();
            if self == Self::KellerKino {
                search.query_pairs_mut().append_pair("s", term);
            } else {
                search.set_path("/index.php");
                search
                    .query_pairs_mut()
                    .append_pair("do", "search")
                    .append_pair("subaction", "search")
                    .append_pair("story", term);
            }
            let candidates = matches_for(self, &movie, &page(&search).await?);
            if self != Self::KellerKino && candidates.len() > 1 {
                return Err("ambiguous film title");
            }
            for mut candidate in candidates.into_iter().take(2) {
                if !detail_matches(self, &movie, &page(&candidate).await?) {
                    continue;
                }
                candidate.set_fragment(match self {
                    Self::KellerKino => Some("film-player"),
                    Self::ZonaHd => Some("myPlayer"),
                    _ => None,
                });
                return Ok(candidate.into());
            }
        }
        Err("no matching film in the catalogue")
    }
}

fn safe_host(url: &Url, hosts: &[&str]) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.host_str().is_some_and(|h| hosts.contains(&h))
}

async fn page(url: &Url) -> Result<String, &'static str> {
    static CLIENT: LazyLock<Result<Client, reqwest::Error>> = LazyLock::new(|| {
        Client::builder()
            .https_only(true)
            .no_proxy()
            .dns_resolver(std::sync::Arc::new(crate::guard::PublicDns))
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(7))
            .user_agent(concat!("Flimmer/", env!("CARGO_PKG_VERSION")))
            .build()
    });
    let mut response = CLIENT
        .as_ref()
        .map_err(|_| "catalogue client unavailable")?
        .get(url.clone())
        .send()
        .await
        .map_err(|_| "catalogue request failed")?;
    if !response.status().is_success() {
        return Err("catalogue not available");
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "incomplete catalogue response")? {
        if bytes.len() + chunk.len() > LIMIT {
            return Err("catalogue response too large");
        }
        bytes.extend_from_slice(&chunk);
    }
    String::from_utf8(bytes).map_err(|_| "invalid catalogue encoding")
}

fn huhu(data: &Value) -> Option<String> {
    data["sources"]
        .as_array()?
        .iter()
        .filter_map(|s| {
            if !s["languages"].as_array()?.iter().any(|lang| lang == "de") {
                return None;
            }
            let u = Url::parse(s["url"].as_str()?).ok()?;
            if !safe_host(&u, HOSTERS) || u.path() == "/" {
                return None;
            }
            let host = u.host_str()?;
            let rank = HOSTERS.iter().position(|h| *h == host)?;
            let height = s["quality"]
                .as_str()
                .and_then(|q| q.strip_suffix('p')?.parse::<u32>().ok())
                .unwrap_or(0);
            Some(((rank, std::cmp::Reverse(height)), u))
        })
        .min_by_key(|(order, _)| *order)
        .map(|(_, u)| u.into())
}

struct Movie<'a> {
    title: &'a str,
    original: &'a str,
    year: &'a str,
    imdb: Option<&'a str>,
}

impl<'a> Movie<'a> {
    fn read(m: &'a Value) -> Option<Self> {
        let year = m["releaseDate"].as_str()?.get(..4)?;
        let title = m["name"].as_str()?.trim();
        if !year.bytes().all(|x| x.is_ascii_digit()) || title.is_empty() {
            return None;
        }
        let imdb = m["ids"]["imdb"].as_str().filter(|i| {
            i.strip_prefix("tt")
                .is_some_and(|v| (5..=12).contains(&v.len()) && v.bytes().all(|x| x.is_ascii_digit()))
        });
        Some(Self {
            title,
            original: m["originalName"].as_str().unwrap_or(""),
            year,
            imdb,
        })
    }

    fn same_name(&self, name: &str) -> bool {
        let name = normalize(name);
        !name.is_empty() && (name == normalize(self.title) || name == normalize(self.original))
    }
}

fn normalize(name: &str) -> String {
    let s = name.to_lowercase().replace('ё', "е");
    s.split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .replace(" 2 часть вторая", " часть вторая")
}

static YEAR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s*\((\d{4})\)\s*$").unwrap());
static RELEASE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"Год выпуска\s*:?\s*(\d{4})").unwrap());
static EPISODE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\b(?:сезон\w*|сери[яийю])\b").unwrap());
static DETAIL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^/[0-9]+-[\w%-]+\.html$").unwrap());
static FILM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^/[^/]+/[^/]+/$").unwrap());

fn matches_for(kind: Lookup, movie: &Movie, text: &str) -> Vec<Url> {
    let doc = Document::from(text);
    let (container, anchor) = match kind {
        Lookup::ZonaHd => ("article.card", "a.card__link"),
        Lookup::GoKino => (".item--short", "a.item__title"),
        Lookup::KellerKino => ("article.movie-card", "a[href]"),
        Lookup::Huhu => return vec![],
    };
    let base = Url::parse(&format!("https://{}/", kind.hosts()[0])).unwrap();
    let mut hits = Vec::new();
    for card in doc.select(container).iter() {
        let a = card.select_single(anchor);
        let Some(url) = a.attr("href").and_then(|u| base.join(&u).ok()) else {
            continue;
        };
        if !safe_host(&url, kind.hosts()) || url.query().is_some() || url.fragment().is_some() {
            continue;
        }
        let content = card.text();
        if kind == Lookup::KellerKino {
            if !FILM.is_match(url.path()) || !content.contains(movie.year) {
                continue;
            }
        } else {
            let label = a.text();
            let year = if kind == Lookup::ZonaHd {
                YEAR.captures(&label)
            } else {
                RELEASE.captures(&content)
            };
            if year.is_none_or(|v| &v[1] != movie.year)
                || !DETAIL.is_match(url.path())
                || !movie.same_name(&YEAR.replace(&label, ""))
                || EPISODE.is_match(&content)
            {
                continue;
            }
        }
        if !hits.contains(&url) {
            hits.push(url);
        }
    }
    hits
}

fn detail_matches(kind: Lookup, movie: &Movie, text: &str) -> bool {
    let doc = Document::from(text);
    if kind == Lookup::KellerKino {
        let imdb = doc.select_single(".nfo-movie-imdb-id").text();
        return movie.imdb.is_some_and(|i| imdb.trim().trim_start_matches(':').trim() == i)
            && doc.select_single("#film-player").exists();
    }
    let heading = doc.select_single("h1").text();
    let desc = doc
        .select_single("meta[name=description]")
        .attr("content")
        .unwrap_or_default()
        .to_lowercase();
    doc.select_single(".page__player").exists()
        && movie.same_name(&YEAR.replace(&heading, ""))
        && !desc.starts_with("сериал ")
        && !desc.starts_with("сезон ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn superman() -> Movie<'static> {
        Movie {
            title: "Супермен",
            original: "Superman",
            year: "2025",
            imdb: Some("tt5950044"),
        }
    }

    #[test]
    fn huhu_only_german_sources_on_recognized_sites() {
        let mut data = json!({"sources":[
            {"languages":["en"],"quality":"2160p","url":"https://dood.to/e/en"},
            {"languages":["de"],"url":"http://dood.to/e/a"},
            {"languages":["de"],"url":"https://dood.to.example.org/e/a"},
            {"languages":["de"],"url":"https://127.0.0.1/"},
            {"languages":["de"],"url":"https://user@dood.to/e/a"}
        ]});
        assert_eq!(huhu(&data), None);
        let list = data["sources"].as_array_mut().unwrap();
        for q in ["720p", "1080p"] {
            list.push(json!({"languages":["fr","de"],"quality":q,"url":format!("https://voe.sx/e/{q}")}));
        }
        assert_eq!(huhu(&data).as_deref(), Some("https://voe.sx/e/1080p"));
    }

    #[test]
    fn zona_requires_film_year_title_and_same_origin() {
        let text = r#"<article class="card"><a class="card__link" href="/1-a.html">Супермен (1978)</a></article>
        <article class="card"><a class="card__link" href="/2-a.html">Супермен (2025)</a>2 серия 1 сезона</article>
        <article class="card"><a class="card__link" href="//example.org/3-a.html">Супермен (2025)</a></article>
        <article class="card"><a class="card__link" href="/4-a.html">Супермен (2025)</a></article>"#;
        let urls = matches_for(Lookup::ZonaHd, &superman(), text);
        assert_eq!(urls.len(), 1);
        assert_eq!(urls[0].as_str(), "https://zona-hd.org/4-a.html");
        assert_eq!(normalize("Дюна 2: Часть вторая"), normalize("Дюна: Часть вторая"));
        assert_ne!(normalize("Дюна 2"), normalize("Дюна"));
    }

    #[test]
    fn gokino_detail_must_match_and_have_a_player() {
        let html = r#"<div class="item item--short"><a class="item__title" href="/465-supermen.html">Супермен</a><span>Год выпуска:</span> 2025</div>"#;
        let urls = matches_for(Lookup::GoKino, &superman(), html);
        assert_eq!(urls[0].as_str(), "https://gokino.tv/465-supermen.html");
        assert!(!detail_matches(Lookup::GoKino, &superman(), "<h1>Superman</h1>"));
        assert!(detail_matches(
            Lookup::GoKino,
            &superman(),
            "<h1>Супермен</h1><div class='page__player'></div>"
        ));
    }

    #[test]
    fn keller_checks_the_full_imdb_id() {
        let html = "<section id='film-player'></section><span class='nfo-movie-imdb-id'>: tt5950044</span>";
        assert!(detail_matches(Lookup::KellerKino, &superman(), html));
        assert!(!detail_matches(
            Lookup::KellerKino,
            &superman(),
            &html.replace("tt5950044", "tt59500440")
        ));
    }

    #[test]
    fn lookups_require_known_templates_and_a_minimum_version() {
        use crate::extensions::parse_manifest;
        for lookup in [Lookup::Huhu, Lookup::GoKino, Lookup::KellerKino, Lookup::ZonaHd] {
            let (movie, tv) = lookup.templates();
            let mut m = json!({"id":"test-lookup","name":"Test","type":"stream-provider","version":"1.1.0",
                "minAppVersion":"1.5.4","data":{"lookup":lookup,"movie":movie,"tv":tv,"no_ads":false}});
            let parsed = parse_manifest(&m).unwrap();
            assert!(parsed.hosts().contains(&lookup.hosts()[0].to_string()));
            m["minAppVersion"] = json!("1.5.3");
            assert!(parse_manifest(&m).is_err());
            m["minAppVersion"] = json!("1.5.4");
            m["data"]["movie"] = json!("https://example.org/{tmdb}");
            assert!(parse_manifest(&m).is_err());
        }
    }
}

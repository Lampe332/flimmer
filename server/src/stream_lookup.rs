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
            Self::GoKino | Self::ZonaHd => (
                "https://www.mhub.mx/tmdb/item/video/tmdb:{tmdb}.json?language=ru",
                "https://www.mhub.mx/tmdb/item/video/tmdb:{tmdb}:{s}:{e}.json?language=ru",
            ),
            Self::KellerKino => ("https://www.mhub.mx/tmdb/item/video/tmdb:{tmdb}.json?language=de", ""),
        }
    }

    pub async fn resolve(self, input: &str) -> Result<Resolved, &'static str> {
        let url = Url::parse(input).map_err(|_| "invalid catalogue URL")?;
        let expected = if self == Self::Huhu { "huhu.to" } else { "www.mhub.mx" };
        if !safe_host(&url, &[expected]) {
            return Err("unexpected catalogue host");
        }
        if self == Self::Huhu {
            let sources = huhu_sources(&json(&url).await?);
            if sources.is_empty() {
                return Err("no supported German source");
            }
            return Ok(Resolved { sources, runtime: None });
        }
        let meta = json(&url).await?;
        let id = meta["id"].as_str().ok_or("missing TMDB ID")?;
        let numeric = id.strip_prefix("tmdb:").unwrap_or(id);
        if meta["type"] != "video" || url.path() != format!("/tmdb/item/video/tmdb:{numeric}.json") {
            return Err("catalogue title mismatch");
        }
        let runtime = meta["runtime"].as_u64().filter(|&s| s > 0);
        if numeric.contains(':') {
            let target = Episode::read(numeric, &meta).ok_or("invalid episode metadata")?;
            let series_url = Url::parse(&format!(
                "https://www.mhub.mx/tmdb/item/series/tmdb:{}.json?language=ru",
                target.series
            ))
            .unwrap();
            let series = json(&series_url).await?;
            if series["type"] != "series" || series["id"] != target.series {
                return Err("series mismatch");
            }
            let expected = runtime.ok_or("unknown episode runtime")?;
            let url = self.episode(&series, &target).await?;
            return Ok(Resolved {
                sources: vec![url],
                runtime: Some(Runtime::Episode(expected)),
            });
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
                return Ok(Resolved {
                    sources: vec![candidate.into()],
                    runtime: runtime.map(Runtime::Movie),
                });
            }
        }
        Err("no matching film in the catalogue")
    }
    async fn episode(self, series: &Value, target: &Episode<'_>) -> Result<String, &'static str> {
        let show = Movie::read(series).ok_or("missing series title or year")?;
        let alt = show.title.replace("Уэнздей", "Уэнсдэй");
        let terms = [show.title, alt.as_str(), show.original];
        for (index, term) in terms.iter().enumerate() {
            if term.is_empty() || terms[..index].contains(term) {
                continue;
            }
            let mut url = Url::parse(&format!("https://{}/index.php", self.hosts()[0])).unwrap();
            url.query_pairs_mut()
                .append_pair("do", "search")
                .append_pair("subaction", "search")
                .append_pair("story", term);
            let listing = page(&url).await?;
            let mut choices = series_candidates(self, &show, target, &listing);
            choices.sort_by_key(|(rank, _)| *rank);
            if choices.len() > 1 && choices[0].0 == choices[1].0 {
                return Err("ambiguous series");
            }
            for (_, mut address) in choices.into_iter().take(2) {
                if !series_detail(self, &show, &page(&address).await?) {
                    continue;
                }
                address.set_fragment(Some(&format!("flimmer-s{}e{}", target.season, target.number)));
                return Ok(address.into());
            }
        }
        Err("no matching episode")
    }
}

async fn json(url: &Url) -> Result<Value, &'static str> {
    serde_json::from_str(&page(url).await?).map_err(|_| "invalid catalogue response")
}

pub struct Resolved {
    pub sources: Vec<String>,
    pub runtime: Option<Runtime>,
}

#[derive(Clone, Copy, Debug)]
pub enum Runtime {
    Movie(u64),
    Episode(u64),
}

impl Runtime {
    pub fn check(self, measured: Option<f64>) -> Result<(), String> {
        let Some(actual) = measured.filter(|v| v.is_finite() && *v > 0.) else {
            return match self {
                Self::Movie(_) => Ok(()),
                Self::Episode(_) => Err("cannot verify episode length".into()),
            };
        };
        let (expected, margin) = match self {
            Self::Movie(s) => (s as f64, (s as f64 * 0.16).max(90.)),
            Self::Episode(s) => (s as f64, (s as f64 * 0.055).max(65.)),
        };
        if (actual - expected).abs() > margin {
            return Err("runtime mismatch: possible preview or wrong episode".into());
        }
        Ok(())
    }
}

struct Episode<'a> {
    series: &'a str,
    season: u32,
    number: u32,
    year: &'a str,
}
impl<'a> Episode<'a> {
    fn read(id: &'a str, meta: &'a Value) -> Option<Self> {
        let mut parts = id.split(':');
        let series = parts.next()?;
        let season: u32 = parts.next()?.parse().ok()?;
        let number: u32 = parts.next()?.parse().ok()?;
        if parts.next().is_some()
            || !series.bytes().all(|c| c.is_ascii_digit())
            || series.is_empty()
            || !(1..=9999).contains(&season)
            || !(1..=9999).contains(&number)
            || meta["season"] != season
            || meta["episode"] != number
        {
            return None;
        }
        Some(Self {
            series,
            season,
            number,
            year: meta["releaseDate"].as_str()?.get(..4)?,
        })
    }
}

static SHOW_YEAR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s*\((\d{4})(?:\s*[-–]\s*(\d{4}))?\)\s*$").unwrap());
static ZONA_COUNT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)(\d{1,4})\s+сери[яийю]\s+(\d{1,4})\s+сезон").unwrap());
static GO_COUNT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)(\d{1,4})\s+сезон\w*\s+(\d{1,4})\s+сери").unwrap());

fn series_candidates(kind: Lookup, show: &Movie, ep: &Episode, text: &str) -> Vec<((bool, bool, u32), Url)> {
    let doc = Document::from(text);
    let zona = kind == Lookup::ZonaHd;
    let (cards, links) = if zona {
        ("article.card", "a.card__link")
    } else {
        (".item--short", "a.item__title")
    };
    let base = Url::parse(&format!("https://{}/", kind.hosts()[0])).unwrap();
    let mut choices = Vec::new();
    for card in doc.select(cards).iter() {
        let a = card.select_single(links);
        let Some(url) = a.attr("href").and_then(|h| base.join(&h).ok()) else {
            continue;
        };
        let name = a.text();
        if !safe_host(&url, kind.hosts())
            || url.query().is_some()
            || url.fragment().is_some()
            || !DETAIL.is_match(url.path())
            || !show.same_name(&SHOW_YEAR.replace(&name, ""))
        {
            continue;
        }
        let text = card.formatted_text();
        let Some(year) = (if zona {
            SHOW_YEAR.captures(&name)
        } else {
            RELEASE.captures(&text)
        }) else {
            continue;
        };
        let first = &year[1];
        let last = year.get(2).map(|m| m.as_str()).unwrap_or(first);
        if first != show.year && (!zona || first > ep.year || last < ep.year) {
            continue;
        }
        let Some(count) = (if zona {
            ZONA_COUNT.captures(&text)
        } else {
            GO_COUNT.captures(&text)
        }) else {
            continue;
        };
        let season: u32 = count[if zona { 2 } else { 1 }].parse().unwrap_or(0);
        let episode: u32 = count[if zona { 1 } else { 2 }].parse().unwrap_or(0);
        if season < ep.season || (season == ep.season && episode < ep.number) {
            continue;
        }
        choices.push(((season != ep.season, first != show.year, season), url));
    }
    choices
}

fn series_detail(kind: Lookup, show: &Movie, html: &str) -> bool {
    let doc = Document::from(html);
    let heading = doc.select_single("h1").text();
    let selector = if kind == Lookup::ZonaHd {
        ".page__player video-player"
    } else {
        ".page__player [data-player-slot]"
    };
    let desc = doc
        .select_single("meta[name=description]")
        .attr("content")
        .unwrap_or_default()
        .to_lowercase();
    show.same_name(&SHOW_YEAR.replace(&heading, "")) && doc.select_single(selector).exists() && desc.contains("сериал")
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

fn huhu_sources(data: &Value) -> Vec<String> {
    let mut ranked: Vec<_> = data["sources"]
        .as_array()
        .into_iter()
        .flatten()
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
        .collect();
    ranked.sort_by_key(|(order, _)| *order);
    let mut out = Vec::new();
    for (_, u) in ranked {
        let url: String = u.into();
        if !out.contains(&url) {
            out.push(url);
        }
        if out.len() == 3 {
            break;
        }
    }
    out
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
        .replace("уэнздей", "уэнсдэй")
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
        assert!(huhu_sources(&data).is_empty());
        let list = data["sources"].as_array_mut().unwrap();
        for q in ["720p", "1080p"] {
            list.push(json!({"languages":["fr","de"],"quality":q,"url":format!("https://voe.sx/e/{q}")}));
        }
        assert_eq!(
            huhu_sources(&data).first().map(String::as_str),
            Some("https://voe.sx/e/1080p")
        );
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
    fn series_match_the_right_kind_season_and_year() {
        let show = Movie { title:"Фоллаут", original:"Fallout", year:"2024", imdb:None };
        let ep = Episode { series:"106379", season:2, number:3, year:"2025" };
        let list = r#"
        <article class="card"><a class="card__link" href="/1-fall.html">Фоллаут (2024)</a> 8 серия 1 сезона</article>
        <article class="card"><a class="card__link" href="/2-fall.html">Фоллаут (2024-2026)</a> 8 серия 2 сезона</article>
        <article class="card"><a class="card__link" href="/3-fall.html">Фоллаут (2024)</a> 2 серия 2 сезона</article>
        <article class="card"><a class="card__link" href="/4-fall.html">Фоллаут (2001)</a> 4 серия 2 сезона</article>
        <article class="card"><a class="card__link" href="/5-fall.html">Фоллаут (2024)</a> Film</article>"#;
        let matches=series_candidates(Lookup::ZonaHd,&show,&ep,list);
        assert_eq!(matches.len(),1);
        assert_eq!(matches[0].1.path(),"/2-fall.html");
        let go = r#"<div class="item--short"><a class="item__title" href="/3-fall.html">Фоллаут</a>
          <b>2 сезон 8 серия</b> Год выпуска: 2024</div>"#;
        assert_eq!(series_candidates(Lookup::GoKino,&show,&ep,go).len(),1);
        assert!(series_candidates(Lookup::GoKino,&show,&ep,&go.replace("2 сезон","1 сезон")).is_empty());
        assert!(matches_for(Lookup::GoKino,&show,go).is_empty());
        assert_eq!(normalize("Уэнздей"),normalize("Уэнсдэй"));
    }

    #[test]
    fn never_fall_back_to_another_episode_or_film() {
        let meta=json!({"season":2,"episode":1,"releaseDate":"2025-12-16"});
        assert!(Episode::read("106379:2:1",&meta).is_some());
        for bad in ["106379:1:1","106379:2:2","106379:2:1:0","106379:0:1","foo:2:1"] {
            assert!(Episode::read(bad,&meta).is_none());
        }
        assert!(Runtime::Movie(7800).check(Some(490.)).is_err());
        assert!(Runtime::Movie(7800).check(Some(7764.)).is_ok());
        let episode=Runtime::Episode(3780);
        assert!(episode.check(Some(3747.)).is_ok());
        assert!(episode.check(Some(4498.)).is_err());
        assert!(episode.check(Some(162.)).is_err());
        assert!(episode.check(None).is_err());
        assert!(episode.check(Some(f64::NAN)).is_err());
    }

    #[test]
    fn huhu_retries_distinct_german_sources() {
        let data=json!({"sources":[
            {"languages":["de"],"url":"https://dood.to/e/a"},
            {"languages":["de"],"url":"https://dood.to/e/a"},
            {"languages":["en"],"url":"https://dood.to/e/b"},
            {"languages":["de"],"url":"https://voe.sx/e/c"}
        ]});
        assert_eq!(huhu_sources(&data),vec!["https://dood.to/e/a","https://voe.sx/e/c"]);
    }

    #[test]
    fn older_movie_only_manifests_still_install() {
        for lookup in [Lookup::GoKino, Lookup::ZonaHd] {
            let (movie,tv)=lookup.templates();
            let mut m=json!({"id":"test-source","name":"Test","type":"stream-provider","version":"1.1.0",
                "minAppVersion":"1.5.4","data":{"lookup":lookup,"movie":movie,"tv":"","no_ads":false}});
            assert!(crate::extensions::parse_manifest(&m).is_ok());
            m["data"]["tv"]=json!(tv);
            assert!(crate::extensions::parse_manifest(&m).is_err());
        }
    }

    #[test]
    fn lookups_require_known_templates_and_a_minimum_version() {
        use crate::extensions::parse_manifest;
        for lookup in [Lookup::Huhu, Lookup::GoKino, Lookup::KellerKino, Lookup::ZonaHd] {
            let (movie, tv) = lookup.templates();
            let mut m = json!({"id":"test-lookup","name":"Test","type":"stream-provider","version":"1.1.0",
                "minAppVersion":"1.5.5","data":{"lookup":lookup,"movie":movie,"tv":tv,"no_ads":false}});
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

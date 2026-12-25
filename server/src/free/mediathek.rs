//! The public broadcasters' libraries, searched through mediathekviewweb.de.

use std::sync::LazyLock;
use std::time::{Duration, Instant};

use futures_util::future::join_all;
use regex::Regex;
use serde_json::{Value, json};

use super::net::{Failure, Service, allowed};
use super::titles::{self, Note, Parsed, Wanted};
use super::{Candidate, File, FreeHit, Kind, Source, Stored, hit_id};
use crate::model::str_of;

const API: &str = "https://mediathekviewweb.de/api/query";

/// One entry of the film list.
#[derive(Debug, Clone, Default)]
pub struct Entry {
    pub channel: String,
    pub topic: String,
    pub title: String,
    pub description: String,
    /// Seconds since 1970.
    pub at: i64,
    pub seconds: u32,
    pub website: String,
    pub subtitle: String,
    pub video: String,
    pub video_hd: String,
}

impl Entry {
    fn read(v: &Value) -> Option<Self> {
        let text = |k: &str| str_of(v, k).unwrap_or_default().trim().to_owned();
        let e = Self {
            channel: text("channel"),
            topic: text("topic"),
            title: text("title"),
            description: text("description"),
            at: v["timestamp"].as_i64().unwrap_or(0),
            seconds: v["duration"].as_u64().and_then(|n| n.try_into().ok())?,
            website: text("url_website"),
            subtitle: text("url_subtitle"),
            video: text("url_video"),
            video_hd: text("url_video_hd"),
        };
        // Arte's list exists once per language; only the German one belongs to this audience.
        (!e.title.is_empty() && (!e.channel.starts_with("ARTE.") || e.channel == "ARTE.DE")).then_some(e)
    }

    pub fn minutes(&self) -> u32 {
        (self.seconds + 30) / 60
    }

    /// Years named in the title, else the one in the film data line.
    pub fn years(&self, p: &Parsed) -> Vec<u32> {
        if p.years.is_empty() { titles::film_line(&self.description).map(|(_, y)| y).into_iter().collect() } else { p.years.clone() }
    }

    /// `None` when no file of it is on a known host.
    pub fn candidate(&self, p: Parsed, group: String) -> Option<Candidate> {
        let good = |s: &str| allowed(s).map(String::from);
        let mut urls: Vec<String> = [&self.video_hd, &self.video].into_iter().filter_map(|u| good(u)).collect();
        urls.dedup();
        let first = urls.first()?.clone();
        let subtitle = good(&self.subtitle);
        let years = self.years(&p);
        let ov = p.note == Some(Note::Ov);
        Some(Candidate {
            group,
            years,
            stored: Stored {
                hit: FreeHit {
                    id: hit_id("mediathek", &first, &self.title),
                    source: Source::Mediathek,
                    channel: self.channel.clone(),
                    title: p.title,
                    topic: self.topic.clone(),
                    description: self.description.clone(),
                    minutes: self.minutes(),
                    height: height(&first),
                    language: if ov { p.language.map(Into::into) } else { Some("de".into()) },
                    note: p.note,
                    subtitles: subtitle.is_some(),
                    date: (self.at > 0).then(|| crate::scan::iso(self.at * 1000)),
                    website: self.website.starts_with("https://").then(|| self.website.clone()),
                    item: None,
                    season: p.season,
                    episode: p.episode,
                    age: age(&first),
                },
                files: vec![File { urls, subtitle }],
                archive: Vec::new(),
            },
        })
    }
}

/// The age limit in the address ("…/fsk16/…"). Lower limits have no hours of their own.
fn age(url: &str) -> Option<u32> {
    let url = url.to_ascii_lowercase();
    [18, 16, 12].into_iter().find(|n| url.contains(&format!("fsk{n}")))
}

/// The picture height the broadcasters write into their file names.
pub fn height(url: &str) -> Option<u32> {
    static SIZE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\b\d{3,4}x(\d{3,4})\b|avc-?(\d{3,4})\b|[._-](\d{3,4})p?\.mp4").expect("constant pattern"));
    let known = |h: &u32| [270, 288, 360, 432, 480, 540, 576, 720, 1080].contains(h);
    let named = |url: &str| SIZE.captures_iter(url).filter_map(|c| c.iter().skip(1).flatten().next()?.as_str().parse().ok()).find(known);
    let file = url.rsplit('/').next().unwrap_or(url);
    if let Some(h) = named(&url.replace('_', " ")).or_else(|| named(url)) {
        return Some(h);
    }
    // ZDF's encoding profiles.
    [("_p37v", 1080), ("_6660k", 1080), ("_p36v", 720), ("_3360k", 720), ("_3328k", 720), ("_p35v", 540), (".hd.mp4", 720)]
        .into_iter()
        .find(|(mark, _)| file.contains(mark))
        .map(|(_, h)| h)
}

/// Fields and what they have to contain. Different fields narrow each other down.
type Query<'a> = Vec<(&'a [&'a str], String)>;

pub struct Limits {
    pub min_seconds: u32,
    pub max_seconds: Option<u32>,
    pub size: u32,
}

pub async fn query(service: &Service, http: &reqwest::Client, q: &Query<'_>, l: &Limits, limit: Duration) -> Result<Vec<Entry>, Failure> {
    let queries: Vec<Value> = q.iter().map(|(fields, text)| json!({ "fields": fields, "query": text })).collect();
    let mut body = json!({
        "queries": queries, "sortBy": "timestamp", "sortOrder": "desc", "future": false,
        "offset": 0, "size": l.size, "duration_min": l.min_seconds,
    });
    if let Some(max) = l.max_seconds {
        body["duration_max"] = max.into();
    }
    let rb = http.post(API).header(reqwest::header::CONTENT_TYPE, "text/plain").body(body.to_string());
    let v = service.json(rb, limit).await?;
    match v["result"]["results"].as_array() {
        Some(list) => Ok(list.iter().filter_map(Entry::read).collect()),
        None => Err(Failure { status: None, text: format!("the film list answered: {}", v["err"]) }),
    }
}

/// All queries at once. Fails only when every one of them did.
pub async fn query_all(service: &Service, http: &reqwest::Client, qs: &[Query<'_>], l: &Limits, limit: Duration) -> Result<Vec<Entry>, Failure> {
    let deadline = Instant::now() + limit;
    let answers = join_all(qs.iter().map(|q| query(service, http, q, l, deadline.saturating_duration_since(Instant::now())))).await;
    let (mut out, mut failure, mut worked) = (Vec::new(), None, qs.is_empty());
    for a in answers {
        match a {
            Ok(list) => {
                worked = true;
                out.extend(list);
            }
            Err(f) => failure = Some(f),
        }
    }
    match failure {
        Some(f) if !worked => Err(f),
        _ => {
            let mut seen = std::collections::HashSet::new();
            out.retain(|e: &Entry| seen.insert((e.video.clone(), e.title.clone())));
            Ok(out)
        }
    }
}

/// A title as search words.
fn words(title: &str) -> String {
    title.split(|c: char| !c.is_alphanumeric() && !matches!(c, '\'' | '’')).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ")
}

fn distinct(names: impl IntoIterator<Item = String>, max: usize) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    names.into_iter().filter(|n| !n.is_empty() && seen.insert(titles::key(n))).take(max).collect()
}

pub async fn find_film(service: &Service, http: &reqwest::Client, w: &Wanted, limit: Duration) -> Result<Vec<Candidate>, Failure> {
    let heads = w.titles.iter().filter_map(|t| titles::head(t)).map(words);
    let names = distinct(w.titles.iter().map(|t| words(t)).chain(heads), 6);
    let qs: Vec<Query> = names.into_iter().map(|n| vec![(&["title", "topic"][..], n)]).collect();
    let seconds = |factor: f64| w.minutes.map(|m| (f64::from(m) * 60.0 * factor) as u32);
    let limits = Limits { min_seconds: seconds(0.87).unwrap_or(2400), max_seconds: seconds(1.13), size: 60 };
    let entries = query_all(service, http, &qs, &limits, limit).await?;
    Ok(films(&entries, w))
}

pub fn films(entries: &[Entry], w: &Wanted) -> Vec<Candidate> {
    entries
        .iter()
        .filter_map(|e| {
            let p = titles::parse(&e.title);
            titles::is_film(&p, &e.topic, &e.years(&p), e.minutes(), w).then(|| e.candidate(p, String::new()))?
        })
        .collect()
}

pub async fn find_episode(service: &Service, http: &reqwest::Client, w: &Wanted, limit: Duration) -> Result<Vec<Candidate>, Failure> {
    const TOPIC: &[&str] = &["topic"];
    const TITLE: &[&str] = &["title"];
    let mut qs: Vec<Query> = Vec::new();
    for name in distinct(w.titles.iter().map(|t| words(t)), 2) {
        if let Some(e) = &w.episode {
            qs.push(vec![(TOPIC, name.clone()), (TITLE, format!("S{:02}/E{:02}", e.season, e.number))]);
            for episode in distinct(e.names.iter().map(|n| words(n)), 2) {
                qs.push(vec![(TOPIC, name.clone()), (TITLE, episode)]);
            }
        }
        qs.push(vec![(TOPIC, name)]);
    }
    let min_seconds = w.minutes.map_or(600, |m| m * 60 * 11 / 20);
    let entries = query_all(service, http, &qs, &Limits { min_seconds, max_seconds: None, size: 100 }, limit).await?;
    Ok(episodes(&entries, w))
}

pub fn episodes(entries: &[Entry], w: &Wanted) -> Vec<Candidate> {
    entries
        .iter()
        .filter_map(|e| {
            let p = titles::parse(&e.title);
            if !titles::is_episode(&p, &e.topic, e.minutes(), w) {
                return None;
            }
            let group = match (&w.episode, p.season, p.episode) {
                (Some(_), ..) => String::new(),
                (None, Some(s), Some(n)) => format!("{s}/{n}"),
                _ => titles::key(&e.title),
            };
            let part = p.part;
            let mut c = e.candidate(p, group)?;
            if c.stored.hit.episode.is_none() {
                match (&w.episode, part) {
                    (Some(e), _) => (c.stored.hit.season, c.stored.hit.episode) = (Some(e.season), Some(e.number)),
                    (None, Some((n, _))) => c.stored.hit.episode = Some(n),
                    _ => {}
                }
            }
            Some(c)
        })
        .collect()
}

/// The name the film list has for a channel.
fn channel_name(channel: &str) -> &str {
    match channel.to_lowercase().as_str() {
        "arte" => "ARTE.DE",
        "radio bremen" => "rbtv",
        "das erste" => "ARD",
        _ => channel,
    }
}

pub async fn browse(service: &Service, http: &reqwest::Client, kind: Kind, q: &str, channel: &str, limit: Duration) -> Result<Vec<Candidate>, Failure> {
    const TOPIC: &[&str] = &["topic"];
    const TITLE: &[&str] = &["title"];
    const TEXT: &[&str] = &["description"];
    const CHANNEL: &[&str] = &["channel"];
    let channel = channel_name(channel);
    let (searches, min_seconds): (&[(&[&str], &str)], u32) = match kind {
        Kind::Film => (&[(TOPIC, "spielfilm"), (TOPIC, "filme"), (TITLE, "spielfilm"), (TITLE, "kinofilm"), (TEXT, "spielfilm"), (TEXT, "fernsehfilm")], 3600),
        Kind::Serie => (&[(TITLE, "S01"), (TITLE, "S02"), (TITLE, "S03"), (TITLE, "S04"), (TITLE, "folge")], 1200),
        Kind::Doku => (&[(TOPIC, "doku"), (TOPIC, "dokumentation"), (TOPIC, "dokumentarfilm"), (TITLE, "dokumentarfilm"), (TOPIC, "reportage")], 2400),
        Kind::Kinder => {
            (&[(CHANNEL, "kika"), (TOPIC, "märchen"), (TITLE, "animationsfilm"), (TITLE, "märchenfilm"), (TEXT, "märchenfilm"), (TEXT, "kinderfilm")], 3000)
        }
        Kind::Klassiker => return Ok(Vec::new()),
    };
    let on_channel = |mut query: Query<'static>| {
        // Two terms for one field widen the search, so a list by channel stays as it is.
        if !channel.is_empty() && query.iter().all(|(f, _)| *f != CHANNEL) {
            query.push((CHANNEL, channel.to_owned()));
        }
        query
    };
    let qs: Vec<Query> = if q.is_empty() {
        searches.iter().map(|(f, t)| on_channel(vec![(*f, (*t).to_owned())])).collect()
    } else {
        vec![on_channel(vec![(&["title", "topic"], words(q))])]
    };
    let entries = query_all(service, http, &qs, &Limits { min_seconds, max_seconds: Some(4 * 3600), size: 500 }, limit).await?;
    Ok(entries
        .iter()
        .filter(|e| channel.is_empty() || e.channel.eq_ignore_ascii_case(channel))
        .filter_map(|e| {
            let p = titles::parse(&e.title);
            belongs(kind, e, &p).then(|| {
                let group = titles::key(if kind == Kind::Serie { &e.topic } else { &p.title });
                e.candidate(p, group)
            })?
        })
        .collect())
}

/// Not films, however long they are.
const EVENTS: &[&str] = &[
    "konzert", "concert", "festival", "theater", "oper ", "operette", "ballett", "gottesdienst", "messe ", "kabarett", "comedy", "satire", "show", "gala",
    "magazin", "talk", "live", "sport", "nachrichten", "schlager", "quiz", "rares", "wunschbox", "fernsehgarten", "making of", "making-of", "trailer",
    "bonus", "interview", "licht ins dunkel", "singen", "silvester", "karneval", "fastnacht", "guten morgen", "sinfonie", "philharmon", "podcast",
    "hinter den kulissen", "preisverleihung", "parteitag", "bundestag", "vorschau", "kochen", "küche", "best of", "aktuell", "hörspiel",
];

/// Whether an entry is what a browse row promises. Entries without a clear sign stay out.
pub fn belongs(kind: Kind, e: &Entry, p: &Parsed) -> bool {
    let named = format!("{} | {} | {} ", e.topic, e.title, p.genre.as_deref().unwrap_or_default()).to_lowercase();
    if EVENTS.iter().any(|w| named.contains(w)) {
        return false;
    }
    let documentary = titles::documentary(&named);
    let line = titles::film_line(&e.description);
    // The first words say what it is; further down any film may be mentioned.
    let start: String = e.description.chars().take(160).collect::<String>().to_lowercase();
    let own_topic = titles::key(&e.topic) == titles::key(&p.title);
    let fiction = p.genre.is_some() || line.is_some() || titles::film_topic(&e.topic) || (own_topic && ["spielfilm", "fernsehfilm", "märchenfilm", "kinofilm"].iter().any(|w| start.contains(w)));
    match kind {
        Kind::Film => fiction && !documentary && p.season.is_none() && p.part.is_none() && (e.channel != "KiKA"),
        Kind::Serie => p.season.is_some() && p.episode.is_some() && !documentary && !titles::documentary(&start) && !titles::film_topic(&e.topic),
        Kind::Doku => documentary && p.genre.as_deref().is_none_or(titles::documentary),
        Kind::Kinder => {
            let child = e.channel == "KiKA" || ["märchen", "kinderfilm", "animationsfilm", "zeichentrick"].iter().any(|w| named.contains(w) || start.contains(w));
            child && !documentary && p.season.is_none() && (fiction || own_topic || e.channel == "KiKA")
        }
        Kind::Klassiker => false,
    }
}

#[cfg(test)]
mod tests {
    use super::super::merge;
    use super::*;
    use crate::free::titles::Episode;

    fn entry(channel: &str, topic: &str, title: &str, minutes: u32, video: &str) -> Entry {
        Entry { channel: channel.into(), topic: topic.into(), title: title.into(), at: 1_797_000_000, seconds: minutes * 60, video: video.into(), ..Entry::default() }
    }

    #[test]
    fn reads_the_answer() {
        let v: Value = serde_json::from_str(
            r#"{"channel":"ZDF","topic":"Das kleine Fernsehspiel","title":"Formen moderner Erschöpfung - Dokumentarischer Spielfilm","description":"Nina und Henri",
            "timestamp":1797894600,"duration":6689,"url_website":"https://www.zdf.de/video/x","url_subtitle":"https://utstreaming.zdf.de/mtt/zdf/x.xml",
            "url_video":"https://nrodlzdf-a.akamaihd.net/dach/zdf/x_3360k_p36v17.mp4","url_video_hd":"https://nrodlzdf-a.akamaihd.net/dach/zdf/x_6660k_p37v17.mp4"}"#,
        )
        .unwrap();
        let e = Entry::read(&v).unwrap();
        let c = e.candidate(titles::parse(&e.title), String::new()).unwrap().stored;
        assert_eq!((c.hit.minutes, c.hit.height, c.hit.subtitles, c.files[0].urls.len()), (111, Some(1080), true, 2));
        assert_eq!(c.hit.date, Some(crate::scan::iso(1_797_894_600_000)));
        assert!(Entry::read(&json!({ "channel": "ARTE.FR", "title": "x", "duration": 60 })).is_none());
    }

    #[test]
    fn age_limits_from_file_names() {
        assert_eq!(age("https://a/dach/fsk16/x_1080.mp4"), Some(16));
        assert_eq!(age("https://a/x/FSK12/1.mp4"), Some(12));
        assert_eq!((age("https://a/fsk6/1.mp4"), age("https://a/x.mp4")), (None, None));
    }

    #[test]
    fn heights_from_file_names() {
        for (url, h) in [
            ("https://a/x/1920x1080-50p-5000kbit.mp4", Some(1080)),
            ("https://a/x/abc_1280x720.mp4", Some(720)),
            ("https://a/x/film.AVC-1080.mp4", Some(1080)),
            ("https://a/x/f_3360k_p36v17.mp4", Some(720)),
            ("https://a/x/TV-20261201-1200-0100.hd.mp4", Some(720)),
            ("https://a/x/film_HD.mp4", None),
        ] {
            assert_eq!(height(url), h, "{url}");
        }
    }

    #[test]
    fn versions_become_one_hit_and_special_ones_their_own() {
        let w = Wanted { titles: vec!["Arlington Road".into()], year: Some(1999), minutes: Some(117), episode: None };
        let z = "https://nrodlzdf-a.akamaihd.net/dach/3sat/";
        let mut list = vec![
            entry("ORF", "Arlington Road", "Arlington Road", 112, "https://apasfiis.sf.apa.at/x/a.mp4/playlist.m3u8"),
            entry("3Sat", "Spielfilm", "Arlington Road - Spielfilm, USA 1999 (Audiodeskription)", 113, &format!("{z}ad_3360k_p36v17.mp4")),
            entry("3Sat", "Spielfilm", "Arlington Road - Spielfilm, USA 1999", 113, &format!("{z}n_3360k_p36v17.mp4")),
            entry("3Sat", "Spielfilm", "Arlington Road - Spielfilm, USA 1999 (Englisch)", 113, &format!("{z}ov_3360k_p36v17.mp4")),
            entry("ARD", "Filme in der ARD", "Arlington Road", 113, "https://wdr-progressive.ard-mcdn.de/a/1920x1080.mp4"),
            entry("ZDF", "Trailer", "Arlington Road - Trailer", 113, &format!("{z}t.mp4")),
            entry("ZDF", "Spielfilm", "Arlington Road", 113, "https://unknown.example.com/a.mp4"),
        ];
        list[4].description = "Spielfilm USA 1999 Ein Professor".into();
        let hits = merge(films(&list, &w), false);
        let seen: Vec<_> = hits.iter().map(|c| (c.stored.hit.channel.as_str(), c.stored.hit.note, c.stored.files.len())).collect();
        assert_eq!(seen, [("ARD", None, 3), ("3Sat", Some(Note::Ov), 1), ("3Sat", Some(Note::Ad), 1)]);
        assert_eq!(hits[1].stored.hit.language.as_deref(), Some("en"));
    }

    #[test]
    fn episodes_of_a_series() {
        let mut w = Wanted { titles: vec!["Hotel Portofino".into()], year: Some(2022), minutes: Some(55), episode: None };
        let z = "https://nrodlzdf-a.akamaihd.net/";
        let list = [
            entry("ZDF", "Hotel Portofino", "Folge 2: Besuch (S01/E02)", 53, &format!("{z}2.mp4")),
            entry("ZDF", "Hotel Portofino", "Folge 1: Ankunft (S01/E01)", 53, &format!("{z}1.mp4")),
            entry("ZDF", "Hotel Portofino", "Folge 1: Ankunft (S01/E01) (Originalversion)", 53, &format!("{z}1o.mp4")),
            entry("ZDF", "Hotel", "Folge 1: Ankunft (S01/E01)", 53, &format!("{z}h.mp4")),
        ];
        let all = merge(episodes(&list, &w), false);
        assert_eq!(all.iter().map(|c| (c.stored.hit.episode, c.stored.hit.note)).collect::<Vec<_>>(), [(Some(1), None), (Some(1), Some(Note::Ov)), (Some(2), None)]);
        w.episode = Some(Episode { season: 1, number: 2, count: 6, names: vec!["Besuch".into()] });
        assert_eq!(merge(episodes(&list, &w), false).len(), 1);
    }

    #[test]
    fn browse_rows_keep_their_promise() {
        let is = |kind: Kind, channel: &str, topic: &str, title: &str, description: &str| {
            let mut e = entry(channel, topic, title, 90, "");
            e.description = description.into();
            belongs(kind, &e, &titles::parse(title))
        };
        assert!(is(Kind::Film, "3Sat", "Spielfilm", "The Whale - Drama, USA 2022", ""));
        assert!(is(Kind::Film, "MDR", "Krauses Kur", "Krauses Kur", "Fernsehfilm Deutschland 2009 +++ Krause"));
        assert!(!is(Kind::Film, "ARTE.DE", "ARTE Concert", "Wacken 2026", "Spielfilm"));
        assert!(!is(Kind::Film, "ORF", "Guten Morgen Österreich", "Guten Morgen", ""));
        assert!(!is(Kind::Film, "ZDF", "Dokumentarfilm", "Was tun - Dokumentarfilm, Deutschland 2020", ""));
        assert!(is(Kind::Doku, "ZDF", "Dokumentarfilm", "Was tun - Dokumentarfilm, Deutschland 2020", ""));
        assert!(is(Kind::Serie, "ZDF", "Hotel Portofino", "Folge 1: Ankunft (S01/E01)", ""));
        assert!(!is(Kind::Serie, "ZDF", "Terra X", "Vulkane (S01/E01)", "Die Dokumentation zeigt"));
        assert!(is(Kind::Kinder, "KiKA", "Filme im KiKA", "Die Schneekönigin", ""));
        assert!(!is(Kind::Kinder, "ZDF", "Spielfilm", "Looper", "Spielfilm USA 2012"));
    }
}

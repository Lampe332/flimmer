//! Cleans the titles the free sources use and decides whether an entry is the film or episode that was asked for.
//! No entry is better than a wrong one: titles have to be equal, everything else only confirms or rejects.

use std::sync::LazyLock;

use regex::{Captures, Regex};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Note {
    /// Original version, with or without subtitles.
    Ov,
    /// Audio description.
    Ad,
    /// With a sign language interpreter.
    Sign,
}

/// What a broadcaster's title says besides the title itself.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Parsed {
    pub title: String,
    pub note: Option<Note>,
    /// Language named for the original version ("(Englisch)").
    pub language: Option<&'static str>,
    pub season: Option<u32>,
    pub episode: Option<u32>,
    /// "(3/6)": part and number of parts.
    pub part: Option<(u32, u32)>,
    pub years: Vec<u32>,
    /// "Spielfilm" from "… - Spielfilm, Irland 2022".
    pub genre: Option<String>,
}

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("constant pattern")
}

static BRACKET: LazyLock<Regex> = LazyLock::new(|| re(r"\s*[(\[]([^()\[\]]{1,80})[)\]]"));
static SEASON_EPISODE: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:s|staffel )\s*(\d{1,4})\s*[/, ]*\s*(?:e|folge |ep\.? ?)\s*(\d{1,4})$"));
static PART: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:teil |folge )?(\d{1,3})\s*(?:/|von)\s*(\d{1,3})$"));
static YEARS: LazyLock<Regex> = LazyLock::new(|| re(r"^((?:18|19|20)\d\d)(?:\s*/\s*((?:19|20)\d\d))?$"));
static TAIL_NOTE: LazyLock<Regex> = LazyLock::new(|| {
    re(r"(?i)\s*(?:[-–|:,]\s*)?(?:mit |in |in der )?(audiodeskription|gebärdensprache|originalversion|originalfassung|hörfassung)$")
});
/// " - Spielfilm, Dänemark/Schweden  2023"
static GENRE_TAIL: LazyLock<Regex> = LazyLock::new(|| {
    re(r"^(.+?)\s+[-–|]\s+(\p{Lu}[\p{L}-]*(?: [\p{L}-]+){0,2}),\s[^,]*?\b((?:18|19|20)\d\d)(?:/((?:19|20)\d\d))?$")
});
static GENRE_ONLY: LazyLock<Regex> = LazyLock::new(|| {
    re(r"^(.+?)\s+[-–|]\s+((?:\p{L}+ )?(?:Spielfilm|Fernsehfilm|Kinofilm|Animationsfilm|Dokumentarfilm|Märchenfilm|Kinderfilm|Zeichentrickfilm|Stummfilm))$")
});
static FOLGE: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:Folge|Episode)\s+\d{1,4}(?:/\d{1,4})?\s*[:.–-]\s*(.+)$"));
static HEAD: LazyLock<Regex> = LazyLock::new(|| re(r"^(.{3,}?)(?:\s+[-–|]\s+|:\s+)\S"));
/// The film data line broadcasters put first: "Spielfilm Deutschland 2023 Nie wieder will …".
static FILM_LINE: LazyLock<Regex> = LazyLock::new(|| {
    re(r"^(?:\p{L}+ )?(\p{Lu}[\p{L}-]*film|Komödie|Melodram|Drama|Thriller|Krimikomödie|Tragikomödie|Western)\b,?\s[^.+!?]{2,90}?\b((?:18|19|20)\d\d)\b")
});

fn note_of(s: &str) -> Option<(Option<Note>, Option<&'static str>)> {
    const LANGUAGES: &[(&str, &str)] = &[
        ("englisch", "en"),
        ("französisch", "fr"),
        ("spanisch", "es"),
        ("italienisch", "it"),
        ("schwedisch", "sv"),
        ("dänisch", "da"),
        ("norwegisch", "no"),
        ("polnisch", "pl"),
        ("türkisch", "tr"),
        ("russisch", "ru"),
        ("ukrainisch", "uk"),
        ("arabisch", "ar"),
        ("japanisch", "ja"),
        ("koreanisch", "ko"),
    ];
    if s == "ad" || s.contains("audiodeskription") || s.contains("hörfassung") || s.contains("hörfilm") {
        return Some((Some(Note::Ad), None));
    }
    if s.contains("gebärden") || s == "dgs" || s == "ögs" {
        return Some((Some(Note::Sign), None));
    }
    let language = LANGUAGES.iter().find(|(word, _)| s.starts_with(word) || s.contains(&format!(" {word}"))).map(|(_, l)| *l);
    if s.contains("originalversion") || s.contains("originalfassung") || s.contains("originalton") || s.contains("omu") || s == "ov" || s.starts_with("ov ") {
        return Some((Some(Note::Ov), language));
    }
    // "(Englisch)" alone is a version, "(Englische Woche)" is not.
    if language.is_some() && s.split_whitespace().count() <= 1 {
        return Some((Some(Note::Ov), language));
    }
    let empty = ["mit untertitel", "mit untertiteln", "untertitel", "ut", "hd", "uhd", "spielfilm", "fernsehfilm", "ganzer film", "wiederholung", "wh."];
    empty.contains(&s).then_some((None, None))
}

fn year(s: &str) -> Option<u32> {
    s.parse().ok()
}

pub fn parse(raw: &str) -> Parsed {
    let mut p = Parsed::default();
    let mut notes: Vec<Note> = Vec::new();
    let text = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let text = BRACKET.replace_all(&text, |c: &Captures| {
        let inner = c[1].trim().to_lowercase();
        if let Some(m) = SEASON_EPISODE.captures(&inner) {
            p.season = m[1].parse().ok();
            p.episode = m[2].parse().ok();
        } else if let Some(m) = PART.captures(&inner) {
            p.part = m[1].parse().ok().zip(m[2].parse().ok());
        } else if let Some(m) = YEARS.captures(&inner) {
            p.years.extend([m.get(1), m.get(2)].into_iter().flatten().filter_map(|y| year(y.as_str())));
        } else if let Some((note, language)) = note_of(&inner) {
            notes.extend(note);
            p.language = p.language.or(language);
        } else if !inner.chars().all(|c| c.is_ascii_digit()) {
            return c[0].to_owned();
        }
        String::new()
    });
    let mut text = text.trim().to_owned();
    if let Some(m) = TAIL_NOTE.captures(&text) {
        let start = m.get(0).map_or(text.len(), |m| m.start());
        if start > 0 {
            notes.extend(note_of(&m[1].to_lowercase()).and_then(|(n, _)| n));
            text.truncate(start);
        }
    }
    if let Some(m) = GENRE_TAIL.captures(&text) {
        p.years.extend([m.get(3), m.get(4)].into_iter().flatten().filter_map(|y| year(y.as_str())));
        p.genre = Some(m[2].to_owned());
        text = m[1].to_owned();
    } else if let Some(m) = GENRE_ONLY.captures(&text) {
        p.genre = Some(m[2].to_owned());
        text = m[1].to_owned();
    }
    if let Some(m) = FOLGE.captures(&text) {
        text = m[1].to_owned();
    }
    p.note = notes.into_iter().max();
    text.trim().clone_into(&mut p.title);
    p
}

/// Genre and year from the film data line at the start of a description.
pub fn film_line(description: &str) -> Option<(String, u32)> {
    let m = FILM_LINE.captures(description.trim_start())?;
    Some((m[1].to_owned(), year(&m[2])?))
}

/// A title reduced to what two spellings of it share: no case, accents or punctuation, sequel numbers as digits.
pub fn key(title: &str) -> String {
    let mut s = String::with_capacity(title.len());
    for c in title.chars().flat_map(char::to_lowercase) {
        match c {
            '\'' | '’' | '‘' | '`' | '´' | 'ʼ' => {}
            'ä' | 'á' | 'à' | 'â' | 'ã' | 'å' | 'ā' | 'ą' => s.push('a'),
            'ö' | 'ó' | 'ò' | 'ô' | 'õ' | 'ø' | 'ō' | 'ő' => s.push('o'),
            'ü' | 'ú' | 'ù' | 'û' | 'ū' | 'ů' | 'ű' => s.push('u'),
            'é' | 'è' | 'ê' | 'ë' | 'ē' | 'ę' | 'ě' => s.push('e'),
            'í' | 'ì' | 'î' | 'ï' | 'ī' | 'ı' => s.push('i'),
            'ç' | 'ć' | 'č' => s.push('c'),
            'ñ' | 'ń' | 'ň' => s.push('n'),
            'š' | 'ś' | 'ş' => s.push('s'),
            'ž' | 'ź' | 'ż' => s.push('z'),
            'ł' => s.push('l'),
            'ý' => s.push('y'),
            'ß' => s.push_str("ss"),
            'æ' => s.push_str("ae"),
            'œ' => s.push_str("oe"),
            '&' | '+' => s.push_str(" und "),
            c if c.is_alphanumeric() => s.push(c),
            _ => s.push(' '),
        }
    }
    let words: Vec<&str> = s.split_whitespace().map(|w| if w == "and" { "und" } else { w }).collect();
    crate::search::canon(&words.join(" "))
}

/// The part before a subtitle: "Adagio" of "Adagio – Erbarmungslose Stadt".
pub fn head(title: &str) -> Option<&str> {
    HEAD.captures(title).and_then(|m| m.get(1)).map(|m| m.as_str())
}

/// Topics that collect films. Under any other topic an entry is an episode of that topic ("Tatort", "Das Traumschiff").
pub fn film_topic(topic: &str) -> bool {
    let k = key(topic);
    ["film", "kino", "marchen", "fernsehspiel", "movie"].iter().any(|w| k.contains(w)) && !documentary(&k)
}

pub fn documentary(text: &str) -> bool {
    let t = text.to_lowercase();
    ["dokumentation", "dokumentarfilm", "dokus", "doku ", "doku-", "reportage"].iter().any(|w| t.contains(w)) || t.ends_with("doku")
}

/// The film or episode TMDB knows, as the sources are asked for it.
#[derive(Debug, Clone, Default)]
pub struct Wanted {
    /// Local, original and English title without duplicates.
    pub titles: Vec<String>,
    pub year: Option<u32>,
    pub minutes: Option<u32>,
    pub episode: Option<Episode>,
}

#[derive(Debug, Clone, Default)]
pub struct Episode {
    pub season: u32,
    pub number: u32,
    /// Number of episodes in the season, for "(3/6)".
    pub count: u32,
    pub names: Vec<String>,
}

impl Wanted {
    fn is(&self, k: &str) -> bool {
        !k.is_empty() && self.titles.iter().any(|t| key(t) == k)
    }
}

fn near(minutes: u32, wanted: u32, tolerance: f64) -> bool {
    (f64::from(minutes) - f64::from(wanted)).abs() <= f64::from(wanted) * tolerance
}

pub fn year_near(years: &[u32], wanted: u32) -> bool {
    years.iter().any(|y| y.abs_diff(wanted) <= 1)
}

/// An entry's length against TMDB's: 12 % when the year confirms the film (broadcasts run 4 % faster and lose their
/// credits), 8 % when only the title does.
pub fn length_fits(minutes: u32, wanted: u32, year_confirmed: bool) -> bool {
    near(minutes, wanted, if year_confirmed { 0.12 } else { 0.08 })
}

pub fn is_film(p: &Parsed, topic: &str, years: &[u32], minutes: u32, w: &Wanted) -> bool {
    let confirmed = match w.year {
        Some(y) if !years.is_empty() => {
            if !year_near(years, y) {
                return false;
            }
            true
        }
        _ => false,
    };
    if p.season.is_some() && !confirmed {
        return false;
    }
    let length = match w.minutes {
        Some(m) => length_fits(minutes, m, confirmed),
        None => confirmed,
    };
    if !length {
        return false;
    }
    let (title, topic_key) = (key(&p.title), key(topic));
    if w.is(&title) && (confirmed || film_topic(topic) || title.starts_with(&topic_key) || w.is(&topic_key)) {
        return true;
    }
    // The topic carries the first half of the title.
    w.is(&key(&format!("{topic} {}", p.title))) || (confirmed && head(&p.title).is_some_and(|h| w.is(&key(h))))
}

/// Titles any series could have, so they prove nothing.
fn generic_episode(k: &str) -> bool {
    k.chars().count() < 4 || k.split(' ').all(|w| w.chars().all(|c| c.is_ascii_digit()) || matches!(w, "folge" | "episode" | "teil" | "part" | "pilot"))
}

pub fn same_series(p: &Parsed, topic: &str, w: &Wanted) -> bool {
    w.is(&key(topic)) || head(topic).is_some_and(|h| w.is(&key(h)) && p.season.is_some())
}

pub fn is_episode(p: &Parsed, topic: &str, minutes: u32, w: &Wanted) -> bool {
    if !same_series(p, topic, w) {
        return false;
    }
    let Some(e) = &w.episode else { return p.season.is_some() || p.part.is_some() };
    // A clip or a double episode is not the episode.
    if w.minutes.is_some_and(|m| m > 0 && !near(minutes, m, 0.45)) {
        return false;
    }
    if p.season == Some(e.season) && p.episode == Some(e.number) {
        return true;
    }
    if p.season.is_none() && p.part == Some((e.number, e.count)) && e.season == 1 {
        return true;
    }
    let mut title = p.title.as_str();
    if let Some(rest) = title.strip_prefix(topic) {
        title = rest.trim_start_matches([':', ' ', '-', '–', '|']);
    }
    let k = key(title);
    !generic_episode(&k) && !w.is(&k) && e.names.iter().any(|n| key(n) == k)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wanted(titles: &[&str], year: u32, minutes: u32) -> Wanted {
        Wanted { titles: titles.iter().map(|t| (*t).to_owned()).collect(), year: Some(year), minutes: Some(minutes), episode: None }
    }

    fn film(title: &str, topic: &str, description: &str, minutes: u32, w: &Wanted) -> bool {
        let p = parse(title);
        let mut years = p.years.clone();
        years.extend(film_line(description).map(|(_, y)| y));
        is_film(&p, topic, &years, minutes, w)
    }

    #[test]
    fn cleans_broadcaster_titles() {
        let p = parse("King’s Land - Spielfilm, Dänemark/Schweden/Norwegen/Deutschland  2023");
        assert_eq!((p.title.as_str(), p.years.as_slice(), p.genre.as_deref()), ("King’s Land", &[2023][..], Some("Spielfilm")));
        let p = parse("Hammarskjöld – Kampf für den Frieden - Spielfilm, Schweden/Norwegen/Südafrika 2023 (Englisch)");
        assert_eq!((p.title.as_str(), p.note, p.language), ("Hammarskjöld – Kampf für den Frieden", Some(Note::Ov), Some("en")));
        let p = parse("Apocalypse Now - Final Cut - Spielfilm, USA 1979/2019 (Audiodeskription)");
        assert_eq!((p.title.as_str(), p.note, p.years.as_slice()), ("Apocalypse Now - Final Cut", Some(Note::Ad), &[1979, 2019][..]));
        let p = parse("Folge 1: Hotel Portofino (S01/E01) (Originalversion mit Untertitel)");
        assert_eq!((p.title.as_str(), p.season, p.episode, p.note), ("Hotel Portofino", Some(1), Some(1), Some(Note::Ov)));
        let p = parse("Naked Above Berlin (3/6) - Best Friends");
        assert_eq!((p.title.as_str(), p.part), ("Naked Above Berlin - Best Friends", Some((3, 6))));
        assert_eq!(parse("Die Schneekönigin (AD)").note, Some(Note::Ad));
        assert_eq!(parse("Der Uhrmacherlehrling (mit Gebärdensprache)").note, Some(Note::Sign));
        assert_eq!(parse("Ein Schloss am Wörthersee - Der Film - Kinofilm, Österreich 1992").title, "Ein Schloss am Wörthersee - Der Film");
        assert_eq!(parse("(500) Days of Summer").title, "Days of Summer");
        assert_eq!(parse("Birdman (oder die unverhoffte Macht)").title, "Birdman (oder die unverhoffte Macht)");
    }

    #[test]
    fn keys_meet_across_spellings() {
        assert_eq!(key("King's Land"), key("King’s Land"));
        assert_eq!(key("Ghostbusters: Frozen Empire"), key("Ghostbusters - Frozen Empire"));
        assert_eq!(key("Rocky II"), key("Rocky 2"));
        assert_eq!(key("Léon & Co."), key("Leon and Co"));
        assert_ne!(key("The Whale"), key("The Whales"));
    }

    #[test]
    fn film_line_names_the_year() {
        assert_eq!(film_line("Spielfilm Deutschland/Österreich 2023 Die achtjährige Nina"), Some(("Spielfilm".into(), 2023)));
        assert_eq!(film_line("Märchenfilm CSSR 1986 +++ \"Wenn die Uhr"), Some(("Märchenfilm".into(), 1986)));
        assert_eq!(film_line("Ein Film über den Winter. 1986 war es kalt"), None);
    }

    #[test]
    fn takes_the_right_film() {
        let w = wanted(&["Ghostbusters: Frozen Empire"], 2024, 115);
        assert!(film("Ghostbusters - Frozen Empire", "Spielfilm-Highlights", "", 110, &w));
        let w = wanted(&["King's Land", "Bastarden", "The Promised Land"], 2023, 127);
        assert!(film("King’s Land - Spielfilm, Dänemark/Schweden  2023", "Spielfilm", "", 122, &w));
        let w = wanted(&["Adagio", "Adagio"], 2023, 127);
        assert!(film("Adagio – Erbarmungslose Stadt - Spielfilm, Italien 2023", "Spielfilm", "", 122, &w));
        let w = wanted(&["James Bond 007 - GoldenEye", "GoldenEye"], 1995, 130);
        assert!(film("James Bond 007 - GoldenEye (Englisch)", "James Bond 007", "", 124, &w));
        let w = wanted(&["Krambambuli"], 1998, 95);
        assert!(film("Krambambuli", "Krambambuli", "Nach der gleichnamigen Novelle", 92, &w));
    }

    #[test]
    fn refuses_the_wrong_film() {
        // Same title, another year.
        let w = wanted(&["Emily"], 2010, 120);
        assert!(!film("Emily - Spielfilm, Großbritannien/USA 2022", "Spielfilm", "", 125, &w));
        assert!(!film("Emily", "Filme", "Spielfilm USA 2022 Emily wächst", 120, &w));
        // An episode with a film's name.
        let w = wanted(&["Stille Nacht"], 2012, 90);
        assert!(!film("Stille Nacht", "Tatort", "", 88, &w));
        // Too short, too long, another title.
        let w = wanted(&["The Whale"], 2022, 117);
        assert!(!film("The Whale", "Spielfilm", "", 45, &w));
        assert!(!film("The Whale - Das Making-of", "Spielfilm", "", 112, &w));
        assert!(!film("The Whale", "Spielfilm", "", 140, &w));
        // Nothing but the title to go by.
        let w = Wanted { titles: vec!["Emily".into()], ..Wanted::default() };
        assert!(!film("Emily", "Spielfilm", "", 110, &w));
    }

    #[test]
    fn matches_episodes_by_number_or_name() {
        let mut w = wanted(&["Hotel Portofino"], 2022, 55);
        w.episode = Some(Episode { season: 1, number: 3, count: 6, names: vec!["Entdeckungen".into()] });
        let is = |title: &str, topic: &str, m: u32, w: &Wanted| is_episode(&parse(title), topic, m, w);
        assert!(is("Folge 3: Hotel Portofino (S01/E03)", "Hotel Portofino", 53, &w));
        assert!(!is("Folge 3: Hotel Portofino (S02/E03)", "Hotel Portofino", 53, &w));
        assert!(!is("Folge 3: Hotel Portofino (S01/E03)", "Hotel Portofino", 5, &w));
        assert!(!is("Folge 3 (S01/E03)", "Hotel Sacher", 53, &w));
        assert!(is("Hotel Portofino: Entdeckungen", "Hotel Portofino", 53, &w));
        assert!(is("Hotel Portofino (3/6)", "Hotel Portofino", 53, &w));
        assert!(!is("Hotel Portofino (3/8)", "Hotel Portofino", 53, &w));
        let mut w = wanted(&["Tatort"], 1970, 90);
        w.episode = Some(Episode { season: 2026, number: 40, count: 41, names: vec!["Stille Nacht".into(), "Folge 40".into()] });
        assert!(is("Tatort: Stille Nacht", "Tatort", 88, &w));
        assert!(!is("Folge 40", "Tatort", 88, &w));
    }
}

//! Interface between the server and whatever can watch a provider page load (the desktop app's
//! hidden WebView2 windows). The standalone server has no implementation.

use std::{future::Future, pin::Pin};

use tokio::sync::mpsc::UnboundedSender;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CandidateKind {
    /// `.m3u8` URL or `application/vnd.apple.mpegurl` response.
    Hls,
    /// `.mp4` URL or `video/mp4` response.
    Mp4,
    /// `.mpd` URL or `application/dash+xml` response. Reported so the scan can say why a
    /// provider has no usable stream; the proxy only handles HLS and plain files.
    Dash,
    /// Metadata from the same hidden scan as the media requests.
    Watchly(Box<Watchly>),
}

/// A media request seen in any frame of the provider page.
#[derive(Debug, Clone)]
pub struct Candidate {
    pub url: String,
    pub kind: CandidateKind,
    /// Request headers as sent by the page (Referer, Origin, User-Agent, ...).
    pub headers: Vec<(String, String)>,
}

/// Wire up the built-in players only on matched catalogue pages.
pub fn episode_script(url: &str) -> &'static str {
    let zona = url.starts_with("https://zona-hd.org/");
    if (zona && url.ends_with("#myPlayer")) || ((zona || url.starts_with("https://gokino.tv/")) && url.contains("#flimmer-s")) {
        include_str!("episode.js")
    } else {
        ""
    }
}

/// Consume Flimmer's internal server hint before navigating. Only a known
/// server name may be substituted into the bundled scan script.
pub fn watchly_script(url: &mut String) -> Option<String> {
    if !url.starts_with("https://watchly.bz/") { return None; }
    let preferred = url.split_once('#').map(|(_, s)| s).unwrap_or("Venus");
    let selected = SERVERS.into_iter().find(|s| *s == preferred).unwrap_or("Venus");
    if let Some(i) = url.find('#') { url.truncate(i); }
    Some(include_str!("watchly.js").replace("__SERVER__", selected))
}

pub const SERVERS: [&str; 7] = ["Venus", "Mercury", "Mars", "Jupiter", "Saturn", "Uranus", "Neptune"];

#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
pub struct Watchly {
    pub active: String,
    pub servers: Vec<String>,
    pub lang: String,
    pub cues: Vec<(u64, u64, String)>,
}

pub fn watchly_result(raw: &str) -> Option<Candidate> {
    if raw.len() > 2_000_000 || raw == "null" {
        return None;
    }
    let mut info: Watchly = serde_json::from_str(raw).ok()?;
    info.servers.retain(|s| SERVERS.contains(&s.as_str()));
    if info.servers.len() > SERVERS.len() || !info.servers.contains(&info.active) {
        return None;
    }
    if !matches!(info.lang.as_str(), "de" | "en") || info.cues.len() > 12000 {
        info.cues.clear();
    }
    Some(Candidate { url: String::new(), kind: CandidateKind::Watchly(Box::new(info)), headers: Vec::new() })
}

pub type SniffFuture = Pin<Box<dyn Future<Output = Result<(), String>> + Send>>;

pub trait Sniffer: Send + Sync + 'static {
    /// Loads `url` as a top-level page and reports every media candidate through `out`.
    /// The future ends when the receiver of `out` is dropped (the server found what it needs) or
    /// when the sniffer gives up; either way it has released its page by then.
    /// `Err` means the page could not be loaded at all.
    fn sniff(&self, url: String, out: UnboundedSender<Candidate>) -> SniffFuture;

    /// Empties the HTTP caches of the app's browser windows (the source search and the UI). Cookies and
    /// stored settings stay. Ends when the browser is done.
    fn clear_cache(&self) -> Pin<Box<dyn Future<Output = ()> + Send>> {
        Box::pin(async {})
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn watchly_server_is_a_local_hint_only() {
        let mut url = "https://watchly.bz/tv/1396/watch?season=2&episode=4#Mars".to_owned();
        assert!(watchly_script(&mut url).unwrap().contains("const wanted = 'Mars'"));
        assert!(url.ends_with("episode=4"));
        url.push_str("#unknown");
        assert!(watchly_script(&mut url).unwrap().contains("const wanted = 'Venus'"));
        assert!(watchly_script(&mut "https://watchly.bz.example/movie/1".to_owned()).is_none());
    }

    #[test]
    fn watchly_accepts_only_known_menu_entries_and_selected_server() {
        let input = r#"{"active":"Venus","servers":["Venus","Mars","<script>"],"lang":"de","cues":[[0,1200,"Test"]]}"#;
        let CandidateKind::Watchly(info) = watchly_result(input).unwrap().kind else { panic!() };
        assert_eq!(info.servers, ["Venus", "Mars"]);
        assert_eq!(info.cues.len(), 1);
        assert!(watchly_result(&input.replace("Venus", "Unknown")).is_none());
        assert!(watchly_result("null").is_none());
        assert!(watchly_result(&"x".repeat(2_000_001)).is_none());
    }

    #[test]
    fn watchly_keeps_server_when_caption_is_unsupported() {
        let input = r#"{"active":"Mars","servers":["Mars"],"lang":"unknown","cues":[[0,1200,"Test"]]}"#;
        let CandidateKind::Watchly(info) = watchly_result(input).unwrap().kind else { panic!() };
        assert!(info.cues.is_empty());
    }
}

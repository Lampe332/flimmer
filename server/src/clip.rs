//! "Copy is enough": while a page waits for a key or a link, Flimmer on the PC picks it up from the clipboard.
//! The text leaves this module only when it has the shape the page waits for. Nothing is stored or logged.

use serde::{Deserialize, Serialize};

/// Longer than any key or link; the rest of a big clipboard is not even read.
#[cfg(windows)]
const MAX: usize = 4096;

#[derive(Deserialize, Clone, Copy, Debug)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    Tmdb,
    Anilist,
    Link,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Ask {
    kind: Kind,
    /// `seq` of the last answer: the same clipboard is not read twice.
    seen: Option<u32>,
}

#[derive(Serialize)]
pub(crate) struct Answer {
    /// `false`: this system cannot be asked, the page shows a plain field.
    works: bool,
    seq: u32,
    text: Option<String>,
}

pub(crate) fn answer(ask: &Ask) -> Answer {
    let seq = sys::seq();
    let text = if ask.seen == Some(seq) { None } else { sys::text().and_then(|t| fits(ask.kind, &t)) };
    Answer { works: sys::WORKS, seq, text }
}

fn jwt(t: &str) -> bool {
    t.starts_with("eyJ") && t.split('.').count() == 3 && t.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

/// The text without the blanks around it if it is what the page waits for.
fn fits(kind: Kind, text: &str) -> Option<String> {
    let t = text.trim();
    let ok = match kind {
        // TMDB's long token has about 200 characters, the one of AniList about 1000: one is never taken for the other.
        Kind::Tmdb => t.len() < 400 && crate::setup::token_shape(t).is_ok(),
        Kind::Anilist => t.len() >= 400 && jwt(t),
        Kind::Link => link(t),
    };
    ok.then(|| t.to_owned())
}

/// A GitHub project or a `.json` list, not just any address someone copied.
fn link(t: &str) -> bool {
    if t.len() > 500 || t.chars().any(char::is_whitespace) {
        return false;
    }
    let Ok(u) = url::Url::parse(t) else { return false };
    if !matches!(u.scheme(), "https" | "http") {
        return false;
    }
    let parts = u.path().split('/').filter(|p| !p.is_empty()).count();
    (matches!(u.host_str(), Some("github.com" | "www.github.com")) && parts == 2) || u.path().ends_with(".json")
}

/// The language Windows itself is shown in ("de-CH"). WebView2 often reports en-US whatever it is.
pub(crate) fn system_locale() -> Option<String> {
    sys::locale()
}

#[cfg(windows)]
mod sys {
    use super::MAX;
    use windows_sys::Win32::{
        Globalization::{GetUserDefaultUILanguage, LCIDToLocaleName},
        System::{
            DataExchange::{CloseClipboard, GetClipboardData, GetClipboardSequenceNumber, OpenClipboard},
            Memory::{GlobalLock, GlobalSize, GlobalUnlock},
        },
    };
    pub const WORKS: bool = true;
    const CF_UNICODETEXT: u32 = 13;

    pub fn seq() -> u32 {
        // SAFETY: a plain query.
        unsafe { GetClipboardSequenceNumber() }
    }

    pub fn text() -> Option<String> {
        // SAFETY: the handle belongs to the clipboard and is read only while it is open and locked, never past its size.
        unsafe {
            if OpenClipboard(std::ptr::null_mut()) == 0 {
                return None;
            }
            let data = GetClipboardData(CF_UNICODETEXT);
            let mut out = None;
            if !data.is_null() {
                let p = GlobalLock(data).cast::<u16>();
                if !p.is_null() {
                    let all = std::slice::from_raw_parts(p, (GlobalSize(data) / 2).min(MAX));
                    // no end within MAX: too long to be a key
                    out = all.iter().position(|c| *c == 0).map(|n| String::from_utf16_lossy(&all[..n]));
                    GlobalUnlock(data);
                }
            }
            CloseClipboard();
            out
        }
    }

    pub fn locale() -> Option<String> {
        let mut buf = [0u16; 85];
        // SAFETY: `buf` has the size it is announced with (LOCALE_NAME_MAX_LENGTH).
        let n = unsafe { LCIDToLocaleName(u32::from(GetUserDefaultUILanguage()), buf.as_mut_ptr(), buf.len() as i32, 0) };
        (n > 1).then(|| String::from_utf16_lossy(&buf[..n as usize - 1]))
    }
}

#[cfg(not(windows))]
mod sys {
    pub const WORKS: bool = false;
    pub fn seq() -> u32 {
        0
    }
    pub fn text() -> Option<String> {
        None
    }
    pub fn locale() -> Option<String> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_the_page_waits_for_gets_out() {
        let tmdb = format!("eyJhbGciOiJIUzI1NiJ9.{}.{}", "a".repeat(150), "b".repeat(43));
        let anilist = format!("eyJ0eXAiOiJKV1QifQ.{}.{}", "a".repeat(300), "b".repeat(600));
        assert_eq!(fits(Kind::Tmdb, &format!(" {tmdb}\r\n")).as_deref(), Some(tmdb.as_str()));
        assert!(fits(Kind::Tmdb, "0123456789abcdef0123456789abcdef").is_some());
        assert!(fits(Kind::Anilist, &anilist).is_some());
        assert!(fits(Kind::Tmdb, &anilist).is_none() && fits(Kind::Anilist, &tmdb).is_none());
        assert!(fits(Kind::Link, "https://github.com/user/repo").is_some());
        assert!(fits(Kind::Link, "https://example.org/list/marketplace.json").is_some());
        for t in ["my secret password", "", "https://github.com", "https://github.com/user", "https://bank.example/login?x=1", "file:///c:/a.json", "https://github.com/user/repo and more"] {
            for k in [Kind::Tmdb, Kind::Anilist, Kind::Link] {
                assert!(fits(k, t).is_none(), "{t:?} as {k:?}");
            }
        }
    }
}

//! Requests to the free sources: known hosts only, few at once, and a pause when a service asks for one.

use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;

use reqwest::{RequestBuilder, Response, StatusCode, header};
use tokio::sync::{Semaphore, SemaphorePermit};
use url::Url;

use crate::db::now_ms;

pub const USER_AGENT: &str = concat!("Flimmer/", env!("CARGO_PKG_VERSION"));

/// Media and subtitle hosts of the broadcasters. The shared CDNs are listed by their exact customer name.
const HOSTS: &[&str] = &[
    "ctv-videos.daserste.de",
    "cdn-storage.br.de",
    "mcdn.ndr.de",
    "media.ndr.de",
    "apasfiis.sf.apa.at",
    "nrodlzdf-a.akamaihd.net",
    "rodlzdf-a.akamaihd.net",
    "tvdlzdf-a.akamaihd.net",
    "wdrmedien-a.akamaihd.net",
    "odmdr-a.akamaihd.net",
    "rbbmediapmdp-a.akamaihd.net",
    "arteptweb-a.akamaihd.net",
    "manifest-arte.akamaized.net",
    "secure-manifest-arte.akamaized.net",
    "arte-cmafhls.akamaized.net",
    "srf-vod-amd.akamaized.net",
    // subtitles
    "api.ardmediathek.de",
    "utstreaming.zdf.de",
    "www.kika.de",
    "api-tvthek.orf.at",
    "subtitles.eai-general.aws.srf.ch",
    "archive.org",
];
/// Domains that belong to one operator as a whole.
const DOMAINS: &[&str] = &[".ard-mcdn.de", ".archive.org"];

/// The address over https if it belongs to a known host.
pub fn allowed(address: &str) -> Option<Url> {
    let mut url = Url::parse(address).ok()?;
    if url.scheme() == "http" && url.port().is_none() {
        url.set_scheme("https").ok()?;
    }
    let host = url.host_str()?;
    let known = HOSTS.contains(&host) || DOMAINS.iter().any(|d| host.ends_with(d));
    let plain = url.scheme() == "https" && url.port().is_none() && url.username().is_empty() && url.password().is_none();
    (known && plain && crate::guard::public_host(&url)).then_some(url)
}

#[derive(Debug, Clone)]
pub struct Failure {
    pub status: Option<StatusCode>,
    pub text: String,
}

impl From<reqwest::Error> for Failure {
    fn from(e: reqwest::Error) -> Self {
        // Without the address: it is long and the reader cannot do anything with it.
        Self { status: e.status(), text: e.without_url().to_string() }
    }
}

/// One outside service.
pub struct Service {
    name: &'static str,
    slots: Semaphore,
    paused_until: AtomicI64,
}

impl Service {
    pub fn new(name: &'static str) -> Self {
        Self { name, slots: Semaphore::new(4), paused_until: AtomicI64::new(0) }
    }

    /// Runs `work` for at most `limit`, waiting for a free slot included.
    async fn within<T>(&self, limit: Duration, work: impl Future<Output = Result<T, Failure>>) -> Result<T, Failure> {
        tokio::time::timeout(limit, work)
            .await
            .unwrap_or_else(|_| Err(Failure { status: None, text: format!("{} did not answer in time", self.name) }))
    }

    /// Sends a request. The permit keeps one of the four slots until the answer is read.
    async fn send(&self, rb: RequestBuilder) -> Result<(SemaphorePermit<'_>, Response), Failure> {
        let slot = self.slots.acquire().await.map_err(|e| Failure { status: None, text: e.to_string() })?;
        if self.paused_until.load(Ordering::Relaxed) > now_ms() {
            return Err(Failure { status: Some(StatusCode::TOO_MANY_REQUESTS), text: format!("{} asked for a pause", self.name) });
        }
        let r = rb.header(header::USER_AGENT, USER_AGENT).send().await?;
        let status = r.status();
        if status == StatusCode::TOO_MANY_REQUESTS || (status == StatusCode::SERVICE_UNAVAILABLE && r.headers().contains_key(header::RETRY_AFTER)) {
            self.pause(retry_after(&r));
        }
        if !status.is_success() {
            return Err(Failure { status: Some(status), text: format!("{} answered {status}", self.name) });
        }
        Ok((slot, r))
    }

    fn pause(&self, seconds: u64) {
        let ms = i64::try_from(seconds.clamp(10, 900)).unwrap_or(900) * 1000;
        self.paused_until.store(now_ms() + ms, Ordering::Relaxed);
        eprintln!("{}: too many requests, pausing for {} s", self.name, ms / 1000);
    }

    pub async fn json(&self, rb: RequestBuilder, limit: Duration) -> Result<serde_json::Value, Failure> {
        self.within(limit, async {
            let (_slot, r) = self.send(rb).await?;
            Ok(r.json().await?)
        })
        .await
    }

    pub async fn text(&self, rb: RequestBuilder, limit: Duration, max: usize) -> Result<String, Failure> {
        self.within(limit, async {
            let (_slot, mut r) = self.send(rb).await?;
            let mut data = Vec::new();
            while let Some(chunk) = r.chunk().await? {
                if data.len() + chunk.len() > max {
                    return Err(Failure { status: None, text: "the file is too large".into() });
                }
                data.extend_from_slice(&chunk);
            }
            Ok(String::from_utf8_lossy(&data).into_owned())
        })
        .await
    }

    /// Asks for the first byte. Returns the address the redirects ended at.
    pub async fn probe(&self, http: &reqwest::Client, url: &Url, limit: Duration) -> Result<Url, Failure> {
        self.within(limit, async {
            let (_slot, r) = self.send(http.get(url.clone()).header(header::RANGE, "bytes=0-0")).await?;
            let kind = r.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or_default();
            if kind.starts_with("text/html") {
                return Err(Failure { status: Some(StatusCode::NOT_FOUND), text: "the address leads to a web page".into() });
            }
            // Das Erste answers a foreign viewer with a short clip that says so.
            if r.url().path().contains("geoblocking") {
                return Err(Failure { status: Some(StatusCode::FORBIDDEN), text: "not in this country".into() });
            }
            allowed(r.url().as_str()).ok_or_else(|| Failure { status: None, text: "redirected to an unknown host".into() })
        })
        .await
    }
}

fn retry_after(r: &Response) -> u64 {
    r.headers().get(header::RETRY_AFTER).and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse().ok()).unwrap_or(60)
}

#[cfg(test)]
mod tests {
    use super::allowed;

    #[test]
    fn only_known_hosts_over_https() {
        let ok = |u: &str| allowed(u).map(|u| u.to_string());
        assert!(ok("https://nrodlzdf-a.akamaihd.net/dach/zdf/a.mp4").is_some());
        assert!(ok("https://wdr-progressive.ard-mcdn.de/media/a.mp4").is_some());
        assert!(ok("https://ia800300.us.archive.org/1/items/x/x.mp4").is_some());
        assert_eq!(ok("http://tvdlzdf-a.akamaihd.net/a.mp4").as_deref(), Some("https://tvdlzdf-a.akamaihd.net/a.mp4"));
        for bad in [
            "https://other-a.akamaihd.net/a.mp4",
            "https://ard-mcdn.de.example.com/a.mp4",
            "https://evilarchive.org/a.mp4",
            "https://user@archive.org/a.mp4",
            "https://archive.org:8443/a.mp4",
            "http://archive.org:8080/a.mp4",
            "ftp://archive.org/a.mp4",
            "https://127.0.0.1/a.mp4",
            "file:///etc/passwd",
            "",
        ] {
            assert_eq!(ok(bad), None, "{bad}");
        }
    }
}

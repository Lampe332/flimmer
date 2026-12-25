//! Who may talk to the server, and where the server may connect to (`docs/security.md`).
//!
//! - Every request passes [`middleware`]: path sanity, `Host` allow-list (DNS rebinding), fetch-metadata and
//!   `Origin` checks (CSRF), then authentication. The desktop window holds a session cookie it got through a
//!   one-time ticket; a phone holds a device token it got by pairing; ffmpeg reads files with an internal key.
//! - "Handy & Tablet im WLAN": a second listener on one private LAN address, pairing by PIN or QR code,
//!   a device list, brute-force lockout, and a list of what a paired device may do.
//! - Outbound: the stream proxy only connects to public addresses and only fetches URLs the server signed.

use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Extension, Json, Router,
    extract::{ConnectInfo, Path, Query, Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Redirect, Response},
    routing::{delete, get, post},
};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::Notify;
use url::{Host, Url};

use crate::{
    lock,
    api::AppState,
    db::{Db, Table, now_ms},
    error::{ApiError, ApiResult},
};

/// The listener a request came in on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Via {
    Loopback,
    Lan,
}

/// Who a request is from, once it is authenticated.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Access {
    /// The desktop window (or a browser on the PC that came in through a start ticket).
    Pc,
    /// A paired phone, tablet or browser: the device id.
    Device(String),
    /// Flimmer's own helpers on loopback (ffmpeg reading a file, the engine asking the tracker shim).
    Internal,
}

/// Set on every request that reaches a handler.
#[derive(Debug, Clone)]
pub struct Who {
    pub access: Option<Access>,
    pub via: Via,
    pub peer: IpAddr,
}

const LAN_KEY: &str = "lan";
const DEVICES_KEY: &str = "lan_devices";
/// SHA-256 values of the PC session cookies, so a session outlives a server restart.
const SESSIONS_KEY: &str = "pc_sessions";
/// PC sessions that stay valid at once (every start link makes one); the oldest goes first.
const MAX_SESSIONS: usize = 20;
const DEV_HOST: &str = "localhost:5173";
const MAX_DEVICES: usize = 20;
const PAIRING_TTL: Duration = Duration::from_secs(10 * 60);
/// Wrong PINs from one address before that address has to wait.
const FAILS_PER_ADDRESS: u32 = 5;
/// Wrong PINs from all addresses together before the PIN is thrown away.
const FAILS_PER_PIN: u32 = 15;
const LOCK_BASE: Duration = Duration::from_secs(5 * 60);
const LOCK_MAX: Duration = Duration::from_secs(60 * 60);
const DEVICE_COOKIE_AGE: u64 = 365 * 24 * 60 * 60;

// ---------- small crypto helpers ----------

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// `n` random bytes as hex, from the thread-local CSPRNG.
fn secret(n: usize) -> String {
    let mut buf = vec![0u8; n];
    rand::fill(&mut buf[..]);
    hex(&buf)
}

fn sha(text: &str) -> String {
    hex(&Sha256::digest(text.as_bytes()))
}

/// Compares without an early exit, so the time does not tell how many characters matched.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn keyed(key_hash: &str, text: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(key_hash.as_bytes()).expect("HMAC takes any key length");
    mac.update(text.as_bytes());
    hex(&mac.finalize().into_bytes())
}

/// What a device adds to `GET /api/session` to have a server prove that it knows the device's key, and the proof to
/// expect. Neither lets anybody work out the key. The proof names the address asked at `base`: a device in between
/// cannot pass the question on, because the PC only answers under its own address.
pub fn ask_proof(key: &str, base: &str) -> (String, String) {
    // The server keeps the hash of the part after the device's id.
    let (hash, nonce) = (sha(key.split_once('.').map_or(key, |(_, secret)| secret)), secret(16));
    (format!("?device={}&nonce={nonce}", keyed(&hash, "device")), hub_proof(&hash, &nonce, base.split_once("://").map_or(base, |(_, host)| host)))
}

fn hub_proof(key_hash: &str, nonce: &str, host: &str) -> String {
    keyed(key_hash, &format!("hub:{nonce}:{}", host.trim_end_matches('/').to_ascii_lowercase()))
}

static STREAM_KEY: LazyLock<[u8; 32]> = LazyLock::new(rand::random);

/// Signature that ties a proxied URL to its stream: only URLs the server itself wrote into a playlist of
/// stream `id` pass `/api/stream/:id/r`. The key lives for one run of the server.
pub fn sign_stream(id: &str, url: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(&*STREAM_KEY).expect("HMAC takes any key length");
    mac.update(id.as_bytes());
    mac.update(&[0]);
    mac.update(url.as_bytes());
    hex(&mac.finalize().into_bytes()[..16])
}

pub fn stream_signed(id: &str, url: &str, sig: &str) -> bool {
    same(&sign_stream(id, url), sig)
}

// ---------- outbound requests (stream proxy) ----------

/// An address on the public internet: not loopback, private, link-local, carrier NAT, multicast or reserved.
pub fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => public_v4(v4),
        IpAddr::V6(v6) => public_v6(v6),
    }
}

fn public_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    !(ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || ip.is_documentation()
        || o[0] == 0
        || (o[0] == 100 && (o[1] & 0xc0) == 64)          // 100.64.0.0/10 carrier NAT
        || (o[0] == 192 && o[1] == 0 && o[2] == 0)       // 192.0.0.0/24 protocol assignments
        || (o[0] == 198 && (o[1] & 0xfe) == 18)          // 198.18.0.0/15 benchmarking
        || o[0] >= 240)
}

fn public_v6(ip: Ipv6Addr) -> bool {
    let s = ip.segments();
    // Addresses that carry an IPv4 address inside are judged by that one.
    if let Some(v4) = ip.to_ipv4_mapped() {
        return public_v4(v4);
    }
    let embedded = |hi: u16, lo: u16| public_v4(Ipv4Addr::new((hi >> 8) as u8, hi as u8, (lo >> 8) as u8, lo as u8));
    if s[..6] == [0x64, 0xff9b, 0, 0, 0, 0] {
        return embedded(s[6], s[7]); // NAT64
    }
    if s[0] == 0x2002 {
        return embedded(s[1], s[2]); // 6to4
    }
    !(ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || (s[0] & 0xfe00) == 0xfc00                     // fc00::/7 unique local
        || (s[0] & 0xffc0) == 0xfe80                     // fe80::/10 link-local
        || (s[0] == 0x2001 && s[1] == 0xdb8)             // documentation
        || s[..6] == [0, 0, 0, 0, 0, 0])                 // ::/96 (IPv4-compatible, deprecated)
}

/// `http(s)` to a host that is not a private address. Host names are checked again when they are resolved
/// (see [`PublicDns`]), so a name that points at the home network does not get through either.
pub fn outbound_url_ok(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https") && url.username().is_empty() && url.password().is_none() && public_host(url)
}

/// The host part of [`outbound_url_ok`], for any scheme (tracker addresses are `udp://` too).
pub fn public_host(url: &Url) -> bool {
    match url.host() {
        Some(Host::Ipv4(ip)) => public_v4(ip),
        Some(Host::Ipv6(ip)) => public_v6(ip),
        Some(Host::Domain(name)) => {
            // `udp://` is no "special" scheme for the URL parser: an address there arrives as a name.
            if let Ok(ip) = name.parse::<IpAddr>() {
                return public_ip(ip);
            }
            let name = name.trim_end_matches('.').to_ascii_lowercase();
            !(name.is_empty() || name == "localhost" || name.ends_with(".localhost") || name.ends_with(".local") || name.ends_with(".internal"))
        }
        None => false,
    }
}

/// DNS for the stream proxy: answers with public addresses only. Because the connection is made to exactly
/// the addresses returned here, a second lookup with another answer (DNS rebinding) has nothing to attack.
struct PublicDns;

impl reqwest::dns::Resolve for PublicDns {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async move {
            let host = name.as_str().to_owned();
            let found = tokio::net::lookup_host((host.as_str(), 0)).await?;
            let public: Vec<SocketAddr> = found.filter(|a| public_ip(a.ip())).collect();
            if public.is_empty() {
                return Err("the host has no public address".into());
            }
            Ok(Box::new(public.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// The HTTP client for captured streams: public addresses only, on every redirect hop as well.
pub fn outbound_client() -> Result<reqwest::Client, String> {
    let redirects = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() > 5 {
            attempt.error("too many redirects")
        } else if outbound_url_ok(attempt.url()) {
            attempt.follow()
        } else {
            attempt.error("redirect to a blocked address")
        }
    });
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(30))
        .redirect(redirects)
        .dns_resolver(Arc::new(PublicDns))
        .build()
        .map_err(|e| format!("cannot build HTTP client: {e}"))
}

// ---------- LAN addresses ----------

/// The ranges home networks use. Only these are offered for the phone mode and accepted as its clients.
fn lan_ip(ip: Ipv4Addr) -> bool {
    ip.is_private()
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Candidate {
    pub ip: Ipv4Addr,
    pub name: String,
}

/// The address of the network card the default route uses. No packet is sent: `connect` on a UDP socket
/// only asks the system which local address it would use.
fn default_route_ip() -> Option<Ipv4Addr> {
    let socket = std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).ok()?;
    match socket.local_addr().ok()?.ip() {
        IpAddr::V4(ip) => Some(ip),
        IpAddr::V6(_) => None,
    }
}

/// Private IPv4 addresses of this PC, the one the default route uses first.
pub fn candidates() -> Vec<Candidate> {
    let mut list: Vec<Candidate> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter(|i| !i.is_loopback())
        .filter_map(|i| match i.ip() {
            IpAddr::V4(ip) if lan_ip(ip) => Some(Candidate { ip, name: i.name.chars().filter(|c| !c.is_control()).take(60).collect() }),
            _ => None,
        })
        .collect();
    list.dedup_by_key(|c| c.ip);
    let main = default_route_ip();
    list.sort_by_key(|c| (Some(c.ip) != main, c.ip));
    list
}

// ---------- state ----------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct LanConfig {
    enabled: bool,
    /// The address to listen on; `None` = the PC's main private address.
    #[serde(default)]
    ip: Option<Ipv4Addr>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PcSession {
    /// SHA-256 of the session cookie value.
    hash: String,
    created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Device {
    id: String,
    name: String,
    /// SHA-256 of the device token; the token itself only exists in the device's cookie.
    hash: String,
    created_at: i64,
    last_seen: i64,
    last_ip: String,
    /// Paired by the Flimmer app (`client: "app"`): it holds its key as a `Bearer` token, not as a cookie.
    #[serde(default)]
    app: bool,
    /// Last `POST /api/sync` ("zuletzt abgeglichen"); 0 = never.
    #[serde(default)]
    last_sync: i64,
    /// The install id the device last synced with.
    #[serde(default)]
    install_id: Option<String>,
}

struct Pairing {
    pin: String,
    token: String,
    expires: Instant,
    fails: u32,
}

#[derive(Default)]
struct Fails {
    count: u32,
    lockouts: u32,
    until: Option<Instant>,
}

struct Bucket {
    tokens: f64,
    at: Instant,
}

#[derive(Debug, PartialEq, Eq)]
pub enum PairError {
    /// No pairing is open on the PC (never started, used up, expired or thrown away after too many tries).
    Closed,
    Wrong,
    /// Too many wrong tries from this address: seconds to wait.
    Locked(u64),
    /// 20 devices are paired already.
    Full,
}

pub struct Guard {
    port: u16,
    /// Also accept the Vite dev server (`localhost:5173`) as host and origin.
    dev: bool,
    /// PC sessions; only hashes, the token itself exists only in the browser's cookie.
    sessions: Mutex<Vec<PcSession>>,
    internal: String,
    tickets: Mutex<Vec<(String, Instant)>>,
    config: Mutex<LanConfig>,
    /// The LAN address the server listens on right now.
    bound: Mutex<Option<Ipv4Addr>>,
    bind_error: Mutex<Option<String>>,
    devices: Mutex<Vec<Device>>,
    pairing: Mutex<Option<Pairing>>,
    fails: Mutex<HashMap<IpAddr, Fails>>,
    buckets: Mutex<HashMap<(Group, String), Bucket>>,
    /// Wakes the LAN listener task after a settings change.
    pub changed: Notify,
}

impl Guard {
    pub fn new(db: &Db, port: u16, dev: bool) -> Self {
        let read = |key: &str| db.blob_get(Table::Settings, key).ok().flatten();
        let config = read(LAN_KEY).and_then(|d| serde_json::from_str(&d).ok()).unwrap_or_default();
        let devices = read(DEVICES_KEY).and_then(|d| serde_json::from_str(&d).ok()).unwrap_or_default();
        let sessions = read(SESSIONS_KEY).and_then(|d| serde_json::from_str(&d).ok()).unwrap_or_default();
        Self {
            port,
            dev,
            sessions: Mutex::new(sessions),
            internal: secret(32),
            tickets: Mutex::default(),
            config: Mutex::new(config),
            bound: Mutex::default(),
            bind_error: Mutex::default(),
            devices: Mutex::new(devices),
            pairing: Mutex::default(),
            fails: Mutex::default(),
            buckets: Mutex::default(),
            changed: Notify::new(),
        }
    }

    /// The key Flimmer's own ffmpeg calls carry (`?ik=`).
    pub fn internal_key(&self) -> &str {
        &self.internal
    }

    // ----- PC session -----

    /// A one-time ticket: opening `/api/auth/enter?t=<ticket>` within `ttl` sets the session cookie.
    pub fn ticket(&self, ttl: Duration) -> String {
        let t = secret(24);
        let mut tickets = lock(&self.tickets);
        let now = Instant::now();
        tickets.retain(|(_, until)| *until > now);
        tickets.push((t.clone(), now + ttl));
        t
    }

    fn redeem(&self, ticket: &str) -> bool {
        let mut tickets = lock(&self.tickets);
        let now = Instant::now();
        tickets.retain(|(_, until)| *until > now);
        match tickets.iter().position(|(t, _)| same(t, ticket)) {
            Some(i) => {
                tickets.remove(i);
                true
            }
            None => false,
        }
    }

    /// A new PC session for a redeemed ticket. Only the token's SHA-256 is kept (memory and database), like a
    /// device token, so the session survives a restart while the database holds nothing a cookie could be made from.
    fn start_session(&self, db: &Db) -> String {
        let token = secret(32);
        let mut sessions = lock(&self.sessions);
        sessions.push(PcSession { hash: sha(&token), created_at: now_ms() });
        let excess = sessions.len().saturating_sub(MAX_SESSIONS);
        sessions.drain(..excess);
        if let Ok(data) = serde_json::to_string(&*sessions) {
            let _ = db.blob_put(Table::Settings, SESSIONS_KEY, &data);
        }
        token
    }

    /// Whether a session cookie value belongs to a PC session. Checks every entry, without an early exit.
    fn is_session(&self, token: &str) -> bool {
        let hash = sha(token);
        lock(&self.sessions).iter().fold(false, |hit, s| same(&s.hash, &hash) | hit)
    }

    fn session_cookie(&self) -> String {
        format!("flimmer_s_{}", self.port)
    }

    fn device_cookie(&self) -> String {
        format!("flimmer_d_{}", self.port)
    }

    // ----- hosts and origins -----

    fn host_ok(&self, via: Via, host: &str) -> bool {
        let host = host.to_ascii_lowercase();
        match via {
            Via::Loopback => {
                host == format!("127.0.0.1:{}", self.port) || host == format!("localhost:{}", self.port) || (self.dev && host == DEV_HOST)
            }
            Via::Lan => lock(&self.bound).is_some_and(|ip| host == format!("{ip}:{}", self.port)),
        }
    }

    /// A LAN request must come from a private address while the phone mode is on.
    fn lan_peer_ok(&self, peer: IpAddr) -> bool {
        lock(&self.config).enabled
            && match peer {
                IpAddr::V4(ip) => lan_ip(ip),
                IpAddr::V6(ip) => ip.to_ipv4_mapped().is_some_and(lan_ip),
            }
    }

    // ----- devices -----

    fn save_devices(&self, db: &Db, devices: &[Device]) {
        if let Ok(data) = serde_json::to_string(devices) {
            let _ = db.blob_put(Table::Settings, DEVICES_KEY, &data);
        }
    }

    /// The device a cookie value (`<id>.<token>`) belongs to. Notes when and from where it was seen.
    fn device_of(&self, db: &Db, cookie: &str, peer: IpAddr) -> Option<String> {
        let (id, token) = cookie.split_once('.')?;
        let hash = sha(token);
        let mut devices = lock(&self.devices);
        let d = devices.iter_mut().find(|d| d.id == id)?;
        if !same(&d.hash, &hash) {
            return None;
        }
        let now = now_ms();
        let ip = peer.to_string();
        // Not on every request: once a minute is enough for "zuletzt gesehen".
        if now - d.last_seen > 60_000 || d.last_ip != ip {
            d.last_seen = now;
            d.last_ip = ip;
            // Stored under the lock: a copy stored after it is released can overwrite a pairing or removal made meanwhile.
            self.save_devices(db, &devices);
        }
        Some(id.to_owned())
    }

    /// After a sync round: "zuletzt abgeglichen", the install id and (when the app sends one) the device's name.
    pub fn note_sync(&self, db: &Db, id: &str, name: Option<&str>, install_id: &str) {
        let mut devices = lock(&self.devices);
        let Some(d) = devices.iter_mut().find(|d| d.id == id) else { return };
        let now = now_ms();
        d.last_seen = now;
        d.last_sync = now;
        d.install_id = Some(install_id.to_owned());
        if let Some(name) = name.and_then(clean_name) {
            d.name = name;
        }
        // Under the lock, like `pair_as` and `revoke`: see `device_of`.
        self.save_devices(db, &devices);
    }

    /// The paired device's name, for answers that greet it.
    pub fn device_label(&self, id: &str) -> Option<String> {
        lock(&self.devices).iter().find(|d| d.id == id).map(|d| d.name.clone())
    }

    pub fn revoke(&self, db: &Db, id: &str) -> bool {
        let mut devices = lock(&self.devices);
        let before = devices.len();
        devices.retain(|d| d.id != id);
        let removed = devices.len() != before;
        if removed {
            self.save_devices(db, &devices);
        }
        removed
    }

    /// After "Alles zurücksetzen": the settings table is empty, so the phone mode is off and no device is known.
    pub fn forget_all(&self) {
        *lock(&self.config) = LanConfig::default();
        lock(&self.devices).clear();
        *lock(&self.pairing) = None;
        self.changed.notify_one();
    }

    // ----- pairing -----

    /// Tests elsewhere in the crate: the open pairing's PIN, if one is open.
    #[cfg(test)]
    pub(crate) fn pairing_pin(&self) -> Option<String> {
        lock(&self.pairing).as_ref().map(|p| p.pin.clone())
    }

    /// Tests elsewhere in the crate: opens a pairing and hands out its PIN.
    #[cfg(test)]
    pub(crate) fn open_pairing(&self) -> String {
        self.pairing_start();
        lock(&self.pairing).as_ref().map(|p| p.pin.clone()).unwrap_or_default()
    }

    fn pairing_start(&self) {
        let pin = format!("{:06}", rand::random_range(0..1_000_000u32));
        *lock(&self.pairing) = Some(Pairing { pin, token: secret(16), expires: Instant::now() + PAIRING_TTL, fails: 0 });
    }

    fn pairing_stop(&self) {
        *lock(&self.pairing) = None;
    }

    /// Seconds this address still has to wait after too many wrong PINs.
    fn locked_for(&self, peer: IpAddr) -> Option<u64> {
        let fails = lock(&self.fails);
        let until = fails.get(&peer)?.until?;
        let left = until.checked_duration_since(Instant::now())?;
        Some(left.as_secs().max(1))
    }

    fn note_fail(&self, peer: IpAddr) {
        let mut fails = lock(&self.fails);
        // The table cannot grow without bound: forget addresses that are neither locked nor recent.
        if fails.len() > 1000 {
            let now = Instant::now();
            fails.retain(|_, f| f.until.is_some_and(|u| u > now));
        }
        let f = fails.entry(peer).or_default();
        f.count += 1;
        if f.count >= FAILS_PER_ADDRESS {
            f.count = 0;
            let wait = LOCK_BASE.saturating_mul(1 << f.lockouts.min(4)).min(LOCK_MAX);
            f.lockouts += 1;
            f.until = Some(Instant::now() + wait);
        }
    }

    /// Pairs a device that knows the PIN or the QR code's token. On success: the device cookie's value.
    pub fn pair(&self, db: &Db, peer: IpAddr, pin: Option<&str>, token: Option<&str>, agent: &str) -> Result<String, PairError> {
        self.pair_as(db, peer, pin, token, device_name(agent), false)
    }

    /// [`Self::pair`] with the name the device list shows; `app` marks a Flimmer app that syncs with a `Bearer` key.
    fn pair_as(&self, db: &Db, peer: IpAddr, pin: Option<&str>, token: Option<&str>, name: String, app: bool) -> Result<String, PairError> {
        if let Some(wait) = self.locked_for(peer) {
            return Err(PairError::Locked(wait));
        }
        let mut slot = lock(&self.pairing);
        let open = slot.as_ref().is_some_and(|p| p.expires > Instant::now());
        if !open {
            *slot = None;
            return Err(PairError::Closed);
        }
        let p = slot.as_mut().expect("checked above");
        let pin_ok = pin.is_some_and(|v| same(v.trim(), &p.pin));
        let token_ok = token.is_some_and(|v| same(v.trim(), &p.token));
        if !(pin_ok || token_ok) {
            p.fails += 1;
            if p.fails >= FAILS_PER_PIN {
                *slot = None;
            }
            drop(slot);
            self.note_fail(peer);
            return Err(match self.locked_for(peer) {
                Some(wait) => PairError::Locked(wait),
                None => PairError::Wrong,
            });
        }
        let mut devices = lock(&self.devices);
        if devices.len() >= MAX_DEVICES {
            return Err(PairError::Full);
        }
        // PIN and token work once.
        *slot = None;
        drop(slot);
        lock(&self.fails).remove(&peer);
        let (id, token) = (secret(6), secret(32));
        let now = now_ms();
        devices.push(Device {
            id: id.clone(),
            name,
            hash: sha(&token),
            created_at: now,
            last_seen: now,
            last_ip: peer.to_string(),
            app,
            last_sync: 0,
            install_id: None,
        });
        self.save_devices(db, &devices);
        Ok(format!("{id}.{token}"))
    }

    // ----- LAN listener -----

    /// The address the phone mode should listen on now, if it is on and the PC has a private address.
    pub fn lan_target(&self) -> Option<Ipv4Addr> {
        let cfg = lock(&self.config).clone();
        if !cfg.enabled {
            return None;
        }
        let list = candidates();
        cfg.ip.filter(|ip| list.iter().any(|c| c.ip == *ip)).or_else(|| list.first().map(|c| c.ip))
    }

    pub fn set_bound(&self, ip: Option<Ipv4Addr>, error: Option<String>) {
        *lock(&self.bound) = ip;
        *lock(&self.bind_error) = error;
    }

    fn status(&self) -> Value {
        let cfg = lock(&self.config).clone();
        let bound = *lock(&self.bound);
        let url = bound.map(|ip| format!("http://{ip}:{}", self.port));
        let pairing = lock(&self.pairing).as_ref().filter(|p| p.expires > Instant::now()).map(|p| {
            let link = url.as_ref().map(|u| format!("{u}/pair#t={}", p.token));
            let app_link = bound.map(|ip| app_link(ip, self.port, &p.pin, &crate::sync::hub_name()));
            json!({
                "pin": p.pin,
                "link": link,
                "app_link": app_link,
                "qr": app_link.as_deref().and_then(qr_svg),
                "expires_in": p.expires.saturating_duration_since(Instant::now()).as_secs(),
            })
        });
        let devices: Vec<Value> = lock(&self.devices)
            .iter()
            .map(|d| {
                json!({
                    "id": d.id,
                    "name": d.name,
                    "created_at": crate::scan::iso(d.created_at),
                    "last_seen": crate::scan::iso(d.last_seen),
                    "last_ip": d.last_ip,
                    "app": d.app,
                    "last_sync": (d.last_sync > 0).then(|| crate::scan::iso(d.last_sync)),
                })
            })
            .collect();
        json!({
            "enabled": cfg.enabled,
            "ip": cfg.ip,
            "active_ip": bound,
            "url": url,
            "port": self.port,
            "candidates": candidates(),
            "error": *lock(&self.bind_error),
            "pairing": pairing,
            "devices": devices,
        })
    }

    // ----- rate limits -----

    /// One request of `group` by `who`: `false` when the bucket is empty.
    fn allow(&self, group: Group, who: &str) -> bool {
        let (burst, per_minute) = group.limits();
        let mut buckets = lock(&self.buckets);
        let now = Instant::now();
        if buckets.len() > 2000 {
            buckets.retain(|_, b| now.duration_since(b.at) < Duration::from_secs(120));
        }
        let b = buckets.entry((group, who.to_owned())).or_insert(Bucket { tokens: burst, at: now });
        b.tokens = (b.tokens + now.duration_since(b.at).as_secs_f64() * per_minute / 60.0).min(burst);
        b.at = now;
        if b.tokens < 1.0 {
            return false;
        }
        b.tokens -= 1.0;
        true
    }
}

/// "Android, Chrome" from a User-Agent: enough to tell devices apart in the list.
fn device_name(agent: &str) -> String {
    let has = |s: &str| agent.contains(s);
    let system = if has("Android") {
        "Android"
    } else if has("iPhone") {
        "iPhone"
    } else if has("iPad") {
        "iPad"
    } else if has("Windows") {
        "Windows"
    } else if has("Mac OS") {
        "Mac"
    } else if has("Linux") {
        "Linux"
    } else {
        "Gerät"
    };
    let browser = if has("Edg/") || has("EdgA/") {
        "Edge"
    } else if has("Firefox/") || has("FxiOS/") {
        "Firefox"
    } else if has("SamsungBrowser/") {
        "Samsung Internet"
    } else if has("Chrome/") || has("CriOS/") {
        "Chrome"
    } else if has("Safari/") {
        "Safari"
    } else {
        "Browser"
    };
    format!("{system}, {browser}")
}

/// A name a device chose for itself: no control characters, at most 60 characters, not empty.
pub fn clean_name(name: &str) -> Option<String> {
    let name: String = name.chars().filter(|c| !c.is_control()).take(60).collect();
    let name = name.trim();
    (!name.is_empty()).then(|| name.to_owned())
}

/// What the QR code holds: the phone's own camera opens the app with it, and the app asks before it connects.
/// The name is only a label for that question.
fn app_link(ip: Ipv4Addr, port: u16, pin: &str, name: &str) -> String {
    let name: String = name.chars().take(40).collect();
    let name: String = url::form_urlencoded::byte_serialize(name.as_bytes()).collect();
    format!("flimmer://connect?u={ip}:{port}&p={pin}&n={name}")
}

pub fn qr_svg(text: &str) -> Option<String> {
    let code = qrcode::QrCode::new(text.as_bytes()).ok()?;
    Some(
        code.render::<qrcode::render::svg::Color>()
            .min_dimensions(240, 240)
            .quiet_zone(true)
            .dark_color(qrcode::render::svg::Color("#000000"))
            .light_color(qrcode::render::svg::Color("#ffffff"))
            .build(),
    )
}

// ---------- rules: paths, devices, rate limits ----------

/// No `..`, backslash, NUL or drive/stream colon after decoding: such a path never names something Flimmer serves.
fn path_ok(path: &str) -> bool {
    let api = path == "/api" || path.starts_with("/api/");
    let Ok(text) = percent_decode(path) else { return false };
    // A second encoding layer (`%252e`) would only reach the file system if someone decoded twice; refuse it anyway.
    let twice = percent_decode(&text).unwrap_or_default();
    [text.as_str(), twice.as_str()].iter().all(|p| {
        !p.contains('\\') && !p.contains('\0') && p.split('/').all(|seg| seg != ".." && seg != ".") && (api || !p.contains(':'))
    })
}

fn percent_decode(s: &str) -> Result<String, ()> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes.get(i + 1..i + 3).and_then(|h| std::str::from_utf8(h).ok()).ok_or(())?;
            out.push(u8::from_str_radix(hex, 16).map_err(|_| ())?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| ())
}

fn segments(path: &str) -> Vec<&str> {
    path.trim_matches('/').split('/').collect()
}

/// What a paired device may do. Everything that changes how the PC behaves (setup, token, VPN file, folders,
/// torrents without VPN, auto-download rules, export/import, cache, the phone mode itself), opens something
/// on the PC or deletes files stays with the PC.
fn device_allowed(method: &Method, path: &str, query: &str) -> bool {
    let seg = segments(path);
    let seg = &seg[1..]; // after "api"
    if method == Method::GET || method == Method::HEAD {
        return !matches!(seg, ["lan", ..] | ["maintenance", ..] | ["auth", ..] | ["torrents", "announce"] | ["sync", "status"]);
    }
    let has = |key: &str, value: &str| url::form_urlencoded::parse(query.as_bytes()).any(|(k, v)| k == key && v == value);
    match (method.as_str(), seg) {
        ("PUT" | "DELETE", ["watchlist", _, _]) => true,
        ("POST", ["scan", _, _]) => true,
        ("POST", ["stream", _, "prefetch"]) | ("DELETE", ["stream", _]) => true,
        ("PUT", ["settings"]) | ("PUT", ["prefs"]) => true,
        ("PUT", ["progress", _, _]) | ("PUT" | "DELETE", ["watched", _, _]) => true,
        ("DELETE", ["continue", _, _]) | ("DELETE", ["history"]) | ("DELETE", ["history", _]) => true,
        // Cutting the tunnel is always allowed; bringing it back is the PC's call.
        ("POST", ["vpn", "kill"]) => true,
        ("POST", ["torrents", "start"]) => true,
        ("POST", ["torrents", _, "pause" | "resume"]) => true,
        ("PUT", ["torrents", _, "files" | "priority"]) => true,
        // Removing a torrent from the list is fine, deleting its files is not.
        ("DELETE", ["torrents", id]) => *id != "settings" && !has("files", "1"),
        ("POST", ["pair", "logout"]) => true,
        // The app's sync round with the PC (`sync.rs`): the lists a device may change anyway, plus the
        // marketplace links and installed-extension list; each side fetches extension files itself.
        ("POST", ["sync"]) => true,
        ("PUT" | "DELETE", ["now-playing"]) => true,
        // Own lists, a free film of the broadcasters and a CSV of seen titles: the same kind of data as the
        // watchlist. A whole backup (`/api/import`) replaces everything and stays with the PC.
        ("POST", ["lists"]) | ("PUT" | "DELETE", ["lists", _]) | ("PUT" | "DELETE", ["lists", _, "items", _, _]) => true,
        ("POST", ["free", "open"]) | ("POST", ["import", "csv"]) => true,
        _ => false,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Group {
    Scan,
    TorrentSearch,
    TorrentStart,
    Ffmpeg,
    Prefetch,
    AutoDl,
    Setup,
    Pair,
    Sync,
}

impl Group {
    /// (burst, refill per minute)
    fn limits(self) -> (f64, f64) {
        match self {
            Self::Scan => (15.0, 30.0),
            Self::TorrentSearch => (60.0, 120.0),
            Self::TorrentStart => (15.0, 30.0),
            Self::Ffmpeg => (60.0, 180.0),
            Self::Prefetch => (40.0, 120.0),
            Self::AutoDl => (5.0, 10.0),
            Self::Setup => (10.0, 20.0),
            Self::Pair => (20.0, 30.0),
            // A first sync of a long history takes a few rounds of 2000 rows in a row.
            Self::Sync => (60.0, 120.0),
        }
    }

    /// The expensive endpoints: they start browser windows, ffmpeg, searches on 27 sites or outside calls.
    fn of(method: &Method, path: &str) -> Option<Self> {
        let seg = segments(path);
        Some(match (method.as_str(), &seg[1..]) {
            ("POST", ["scan", _, _]) | ("POST", ["free", "open"]) => Self::Scan,
            ("GET", ["torrents", "search"]) | ("GET", ["torrents", "movie" | "tv", _]) => Self::TorrentSearch,
            ("POST", ["torrents", "start"]) => Self::TorrentStart,
            ("GET", ["torrents", _, "play" | "playinfo" | "seek" | "subtitle"]) => Self::Ffmpeg,
            ("POST", ["stream", _, "prefetch"]) => Self::Prefetch,
            ("POST", ["autodl", "run"]) | ("POST", ["autodl", "preview", _, _]) => Self::AutoDl,
            ("PUT", ["setup", "tmdb"]) | ("PUT", ["setup", "vpn"]) | ("POST", ["setup", "reset"]) | ("POST", ["export" | "import"]) | ("POST", ["import", "csv"]) => Self::Setup,
            ("POST", ["pair"]) => Self::Pair,
            ("POST", ["sync"]) => Self::Sync,
            _ => return None,
        })
    }
}

// ---------- middleware ----------

fn refuse(status: StatusCode, code: &'static str, message: &str) -> Response {
    (status, Json(json!({ "error": message, "code": code }))).into_response()
}

fn cookie<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v)
}

fn text(headers: &HeaderMap, name: impl header::AsHeaderName) -> Option<&str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

/// The value of `Authorization: Bearer <key>`.
fn bearer(headers: &HeaderMap) -> Option<&str> {
    let (scheme, value) = text(headers, header::AUTHORIZATION)?.split_once(' ')?;
    scheme.eq_ignore_ascii_case("bearer").then(|| value.trim()).filter(|v| !v.is_empty())
}

/// The only requests a `Bearer` key opens: the app's sync with the PC and its "playing now" report.
/// Everywhere else it counts for nothing.
fn bearer_path(method: &Method, path: &str) -> bool {
    matches!(
        (method.as_str(), path),
        ("POST", "/api/sync") | ("GET", "/api/sync/ping" | "/api/sync/wait" | "/api/sync/tmdb") | ("PUT" | "DELETE", "/api/now-playing")
    )
}

const CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://image.tmdb.org; \
    media-src 'self' blob:; connect-src 'self'; worker-src 'self' blob:; font-src 'self' data:; frame-src https://www.youtube-nocookie.com; \
    manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

/// Headers every answer gets: no sniffing, no framing, no reading from another origin.
fn harden(mut resp: Response, api: bool, path: &str) -> Response {
    let h = resp.headers_mut();
    let mut set = |name: header::HeaderName, value: &'static str| {
        h.insert(name, HeaderValue::from_static(value));
    };
    set(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    set(header::X_FRAME_OPTIONS, "DENY");
    set(header::REFERRER_POLICY, "strict-origin-when-cross-origin");
    set(header::HeaderName::from_static("cross-origin-resource-policy"), "same-origin");
    set(header::HeaderName::from_static("cross-origin-opener-policy"), "same-origin");
    set(header::CONTENT_SECURITY_POLICY, CSP);
    let json = h.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).is_some_and(|c| c.starts_with("application/json"));
    // API data never goes into a browser cache; the service worker and the page itself are always asked for again.
    let fresh = (api && json) || matches!(path, "/sw.js" | "/manifest.webmanifest") || !(api || path.starts_with("/assets/") || path.contains('.'));
    if fresh && !h.contains_key(header::CACHE_CONTROL) {
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static(if api { "no-store" } else { "no-cache" }));
    }
    resp
}

fn identify(st: &AppState, via: Via, peer: IpAddr, req: &Request) -> Option<Access> {
    let g = &st.guard;
    let headers = req.headers();
    let path = req.uri().path();
    if via == Via::Loopback {
        let from_page = headers.contains_key(header::ORIGIN) || headers.contains_key("sec-fetch-site") || headers.contains_key(header::COOKIE);
        if path == "/api/torrents/announce" && !from_page {
            return Some(Access::Internal);
        }
        if matches!(segments(path)[..], ["api", "torrents", _, "file", _]) {
            let key = url::form_urlencoded::parse(req.uri().query().unwrap_or_default().as_bytes()).find(|(k, _)| k == "ik").map(|(_, v)| v.into_owned());
            if key.is_some_and(|k| same(&k, &g.internal)) {
                return Some(Access::Internal);
            }
        }
        if cookie(headers, &g.session_cookie()).is_some_and(|c| g.is_session(c)) {
            return Some(Access::Pc);
        }
    }
    cookie(headers, &g.device_cookie())
        .and_then(|c| g.device_of(&st.db, c, peer))
        // The app's key is the same `<id>.<token>` a browser keeps in its cookie, but only for the sync paths.
        .or_else(|| bearer(headers).filter(|_| bearer_path(req.method(), path)).and_then(|t| g.device_of(&st.db, t, peer)))
        .map(Access::Device)
}

/// Runs in front of every route, the web UI's files included.
pub async fn middleware(State(st): State<Arc<AppState>>, mut req: Request, next: Next) -> Response {
    let g = &st.guard;
    let path = req.uri().path().to_owned();
    let api = path == "/api" || path.starts_with("/api/");
    let done = |resp: Response| harden(resp, api, &path);
    let (Some(via), Some(peer)) = (req.extensions().get::<Via>().copied(), req.extensions().get::<ConnectInfo<SocketAddr>>().map(|c| c.0.ip())) else {
        return done(refuse(StatusCode::INTERNAL_SERVER_ERROR, "no_listener", "the request has no listener information"));
    };
    if !path_ok(&path) {
        return done(refuse(StatusCode::BAD_REQUEST, "bad_path", "this path is not allowed"));
    }

    // DNS rebinding: a foreign page whose name points at this PC still sends its own name as Host.
    let host = text(req.headers(), header::HOST).unwrap_or_default().to_owned();
    let authority_ok = req.uri().authority().is_none_or(|a| g.host_ok(via, a.as_str()));
    // The torrent engine asks the tracker shim under a name that exists nowhere (`.invalid` never resolves, so
    // no web page can have it); Flimmer's own SOCKS server routes that name to this listener.
    let shim = via == Via::Loopback && path == "/api/torrents/announce" && host.split(':').next() == Some(crate::vpn::SHIM_HOST);
    if !(shim || g.host_ok(via, &host)) || !authority_ok {
        return done(refuse(StatusCode::FORBIDDEN, "forbidden_host", "this host name is not Flimmer's address"));
    }
    if via == Via::Lan && !g.lan_peer_ok(peer) {
        return done(refuse(StatusCode::FORBIDDEN, "forbidden_peer", "only devices in the home network may connect"));
    }
    if !api {
        return done(next.run(req).await);
    }

    // CSRF: a browser says where a request comes from. Only Flimmer's own page (or no page at all) may call the API.
    if text(req.headers(), "sec-fetch-site").is_some_and(|site| !matches!(site, "same-origin" | "none")) {
        return done(refuse(StatusCode::FORBIDDEN, "cross_site", "requests from other pages are not allowed"));
    }
    if let Some(origin) = text(req.headers(), header::ORIGIN) {
        let own = origin.eq_ignore_ascii_case(&format!("http://{host}"));
        if !own {
            return done(refuse(StatusCode::FORBIDDEN, "cross_origin", "requests from other pages are not allowed"));
        }
    }

    let method = req.method().clone();
    let access = identify(&st, via, peer, &req);
    let open = matches!((method.as_str(), path.as_str()), ("GET", "/api/session") | ("POST", "/api/pair") | ("GET", "/api/auth/enter"));
    match &access {
        None if !open => {
            return done(refuse(StatusCode::UNAUTHORIZED, "pairing_required", "this device is not paired with Flimmer"));
        }
        Some(Access::Device(_)) if !open && !device_allowed(&method, &path, req.uri().query().unwrap_or_default()) => {
            return done(refuse(StatusCode::FORBIDDEN, "pc_only", "this can only be done in Flimmer on the PC"));
        }
        _ => {}
    }
    if let Some(group) = Group::of(&method, &path) {
        let who = match &access {
            Some(Access::Internal) => None,
            Some(Access::Pc) => Some("pc".to_owned()),
            Some(Access::Device(id)) => Some(id.clone()),
            None => Some(peer.to_string()),
        };
        if who.is_some_and(|w| !g.allow(group, &w)) {
            let mut resp = refuse(StatusCode::TOO_MANY_REQUESTS, "rate_limited", "too many requests, wait a moment");
            resp.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from_static("10"));
            return done(resp);
        }
    }
    req.extensions_mut().insert(Who { access, via, peer });
    done(next.run(req).await)
}

// ---------- endpoints ----------

type St = State<Arc<AppState>>;

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/auth/enter", get(enter))
        .route("/api/session", get(session))
        .route("/api/pair", post(pair))
        .route("/api/pair/logout", post(logout))
        .route("/api/sync/tmdb", get(tmdb_share))
        .route("/api/lan", get(lan_get).put(lan_put))
        .route("/api/lan/pairing", post(pairing_start).delete(pairing_stop))
        .route("/api/lan/devices/{id}", delete(device_delete))
        .with_state(state)
}

pub(crate) fn pc_only(who: &Who) -> ApiResult<()> {
    match who.access {
        Some(Access::Pc) => Ok(()),
        _ => Err(ApiError::coded(StatusCode::FORBIDDEN, "pc_only", "this can only be done in Flimmer on the PC")),
    }
}

/// `GET /api/auth/enter?t=<ticket>`: how the desktop window gets its session. The ticket works once.
async fn enter(State(st): St, Extension(who): Extension<Who>, Query(q): Query<HashMap<String, String>>) -> Response {
    let g = &st.guard;
    let ok = who.via == Via::Loopback && q.get("t").is_some_and(|t| g.redeem(t));
    if !ok {
        return refuse(StatusCode::FORBIDDEN, "bad_ticket", "this start link is used up; open Flimmer again");
    }
    let value = format!("{}={}; HttpOnly; SameSite=Strict; Path=/", g.session_cookie(), g.start_session(&st.db));
    let mut resp = Redirect::to("/").into_response();
    if let Ok(v) = HeaderValue::from_str(&value) {
        resp.headers_mut().insert(header::SET_COOKIE, v);
    }
    resp
}

/// `GET /api/session`: who the caller is. The UI shows the pairing page for `"none"`.
async fn session(State(st): St, Extension(who): Extension<Who>, Query(q): Query<HashMap<String, String>>, headers: HeaderMap) -> Json<Value> {
    let (role, device) = match &who.access {
        Some(Access::Pc) | Some(Access::Internal) => ("pc", None),
        Some(Access::Device(id)) => ("device", lock(&st.guard.devices).iter().find(|d| d.id == *id).map(|d| d.name.clone())),
        None => ("none", None),
    };
    let proof = q.get("device").zip(q.get("nonce")).filter(|(_, n)| n.len() == 32).and_then(|(tag, nonce)| {
        // The middleware let only this PC's own address through as `Host`.
        let host = text(&headers, header::HOST)?;
        let devices = lock(&st.guard.devices);
        devices.iter().find(|d| same(&keyed(&d.hash, "device"), tag)).map(|d| hub_proof(&d.hash, nonce, host))
    });
    let mut out = json!({
        "role": role,
        "via": if who.via == Via::Lan { "lan" } else { "local" },
        "device": device,
        "hub_id": st.db.install_id().ok(),
        "now": crate::db::now_ms(),
    });
    if let Some(proof) = proof {
        out["proof"] = json!(proof);
    }
    Json(out)
}

#[derive(Deserialize)]
struct PairBody {
    #[serde(default)]
    pin: Option<String>,
    #[serde(default)]
    token: Option<String>,
    /// `"app"`: the Flimmer app pairs for sync and gets its key in the answer.
    #[serde(default)]
    client: Option<String>,
    #[serde(default)]
    name: Option<String>,
    /// The pairing device's install id: the PC's own one is refused before the PIN is looked at, so it stays valid.
    #[serde(default)]
    install_id: Option<String>,
}

/// `POST /api/pair {pin}` or `{token}`: trades the PIN from the PC's settings (or the QR code's token) for a device cookie.
/// With `client: "app"` the answer also carries that value as `token`, for `Authorization: Bearer` on `/api/sync`.
async fn pair(State(st): St, Extension(who): Extension<Who>, headers: HeaderMap, Json(body): Json<PairBody>) -> Response {
    let g = &st.guard;
    let own = body.install_id.as_deref().map(str::trim).filter(|s| !s.is_empty());
    if own.is_some_and(|id| st.db.install_id().is_ok_and(|hub| hub == id)) {
        return refuse(StatusCode::CONFLICT, "self_pair", "that is this PC itself; pair from the other device");
    }
    let agent = text(&headers, header::USER_AGENT).unwrap_or_default();
    let app = body.client.as_deref() == Some("app");
    // The app pairs from its own server, never from a page. A browser always sends `Origin` and `Sec-Fetch-Site` with a
    // JSON POST, so a page that knows the PIN cannot pose as the app and take the key (and with it the TMDB token).
    // Refused before the PIN is looked at, so the PIN stays valid.
    if app && (headers.contains_key(header::ORIGIN) || headers.contains_key("sec-fetch-site")) {
        return refuse(StatusCode::FORBIDDEN, "app_only", "only the Flimmer app pairs as an app");
    }
    let name = match app {
        true => body.name.as_deref().and_then(clean_name).unwrap_or_else(|| "Flimmer-App".to_owned()),
        false => device_name(agent),
    };
    match g.pair_as(&st.db, who.peer, body.pin.as_deref(), body.token.as_deref(), name, app) {
        Ok(value) => {
            let cookie = format!("{}={value}; HttpOnly; SameSite=Strict; Path=/; Max-Age={DEVICE_COOKIE_AGE}", g.device_cookie());
            let answer = if app { json!({ "ok": true, "token": value }) } else { json!({ "ok": true }) };
            let mut resp = Json(answer).into_response();
            if let Ok(v) = HeaderValue::from_str(&cookie) {
                resp.headers_mut().insert(header::SET_COOKIE, v);
            }
            resp
        }
        Err(PairError::Closed) => refuse(StatusCode::CONFLICT, "closed", "no pairing is open; start one in Flimmer on the PC"),
        Err(PairError::Wrong) => refuse(StatusCode::FORBIDDEN, "wrong_pin", "this PIN is not right"),
        Err(PairError::Full) => refuse(StatusCode::CONFLICT, "full", "too many devices are paired; remove one on the PC"),
        Err(PairError::Locked(wait)) => {
            let mut resp = (StatusCode::TOO_MANY_REQUESTS, Json(json!({ "error": "too many wrong tries", "code": "locked", "retry_after": wait }))).into_response();
            if let Ok(v) = HeaderValue::from_str(&wait.to_string()) {
                resp.headers_mut().insert(header::RETRY_AFTER, v);
            }
            resp
        }
    }
}

/// `GET /api/sync/tmdb` (a paired Flimmer app with its `Bearer` key only): the PC's TMDB token, so the device works
/// without a TMDB account of its own, also while the PC is off. Browsers with a device cookie, the PC and nobody get nothing.
/// The key itself must prove the device (checked like any device key): a cookie with any other `Bearer` value is not enough.
async fn tmdb_share(State(st): St, Extension(who): Extension<Who>, headers: HeaderMap) -> Response {
    let g = &st.guard;
    let app = match &who.access {
        Some(Access::Device(id)) => {
            bearer(&headers).and_then(|key| g.device_of(&st.db, key, who.peer)).is_some_and(|by_key| by_key == *id)
                && lock(&g.devices).iter().any(|d| d.id == *id && d.app)
        }
        _ => false,
    };
    if !app {
        return refuse(StatusCode::FORBIDDEN, "device_only", "only a paired Flimmer app can take the TMDB token");
    }
    match crate::setup::stored_token(&st.db) {
        Some(token) => {
            let mut resp = Json(json!({ "token": token })).into_response();
            resp.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            resp
        }
        None => refuse(StatusCode::NOT_FOUND, "no_token", "Flimmer on the PC has no TMDB token yet"),
    }
}

/// `POST /api/pair/logout`: the device removes itself.
async fn logout(State(st): St, Extension(who): Extension<Who>) -> Response {
    let g = &st.guard;
    if let Some(Access::Device(id)) = &who.access {
        g.revoke(&st.db, id);
    }
    let gone = format!("{}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0", g.device_cookie());
    let mut resp = StatusCode::NO_CONTENT.into_response();
    if let Ok(v) = HeaderValue::from_str(&gone) {
        resp.headers_mut().insert(header::SET_COOKIE, v);
    }
    resp
}

/// `GET /api/lan` (PC only): the phone mode's state, the open pairing and the paired devices.
async fn lan_get(State(st): St, Extension(who): Extension<Who>) -> ApiResult<Json<Value>> {
    pc_only(&who)?;
    Ok(Json(st.guard.status()))
}

#[derive(Deserialize)]
struct LanBody {
    enabled: bool,
    #[serde(default)]
    ip: Option<Ipv4Addr>,
}

/// `PUT /api/lan {enabled, ip?}` (PC only). `ip` must be one of the PC's private addresses; without it the main one is used.
async fn lan_put(State(st): St, Extension(who): Extension<Who>, Json(body): Json<LanBody>) -> ApiResult<StatusCode> {
    pc_only(&who)?;
    if body.ip.is_some_and(|ip| !candidates().iter().any(|c| c.ip == ip)) {
        return Err(ApiError::bad_request("'ip' must be one of this PC's private network addresses"));
    }
    let g = &st.guard;
    let cfg = LanConfig { enabled: body.enabled, ip: body.ip };
    let data = serde_json::to_string(&cfg).map_err(|_| ApiError::internal("could not encode settings"))?;
    st.db.blob_put(Table::Settings, LAN_KEY, &data)?;
    *lock(&g.config) = cfg;
    if !body.enabled {
        g.pairing_stop();
    }
    g.changed.notify_one();
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /api/lan/pairing` (PC only): opens a pairing for 10 minutes with a new PIN and QR code.
async fn pairing_start(State(st): St, Extension(who): Extension<Who>) -> ApiResult<Json<Value>> {
    pc_only(&who)?;
    if !lock(&st.guard.config).enabled {
        return Err(ApiError::bad_request("turn the phone mode on first"));
    }
    st.guard.pairing_start();
    Ok(Json(st.guard.status()))
}

/// `DELETE /api/lan/pairing` (PC only): closes the pairing; PIN and QR code stop working.
async fn pairing_stop(State(st): St, Extension(who): Extension<Who>) -> ApiResult<StatusCode> {
    pc_only(&who)?;
    st.guard.pairing_stop();
    Ok(StatusCode::NO_CONTENT)
}

/// `DELETE /api/lan/devices/:id` (PC only): the device's token stops working at once.
async fn device_delete(State(st): St, Extension(who): Extension<Who>, Path(id): Path<String>) -> ApiResult<StatusCode> {
    pc_only(&who)?;
    if st.guard.revoke(&st.db, &id) { Ok(StatusCode::NO_CONTENT) } else { Err(ApiError::not_found("unknown device")) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn guard() -> (Guard, Db) {
        let path = std::env::temp_dir().join(format!("flimmer-guard-{}-{}.db", std::process::id(), secret(4)));
        let db = Db::open(&path).unwrap();
        (Guard::new(&db, 43300, false), db)
    }

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn only_public_addresses_are_fetched() {
        for bad in [
            "http://127.0.0.1/", "http://127.1/", "http://2130706433/", "http://0x7f000001/", "http://0177.0.0.1/", "http://localhost/",
            "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:169.254.169.254]/", "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.5/", "http://172.16.3.4/", "http://192.168.1.1/", "http://100.64.0.1/", "http://0.0.0.0/", "http://[fc00::1]/",
            "http://[fe80::1]/", "http://[64:ff9b::7f00:1]/", "http://[2002:7f00:1::]/", "http://printer.local/", "http://x.localhost/",
            "file:///C:/Windows/win.ini", "ftp://example.com/", "gopher://127.0.0.1:6379/_INFO", "http://user:pw@example.com/",
        ] {
            let url = Url::parse(bad).unwrap();
            assert!(!outbound_url_ok(&url), "{bad} must be blocked");
        }
        for good in ["https://cdn.example.com/a.m3u8", "http://93.184.216.34/x.ts", "https://[2606:2800:220:1::1]/"] {
            assert!(outbound_url_ok(&Url::parse(good).unwrap()), "{good} must pass");
        }
        assert!(!public_ip(ip("198.18.0.1")) && !public_ip(ip("240.0.0.1")) && public_ip(ip("8.8.8.8")));
        // Tracker addresses: same rule for the host, whatever the scheme.
        assert!(!public_host(&Url::parse("udp://192.168.1.1:6969/announce").unwrap()));
        assert!(!public_host(&Url::parse("udp://localhost:6969/announce").unwrap()));
        assert!(public_host(&Url::parse("udp://tracker.opentrackr.org:1337/announce").unwrap()));
    }

    #[test]
    fn stream_urls_are_signed_per_stream() {
        let sig = sign_stream("ab12", "https://cdn.example/seg.ts");
        assert!(stream_signed("ab12", "https://cdn.example/seg.ts", &sig));
        assert!(!stream_signed("ab13", "https://cdn.example/seg.ts", &sig));
        assert!(!stream_signed("ab12", "https://cdn.example/seg.ts?x", &sig));
        assert!(!stream_signed("ab12", "http://127.0.0.1/", ""));
    }

    #[test]
    fn devices_play_playlists_and_files() {
        for path in ["/api/stream/ab12/master.m3u8", "/api/stream/ab12/file"] {
            assert!(device_allowed(&Method::GET, path, ""), "{path}");
        }
        assert!(!device_allowed(&Method::POST, "/api/stream/ab12/file", ""));
    }

    #[test]
    fn hosts_are_an_allow_list() {
        let (g, _db) = guard();
        assert!(g.host_ok(Via::Loopback, "127.0.0.1:43300") && g.host_ok(Via::Loopback, "LOCALHOST:43300"));
        for bad in ["evil.example:43300", "127.0.0.1", "127.0.0.1:80", "127.0.0.1:43300.evil.example", "localhost:5173", ""] {
            assert!(!g.host_ok(Via::Loopback, bad), "{bad}");
        }
        // The LAN listener only knows the address it is bound to.
        assert!(!g.host_ok(Via::Lan, "192.168.1.20:43300"));
        g.set_bound(Some(Ipv4Addr::new(192, 168, 1, 20)), None);
        assert!(g.host_ok(Via::Lan, "192.168.1.20:43300"));
        assert!(!g.host_ok(Via::Lan, "127.0.0.1:43300") && !g.host_ok(Via::Lan, "rebind.example:43300"));
        assert!(!g.host_ok(Via::Loopback, "192.168.1.20:43300"));
    }

    #[test]
    fn traversal_paths_are_refused() {
        for bad in [
            "/../x", "/a/../../Windows/win.ini", "/..%2f..%2fWindows/win.ini", "/%2e%2e/%2e%2e/Windows/win.ini", "/..%5c..%5cWindows%5cwin.ini",
            "/a\\..\\b", "/%252e%252e/x", "/C:/Windows/win.ini", "/api/torrents/x/file/..%2f..%2fwin.ini", "/x%00.js", "/%zz", "/./x",
        ] {
            assert!(!path_ok(bad), "{bad}");
        }
        for good in ["/", "/assets/index-abc.js", "/titel/tv/123", "/api/autodl/history/tv:1:2:3", "/api/stream/ab/r", "/brand/app-icon.svg"] {
            assert!(path_ok(good), "{good}");
        }
    }

    #[test]
    fn a_ticket_works_once() {
        let (g, _db) = guard();
        let t = g.ticket(Duration::from_secs(60));
        assert!(!g.redeem("nope"));
        assert!(g.redeem(&t));
        assert!(!g.redeem(&t));
        let old = g.ticket(Duration::ZERO);
        assert!(!g.redeem(&old));
    }

    #[test]
    fn pc_session_survives_a_restart_and_only_its_hash_is_stored() {
        let (g, db) = guard();
        let token = g.start_session(&db);
        assert!(g.is_session(&token));
        assert!(!g.is_session("nope") && !g.is_session(""));
        let stored = db.blob_get(Table::Settings, SESSIONS_KEY).unwrap().unwrap();
        assert!(!stored.contains(&token) && stored.contains(&sha(&token)));
        // A new process on the same data: the browser's cookie still works.
        let restarted = Guard::new(&db, 43300, false);
        assert!(restarted.is_session(&token));
        // Every start link makes a session; past the cap the oldest stops working.
        for _ in 0..MAX_SESSIONS {
            restarted.start_session(&db);
        }
        assert!(!restarted.is_session(&token));
        assert_eq!(Guard::new(&db, 43300, false).sessions.lock().unwrap().len(), MAX_SESSIONS);
    }

    #[test]
    fn pairing_pin_token_and_lockout() {
        let (g, db) = guard();
        let phone = ip("192.168.1.50");
        assert_eq!(g.pair(&db, phone, Some("000000"), None, "x"), Err(PairError::Closed));
        g.pairing_start();
        let (pin, token) = lock(&g.pairing).as_ref().map(|p| (p.pin.clone(), p.token.clone())).unwrap();
        assert_eq!(pin.len(), 6);
        let wrong = if pin == "123456" { "654321" } else { "123456" };
        // Four wrong tries are answered "wrong", the fifth locks the address, and then even the right PIN waits.
        for _ in 0..4 {
            assert_eq!(g.pair(&db, phone, Some(wrong), None, "x"), Err(PairError::Wrong));
        }
        assert!(matches!(g.pair(&db, phone, Some(wrong), None, "x"), Err(PairError::Locked(_))));
        assert!(matches!(g.pair(&db, phone, Some(&pin), None, "x"), Err(PairError::Locked(_))));
        // Another device pairs with the QR token; the cookie value names a device whose token is stored hashed.
        let tablet = ip("192.168.1.51");
        let value = g.pair(&db, tablet, None, Some(&token), "Mozilla/5.0 (Linux; Android 14) Chrome/130.0 Mobile Safari/537.36").unwrap();
        let id = g.device_of(&db, &value, tablet).unwrap();
        let stored = lock(&g.devices)[0].clone();
        assert_eq!((stored.id.as_str(), stored.name.as_str()), (id.as_str(), "Android, Chrome"));
        assert!(!value.contains(&stored.hash));
        // PIN and token are used up.
        assert_eq!(g.pair(&db, tablet, None, Some(&token), "x"), Err(PairError::Closed));
        // A forged or revoked token is nobody.
        assert!(g.device_of(&db, &format!("{id}.{}", "0".repeat(64)), tablet).is_none());
        assert!(g.revoke(&db, &id));
        assert!(g.device_of(&db, &value, tablet).is_none());
        // Devices survive a restart (and a revoked one stays gone).
        assert!(Guard::new(&db, 43300, false).devices.lock().unwrap().is_empty());
    }

    /// The phone syncs while the tablet pairs: the stored list must still hold the tablet afterwards, or the
    /// PC forgets it on its next start and the tablet's key stops working ("connect again").
    #[test]
    fn a_sync_during_pairing_keeps_the_new_device_stored() {
        let (g, db) = guard();
        g.pairing_start();
        let pin = g.pairing_pin().unwrap();
        let phone = g.pair(&db, ip("192.168.1.50"), Some(&pin), None, "x").unwrap();
        let phone_id = phone.split_once('.').unwrap().0.to_owned();
        for round in 0..8u8 {
            g.pairing_start();
            let pin = g.pairing_pin().unwrap();
            let tablet = ip(&format!("192.168.1.{}", 60 + round));
            std::thread::scope(|s| {
                // The database is busy (a sync round of another device writes): both writers queue up behind it.
                let busy = db.lock();
                let sync = s.spawn(|| g.note_sync(&db, &phone_id, None, "phone-install"));
                // A busy PC may start the thread late.
                let end = Instant::now() + Duration::from_secs(3);
                while g.devices.try_lock().is_ok() && Instant::now() < end {
                    std::thread::sleep(Duration::from_millis(5));
                }
                std::thread::sleep(Duration::from_millis(20));
                // The list stays locked until its copy is stored; else a pairing in between is stored first and
                // then overwritten by the older copy (which order the waiters get the database in is up to the OS).
                assert!(g.devices.try_lock().is_err(), "round {round}: the device list is free while its copy waits to be stored");
                let pair = s.spawn(|| g.pair(&db, tablet, Some(&pin), None, "x").unwrap());
                std::thread::sleep(Duration::from_millis(40));
                drop(busy);
                sync.join().unwrap();
                pair.join().unwrap();
            });
            let stored = Guard::new(&db, 43300, false).devices.lock().unwrap().len();
            assert_eq!(stored, lock(&g.devices).len(), "round {round}: the stored device list lost a device");
        }
    }

    #[test]
    fn a_pin_dies_after_too_many_guesses_from_many_addresses() {
        let (g, db) = guard();
        g.pairing_start();
        let pin = lock(&g.pairing).as_ref().unwrap().pin.clone();
        let wrong = if pin == "111111" { "222222" } else { "111111" };
        for n in 0..FAILS_PER_PIN {
            let from = IpAddr::V4(Ipv4Addr::new(10, 0, 0, n as u8 + 1));
            assert_eq!(g.pair(&db, from, Some(wrong), None, "x"), Err(PairError::Wrong));
        }
        assert_eq!(g.pair(&db, ip("10.0.1.1"), Some(&pin), None, "x"), Err(PairError::Closed));
    }

    #[test]
    fn what_a_paired_device_may_do() {
        let ok = |m: &str, p: &str, q: &str| device_allowed(&m.parse().unwrap(), p, q);
        assert!(ok("GET", "/api/home", "") && ok("GET", "/api/torrents", "") && ok("GET", "/api/torrents/abc/play", "file=0"));
        assert!(ok("POST", "/api/scan/movie/45745", "") && ok("POST", "/api/torrents/start", "") && ok("PUT", "/api/progress/movie/1", ""));
        assert!(ok("POST", "/api/vpn/kill", "") && ok("DELETE", "/api/torrents/abc", "") && ok("PUT", "/api/watchlist/tv/1", ""));
        assert!(ok("GET", "/api/lists", "") && ok("GET", "/api/lists/1", "") && ok("POST", "/api/lists", ""));
        assert!(ok("PUT", "/api/lists/1", "") && ok("DELETE", "/api/lists/1", ""));
        assert!(ok("PUT", "/api/lists/1/items/movie/2", "") && ok("DELETE", "/api/lists/1/items/movie/2", ""));
        assert!(ok("POST", "/api/free/open", "") && ok("POST", "/api/import/csv", ""));
        for (m, p, q) in [
            ("PUT", "/api/setup/tmdb", ""), ("PUT", "/api/setup/vpn", ""), ("DELETE", "/api/setup/vpn", ""), ("POST", "/api/setup/reset", ""),
            ("POST", "/api/setup/open", ""), ("PUT", "/api/torrents/settings", ""), ("POST", "/api/vpn/release", ""), ("POST", "/api/torrents/abc/open", ""),
            ("DELETE", "/api/torrents/abc", "files=1"), ("POST", "/api/export", ""), ("POST", "/api/import", ""), ("DELETE", "/api/maintenance/cache", ""),
            ("POST", "/api/import/other", ""), ("POST", "/api/lists/1", ""), ("PUT", "/api/lists", ""), ("POST", "/api/free", ""), ("PUT", "/api/free/open", ""),
            ("GET", "/api/maintenance", ""), ("GET", "/api/lan", ""), ("PUT", "/api/lan", ""), ("POST", "/api/lan/pairing", ""),
            ("DELETE", "/api/lan/devices/abc", ""), ("PUT", "/api/autodl/rules/tv/1", ""), ("POST", "/api/autodl/run", ""), ("GET", "/api/torrents/announce", ""),
            // Extension installs and the builder run code and change what the PC loads.
            ("POST", "/api/extensions/x/install", ""), ("POST", "/api/extensions/playground/validate", ""),
            ("POST", "/api/extensions/playground/run", ""), ("POST", "/api/extensions/playground/install", ""),
            ("POST", "/api/extensions/playground/export", ""),
        ] {
            assert!(!ok(m, p, q), "{m} {p}?{q} must stay with the PC");
        }
    }

    #[test]
    fn expensive_endpoints_run_dry() {
        let (g, _db) = guard();
        assert_eq!(Group::of(&Method::POST, "/api/scan/movie/1"), Some(Group::Scan));
        assert_eq!(Group::of(&Method::GET, "/api/torrents/tv/1"), Some(Group::TorrentSearch));
        assert_eq!(Group::of(&Method::GET, "/api/torrents/abc/play"), Some(Group::Ffmpeg));
        assert_eq!(Group::of(&Method::GET, "/api/home"), None);
        let burst = Group::AutoDl.limits().0 as usize;
        assert!((0..burst).all(|_| g.allow(Group::AutoDl, "pc")));
        assert!(!g.allow(Group::AutoDl, "pc"));
        assert!(g.allow(Group::AutoDl, "phone"), "each caller has its own bucket");
    }

    #[test]
    fn a_bearer_key_only_opens_the_sync_paths() {
        let mut h = HeaderMap::new();
        h.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer abc.def"));
        assert_eq!(bearer(&h), Some("abc.def"));
        h.insert(header::AUTHORIZATION, HeaderValue::from_static("Basic abc.def"));
        assert_eq!(bearer(&h), None);
        assert!(bearer_path(&Method::POST, "/api/sync") && bearer_path(&Method::GET, "/api/sync/ping"));
        assert!(bearer_path(&Method::GET, "/api/sync/wait") && bearer_path(&Method::PUT, "/api/now-playing"));
        assert!(!bearer_path(&Method::GET, "/api/now-playing") && !bearer_path(&Method::GET, "/api/events"));
        for (m, p) in [(Method::GET, "/api/sync"), (Method::GET, "/api/home"), (Method::PUT, "/api/watchlist/tv/1"), (Method::POST, "/api/sync/now")] {
            assert!(!bearer_path(&m, p), "{m} {p}");
        }
        assert_eq!(clean_name("  Pixel\n 8  ").as_deref(), Some("Pixel 8"));
        assert_eq!(clean_name(" \t "), None);
    }

    /// A real hub on loopback: pairing as the app, then sync rounds over HTTP with the key it got.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_app_pairs_and_syncs_over_http() {
        use crate::{db::Cards, model::{Item, MediaType}, sync::Changes};
        let item = |id: u64| Item { id, kind: MediaType::Movie, title: format!("Film {id}"), year: None, poster: None, backdrop: None, rating: None, overview: String::new() };

        let root = std::env::temp_dir().join(format!("flimmer-hubtest-{}-{}", std::process::id(), secret(4)));
        std::fs::create_dir_all(&root).unwrap();
        let port = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap().local_addr().unwrap().port();
        let server = crate::bind(crate::Options { root: root.clone(), home: root.clone(), port, sniffer: None, dev: false }).await.unwrap();
        let st = server.state.clone();
        let entry = server.entry_url(Duration::from_secs(60));
        tokio::spawn(server.serve(std::future::pending()));
        let base = format!("http://127.0.0.1:{port}");
        let http = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap();
        let open_pairing = || {
            st.guard.pairing_start();
            lock(&st.guard.pairing).as_ref().unwrap().pin.clone()
        };

        // The hub has something the app does not.
        st.db.card_put(Cards::Watchlist, &item(1)).unwrap();
        let phone = Db::open(std::path::Path::new(":memory:")).unwrap();
        phone.card_put(Cards::Likes, &item(2)).unwrap();
        let body = |since: i64| json!({ "install_id": phone.install_id().unwrap(), "name": "Pixel 8", "since": since, "changes": phone.changes_since(0, 2000).unwrap() });
        let sync = |key: Option<String>, payload: Value| {
            let mut req = http.post(format!("{base}/api/sync")).json(&payload);
            if let Some(k) = key {
                req = req.bearer_auth(k);
            }
            req.send()
        };

        // Not paired: nobody.
        assert_eq!(sync(None, body(0)).await.unwrap().status(), 401);
        assert_eq!(http.get(format!("{base}/api/sync/ping")).send().await.unwrap().status(), 401);

        // The app pairs with the PIN and gets its key in the answer.
        let pin = open_pairing();
        let a = http.post(format!("{base}/api/pair")).json(&json!({ "pin": pin, "client": "app", "name": "Pixel 8" })).send().await.unwrap();
        assert_eq!(a.status(), 200);
        let key = a.json::<Value>().await.unwrap()["token"].as_str().unwrap().to_owned();
        let (id, _) = key.split_once('.').unwrap();
        assert!(lock(&st.guard.devices).iter().any(|d| d.id == id && d.app && d.name == "Pixel 8" && d.last_sync == 0));

        // A wrong key is nobody; the right key opens nothing but the sync paths.
        assert_eq!(sync(Some(format!("{id}.{}", "0".repeat(64))), body(0)).await.unwrap().status(), 401);
        assert_eq!(http.get(format!("{base}/api/home")).bearer_auth(&key).send().await.unwrap().status(), 401);
        assert_eq!(http.put(format!("{base}/api/watchlist/movie/3")).bearer_auth(&key).json(&json!({})).send().await.unwrap().status(), 401);
        let ping = http.get(format!("{base}/api/sync/ping")).bearer_auth(&key).send().await.unwrap();
        assert_eq!(ping.status(), 200);
        let ping: Value = ping.json().await.unwrap();
        assert_eq!((ping["ok"].as_bool(), ping["device"].as_str()), (Some(true), Some("Pixel 8")));

        // A sync round: the app's like reaches the hub, the hub's watchlist comes back.
        let a = sync(Some(key.clone()), body(0)).await.unwrap();
        assert_eq!(a.status(), 200);
        let a: Value = a.json().await.unwrap();
        assert_eq!(a["hub"].as_str(), Some(st.db.install_id().unwrap().as_str()));
        let back: Changes = serde_json::from_value(a["changes"].clone()).unwrap();
        assert!(back.watchlist.iter().any(|c| c.id == 1) && a["more"] == false);
        assert!(st.db.cards_dated(Cards::Likes).unwrap().iter().any(|(i, _)| i.id == 2));
        phone.apply(&back).unwrap();
        assert!(phone.cards_dated(Cards::Watchlist).unwrap().iter().any(|(i, _)| i.id == 1));
        assert!(lock(&st.guard.devices).iter().any(|d| d.id == id && d.last_sync > 0));
        // From the cursor on there is nothing new.
        let cursor = a["cursor"].as_i64().unwrap();
        let a: Value = sync(Some(key.clone()), json!({ "install_id": phone.install_id().unwrap(), "since": cursor })).await.unwrap().json().await.unwrap();
        assert_eq!(serde_json::from_value::<Changes>(a["changes"].clone()).unwrap().len(), 0);
        // The hub's own install id is refused.
        assert_eq!(sync(Some(key.clone()), json!({ "install_id": st.db.install_id().unwrap(), "since": 0 })).await.unwrap().status(), 400);

        // The PC itself does not sync with itself.
        let a = http.get(&entry).send().await.unwrap();
        let pc = a.headers()[header::SET_COOKIE].to_str().unwrap().split(';').next().unwrap().to_owned();
        let a = http.post(format!("{base}/api/sync")).header(header::COOKIE, &pc).json(&body(0)).send().await.unwrap();
        assert_eq!(a.status(), 403);

        // A browser still pairs as before: a cookie and no key in the answer.
        let pin = open_pairing();
        let a = http.post(format!("{base}/api/pair")).header(header::USER_AGENT, "Mozilla/5.0 (Linux; Android 14) Chrome/130.0").json(&json!({ "pin": pin })).send().await.unwrap();
        assert_eq!(a.status(), 200);
        assert!(a.headers()[header::SET_COOKIE].to_str().unwrap().contains("HttpOnly"));
        let a: Value = a.json().await.unwrap();
        assert!(a.get("token").is_none() && a["ok"] == true);
        assert!(lock(&st.guard.devices).iter().any(|d| !d.app && d.name == "Android, Chrome"));
    }

    /// A paired browser over HTTP: lists, free films and the CSV import answer, the PC's own ways stay shut.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_paired_device_uses_lists_free_films_and_csv() {
        let root = std::env::temp_dir().join(format!("flimmer-devtest-{}-{}", std::process::id(), secret(4)));
        std::fs::create_dir_all(&root).unwrap();
        let port = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap().local_addr().unwrap().port();
        let server = crate::bind(crate::Options { root: root.clone(), home: root.clone(), port, sniffer: None, dev: false }).await.unwrap();
        let st = server.state.clone();
        tokio::spawn(server.serve(std::future::pending()));
        let base = format!("http://127.0.0.1:{port}");
        let http = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap();
        st.guard.pairing_start();
        let pin = lock(&st.guard.pairing).as_ref().unwrap().pin.clone();
        let a = http.post(format!("{base}/api/pair")).header(header::USER_AGENT, "Mozilla/5.0 (Linux; Android 14) Chrome/130.0").json(&json!({ "pin": pin })).send().await.unwrap();
        assert_eq!(a.status(), 200);
        let device = a.headers()[header::SET_COOKIE].to_str().unwrap().split(';').next().unwrap().to_owned();
        let call = |method: &str, path: &str, body: Value| {
            http.request(method.parse().unwrap(), format!("{base}{path}")).header(header::COOKIE, &device).json(&body).send()
        };

        let film = json!({ "id": 7, "type": "movie", "title": "Film 7", "year": null, "poster": null, "backdrop": null, "rating": null, "overview": "" });
        let a = call("POST", "/api/lists", json!({ "name": "Abend" })).await.unwrap();
        assert!(a.status().is_success(), "{}", a.status());
        let id = a.json::<Value>().await.unwrap()["id"].as_i64().unwrap();
        for (m, p, b) in [
            ("GET", "/api/lists".to_owned(), Value::Null),
            ("PUT", format!("/api/lists/{id}"), json!({ "name": "Sonntag" })),
            ("PUT", format!("/api/lists/{id}/items/movie/7"), film),
            ("GET", format!("/api/lists/{id}"), Value::Null),
            ("DELETE", format!("/api/lists/{id}/items/movie/7"), Value::Null),
            ("DELETE", format!("/api/lists/{id}"), Value::Null),
        ] {
            let a = call(m, &p, b).await.unwrap();
            assert!(a.status().is_success(), "{m} {p}: {}", a.status());
        }
        // Both reach their own checks instead of the guard's refusal.
        let a = call("POST", "/api/free/open", json!({ "id": "unknown" })).await.unwrap();
        assert!(![401, 403, 429].contains(&a.status().as_u16()) && a.status().is_client_error(), "{}", a.status());
        let a = call("POST", "/api/import/csv", json!({ "text": "Titel,Jahr\nDune,2021", "target": "watched" })).await.unwrap();
        assert_eq!(a.status(), 400);

        for (m, p) in [
            ("POST", "/api/import"), ("POST", "/api/export"), ("PUT", "/api/setup/tmdb"), ("PUT", "/api/setup/vpn"), ("POST", "/api/setup/reset"),
            ("PUT", "/api/torrents/settings"), ("POST", "/api/vpn/release"), ("PUT", "/api/lan"), ("GET", "/api/lan"), ("POST", "/api/lan/pairing"),
            ("GET", "/api/maintenance"), ("DELETE", "/api/maintenance/cache"), ("POST", "/api/autodl/run"), ("DELETE", "/api/torrents/abc?files=1"),
        ] {
            let a = call(m, p, json!({})).await.unwrap();
            assert_eq!(a.status(), 403, "{m} {p} must stay with the PC");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    /// T4-05 and T5-01: the PC refuses its own install id before the PIN counts, and hands its TMDB token only
    /// to a Flimmer app that paired with the PIN and asks with its key.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn self_pair_keeps_the_pin_and_the_token_goes_only_to_paired_apps() {
        let root = std::env::temp_dir().join(format!("flimmer-tmdbshare-{}-{}", std::process::id(), secret(4)));
        std::fs::create_dir_all(&root).unwrap();
        let port = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap().local_addr().unwrap().port();
        let server = crate::bind(crate::Options { root: root.clone(), home: root.clone(), port, sniffer: None, dev: false }).await.unwrap();
        let st = server.state.clone();
        let entry = server.entry_url(Duration::from_secs(60));
        tokio::spawn(server.serve(std::future::pending()));
        let base = format!("http://127.0.0.1:{port}");
        let http = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap();
        let share = format!("{base}/api/sync/tmdb");
        let fake = "aaaa.bbbb.cccc";

        // Nobody gets anything, also with a made-up key.
        assert_eq!(http.get(&share).send().await.unwrap().status(), 401);
        assert_eq!(http.get(&share).bearer_auth(format!("abcdef.{}", "0".repeat(64))).send().await.unwrap().status(), 401);

        // The PC's own install id: refused before the PIN is used, the same PIN still pairs afterwards.
        st.guard.pairing_start();
        let pin = lock(&st.guard.pairing).as_ref().unwrap().pin.clone();
        let hub = st.db.install_id().unwrap();
        let a = http.post(format!("{base}/api/pair")).json(&json!({ "pin": pin, "client": "app", "install_id": hub })).send().await.unwrap();
        assert_eq!(a.status(), 409);
        assert_eq!(a.json::<Value>().await.unwrap()["code"], "self_pair");
        assert!(lock(&st.guard.pairing).is_some() && lock(&st.guard.devices).is_empty());
        let a = http.post(format!("{base}/api/pair")).json(&json!({ "pin": pin, "client": "app", "name": "Pixel 8", "install_id": "phone-1" })).send().await.unwrap();
        assert_eq!(a.status(), 200);
        let key = a.json::<Value>().await.unwrap()["token"].as_str().unwrap().to_owned();

        // Paired app with its key: no token on the PC yet, then the PC's token, never cached.
        let a = http.get(&share).bearer_auth(&key).send().await.unwrap();
        assert_eq!(a.status(), 404);
        crate::setup::store_token(&st.db, fake).unwrap();
        let a = http.get(&share).bearer_auth(&key).send().await.unwrap();
        assert_eq!(a.status(), 200);
        assert_eq!(a.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(a.json::<Value>().await.unwrap()["token"], fake);

        // The app's key as a cookie (no Bearer), a browser device and the PC itself: refused.
        let a = http.get(&share).header(header::COOKIE, format!("{}={key}", st.guard.device_cookie())).send().await.unwrap();
        assert_eq!(a.status(), 403);
        st.guard.pairing_start();
        let pin = lock(&st.guard.pairing).as_ref().unwrap().pin.clone();
        let a = http.post(format!("{base}/api/pair")).json(&json!({ "pin": pin })).send().await.unwrap();
        let browser = a.headers()[header::SET_COOKIE].to_str().unwrap().split(';').next().unwrap().to_owned();
        assert_eq!(http.get(&share).header(header::COOKIE, &browser).send().await.unwrap().status(), 403);

        let a = http.get(&entry).send().await.unwrap();
        let pc = a.headers()[header::SET_COOKIE].to_str().unwrap().split(';').next().unwrap().to_owned();
        assert_eq!(http.get(&share).header(header::COOKIE, &pc).send().await.unwrap().status(), 403);
    }

    /// P-S-01 and P-S-02: the TMDB token needs the app's own key (a cookie plus any Bearer value is not enough),
    /// and a page that knows the PIN cannot pair as the app.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn tmdb_token_needs_the_apps_own_key_and_pages_cannot_pair_as_app() {
        let root = std::env::temp_dir().join(format!("flimmer-tmdbkey-{}-{}", std::process::id(), secret(4)));
        std::fs::create_dir_all(&root).unwrap();
        let port = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap().local_addr().unwrap().port();
        let server = crate::bind(crate::Options { root: root.clone(), home: root.clone(), port, sniffer: None, dev: false }).await.unwrap();
        let st = server.state.clone();
        tokio::spawn(server.serve(std::future::pending()));
        let base = format!("http://127.0.0.1:{port}");
        let http = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap();
        let share = format!("{base}/api/sync/tmdb");
        let fake = "aaaa.bbbb.cccc";
        crate::setup::store_token(&st.db, fake).unwrap();
        let open_pairing = || {
            st.guard.pairing_start();
            lock(&st.guard.pairing).as_ref().unwrap().pin.clone()
        };
        let pin = open_pairing();
        let a = http.post(format!("{base}/api/pair")).json(&json!({ "pin": pin, "client": "app", "name": "Pixel 8" })).send().await.unwrap();
        let key = a.json::<Value>().await.unwrap()["token"].as_str().unwrap().to_owned();
        let pin = open_pairing();
        let a = http.post(format!("{base}/api/pair")).json(&json!({ "pin": pin })).send().await.unwrap();
        let browser = a.headers()[header::SET_COOKIE].to_str().unwrap().split(';').next().unwrap().to_owned();
        // Cookie without a Bearer: nothing.
        assert_eq!(http.get(&share).header(header::COOKIE, format!("{}={key}", st.guard.device_cookie())).send().await.unwrap().status(), 403);

        // P-S-01: a cookie plus any Bearer value is not the key. Made-up, wrong-device and non-app keys: refused.
        let app_cookie = format!("{}={key}", st.guard.device_cookie());
        let browser_key = browser.split_once('=').unwrap().1.to_owned();
        for (cookie, bearer) in [(&app_cookie, "nope.nope".to_owned()), (&browser, "nope.nope".to_owned()), (&browser, key.clone()), (&app_cookie, browser_key.clone())] {
            let a = http.get(&share).header(header::COOKIE, cookie).bearer_auth(bearer).send().await.unwrap();
            assert_eq!(a.status(), 403);
            assert!(a.text().await.unwrap().find(fake).is_none());
        }
        assert_eq!(http.get(&share).bearer_auth(&browser_key).send().await.unwrap().status(), 403);
        // The app's own key (also next to its own cookie) still gets the token.
        let a = http.get(&share).header(header::COOKIE, &app_cookie).bearer_auth(&key).send().await.unwrap();
        assert_eq!(a.json::<Value>().await.unwrap()["token"], fake);

        // P-S-02: a page cannot pose as the app; refused before the PIN counts, so the app still pairs with it.
        let pin = open_pairing();
        let as_app = json!({ "pin": pin, "client": "app", "name": "Tab" });
        let a = http.post(format!("{base}/api/pair")).header(header::ORIGIN, &base).json(&as_app).send().await.unwrap();
        assert_eq!((a.status(), a.headers().get(header::SET_COOKIE).is_none()), (StatusCode::FORBIDDEN, true));
        assert_eq!(a.json::<Value>().await.unwrap()["code"], "app_only");
        let a = http.post(format!("{base}/api/pair")).header("sec-fetch-site", "same-origin").json(&as_app).send().await.unwrap();
        assert_eq!(a.status(), 403);
        assert!(lock(&st.guard.pairing).is_some() && !lock(&st.guard.devices).iter().any(|d| d.name == "Tab"));
        let a = http.post(format!("{base}/api/pair")).json(&as_app).send().await.unwrap();
        assert_eq!(a.status(), 200);
        assert!(a.json::<Value>().await.unwrap()["token"].is_string());

    }

    #[test]
    fn qr_link_opens_the_app() {
        let link = app_link("192.168.1.20".parse().unwrap(), 43300, "012345", "Büro & PC");
        assert_eq!(link, "flimmer://connect?u=192.168.1.20:43300&p=012345&n=B%C3%BCro+%26+PC");
        let url = Url::parse(&link).unwrap();
        assert_eq!((url.scheme(), url.host_str()), ("flimmer", Some("connect")));
        assert!(qr_svg(&link).is_some());
    }

    #[test]
    fn qr_code_is_an_svg() {
        let svg = qr_svg("http://192.168.1.20:43300/pair#t=abcdef").unwrap();
        assert!(svg.starts_with("<?xml") || svg.starts_with("<svg"));
        assert!(!svg.contains("<script"));
    }
}

//! Who may talk to the server, and where the server may connect to (`docs/security.md`).
//!
//! - Every request passes [`middleware`]: path sanity, `Host` allow-list (DNS rebinding), fetch-metadata and
//!   `Origin` checks (CSRF), then authentication. The desktop window holds a session cookie it got through a
//!   one-time ticket; a phone holds a device token it got by pairing; ffmpeg reads files with an internal key.
//! - "Handy & Tablet im WLAN": listeners on this PC's private LAN addresses, pairing by PIN, QR code or a click
//!   on the PC ("Erlauben"), a device list, brute-force lockout, and a list of what a paired device may do.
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
use tokio::sync::{Notify, watch};
use url::{Host, Url};

use crate::{
    lock,
    api::AppState,
    db::{Db, Table, now_ms},
    error::{ApiError, ApiResult},
    firewall,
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
/// How long a phone's request waits for a click on the PC.
const ASK_TTL: Duration = Duration::from_secs(120);
/// An allowed phone has at least this long to fetch its key.
const ASK_FETCH: Duration = Duration::from_secs(30);
/// An answered or expired request stays this long, so the phone hears how it ended.
const ASK_KEEP: Duration = Duration::from_secs(60);
/// One held call of a waiting phone.
const ASK_WAIT: Duration = Duration::from_secs(20);
const MAX_ASKS: usize = 3;
/// How long an address may not ask again after "Ablehnen".
const ASK_DENIED: Duration = Duration::from_secs(5 * 60);
/// How long opening a pairing waits for the network address to open.
const OPEN_WAIT: Duration = Duration::from_secs(3);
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
pub(crate) struct PublicDns;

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
    /// A VPN tunnel or a virtual machine's network: no phone is on it.
    #[serde(skip)]
    virt: bool,
}

/// Whether a network card is a tunnel or virtual. Windows only tells the connection's name, which the user or a VPN
/// may have set to anything, so the shape of the address counts too.
fn virtual_card(name: &str, ip: Ipv4Addr, prefix: u8, p2p: bool) -> bool {
    let name = name.to_lowercase();
    let has = ["vpn", "wireguard", "wintun", "proton", "tailscale", "zerotier", "nordlynx", "mullvad", "vethernet", "hyper-v", "wsl", "docker", "virtualbox", "vboxnet", "vmware", "vmnet", "virbr"];
    let starts = ["tap", "tun", "wg", "ppp", "veth", "br-"];
    p2p || prefix >= 30
        // VirtualBox's own network; its card is just called "Ethernet 2".
        || ip.octets()[..3] == [192, 168, 56]
        || has.iter().any(|w| name.contains(w))
        || starts.iter().any(|w| name.starts_with(w))
}

/// Real cards before virtual ones, the default route's first, then the usual home networks.
fn rank(mut list: Vec<Candidate>, main: Option<Ipv4Addr>) -> Vec<Candidate> {
    let net = |ip: Ipv4Addr| match ip.octets()[0] {
        192 => 0,
        10 => 1,
        _ => 2,
    };
    list.sort_by_key(|c| (c.virt, Some(c.ip) != main, net(c.ip), c.ip));
    list.dedup_by_key(|c| c.ip);
    list
}

/// The addresses to listen on, from a ranked list: the one picked by hand while it exists, else every real card,
/// and virtual ones only if there is nothing else.
fn pick(list: &[Candidate], fixed: Option<Ipv4Addr>) -> Vec<Ipv4Addr> {
    if let Some(ip) = fixed.filter(|ip| list.iter().any(|c| c.ip == *ip)) {
        return vec![ip];
    }
    let virt = list.first().is_some_and(|c| c.virt);
    list.iter().filter(|c| c.virt == virt).map(|c| c.ip).collect()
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

/// Private IPv4 addresses of this PC, best first ([`rank`]).
pub fn candidates() -> Vec<Candidate> {
    let list = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter(|i| !i.is_loopback() && i.oper_status != if_addrs::IfOperStatus::Down)
        .filter_map(|i| match &i.addr {
            if_addrs::IfAddr::V4(a) if lan_ip(a.ip) => Some(Candidate {
                ip: a.ip,
                virt: virtual_card(&i.name, a.ip, a.prefixlen, i.is_p2p()),
                name: i.name.chars().filter(|c| !c.is_control()).take(60).collect(),
            }),
            _ => None,
        })
        .collect();
    rank(list, default_route_ip())
}

// ---------- state ----------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct LanConfig {
    enabled: bool,
    /// The address to listen on; `None` = all real ones.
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
    /// The install id the device paired or last synced with.
    #[serde(default)]
    install_id: Option<String>,
}

impl Device {
    /// The Flimmer app with this install id.
    fn is_app(&self, install_id: Option<&str>) -> bool {
        self.app && install_id.is_some() && self.install_id.as_deref() == install_id
    }
}

struct Pairing {
    pin: String,
    token: String,
    expires: Instant,
    fails: u32,
}

/// A phone asking to be let in without a PIN. Only in memory.
struct Ask {
    id: String,
    /// Only the phone that asked knows it; it opens the answer.
    secret: String,
    /// Shown on both screens, so the user allows the right phone.
    code: String,
    name: String,
    install_id: String,
    peer: IpAddr,
    until: Instant,
    state: AskState,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum AskState {
    Waiting,
    Allowed,
    Denied,
}

#[derive(Default)]
struct Asks {
    list: Vec<Ask>,
    /// Addresses the PC refused, and until when.
    denied: HashMap<IpAddr, Instant>,
}

/// What a waiting phone hears.
#[derive(Debug, PartialEq, Eq)]
enum Answer {
    /// Nobody clicked yet; the request runs until then.
    Waiting(Instant),
    Denied,
    Expired,
    /// The device key, given out once.
    Key(String),
}

#[derive(Debug, PartialEq, Eq)]
enum AskError {
    Locked(u64),
    Busy,
}

#[derive(Debug, PartialEq, Eq)]
enum DecideError {
    Unknown,
    Full,
}

/// The address a LAN listener is bound to, set on every request it takes.
#[derive(Clone, Copy)]
pub struct OwnIp(pub Ipv4Addr);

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
    /// The LAN addresses the server listens on right now, best first.
    bound: watch::Sender<Vec<Ipv4Addr>>,
    bind_error: Mutex<Option<String>>,
    devices: Mutex<Vec<Device>>,
    pairing: Mutex<Option<Pairing>>,
    asks: Mutex<Asks>,
    /// Counts up when a request is answered or dropped: wakes the waiting phones.
    asked: watch::Sender<u64>,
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
            bound: watch::Sender::default(),
            bind_error: Mutex::default(),
            devices: Mutex::new(devices),
            pairing: Mutex::default(),
            asks: Mutex::default(),
            asked: watch::Sender::default(),
            fails: Mutex::default(),
            buckets: Mutex::default(),
            changed: Notify::new(),
        }
    }

    pub fn port(&self) -> u16 {
        self.port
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

    pub(crate) fn session_cookie(&self) -> String {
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
            Via::Lan => self.bound.borrow().iter().any(|ip| host == format!("{ip}:{}", self.port)),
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
    /// A paired Flimmer app whose `Bearer` key itself proves the device; a browser's cookie is not enough.
    pub(crate) fn is_app(&self, db: &Db, who: &Who, headers: &HeaderMap) -> bool {
        let Some(Access::Device(id)) = &who.access else { return false };
        bearer(headers).and_then(|key| self.device_of(db, key, who.peer)).is_some_and(|by_key| by_key == *id)
            && lock(&self.devices).iter().any(|d| d.id == *id && d.app)
    }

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
        self.pairing_stop();
        self.drop_asks();
        self.changed.notify_one();
    }

    /// Stores the phone mode and wakes the listener. Off also ends the open pairing and every request.
    fn configure(&self, db: &Db, cfg: LanConfig) -> ApiResult<()> {
        let data = serde_json::to_string(&cfg).map_err(|_| ApiError::internal("could not encode settings"))?;
        db.blob_put(Table::Settings, LAN_KEY, &data)?;
        let on = cfg.enabled;
        *lock(&self.config) = cfg;
        if !on {
            self.pairing_stop();
            self.drop_asks();
        }
        self.changed.notify_one();
        Ok(())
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

    fn pairing_open(&self) -> bool {
        lock(&self.pairing).as_ref().is_some_and(|p| p.expires > Instant::now())
    }

    // ----- requests without a PIN -----

    /// A phone asks to be let in: `{id, secret, code, expires_in}`. One request per address, a new one replaces the old.
    fn ask(&self, peer: IpAddr, name: String, install_id: &str) -> Result<Value, AskError> {
        let now = Instant::now();
        let mut asks = lock(&self.asks);
        asks.denied.retain(|_, until| *until > now);
        if let Some(until) = asks.denied.get(&peer) {
            return Err(AskError::Locked(until.duration_since(now).as_secs().max(1)));
        }
        asks.list.retain(|a| a.peer != peer && a.until + ASK_KEEP > now);
        let open = |a: &&Ask| a.until > now && a.state != AskState::Denied;
        if asks.list.iter().filter(open).count() >= MAX_ASKS {
            return Err(AskError::Busy);
        }
        let code = loop {
            let code = format!("{:02}", rand::random_range(0..100u32));
            if asks.list.iter().all(|a| a.code != code) {
                break code;
            }
        };
        let ask = Ask { id: secret(8), secret: secret(32), code, name, install_id: install_id.to_owned(), peer, until: now + ASK_TTL, state: AskState::Waiting };
        let out = json!({ "id": ask.id, "secret": ask.secret, "code": ask.code, "expires_in": ASK_TTL.as_secs() });
        asks.list.push(ask);
        drop(asks);
        self.asked.send_modify(|n| *n = n.wrapping_add(1));
        Ok(out)
    }

    /// The answer to a phone's request, `None` for anybody but the phone that asked. An allowed request becomes a
    /// paired device here and is gone afterwards, so its key exists once and is never kept.
    fn ask_answer(&self, db: &Db, id: &str, peer: IpAddr, secret: &str) -> Option<Answer> {
        let now = Instant::now();
        let mut asks = lock(&self.asks);
        let at = asks.list.iter().position(|a| a.id == id && a.peer == peer && same(&a.secret, secret))?;
        let ask = &asks.list[at];
        Some(match ask.state {
            AskState::Denied => Answer::Denied,
            _ if ask.until <= now => Answer::Expired,
            AskState::Waiting => Answer::Waiting(ask.until),
            AskState::Allowed => {
                let ask = asks.list.remove(at);
                self.add_device(db, peer, ask.name, true, Some(&ask.install_id)).map_or(Answer::Expired, Answer::Key)
            }
        })
    }

    /// The phone gives up.
    fn ask_cancel(&self, id: &str, peer: IpAddr, secret: &str) -> bool {
        let mut asks = lock(&self.asks);
        let before = asks.list.len();
        asks.list.retain(|a| !(a.id == id && a.peer == peer && same(&a.secret, secret)));
        let gone = asks.list.len() != before;
        drop(asks);
        self.asked.send_modify(|n| *n = n.wrapping_add(1));
        gone
    }

    /// "Erlauben" or "Ablehnen" on the PC.
    fn ask_decide(&self, id: &str, allow: bool) -> Result<(), DecideError> {
        let now = Instant::now();
        let mut asks = lock(&self.asks);
        let ask = asks.list.iter_mut().find(|a| a.id == id && a.state == AskState::Waiting && a.until > now).ok_or(DecideError::Unknown)?;
        if allow {
            if lock(&self.devices).iter().filter(|d| !d.is_app(Some(&ask.install_id))).count() >= MAX_DEVICES {
                return Err(DecideError::Full);
            }
            ask.state = AskState::Allowed;
            ask.until = ask.until.max(now + ASK_FETCH);
        } else {
            ask.state = AskState::Denied;
            // Kept until the phone heard it.
            ask.until = now;
            let peer = ask.peer;
            asks.denied.insert(peer, now + ASK_DENIED);
        }
        drop(asks);
        self.asked.send_modify(|n| *n = n.wrapping_add(1));
        Ok(())
    }

    fn drop_asks(&self) {
        lock(&self.asks).list.clear();
        self.asked.send_modify(|n| *n = n.wrapping_add(1));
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
        self.pair_as(db, peer, pin, token, device_name(agent), false, None)
    }

    /// [`Self::pair`] with the name the device list shows; `app` marks a Flimmer app that syncs with a `Bearer` key.
    #[allow(clippy::too_many_arguments)]
    fn pair_as(&self, db: &Db, peer: IpAddr, pin: Option<&str>, token: Option<&str>, name: String, app: bool, install_id: Option<&str>) -> Result<String, PairError> {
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
        let key = self.add_device(db, peer, name, app, install_id).ok_or(PairError::Full)?;
        // PIN and token work once.
        *slot = None;
        drop(slot);
        lock(&self.fails).remove(&peer);
        Ok(key)
    }

    /// Adds a device that proved itself and returns its key, `None` when the list is full. An app that pairs again
    /// (same install id) replaces its old entry, whose key stops working.
    fn add_device(&self, db: &Db, peer: IpAddr, name: String, app: bool, install_id: Option<&str>) -> Option<String> {
        let mut devices = lock(&self.devices);
        let old = |d: &Device| app && d.is_app(install_id);
        if devices.iter().filter(|d| !old(d)).count() >= MAX_DEVICES {
            return None;
        }
        devices.retain(|d| !old(d));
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
            install_id: install_id.map(str::to_owned),
        });
        self.save_devices(db, &devices);
        Some(format!("{id}.{token}"))
    }

    // ----- LAN listener -----

    /// The addresses the phone mode should listen on now, best first: none while it is off.
    pub fn lan_targets(&self) -> Vec<Ipv4Addr> {
        let cfg = lock(&self.config).clone();
        if cfg.enabled { pick(&candidates(), cfg.ip) } else { Vec::new() }
    }

    /// The addresses that are open now; `true` if that is news.
    pub fn set_bound(&self, ips: Vec<Ipv4Addr>, error: Option<String>) -> bool {
        let error_news = std::mem::replace(&mut *lock(&self.bind_error), error.clone()) != error;
        let news = self.bound.send_if_modified(|b| {
            let news = *b != ips;
            *b = ips;
            news
        });
        news || error_news
    }

    /// Every address a phone reaches this PC on, best first.
    pub fn urls(&self) -> Vec<String> {
        self.bound.borrow().iter().map(|ip| format!("http://{ip}:{}", self.port)).collect()
    }

    fn status(&self) -> Value {
        let cfg = lock(&self.config).clone();
        let bound = self.bound.borrow().first().copied();
        let urls = self.urls();
        let url = urls.first();
        let now = Instant::now();
        let requests: Vec<Value> = lock(&self.asks)
            .list
            .iter()
            .filter(|a| a.state == AskState::Waiting && a.until > now)
            .map(|a| json!({ "id": a.id, "name": a.name, "code": a.code, "expires_in": a.until.duration_since(now).as_secs() }))
            .collect();
        let pairing = lock(&self.pairing).as_ref().filter(|p| p.expires > Instant::now()).map(|p| {
            let link = url.map(|u| format!("{u}/pair#t={}", p.token));
            let name = crate::sync::hub_name();
            let app_link = bound.map(|ip| app_link(ip, self.port, &p.pin, &name));
            let page = bound.map(|ip| pair_link(ip, self.port, &p.pin, &name));
            json!({
                "pin": p.pin,
                "link": link,
                "app_link": app_link,
                "qr": page.as_deref().and_then(qr_svg),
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
            "urls": urls,
            "port": self.port,
            "candidates": candidates(),
            "error": *lock(&self.bind_error),
            "pairing": pairing,
            "requests": requests,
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

/// The PC's name for a link: only a label for the question the phone asks before it connects.
fn link_name(name: &str) -> String {
    let name: String = name.chars().take(40).collect();
    url::form_urlencoded::byte_serialize(name.as_bytes()).collect()
}

/// Opens the installed app with the PC's address and the PIN.
fn app_link(ip: Ipv4Addr, port: u16, pin: &str, name: &str) -> String {
    format!("flimmer://connect?u={ip}:{port}&p={pin}&n={}", link_name(name))
}

/// What the QR code holds: a page every phone camera opens, with or without the app. The PIN is behind `#`,
/// so no server or log gets it.
fn pair_link(ip: Ipv4Addr, port: u16, pin: &str, name: &str) -> String {
    format!("http://{ip}:{port}/pair#p={pin}&n={}", link_name(name))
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
        // Own lists and a CSV of seen titles: the same kind of data as the
        // watchlist. A whole backup (`/api/import`) replaces everything and stays with the PC.
        ("POST", ["lists"]) | ("PUT" | "DELETE", ["lists", _]) | ("PUT" | "DELETE", ["lists", _, "items", _, _]) => true,
        ("POST", ["import", "csv"]) => true,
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
    Ask,
    Sync,
    Update,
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
            // Asking, giving up and one held call every 20 s; more when the phone's connection drops.
            Self::Ask => (30.0, 60.0),
            // A first sync of a long history takes a few rounds of 2000 rows in a row.
            Self::Sync => (60.0, 120.0),
            // GitHub answers 60 anonymous requests per hour and address.
            Self::Update => (10.0, 10.0),
        }
    }

    /// The expensive endpoints: they start browser windows, ffmpeg, searches on 27 sites or outside calls.
    fn of(method: &Method, path: &str) -> Option<Self> {
        let seg = segments(path);
        Some(match (method.as_str(), &seg[1..]) {
            ("POST", ["scan", _, _]) => Self::Scan,
            ("GET", ["torrents", "search"]) | ("GET", ["torrents", "movie" | "tv", _]) => Self::TorrentSearch,
            ("POST", ["torrents", "start"]) => Self::TorrentStart,
            ("GET", ["torrents", _, "play" | "playinfo" | "seek" | "subtitle"]) => Self::Ffmpeg,
            ("POST", ["stream", _, "prefetch"]) => Self::Prefetch,
            ("POST", ["autodl", "run"]) | ("POST", ["autodl", "preview", _, _]) => Self::AutoDl,
            ("PUT", ["setup", "tmdb"]) | ("PUT", ["setup", "vpn"]) | ("POST", ["setup", "reset"]) | ("POST", ["export" | "import"]) | ("POST", ["import", "csv"]) => Self::Setup,
            ("POST", ["pair"]) => Self::Pair,
            (_, ["pair", "ask", ..]) => Self::Ask,
            ("POST", ["sync"]) => Self::Sync,
            ("POST", ["update", _]) => Self::Update,
            _ => return None,
        })
    }
}

// ---------- middleware ----------

fn refuse(status: StatusCode, code: &'static str, message: &str) -> Response {
    (status, Json(json!({ "error": message, "code": code }))).into_response()
}

pub(crate) fn cookie<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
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
    let open = matches!((method.as_str(), path.as_str()), ("GET", "/api/session") | ("POST", "/api/pair") | ("GET", "/api/auth/enter"))
        || (via == Via::Lan && matches!((method.as_str(), &segments(&path)[..]), ("POST", ["api", "pair", "ask"]) | ("GET" | "DELETE", ["api", "pair", "ask", _])));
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
        .route("/api/pair/ask", post(ask))
        .route("/api/pair/ask/{id}", get(ask_wait).delete(ask_cancel))
        .route("/api/sync/tmdb", get(tmdb_share))
        .route("/api/lan", get(lan_get).put(lan_put))
        .route("/api/lan/firewall", post(lan_firewall))
        .route("/api/lan/pairing", post(pairing_start).delete(pairing_stop))
        .route("/api/lan/requests/{id}", post(ask_decide))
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
async fn session(State(st): St, Extension(who): Extension<Who>, own: Option<Extension<OwnIp>>, Query(q): Query<HashMap<String, String>>, headers: HeaderMap) -> Json<Value> {
    let (role, device) = match &who.access {
        Some(Access::Pc) | Some(Access::Internal) => ("pc", None),
        Some(Access::Device(id)) => ("device", lock(&st.guard.devices).iter().find(|d| d.id == *id).map(|d| d.name.clone())),
        None => ("none", None),
    };
    let proof = q.get("device").zip(q.get("nonce")).filter(|(_, n)| n.len() == 32).and_then(|(tag, nonce)| {
        // The proof names the address the phone called. With several open addresses that must be the one this request
        // came in on: a stranger in one network could else borrow the proof for the PC's address in another.
        let host = text(&headers, header::HOST)?;
        if who.via == Via::Lan && own.is_none_or(|o| host != format!("{}:{}", o.0.0, st.guard.port)) {
            return None;
        }
        let devices = lock(&st.guard.devices);
        devices.iter().find(|d| same(&keyed(&d.hash, "device"), tag)).map(|d| hub_proof(&d.hash, nonce, host))
    });
    let mut out = json!({
        "role": role,
        "via": if who.via == Via::Lan { "lan" } else { "local" },
        "device": device,
        "hub_id": st.db.install_id().ok(),
        "now": crate::db::now_ms(),
        "name": crate::sync::hub_name(),
        // This PC takes requests without a PIN (`POST /api/pair/ask`).
        "ask": true,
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
    let was_open = g.pairing_open();
    let paired = g.pair_as(&st.db, who.peer, body.pin.as_deref(), body.token.as_deref(), name, app, own.filter(|id| crate::sync::install_id_ok(id)));
    // Also after the last wrong try, which closes the pairing.
    if paired.is_ok() || was_open != g.pairing_open() {
        st.sync_client.live.lan_changed();
    }
    match paired {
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
        Err(PairError::Locked(wait)) => locked(wait, "too many wrong tries"),
    }
}

fn locked(wait: u64, message: &str) -> Response {
    let mut resp = (StatusCode::TOO_MANY_REQUESTS, Json(json!({ "error": message, "code": "locked", "retry_after": wait }))).into_response();
    if let Ok(v) = HeaderValue::from_str(&wait.to_string()) {
        resp.headers_mut().insert(header::RETRY_AFTER, v);
    }
    resp
}

#[derive(Deserialize)]
struct AskBody {
    #[serde(default)]
    client: String,
    #[serde(default)]
    name: String,
    install_id: String,
}

/// `POST /api/pair/ask {client: "app", name, install_id}` (LAN only, no pairing needed): asks the PC to let this phone in.
/// The user compares the code on both screens and clicks "Erlauben".
async fn ask(State(st): St, Extension(who): Extension<Who>, headers: HeaderMap, Json(body): Json<AskBody>) -> Response {
    if who.via != Via::Lan {
        return refuse(StatusCode::FORBIDDEN, "lan_only", "only a device in the home network can ask");
    }
    // Like `pair`: a page never poses as the app.
    if body.client != "app" || headers.contains_key(header::ORIGIN) || headers.contains_key("sec-fetch-site") {
        return refuse(StatusCode::FORBIDDEN, "app_only", "only the Flimmer app can ask");
    }
    let install_id = body.install_id.trim();
    if !crate::sync::install_id_ok(install_id) {
        return refuse(StatusCode::BAD_REQUEST, "bad_request", "'install_id' must be 1 to 64 letters, digits or '-'");
    }
    if st.db.install_id().is_ok_and(|hub| hub == install_id) {
        return refuse(StatusCode::CONFLICT, "self_pair", "that is this PC itself; ask from the other device");
    }
    let name = clean_name(&body.name).unwrap_or_else(|| "Flimmer-App".to_owned());
    match st.guard.ask(who.peer, name, install_id) {
        Ok(out) => {
            st.sync_client.live.lan_changed();
            Json(out).into_response()
        }
        Err(AskError::Locked(wait)) => locked(wait, "the PC refused this device"),
        Err(AskError::Busy) => refuse(StatusCode::TOO_MANY_REQUESTS, "busy", "too many devices are asking right now"),
    }
}

/// The secret that came with the request.
fn ask_secret(headers: &HeaderMap) -> &str {
    text(headers, "x-flimmer-secret").unwrap_or_default()
}

/// `GET /api/pair/ask/:id` with `X-Flimmer-Secret`: held until the PC answers, at most 20 s.
async fn ask_wait(State(st): St, Extension(who): Extension<Who>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    let (g, live) = (&st.guard, &st.sync_client.live);
    let state = |s: &str| Json(json!({ "state": s })).into_response();
    let mut answered = g.asked.subscribe();
    let end = Instant::now() + ASK_WAIT;
    let (mut known, mut over) = (false, false);
    loop {
        answered.borrow_and_update();
        let until = match g.ask_answer(&st.db, &id, who.peer, ask_secret(&headers)) {
            Some(Answer::Waiting(_)) if over => return state("waiting"),
            Some(Answer::Waiting(until)) => until,
            Some(Answer::Denied) => return state("denied"),
            Some(Answer::Key(token)) => {
                live.lan_changed();
                return Json(json!({ "state": "ok", "token": token })).into_response();
            }
            Some(Answer::Expired) => {
                live.lan_changed();
                return state("expired");
            }
            // Replaced or dropped while this call waited.
            None if known => return state("expired"),
            None => return refuse(StatusCode::NOT_FOUND, "not_found", "unknown request"),
        };
        known = true;
        over = tokio::select! {
            r = answered.changed() => r.is_err(),
            _ = tokio::time::sleep_until(until.min(end).into()) => Instant::now() >= end,
            _ = live.stop.cancelled() => true,
        };
    }
}

/// `DELETE /api/pair/ask/:id` with `X-Flimmer-Secret`: the phone gives up.
async fn ask_cancel(State(st): St, Extension(who): Extension<Who>, Path(id): Path<String>, headers: HeaderMap) -> ApiResult<StatusCode> {
    if !st.guard.ask_cancel(&id, who.peer, ask_secret(&headers)) {
        return Err(ApiError::not_found("unknown request"));
    }
    st.sync_client.live.lan_changed();
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct DecideBody {
    allow: bool,
}

/// `POST /api/lan/requests/:id {allow}` (PC only): "Erlauben" or "Ablehnen".
async fn ask_decide(State(st): St, Extension(who): Extension<Who>, Path(id): Path<String>, Json(body): Json<DecideBody>) -> ApiResult<Json<Value>> {
    pc_only(&who)?;
    st.guard.ask_decide(&id, body.allow).map_err(|e| match e {
        DecideError::Unknown => ApiError::not_found("this request is over"),
        DecideError::Full => ApiError::coded(StatusCode::CONFLICT, "full", "too many devices are paired; remove one first"),
    })?;
    st.sync_client.live.lan_changed();
    Ok(Json(lan_status(&st).await))
}

/// `GET /api/sync/tmdb` (a paired Flimmer app with its `Bearer` key only): the PC's TMDB token, so the device works
/// without a TMDB account of its own, also while the PC is off. Browsers with a device cookie, the PC and nobody get nothing.
/// The key itself must prove the device (checked like any device key): a cookie with any other `Bearer` value is not enough.
async fn tmdb_share(State(st): St, Extension(who): Extension<Who>, headers: HeaderMap) -> Response {
    let g = &st.guard;
    if !g.is_app(&st.db, &who, &headers) {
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
        st.sync_client.live.lan_changed();
    }
    let gone = format!("{}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0", g.device_cookie());
    let mut resp = StatusCode::NO_CONTENT.into_response();
    if let Ok(v) = HeaderValue::from_str(&gone) {
        resp.headers_mut().insert(header::SET_COOKIE, v);
    }
    resp
}

/// The phone mode's state plus what the Windows firewall says about it.
async fn lan_status(st: &AppState) -> Value {
    let mut out = st.guard.status();
    out["firewall"] = json!(tokio::task::spawn_blocking(firewall::state).await.unwrap_or(firewall::State::Unknown));
    out
}

/// `POST /api/lan/firewall` (PC only): lets Flimmer through the Windows firewall, after one question by Windows.
async fn lan_firewall(State(st): St, Extension(who): Extension<Who>) -> ApiResult<Json<Value>> {
    pc_only(&who)?;
    match firewall::allow().await {
        Ok(()) => Ok(Json(lan_status(&st).await)),
        Err(firewall::Failed::Declined) => Err(ApiError::coded(StatusCode::CONFLICT, "declined", "Windows was told not to let Flimmer through")),
        Err(firewall::Failed::Other) => Err(ApiError::coded(StatusCode::INTERNAL_SERVER_ERROR, "firewall_failed", "the Windows firewall did not take the change")),
    }
}

/// `GET /api/lan` (PC only): the phone mode's state, the open pairing and the paired devices.
async fn lan_get(State(st): St, Extension(who): Extension<Who>) -> ApiResult<Json<Value>> {
    pc_only(&who)?;
    Ok(Json(lan_status(&st).await))
}

#[derive(Deserialize)]
struct LanBody {
    enabled: bool,
    #[serde(default)]
    ip: Option<Ipv4Addr>,
}

/// `PUT /api/lan {enabled, ip?}` (PC only). `ip` must be one of the PC's private addresses; without it all real ones are used.
async fn lan_put(State(st): St, Extension(who): Extension<Who>, Json(body): Json<LanBody>) -> ApiResult<StatusCode> {
    pc_only(&who)?;
    if body.ip.is_some_and(|ip| !candidates().iter().any(|c| c.ip == ip)) {
        return Err(ApiError::bad_request("'ip' must be one of this PC's private network addresses"));
    }
    st.guard.configure(&st.db, LanConfig { enabled: body.enabled, ip: body.ip })?;
    st.sync_client.live.lan_changed();
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /api/lan/pairing` (PC only): opens a pairing for 10 minutes with a new PIN and QR code.
/// Turns the phone mode on if it is off, and waits a moment so the answer has the address.
async fn pairing_start(State(st): St, Extension(who): Extension<Who>) -> ApiResult<Json<Value>> {
    pc_only(&who)?;
    let g = &st.guard;
    let cfg = lock(&g.config).clone();
    if !cfg.enabled {
        g.configure(&st.db, LanConfig { enabled: true, ..cfg })?;
    }
    if !g.lan_targets().is_empty() {
        let mut bound = g.bound.subscribe();
        let _ = tokio::time::timeout(OPEN_WAIT, bound.wait_for(|b| !b.is_empty())).await.is_ok();
    }
    g.pairing_start();
    st.sync_client.live.lan_changed();
    Ok(Json(lan_status(&st).await))
}

/// `DELETE /api/lan/pairing` (PC only): closes the pairing; PIN and QR code stop working.
async fn pairing_stop(State(st): St, Extension(who): Extension<Who>) -> ApiResult<StatusCode> {
    pc_only(&who)?;
    st.guard.pairing_stop();
    st.sync_client.live.lan_changed();
    Ok(StatusCode::NO_CONTENT)
}

/// `DELETE /api/lan/devices/:id` (PC only): the device's token stops working at once.
async fn device_delete(State(st): St, Extension(who): Extension<Who>, Path(id): Path<String>) -> ApiResult<StatusCode> {
    pc_only(&who)?;
    if !st.guard.revoke(&st.db, &id) {
        return Err(ApiError::not_found("unknown device"));
    }
    st.sync_client.live.lan_changed();
    Ok(StatusCode::NO_CONTENT)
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
        g.set_bound(vec![Ipv4Addr::new(192, 168, 1, 20), Ipv4Addr::new(10, 0, 0, 7)], None);
        assert!(g.host_ok(Via::Lan, "10.0.0.7:43300"), "every open address counts");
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
        assert!(ok("POST", "/api/import/csv", ""));
        for (m, p, q) in [
            ("PUT", "/api/setup/tmdb", ""), ("PUT", "/api/setup/vpn", ""), ("DELETE", "/api/setup/vpn", ""), ("POST", "/api/setup/reset", ""),
            ("POST", "/api/setup/open", ""), ("POST", "/api/setup/clipboard", ""), ("PUT", "/api/torrents/settings", ""), ("POST", "/api/vpn/release", ""), ("POST", "/api/torrents/abc/open", ""),
            ("DELETE", "/api/torrents/abc", "files=1"), ("POST", "/api/export", ""), ("POST", "/api/import", ""), ("DELETE", "/api/maintenance/cache", ""),
            ("POST", "/api/import/other", ""), ("POST", "/api/lists/1", ""), ("PUT", "/api/lists", ""),
            ("GET", "/api/maintenance", ""), ("GET", "/api/lan", ""), ("PUT", "/api/lan", ""), ("POST", "/api/lan/pairing", ""), ("POST", "/api/lan/firewall", ""),
            ("DELETE", "/api/lan/devices/abc", ""), ("PUT", "/api/autodl/rules/tv/1", ""), ("POST", "/api/autodl/run", ""), ("GET", "/api/torrents/announce", ""),
            // Extension installs and the builder run code and change what the PC loads.
            ("POST", "/api/extensions/x/install", ""), ("POST", "/api/extensions/playground/validate", ""),
            ("POST", "/api/extensions/playground/run", ""), ("POST", "/api/extensions/playground/install", ""),
            ("POST", "/api/extensions/playground/export", ""),
            // Every device updates only itself.
            ("PUT", "/api/update", ""), ("POST", "/api/update/check", ""), ("POST", "/api/update/download", ""),
            ("DELETE", "/api/update/download", ""), ("POST", "/api/update/install", ""),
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

    /// A paired browser over HTTP: lists and the CSV import answer, the PC's own ways stay shut.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_paired_device_uses_lists_and_csv() {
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
        // Reaches its own check instead of the guard's refusal.
        let a = call("POST", "/api/import/csv", json!({ "text": "Titel,Jahr\nDune,2021", "target": "watched" })).await.unwrap();
        assert_eq!(a.status(), 400);

        for (m, p) in [
            ("POST", "/api/import"), ("POST", "/api/export"), ("PUT", "/api/setup/tmdb"), ("PUT", "/api/setup/vpn"), ("POST", "/api/setup/reset"),
            ("PUT", "/api/torrents/settings"), ("POST", "/api/vpn/release"), ("PUT", "/api/lan"), ("GET", "/api/lan"), ("POST", "/api/lan/pairing"), ("POST", "/api/lan/firewall"),
            ("GET", "/api/maintenance"), ("DELETE", "/api/maintenance/cache"), ("POST", "/api/autodl/run"), ("DELETE", "/api/torrents/abc?files=1"),
            ("GET", "/api/update"), ("PUT", "/api/update"), ("POST", "/api/update/check"), ("POST", "/api/update/download"), ("DELETE", "/api/update/download"), ("POST", "/api/update/install"),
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
    fn the_qr_code_opens_a_page_on_the_pc() {
        let link = pair_link("192.168.1.20".parse().unwrap(), 43300, "012345", "Büro & PC");
        assert_eq!(link, "http://192.168.1.20:43300/pair#p=012345&n=B%C3%BCro+%26+PC");
        let (g, _db) = guard();
        g.set_bound(vec!["192.168.1.20".parse().unwrap(), "10.0.0.7".parse().unwrap()], None);
        g.pairing_start();
        let s = g.status();
        let pin = s["pairing"]["pin"].as_str().unwrap();
        let page = pair_link("192.168.1.20".parse().unwrap(), 43300, pin, &crate::sync::hub_name());
        assert_eq!(s["pairing"]["qr"].as_str(), qr_svg(&page).as_deref());
        assert_eq!(s["urls"], json!(["http://192.168.1.20:43300", "http://10.0.0.7:43300"]));
        assert_eq!(s["url"], s["urls"][0]);
    }

    #[test]
    fn the_right_network_cards_are_opened() {
        let card = |name: &str, a: &str, prefix: u8| {
            let ip: Ipv4Addr = a.parse().unwrap();
            Candidate { ip, name: name.into(), virt: virtual_card(name, ip, prefix, false) }
        };
        let v4 = |a: &str| a.parse::<Ipv4Addr>().unwrap();
        // A VPN holds the default route: the phone still gets the home network's address, the menu lists both.
        let list = rank(vec![card("ProtonVPN", "10.2.0.2", 32), card("vEthernet (Default Switch)", "172.31.192.1", 20), card("Ethernet", "192.168.1.20", 24)], Some(v4("10.2.0.2")));
        assert_eq!(pick(&list, None), [v4("192.168.1.20")]);
        assert_eq!(list.iter().map(|c| c.ip).collect::<Vec<_>>(), [v4("192.168.1.20"), v4("10.2.0.2"), v4("172.31.192.1")]);
        // A tunnel whose name says nothing is known by its tiny network.
        assert!(card("LAN-Verbindung", "10.8.0.6", 30).virt && !card("LAN-Verbindung* 2", "192.168.137.1", 24).virt);
        // Only a virtual card: better than nothing.
        let list = rank(vec![card("vEthernet (WSL)", "172.20.0.1", 20)], None);
        assert_eq!(pick(&list, None), [v4("172.20.0.1")]);
        // Two real cards: both, the default route's first, else 192.168 before 10 before 172.
        let cards = || vec![card("Firma", "172.16.0.9", 24), card("Ethernet", "10.0.0.5", 24), card("WLAN", "192.168.1.14", 24)];
        assert_eq!(pick(&rank(cards(), Some(v4("10.0.0.5"))), None), [v4("10.0.0.5"), v4("192.168.1.14"), v4("172.16.0.9")]);
        assert_eq!(pick(&rank(cards(), None), None), [v4("192.168.1.14"), v4("10.0.0.5"), v4("172.16.0.9")]);
        // Picked by hand: only that one, until it is gone.
        assert_eq!(pick(&rank(cards(), None), Some(v4("10.0.0.5"))), [v4("10.0.0.5")]);
        assert_eq!(pick(&rank(cards(), None), Some(v4("10.0.0.6"))).len(), 3);
        assert!(pick(&[], None).is_empty());
    }

    #[test]
    fn an_app_that_pairs_again_replaces_its_entry() {
        let (g, db) = guard();
        let phone = ip("192.168.1.50");
        let by_pin = |app: bool, id: Option<&str>| {
            let pin = g.open_pairing();
            g.pair_as(&db, phone, Some(&pin), None, "Pixel".into(), app, id).unwrap()
        };
        let first = by_pin(true, Some("phone-1"));
        let other = by_pin(true, Some("phone-2"));
        let browser = by_pin(false, Some("phone-1"));
        let second = by_pin(true, Some("phone-1"));
        assert_eq!(g.device_of(&db, &first, phone), None, "the old key is dead");
        for key in [&other, &browser, &second] {
            assert!(g.device_of(&db, key, phone).is_some());
        }
        // The same over a request.
        let a = g.ask(phone, "Pixel".into(), "phone-1").unwrap();
        let (id, key) = (a["id"].as_str().unwrap(), a["secret"].as_str().unwrap());
        assert!(g.device_of(&db, &second, phone).is_some(), "asking alone changes nothing");
        g.ask_decide(id, true).unwrap();
        let Some(Answer::Key(third)) = g.ask_answer(&db, id, phone, key) else { panic!("no key") };
        assert!(g.device_of(&db, &second, phone).is_none() && g.device_of(&db, &third, phone).is_some());
        assert_eq!(lock(&g.devices).len(), 3);
        // A full list refuses a new phone, but not one that is in it.
        while lock(&g.devices).len() < MAX_DEVICES {
            by_pin(false, None);
        }
        let ask = |from: &str, id: &str| g.ask(ip(from), "x".into(), id).unwrap()["id"].as_str().unwrap().to_owned();
        assert_eq!(g.ask_decide(&ask("192.168.1.51", "phone-3"), true), Err(DecideError::Full));
        assert_eq!(g.ask_decide(&ask("192.168.1.52", "phone-2"), true), Ok(()));
    }

    /// A PC and its LAN without a real network: `lan` takes requests as if they came from the address in `X-Peer`
    /// to 192.168.1.20, `pc` as the desktop window.
    struct Lan {
        st: Arc<AppState>,
        lan: String,
        pc: String,
        host: String,
        cookie: String,
        http: reqwest::Client,
    }

    impl Lan {
        async fn new() -> Self {
            async fn peer(mut req: Request, next: Next) -> Response {
                let ip = text(req.headers(), "x-peer").unwrap_or("127.0.0.1").parse::<IpAddr>().unwrap();
                req.extensions_mut().insert(ConnectInfo(SocketAddr::from((ip, 5000))));
                next.run(req).await
            }
            let root = std::env::temp_dir().join(format!("flimmer-ask-{}-{}", std::process::id(), secret(4)));
            std::fs::create_dir_all(&root).unwrap();
            let port = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap().local_addr().unwrap().port();
            let server = crate::bind(crate::Options { root: root.clone(), home: root, port, sniffer: None, dev: false }).await.unwrap();
            let st = server.state.clone();
            let own = Ipv4Addr::new(192, 168, 1, 20);
            lock(&st.guard.config).enabled = true;
            st.guard.set_bound(vec![own, Ipv4Addr::new(10, 0, 0, 7)], None);
            let mut at = Vec::new();
            for via in [Via::Lan, Via::Loopback] {
                let app = server.app.clone().layer(Extension(via)).layer(Extension(OwnIp(own))).layer(axum::middleware::from_fn(peer));
                let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
                at.push(format!("http://{}", listener.local_addr().unwrap()));
                tokio::spawn(async move { axum::serve(listener, app).await });
            }
            let cookie = format!("{}={}", st.guard.session_cookie(), st.guard.start_session(&st.db));
            let http = reqwest::Client::builder().no_proxy().build().unwrap();
            Self { host: format!("192.168.1.20:{port}"), pc: at.pop().unwrap(), lan: at.pop().unwrap(), st, cookie, http }
        }

        fn phone(&self, method: &str, path: &str, peer: &str) -> reqwest::RequestBuilder {
            self.http.request(method.parse().unwrap(), format!("{}{path}", self.lan)).header("Host", &self.host).header("X-Peer", peer)
        }

        fn desk(&self, method: &str, path: &str) -> reqwest::RequestBuilder {
            let host = format!("127.0.0.1:{}", self.st.guard.port);
            self.http.request(method.parse().unwrap(), format!("{}{path}", self.pc)).header("Host", host).header("Cookie", &self.cookie)
        }

        async fn ask(&self, peer: &str, install_id: &str) -> (u16, Value) {
            let body = json!({ "client": "app", "name": "Galaxy S22", "install_id": install_id });
            read(self.phone("POST", "/api/pair/ask", peer).json(&body)).await
        }

        async fn answer(&self, peer: &str, id: &str, secret: &str) -> (u16, Value) {
            read(self.phone("GET", &format!("/api/pair/ask/{id}"), peer).header("X-Flimmer-Secret", secret)).await
        }

        async fn decide(&self, id: &str, allow: bool) -> (u16, Value) {
            read(self.desk("POST", &format!("/api/lan/requests/{id}")).json(&json!({ "allow": allow }))).await
        }
    }

    async fn read(req: reqwest::RequestBuilder) -> (u16, Value) {
        let a = req.send().await.unwrap();
        (a.status().as_u16(), a.json().await.unwrap_or_default())
    }

    fn id_and_secret(ask: &Value) -> (String, String) {
        (ask["id"].as_str().unwrap().to_owned(), ask["secret"].as_str().unwrap().to_owned())
    }

    const PHONE: &str = "192.168.1.50";

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_allowed_phone_gets_its_key_once() {
        let l = Lan::new().await;
        let mut events = l.desk("GET", "/api/events").send().await.unwrap();
        let (s, a) = read(l.phone("GET", "/api/session", PHONE)).await;
        assert!(s == 200 && a["ask"] == true && a["name"] == crate::sync::hub_name());

        let (s, a) = l.ask(PHONE, "phone-1").await;
        assert!(s == 200 && a["expires_in"] == 120 && a["code"].as_str().unwrap().len() == 2, "{a}");
        let (id, key) = id_and_secret(&a);
        let chunk = tokio::time::timeout(Duration::from_secs(5), events.chunk()).await.unwrap().unwrap().unwrap();
        assert!(String::from_utf8_lossy(&chunk).contains("event: lan"), "the PC's page hears of it");
        let (_, s) = read(l.desk("GET", "/api/lan")).await;
        assert!(s["requests"][0]["id"] == *id && s["requests"][0]["code"] == a["code"] && s["requests"][0]["name"] == "Galaxy S22");
        assert!(!s.to_string().contains(&key), "the secret stays between phone and server");

        // Only the phone itself hears the answer, and only the PC gives it.
        assert_eq!(l.answer(PHONE, &id, &"0".repeat(64)).await.0, 404);
        assert_eq!(l.answer(PHONE, &id, "").await.0, 404);
        assert_eq!(l.answer("192.168.1.66", &id, &key).await.0, 404);
        assert_eq!(read(l.phone("POST", &format!("/api/lan/requests/{id}"), PHONE).json(&json!({ "allow": true }))).await.0, 401);

        // The phone waits, the PC allows: the held call answers right away.
        let started = Instant::now();
        let ((s, a), _) = tokio::join!(l.answer(PHONE, &id, &key), async {
            tokio::time::sleep(Duration::from_millis(300)).await;
            let (s, a) = l.decide(&id, true).await;
            assert!(s == 200 && a["requests"] == json!([]), "{a}");
        });
        assert!(s == 200 && a["state"] == "ok" && started.elapsed() < Duration::from_secs(5), "{a}");
        let token = a["token"].as_str().unwrap();
        assert_eq!(l.answer(PHONE, &id, &key).await.0, 404, "the key comes out once");
        assert_eq!(l.decide(&id, true).await.0, 404);
        let (s, a) = read(l.phone("GET", "/api/sync/ping", PHONE).bearer_auth(token)).await;
        assert!(s == 200 && a["device"] == "Galaxy S22" && a["urls"].as_array().unwrap().len() == 2, "{a}");

        // A paired device's stream hears nothing of the phone mode.
        let cookie = format!("{}={token}", l.st.guard.device_cookie());
        let mut heard = l.phone("GET", "/api/events", PHONE).header("Cookie", cookie).send().await.unwrap();
        assert_eq!(heard.status(), 200);
        l.st.sync_client.live.lan_changed();
        l.st.sync_client.live.changed(vec!["watchlist"], None);
        let chunk = tokio::time::timeout(Duration::from_secs(5), heard.chunk()).await.unwrap().unwrap().unwrap();
        let chunk = String::from_utf8_lossy(&chunk);
        assert!(chunk.contains("event: changed") && !chunk.contains("event: lan"), "{chunk}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn refused_expired_and_cancelled_requests_give_nothing() {
        let l = Lan::new().await;
        let (id, key) = id_and_secret(&l.ask(PHONE, "phone-1").await.1);
        assert_eq!(l.decide(&id, false).await.0, 200);
        assert_eq!(l.answer(PHONE, &id, &key).await.1, json!({ "state": "denied" }));
        let (s, a) = l.ask(PHONE, "phone-1").await;
        assert!(s == 429 && a["code"] == "locked" && a["retry_after"].as_u64().unwrap() > 200, "{a}");

        // Nobody clicks: the held call ends with the request, and a late click finds nothing.
        let other = "192.168.1.51";
        let (id, key) = id_and_secret(&l.ask(other, "phone-2").await.1);
        lock(&l.st.guard.asks).list.iter_mut().find(|a| a.id == id).unwrap().until = Instant::now() + Duration::from_millis(300);
        assert_eq!(l.answer(other, &id, &key).await.1, json!({ "state": "expired" }));
        assert_eq!(l.decide(&id, true).await.0, 404);

        // The phone gives up; a stranger cannot do that for it.
        let (id, key) = id_and_secret(&l.ask(other, "phone-2").await.1);
        let cancel = |secret: String| read(l.phone("DELETE", &format!("/api/pair/ask/{id}"), other).header("X-Flimmer-Secret", secret));
        assert_eq!(cancel("x".into()).await.0, 404);
        assert_eq!(cancel(key).await.0, 204);
        assert_eq!(l.decide(&id, true).await.0, 404);

        // Turning the phone mode off drops open requests.
        let (id, _) = id_and_secret(&l.ask(other, "phone-2").await.1);
        assert_eq!(read(l.desk("PUT", "/api/lan").json(&json!({ "enabled": false }))).await.0, 204);
        assert_eq!(l.decide(&id, true).await.0, 404);
        assert!(lock(&l.st.guard.devices).is_empty());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn who_may_ask() {
        let l = Lan::new().await;
        let body = json!({ "client": "app", "name": "x", "install_id": "phone-1" });
        // A page never asks, whatever it says about itself.
        let own_page = format!("http://{}", l.host);
        for (k, v) in [("Origin", own_page.as_str()), ("Sec-Fetch-Site", "same-origin")] {
            let (s, a) = read(l.phone("POST", "/api/pair/ask", PHONE).header(k, v).json(&body)).await;
            assert!(s == 403 && a["code"] == "app_only", "{a}");
        }
        let (s, a) = read(l.phone("POST", "/api/pair/ask", PHONE).json(&json!({ "name": "x", "install_id": "phone-1" }))).await;
        assert!(s == 403 && a["code"] == "app_only", "{a}");
        let (s, a) = l.ask(PHONE, &l.st.db.install_id().unwrap()).await;
        assert!(s == 409 && a["code"] == "self_pair", "{a}");
        assert_eq!(l.ask(PHONE, "../x").await.0, 400);
        // Not over loopback, with or without the PC's session.
        let (s, a) = read(l.desk("POST", "/api/pair/ask").json(&body)).await;
        assert!(s == 403 && a["code"] == "lan_only", "{a}");
        let local = l.http.post(format!("{}/api/pair/ask", l.pc)).header("Host", format!("127.0.0.1:{}", l.st.guard.port));
        assert_eq!(read(local.json(&body)).await.0, 401);

        // One per address: a new one replaces the old. Three at once, each with its own code.
        let (first, first_key) = id_and_secret(&l.ask(PHONE, "phone-1").await.1);
        assert_eq!(l.ask(PHONE, "phone-1").await.0, 200);
        assert_eq!(l.answer(PHONE, &first, &first_key).await.0, 404);
        assert_eq!(l.ask("192.168.1.51", "phone-2").await.0, 200);
        assert_eq!(l.ask("192.168.1.52", "phone-3").await.0, 200);
        let (s, a) = l.ask("192.168.1.53", "phone-4").await;
        assert!(s == 429 && a["code"] == "busy", "{a}");
        let (_, s) = read(l.desk("GET", "/api/lan")).await;
        let mut codes: Vec<&str> = s["requests"].as_array().unwrap().iter().map(|r| r["code"].as_str().unwrap()).collect();
        codes.sort_unstable();
        codes.dedup();
        assert_eq!(codes.len(), 3);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_proof_names_only_the_address_that_was_called() {
        let l = Lan::new().await;
        let pin = l.st.guard.open_pairing();
        l.st.guard.pair_as(&l.st.db, ip(PHONE), Some(&pin), None, "Pixel".into(), true, Some("phone-1")).unwrap();
        let hash = lock(&l.st.guard.devices)[0].hash.clone();
        let nonce = "0".repeat(32);
        let path = format!("/api/session?device={}&nonce={nonce}", keyed(&hash, "device"));
        let (_, a) = read(l.phone("GET", &path, PHONE)).await;
        assert_eq!(a["proof"], json!(hub_proof(&hash, &nonce, &l.host)));
        // The PC's address in another network: an answer, but nothing to pass on.
        let url = format!("{}{path}", l.lan);
        let (s, a) = read(l.http.get(url).header("Host", format!("10.0.0.7:{}", l.st.guard.port)).header("X-Peer", PHONE)).await;
        assert!(s == 200 && a["proof"].is_null(), "{a}");
    }

    #[test]
    fn qr_code_is_an_svg() {
        let svg = qr_svg("http://192.168.1.20:43300/pair#t=abcdef").unwrap();
        assert!(svg.starts_with("<?xml") || svg.starts_with("<svg"));
        assert!(!svg.contains("<script"));
    }
}

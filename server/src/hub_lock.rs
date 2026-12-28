//! Extra gate inside the normal PC session guard. Vault mode never uses or writes a legacy verifier.
//! The cookie is a MAC over the authenticated session, using a fresh in-memory
//! key per unlock. Locking also invalidates previously opened response streams.
#[cfg(windows)]
mod dpapi;
use crate::{
    guard,
    vault::{self, Vault},
};
use axum::{
    Extension, Json, Router,
    body::Body,
    extract::{Request, State},
    http::{HeaderMap, StatusCode as Code, header},
    middleware::{Next, from_fn_with_state},
    response::{IntoResponse, Response},
    routing::get,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::StreamExt;
use ring::{hmac, pbkdf2, rand::SystemRandom};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Write},
    num::NonZeroU32,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use zeroize::Zeroize;
#[cfg(windows)]
use zeroize::Zeroizing;

const ROUNDS: NonZeroU32 = NonZeroU32::new(600_000).unwrap();
const ERROR: Code = Code::SERVICE_UNAVAILABLE;
const METHOD: pbkdf2::Algorithm = pbkdf2::PBKDF2_HMAC_SHA256;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Verifier {
    salt: [u8; 16],
    hash: [u8; 32],
}

impl Verifier {
    fn new(pin: &str) -> Self {
        let mut v = Self {
            salt: rand::random(),
            hash: [0; 32],
        };
        pbkdf2::derive(METHOD, ROUNDS, &v.salt, pin.as_bytes(), &mut v.hash);
        v
    }
    fn matches(&self, pin: &str) -> bool {
        pbkdf2::verify(METHOD, ROUNDS, &self.salt, pin.as_bytes(), &self.hash).is_ok()
    }
}

fn vault_present(data: &Path) -> bool {
    ["private-vault-v1.marker", "local/vault-v1.json", "local/index.fv"].into_iter().any(|file| {
        !matches!(fs::symlink_metadata(data.join(file)), Err(e) if e.kind()==io::ErrorKind::NotFound)
    })
}

#[cfg(windows)]
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    version: u8,
    salt: String,
    wrapped: String,
}

#[cfg(windows)]
fn entropy(pin: &str, salt: &[u8; 16]) -> Zeroizing<[u8; 32]> {
    let mut secret = Zeroizing::new([0u8; 32]);
    pbkdf2::derive(METHOD, ROUNDS, salt, pin.as_bytes(), &mut *secret);
    secret
}

#[cfg(windows)]
fn open_vault(dir: &Path, pin: &str) -> Result<Arc<Vault>, Code> {
    let path = dir.join("vault-v1.json");
    let meta = fs::symlink_metadata(&path).map_err(|_| ERROR)?;
    if !meta.is_file() || meta.len() > 16384 {
        return Err(ERROR);
    }
    let env: Envelope =
        serde_json::from_slice(&fs::read(path).map_err(|_| ERROR)?).map_err(|_| ERROR)?;
    if env.version != 1 {
        return Err(ERROR);
    }
    let salt: [u8; 16] = STANDARD
        .decode(env.salt)
        .ok()
        .and_then(|v| v.try_into().ok())
        .ok_or(ERROR)?;
    let mut wrapped = STANDARD.decode(env.wrapped).map_err(|_| ERROR)?;
    if wrapped.is_empty() {
        return Err(ERROR);
    }
    let key = dpapi::unwrap_key(&mut wrapped, &mut entropy(pin, &salt)).ok_or(Code::FORBIDDEN)?;
    vault::open(dir, *key).map_err(|_| ERROR)
}

#[cfg(windows)]
fn rewrap(vault: &Vault, pin: &str) -> Result<(), Code> {
    let salt = rand::random::<[u8; 16]>();
    let mut secret = entropy(pin, &salt);
    let mut key = Zeroizing::new(*vault.key);
    let mut wrapped = dpapi::wrap_key(&mut key, &mut secret).ok_or(ERROR)?;
    let check = dpapi::unwrap_key(&mut wrapped, &mut secret).ok_or(ERROR)?;
    if *check != *key {
        return Err(ERROR);
    }
    let bytes = serde_json::to_vec(&Envelope {
        version: 1,
        salt: STANDARD.encode(salt),
        wrapped: STANDARD.encode(wrapped),
    })
    .map_err(|_| ERROR)?;
    let temp = vault
        .dir
        .join(format!(".vault-{:032x}.tmp", rand::random::<u128>()));
    let mut f = fs::File::create_new(&temp).map_err(|_| ERROR)?;
    let write = f.write_all(&bytes).and_then(|_| f.sync_all());
    drop(f);
    if write
        .and_then(|_| fs::rename(&temp, vault.dir.join("vault-v1.json")))
        .is_err()
    {
        let _ = fs::remove_file(&temp);
        return Err(ERROR);
    }
    Ok(())
}
#[cfg(not(windows))]
fn open_vault(_: &Path, _: &str) -> Result<Arc<Vault>, Code> {
    Err(ERROR)
}
#[cfg(not(windows))]
fn rewrap(_: &Vault, _: &str) -> Result<(), Code> {
    Err(ERROR)
}

enum FileState {
    Vault(PathBuf),
    Off,
    Enabled(Verifier),
    Broken,
}

impl FileState {
    fn load(path: &Path) -> Self {
        if let Some(data) = path.parent().filter(|dir| vault_present(dir)) {
            return Self::Vault(data.join("local"));
        }
        match fs::symlink_metadata(path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Self::Off,
            Ok(m) if m.is_file() && m.len() <= 1024 => fs::read(path)
                .ok()
                .and_then(|v| serde_json::from_slice(&v).ok())
                .map(Self::Enabled)
                .unwrap_or(Self::Broken),
            _ => Self::Broken,
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase", deny_unknown_fields)]
enum Action {
    Lock,
    Enable {
        pin: String,
    },
    Migrate {
        salt: [u8; 16],
        hash: String,
    },
    Unlock {
        pin: String,
    },
    Disable {
        pin: String,
    },
    Change {
        pin: String,
        #[serde(rename = "newPin")]
        new_pin: String,
    },
}

impl Drop for Action {
    fn drop(&mut self) {
        match self {
            Self::Unlock { pin } | Self::Enable { pin } | Self::Disable { pin } => pin.zeroize(),
            Self::Change { pin, new_pin } => {
                pin.zeroize();
                new_pin.zeroize()
            }
            Self::Migrate { hash, .. } => hash.zeroize(),
            Self::Lock => {}
        }
    }
}

#[derive(Serialize)]
struct Status {
    vault: bool,
    enabled: bool,
    unlocked: bool,
}

struct Lock {
    path: PathBuf,
    file: FileState,
    vault: Option<Arc<Vault>>,
    key: Option<hmac::Key>,
    epoch: CancellationToken,
    failures: u32,
    retry_at: Option<Instant>,
}

impl Lock {
    fn load(path: PathBuf) -> Self {
        Self {
            vault: None,
            file: FileState::load(&path),
            path,
            key: None,
            epoch: CancellationToken::new(),
            failures: 0,
            retry_at: None,
        }
    }

    fn revoke(&mut self) {
        self.key = None;
        self.vault = None;
        self.epoch.cancel();
        self.epoch = CancellationToken::new();
    }

    fn allowed(&self, session: &str, grant: Option<&str>) -> bool {
        match self.file {
            FileState::Off => true,
            FileState::Broken => false,
            FileState::Vault(_) if self.vault.is_none() => false,
            FileState::Enabled(_) | FileState::Vault(_) => self.key.as_ref().is_some_and(|key| {
                grant
                    .and_then(|s| STANDARD.decode(s).ok())
                    .is_some_and(|tag| hmac::verify(key, session.as_bytes(), &tag).is_ok())
            }),
        }
    }

    fn configure(&mut self, value: Verifier) -> Result<(), Code> {
        if !matches!(self.file, FileState::Off) {
            return Err(Code::CONFLICT);
        }
        self.revoke();
        // Never overwrite an existing verifier, even on a concurrent file change.
        // An incomplete write must not revert to an unprotected state.
        self.file = FileState::Broken;
        let mut file = fs::File::create_new(&self.path).map_err(|_| ERROR)?;
        file.write_all(&serde_json::to_vec(&value).map_err(|_| ERROR)?)
            .and_then(|_| file.sync_all())
            .map_err(|_| ERROR)?;
        self.file = FileState::Enabled(value);
        Ok(())
    }

    fn check_pin(&mut self, pin: &str) -> Result<Option<Arc<Vault>>, Code> {
        if self.retry_at.is_some_and(|until| Instant::now() < until) {
            return Err(Code::TOO_MANY_REQUESTS);
        }
        let result = match &self.file {
            FileState::Vault(dir) => open_vault(dir, pin).map(Some),
            FileState::Enabled(verifier) if verifier.matches(pin) => Ok(None),
            FileState::Enabled(_) => Err(Code::FORBIDDEN),
            _ => Err(Code::CONFLICT),
        };
        if matches!(result, Err(Code::FORBIDDEN)) {
            self.failures += 1;
            if self.failures >= 5 {
                self.retry_at = Some(Instant::now() + Duration::from_secs(30));
                self.failures = 0;
                return Err(Code::TOO_MANY_REQUESTS);
            }
        } else if result.is_ok() {
            self.failures = 0;
            self.retry_at = None;
        }
        result
    }

    fn change(&mut self, action: Action, session: &str) -> Result<Option<String>, Code> {
        let valid =
            |pin: &str| (4..=8).contains(&pin.len()) && pin.bytes().all(|b| b.is_ascii_digit());
        match &action {
            Action::Lock => {
                self.revoke();
                return Ok(None);
            }
            _ if matches!(self.file, FileState::Broken) => return Err(ERROR),
            Action::Enable { pin }
            | Action::Disable { pin }
            | Action::Unlock { pin }
            | Action::Change { pin, .. }
                if !valid(pin) =>
            {
                return Err(Code::BAD_REQUEST);
            }
            Action::Change { new_pin, .. } if !valid(new_pin) => return Err(Code::BAD_REQUEST),
            _ => {}
        }
        let key =
            hmac::Key::generate(hmac::HMAC_SHA256, &SystemRandom::new()).map_err(|_| ERROR)?;
        let opened = match &action {
            Action::Lock => unreachable!(),
            Action::Migrate { salt, hash } => {
                let hash = STANDARD
                    .decode(hash)
                    .ok()
                    .and_then(|v| v.try_into().ok())
                    .ok_or(Code::BAD_REQUEST)?;
                self.configure(Verifier { salt: *salt, hash })?;
                return Ok(None);
            }
            Action::Enable { pin } => {
                if !matches!(self.file, FileState::Off) {
                    return Err(Code::CONFLICT);
                }
                self.configure(Verifier::new(pin))?;
                None
            }
            Action::Unlock { pin } => self.check_pin(pin)?,
            Action::Change { pin, new_pin } => {
                if self.vault.is_none() {
                    return Err(Code::FORBIDDEN);
                }
                let v = self.check_pin(pin)?.ok_or(Code::CONFLICT)?;
                rewrap(&v, new_pin)?;
                Some(v)
            }
            Action::Disable { pin } => {
                if matches!(self.file, FileState::Vault(_)) {
                    return Err(Code::CONFLICT);
                }
                self.check_pin(pin)?;
                self.revoke();
                fs::remove_file(&self.path).map_err(|_| ERROR)?;
                self.file = FileState::Off;
                return Ok(None);
            }
        };
        self.revoke();
        self.vault = opened;
        let grant = STANDARD.encode(hmac::sign(&key, session.as_bytes()));
        self.key = Some(key);
        Ok(Some(grant))
    }
}

struct Gate {
    lock: Arc<Mutex<Lock>>,
    session: String,
    grant: String,
}

impl Gate {
    fn session<'a>(&self, who: &guard::Who, headers: &'a HeaderMap) -> Result<&'a str, Code> {
        if who.via != guard::Via::Loopback || guard::pc_only(who).is_err() {
            return Err(Code::FORBIDDEN);
        }
        guard::cookie(headers, &self.session)
            .filter(|s| !s.is_empty())
            .ok_or(Code::FORBIDDEN)
    }
}

type Shared = Arc<Gate>;

async fn vault_route(Extension(vault): Extension<Arc<Vault>>, req: Request) -> Response {
    vault::serve(vault, req).await
}

// Keep the gate while the delete handler publishes its index, including if the
// client disconnects mid-request. No second reader can observe stale metadata.
async fn delete_vault(
    mut lock: tokio::sync::OwnedMutexGuard<Lock>,
    vault: Arc<Vault>,
    req: Request,
    next: Next,
) -> Result<Response, Code> {
    let response = next.run(req).await;
    if response.status().is_success() {
        let renewed =
            tokio::task::spawn_blocking(move || vault::open(&vault.dir, *vault.key)).await;
        match renewed {
            Ok(Ok(fresh)) => lock.vault = Some(fresh),
            _ => {
                lock.revoke();
                return Err(ERROR);
            }
        }
    }
    Ok(response)
}

async fn protect(
    State(gate): State<Shared>,
    Extension(who): Extension<guard::Who>,
    mut req: Request,
    next: Next,
) -> Result<Response, Code> {
    let lock = gate.lock.clone().lock_owned().await;
    let session = gate.session(&who, req.headers())?;
    if !lock.allowed(session, guard::cookie(req.headers(), &gate.grant)) {
        return Err(Code::LOCKED);
    }
    let epoch = lock.epoch.clone();
    let mut deleting = None;
    if let Some(vault) = lock.vault.clone() {
        if req.uri().path() == "/api/local-delete" && req.method() == axum::http::Method::POST {
            deleting = Some(vault.clone());
        }
        req.extensions_mut().insert(vault);
    }
    let response = if let Some(vault) = deleting {
        tokio::spawn(delete_vault(lock, vault, req, next))
            .await
            .map_err(|_| ERROR)??
    } else {
        drop(lock);
        tokio::select! {
            biased;
            _ = epoch.cancelled() => return Err(Code::LOCKED),
            response = next.run(req) => response,
        }
    };
    let (mut parts, body) = response.into_parts();
    parts
        .headers
        .insert(header::CACHE_CONTROL, "private, no-store".parse().unwrap());
    let stream = body.into_data_stream().take_until(epoch.cancelled_owned());
    Ok(Response::from_parts(parts, Body::from_stream(stream)))
}

async fn status(
    State(gate): State<Shared>,
    Extension(who): Extension<guard::Who>,
    headers: HeaderMap,
) -> Result<Json<Status>, Code> {
    let session = gate.session(&who, &headers)?;
    let lock = gate.lock.lock().await;
    Ok(Json(Status {
        vault: matches!(lock.file, FileState::Vault(_)),
        enabled: !matches!(lock.file, FileState::Off),
        unlocked: lock.allowed(session, guard::cookie(&headers, &gate.grant)),
    }))
}

async fn update(
    State(gate): State<Shared>,
    Extension(who): Extension<guard::Who>,
    headers: HeaderMap,
    body: Result<Json<Action>, axum::extract::rejection::JsonRejection>,
) -> Result<Response, Code> {
    let session = gate.session(&who, &headers)?.to_owned();
    let Json(action) = body.map_err(|_| Code::BAD_REQUEST)?;
    // Serialize changes and account for failures even if the caller leaves during verification.
    let mut lock = gate.lock.clone().lock_owned().await;
    if matches!(&action, Action::Change { .. })
        && !lock.allowed(&session, guard::cookie(&headers, &gate.grant))
    {
        return Err(Code::FORBIDDEN);
    }
    let cookie = &gate.grant;
    let (lock, changed) = tokio::task::spawn_blocking(move || {
        let changed = lock.change(action, &session);
        (lock, changed)
    })
    .await
    .map_err(|_| ERROR)?;
    let grant = match changed {
        Err(Code::TOO_MANY_REQUESTS) => {
            let seconds = lock
                .retry_at
                .map(|until| until.saturating_duration_since(Instant::now()).as_secs() + 1)
                .unwrap_or(30);
            return Ok((
                Code::TOO_MANY_REQUESTS,
                [(header::RETRY_AFTER, seconds.to_string())],
            )
                .into_response());
        }
        result => result?,
    };
    let enabled = !matches!(lock.file, FileState::Off);
    let unlocked = !enabled || grant.is_some();
    let set = match grant {
        Some(token) => format!("{cookie}={token}; Path=/api; HttpOnly; SameSite=Strict"),
        None => format!("{cookie}=; Path=/api; HttpOnly; SameSite=Strict; Max-Age=0"),
    };
    Ok((
        [(header::SET_COOKIE, set)],
        Json(Status {
            enabled,
            unlocked,
            vault: matches!(lock.file, FileState::Vault(_)),
        }),
    )
        .into_response())
}

/// `private`: further routes that belong behind the PIN.
pub(crate) fn router(data: &Path, session: String, private: Router) -> Router {
    let lock = Lock::load(data.join("private-lock-v1.json"));
    // Never mount ServeDir for an encrypted library.
    let media = if matches!(lock.file, FileState::Vault(_)) {
        Router::new().route("/api/local/{*name}", get(vault_route))
    } else {
        crate::local_media(data)
    };
    let state = Arc::new(Gate {
        lock: Arc::new(Mutex::new(lock)),
        grant: format!("{session}_private"),
        session,
    });
    media
        .merge(crate::local_delete::router(data))
        .merge(crate::hentai::router())
        .merge(crate::hentai_tracking::router())
        .merge(private)
        .layer(from_fn_with_state(state.clone(), protect))
        .merge(
            Router::new()
                .route("/api/private-lock", get(status).post(update))
                .with_state(state),
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::guard::{Access, Via, Who};
    use serde_json::{Value, json};

    struct TestDir(PathBuf);
    impl TestDir {
        fn new() -> Self {
            let dir = std::env::temp_dir()
                .join(format!("flimmer-test-lock-{:x}", rand::random::<u128>()));
            fs::create_dir(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn pin() -> String {
        format!("{:06}", rand::random_range(0..1_000_000u32))
    }

    #[test]
    fn hub_lock_vault_markers_override_legacy_and_fail_closed() {
        for marker in [
            "private-vault-v1.marker",
            "local/vault-v1.json",
            "local/index.fv",
        ] {
            let dir = TestDir::new();
            let path = dir.0.join("private-lock-v1.json");
            let good = pin();
            fs::create_dir(dir.0.join("local")).unwrap();
            fs::write(&path, serde_json::to_vec(&Verifier::new(&good)).unwrap()).unwrap();
            fs::write(dir.0.join(marker), b"broken").unwrap();
            let mut lock = Lock::load(path.clone());
            assert!(matches!(lock.file, FileState::Vault(_)));
            assert!(!lock.allowed("one", None));
            assert!(matches!(
                lock.change(Action::Unlock { pin: good.clone() }, "one"),
                Err(ERROR)
            ));
            assert!(matches!(
                lock.change(Action::Disable { pin: good.clone() }, "one"),
                Err(Code::CONFLICT)
            ));
            assert!(matches!(
                lock.change(Action::Enable { pin: good.clone() }, "one"),
                Err(Code::CONFLICT)
            ));
            assert!(matches!(
                lock.change(
                    Action::Change {
                        pin: good,
                        new_pin: pin()
                    },
                    "one"
                ),
                Err(Code::FORBIDDEN)
            ));
            assert!(matches!(
                lock.change(
                    Action::Migrate {
                        salt: [0; 16],
                        hash: STANDARD.encode([0; 32])
                    },
                    "one"
                ),
                Err(Code::CONFLICT)
            ));
            assert!(path.exists());
            fs::remove_file(&path).unwrap();
            let lock = Lock::load(path);
            assert!(matches!(lock.file, FileState::Vault(_)));
            assert!(!lock.allowed("one", None));
        }
    }

    #[test]
    fn hub_lock_migration_restart_cooldown_and_fail_closed() {
        let dir = TestDir::new();
        let path = dir.0.join("private-lock-v1.json");
        let good = pin();
        let wrong = if good == "000000" { "111111" } else { "000000" };
        let v = Verifier::new(&good);
        let migrated = || Action::Migrate {
            salt: v.salt,
            hash: STANDARD.encode(v.hash),
        };
        let mut lock = Lock::load(path.clone());
        assert!(lock.allowed("one", None));
        assert!(lock.change(migrated(), "one").is_ok());
        assert!(!lock.allowed("one", None));
        assert!(matches!(
            lock.change(migrated(), "one"),
            Err(Code::CONFLICT)
        ));
        let grant = lock
            .change(Action::Unlock { pin: good.clone() }, "one")
            .unwrap();
        assert!(lock.allowed("one", grant.as_deref()));
        assert!(!lock.allowed("two", grant.as_deref()));
        let mut lock = Lock::load(path.clone());
        assert!(!lock.allowed("one", grant.as_deref()));
        for n in 1..=5 {
            let err = lock
                .change(Action::Disable { pin: wrong.into() }, "one")
                .err();
            assert_eq!(
                err,
                Some(if n < 5 {
                    Code::FORBIDDEN
                } else {
                    Code::TOO_MANY_REQUESTS
                })
            );
        }
        assert!(matches!(
            lock.change(Action::Unlock { pin: good }, "one"),
            Err(Code::TOO_MANY_REQUESTS)
        ));
        fs::write(&path, b"{").unwrap();
        let mut lock = Lock::load(path);
        assert!(!lock.allowed("one", grant.as_deref()));
        assert!(matches!(lock.change(migrated(), "one"), Err(ERROR)));
    }

    #[tokio::test]
    async fn hub_lock_http_controls_library_stream_metadata_and_delete() {
        let dir = TestDir::new();
        fs::create_dir(dir.0.join("local")).unwrap();
        fs::write(dir.0.join("local/library.json"), b"[]").unwrap();
        fs::write(dir.0.join("local/test.mp4"), b"test").unwrap();
        let app = router(&dir.0, "session".into(), Router::new())
            .layer(Extension(crate::hentai_tracking::Account::default()))
            .layer(Extension(Who {
                via: Via::Loopback,
                access: Some(Access::Pc),
                peer: "127.0.0.1".parse().unwrap(),
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/api", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap();
        let post = |body: Value| {
            client
                .post(format!("{base}/private-lock"))
                .header(header::COOKIE, "session=test")
                .json(&body)
        };
        let get = |path: &str, cookie: &str| {
            client
                .get(format!("{base}/{path}"))
                .header(header::COOKIE, cookie)
        };
        let good = pin();
        let status = get("private-lock", "session=test")
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(
            status,
            json!({"vault":false,"enabled":false,"unlocked":true})
        );
        let enabled = post(json!({"action":"enable","pin":good}))
            .send()
            .await
            .unwrap();
        assert_eq!(enabled.status(), Code::OK);
        let issued = enabled.headers()[header::SET_COOKIE].to_str().unwrap();
        assert!(issued.contains("HttpOnly") && issued.contains("SameSite=Strict"));
        let cookie = format!("session=test; {}", issued.split(';').next().unwrap());
        assert_eq!(
            get("local/library.json", &cookie)
                .send()
                .await
                .unwrap()
                .status(),
            Code::OK
        );
        assert_eq!(
            get("local/test.mp4", &cookie)
                .header(header::RANGE, "bytes=0-1")
                .send()
                .await
                .unwrap()
                .status(),
            Code::PARTIAL_CONTENT
        );
        assert_eq!(
            get("hentai/title/0", &cookie)
                .send()
                .await
                .unwrap()
                .status(),
            Code::BAD_REQUEST
        );
        fs::remove_file(dir.0.join("local/library.json")).unwrap();
        let missing = get("local/library.json", &cookie).send().await.unwrap();
        assert_eq!(missing.status(), Code::OK);
        assert_eq!(missing.json::<Value>().await.unwrap(), json!([]));
        assert_eq!(
            get("local/library.json", "session=test")
                .send()
                .await
                .unwrap()
                .status(),
            Code::LOCKED
        );
        let locked = post(json!({"action":"lock"})).send().await.unwrap();
        assert_eq!(
            locked.json::<Value>().await.unwrap(),
            json!({"vault":false,"enabled":true,"unlocked":false})
        );
        for path in [
            "local/library.json",
            "local/test.mp4",
            "local/test.en.vtt",
            "local/test.webp",
            "hentai/home",
            "hentai/account",
            "hentai/filters",
        ] {
            assert_eq!(
                get(path, &cookie).send().await.unwrap().status(),
                Code::LOCKED
            );
        }
        for path in ["local-delete", "hentai/account/progress"] {
            assert_eq!(
                client
                    .post(format!("{base}/{path}"))
                    .header(header::COOKIE, &cookie)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                Code::LOCKED
            );
        }
        let reopened = post(json!({"action":"unlock","pin":good}))
            .send()
            .await
            .unwrap();
        assert_eq!(reopened.status(), Code::OK);
        assert_eq!(
            get("local/test.mp4", &cookie)
                .send()
                .await
                .unwrap()
                .status(),
            Code::LOCKED
        );
        let off = post(json!({"action":"disable","pin":good}))
            .send()
            .await
            .unwrap();
        assert_eq!(
            off.json::<Value>().await.unwrap(),
            json!({"vault":false,"enabled":false,"unlocked":true})
        );
        assert_eq!(
            get("local/test.mp4", "session=test")
                .send()
                .await
                .unwrap()
                .status(),
            Code::OK
        );
        server.abort();
    }
}

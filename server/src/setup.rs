//! First-run setup and app-level settings that live next to the data, not in the install folder:
//! the TMDB token (stored in SQLite, never sent back to the UI), the "onboarding done" flag, the UI preferences,
//! the imported WireGuard file, cache sizes, opening fixed help pages in the system browser and a full reset.

use std::{path::Path as FsPath, sync::Arc};

use axum::{
    Json, Router,
    body::Bytes,
    extract::State,
    http::StatusCode,
    routing::{delete, get, post, put},
};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    lists::{LISTS_MAX, ListExport},
    api::{AppState, St},
    db::{Db, Table},
    error::{ApiError, ApiResult},
    paths,
    tmdb::TokenProblem,
    torrent, wg,
};

const TOKEN_KEY: &str = "tmdb_token";
const SETUP_KEY: &str = "setup";
pub(crate) const PREFS_KEY: &str = "prefs";

/// The region set in the preferences ("CH"); `None` while it is automatic.
pub(crate) fn chosen_region(db: &Db) -> Option<String> {
    let v: Value = serde_json::from_str(&db.blob_get(Table::Settings, PREFS_KEY).ok()??).ok()?;
    v.get("region")?.as_str().filter(|r| r.len() == 2 && r.bytes().all(|b| b.is_ascii_uppercase())).map(str::to_owned)
}
/// UI preferences are a small object; anything bigger is not from the UI.
pub(crate) const PREFS_MAX: usize = 16 * 1024;
/// A WireGuard file is a few hundred bytes.
const VPN_MAX: usize = 8 * 1024;

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/setup", get(status))
        .route("/api/setup/tmdb", put(token_put))
        .route("/api/setup/done", post(done))
        .route("/api/setup/vpn", put(vpn_put).delete(vpn_delete))
        .route("/api/setup/open", post(open_page))
        .route("/api/setup/clipboard", post(clipboard))
        .route("/api/setup/reset", post(reset))
        .route("/api/prefs", get(prefs_get).put(prefs_put))
        .route("/api/export", post(export))
        .route("/api/import", post(import))
        .route("/api/maintenance", get(maintenance))
        .route("/api/maintenance/cache", delete(cache_clear))
        .with_state(state)
}

/// The stored token, if any.
pub fn stored_token(db: &Db) -> Option<String> {
    db.blob_get(Table::Settings, TOKEN_KEY).ok().flatten().filter(|t| !t.trim().is_empty())
}

pub fn store_token(db: &Db, token: &str) -> ApiResult<()> {
    db.blob_put(Table::Settings, TOKEN_KEY, token)
}

/// For installs that were working before the first-run flow existed: onboarding done, tour seen.
pub fn mark_set_up(db: &Db) {
    let _ = db.blob_put(Table::Settings, SETUP_KEY, &json!({ "onboarded": true }).to_string());
    if db.blob_get(Table::Settings, PREFS_KEY).ok().flatten().is_none() {
        let _ = db.blob_put(Table::Settings, PREFS_KEY, &json!({ "tourDone": true }).to_string());
    }
}

fn onboarded(db: &Db) -> bool {
    db.blob_get(Table::Settings, SETUP_KEY)
        .ok()
        .flatten()
        .and_then(|d| serde_json::from_str::<Value>(&d).ok())
        .and_then(|v| v.get("onboarded").and_then(Value::as_bool))
        .unwrap_or(false)
}

/// Default download folders for a fresh install: `Videos\Flimmer\Filme|Serien` of the current user.
pub(crate) fn default_download_dirs() -> (String, String) {
    let base = crate::host::get().map(|h| h.media_dir.clone()).unwrap_or_else(|| {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(|p| FsPath::new(&p).join("Videos").join("Flimmer"))
            .unwrap_or_else(|| paths::data().join("Downloads"))
    });
    let s = |name: &str| base.join(name).to_string_lossy().into_owned();
    (s("Filme"), s("Serien"))
}

/// `GET /api/setup`: what the first-run flow needs. The token itself never leaves the server.
async fn status(State(st): St) -> ApiResult<Json<Value>> {
    let (movies, series) = default_download_dirs();
    Ok(Json(json!({
        "tmdb": if st.tmdb.has_token() { "set" } else { "missing" },
        "onboarded": onboarded(&st.db),
        "vpn_file": paths::vpn_file().is_file(),
        "version": env!("CARGO_PKG_VERSION"),
        "locale": crate::clip::system_locale(),
        "defaults": { "movies_dir": movies, "series_dir": series },
    })))
}

#[derive(Deserialize)]
struct TokenBody {
    token: String,
}

/// Rough shape check before asking TMDB: the short API key or the long read access token.
pub(crate) fn token_shape(token: &str) -> Result<(), (&'static str, &'static str)> {
    if crate::tmdb::is_short_key(token) {
        return Ok(());
    }
    let jwt = token.split('.').count() == 3
        && token.len() >= 100
        && token.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b));
    if !jwt {
        return Err(("format", "this does not look like a TMDB key"));
    }
    Ok(())
}

fn coded(status: StatusCode, code: &'static str, message: &str) -> (StatusCode, Json<Value>) {
    (status, Json(json!({ "error": message, "code": code })))
}

/// `PUT /api/setup/tmdb {token}`: checks the token with TMDB and only stores it when TMDB accepts it.
async fn token_put(State(st): St, Json(body): Json<TokenBody>) -> Result<StatusCode, (StatusCode, Json<Value>)> {
    // Pasted tokens often come with spaces or line breaks around (or inside) them.
    let token: String = body.token.chars().filter(|c| !c.is_whitespace()).collect();
    if let Err((code, msg)) = token_shape(&token) {
        return Err(coded(StatusCode::BAD_REQUEST, code, msg));
    }
    match st.tmdb.try_token(&token).await {
        Ok(()) => {}
        Err(TokenProblem::Rejected) => return Err(coded(StatusCode::UNPROCESSABLE_ENTITY, "rejected", "TMDB does not accept this token")),
        Err(TokenProblem::Unreachable) => return Err(coded(StatusCode::BAD_GATEWAY, "unreachable", "TMDB is not reachable")),
    }
    store_token(&st.db, &token).map_err(|_| coded(StatusCode::INTERNAL_SERVER_ERROR, "store", "could not save the token"))?;
    st.tmdb.set_token(token);
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /api/setup/done`: the first-run flow is finished (it does not show again on its own).
async fn done(State(st): St) -> ApiResult<StatusCode> {
    st.db.blob_put(Table::Settings, SETUP_KEY, &json!({ "onboarded": true }).to_string())?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct VpnBody {
    text: String,
}

/// Points the torrent settings at `path` (keeps folders and upload limit).
async fn use_vpn_file(st: &Arc<AppState>, path: &FsPath) -> ApiResult<()> {
    let mut s = torrent::load_settings(st)?;
    s.vpn_config = path.to_string_lossy().into_owned();
    let body = serde_json::to_vec(&s).map_err(|_| ApiError::internal("could not encode settings"))?;
    torrent::settings_put(State(st.clone()), Bytes::from(body)).await.map(|_| ())
}

/// `PUT /api/setup/vpn {text}`: imports a WireGuard file into Flimmer's data folder.
/// The content is checked, written and never echoed; errors never quote it.
async fn vpn_put(State(st): St, Json(body): Json<VpnBody>) -> ApiResult<StatusCode> {
    if body.text.len() > VPN_MAX {
        return Err(ApiError::bad_request("this is not a WireGuard file (too large)"));
    }
    wg::WgConfig::parse(&body.text).map_err(ApiError::bad_request)?;
    let file = paths::vpn_file();
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|_| ApiError::internal("cannot create the VPN folder"))?;
    }
    std::fs::write(&file, body.text.as_bytes()).map_err(|_| ApiError::internal("cannot save the VPN file"))?;
    // A running tunnel still uses the old keys: close it, the next torrent opens a new one.
    st.torrents.vpn.down();
    use_vpn_file(&st, &file).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `DELETE /api/setup/vpn`: removes the imported file; torrents stay off until a new one is imported.
async fn vpn_delete(State(st): St) -> ApiResult<StatusCode> {
    let file = paths::vpn_file();
    if file.is_file() {
        std::fs::remove_file(&file).map_err(|_| ApiError::internal("cannot remove the VPN file"))?;
    }
    st.torrents.vpn.down();
    use_vpn_file(&st, &file).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct OpenBody {
    page: String,
    /// Only for `anilist_login`: the number AniList gave the user's own client.
    client: Option<u32>,
}

/// Fixed pages only: the UI can not make Flimmer open arbitrary addresses.
fn page_url(page: &str) -> Option<&'static str> {
    Some(match page {
        "tmdb_signup" => "https://www.themoviedb.org/signup",
        "tmdb_api" => "https://www.themoviedb.org/settings/api",
        "proton_wireguard" => "https://account.protonvpn.com/downloads",
        "proton_help" => "https://protonvpn.com/support/wireguard-configurations",
        // Licenses and sources of what Flimmer ships (settings, "Über Flimmer").
        "anilist_client" => "https://anilist.co/settings/developer",
        "tmdb" => "https://www.themoviedb.org/",
        "ffmpeg" => "https://www.gyan.dev/ffmpeg/builds/",
        "ffmpeg_source" => "https://github.com/FFmpeg/FFmpeg",
        "ubol" => "https://github.com/uBlockOrigin/uBOL-home",
        "librqbit" => "https://github.com/ikatson/rqbit",
        "boringtun" => "https://github.com/cloudflare/boringtun",
        "hlsjs" => "https://github.com/video-dev/hls.js",
        "tork" => "https://github.com/melqtx/tork",
        // Where extension authors send a manifest from the builder.
        "flimmer_extensions" => "https://github.com/Lampe332/flimmer-extensions",
        _ => return None,
    })
}

/// `POST /api/setup/clipboard {kind, seen?}`: a copied key or link the open page waits for, see `clip`.
/// Only the window on the PC gets here (`guard::device_allowed` has no line for it).
async fn clipboard(Json(ask): Json<crate::clip::Ask>) -> ApiResult<Json<crate::clip::Answer>> {
    tokio::task::spawn_blocking(move || crate::clip::answer(&ask)).await.map(Json).map_err(|_| ApiError::internal("clipboard"))
}

/// `POST /api/setup/open {page}`: opens a help page in the system browser (the app window has no tabs).
async fn open_page(Json(body): Json<OpenBody>) -> ApiResult<StatusCode> {
    let url = match (body.page.as_str(), body.client) {
        ("anilist_login", Some(id)) => format!("https://anilist.co/api/v2/oauth/authorize?client_id={id}&response_type=token"),
        (page, _) => page_url(page).ok_or_else(|| ApiError::bad_request("unknown page"))?.to_owned(),
    };
    open_url(&url).map_err(|_| ApiError::internal("cannot open the browser"))?;
    Ok(StatusCode::NO_CONTENT)
}

fn open_url(url: &str) -> std::io::Result<()> {
    if let Some(host) = crate::host::get() {
        return (host.open)(url, None).map_err(std::io::Error::other);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // No shell involved: the URL goes straight to the default handler.
        std::process::Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", url])
            .creation_flags(0x0800_0000)
            .spawn()
            .map(|_| ())
    }
    #[cfg(not(windows))]
    {
        std::process::Command::new("xdg-open").arg(url).spawn().map(|_| ())
    }
}

/// `GET /api/prefs`: the UI preferences object (`{}` before the first save). Read through the same schema as a save,
/// so a value stored before a rule got stricter (an accent of any length) does not come back.
async fn prefs_get(State(st): St) -> ApiResult<Json<Value>> {
    let v = match st.db.blob_get(Table::Settings, PREFS_KEY)?.and_then(|d| serde_json::from_str::<Value>(&d).ok()) {
        Some(Value::Object(m)) => Value::Object(known_prefs(m)),
        _ => json!({}),
    };
    Ok(Json(v))
}

/// What a stored preference may look like; the keys mirror `cleanPrefs` in web/src/lib/prefs.ts.
#[derive(Clone, Copy)]
enum PrefKind {
    Bool,
    Num,
    Str,
    StrOrNull,
    List,
    Map,
    /// A string from a fixed list (an accent name, not free text).
    OneOf(&'static [&'static str]),
}

/// The accent names the web client knows (`ACCENTS` in web/src/lib/prefs.ts).
const ACCENTS: &[&str] = &["amber", "rose", "mint", "sky", "violet", "red", "green", "white"];

const PREF_KEYS: &[(&str, PrefKind)] = {
    use PrefKind::*;
    &[
        ("lang", StrOrNull),
        ("accent", OneOf(ACCENTS)),
        ("reduceMotion", Bool),
        ("start", Str),
        ("autoNext", Bool),
        ("autoNextSeconds", Num),
        ("subLang", StrOrNull),
        ("audioLang", StrOrNull),
        ("volume", Num),
        ("rememberVolume", Bool),
        ("autoFullscreen", Bool),
        ("hideFailed", Bool),
        ("tourDone", Bool),
        ("torrentFilter", Map),
        ("torrentMode", Str),
        ("videoFit", Str),
        ("subLook", Map),
        ("vivid", Bool),
        ("subFallback", StrOrNull),
        ("mediaKeys", Bool),
        ("videoQuality", Num),
        ("preferNoAds", Bool),
        ("seekStep", Num),
        ("speed", Num),
        ("resumeBack", Num),
        ("skipIntro", Bool),
        ("skipRecap", Bool),
        ("skipCredits", Bool),
        ("stillWatching", Num),
        ("hideControls", Num),
        ("wheel", Str),
        ("tilt", Bool),
        ("ambient", Bool),
        ("cardSize", Str),
        ("textSize", Num),
        ("preview", Str),
        ("homeRows", List),
        ("homeHidden", List),
        ("spoiler", Bool),
        ("region", Str),
        ("services", List),
        ("advanced", Bool),
    ]
};

/// Only known keys with the right type; everything else is dropped.
pub(crate) fn known_prefs(m: serde_json::Map<String, Value>) -> serde_json::Map<String, Value> {
    m.into_iter()
        .filter(|(k, v)| {
            PREF_KEYS.iter().any(|(name, kind)| {
                name == k
                    && match kind {
                        PrefKind::Bool => v.is_boolean(),
                        PrefKind::Num => v.is_number(),
                        PrefKind::Str => v.is_string(),
                        PrefKind::StrOrNull => v.is_string() || v.is_null(),
                        PrefKind::List => v.is_array(),
                        PrefKind::Map => v.is_object(),
                        PrefKind::OneOf(names) => v.as_str().is_some_and(|s| names.contains(&s)),
                    }
            })
        })
        .collect()
}

/// The new stored object: `incoming` merged over `stored`. `None` when the body holds no known setting at all
/// (so `{"a":1}` cannot wipe everything); `{}` is a valid no-op.
fn merge_prefs(stored: Option<Value>, incoming: Value) -> Option<Value> {
    let Value::Object(incoming) = incoming else { return None };
    let empty = incoming.is_empty();
    let incoming = known_prefs(incoming);
    if incoming.is_empty() && !empty {
        return None;
    }
    let mut out = match stored {
        Some(Value::Object(m)) => known_prefs(m),
        _ => serde_json::Map::new(),
    };
    out.extend(incoming);
    Some(Value::Object(out))
}

/// The UI language a device chose last (`es`, `de` …), as a TMDB language before the first request names one.
pub(crate) fn stored_language(db: &crate::db::Db) -> Option<String> {
    let v = db.blob_get(Table::Settings, PREFS_KEY).ok()??;
    let v: Value = serde_json::from_str(&v).ok()?;
    v.get("lang")?.as_str().filter(|l| crate::tmdb::valid_language(l)).map(str::to_string)
}

/// `PUT /api/prefs`: stores the UI preferences. They live here (not only in the browser storage) so they survive
/// a port change and are part of export/import. Known keys are merged into what is stored; a body without any
/// known setting is refused.
async fn prefs_put(State(st): St, body: Bytes) -> ApiResult<StatusCode> {
    if body.len() > PREFS_MAX {
        return Err(ApiError::bad_request("prefs are too large"));
    }
    let v: Value = serde_json::from_slice(&body).map_err(|_| ApiError::bad_request("prefs must be JSON"))?;
    if !v.is_object() {
        return Err(ApiError::bad_request("prefs must be a JSON object"));
    }
    // One step, so a merge from another device cannot slip in between reading and writing.
    let known = st.db.write(|conn| {
        let stored = crate::sync::stored_prefs(conn)?;
        let Some(merged) = merge_prefs(stored.clone(), v) else { return Ok(false) };
        crate::sync::save_prefs(conn, stored.as_ref(), &merged)?;
        Ok(true)
    })?;
    if !known {
        return Err(ApiError::bad_request("prefs hold no known setting"));
    }
    Ok(StatusCode::NO_CONTENT)
}

const EXPORT_KIND: &str = "flimmer-settings";
/// The newest export format this build reads.
const EXPORT_VERSION: u64 = 1;
/// More titles than anyone keeps for later; a file with more is not an export.
const IMPORT_WATCHLIST_MAX: usize = 5000;

/// Everything "Exportieren" writes: preferences, source and torrent settings (folders, upload; not the VPN
/// file) and the watchlist. Never the TMDB token or VPN keys.
fn export_value(st: &Arc<AppState>) -> ApiResult<Value> {
    let prefs = match st.db.blob_get(Table::Settings, PREFS_KEY)?.and_then(|d| serde_json::from_str::<Value>(&d).ok()) {
        Some(Value::Object(m)) => Some(Value::Object(known_prefs(m))),
        _ => None,
    };
    let scan = crate::scan::load_settings(st)?;
    let tor = torrent::load_settings(st)?;
    Ok(json!({
        "kind": EXPORT_KIND,
        "version": EXPORT_VERSION,
        "app_version": env!("CARGO_PKG_VERSION"),
        "prefs": prefs.unwrap_or_else(|| json!({})),
        "sources": scan,
        "torrents": { "movies_dir": tor.movies_dir, "series_dir": tor.series_dir, "upload_kbps": tor.upload_kbps },
        "watchlist": st.db.list()?,
        "lists": st.db.lists_export()?,
    }))
}

/// A free file name like `Flimmer-Einstellungen-2026-11-20.json` (then `-2`, `-3` …) in `dir`.
fn export_path(dir: &FsPath) -> std::path::PathBuf {
    let day = crate::scan::iso(crate::db::now_ms());
    let day = day.get(..10).unwrap_or("export");
    (1..1000)
        .map(|n| if n == 1 { format!("Flimmer-Einstellungen-{day}.json") } else { format!("Flimmer-Einstellungen-{day}-{n}.json") })
        .map(|name| dir.join(name))
        .find(|p| !p.exists())
        .unwrap_or_else(|| dir.join(format!("Flimmer-Einstellungen-{day}.json")))
}

/// Where exports go: the app's media folder on Android, the user's Downloads folder on Windows.
pub(crate) fn export_dir() -> std::path::PathBuf {
    crate::host::get().map(|h| h.media_dir.clone()).filter(|d| d.is_dir()).unwrap_or_else(|| {
        std::env::var_os("USERPROFILE").map(|p| FsPath::new(&p).join("Downloads")).filter(|d| d.is_dir()).unwrap_or_else(paths::data)
    })
}

/// `POST /api/export`: writes the export into the user's Downloads folder and answers with its path.
/// (A browser download inside the app window would land somewhere the user does not see.)
async fn export(State(st): St) -> ApiResult<Json<Value>> {
    let value = export_value(&st)?;
    let path = export_path(&export_dir());
    let text = serde_json::to_string_pretty(&value).map_err(|_| ApiError::internal("could not encode the export"))?;
    std::fs::write(&path, text).map_err(|_| ApiError::internal("cannot write the export file"))?;
    Ok(Json(json!({ "path": path.to_string_lossy() })))
}

/// `POST /api/import`: applies an export. Each part is checked like its own settings call; the watchlist is merged.
async fn import(State(st): St, body: Bytes) -> ApiResult<Json<Value>> {
    let v: Value = serde_json::from_slice(&body).map_err(|_| ApiError::bad_request("this is not a Flimmer export (no JSON)"))?;
    if v.get("kind").and_then(Value::as_str) != Some(EXPORT_KIND) {
        return Err(ApiError::bad_request("this is not a Flimmer export"));
    }
    if !v.get("version").and_then(Value::as_u64).is_some_and(|n| (1..=EXPORT_VERSION).contains(&n)) {
        return Err(ApiError::bad_request("this export comes from a newer Flimmer"));
    }
    // Check the whole file before anything is applied: a damaged file changes nothing.
    let shape_ok = ["prefs", "sources", "torrents"].iter().all(|k| v.get(k).is_none_or(Value::is_object))
        && v.get("watchlist").is_none_or(|w| w.as_array().is_some_and(|a| a.len() <= IMPORT_WATCHLIST_MAX));
    let lists = import_lists(&v)?;
    if !shape_ok {
        return Err(ApiError::bad_request("this export file is damaged"));
    }
    let mut watchlist = Vec::new();
    for item in v.get("watchlist").and_then(Value::as_array).into_iter().flatten() {
        let mut item: crate::model::Item =
            serde_json::from_value(item.clone()).map_err(|_| ApiError::bad_request("the watchlist in this file is damaged"))?;
        item.clean();
        watchlist.push(item);
    }
    st.db.lists_import(&lists)?;
    if let Some(prefs) = v.get("prefs").filter(|p| p.is_object()) {
        prefs_put(State(st.clone()), Bytes::from(prefs.to_string())).await?;
    }
    if let Some(sources) = v.get("sources") {
        crate::scan::settings_put(State(st.clone()), Bytes::from(sources.to_string())).await?;
    }
    if let Some(t) = v.get("torrents") {
        let mut s = torrent::load_settings(&st)?;
        let text = |k: &str| t.get(k).and_then(Value::as_str).map(str::to_owned);
        s.movies_dir = text("movies_dir").unwrap_or(s.movies_dir);
        s.series_dir = text("series_dir").unwrap_or(s.series_dir);
        s.upload_kbps = t.get("upload_kbps").and_then(Value::as_u64).map_or(s.upload_kbps, |n| n.min(u32::MAX as u64) as u32);
        let body = serde_json::to_vec(&s).map_err(|_| ApiError::internal("could not encode settings"))?;
        torrent::settings_put(State(st.clone()), Bytes::from(body)).await?;
    }
    for item in &watchlist {
        st.db.put(item)?;
    }
    Ok(Json(json!({ "watchlist": watchlist.len(), "lists": lists.len() })))
}

/// The own lists of an export; files from before Flimmer had them carry none.
fn import_lists(v: &Value) -> ApiResult<Vec<ListExport>> {
    let damaged = || ApiError::bad_request("the lists in this file are damaged");
    let Some(lists) = v.get("lists") else { return Ok(Vec::new()) };
    let lists: Vec<ListExport> = Deserialize::deserialize(lists).map_err(|_| damaged())?;
    if lists.len() > LISTS_MAX {
        return Err(damaged());
    }
    lists.into_iter().map(|l| l.checked().ok_or_else(damaged)).collect()
}

/// Where the browser caches lie: the host's own (Android) or the desktop profiles under `data/webview`.
fn webview_dir() -> std::path::PathBuf {
    crate::host::get().map_or_else(|| paths::data().join("webview"), |h| h.browser_cache_dir.clone())
}

/// `GET /api/maintenance`: sizes of what "Cache leeren" removes, and where the data lives.
async fn maintenance() -> Json<Value> {
    let data = paths::data();
    Json(json!({
        "stream_cache_bytes": paths::dir_size(&data.join("cache")),
        // Browser profiles: the app's own browser cache on a host that has one (Android), else both desktop
        // profiles (the window and the source search). What really lies on the disk.
        "webview_bytes": paths::dir_size(&webview_dir()),
        "data_dir": data.to_string_lossy(),
    }))
}

/// `DELETE /api/maintenance/cache`: stream cache (files in use stay), saved scan results, the TMDB cache and the
/// browser caches of the app's windows (cookies and stored settings stay).
async fn cache_clear(State(st): St) -> ApiResult<Json<Value>> {
    let data = paths::data();
    st.tmdb.clear_cache();
    st.tmdb.cleared().await;
    let left = paths::clear_dir(&data.join("cache"));
    for table in [Table::Scans, Table::Streams] {
        st.db.blob_prune(table, i64::MAX)?;
    }
    if let Some(host) = crate::host::get() {
        // A host with its own browser (Android) clears it at once; nothing holds a profile open there.
        (host.clear_browser)().map_err(ApiError::internal)?;
    }
    if let Some(sniffer) = &st.sniffer {
        sniffer.clear_cache().await;
    }
    Ok(Json(json!({ "stream_cache_bytes": left, "webview_bytes": paths::dir_size(&webview_dir()) })))
}

#[derive(Deserialize)]
struct ResetBody {
    confirm: String,
}

/// Tables a reset empties. `torrents` stays: downloads keep running and their files stay on disk.
const RESET_TABLES: &[&str] = &[
    "watchlist",
    "lists",
    "list_items",
    "prefs_sync",
    "progress",
    "history",
    "settings",
    "scans",
    "streams",
    "provider_health",
];

/// `POST /api/setup/reset {confirm:"reset"}`: back to a fresh install (token, preferences, watchlist, history,
/// progress, settings and the VPN file are gone; downloads and their files stay).
async fn reset(State(st): St, account: Option<axum::Extension<crate::hentai_tracking::Account>>, Json(body): Json<ResetBody>) -> ApiResult<StatusCode> {
    if body.confirm != "reset" {
        return Err(ApiError::bad_request("confirm must be 'reset'"));
    }
    // A second connection on the same file: the data layer has no "delete everything" and does not need one.
    let conn = rusqlite::Connection::open(paths::data().join("flimmer.db")).map_err(|_| ApiError::internal("cannot open the database"))?;
    conn.busy_timeout(std::time::Duration::from_secs(5)).map_err(|_| ApiError::internal("cannot open the database"))?;
    let sql: String = RESET_TABLES.iter().map(|t| format!("DELETE FROM {t};")).collect();
    let private = crate::hentai_lists::wipe_sql();
    conn.execute_batch(&format!("BEGIN;{sql}{private}COMMIT;")).map_err(|_| ApiError::internal("could not reset the data"))?;
    let _ = std::fs::remove_file(paths::vpn_file());
    st.torrents.vpn.down();
    if let Some(axum::Extension(account)) = account { account.disconnect().await; }
    st.tmdb.set_token(String::new());
    // The phone mode and its paired devices were in the settings table too.
    st.guard.forget_all();
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_in_an_import_file_are_checked_first() {
        let title = json!({"id": 1, "type": "movie", "title": "A", "year": null, "poster": null, "backdrop": null, "rating": null, "overview": ""});
        let list = json!({"uid": "a".repeat(32), "name": "Abend", "items": [title]});
        assert!(import_lists(&json!({"watchlist": []})).unwrap().is_empty(), "older exports have no lists");
        assert_eq!(import_lists(&json!({"lists": [list.clone()]})).unwrap().len(), 1);
        for bad in [json!({}), json!([{"uid": "a", "name": "x", "items": []}]), json!([{"name": "x"}]), json!(vec![list; LISTS_MAX + 1])] {
            assert!(import_lists(&json!({ "lists": bad })).is_err());
        }
        assert!(["lists", "list_items", "prefs_sync"].iter().all(|t| RESET_TABLES.contains(t)));
    }

    #[test]
    fn prefs_schema() {
        let stored = json!({"accent": "red", "volume": 0.5, "lang": "es"});
        // nonsense never replaces the stored settings
        assert!(merge_prefs(Some(stored.clone()), json!({"a": 1})).is_none());
        assert!(merge_prefs(Some(stored.clone()), json!({"accent": 5})).is_none());
        assert!(merge_prefs(Some(stored.clone()), json!([1])).is_none());
        // known keys merge, unknown and wrongly typed ones are dropped
        let m = merge_prefs(Some(stored.clone()), json!({"tilt": false, "a": 1, "volume": "loud"})).unwrap();
        assert_eq!(m, json!({"accent": "red", "volume": 0.5, "lang": "es", "tilt": false}));
        assert_eq!(merge_prefs(Some(stored.clone()), json!({})).unwrap(), stored);
        assert_eq!(merge_prefs(None, json!({"lang": null})).unwrap(), json!({"lang": null}));
    }

    /// P-S-03: the accent is a known name, never free text of any length.
    #[test]
    fn accent_is_a_known_name() {
        let stored = json!({"accent": "red", "volume": 0.5, "lang": "es"});
        assert!(merge_prefs(Some(stored.clone()), json!({"accent": "x".repeat(5000)})).is_none());
        assert!(merge_prefs(Some(stored.clone()), json!({"accent": "#ff0000"})).is_none());
        let m = merge_prefs(Some(stored.clone()), json!({"accent": "y".repeat(5000), "tilt": true})).unwrap();
        assert_eq!(m["accent"], "red");
        assert_eq!(merge_prefs(Some(stored.clone()), json!({"accent": "mint"})).unwrap()["accent"], "mint");
    }

    #[test]
    fn prefs_keys_match_the_web_client() {
        let src = include_str!("../../web/src/lib/prefs.ts");
        let body = &src[src.find("function cleanPrefs").expect("cleanPrefs")..];
        let web: std::collections::BTreeSet<&str> = body
            .lines()
            .take_while(|l| *l != "}")
            .filter_map(|l| l.strip_prefix("    ")?.split_once(": ").map(|(k, _)| k))
            .filter(|k| k.chars().all(|c| c.is_ascii_alphanumeric()))
            .collect();
        let server: std::collections::BTreeSet<&str> = PREF_KEYS.iter().map(|(k, _)| *k).collect();
        assert_eq!(web, server);
        let line = src.lines().find(|l| l.starts_with("export const ACCENTS")).expect("ACCENTS");
        let web: Vec<&str> = line.split('\'').skip(1).step_by(2).collect();
        assert_eq!(web, ACCENTS);
    }

    #[test]
    fn token_shapes() {
        let jwt = format!("eyJhbGciOiJIUzI1NiJ9.{}.{}", "a".repeat(120), "b-_c".repeat(10));
        assert!(token_shape(&jwt).is_ok());
        assert!(token_shape("0123456789abcdef0123456789ABCDEF").is_ok());
        assert_eq!(token_shape("0123456789abcdef0123456789ABCDEFa").unwrap_err().0, "format");
        assert_eq!(token_shape("hello").unwrap_err().0, "format");
        assert_eq!(token_shape(&format!("{jwt}<script>")).unwrap_err().0, "format");
    }

    #[test]
    fn only_fixed_pages_open() {
        assert!(page_url("tmdb_api").is_some_and(|u| u.starts_with("https://www.themoviedb.org/")));
        assert!(page_url("https://evil.example").is_none());
        assert!(page_url("").is_none());
    }

    #[test]
    fn reset_keeps_downloads() {
        assert!(!RESET_TABLES.contains(&"torrents"));
        assert!(RESET_TABLES.contains(&"settings"));
    }
}

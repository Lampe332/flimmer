use std::{collections::HashMap, sync::Arc};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{Path, Query, State},
    http::StatusCode,
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use futures_util::StreamExt;
use serde_json::{Value, json};

use crate::{
    autodl, concepts, known,
    db::Db,
    play, progress, reco,
    scan::{self, Scans},
    sniff::Sniffer,
    stream::{self, Streams},
    subs,
    error::{ApiError, ApiResult},
    model::{self, Details, Genre, Item, MediaType, Page, SeasonDetails},
    tmdb::{TTL_LIST, TTL_TITLE, Tmdb},
    search::{self, SearchPage},
    torrent, tracker, tsearch, vpn,
};

/// A stream website: an installed, enabled stream-provider extension (`id` is the extension id).
#[derive(Debug, Deserialize)]
pub struct Provider {
    #[serde(default)]
    pub lookup: Option<crate::stream_lookup::Lookup>,
    pub id: String,
    pub name: String,
    pub no_ads: bool,
    /// Empty: no movies here, the provider is left out of movie scans.
    #[serde(default)]
    pub movie: String,
    /// Empty: no TV shows here, the provider is left out of TV scans.
    #[serde(default)]
    pub tv: String,
}

impl From<crate::extensions::StreamProvider> for Provider {
    fn from(p: crate::extensions::StreamProvider) -> Self {
        Self { id: p.id, name: p.name, no_ads: p.data.no_ads, lookup: p.data.lookup, movie: p.data.movie, tv: p.data.tv }
    }
}

/// Fills a provider URL template; `None` when it is empty or needs an IMDb id that is missing.
pub(crate) fn provider_url(template: &str, tmdb: u64, imdb: Option<&str>, episode: Option<(u32, u32)>) -> Option<String> {
    if template.is_empty() {
        return None;
    }
    let mut url = template.replace("{tmdb}", &tmdb.to_string());
    if url.contains("{imdb}") {
        url = url.replace("{imdb}", imdb?);
    }
    if let Some((s, e)) = episode {
        url = url.replace("{s}", &s.to_string()).replace("{e}", &e.to_string());
    }
    Some(url)
}

impl AppState {
    /// The stream websites, read from the installed extensions on every call: an install, update, removal or
    /// switch takes effect at once.
    pub fn providers(&self) -> Vec<Provider> {
        self.extensions.installed_stream_providers().into_iter().map(Provider::from).collect()
    }
}

pub struct AppState {
    pub tmdb: Arc<Tmdb>,
    pub db: Db,
    /// Only present inside the desktop app.
    pub sniffer: Option<Arc<dyn Sniffer>>,
    pub scans: Scans,
    pub streams: Streams,
    pub torrents: Arc<crate::torrent::Torrents>,
    pub autodl: autodl::JobState,
    pub guard: crate::guard::Guard,
    /// Well-known titles for spelling fixes in search; empty until loaded.
    pub known: Arc<crate::known::Known>,
    /// The app's link to Flimmer on the PC (`sync_client.rs`); idle while not connected.
    pub sync_client: crate::sync_client::Client,
    /// Installed marketplace extensions (`extensions.rs`).
    pub extensions: crate::extensions::Extensions,
    /// New versions of Flimmer itself (`update.rs`).
    pub update: crate::update::Update,
}

pub(crate) type St = State<Arc<AppState>>;
pub(crate) type Params = Query<HashMap<String, String>>;

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/status", get(status))
        .route("/api/home", get(home))
        .route("/api/list/{type}/{list}", get(list))
        .route("/api/genres/{type}", get(genres))
        .route("/api/search", get(search))
        .route("/api/title/{type}/{id}", get(title))
        .route("/api/title/{type}/{id}/season/{n}", get(season))
        .route("/api/person/{id}", get(person))
        .route("/api/sources/{type}/{id}", get(sources))
        .route("/api/segments/{type}/{id}", get(crate::segments::get))
        .route("/api/intro/learn", get(crate::detect::learn_status).post(crate::detect::learn).delete(crate::detect::learn_stop))
        .route("/api/intro/settings", get(crate::detect::settings_get).put(crate::detect::settings_put))
        .route("/api/watchlist", get(watchlist_list))
        .route("/api/watchlist/{type}/{id}", axum::routing::put(watchlist_put).delete(watchlist_delete))
        .route("/api/likes", get(reco::likes_list))
        .route("/api/likes/{type}/{id}", axum::routing::put(reco::like_put).delete(reco::like_delete))
        .route("/api/dismissed", get(reco::dismissed_list))
        .route("/api/dismissed/{type}/{id}", axum::routing::put(reco::dismiss_put).delete(reco::dismiss_delete))
        .route("/api/recommendations", get(reco::recommendations))
        .route("/api/caps", get(scan::caps))
        .route("/api/scan/{type}/{id}", get(scan::get).post(scan::start).delete(scan::stop))
        .route("/api/stream/{id}/master.m3u8", get(stream::master))
        .route("/api/stream/{id}/file", get(stream::file))
        .route("/api/stream/{id}/r", get(stream::resource))
        .route("/api/stream/{id}/prefetch", axum::routing::post(stream::prefetch))
        .route("/api/stream/{id}/buffer", get(stream::buffer))
        .route("/api/stream/{id}/shift", get(stream::shift_probe))
        .route("/api/stream/{id}", axum::routing::delete(stream::delete))
        .route("/api/settings", get(scan::settings_get).put(scan::settings_put))
        .route("/api/providers", get(scan::providers_list))
        .route("/api/progress/{type}/{id}", get(progress::of_title).put(progress::put))
        .route("/api/watched/{type}/{id}", axum::routing::put(progress::watched).delete(progress::unwatched))
        .route("/api/continue", get(progress::continue_list))
        .route("/api/continue/{type}/{id}", axum::routing::delete(progress::continue_hide))
        .route("/api/history", get(progress::history).delete(progress::history_clear))
        .route("/api/history/stats", get(progress::history_stats))
        .route("/api/history/settings", get(progress::history_settings_get).put(progress::history_settings_put))
        .route("/api/history/{entry}", axum::routing::delete(progress::history_delete))
        .route("/api/new-episodes", get(progress::new_episodes))
        .route("/api/vpn", get(vpn::status))
        .route("/api/vpn/kill", post(vpn::kill))
        .route("/api/vpn/release", post(vpn::release))
        .route("/api/torrents", get(torrent::list))
        .route("/api/torrents/search", get(tsearch::free))
        .route("/api/torrents/sources", get(tsearch::list_sources))
        .route("/api/torrents/start", post(torrent::start))
        .route("/api/torrents/settings", get(torrent::settings_get).put(torrent::settings_put))
        .route("/api/torrents/announce", get(tracker::shim))
        .route("/api/torrents/events", get(torrent::events))
        .route("/api/torrents/local/{type}/{id}", get(torrent::local))
        .route("/api/autodl/rules", get(autodl::list))
        .route("/api/autodl/rules/{type}/{id}", axum::routing::put(autodl::put).delete(autodl::delete))
        .route("/api/autodl/history", get(autodl::history))
        .route("/api/autodl/history/{key}", axum::routing::delete(autodl::history_delete))
        .route("/api/autodl/run", post(autodl::run))
        .route("/api/autodl/preview/{type}/{id}", post(autodl::preview))
        .route("/api/torrents/{id}", get(torrent::get).delete(torrent::delete))
        .route("/api/torrents/{id}/pause", post(torrent::pause))
        .route("/api/torrents/{id}/resume", post(torrent::resume))
        .route("/api/torrents/{id}/files", axum::routing::put(torrent::put_files))
        .route("/api/torrents/{id}/priority", axum::routing::put(torrent::put_priority))
        .route("/api/torrents/{id}/next", get(torrent::next))
        .route("/api/torrents/{id}/subtitle", get(play::subtitle))
        .route("/api/subtitles/settings", get(subs::settings_get).put(subs::settings_put))
        .route("/api/subtitles/file/{id}", get(subs::file))
        .route("/api/subtitles/translate/{id}", get(subs::translate))
        .route("/api/subtitles/{type}/{id}", get(subs::list))
        .route("/api/torrents/{id}/seek", get(play::seek))
        .route("/api/torrents/{id}/open", post(torrent::open_folder))
        .route("/api/torrents/{id}/play", get(play::play))
        .route("/api/torrents/{id}/external", post(play::external))
        .route("/api/torrents/{id}/playinfo", get(play::playinfo))
        .route("/api/torrents/{id}/file/{index}", get(play::file))
        // `{id}` is "movie" | "tv" here: torrents of one title.
        .route("/api/torrents/{id}/{tmdb}", get(tsearch::by_title))
        .merge(crate::extensions::router())
        .route("/api", axum::routing::any(api_not_found))
        .route("/api/{*rest}", axum::routing::any(api_not_found))
        .with_state(state)
        .layer(axum::middleware::from_fn(request_language))
}

/// `?lang=xx-YY` on any `/api` call sets the TMDB language for that request
/// (titles, overviews, episode names, genres). Without it, `config.language` applies.
/// An answer made from expired TMDB data (renewed in the background) carries `x-flimmer-stale: 1`; the page asks again.
async fn request_language(req: axum::extract::Request, next: axum::middleware::Next) -> axum::response::Response {
    use axum::response::IntoResponse;
    let lang = req
        .uri()
        .query()
        .and_then(|q| url::form_urlencoded::parse(q.as_bytes()).find(|(k, _)| k == "lang"))
        .map(|(_, v)| v.into_owned());
    let answer = async {
        match lang {
            None => next.run(req).await,
            Some(l) if crate::tmdb::valid_language(&l) => crate::tmdb::REQUEST_LANG.scope(l, next.run(req)).await,
            Some(_) => ApiError::bad_request("'lang' must look like 'de-DE' or 'en-US'").into_response(),
        }
    };
    let (mut res, stale) = crate::tmdb::allow_stale(answer).await;
    if stale && res.status().is_success() {
        res.headers_mut().insert("x-flimmer-stale", axum::http::HeaderValue::from_static("1"));
    }
    res
}

/// Asks for everything the start page shows, once at the server's start: the answers move from the disk into memory
/// and expired ones are renewed before the window is open.
/// `lang` is the language of the UI as stored ("de"); its calls ask with a region, and so does this (`LANGUAGES` in
/// `web/src/i18n/index.ts`).
pub(crate) fn prewarm(st: &Arc<AppState>, lang: Option<String>) {
    if !st.tmdb.has_token() {
        return;
    }
    let lang = lang.unwrap_or_else(|| st.tmdb.language());
    let lang = match lang.as_str() {
        "en" => "en-US".to_owned(),
        "pt" => "pt-BR".to_owned(),
        "ja" => "ja-JP".to_owned(),
        "zh" => "zh-CN".to_owned(),
        "ko" => "ko-KR".to_owned(),
        short if short.len() == 2 => format!("{short}-{}", short.to_uppercase()),
        _ => lang,
    };
    let st = st.clone();
    tokio::spawn(crate::tmdb::REQUEST_LANG.scope(lang, crate::tmdb::allow_stale(async move {
        let s = || State(st.clone());
        let row = |ty: &str, name: &str| list(s(), Path((ty.to_owned(), name.to_owned())), Query(HashMap::new()));
        let _ = tokio::join!(
            home(s()),
            crate::progress::continue_list(s()),
            crate::progress::new_episodes(s()),
            crate::reco::recommendations(s(), Query(HashMap::new())),
            watchlist_list(s()),
            row("movie", "trending"),
            row("tv", "trending"),
            row("movie", "now_playing"),
            genres(s(), Path("movie".to_owned())),
        );
    })));
}

// ---------- validation ----------

pub(crate) fn media_type(s: &str) -> ApiResult<MediaType> {
    MediaType::parse(s).ok_or_else(|| ApiError::bad_request("type must be 'movie' or 'tv'"))
}

pub(crate) fn numeric_id(s: &str) -> ApiResult<u64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ApiError::bad_request("id must be numeric"));
    }
    s.parse().map_err(|_| ApiError::bad_request("id must be numeric"))
}

fn small_num(params: &HashMap<String, String>, key: &str) -> ApiResult<Option<u32>> {
    match params.get(key) {
        None => Ok(None),
        Some(v) => v
            .parse::<u32>()
            .map(Some)
            .map_err(|_| ApiError::bad_request(format!("'{key}' must be a non-negative number"))),
    }
}

fn page_param(params: &HashMap<String, String>) -> ApiResult<u32> {
    let page = small_num(params, "page")?.unwrap_or(1);
    if !(1..=500).contains(&page) {
        return Err(ApiError::bad_request("'page' must be between 1 and 500"));
    }
    Ok(page)
}

// ---------- handlers ----------

async fn api_not_found() -> ApiError {
    ApiError::not_found("unknown API endpoint")
}

async fn status(State(st): St) -> Json<Value> {
    Json(json!({ "tmdb_ok": st.tmdb.status_ok().await, "needs_setup": !st.tmdb.has_token(), "version": env!("CARGO_PKG_VERSION") }))
}

#[derive(Serialize)]
struct Home {
    trending: Vec<HeroItem>,
    popular_movies: Vec<Item>,
    popular_tv: Vec<Item>,
    top_rated_movies: Vec<Item>,
    top_rated_tv: Vec<Item>,
}

async fn home(State(st): St) -> ApiResult<Json<Home>> {
    let t = &st.tmdb;
    let region = [("region", t.region.clone())];
    let (trending, pm, ptv, tm, ttv) = tokio::join!(
        t.get("/trending/all/day", &[], Some(TTL_LIST)),
        t.get("/movie/popular", &region, Some(TTL_LIST)),
        t.get("/tv/popular", &[], Some(TTL_LIST)),
        t.get("/movie/top_rated", &region, Some(TTL_LIST)),
        t.get("/tv/top_rated", &[], Some(TTL_LIST)),
    );
    let mut trending = model::items_from(&trending?, None);
    let mut popular_movies = model::items_from(&pm?, Some(MediaType::Movie));
    let mut popular_tv = model::items_from(&ptv?, Some(MediaType::Tv));
    let mut top_rated_movies = model::items_from(&tm?, Some(MediaType::Movie));
    let mut top_rated_tv = model::items_from(&ttv?, Some(MediaType::Tv));
    // Logos and English titles are asked for side by side, and neither holds up the page.
    let hero: Vec<(MediaType, u64)> = trending.iter().take(HERO_LOGOS).map(|i| (i.kind, i.id)).collect();
    let titles = readable_title_refs(
        t,
        trending
            .iter_mut()
            .chain(popular_movies.iter_mut())
            .chain(popular_tv.iter_mut())
            .chain(top_rated_movies.iter_mut())
            .chain(top_rated_tv.iter_mut())
            .collect(),
    );
    let (logos, ()) = tokio::join!(logos_of(t, &hero), titles);
    let mut logos = logos.into_iter();
    let trending = trending.into_iter().map(|item| HeroItem { item, logo_path: logos.next().flatten() }).collect();
    Ok(Json(Home { trending, popular_movies, popular_tv, top_rated_movies, top_rated_tv }))
}

/// A trending card with its title logo, for the hero on the start page.
#[derive(Serialize)]
struct HeroItem {
    #[serde(flatten)]
    item: Item,
    #[serde(skip_serializing_if = "Option::is_none")]
    logo_path: Option<String>,
}

const HERO_LOGOS: usize = 8;
/// How long an answer waits for extras TMDB was not asked for yet (logos, English titles, the movies of a
/// collection). Then it goes out without them, marked as stale, so the page has them with its next call.
const EXTRA_WAIT: std::time::Duration = std::time::Duration::from_millis(250);

/// Picks a logo: app language, then English, then without text; PNG before SVG. Full w500 URL.
fn pick_logo(images: &Value, lang: &str) -> Option<String> {
    let logos = images.get("logos")?.as_array()?;
    let lang = lang.get(..2).unwrap_or(lang);
    let rank = |l: &Value| -> Option<(u8, u8)> {
        let path = l.get("file_path")?.as_str()?;
        let code = l.get("iso_639_1").and_then(Value::as_str);
        let by_lang = match code {
            Some(c) if c == lang => 0,
            Some("en") => 1,
            None | Some("xx") => 2,
            _ => return None,
        };
        Some((by_lang, u8::from(!path.ends_with(".png"))))
    };
    // `min_by_key` keeps the first of equals: TMDB lists the best-voted logo first.
    let best = logos.iter().filter_map(|l| Some((rank(l)?, l))).min_by_key(|(r, _)| *r)?.1;
    model::image("w500", best, "file_path")
}

async fn logos_of(t: &Tmdb, titles: &[(MediaType, u64)]) -> Vec<Option<String>> {
    let lang = t.language();
    let short = lang.get(..2).unwrap_or(&lang).to_string();
    let include = [("include_image_language", format!("{short},en,null"))];
    futures_util::future::join_all(titles.iter().map(|(kind, id)| {
        let path = format!("/{}/{id}/images", kind.as_str());
        let (include, lang) = (&include, &lang);
        async move { t.get_within(EXTRA_WAIT, lang, &path, include, TTL_TITLE).await.and_then(|v| pick_logo(&v, lang)) }
    }))
    .await
}

/// TMDB falls back to the original title when there is no translation ("两京十五日" on a German page). Such a title in a
/// script the app language does not use gets the English title instead, when that one is readable.
async fn readable_titles(t: &Tmdb, items: &mut [Item]) {
    readable_title_refs(t, items.iter_mut().collect()).await;
}

/// `readable_titles` over cards from several lists. A title still unreadable after the English trending list (a
/// Telugu one without an English translation on TMDB, say) takes a readable alternative title of the work.
async fn readable_title_refs(t: &Tmdb, mut items: Vec<&mut Item>) {
    let lang = t.language();
    if !items.iter().any(|i| model::foreign_script(&i.title, &lang)) {
        return;
    }
    if let Some(en) = t.get_within(EXTRA_WAIT, "en-US", "/trending/all/day", &[], TTL_LIST).await {
        let en = model::items_from(&en, None);
        for it in items.iter_mut().filter(|i| model::foreign_script(&i.title, &lang)) {
            if let Some(e) = en.iter().find(|e| e.id == it.id && e.kind == it.kind)
                && !model::foreign_script(&e.title, &lang)
            {
                it.title = e.title.clone();
            }
        }
    }
    let mut foreign: Vec<&mut &mut Item> = items.iter_mut().filter(|i| model::foreign_script(&i.title, &lang)).collect();
    let jobs: Vec<_> = foreign
        .iter()
        .map(|it| {
            let path = format!("/{}/{}/alternative_titles", it.kind.as_str(), it.id);
            let lang = &lang;
            async move { t.get_within(EXTRA_WAIT, lang, &path, &[], TTL_TITLE).await }
        })
        .collect();
    let found = futures_util::future::join_all(jobs).await;
    for (it, v) in foreign.iter_mut().zip(found) {
        if let Some(v) = v
            && let Some(title) = model::readable_alternative(&v, &lang)
        {
            it.title = title;
        }
    }
}

/// How long a stored list waits for TMDB details that are not cached yet. After that it answers with the stored
/// data; the fetch goes on in the background and the next call has them.
const LOCALIZE_WAIT: std::time::Duration = std::time::Duration::from_millis(40);
/// Parallel TMDB requests of one background fill.
const LOCALIZE_PARALLEL: usize = 8;

/// Stored cards (watchlist, history, "continue") keep the title and overview of the day they were saved, in that
/// day's language. Shown, they take the current language's from TMDB, but only from the cache: missing ones are
/// fetched in the background (waited for at most [`LOCALIZE_WAIT`]) and stay as stored until then, also on any
/// error. Nothing is written back.
pub(crate) async fn localize(t: &Arc<Tmdb>, mut items: Vec<&mut Item>) {
    let lang = t.language();
    let paths: Vec<String> = items.iter().map(|it| format!("/{}/{}", it.kind.as_str(), it.id)).collect();
    t.load(&lang, &paths).await;
    let mut fetched: Vec<Option<Value>> = paths.iter().map(|p| t.cached_in(&lang, p)).collect();
    let missing: Vec<String> =
        paths.iter().zip(&fetched).filter(|(p, v)| v.is_none() && t.has_token() && t.claim(&lang, p)).map(|(p, _)| p.clone()).collect();
    if !missing.is_empty() {
        let (bg, bg_lang) = (t.clone(), lang.clone());
        let fill = tokio::spawn(async move {
            futures_util::stream::iter(missing)
                .for_each_concurrent(LOCALIZE_PARALLEL, |p| {
                    let (t, lang) = (&bg, &bg_lang);
                    async move {
                        let _ = t.get_in(lang, &p, &[], Some(TTL_TITLE)).await;
                        t.release(lang, &p);
                    }
                })
                .await;
        });
        // Expired texts will do until the new ones are there; only a title without any is worth the wait.
        if paths.iter().any(|p| t.stale_in(&lang, p).is_none()) && tokio::time::timeout(LOCALIZE_WAIT, fill).await.is_err() {
            crate::tmdb::mark_stale();
        }
    }
    for (v, p) in fetched.iter_mut().zip(&paths) {
        if v.is_none() {
            *v = t.stale_in(&lang, p);
        }
    }
    for (it, v) in items.iter_mut().zip(fetched) {
        let Some(v) = v else { continue };
        let title = model::str_of(&v, "title").or_else(|| model::str_of(&v, "name")).filter(|s| !s.trim().is_empty());
        if let Some(title) = title {
            it.title = title;
        }
        if let Some(o) = model::str_of(&v, "overview").filter(|s| !s.trim().is_empty()) {
            it.overview = o;
        }
        // The poster carries the title lettering, so it follows the language too.
        if let Some(f) = model::item_from(&v, Some(it.kind)) {
            if f.poster.is_some() {
                it.poster = f.poster;
            }
            if f.backdrop.is_some() {
                it.backdrop = f.backdrop;
            }
        }
    }
    readable_title_refs(t, items).await;
}

/// TMDB discover parameters for `?genre=a,b` (all must match: comma means AND) and `?sort=popular|top|new`.
/// `None` when neither asks for discover, so the named list applies as before.
fn discover_params(
    kind: MediaType,
    genre: Option<&str>,
    sort: Option<&str>,
    today: &str,
) -> ApiResult<Option<Vec<(&'static str, String)>>> {
    let genres: Vec<&str> = genre.map(|g| g.split(',').map(str::trim).filter(|s| !s.is_empty()).collect()).unwrap_or_default();
    if genres.len() > 5 {
        return Err(ApiError::bad_request("at most 5 genres"));
    }
    for g in &genres {
        numeric_id(g).map_err(|_| ApiError::bad_request("'genre' must be numeric ids"))?;
    }
    let sort = match sort.unwrap_or("popular") {
        s @ ("popular" | "top" | "new") => s,
        _ => return Err(ApiError::bad_request("'sort' must be popular, top or new")),
    };
    if genres.is_empty() && sort == "popular" {
        return Ok(None);
    }
    let movie = kind == MediaType::Movie;
    let mut p = Vec::new();
    if !genres.is_empty() {
        p.push(("with_genres", genres.join(",")));
    }
    match sort {
        "top" => {
            p.push(("sort_by", "vote_average.desc".into()));
            p.push(("vote_count.gte", if movie { "300" } else { "150" }.into()));
        }
        "new" => {
            let field = if movie { "primary_release_date" } else { "first_air_date" };
            p.push(("sort_by", format!("{field}.desc")));
            p.push((if movie { "primary_release_date.lte" } else { "first_air_date.lte" }, today.to_owned()));
            p.push(("vote_count.gte", "10".into()));
        }
        _ => p.push(("sort_by", "popularity.desc".into())),
    }
    Ok(Some(p))
}

/// `?years=1990-1999`: the release years a discover list keeps (both ends included).
fn year_range(v: Option<&str>) -> ApiResult<Option<(u16, u16)>> {
    let Some(v) = v.map(str::trim).filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    let bad = || ApiError::bad_request("'years' must look like 1990-1999");
    let (a, b) = v.split_once('-').ok_or_else(bad)?;
    let (a, b): (u16, u16) = (a.trim().parse().map_err(|_| bad())?, b.trim().parse().map_err(|_| bad())?);
    if !(1870..=2100).contains(&a) || !(1870..=2100).contains(&b) || a > b {
        return Err(bad());
    }
    Ok(Some((a, b)))
}

/// Narrows discover to release years; the end never lies past `today`, so unreleased titles stay out.
fn with_years(kind: MediaType, p: Option<Vec<(&'static str, String)>>, years: (u16, u16), today: &str) -> Vec<(&'static str, String)> {
    let movie = kind == MediaType::Movie;
    let (gte, lte) = if movie {
        ("primary_release_date.gte", "primary_release_date.lte")
    } else {
        ("first_air_date.gte", "first_air_date.lte")
    };
    let mut p = p.unwrap_or_else(|| vec![("sort_by", "popularity.desc".into())]);
    p.retain(|(k, _)| *k != lte && *k != gte);
    let end = format!("{}-12-31", years.1);
    p.push((gte, format!("{}-01-01", years.0)));
    p.push((lte, if end.as_str() > today { today.to_owned() } else { end }));
    p
}

async fn list(State(st): St, Path((ty, list)): Path<(String, String)>, Query(q): Params) -> ApiResult<Json<Page>> {
    let kind = media_type(&ty)?;
    let page = page_param(&q)?;
    let t = &st.tmdb;
    let mut params = vec![("page", page.to_string())];
    // "newest" orders by the worldwide premiere; a region would swap in local dates and scramble the years
    if kind == MediaType::Movie && q.get("sort").map(String::as_str) != Some("new") {
        params.push(("region", t.region.clone()));
    }

    let today = crate::scan::iso(crate::db::now_ms())[..10].to_owned();
    let mut discover = discover_params(kind, q.get("genre").map(String::as_str), q.get("sort").map(String::as_str), &today)?;
    if let Some(years) = year_range(q.get("years").map(String::as_str))? {
        discover = Some(with_years(kind, discover, years, &today));
    }
    let path = match discover {
        Some(extra) => {
            params.extend(extra);
            format!("/discover/{}", kind.as_str())
        }
        None => match (kind, list.as_str()) {
            (_, "popular" | "top_rated") => format!("/{}/{list}", kind.as_str()),
            (_, "trending") => format!("/trending/{}/day", kind.as_str()),
            (MediaType::Movie, "now_playing") | (MediaType::Tv, "on_the_air") => {
                format!("/{}/{list}", kind.as_str())
            }
            _ => return Err(ApiError::bad_request("unknown list")),
        },
    };
    let v = t.get(&path, &params, Some(TTL_LIST)).await?;
    let mut page = model::page_from(&v, Some(kind));
    readable_titles(t, &mut page.results).await;
    Ok(Json(page))
}

async fn genres(State(st): St, Path(ty): Path<String>) -> ApiResult<Json<Vec<Genre>>> {
    let kind = media_type(&ty)?;
    let v = st.tmdb.get(&format!("/genre/{}/list", kind.as_str()), &[], Some(TTL_LIST)).await?;
    Ok(Json(model::genres_from(&v)))
}

async fn search(State(st): St, Query(q): Params) -> ApiResult<Json<SearchPage>> {
    let text = q.get("q").map(|s| s.trim()).unwrap_or_default();
    if text.is_empty() {
        return Err(ApiError::bad_request("'q' is required"));
    }
    let page = page_param(&q)?;
    let this_year = crate::scan::iso(crate::db::now_ms())[..4].parse().unwrap_or(i32::MAX);
    search_page(&st.tmdb, &st.known, text, page, this_year).await.map(Json)
}

/// How long after its start a search waits for the people of that name.
const PEOPLE_WAIT: std::time::Duration = std::time::Duration::from_millis(600);

/// The search behind `/api/search` (also run offline by `examples/search_eval.rs` through `crate::search_eval`).
pub(crate) async fn search_page(tmdb: &Arc<Tmdb>, known: &crate::known::Known, text: &str, page: u32, this_year: i32) -> ApiResult<SearchPage> {
    // very long input is cut (TMDB refuses it); input without letters or digits ("%%%&&&") finds nothing
    let text = search::clip(text);
    if known::normalize(text).is_empty() {
        return Ok(SearchPage { results: Vec::new(), page: u64::from(page), ..Default::default() });
    }
    // Abbreviations spelled out, numbers as digits, a typed year cut off (see `search::plan`).
    let plan = search::plan(text, this_year);
    let first = page == 1;
    // Spelling fix from the local list; its hits are fetched alongside and used when TMDB finds nothing fitting, or only
    // through changed or extra words (not for a series part: the series lookup answers that).
    let fix = if first && !plan.alias && plan.year.is_none() { known.closest(text) } else { None };
    let start = tokio::time::Instant::now();
    let ui = tmdb.language();
    // a description ("dark fantasy", "film über einen hai"): TMDB discover runs alongside the title search
    let described = if page == 1 { concepts::find(text) } else { concepts::Found::default() };
    let discover = described.describes().then(|| {
        let (t, lang, found) = (tmdb.clone(), ui.clone(), described.clone());
        tokio::spawn(async move { discover_concepts(&t, &lang, &found).await })
    });
    // people by name, asked alongside; the titles are not held up for them beyond PEOPLE_WAIT
    let people = first.then(|| {
        let (t, lang, ask) = (tmdb.clone(), ui.clone(), plan.ask.clone());
        tokio::spawn(async move {
            let params = vec![("query", ask), ("page", "1".to_owned()), ("include_adult", "false".to_owned())];
            ask_path(&t, lang, "/search/person".to_owned(), params, start + PEOPLE_WAIT).await
        })
    });
    let until = start + SEARCH_BUDGET;
    // alongside: the typed text when rewritten, the films of a named studio, the series of "name 3"
    let extra = futures_util::future::join_all(plan.extra.iter().filter(|_| first).map(|q| ask_multi(tmdb, ui.clone(), q.clone(), until)));
    let studio = async {
        let id = plan.studio.filter(|_| first)?;
        let params = vec![("with_companies", id.to_string()), ("sort_by", "vote_count.desc".to_owned()), ("include_adult", "false".to_owned())];
        ask_path(tmdb, ui.clone(), "/discover/movie".to_owned(), params, until).await
    };
    let series = async {
        let (name, _) = plan.part.as_ref().filter(|_| first)?;
        let params = vec![("query", name.clone()), ("page", "1".to_owned())];
        let found = ask_path(tmdb, ui.clone(), "/search/collection".to_owned(), params, until).await?;
        let id = search::series(&found, name)?;
        ask_path(tmdb, ui.clone(), format!("/collection/{id}"), Vec::new(), until).await
    };
    let (main, alt, extra, studio, series) = futures_util::join!(
        search_pages(tmdb, &plan.ask, page),
        async {
            match &fix {
                Some(f) => ask_multi(tmdb, ui.clone(), f.clone(), until).await,
                None => None,
            }
        },
        extra,
        studio,
        series
    );
    let (pages, total) = main?;
    let query = plan.query.clone();
    let mut seen = std::collections::HashSet::new();
    let mut cands = search::candidates(&pages, &mut seen, true);
    let extra: Vec<Value> = extra.into_iter().flatten().collect();
    cands.extend(search::candidates(&extra, &mut seen, true));
    // a person's best-known works when the query is their name
    let mut picked = false;
    if first && let Some(id) = search::person(&pages, &cands, &query) {
        let until = until.max(tokio::time::Instant::now() + SEARCH_REST);
        if let Some(credits) = ask_path(tmdb, ui.clone(), format!("/person/{id}/combined_credits"), Vec::new(), until).await {
            let works = search::person_works(&credits);
            picked |= !works.is_empty();
            search::add_picked(&mut cands, &mut seen, works);
        }
    }
    if let Some(v) = studio {
        let works: Vec<(Value, f64)> = v.get("results").and_then(Value::as_array).into_iter().flatten()
            .map(|w| {
                // /discover answers carry no media_type; the candidates need it
                let mut w = w.clone();
                if let Some(o) = w.as_object_mut() {
                    o.entry("media_type").or_insert_with(|| "movie".into());
                }
                (w, 0.0)
            })
            .collect();
        picked |= !works.is_empty();
        search::add_picked(&mut cands, &mut seen, works);
    }
    if let (Some(v), Some((_, n))) = (series, &plan.part)
        && let Some(work) = search::series_part(&v, *n)
    {
        picked = true;
        search::add_picked(&mut cands, &mut seen, vec![(work, search::PART)]);
    }
    let found = picked || search::good_match(&cands, &query);
    let mut queries = vec![query.clone()];
    let mut corrected_query = None;
    if let (Some(f), Some(alt_page)) = (&fix, alt)
        && (!found || (plan.part.is_none() && !search::plain_match(&cands, &query)))
    {
        cands.extend(search::candidates([&alt_page], &mut seen, false));
        queries.push(known::normalize(f));
    }
    // TMDB matches words exactly: on typos, cut, split and joined forms of the query (page 1 each, at once). TMDB
    // matches titles of every language but shows only the UI's, so the same queries are also asked in the server's
    // and in English: their titles let a query typed in a third language be judged ("zuruk in die zukumft" in fr-FR).
    // Answers later than the budget are left out (they still land in the cache for the next try).
    if page == 1 && !found {
        let t = tmdb;
        let until = (start + SEARCH_BUDGET).max(tokio::time::Instant::now() + SEARCH_REST);
        let mut langs: Vec<String> = Vec::new();
        for l in [t.language.clone(), "en-US".to_owned()] {
            if l.get(..2) != ui.get(..2) && !langs.iter().any(|x| x.get(..2) == l.get(..2)) {
                langs.push(l);
            }
        }
        let vars = search::variants(&query);
        let own = vars.iter().map(|v| ask_multi(tmdb, ui.clone(), v.clone(), until));
        // in the other languages the typed query, the fix and the first variants: their titles are what is judged
        let mut asked: Vec<String> = vec![plan.ask.clone()];
        asked.extend(fix.iter().cloned());
        asked.extend(vars.iter().take(FOREIGN_VARIANTS).cloned());
        let other = langs.iter().flat_map(|l| asked.iter().map(|v| ask_multi(tmdb, l.clone(), v.clone(), until)));
        let (extra, other) = futures_util::join!(futures_util::future::join_all(own), futures_util::future::join_all(other));
        let extra: Vec<Value> = extra.into_iter().flatten().collect();
        cands.extend(search::candidates(&extra, &mut seen, false));
        let other: Vec<Value> = other.into_iter().flatten().collect();
        search::add_names(&mut cands, &other);
    }
    // titles are made readable first, so the title shown is the one judged
    let mut concept_results = match discover {
        Some(job) => {
            let until = (start + SEARCH_BUDGET).max(tokio::time::Instant::now() + SEARCH_REST);
            tokio::time::timeout_at(until, job).await.ok().and_then(Result::ok).unwrap_or_default()
        }
        None => Vec::new(),
    };
    let mut items = search::items_mut(&mut cands);
    items.extend(concept_results.iter_mut().map(|h| &mut h.item));
    readable_title_refs(tmdb, items).await;
    search::retitled(&mut cands);
    let weights = known.word_weights(&queries);
    let results = search::rank(cands, &queries, &weights, this_year, plan.year);
    // the hint names what was meant when only a variant found it: the top title, or a shorter guessed title inside it
    // ("Superman", not "Batman v Superman"); a work found by the typed words themselves needs no hint
    if !found && let Some(top) = results.first().filter(|h| h.guess && !h.minor) {
        let low = top.item.title.to_lowercase();
        let inner = results.iter().take(4).filter(|h| h.guess && !h.minor && h.item.title.len() < top.item.title.len() && low.contains(&h.item.title.to_lowercase()));
        corrected_query = Some(inner.min_by_key(|h| h.item.title.len()).unwrap_or(top).item.title.clone());
    }
    // a top title that is the query itself ("Alien") keeps the title search first, the concept works a side row
    let (tags, concept_mode) = if described.describes() {
        let titled = results.iter().take(4).any(|h| !h.minor && concepts::names_title(&described, &h.item.title));
        // a description is not corrected into a title: the chips say what was searched for
        if !titled && !concept_results.is_empty() {
            corrected_query = None;
        }
        (concepts::tags(&described, &ui), Some(if titled { "title" } else { "description" }))
    } else {
        (Vec::new(), None)
    };
    let people = match people {
        Some(job) => {
            let asked = job.await.ok().flatten();
            // "Dune" means the film, not everybody called Dune
            let titled = !query.contains(' ') && results.iter().take(4).any(|h| !h.minor && known::normalize(&h.item.title) == query);
            if titled { Vec::new() } else { search::people(asked.iter().chain(&pages), &query) }
        }
        None => Vec::new(),
    };
    Ok(SearchPage {
        results,
        people,
        page: u64::from(page),
        total_pages: total.div_ceil(u64::from(search::TMDB_PAGES)),
        corrected_query,
        concepts: tags,
        concept_mode,
        concept_results,
    })
}

/// Movies and shows fitting the genres and themes of a description, both kinds at once; when all concepts together
/// find too few, all but one, then any of them is enough (never an empty page for a description).
async fn discover_concepts(tmdb: &Tmdb, lang: &str, found: &concepts::Found) -> Vec<search::Hit> {
    let both = |f: concepts::Found, relaxed: bool| async move {
        let ask = |kind: MediaType| {
            let f = &f;
            async move {
                let params = concepts::discover_params(f, kind, relaxed)?;
                tmdb.get_in(lang, &format!("/discover/{}", kind.as_str()), &params, Some(TTL_LIST)).await.ok()
            }
        };
        futures_util::join!(ask(MediaType::Movie), ask(MediaType::Tv))
    };
    let found_n = |r: &[(Option<Value>, Option<Value>, usize)]| r.iter().map(|(m, s, _)| concepts::count(m.as_ref()) + concepts::count(s.as_ref())).sum::<usize>();
    let (movies, shows) = both(found.clone(), false).await;
    let mut rounds = vec![(movies, shows, 0)];
    // too few with all: every concept but one together, then any of them
    if found.matches.len() > 1 && found_n(&rounds) < concepts::RELAX_BELOW {
        let fewer = futures_util::future::join_all((0..found.matches.len()).map(|i| both(found.without(i), false))).await;
        rounds.extend(fewer.into_iter().map(|(m, s)| (m, s, 1)));
        if found_n(&rounds) < concepts::RELAX_BELOW {
            let (m, s) = both(found.clone(), true).await;
            rounds.push((m, s, 2));
        }
    }
    let rounds: Vec<concepts::Round> = rounds.iter().map(|(m, s, tier)| concepts::Round { movies: m.as_ref(), shows: s.as_ref(), tier: *tier }).collect();
    concepts::pick(&rounds, found, lang)
}

/// Time a search waits for its spelling-fix and variant queries, from the start; at least `SEARCH_REST` once the typed
/// query has answered. Keeps every search under two seconds when TMDB answers some requests slowly.
const SEARCH_BUDGET: std::time::Duration = std::time::Duration::from_millis(1300);
const SEARCH_REST: std::time::Duration = std::time::Duration::from_millis(350);
/// Variant queries also asked in the other languages.
const FOREIGN_VARIANTS: usize = 6;

/// Page 1 of `/search/multi` for `query` in `lang`, or `None` when TMDB fails or answers after `until`. The request
/// runs on detached, so a late answer still fills the cache.
async fn ask_multi(tmdb: &Arc<Tmdb>, lang: String, query: String, until: tokio::time::Instant) -> Option<Value> {
    let params = vec![("query", query), ("page", "1".to_owned()), ("include_adult", "false".to_owned())];
    ask_path(tmdb, lang, "/search/multi".to_owned(), params, until).await
}

/// One TMDB answer in `lang`, or `None` when TMDB fails or answers after `until`; the request runs on detached.
async fn ask_path(tmdb: &Arc<Tmdb>, lang: String, path: String, params: Vec<(&'static str, String)>, until: tokio::time::Instant) -> Option<Value> {
    let t = tmdb.clone();
    let job = tokio::spawn(async move { t.get_in(&lang, &path, &params, Some(TTL_LIST)).await.ok() });
    tokio::time::timeout_at(until, job).await.ok()?.ok()?
}

/// TMDB pages of one Flimmer search page, fetched in parallel; the first must answer, later ones may fail.
async fn search_pages(t: &Tmdb, query: &str, page: u32) -> ApiResult<(Vec<Value>, u64)> {
    let first = (page - 1) * search::TMDB_PAGES + 1;
    let jobs = (first..first + search::TMDB_PAGES).filter(|p| *p <= 500).map(|p| {
        let params = [("query", query.to_owned()), ("page", p.to_string()), ("include_adult", "false".to_owned())];
        async move { t.get("/search/multi", &params, Some(TTL_LIST)).await }
    });
    let mut res = futures_util::future::join_all(jobs).await.into_iter();
    let head = res.next().ok_or_else(|| ApiError::bad_request("'page' is too high"))??;
    // TMDB refuses pages above 500.
    let total = head.get("total_pages").and_then(Value::as_u64).unwrap_or(0).min(500);
    let mut pages = vec![head];
    pages.extend(res.flatten());
    Ok((pages, total))
}

/// Title page answer: the details plus the title's own lettering, when TMDB has one.
#[derive(Serialize)]
struct TitleAnswer {
    #[serde(flatten)]
    details: Details,
    #[serde(skip_serializing_if = "Option::is_none")]
    logo_path: Option<String>,
}

async fn title(State(st): St, Path((ty, id)): Path<(String, String)>) -> ApiResult<Json<TitleAnswer>> {
    let kind = media_type(&ty)?;
    let id = numeric_id(&id)?;
    // Trailers: the request's language first, the other of de/en as fallback.
    let lang = st.tmdb.language();
    let primary = lang.get(..2).unwrap_or("de").to_owned();
    let fallback = if primary == "en" { "de" } else { "en" };
    let ratings = if kind == MediaType::Movie { "release_dates" } else { "content_ratings" };
    let params = [
        ("append_to_response", format!("external_ids,videos,credits,recommendations,images,{ratings}")),
        ("include_video_language", format!("{primary},{fallback}")),
        ("include_image_language", format!("{primary},en,null")),
    ];
    let v = st.tmdb.get(&format!("/{}/{id}", kind.as_str()), &params, Some(TTL_TITLE)).await?;
    let mut d = model::details_from(&v, kind, &primary)
        .ok_or_else(|| ApiError::bad_gateway("TMDB returned incomplete data"))?;
    let region = crate::setup::chosen_region(&st.db);
    let regions: Vec<&str> = region.as_deref().into_iter().chain(["CH", "DE", "US"]).collect();
    d.certification = model::certification(&v, kind, &regions);
    let t = &st.tmdb;
    let foreign = model::foreign_script(&d.item.title, &lang);
    let (names_path, parts_path) =
        (format!("/{}/{id}/alternative_titles", kind.as_str()), d.facts.collection.as_ref().map(|c| format!("/collection/{}", c.id)));
    let (names, parts) = tokio::join!(
        async {
            if foreign { t.get_within(EXTRA_WAIT, &lang, &names_path, &[], TTL_TITLE).await } else { None }
        },
        async { t.get_within(EXTRA_WAIT, &lang, parts_path.as_deref()?, &[], TTL_TITLE).await },
    );
    // A title without a translation comes in its own script (Telugu, say); take a readable alternative title.
    if let Some(title) = names.and_then(|v| model::readable_alternative(&v, &lang)) {
        d.item.title = title;
    }
    // The movies of its collection, for the "About" card; without them the card still names the collection.
    if let (Some(c), Some(v)) = (d.facts.collection.as_mut(), parts) {
        c.parts = model::collection_parts(&v);
    }
    let logo_path = v.get("images").and_then(|i| pick_logo(i, &primary));
    Ok(Json(TitleAnswer { details: d, logo_path }))
}

async fn person(State(st): St, Path(id): Path<String>) -> ApiResult<Json<crate::person::Person>> {
    let id = numeric_id(&id)?;
    let params = [("append_to_response", "combined_credits,external_ids".to_owned())];
    let v = st.tmdb.get(&format!("/person/{id}"), &params, Some(TTL_TITLE)).await?;
    let mut p = crate::person::person_from(&v).ok_or_else(|| ApiError::bad_gateway("TMDB returned incomplete data"))?;
    // No biography in the app's language: the English one is better than none.
    if p.biography.is_empty()
        && !st.tmdb.language().starts_with("en")
        && let Ok(en) = st.tmdb.get_in("en-US", &format!("/person/{id}"), &[], Some(TTL_TITLE)).await
        && let Some(b) = en.get("biography").and_then(Value::as_str)
    {
        p.biography = b.trim().to_owned();
    }
    Ok(Json(p))
}

async fn season(
    State(st): St,
    Path((ty, id, n)): Path<(String, String, String)>,
) -> ApiResult<Json<SeasonDetails>> {
    if media_type(&ty)? != MediaType::Tv {
        return Err(ApiError::bad_request("seasons exist only for type 'tv'"));
    }
    let id = numeric_id(&id)?;
    let n = numeric_id(&n)?;
    let v = st.tmdb.get(&format!("/tv/{id}/season/{n}"), &[], Some(TTL_TITLE)).await?;
    model::season_from(&v)
        .map(Json)
        .ok_or_else(|| ApiError::bad_gateway("TMDB returned incomplete data"))
}

#[derive(Serialize)]
pub struct Source {
    #[serde(skip)]
    pub lookup: Option<crate::stream_lookup::Lookup>,
    pub id: String,
    pub name: String,
    pub no_ads: bool,
    pub url: String,
}

/// A movie or one episode, as addressed by `/:type/:id?s=&e=`.
pub struct TitleRef {
    pub(crate) kind: MediaType,
    pub(crate) id: u64,
    pub(crate) episode: Option<(u32, u32)>,
}

impl TitleRef {
    pub fn key(&self) -> String {
        match self.episode {
            Some((s, e)) => format!("{}:{}:{s}:{e}", self.kind.as_str(), self.id),
            None => format!("{}:{}", self.kind.as_str(), self.id),
        }
    }
}

pub fn title_ref(ty: &str, id: &str, q: &HashMap<String, String>) -> ApiResult<TitleRef> {
    let kind = media_type(ty)?;
    let id = numeric_id(id)?;
    let episode = match kind {
        MediaType::Movie => None,
        MediaType::Tv => {
            let s = small_num(q, "s")?.ok_or_else(|| ApiError::bad_request("'s' is required for tv"))?;
            let e = small_num(q, "e")?.ok_or_else(|| ApiError::bad_request("'e' is required for tv"))?;
            Some((s, e))
        }
    };
    Ok(TitleRef { kind, id, episode })
}

/// The providers not turned off in the scan settings, in list order.
pub fn enabled<'a>(all: &'a [Provider], off: &'a [String]) -> impl Iterator<Item = &'a Provider> + 'a {
    all.iter().filter(move |p| !off.contains(&p.id))
}

pub async fn build_sources(st: &AppState, t: &TitleRef) -> ApiResult<Vec<Source>> {
    let (kind, id) = (t.kind, t.id);
    fn pick(kind: MediaType, p: &Provider) -> &str {
        match kind {
            MediaType::Movie => &p.movie,
            MediaType::Tv => &p.tv,
        }
    }

    let off = scan::load_settings(st)?.providers_off;
    let all = st.providers();
    let on: Vec<&Provider> = enabled(&all, &off).collect();
    let imdb = if on.iter().any(|p| pick(kind, p).contains("{imdb}")) {
        let v = st.tmdb.get(&format!("/{}/{id}/external_ids", kind.as_str()), &[], None).await?;
        v.get("imdb_id").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned)
    } else {
        None
    };

    Ok(on
        .into_iter()
        .filter_map(|p| {
            let url = provider_url(pick(kind, p), id, imdb.as_deref(), t.episode)?;
            Some(Source { id: p.id.clone(), name: p.name.clone(), no_ads: p.no_ads, lookup: p.lookup, url })
        })
        .collect())
}

async fn sources(
    State(st): St,
    Path((ty, id)): Path<(String, String)>,
    Query(q): Params,
) -> ApiResult<Json<Vec<Source>>> {
    build_sources(&st, &title_ref(&ty, &id, &q)?).await.map(Json)
}

async fn watchlist_list(State(st): St) -> ApiResult<Json<Vec<Item>>> {
    let mut items = st.db.list()?;
    localize(&st.tmdb, items.iter_mut().collect()).await;
    Ok(Json(items))
}

async fn watchlist_put(State(st): St, Path((ty, id)): Path<(String, String)>, body: Bytes) -> ApiResult<StatusCode> {
    let kind = media_type(&ty)?;
    let id = numeric_id(&id)?;
    let mut item: Item =
        serde_json::from_slice(&body).map_err(|e| ApiError::bad_request(format!("invalid Item body: {e}")))?;
    // The path is authoritative for the key.
    item.kind = kind;
    item.id = id;
    item.clean();
    st.db.put(&item)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn watchlist_delete(State(st): St, Path((ty, id)): Path<(String, String)>) -> ApiResult<StatusCode> {
    let kind = media_type(&ty)?;
    let id = numeric_id(&id)?;
    st.db.delete(kind, id)?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::{MediaType, Provider, discover_params, localize, pick_logo, provider_url};

    #[tokio::test]
    async fn localize_uses_only_the_cache() {
        use crate::{model::Item, tmdb::Tmdb};
        let t = std::sync::Arc::new(Tmdb::new(String::new(), "de-DE".into(), "DE".into()));
        t.put_cached("de-DE", "/movie/1", serde_json::json!({"id": 1, "title": "Der Film", "overview": "Deutsch"}));
        let item = |id: u64, title: &str| -> Item {
            serde_json::from_value(serde_json::json!({"id": id, "type": "movie", "title": title, "overview": "stored"})).unwrap()
        };
        let (mut a, mut b) = (item(1, "The Movie"), item(2, "Other"));
        let start = std::time::Instant::now();
        localize(&t, vec![&mut a, &mut b]).await;
        assert!(start.elapsed() < std::time::Duration::from_millis(500), "no TMDB call without a cached answer");
        assert_eq!((a.title.as_str(), a.overview.as_str()), ("Der Film", "Deutsch"), "cached answer applied");
        assert_eq!((b.title.as_str(), b.overview.as_str()), ("Other", "stored"), "missing one stays as stored");
    }

    #[test]
    fn discover_params_and_sort() {
        let d = "2026-11-29";
        assert_eq!(discover_params(MediaType::Movie, None, None, d).unwrap(), None, "no genre, no sort: named list");
        assert_eq!(discover_params(MediaType::Movie, None, Some("popular"), d).unwrap(), None);
        let one = discover_params(MediaType::Movie, Some("16"), None, d).unwrap().unwrap();
        assert_eq!(one, vec![("with_genres", "16".into()), ("sort_by", "popularity.desc".into())], "old single-genre call unchanged");
        let and = discover_params(MediaType::Tv, Some("16,80"), Some("top"), d).unwrap().unwrap();
        assert_eq!(
            and,
            vec![("with_genres", "16,80".into()), ("sort_by", "vote_average.desc".into()), ("vote_count.gte", "150".into())]
        );
        let new = discover_params(MediaType::Movie, None, Some("new"), d).unwrap().unwrap();
        assert_eq!(
            new,
            vec![
                ("sort_by", "primary_release_date.desc".into()),
                ("primary_release_date.lte", d.into()),
                ("vote_count.gte", "10".into())
            ]
        );
        let tv = discover_params(MediaType::Tv, Some("18"), Some("new"), d).unwrap().unwrap();
        assert_eq!(tv[1], ("sort_by", "first_air_date.desc".into()));
        assert_eq!(tv[2], ("first_air_date.lte", d.into()));
        assert!(discover_params(MediaType::Movie, Some("16,x"), None, d).is_err());
        assert!(discover_params(MediaType::Movie, Some("1,2,3,4,5,6"), None, d).is_err());
        assert!(discover_params(MediaType::Movie, None, Some("best"), d).is_err());
    }

    #[test]
    fn logo_prefers_language_then_english_then_png() {
        let v = serde_json::json!({ "logos": [
            { "file_path": "/fr.png", "iso_639_1": "fr" },
            { "file_path": "/en.svg", "iso_639_1": "en" },
            { "file_path": "/en.png", "iso_639_1": "en" },
            { "file_path": "/none.png", "iso_639_1": null },
        ]});
        assert_eq!(pick_logo(&v, "de-DE").as_deref(), Some("https://image.tmdb.org/t/p/w500/en.png"));
        assert_eq!(pick_logo(&v, "fr-FR").as_deref(), Some("https://image.tmdb.org/t/p/w500/fr.png"));
        let only_none = serde_json::json!({ "logos": [{ "file_path": "/n.svg", "iso_639_1": null }] });
        assert_eq!(pick_logo(&only_none, "de").as_deref(), Some("https://image.tmdb.org/t/p/w500/n.svg"));
        assert_eq!(pick_logo(&serde_json::json!({ "logos": [] }), "de"), None);
    }

    #[test]
    fn provider_url_fills_or_skips() {
        assert_eq!(provider_url("", 1396, Some("tt0903747"), Some((1, 1))), None, "empty template: left out");
        assert_eq!(provider_url("https://x/{imdb}", 1396, None, None), None, "no IMDb id");
        assert_eq!(
            provider_url("https://x/tv/{tmdb}/{s}/{e}?i={imdb}", 1396, Some("tt0903747"), Some((2, 13))).as_deref(),
            Some("https://x/tv/1396/2/13?i=tt0903747")
        );
        assert_eq!(provider_url("https://x/movie/{tmdb}", 293167, None, None).as_deref(), Some("https://x/movie/293167"));
    }

    #[test]
    fn provider_without_tv_template_parses() {
        let p: Provider = serde_json::from_str(r#"{"id":"a","name":"A","no_ads":false,"movie":"https://a/{tmdb}"}"#).unwrap();
        assert!(p.tv.is_empty());
    }

    #[test]
    fn years_narrow_discover() {
        use super::{with_years, year_range};
        assert_eq!(year_range(None).unwrap(), None);
        assert_eq!(year_range(Some("1990-1999")).unwrap(), Some((1990, 1999)));
        assert!(year_range(Some("1999-1990")).is_err());
        assert!(year_range(Some("abc")).is_err());
        let p = with_years(MediaType::Movie, None, (1990, 1999), "2026-12-02");
        assert!(p.contains(&("primary_release_date.gte", "1990-01-01".into())));
        assert!(p.contains(&("primary_release_date.lte", "1999-12-31".into())));
        assert!(p.contains(&("sort_by", "popularity.desc".into())));
        let tv = with_years(MediaType::Tv, None, (2020, 2029), "2026-12-02");
        assert!(tv.contains(&("first_air_date.lte", "2026-12-02".into())));
    }
}

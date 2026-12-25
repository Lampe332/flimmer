//! Where to watch, discover with filters, calendar, CSV import.
//! The answers are typed in `web/src/lib/extra.ts`.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::api::{AppState, Params, St, media_type, numeric_id};
use crate::db::{Cards, Db, Key, now_ms};
use crate::error::{ApiError, ApiResult};
use crate::known::normalize;
use crate::model::{self, Item, MediaType, Page, WatchMeta};
use crate::scan::iso;
use crate::tmdb::{TTL_LIST, TTL_SHOW, TTL_TITLE, Tmdb};

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/discover/{type}", get(discover))
        .route("/api/where/{type}/{id}", get(where_to_watch))
        .route("/api/services", get(services))
        .route("/api/calendar", get(calendar))
        .route("/api/import/csv", post(import_csv))
        .layer(axum::middleware::from_fn(request_language))
        .with_state(state)
}

/// `?lang=` for the routes outside `api::router` (same rule as there).
pub(crate) async fn request_language(
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let lang = req
        .uri()
        .query()
        .and_then(|q| url::form_urlencoded::parse(q.as_bytes()).find(|(k, _)| k == "lang"))
        .map(|(_, v)| v.into_owned());
    match lang {
        None => next.run(req).await,
        Some(l) if crate::tmdb::valid_language(&l) => {
            crate::tmdb::REQUEST_LANG.scope(l, next.run(req)).await
        }
        Some(_) => {
            ApiError::bad_request("'lang' must look like 'de-DE' or 'en-US'").into_response()
        }
    }
}

// ---------- parameters ----------

type Map = HashMap<String, String>;

/// A parameter that is there and not empty.
fn given<'a>(q: &'a Map, key: &str) -> Option<&'a str> {
    q.get(key).map(|s| s.trim()).filter(|s| !s.is_empty())
}

/// A whole number within bounds, or a clear 400.
fn number(q: &Map, key: &str, min: u32, max: u32) -> ApiResult<Option<u32>> {
    let Some(s) = given(q, key) else {
        return Ok(None);
    };
    match s.parse::<u32>() {
        Ok(n) if (min..=max).contains(&n) => Ok(Some(n)),
        _ => Err(ApiError::bad_request(format!(
            "'{key}' must be a number from {min} to {max}"
        ))),
    }
}

/// A comma list of numeric ids.
fn ids(q: &Map, key: &str, max: usize) -> ApiResult<Vec<u32>> {
    let Some(s) = given(q, key) else {
        return Ok(Vec::new());
    };
    let ids = s
        .split(',')
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(|p| p.parse::<u32>())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| {
            ApiError::bad_request(format!("'{key}' must be numeric ids, separated by commas"))
        })?;
    if ids.len() > max {
        return Err(ApiError::bad_request(format!(
            "'{key}' takes at most {max} ids"
        )));
    }
    Ok(ids)
}

/// A rating from 0 to 10; 0 asks for nothing.
fn rating(q: &Map, key: &str) -> ApiResult<Option<f64>> {
    match given(q, key).map(str::parse::<f64>) {
        None => Ok(None),
        Some(Ok(r)) if (0.0..=10.0).contains(&r) => Ok(Some(r).filter(|r| *r > 0.0)),
        Some(_) => Err(ApiError::bad_request(format!("'{key}' must be a number from 0 to 10"))),
    }
}

/// The region of the request ("CH"), else the configured one.
fn region(q: &Map, fallback: &str) -> ApiResult<String> {
    match given(q, "region") {
        None => Ok(fallback.to_owned()),
        Some(r) if r.len() == 2 && r.bytes().all(|b| b.is_ascii_alphabetic()) => {
            Ok(r.to_ascii_uppercase())
        }
        Some(_) => Err(ApiError::bad_request(
            "'region' must be a two-letter country code",
        )),
    }
}

fn today() -> String {
    iso(now_ms())[..10].to_owned()
}

// ---------- discover ----------

/// TMDB path and parameters for a discover request; `today` is `YYYY-MM-DD`.
fn discover_query(
    kind: MediaType,
    q: &Map,
    fallback_region: &str,
    today: &str,
) -> ApiResult<(String, Vec<(&'static str, String)>)> {
    let movie = kind == MediaType::Movie;
    let page = number(q, "page", 1, 500)?.unwrap_or(1);
    let region = region(q, fallback_region)?;
    let sort = given(q, "sort").unwrap_or("popular");
    if !matches!(sort, "popular" | "top" | "new" | "trend") {
        return Err(ApiError::bad_request(
            "'sort' must be popular, top, new or trend",
        ));
    }
    let genres = ids(q, "genres", 10)?;
    let without = ids(q, "without_genres", 10)?;
    let any_genre = match given(q, "genres_mode").unwrap_or("all") {
        "all" => false,
        "any" => true,
        _ => return Err(ApiError::bad_request("'genres_mode' must be all or any")),
    };
    let services = ids(q, "services", 40)?;
    let from = number(q, "year_from", 1870, 2100)?;
    let to = number(q, "year_to", 1870, 2100)?;
    if let (Some(a), Some(b)) = (from, to)
        && a > b
    {
        return Err(ApiError::bad_request(
            "'year_from' must not be after 'year_to'",
        ));
    }
    let runtime = number(q, "runtime_max", 1, 1000)?;
    let rating_min = rating(q, "rating_min")?;
    let rating_max = rating(q, "rating_max")?;
    if let (Some(a), Some(b)) = (rating_min, rating_max)
        && a > b
    {
        return Err(ApiError::bad_request("'rating_min' must not be above 'rating_max'"));
    }
    let votes_min = number(q, "votes_min", 1, 1_000_000)?;
    let votes_max = number(q, "votes_max", 1, 1_000_000)?;
    if let (Some(a), Some(b)) = (votes_min, votes_max)
        && a > b
    {
        return Err(ApiError::bad_request("'votes_min' must not be above 'votes_max'"));
    }
    let original = match given(q, "original") {
        None => None,
        Some(l) if l.len() == 2 && l.bytes().all(|b| b.is_ascii_lowercase()) => Some(l.to_owned()),
        Some(_) => {
            return Err(ApiError::bad_request(
                "'original' must be a two-letter language code",
            ));
        }
    };

    let mut p = vec![("page", page.to_string())];
    let filtered = !genres.is_empty()
        || !without.is_empty()
        || !services.is_empty()
        || from.is_some()
        || to.is_some()
        || runtime.is_some()
        || rating_min.is_some()
        || rating_max.is_some()
        || votes_min.is_some()
        || votes_max.is_some()
        || original.is_some();
    if sort == "trend" && !filtered {
        return Ok((format!("/trending/{}/day", kind.as_str()), p));
    }

    let (gte, lte) = if movie {
        ("primary_release_date.gte", "primary_release_date.lte")
    } else {
        ("first_air_date.gte", "first_air_date.lte")
    };
    p.push(("include_adult", "false".into()));
    // votes needed: "top" and a rating mean nothing with a handful of votes (unrated titles count as 0)
    let mut votes = 0;
    p.push((
        "sort_by",
        match sort {
            "top" => {
                votes = if movie { 300 } else { 150 };
                "vote_average.desc".into()
            }
            "new" => {
                votes = 20;
                format!(
                    "{}.desc",
                    if movie {
                        "primary_release_date"
                    } else {
                        "first_air_date"
                    }
                )
            }
            _ => "popularity.desc".into(),
        },
    ));
    if rating_min.is_some() || rating_max.is_some() {
        votes = votes.max(50);
    }
    if let Some(r) = rating_min {
        p.push(("vote_average.gte", r.to_string()));
    }
    if let Some(r) = rating_max {
        p.push(("vote_average.lte", r.to_string()));
    }
    // a floor given by hand replaces the one of the sorting
    if let Some(n) = votes_min {
        votes = n;
    }
    if votes > 0 {
        p.push(("vote_count.gte", votes.to_string()));
    }
    if let Some(n) = votes_max {
        p.push(("vote_count.lte", n.to_string()));
    }
    if let Some(y) = from {
        p.push((gte, format!("{y}-01-01")));
    }
    let end = to.map(|y| format!("{y}-12-31"));
    match end {
        Some(e) if sort != "new" || e.as_str() <= today => p.push((lte, e)),
        _ if sort == "new" => p.push((lte, today.to_owned())),
        _ => {}
    }
    let join = |v: &[u32], sep: &str| v.iter().map(u32::to_string).collect::<Vec<_>>().join(sep);
    if !genres.is_empty() {
        p.push(("with_genres", join(&genres, if any_genre { "|" } else { "," })));
    }
    if !without.is_empty() {
        p.push(("without_genres", join(&without, ",")));
    }
    if let Some(m) = runtime {
        // titles without a known runtime count as 0 minutes
        p.push(("with_runtime.gte", "1".into()));
        p.push(("with_runtime.lte", m.to_string()));
    }
    if let Some(l) = original {
        p.push(("with_original_language", l));
    }
    if !services.is_empty() {
        p.push(("watch_region", region));
        p.push(("with_watch_providers", join(&services, "|")));
        p.push(("with_watch_monetization_types", "flatrate|free|ads".into()));
    }
    Ok((format!("/discover/{}", kind.as_str()), p))
}

async fn discover(
    State(st): St,
    Path(ty): Path<String>,
    Query(q): Params,
) -> ApiResult<Json<Page>> {
    let kind = media_type(&ty)?;
    let (path, params) = discover_query(kind, &q, &st.tmdb.region, &today())?;
    let v = st.tmdb.get(&path, &params, Some(TTL_LIST)).await?;
    let mut page = model::page_from(&v, Some(kind));
    readable(&st.tmdb, kind, &path, &params, &mut page).await;
    Ok(Json(page))
}

/// Titles in a script the UI language does not use get the English title from the same page in English.
async fn readable(
    t: &Tmdb,
    kind: MediaType,
    path: &str,
    params: &[(&str, String)],
    page: &mut Page,
) {
    let lang = t.language();
    if !page
        .results
        .iter()
        .any(|i| model::foreign_script(&i.title, &lang))
    {
        return;
    }
    let Ok(en) = t.get_in("en-US", path, params, Some(TTL_LIST)).await else {
        return;
    };
    let en = model::items_from(&en, Some(kind));
    for it in page
        .results
        .iter_mut()
        .filter(|i| model::foreign_script(&i.title, &lang))
    {
        if let Some(e) = en
            .iter()
            .find(|e| e.id == it.id && !model::foreign_script(&e.title, &lang))
        {
            it.title = e.title.clone();
        }
    }
}

// ---------- services ----------

/// Services shown for a region.
const SERVICES_MAX: usize = 40;

#[derive(Debug, Clone, Serialize, PartialEq)]
struct Service {
    id: u64,
    name: String,
    logo: Option<String>,
}

#[derive(Debug, Serialize)]
struct WhereToWatch {
    region: String,
    link: Option<String>,
    flatrate: Vec<Service>,
    free: Vec<Service>,
    ads: Vec<Service>,
    rent: Vec<Service>,
    buy: Vec<Service>,
}

/// The place of a service in a region; TMDB's general order when the region has none.
fn priority(v: &Value, region: &str) -> i64 {
    v["display_priorities"][region]
        .as_i64()
        .or_else(|| v["display_priority"].as_i64())
        .unwrap_or(i64::MAX)
}

/// TMDB provider lists as one list: each service once, by its best place.
fn services_from(lists: &[&Value], region: &str, max: usize) -> Vec<Service> {
    let mut found: Vec<(i64, Service)> = Vec::new();
    for v in lists.iter().filter_map(|l| l.as_array()).flatten() {
        let (Some(id), Some(name)) = (v["provider_id"].as_u64(), model::str_of(v, "provider_name"))
        else {
            continue;
        };
        let place = priority(v, region);
        match found.iter_mut().find(|(_, s)| s.id == id) {
            Some(known) => known.0 = known.0.min(place),
            None => found.push((
                place,
                Service {
                    id,
                    name: name.trim().to_owned(),
                    logo: model::image("w92", v, "logo_path"),
                },
            )),
        }
    }
    found.sort_by_key(|(place, _)| *place);
    found.into_iter().take(max).map(|(_, s)| s).collect()
}

/// The part of `/watch/providers` for one region; empty lists when the title runs nowhere there.
fn where_from(v: &Value, region: String) -> WhereToWatch {
    let here = &v["results"][region.as_str()];
    let of = |key: &str| services_from(&[&here[key]], &region, SERVICES_MAX);
    let (flatrate, free, ads, rent, buy) =
        (of("flatrate"), of("free"), of("ads"), of("rent"), of("buy"));
    WhereToWatch {
        link: model::str_of(here, "link"),
        flatrate,
        free,
        ads,
        rent,
        buy,
        region,
    }
}

async fn where_to_watch(
    State(st): St,
    Path((ty, id)): Path<(String, String)>,
    Query(q): Params,
) -> ApiResult<Json<WhereToWatch>> {
    let (kind, id, region) = (
        media_type(&ty)?,
        numeric_id(&id)?,
        region(&q, &st.tmdb.region)?,
    );
    let v = st
        .tmdb
        .get(
            &format!("/{}/{id}/watch/providers", kind.as_str()),
            &[],
            Some(TTL_TITLE),
        )
        .await?;
    Ok(Json(where_from(&v, region)))
}

async fn services(State(st): St, Query(q): Params) -> ApiResult<Json<Vec<Service>>> {
    let region = region(&q, &st.tmdb.region)?;
    let params = [("watch_region", region.clone())];
    let (movie, tv) = tokio::try_join!(
        st.tmdb
            .get("/watch/providers/movie", &params, Some(TTL_TITLE)),
        st.tmdb.get("/watch/providers/tv", &params, Some(TTL_TITLE)),
    )?;
    Ok(Json(services_from(
        &[&movie["results"], &tv["results"]],
        &region,
        SERVICES_MAX,
    )))
}

// ---------- calendar ----------

const DAY_MS: i64 = 86_400_000;
const CALENDAR_DAYS: u32 = 42;
const CALENDAR_DAYS_MAX: u32 = 90;
/// Titles asked per calendar, and how many at once.
const CALENDAR_TITLES: usize = 120;
const PARALLEL: usize = 8;
/// Series seen in this time count as followed.
const FOLLOWED_MS: i64 = 180 * DAY_MS;
const CALENDAR_TTL: Duration = Duration::from_secs(30 * 60);
const CALENDARS_KEPT: usize = 16;
/// Pages of popular titles per question when the calendar shows more than the viewer's own.
const POPULAR_PAGES: u32 = 2;
/// A popular show with episodes on more days than this in one calendar is a daily one and would bury the rest.
const POPULAR_DAYS_MAX: usize = 12;
/// TMDB genres left out of the popular shows: news, reality, soap, talk.
const POPULAR_WITHOUT: &str = "10763,10764,10766,10767";

#[derive(Debug, Clone, Serialize)]
struct Entry {
    item: Item,
    kind: &'static str,
    season: Option<u32>,
    episode: Option<u32>,
    episode_name: Option<String>,
    still: Option<String>,
    /// Network or service of a show, as far as TMDB knows it.
    network: Option<String>,
    /// How a film starts: "cinema" or "digital".
    release: Option<&'static str>,
    /// Followed by the viewer, not just popular.
    mine: bool,
    /// Place among the popular titles; the viewer's own have none.
    #[serde(skip)]
    rank: usize,
}

#[derive(Debug, Clone, Serialize)]
struct Day {
    date: String,
    entries: Vec<Entry>,
}

#[derive(Debug, Clone, Serialize)]
struct Calendar {
    days: Vec<Day>,
}

/// First and last day (`YYYY-MM-DD`, so they compare as text).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct Span {
    from: String,
    to: String,
}

impl Span {
    fn has(&self, day: &str) -> bool {
        self.from.as_str() <= day && day <= self.to.as_str()
    }
}

/// The titles belong to the key: a changed watchlist (or history) asks again at once.
#[derive(PartialEq, Eq, Hash)]
struct CalendarKey {
    lang: String,
    region: String,
    span: Span,
    titles: Vec<(MediaType, u64)>,
    popular: bool,
}

static CALENDARS: LazyLock<Mutex<HashMap<CalendarKey, (Instant, Calendar)>>> = LazyLock::new(Default::default);

/// Milliseconds since 1970 of a calendar day; `None` unless it is a real `YYYY-MM-DD`.
fn day_ms(day: &str) -> Option<i64> {
    let b = day.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' || !b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit()) {
        return None;
    }
    let num = |from: usize, to: usize| day[from..to].parse::<i64>().ok();
    let (y, m, d) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    // days from civil, the inverse of `scan::iso`
    let y0 = if m <= 2 { y - 1 } else { y };
    let era = y0.div_euclid(400);
    let yoe = y0 - era * 400;
    let doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    let ms = days * DAY_MS;
    // a day like 2026-02-30 comes back as another one
    (iso(ms).get(..10) == Some(day)).then_some(ms)
}

fn span(q: &Map, today: &str) -> ApiResult<Span> {
    let from = given(q, "from").unwrap_or(today);
    let days = number(q, "days", 1, CALENDAR_DAYS_MAX)?.unwrap_or(CALENDAR_DAYS);
    let start = day_ms(from)
        .filter(|_| ("1900".."2200").contains(&&from[..4]))
        .ok_or_else(|| ApiError::bad_request("'from' must be a date like 2026-12-31"))?;
    Ok(Span { from: from.to_owned(), to: iso(start + (i64::from(days) - 1) * DAY_MS)[..10].to_owned() })
}

/// What the calendar follows: series being watched, the watchlist, likes, then series from the history.
fn followed(db: &Db, now: i64) -> ApiResult<Vec<Item>> {
    let recent = |at: i64| now - at <= FOLLOWED_MS;
    let tv = |i: &Item| i.kind == MediaType::Tv;
    let mut all: Vec<Item> = Vec::new();
    all.extend(db.progress_all()?.into_iter().filter(|r| !r.hidden && recent(r.updated_at)).map(|r| r.meta.item).filter(tv));
    all.extend(db.list()?);
    all.extend(db.cards_dated(Cards::Likes)?.into_iter().map(|(i, _)| i).filter(tv));
    all.extend(db.history_list(5000)?.into_iter().filter(|r| recent(r.watched_at)).map(|r| r.meta.item).filter(tv));
    let mut seen = HashSet::new();
    all.retain(|i| seen.insert((i.kind, i.id)));
    Ok(all)
}

fn day_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v[key].as_str().and_then(|d| d.get(..10))
}

/// The seasons of a show (`/tv/{id}`) that can have episodes in the span.
fn seasons_in(show: &Value, span: &Span) -> Vec<u32> {
    let number = |v: &Value| v["season_number"].as_u64().and_then(|n| u32::try_from(n).ok()).filter(|n| *n > 0);
    let (last, next) = (&show["last_episode_to_air"], &show["next_episode_to_air"]);
    let mut seasons = Vec::new();
    if day_of(next, "air_date").is_some_and(|d| d <= span.to.as_str()) {
        seasons.extend(number(next));
    }
    if day_of(last, "air_date").is_some_and(|d| d >= span.from.as_str()) {
        seasons.extend(number(last));
    }
    for s in show["seasons"].as_array().into_iter().flatten() {
        if day_of(s, "air_date").is_some_and(|d| span.has(d)) {
            seasons.extend(number(s));
        }
    }
    seasons.sort_unstable();
    seasons.dedup();
    seasons
}

fn episode_entry(item: &Item, e: &Value, span: &Span) -> Option<(String, Entry)> {
    let day = day_of(e, "air_date").filter(|d| span.has(d))?;
    let num = |key: &str| e[key].as_u64().and_then(|n| u32::try_from(n).ok());
    let entry = Entry {
        item: item.clone(),
        kind: "episode",
        season: Some(num("season_number")?),
        episode: Some(num("episode_number")?),
        episode_name: model::str_of(e, "name"),
        still: model::image("w300", e, "still_path"),
        network: None,
        release: None,
        mine: true,
        rank: 0,
    };
    Some((day.to_owned(), entry))
}

/// Cinema and digital start of a film (`/movie/{id}` with `release_dates`) in the region, as far as in the span.
fn starts(v: &Value, region: &str, span: &Span) -> Vec<(String, &'static str)> {
    let here = v["release_dates"]["results"].as_array().into_iter().flatten().find(|r| r["iso_3166_1"] == region);
    let dates = here.and_then(|r| r["release_dates"].as_array());
    // TMDB types: 2 limited, 3 cinema, 4 digital
    let first = |ty: u64| dates.into_iter().flatten().filter(|d| d["type"] == ty).filter_map(|d| day_of(d, "release_date")).min();
    let cinema = first(3).or_else(|| first(2)).map(|d| (d, "cinema"));
    let digital = first(4).map(|d| (d, "digital"));
    let mut days: Vec<_> = [cinema, digital].into_iter().flatten().filter(|(d, _)| span.has(d)).map(|(d, how)| (d.to_owned(), how)).collect();
    days.dedup_by(|b, a| a.0 == b.0);
    days
}

/// The card in the language of the answer; the stored title stays when TMDB only has one in a foreign script.
fn fresh_card(stored: &Item, v: &Value, lang: &str) -> Item {
    match model::item_from(v, Some(stored.kind)) {
        Some(new) if !model::foreign_script(&new.title, lang) => new,
        _ => stored.clone(),
    }
}

async fn entries_of(st: &AppState, item: Item, region: &str, span: &Span) -> ApiResult<Vec<(String, Entry)>> {
    let lang = st.tmdb.language();
    let id = item.id;
    if item.kind == MediaType::Movie {
        let params = [("append_to_response", "release_dates".to_owned())];
        let v = st.tmdb.get(&format!("/movie/{id}"), &params, Some(TTL_SHOW)).await?;
        let item = fresh_card(&item, &v, &lang);
        let entry = Entry {
            item,
            kind: "movie",
            season: None,
            episode: None,
            episode_name: None,
            still: None,
            network: None,
            release: None,
            mine: true,
            rank: 0,
        };
        return Ok(starts(&v, region, span).into_iter().map(|(day, how)| (day, Entry { release: Some(how), ..entry.clone() })).collect());
    }
    let show = st.tmdb.get(&format!("/tv/{id}"), &[], Some(TTL_SHOW)).await?;
    let item = fresh_card(&item, &show, &lang);
    let mut found = Vec::new();
    for season in seasons_in(&show, span) {
        let episodes = crate::progress::season_episodes(st, id, season).await?;
        found.extend(episodes.iter().filter_map(|e| episode_entry(&item, e, span)));
    }
    // the season page can be older than the show page
    if let Some((day, next)) = episode_entry(&item, &show["next_episode_to_air"], span)
        && !found.iter().any(|(_, e)| (e.season, e.episode) == (next.season, next.episode))
    {
        found.push((day, next));
    }
    let network = show["networks"].as_array().and_then(|n| n.first()).and_then(|n| model::str_of(n, "name"));
    for (_, e) in &mut found {
        e.network.clone_from(&network);
    }
    Ok(found)
}

/// TMDB questions for what is popular in the span: films starting in the region, running shows, new shows.
fn popular_queries(region: &str, language: &str, span: &Span) -> [(MediaType, &'static str, Vec<(&'static str, String)>); 3] {
    let most = || ("sort_by", "popularity.desc".to_owned());
    let without = || ("without_genres", POPULAR_WITHOUT.to_owned());
    let (from, to) = (|| span.from.clone(), || span.to.clone());
    let own = language.split('-').next().unwrap_or("en");
    let spoken = if own == "en" { own.to_owned() } else { format!("{own}|en") };
    [
        (
            MediaType::Movie,
            "/discover/movie",
            vec![most(), ("region", region.to_owned()), ("with_release_type", "2|3".into()), ("release_date.gte", from()), ("release_date.lte", to())],
        ),
        (
            MediaType::Tv,
            "/discover/tv",
            vec![most(), without(), ("vote_count.gte", "100".into()), ("air_date.gte", from()), ("air_date.lte", to())],
        ),
        // a new show has no votes yet: worldwide popularity alone would fill the days with shows never released here
        (
            MediaType::Tv,
            "/discover/tv",
            vec![most(), without(), ("with_original_language", spoken), ("first_air_date.gte", from()), ("first_air_date.lte", to())],
        ),
    ]
}

async fn popular_page(t: &Tmdb, kind: MediaType, path: &'static str, params: Vec<(&'static str, String)>) -> ApiResult<Page> {
    let v = t.get(path, &params, Some(TTL_SHOW)).await?;
    let mut page = model::page_from(&v, Some(kind));
    readable(t, kind, path, &params, &mut page).await;
    Ok(page)
}

/// Popular titles with a date in the span, the most popular first. Titles nobody could read or see are left out.
async fn popular(t: &Tmdb, region: &str, span: &Span) -> ApiResult<Vec<Item>> {
    let lang = t.language();
    let mut asked = Vec::new();
    for (kind, path, params) in popular_queries(region, &lang, span) {
        for n in 1..=POPULAR_PAGES {
            let mut params = params.clone();
            params.push(("page", n.to_string()));
            asked.push(popular_page(t, kind, path, params));
        }
    }
    let pages: Vec<ApiResult<Page>> = futures_util::stream::iter(asked).buffered(PARALLEL).collect().await;
    // the pages of one question follow each other; the questions take turns, so films and shows share the first places
    let mut lists: Vec<std::vec::IntoIter<Item>> = Vec::new();
    for (n, page) in pages.into_iter().enumerate() {
        let results = page?.results;
        match lists.last_mut().filter(|_| n % POPULAR_PAGES as usize != 0) {
            Some(list) => *list = list.by_ref().chain(results).collect::<Vec<_>>().into_iter(),
            None => lists.push(results.into_iter()),
        }
    }
    let mut items = Vec::new();
    loop {
        let before = items.len();
        items.extend(lists.iter_mut().filter_map(Iterator::next));
        if items.len() == before {
            break;
        }
    }
    items.retain(|i| i.backdrop.is_some() && i.poster.is_some() && !model::foreign_script(&i.title, &lang));
    Ok(items)
}

/// Entries of a title the viewer does not follow; a daily show has none.
fn as_popular(mut found: Vec<(String, Entry)>, rank: usize) -> Vec<(String, Entry)> {
    if found.iter().map(|(day, _)| day).collect::<HashSet<_>>().len() > POPULAR_DAYS_MAX {
        return Vec::new();
    }
    for (_, e) in &mut found {
        e.mine = false;
        e.rank = rank;
    }
    found
}

fn by_day(mut found: Vec<(String, Entry)>) -> Calendar {
    // the viewer's own titles lead each day, the popular ones follow by rank
    found.sort_by(|(a, x), (b, y)| {
        (a, !x.mine, x.rank, &x.item.title, x.item.id, x.season, x.episode).cmp(&(b, !y.mine, y.rank, &y.item.title, y.item.id, y.season, y.episode))
    });
    let mut days: Vec<Day> = Vec::new();
    for (date, entry) in found {
        match days.last_mut() {
            Some(d) if d.date == date => d.entries.push(entry),
            _ => days.push(Day { date, entries: vec![entry] }),
        }
    }
    Calendar { days }
}

async fn calendar(State(st): St, Query(q): Params) -> ApiResult<Json<Calendar>> {
    let region = region(&q, &st.tmdb.region)?;
    let span = span(&q, &today())?;
    // `scope=all`: popular titles as well, else only what the viewer follows
    let with_popular = given(&q, "scope") == Some("all");
    let first_year = span.from[..4].parse::<i32>().unwrap_or(0);
    let mut titles = followed(&st.db, now_ms())?;
    // a film from years ago has its start behind it and would only use up a slot
    titles.retain(|i| i.kind == MediaType::Tv || i.year.is_none_or(|y| y >= first_year - 1));
    titles.truncate(CALENDAR_TITLES);

    let key = CalendarKey {
        lang: st.tmdb.language(),
        region: region.clone(),
        span: span.clone(),
        titles: titles.iter().map(|i| (i.kind, i.id)).collect(),
        popular: with_popular,
    };
    {
        let mut kept = CALENDARS.lock().unwrap_or_else(|e| e.into_inner());
        kept.retain(|_, (at, _)| at.elapsed() < CALENDAR_TTL);
        if let Some((_, c)) = kept.get(&key) {
            return Ok(Json(c.clone()));
        }
    }

    let (mut found, mut failed, mut problem) = (Vec::new(), 0, None);
    let mut asked = titles.len();
    // `None`: the viewer's own
    let mut wanted: Vec<(Option<usize>, Item)> = titles.into_iter().map(|i| (None, i)).collect();
    if with_popular {
        match popular(&st.tmdb, &region, &span).await {
            Ok(items) => {
                let mut seen: HashSet<_> = wanted.iter().map(|(_, i)| (i.kind, i.id)).collect();
                wanted.extend(items.into_iter().filter(|i| seen.insert((i.kind, i.id))).enumerate().map(|(n, i)| (Some(n), i)));
                asked = wanted.len();
            }
            Err(e) => {
                asked += 1;
                failed += 1;
                problem = Some(e);
            }
        }
    }
    let answers: Vec<ApiResult<Vec<(String, Entry)>>> = futures_util::stream::iter(wanted.into_iter().map(|(rank, i)| {
        let (st, region, span) = (&st, &region, &span);
        async move {
            let entries = entries_of(st, i, region, span).await?;
            Ok(match rank {
                Some(rank) => as_popular(entries, rank),
                None => entries,
            })
        }
    }))
    .buffer_unordered(PARALLEL)
    .collect()
    .await;
    for answer in answers {
        match answer {
            Ok(entries) => found.extend(entries),
            Err(e) => {
                failed += 1;
                problem = Some(e);
            }
        }
    }
    // single titles may be gone from TMDB; without any answer the reason goes to the UI
    if let Some(e) = problem.filter(|_| failed == asked) {
        return Err(e);
    }
    let calendar = by_day(found);
    if failed == 0 {
        let mut kept = CALENDARS.lock().unwrap_or_else(|e| e.into_inner());
        if kept.len() >= CALENDARS_KEPT {
            kept.clear();
        }
        kept.insert(key, (Instant::now(), calendar.clone()));
    }
    Ok(Json(calendar))
}

// ---------- CSV import ----------

const CSV_ROWS: usize = 2000;
/// A Letterboxd list starts with lines about the list itself; the table comes after them.
const CSV_PREAMBLE: usize = 10;

/// Reads CSV text: quoted fields with commas, line breaks and doubled quotes, any line ending, a BOM. Blank lines are left out.
fn csv_records(text: &str) -> Vec<Vec<String>> {
    let text = text.trim_start_matches('\u{feff}');
    let head = text.lines().next().unwrap_or_default();
    // spreadsheets with a German setup save with semicolons
    let sep = if !head.contains(',') && head.contains(';') { ';' } else { ',' };
    let (mut records, mut record, mut field) = (Vec::new(), Vec::new(), String::new());
    let mut quoted = false;
    let mut chars = text.chars().peekable();
    let mut end = |record: &mut Vec<String>, field: &mut String| {
        record.push(std::mem::take(field));
        let done = std::mem::take(record);
        if done.iter().any(|f| !f.trim().is_empty()) {
            records.push(done);
        }
    };
    while let Some(c) = chars.next() {
        match c {
            '"' if quoted && chars.peek() == Some(&'"') => {
                chars.next();
                field.push('"');
            }
            '"' if quoted => quoted = false,
            _ if quoted => field.push(c),
            // a quote in the middle of a plain field is only a character
            '"' if field.trim().is_empty() => {
                field.clear();
                quoted = true;
            }
            _ if c == sep => record.push(std::mem::take(&mut field)),
            '\r' if chars.peek() == Some(&'\n') => {}
            '\n' | '\r' => end(&mut record, &mut field),
            _ => field.push(c),
        }
    }
    end(&mut record, &mut field);
    records
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Source {
    Letterboxd,
    Imdb,
    Trakt,
}

/// A row of the file, reduced to what finds the title.
#[derive(Debug, Clone, PartialEq, Default)]
struct Row {
    title: String,
    year: Option<i32>,
    imdb: Option<String>,
    tmdb: Option<(MediaType, u64)>,
    /// Where a search by title looks; empty: only the ids count.
    search: Vec<MediaType>,
    episode: Option<(u32, u32)>,
    /// When it was seen, as far as the file says (Unix ms).
    watched_at: Option<i64>,
}

/// Unix ms of `2024-03-01`, `2024-03-01T20:15:00Z` or `2024-03-01 20:15:00`. A day without a time counts as noon,
/// so it stays the same day in every European time zone. `None` for 1970 (Trakt's "unknown") and for the future.
fn watched_ms(text: &str, now: i64) -> Option<i64> {
    let day = day_ms(text.get(..10)?)?;
    let part = |from: usize, max: i64| text.get(from..from + 2)?.parse::<i64>().ok().filter(|n| (0..max).contains(n));
    let time = || Some((part(11, 24)? * 60 + part(14, 60)?) * 60_000);
    let at = day + time().unwrap_or(DAY_MS / 2);
    (day > 366 * DAY_MS && day <= now).then_some(at.min(now))
}

impl Row {
    fn label(&self) -> String {
        let title = if self.title.is_empty() { self.imdb.as_deref().unwrap_or("?") } else { &self.title };
        let title: String = title.chars().take(200).collect();
        match (self.year, self.episode) {
            (_, Some((s, e))) => format!("{title} S{s:02}E{e:02}"),
            (Some(y), _) => format!("{title} ({y})"),
            _ => title,
        }
    }
}

/// Column names in lower case with single `_`, so "Title Type" and "title_type" are the same.
fn column(name: &str) -> String {
    name.trim().to_lowercase().replace([' ', '-'], "_")
}

fn source_of(columns: &[String]) -> Option<Source> {
    let has = |name: &str| columns.iter().any(|c| c == name);
    if has("const") && has("title") {
        Some(Source::Imdb)
    } else if has("name") && has("year") && (has("letterboxd_uri") || has("url")) {
        Some(Source::Letterboxd)
    } else if (has("title") || has("show_title"))
        && ["trakt_id", "trakt", "tmdb_id", "imdb_id", "trakt_rating", "watched_at", "listed_at", "collected_at", "rated_at"].iter().any(|c| has(c))
    {
        Some(Source::Trakt)
    } else {
        None
    }
}

fn row_from(source: Source, columns: &[String], record: &[String]) -> Row {
    let get = |names: &[&str]| -> Option<&str> {
        names.iter().filter_map(|n| columns.iter().position(|c| c == n)).filter_map(|i| record.get(i)).map(|s| s.trim()).find(|s| !s.is_empty())
    };
    let year = |s: &str| s.get(..4).and_then(|y| y.parse::<i32>().ok()).filter(|y| (1870..=2200).contains(y));
    let imdb = |s: &str| (s.len() > 2 && s.len() <= 12 && s.starts_with("tt") && s[2..].bytes().all(|b| b.is_ascii_digit())).then(|| s.to_owned());
    if source == Source::Letterboxd {
        // Letterboxd also carries some mini series
        return Row {
            title: get(&["name"]).unwrap_or_default().to_owned(),
            year: get(&["year"]).and_then(year),
            search: vec![MediaType::Movie, MediaType::Tv],
            watched_at: get(&["watched_date", "date"]).and_then(|d| watched_ms(d, now_ms())),
            ..Row::default()
        };
    }
    let ty: String = get(&["title_type", "type", "media_type"]).unwrap_or("movie").to_lowercase().chars().filter(char::is_ascii_alphabetic).collect();
    let num = |names: &[&str]| get(names).and_then(|n| n.parse::<u32>().ok());
    let is_episode = matches!(ty.as_str(), "episode" | "tvepisode");
    let kind = match ty.as_str() {
        "movie" | "movies" | "film" | "tvmovie" | "short" | "video" | "tvspecial" | "tvshort" => Some(MediaType::Movie),
        "tvseries" | "tvminiseries" | "show" | "shows" | "series" | "tv" => Some(MediaType::Tv),
        _ => None,
    };
    let episode = if is_episode { num(&["season_number", "season"]).zip(num(&["episode_number", "episode"])) } else { None };
    Row {
        title: get(if is_episode { &["show_title", "title"] } else { &["title", "show_title"] }).unwrap_or_default().to_owned(),
        year: if is_episode { get(&["show_year"]).and_then(year) } else { get(&["year", "release_year", "released"]).and_then(year) },
        imdb: get(&["const", "imdb_id", "imdb"]).and_then(imdb),
        tmdb: match (kind, is_episode) {
            (Some(k), _) => get(&["tmdb_id", "tmdb"]).and_then(|n| n.parse().ok()).map(|n| (k, n)),
            (None, true) => get(&["show_tmdb_id"]).and_then(|n| n.parse().ok()).map(|n| (MediaType::Tv, n)),
            _ => None,
        },
        search: kind.or((episode.is_some() && get(&["show_title"]).is_some()).then_some(MediaType::Tv)).into_iter().collect(),
        episode,
        // IMDb knows only the day of the rating
        watched_at: get(&["watched_at", "last_watched_at", "date_rated"]).and_then(|d| watched_ms(d, now_ms())),
    }
}

/// The rows of a Letterboxd, IMDb or Trakt file, or a clear 400.
fn csv_rows(text: &str) -> ApiResult<(Source, Vec<Row>)> {
    let records = csv_records(text);
    let table = records.iter().take(CSV_PREAMBLE).enumerate().find_map(|(at, r)| {
        let columns: Vec<String> = r.iter().map(|c| column(c)).collect();
        source_of(&columns).map(|s| (at, s, columns))
    });
    let Some((at, source, columns)) = table else {
        return Err(ApiError::bad_request("this is not a CSV file from Letterboxd, IMDb or Trakt"));
    };
    let rows = &records[at + 1..];
    if rows.is_empty() {
        return Err(ApiError::bad_request("this CSV file has no titles"));
    }
    if rows.len() > CSV_ROWS {
        return Err(ApiError::bad_request(format!("at most {CSV_ROWS} rows per file")));
    }
    Ok((source, rows.iter().map(|r| row_from(source, &columns, r)).collect()))
}

/// The one search result that carries exactly this title and year (one year off is fine: festival and cinema years
/// differ). Without a year the title must be the only one of its name.
fn exact_match(v: &Value, kind: MediaType, title: &str, year: Option<i32>) -> Option<Item> {
    let wanted = normalize(title);
    if wanted.is_empty() {
        return None;
    }
    let original = if kind == MediaType::Movie { "original_title" } else { "original_name" };
    let same: Vec<(Item, u64)> = v["results"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| {
            let item = model::item_from(r, Some(kind))?;
            let hit = normalize(&item.title) == wanted || model::str_of(r, original).is_some_and(|o| normalize(&o) == wanted);
            hit.then(|| (item, r["vote_count"].as_u64().unwrap_or(0)))
        })
        .collect();
    match year {
        None => <[_; 1]>::try_from(same).ok().map(|[(item, _)]| item),
        Some(y) => same
            .into_iter()
            .filter_map(|(i, votes)| i.year.map(|iy| ((iy - y).abs(), votes, i)))
            .filter(|(off, _, _)| *off <= 1)
            .min_by_key(|(off, votes, _)| (*off, std::cmp::Reverse(*votes)))
            .map(|(_, _, i)| i),
    }
}

/// The title of a row, with season and episode when the row is a single episode.
async fn find_row(t: &Tmdb, row: &Row) -> ApiResult<Option<(Item, Option<(u32, u32)>)>> {
    if let Some(tt) = &row.imdb {
        let v = t.get(&format!("/find/{tt}"), &[("external_source", "imdb_id".into())], Some(TTL_TITLE)).await?;
        for (key, kind) in [("movie_results", MediaType::Movie), ("tv_results", MediaType::Tv)] {
            if let Some(item) = model::item_from(&v[key][0], Some(kind)) {
                return Ok(Some((item, row.episode)));
            }
        }
        let e = &v["tv_episode_results"][0];
        let num = |key: &str| e[key].as_u64().and_then(|n| u32::try_from(n).ok());
        if let (Some(show), Some(s), Some(n)) = (e["show_id"].as_u64(), num("season_number"), num("episode_number")) {
            let v = t.get(&format!("/tv/{show}"), &[], Some(TTL_SHOW)).await?;
            return Ok(model::item_from(&v, Some(MediaType::Tv)).map(|i| (i, Some((s, n)))));
        }
    }
    if let Some((kind, id)) = row.tmdb {
        let v = t.get(&format!("/{}/{id}", kind.as_str()), &[], Some(TTL_TITLE)).await?;
        return Ok(model::item_from(&v, Some(kind)).map(|i| (i, row.episode)));
    }
    if row.title.is_empty() {
        return Ok(None);
    }
    for &kind in &row.search {
        let year_key = if kind == MediaType::Movie { "primary_release_year" } else { "first_air_date_year" };
        // the files carry English titles; with the year first (common names), then without (years differ by one)
        for with_year in [true, false] {
            let mut params = vec![("query", row.title.clone())];
            match row.year {
                Some(y) if with_year => params.push((year_key, y.to_string())),
                None if with_year => continue,
                _ => {}
            }
            let v = t.get_in("en-US", &format!("/search/{}", kind.as_str()), &params, Some(TTL_TITLE)).await?;
            if let Some(item) = exact_match(&v, kind, &row.title, row.year) {
                return Ok(Some((item, row.episode)));
            }
        }
    }
    Ok(None)
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Target {
    Watchlist,
    Watched,
}

#[derive(Debug, PartialEq)]
enum Stored {
    Added,
    Known,
    /// A whole series cannot be marked as watched from one row: the file does not say which episodes.
    Unfit,
}

fn store(db: &Db, target: Target, item: &Item, episode: Option<(u32, u32)>, watched_at: Option<i64>, paused: bool) -> ApiResult<Stored> {
    match target {
        Target::Watchlist if episode.is_some() => Ok(Stored::Unfit),
        Target::Watchlist => {
            if db.list()?.iter().any(|i| i.kind == item.kind && i.id == item.id) {
                return Ok(Stored::Known);
            }
            db.put(item)?;
            Ok(Stored::Added)
        }
        Target::Watched => {
            let (season, episode) = match (item.kind, episode) {
                (MediaType::Movie, _) => (0, 0),
                (MediaType::Tv, Some(at)) => at,
                (MediaType::Tv, None) => return Ok(Stored::Unfit),
            };
            let key = Key { kind: item.kind, id: item.id, season, episode };
            if db.progress_of(key.kind, key.id)?.iter().any(|r| r.key == key && r.finished) {
                return Ok(Stored::Known);
            }
            let meta = WatchMeta { item: item.clone(), episode_name: None, still: None, manual: true, prior: None };
            db.progress_mark_watched(&key, &meta)?;
            match watched_at {
                _ if paused => {}
                Some(at) => db.history_import(&key, &meta, at)?,
                None => db.history_mark(&key, &meta)?,
            }
            Ok(Stored::Added)
        }
    }
}

#[derive(Deserialize)]
struct CsvBody {
    text: String,
    target: Target,
}

#[derive(Debug, Default, Serialize)]
struct CsvDone {
    added: u32,
    known: u32,
    missed: Vec<String>,
}

async fn import_csv(State(st): St, body: Bytes) -> ApiResult<Json<CsvDone>> {
    let body: CsvBody = serde_json::from_slice(&body)
        .map_err(|_| ApiError::bad_request("body must be {\"text\": \"...\", \"target\": \"watchlist\" or \"watched\"}"))?;
    let (_, rows) = csv_rows(&body.text)?;
    let paused = crate::progress::load_history_settings(&st.db).paused;
    let tmdb = &st.tmdb;
    let mut done = CsvDone::default();
    let (mut answered, mut problem) = (false, None);
    // Stored one by one in the order of the file: a stopped import keeps what it has, the next one skips it.
    let mut found = futures_util::stream::iter(rows.into_iter().map(|row| async move {
        let result = find_row(tmdb, &row).await;
        (row, result)
    })).buffered(PARALLEL);
    while let Some((row, result)) = found.next().await {
        let stored = match result {
            Ok(hit) => {
                answered = true;
                match hit {
                    Some((mut item, episode)) => {
                        item.clean();
                        store(&st.db, body.target, &item, episode, row.watched_at, paused)?
                    }
                    None => Stored::Unfit,
                }
            }
            Err(e) => {
                problem = Some(e);
                Stored::Unfit
            }
        };
        match stored {
            Stored::Added => done.added += 1,
            Stored::Known => done.known += 1,
            Stored::Unfit => done.missed.push(row.label()),
        }
    }
    // no answer at all (offline, no token): the reason, not a list of missed titles
    if let Some(e) = problem.filter(|_| !answered) {
        return Err(e);
    }
    if body.target == Target::Watched && done.added > 0 {
        crate::reco::invalidate();
    }
    Ok(Json(done))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn map(pairs: &[(&str, &str)]) -> Map {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect()
    }

    fn query(kind: MediaType, pairs: &[(&str, &str)]) -> (String, Map) {
        let (path, p) = discover_query(kind, &map(pairs), "DE", "2026-12-25").unwrap();
        (
            path,
            p.into_iter().map(|(k, v)| (k.to_owned(), v)).collect(),
        )
    }

    #[test]
    fn discover_limits_the_votes() {
        let (path, p) = query(MediaType::Movie, &[("sort", "top"), ("rating_min", "7.5"), ("votes_min", "50"), ("votes_max", "800")]);
        assert_eq!((path.as_str(), p["vote_count.gte"].as_str(), p["vote_count.lte"].as_str()), ("/discover/movie", "50", "800"));
        let (path, p) = query(MediaType::Tv, &[("sort", "trend"), ("votes_max", "800")]);
        assert!(path == "/discover/tv" && !p.contains_key("vote_count.gte"), "a limit counts as a filter");
    }

    #[test]
    fn discover_combines_genres_and_a_rating_span() {
        let (_, p) = query(MediaType::Movie, &[("genres", "28,12")]);
        assert!(p["with_genres"] == "28,12" && !p.contains_key("without_genres"), "all of them unless asked otherwise");
        let (_, p) = query(MediaType::Movie, &[("genres", "28,12"), ("genres_mode", "any"), ("without_genres", "27, 53")]);
        assert_eq!((p["with_genres"].as_str(), p["without_genres"].as_str()), ("28|12", "27,53"));
        let (path, p) = query(MediaType::Tv, &[("sort", "trend"), ("without_genres", "16")]);
        assert_eq!((path.as_str(), p["without_genres"].as_str()), ("/discover/tv", "16"), "leaving out counts as a filter");

        let (_, p) = query(MediaType::Movie, &[("rating_min", "7"), ("rating_max", "9.5"), ("votes_min", "1000")]);
        assert_eq!(
            (p["vote_average.gte"].as_str(), p["vote_average.lte"].as_str(), p["vote_count.gte"].as_str()),
            ("7", "9.5", "1000")
        );
        let (_, p) = query(MediaType::Movie, &[("rating_max", "4")]);
        assert!(p["vote_count.gte"] == "50" && !p.contains_key("vote_average.gte"), "unrated titles stay out");
        assert!(discover_query(MediaType::Movie, &map(&[("rating_min", "8"), ("rating_max", "7")]), "DE", "2026-12-25").is_err());
    }

    #[test]
    fn discover_builds_the_tmdb_query() {
        let (path, p) = query(MediaType::Movie, &[("sort", "trend"), ("region", "CH")]);
        assert_eq!(
            (path.as_str(), p.len()),
            ("/trending/movie/day", 1),
            "trend without filters"
        );
        let (path, p) = query(MediaType::Movie, &[("sort", "trend"), ("genres", "18")]);
        assert_eq!(
            (path.as_str(), p["sort_by"].as_str()),
            ("/discover/movie", "popularity.desc")
        );

        let (_, p) = query(
            MediaType::Tv,
            &[
                ("sort", "top"),
                ("services", "8, 337"),
                ("region", "ch"),
                ("rating_min", "7.5"),
            ],
        );
        assert_eq!(p["with_watch_providers"], "8|337");
        assert_eq!(p["watch_region"], "CH");
        assert_eq!(p["with_watch_monetization_types"], "flatrate|free|ads");
        assert_eq!(
            (p["vote_count.gte"].as_str(), p["vote_average.gte"].as_str()),
            ("150", "7.5")
        );
        assert_eq!(p["include_adult"], "false");

        let (_, p) = query(
            MediaType::Movie,
            &[("sort", "new"), ("year_from", "2020"), ("year_to", "2026")],
        );
        assert_eq!(
            p["primary_release_date.lte"], "2026-12-25",
            "never past today"
        );
        assert_eq!(p["primary_release_date.gte"], "2020-01-01");
        assert_eq!(p["vote_count.gte"], "20");
        let (_, p) = query(
            MediaType::Movie,
            &[
                ("year_to", "1999"),
                ("runtime_max", "100"),
                ("original", "ja"),
                ("genres", ""),
            ],
        );
        assert_eq!(p["primary_release_date.lte"], "1999-12-31");
        assert_eq!(
            (
                p["with_runtime.lte"].as_str(),
                p["with_original_language"].as_str()
            ),
            ("100", "ja")
        );
        assert!(!p.contains_key("with_genres") && !p.contains_key("watch_region"));
    }

    #[test]
    fn discover_rejects_bad_parameters() {
        for bad in [
            ("page", "0"),
            ("page", "501"),
            ("sort", "best"),
            ("genres", "18,x"),
            ("genres", "1,2,3,4,5,6,7,8,9,10,11"),
            ("genres_mode", "some"),
            ("without_genres", "x"),
            ("rating_max", "11"),
            ("services", "netflix"),
            ("year_from", "99"),
            ("rating_min", "11"),
            ("rating_min", "NaN"),
            ("votes_min", "x"),
            ("votes_max", "0"),
            ("runtime_max", "-5"),
            ("original", "jpn"),
            ("region", "Schweiz"),
        ] {
            assert!(
                discover_query(MediaType::Movie, &map(&[bad]), "DE", "2026-12-25").is_err(),
                "{bad:?}"
            );
        }
        let turned = map(&[("year_from", "2020"), ("year_to", "2010")]);
        assert!(discover_query(MediaType::Movie, &turned, "DE", "2026-12-25").is_err());
    }

    #[test]
    fn services_are_merged_and_ordered() {
        let p = |id: u64, general: i64, ch: Option<i64>| {
            let mut v = json!({"provider_id": id, "provider_name": format!("S{id} "), "logo_path": "/l.png", "display_priority": general});
            if let Some(n) = ch {
                v["display_priorities"] = json!({ "CH": n });
            }
            v
        };
        let (movie, tv) = (
            json!([p(1, 0, Some(9)), p(2, 5, None)]),
            json!([p(1, 0, Some(3)), p(3, 1, Some(4))]),
        );
        let got = services_from(&[&movie, &tv], "CH", 40);
        assert_eq!(got.iter().map(|s| s.id).collect::<Vec<_>>(), [1, 3, 2]);
        assert_eq!(
            (got[0].name.as_str(), got[0].logo.as_deref()),
            ("S1", Some("https://image.tmdb.org/t/p/w92/l.png"))
        );
        assert_eq!(services_from(&[&movie, &tv], "CH", 2).len(), 2);

        let v = json!({"results": {"CH": {"link": "https://x.test/w", "flatrate": [p(8, 1, None)], "buy": []}}});
        let w = where_from(&v, "CH".into());
        assert_eq!(
            (
                w.flatrate.len(),
                w.buy.len(),
                w.rent.len(),
                w.link.as_deref()
            ),
            (1, 0, 0, Some("https://x.test/w"))
        );
        let none = where_from(&v, "AT".into());
        assert!(none.flatrate.is_empty() && none.link.is_none());
    }

    fn card(kind: &str, id: u64) -> Item {
        serde_json::from_value(json!({"id": id, "type": kind, "title": format!("T{id}"), "overview": ""})).unwrap()
    }

    #[test]
    fn calendar_span() {
        assert_eq!(day_ms("1970-01-02"), Some(DAY_MS));
        assert_eq!(day_ms("2024-02-29").map(|ms| iso(ms)[..10].to_owned()).as_deref(), Some("2024-02-29"));
        for bad in ["2026-02-29", "2026-13-01", "2026-1-1", "20261-1-1", "heute", "2026-00-10", "2026-01-0\u{e4}"] {
            assert_eq!(day_ms(bad), None, "{bad}");
        }
        let s = span(&map(&[("from", "2026-12-25"), ("days", "14")]), "2026-01-01").unwrap();
        assert_eq!((s.from.as_str(), s.to.as_str()), ("2026-12-25", "2027-01-07"));
        assert_eq!(span(&map(&[]), "2026-01-01").unwrap().to, "2026-02-11", "42 days from today");
        for bad in [("days", "91"), ("days", "0"), ("from", "25.12.2026"), ("from", "0001-01-01")] {
            assert!(span(&map(&[bad]), "2026-01-01").is_err(), "{bad:?}");
        }
    }

    #[test]
    fn calendar_reads_seasons_and_starts() {
        let s = Span { from: "2026-12-01".into(), to: "2026-12-31".into() };
        let show = json!({
            "last_episode_to_air": {"season_number": 2, "air_date": "2026-11-20"},
            "next_episode_to_air": {"season_number": 3, "air_date": "2026-12-05"},
            "seasons": [{"season_number": 0, "air_date": "2026-12-06"}, {"season_number": 4, "air_date": "2027-02-01"}]
        });
        assert_eq!(seasons_in(&show, &s), [3]);
        assert!(seasons_in(&json!({"last_episode_to_air": {"season_number": 2, "air_date": "2020-01-01"}}), &s).is_empty(), "ended");

        let ep = |day: &str| json!({"season_number": 3, "episode_number": 1, "air_date": day, "name": "Los"});
        let (day, e) = episode_entry(&card("tv", 1), &ep("2026-12-05"), &s).unwrap();
        assert_eq!((day.as_str(), e.season, e.episode, e.episode_name.as_deref()), ("2026-12-05", Some(3), Some(1), Some("Los")));
        assert!(episode_entry(&card("tv", 1), &ep("2027-01-05"), &s).is_none());

        let date = |ty: u64, day: &str| json!({"type": ty, "release_date": format!("{day}T00:00:00.000Z")});
        let film = json!({"release_dates": {"results": [
            {"iso_3166_1": "US", "release_dates": [date(3, "2026-12-02")]},
            {"iso_3166_1": "CH", "release_dates": [date(4, "2026-12-24"), date(3, "2026-12-10"), date(3, "2026-12-17"), date(5, "2026-12-30")]}
        ]}});
        assert_eq!(starts(&film, "CH", &s), [("2026-12-10".to_owned(), "cinema"), ("2026-12-24".to_owned(), "digital")]);
        assert!(starts(&film, "AT", &s).is_empty());

        let days = by_day(vec![("2026-12-24".into(), e.clone()), ("2026-12-05".into(), e.clone()), ("2026-12-24".into(), e)]).days;
        assert_eq!(days.iter().map(|d| (d.date.as_str(), d.entries.len())).collect::<Vec<_>>(), [("2026-12-05", 1), ("2026-12-24", 2)]);
    }

    #[test]
    fn calendar_puts_popular_titles_behind_the_own_ones() {
        let s = Span { from: "2026-12-01".into(), to: "2026-12-31".into() };
        let entry = |id: u64, day: &str| episode_entry(&card("tv", id), &json!({"season_number": 1, "episode_number": id, "air_date": day}), &s).unwrap();
        let mut found = as_popular(vec![entry(1, "2026-12-05")], 1);
        found.extend(as_popular(vec![entry(2, "2026-12-05")], 0));
        found.push(entry(3, "2026-12-05"));
        let days = by_day(found).days;
        assert_eq!(days[0].entries.iter().map(|e| (e.item.id, e.mine)).collect::<Vec<_>>(), [(3, true), (2, false), (1, false)]);

        let daily: Vec<_> = (1..=20).map(|d| entry(4, &format!("2026-12-{d:02}"))).collect();
        assert!(as_popular(daily, 0).is_empty(), "a daily show stays out");
        let season: Vec<_> = (1..=20).map(|_| entry(5, "2026-12-05")).collect();
        assert_eq!(as_popular(season, 0).len(), 20, "a whole season on one day stays");

        let [films, running, new] = popular_queries("CH", "de-CH", &s);
        assert!(films.2.contains(&("region", "CH".into())) && films.2.contains(&("release_date.lte", "2026-12-31".into())));
        assert!(running.2.contains(&("air_date.gte", "2026-12-01".into())) && new.2.contains(&("first_air_date.gte", "2026-12-01".into())));
    }

    #[test]
    fn calendar_follows_each_title_once() {
        let db = Db::open(std::path::Path::new(":memory:")).unwrap();
        db.put(&card("movie", 1)).unwrap();
        db.put(&card("tv", 2)).unwrap();
        db.card_put(Cards::Likes, &card("tv", 2)).unwrap();
        db.card_put(Cards::Likes, &card("tv", 3)).unwrap();
        db.card_put(Cards::Likes, &card("movie", 4)).unwrap();
        let ids = |now: i64| followed(&db, now).unwrap().iter().map(|i| i.id).collect::<Vec<_>>();
        assert_eq!(ids(now_ms()), [2, 1, 3], "liked films do not count");
        let meta = model::WatchMeta { item: card("tv", 5), episode_name: None, still: None, manual: true, prior: None };
        db.history_mark(&crate::db::Key { kind: MediaType::Tv, id: 5, season: 1, episode: 1 }, &meta).unwrap();
        assert_eq!(ids(now_ms()), [2, 1, 3, 5]);
        assert_eq!(ids(now_ms() + FOLLOWED_MS + DAY_MS), [2, 1, 3], "old history does not count");
    }

    #[test]
    fn csv_reader_copes_with_quotes_and_line_ends() {
        let got = csv_records("\u{feff}a,b\r\n\"x, \"\"y\"\"\",\"two\nlines\"\r\n\r\n5\" disc,\n last,\"\"");
        assert_eq!(got, [vec!["a", "b"], vec!["x, \"y\"", "two\nlines"], vec!["5\" disc", ""], vec![" last", ""]]);
        assert_eq!(csv_records("a;b\n1;\"2;3\""), [vec!["a", "b"], vec!["1", "2;3"]]);
        assert!(csv_records("\n\n").is_empty());
    }

    #[test]
    fn csv_files_are_recognised_by_their_header() {
        let (s, rows) = csv_rows("Date,Name,Year,Letterboxd URI,Rating\n2024-03-01,\"Crouching Tiger, Hidden Dragon\",2000,https://x.test/a,4.5").unwrap();
        assert_eq!((s, rows[0].title.as_str(), rows[0].year), (Source::Letterboxd, "Crouching Tiger, Hidden Dragon", Some(2000)));
        let (s, rows) = csv_rows("Letterboxd list export v7\nDate,Name,Tags,URL,Description\n2024-01-01,Mine,,https://x.test/l,\n\nPosition,Name,Year,URL,Description\n1,Dune,2021,https://x.test/d,").unwrap();
        assert_eq!((s, rows.len(), rows[0].title.as_str()), (Source::Letterboxd, 1, "Dune"));

        let imdb = "Const,Your Rating,Title,Title Type,Year\ntt0903747,9,Breaking Bad,TV Series,2008\ntt15239678,,Dune: Part Two,Movie,2024\nttx,,Spiel,Video Game,2020\ntt0959621,,Pilot,TV Episode,2008";
        let (s, rows) = csv_rows(imdb).unwrap();
        assert_eq!((s, rows[0].imdb.as_deref(), rows[0].search.as_slice()), (Source::Imdb, Some("tt0903747"), &[MediaType::Tv][..]));
        assert_eq!(rows[1].search, [MediaType::Movie]);
        assert!(rows[2].imdb.is_none() && rows[2].search.is_empty(), "games are never searched as films");
        assert!(rows[3].search.is_empty(), "an episode name is not a series");

        let trakt = "watched_at,type,title,year,show_title,season_number,episode_number,tmdb_id\n2024-01-01T20:00:00Z,episode,Pilot,2008,Breaking Bad,1,1,62085\n2024-01-02,movie,Dune,2021,,,,438631";
        let (s, rows) = csv_rows(trakt).unwrap();
        assert_eq!((s, rows[0].title.as_str(), rows[0].episode, rows[0].tmdb), (Source::Trakt, "Breaking Bad", Some((1, 1)), None));
        assert_eq!((rows[1].tmdb, rows[0].label().as_str(), rows[1].label().as_str()), (Some((MediaType::Movie, 438631)), "Breaking Bad S01E01", "Dune (2021)"));

        for bad in ["", "Titel,Jahr\nDune,2021", "title,year\nDune,2021", "Date,Name,Year,Letterboxd URI\n"] {
            assert!(csv_rows(bad).is_err(), "{bad:?}");
        }
        let long = format!("Date,Name,Year,Letterboxd URI\n{}", "2024-01-01,A,2000,u\n".repeat(CSV_ROWS + 1));
        assert!(csv_rows(&long).is_err());
    }

    #[test]
    fn csv_title_search_is_strict() {
        let film = |id: u64, title: &str, original: &str, date: &str, votes: u64| {
            json!({"id": id, "title": title, "original_title": original, "release_date": date, "vote_count": votes})
        };
        let v = json!({"results": [
            film(1, "Dune", "Dune", "2021-09-15", 9000),
            film(2, "Dune: Part Two", "Dune: Part Two", "2024-02-27", 8000),
            film(3, "Dune", "Dune", "1984-12-14", 3000),
            film(4, "Dune", "Dune", "2021-01-01", 2),
            film(5, "Amelie", "Le Fabuleux Destin", "2001-04-25", 10)
        ]});
        let id = |title: &str, year: Option<i32>| exact_match(&v, MediaType::Movie, title, year).map(|i| i.id);
        assert_eq!(id("dune", Some(2021)), Some(1), "the known one of two in the same year");
        assert_eq!(id("Dune", Some(1985)), Some(3), "one year off");
        assert_eq!(id("Dune", Some(2000)), None);
        assert_eq!(id("Dune", None), None, "not clear without a year");
        assert_eq!(id("Le fabuleux destin", None), Some(5), "original title");
        assert_eq!(id("Dune Part", Some(2024)), None);
        assert_eq!(id("???", Some(2021)), None);
    }

    #[test]
    fn csv_import_never_doubles() {
        let db = Db::open(std::path::Path::new(":memory:")).unwrap();
        let (film, show) = (card("movie", 1), card("tv", 2));
        let put = |target, item, episode| store(&db, target, item, episode, None, false).unwrap();
        assert_eq!(put(Target::Watchlist, &film, None), Stored::Added);
        assert_eq!(put(Target::Watchlist, &film, None), Stored::Known);
        assert_eq!(put(Target::Watchlist, &show, Some((1, 1))), Stored::Unfit);
        assert_eq!(put(Target::Watched, &film, None), Stored::Added);
        assert_eq!(put(Target::Watched, &film, None), Stored::Known);
        assert_eq!(put(Target::Watched, &show, None), Stored::Unfit);
        assert_eq!(put(Target::Watched, &show, Some((1, 2))), Stored::Added);
        assert_eq!((db.list().unwrap().len(), db.history_list(10).unwrap().len()), (1, 2));
        assert_eq!(store(&db, Target::Watched, &card("movie", 3), None, None, true).unwrap(), Stored::Added);
        assert_eq!(db.history_list(10).unwrap().len(), 2, "a paused history stays as it is");
    }

    #[test]
    fn csv_import_keeps_the_day_it_was_seen() {
        let now = day_ms("2026-05-01").unwrap();
        let day = day_ms("2024-03-01").unwrap();
        assert_eq!(watched_ms("2024-03-01", now), Some(day + DAY_MS / 2));
        assert_eq!(watched_ms("2024-03-01T20:15:00Z", now), Some(day + (20 * 60 + 15) * 60_000));
        assert_eq!(watched_ms("2026-05-01", now), Some(now), "never later than now");
        for bad in ["", "2024", "01.03.2024", "2024-02-30", "1970-01-01T00:00:00Z", "2026-05-02"] {
            assert_eq!(watched_ms(bad, now), None, "{bad:?}");
        }
        let at = |csv: &str| csv_rows(csv).unwrap().1[0].watched_at;
        assert_eq!(at("Date,Name,Year,Letterboxd URI,Rating,Rewatch,Tags,Watched Date\n2024-03-05,Dune,2021,u,4,,,2024-03-01"), Some(day + DAY_MS / 2));
        assert_eq!(at("Const,Your Rating,Date Rated,Title,Title Type,Year\ntt1160419,9,2024-03-01,Dune,Movie,2021"), Some(day + DAY_MS / 2));
        assert_eq!(at("watched_at,type,title,year\n2024-03-01T20:15:00Z,movie,Dune,2021"), Some(day + (20 * 60 + 15) * 60_000));
        assert_eq!(at("title,year,trakt_id\nDune,2021,1"), None);

        let db = Db::open(std::path::Path::new(":memory:")).unwrap();
        let put = |id: u64, at: Option<i64>| store(&db, Target::Watched, &card("movie", id), None, at, false).unwrap();
        assert_eq!((put(1, Some(day)), put(1, Some(day)), put(2, None)), (Stored::Added, Stored::Known, Stored::Added));
        let list = db.history_list(10).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list.iter().find(|h| h.key.id == 1).unwrap().watched_at, day);
        assert!(list.iter().find(|h| h.key.id == 2).unwrap().watched_at > day);
    }
}

//! Where to watch, discover with filters, calendar, CSV import.
//! The answers are typed in `web/src/lib/extra.ts`.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use axum::Json;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use futures_util::StreamExt;
use serde::Serialize;
use serde_json::Value;

use crate::api::{AppState, Params, St, media_type, numeric_id};
use crate::db::{Cards, Db, now_ms};
use crate::error::{ApiError, ApiResult};
use crate::model::{self, Item, MediaType, Page};
use crate::scan::iso;
use crate::tmdb::{TTL_LIST, TTL_SHOW, TTL_TITLE, Tmdb};

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/discover/{type}", get(discover))
        .route("/api/where/{type}/{id}", get(where_to_watch))
        .route("/api/services", get(services))
        .route("/api/calendar", get(calendar))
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
    let genres = ids(q, "genres", 5)?;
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
    let rating = match given(q, "rating_min") {
        None => None,
        Some(s) => match s.parse::<f64>() {
            Ok(r) if (0.0..=10.0).contains(&r) => Some(r).filter(|r| *r > 0.0),
            _ => {
                return Err(ApiError::bad_request(
                    "'rating_min' must be a number from 0 to 10",
                ));
            }
        },
    };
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
        || !services.is_empty()
        || from.is_some()
        || to.is_some()
        || runtime.is_some()
        || rating.is_some()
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
    // votes needed: "top" and a minimum rating mean nothing with a handful of votes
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
    if let Some(r) = rating {
        votes = votes.max(50);
        p.push(("vote_average.gte", r.to_string()));
    }
    if votes > 0 {
        p.push(("vote_count.gte", votes.to_string()));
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
        p.push(("with_genres", join(&genres, ",")));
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
const CALENDARS_KEPT: usize = 8;

#[derive(Debug, Clone, Serialize)]
struct Entry {
    item: Item,
    kind: &'static str,
    season: Option<u32>,
    episode: Option<u32>,
    episode_name: Option<String>,
    still: Option<String>,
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
    };
    Some((day.to_owned(), entry))
}

/// Cinema and digital start of a film (`/movie/{id}` with `release_dates`) in the region, as far as in the span.
fn starts(v: &Value, region: &str, span: &Span) -> Vec<String> {
    let here = v["release_dates"]["results"].as_array().into_iter().flatten().find(|r| r["iso_3166_1"] == region);
    let dates = here.and_then(|r| r["release_dates"].as_array());
    // TMDB types: 2 limited, 3 cinema, 4 digital
    let first = |ty: u64| dates.into_iter().flatten().filter(|d| d["type"] == ty).filter_map(|d| day_of(d, "release_date")).min();
    let mut days: Vec<String> = [first(3).or_else(|| first(2)), first(4)].into_iter().flatten().filter(|d| span.has(d)).map(str::to_owned).collect();
    days.dedup();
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
        let entry = Entry { item, kind: "movie", season: None, episode: None, episode_name: None, still: None };
        return Ok(starts(&v, region, span).into_iter().map(|day| (day, entry.clone())).collect());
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
    Ok(found)
}

fn by_day(mut found: Vec<(String, Entry)>) -> Calendar {
    found.sort_by(|(a, x), (b, y)| (a, &x.item.title, x.item.id, x.season, x.episode).cmp(&(b, &y.item.title, y.item.id, y.season, y.episode)));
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
    };
    {
        let mut kept = CALENDARS.lock().unwrap_or_else(|e| e.into_inner());
        kept.retain(|_, (at, _)| at.elapsed() < CALENDAR_TTL);
        if let Some((_, c)) = kept.get(&key) {
            return Ok(Json(c.clone()));
        }
    }

    let asked = titles.len();
    let answers: Vec<ApiResult<Vec<(String, Entry)>>> =
        futures_util::stream::iter(titles.into_iter().map(|i| entries_of(&st, i, &region, &span))).buffer_unordered(PARALLEL).collect().await;
    let (mut found, mut failed, mut problem) = (Vec::new(), 0, None);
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
            ("genres", "1,2,3,4,5,6"),
            ("services", "netflix"),
            ("year_from", "99"),
            ("rating_min", "11"),
            ("rating_min", "NaN"),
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
        assert_eq!(starts(&film, "CH", &s), ["2026-12-10", "2026-12-24"]);
        assert!(starts(&film, "AT", &s).is_empty());

        let days = by_day(vec![("2026-12-24".into(), e.clone()), ("2026-12-05".into(), e.clone()), ("2026-12-24".into(), e)]).days;
        assert_eq!(days.iter().map(|d| (d.date.as_str(), d.entries.len())).collect::<Vec<_>>(), [("2026-12-05", 1), ("2026-12-24", 2)]);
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
}

//! Where to watch, discover with filters, calendar, CSV import.
//! The answers are typed in `web/src/lib/extra.ts`.

use std::sync::Arc;

use axum::Json;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::response::{IntoResponse, Response};
use axum::routing::get;

use crate::api::{AppState, Params, St, media_type};
use crate::error::{ApiError, ApiResult};
use crate::model::{self, MediaType, Page};
use crate::tmdb::{TTL_LIST, Tmdb};

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/discover/{type}", get(discover))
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

type Map = std::collections::HashMap<String, String>;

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
    crate::scan::iso(crate::db::now_ms())[..10].to_owned()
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

#[cfg(test)]
mod tests {
    use super::*;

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
}

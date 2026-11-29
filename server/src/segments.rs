//! Skip segments (intro, recap, credits) from public databases.
//! Per kind the first source that has it wins: AniSkip (anime, MAL id via the ARM mapping), then
//! TheIntroDB (TMDB id), then introdb.app (IMDb id via TMDB). Read only, nothing is ever submitted.
//! Nothing found or a source failing gives an empty list: no guessing.

use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

use axum::{
    Json,
    extract::{Path, Query, State},
};
use serde::Serialize;
use serde_json::{Value, json};

use crate::{api::AppState, model::MediaType};

const TIDB: &str = "https://api.theintrodb.org/v3/media";
const ARM: &str = "https://arm.haglund.dev/api/v2/themoviedb";
const ANISKIP: &str = "https://api.aniskip.com/v2/skip-times";
const INTRODB: &str = "https://api.introdb.app/segments";
/// IMDb ids practically never change.
const TTL_IMDB: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const TTL_OK: Duration = Duration::from_secs(12 * 60 * 60);
const TTL_FAIL: Duration = Duration::from_secs(5 * 60);
const MAX_ENTRIES: usize = 400;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Segment {
    pub kind: &'static str,
    pub start: f64,
    pub end: f64,
}

#[derive(Debug, Clone, Serialize)]
struct Found {
    segments: Vec<Segment>,
    sources: Vec<&'static str>,
}

fn http() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(3))
            .timeout(Duration::from_secs(5))
            .user_agent("Flimmer")
            .build()
            .expect("segments http client")
    })
}

fn cache() -> &'static Mutex<HashMap<String, (Instant, Found)>> {
    static C: OnceLock<Mutex<HashMap<String, (Instant, Found)>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

/// `Ok(None)`: the source answered "nothing here" (404). `Err`: it could not be asked.
async fn fetch(url: &str, params: &[(&str, String)]) -> Result<Option<Value>, ()> {
    let res = http().get(url).query(params).send().await.map_err(|_| ())?;
    if res.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !res.status().is_success() {
        return Err(());
    }
    let body = res.bytes().await.map_err(|_| ())?;
    serde_json::from_slice(&body).map(Some).map_err(|_| ())
}

fn ms(v: &Value) -> Option<f64> {
    v.as_f64().map(|n| n / 1000.0)
}

/// TheIntroDB: `{intro|recap|credits: [{start_ms, end_ms}]}`. A missing start means the very
/// beginning, a missing end the end of the video (needs `duration`).
pub fn parse_theintrodb(v: &Value, duration: Option<f64>) -> Vec<Segment> {
    let mut out = Vec::new();
    for kind in ["intro", "recap", "credits"] {
        let entries: Vec<&Value> = match v.get(kind) {
            Some(Value::Array(a)) => a.iter().collect(),
            Some(o @ Value::Object(_)) => vec![o],
            _ => continue,
        };
        for e in entries {
            let start = e.get("start_ms").and_then(ms).unwrap_or(0.0);
            let Some(end) = e.get("end_ms").and_then(ms).or(duration) else { continue };
            push(&mut out, kind, start, end, duration);
        }
    }
    out
}

/// AniSkip v2: `results[].{skipType, interval.{startTime, endTime}}` in seconds.
pub fn parse_aniskip(v: &Value, duration: Option<f64>) -> Vec<Segment> {
    let mut out = Vec::new();
    for r in v.get("results").and_then(Value::as_array).into_iter().flatten() {
        let kind = match r.get("skipType").and_then(Value::as_str) {
            Some("op" | "mixed-op") => "intro",
            Some("ed" | "mixed-ed") => "credits",
            Some("recap") => "recap",
            _ => continue,
        };
        let iv = r.get("interval");
        let (Some(start), Some(end)) = (
            iv.and_then(|i| i.get("startTime")).and_then(Value::as_f64),
            iv.and_then(|i| i.get("endTime")).and_then(Value::as_f64),
        ) else {
            continue;
        };
        if out.iter().any(|s: &Segment| s.kind == kind) {
            continue; // AniSkip may list several votes per kind; the first is the best rated.
        }
        push(&mut out, kind, start, end, duration);
    }
    out
}

/// introdb.app: `{intro|recap|outro: null | {start_ms, end_ms, start_sec, end_sec, ...}}`.
/// `outro` is the credits; `post_credits` scenes are not skippable and stay out.
pub fn parse_introdb_app(v: &Value, duration: Option<f64>) -> Vec<Segment> {
    let mut out = Vec::new();
    for (key, kind) in [("intro", "intro"), ("recap", "recap"), ("outro", "credits")] {
        let Some(e) = v.get(key).filter(|e| e.is_object()) else { continue };
        let at = |ms_key: &str, sec_key: &str| e.get(ms_key).and_then(ms).or_else(|| e.get(sec_key).and_then(Value::as_f64));
        let start = at("start_ms", "start_sec").unwrap_or(0.0);
        let Some(end) = at("end_ms", "end_sec").or(duration) else { continue };
        push(&mut out, kind, start, end, duration);
    }
    out
}

fn push(out: &mut Vec<Segment>, kind: &'static str, start: f64, end: f64, duration: Option<f64>) {
    let end = duration.map_or(end, |d| end.min(d));
    if start.is_finite() && end.is_finite() && start >= 0.0 && end - start >= 3.0 {
        out.push(Segment { kind, start, end });
    }
}

/// MAL id and episode for a TMDB title from an ARM answer, only when the mapping is unambiguous:
/// a movie needs exactly one MOVIE entry; a show needs exactly one entry for that TMDB season,
/// or (season 1 only) a single entry that covers the whole show.
pub fn pick_mal(arm: &Value, kind: MediaType, season: Option<u32>, episode: Option<u32>) -> Option<(u64, u32)> {
    let entries = arm.as_array()?;
    let mal = |e: &&Value| e.get("myanimelist").and_then(Value::as_u64);
    let is_movie = |e: &&Value| e.get("media").and_then(Value::as_str) == Some("MOVIE");
    let one = |v: Vec<&Value>| if v.len() == 1 { mal(&v[0]) } else { None };
    match kind {
        MediaType::Movie => one(entries.iter().filter(is_movie).collect()).map(|m| (m, 1)),
        MediaType::Tv => {
            let (season, episode) = (season?, episode?);
            let shows: Vec<&Value> = entries.iter().filter(|e| !is_movie(e)).collect();
            let tmdb_season = |e: &&Value| e.get("themoviedb-season").and_then(Value::as_u64);
            let exact: Vec<&Value> = shows.iter().copied().filter(|e| tmdb_season(e) == Some(season as u64)).collect();
            if !exact.is_empty() {
                return one(exact).map(|m| (m, episode));
            }
            if season == 1 && shows.len() == 1 && tmdb_season(&shows[0]).is_none() {
                return mal(&shows[0]).map(|m| (m, episode));
            }
            None
        }
    }
}

/// Sources in priority order; per kind only the first source's segment is kept.
pub fn merge(sources: Vec<Vec<Segment>>) -> Vec<Segment> {
    let mut out: Vec<Segment> = Vec::new();
    for s in sources.into_iter().flatten() {
        if !out.iter().any(|o| o.kind == s.kind) {
            out.push(s);
        }
    }
    out.sort_by(|a, b| a.start.total_cmp(&b.start));
    out
}

async fn theintrodb(kind: MediaType, id: u64, season: Option<u32>, episode: Option<u32>, duration: Option<f64>) -> Result<Vec<Segment>, ()> {
    let mut q = vec![("tmdb_id", id.to_string())];
    if let (MediaType::Tv, Some(s), Some(e)) = (kind, season, episode) {
        q.push(("season", s.to_string()));
        q.push(("episode", e.to_string()));
    }
    if let Some(d) = duration {
        q.push(("duration_ms", ((d * 1000.0) as u64).to_string()));
    }
    Ok(fetch(TIDB, &q).await?.map(|v| parse_theintrodb(&v, duration)).unwrap_or_default())
}

async fn aniskip(kind: MediaType, id: u64, season: Option<u32>, episode: Option<u32>, duration: Option<f64>) -> Result<Vec<Segment>, ()> {
    let Some(arm) = fetch(ARM, &[("id", id.to_string())]).await? else { return Ok(vec![]) };
    let Some((mal, ep)) = pick_mal(&arm, kind, season, episode) else { return Ok(vec![]) };
    let url = format!("{ANISKIP}/{mal}/{ep}");
    let len = duration.map_or(0, |d| d.round() as u64).to_string();
    let params = [("types", "op".to_string()), ("types", "ed".into()), ("types", "recap".into()), ("types", "mixed-op".into()), ("types", "mixed-ed".into()), ("episodeLength", len)];
    Ok(fetch(&url, &params).await?.map(|v| parse_aniskip(&v, duration)).unwrap_or_default())
}

async fn introdb_app(st: &AppState, kind: MediaType, id: u64, season: Option<u32>, episode: Option<u32>, duration: Option<f64>) -> Result<Vec<Segment>, ()> {
    let path = format!("/{}/{id}/external_ids", kind.as_str());
    let ids = tokio::time::timeout(Duration::from_secs(4), st.tmdb.get(&path, &[], Some(TTL_IMDB))).await.map_err(|_| ())?.map_err(|_| ())?;
    let Some(imdb) = ids.get("imdb_id").and_then(Value::as_str).filter(|s| s.starts_with("tt")) else { return Ok(vec![]) };
    let mut q = vec![("imdb_id", imdb.to_owned())];
    match (kind, season, episode) {
        (MediaType::Movie, ..) => q.push(("is_movie", "true".into())),
        (MediaType::Tv, Some(s), Some(e)) => {
            q.push(("season", s.to_string()));
            q.push(("episode", e.to_string()));
        }
        _ => return Ok(vec![]),
    }
    Ok(fetch(INTRODB, &q).await?.map(|v| parse_introdb_app(&v, duration)).unwrap_or_default())
}

async fn lookup(st: &AppState, kind: MediaType, id: u64, season: Option<u32>, episode: Option<u32>, duration: Option<f64>) -> (Found, bool) {
    if kind == MediaType::Tv && (season.is_none() || episode.is_none()) {
        return (Found { segments: vec![], sources: vec![] }, true);
    }
    let (ani, tidb, idb) = tokio::join!(
        aniskip(kind, id, season, episode, duration),
        theintrodb(kind, id, season, episode, duration),
        introdb_app(st, kind, id, season, episode, duration),
    );
    let failed = ani.is_err() || tidb.is_err() || idb.is_err();
    let mut sources = Vec::new();
    let mut lists = Vec::new();
    for (name, r) in [("aniskip", ani), ("theintrodb", tidb), ("introdb", idb)] {
        let segs = r.unwrap_or_default();
        if !segs.is_empty() {
            sources.push(name);
        }
        lists.push(segs);
    }
    (Found { segments: merge(lists), sources }, failed)
}

/// GET /api/segments/{type}/{id}?season=&episode=&duration= (seconds).
pub async fn get(State(st): crate::api::St, Path((kind, id)): Path<(String, u64)>, Query(q): Query<HashMap<String, String>>) -> Json<Value> {
    let Some(kind) = MediaType::parse(&kind) else { return Json(json!({ "segments": [], "sources": [] })) };
    let num = |k: &str| q.get(k).and_then(|v| v.parse::<u32>().ok());
    let (season, episode) = (num("season"), num("episode"));
    let duration = q.get("duration").and_then(|v| v.parse::<f64>().ok()).filter(|d| d.is_finite() && *d > 0.0);
    // Duration in 10 s steps: the same cut of a title shares one entry.
    let key = format!("{}:{id}:{season:?}:{episode:?}:{:?}", kind.as_str(), duration.map(|d| (d / 10.0).round() as u64));
    if let Some((exp, found)) = cache().lock().expect("segments cache").get(&key)
        && *exp > Instant::now()
    {
        return Json(json!(found));
    }
    let (found, failed) = lookup(&st, kind, id, season, episode, duration).await;
    {
        let mut c = cache().lock().expect("segments cache");
        if c.len() >= MAX_ENTRIES {
            let now = Instant::now();
            c.retain(|_, (exp, _)| *exp > now);
            if c.len() >= MAX_ENTRIES {
                c.clear();
            }
        }
        c.insert(key, (Instant::now() + if failed { TTL_FAIL } else { TTL_OK }, found.clone()));
    }
    Json(json!(found))
}

#[cfg(test)]
mod tests {
    use super::*;

    const TIDB_FIXTURE: &str = r#"{"tmdb_id":1396,"type":"tv",
        "intro":[{"start_ms":0,"end_ms":56000}],
        "recap":[{"start_ms":null,"end_ms":41500}],
        "credits":[{"start_ms":2700000,"end_ms":null}],
        "preview":[{"start_ms":2800000,"end_ms":2850000}]}"#;

    const ANISKIP_FIXTURE: &str = r#"{"found":true,"results":[
        {"interval":{"startTime":28.783,"endTime":118.783},"skipType":"op","skipId":"a","episodeLength":1500.04},
        {"interval":{"startTime":30.0,"endTime":120.0},"skipType":"op","skipId":"b","episodeLength":1500.0},
        {"interval":{"startTime":1387.996,"endTime":1500},"skipType":"ed","skipId":"c","episodeLength":1500.146},
        {"interval":{"startTime":132.773,"endTime":201.296},"skipType":"recap","skipId":"d","episodeLength":1444}],
        "message":"Successfully found skip times","statusCode":200}"#;

    const ARM_AOT: &str = r#"[{"myanimelist":16498,"media":"TV","themoviedb":1429,"themoviedb-season":1},
        {"myanimelist":25777,"media":"TV","themoviedb":1429,"themoviedb-season":2},
        {"myanimelist":38524,"media":"TV","themoviedb":1429,"themoviedb-season":3},
        {"myanimelist":35760,"media":"TV","themoviedb":1429,"themoviedb-season":3}]"#;

    fn v(s: &str) -> Value {
        serde_json::from_str(s).unwrap()
    }

    #[test]
    fn theintrodb_fills_open_ends_and_drops_previews() {
        let s = parse_theintrodb(&v(TIDB_FIXTURE), Some(2880.0));
        assert_eq!(s, vec![
            Segment { kind: "intro", start: 0.0, end: 56.0 },
            Segment { kind: "recap", start: 0.0, end: 41.5 },
            Segment { kind: "credits", start: 2700.0, end: 2880.0 },
        ]);
        // Without a duration an open end cannot be placed: that segment is left out.
        let s = parse_theintrodb(&v(TIDB_FIXTURE), None);
        assert!(s.iter().all(|s| s.kind != "credits"));
        assert!(parse_theintrodb(&v(r#"{"error":"x"}"#), None).is_empty());
    }

    #[test]
    fn aniskip_maps_kinds_and_keeps_best_vote() {
        let s = parse_aniskip(&v(ANISKIP_FIXTURE), Some(1440.0));
        assert_eq!(s.len(), 3);
        assert_eq!(s[0], Segment { kind: "intro", start: 28.783, end: 118.783 });
        assert_eq!(s[1], Segment { kind: "credits", start: 1387.996, end: 1440.0 });
        assert_eq!(s[2].kind, "recap");
        assert!(parse_aniskip(&v(r#"{"found":false,"results":[]}"#), None).is_empty());
    }

    #[test]
    fn mal_mapping_only_when_unambiguous() {
        let aot = v(ARM_AOT);
        assert_eq!(pick_mal(&aot, MediaType::Tv, Some(2), Some(5)), Some((25777, 5)));
        assert_eq!(pick_mal(&aot, MediaType::Tv, Some(3), Some(1)), None, "split season is ambiguous");
        assert_eq!(pick_mal(&aot, MediaType::Tv, Some(4), Some(1)), None);
        assert_eq!(pick_mal(&aot, MediaType::Movie, None, None), None);
        let whole = v(r#"[{"myanimelist":21,"media":"TV","themoviedb-season":null}]"#);
        assert_eq!(pick_mal(&whole, MediaType::Tv, Some(1), Some(7)), Some((21, 7)));
        assert_eq!(pick_mal(&whole, MediaType::Tv, Some(2), Some(7)), None);
        let movie = v(r#"[{"myanimelist":32281,"media":"MOVIE","themoviedb-season":null}]"#);
        assert_eq!(pick_mal(&movie, MediaType::Movie, None, None), Some((32281, 1)));
        assert_eq!(pick_mal(&v("[]"), MediaType::Movie, None, None), None);
    }

    const IDB_SHOW: &str = r#"{"imdb_id":"tt0944947","media_type":"tv","is_movie":false,"season":1,"episode":1,
        "intro":{"start_sec":0.0,"end_sec":102.5,"start_ms":0,"end_ms":102500,"confidence":0.9,"submission_count":4,"updated_at":"2026-01-01"},
        "recap":null,
        "outro":{"start_sec":3355.0,"end_sec":3700.0,"start_ms":3355000,"end_ms":3700000,"confidence":0.8,"submission_count":2,"updated_at":"2026-01-01"},
        "post_credits":{"start_sec":3600.0,"end_sec":3650.0,"start_ms":3600000,"end_ms":3650000},
        "no_intro":false,"no_recap":true,"no_outro":false}"#;

    const IDB_MOVIE: &str = r#"{"imdb_id":"tt1375666","media_type":"movie","is_movie":true,"season":null,"episode":null,
        "intro":null,"recap":null,
        "outro":{"start_sec":8400.0,"end_sec":8880.0,"start_ms":8400000,"end_ms":null,"confidence":0.7,"submission_count":1,"updated_at":"2026-01-01"},
        "post_credits":null,"no_intro":true,"no_recap":true,"no_outro":false}"#;

    #[test]
    fn introdb_app_show_maps_outro_to_credits_and_caps() {
        let s = parse_introdb_app(&v(IDB_SHOW), Some(3600.0));
        assert_eq!(s, vec![
            Segment { kind: "intro", start: 0.0, end: 102.5 },
            Segment { kind: "credits", start: 3355.0, end: 3600.0 },
        ]);
        // A credits start past the end of this cut does not fit: dropped.
        let s = parse_introdb_app(&v(IDB_SHOW), Some(3000.0));
        assert_eq!(s, vec![Segment { kind: "intro", start: 0.0, end: 102.5 }]);
    }

    #[test]
    fn introdb_app_movie_and_null_fields() {
        // end_ms null falls back to end_sec.
        let s = parse_introdb_app(&v(IDB_MOVIE), None);
        assert_eq!(s, vec![Segment { kind: "credits", start: 8400.0, end: 8880.0 }]);
        let empty = r#"{"imdb_id":"tt0000001","is_movie":true,"intro":null,"recap":null,"outro":null,"post_credits":null,
            "no_intro":false,"no_recap":false,"no_outro":false}"#;
        assert!(parse_introdb_app(&v(empty), Some(5000.0)).is_empty());
        assert!(parse_introdb_app(&v(r#"{"error":"Invalid query params"}"#), None).is_empty());
    }

    #[test]
    fn merge_takes_first_source_per_kind() {
        let ani = vec![Segment { kind: "intro", start: 10.0, end: 70.0 }];
        let tidb = vec![
            Segment { kind: "intro", start: 12.0, end: 80.0 },
            Segment { kind: "credits", start: 1300.0, end: 1400.0 },
        ];
        let idb = vec![
            Segment { kind: "credits", start: 1290.0, end: 1400.0 },
            Segment { kind: "recap", start: 0.0, end: 30.0 },
        ];
        assert_eq!(merge(vec![ani, tidb, idb]), vec![
            Segment { kind: "recap", start: 0.0, end: 30.0 },
            Segment { kind: "intro", start: 10.0, end: 70.0 },
            Segment { kind: "credits", start: 1300.0, end: 1400.0 },
        ]);
        assert!(merge(vec![vec![], vec![]]).is_empty());
    }
}

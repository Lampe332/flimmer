//! PC-only, anonymous AniList discovery. No credentials, account operations or persistent catalogue.
//! Title information only. This module has no video source.
use crate::{error::ApiError, guard};
use axum::{
    Extension, Json, Router,
    body::Body,
    extract::{Path, Query, Request, State},
    http::{HeaderValue, StatusCode, header},
    middleware::{Next, from_fn},
    response::{IntoResponse, Response},
    routing::get,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeSet, VecDeque},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{sync::Mutex, time::timeout};

const API: &str = "https://graphql.anilist.co";
const CDN: &str = "https://s4.anilist.co/file/anilistcdn/";
const FIELDS: &str = "fragment Card on Media {
  id type isAdult siteUrl title{romaji native english} synonyms description(asHtml:false)
  coverImage{large extraLarge color} bannerImage episodes duration status format seasonYear
  startDate{year month day} endDate{year month day} averageScore popularity genres
  tags{name rank} studios{nodes{id name}} source trending
}";
const HOME: &str = "query Home {
  popular:Page(perPage:12){media(type:ANIME,isAdult:true,sort:POPULARITY_DESC,status_in:[RELEASING,FINISHED]){...Card}}
  recent:Page(perPage:12){media(type:ANIME,isAdult:true,sort:START_DATE_DESC,status_in:[RELEASING,FINISHED],startDate_greater:19500101){...Card}}
}";
const SEARCH: &str = "query Search($q:String!, $page:Int!) {
  Page(page:$page,perPage:16){pageInfo{hasNextPage} media(search:$q,type:ANIME,isAdult:true,sort:SEARCH_MATCH){...Card}}
}";
const FILTERS: &str = "query Filters {
  genres: GenreCollection
  tags: MediaTagCollection {name category isAdult}
}";
const STUDIOS: &str = "query Studios($q:String!) {
  Page(perPage:12){studios(search:$q,sort:SEARCH_MATCH){id name}}
}";
// Page.media has no studio predicate. First collect only the studio's matching
// IDs in batches; then let AniList filter, sort and paginate the whole set.
// Studio.media returns at most 25 entries per page, including non-adult works.
const STUDIO_IDS: &str =
    "query StudioIds($id:Int!,$a:Int!,$b:Int!,$c:Int!,$d:Int!,$e:Int!,$f:Int!,$g:Int!,$h:Int!) {
  Studio(id:$id){id
    a:media(page:$a,perPage:25,sort:ID){...Ids}
    b:media(page:$b,perPage:25,sort:ID){...Ids}
    c:media(page:$c,perPage:25,sort:ID){...Ids}
    d:media(page:$d,perPage:25,sort:ID){...Ids}
    e:media(page:$e,perPage:25,sort:ID){...Ids}
    f:media(page:$f,perPage:25,sort:ID){...Ids}
    g:media(page:$g,perPage:25,sort:ID){...Ids}
    h:media(page:$h,perPage:25,sort:ID){...Ids}
  }
}
fragment Ids on MediaConnection { pageInfo{hasNextPage} nodes{id type isAdult} }";
const STUDIO_PAGES: [&str; 8] = ["a", "b", "c", "d", "e", "f", "g", "h"];
// AniList intersects tag_in. A bounded union uses conditional aliases in one
// document; each branch still gets the same search, genre and exclusion filters.
const BROWSE: &str = "query Browse($from:FuzzyDateInt,$until:FuzzyDateInt,$minScore:Int,$maxScore:Int,$countVotes:Boolean!,$size:Int!,$ids:[Int],$q:String,$page:Int!,$tags:[String],$exclude:[String],$genres:[String],$excludedGenres:[String],$sort:[MediaSort],$year:Int,$format:MediaFormat,$status:MediaStatus,$second:String,$third:String,$fourth:String,$b:Boolean!,$c:Boolean!,$d:Boolean!){
  Page(page:$page,perPage:$size){pageInfo{hasNextPage} media(id_in:$ids,tag_in:$tags,type:ANIME,isAdult:true,search:$q,tag_not_in:$exclude,genre_in:$genres,genre_not_in:$excludedGenres,startDate_greater:$from,startDate_lesser:$until,averageScore_greater:$minScore,averageScore_lesser:$maxScore,seasonYear:$year,format:$format,status:$status,sort:$sort){...Card stats @include(if:$countVotes){scoreDistribution{amount}}}}
  B:Page(page:$page,perPage:16) @include(if:$b){pageInfo{hasNextPage} media(id_in:$ids,tag:$second,type:ANIME,isAdult:true,search:$q,tag_not_in:$exclude,genre_in:$genres,genre_not_in:$excludedGenres,startDate_greater:$from,startDate_lesser:$until,averageScore_greater:$minScore,averageScore_lesser:$maxScore,seasonYear:$year,format:$format,status:$status,sort:$sort){...Card stats @include(if:$countVotes){scoreDistribution{amount}}}}
  C:Page(page:$page,perPage:16) @include(if:$c){pageInfo{hasNextPage} media(id_in:$ids,tag:$third,type:ANIME,isAdult:true,search:$q,tag_not_in:$exclude,genre_in:$genres,genre_not_in:$excludedGenres,startDate_greater:$from,startDate_lesser:$until,averageScore_greater:$minScore,averageScore_lesser:$maxScore,seasonYear:$year,format:$format,status:$status,sort:$sort){...Card stats @include(if:$countVotes){scoreDistribution{amount}}}}
  D:Page(page:$page,perPage:16) @include(if:$d){pageInfo{hasNextPage} media(id_in:$ids,tag:$fourth,type:ANIME,isAdult:true,search:$q,tag_not_in:$exclude,genre_in:$genres,genre_not_in:$excludedGenres,startDate_greater:$from,startDate_lesser:$until,averageScore_greater:$minScore,averageScore_lesser:$maxScore,seasonYear:$year,format:$format,status:$status,sort:$sort){...Card stats @include(if:$countVotes){scoreDistribution{amount}}}}
}";
const DETAIL: &str = "query Detail($id:Int!) {
  Media(id:$id,type:ANIME,isAdult:true){...Card
    characters(perPage:18,sort:[ROLE,RELEVANCE]){edges{role} nodes{id name{full native} image{large}}}
    staff(perPage:12){nodes{id name{full native}}}
    relations{edges{relationType node{id type isAdult tags{name} title{romaji english native} coverImage{large extraLarge color}}}}
    airingSchedule(perPage:50){nodes{episode airingAt}}
  }
}";

type Result<T> = std::result::Result<T, ApiError>;
type Reply<T> = std::result::Result<Json<T>, Response>;
mod cast;

#[derive(Default)]
struct Catalog {
    cooldown: Option<Instant>,
    entries: VecDeque<(String, Instant, Value)>,
}
struct Service {
    client: Option<reqwest::Client>,
    catalog: Mutex<Catalog>,
}
type Shared = Arc<Service>;
fn offline() -> ApiError {
    ApiError::bad_gateway("Catalogue unavailable")
}
fn invalid() -> ApiError {
    ApiError::bad_request("Invalid catalogue request")
}
fn missing() -> ApiError {
    ApiError::not_found("No matching entry")
}
fn limited(seconds: u64) -> Response {
    let mut res = ApiError::coded(
        StatusCode::TOO_MANY_REQUESTS,
        "rate_limited",
        "Please retry later",
    )
    .into_response();
    res.headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from(seconds.max(1)));
    res
}
pub(crate) fn adult(v: &Value) -> bool {
    v["isAdult"] == true && allowed_anime(v)
}

fn allowed_anime(v: &Value) -> bool {
    v["type"] == "ANIME"
        && v["id"].as_u64().is_some_and(|id| id > 0)
        && !v["tags"].as_array().is_some_and(|tags| {
            tags.iter().any(|t| {
                matches!(
                    t["name"].as_str(),
                    Some(
                        "Loli" | "Shota" | "Kids" | "Primarily Child Cast" | "Primarily Teen Cast"
                    )
                )
            })
        })
}
fn path_ok(s: &str) -> bool {
    s.len() <= 512
        && s.split('/').all(|part| {
            !part.is_empty()
                && !part.starts_with('.')
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
        })
}
fn image_ok(path: &str) -> bool {
    path_ok(path)
        && [
            "media/anime/cover/",
            "media/anime/banner/",
            "character/",
            "staff/",
        ]
        .iter()
        .any(|p| path.starts_with(p))
        && [".jpg", ".jpeg", ".png", ".webp"]
            .iter()
            .any(|s| path.ends_with(s))
}
fn rewrite_art(v: &mut Value) {
    match v {
        Value::Object(obj) => {
            for (key, value) in obj {
                if matches!(key.as_str(), "large" | "extraLarge" | "bannerImage") {
                    *value = value
                        .as_str()
                        .and_then(|s| s.strip_prefix(CDN))
                        .filter(|s| image_ok(s))
                        .map(|p| json!(format!("/api/hentai/image/{p}")))
                        .unwrap_or(Value::Null)
                } else {
                    rewrite_art(value)
                }
            }
        }
        Value::Array(a) => {
            for item in a {
                rewrite_art(item)
            }
        }
        _ => {}
    }
}
fn positive_id(value: &Value) -> Option<i32> {
    i32::try_from(value.as_u64()?).ok().filter(|id| *id > 0)
}

fn studio_ids(data: &Value, id: &Value) -> Result<Value> {
    let studio = &data["Studio"];
    if studio["id"] != *id {
        return Err(missing());
    }
    let mut ids = BTreeSet::new();
    let mut more = false;
    for alias in STUDIO_PAGES {
        let page = &studio[alias];
        let rows = page["nodes"].as_array().ok_or_else(offline)?;
        ids.extend(
            rows.iter()
                .filter(|row| adult(row))
                .filter_map(|row| positive_id(&row["id"])),
        );
        more = page["pageInfo"]["hasNextPage"]
            .as_bool()
            .ok_or_else(offline)?;
        if !more {
            break;
        }
    }
    Ok(json!({"ids": ids, "more": more}))
}

fn sort_merged(rows: &mut [Value], sort: &str) {
    use std::cmp::Reverse;
    match sort {
        "SEARCH_MATCH" => (),
        "TITLE_ROMAJI_DESC" => rows.sort_by_cached_key(|row| {
            Reverse(row["title"]["romaji"].as_str().unwrap_or("").to_lowercase())
        }),
        "TITLE_ROMAJI" => rows
            .sort_by_cached_key(|row| row["title"]["romaji"].as_str().unwrap_or("").to_lowercase()),
        "START_DATE" | "START_DATE_DESC" => rows.sort_by_cached_key(|row| {
            let date = &row["startDate"];
            let key = ["year", "month", "day"].map(|part| date[part].as_u64().unwrap_or(0));
            (
                key[0] == 0,
                if sort == "START_DATE" {
                    key
                } else {
                    key.map(|part| !part)
                },
            )
        }),
        _ => {
            let field = match sort {
                "SCORE_DESC" => "averageScore",
                "EPISODES_DESC" => "episodes",
                "TRENDING_DESC" => "trending",
                _ => "popularity",
            };
            rows.sort_by_key(|row| Reverse(row[field].as_u64()));
        }
    }
}

fn parse(query: &str, mut v: Value, vars: &Value) -> Result<Value> {
    if v["errors"].as_array().is_some_and(|e| !e.is_empty()) {
        if v["errors"][0]["status"] == 404 {
            return Err(missing());
        }
        return Err(offline());
    }
    if query == STUDIOS {
        let rows = v["data"]["Page"]["studios"]
            .as_array()
            .ok_or_else(offline)?;
        let mut seen = BTreeSet::new();
        let studios: Vec<_> = rows
            .iter()
            .filter_map(|row| {
                let id = positive_id(&row["id"])?;
                let name = row["name"].as_str()?.trim();
                (valid_query(name) && seen.insert(id)).then(|| json!({"id":id,"name":name}))
            })
            .collect();
        return Ok(Value::Array(studios));
    }
    if query == STUDIO_IDS {
        return studio_ids(&v["data"], &vars["id"]);
    }
    if query == FILTERS {
        let mut tags = v["data"]["tags"].take();
        let mut genres = v["data"]["genres"].take();
        tags.as_array_mut().ok_or_else(offline)?.retain_mut(|tag| {
            if !tag["name"].as_str().is_some_and(valid_query) {
                return false;
            }
            let adult = tag["isAdult"] == true;
            tag["isAdult"] = json!(adult);
            true
        });
        genres
            .as_array_mut()
            .ok_or_else(offline)?
            .retain(|g| g.as_str().is_some_and(valid_query));
        return Ok(json!({"tags":tags,"genres":genres}));
    }
    if query == BROWSE {
        let mut seen = std::collections::HashSet::new();
        let mut rows = vec![];
        let mut more = false;
        for (key, flag) in [("Page", ""), ("B", "b"), ("C", "c"), ("D", "d")] {
            if !flag.is_empty() && vars[flag] != true {
                continue;
            }
            let page = &mut v["data"][key];
            more |= page["pageInfo"]["hasNextPage"] == true;
            for row in page["media"].as_array_mut().ok_or_else(offline)? {
                let matches = vars["ids"]
                    .as_array()
                    .is_none_or(|ids| ids.contains(&row["id"]));
                if let Some(min) = vars["minVotes"].as_u64() {
                    let votes = row
                        .pointer("/stats/scoreDistribution")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(|v| v["amount"].as_u64())
                        .sum::<u64>();
                    if votes < min {
                        continue;
                    }
                    row.as_object_mut().ok_or_else(offline)?.remove("stats");
                }
                if adult(row) && matches && seen.insert(row["id"].as_u64()) {
                    rows.push(row.take());
                }
            }
        }
        if vars["b"] == true {
            sort_merged(&mut rows, vars["sort"][0].as_str().unwrap_or(""));
        }
        let mut result = json!({"items":rows,"hasNextPage":more,"page":vars["page"]});
        rewrite_art(&mut result);
        return Ok(result);
    }
    let mut list = |page: &str| -> Result<Value> {
        let mut media = v["data"][page]["media"].take();
        media.as_array_mut().ok_or_else(offline)?.retain(adult);
        Ok(media)
    };
    let mut result = match query {
        cast::CAST | cast::VOICE => cast::parse(query, &mut v["data"], vars)?,
        HOME => json!({"popular":list("popular")?,"recent":list("recent")?}),
        SEARCH => {
            json!({"items":list("Page")?,"hasNextPage":v["data"]["Page"]["pageInfo"]["hasNextPage"]==true,"page":vars["page"]})
        }
        DETAIL => {
            let mut item = v["data"]["Media"].take();
            if !adult(&item) || item["id"] != vars["id"] {
                return Err(missing());
            }
            if let Some(edges) = item
                .pointer_mut("/relations/edges")
                .and_then(Value::as_array_mut)
            {
                edges.retain(|edge| adult(&edge["node"]));
            }
            item
        }
        _ => return Err(invalid()),
    };
    rewrite_art(&mut result);
    Ok(result)
}

impl Service {
    async fn query(&self, query: &'static str, vars: Value) -> Reply<Value> {
        // Serialize misses so a 429 takes effect before any further upstream request.
        let mut state = timeout(Duration::from_secs(12), self.catalog.lock())
            .await
            .map_err(|_| limited(2))?;
        let key = format!("{query}{vars}");
        let now = Instant::now();
        state.entries.retain(|(_, expires, _)| *expires > now);
        if let Some((_, _, cached)) = state.entries.iter().find(|(k, _, _)| *k == key) {
            return Ok(Json(cached.clone()));
        }
        if let Some(wait) = state
            .cooldown
            .and_then(|until| until.checked_duration_since(now))
        {
            return Err(limited(wait.as_secs() + 1));
        }
        let client = self
            .client
            .as_ref()
            .ok_or_else(|| offline().into_response())?;
        let document = if matches!(
            query,
            FILTERS | STUDIOS | STUDIO_IDS | cast::CAST | cast::VOICE
        ) {
            query.to_owned()
        } else {
            format!("{query}\n{FIELDS}")
        };
        // The vote threshold is a local predicate and part of the cache key only.
        let mut arguments = vars.clone();
        if let Some(map) = arguments.as_object_mut() {
            map.remove("minVotes");
        }
        let response = client
            .post(API)
            .json(&json!({"query":document,"variables":arguments}))
            .send()
            .await
            .map_err(|_| offline().into_response())?;
        if response.status() == StatusCode::TOO_MANY_REQUESTS {
            let seconds = response
                .headers()
                .get(header::RETRY_AFTER)
                .and_then(|v| v.to_str().ok()?.parse::<u32>().ok())
                .unwrap_or(60)
                .max(1) as u64;
            state.cooldown = Some(Instant::now() + Duration::from_secs(seconds));
            return Err(limited(seconds));
        }
        if response.status() == StatusCode::NOT_FOUND {
            return Err(missing().into_response());
        }
        if !response.status().is_success() {
            return Err(offline().into_response());
        }
        let data = response
            .json::<Value>()
            .await
            .map_err(|_| offline().into_response())?;
        let result = parse(query, data, &vars).map_err(IntoResponse::into_response)?;
        if state.entries.len() >= 32 {
            state.entries.pop_front();
        }
        state.entries.push_back((
            key,
            Instant::now() + Duration::from_secs(300),
            result.clone(),
        ));
        Ok(Json(result))
    }
}

async fn home(State(s): State<Shared>) -> Reply<Value> {
    s.query(HOME, json!({})).await
}
#[derive(Deserialize)]
struct Search {
    q: String,
    page: Option<u32>,
}
fn valid_query(q: &str) -> bool {
    !q.trim().is_empty() && q.chars().count() <= 160 && !q.chars().any(char::is_control)
}
async fn search(State(s): State<Shared>, Query(args): Query<Search>) -> Reply<Value> {
    let page = args.page.unwrap_or(1);
    if !valid_query(&args.q) || !(1..=100).contains(&page) {
        return Err(invalid().into_response());
    }
    s.query(SEARCH, json!({"q":args.q.trim(),"page":page}))
        .await
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StudioSearch {
    q: String,
}
async fn studios(State(s): State<Shared>, Query(args): Query<StudioSearch>) -> Reply<Value> {
    if !valid_query(&args.q) {
        return Err(invalid().into_response());
    }
    s.query(STUDIOS, json!({"q":args.q.trim()})).await
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Browse {
    q: String,
    studio_id: Option<i32>,
    page: Option<u32>,
    tags: String,
    exclude: String,
    genres: String,
    exclude_genres: String,
    sort: String,
    year: Option<u32>,
    year_min: Option<u32>,
    year_max: Option<u32>,
    rating_min: Option<f64>,
    rating_max: Option<f64>,
    votes: Option<u32>,
    format: String,
    status: String,
    any: bool,
}
fn values(s: &str, max: usize) -> Result<Vec<&str>> {
    if s.is_empty() {
        return Ok(Vec::new());
    }
    let mut out = vec![];
    for v in s.split(',').map(str::trim) {
        if !valid_query(v) || v.chars().count() > 80 || out.len() >= max {
            return Err(invalid());
        }
        if !out.contains(&v) {
            out.push(v);
        }
    }
    Ok(out)
}
impl Browse {
    fn variables(&self) -> Result<Value> {
        let page = self.page.unwrap_or(1);
        if !(1..=100).contains(&page)
            || (!self.q.is_empty() && !valid_query(&self.q))
            || self.studio_id.is_some_and(|id| id <= 0)
        {
            return Err(invalid());
        }
        let sort = match self.sort.as_str() {
            "search" | "" if !self.q.is_empty() => "SEARCH_MATCH",
            "" | "search" | "popular" => "POPULARITY_DESC",
            "score" => "SCORE_DESC",
            "newest" => "START_DATE_DESC",
            "oldest" => "START_DATE",
            "title" => "TITLE_ROMAJI",
            "title_desc" => "TITLE_ROMAJI_DESC",
            "episodes" => "EPISODES_DESC",
            "trending" => "TRENDING_DESC",
            _ => return Err(invalid()),
        };
        // Omit unset GraphQL variables: explicit null can make AniList return zero rows.
        let mut vars = json!({"page":page,"size":40,"countVotes":false,"sort":[sort],"b":false,"c":false,"d":false});
        if !self.q.is_empty() {
            vars["q"] = json!(self.q.trim());
        }
        if let Some(year) = self.year {
            if !(1900..=2100).contains(&year) {
                return Err(invalid());
            }
            vars["year"] = json!(year);
        }
        let (lo, hi) = (self.year_min.unwrap_or(1900), self.year_max.unwrap_or(2100));
        let (min, max) = (
            self.rating_min.unwrap_or(0.),
            self.rating_max.unwrap_or(10.),
        );
        if lo < 1900
            || hi > 2100
            || lo > hi
            || !(0.0..=10.).contains(&min)
            || !(min..=10.).contains(&max)
        {
            return Err(invalid());
        }
        if self.year_min.is_some() {
            vars["from"] = json!(lo * 10000 - 1);
        }
        if self.year_max.is_some() {
            vars["until"] = json!(hi * 10000 + 1232);
        }
        if min > 0. {
            vars["minScore"] = json!((min * 10.).ceil() as i32 - 1);
        }
        if max < 10. {
            vars["maxScore"] = json!((max * 10.).floor() as i32 + 1);
        }
        if let Some(votes) = self.votes.filter(|&n| n > 0) {
            vars["countVotes"] = json!(true);
            vars["minVotes"] = json!(votes);
        }
        if !self.format.is_empty() {
            if !matches!(
                self.format.as_str(),
                "TV" | "TV_SHORT" | "MOVIE" | "SPECIAL" | "OVA" | "ONA" | "MUSIC"
            ) {
                return Err(invalid());
            }
            vars["format"] = json!(self.format);
        }
        if !self.status.is_empty() {
            if !matches!(
                self.status.as_str(),
                "RELEASING" | "FINISHED" | "NOT_YET_RELEASED" | "CANCELLED" | "HIATUS"
            ) {
                return Err(invalid());
            }
            vars["status"] = json!(self.status);
        }
        let tags = values(&self.tags, if self.any { 4 } else { 12 })?;
        if self.any && tags.len() > 1 {
            vars["size"] = json!(16);
            vars["tags"] = json!([tags[0]]);
            for ((arg, flag), tag) in [("second", "b"), ("third", "c"), ("fourth", "d")]
                .into_iter()
                .zip(tags.iter().skip(1))
            {
                vars[arg] = json!(tag);
                vars[flag] = json!(true);
            }
        } else if !tags.is_empty() {
            vars["tags"] = json!(tags);
        }
        for (key, list) in [
            ("exclude", values(&self.exclude, 32)?),
            ("genres", values(&self.genres, 8)?),
            ("excludedGenres", values(&self.exclude_genres, 8)?),
        ] {
            if !list.is_empty() {
                vars[key] = json!(list);
            }
        }
        Ok(vars)
    }
}
async fn browse(State(s): State<Shared>, Query(args): Query<Browse>) -> Reply<Value> {
    let mut vars = args.variables().map_err(IntoResponse::into_response)?;
    if let Some(id) = args.studio_id {
        let mut ids = BTreeSet::new();
        // Stop on a malformed or unexpectedly large connection instead of
        // silently returning an incomplete result with the wrong global order.
        const MAX_BATCHES: usize = 16;
        for batch in 0..MAX_BATCHES {
            let mut pages = json!({"id":id});
            for (i, key) in STUDIO_PAGES.iter().enumerate() {
                pages[*key] = json!(batch * STUDIO_PAGES.len() + i + 1);
            }
            let Json(result) = s.query(STUDIO_IDS, pages).await?;
            let chunk = result["ids"]
                .as_array()
                .ok_or_else(|| offline().into_response())?;
            ids.extend(chunk.iter().filter_map(positive_id));
            if result["more"] != true {
                break;
            }
            if batch + 1 == MAX_BATCHES {
                return Err(offline().into_response());
            }
        }
        if ids.is_empty() {
            return Ok(Json(
                json!({"items":[],"hasNextPage":false,"page":vars["page"]}),
            ));
        }
        vars["ids"] = json!(ids);
    }
    s.query(BROWSE, vars).await
}
async fn filters(State(s): State<Shared>) -> Reply<Value> {
    s.query(FILTERS, json!({})).await
}
async fn detail(State(s): State<Shared>, Path(id): Path<i32>) -> Reply<Value> {
    if id <= 0 {
        return Err(invalid().into_response());
    }
    s.query(DETAIL, json!({"id":id})).await
}
// Only known AniList image directories can enter the existing protected proxy.
async fn image(State(s): State<Shared>, Path(path): Path<String>) -> Result<Response> {
    if !image_ok(&path) {
        return Err(missing());
    }
    let mut r = s
        .client
        .as_ref()
        .ok_or_else(offline)?
        .get(format!("{CDN}{path}"))
        .send()
        .await
        .map_err(|_| offline())?;
    if !r.status().is_success() {
        return Err(missing());
    }
    let mime = r
        .headers()
        .get(header::CONTENT_TYPE)
        .cloned()
        .ok_or_else(offline)?;
    if !matches!(
        mime.as_bytes(),
        b"image/jpeg" | b"image/png" | b"image/webp" | b"image/avif"
    ) {
        return Err(offline());
    }
    let mut bytes = Vec::new();
    while let Some(b) = r.chunk().await.map_err(|_| offline())? {
        if bytes.len() + b.len() > 8 * 1024 * 1024 {
            return Err(offline());
        }
        bytes.extend_from_slice(&b);
    }
    Ok((
        [
            (header::CONTENT_TYPE, mime),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, max-age=600"),
            ),
        ],
        Body::from(bytes),
    )
        .into_response())
}

pub(crate) async fn desktop(
    Extension(who): Extension<guard::Who>,
    req: Request,
    next: Next,
) -> Result<Response> {
    if who.via != guard::Via::Loopback {
        return Err(ApiError::forbidden("PC only"));
    }
    guard::pc_only(&who)?;
    Ok(next.run(req).await)
}

pub fn router() -> Router {
    let service = Arc::new(Service {
        client: reqwest::Client::builder()
            .https_only(true)
            .dns_resolver(Arc::new(guard::PublicDns))
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .ok(),
        catalog: Mutex::default(),
    });
    Router::new()
        .route("/api/hentai/home", get(home))
        .route("/api/hentai/search", get(search))
        .route("/api/hentai/studios", get(studios))
        .route("/api/hentai/browse", get(browse))
        .route("/api/hentai/filters", get(filters))
        .route("/api/hentai/title/{id}", get(detail))
        .route(
            "/api/hentai/title/{id}/cast/{character}",
            get(cast::character),
        )
        .route(
            "/api/hentai/title/{id}/cast/{character}/voice/{actor}/{page}",
            get(cast::voice),
        )
        .route("/api/hentai/image/{*path}", get(image))
        .layer(from_fn(desktop))
        .with_state(service)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hentai_queries_only_read_public_adult_anime() {
        for q in [HOME, SEARCH, DETAIL, BROWSE] {
            assert!(q.starts_with("query "));
            assert!(q.contains("type:ANIME,isAdult:true"));
            for forbidden in ["mutation", "Viewer", "MediaList", "SaveMediaListEntry"] {
                assert!(!q.contains(forbidden) && !FIELDS.contains(forbidden));
            }
        }
        let card = |tag: &str| json!({"id":1,"type":"ANIME","isAdult":true,"tags":[{"name":tag}]});
        assert!(adult(&card("Office")));
        for tag in [
            "Loli",
            "Shota",
            "Kids",
            "Primarily Child Cast",
            "Primarily Teen Cast",
        ] {
            assert!(!adult(&card(tag)), "{tag}");
        }
        assert!(!valid_query("  "));
        assert!(!valid_query("a\nb"));
        assert!(valid_query("日本語"));
    }

    #[test]
    fn hentai_catalogue_rejects_wrong_type_and_rewrites_only_known_images() {
        let a = json!({"id":42,"type":"ANIME","isAdult":true,
            "coverImage":{"large":format!("{CDN}media/anime/cover/medium/42.jpg")},
            "bannerImage":"https://other.example/pic.png"});
        let b = json!({"id":41,"type":"ANIME","isAdult":false});
        let c = json!({"id":43,"type":"MANGA","isAdult":true});
        let data = json!({"data":{"Page":{"media":[a,b,c],"pageInfo":{"hasNextPage":true}}}});
        let results = parse(SEARCH, data, &json!({"page":2})).unwrap();
        assert_eq!(results["items"].as_array().unwrap().len(), 1);
        assert_eq!(results["page"], 2);
        assert_eq!(results["hasNextPage"], true);
        assert_eq!(
            results["items"][0]["coverImage"]["large"],
            "/api/hentai/image/media/anime/cover/medium/42.jpg"
        );
        assert!(results["items"][0]["bannerImage"].is_null());
        let detail = json!({"data":{"Media":a}});
        assert!(parse(DETAIL, detail.clone(), &json!({"id":43})).is_err());
        assert!(parse(DETAIL, detail, &json!({"id":42})).is_ok());
        assert!(parse(HOME, json!({"errors":[{"status":404}]}), &json!({})).is_err());
    }

    #[test]
    fn hentai_studios_filter_and_bound_metadata() {
        for doc in [STUDIOS, STUDIO_IDS] {
            assert!(doc.starts_with("query "));
            for forbidden in [
                "Viewer",
                "mutation",
                "MediaList",
                "coverImage",
                "description",
            ] {
                assert!(!doc.contains(forbidden));
            }
        }
        let data = json!({"data":{"Page":{"studios":[
            {"id":7,"name":" Studio ","extra":"ignore"}, {"id":7,"name":"Duplicate"},
            {"id":0,"name":"Zero"}, {"id":1,"name":"\n"}, {"id":2147483648_u64,"name":"Invalid"}
        ]}}});
        assert_eq!(
            parse(STUDIOS, data, &json!({})).unwrap(),
            json!([{"id":7,"name":"Studio"}])
        );
        let data = json!({"data":{"Studio":{"id":7,
            "a":{"pageInfo":{"hasNextPage":true},"nodes":[
                {"id":3,"type":"ANIME","isAdult":true},{"id":4,"type":"MANGA","isAdult":true},
                {"id":6,"type":"ANIME","isAdult":false}, null]},
            "b":{"pageInfo":{"hasNextPage":false},"nodes":[
                {"id":3,"type":"ANIME","isAdult":true},{"id":1,"type":"ANIME","isAdult":true}]}
        }}});
        assert!(parse(STUDIO_IDS, data.clone(), &json!({"id":8})).is_err());
        let result = parse(STUDIO_IDS, data, &json!({"id":7})).unwrap();
        assert_eq!(result, json!({"ids":[1,3],"more":false}));
        let browse = json!({"data":{"Page":{"media":[
            {"id":1,"type":"ANIME","isAdult":true},{"id":2,"type":"ANIME","isAdult":true}]}}});
        let page = parse(BROWSE, browse, &json!({"ids":result["ids"],"page":2})).unwrap();
        assert_eq!(page["page"], 2);
        assert_eq!(page["items"].as_array().unwrap().len(), 1);
        assert_eq!(page["items"][0]["id"], 1);
        assert_eq!(BROWSE.matches("id_in:$ids").count(), 4);
    }

    #[test]
    fn hentai_extra_sort_orders_apply_to_merged_rows() {
        for (input, expected) in [
            ("oldest", "START_DATE"),
            ("title", "TITLE_ROMAJI"),
            ("episodes", "EPISODES_DESC"),
            ("trending", "TRENDING_DESC"),
        ] {
            let args = Browse {
                studio_id: Some(7),
                sort: input.into(),
                ..Default::default()
            };
            let vars = args.variables().unwrap();
            assert_eq!(vars["sort"][0], expected);
            let mut rows = [
                json!({"id":1,"title":{"romaji":"B"},"startDate":{"year":2020},"episodes":1,"trending":2}),
                json!({"id":2,"title":{"romaji":"alpha"},"startDate":{"year":2018},"episodes":5,"trending":3}),
            ];
            sort_merged(&mut rows, expected);
            assert_eq!(rows[0]["id"], 2);
        }
    }

    #[test]
    fn browse_ranges_are_inclusive_and_count_votes_not_popularity() {
        let mut args = Browse {
            year_min: Some(2001),
            year_max: Some(2010),
            rating_min: Some(8.5),
            rating_max: Some(9.),
            votes: Some(100),
            ..Default::default()
        };
        let vars = args.variables().unwrap();
        assert_eq!(vars["from"], 20009999);
        assert_eq!(vars["until"], 20101232);
        assert_eq!(vars["minScore"], 84);
        assert_eq!(vars["maxScore"], 91);
        let rows = [99,100].map(|n|json!({"id":n,"type":"ANIME","isAdult":true,"popularity":9999,"stats":{"scoreDistribution":[{"amount":n}]}}));
        let result = parse(BROWSE, json!({"data":{"Page":{"media":rows}}}), &vars).unwrap();
        assert_eq!(result["items"][0]["id"], 100);
        assert!(result["items"][1].is_null());
        args.year_max = Some(1999);
        assert!(args.variables().is_err());
    }

    #[test]
    fn hentai_browse_filters_validate_and_omit_empty_variables() {
        let plain = Browse::default().variables().unwrap();
        assert_eq!(
            plain,
            json!({"page":1,"size":40,"countVotes":false,"sort":["POPULARITY_DESC"],"b":false,"c":false,"d":false})
        );
        let mut filter = Browse {
            tags: "Elf, Pregnancy,Elf".into(),
            genres: "Fantasy".into(),
            exclude: "Violence".into(),
            year: Some(2020),
            format: "OVA".into(),
            status: "FINISHED".into(),
            ..Default::default()
        };
        let vars = filter.variables().unwrap();
        assert_eq!(vars["tags"], json!(["Elf", "Pregnancy"]));
        assert_eq!(vars["exclude"], json!(["Violence"]));
        assert_eq!(vars["genres"], json!(["Fantasy"]));
        assert_eq!(vars["year"], 2020);
        filter.any = true;
        let vars = filter.variables().unwrap();
        assert_eq!(vars["tags"], json!(["Elf"]));
        assert_eq!(vars["size"], 16);
        assert_eq!(vars["b"], true);
        assert_eq!(vars["second"], "Pregnancy");
        assert_eq!(vars["c"], false);
        filter.tags = "a,b,c,d,e".into();
        assert!(filter.variables().is_err());
        filter.tags.clear();
        filter.page = Some(101);
        assert!(filter.variables().is_err());
        filter.page = None;
        filter.format = "MANGA".into();
        assert!(filter.variables().is_err());
        assert!(values("a,,b", 12).is_err());
    }

    #[test]
    fn hentai_browse_merges_only_adult_anime_and_keeps_next_page() {
        let first = json!({"id":1,"type":"ANIME","isAdult":true,"averageScore":60});
        let second = json!({"id":2,"type":"ANIME","isAdult":true,"averageScore":90});
        let wrong = json!({"id":3,"type":"ANIME","isAdult":false});
        let data = json!({"data":{
            "Page":{"media":[first,wrong],"pageInfo":{"hasNextPage":false}},
            "B":{"media":[second,first],"pageInfo":{"hasNextPage":true}}
        }});
        let vars = Browse {
            tags: "Elf,Magic".into(),
            any: true,
            sort: "score".into(),
            ..Default::default()
        }
        .variables()
        .unwrap();
        let result = parse(BROWSE, data, &vars).unwrap();
        assert_eq!(result["hasNextPage"], true);
        assert_eq!(result["items"].as_array().unwrap().len(), 2);
        assert_eq!(result["items"][0]["id"], 2);
        assert_eq!(result["items"][1]["id"], 1);
    }

    #[test]
    fn hentai_filters_include_adult_tags_without_requesting_account_data() {
        assert!(!FILTERS.contains("Viewer") && !FILTERS.contains("mutation"));
        let data = json!({"data":{
            "tags":[{"name":"Pregnancy","category":"Themes","isAdult":true}, {"name":null}],
            "genres":["Fantasy",null]
        }});
        let filters = parse(FILTERS, data, &json!({})).unwrap();
        assert_eq!(filters["genres"], json!(["Fantasy"]));
        assert_eq!(filters["tags"].as_array().unwrap().len(), 1);
        assert_eq!(filters["tags"][0]["isAdult"], true);
    }

    #[test]
    fn hentai_images_stay_inside_known_directories() {
        assert!(!image_ok("media/anime/cover/../../other.jpg"));
        assert!(!image_ok("media/anime/cover/logo.svg"));
        assert!(image_ok("character/large/id123.jpg"));
    }

    #[tokio::test]
    async fn hentai_cooldown_allows_cached_answers_only() {
        let when = Instant::now() + Duration::from_secs(60);
        let mut state = Catalog {
            cooldown: Some(when),
            ..Default::default()
        };
        state
            .entries
            .push_back((format!("{HOME}{{}}"), when, json!({"popular":[]})));
        let service = Service {
            client: None,
            catalog: Mutex::new(state),
        };
        assert!(service.query(HOME, json!({})).await.is_ok());
        let err = service.query(DETAIL, json!({"id":1})).await.unwrap_err();
        assert_eq!(err.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(err.headers().contains_key(header::RETRY_AFTER));
    }

    #[tokio::test]
    async fn hentai_routes_require_loopback_pc_and_validate_input() {
        use guard::{Access, Via, Who};
        for (via, access, expected) in [
            (Via::Loopback, Access::Pc, 400),
            (Via::Lan, Access::Pc, 403),
            (Via::Loopback, Access::Internal, 403),
            (Via::Loopback, Access::Device("test".to_owned()), 403),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let endpoint = format!("http://{}/api/hentai", listener.local_addr().unwrap());
            let app = router().layer(Extension(Who {
                via,
                access: Some(access),
                peer: "127.0.0.1".parse().unwrap(),
            }));
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let client = reqwest::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap();
            let res = client
                .get(format!("{endpoint}/title/0"))
                .send()
                .await
                .unwrap();
            assert_eq!(res.status().as_u16(), expected);
            if expected == 400 {
                for (url, status) in [
                    ("search?q=", 400),
                    ("studios?q=%20", 400),
                    ("studios?q=Name&extra=true", 400),
                    ("browse?studioId=0", 400),
                    ("browse?studioId=-1", 400),
                    ("browse?studioId=2147483648", 400),
                    ("browse?page=0", 400),
                    ("browse?sort=unknown", 400),
                    ("browse?year=1700", 400),
                    ("browse?tags=a,b,c,d,e&any=true", 400),
                    ("title/-1", 400),
                    ("providers", 404),
                    ("uploads", 404),
                    ("media/demo/clip.mp4", 404),
                ] {
                    assert_eq!(
                        client
                            .get(format!("{endpoint}/{url}"))
                            .send()
                            .await
                            .unwrap()
                            .status()
                            .as_u16(),
                        status
                    );
                }
                assert_eq!(
                    client
                        .post(format!("{endpoint}/home"))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::METHOD_NOT_ALLOWED
                );
            }
            server.abort();
        }
    }
}

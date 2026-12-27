//! Session-only, explicitly enabled AniList writes. Independent of the anonymous catalogue.
use crate::{
    error::{ApiError, ApiResult},
    guard,
};
use axum::{
    Extension, Json, Router,
    extract::{DefaultBodyLimit, Request},
    http::{HeaderValue, StatusCode, header},
    middleware::{Next, from_fn},
    response::Response,
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

const VIEWER: &str = "query FlimmerViewer { Viewer { id name } }";
const LOOKUP: &str = "query FlimmerProgress($id:Int!) { Media(id:$id,type:ANIME,isAdult:true) { id type isAdult episodes mediaListEntry { progress status } } }";
const SAVE: &str = "mutation FlimmerSave($id:Int!, $n:Int!, $status:MediaListStatus!) { SaveMediaListEntry(mediaId:$id,progress:$n,status:$status) { mediaId progress } }";
const CREATE: &str = "mutation FlimmerAdd($id:Int!, $n:Int!, $status:MediaListStatus!) { SaveMediaListEntry(mediaId:$id,progress:$n,status:$status,private:true) { mediaId progress } }";

struct Login {
    token: String,
    name: String,
    enabled: bool,
    until: Option<Instant>,
}
#[derive(Clone, Default)]
pub(crate) struct Account(Arc<Mutex<Option<Login>>>);
impl Account {
    pub(crate) async fn disconnect(&self) {
        *self.0.lock().await = None;
    }
}
fn info(a: Option<&Login>) -> Json<Value> {
    Json(json!({"name":a.map(|v|&v.name),"enabled":a.is_some_and(|v|v.enabled)}))
}
fn failed() -> ApiError {
    ApiError::new(StatusCode::BAD_GATEWAY, "AniList request failed")
}
fn expired() -> ApiError {
    ApiError::coded(
        StatusCode::UNPROCESSABLE_ENTITY,
        "anilist_login",
        "AniList login required",
    )
}
fn limited() -> ApiError {
    ApiError::new(StatusCode::TOO_MANY_REQUESTS, "AniList rate limit")
}
async fn send(a: &mut Login, query: &'static str, vars: Value) -> ApiResult<Value> {
    if a.until.is_some_and(|t| t > Instant::now()) {
        return Err(limited());
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .https_only(true)
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|_| failed())?;
    let response = client
        .post("https://graphql.anilist.co")
        .bearer_auth(&a.token)
        .json(&json!({"query":query,"variables":vars}))
        .send()
        .await
        .map_err(|_| failed())?;
    if response.status() == StatusCode::TOO_MANY_REQUESTS {
        let secs = response
            .headers()
            .get(header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok()?.parse::<u32>().ok())
            .unwrap_or(60);
        a.until = Some(Instant::now() + Duration::from_secs(secs.max(1) as u64));
        return Err(limited());
    }
    if matches!(response.status().as_u16(), 401 | 403) {
        a.enabled = false;
        return Err(expired());
    }
    if !response.status().is_success() {
        // AniList answers a malformed or unknown token with 400 "Invalid token"
        let bad = response.status() == StatusCode::BAD_REQUEST;
        if bad && response.text().await.is_ok_and(|t| t.contains("Invalid token")) {
            a.enabled = false;
            return Err(expired());
        }
        return Err(failed());
    }
    let data = response.json::<Value>().await.map_err(|_| failed())?;
    if data
        .get("errors")
        .is_some_and(|v| v.as_array().is_none_or(|x| !x.is_empty()))
        || !data["data"].is_object()
    {
        return Err(failed());
    }
    Ok(data["data"].clone())
}
async fn status(Extension(state): Extension<Account>) -> Json<Value> {
    info(state.0.lock().await.as_ref())
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Connect {
    token: String,
}
async fn connect(
    Extension(state): Extension<Account>,
    Json(body): Json<Connect>,
) -> ApiResult<Json<Value>> {
    let token = body.token.trim();
    if token.is_empty() || token.len() > 8192 || !token.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(expired());
    }
    let mut slot = state.0.lock().await;
    let mut a = Login {
        token: token.into(),
        name: String::new(),
        enabled: false,
        until: None,
    };
    let data = send(&mut a, VIEWER, json!({})).await?;
    a.name = data["Viewer"]["name"]
        .as_str()
        .filter(|n| !n.is_empty())
        .ok_or_else(expired)?
        .to_owned();
    *slot = Some(a);
    Ok(info(slot.as_ref()))
}
async fn logout(Extension(state): Extension<Account>) -> Json<Value> {
    state.disconnect().await;
    info(None)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Switch {
    enabled: bool,
}
async fn switch(
    Extension(state): Extension<Account>,
    Json(s): Json<Switch>,
) -> ApiResult<Json<Value>> {
    let mut slot = state.0.lock().await;
    slot.as_mut().ok_or_else(expired)?.enabled = s.enabled;
    Ok(info(slot.as_ref()))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Progress {
    media_id: i32,
    episode: i32,
}
fn plan(media: &Value, id: i32, n: i32) -> ApiResult<Option<(&'static str, Value)>> {
    if media["type"] != "ANIME"
        || media["isAdult"] != true
        || media["id"] != id
        || n <= 0
        || media["episodes"]
            .as_i64()
            .is_some_and(|total| i64::from(n) > total)
    {
        return Err(ApiError::bad_request("Not a matching adult anime episode"));
    }
    let current = media.get("mediaListEntry").ok_or_else(failed)?;
    if !current.is_null() {
        let progress = current["progress"].as_i64().ok_or_else(failed)?;
        if progress >= i64::from(n) || current["status"] == "COMPLETED" {
            return Ok(None);
        }
    }
    let status = if media["episodes"] == n {
        "COMPLETED"
    } else if current["status"] == "REPEATING" {
        "REPEATING"
    } else {
        "CURRENT"
    };
    Ok(Some((
        if current.is_null() { CREATE } else { SAVE },
        json!({"id":id,"n":n,"status":status}),
    )))
}
async fn track(
    Extension(state): Extension<Account>,
    Json(p): Json<Progress>,
) -> ApiResult<Json<Value>> {
    if p.media_id <= 0 || !(1..=10000).contains(&p.episode) {
        return Err(ApiError::bad_request("Invalid episode"));
    }
    // Serialize progress checks and writes to prevent out-of-order updates in this session.
    let mut slot = state.0.lock().await;
    let Some(login) = slot.as_mut().filter(|a| a.enabled) else {
        return Err(ApiError::forbidden("Tracking off"));
    };
    let data = send(login, LOOKUP, json!({"id":p.media_id})).await?;
    let Some((op, vars)) = plan(&data["Media"], p.media_id, p.episode)? else {
        return Ok(Json(json!({"updated":false})));
    };
    let result = send(login, op, vars).await?;
    let saved = &result["SaveMediaListEntry"];
    if saved["mediaId"] != p.media_id || saved["progress"] != p.episode {
        return Err(failed());
    }
    Ok(Json(json!({"updated":true})))
}
async fn desktop(
    Extension(who): Extension<guard::Who>,
    req: Request,
    next: Next,
) -> ApiResult<Response> {
    if who.via != guard::Via::Loopback {
        return Err(ApiError::forbidden("PC only"));
    }
    guard::pc_only(&who)?;
    let mut response = next.run(req).await;
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    Ok(response)
}
pub fn router() -> Router {
    Router::new()
        .route(
            "/api/hentai/account",
            get(status).post(connect).delete(logout),
        )
        .route("/api/hentai/account/tracking", post(switch))
        .route("/api/hentai/account/progress", post(track))
        .layer(DefaultBodyLimit::max(10240))
        .layer(from_fn(desktop))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn hentai_tracking_only_advances_adult_anime() {
        let mut m =
            json!({"type":"ANIME","isAdult":true,"id":1,"episodes":4,"mediaListEntry":null});
        let (op, vars) = plan(&m, 1, 2).unwrap().unwrap();
        assert!(op.contains("private:true"));
        assert_eq!(vars["status"], "CURRENT");
        assert!(plan(&m, 1, 5).is_err());
        assert!(plan(&m, 2, 1).is_err());
        m["mediaListEntry"] = json!({"progress":3,"status":"CURRENT"});
        assert!(plan(&m, 1, 2).unwrap().is_none());
        let (op, vars) = plan(&m, 1, 4).unwrap().unwrap();
        assert_eq!(vars["status"], "COMPLETED");
        assert!(!op.contains("private:"));
        m["isAdult"] = json!(false);
        assert!(plan(&m, 1, 1).is_err());
    }
    #[tokio::test]
    async fn hentai_tracking_defaults_off_and_token_is_never_returned() {
        let state = Account::default();
        assert_eq!(status(Extension(state.clone())).await.0["enabled"], false);
        *state.0.lock().await = Some(Login {
            name: "Test".into(),
            token: "not-a-real-secret".into(),
            enabled: false,
            until: None,
        });
        let res = status(Extension(state.clone())).await;
        assert_eq!(res.0, json!({"name":"Test","enabled":false}));
        assert!(
            track(
                Extension(state.clone()),
                Json(Progress {
                    media_id: 1,
                    episode: 2
                })
            )
            .await
            .is_err()
        );
        state.disconnect().await;
        assert!(state.0.lock().await.is_none());
    }
}

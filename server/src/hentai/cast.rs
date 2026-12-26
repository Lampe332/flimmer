//! Credits stay tied to the approved title and the exact character's voice cast.
//! No arbitrary person lookup. All requests go through the shared catalogue cache.
use super::{
    Json, Path, Reply, Result, Shared, State, Value, adult, invalid, json, missing, offline,
    positive_id,
};
use axum::response::IntoResponse;

// Same slice as DETAIL. Cache the cast once per title, return only the requested edge.
pub(super) const CAST: &str = "query Cast($id:Int!) {
  Media(id:$id,type:ANIME,isAdult:true) {
    id type isAdult tags{name}
    characters(perPage:18,sort:[ROLE,RELEVANCE]) {
      edges {
        node{id age description(asHtml:false)}
        voiceActors{id name{full native} image{large} languageV2}
      }
    }
  }
}";

// characterMedia has no isAdult argument. Filter each title *before* caching it,
// keeping characters on their own media edge rather than joining two lists by index.
pub(super) const VOICE: &str = "query Voice($id:Int!, $page:Int!) {
  Staff(id:$id) {
    id description(asHtml:false) homeTown dateOfBirth{year month day}
    characterMedia(page:$page,perPage:50,sort:[START_DATE_DESC]) {
      pageInfo{hasNextPage}
      edges {
        characters{id name{full native} image{large}}
        node{id type isAdult title{romaji native english} startDate{year} tags{name} genres}
      }
    }
  }
}";

fn allowed(item: &Value) -> bool {
    item["tags"].is_array() && positive_id(&item["id"]).is_some() && adult(item)
}

pub(super) fn parse(query: &str, data: &mut Value, vars: &Value) -> Result<Value> {
    match query {
        CAST => {
            let media = &mut data["Media"];
            if !allowed(media) || media["id"] != vars["id"] {
                return Err(missing());
            }
            let edges = media.pointer_mut("/characters/edges").ok_or_else(offline)?;
            if !edges.is_array() {
                return Err(offline());
            }
            Ok(edges.take())
        }
        VOICE => {
            let mut staff = data["Staff"].take();
            if staff["id"] != vars["id"] {
                return Err(missing());
            }
            let roles = staff
                .pointer_mut("/characterMedia/edges")
                .and_then(Value::as_array_mut)
                .ok_or_else(offline)?;
            roles.retain(|edge| {
                let title = &edge["node"];
                // The filmography also includes regular anime as read-only credits.
                // Only the separate adult catalogue can open a playable title.
                super::allowed_anime(title)
                    && title["isAdult"].is_boolean()
                    && title["tags"].is_array()
                    && title["genres"].is_array()
                    && title["title"].is_object()
                    && edge["characters"].is_array()
            });
            Ok(staff)
        }
        _ => Err(invalid()),
    }
}

async fn find_character(s: &Shared, id: i32, character: i32) -> Reply<Value> {
    if id <= 0 || character <= 0 {
        return Err(invalid().into_response());
    }
    let Json(mut edges) = s.query(CAST, json!({"id":id})).await?;
    edges
        .as_array_mut()
        .and_then(|entries| entries.iter_mut().find(|e| e["node"]["id"] == character))
        .map(|edge| Json(edge.take()))
        .ok_or_else(|| missing().into_response())
}

pub(super) async fn character(
    State(s): State<Shared>,
    Path((id, character)): Path<(i32, i32)>,
) -> Reply<Value> {
    find_character(&s, id, character).await
}

fn voices(edge: &Value, actor: i32) -> bool {
    edge["voiceActors"]
        .as_array()
        .is_some_and(|cast| cast.iter().any(|a| a["id"] == actor))
}

pub(super) async fn voice(
    State(s): State<Shared>,
    Path((id, character, actor, page)): Path<(i32, i32, i32, i32)>,
) -> Reply<Value> {
    if actor <= 0 || !(1..=100).contains(&page) {
        return Err(invalid().into_response());
    }
    let Json(edge) = find_character(&s, id, character).await?;
    if !voices(&edge, actor) {
        return Err(missing().into_response());
    }
    s.query(VOICE, json!({"id": actor, "page": page})).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cast_is_scoped_to_title_and_actor_to_character() {
        let mut media = json!({"Media":{"id":1,"type":"ANIME","isAdult":true,"tags":[],
            "characters":{"edges":[{"node":{"id":2},"voiceActors":[{"id":3}]}]}}});
        assert!(parse(CAST, &mut media, &json!({"id":9})).is_err());
        let edges = parse(CAST, &mut media, &json!({"id":1})).unwrap();
        assert!(voices(&edges[0], 3));
        assert!(!voices(&edges[0], 4));
    }

    #[test]
    fn voice_credits_keep_only_checked_anime_with_their_own_roles() {
        let mut edges = vec![];
        for (id, adult, tags) in [
            (1, true, json!([])),
            (2, false, json!([])),
            (3, true, Value::Null),
            (4, true, json!([{"name":"Kids"}])),
        ] {
            edges.push(
                json!({"characters":[{"id": id+10}], "node":{"id":id,"type":"ANIME",
                "isAdult":adult,"tags":tags,"genres":[],"title":{"romaji":"Sample"}}}),
            );
        }
        let mut data = json!({"Staff":{"id":9,"characterMedia":{"edges":edges}}});
        let result = parse(VOICE, &mut data, &json!({"id":9})).unwrap();
        let kept = result["characterMedia"]["edges"].as_array().unwrap();
        assert_eq!(kept.len(), 2);
        assert_eq!(kept[0]["characters"][0]["id"], 11);
        assert_eq!(kept[1]["characters"][0]["id"], 12);
        assert!(!adult(&kept[1]["node"]));
    }
}

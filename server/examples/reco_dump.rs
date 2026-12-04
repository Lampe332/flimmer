//! One-off TMDB snapshot for `reco_eval` (the only example here that uses the network).
//!
//! `cargo run --release --example reco_dump` (in `server/`). Reads the token like the server's legacy path,
//! from `../config.json` (or the file in env `RECO_CONFIG`); the token is only ever put in the Authorization
//! header, never printed or written.
//! Data folder: env `RECO_DATA`, default `../../flimmer-scratch-data/reco`. Needs `nick_likes.json` there;
//! `nick_watched.json` (watched titles, seeds too) and `nick_dismissed.json` ("Kein Interesse") are optional.
//! Writes `tmdb/{type}_{id}.json` per seed (keywords,credits,recommendations,similar) and
//! `tmdb/cand/{type}_{id}.json` per selected candidate and dismissed title (keywords,credits). Existing files
//! are skipped; files found in an older dump (env `RECO_REUSE`, a `tmdb` folder) are copied instead of fetched.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    time::Duration,
};

use futures_util::StreamExt;
use serde_json::Value;

const PARALLEL: usize = 6;
/// Upper bound for candidate detail calls (likes come on top).
const MAX_CAND_CALLS: usize = 3000;
/// A candidate is fetched if at least this many likes list it ...
const MIN_LIKES: usize = 2;
/// ... or if it is within this rank in one like's recommendations or similar list (filled up to the cap).
const TOP_RANK: usize = 10;

fn data_dir() -> PathBuf {
    std::env::var_os("RECO_DATA").map_or_else(|| PathBuf::from("../../flimmer-scratch-data/reco"), PathBuf::from)
}

fn read_config() -> (String, String) {
    let file = std::env::var_os("RECO_CONFIG").map_or_else(|| PathBuf::from("../config.json"), PathBuf::from);
    let text = std::fs::read_to_string(file).expect("cannot read the config file");
    // Never show serde's message: it could quote the token.
    let v: Value = serde_json::from_str(&text).unwrap_or_else(|_| panic!("the config file is not valid JSON"));
    let token = v.get("tmdb_read_token").and_then(Value::as_str).unwrap_or("").trim().to_owned();
    assert!(!token.is_empty() && !token.starts_with("PUT_YOUR"), "no TMDB token in the config file");
    let lang = v.get("language").and_then(Value::as_str).unwrap_or("de-DE").to_owned();
    (token, lang)
}

/// GET with back-off on 429/5xx/network errors (Retry-After or 1 s doubling, max 6 tries). Returns the raw body.
async fn fetch(http: &reqwest::Client, token: &str, lang: &str, path: &str, append: &str) -> Result<String, String> {
    let mut wait = Duration::from_secs(1);
    for _ in 0..6 {
        let res = http
            .get(format!("https://api.themoviedb.org/3{path}"))
            .bearer_auth(token)
            .query(&[("language", lang), ("append_to_response", append)])
            .send()
            .await;
        match res {
            Ok(r) if r.status().is_success() => return r.text().await.map_err(|_| "body read failed".to_string()),
            Ok(r) if r.status().as_u16() == 429 || r.status().is_server_error() => {
                if let Some(s) = r.headers().get("retry-after").and_then(|h| h.to_str().ok()).and_then(|s| s.parse::<u64>().ok()) {
                    wait = wait.max(Duration::from_secs(s));
                }
            }
            Ok(r) => return Err(format!("status {}", r.status().as_u16())),
            Err(_) => {}
        }
        tokio::time::sleep(wait).await;
        wait *= 2;
    }
    Err("gave up after retries".into())
}

async fn fetch_all(jobs: Vec<(String, PathBuf)>, append: &str) -> (usize, usize) {
    let (token, lang) = read_config();
    let http = reqwest::Client::builder().timeout(Duration::from_secs(30)).build().expect("http client");
    // An older dump has the same layout: take the file from there when it exists.
    let reuse = std::env::var_os("RECO_REUSE").map(PathBuf::from);
    let todo: Vec<_> = jobs
        .into_iter()
        .filter(|(_, f)| {
            if f.is_file() {
                return false;
            }
            let old = reuse.as_ref().and_then(|r| {
                let name = f.file_name()?;
                let cand = f.parent()?.file_name().is_some_and(|d| d == "cand");
                Some(if cand { r.join("cand").join(name) } else { r.join(name) })
            });
            !old.is_some_and(|o| o.is_file() && std::fs::copy(o, f).is_ok())
        })
        .collect();
    let results: Vec<bool> = futures_util::stream::iter(todo.iter().map(|(path, file)| {
        let (http, token, lang) = (&http, &token, &lang);
        async move {
            match fetch(http, token, lang, path, append).await {
                Ok(body) => std::fs::write(file, body).is_ok(),
                Err(e) => {
                    eprintln!("{path}: {e}");
                    false
                }
            }
        }
    }))
    .buffer_unordered(PARALLEL)
    .collect()
    .await;
    let ok = results.iter().filter(|b| **b).count();
    (ok, results.len() - ok)
}

fn load(p: &Path) -> Value {
    serde_json::from_str(&std::fs::read_to_string(p).unwrap_or_default()).unwrap_or(Value::Null)
}

#[tokio::main]
async fn main() {
    let dir = data_dir();
    let tmdb = dir.join("tmdb");
    std::fs::create_dir_all(tmdb.join("cand")).expect("create dump folder");
    let keys = |file: &str| -> Vec<(String, u64)> {
        load(&dir.join(file))
            .as_array()
            .map(|a| a.iter().filter_map(|l| Some((l.get("type")?.as_str()?.to_owned(), l.get("id")?.as_u64()?))).collect())
            .unwrap_or_default()
    };
    // Seeds: likes, then the watched titles that are not liked.
    let mut likes = keys("nick_likes.json");
    assert!(!likes.is_empty(), "nick_likes.json: no likes");
    let mut liked: HashSet<(String, u64)> = likes.iter().cloned().collect();
    for k in keys("nick_watched.json") {
        if liked.insert(k.clone()) {
            likes.push(k);
        }
    }
    let dismissed = keys("nick_dismissed.json");

    let jobs = likes.iter().map(|(t, id)| (format!("/{t}/{id}"), tmdb.join(format!("{t}_{id}.json")))).collect();
    let (ok, failed) = fetch_all(jobs, "keywords,credits,recommendations,similar").await;
    println!("seeds: {} total, {ok} fetched now, {failed} failed", likes.len());

    // Candidates: how many likes list them, best rank in any list.
    let mut seen: HashMap<(String, u64), (HashSet<u64>, usize)> = HashMap::new();
    for (i, (t, id)) in likes.iter().enumerate() {
        let v = load(&tmdb.join(format!("{t}_{id}.json")));
        for list in ["recommendations", "similar"] {
            let Some(a) = v.get(list).and_then(|r| r.get("results")).and_then(Value::as_array) else { continue };
            for (rank, r) in a.iter().enumerate() {
                let kind = r.get("media_type").and_then(Value::as_str).unwrap_or(t).to_owned();
                let Some(cid) = r.get("id").and_then(Value::as_u64) else { continue };
                if kind != "movie" && kind != "tv" || liked.contains(&(kind.clone(), cid)) {
                    continue;
                }
                let e = seen.entry((kind, cid)).or_insert_with(|| (HashSet::new(), usize::MAX));
                e.0.insert(i as u64);
                e.1 = e.1.min(rank);
            }
        }
    }
    let mut cands: Vec<_> = seen
        .into_iter()
        .filter(|(_, (by, rank))| by.len() >= MIN_LIKES || *rank < TOP_RANK)
        .map(|(k, (by, rank))| (k, by.len(), rank))
        .collect();
    cands.sort_by(|a, b| b.1.cmp(&a.1).then(a.2.cmp(&b.2)).then(a.0.cmp(&b.0)));
    let total = cands.len();
    cands.truncate(MAX_CAND_CALLS);
    let multi = cands.iter().filter(|c| c.1 >= MIN_LIKES).count();
    let jobs = cands
        .iter()
        .map(|(k, _, _)| k)
        .chain(&dismissed)
        .map(|(t, id)| (format!("/{t}/{id}"), tmdb.join("cand").join(format!("{t}_{id}.json"))))
        .collect();
    let (ok, failed) = fetch_all(jobs, "keywords,credits").await;
    println!(
        "candidates: {total} selected (>= {MIN_LIKES} seeds or rank < {TOP_RANK}), {} kept ({multi} from >= {MIN_LIKES} seeds), {} dismissed, {ok} fetched now, {failed} failed",
        cands.len(),
        dismissed.len()
    );
}

use crate::{
    guard,
    vault::{FileInfo, Vault},
};
use axum::{Extension, Json, Router, http::StatusCode as Code, routing::post};
use base64::{Engine, engine::general_purpose::STANDARD};
use ring::aead::{self, Aad, LessSafeKey, Nonce, UnboundKey};
use serde_json::{Value, json};
use std::{collections::HashSet, fs, path::Path};
use std::{io::Write, sync::Arc};
use zeroize::Zeroizing;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    ids: Vec<String>,
    series: bool,
    confirm: bool,
}

pub fn router(data: &Path) -> Router {
    let dir = data.join("local");
    Router::new().route(
        "/api/local-delete",
        post(
            move |Extension(who): Extension<guard::Who>,
                  vault: Option<Extension<Arc<Vault>>>,
                  Json(req): Json<Request>| async move {
                if who.via != guard::Via::Loopback || guard::pc_only(&who).is_err() {
                    return Err(Code::FORBIDDEN);
                }
                tokio::task::spawn_blocking(move || {
                    apply(&dir, req, vault.as_ref().map(|v| v.0.as_ref()))
                })
                .await
                .map_err(|_| Code::INTERNAL_SERVER_ERROR)?
                .map(Json)
            },
        ),
    )
}

fn title(id: &str) -> Option<&str> {
    let (key, suffix) = id.rsplit_once("-s")?;
    let (season, episode) = suffix.split_once('e')?;
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    (!key.is_empty()
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        && digits(season)
        && digits(episode))
    .then_some(key)
}

fn apply(dir: &Path, req: Request, vault: Option<&Vault>) -> Result<Value, Code> {
    let key = req
        .ids
        .first()
        .and_then(|s| title(s))
        .ok_or(Code::BAD_REQUEST)?;
    let ids: HashSet<_> = req.ids.iter().map(String::as_str).collect();
    if ids.len() != req.ids.len()
        || (!req.series && ids.len() != 1)
        || ids.iter().any(|s| title(s) != Some(key))
    {
        return Err(Code::BAD_REQUEST);
    }
    let io = |_| Code::INTERNAL_SERVER_ERROR;
    let lock = fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .read(true)
        .open(dir.join(".library-lock"))
        .map_err(io)?;
    lock.try_lock().map_err(|_| Code::CONFLICT)?;
    let db = dir.join("library.json");
    let raw = match vault {
        Some(v) => v.read("library.json").map_err(io)?,
        None => fs::read(&db).map_err(io)?,
    };
    let mut rows: Vec<Value> = serde_json::from_slice(&raw).map_err(|_| Code::CONFLICT)?;
    let mut matched = HashSet::new();
    let mut remaining = 0;
    for row in &rows {
        let id = row["id"].as_str().ok_or(Code::CONFLICT)?;
        if title(id) != Some(key) {
            continue;
        }
        if row["collection"] != "hentais" {
            return Err(Code::FORBIDDEN);
        }
        if ids.contains(id) {
            if !matched.insert(id) {
                return Err(Code::CONFLICT);
            }
        } else {
            remaining += 1;
        }
    }
    if matched != ids || (req.series && remaining != 0) {
        return Err(Code::CONFLICT);
    }
    rows.retain(|r| !ids.contains(r["id"].as_str().unwrap()));
    for row in &mut rows {
        if row["id"].as_str().and_then(title) == Some(key) && row["series"].is_object() {
            row["series"]["localEpisodeCount"] = json!(remaining);
        }
    }
    let mut candidates = Vec::new();
    for id in ids {
        for ext in [".mp4", ".en.vtt", ".webp", "-thumb.webp", "-cover.webp"] {
            candidates.push(format!("{id}{ext}"));
        }
    }
    if remaining == 0 {
        for ext in ["-cover.webp", "-cover.jpg", "-poster.webp", "-banner.webp"] {
            candidates.push(format!("{key}{ext}"));
        }
    }
    let mut names = Vec::new();
    let mut bytes = 0u64;
    for name in candidates {
        if rows
            .iter()
            .any(|r| r["cover"]["file"].as_str() == Some(&name))
        {
            continue;
        }
        if let Some(v) = vault {
            if let Some(info) = v.files.get(&name) {
                bytes += info.size;
                names.push(name);
            }
            continue;
        }
        let p = dir.join(&name);
        if !p.try_exists().map_err(io)? {
            continue;
        }
        let meta = fs::symlink_metadata(&p).map_err(io)?;
        if !meta.is_file() {
            return Err(Code::CONFLICT);
        }
        bytes += meta.len();
        names.push(name);
    }
    if !req.confirm {
        return Ok(json!({"bytes":bytes}));
    }
    if let Some(v) = vault {
        return commit_vault(v, &names, rows);
    }
    // Stage on the same volume. Restore moved files if publishing the index fails.
    let stage = dir.join(format!(".deleting-{:016x}", rand::random::<u64>()));
    fs::create_dir(&stage).map_err(io)?;
    let temp = stage.join("next.json");
    let mut moved = Vec::new();
    let commit = (|| -> std::io::Result<()> {
        fs::write(&temp, serde_json::to_vec_pretty(&rows)?)?;
        for name in &names {
            fs::rename(dir.join(name), stage.join(name))?;
            moved.push(name);
        }
        if fs::read(&db)? != raw {
            return Err(std::io::Error::other("index changed"));
        }
        fs::rename(&temp, &db)
    })();
    if commit.is_err() {
        for name in moved {
            fs::rename(stage.join(name), dir.join(name)).map_err(io)?;
        }
        let _ = fs::remove_file(temp);
        let _ = fs::remove_dir(stage);
        return Err(Code::CONFLICT);
    }
    let mut cleanup = true;
    for name in moved {
        cleanup &= fs::remove_file(stage.join(name)).is_ok();
    }
    let _ = fs::remove_dir(stage);
    Ok(json!({"entries":rows,"cleanup":cleanup}))
}

fn seal(key: &[u8], nonce: [u8; 12], aad: &[u8], buf: &mut Vec<u8>) -> Result<(), Code> {
    let key = UnboundKey::new(&aead::AES_256_GCM, key).map_err(|_| Code::INTERNAL_SERVER_ERROR)?;
    LessSafeKey::new(key)
        .seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::from(aad), buf)
        .map_err(|_| Code::INTERNAL_SERVER_ERROR)
}

// Caller holds both the session gate and the on-disk library lock. Newly written
// data stays unreachable until the authenticated index has been replaced.
fn commit_vault(v: &Vault, names: &[String], rows: Vec<Value>) -> Result<Value, Code> {
    let err = Code::INTERNAL_SERVER_ERROR;
    let mut files = v.files.clone();
    let mut retired = Vec::new();
    for name in names.iter().map(String::as_str).chain(["library.json"]) {
        let old = files.remove(name).ok_or(Code::CONFLICT)?;
        retired.push(v.dir.join(format!("{}.fv", old.id)));
    }
    let id = format!("{:032x}", rand::random::<u128>());
    let file_key = Zeroizing::new(rand::random::<[u8; 32]>());
    let raw = Zeroizing::new(serde_json::to_vec(&rows).map_err(|_| err)?);
    let size = raw.len() as u64;
    if size > 32 << 20 {
        return Err(err);
    }
    let dest = v.dir.join(format!("{id}.fv"));
    let mut output = fs::File::create_new(&dest).map_err(|_| err)?;
    let temp = v.dir.join(format!("{id}.tmp"));
    let commit = (|| -> Result<(), Code> {
        for (i, block) in raw.chunks(1 << 20).enumerate() {
            let mut nonce = [0u8; 12];
            nonce[4..].copy_from_slice(&(i as u64).to_be_bytes());
            let mut aad = id.as_bytes().to_vec();
            aad.extend_from_slice(&size.to_be_bytes());
            aad.extend_from_slice(&(i as u64).to_be_bytes());
            let mut part = Zeroizing::new(block.to_vec());
            seal(&file_key[..], nonce, &aad, &mut part)?;
            output.write_all(&part).map_err(|_| err)?;
        }
        output.sync_all().map_err(|_| err)?;
        files.insert(
            "library.json".into(),
            FileInfo {
                id,
                size,
                key: STANDARD.encode(&file_key[..]),
            },
        );
        #[derive(serde::Serialize)]
        struct Index<'a> {
            files: &'a std::collections::HashMap<String, FileInfo>,
        }
        let mut buf =
            Zeroizing::new(serde_json::to_vec(&Index { files: &files }).map_err(|_| err)?);
        let nonce = rand::random::<[u8; 12]>();
        seal(&v.key[..], nonce, b"FlimmerVault1/index", &mut buf)?;
        let mut staged = fs::File::create_new(&temp).map_err(|_| err)?;
        staged
            .write_all(&nonce)
            .and_then(|_| staged.write_all(&buf))
            .and_then(|_| staged.sync_all())
            .map_err(|_| err)?;
        drop(staged);
        fs::rename(&temp, v.dir.join("index.fv")).map_err(|_| err)
    })();
    drop(output);
    if let Err(code) = commit {
        let _ = fs::remove_file(&dest);
        let _ = fs::remove_file(&temp);
        return Err(code);
    }
    let mut cleanup = true;
    for old in retired {
        cleanup &= fs::remove_file(old).is_ok();
    }
    Ok(json!({"entries":rows,"cleanup":cleanup}))
}

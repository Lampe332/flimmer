//! Authenticated local media. The HTTP route is reachable only through the PC/PIN gate.
//! An opaque file ID names the ciphertext. The requested media name is never a disk path.
use axum::{
    body::Body,
    extract::{OriginalUri, Request},
    http::{Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use bytes::Bytes;
use futures_util::stream;
use ring::aead::{self, Aad, LessSafeKey, Nonce, UnboundKey};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::Arc,
};
use zeroize::{Zeroize, Zeroizing};

const CHUNK: u64 = 1 << 20;
const TAG: u64 = 16;
const INDEX_AAD: &[u8] = b"FlimmerVault1/index";
const MAX_METADATA: u64 = 32 << 20;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct FileInfo {
    pub(crate) id: String,
    pub(crate) size: u64,
    pub(crate) key: String,
}

impl Drop for FileInfo {
    fn drop(&mut self) {
        self.key.zeroize();
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Index {
    files: HashMap<String, FileInfo>,
}

pub(crate) struct Vault {
    pub(crate) dir: PathBuf,
    pub(crate) key: Zeroizing<[u8; 32]>,
    pub(crate) files: HashMap<String, FileInfo>,
}

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

fn cipher(key: &[u8]) -> io::Result<LessSafeKey> {
    let key = UnboundKey::new(&aead::AES_256_GCM, key).map_err(|_| invalid())?;
    Ok(LessSafeKey::new(key))
}

fn media_type(name: &str) -> Option<&'static str> {
    if name == "library.json" {
        return Some("application/json");
    }
    if name.starts_with('.')
        || name.contains("..")
        || name.len() > 255
        || !name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
    {
        return None;
    }
    match name.rsplit_once('.')?.1 {
        "mp4" => Some("video/mp4"),
        "jpg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "vtt" => Some("text/vtt; charset=utf-8"),
        _ => None,
    }
}

fn regular_file(path: &Path) -> io::Result<File> {
    if !fs::symlink_metadata(path)?.is_file() {
        return Err(invalid());
    }
    File::open(path)
}

impl FileInfo {
    fn decoded_key(&self) -> io::Result<Zeroizing<[u8; 32]>> {
        let mut out = Zeroizing::new([0u8; 32]);
        let n = STANDARD
            .decode_slice(&self.key, &mut out[..])
            .map_err(|_| invalid())?;
        if n != out.len() {
            return Err(invalid());
        }
        Ok(out)
    }

    fn encrypted_size(&self) -> io::Result<u64> {
        if self.id.len() != 32
            || !self
                .id
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || self.size == 0
        {
            return Err(invalid());
        }
        self.size
            .checked_add(self.size.div_ceil(CHUNK) * TAG)
            .ok_or_else(invalid)
    }
}

pub(crate) fn open(dir: &Path, key: [u8; 32]) -> io::Result<Arc<Vault>> {
    let key = Zeroizing::new(key);
    let file = regular_file(&dir.join("index.fv"))?;
    let mut data = Zeroizing::new(Vec::new());
    file.take(MAX_METADATA + 1).read_to_end(&mut data)?;
    if !(28..=MAX_METADATA).contains(&(data.len() as u64)) {
        return Err(invalid());
    }
    let (iv, encrypted) = data.split_at_mut(12);
    let nonce = Nonce::try_assume_unique_for_key(iv).map_err(|_| invalid())?;
    let plain = cipher(&key[..])?
        .open_in_place(nonce, Aad::from(INDEX_AAD), encrypted)
        .map_err(|_| invalid())?;
    let Index { files } = serde_json::from_slice(plain).map_err(|_| invalid())?;
    let mut ids = HashSet::new();
    let mut keys = HashSet::new();
    for (name, info) in &files {
        if media_type(name).is_none() || !ids.insert(&info.id) || !keys.insert(&info.key) {
            return Err(invalid());
        }
        info.encrypted_size()?;
        info.decoded_key()?;
    }
    if !files.contains_key("library.json") {
        return Err(invalid());
    }
    Ok(Arc::new(Vault {
        dir: dir.to_owned(),
        key,
        files,
    }))
}

impl Vault {
    /// Bounded synchronous helper for metadata updates. Media uses the streaming path.
    pub(crate) fn read(&self, name: &str) -> io::Result<Vec<u8>> {
        let info = self.files.get(name).ok_or_else(invalid)?;
        if info.size > MAX_METADATA {
            return Err(invalid());
        }
        let mut reader = Reader::new(&self.dir, info, 0, info.size)?;
        let mut data = Vec::with_capacity(info.size as usize);
        while reader.pos < reader.limit {
            data.extend_from_slice(&reader.chunk()?);
        }
        Ok(data)
    }
}

// The authenticated size and index prevent truncation and block reordering.
// Seek straight to the first record. Only authenticated slices reach the HTTP body.
struct Reader {
    file: File,
    key: LessSafeKey,
    id: [u8; 32],
    size: u64,
    pos: u64,
    limit: u64,
}

impl Reader {
    fn new(dir: &Path, info: &FileInfo, pos: u64, limit: u64) -> io::Result<Self> {
        let expected = info.encrypted_size()?;
        let mut file = regular_file(&dir.join(format!("{}.fv", info.id)))?;
        if file.metadata()?.len() != expected || pos >= limit || limit > info.size {
            return Err(invalid());
        }
        file.seek(SeekFrom::Start((pos / CHUNK) * (CHUNK + TAG)))?;
        let key = cipher(&info.decoded_key()?[..])?;
        Ok(Self {
            file,
            key,
            id: info.id.as_bytes().try_into().map_err(|_| invalid())?,
            size: info.size,
            pos,
            limit,
        })
    }

    fn chunk(&mut self) -> io::Result<Bytes> {
        let index = self.pos / CHUNK;
        let base = index * CHUNK;
        let len = CHUNK.min(self.size - base);
        let mut buf = Zeroizing::new(vec![0u8; (len + TAG) as usize]);
        self.file.read_exact(&mut buf)?;
        let mut nonce = [0u8; 12];
        nonce[4..].copy_from_slice(&index.to_be_bytes());
        let mut aad = [0u8; 48];
        aad[..32].copy_from_slice(&self.id);
        aad[32..40].copy_from_slice(&self.size.to_be_bytes());
        aad[40..].copy_from_slice(&index.to_be_bytes());
        self.key
            .open_in_place(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(aad),
                &mut buf,
            )
            .map_err(|_| invalid())?;
        let offset = (self.pos - base) as usize;
        self.pos = self.limit.min(base + len);
        Ok(Bytes::from_owner(buf).slice(offset..(self.pos - base) as usize))
    }
}

async fn response(vault: Arc<Vault>, req: Request) -> Result<Response, StatusCode> {
    let head = req.method() == Method::HEAD;
    if !head && req.method() != Method::GET {
        return Err(StatusCode::METHOD_NOT_ALLOWED);
    }
    let uri = req
        .extensions()
        .get::<OriginalUri>()
        .map_or(req.uri(), |u| &u.0);
    let name = uri
        .path()
        .strip_prefix("/api/local/")
        .ok_or(StatusCode::NOT_FOUND)?;
    let mime = media_type(name).ok_or(StatusCode::NOT_FOUND)?;
    let info = vault.files.get(name).ok_or(StatusCode::NOT_FOUND)?;
    let size = info.size;
    let mut builder = Response::builder()
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "private, no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    let mut pos = 0;
    let mut limit = size;
    // No ETag/Last-Modified validators are exposed. If-Range falls back to a full response.
    if !req.headers().contains_key(header::IF_RANGE)
        && let Some(value) = req.headers().get(header::RANGE)
    {
        let range = value
            .to_str()
            .ok()
            .filter(|v| !v.contains(',') && !v.contains('+'))
            .and_then(|v| crate::play::parse_range(v, size));
        let Some((start, end)) = range else {
            return Ok((
                StatusCode::RANGE_NOT_SATISFIABLE,
                [(header::CONTENT_RANGE, format!("bytes */{size}"))],
            )
                .into_response());
        };
        pos = start;
        limit = end + 1;
        builder = builder
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"));
    }
    let info = info.clone();
    let dir = vault.dir.clone();
    let error = StatusCode::INTERNAL_SERVER_ERROR;
    // Authenticate the first requested chunk before committing success headers.
    let (reader, first) = tokio::task::spawn_blocking(move || -> io::Result<_> {
        let mut reader = Reader::new(&dir, &info, pos, limit)?;
        let first = if head { None } else { Some(reader.chunk()?) };
        Ok((reader, first))
    })
    .await
    .map_err(|_| error)?
    .map_err(|_| error)?;
    let body = if head {
        Body::empty()
    } else {
        let chunks = stream::try_unfold((reader, first), |(mut reader, first)| async move {
            if let Some(data) = first {
                return Ok::<_, io::Error>(Some((data, (reader, None))));
            }
            if reader.pos == reader.limit {
                return Ok(None);
            }
            tokio::task::spawn_blocking(move || {
                let data = reader.chunk()?;
                Ok(Some((data, (reader, None))))
            })
            .await
            .map_err(|_| invalid())?
        });
        Body::from_stream(chunks)
    };
    builder
        .header(header::CONTENT_LENGTH, limit - pos)
        .body(body)
        .map_err(|_| error)
}

pub(crate) async fn serve(vault: Arc<Vault>, req: Request) -> Response {
    response(vault, req)
        .await
        .unwrap_or_else(IntoResponse::into_response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;

    // Only synthetic records, never a desktop profile.
    struct Fixture(PathBuf);
    impl Drop for Fixture {
        fn drop(&mut self) {
            for name in [
                "index.fv",
                "movie.mp4",
                "00000000000000000000000000000001.fv",
                "00000000000000000000000000000002.fv",
            ] {
                let _ = fs::remove_file(self.0.join(name));
            }
            let _ = fs::remove_dir(&self.0);
        }
    }

    fn sealed(key: &[u8], nonce: [u8; 12], aad: &[u8], data: &[u8]) -> Vec<u8> {
        let mut buf = data.to_vec();
        cipher(key)
            .unwrap()
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(aad),
                &mut buf,
            )
            .unwrap();
        buf
    }

    fn fixture(video: &[u8]) -> (Fixture, Arc<Vault>) {
        let dir = std::env::temp_dir().join(format!(
            "flimmer-vault-test-{:032x}",
            rand::random::<u128>()
        ));
        fs::create_dir(&dir).unwrap();
        let tmp = Fixture(dir);
        let master: [u8; 32] = rand::random();
        let mut files = HashMap::new();
        for (j, (name, plain)) in [("library.json", b"[]".as_slice()), ("movie.mp4", video)]
            .into_iter()
            .enumerate()
        {
            let id = format!("{:032x}", j + 1);
            let key: [u8; 32] = rand::random();
            let size = plain.len() as u64;
            let mut encrypted = Vec::new();
            for (n, chunk) in plain.chunks(1 << 20).enumerate() {
                let mut aad = id.as_bytes().to_vec();
                aad.extend(size.to_be_bytes());
                aad.extend((n as u64).to_be_bytes());
                let mut nonce = [0; 12];
                nonce[4..].copy_from_slice(&(n as u64).to_be_bytes());
                encrypted.extend(sealed(&key, nonce, &aad, chunk));
            }
            fs::write(tmp.0.join(format!("{id}.fv")), encrypted).unwrap();
            files.insert(
                name,
                FileInfo {
                    id,
                    size,
                    key: STANDARD.encode(key),
                },
            );
        }
        let nonce: [u8; 12] = rand::random();
        let mut index = nonce.to_vec();
        let json = serde_json::to_vec(&serde_json::json!({"files": files})).unwrap();
        index.extend(sealed(&master, nonce, b"FlimmerVault1/index", &json));
        fs::write(tmp.0.join("index.fv"), index).unwrap();
        let vault = open(&tmp.0, master).unwrap();
        (tmp, vault)
    }

    fn get(range: Option<&str>) -> Request {
        let mut b = axum::http::Request::builder().uri("/api/local/movie.mp4");
        if let Some(value) = range {
            b = b.header(header::RANGE, value);
        }
        b.body(Body::empty()).unwrap()
    }

    #[tokio::test]
    async fn vault_ranges_cross_chunk_boundaries_and_head_skips_body() {
        let mut video = vec![5; 1 << 20];
        video.extend_from_slice(b"tail");
        let (_tmp, vault) = fixture(&video);
        assert_eq!(vault.read("library.json").unwrap(), b"[]");
        for (range, expected) in [
            ("bytes=1048574-1048577", &video[1048574..1048578]),
            ("bytes=1048576-", b"tail".as_slice()),
            ("bytes=-2", b"il".as_slice()),
            ("bytes=1048577-5000000", b"ail".as_slice()),
        ] {
            let r = serve(vault.clone(), get(Some(range))).await;
            assert_eq!(r.status(), StatusCode::PARTIAL_CONTENT);
            assert_eq!(r.headers()[header::CONTENT_TYPE], "video/mp4");
            assert_eq!(
                r.headers()[header::CONTENT_LENGTH],
                expected.len().to_string()
            );
            assert_eq!(
                to_bytes(r.into_body(), video.len()).await.unwrap().as_ref(),
                expected
            );
        }
        let mut head = get(None);
        *head.method_mut() = Method::HEAD;
        let r = serve(vault.clone(), head).await;
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(r.headers()[header::CONTENT_LENGTH], "1048580");
        assert!(to_bytes(r.into_body(), 0).await.unwrap().is_empty());
        let r = serve(vault.clone(), get(Some("bytes=1048580-"))).await;
        assert_eq!(r.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(r.headers()[header::CONTENT_RANGE], "bytes */1048580");
        let full = serve(vault, get(None)).await;
        assert_eq!(
            to_bytes(full.into_body(), video.len())
                .await
                .unwrap()
                .as_ref(),
            video
        );
    }

    #[tokio::test]
    async fn vault_rejects_modified_records_and_never_falls_back_to_plaintext() {
        let (tmp, vault) = fixture(&vec![0; CHUNK as usize + 10]);
        let movie = tmp.0.join(format!("{}.fv", vault.files["movie.mp4"].id));
        fs::write(tmp.0.join("movie.mp4"), b"untrusted").unwrap();
        let mut data = fs::read(&movie).unwrap();
        *data.last_mut().unwrap() ^= 1;
        fs::write(&movie, &data).unwrap();
        let r = serve(vault.clone(), get(None)).await;
        assert!(to_bytes(r.into_body(), data.len()).await.is_err());
        let r = serve(vault.clone(), get(Some("bytes=-1"))).await;
        assert_eq!(r.status(), StatusCode::INTERNAL_SERVER_ERROR);
        fs::write(&movie, &data[..10]).unwrap();
        assert!(vault.read("movie.mp4").is_err());
        assert_eq!(
            serve(vault.clone(), get(None)).await.status(),
            StatusCode::INTERNAL_SERVER_ERROR
        );
        let req = axum::http::Request::builder()
            .uri("/api/local/foo%2fmovie.mp4")
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            serve(vault.clone(), req).await.status(),
            StatusCode::NOT_FOUND
        );
        let mut index = fs::read(tmp.0.join("index.fv")).unwrap();
        index[12] ^= 1;
        fs::write(tmp.0.join("index.fv"), index).unwrap();
        assert!(open(&tmp.0, *vault.key).is_err());
    }
}

//! Direct resumable SHA-256 downloader for the pinned GGUF model file.
//!
//! Resumes `<dest>.part` via HTTP `Range: bytes=N-`, handles 206 vs 200
//! restart, enforces exact byte size, verifies SHA-256 on a blocking thread
//! before atomic rename, deletes `.part` on hash mismatch, and honors
//! `HF_ENDPOINT`.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

use crate::cache::{has_complete_model_cache, model_downloaded, model_path};
use crate::{
    hex_encode, EmbedError, MODEL_FILE, MODEL_REPO, MODEL_REVISION, MODEL_SHA256, MODEL_SIZE,
};

/// One file to fetch, pinned by size and SHA-256.
pub(crate) struct Download<'a> {
    pub url: &'a str,
    pub size: u64,
    pub sha256: &'a str,
}

/// The pinned model's download URL; `HF_ENDPOINT` points it at a mirror.
pub(crate) fn model_url() -> String {
    let endpoint = std::env::var("HF_ENDPOINT")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "https://huggingface.co".to_string());
    format!(
        "{}/{}/resolve/{}/{}",
        endpoint.trim_end_matches('/'),
        MODEL_REPO,
        MODEL_REVISION,
        MODEL_FILE
    )
}

/// The partial-download path `<dest>.part`.
fn part_path(dest: &Path) -> PathBuf {
    let mut raw = dest.as_os_str().to_os_string();
    raw.push(".part");
    PathBuf::from(raw)
}

/// Build a `reqwest` client whose TLS uses the ring rustls crypto provider.
fn http_client() -> Result<reqwest::Client, EmbedError> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    // No total timeout: a slow connection may take many minutes for a 334 MB file.
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .read_timeout(Duration::from_secs(60))
        .build()
        .map_err(|err| EmbedError::Io(err.to_string()))
}

/// Ensure the pinned model file is present in `models_dir`, downloading and
/// verifying it on demand. `progress` receives the bytes on disk during a
/// download.
pub async fn download_model(
    models_dir: &Path,
    progress: impl FnMut(u64),
) -> Result<PathBuf, EmbedError> {
    let path = model_path(models_dir);
    if model_downloaded(models_dir).await {
        return Ok(path);
    }
    let url = model_url();
    fetch(
        &Download {
            url: &url,
            size: MODEL_SIZE,
            sha256: MODEL_SHA256,
        },
        &path,
        progress,
    )
    .await?;
    Ok(path)
}

/// Synchronous wrapper around [`download_model`] for CLI / non-async callers.
/// Returns immediately without starting a Tokio runtime when the model file is
/// already complete on disk.
pub(crate) fn download_model_blocking(
    models_dir: &Path,
    progress: impl FnMut(u64),
) -> Result<PathBuf, EmbedError> {
    let path = model_path(models_dir);
    if has_complete_model_cache(models_dir) {
        return Ok(path);
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|err| EmbedError::Io(format!("failed to start download runtime: {err}")))?;
    runtime.block_on(download_model(models_dir, progress))
}

/// Fetch `download` into `dest`, calling `progress` with the bytes on disk.
/// The partial file `<dest>.part` stays between attempts so retries resume it.
/// A mismatched hash deletes it so the next attempt starts over.
pub(crate) async fn fetch(
    download: &Download<'_>,
    dest: &Path,
    mut progress: impl FnMut(u64),
) -> Result<(), EmbedError> {
    let part = part_path(dest);
    if let Some(dir) = dest.parent() {
        tokio::fs::create_dir_all(dir)
            .await
            .map_err(|err| EmbedError::Io(format!("creating {}: {err}", dir.display())))?;
    }
    // A partial file larger than the expected size is damaged: start over.
    let mut have = tokio::fs::metadata(&part)
        .await
        .ok()
        .map(|meta| meta.len())
        .filter(|&len| len <= download.size)
        .unwrap_or(0);
    progress(have);
    if have < download.size {
        let client = http_client()?;
        let mut request = client.get(download.url);
        if have > 0 {
            request = request.header(reqwest::header::RANGE, format!("bytes={have}-"));
        }
        let mut response = request
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|err| EmbedError::Io(err.to_string()))?;
        // A server that ignores Range sends the whole file (200 OK).
        let resumed = response.status() == reqwest::StatusCode::PARTIAL_CONTENT;
        if !resumed {
            have = 0;
            progress(0);
        }
        let mut file = tokio::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .append(resumed)
            .truncate(!resumed)
            .open(&part)
            .await
            .map_err(|err| EmbedError::Io(format!("opening {}: {err}", part.display())))?;
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|err| EmbedError::Io(err.to_string()))?
        {
            have += chunk.len() as u64;
            if have > download.size {
                return Err(EmbedError::Io(format!(
                    "download is larger than {} bytes",
                    download.size
                )));
            }
            file.write_all(&chunk)
                .await
                .map_err(|err| EmbedError::Io(format!("writing {}: {err}", part.display())))?;
            progress(have);
        }
        file.sync_all()
            .await
            .map_err(|err| EmbedError::Io(format!("writing {}: {err}", part.display())))?;
        if have != download.size {
            return Err(EmbedError::Io(format!(
                "download ended at {have} of {} bytes",
                download.size
            )));
        }
    }

    let hashed = part.clone();
    let actual = tokio::task::spawn_blocking(move || sha256_file(&hashed))
        .await
        .map_err(|err| EmbedError::Io(format!("hashing task panicked: {err}")))??;
    if actual != download.sha256 {
        let _ = tokio::fs::remove_file(&part).await;
        return Err(EmbedError::Io(format!(
            "sha256 mismatch: expected {}, got {actual}",
            download.sha256
        )));
    }
    tokio::fs::rename(&part, dest)
        .await
        .map_err(|err| EmbedError::Io(format!("renaming {}: {err}", part.display())))
}

fn sha256_file(path: &Path) -> Result<String, EmbedError> {
    let mut file = std::fs::File::open(path)
        .map_err(|err| EmbedError::Io(format!("opening {}: {err}", path.display())))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0; 1 << 20];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|err| EmbedError::Io(format!("reading {}: {err}", path.display())))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex_encode(&hasher.finalize()))
}

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

    const BODY: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";

    const BODY_SHA256: &str = "74e7e5bb9d22d6db26bf76946d40fff3ea9f0346b884fd0694920fccfad15e33";

    fn download(url: &str) -> Download<'_> {
        Download {
            url,
            size: BODY.len() as u64,
            sha256: BODY_SHA256,
        }
    }

    /// Answers one request with `BODY` and returns the request. With `ranges`,
    /// `Range: bytes=N-` gets a 206 with the tail; otherwise the answer is 200.
    async fn serve_once(ranges: bool) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/model.gguf", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buffer = vec![0; 4096];
            let read = stream.read(&mut buffer).await.unwrap();
            let request = String::from_utf8_lossy(&buffer[..read]).to_lowercase();
            let start = request
                .lines()
                .find_map(|line| line.strip_prefix("range: bytes="))
                .and_then(|range| range.trim_end_matches('-').parse::<usize>().ok())
                .filter(|_| ranges);
            let (status, body) = match start {
                Some(start) => ("206 Partial Content", &BODY[start..]),
                None => ("200 OK", BODY),
            };
            let head = format!(
                "HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                body.len()
            );
            stream.write_all(head.as_bytes()).await.unwrap();
            stream.write_all(body).await.unwrap();
            request
        });
        (url, task)
    }

    #[tokio::test]
    async fn fetches_and_verifies_the_whole_file() {
        let (url, server) = serve_once(true).await;
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("models/model.gguf");
        let mut reported = Vec::new();
        fetch(&download(&url), &dest, |bytes| reported.push(bytes))
            .await
            .unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), BODY);
        assert!(!part_path(&dest).exists());
        assert_eq!(reported.last(), Some(&(BODY.len() as u64)));
        assert!(!server.await.unwrap().contains("range:"));
    }

    #[tokio::test]
    async fn resumes_a_partial_file_with_a_range_request() {
        let (url, server) = serve_once(true).await;
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("model.gguf");
        std::fs::write(part_path(&dest), &BODY[..10]).unwrap();
        fetch(&download(&url), &dest, |_| {}).await.unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), BODY);
        assert!(server.await.unwrap().contains("\r\nrange: bytes=10-\r\n"));
    }

    #[tokio::test]
    async fn starts_over_when_the_server_ignores_the_range() {
        let (url, _server) = serve_once(false).await;
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("model.gguf");
        std::fs::write(part_path(&dest), b"garbage!!!").unwrap();
        fetch(&download(&url), &dest, |_| {}).await.unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), BODY);
    }

    #[tokio::test]
    async fn deletes_the_partial_file_on_a_hash_mismatch() {
        let (url, _server) = serve_once(true).await;
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("model.gguf");
        let wrong = Download {
            sha256: "00",
            ..download(&url)
        };
        let err = fetch(&wrong, &dest, |_| {}).await.unwrap_err().to_string();
        assert!(err.starts_with("sha256 mismatch"), "{err}");
        assert!(!dest.exists());
        assert!(!part_path(&dest).exists());
    }

    #[tokio::test]
    async fn skips_the_request_when_the_partial_file_is_complete() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("model.gguf");
        std::fs::write(part_path(&dest), BODY).unwrap();
        let unreachable = download("http://127.0.0.1:9/model.gguf");
        fetch(&unreachable, &dest, |_| {}).await.unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), BODY);
    }
}

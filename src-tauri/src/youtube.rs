//! High-performance YouTube Music search, 120×120 cover downscaling, and progressive
//! chunked HTTP Range streaming powered by `rustypipe` + `reqwest`.

use reqwest::header::RANGE;
use reqwest::Client;
use rustypipe::client::{ClientType, RustyPipe};
use rustypipe::model::{AudioCodec, AudioFormat, MusicItem, Thumbnail, TrackItem};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use symphonia::core::io::MediaSource;

const CHUNK_SIZE: u64 = 512 * 1024; // 512 KB fallback Range chunk size
const INITIAL_PREBUFFER: usize = 128 * 1024; // 128 KB (~moov + initial audio frames) before playback starts
const ANDROID_UA: &str = "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip";
const IOS_UA: &str = "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)";

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct YtTrack {
    pub id: String,
    pub video_id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration: f64,
    pub cover: Option<String>,
}

#[derive(Clone)]
struct CachedStream {
    url: String,
    user_agent: &'static str,
    size: Option<u64>,
    duration: f64,
    fetched_at: Instant,
}

pub struct YouTubeClient {
    rp: RustyPipe,
    http: Client,
    rt: tokio::runtime::Runtime,
    search_cache: Mutex<HashMap<String, Vec<YtTrack>>>,
    stream_cache: Mutex<HashMap<String, CachedStream>>,
    active_download: Mutex<Option<(String, Arc<SharedDownload>, f64)>>,
}

impl YouTubeClient {
    pub fn new(cache_dir: Option<PathBuf>) -> Self {
        let mut builder = RustyPipe::builder();
        if let Some(dir) = cache_dir {
            let _ = std::fs::create_dir_all(&dir);
            builder = builder.storage_dir(dir);
        }
        let rp = builder.build().unwrap_or_else(|_| RustyPipe::new());

        let http = Client::builder()
            .user_agent("com.google.ios.youtube/20.03.02 (iPhone16,2; U; CPU iOS 18_2_1 like Mac OS X;)")
            .pool_max_idle_per_host(4)
            .tcp_nodelay(true)
            .timeout(Duration::from_secs(20))
            .build()
            .unwrap_or_else(|_| Client::new());

        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("aura-yt-io")
            .enable_all()
            .build()
            .expect("failed to build YouTube tokio runtime");

        Self {
            rp,
            http,
            rt,
            search_cache: Mutex::new(HashMap::new()),
            stream_cache: Mutex::new(HashMap::new()),
            active_download: Mutex::new(None),
        }
    }

    pub fn http(&self) -> &Client {
        &self.http
    }

    /// Searches YouTube Music tracks using `rustypipe` and selects ~120x120 album art thumbnails.
    pub async fn search(&self, query: &str) -> Result<Vec<YtTrack>, String> {
        let q = query.trim();
        if q.is_empty() {
            return Ok(Vec::new());
        }
        let key = q.to_lowercase();
        if let Some(cached) = self.search_cache.lock().unwrap().get(&key).cloned() {
            return Ok(cached);
        }

        let mut items: Vec<TrackItem> = match self.rp.query().music_search_tracks(q).await {
            Ok(res) => res.items.items,
            Err(_) => Vec::new(),
        };

        if items.is_empty() {
            if let Ok(res) = self.rp.query().music_search_main(q).await {
                for item in res.items.items {
                    if let MusicItem::Track(t) = item {
                        items.push(t);
                    }
                }
            }
        }

        let mut tracks = Vec::with_capacity(items.len().min(30));
        for item in items.into_iter().take(30) {
            if item.id.is_empty() {
                continue;
            }
            let artist = if item.artists.is_empty() {
                "YouTube Music".to_string()
            } else {
                item.artists
                    .iter()
                    .map(|a| a.name.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            };
            let album = item
                .album
                .as_ref()
                .map(|a| a.name.clone())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| item.name.clone());
            let cover = pick_hd_thumbnail(&item.cover, &item.id);
            let duration = item.duration.unwrap_or(0) as f64;

            tracks.push(YtTrack {
                id: format!("yt-{}", item.id),
                video_id: item.id,
                title: item.name,
                artist,
                album,
                duration,
                cover,
            });
        }

        if !tracks.is_empty() {
            let mut guard = self.search_cache.lock().unwrap();
            if guard.len() >= 48 {
                guard.clear();
            }
            guard.insert(key, tracks.clone());
        }

        Ok(tracks)
    }

    async fn resolve_stream(&self, video_id: &str) -> Result<CachedStream, String> {
        if let Some(cached) = self.stream_cache.lock().unwrap().get(video_id).cloned() {
            if cached.fetched_at.elapsed() < Duration::from_secs(1800) {
                return Ok(cached);
            }
        }

        // Primary: Innertube ANDROID progressive MP4 (`formats` / itag 18) which is exempt from
        // YouTube's 1 MB SABR (`bui`) adaptive-stream cutoff and plays the full track uninterrupted.
        if let Ok(resolved) = self.resolve_android_progressive(video_id).await {
            self.cache_stream(video_id, resolved.clone());
            return Ok(resolved);
        }

        // Fallback: RustyPipe iOS player client
        if let Ok(player) = self
            .rp
            .query()
            .player_from_client(video_id, ClientType::Ios)
            .await
        {
            let duration = player.details.duration as f64;
            let mut m4a_streams: Vec<_> = player
                .audio_streams
                .iter()
                .filter(|s| {
                    s.drm_track_type.is_none()
                        && (s.format == AudioFormat::M4a || s.codec == AudioCodec::Mp4a)
                })
                .collect();
            m4a_streams.sort_by_key(|s| (s.bitrate as i64 - 130_000).abs());

            if let Some(best) = m4a_streams.first() {
                let dur = best
                    .duration_ms
                    .map(|ms| ms as f64 / 1000.0)
                    .unwrap_or(duration);
                let resolved = CachedStream {
                    url: best.url.clone(),
                    user_agent: IOS_UA,
                    size: (best.size > 0).then_some(best.size),
                    duration: dur,
                    fetched_at: Instant::now(),
                };
                self.cache_stream(video_id, resolved.clone());
                return Ok(resolved);
            }
        }

        Err("Could not resolve playable audio stream from YouTube".into())
    }

    fn cache_stream(&self, video_id: &str, resolved: CachedStream) {
        let mut guard = self.stream_cache.lock().unwrap();
        if guard.len() >= 64 {
            guard.clear();
        }
        guard.insert(video_id.to_string(), resolved);
    }

    async fn resolve_android_progressive(&self, video_id: &str) -> Result<CachedStream, String> {
        let body = serde_json::json!({
            "context": {
                "client": {
                    "clientName": "ANDROID",
                    "clientVersion": "20.10.38",
                    "osName": "Android",
                    "osVersion": "14",
                    "androidSdkVersion": 34,
                    "hl": "en",
                    "gl": "US"
                }
            },
            "videoId": video_id,
            "contentCheckOk": true,
            "racyCheckOk": true
        });

        let resp = self
            .http
            .post("https://www.youtube.com/youtubei/v1/player?prettyPrint=false")
            .header("User-Agent", ANDROID_UA)
            .header("X-YouTube-Client-Name", "3")
            .header("Content-Type", "application/json")
            .body(body.to_string())
            .send()
            .await
            .map_err(|e| e.to_string())?;

        let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;

        let duration = json
            .pointer("/videoDetails/lengthSeconds")
            .and_then(|v| v.as_str())
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(0.0);

        // 1. Prefer progressive `/streamingData/formats` (itag 18 `video/mp4` with AAC-LC audio),
        //    which streams the entire track without SABR 1 MB / 60s cutoff.
        if let Some(formats) = json
            .pointer("/streamingData/formats")
            .and_then(|v| v.as_array())
        {
            for fmt in formats {
                let mime = fmt.get("mimeType").and_then(|v| v.as_str()).unwrap_or("");
                if mime.starts_with("video/mp4") || mime.starts_with("audio/mp4") {
                    if let Some(url) = fmt.get("url").and_then(|v| v.as_str()) {
                        let size = fmt
                            .get("contentLength")
                            .and_then(|v| v.as_str())
                            .and_then(|s| s.parse::<u64>().ok());
                        let dur = fmt
                            .get("approxDurationMs")
                            .and_then(|v| v.as_str())
                            .and_then(|s| s.parse::<f64>().ok())
                            .map(|ms| ms / 1000.0)
                            .unwrap_or(duration);
                        return Ok(CachedStream {
                            url: url.to_string(),
                            user_agent: ANDROID_UA,
                            size,
                            duration: dur,
                            fetched_at: Instant::now(),
                        });
                    }
                }
            }
        }

        // 2. Fallback to `adaptiveFormats` itag 140 (`audio/mp4`)
        if let Some(formats) = json
            .pointer("/streamingData/adaptiveFormats")
            .and_then(|v| v.as_array())
        {
            for fmt in formats {
                let itag = fmt.get("itag").and_then(|v| v.as_u64()).unwrap_or(0);
                let mime = fmt.get("mimeType").and_then(|v| v.as_str()).unwrap_or("");
                if itag == 140 || mime.starts_with("audio/mp4") {
                    if let Some(url) = fmt.get("url").and_then(|v| v.as_str()) {
                        let size = fmt
                            .get("contentLength")
                            .and_then(|v| v.as_str())
                            .and_then(|s| s.parse::<u64>().ok());
                        let dur = fmt
                            .get("approxDurationMs")
                            .and_then(|v| v.as_str())
                            .and_then(|s| s.parse::<f64>().ok())
                            .map(|ms| ms / 1000.0)
                            .unwrap_or(duration);
                        return Ok(CachedStream {
                            url: url.to_string(),
                            user_agent: ANDROID_UA,
                            size,
                            duration: dur,
                            fetched_at: Instant::now(),
                        });
                    }
                }
            }
        }

        Err("No playable stream in ANDROID player response".into())
    }

    /// Cancels any previous active YouTube stream download, resolves the audio stream URL
    /// via `rustypipe`, starts a progressive chunked `reqwest` download, and returns a
    /// `MediaSource` ready for `symphonia` as soon as the initial header is buffered.
    pub fn open_media_source(
        &self,
        video_id: &str,
    ) -> Result<(Box<dyn MediaSource>, f64), String> {
        // Reuse the active buffer if the same video is reopened (e.g. for backward seek or replay)
        {
            let guard = self.active_download.lock().unwrap();
            if let Some((ref active_id, ref shared, dur)) = *guard {
                if active_id == video_id
                    && !shared.cancel.load(Ordering::Relaxed)
                    && !shared.data.lock().unwrap().is_empty()
                {
                    return Ok((
                        Box::new(ProgressiveMediaSource {
                            shared: shared.clone(),
                            pos: 0,
                            seekable: AtomicBool::new(false),
                        }),
                        dur,
                    ));
                }
            }
        }

        // Cancel any previous in-flight download for a different track immediately
        if let Some((_, prev_shared, _)) = self.active_download.lock().unwrap().take() {
            prev_shared.cancel.store(true, Ordering::Relaxed);
            prev_shared.cvar.notify_all();
        }

        let resolved = self.rt.block_on(self.resolve_stream(video_id))?;
        let cancel = Arc::new(AtomicBool::new(false));

        let cap = resolved
            .size
            .map(|s| (s as usize).min(24 * 1024 * 1024))
            .unwrap_or(6 * 1024 * 1024);

        let shared = Arc::new(SharedDownload {
            data: Mutex::new(Vec::with_capacity(cap)),
            cvar: Condvar::new(),
            total_size: AtomicU64::new(resolved.size.unwrap_or(0)),
            done: AtomicBool::new(false),
            error: Mutex::new(None),
            cancel,
        });

        *self.active_download.lock().unwrap() =
            Some((video_id.to_string(), shared.clone(), resolved.duration));

        let http = self.http.clone();
        let url = resolved.url.clone();
        let ua = resolved.user_agent;
        let total_size = resolved.size;
        let shared_bg = shared.clone();

        self.rt.spawn(async move {
            download_progressive(http, url, ua, total_size, shared_bg).await;
        });

        // Wait until the initial MP4/M4A header (`ftyp` + `moov` + initial audio packets) arrives
        {
            let mut buf = shared.data.lock().unwrap();
            let deadline = Instant::now() + Duration::from_secs(10);
            while buf.len() < INITIAL_PREBUFFER && !shared.done.load(Ordering::Acquire) {
                let now = Instant::now();
                if now >= deadline {
                    break;
                }
                let (g, _) = shared.cvar.wait_timeout(buf, deadline - now).unwrap();
                buf = g;
            }
            if buf.is_empty() {
                if let Some(err) = shared.error.lock().unwrap().clone() {
                    return Err(err);
                }
                return Err("YouTube stream returned no audio data".into());
            }
        }

        Ok((
            Box::new(ProgressiveMediaSource {
                shared,
                pos: 0,
                seekable: AtomicBool::new(false),
            }),
            resolved.duration,
        ))
    }
}

/// Selects high-definition (544×544) square album art from YouTube Music / Googleusercontent.
fn pick_hd_thumbnail(thumbs: &[Thumbnail], video_id: &str) -> Option<String> {
    let best = thumbs
        .iter()
        .max_by_key(|t| (t.width as u64) * (t.height as u64));

    if let Some(t) = best {
        let url = &t.url;
        // Rewrite lh3.googleusercontent.com / yt3.ggpht.com sizing suffix (`=w...-h...`) to 544x544 HD
        if (url.contains("googleusercontent.com") || url.contains("ggpht.com")) && url.contains("=w")
        {
            if let Some(idx) = url.rfind("=w") {
                return Some(format!("{}=w544-h544-l95-rj", &url[..idx]));
            }
        }
        return Some(url.clone());
    }

    if !video_id.is_empty() {
        Some(format!("https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"))
    } else {
        None
    }
}

async fn download_progressive(
    http: Client,
    url: String,
    user_agent: &'static str,
    total_size: Option<u64>,
    shared: Arc<SharedDownload>,
) {
    let mut expected_total = total_size;

    // 1. Primary path: stream the entire progressive MP4 body in a single continuous HTTP GET
    if let Ok(mut resp) = http.get(&url).header("User-Agent", user_agent).send().await {
        if resp.status().is_success() {
            if let Some(clen) = resp.content_length() {
                if clen > 0 {
                    expected_total = Some(clen);
                    shared.total_size.store(clen, Ordering::Release);
                }
            }
            while let Ok(Some(chunk)) = resp.chunk().await {
                if shared.cancel.load(Ordering::Relaxed) || chunk.is_empty() {
                    break;
                }
                {
                    let mut buf = shared.data.lock().unwrap();
                    buf.extend_from_slice(&chunk);
                }
                shared.cvar.notify_all();
            }
        }
    }

    // 2. Fallback / resume path: if continuous GET was interrupted or rejected, fetch remaining Range chunks
    let mut start = shared.data.lock().unwrap().len() as u64;
    let mut retries = 0u8;

    while !shared.cancel.load(Ordering::Relaxed) {
        if let Some(total) = expected_total {
            if start >= total {
                break;
            }
        } else if start > 0 {
            break;
        }

        let end = match expected_total {
            Some(total) => (start + CHUNK_SIZE - 1).min(total.saturating_sub(1)),
            None => start + CHUNK_SIZE - 1,
        };
        let range_hdr = format!("bytes={start}-{end}");

        let resp = match http
            .get(&url)
            .header("User-Agent", user_agent)
            .header(RANGE, range_hdr)
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                retries += 1;
                if retries > 3 {
                    *shared.error.lock().unwrap() = Some(e.to_string());
                    break;
                }
                tokio::time::sleep(Duration::from_millis(200 * retries as u64)).await;
                continue;
            }
        };

        if !resp.status().is_success() {
            *shared.error.lock().unwrap() = Some(format!("HTTP {}", resp.status()));
            break;
        }
        retries = 0;

        if expected_total.is_none() {
            if let Some(cr) = resp
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
            {
                if let Some((_, tot_str)) = cr.rsplit_once('/') {
                    if let Ok(tot) = tot_str.parse::<u64>() {
                        expected_total = Some(tot);
                        shared.total_size.store(tot, Ordering::Release);
                    }
                }
            }
        }

        let mut received_in_chunk = 0u64;
        let mut resp = resp;
        while let Ok(Some(bytes)) = resp.chunk().await {
            if shared.cancel.load(Ordering::Relaxed) || bytes.is_empty() {
                break;
            }
            received_in_chunk += bytes.len() as u64;
            {
                let mut buf = shared.data.lock().unwrap();
                buf.extend_from_slice(&bytes);
            }
            shared.cvar.notify_all();
        }

        if received_in_chunk == 0 {
            break;
        }
        start += received_in_chunk;
    }

    shared.done.store(true, Ordering::Release);
    shared.cvar.notify_all();
}

struct SharedDownload {
    data: Mutex<Vec<u8>>,
    cvar: Condvar,
    total_size: AtomicU64,
    done: AtomicBool,
    error: Mutex<Option<String>>,
    cancel: Arc<AtomicBool>,
}

struct ProgressiveMediaSource {
    shared: Arc<SharedDownload>,
    pos: usize,
    seekable: AtomicBool,
}

impl Read for ProgressiveMediaSource {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        let mut buf = self.shared.data.lock().unwrap();
        let deadline = Instant::now() + Duration::from_secs(12);
        while self.pos >= buf.len() {
            if self.shared.done.load(Ordering::Acquire)
                || self.shared.cancel.load(Ordering::Relaxed)
            {
                return Ok(0);
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "YouTube stream read timed out",
                ));
            }
            let (g, _) = self.shared.cvar.wait_timeout(buf, deadline - now).unwrap();
            buf = g;
        }

        let avail = buf.len() - self.pos;
        let n = avail.min(out.len());
        out[..n].copy_from_slice(&buf[self.pos..self.pos + n]);
        self.pos += n;
        if self.pos >= 4096 {
            self.seekable.store(true, Ordering::Relaxed);
        }
        Ok(n)
    }
}

impl Seek for ProgressiveMediaSource {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        let target: i64 = match pos {
            SeekFrom::Start(p) => p as i64,
            SeekFrom::Current(off) => self.pos as i64 + off,
            SeekFrom::End(off) => {
                let tot = self.shared.total_size.load(Ordering::Acquire);
                let end = if tot > 0 {
                    tot
                } else {
                    self.shared.data.lock().unwrap().len() as u64
                };
                end as i64 + off
            }
        };
        if target < 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "Negative seek position",
            ));
        }
        self.pos = target as usize;
        Ok(self.pos as u64)
    }
}

impl MediaSource for ProgressiveMediaSource {
    fn is_seekable(&self) -> bool {
        self.seekable.load(Ordering::Relaxed)
    }

    fn byte_len(&self) -> Option<u64> {
        let tot = self.shared.total_size.load(Ordering::Acquire);
        (tot > 0).then_some(tot)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_yt_search_and_stream() {
        let yt = YouTubeClient::new(None);
        for query in ["Never Gonna Give You Up", "Daft Punk Veridis Quo"] {
            let tracks = yt.rt.block_on(yt.search(query)).expect("search failed");
            let first = tracks.first().expect("no tracks found");
            println!("Testing track: {} - {} ({}, {:.1}s)", first.artist, first.title, first.video_id, first.duration);
            let (media, dur) = yt.open_media_source(&first.video_id).expect("open_media_source failed");
            let probed_dur = crate::audio::test_probe(media).expect("symphonia full-track decode failed");
            println!("Probed dur: {probed_dur:.2}s (metadata dur: {dur:.2}s)");
            assert!((probed_dur - first.duration).abs() < 5.0 || probed_dur > 180.0);
        }
    }
}

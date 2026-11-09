mod audio;
mod lyrics;
mod memory;
mod youtube;

use audio::{AudioCmd, AudioEngine};
use lofty::picture::MimeType;
use lofty::prelude::*;
use lyrics::{LyricsCache, LyricsData};
use serde::Serialize;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::Path;
use std::sync::Arc;
use tauri::{Manager, WindowEvent};
use walkdir::WalkDir;
use youtube::{YouTubeClient, YtTrack};

const AUDIO_EXTS: &[&str] = &["mp3", "flac", "m4a", "aac", "ogg", "opus", "wav", "webm"];
const FOLDER_COVERS: &[&str] = &["cover.jpg", "cover.png", "folder.jpg", "folder.png", "front.jpg", "album.jpg"];

const BROWSER_ARGS: &str = concat!(
    "--disable-features=AudioServiceOutOfProcess,IsolateOrigins,site-per-process,Translate,TranslateUI,BackForwardCache,MediaRouter,OptimizationHints,AutofillServerCommunication ",
    "--disable-background-networking ",
    "--disable-component-update ",
    "--disable-domain-reliability ",
    "--disable-sync ",
    "--disable-extensions ",
    "--disable-default-apps ",
    "--disable-breakpad ",
    "--disable-spell-checking ",
    "--renderer-process-limit=1 ",
    "--js-flags=--max-old-space-size=64"
);

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Track {
    id: String,
    path: String,
    title: String,
    artist: String,
    album: String,
    duration: f64,
    cover: Option<String>,
    track_no: u32,
    added: u64,
}

fn hash_of<T: Hash + ?Sized>(v: &T) -> String {
    let mut h = DefaultHasher::new();
    v.hash(&mut h);
    format!("{:016x}", h.finish())
}

fn clean(v: Option<std::borrow::Cow<'_, str>>) -> Option<String> {
    v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn folder_cover(path: &Path) -> Option<String> {
    let dir = path.parent()?;
    FOLDER_COVERS
        .iter()
        .map(|n| dir.join(n))
        .find(|p| p.exists())
        .map(|p| p.to_string_lossy().into_owned())
}

fn read_track(path: &Path, cover_dir: &Path) -> Track {
    let added = std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let mut track = Track {
        id: hash_of(path),
        path: path.to_string_lossy().into_owned(),
        title: path
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default(),
        artist: "Unknown artist".into(),
        album: "Unknown album".into(),
        duration: 0.0,
        cover: None,
        track_no: 0,
        added,
    };

    if let Ok(tagged) = lofty::read_from_path(path) {
        track.duration = tagged.properties().duration().as_secs_f64();
        if let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) {
            if let Some(v) = clean(tag.title()) {
                track.title = v;
            }
            if let Some(v) = clean(tag.artist()) {
                track.artist = v;
            }
            if let Some(v) = clean(tag.album()) {
                track.album = v;
            }
            track.track_no = tag.track().unwrap_or(0);

            if let Some(pic) = tag.pictures().first() {
                let ext = match pic.mime_type() {
                    Some(MimeType::Png) => "png",
                    Some(MimeType::Gif) => "gif",
                    Some(MimeType::Bmp) => "bmp",
                    _ => "jpg",
                };
                let key = hash_of(&(track.artist.as_str(), track.album.as_str(), pic.data().len()));
                let file = cover_dir.join(format!("{key}.{ext}"));
                if file.exists() || std::fs::write(&file, pic.data()).is_ok() {
                    track.cover = Some(file.to_string_lossy().into_owned());
                }
            }
        }
    }

    if track.cover.is_none() {
        track.cover = folder_cover(path);
    }
    track
}

/// Recursively scans the given folders and returns every playable track with its metadata.
/// Embedded cover art is extracted once per album into the app cache directory.
#[tauri::command]
async fn scan_library(app: tauri::AppHandle, dirs: Vec<String>) -> Result<Vec<Track>, String> {
    let cover_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("covers");
    std::fs::create_dir_all(&cover_dir).map_err(|e| e.to_string())?;

    let res = tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for dir in dirs {
            for entry in WalkDir::new(&dir).follow_links(true).into_iter().filter_map(Result::ok) {
                if !entry.file_type().is_file() {
                    continue;
                }
                let is_audio = entry
                    .path()
                    .extension()
                    .and_then(|x| x.to_str())
                    .map(|x| AUDIO_EXTS.contains(&x.to_ascii_lowercase().as_str()))
                    .unwrap_or(false);
                if is_audio && seen.insert(entry.path().to_path_buf()) {
                    out.push(read_track(entry.path(), &cover_dir));
                }
            }
        }
        out
    })
    .await
    .map_err(|e| e.to_string());

    memory::trim_working_set();
    res
}

#[tauri::command]
fn audio_load(engine: tauri::State<'_, AudioEngine>, src: String, autoplay: bool, start_at: Option<f64>) {
    engine.send(AudioCmd::Load {
        src,
        autoplay,
        start_at: start_at.unwrap_or(0.0),
    });
}

#[tauri::command]
fn audio_play(engine: tauri::State<'_, AudioEngine>) {
    engine.send(AudioCmd::Play);
}

#[tauri::command]
fn audio_pause(engine: tauri::State<'_, AudioEngine>) {
    engine.send(AudioCmd::Pause);
}

#[tauri::command]
fn audio_seek(engine: tauri::State<'_, AudioEngine>, position: f64) {
    engine.send(AudioCmd::Seek(position));
}

#[tauri::command]
fn audio_volume(engine: tauri::State<'_, AudioEngine>, volume: f32) {
    engine.send(AudioCmd::Volume(volume));
}

#[tauri::command]
async fn yt_search(yt: tauri::State<'_, Arc<YouTubeClient>>, query: String) -> Result<Vec<YtTrack>, String> {
    let res = yt.search(&query).await;
    memory::schedule_trim(600);
    res
}

#[tauri::command]
async fn get_lyrics(
    yt: tauri::State<'_, Arc<YouTubeClient>>,
    cache: tauri::State<'_, Arc<LyricsCache>>,
    title: String,
    artist: String,
    duration: f64,
    video_id: Option<String>,
    file_path: Option<String>,
) -> Result<LyricsData, String> {
    lyrics::resolve_lyrics(
        yt.http(),
        &cache,
        &title,
        &artist,
        duration,
        video_id.as_deref(),
        file_path.as_deref(),
    )
    .await
}

#[tauri::command]
fn trim_memory() {
    memory::schedule_trim(150);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    unsafe {
        std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", BROWSER_ARGS);
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let yt_cache_dir = app
                .path()
                .app_cache_dir()
                .ok()
                .map(|d| d.join("rustypipe"));
            let yt = Arc::new(YouTubeClient::new(yt_cache_dir));
            let lyrics_cache = Arc::new(LyricsCache::new());
            let engine = AudioEngine::spawn(app.handle().clone(), yt.clone());
            app.manage(yt);
            app.manage(lyrics_cache);
            app.manage(engine);

            std::thread::spawn(|| {
                std::thread::sleep(std::time::Duration::from_secs(4));
                memory::trim_working_set();
            });
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::Focused(false) => memory::schedule_trim(150),
            WindowEvent::Resized(_) => {
                if window.is_minimized().unwrap_or(false) {
                    memory::schedule_trim(100);
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            scan_library,
            yt_search,
            get_lyrics,
            audio_load,
            audio_play,
            audio_pause,
            audio_seek,
            audio_volume,
            trim_memory
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

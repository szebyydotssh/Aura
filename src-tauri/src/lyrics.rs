//! Synchronized lyrics resolver & LRC/word-timing parser.
//! Fetches synced lyrics from LRCLIB, local `.lrc` files / audio tags, and YouTube timed captions.

use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LyricWord {
    pub start: f64,
    pub end: f64,
    pub text: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LyricLine {
    pub time: f64,
    pub end: f64,
    pub text: String,
    pub words: Vec<LyricWord>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LyricsData {
    pub synced: bool,
    pub source: String,
    pub lines: Vec<LyricLine>,
}

pub struct LyricsCache {
    entries: Mutex<HashMap<String, LyricsData>>,
}

impl LyricsCache {
    pub fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
        }
    }

    pub fn get(&self, key: &str) -> Option<LyricsData> {
        self.entries.lock().unwrap().get(key).cloned()
    }

    pub fn insert(&self, key: String, val: LyricsData) {
        let mut guard = self.entries.lock().unwrap();
        if guard.len() >= 64 {
            guard.clear();
        }
        guard.insert(key, val);
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LrcLibItem {
    track_name: Option<String>,
    artist_name: Option<String>,
    duration: Option<f64>,
    instrumental: Option<bool>,
    plain_lyrics: Option<String>,
    synced_lyrics: Option<String>,
}

/// Cleans common YouTube / streaming suffixes from a title or artist string.
fn clean_query_part(s: &str) -> String {
    let mut out = s.to_string();
    // Remove bracketed/parenthesized noise like (Official Video), [Official Audio], (Lyrics), etc.
    let noise_keywords = [
        "official video",
        "official music video",
        "official audio",
        "official lyric",
        "lyric video",
        "lyrics",
        "visualizer",
        "audio",
        "music video",
        "hd",
        "4k",
        "hq",
        "prod.",
        "prod by",
    ];

    for (open, close) in [('(', ')'), ('[', ']'), ('【', '】')] {
        while let Some(start) = out.find(open) {
            if let Some(rel_end) = out[start..].find(close) {
                let end = start + rel_end;
                let inside = out[start + open.len_utf8()..end].to_lowercase();
                if noise_keywords.iter().any(|k| inside.contains(k)) {
                    out.replace_range(start..=end, "");
                    continue;
                }
            }
            break;
        }
    }

    if let Some(idx) = out.to_lowercase().find(" - topic") {
        out.truncate(idx);
    }

    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Resolves synced or plain lyrics for a track from local files, LRCLIB, or YouTube captions.
pub async fn resolve_lyrics(
    http: &Client,
    cache: &LyricsCache,
    title: &str,
    artist: &str,
    duration: f64,
    video_id: Option<&str>,
    file_path: Option<&str>,
) -> Result<LyricsData, String> {
    let cache_key = format!(
        "{}|{}|{}",
        video_id.unwrap_or(""),
        title.trim().to_lowercase(),
        artist.trim().to_lowercase()
    );
    if let Some(cached) = cache.get(&cache_key) {
        return Ok(cached);
    }

    // 1. Check local .lrc file if this is a local track
    if let Some(path_str) = file_path {
        let p = Path::new(path_str);
        let lrc_path = p.with_extension("lrc");
        if lrc_path.exists() {
            if let Ok(raw) = std::fs::read_to_string(&lrc_path) {
                if let Some(parsed) = parse_lrc(&raw, duration) {
                    let data = LyricsData {
                        synced: true,
                        source: "Local LRC".into(),
                        lines: parsed,
                    };
                    cache.insert(cache_key, data.clone());
                    return Ok(data);
                }
            }
        }
    }

    let clean_title = clean_query_part(title);
    let clean_artist = clean_query_part(artist);

    // If title contains "Artist - Song", split it as a fallback candidate
    let (split_artist, split_title) = if let Some((a, t)) = clean_title.split_once(" - ") {
        (Some(a.trim().to_string()), Some(t.trim().to_string()))
    } else if let Some((a, t)) = clean_title.split_once(" — ") {
        (Some(a.trim().to_string()), Some(t.trim().to_string()))
    } else {
        (None, None)
    };

    // 2. Query LRCLIB
    let mut queries: Vec<Vec<(&str, String)>> = Vec::new();
    if !clean_title.is_empty() && !clean_artist.is_empty() && clean_artist.to_lowercase() != "unknown artist" {
        queries.push(vec![
            ("track_name", clean_title.clone()),
            ("artist_name", clean_artist.clone()),
        ]);
    }
    if let (Some(sa), Some(st)) = (&split_artist, &split_title) {
        queries.push(vec![
            ("track_name", st.clone()),
            ("artist_name", sa.clone()),
        ]);
    }
    if !clean_title.is_empty() {
        let q = if clean_artist.is_empty() || clean_artist.to_lowercase() == "unknown artist" {
            clean_title.clone()
        } else {
            format!("{clean_artist} {clean_title}")
        };
        queries.push(vec![("q", q)]);
        if split_title.is_some() || clean_title != title {
            queries.push(vec![("q", clean_title.clone())]);
        }
    }

    let mut best_plain: Option<String> = None;

    for params in queries {
        let resp = http
            .get("https://lrclib.net/api/search")
            .header("User-Agent", "AuraMusicPlayer/0.1.0 (https://github.com/aura)")
            .query(&params)
            .send()
            .await;

        let Ok(resp) = resp else { continue };
        if !resp.status().is_success() {
            continue;
        }
        let Ok(items) = resp.json::<Vec<LrcLibItem>>().await else {
            continue;
        };
        if items.is_empty() {
            continue;
        }

        // Score items: strongly prefer synced_lyrics and closest duration
        let mut best_synced: Option<(i64, String)> = None;
        for item in items {
            if item.instrumental == Some(true) {
                continue;
            }
            let dur_diff = match (item.duration, duration > 1.0) {
                (Some(d), true) => (d - duration).abs(),
                _ => 5.0,
            };
            // Skip wildly mismatched durations (e.g., > 45s difference) unless duration is unknown
            if duration > 10.0 && dur_diff > 45.0 {
                continue;
            }
            let mut score = 1000 - (dur_diff * 10.0) as i64;
            if let Some(ref ar) = item.artist_name {
                let ar_low = ar.to_lowercase();
                if !clean_artist.is_empty() && ar_low.contains(&clean_artist.to_lowercase()) {
                    score += 200;
                }
            }
            if let Some(ref tr) = item.track_name {
                let tr_low = tr.to_lowercase();
                if tr_low == clean_title.to_lowercase() {
                    score += 300;
                }
            }

            if let Some(synced) = item.synced_lyrics.filter(|s| !s.trim().is_empty()) {
                if best_synced.as_ref().map_or(true, |(b_score, _)| score > *b_score) {
                    best_synced = Some((score, synced));
                }
            } else if best_plain.is_none() {
                if let Some(plain) = item.plain_lyrics.filter(|s| !s.trim().is_empty()) {
                    best_plain = Some(plain);
                }
            }
        }

        if let Some((_, synced_lrc)) = best_synced {
            if let Some(lines) = parse_lrc(&synced_lrc, duration) {
                let data = LyricsData {
                    synced: true,
                    source: "LRCLIB".into(),
                    lines,
                };
                cache.insert(cache_key, data.clone());
                return Ok(data);
            }
        }
    }

    // 3. Fallback: YouTube timed captions (if video_id is available)
    if let Some(vid) = video_id.filter(|v| !v.is_empty()) {
        if let Some(lines) = fetch_yt_captions(http, vid, duration).await {
            let data = LyricsData {
                synced: true,
                source: "YouTube".into(),
                lines,
            };
            cache.insert(cache_key, data.clone());
            return Ok(data);
        }
    }

    // 4. Fallback: plain lyrics from LRCLIB if available
    if let Some(plain) = best_plain {
        let lines = parse_plain_lyrics(&plain, duration);
        if !lines.is_empty() {
            let data = LyricsData {
                synced: false,
                source: "LRCLIB".into(),
                lines,
            };
            cache.insert(cache_key, data.clone());
            return Ok(data);
        }
    }

    Err("No lyrics found".into())
}

/// Fetches timed captions from YouTube's Innertube player API if present.
async fn fetch_yt_captions(http: &Client, video_id: &str, duration: f64) -> Option<Vec<LyricLine>> {
    let body = serde_json::json!({
        "context": {
            "client": {
                "clientName": "ANDROID",
                "clientVersion": "20.10.38",
                "androidSdkVersion": 34,
                "hl": "en",
                "gl": "US"
            }
        },
        "videoId": video_id
    });

    let resp = http
        .post("https://www.youtube.com/youtubei/v1/player?prettyPrint=false")
        .header("User-Agent", "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip")
        .json(&body)
        .send()
        .await
        .ok()?;

    let json: serde_json::Value = resp.json().await.ok()?;
    let tracks = json
        .pointer("/captions/playerCaptionsTracklistRenderer/captionTracks")?
        .as_array()?;

    // Prefer non-auto-generated track if available
    let chosen = tracks
        .iter()
        .find(|t| t.get("kind").and_then(|k| k.as_str()) != Some("asr"))
        .or_else(|| tracks.first())?;

    let base_url = chosen.get("baseUrl")?.as_str()?;
    let url = format!("{base_url}&fmt=json3");
    let cap_json: serde_json::Value = http.get(&url).send().await.ok()?.json().await.ok()?;
    let events = cap_json.get("events")?.as_array()?;

    let mut raw_lines: Vec<(f64, f64, String)> = Vec::new();
    for ev in events {
        let Some(start_ms) = ev.get("tStartMs").and_then(|v| v.as_f64()) else {
            continue;
        };
        let dur_ms = ev.get("dDurationMs").and_then(|v| v.as_f64()).unwrap_or(3000.0);
        let Some(segs) = ev.get("segs").and_then(|v| v.as_array()) else {
            continue;
        };
        let mut text = String::new();
        for s in segs {
            if let Some(u) = s.get("utf8").and_then(|v| v.as_str()) {
                text.push_str(u);
            }
        }
        let cleaned = text.replace('\n', " ").split_whitespace().collect::<Vec<_>>().join(" ");
        if cleaned.is_empty() || cleaned == "♪" || cleaned.starts_with('[') && cleaned.ends_with(']') {
            continue;
        }
        let start = start_ms / 1000.0;
        let end = (start_ms + dur_ms) / 1000.0;
        raw_lines.push((start, end, cleaned));
    }

    if raw_lines.len() < 3 {
        return None;
    }

    Some(build_lines_from_timed(raw_lines, duration))
}

/// Parses an LRC string (`[mm:ss.xx] text`) into `Vec<LyricLine>` with computed word timings.
pub fn parse_lrc(lrc: &str, total_duration: f64) -> Option<Vec<LyricLine>> {
    let mut timed: Vec<(f64, String)> = Vec::new();
    let mut offset_sec = 0.0f64;

    for raw_line in lrc.lines() {
        let mut s = raw_line.trim();
        if s.is_empty() {
            continue;
        }
        if let Some(rest) = s.strip_prefix("[offset:") {
            if let Some(end) = rest.find(']') {
                if let Ok(ms) = rest[..end].trim().parse::<f64>() {
                    offset_sec = ms / 1000.0;
                }
            }
            continue;
        }

        let mut timestamps = Vec::new();
        while s.starts_with('[') {
            let Some(close) = s.find(']') else { break };
            let tag = &s[1..close];
            if let Some(t) = parse_time_tag(tag) {
                timestamps.push(t);
                s = &s[close + 1..];
            } else {
                break;
            }
        }

        if timestamps.is_empty() {
            continue;
        }

        // Strip inline enhanced LRC word tags `<00:12.34>` if present in text
        let clean_text = strip_inline_tags(s).trim().to_string();
        if clean_text.is_empty() {
            continue;
        }

        for t in timestamps {
            let adj = (t - offset_sec).max(0.0);
            timed.push((adj, clean_text.clone()));
        }
    }

    if timed.is_empty() {
        return None;
    }

    timed.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));

    let mut with_ends = Vec::with_capacity(timed.len());
    for i in 0..timed.len() {
        let start = timed[i].0;
        let next_start = timed
            .get(i + 1)
            .map(|x| x.0)
            .unwrap_or_else(|| if total_duration > start { total_duration } else { start + 5.0 });
        let end = next_start.min(start + 7.5).max(start + 0.4);
        with_ends.push((start, end, timed[i].1.clone()));
    }

    Some(build_lines_from_timed(with_ends, total_duration))
}

fn parse_plain_lyrics(plain: &str, total_duration: f64) -> Vec<LyricLine> {
    let raw: Vec<String> = plain
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();
    if raw.is_empty() {
        return Vec::new();
    }
    let dur = if total_duration > 10.0 {
        total_duration
    } else {
        (raw.len() as f64) * 3.5
    };
    let step = (dur / (raw.len() as f64 + 1.0)).clamp(2.0, 6.0);
    let timed: Vec<(f64, f64, String)> = raw
        .into_iter()
        .enumerate()
        .map(|(i, text)| {
            let start = i as f64 * step;
            let end = start + step;
            (start, end, text)
        })
        .collect();
    build_lines_from_timed(timed, dur)
}

fn build_lines_from_timed(items: Vec<(f64, f64, String)>, _total_duration: f64) -> Vec<LyricLine> {
    let mut out = Vec::with_capacity(items.len());
    for (start, end, text) in items {
        let span = (end - start - 0.12).max(0.35);
        let raw_words: Vec<&str> = text.split_whitespace().collect();
        let total_chars: usize = raw_words.iter().map(|w| w.chars().count().max(1)).sum::<usize>().max(1);

        let mut words = Vec::with_capacity(raw_words.len());
        let mut acc = 0usize;
        for w in raw_words {
            let w_chars = w.chars().count().max(1);
            let w_start = start + span * (acc as f64 / total_chars as f64);
            acc += w_chars;
            let w_end = start + span * (acc as f64 / total_chars as f64);
            words.push(LyricWord {
                start: (w_start * 100.0).round() / 100.0,
                end: (w_end * 100.0).round() / 100.0,
                text: w.to_string(),
            });
        }

        out.push(LyricLine {
            time: (start * 100.0).round() / 100.0,
            end: (end * 100.0).round() / 100.0,
            text,
            words,
        });
    }
    out
}

fn parse_time_tag(tag: &str) -> Option<f64> {
    let (m_str, s_str) = tag.trim().split_once(':')?;
    let mins: f64 = m_str.parse().ok()?;
    let secs: f64 = s_str.replace(':', ".").parse().ok()?;
    if mins < 0.0 || secs < 0.0 {
        return None;
    }
    Some(mins * 60.0 + secs)
}

fn strip_inline_tags(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_tag = false;
    for ch in s.chars() {
        if ch == '<' {
            in_tag = true;
        } else if ch == '>' {
            in_tag = false;
        } else if !in_tag {
            out.push(ch);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_fetch_lyrics_lrclib() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let http = Client::new();
        let cache = LyricsCache::new();

        // Test Russian song from screenshot ("оригами" by "CUPSIZE") and English song
        for (title, artist, dur) in [
            ("оригами", "CUPSIZE", 140.0),
            ("Never Gonna Give You Up", "Rick Astley", 213.0),
        ] {
            let res = rt
                .block_on(resolve_lyrics(&http, &cache, title, artist, dur, None, None))
                .expect("should resolve lyrics");
            println!(
                "Resolved {} - {}: synced={}, source={}, lines={}",
                artist,
                title,
                res.synced,
                res.source,
                res.lines.len()
            );
            assert!(!res.lines.is_empty());
            if let Some(first) = res.lines.first() {
                println!("  First line [{:.2}s -> {:.2}s]: {}", first.time, first.end, first.text);
            }
        }
    }
}

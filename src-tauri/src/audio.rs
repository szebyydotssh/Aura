//! Native Rust audio playback engine using `cpal` and `symphonia`.
//! Runs on a dedicated background thread with lock-free/microsecond batching,
//! continuous linear resampling, de-click gain ramping, and 4 Hz (250 ms) IPC updates.

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde::Serialize;
use std::collections::VecDeque;
use std::fs::File;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{Decoder, DecoderOptions};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::{FormatOptions, FormatReader, SeekMode, SeekTo};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use symphonia::core::units::Time;
use tauri::{AppHandle, Emitter};

const IPC_INTERVAL: Duration = Duration::from_millis(250);
const RING_CAP: usize = 96_000; // ~1s of stereo f32 @ 48kHz

pub enum AudioCmd {
    Load { src: String, autoplay: bool, start_at: f64 },
    Play,
    Pause,
    Seek(f64),
    Volume(f32),
}

#[derive(Clone)]
pub struct AudioEngine {
    tx: mpsc::Sender<AudioCmd>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct AudioTick {
    position: f64,
    duration: f64,
    playing: bool,
    ended: bool,
    error: Option<String>,
}

struct SharedRing {
    samples: Mutex<VecDeque<f32>>,
    playing: AtomicBool,
    volume_bits: AtomicU32,
    played_frames: AtomicU32,
}

impl AudioEngine {
    pub fn spawn(app: AppHandle, yt: Arc<crate::youtube::YouTubeClient>) -> Self {
        let (tx, rx) = mpsc::channel::<AudioCmd>();
        std::thread::Builder::new()
            .name("aura-audio".into())
            .spawn(move || audio_thread(app, rx, yt))
            .expect("failed to spawn audio thread");
        Self { tx }
    }

    pub fn send(&self, cmd: AudioCmd) {
        let _ = self.tx.send(cmd);
    }
}

struct Source {
    format: Box<dyn FormatReader>,
    decoder: Box<dyn Decoder>,
    track_id: u32,
    src_rate: u32,
    src_channels: usize,
    sample_buf: Option<SampleBuffer<f32>>,
    resample_frac: f64,
    prev_l: f32,
    prev_r: f32,
    has_prev: bool,
}

fn open_symphonia_source(
    media: Box<dyn symphonia::core::io::MediaSource>,
    ext_hint: Option<&str>,
    fallback_dur: f64,
) -> Result<(Source, f64), String> {
    let mss = MediaSourceStream::new(media, Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = ext_hint {
        hint.with_extension(ext);
    }
    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default())
        .map_err(|e| e.to_string())?;
    let format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.sample_rate.is_some())
        .or_else(|| format.default_track())
        .ok_or_else(|| "No playable audio track".to_string())?;
    let track_id = track.id;
    let params = track.codec_params.clone();
    let src_rate = params.sample_rate.unwrap_or(44_100);
    let src_channels = params.channels.map(|c| c.count()).unwrap_or(2).max(1);
    let duration = params
        .n_frames
        .map(|n| n as f64 / src_rate as f64)
        .filter(|&d| d > 0.5)
        .unwrap_or(fallback_dur);
    let decoder = symphonia::default::get_codecs()
        .make(&params, &DecoderOptions::default())
        .map_err(|e| e.to_string())?;

    Ok((
        Source {
            format,
            decoder,
            track_id,
            src_rate,
            src_channels,
            sample_buf: None,
            resample_frac: 0.0,
            prev_l: 0.0,
            prev_r: 0.0,
            has_prev: false,
        },
        duration,
    ))
}

fn open_symphonia(path: &str) -> Result<(Source, f64), String> {
    let file = File::open(path).map_err(|e| e.to_string())?;
    let ext = std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str());
    open_symphonia_source(Box::new(file), ext, 0.0)
}

#[cfg(test)]
pub fn test_probe(media: Box<dyn symphonia::core::io::MediaSource>) -> Result<f64, String> {
    let (mut src, _dur) = open_symphonia_source(media, Some("mp4"), 180.0)?;
    let ring = SharedRing {
        samples: Mutex::new(VecDeque::with_capacity(RING_CAP)),
        playing: AtomicBool::new(true),
        volume_bits: AtomicU32::new(1.0f32.to_bits()),
        played_frames: AtomicU32::new(0),
    };
    let mut batch = Vec::new();
    let mut total_samples = 0usize;
    loop {
        ring.samples.lock().unwrap().clear();
        match decode_next_chunk(&mut src, 48_000, &ring, &mut batch) {
            Ok(done) => {
                let n = ring.samples.lock().unwrap().len();
                total_samples += n;
                if done {
                    break;
                }
            }
            Err(e) => {
                return Err(e);
            }
        }
    }
    Ok((total_samples / 2) as f64 / 48_000.0)
}

fn decode_next_chunk(
    src: &mut Source,
    out_rate: u32,
    ring: &SharedRing,
    batch: &mut Vec<f32>,
) -> Result<bool, String> {
    let cur_len = ring.samples.lock().unwrap().len();
    if cur_len >= RING_CAP {
        return Ok(false);
    }

    let Source {
        format,
        decoder,
        track_id,
        src_rate,
        src_channels,
        sample_buf,
        resample_frac,
        prev_l,
        prev_r,
        has_prev,
    } = src;

    let packet = match format.next_packet() {
        Ok(p) => p,
        Err(SymphoniaError::IoError(ref e))
            if e.kind() == std::io::ErrorKind::UnexpectedEof =>
        {
            return Ok(true);
        }
        Err(SymphoniaError::ResetRequired) => {
            decoder.reset();
            *has_prev = false;
            return Ok(false);
        }
        Err(e) => return Err(e.to_string()),
    };
    if packet.track_id() != *track_id {
        return Ok(false);
    }
    let decoded = match decoder.decode(&packet) {
        Ok(d) => d,
        Err(SymphoniaError::DecodeError(_)) => return Ok(false),
        Err(e) => return Err(e.to_string()),
    };
    let spec = *decoded.spec();
    let capacity = decoded.capacity() as u64;
    let buf = sample_buf.get_or_insert_with(|| SampleBuffer::<f32>::new(capacity, spec));
    if buf.capacity() < decoded.capacity() {
        *buf = SampleBuffer::<f32>::new(capacity, spec);
    }
    buf.copy_interleaved_ref(decoded);
    let samples = buf.samples();
    let ch = (*src_channels).max(1);
    let frames = samples.len() / ch;
    if frames == 0 {
        return Ok(false);
    }

    batch.clear();
    if *src_rate == out_rate {
        batch.reserve(frames * 2);
        for f in 0..frames {
            let base = f * ch;
            let l = samples[base];
            let r = if ch > 1 { samples[base + 1] } else { l };
            batch.push(l);
            batch.push(r);
        }
    } else {
        // Continuous linear interpolation between adjacent source frames (prev -> cur)
        let step = *src_rate as f64 / out_rate as f64;
        batch.reserve(((frames as f64 / step) as usize + 4) * 2);
        for f in 0..frames {
            let base = f * ch;
            let cur_l = samples[base];
            let cur_r = if ch > 1 { samples[base + 1] } else { cur_l };
            if !*has_prev {
                *prev_l = cur_l;
                *prev_r = cur_r;
                *has_prev = true;
            }
            while *resample_frac < 1.0 {
                let frac = *resample_frac as f32;
                let l = *prev_l + (cur_l - *prev_l) * frac;
                let r = *prev_r + (cur_r - *prev_r) * frac;
                batch.push(l);
                batch.push(r);
                *resample_frac += step;
            }
            *resample_frac -= 1.0;
            *prev_l = cur_l;
            *prev_r = cur_r;
        }
    }

    if !batch.is_empty() {
        ring.samples.lock().unwrap().extend(batch.iter().copied());
    }
    Ok(false)
}

fn build_output_stream(ring: Arc<SharedRing>) -> Option<(cpal::Stream, u32)> {
    let host = cpal::default_host();
    let device = host.default_output_device()?;
    let config = device.default_output_config().ok()?;
    let sample_rate = config.sample_rate().0;
    let channels = config.channels() as usize;

    let mut cur_gain = 0.0f32;
    let ramp_step = 1.0 / (sample_rate as f32 * 0.008).max(1.0); // smooth 8ms anti-click ramp

    let mut write_data = move |out: &mut [f32]| {
        let is_playing = ring.playing.load(Ordering::Relaxed);
        let target_vol = if is_playing {
            f32::from_bits(ring.volume_bits.load(Ordering::Relaxed))
        } else {
            0.0
        };

        if !is_playing && cur_gain <= 0.0001 {
            cur_gain = 0.0;
            out.fill(0.0);
            return;
        }

        let mut guard = ring.samples.lock().unwrap();
        let mut frames = 0u32;
        for frame in out.chunks_mut(channels) {
            if cur_gain < target_vol {
                cur_gain = (cur_gain + ramp_step).min(target_vol);
            } else if cur_gain > target_vol {
                cur_gain = (cur_gain - ramp_step).max(target_vol);
            }

            let (l, r) = if guard.len() >= 2 {
                let l = guard.pop_front().unwrap() * cur_gain;
                let r = guard.pop_front().unwrap() * cur_gain;
                if is_playing {
                    frames += 1;
                }
                (l, r)
            } else {
                (0.0, 0.0)
            };

            if channels == 1 {
                frame[0] = (l + r) * 0.5;
            } else {
                frame[0] = l;
                frame[1] = r;
                for extra in &mut frame[2..] {
                    *extra = 0.0;
                }
            }
        }
        if frames > 0 {
            ring.played_frames.fetch_add(frames, Ordering::Relaxed);
        }
    };

    let err_fn = |_err| {};
    let stream_cfg: cpal::StreamConfig = config.clone().into();
    let stream = match config.sample_format() {
        cpal::SampleFormat::F32 => device
            .build_output_stream(&stream_cfg, move |data: &mut [f32], _| write_data(data), err_fn, None)
            .ok()?,
        cpal::SampleFormat::I16 => {
            let mut tmp = Vec::<f32>::new();
            device
                .build_output_stream(
                    &stream_cfg,
                    move |data: &mut [i16], _| {
                        tmp.resize(data.len(), 0.0);
                        write_data(&mut tmp);
                        for (d, &s) in data.iter_mut().zip(tmp.iter()) {
                            *d = (s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
                        }
                    },
                    err_fn,
                    None,
                )
                .ok()?
        }
        cpal::SampleFormat::U16 => {
            let mut tmp = Vec::<f32>::new();
            device
                .build_output_stream(
                    &stream_cfg,
                    move |data: &mut [u16], _| {
                        tmp.resize(data.len(), 0.0);
                        write_data(&mut tmp);
                        for (d, &s) in data.iter_mut().zip(tmp.iter()) {
                            *d = ((s.clamp(-1.0, 1.0) * 0.5 + 0.5) * u16::MAX as f32) as u16;
                        }
                    },
                    err_fn,
                    None,
                )
                .ok()?
        }
        _ => return None,
    };
    let _ = stream.pause();
    Some((stream, sample_rate))
}

fn audio_thread(
    app: AppHandle,
    rx: mpsc::Receiver<AudioCmd>,
    yt: Arc<crate::youtube::YouTubeClient>,
) {
    let ring = Arc::new(SharedRing {
        samples: Mutex::new(VecDeque::with_capacity(RING_CAP)),
        playing: AtomicBool::new(false),
        volume_bits: AtomicU32::new((0.8f32.powf(1.6)).to_bits()),
        played_frames: AtomicU32::new(0),
    });

    let stream_opt = build_output_stream(ring.clone());
    let out_rate = stream_opt.as_ref().map(|(_, sr)| *sr).unwrap_or(48_000);
    let stream_guard = stream_opt.map(|(s, _)| s);
    let mut stream_active = false;

    let mut source: Option<Source> = None;
    let mut current_yt_id: Option<String> = None;
    let mut duration = 0.0f64;
    let mut position = 0.0f64;
    let mut eof = false;
    let mut last_emit = Instant::now() - IPC_INTERVAL;
    let mut batch = Vec::<f32>::with_capacity(16384);

    let emit_tick = |pos: f64, dur: f64, playing: bool, ended: bool, error: Option<String>| {
        let _ = app.emit(
            "audio:tick",
            AudioTick {
                position: pos,
                duration: dur,
                playing,
                ended,
                error,
            },
        );
    };

    loop {
        let is_playing = ring.playing.load(Ordering::Relaxed);
        if is_playing != stream_active {
            if let Some(ref s) = stream_guard {
                if is_playing {
                    let _ = s.play();
                } else {
                    std::thread::sleep(Duration::from_millis(12));
                    let _ = s.pause();
                }
            }
            stream_active = is_playing;
        }
        let timeout = if is_playing && source.is_some() {
            Duration::from_millis(125)
        } else {
            Duration::from_secs(3600)
        };

        let mut maybe_cmd = rx.recv_timeout(timeout).ok();
        while let Some(cmd) = maybe_cmd {
            match cmd {
                AudioCmd::Load {
                    src,
                    autoplay,
                    start_at,
                } => {
                    ring.playing.store(false, Ordering::Relaxed);
                    ring.samples.lock().unwrap().clear();
                    ring.played_frames.store(0, Ordering::Relaxed);
                    eof = false;
                    position = start_at.max(0.0);
                    // Drop previous source before opening a new one so any old stream buffer is freed
                    let _ = source.take();
                    current_yt_id = None;

                    let open_res = if let Some(video_id) = src.strip_prefix("yt:") {
                        current_yt_id = Some(video_id.to_string());
                        yt.open_media_source(video_id).and_then(|(media, dur)| {
                            open_symphonia_source(media, Some("mp4"), dur)
                        })
                    } else {
                        open_symphonia(&src)
                    };

                    match open_res {
                        Ok((mut s, dur)) => {
                            if position > 0.05 {
                                let _ = s.format.seek(
                                    SeekMode::Coarse,
                                    SeekTo::Time {
                                        time: Time::from(position),
                                        track_id: Some(s.track_id),
                                    },
                                );
                            }
                            duration = dur;
                            source = Some(s);
                            ring.playing.store(autoplay, Ordering::Relaxed);
                            emit_tick(position, duration, autoplay, false, None);
                            last_emit = Instant::now();
                            crate::memory::schedule_trim(800);
                        }
                        Err(e) => {
                            source = None;
                            emit_tick(0.0, 0.0, false, false, Some(e));
                        }
                    }
                }
                AudioCmd::Play => {
                    if source.is_some() {
                        ring.playing.store(true, Ordering::Relaxed);
                        emit_tick(position, duration, true, false, None);
                    }
                }
                AudioCmd::Pause => {
                    ring.playing.store(false, Ordering::Relaxed);
                    emit_tick(position, duration, false, false, None);
                }
                AudioCmd::Seek(sec) => {
                    let target = sec.clamp(0.0, duration.max(0.0));
                    ring.samples.lock().unwrap().clear();
                    ring.played_frames.store(0, Ordering::Relaxed);
                    eof = false;
                    position = target;

                    let mut need_reopen = false;
                    if let Some(s) = &mut source {
                        if s.format
                            .seek(
                                SeekMode::Coarse,
                                SeekTo::Time {
                                    time: Time::from(target),
                                    track_id: Some(s.track_id),
                                },
                            )
                            .is_err()
                        {
                            need_reopen = true;
                        } else {
                            s.decoder.reset();
                            s.has_prev = false;
                            s.resample_frac = 0.0;
                        }
                    }

                    if need_reopen {
                        if let Some(ref vid) = current_yt_id {
                            if let Ok((media, dur)) = yt.open_media_source(vid) {
                                if let Ok((mut s, _)) = open_symphonia_source(media, Some("mp4"), dur) {
                                    if target > 0.05 {
                                        let _ = s.format.seek(
                                            SeekMode::Coarse,
                                            SeekTo::Time {
                                                time: Time::from(target),
                                                track_id: Some(s.track_id),
                                            },
                                        );
                                    }
                                    source = Some(s);
                                }
                            }
                        }
                    }
                    emit_tick(position, duration, ring.playing.load(Ordering::Relaxed), false, None);
                    last_emit = Instant::now();
                }
                AudioCmd::Volume(v) => {
                    let scaled = v.clamp(0.0, 1.0).powf(1.6);
                    ring.volume_bits.store(scaled.to_bits(), Ordering::Relaxed);
                }
            }
            maybe_cmd = rx.try_recv().ok();
        }

        // Advance playback clock
        let frames_consumed = ring.played_frames.swap(0, Ordering::Relaxed);
        if frames_consumed > 0 {
            position += frames_consumed as f64 / out_rate as f64;
        }

        // Fill ring buffer while playing
        if ring.playing.load(Ordering::Relaxed) {
            if let Some(s) = &mut source {
                while !eof && ring.samples.lock().unwrap().len() < (RING_CAP * 3) / 4 {
                    match decode_next_chunk(s, out_rate, &ring, &mut batch) {
                        Ok(done) => {
                            if done {
                                eof = true;
                                break;
                            }
                        }
                        Err(e) => {
                            ring.playing.store(false, Ordering::Relaxed);
                            emit_tick(position, duration, false, false, Some(e));
                            break;
                        }
                    }
                }
            }

            if !stream_active && ring.playing.load(Ordering::Relaxed) {
                if let Some(ref s) = stream_guard {
                    let _ = s.play();
                }
                stream_active = true;
            }

            if eof && ring.samples.lock().unwrap().is_empty() {
                ring.playing.store(false, Ordering::Relaxed);
                eof = false;
                emit_tick(duration, duration, false, true, None);
                continue;
            }

            // Throttle IPC state updates to 4 Hz (250 ms)
            if last_emit.elapsed() >= IPC_INTERVAL {
                last_emit = Instant::now();
                emit_tick(position.min(duration.max(position)), duration, true, false, None);
            }
        }
    }
}

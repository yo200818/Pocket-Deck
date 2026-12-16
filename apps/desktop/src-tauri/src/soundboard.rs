use std::collections::HashSet;
use std::fs::File;
use std::io::BufReader;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};

use rodio::{Decoder, DeviceSinkBuilder, MixerDeviceSink, Player};
use tokio::sync::Notify;

use crate::config::{validate_audio_path, AudioPlaybackMode};

struct ActivePlayback {
    id: u64,
    key: String,
    player: Arc<Player>,
}

enum AudioThreadMsg {
    Play {
        id: u64,
        key: String,
        path: PathBuf,
        volume: u8,
        mode: AudioPlaybackMode,
        reply: mpsc::Sender<Result<(), String>>,
    },
    StopAll,
}

#[derive(Default)]
struct ManagerState {
    tx: Option<mpsc::Sender<AudioThreadMsg>>,
    active: Vec<ActivePlayback>,
}

/// Manages host-side soundboard playback via `rodio`.
/// Opens the OS audio sink lazily only while clips are actively playing and
/// tears down the audio thread as soon as playback completes or `stop_all` is called.
pub struct SoundboardManager {
    state: Mutex<ManagerState>,
    next_id: AtomicU64,
    state_changed_notify: Arc<Notify>,
}

impl SoundboardManager {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(ManagerState::default()),
            next_id: AtomicU64::new(1),
            state_changed_notify: Arc::new(Notify::new()),
        })
    }

    pub fn state_changed_notify(&self) -> Arc<Notify> {
        Arc::clone(&self.state_changed_notify)
    }

    pub fn active_keys(&self) -> HashSet<String> {
        let Ok(guard) = self.state.lock() else {
            return HashSet::new();
        };
        guard
            .active
            .iter()
            .filter(|item| !item.player.empty())
            .map(|item| item.key.clone())
            .collect()
    }

    pub fn play(
        self: &Arc<Self>,
        raw_audio_path: &str,
        volume: u8,
        mode: AudioPlaybackMode,
        key: Option<&str>,
    ) -> Result<String, String> {
        let path = validate_audio_path(raw_audio_path)?;
        if !path.is_file() {
            return Err(format!("Audio file not found: {}", path.display()));
        }

        let play_key = key
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| normalize_audio_key(&path));

        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (reply_tx, reply_rx) = mpsc::channel::<Result<(), String>>();

        let tx = {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| "Soundboard mutex poisoned".to_string())?;
            if let Some(existing_tx) = guard.tx.as_ref() {
                existing_tx.clone()
            } else {
                let (new_tx, rx) = mpsc::channel::<AudioThreadMsg>();
                let manager_ref = Arc::clone(self);
                std::thread::Builder::new()
                    .name("pocketdeck-audio".to_string())
                    .spawn(move || run_audio_worker(manager_ref, rx))
                    .map_err(|err| format!("Failed to spawn audio thread: {err}"))?;
                guard.tx = Some(new_tx.clone());
                new_tx
            }
        };

        if tx
            .send(AudioThreadMsg::Play {
                id,
                key: play_key,
                path: path.clone(),
                volume: volume.min(100),
                mode,
                reply: reply_tx,
            })
            .is_err()
        {
            // Worker thread may have just exited cleanly as the last sound ended; respawn once.
            let (new_tx, rx) = mpsc::channel::<AudioThreadMsg>();
            {
                let mut guard = self
                    .state
                    .lock()
                    .map_err(|_| "Soundboard mutex poisoned".to_string())?;
                let manager_ref = Arc::clone(self);
                std::thread::Builder::new()
                    .name("pocketdeck-audio".to_string())
                    .spawn(move || run_audio_worker(manager_ref, rx))
                    .map_err(|err| format!("Failed to spawn audio thread: {err}"))?;
                guard.tx = Some(new_tx.clone());
            }
            let (retry_tx, retry_rx) = mpsc::channel::<Result<(), String>>();
            new_tx
                .send(AudioThreadMsg::Play {
                    id,
                    key: key
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .unwrap_or_else(|| normalize_audio_key(&path)),
                    path: path.clone(),
                    volume: volume.min(100),
                    mode,
                    reply: retry_tx,
                })
                .map_err(|_| "Failed to deliver audio playback request".to_string())?;
            retry_rx
                .recv()
                .map_err(|_| "Audio worker closed before starting playback".to_string())??;
        } else {
            reply_rx
                .recv()
                .map_err(|_| "Audio worker closed before starting playback".to_string())??;
        }

        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("audio");
        Ok(format!("Playing {name}"))
    }

    pub fn stop_all(&self) -> usize {
        let (tx, count) = {
            let Ok(mut guard) = self.state.lock() else {
                return 0;
            };
            let stopped = guard.active.len();
            for item in &guard.active {
                item.player.stop();
            }
            guard.active.clear();
            let tx = guard.tx.take();
            (tx, stopped)
        };
        if let Some(tx) = tx {
            let _ = tx.send(AudioThreadMsg::StopAll);
        }
        if count > 0 {
            self.state_changed_notify.notify_waiters();
        }
        count
    }

    pub fn shutdown(&self) {
        self.stop_all();
    }

    fn on_playback_finished(&self, finished_id: u64) {
        let should_notify = {
            let Ok(mut guard) = self.state.lock() else {
                return;
            };
            let before = guard.active.len();
            guard.active.retain(|item| item.id != finished_id);
            let removed = guard.active.len() != before;
            if guard.active.is_empty() {
                if let Some(tx) = guard.tx.take() {
                    let _ = tx.send(AudioThreadMsg::StopAll);
                }
            }
            removed
        };
        if should_notify {
            self.state_changed_notify.notify_waiters();
        }
    }
}

pub fn normalize_audio_key(path: &Path) -> String {
    path.to_string_lossy().to_ascii_lowercase()
}

fn run_audio_worker(manager: Arc<SoundboardManager>, rx: mpsc::Receiver<AudioThreadMsg>) {
    let mut sink_opt: Option<MixerDeviceSink> = None;

    while let Ok(msg) = rx.recv() {
        match msg {
            AudioThreadMsg::StopAll => {
                drop(sink_opt.take());
                break;
            }
            AudioThreadMsg::Play {
                id,
                key,
                path,
                volume,
                mode,
                reply,
            } => {
                let res = (|| -> Result<Arc<Player>, String> {
                    let file = File::open(&path)
                        .map_err(|err| format!("Failed to open {}: {err}", path.display()))?;
                    let source = Decoder::try_from(BufReader::new(file))
                        .map_err(|err| format!("Failed to decode {}: {err}", path.display()))?;

                    if sink_opt.is_none() {
                        let mut sink = DeviceSinkBuilder::open_default_sink().map_err(|err| {
                            format!("Failed to open default audio output device: {err}")
                        })?;
                        sink.log_on_drop(false);
                        sink_opt = Some(sink);
                    }
                    let sink = sink_opt.as_ref().expect("sink initialized");

                    let player = Arc::new(Player::connect_new(sink.mixer()));
                    player.set_volume(f32::from(volume.min(100)) / 100.0);
                    player.append(source);

                    if let Ok(mut guard) = manager.state.lock() {
                        if mode == AudioPlaybackMode::Restart {
                            for existing in guard.active.iter().filter(|a| a.key == key) {
                                existing.player.stop();
                            }
                            guard.active.retain(|a| a.key != key);
                        }
                        guard.active.push(ActivePlayback {
                            id,
                            key,
                            player: Arc::clone(&player),
                        });
                    }
                    Ok(player)
                })();

                match res {
                    Ok(player) => {
                        manager.state_changed_notify.notify_waiters();
                        let _ = reply.send(Ok(()));

                        let mgr = Arc::clone(&manager);
                        std::thread::spawn(move || {
                            player.sleep_until_end();
                            mgr.on_playback_finished(id);
                        });
                    }
                    Err(err) => {
                        let _ = reply.send(Err(err));
                        let empty = manager
                            .state
                            .lock()
                            .map(|g| g.active.is_empty())
                            .unwrap_or(true);
                        if empty {
                            drop(sink_opt.take());
                            if let Ok(mut guard) = manager.state.lock() {
                                if guard.active.is_empty() {
                                    guard.tx = None;
                                }
                            }
                            break;
                        }
                    }
                }
            }
        }
    }

    drop(sink_opt.take());
}

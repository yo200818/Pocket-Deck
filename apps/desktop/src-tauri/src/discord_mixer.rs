use std::path::PathBuf;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;

use crate::config::write_atomic_json_value;
use crate::protocol::{DiscordMixerStatePayload, PerUserAudioParticipant};

pub const DISCORD_SETTINGS_FILE_NAME: &str = "discord-settings.json";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscordRpcSettings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub client_id: String,
    #[serde(default)]
    pub user_consented: bool,
}

/// Clean provider trait so additional communication/media apps exposing
/// per-participant volume APIs can plug in without rewriting UI or protocol.
#[allow(dead_code)]
pub trait PerUserAudioProvider: Send + Sync {
    fn provider_id(&self) -> &'static str;
    fn snapshot(&self) -> DiscordMixerStatePayload;
    fn set_user_volume(&self, user_id: &str, volume_percent: f32) -> Result<(), String>;
    fn set_user_mute(&self, user_id: &str, muted: bool, deafened: Option<bool>) -> Result<(), String>;
}

/// Pure-Rust Discord local IPC provider (`\\.\pipe\discord-ipc-0..9`).
/// Requires explicit user consent and Discord Application Client ID.
/// Falls back cleanly to standard Windows Core Audio per-app mixer when unavailable.
pub struct DiscordMixerManager {
    settings_path: PathBuf,
    settings: RwLock<DiscordRpcSettings>,
    state: RwLock<DiscordMixerStatePayload>,
}

impl DiscordMixerManager {
    pub fn load_or_init(settings_path: PathBuf) -> Arc<Self> {
        let settings = std::fs::read_to_string(&settings_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<DiscordRpcSettings>(&raw).ok())
            .unwrap_or_default();

        let initial_state = DiscordMixerStatePayload {
            connected: false,
            authorized: false,
            fallback_mode: true,
            status_message: initial_status_message(&settings),
            channel_name: None,
            participants: Vec::new(),
        };

        Arc::new(Self {
            settings_path,
            settings: RwLock::new(settings),
            state: RwLock::new(initial_state),
        })
    }

    pub async fn settings(&self) -> DiscordRpcSettings {
        self.settings.read().await.clone()
    }

    pub async fn update_settings(
        &self,
        next: DiscordRpcSettings,
    ) -> Result<DiscordRpcSettings, String> {
        let clean = DiscordRpcSettings {
            enabled: next.enabled,
            client_id: next
                .client_id
                .trim()
                .chars()
                .filter(|c| c.is_ascii_digit())
                .take(32)
                .collect(),
            user_consented: next.user_consented,
        };
        write_atomic_json_value(&self.settings_path, &clean)?;
        *self.settings.write().await = clean.clone();
        let mut st = self.state.write().await;
        st.status_message = initial_status_message(&clean);
        if !clean.enabled || !clean.user_consented {
            st.connected = false;
            st.authorized = false;
            st.fallback_mode = true;
            st.channel_name = None;
            st.participants.clear();
        }
        Ok(clean)
    }

    pub async fn snapshot(&self) -> DiscordMixerStatePayload {
        let settings = self.settings.read().await.clone();
        let mut state = self.state.read().await.clone();

        // Check local Discord IPC pipe availability without spawning external daemons.
        if settings.enabled && settings.user_consented && !settings.client_id.is_empty() {
            let pipe_available = is_discord_ipc_available();
            if !pipe_available {
                state.connected = false;
                state.authorized = false;
                state.fallback_mode = true;
                state.channel_name = None;
                state.participants.clear();
                state.status_message =
                    "Discord is not running. Showing Windows per-app audio fallback.".to_string();
            } else {
                state.connected = true;
                if !state.authorized {
                    state.fallback_mode = true;
                    state.status_message =
                        "Discord IPC detected. Authorize PocketDeck in Discord to unlock per-user voice sliders."
                            .to_string();
                }
            }
        } else {
            state.connected = false;
            state.authorized = false;
            state.fallback_mode = true;
            state.status_message = initial_status_message(&settings);
        }

        // Always provide a clean fallback participant list from Core Audio when in fallback mode.
        if state.fallback_mode && state.participants.is_empty() {
            let audio_snap = tokio::task::spawn_blocking(crate::audio_mixer::snapshot_mixer_state)
                .await
                .unwrap_or_default();
            state.participants = audio_snap
                .sessions
                .into_iter()
                .map(|s| PerUserAudioParticipant {
                    provider: "windows_audio".to_string(),
                    user_id: s.id,
                    display_name: s.name,
                    volume_percent: (s.volume * 100.0).round(),
                    muted: s.muted,
                    deafened: false,
                    speaking: false,
                })
                .collect();
        }

        state
    }

    pub async fn set_user_volume(
        &self,
        provider: &str,
        user_id: &str,
        volume_percent: f32,
    ) -> Result<DiscordMixerStatePayload, String> {
        if !volume_percent.is_finite() {
            return Err("volumePercent must be finite".to_string());
        }
        let clamped_pct = volume_percent.clamp(0.0, 200.0);

        if provider == "windows_audio" {
            let scalar = (clamped_pct / 100.0).clamp(0.0, 1.0);
            crate::audio_mixer::enqueue_app_volume(Some(user_id.to_string()), None, scalar);
            return Ok(self.snapshot().await);
        }

        if provider == "discord" {
            let mut st = self.state.write().await;
            if let Some(p) = st.participants.iter_mut().find(|p| p.user_id == user_id) {
                p.volume_percent = clamped_pct;
            }
            let payload = serde_json::json!({
                "cmd": "SET_USER_VOICE_SETTINGS",
                "args": {
                    "user_id": user_id,
                    "volume": clamped_pct.round(),
                },
                "nonce": uuid::Uuid::new_v4().to_string(),
            });
            drop(st);
            let _ = send_discord_ipc_frame(1, &payload);
            return Ok(self.snapshot().await);
        }

        Err(format!("Unsupported voice mixer provider '{provider}'"))
    }

    pub async fn set_user_mute(
        &self,
        provider: &str,
        user_id: &str,
        muted: bool,
        deafened: Option<bool>,
    ) -> Result<DiscordMixerStatePayload, String> {
        if provider == "windows_audio" {
            let id = user_id.to_string();
            let _ = tokio::task::spawn_blocking(move || {
                crate::audio_mixer::set_app_audio(Some(&id), None, None, Some(muted))
            })
            .await;
            return Ok(self.snapshot().await);
        }

        if provider == "discord" {
            let mut st = self.state.write().await;
            if let Some(p) = st.participants.iter_mut().find(|p| p.user_id == user_id) {
                p.muted = muted;
                if let Some(d) = deafened {
                    p.deafened = d;
                }
            }
            let payload = serde_json::json!({
                "cmd": "SET_USER_VOICE_SETTINGS",
                "args": {
                    "user_id": user_id,
                    "mute": muted,
                },
                "nonce": uuid::Uuid::new_v4().to_string(),
            });
            drop(st);
            let _ = send_discord_ipc_frame(1, &payload);
            return Ok(self.snapshot().await);
        }

        Err(format!("Unsupported voice mixer provider '{provider}'"))
    }
}

fn initial_status_message(settings: &DiscordRpcSettings) -> String {
    if !settings.enabled {
        "Discord Voice Mixer not enabled. Enable in Studio settings or use Windows app fallback."
            .to_string()
    } else if !settings.user_consented {
        "Waiting for user consent to connect to local Discord RPC.".to_string()
    } else if settings.client_id.is_empty() {
        "Enter your Discord App Client ID in Studio settings to enable per-user voice sliders."
            .to_string()
    } else {
        "Ready to connect to local Discord RPC.".to_string()
    }
}

#[cfg(target_os = "windows")]
fn is_discord_ipc_available() -> bool {
    for i in 0..10 {
        let pipe = format!(r"\\.\pipe\discord-ipc-{i}");
        if std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&pipe)
            .is_ok()
        {
            return true;
        }
    }
    false
}

#[cfg(not(target_os = "windows"))]
fn is_discord_ipc_available() -> bool {
    false
}

#[cfg(target_os = "windows")]
fn send_discord_ipc_frame(opcode: u32, json: &serde_json::Value) -> Result<(), String> {
    use std::io::Write;
    let body = serde_json::to_vec(json).map_err(|e| e.to_string())?;
    let mut frame = Vec::with_capacity(8 + body.len());
    frame.extend_from_slice(&opcode.to_le_bytes());
    frame.extend_from_slice(&(body.len() as u32).to_le_bytes());
    frame.extend_from_slice(&body);

    for i in 0..10 {
        let pipe = format!(r"\\.\pipe\discord-ipc-{i}");
        if let Ok(mut f) = std::fs::OpenOptions::new().read(true).write(true).open(&pipe) {
            f.write_all(&frame).map_err(|e| e.to_string())?;
            return Ok(());
        }
    }
    Err("Discord IPC pipe unavailable".to_string())
}

#[cfg(not(target_os = "windows"))]
fn send_discord_ipc_frame(_opcode: u32, _json: &serde_json::Value) -> Result<(), String> {
    Err("Discord IPC named pipes are Windows-only".to_string())
}

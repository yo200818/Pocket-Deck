use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::config::{ConfigPatchPayload, DeckConfig};

pub const PROTOCOL_VERSION: u32 = 2;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum MessageType {
    PairRequest,
    PairResult,
    Spake2Init,
    Spake2Challenge,
    Spake2Finish,
    ConfigSnapshot,
    ConfigPatch,
    SyncCheck,
    ActionRequest,
    ActionResult,
    Ping,
    Pong,
    HostState,
    ButtonState,
    ActiveAppTheme,
    SystemTelemetry,
    MicLevel,
    AudioMixerState,
    RequestAudioMixer,
    SetAppVolume,
    SetAppMute,
    SetMasterVolume,
    SetDefaultAudioDevice,
    MediaControl,
    DiscordMixerState,
    RequestDiscordMixer,
    SetDiscordUserVolume,
    SetDiscordUserMute,
    ApprovalRequest,
    ApprovalResponse,
    ApprovalResolved,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProtocolEnvelope {
    pub protocol_version: u32,
    pub revision: u64,
    pub message_id: String,
    #[serde(rename = "type")]
    pub message_type: MessageType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub in_reply_to: Option<String>,
    pub payload: serde_json::Value,
}

impl ProtocolEnvelope {
    pub fn new<T: Serialize>(
        revision: u64,
        message_type: MessageType,
        in_reply_to: Option<String>,
        payload: &T,
    ) -> Result<Self, serde_json::Error> {
        Ok(Self {
            protocol_version: PROTOCOL_VERSION,
            revision,
            message_id: Uuid::new_v4().to_string(),
            message_type,
            in_reply_to,
            payload: serde_json::to_value(payload)?,
        })
    }

    pub fn snapshot(config: &DeckConfig, in_reply_to: Option<String>) -> Self {
        Self::new(
            config.revision,
            MessageType::ConfigSnapshot,
            in_reply_to,
            &ConfigSnapshotPayload {
                config: config.clone(),
            },
        )
        .expect("ConfigSnapshotPayload serialization cannot fail")
    }

    pub fn patch(patch: &ConfigPatchPayload) -> Self {
        Self::new(patch.revision, MessageType::ConfigPatch, None, patch)
            .expect("ConfigPatchPayload serialization cannot fail")
    }

    pub fn sync_ack(current_revision: u64, in_reply_to: Option<String>) -> Self {
        Self::new(
            current_revision,
            MessageType::SyncCheck,
            in_reply_to,
            &SyncCheckResponsePayload {
                up_to_date: true,
                current_revision,
            },
        )
        .expect("SyncCheckResponsePayload serialization cannot fail")
    }

    pub fn pair_result(
        revision: u64,
        in_reply_to: Option<String>,
        result: &PairResultPayload,
    ) -> Self {
        Self::new(revision, MessageType::PairResult, in_reply_to, result)
            .expect("PairResultPayload serialization cannot fail")
    }

    pub fn action_result(
        revision: u64,
        in_reply_to: Option<String>,
        result: &ActionResultPayload,
    ) -> Self {
        Self::new(revision, MessageType::ActionResult, in_reply_to, result)
            .expect("ActionResultPayload serialization cannot fail")
    }

    pub fn host_state(
        revision: u64,
        mic_muted: Option<bool>,
        obs: Option<ObsLiveState>,
    ) -> Self {
        Self::new(
            revision,
            MessageType::HostState,
            None,
            &HostStatePayload { mic_muted, obs },
        )
        .expect("HostStatePayload serialization cannot fail")
    }

    pub fn button_state(revision: u64, payload: &ButtonStatePayload) -> Self {
        Self::new(revision, MessageType::ButtonState, None, payload)
            .expect("ButtonStatePayload serialization cannot fail")
    }

    pub fn active_app_theme(revision: u64, payload: &ActiveAppThemePayload) -> Self {
        Self::new(revision, MessageType::ActiveAppTheme, None, payload)
            .expect("ActiveAppThemePayload serialization cannot fail")
    }

    pub fn system_telemetry(revision: u64, payload: &SystemTelemetryPayload) -> Self {
        Self::new(revision, MessageType::SystemTelemetry, None, payload)
            .expect("SystemTelemetryPayload serialization cannot fail")
    }

    pub fn mic_level(revision: u64, payload: &MicLevelPayload) -> Self {
        Self::new(revision, MessageType::MicLevel, None, payload)
            .expect("MicLevelPayload serialization cannot fail")
    }

    pub fn discord_mixer_state(revision: u64, payload: &DiscordMixerStatePayload) -> Self {
        Self::new(revision, MessageType::DiscordMixerState, None, payload)
            .expect("DiscordMixerStatePayload serialization cannot fail")
    }

    pub fn approval_request(revision: u64, payload: &ApprovalRequestPayload) -> Self {
        Self::new(revision, MessageType::ApprovalRequest, None, payload)
            .expect("ApprovalRequestPayload serialization cannot fail")
    }

    pub fn approval_resolved(revision: u64, payload: &ApprovalResolvedPayload) -> Self {
        Self::new(revision, MessageType::ApprovalResolved, None, payload)
            .expect("ApprovalResolvedPayload serialization cannot fail")
    }

    pub fn spake2_challenge(
        revision: u64,
        in_reply_to: Option<String>,
        payload: &Spake2ChallengePayload,
    ) -> Self {
        Self::new(revision, MessageType::Spake2Challenge, in_reply_to, payload)
            .expect("Spake2ChallengePayload serialization cannot fail")
    }

    pub fn audio_mixer_state(revision: u64, payload: &AudioMixerStatePayload) -> Self {
        Self::new(revision, MessageType::AudioMixerState, None, payload)
            .expect("AudioMixerStatePayload serialization cannot fail")
    }

    pub fn error(
        revision: u64,
        in_reply_to: Option<String>,
        code: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self::new(
            revision,
            MessageType::Error,
            in_reply_to,
            &ErrorPayload {
                code: code.into(),
                message: message.into(),
            },
        )
        .expect("ErrorPayload serialization cannot fail")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConfigSnapshotPayload {
    pub config: DeckConfig,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SyncCheckRequestPayload {
    #[serde(default)]
    pub last_revision: u64,
    #[serde(default)]
    pub force_snapshot: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncCheckResponsePayload {
    pub up_to_date: bool,
    pub current_revision: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PairRequestPayload {
    pub pin: Option<String>,
    pub qr_token: Option<String>,
    pub device_token: Option<String>,
    pub device_id: Option<String>,
    pub device_name: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Spake2InitPayload {
    pub msg_a_b64: String,
    #[serde(default)]
    pub device_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Spake2ChallengePayload {
    pub session_id: String,
    pub msg_b_b64: String,
    pub host_mac_b64: String,
    pub pc_id: String,
    pub pc_name: String,
    pub host_public_key_sha256: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Spake2FinishPayload {
    pub session_id: String,
    pub client_mac_b64: String,
    #[serde(default)]
    pub device_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PairResultPayload {
    pub paired: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pc_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pc_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_public_key_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub security_version: Option<u32>,
    pub code: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ActionRequestPayload {
    pub button_id: String,
    pub action_id: String,
    pub source_revision: u64,
    #[serde(default)]
    pub device_token: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ActionStatus {
    Succeeded,
    Failed,
    Rejected,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ActionResultPayload {
    pub request_message_id: String,
    pub button_id: String,
    pub action_id: String,
    pub status: ActionStatus,
    pub code: Option<String>,
    pub message: String,
    pub deduplicated: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ObsLiveState {
    pub connected: bool,
    pub streaming: bool,
    pub recording: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_scene: Option<String>,
    #[serde(default)]
    pub muted_inputs: BTreeMap<String, bool>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ButtonVisualState {
    Idle,
    Active,
    Live,
    Muted,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ButtonStateEntry {
    pub button_id: String,
    pub state: ButtonVisualState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub toggle_index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playing: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ButtonStatePayload {
    pub states: Vec<ButtonStateEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub obs: Option<ObsLiveState>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HostStatePayload {
    pub mic_muted: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub obs: Option<ObsLiveState>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActiveAppThemePayload {
    pub app_name: String,
    pub exe_name: String,
    pub accent_hex: String,
    pub secondary_hex: String,
    pub bg_tint_hex: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiskDriveTelemetry {
    pub name: String,
    pub mount_point: String,
    pub total_gb: f32,
    pub used_gb: f32,
    pub free_gb: f32,
    pub percent: f32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NetworkAdapterTelemetry {
    pub name: String,
    pub up_kbps: f32,
    pub down_kbps: f32,
    pub active: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SystemTelemetryPayload {
    pub cpu_percent: f32,
    pub ram_used_gb: f32,
    pub ram_total_gb: f32,
    pub ram_percent: f32,
    pub gpu_percent: Option<f32>,
    pub disk_percent: f32,
    pub network_up_kbps: f32,
    pub network_down_kbps: f32,
    pub uptime_seconds: u64,
    #[serde(default)]
    pub cpu_per_core: Vec<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu_clock_mhz: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu_temp_c: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gpu_vram_used_mb: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gpu_vram_total_mb: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gpu_clock_mhz: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gpu_temp_c: Option<f32>,
    #[serde(default)]
    pub ram_available_gb: f32,
    #[serde(default)]
    pub disk_read_kbps: f32,
    #[serde(default)]
    pub disk_write_kbps: f32,
    #[serde(default)]
    pub disks: Vec<DiskDriveTelemetry>,
    #[serde(default)]
    pub network_adapters: Vec<NetworkAdapterTelemetry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub battery_percent: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub battery_charging: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub power_plugged_in: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MicLevelPayload {
    pub level: f32,
    pub peak: f32,
    pub muted: bool,
    pub speaking: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PerUserAudioParticipant {
    pub provider: String,
    pub user_id: String,
    pub display_name: String,
    pub volume_percent: f32,
    pub muted: bool,
    pub deafened: bool,
    pub speaking: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiscordMixerStatePayload {
    pub connected: bool,
    pub authorized: bool,
    pub fallback_mode: bool,
    pub status_message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_name: Option<String>,
    pub participants: Vec<PerUserAudioParticipant>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RequestDiscordMixerPayload {
    pub open: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetDiscordUserVolumePayload {
    pub provider: String,
    pub user_id: String,
    pub volume_percent: f32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetDiscordUserMutePayload {
    pub provider: String,
    pub user_id: String,
    pub muted: bool,
    #[serde(default)]
    pub deafened: Option<bool>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalKind {
    Pairing,
    Script,
    Macro,
    ConfigImport,
    Integration,
    Toast,
    UacNotice,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecision {
    Approve,
    Deny,
    Dismiss,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRequestPayload {
    pub request_id: String,
    pub source_app: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub kind: ApprovalKind,
    pub timestamp_epoch_ms: u64,
    pub expires_at_epoch_ms: u64,
    pub elevated_only: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalResponsePayload {
    pub request_id: String,
    pub decision: ApprovalDecision,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalResolvedPayload {
    pub request_id: String,
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AudioSessionInfo {
    pub id: String,
    pub name: String,
    pub exe_name: String,
    pub pid: u32,
    pub volume: f32,
    pub muted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MediaTrackInfo {
    pub title: String,
    pub artist: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_name: Option<String>,
    pub is_playing: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AudioDataFlow {
    Render,
    Capture,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AudioDeviceInfo {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AudioMixerStatePayload {
    pub master_volume: f32,
    pub master_muted: bool,
    pub mic_volume: f32,
    pub mic_muted: bool,
    pub sessions: Vec<AudioSessionInfo>,
    #[serde(default)]
    pub output_devices: Vec<AudioDeviceInfo>,
    #[serde(default)]
    pub input_devices: Vec<AudioDeviceInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media: Option<MediaTrackInfo>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetDefaultAudioDevicePayload {
    pub device_id: String,
    pub data_flow: AudioDataFlow,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RequestAudioMixerPayload {
    pub open: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SetAppVolumePayload {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub pid: Option<u32>,
    pub volume: f32,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SetAppMutePayload {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub pid: Option<u32>,
    pub muted: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SetMasterVolumePayload {
    #[serde(default)]
    pub target: Option<String>,
    #[serde(default)]
    pub volume: Option<f32>,
    #[serde(default)]
    pub muted: Option<bool>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MediaControlCommand {
    PlayPause,
    Next,
    Prev,
    Stop,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MediaControlPayload {
    pub command: MediaControlCommand,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ErrorPayload {
    pub code: String,
    pub message: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_and_action_envelopes_roundtrip() {
        let pair_req_json = serde_json::json!({
            "protocol_version": PROTOCOL_VERSION,
            "revision": 1,
            "message_id": "pair-1",
            "type": "PAIR_REQUEST",
            "payload": {
                "pin": "123456",
                "device_name": "iPhone 15"
            }
        });
        let env: ProtocolEnvelope = serde_json::from_value(pair_req_json).expect("deserialize");
        assert_eq!(env.message_type, MessageType::PairRequest);
        let req: PairRequestPayload = serde_json::from_value(env.payload).expect("payload");
        assert_eq!(req.pin.as_deref(), Some("123456"));
        assert_eq!(req.device_name.as_deref(), Some("iPhone 15"));

        let res_env = ProtocolEnvelope::pair_result(
            1,
            Some("pair-1".to_string()),
            &PairResultPayload {
                paired: true,
                device_id: Some("dev-1".to_string()),
                device_token: Some("tok-1".to_string()),
                device_name: Some("iPhone 15".to_string()),
                pc_id: Some("pc-1".to_string()),
                pc_name: Some("Studio PC".to_string()),
                host_public_key_sha256: Some("a".repeat(64)),
                security_version: Some(2),
                code: None,
                message: "Paired".to_string(),
            },
        );
        assert_eq!(res_env.message_type, MessageType::PairResult);
        let serialized = serde_json::to_string(&res_env).expect("serialize");
        assert!(serialized.contains("\"PAIR_RESULT\""));
    }
}

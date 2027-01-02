use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::Mutex;

use crate::config::{
    find_button_by_id, parse_keyboard_shortcut, validate_action, validate_audio_path,
    validate_http_url, validate_launch_target, validate_text_snippet, ActionConfig,
    ActionParameters, ActionTarget, ActionType, AudioPlaybackMode, DeckConfig, SequenceStep,
    SequenceStepAction, SystemControlKind, ValidatedLaunchTarget,
};
use crate::obs::ObsClient;
use crate::pairing::{constant_time_eq, hash_device_token, PairedDeviceStore};
use crate::protocol::{ActionRequestPayload, ActionResultPayload, ActionStatus};
use crate::soundboard::{normalize_audio_key, SoundboardManager};

const DEDUP_MAX_ENTRIES: usize = 4096;
const DEDUP_TTL: Duration = Duration::from_secs(24 * 60 * 60);

/// Authentication boundary for a WebSocket client session bound to the paired
/// device store. Validates both session authorization and per-action `device_token`.
#[derive(Debug, Clone)]
pub struct DeviceSession {
    pub device_id: String,
    pub device_name: String,
    pub authorized: bool,
    pub token_hash: Option<String>,
}

impl DeviceSession {
    pub fn unpaired(session_id: impl Into<String>) -> Self {
        Self {
            device_id: session_id.into(),
            device_name: "Unpaired Client".to_string(),
            authorized: false,
            token_hash: None,
        }
    }

    pub fn paired(
        device_id: impl Into<String>,
        device_name: impl Into<String>,
        raw_token: &str,
    ) -> Self {
        Self {
            device_id: device_id.into(),
            device_name: device_name.into(),
            authorized: true,
            token_hash: Some(hash_device_token(raw_token)),
        }
    }

    pub fn revoke(&mut self) {
        self.authorized = false;
        self.token_hash = None;
    }

    pub fn can_execute_actions(&self) -> bool {
        self.authorized && self.token_hash.is_some()
    }

    /// Verifies that the session is paired, `presented_token` matches this session's
    /// bound token hash, and the device has not been revoked in `PairedDeviceStore`.
    pub async fn validate_action_token(
        &self,
        presented_token: &str,
        device_store: &PairedDeviceStore,
    ) -> Result<(), String> {
        if !self.can_execute_actions() {
            return Err(format!(
                "Device '{}' is not paired to execute host actions",
                self.device_id
            ));
        }

        let trimmed = presented_token.trim();
        if trimmed.is_empty() {
            return Err("Missing device_token in ACTION_REQUEST".to_string());
        }

        let Some(expected_hash) = self.token_hash.as_deref() else {
            return Err("Session has no active device token".to_string());
        };
        let presented_hash = hash_device_token(trimmed);
        if !constant_time_eq(expected_hash.as_bytes(), presented_hash.as_bytes()) {
            return Err("ACTION_REQUEST device_token does not match paired session".to_string());
        }

        if !device_store
            .is_device_token_active(&self.device_id, trimmed)
            .await
        {
            return Err(format!(
                "Device '{}' ({}) has been revoked on host",
                self.device_name, self.device_id
            ));
        }

        Ok(())
    }
}

pub fn build_rejected_action_result(
    request_message_id: &str,
    req: &ActionRequestPayload,
    code: &str,
    message: impl Into<String>,
    deduplicated: bool,
) -> ActionResultPayload {
    ActionResultPayload {
        request_message_id: request_message_id.to_string(),
        button_id: req.button_id.clone(),
        action_id: req.action_id.clone(),
        status: ActionStatus::Rejected,
        code: Some(code.to_string()),
        message: message.into(),
        deduplicated,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActionFingerprint {
    pub button_id: String,
    pub action_id: String,
    pub source_revision: u64,
}

impl ActionFingerprint {
    pub fn from_request(req: &ActionRequestPayload) -> Self {
        Self {
            button_id: req.button_id.clone(),
            action_id: req.action_id.clone(),
            source_revision: req.source_revision,
        }
    }
}

#[derive(Debug, Clone)]
enum DedupState {
    InFlight,
    Completed(ActionResultPayload),
}

#[derive(Debug, Clone)]
struct DedupEntry {
    fingerprint: ActionFingerprint,
    state: DedupState,
    recorded_at: Instant,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BeginOutcome {
    Proceed,
    Cached(ActionResultPayload),
    InFlight,
    Conflict,
}

/// Bounded idempotency cache keyed by `message_id` so duplicate WebSocket
/// frames or mobile retries never double-fire host actions.
#[derive(Default)]
pub struct ActionDeduplicator {
    inner: Mutex<DedupInner>,
}

#[derive(Default)]
struct DedupInner {
    entries: HashMap<String, DedupEntry>,
    order: VecDeque<(String, Instant)>,
}

impl ActionDeduplicator {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub async fn begin_request(
        &self,
        message_id: &str,
        fingerprint: ActionFingerprint,
    ) -> BeginOutcome {
        let mut inner = self.inner.lock().await;
        let now = Instant::now();
        inner.prune(now);

        if let Some(existing) = inner.entries.get(message_id) {
            if existing.fingerprint != fingerprint {
                return BeginOutcome::Conflict;
            }
            return match &existing.state {
                DedupState::InFlight => BeginOutcome::InFlight,
                DedupState::Completed(result) => {
                    let mut cached = result.clone();
                    cached.deduplicated = true;
                    BeginOutcome::Cached(cached)
                }
            };
        }

        if inner.entries.len() >= DEDUP_MAX_ENTRIES {
            while inner.entries.len() >= DEDUP_MAX_ENTRIES {
                let Some((oldest_id, _)) = inner.order.pop_front() else {
                    break;
                };
                inner.entries.remove(&oldest_id);
            }
        }

        inner.entries.insert(
            message_id.to_string(),
            DedupEntry {
                fingerprint,
                state: DedupState::InFlight,
                recorded_at: now,
            },
        );
        inner.order.push_back((message_id.to_string(), now));
        BeginOutcome::Proceed
    }

    pub async fn complete_request(&self, message_id: &str, result: ActionResultPayload) {
        let mut inner = self.inner.lock().await;
        if let Some(entry) = inner.entries.get_mut(message_id) {
            entry.state = DedupState::Completed(result);
        }
    }
}

impl DedupInner {
    fn prune(&mut self, now: Instant) {
        while let Some((front_id, recorded_at)) = self.order.front() {
            if now.duration_since(*recorded_at) <= DEDUP_TTL {
                break;
            }
            let id = front_id.clone();
            self.order.pop_front();
            if let Some(entry) = self.entries.get(&id) {
                if now.duration_since(entry.recorded_at) > DEDUP_TTL {
                    self.entries.remove(&id);
                }
            }
        }
    }
}

fn validate_action_request_preamble<'a>(
    session: &DeviceSession,
    config: &'a DeckConfig,
    req: &ActionRequestPayload,
    request_message_id: &str,
) -> Result<&'a ActionConfig, Box<ActionResultPayload>> {
    let reject = |code: &str, message: String| {
        Box::new(ActionResultPayload {
            request_message_id: request_message_id.to_string(),
            button_id: req.button_id.clone(),
            action_id: req.action_id.clone(),
            status: ActionStatus::Rejected,
            code: Some(code.to_string()),
            message,
            deduplicated: false,
        })
    };

    if !session.can_execute_actions() {
        return Err(reject(
            "unauthorized",
            format!(
                "Device '{}' is not authorized to execute host actions",
                session.device_id
            ),
        ));
    }

    if req.source_revision != config.revision {
        return Err(reject(
            "revision_mismatch",
            format!(
                "Stale action revision {} (host is at r{})",
                req.source_revision, config.revision
            ),
        ));
    }

    let Some(button) = find_button_by_id(config, &req.button_id) else {
        return Err(reject(
            "button_not_found",
            format!(
                "Button '{}' does not exist in active configuration",
                req.button_id
            ),
        ));
    };

    let matches_primary = button.action_id.as_deref() == Some(req.action_id.as_str());
    let matches_secondary = button.secondary_action_id.as_deref() == Some(req.action_id.as_str());
    if !matches_primary && !matches_secondary {
        return Err(reject(
            "action_mismatch",
            format!(
                "Button '{}' is not bound to action '{}'",
                req.button_id, req.action_id
            ),
        ));
    }

    let Some(action) = config.actions.iter().find(|a| a.id == req.action_id) else {
        return Err(reject(
            "action_not_found",
            format!("Action '{}' does not exist", req.action_id),
        ));
    };

    if !action.enabled {
        return Err(reject(
            "action_disabled",
            format!("Action '{}' is currently disabled", action.id),
        ));
    }

    if action.action_type == ActionType::Folder {
        return Err(reject(
            "folder_not_executable",
            format!("Folder '{}' is navigated locally on the client", action.id),
        ));
    }

    if action.action_type == ActionType::SystemMonitor
        || action.action_type == ActionType::DiscordMixer
        || action.action_type == ActionType::ApprovalRelay
    {
        return Err(reject(
            "client_local_tile",
            format!(
                "Action '{}' is rendered/handled directly on the client",
                action.id
            ),
        ));
    }

    if action.target != ActionTarget::WindowsHost {
        return Err(reject(
            "invalid_target",
            format!("Action '{}' is not targeted at windows_host", action.id),
        ));
    }

    if let Err(err) = validate_action(action) {
        return Err(reject("allowlist_rejected", err));
    }

    Ok(action)
}

fn build_execution_result(
    request_message_id: &str,
    req: &ActionRequestPayload,
    outcome: Result<String, String>,
) -> ActionResultPayload {
    match outcome {
        Ok(message) => ActionResultPayload {
            request_message_id: request_message_id.to_string(),
            button_id: req.button_id.clone(),
            action_id: req.action_id.clone(),
            status: ActionStatus::Succeeded,
            code: None,
            message,
            deduplicated: false,
        },
        Err(message) => {
            append_log(
                "action",
                &format!(
                    "Action '{}' (button '{}', req '{}') failed: {message}",
                    req.action_id, req.button_id, request_message_id
                ),
            );
            ActionResultPayload {
                request_message_id: request_message_id.to_string(),
                button_id: req.button_id.clone(),
                action_id: req.action_id.clone(),
                status: ActionStatus::Failed,
                code: Some("execution_failed".to_string()),
                message,
                deduplicated: false,
            }
        }
    }
}

/// Validates the incoming `ACTION_REQUEST` against the session, current revision,
/// authoritative `DeckConfig`, and strict Rust allowlist before executing.
#[cfg(test)]
pub fn validate_and_execute_action(
    session: &DeviceSession,
    config: &DeckConfig,
    req: &ActionRequestPayload,
    request_message_id: &str,
) -> ActionResultPayload {
    validate_and_execute_with_runner(
        session,
        config,
        req,
        request_message_id,
        execute_allowlisted,
    )
}

#[cfg(test)]
fn validate_and_execute_with_runner<F>(
    session: &DeviceSession,
    config: &DeckConfig,
    req: &ActionRequestPayload,
    request_message_id: &str,
    runner: F,
) -> ActionResultPayload
where
    F: FnOnce(&ActionConfig, u64) -> Result<String, String>,
{
    let action = match validate_action_request_preamble(session, config, req, request_message_id) {
        Ok(a) => a,
        Err(rejected) => return *rejected,
    };

    build_execution_result(request_message_id, req, runner(action, config.revision))
}

/// Async action dispatcher supporting background sequential execution (`ActionType::Sequence`),
/// `ActionType::Toggle`, `ActionType::Soundboard` / `StopAudio`, and OBS WebSocket v5 commands.
pub async fn validate_and_execute_action_async(
    session: &DeviceSession,
    config: &DeckConfig,
    req: &ActionRequestPayload,
    request_message_id: &str,
    obs: Option<&Arc<ObsClient>>,
    soundboard: Option<&Arc<SoundboardManager>>,
    toggle_index: usize,
) -> ActionResultPayload {
    let action = match validate_action_request_preamble(session, config, req, request_message_id) {
        Ok(a) => a.clone(),
        Err(rejected) => return *rejected,
    };

    let revision = config.revision;
    let outcome = execute_allowlisted_async(
        action,
        revision,
        obs.cloned(),
        soundboard.cloned(),
        Some(req.button_id.clone()),
        toggle_index,
    )
    .await;
    build_execution_result(request_message_id, req, outcome)
}

/// Validates a draft or saved host action against the strict Rust allowlist and executes it.
#[cfg(test)]
pub fn test_allowlisted_action(action: &ActionConfig, revision: u64) -> Result<String, String> {
    test_allowlisted_action_with_runner(action, revision, execute_allowlisted)
}

/// Async version of `test_allowlisted_action` supporting multi-step `sequence`, `toggle`, `soundboard`, and OBS actions.
pub async fn test_allowlisted_action_async(
    action: ActionConfig,
    revision: u64,
    obs: Option<Arc<ObsClient>>,
    soundboard: Option<Arc<SoundboardManager>>,
    button_id: Option<String>,
    toggle_index: usize,
) -> Result<String, String> {
    if action.action_type == ActionType::Folder {
        return Err("Folder keys navigate locally on the mobile deck".to_string());
    }
    if action.action_type == ActionType::SystemMonitor
        || action.action_type == ActionType::DiscordMixer
        || action.action_type == ActionType::ApprovalRelay
    {
        return Err("This tile is rendered and controlled directly on the mobile deck".to_string());
    }
    if action.target != ActionTarget::WindowsHost {
        return Err(format!(
            "Action '{}' is not targeted at windows_host",
            action.id
        ));
    }
    validate_action(&action)?;
    execute_allowlisted_async(action, revision, obs, soundboard, button_id, toggle_index).await
}

#[cfg(test)]
fn test_allowlisted_action_with_runner<F>(
    action: &ActionConfig,
    revision: u64,
    runner: F,
) -> Result<String, String>
where
    F: FnOnce(&ActionConfig, u64) -> Result<String, String>,
{
    if action.target != ActionTarget::WindowsHost {
        return Err(format!(
            "Action '{}' is not targeted at windows_host",
            action.id
        ));
    }
    validate_action(action)?;
    runner(action, revision)
}

fn sequence_step_label(action_type: ActionType) -> &'static str {
    match action_type {
        ActionType::HostPing => "host_ping",
        ActionType::OpenUrl => "open_url",
        ActionType::SystemControl => "system_control",
        ActionType::KeyboardShortcut => "keyboard_shortcut",
        ActionType::LaunchApp => "launch_app",
        ActionType::TypeText => "type_text",
        ActionType::TextSnippet => "text_snippet",
        ActionType::Soundboard => "soundboard",
        ActionType::StopAudio => "stop_audio",
        ActionType::Toggle => "toggle",
        ActionType::Sequence => "sequence",
        ActionType::Folder => "folder",
        ActionType::ObsToggleStream => "obs_toggle_stream",
        ActionType::ObsToggleRecord => "obs_toggle_record",
        ActionType::ObsSetScene => "obs_set_scene",
        ActionType::ObsToggleMute => "obs_toggle_mute",
        ActionType::SystemMonitor => "system_monitor",
        ActionType::ReactiveMic => "reactive_mic",
        ActionType::DiscordMixer => "discord_mixer",
        ActionType::ApprovalRelay => "approval_relay",
        ActionType::Webhook => "webhook",
        ActionType::RunScript => "run_script",
    }
}

fn is_obs_action_type(action_type: ActionType) -> bool {
    matches!(
        action_type,
        ActionType::ObsToggleStream
            | ActionType::ObsToggleRecord
            | ActionType::ObsSetScene
            | ActionType::ObsToggleMute
    )
}

fn is_audio_action_type(action_type: ActionType) -> bool {
    matches!(action_type, ActionType::Soundboard | ActionType::StopAudio)
}

async fn execute_single_leaf_async(
    action_type: ActionType,
    parameters: ActionParameters,
    revision: u64,
    obs: Option<Arc<ObsClient>>,
    soundboard: Option<Arc<SoundboardManager>>,
    button_id: Option<String>,
) -> Result<String, String> {
    if is_obs_action_type(action_type) {
        let client = obs.ok_or_else(|| "OBS Studio client is unavailable".to_string())?;
        return client.execute_leaf(action_type, &parameters).await;
    }

    if is_audio_action_type(action_type) {
        let mgr = soundboard.ok_or_else(|| "Soundboard audio engine is unavailable".to_string())?;
        return tokio::task::spawn_blocking(move || match action_type {
            ActionType::Soundboard => {
                let audio_path = parameters
                    .audio_path
                    .as_deref()
                    .ok_or_else(|| "Missing audio_path".to_string())?;
                let volume = parameters.volume.unwrap_or(100).min(100);
                let mode = parameters
                    .playback_mode
                    .unwrap_or(AudioPlaybackMode::Overlap);
                let key = button_id.unwrap_or_else(|| {
                    validate_audio_path(audio_path)
                        .map(|p| normalize_audio_key(&p))
                        .unwrap_or_else(|_| audio_path.to_ascii_lowercase())
                });
                mgr.play(audio_path, volume, mode, Some(&key))
            }
            ActionType::StopAudio => {
                let stopped = mgr.stop_all();
                Ok(if stopped == 0 {
                    "No active sounds playing".to_string()
                } else {
                    format!(
                        "Stopped {stopped} sound{}",
                        if stopped == 1 { "" } else { "s" }
                    )
                })
            }
            _ => unreachable!(),
        })
        .await
        .map_err(|err| format!("Soundboard task failed: {err}"))?;
    }

    tokio::task::spawn_blocking(move || execute_leaf_action(action_type, &parameters, revision))
        .await
        .map_err(|err| format!("Action task failed: {err}"))?
}

/// Executes a sequence of steps sequentially with `tokio::time::sleep` between steps,
/// aborting immediately and reporting which step failed if any step returns an error.
pub async fn execute_sequence_with_runner_async<F, Fut>(
    steps: &[SequenceStep],
    revision: u64,
    mut runner: F,
) -> Result<String, String>
where
    F: FnMut(usize, SequenceStepAction, u64) -> Fut,
    Fut: std::future::Future<Output = Result<String, String>>,
{
    if steps.is_empty() {
        return Err("Sequence contains no steps".to_string());
    }

    for (idx, step) in steps.iter().enumerate() {
        if let Err(err) = runner(idx, step.action.clone(), revision).await {
            return Err(format!(
                "Step {} ({}) failed: {err}",
                idx + 1,
                sequence_step_label(step.action.action_type)
            ));
        }

        if idx + 1 < steps.len() && step.delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(step.delay_ms as u64)).await;
        }
    }

    Ok(format!(
        "Sequence completed ({} step{})",
        steps.len(),
        if steps.len() == 1 { "" } else { "s" }
    ))
}

async fn execute_sequence_on_background_task(
    steps: Vec<SequenceStep>,
    revision: u64,
    obs: Option<Arc<ObsClient>>,
    soundboard: Option<Arc<SoundboardManager>>,
    button_id: Option<String>,
) -> Result<String, String> {
    tokio::spawn(async move {
        execute_sequence_with_runner_async(&steps, revision, |_idx, step_action, rev| {
            let obs_ref = obs.clone();
            let sb_ref = soundboard.clone();
            let btn_ref = button_id.clone();
            async move {
                execute_single_leaf_async(
                    step_action.action_type,
                    step_action.parameters,
                    rev,
                    obs_ref,
                    sb_ref,
                    btn_ref,
                )
                .await
            }
        })
        .await
    })
    .await
    .map_err(|err| format!("Sequence background task failed: {err}"))?
}

async fn execute_allowlisted_async(
    action: ActionConfig,
    revision: u64,
    obs: Option<Arc<ObsClient>>,
    soundboard: Option<Arc<SoundboardManager>>,
    button_id: Option<String>,
    toggle_index: usize,
) -> Result<String, String> {
    if action.action_type == ActionType::Sequence {
        let steps = action.parameters.steps.unwrap_or_default();
        return execute_sequence_on_background_task(steps, revision, obs, soundboard, button_id)
            .await;
    }

    if action.action_type == ActionType::Toggle {
        let states = action.parameters.states.unwrap_or_default();
        if states.is_empty() {
            return Err("Toggle action has no states configured".to_string());
        }
        let idx = toggle_index % states.len();
        let state = &states[idx];
        for (a_idx, sub) in state.actions.iter().enumerate() {
            if let Err(err) = execute_single_leaf_async(
                sub.action_type,
                sub.parameters.clone(),
                revision,
                obs.clone(),
                soundboard.clone(),
                button_id.clone(),
            )
            .await
            {
                return Err(format!(
                    "Toggle state '{}' action {} failed: {err}",
                    state.label,
                    a_idx + 1
                ));
            }
        }
        let next_idx = (idx + 1) % states.len();
        return Ok(format!(
            "{} ({}/{})",
            states[next_idx].label.trim(),
            next_idx + 1,
            states.len()
        ));
    }

    execute_single_leaf_async(
        action.action_type,
        action.parameters,
        revision,
        obs,
        soundboard,
        button_id,
    )
    .await
}

fn execute_leaf_action(
    action_type: ActionType,
    parameters: &ActionParameters,
    revision: u64,
) -> Result<String, String> {
    match action_type {
        ActionType::HostPing => Ok(format!("Host reachable (r{revision})")),
        ActionType::OpenUrl => {
            let url = parameters
                .url
                .as_deref()
                .ok_or_else(|| "Missing URL".to_string())?;
            validate_http_url(url)?;
            platform::open_url(url)?;
            Ok(format!("Opened {url}"))
        }
        ActionType::SystemControl => {
            let control = parameters
                .control
                .ok_or_else(|| "Missing system control operation".to_string())?;
            platform::send_system_control(control)
        }
        ActionType::KeyboardShortcut => {
            let raw = parameters
                .shortcut
                .as_deref()
                .ok_or_else(|| "Missing keyboard shortcut".to_string())?;
            let tokens = parse_keyboard_shortcut(raw)?;
            platform::send_keyboard_shortcut(&tokens)?;
            Ok(format!("Sent {}", tokens.join("+")))
        }
        ActionType::LaunchApp => {
            let app_path = parameters
                .app_path
                .as_deref()
                .ok_or_else(|| "Missing application path".to_string())?;
            let target = validate_launch_target(app_path)?;
            platform::launch_target(&target)?;
            let name = match &target {
                ValidatedLaunchTarget::Executable { path, .. } => path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("application")
                    .to_string(),
                ValidatedLaunchTarget::Uri(uri) => {
                    if let Some(rest) = uri.strip_prefix("shell:AppsFolder\\") {
                        rest.to_string()
                    } else if let Some((scheme, _)) = uri.split_once(':') {
                        scheme.to_string()
                    } else {
                        "application".to_string()
                    }
                }
            };
            Ok(format!("Launched {name}"))
        }
        ActionType::TypeText | ActionType::TextSnippet => {
            let text = parameters
                .text
                .as_deref()
                .ok_or_else(|| "Missing text snippet".to_string())?;
            validate_text_snippet(text)?;
            let press_enter = parameters.press_enter.unwrap_or(false);
            platform::type_text(text, press_enter)?;
            Ok(format!(
                "Typed {} chars{}",
                text.chars().count(),
                if press_enter { " + Enter" } else { "" }
            ))
        }
        ActionType::Soundboard | ActionType::StopAudio => {
            Err("Audio actions must be executed via SoundboardManager".to_string())
        }
        ActionType::Toggle => Err(
            "Toggle actions must be executed asynchronously via execute_allowlisted_async"
                .to_string(),
        ),
        ActionType::Sequence => Err(
            "Sequences must be executed asynchronously via execute_allowlisted_async".to_string(),
        ),
        ActionType::Folder => Err("Folder actions are handled on the client".to_string()),
        ActionType::ObsToggleStream
        | ActionType::ObsToggleRecord
        | ActionType::ObsSetScene
        | ActionType::ObsToggleMute => {
            Err("OBS actions must be executed asynchronously via ObsClient".to_string())
        }
        ActionType::SystemMonitor => {
            Err("System monitor tiles render live telemetry on the client".to_string())
        }
        ActionType::ReactiveMic => platform::send_system_control(SystemControlKind::MicMute),
        ActionType::DiscordMixer => {
            Err("Discord mixer tiles open the dedicated mixer page on the client".to_string())
        }
        ActionType::ApprovalRelay => {
            Err("Approval relay tiles open the approval queue on the client".to_string())
        }
        ActionType::Webhook => {
            let url = parameters
                .webhook_url
                .as_deref()
                .ok_or_else(|| "Missing webhook_url".to_string())?;
            validate_http_url(url)?;
            let method = parameters
                .webhook_method
                .unwrap_or(crate::config::WebhookMethod::Post);
            if let Some(headers) = parameters.webhook_headers.as_ref() {
                crate::config::validate_webhook_headers(headers)?;
            }
            if let Some(body) = parameters.webhook_body.as_deref() {
                crate::config::validate_webhook_body(body)?;
            }
            platform::execute_webhook(
                url.trim(),
                method,
                parameters.webhook_headers.as_ref(),
                parameters.webhook_body.as_deref(),
            )
        }
        ActionType::RunScript => {
            let script_path = parameters
                .script_path
                .as_deref()
                .ok_or_else(|| "Missing script_path".to_string())?;
            let path = crate::config::validate_script_path(script_path)?;
            if let Some(args) = parameters.script_args.as_deref() {
                crate::config::validate_script_args(args)?;
            }
            platform::run_script(&path, parameters.script_args.as_deref())
        }
    }
}

#[cfg(test)]
fn execute_allowlisted(action: &ActionConfig, revision: u64) -> Result<String, String> {
    execute_leaf_action(action.action_type, &action.parameters, revision)
}

pub fn pick_executable() -> Result<Option<String>, String> {
    platform::pick_executable()
}

pub fn pick_audio_file() -> Result<Option<String>, String> {
    platform::pick_audio_file()
}

pub fn pick_script_file() -> Result<Option<String>, String> {
    platform::pick_script_file()
}

pub fn send_system_control_sync(control: SystemControlKind) -> Result<String, String> {
    platform::send_system_control(control)
}

pub fn pick_open_json_file() -> Result<Option<String>, String> {
    platform::pick_open_json_file()
}

pub fn pick_save_json_file(default_name: &str) -> Result<Option<String>, String> {
    platform::pick_save_json_file(default_name)
}

pub fn extract_app_icon(app_path: &str) -> Result<String, String> {
    let target = validate_launch_target(app_path)?;
    let path = match target {
        ValidatedLaunchTarget::Executable { path, .. } => path,
        ValidatedLaunchTarget::Uri(_) => {
            return Err("Icon extraction is only supported for local .exe files".to_string());
        }
    };
    if !path.is_file() {
        return Err(format!(
            "Application executable not found: {}",
            path.display()
        ));
    }
    platform::extract_app_icon(&path)
}

pub fn extract_app_icon_rgba(path: &std::path::Path) -> Result<(u32, u32, Vec<u8>), String> {
    platform::extract_app_icon_rgba(path)
}

pub fn fetch_site_favicon(url: &str) -> Result<String, String> {
    validate_http_url(url)?;
    platform::fetch_site_favicon(url.trim())
}

pub fn is_default_microphone_muted() -> Option<bool> {
    platform::is_default_microphone_muted()
}

#[allow(dead_code)]
pub fn get_foreground_process_exe_name() -> Option<String> {
    platform::get_foreground_process_info().map(|(exe, _path)| exe)
}

pub fn redact_sensitive_text(input: &str) -> String {
    let mut out = input.to_string();

    // Redact query-string pin parameters (e.g. ?pin=123456 or &pin=123456).
    for prefix in ["?pin=", "&pin=", "pin="] {
        let mut search_from = 0usize;
        while let Some(rel) = out[search_from..].to_ascii_lowercase().find(prefix) {
            let start = search_from + rel;
            let val_start = start + prefix.len();
            // Avoid rewriting unrelated words like "spin=".
            if prefix == "pin=" && start > 0 {
                let prev = out.as_bytes()[start - 1];
                if prev.is_ascii_alphanumeric() || prev == b'_' {
                    search_from = val_start;
                    continue;
                }
            }
            let val_end = out[val_start..]
                .find(|c: char| !c.is_ascii_digit())
                .map_or(out.len(), |off| val_start + off);
            if val_end > val_start {
                out.replace_range(val_start..val_end, "[REDACTED]");
                search_from = val_start + "[REDACTED]".len();
            } else {
                search_from = val_start;
            }
        }
    }

    // Redact sensitive JSON string fields regardless of casing.
    const JSON_SECRET_KEYS: &[&str] = &[
        "device_token",
        "token_hash",
        "pairing_token",
        "pairingtoken",
        "token",
        "pin",
        "password",
        "secret",
        "authentication",
        "authorization",
        "private_key",
        "privatekey",
    ];
    for key in JSON_SECRET_KEYS {
        let needle = format!("\"{key}\"");
        let mut search_from = 0usize;
        while let Some(rel) = out[search_from..].to_ascii_lowercase().find(&needle) {
            let key_start = search_from + rel;
            let after_key = key_start + needle.len();
            let ws_end = out[after_key..]
                .find(|c: char| !c.is_ascii_whitespace())
                .map_or(out.len(), |off| after_key + off);
            if ws_end < out.len() && out.as_bytes()[ws_end] == b':' {
                let after_colon = ws_end + 1;
                let val_ws_end = out[after_colon..]
                    .find(|c: char| !c.is_ascii_whitespace())
                    .map_or(out.len(), |off| after_colon + off);
                if val_ws_end < out.len() && out.as_bytes()[val_ws_end] == b'"' {
                    let str_start = val_ws_end + 1;
                    let mut i = str_start;
                    let bytes = out.as_bytes();
                    while i < bytes.len() {
                        if bytes[i] == b'\\' && i + 1 < bytes.len() {
                            i += 2;
                            continue;
                        }
                        if bytes[i] == b'"' {
                            break;
                        }
                        i += 1;
                    }
                    if i < bytes.len() && bytes[i] == b'"' {
                        out.replace_range(str_start..i, "[REDACTED]");
                        search_from = str_start + "[REDACTED]".len() + 1;
                        continue;
                    }
                }
            }
            search_from = after_key;
        }
    }

    // Redact HTTP Bearer / Authorization header values.
    let mut auth_search = 0usize;
    while let Some(rel) = out[auth_search..].to_ascii_lowercase().find("bearer ") {
        let val_start = auth_search + rel + "bearer ".len();
        let val_end = out[val_start..]
            .find(|c: char| c.is_whitespace() || c == '"' || c == '\'' || c == ',' || c == ';')
            .map_or(out.len(), |off| val_start + off);
        if val_end > val_start && &out[val_start..val_end] != "[REDACTED]" {
            out.replace_range(val_start..val_end, "[REDACTED]");
            auth_search = val_start + "[REDACTED]".len();
        } else {
            auth_search = val_start;
        }
    }

    out
}

pub fn append_log(tag: &str, message: &str) {
    let redacted = redact_sensitive_text(message);
    platform::append_log(tag, &redacted);
}

pub fn read_diagnostic_log() -> Result<String, String> {
    platform::read_diagnostic_log()
}

pub fn install_panic_hook() {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "unknown location".to_string());
        let redacted = redact_sensitive_text(&info.to_string());
        append_log("panic", &format!("PANIC at {location}: {redacted}"));
        prev(info);
    }));
}

/// Returns true if `raw` parses as a shortcut containing exclusively media/volume
/// virtual keys (which should be sent globally without focusing any app window).
pub fn is_media_only_shortcut(raw: &str) -> bool {
    let Ok(tokens) = parse_keyboard_shortcut(raw) else {
        return false;
    };
    !tokens.is_empty()
        && tokens.iter().all(|tok| {
            matches!(
                tok.as_str(),
                "MEDIA_PLAY_PAUSE"
                    | "MEDIA_NEXT"
                    | "MEDIA_PREV"
                    | "MEDIA_STOP"
                    | "VOLUME_UP"
                    | "VOLUME_DOWN"
                    | "VOLUME_MUTE"
            )
        })
}

#[allow(dead_code)]
pub fn force_focus_window(hwnd: isize) -> Result<(), String> {
    platform::force_focus_window(hwnd)
}

pub fn focus_window_for_exe(exe_name: &str) -> Result<bool, String> {
    platform::focus_window_for_exe(exe_name)
}

pub fn get_foreground_process_info() -> Option<(String, String)> {
    platform::get_foreground_process_info()
}

pub fn is_excluded_system_app(exe_name: &str) -> bool {
    let lower = exe_name.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "textinputhost.exe"
            | "nvidia overlay.exe"
            | "nvidia share.exe"
            | "searchhost.exe"
            | "shellexperiencehost.exe"
            | "startmenuexperiencehost.exe"
            | "lockapp.exe"
            | "applicationframehost.exe"
            | "dwm.exe"
            | "systemsettings.exe"
            | "runtimebroker.exe"
            | "ctfmon.exe"
            | "pocketdeck-desktop.exe"
    )
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StoreAppInfo {
    pub name: String,
    pub app_id: String,
}

fn is_clutter_store_app(name: &str, app_id: &str) -> bool {
    let lower_name = name.trim().to_ascii_lowercase();
    let lower_id = app_id.trim().to_ascii_lowercase();
    if lower_name.is_empty() || lower_id.is_empty() {
        return true;
    }
    const BLOCKED_ID_PREFIXES: &[&str] = &[
        "microsoft.windows.shellexperiencehost",
        "microsoft.windows.startmenuexperiencehost",
        "microsoft.windows.search",
        "microsoft.lockapp",
        "microsoftwindows.client.cbs",
        "windows.immersivecontrolpanel",
        "microsoft.windows.cortana",
        "microsoft.windows.oobenetworkconnectionflow",
        "microsoft.windows.contentdeliverymanager",
        "microsoft.aad.brokerplugin",
        "microsoft.accountscontrol",
        "microsoft.creddialoghost",
        "microsoft.windows.cloudexperiencehost",
        "microsoft.windows.peopleexperiencehost",
        "com.pocketdeck.",
    ];
    if BLOCKED_ID_PREFIXES
        .iter()
        .any(|prefix| lower_id.starts_with(prefix))
    {
        return true;
    }
    if lower_id.contains("textinputhost")
        || lower_id.contains("runtimebroker")
        || lower_id.contains("nvidia overlay")
        || lower_id.contains("applicationframehost")
    {
        return true;
    }
    matches!(
        lower_name.as_str(),
        "pocketdeck" | "pocketdeck studio" | "settings" | "get help" | "tips"
    )
}

/// Parses `Get-StartApps | ConvertTo-Json -Compress` output (supports both array and single object).
pub fn parse_start_apps_json(raw: &str) -> Result<Vec<StoreAppInfo>, String> {
    let trimmed = raw.trim().trim_start_matches('\u{feff}');
    if trimmed.is_empty() || trimmed == "null" {
        return Ok(Vec::new());
    }
    let val: serde_json::Value = serde_json::from_str(trimmed)
        .map_err(|err| format!("Failed to parse StartApps JSON: {err}"))?;
    let items: Vec<&serde_json::Value> = match &val {
        serde_json::Value::Array(arr) => arr.iter().collect(),
        obj @ serde_json::Value::Object(_) => vec![obj],
        _ => return Ok(Vec::new()),
    };

    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for item in items {
        let name = item
            .get("Name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        let app_id = item
            .get("AppID")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if is_clutter_store_app(name, app_id) {
            continue;
        }
        let target_uri = format!("shell:AppsFolder\\{app_id}");
        if validate_launch_target(&target_uri).is_err() {
            continue;
        }
        let dedup_key = app_id.to_ascii_lowercase();
        if !seen.insert(dedup_key) {
            continue;
        }
        out.push(StoreAppInfo {
            name: name.to_string(),
            app_id: app_id.to_string(),
        });
    }
    out.sort_by_key(|a| a.name.to_ascii_lowercase());
    Ok(out)
}

pub fn list_store_apps() -> Result<Vec<StoreAppInfo>, String> {
    platform::list_store_apps()
}

pub fn enumerate_running_windowed_apps() -> Vec<(String, String)> {
    platform::enumerate_running_windowed_apps()
}

pub fn start_shortcut_recording(app: tauri::AppHandle) -> Result<(), String> {
    platform::start_shortcut_recording(app)
}

pub fn stop_shortcut_recording() {
    platform::stop_shortcut_recording();
}

#[cfg(any(target_os = "windows", test))]
fn parse_http_url_parts(raw: &str) -> Result<(bool, String, u16, String), String> {
    let trimmed = raw.trim();
    let (https, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        (true, r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        (false, r)
    } else {
        return Err("URL must start with https:// or http://".to_string());
    };

    let (authority, path_and_query) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    if authority.is_empty() {
        return Err("URL must include a host".to_string());
    }

    let default_port = if https { 443 } else { 80 };
    let (host, port) = if let Some(stripped) = authority.strip_prefix('[') {
        let close = stripped
            .find(']')
            .ok_or_else(|| "Invalid IPv6 host in URL".to_string())?;
        let host = &stripped[..close];
        let after = &stripped[close + 1..];
        let port = if let Some(port_str) = after.strip_prefix(':') {
            port_str
                .parse::<u16>()
                .map_err(|_| "Invalid port in URL".to_string())?
        } else {
            default_port
        };
        (host.to_string(), port)
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        let port = p
            .parse::<u16>()
            .map_err(|_| "Invalid port in URL".to_string())?;
        (h.to_string(), port)
    } else {
        (authority.to_string(), default_port)
    };

    if host.is_empty() {
        return Err("URL host cannot be empty".to_string());
    }
    let path = if path_and_query.is_empty() {
        "/".to_string()
    } else {
        path_and_query.to_string()
    };
    Ok((https, host, port, path))
}

#[cfg(any(target_os = "windows", test))]
fn extract_attr_value(tag: &str, attr_name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let mut search_from = 0usize;
    while let Some(rel_idx) = lower[search_from..].find(attr_name) {
        let idx = search_from + rel_idx;
        let before_ok = idx == 0 || !lower.as_bytes()[idx - 1].is_ascii_alphanumeric();
        let after_pos = idx + attr_name.len();
        if !before_ok {
            search_from = after_pos;
            continue;
        }
        let rest = tag[after_pos..].trim_start();
        if let Some(after_eq) = rest.strip_prefix('=') {
            let val_part = after_eq.trim_start();
            if let Some(quote) = val_part.chars().next().filter(|c| *c == '"' || *c == '\'') {
                let inner = &val_part[1..];
                if let Some(end) = inner.find(quote) {
                    return Some(inner[..end].trim().to_string());
                }
            } else {
                let end = val_part
                    .find(|c: char| c.is_whitespace() || c == '>')
                    .unwrap_or(val_part.len());
                return Some(val_part[..end].trim().to_string());
            }
        }
        search_from = after_pos;
    }
    None
}

#[cfg(any(target_os = "windows", test))]
fn resolve_favicon_href(href: &str, page_url: &str) -> Option<String> {
    let trimmed = href.trim();
    if trimmed.is_empty() || trimmed.starts_with("data:") {
        return None;
    }
    if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        return Some(trimmed.to_string());
    }
    let (https, host, port, path) = parse_http_url_parts(page_url).ok()?;
    let scheme = if https { "https" } else { "http" };
    let default_port = if https { 443 } else { 80 };
    let host_part = if host.contains(':') {
        format!("[{host}]")
    } else {
        host
    };
    let origin = if port == default_port {
        format!("{scheme}://{host_part}")
    } else {
        format!("{scheme}://{host_part}:{port}")
    };

    if let Some(proto_rel) = trimmed.strip_prefix("//") {
        return Some(format!("{scheme}://{proto_rel}"));
    }
    if trimmed.starts_with('/') {
        return Some(format!("{origin}{trimmed}"));
    }
    let base_dir = match path.rfind('/') {
        Some(idx) => &path[..=idx],
        None => "/",
    };
    Some(format!("{origin}{base_dir}{trimmed}"))
}

#[cfg(any(target_os = "windows", test))]
fn extract_favicon_candidates_from_html(html: &str, page_url: &str) -> Vec<String> {
    let mut candidates = Vec::new();
    let lower = html.to_ascii_lowercase();
    let mut cursor = 0usize;

    while let Some(rel_start) = lower[cursor..].find("<link") {
        let start = cursor + rel_start;
        let Some(rel_end) = lower[start..].find('>') else {
            break;
        };
        let end = start + rel_end + 1;
        let tag = &html[start..end];
        if let Some(rel_val) = extract_attr_value(tag, "rel") {
            let rel_lower = rel_val.to_ascii_lowercase();
            let is_icon = rel_lower
                .split_whitespace()
                .any(|tok| tok == "icon" || tok == "apple-touch-icon")
                || rel_lower.contains("shortcut icon");
            if is_icon {
                if let Some(href) = extract_attr_value(tag, "href") {
                    if let Some(resolved) = resolve_favicon_href(&href, page_url) {
                        if !candidates.contains(&resolved) {
                            candidates.push(resolved);
                        }
                    }
                }
            }
        }
        cursor = end;
    }

    if let Some(fallback) = resolve_favicon_href("/favicon.ico", page_url) {
        if !candidates.contains(&fallback) {
            candidates.push(fallback);
        }
    }
    candidates
}

#[cfg(any(target_os = "windows", test))]
fn detect_image_mime(bytes: &[u8], content_type: Option<&str>) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.starts_with(&[0x00, 0x00, 0x01, 0x00]) {
        return Some("image/x-icon");
    }
    if crate::config::is_safe_svg_bytes(bytes) {
        return Some("image/svg+xml");
    }
    let ct = content_type?.to_ascii_lowercase();
    if ct.contains("image/png") {
        Some("image/png")
    } else if ct.contains("image/jpeg") || ct.contains("image/jpg") {
        Some("image/jpeg")
    } else if ct.contains("image/webp") {
        Some("image/webp")
    } else if ct.contains("image/svg+xml") && crate::config::is_safe_svg_bytes(bytes) {
        Some("image/svg+xml")
    } else if ct.contains("image/x-icon") || ct.contains("image/vnd.microsoft.icon") {
        Some("image/x-icon")
    } else {
        None
    }
}

#[cfg(any(target_os = "windows", test))]
fn encode_rgba_png_data_url(width: u32, height: u32, rgba: &[u8]) -> Result<String, String> {
    use base64::Engine;

    let mut png_bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut png_bytes, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|err| format!("Failed to write PNG header: {err}"))?;
        writer
            .write_image_data(rgba)
            .map_err(|err| format!("Failed to encode PNG icon: {err}"))?;
    }
    let encoded = base64::engine::general_purpose::STANDARD.encode(&png_bytes);
    let data_url = format!("data:image/png;base64,{encoded}");
    crate::config::validate_button_icon(&data_url)?;
    Ok(data_url)
}

#[cfg(target_os = "windows")]
mod platform {
    use std::path::Path;
    use std::process::Command;

    use crate::config::validate_app_path;

    use super::SystemControlKind;

    const INPUT_KEYBOARD: u32 = 1;
    const KEYEVENTF_EXTENDEDKEY: u32 = 0x0001;
    const KEYEVENTF_KEYUP: u32 = 0x0002;
    const KEYEVENTF_UNICODE: u32 = 0x0004;
    const SW_SHOWNORMAL: i32 = 1;
    const OFN_NOCHANGEDIR: u32 = 0x0000_0008;
    const OFN_PATHMUSTEXIST: u32 = 0x0000_0800;
    const OFN_FILEMUSTEXIST: u32 = 0x0000_1000;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct MouseInput {
        dx: i32,
        dy: i32,
        mouse_data: u32,
        dw_flags: u32,
        time: u32,
        dw_extra_info: usize,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct KeybdInput {
        w_vk: u16,
        w_scan: u16,
        dw_flags: u32,
        time: u32,
        dw_extra_info: usize,
    }

    #[repr(C)]
    union InputUnion {
        mi: MouseInput,
        ki: KeybdInput,
    }

    #[repr(C)]
    struct WinInput {
        r#type: u32,
        u: InputUnion,
    }

    #[repr(C)]
    struct OpenFileNameW {
        l_struct_size: u32,
        hwnd_owner: isize,
        h_instance: isize,
        lpstr_filter: *const u16,
        lpstr_custom_filter: *mut u16,
        n_max_custom_filter: u32,
        n_filter_index: u32,
        lpstr_file: *mut u16,
        n_max_file: u32,
        lpstr_file_title: *mut u16,
        n_max_file_title: u32,
        lpstr_initial_dir: *const u16,
        lpstr_title: *const u16,
        flags: u32,
        n_file_offset: u16,
        n_file_extension: u16,
        lpstr_def_ext: *const u16,
        l_cust_data: isize,
        lpfn_hook: usize,
        lp_template_name: *const u16,
        pv_reserved: *mut core::ffi::c_void,
        dw_reserved: u32,
        flags_ex: u32,
    }

    #[link(name = "user32")]
    extern "system" {
        fn SendInput(c_inputs: u32, p_inputs: *const WinInput, cb_size: i32) -> u32;
        fn MapVirtualKeyW(u_code: u32, u_map_type: u32) -> u32;
        fn GetDC(hwnd: isize) -> isize;
        fn ReleaseDC(hwnd: isize, hdc: isize) -> i32;
        fn DrawIconEx(
            hdc: isize,
            x_left: i32,
            y_top: i32,
            h_icon: isize,
            cx_width: i32,
            cy_width: i32,
            i_step_if_ani_cur: u32,
            hbr_flicker_free_draw: isize,
            di_flags: u32,
        ) -> i32;
        fn DestroyIcon(h_icon: isize) -> i32;
        fn PrivateExtractIconsW(
            sz_file_name: *const u16,
            n_icon_index: i32,
            cx_icon: i32,
            cy_icon: i32,
            phicon: *mut isize,
            piconid: *mut u32,
            n_icons: u32,
            flags: u32,
        ) -> u32;
        fn SetWindowsHookExW(
            id_hook: i32,
            lpfn: unsafe extern "system" fn(i32, usize, isize) -> isize,
            hmod: isize,
            dw_thread_id: u32,
        ) -> isize;
        fn UnhookWindowsHookEx(hhk: isize) -> i32;
        fn CallNextHookEx(hhk: isize, n_code: i32, w_param: usize, l_param: isize) -> isize;
        fn GetMessageW(
            lp_msg: *mut WinMsg,
            hwnd: isize,
            w_msg_filter_min: u32,
            w_msg_filter_max: u32,
        ) -> i32;
        fn TranslateMessage(lp_msg: *const WinMsg) -> i32;
        fn DispatchMessageW(lp_msg: *const WinMsg) -> isize;
        fn PostThreadMessageW(id_thread: u32, msg: u32, w_param: usize, l_param: isize) -> i32;
        fn SetTimer(hwnd: isize, n_id_event: usize, u_elapse: u32, lp_timer_func: usize) -> usize;
        fn KillTimer(hwnd: isize, u_id_event: usize) -> i32;
        fn GetForegroundWindow() -> isize;
        fn SetForegroundWindow(hwnd: isize) -> i32;
        fn ShowWindow(hwnd: isize, n_cmd_show: i32) -> i32;
        fn IsIconic(hwnd: isize) -> i32;
        fn BringWindowToTop(hwnd: isize) -> i32;
        fn AttachThreadInput(id_attach: u32, id_attach_to: u32, f_attach: i32) -> i32;
        fn GetWindowThreadProcessId(hwnd: isize, lpdw_process_id: *mut u32) -> u32;
        fn keybd_event(b_vk: u8, b_scan: u8, dw_flags: u32, dw_extra_info: usize);
        fn EnumWindows(
            lp_enum_func: unsafe extern "system" fn(isize, isize) -> i32,
            l_param: isize,
        ) -> i32;
        fn IsWindowVisible(hwnd: isize) -> i32;
        fn GetWindowTextLengthW(hwnd: isize) -> i32;
        fn GetWindowRect(hwnd: isize, lp_rect: *mut WinRect) -> i32;
        fn GetWindowLongW(hwnd: isize, n_index: i32) -> i32;
        fn GetWindow(hwnd: isize, u_cmd: u32) -> isize;
    }

    #[repr(C)]
    #[derive(Default)]
    struct WinRect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetLastError() -> u32;
        fn GetCurrentThreadId() -> u32;
        fn GetModuleHandleW(lp_module_name: *const u16) -> isize;
        fn OpenProcess(dw_desired_access: u32, b_inherit_handle: i32, dw_process_id: u32) -> isize;
        fn QueryFullProcessImageNameW(
            h_process: isize,
            dw_flags: u32,
            lp_exe_name: *mut u16,
            lpdw_size: *mut u32,
        ) -> i32;
        fn CloseHandle(h_object: isize) -> i32;
    }

    fn query_process_image_path(pid: u32) -> Option<String> {
        const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
        if pid == 0 {
            return None;
        }
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle == 0 {
            return None;
        }
        struct HandleGuard(isize);
        impl Drop for HandleGuard {
            fn drop(&mut self) {
                if self.0 != 0 {
                    unsafe { CloseHandle(self.0) };
                }
            }
        }
        let _guard = HandleGuard(handle);

        let mut buf = vec![0_u16; 1024];
        let mut len = buf.len() as u32;
        let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) };
        if ok == 0 || len == 0 {
            return None;
        }
        Some(String::from_utf16_lossy(&buf[..len as usize]))
    }

    pub fn get_foreground_process_info() -> Option<(String, String)> {
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd == 0 {
            return None;
        }
        let mut pid: u32 = 0;
        unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
        let full = query_process_image_path(pid)?;
        let exe = Path::new(&full)
            .file_name()
            .and_then(|n| n.to_str())
            .map(str::to_string)?;
        Some((exe, full))
    }

    pub fn force_focus_window(hwnd: isize) -> Result<(), String> {
        const SW_RESTORE: i32 = 9;
        if hwnd == 0 {
            let msg = "force_focus_window called with null hwnd".to_string();
            append_log("focus", &msg);
            return Err(msg);
        }

        unsafe {
            if IsIconic(hwnd) != 0 {
                ShowWindow(hwnd, SW_RESTORE);
            }

            let fg_hwnd = GetForegroundWindow();
            if fg_hwnd == hwnd {
                return Ok(());
            }

            let cur_tid = GetCurrentThreadId();
            let fg_tid = if fg_hwnd != 0 {
                let mut pid: u32 = 0;
                GetWindowThreadProcessId(fg_hwnd, &mut pid)
            } else {
                0
            };
            let target_tid = {
                let mut pid: u32 = 0;
                GetWindowThreadProcessId(hwnd, &mut pid)
            };

            let attached_fg =
                fg_tid != 0 && fg_tid != cur_tid && AttachThreadInput(cur_tid, fg_tid, 1) != 0;
            let attached_target = target_tid != 0
                && target_tid != cur_tid
                && target_tid != fg_tid
                && AttachThreadInput(cur_tid, target_tid, 1) != 0;

            let _ = BringWindowToTop(hwnd);
            let mut set_ok = SetForegroundWindow(hwnd);

            if attached_target {
                let _ = AttachThreadInput(cur_tid, target_tid, 0);
            }
            if attached_fg {
                let _ = AttachThreadInput(cur_tid, fg_tid, 0);
            }

            std::thread::sleep(std::time::Duration::from_millis(40));
            let mut actual_fg = GetForegroundWindow();
            if actual_fg != hwnd {
                // Fallback: zero-input keybd_event tap unlocks Windows foreground lock
                // for background processes when AttachThreadInput alone is denied.
                keybd_event(0, 0, 0, 0);
                let _ = BringWindowToTop(hwnd);
                set_ok = SetForegroundWindow(hwnd);
                std::thread::sleep(std::time::Duration::from_millis(40));
                actual_fg = GetForegroundWindow();
            }
            if actual_fg != hwnd {
                let win32_err = GetLastError();
                let msg = format!(
                    "force_focus_window failed: target_hwnd=0x{hwnd:X} actual_fg=0x{actual_fg:X} set_ok={set_ok} attached_fg={attached_fg} attached_target={attached_target} win32_err={win32_err}"
                );
                append_log("focus", &msg);
                return Err(msg);
            }
        }
        Ok(())
    }

    pub fn find_window_for_exe(exe_name: &str) -> Option<isize> {
        let want = exe_name.trim().to_ascii_lowercase();
        if want.is_empty() {
            return None;
        }
        struct SearchState {
            want_exe: String,
            found_hwnd: isize,
        }
        unsafe extern "system" fn enum_proc(hwnd: isize, l_param: isize) -> i32 {
            if IsWindowVisible(hwnd) == 0 || GetWindowTextLengthW(hwnd) <= 0 {
                return 1;
            }
            let mut pid: u32 = 0;
            GetWindowThreadProcessId(hwnd, &mut pid);
            if pid == 0 {
                return 1;
            }
            let state = &mut *(l_param as *mut SearchState);
            if let Some(full) = query_process_image_path(pid) {
                let matches = Path::new(&full)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|name| name.eq_ignore_ascii_case(&state.want_exe));
                if matches {
                    state.found_hwnd = hwnd;
                    return 0;
                }
            }
            1
        }
        let mut state = SearchState {
            want_exe: want,
            found_hwnd: 0,
        };
        unsafe {
            EnumWindows(enum_proc, (&mut state as *mut _) as isize);
        }
        if state.found_hwnd != 0 {
            Some(state.found_hwnd)
        } else {
            None
        }
    }

    pub fn focus_window_for_exe(exe_name: &str) -> Result<bool, String> {
        let Some(hwnd) = find_window_for_exe(exe_name) else {
            return Ok(false);
        };
        force_focus_window(hwnd)?;
        Ok(true)
    }

    pub fn enumerate_running_windowed_apps() -> Vec<(String, String)> {
        use std::collections::HashMap;
        const GWL_EXSTYLE: i32 = -20;
        const GW_OWNER: u32 = 4;
        const WS_EX_TOOLWINDOW: i32 = 0x0000_0080;
        const WS_EX_APPWINDOW: i32 = 0x0004_0000;

        unsafe extern "system" fn enum_proc(hwnd: isize, l_param: isize) -> i32 {
            if IsWindowVisible(hwnd) == 0 || GetWindowTextLengthW(hwnd) <= 0 {
                return 1;
            }
            let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE);
            let is_app_window = (ex_style & WS_EX_APPWINDOW) != 0;
            if !is_app_window
                && ((ex_style & WS_EX_TOOLWINDOW) != 0 || GetWindow(hwnd, GW_OWNER) != 0)
            {
                return 1;
            }
            let mut rect = WinRect::default();
            if GetWindowRect(hwnd, &mut rect) == 0
                || rect.right <= rect.left
                || rect.bottom <= rect.top
            {
                return 1;
            }
            let mut pid: u32 = 0;
            GetWindowThreadProcessId(hwnd, &mut pid);
            if pid == 0 {
                return 1;
            }
            let map = &mut *(l_param as *mut HashMap<String, (String, String)>);
            if let Some(full) = query_process_image_path(pid) {
                let exe_opt = Path::new(&full)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(|s| (s.to_ascii_lowercase(), s.to_string()));
                if let Some((lower, exe_name)) = exe_opt {
                    if lower.ends_with(".exe") && !super::is_excluded_system_app(&lower) {
                        map.entry(lower).or_insert((exe_name, full));
                    }
                }
            }
            1
        }
        let mut map: HashMap<String, (String, String)> = HashMap::new();
        unsafe {
            EnumWindows(enum_proc, (&mut map as *mut _) as isize);
        }
        let mut out: Vec<(String, String)> = map.into_values().collect();
        out.sort_by_key(|a| a.0.to_ascii_lowercase());
        out
    }

    #[link(name = "winhttp")]
    extern "system" {
        fn WinHttpOpen(
            psz_agent_w: *const u16,
            dw_access_type: u32,
            psz_proxy_w: *const u16,
            psz_proxy_bypass_w: *const u16,
            dw_flags: u32,
        ) -> *mut core::ffi::c_void;
        fn WinHttpSetTimeouts(
            h_internet: *mut core::ffi::c_void,
            n_resolve_timeout: i32,
            n_connect_timeout: i32,
            n_send_timeout: i32,
            n_receive_timeout: i32,
        ) -> i32;
        fn WinHttpConnect(
            h_session: *mut core::ffi::c_void,
            pswz_server_name: *const u16,
            n_server_port: u16,
            dw_reserved: u32,
        ) -> *mut core::ffi::c_void;
        fn WinHttpOpenRequest(
            h_connect: *mut core::ffi::c_void,
            pwsz_verb: *const u16,
            pwsz_object_name: *const u16,
            pwsz_version: *const u16,
            pwsz_referrer: *const u16,
            ppwsz_accept_types: *const *const u16,
            dw_flags: u32,
        ) -> *mut core::ffi::c_void;
        fn WinHttpSetOption(
            h_internet: *mut core::ffi::c_void,
            dw_option: u32,
            lp_buffer: *const core::ffi::c_void,
            dw_buffer_length: u32,
        ) -> i32;
        fn WinHttpSendRequest(
            h_request: *mut core::ffi::c_void,
            lpsz_headers: *const u16,
            dw_headers_length: u32,
            lp_optional: *mut core::ffi::c_void,
            dw_optional_length: u32,
            dw_total_length: u32,
            dw_context: usize,
        ) -> i32;
        fn WinHttpReceiveResponse(
            h_request: *mut core::ffi::c_void,
            lp_reserved: *mut core::ffi::c_void,
        ) -> i32;
        fn WinHttpQueryHeaders(
            h_request: *mut core::ffi::c_void,
            dw_info_level: u32,
            pwsz_name: *const u16,
            lp_buffer: *mut core::ffi::c_void,
            lpdw_buffer_length: *mut u32,
            lpdw_index: *mut u32,
        ) -> i32;
        fn WinHttpReadData(
            h_request: *mut core::ffi::c_void,
            lp_buffer: *mut core::ffi::c_void,
            dw_number_of_bytes_to_read: u32,
            lpdw_number_of_bytes_read: *mut u32,
        ) -> i32;
        fn WinHttpCloseHandle(h_internet: *mut core::ffi::c_void) -> i32;
    }

    #[link(name = "gdi32")]
    extern "system" {
        fn CreateCompatibleDC(hdc: isize) -> isize;
        fn DeleteDC(hdc: isize) -> i32;
        fn SelectObject(hdc: isize, h: isize) -> isize;
        fn DeleteObject(ho: isize) -> i32;
        fn CreateDIBSection(
            hdc: isize,
            pbmi: *const BitmapInfo,
            usage: u32,
            ppv_bits: *mut *mut u8,
            h_section: isize,
            offset: u32,
        ) -> isize;
        fn GdiFlush() -> i32;
    }

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: isize,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
        fn SHGetFileInfoW(
            psz_path: *const u16,
            dw_file_attributes: u32,
            psfi: *mut ShFileInfoW,
            cb_file_info: u32,
            u_flags: u32,
        ) -> usize;
    }

    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(pv_reserved: *mut core::ffi::c_void, dw_co_init: u32) -> i32;
        fn CoUninitialize();
        fn CoTaskMemFree(pv: *mut core::ffi::c_void);
        fn CoCreateInstance(
            rclsid: *const Guid,
            p_unk_outer: *mut core::ffi::c_void,
            dw_cls_context: u32,
            riid: *const Guid,
            ppv: *mut *mut core::ffi::c_void,
        ) -> i32;
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Guid {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }

    #[repr(C)]
    struct BitmapInfoHeader {
        bi_size: u32,
        bi_width: i32,
        bi_height: i32,
        bi_planes: u16,
        bi_bit_count: u16,
        bi_compression: u32,
        bi_size_image: u32,
        bi_x_pels_per_meter: i32,
        bi_y_pels_per_meter: i32,
        bi_clr_used: u32,
        bi_clr_important: u32,
    }

    #[repr(C)]
    struct BitmapInfo {
        bmi_header: BitmapInfoHeader,
        bmi_colors: [u32; 1],
    }

    #[repr(C)]
    struct ShFileInfoW {
        h_icon: isize,
        i_icon: i32,
        dw_attributes: u32,
        sz_display_name: [u16; 260],
        sz_type_name: [u16; 80],
    }

    #[repr(C)]
    struct WinPoint {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    struct WinMsg {
        hwnd: isize,
        message: u32,
        w_param: usize,
        l_param: isize,
        time: u32,
        pt: WinPoint,
    }

    #[repr(C)]
    struct KbdLlHookStruct {
        vk_code: u32,
        scan_code: u32,
        flags: u32,
        time: u32,
        dw_extra_info: usize,
    }

    #[link(name = "comdlg32")]
    extern "system" {
        fn GetOpenFileNameW(lpofn: *mut OpenFileNameW) -> i32;
        fn GetSaveFileNameW(lpofn: *mut OpenFileNameW) -> i32;
        fn CommDlgExtendedError() -> u32;
    }

    fn is_extended_vk(vk: u16) -> bool {
        matches!(vk, 0x21..=0x28 | 0x2C..=0x2E | 0x5B | 0x5C | 0xAD..=0xB3)
    }

    fn key_input(vk: u16, flags: u32) -> WinInput {
        const MAPVK_VK_TO_VSC: u32 = 0;
        let scan = if vk != 0 {
            unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) as u16 }
        } else {
            0
        };
        let ext = if vk != 0 && is_extended_vk(vk) {
            KEYEVENTF_EXTENDEDKEY
        } else {
            0
        };
        WinInput {
            r#type: INPUT_KEYBOARD,
            u: InputUnion {
                ki: KeybdInput {
                    w_vk: vk,
                    w_scan: scan,
                    dw_flags: flags | ext,
                    time: 0,
                    dw_extra_info: 0,
                },
            },
        }
    }

    fn unicode_input(scan: u16, flags: u32) -> WinInput {
        WinInput {
            r#type: INPUT_KEYBOARD,
            u: InputUnion {
                ki: KeybdInput {
                    w_vk: 0,
                    w_scan: scan,
                    dw_flags: flags,
                    time: 0,
                    dw_extra_info: 0,
                },
            },
        }
    }

    fn dispatch_inputs(inputs: &[WinInput]) -> Result<(), String> {
        if inputs.is_empty() {
            return Ok(());
        }
        let sent = unsafe {
            SendInput(
                inputs.len() as u32,
                inputs.as_ptr(),
                std::mem::size_of::<WinInput>() as i32,
            )
        };
        if sent != inputs.len() as u32 {
            let win32_err = unsafe { GetLastError() };
            let msg = format!(
                "Windows SendInput failed: sent {sent}/{} key events (win32_err={win32_err})",
                inputs.len()
            );
            append_log("input", &msg);
            return Err(msg);
        }
        Ok(())
    }

    pub fn open_url(url: &str) -> Result<(), String> {
        let op: Vec<u16> = "open\0".encode_utf16().collect();
        let target: Vec<u16> = url.encode_utf16().chain(std::iter::once(0)).collect();
        let res = unsafe {
            ShellExecuteW(
                0,
                op.as_ptr(),
                target.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        if res <= 32 {
            return Err(format!("ShellExecuteW failed with code {res}"));
        }
        Ok(())
    }

    const MAX_LOG_BYTES: u64 = 512 * 1024;
    static LOG_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn diagnostic_log_path() -> std::path::PathBuf {
        let base = std::env::var_os("APPDATA")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        base.join("PocketDeck").join("logs").join("pocketdeck.log")
    }

    pub fn append_log(tag: &str, message: &str) {
        use std::io::Write;
        let _guard = LOG_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let log_path = diagnostic_log_path();
        if let Some(log_dir) = log_path.parent() {
            if std::fs::create_dir_all(log_dir).is_err() {
                return;
            }
        }
        if let Ok(meta) = std::fs::metadata(&log_path) {
            if meta.len() >= MAX_LOG_BYTES {
                let backup = log_path.with_extension("log.1");
                let _ = std::fs::remove_file(&backup);
                let _ = std::fs::rename(&log_path, &backup);
            }
        }
        let secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let mut opts = std::fs::OpenOptions::new();
        opts.create(true).append(true);
        if let Ok(mut file) = opts.open(&log_path) {
            let _ = crate::config::restrict_file_to_current_user(&log_path);
            let safe_message = super::redact_sensitive_text(message);
            let _ = writeln!(file, "[{secs}] [{tag}] {safe_message}");
        }
    }

    pub fn read_diagnostic_log() -> Result<String, String> {
        let _guard = LOG_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let log_path = diagnostic_log_path();
        if !log_path.is_file() {
            return Ok(format!(
                "No diagnostic log entries yet.\nLog path: {}",
                log_path.display()
            ));
        }
        let mut out = String::new();
        let backup = log_path.with_extension("log.1");
        if backup.is_file() {
            if let Ok(prev) = std::fs::read_to_string(&backup) {
                let tail_start = prev
                    .char_indices()
                    .rev()
                    .nth(8000)
                    .map(|(idx, _)| idx)
                    .unwrap_or(0);
                if !prev.is_empty() {
                    out.push_str("--- Previous log (rotated) ---\n");
                    out.push_str(&prev[tail_start..]);
                    if !out.ends_with('\n') {
                        out.push('\n');
                    }
                    out.push_str("--- Current log ---\n");
                }
            }
        }
        let current = std::fs::read_to_string(&log_path)
            .map_err(|err| format!("Failed to read diagnostic log: {err}"))?;
        out.push_str(&current);
        Ok(out)
    }

    pub fn send_system_control(control: SystemControlKind) -> Result<String, String> {
        if control == SystemControlKind::MicMute {
            return toggle_default_microphone_mute();
        }
        let vk: u16 = match control {
            SystemControlKind::MuteToggle => 0xAD,     // VK_VOLUME_MUTE
            SystemControlKind::VolumeDown => 0xAE,     // VK_VOLUME_DOWN
            SystemControlKind::VolumeUp => 0xAF,       // VK_VOLUME_UP
            SystemControlKind::MediaNext => 0xB0,      // VK_MEDIA_NEXT_TRACK
            SystemControlKind::MediaPrev => 0xB1,      // VK_MEDIA_PREV_TRACK
            SystemControlKind::MediaStop => 0xB2,      // VK_MEDIA_STOP
            SystemControlKind::MediaPlayPause => 0xB3, // VK_MEDIA_PLAY_PAUSE
            SystemControlKind::MicMute => unreachable!(),
        };
        dispatch_inputs(&[
            key_input(vk, KEYEVENTF_EXTENDEDKEY),
            key_input(vk, KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP),
        ])?;
        Ok(format!("Executed {control:?}"))
    }

    struct ComObject(*mut *const usize);

    impl Drop for ComObject {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let vtbl = *self.0;
                    let release: unsafe extern "system" fn(*mut *const usize) -> u32 =
                        std::mem::transmute(*vtbl.add(2));
                    release(self.0);
                }
            }
        }
    }

    struct ComInitGuard(bool);

    impl Drop for ComInitGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    struct CoTaskMemStr(*mut u16);

    impl CoTaskMemStr {
        fn to_string_lossy(&self) -> Option<String> {
            if self.0.is_null() {
                return None;
            }
            unsafe {
                let mut len = 0usize;
                while *self.0.add(len) != 0 {
                    len += 1;
                }
                Some(String::from_utf16_lossy(std::slice::from_raw_parts(
                    self.0, len,
                )))
            }
        }
    }

    impl Drop for CoTaskMemStr {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CoTaskMemFree(self.0.cast()) };
            }
        }
    }

    struct CaptureAudioSession {
        // Release COM endpoint interfaces before CoUninitialize runs in `_com_guard`.
        volumes: Vec<ComObject>,
        _com_guard: ComInitGuard,
    }

    fn open_default_capture_endpoints() -> Result<CaptureAudioSession, String> {
        const COINIT_MULTITHREADED: u32 = 0x0;
        const CLSCTX_ALL: u32 = 0x17;
        const S_OK: i32 = 0;
        const S_FALSE: i32 = 1;
        const RPC_E_CHANGED_MODE: i32 = -2147417850; // 0x80010106
        const E_CAPTURE: u32 = 1;
        const E_CONSOLE: u32 = 0;
        const E_COMMUNICATIONS: u32 = 2;

        const CLSID_MM_DEVICE_ENUMERATOR: Guid = Guid {
            data1: 0xBCDE0395,
            data2: 0xE52F,
            data3: 0x467C,
            data4: [0x8E, 0x3D, 0xC4, 0x57, 0x92, 0x91, 0x69, 0x2E],
        };
        const IID_IMM_DEVICE_ENUMERATOR: Guid = Guid {
            data1: 0xA95664D2,
            data2: 0x9614,
            data3: 0x4F35,
            data4: [0xA7, 0x46, 0xDE, 0x8D, 0xB6, 0x36, 0x17, 0xE6],
        };
        const IID_IAUDIO_ENDPOINT_VOLUME: Guid = Guid {
            data1: 0x5CDF2C82,
            data2: 0x841E,
            data3: 0x4546,
            data4: [0x97, 0x22, 0x0C, 0xF7, 0x40, 0x78, 0x22, 0x9A],
        };

        let hr_init = unsafe { CoInitializeEx(std::ptr::null_mut(), COINIT_MULTITHREADED) };
        if hr_init != S_OK && hr_init != S_FALSE && hr_init != RPC_E_CHANGED_MODE {
            let msg = format!("COM initialization failed (HRESULT 0x{hr_init:08X})");
            append_log("audio_com", &msg);
            return Err(msg);
        }
        let com_guard = ComInitGuard(hr_init == S_OK || hr_init == S_FALSE);

        let mut enum_raw: *mut core::ffi::c_void = std::ptr::null_mut();
        let hr_enum = unsafe {
            CoCreateInstance(
                &CLSID_MM_DEVICE_ENUMERATOR,
                std::ptr::null_mut(),
                CLSCTX_ALL,
                &IID_IMM_DEVICE_ENUMERATOR,
                &mut enum_raw,
            )
        };
        if hr_enum < 0 || enum_raw.is_null() {
            let msg = format!("Failed to create MMDeviceEnumerator (HRESULT 0x{hr_enum:08X})");
            append_log("audio_com", &msg);
            return Err(msg);
        }
        let enumerator = ComObject(enum_raw.cast());

        let get_default_endpoint: unsafe extern "system" fn(
            *mut *const usize,
            u32,
            u32,
            *mut *mut core::ffi::c_void,
        ) -> i32 = unsafe { std::mem::transmute(*(*enumerator.0).add(4)) };

        let mut seen_ids: Vec<String> = Vec::new();
        let mut volumes: Vec<ComObject> = Vec::new();

        // Check eConsole first, then eCommunications so both physical and virtual
        // capture endpoints (e.g. AudioRelay) stay synchronized without split state.
        for role in [E_CONSOLE, E_COMMUNICATIONS] {
            let mut device_raw: *mut core::ffi::c_void = std::ptr::null_mut();
            let hr_dev =
                unsafe { get_default_endpoint(enumerator.0, E_CAPTURE, role, &mut device_raw) };
            if hr_dev < 0 || device_raw.is_null() {
                continue;
            }
            let device = ComObject(device_raw.cast());

            let get_id: unsafe extern "system" fn(*mut *const usize, *mut *mut u16) -> i32 =
                unsafe { std::mem::transmute(*(*device.0).add(5)) };
            let mut id_ptr: *mut u16 = std::ptr::null_mut();
            let hr_id = unsafe { get_id(device.0, &mut id_ptr) };
            let _id_guard = CoTaskMemStr(id_ptr);
            if hr_id >= 0 {
                if let Some(id) = _id_guard.to_string_lossy() {
                    if seen_ids.iter().any(|existing| existing == &id) {
                        continue;
                    }
                    seen_ids.push(id);
                }
            }

            let mut vol_raw: *mut core::ffi::c_void = std::ptr::null_mut();
            let activate: unsafe extern "system" fn(
                *mut *const usize,
                *const Guid,
                u32,
                *mut core::ffi::c_void,
                *mut *mut core::ffi::c_void,
            ) -> i32 = unsafe { std::mem::transmute(*(*device.0).add(3)) };

            let hr_act = unsafe {
                activate(
                    device.0,
                    &IID_IAUDIO_ENDPOINT_VOLUME,
                    CLSCTX_ALL,
                    std::ptr::null_mut(),
                    &mut vol_raw,
                )
            };
            if hr_act >= 0 && !vol_raw.is_null() {
                volumes.push(ComObject(vol_raw.cast()));
            }
        }

        if volumes.is_empty() {
            return Err("No active Windows capture microphone found".to_string());
        }

        Ok(CaptureAudioSession {
            volumes,
            _com_guard: com_guard,
        })
    }

    pub fn is_default_microphone_muted() -> Option<bool> {
        let session = open_default_capture_endpoints().ok()?;
        let primary = session.volumes.first()?;
        let get_mute: unsafe extern "system" fn(*mut *const usize, *mut i32) -> i32 =
            unsafe { std::mem::transmute(*(*primary.0).add(15)) };
        let mut muted: i32 = 0;
        let hr_get = unsafe { get_mute(primary.0, &mut muted) };
        if hr_get < 0 {
            return None;
        }
        Some(muted != 0)
    }

    pub fn toggle_default_microphone_mute() -> Result<String, String> {
        let session = open_default_capture_endpoints()?;
        let primary = session
            .volumes
            .first()
            .ok_or_else(|| "No active Windows capture microphone found".to_string())?;

        let get_mute: unsafe extern "system" fn(*mut *const usize, *mut i32) -> i32 =
            unsafe { std::mem::transmute(*(*primary.0).add(15)) };
        let mut muted: i32 = 0;
        let hr_get = unsafe { get_mute(primary.0, &mut muted) };
        if hr_get < 0 {
            let msg = format!("Failed to read microphone mute state (HRESULT 0x{hr_get:08X})");
            append_log("audio_com", &msg);
            return Err(msg);
        }

        let next_mute = if muted == 0 { 1 } else { 0 };
        let mut any_ok = false;
        let mut last_err: Option<String> = None;

        for volume in &session.volumes {
            let set_mute: unsafe extern "system" fn(*mut *const usize, i32, *const Guid) -> i32 =
                unsafe { std::mem::transmute(*(*volume.0).add(14)) };
            let hr_set = unsafe { set_mute(volume.0, next_mute, std::ptr::null()) };
            if hr_set >= 0 {
                any_ok = true;
            } else {
                let msg = format!("Failed to toggle microphone mute (HRESULT 0x{hr_set:08X})");
                append_log("audio_com", &msg);
                last_err = Some(msg);
            }
        }

        if !any_ok {
            return Err(last_err.unwrap_or_else(|| "Failed to toggle microphone mute".to_string()));
        }

        Ok(if next_mute != 0 {
            "Microphone muted".to_string()
        } else {
            "Microphone unmuted".to_string()
        })
    }

    pub fn send_keyboard_shortcut(tokens: &[String]) -> Result<(), String> {
        let mut vks = Vec::with_capacity(tokens.len());
        for token in tokens {
            let vk = token_to_vk(token)
                .ok_or_else(|| format!("Unsupported virtual key token: {token}"))?;
            vks.push(vk);
        }

        let mut inputs = Vec::with_capacity(vks.len() * 2);
        for &vk in &vks {
            inputs.push(key_input(vk, 0));
        }
        for &vk in vks.iter().rev() {
            inputs.push(key_input(vk, KEYEVENTF_KEYUP));
        }
        dispatch_inputs(&inputs)
    }

    fn token_to_vk(token: &str) -> Option<u16> {
        if token.len() == 1 {
            let b = token.as_bytes()[0];
            if b.is_ascii_uppercase() || b.is_ascii_digit() {
                return Some(b as u16);
            }
        }
        if let Some(num) = token.strip_prefix('F').and_then(|s| s.parse::<u16>().ok()) {
            if (1..=24).contains(&num) {
                return Some(0x70 + num - 1);
            }
        }
        Some(match token {
            "CTRL" => 0x11,
            "ALT" => 0x12,
            "SHIFT" => 0x10,
            "WIN" => 0x5B,
            "BACKSPACE" => 0x08,
            "TAB" => 0x09,
            "ENTER" => 0x0D,
            "ESC" | "ESCAPE" => 0x1B,
            "SPACE" => 0x20,
            "PAGEUP" => 0x21,
            "PAGEDOWN" => 0x22,
            "END" => 0x23,
            "HOME" => 0x24,
            "LEFT" => 0x25,
            "UP" => 0x26,
            "RIGHT" => 0x27,
            "DOWN" => 0x28,
            "INSERT" => 0x2D,
            "DELETE" => 0x2E,
            "PRINTSCREEN" => 0x2C,
            "PAUSE" => 0x13,
            "SEMICOLON" => 0xBA,
            "EQUAL" => 0xBB,
            "COMMA" => 0xBC,
            "MINUS" => 0xBD,
            "PERIOD" => 0xBE,
            "SLASH" => 0xBF,
            "BACKQUOTE" => 0xC0,
            "LBRACKET" => 0xDB,
            "BACKSLASH" => 0xDC,
            "RBRACKET" => 0xDD,
            "QUOTE" => 0xDE,
            "VOLUME_MUTE" => 0xAD,
            "VOLUME_DOWN" => 0xAE,
            "VOLUME_UP" => 0xAF,
            "MEDIA_NEXT" => 0xB0,
            "MEDIA_PREV" => 0xB1,
            "MEDIA_STOP" => 0xB2,
            "MEDIA_PLAY_PAUSE" => 0xB3,
            _ => return None,
        })
    }

    pub fn list_store_apps() -> Result<Vec<super::StoreAppInfo>, String> {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        let output = Command::new("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Get-StartApps | ConvertTo-Json -Compress",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|err| format!("Failed to run Get-StartApps: {err}"))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("Get-StartApps failed: {}", stderr.trim()));
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        super::parse_start_apps_json(&stdout)
    }

    pub fn launch_target(target: &crate::config::ValidatedLaunchTarget) -> Result<(), String> {
        match target {
            crate::config::ValidatedLaunchTarget::Executable { path, args } => {
                if !path.is_file() {
                    return Err(format!(
                        "Application executable not found: {}",
                        path.display()
                    ));
                }
                let is_exe = path
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"));
                if !is_exe {
                    return Err("Only .exe applications can be launched".to_string());
                }

                let mut cmd = Command::new(path);
                if !args.is_empty() {
                    cmd.args(args);
                }
                if let Some(parent) = path.parent() {
                    cmd.current_dir(parent);
                }
                cmd.spawn()
                    .map_err(|err| format!("Failed to launch {}: {err}", path.display()))?;
                Ok(())
            }
            crate::config::ValidatedLaunchTarget::Uri(uri) => {
                if uri.to_ascii_lowercase().starts_with("shell:appsfolder\\") {
                    Command::new("explorer.exe")
                        .arg(uri)
                        .spawn()
                        .map_err(|err| format!("Failed to launch Store app '{uri}': {err}"))?;
                    return Ok(());
                }
                let op: Vec<u16> = "open\0".encode_utf16().collect();
                let target_w: Vec<u16> = uri.encode_utf16().chain(std::iter::once(0)).collect();
                let res = unsafe {
                    ShellExecuteW(
                        0,
                        op.as_ptr(),
                        target_w.as_ptr(),
                        std::ptr::null(),
                        std::ptr::null(),
                        SW_SHOWNORMAL,
                    )
                };
                if res <= 32 {
                    return Err(format!("ShellExecuteW failed for '{uri}' with code {res}"));
                }
                Ok(())
            }
        }
    }

    fn build_type_text_inputs(text: &str, press_enter: bool) -> Vec<WinInput> {
        let mut inputs = Vec::with_capacity(text.len() * 2 + if press_enter { 2 } else { 0 });
        let mut chars = text.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch == '\r' {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                inputs.push(key_input(0x0D, 0));
                inputs.push(key_input(0x0D, KEYEVENTF_KEYUP));
                continue;
            }
            if ch == '\n' {
                inputs.push(key_input(0x0D, 0));
                inputs.push(key_input(0x0D, KEYEVENTF_KEYUP));
                continue;
            }
            if ch == '\t' {
                inputs.push(key_input(0x09, 0));
                inputs.push(key_input(0x09, KEYEVENTF_KEYUP));
                continue;
            }
            let mut utf16_buf = [0u16; 2];
            for &mut unit in ch.encode_utf16(&mut utf16_buf) {
                inputs.push(unicode_input(unit, KEYEVENTF_UNICODE));
                inputs.push(unicode_input(unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
            }
        }
        if press_enter {
            inputs.push(key_input(0x0D, 0));
            inputs.push(key_input(0x0D, KEYEVENTF_KEYUP));
        }
        inputs
    }

    pub fn type_text(text: &str, press_enter: bool) -> Result<(), String> {
        let inputs = build_type_text_inputs(text, press_enter);
        dispatch_inputs(&inputs)
    }

    fn run_file_dialog_w(
        save: bool,
        filter_str: &str,
        title_str: &str,
        initial_filename: &str,
        def_ext: Option<&str>,
        flags: u32,
    ) -> Result<Option<String>, String> {
        let filter: Vec<u16> = filter_str.encode_utf16().collect();
        let title: Vec<u16> = title_str.encode_utf16().collect();
        let def_ext_w: Option<Vec<u16>> =
            def_ext.map(|ext| ext.encode_utf16().chain(std::iter::once(0)).collect());
        let mut file_buffer = vec![0_u16; 32_768];
        if !initial_filename.is_empty() {
            for (dst, src) in file_buffer.iter_mut().zip(initial_filename.encode_utf16()) {
                *dst = src;
            }
        }

        let mut dialog = OpenFileNameW {
            l_struct_size: std::mem::size_of::<OpenFileNameW>() as u32,
            hwnd_owner: 0,
            h_instance: 0,
            lpstr_filter: filter.as_ptr(),
            lpstr_custom_filter: std::ptr::null_mut(),
            n_max_custom_filter: 0,
            n_filter_index: 1,
            lpstr_file: file_buffer.as_mut_ptr(),
            n_max_file: file_buffer.len() as u32,
            lpstr_file_title: std::ptr::null_mut(),
            n_max_file_title: 0,
            lpstr_initial_dir: std::ptr::null(),
            lpstr_title: title.as_ptr(),
            flags,
            n_file_offset: 0,
            n_file_extension: 0,
            lpstr_def_ext: def_ext_w.as_ref().map_or(std::ptr::null(), |v| v.as_ptr()),
            l_cust_data: 0,
            lpfn_hook: 0,
            lp_template_name: std::ptr::null(),
            pv_reserved: std::ptr::null_mut(),
            dw_reserved: 0,
            flags_ex: 0,
        };

        let selected = unsafe {
            if save {
                GetSaveFileNameW(&mut dialog)
            } else {
                GetOpenFileNameW(&mut dialog)
            }
        };
        if selected == 0 {
            let error_code = unsafe { CommDlgExtendedError() };
            if error_code == 0 {
                return Ok(None);
            }
            return Err(format!("Windows file dialog failed (error {error_code})"));
        }

        let end = file_buffer
            .iter()
            .position(|ch| *ch == 0)
            .unwrap_or(file_buffer.len());
        Ok(Some(String::from_utf16_lossy(&file_buffer[..end])))
    }

    pub fn pick_executable() -> Result<Option<String>, String> {
        let Some(selected_path) = run_file_dialog_w(
            false,
            "Applications (*.exe)\0*.exe\0All files (*.*)\0*.*\0\0",
            "Select an application executable\0",
            "",
            None,
            OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR,
        )?
        else {
            return Ok(None);
        };
        let validated = validate_app_path(&selected_path)?;
        if !validated.is_file() {
            return Err("Choose an existing Windows .exe application file".to_string());
        }
        Ok(Some(selected_path))
    }

    pub fn pick_audio_file() -> Result<Option<String>, String> {
        let Some(selected_path) = run_file_dialog_w(
            false,
            "Audio Files (*.mp3;*.wav;*.ogg)\0*.mp3;*.wav;*.ogg\0All files (*.*)\0*.*\0\0",
            "Select a soundboard audio clip\0",
            "",
            None,
            OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR,
        )?
        else {
            return Ok(None);
        };
        let validated = crate::config::validate_audio_path(&selected_path)?;
        if !validated.is_file() {
            return Err("Choose an existing .mp3, .wav, or .ogg audio file".to_string());
        }
        Ok(Some(selected_path))
    }

    pub fn pick_script_file() -> Result<Option<String>, String> {
        let Some(selected_path) = run_file_dialog_w(
            false,
            "Scripts (*.ps1;*.bat;*.py)\0*.ps1;*.bat;*.py\0All files (*.*)\0*.*\0\0",
            "Select a local script file\0",
            "",
            None,
            OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR,
        )?
        else {
            return Ok(None);
        };
        let validated = crate::config::validate_script_path(&selected_path)?;
        if !validated.is_file() {
            return Err("Choose an existing .ps1, .bat, or .py script file".to_string());
        }
        Ok(Some(selected_path))
    }

    fn split_args_safely(raw: &str) -> Vec<String> {
        let mut args = Vec::new();
        let mut cur = String::new();
        let mut in_quotes = false;
        let mut quote_char = '"';
        for ch in raw.chars() {
            if in_quotes {
                if ch == quote_char {
                    in_quotes = false;
                } else {
                    cur.push(ch);
                }
            } else if ch == '"' || ch == '\'' {
                in_quotes = true;
                quote_char = ch;
            } else if ch.is_whitespace() {
                if !cur.is_empty() {
                    args.push(std::mem::take(&mut cur));
                }
            } else {
                cur.push(ch);
            }
        }
        if !cur.is_empty() {
            args.push(cur);
        }
        args
    }

    pub fn run_script(path: &Path, args: Option<&str>) -> Result<String, String> {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        if !path.is_file() {
            return Err(format!("Script file not found: {}", path.display()));
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();

        let parsed_args = args
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(split_args_safely)
            .unwrap_or_default();

        let mut cmd = match ext.as_str() {
            "ps1" => {
                let mut c = Command::new("powershell.exe");
                c.arg("-NoProfile")
                    .arg("-NonInteractive")
                    .arg("-ExecutionPolicy")
                    .arg("Bypass")
                    .arg("-File")
                    .arg(path);
                for a in &parsed_args {
                    c.arg(a);
                }
                c
            }
            "bat" => {
                if let Some(raw_args) = args {
                    if raw_args.chars().any(|c| {
                        c.is_control()
                            || matches!(
                                c,
                                '&' | '|' | ';' | '<' | '>' | '`' | '^' | '%' | '!' | '"'
                            )
                    }) {
                        return Err(
                            "Batch script arguments must not contain cmd.exe metacharacters or quotes"
                                .to_string(),
                        );
                    }
                }
                let mut c = Command::new("cmd.exe");
                c.arg("/C").arg(path);
                for a in &parsed_args {
                    c.arg(a);
                }
                c
            }
            "py" => {
                let mut c = Command::new("python.exe");
                c.arg(path);
                for a in &parsed_args {
                    c.arg(a);
                }
                c
            }
            _ => return Err("Only .ps1, .bat, or .py scripts are supported".to_string()),
        };

        if let Some(parent) = path.parent() {
            cmd.current_dir(parent);
        }
        cmd.creation_flags(CREATE_NO_WINDOW)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|err| format!("Failed to start script {}: {err}", path.display()))?;

        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("script");
        Ok(format!("Executed {name}"))
    }

    pub fn execute_webhook(
        url: &str,
        method: crate::config::WebhookMethod,
        headers: Option<&std::collections::BTreeMap<String, String>>,
        body: Option<&str>,
    ) -> Result<String, String> {
        const WINHTTP_ACCESS_TYPE_DEFAULT_PROXY: u32 = 0;
        const WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY: u32 = 4;
        const WINHTTP_FLAG_SECURE: u32 = 0x0080_0000;
        const WINHTTP_QUERY_STATUS_CODE: u32 = 19;
        const WINHTTP_QUERY_FLAG_NUMBER: u32 = 0x2000_0000;

        struct HandleGuard(*mut core::ffi::c_void);
        impl Drop for HandleGuard {
            fn drop(&mut self) {
                if !self.0.is_null() {
                    unsafe { WinHttpCloseHandle(self.0) };
                }
            }
        }

        let (https, host, port, path) = super::parse_http_url_parts(url)?;
        let verb = match method {
            crate::config::WebhookMethod::Get => "GET",
            crate::config::WebhookMethod::Post => "POST",
            crate::config::WebhookMethod::Put => "PUT",
        };
        let agent_w: Vec<u16> = "PocketDeck/1.3.1\0".encode_utf16().collect();
        let mut session = unsafe {
            WinHttpOpen(
                agent_w.as_ptr(),
                WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                std::ptr::null(),
                std::ptr::null(),
                0,
            )
        };
        if session.is_null() {
            session = unsafe {
                WinHttpOpen(
                    agent_w.as_ptr(),
                    WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                    std::ptr::null(),
                    std::ptr::null(),
                    0,
                )
            };
        }
        if session.is_null() {
            return Err("Failed to initialize WinHTTP session".to_string());
        }
        let _session_guard = HandleGuard(session);
        unsafe {
            WinHttpSetTimeouts(session, 3500, 3500, 4000, 5000);
        }

        let host_w: Vec<u16> = host.encode_utf16().chain(std::iter::once(0)).collect();
        let conn = unsafe { WinHttpConnect(session, host_w.as_ptr(), port, 0) };
        if conn.is_null() {
            return Err(format!("Webhook failed to connect to {host}:{port}"));
        }
        let _conn_guard = HandleGuard(conn);

        let verb_w: Vec<u16> = verb.encode_utf16().chain(std::iter::once(0)).collect();
        let path_w: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
        let flags = if https { WINHTTP_FLAG_SECURE } else { 0 };
        let req = unsafe {
            WinHttpOpenRequest(
                conn,
                verb_w.as_ptr(),
                path_w.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                flags,
            )
        };
        if req.is_null() {
            return Err("Webhook failed to open HTTP request".to_string());
        }
        let _req_guard = HandleGuard(req);

        let body_bytes = match method {
            crate::config::WebhookMethod::Get => &[][..],
            _ => body.unwrap_or("").as_bytes(),
        };

        let mut header_lines = String::new();
        let mut has_content_type = false;
        if let Some(map) = headers {
            for (k, v) in map {
                if k.eq_ignore_ascii_case("content-type") {
                    has_content_type = true;
                }
                header_lines.push_str(k.trim());
                header_lines.push_str(": ");
                header_lines.push_str(v);
                header_lines.push_str("\r\n");
            }
        }
        if !body_bytes.is_empty() && !has_content_type {
            header_lines.push_str("Content-Type: application/json\r\n");
        }
        let headers_w: Vec<u16> = header_lines.encode_utf16().collect();
        let (headers_ptr, headers_len) = if headers_w.is_empty() {
            (std::ptr::null(), 0)
        } else {
            (headers_w.as_ptr(), headers_w.len() as u32)
        };

        let body_ptr = if body_bytes.is_empty() {
            std::ptr::null_mut()
        } else {
            body_bytes.as_ptr() as *mut core::ffi::c_void
        };
        let sent = unsafe {
            WinHttpSendRequest(
                req,
                headers_ptr,
                headers_len,
                body_ptr,
                body_bytes.len() as u32,
                body_bytes.len() as u32,
                0,
            )
        };
        if sent == 0 {
            return Err(format!("Webhook {verb} request failed to send"));
        }
        let recv = unsafe { WinHttpReceiveResponse(req, std::ptr::null_mut()) };
        if recv == 0 {
            return Err("Webhook did not receive a response".to_string());
        }

        let mut status_code: u32 = 0;
        let mut status_size: u32 = std::mem::size_of::<u32>() as u32;
        let ok_status = unsafe {
            WinHttpQueryHeaders(
                req,
                WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                std::ptr::null(),
                (&mut status_code as *mut u32).cast(),
                &mut status_size,
                std::ptr::null_mut(),
            )
        };
        if ok_status == 0 {
            return Err("Webhook could not read HTTP status code".to_string());
        }
        if !(200..300).contains(&status_code) {
            return Err(format!("Webhook returned HTTP {status_code}"));
        }
        Ok(format!("{verb} {host} → HTTP {status_code}"))
    }

    pub fn pick_open_json_file() -> Result<Option<String>, String> {
        run_file_dialog_w(
            false,
            "PocketDeck Profile (*.json)\0*.json\0All files (*.*)\0*.*\0\0",
            "Import PocketDeck Profile\0",
            "",
            Some("json"),
            OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR,
        )
    }

    pub fn pick_save_json_file(default_name: &str) -> Result<Option<String>, String> {
        const OFN_OVERWRITEPROMPT: u32 = 0x0000_0002;
        run_file_dialog_w(
            true,
            "PocketDeck Profile (*.json)\0*.json\0All files (*.*)\0*.*\0\0",
            "Export PocketDeck Profile\0",
            default_name,
            Some("json"),
            OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR,
        )
    }

    pub fn extract_app_icon_rgba(path: &Path) -> Result<(u32, u32, Vec<u8>), String> {
        const ICON_SIZE: i32 = 48;
        const DI_MASK: u32 = 0x0002;
        const DI_NORMAL: u32 = 0x0003;
        const SHGFI_ICON: u32 = 0x0000_0100;
        const SHGFI_LARGEICON: u32 = 0x0000_0000;

        let path_w: Vec<u16> = path
            .to_string_lossy()
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();

        let mut hicon: isize = 0;
        let mut icon_id: u32 = 0;
        let extracted = unsafe {
            PrivateExtractIconsW(
                path_w.as_ptr(),
                0,
                ICON_SIZE,
                ICON_SIZE,
                &mut hicon,
                &mut icon_id,
                1,
                0,
            )
        };

        if extracted == 0 || hicon == 0 {
            let mut shfi: ShFileInfoW = unsafe { std::mem::zeroed() };
            let res = unsafe {
                SHGetFileInfoW(
                    path_w.as_ptr(),
                    0,
                    &mut shfi,
                    std::mem::size_of::<ShFileInfoW>() as u32,
                    SHGFI_ICON | SHGFI_LARGEICON,
                )
            };
            if res == 0 || shfi.h_icon == 0 {
                return Err("Executable does not contain an extractable icon".to_string());
            }
            hicon = shfi.h_icon;
        }

        struct IconGuard(isize);
        impl Drop for IconGuard {
            fn drop(&mut self) {
                if self.0 != 0 {
                    unsafe {
                        DestroyIcon(self.0);
                    }
                }
            }
        }
        let _icon_guard = IconGuard(hicon);

        let rgba = render_hicon_to_rgba(hicon, ICON_SIZE, DI_NORMAL, DI_MASK)?;
        Ok((ICON_SIZE as u32, ICON_SIZE as u32, rgba))
    }

    pub fn extract_app_icon(path: &Path) -> Result<String, String> {
        let (w, h, rgba) = extract_app_icon_rgba(path)?;
        super::encode_rgba_png_data_url(w, h, &rgba)
    }

    fn render_hicon_to_rgba(
        hicon: isize,
        size: i32,
        di_normal: u32,
        di_mask: u32,
    ) -> Result<Vec<u8>, String> {
        let pixel_bytes = (size as usize) * (size as usize) * 4;
        let screen_dc = unsafe { GetDC(0) };
        let mem_dc = unsafe { CreateCompatibleDC(screen_dc) };
        if screen_dc != 0 {
            unsafe { ReleaseDC(0, screen_dc) };
        }
        if mem_dc == 0 {
            return Err("Failed to create compatible GDI device context".to_string());
        }

        struct DcGuard(isize);
        impl Drop for DcGuard {
            fn drop(&mut self) {
                if self.0 != 0 {
                    unsafe { DeleteDC(self.0) };
                }
            }
        }
        let _dc_guard = DcGuard(mem_dc);

        let bmi = BitmapInfo {
            bmi_header: BitmapInfoHeader {
                bi_size: std::mem::size_of::<BitmapInfoHeader>() as u32,
                bi_width: size,
                bi_height: -size,
                bi_planes: 1,
                bi_bit_count: 32,
                bi_compression: 0,
                bi_size_image: pixel_bytes as u32,
                bi_x_pels_per_meter: 0,
                bi_y_pels_per_meter: 0,
                bi_clr_used: 0,
                bi_clr_important: 0,
            },
            bmi_colors: [0],
        };

        let mut bits: *mut u8 = std::ptr::null_mut();
        let hbm = unsafe { CreateDIBSection(mem_dc, &bmi, 0, &mut bits, 0, 0) };
        if hbm == 0 || bits.is_null() {
            return Err("Failed to allocate GDI DIB section for app icon".to_string());
        }
        struct BitmapGuard(isize);
        impl Drop for BitmapGuard {
            fn drop(&mut self) {
                if self.0 != 0 {
                    unsafe { DeleteObject(self.0) };
                }
            }
        }
        let _bm_guard = BitmapGuard(hbm);

        let prev = unsafe { SelectObject(mem_dc, hbm) };
        unsafe {
            std::ptr::write_bytes(bits, 0, pixel_bytes);
            DrawIconEx(mem_dc, 0, 0, hicon, size, size, 0, 0, di_normal);
            GdiFlush();
        }
        let raw_bgra = unsafe { std::slice::from_raw_parts(bits, pixel_bytes) }.to_vec();

        let all_alpha_zero = raw_bgra.as_chunks::<4>().0.iter().all(|px| px[3] == 0);
        let mask_bgra = if all_alpha_zero {
            unsafe {
                std::ptr::write_bytes(bits, 0xFF, pixel_bytes);
                DrawIconEx(mem_dc, 0, 0, hicon, size, size, 0, 0, di_mask);
                GdiFlush();
            }
            Some(unsafe { std::slice::from_raw_parts(bits, pixel_bytes) }.to_vec())
        } else {
            None
        };

        unsafe { SelectObject(mem_dc, prev) };

        let mut rgba = Vec::with_capacity(pixel_bytes);
        if let Some(mask) = mask_bgra {
            for (px, mpx) in raw_bgra
                .as_chunks::<4>()
                .0
                .iter()
                .zip(mask.as_chunks::<4>().0)
            {
                let opaque = mpx[0] == 0 && mpx[1] == 0 && mpx[2] == 0;
                rgba.push(px[2]);
                rgba.push(px[1]);
                rgba.push(px[0]);
                rgba.push(if opaque { 255 } else { 0 });
            }
        } else {
            for px in raw_bgra.as_chunks::<4>().0 {
                rgba.push(px[2]);
                rgba.push(px[1]);
                rgba.push(px[0]);
                rgba.push(px[3]);
            }
        }
        Ok(rgba)
    }

    pub fn fetch_site_favicon(page_url: &str) -> Result<String, String> {
        use base64::Engine;

        let mut candidates = Vec::new();
        if let Ok((html_bytes, content_type)) = winhttp_get(page_url, 256 * 1024) {
            let is_html = content_type
                .as_deref()
                .is_none_or(|ct| ct.to_ascii_lowercase().contains("text/html"));
            if is_html {
                let html = String::from_utf8_lossy(&html_bytes);
                candidates = super::extract_favicon_candidates_from_html(&html, page_url);
            }
        }
        if candidates.is_empty() {
            if let Some(fallback) = super::resolve_favicon_href("/favicon.ico", page_url) {
                candidates.push(fallback);
            }
        }

        for candidate in candidates.into_iter().take(4) {
            let Ok((bytes, content_type)) = winhttp_get(&candidate, 96 * 1024) else {
                continue;
            };
            if bytes.is_empty() {
                continue;
            }
            let Some(mime) = super::detect_image_mime(&bytes, content_type.as_deref()) else {
                continue;
            };
            let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
            let data_url = format!("data:{mime};base64,{encoded}");
            if crate::config::validate_button_icon(&data_url).is_ok() {
                return Ok(data_url);
            }
        }

        Err("No valid favicon found for that website".to_string())
    }

    fn winhttp_get(url: &str, max_bytes: usize) -> Result<(Vec<u8>, Option<String>), String> {
        const WINHTTP_ACCESS_TYPE_DEFAULT_PROXY: u32 = 0;
        const WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY: u32 = 4;
        const WINHTTP_FLAG_SECURE: u32 = 0x0080_0000;
        const WINHTTP_OPTION_REDIRECT_POLICY: u32 = 88;
        const WINHTTP_OPTION_REDIRECT_POLICY_DISALLOW_HTTPS_TO_HTTP: u32 = 1;
        const WINHTTP_QUERY_CONTENT_TYPE: u32 = 1;
        const WINHTTP_QUERY_STATUS_CODE: u32 = 19;
        const WINHTTP_QUERY_FLAG_NUMBER: u32 = 0x2000_0000;

        struct HandleGuard(*mut core::ffi::c_void);
        impl Drop for HandleGuard {
            fn drop(&mut self) {
                if !self.0.is_null() {
                    unsafe { WinHttpCloseHandle(self.0) };
                }
            }
        }

        let (https, host, port, path) = super::parse_http_url_parts(url)?;
        let agent_w: Vec<u16> = "PocketDeck/1.0\0".encode_utf16().collect();
        let mut session = unsafe {
            WinHttpOpen(
                agent_w.as_ptr(),
                WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                std::ptr::null(),
                std::ptr::null(),
                0,
            )
        };
        if session.is_null() {
            session = unsafe {
                WinHttpOpen(
                    agent_w.as_ptr(),
                    WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                    std::ptr::null(),
                    std::ptr::null(),
                    0,
                )
            };
        }
        if session.is_null() {
            return Err("Failed to initialize WinHTTP session".to_string());
        }
        let _session_guard = HandleGuard(session);

        unsafe {
            WinHttpSetTimeouts(session, 3500, 3500, 3500, 4500);
        }

        let host_w: Vec<u16> = host.encode_utf16().chain(std::iter::once(0)).collect();
        let conn = unsafe { WinHttpConnect(session, host_w.as_ptr(), port, 0) };
        if conn.is_null() {
            return Err("WinHTTP failed to connect to host".to_string());
        }
        let _conn_guard = HandleGuard(conn);

        let verb_w: Vec<u16> = "GET\0".encode_utf16().collect();
        let path_w: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
        let flags = if https { WINHTTP_FLAG_SECURE } else { 0 };
        let req = unsafe {
            WinHttpOpenRequest(
                conn,
                verb_w.as_ptr(),
                path_w.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                flags,
            )
        };
        if req.is_null() {
            return Err("WinHTTP failed to create request".to_string());
        }
        let _req_guard = HandleGuard(req);

        let redirect_policy = WINHTTP_OPTION_REDIRECT_POLICY_DISALLOW_HTTPS_TO_HTTP;
        unsafe {
            WinHttpSetOption(
                req,
                WINHTTP_OPTION_REDIRECT_POLICY,
                (&redirect_policy as *const u32).cast(),
                std::mem::size_of::<u32>() as u32,
            );
        }

        let sent =
            unsafe { WinHttpSendRequest(req, std::ptr::null(), 0, std::ptr::null_mut(), 0, 0, 0) };
        if sent == 0 {
            return Err("Failed to send HTTP request for favicon".to_string());
        }
        let recv = unsafe { WinHttpReceiveResponse(req, std::ptr::null_mut()) };
        if recv == 0 {
            return Err("No HTTP response received for favicon".to_string());
        }

        let mut status_code: u32 = 0;
        let mut status_size: u32 = std::mem::size_of::<u32>() as u32;
        let ok_status = unsafe {
            WinHttpQueryHeaders(
                req,
                WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                std::ptr::null(),
                (&mut status_code as *mut u32).cast(),
                &mut status_size,
                std::ptr::null_mut(),
            )
        };
        if ok_status == 0 || !(200..300).contains(&status_code) {
            return Err(format!("HTTP status {status_code}"));
        }

        let mut ct_buf = [0u16; 128];
        let mut ct_bytes = (ct_buf.len() * 2) as u32;
        let content_type = unsafe {
            if WinHttpQueryHeaders(
                req,
                WINHTTP_QUERY_CONTENT_TYPE,
                std::ptr::null(),
                ct_buf.as_mut_ptr().cast(),
                &mut ct_bytes,
                std::ptr::null_mut(),
            ) != 0
            {
                let wchar_len = (ct_bytes as usize / 2).min(ct_buf.len());
                Some(String::from_utf16_lossy(&ct_buf[..wchar_len]))
            } else {
                None
            }
        };

        let mut out = Vec::new();
        let mut chunk = [0u8; 8192];
        while out.len() < max_bytes {
            let to_read = chunk.len().min(max_bytes - out.len()) as u32;
            let mut read_bytes: u32 = 0;
            let ok = unsafe {
                WinHttpReadData(req, chunk.as_mut_ptr().cast(), to_read, &mut read_bytes)
            };
            if ok == 0 || read_bytes == 0 {
                break;
            }
            out.extend_from_slice(&chunk[..read_bytes as usize]);
        }

        Ok((out, content_type))
    }

    struct HookContext {
        thread_id: u32,
        mods: u8,
        pending_chord: Option<String>,
        captured_vk: Option<u32>,
    }

    struct HookHandle {
        thread_id: u32,
        join_handle: Option<std::thread::JoinHandle<()>>,
    }

    static HOOK_CTX: std::sync::Mutex<Option<HookContext>> = std::sync::Mutex::new(None);
    static HOOK_THREAD: std::sync::Mutex<Option<HookHandle>> = std::sync::Mutex::new(None);

    const MOD_CTRL: u8 = 1 << 0;
    const MOD_SHIFT: u8 = 1 << 1;
    const MOD_ALT: u8 = 1 << 2;
    const MOD_WIN: u8 = 1 << 3;
    const WM_APP_MODS_HINT: u32 = 0x8000 + 1;
    const WM_APP_RECORDED: u32 = 0x8000 + 2;
    const WM_APP_CANCELLED: u32 = 0x8000 + 3;

    fn modifier_bit(vk: u32) -> u8 {
        match vk {
            0x11 | 0xA2 | 0xA3 => MOD_CTRL,
            0x10 | 0xA0 | 0xA1 => MOD_SHIFT,
            0x12 | 0xA4 | 0xA5 => MOD_ALT,
            0x5B | 0x5C => MOD_WIN,
            _ => 0,
        }
    }

    fn format_mods_list(mods: u8) -> Vec<&'static str> {
        let mut out = Vec::new();
        if (mods & MOD_CTRL) != 0 {
            out.push("Ctrl");
        }
        if (mods & MOD_SHIFT) != 0 {
            out.push("Shift");
        }
        if (mods & MOD_ALT) != 0 {
            out.push("Alt");
        }
        if (mods & MOD_WIN) != 0 {
            out.push("Win");
        }
        out
    }

    fn vk_to_display_token(vk: u32) -> Option<String> {
        if (0x41..=0x5A).contains(&vk) || (0x30..=0x39).contains(&vk) {
            return Some((vk as u8 as char).to_string());
        }
        if (0x60..=0x69).contains(&vk) {
            return Some(((b'0' + (vk - 0x60) as u8) as char).to_string());
        }
        if (0x70..=0x87).contains(&vk) {
            return Some(format!("F{}", vk - 0x70 + 1));
        }
        Some(
            match vk {
                0x08 => "Backspace",
                0x09 => "Tab",
                0x0D => "Enter",
                0x13 => "Pause",
                0x1B => "Esc",
                0x20 => "Space",
                0x21 => "PageUp",
                0x22 => "PageDown",
                0x23 => "End",
                0x24 => "Home",
                0x25 => "Left",
                0x26 => "Up",
                0x27 => "Right",
                0x28 => "Down",
                0x2C => "PrintScreen",
                0x2D => "Insert",
                0x2E => "Delete",
                0xBA => "Semicolon",
                0xBB => "Equal",
                0xBC => "Comma",
                0xBD => "Minus",
                0xBE => "Period",
                0xBF => "Slash",
                0xC0 => "Backquote",
                0xDB => "LBracket",
                0xDC => "Backslash",
                0xDD => "RBracket",
                0xDE => "Quote",
                _ => return None,
            }
            .to_string(),
        )
    }

    unsafe extern "system" fn ll_keyboard_proc(
        n_code: i32,
        w_param: usize,
        l_param: isize,
    ) -> isize {
        const WM_KEYDOWN: usize = 0x0100;
        const WM_KEYUP: usize = 0x0101;
        const WM_SYSKEYDOWN: usize = 0x0104;
        const WM_SYSKEYUP: usize = 0x0105;
        const LLKHF_INJECTED: u32 = 0x10;

        if n_code < 0 {
            return CallNextHookEx(0, n_code, w_param, l_param);
        }

        let kbd = &*(l_param as *const KbdLlHookStruct);
        if (kbd.flags & LLKHF_INJECTED) != 0 {
            return CallNextHookEx(0, n_code, w_param, l_param);
        }

        let is_down = w_param == WM_KEYDOWN || w_param == WM_SYSKEYDOWN;
        let is_up = w_param == WM_KEYUP || w_param == WM_SYSKEYUP;

        let mut post_msg: Option<(u32, u32, usize)> = None;

        if let Ok(mut guard) = HOOK_CTX.try_lock() {
            if let Some(ctx) = guard.as_mut() {
                let mod_bit = modifier_bit(kbd.vk_code);
                if mod_bit != 0 {
                    if is_down {
                        ctx.mods |= mod_bit;
                    } else if is_up {
                        ctx.mods &= !mod_bit;
                    }
                    post_msg = Some((ctx.thread_id, WM_APP_MODS_HINT, ctx.mods as usize));
                } else if is_down && ctx.captured_vk.is_none() {
                    if kbd.vk_code == 0x1B && ctx.mods == 0 {
                        post_msg = Some((ctx.thread_id, WM_APP_CANCELLED, 0));
                    } else if let Some(primary) = vk_to_display_token(kbd.vk_code) {
                        let mods = format_mods_list(ctx.mods);
                        let candidate = if mods.is_empty() {
                            primary
                        } else {
                            format!("{}+{primary}", mods.join("+"))
                        };
                        if crate::config::parse_keyboard_shortcut(&candidate).is_ok() {
                            ctx.pending_chord = Some(candidate);
                            ctx.captured_vk = Some(kbd.vk_code);
                        }
                    }
                } else if is_up && ctx.captured_vk == Some(kbd.vk_code) {
                    post_msg = Some((ctx.thread_id, WM_APP_RECORDED, 0));
                }
            }
        }

        if let Some((tid, msg_id, w_arg)) = post_msg {
            PostThreadMessageW(tid, msg_id, w_arg, 0);
        }

        // Swallow all non-injected keyboard events while recording so Windows/apps do not execute shortcuts.
        1
    }

    pub fn start_shortcut_recording(app: tauri::AppHandle) -> Result<(), String> {
        use tauri::Emitter;

        const WH_KEYBOARD_LL: i32 = 13;
        const WM_TIMER: u32 = 0x0113;

        stop_shortcut_recording();

        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<u32, String>>();
        let join_handle = std::thread::spawn(move || {
            let tid = unsafe { GetCurrentThreadId() };
            let hmod = unsafe { GetModuleHandleW(std::ptr::null()) };
            let hhook = unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, ll_keyboard_proc, hmod, 0) };
            if hhook == 0 {
                let _ = ready_tx.send(Err(
                    "Failed to install Windows low-level keyboard hook".to_string()
                ));
                return;
            }

            if let Ok(mut guard) = HOOK_CTX.lock() {
                *guard = Some(HookContext {
                    thread_id: tid,
                    mods: 0,
                    pending_chord: None,
                    captured_vk: None,
                });
            }
            let _ = ready_tx.send(Ok(tid));

            let timer_id = unsafe { SetTimer(0, 0, 20_000, 0) };
            let mut msg: WinMsg = unsafe { std::mem::zeroed() };
            while unsafe { GetMessageW(&mut msg, 0, 0, 0) } > 0 {
                match msg.message {
                    WM_APP_MODS_HINT => {
                        let mods_str = format_mods_list(msg.w_param as u8).join("+");
                        let _ = app.emit("shortcut-recording-mods", mods_str);
                        continue;
                    }
                    WM_APP_RECORDED => {
                        let chord = HOOK_CTX
                            .lock()
                            .ok()
                            .and_then(|mut g| g.as_mut().and_then(|c| c.pending_chord.take()));
                        if let Some(chord) = chord {
                            let _ = app.emit("shortcut-recorded", chord);
                        }
                        break;
                    }
                    WM_APP_CANCELLED | WM_TIMER => {
                        let _ = app.emit("shortcut-recording-cancelled", "");
                        break;
                    }
                    _ => {}
                }
                unsafe {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }

            if timer_id != 0 {
                unsafe { KillTimer(0, timer_id) };
            }
            unsafe { UnhookWindowsHookEx(hhook) };
            if let Ok(mut guard) = HOOK_CTX.lock() {
                *guard = None;
            }
        });

        let tid = ready_rx
            .recv()
            .map_err(|_| "Shortcut recorder thread exited unexpectedly".to_string())??;

        if let Ok(mut guard) = HOOK_THREAD.lock() {
            *guard = Some(HookHandle {
                thread_id: tid,
                join_handle: Some(join_handle),
            });
        }
        Ok(())
    }

    pub fn stop_shortcut_recording() {
        const WM_QUIT: u32 = 0x0012;
        let handle = HOOK_THREAD.lock().ok().and_then(|mut g| g.take());
        if let Some(mut h) = handle {
            unsafe {
                PostThreadMessageW(h.thread_id, WM_QUIT, 0, 0);
            }
            if let Some(jh) = h.join_handle.take() {
                let _ = jh.join();
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::{build_type_text_inputs, OpenFileNameW, WinInput};

        #[test]
        fn win_input_and_open_filename_match_abi_size() {
            #[cfg(target_pointer_width = "64")]
            {
                assert_eq!(std::mem::size_of::<WinInput>(), 40);
                assert_eq!(std::mem::size_of::<OpenFileNameW>(), 152);
            }
            #[cfg(target_pointer_width = "32")]
            {
                assert_eq!(std::mem::size_of::<WinInput>(), 28);
                assert_eq!(std::mem::size_of::<OpenFileNameW>(), 88);
            }
        }

        #[test]
        fn type_text_builds_unicode_and_newline_inputs() {
            let inputs = build_type_text_inputs("Hi\r\n\t!", false);
            // 'H', 'i', Enter, Tab, '!' => 5 key presses * 2 (down + up) = 10 events
            assert_eq!(inputs.len(), 10);

            let inputs_enter = build_type_text_inputs("Hi", true);
            // 'H', 'i', trailing Enter => 3 key presses * 2 = 6 events
            assert_eq!(inputs_enter.len(), 6);
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod platform {
    use std::path::Path;

    use super::SystemControlKind;

    pub fn open_url(_url: &str) -> Result<(), String> {
        Err("open_url host dispatch is only supported on Windows".to_string())
    }

    pub fn send_system_control(_control: SystemControlKind) -> Result<String, String> {
        Err("system_control host dispatch is only supported on Windows".to_string())
    }

    pub fn send_keyboard_shortcut(_tokens: &[String]) -> Result<(), String> {
        Err("keyboard_shortcut host dispatch is only supported on Windows".to_string())
    }

    pub fn launch_target(_target: &crate::config::ValidatedLaunchTarget) -> Result<(), String> {
        Err("launch_app host dispatch is only supported on Windows".to_string())
    }

    pub fn type_text(_text: &str, _press_enter: bool) -> Result<(), String> {
        Err("type_text host dispatch is only supported on Windows".to_string())
    }

    pub fn pick_executable() -> Result<Option<String>, String> {
        Err("The native application picker is only supported on Windows".to_string())
    }

    pub fn pick_audio_file() -> Result<Option<String>, String> {
        Err("The native audio picker is only supported on Windows".to_string())
    }

    pub fn pick_script_file() -> Result<Option<String>, String> {
        Err("The native script picker is only supported on Windows".to_string())
    }

    pub fn run_script(_path: &Path, _args: Option<&str>) -> Result<String, String> {
        Err("run_script host dispatch is only supported on Windows".to_string())
    }

    pub fn execute_webhook(
        _url: &str,
        _method: crate::config::WebhookMethod,
        _headers: Option<&std::collections::BTreeMap<String, String>>,
        _body: Option<&str>,
    ) -> Result<String, String> {
        Err("webhook host dispatch is only supported on Windows".to_string())
    }

    pub fn pick_open_json_file() -> Result<Option<String>, String> {
        Err("The native file picker is only supported on Windows".to_string())
    }

    pub fn pick_save_json_file(_default_name: &str) -> Result<Option<String>, String> {
        Err("The native file picker is only supported on Windows".to_string())
    }

    pub fn extract_app_icon_rgba(_path: &Path) -> Result<(u32, u32, Vec<u8>), String> {
        Err("Executable icon extraction is only supported on Windows".to_string())
    }

    pub fn extract_app_icon(_path: &Path) -> Result<String, String> {
        Err("Executable icon extraction is only supported on Windows".to_string())
    }

    pub fn fetch_site_favicon(_url: &str) -> Result<String, String> {
        Err("Website favicon extraction is only supported on Windows".to_string())
    }

    pub fn start_shortcut_recording(_app: tauri::AppHandle) -> Result<(), String> {
        Err("Low-level shortcut recording is only supported on Windows".to_string())
    }

    pub fn is_default_microphone_muted() -> Option<bool> {
        None
    }

    pub fn append_log(_tag: &str, _message: &str) {}

    pub fn read_diagnostic_log() -> Result<String, String> {
        Ok("Diagnostic file logging is only supported on Windows.".to_string())
    }

    pub fn force_focus_window(_hwnd: isize) -> Result<(), String> {
        Err("force_focus_window is only supported on Windows".to_string())
    }

    pub fn focus_window_for_exe(_exe_name: &str) -> Result<bool, String> {
        Ok(false)
    }

    pub fn get_foreground_process_info() -> Option<(String, String)> {
        None
    }

    pub fn list_store_apps() -> Result<Vec<super::StoreAppInfo>, String> {
        Ok(Vec::new())
    }

    pub fn enumerate_running_windowed_apps() -> Vec<(String, String)> {
        Vec::new()
    }

    pub fn stop_shortcut_recording() {}
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::config::{default_config, ActionParameters};

    #[tokio::test]
    async fn deduplicator_prevents_double_execution_and_flags_conflicts() {
        let dedup = ActionDeduplicator::new();
        let fp = ActionFingerprint {
            button_id: "btn-ping".to_string(),
            action_id: "act-ping".to_string(),
            source_revision: 1,
        };

        assert_eq!(
            dedup.begin_request("msg-1", fp.clone()).await,
            BeginOutcome::Proceed
        );
        // While still in flight, duplicate packet must not proceed.
        assert_eq!(
            dedup.begin_request("msg-1", fp.clone()).await,
            BeginOutcome::InFlight
        );

        let result = ActionResultPayload {
            request_message_id: "msg-1".to_string(),
            button_id: "btn-ping".to_string(),
            action_id: "act-ping".to_string(),
            status: ActionStatus::Succeeded,
            code: None,
            message: "Host reachable".to_string(),
            deduplicated: false,
        };
        dedup.complete_request("msg-1", result.clone()).await;

        let cached = dedup.begin_request("msg-1", fp).await;
        match cached {
            BeginOutcome::Cached(res) => {
                assert!(res.deduplicated);
                assert_eq!(res.status, ActionStatus::Succeeded);
            }
            other => panic!("Expected Cached, got {other:?}"),
        }

        // Reusing the same message_id for a different button/action is a conflict.
        let different = ActionFingerprint {
            button_id: "btn-mute".to_string(),
            action_id: "act-mute".to_string(),
            source_revision: 1,
        };
        assert_eq!(
            dedup.begin_request("msg-1", different).await,
            BeginOutcome::Conflict
        );
    }

    #[test]
    fn action_validation_rejects_stale_revision_unauthorized_and_disabled() {
        let cfg = default_config();
        let req = ActionRequestPayload {
            button_id: "btn-ping".to_string(),
            action_id: "act-ping".to_string(),
            source_revision: 1,
            device_token: "test-token".to_string(),
        };

        let unauthorized = DeviceSession::unpaired("dev-1");
        let res = validate_and_execute_with_runner(
            &unauthorized,
            &cfg,
            &req,
            "m1",
            |_, _| unreachable!(),
        );
        assert_eq!(res.status, ActionStatus::Rejected);
        assert_eq!(res.code.as_deref(), Some("unauthorized"));

        let ok_session = DeviceSession::paired("dev-1", "Test Phone", "test-token");
        let stale_req = ActionRequestPayload {
            source_revision: 99,
            ..req.clone()
        };
        let res = validate_and_execute_with_runner(
            &ok_session,
            &cfg,
            &stale_req,
            "m2",
            |_, _| unreachable!(),
        );
        assert_eq!(res.status, ActionStatus::Rejected);
        assert_eq!(res.code.as_deref(), Some("revision_mismatch"));

        let mut disabled_cfg = cfg.clone();
        disabled_cfg.actions[0].enabled = false;
        let res = validate_and_execute_with_runner(
            &ok_session,
            &disabled_cfg,
            &req,
            "m3",
            |_, _| unreachable!(),
        );
        assert_eq!(res.status, ActionStatus::Rejected);
        assert_eq!(res.code.as_deref(), Some("action_disabled"));

        let calls = AtomicUsize::new(0);
        let res = validate_and_execute_with_runner(&ok_session, &cfg, &req, "m4", |_, rev| {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok(format!("ok r{rev}"))
        });
        assert_eq!(res.status, ActionStatus::Succeeded);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn launch_app_missing_exe_returns_failed_and_traversal_returns_rejected() {
        let mut cfg = default_config();
        cfg.actions.push(ActionConfig {
            id: "act-missing-exe".to_string(),
            name: "Missing Exe".to_string(),
            target: ActionTarget::WindowsHost,
            enabled: true,
            action_type: ActionType::LaunchApp,
            parameters: ActionParameters {
                app_path: Some(r"C:\PocketDeckMissing\definitely_not_here.exe".to_string()),
                ..Default::default()
            },
        });
        cfg.profiles[0].pages[0].buttons[0].action_id = Some("act-missing-exe".to_string());

        let session = DeviceSession::paired("dev-1", "Phone", "tok");
        let req = ActionRequestPayload {
            button_id: "btn-ping".to_string(),
            action_id: "act-missing-exe".to_string(),
            source_revision: 1,
            device_token: "tok".to_string(),
        };
        let res = validate_and_execute_action(&session, &cfg, &req, "m-missing");
        assert_eq!(res.status, ActionStatus::Failed);
        assert!(res.message.contains("not found"));

        // Tampered non-allowlisted path is rejected before execution.
        cfg.actions.last_mut().unwrap().parameters.app_path =
            Some(r"C:\Windows\..\System32\cmd.exe".to_string());
        let res_bad = validate_and_execute_action(&session, &cfg, &req, "m-bad");
        assert_eq!(res_bad.status, ActionStatus::Rejected);
        assert_eq!(res_bad.code.as_deref(), Some("allowlist_rejected"));
    }

    #[test]
    fn test_allowlisted_action_validates_target_and_allowlist() {
        let bad_target = ActionConfig {
            id: "act-local".to_string(),
            name: "Local".to_string(),
            target: ActionTarget::ClientLocal,
            enabled: true,
            action_type: ActionType::HostPing,
            parameters: Default::default(),
        };
        assert!(
            test_allowlisted_action_with_runner(&bad_target, 1, |_, _| unreachable!()).is_err()
        );

        let bad_url = ActionConfig {
            id: "act-bad-url".to_string(),
            name: "Bad URL".to_string(),
            target: ActionTarget::WindowsHost,
            enabled: true,
            action_type: ActionType::OpenUrl,
            parameters: ActionParameters {
                url: Some("javascript:alert(1)".to_string()),
                ..Default::default()
            },
        };
        assert!(test_allowlisted_action_with_runner(&bad_url, 1, |_, _| unreachable!()).is_err());

        let ok_ping = ActionConfig {
            id: "act-ok".to_string(),
            name: "Ping".to_string(),
            target: ActionTarget::WindowsHost,
            enabled: true,
            action_type: ActionType::HostPing,
            parameters: Default::default(),
        };
        let result = test_allowlisted_action(&ok_ping, 7);
        assert_eq!(result.as_deref(), Ok("Host reachable (r7)"));
    }

    #[test]
    fn media_only_shortcut_detection_matches_normalized_and_alias_names() {
        assert!(is_media_only_shortcut("MediaPlayPause"));
        assert!(is_media_only_shortcut("MediaNextTrack"));
        assert!(is_media_only_shortcut("MediaPrevTrack"));
        assert!(is_media_only_shortcut("VolumeUp"));
        assert!(is_media_only_shortcut("VolumeDown"));
        assert!(is_media_only_shortcut("VolumeMute"));
        assert!(is_media_only_shortcut("MEDIA_PLAY_PAUSE"));
        assert!(!is_media_only_shortcut("Ctrl+Shift+M"));
        assert!(!is_media_only_shortcut("Ctrl+MediaPlayPause"));
        assert!(!is_media_only_shortcut("NotAKey"));
    }

    #[test]
    fn encode_rgba_png_data_url_produces_valid_compact_data_url() {
        let mut rgba = vec![0_u8; 4 * 4 * 4];
        for px in rgba.as_chunks_mut::<4>().0 {
            px.copy_from_slice(&[79, 140, 255, 255]);
        }
        let url = encode_rgba_png_data_url(4, 4, &rgba).expect("encode png");
        assert!(url.starts_with("data:image/png;base64,"));
        assert!(crate::config::validate_button_icon(&url).is_ok());
    }

    #[test]
    fn parses_urls_and_extracts_favicon_candidates_from_html() {
        let (https, host, port, path) =
            parse_http_url_parts("https://github.com/tauri-apps/tauri?tab=readme").unwrap();
        assert!(https);
        assert_eq!(host, "github.com");
        assert_eq!(port, 443);
        assert_eq!(path, "/tauri-apps/tauri?tab=readme");

        let html = r#"
            <html><head>
              <link rel="shortcut icon" href="/assets/favicon.png">
              <link rel="apple-touch-icon" href="https://cdn.example.com/apple.png">
            </head></html>
        "#;
        let candidates = extract_favicon_candidates_from_html(html, "https://example.com/docs");
        assert_eq!(
            candidates,
            vec![
                "https://example.com/assets/favicon.png",
                "https://cdn.example.com/apple.png",
                "https://example.com/favicon.ico",
            ]
        );

        assert_eq!(
            detect_image_mime(b"\x89PNG\r\n\x1a\n...", None),
            Some("image/png")
        );
        assert_eq!(
            detect_image_mime(b"<svg viewBox='0 0 24 24'></svg>", None),
            Some("image/svg+xml")
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn mic_mute_com_toggle_works_or_fails_gracefully_without_device() {
        let initial_state = platform::is_default_microphone_muted();
        match platform::toggle_default_microphone_mute() {
            Ok(first_msg) => {
                assert!(
                    first_msg == "Microphone muted" || first_msg == "Microphone unmuted",
                    "Unexpected mic status message: {first_msg}"
                );
                let expected_after_first = first_msg == "Microphone muted";
                assert_eq!(
                    platform::is_default_microphone_muted(),
                    Some(expected_after_first)
                );
                let second_msg = platform::toggle_default_microphone_mute()
                    .expect("Restoring original microphone mute state should succeed");
                assert_ne!(first_msg, second_msg);
                assert_eq!(platform::is_default_microphone_muted(), initial_state);
            }
            Err(err) => {
                assert!(!err.is_empty());
                assert_eq!(initial_state, None);
            }
        }
    }

    #[tokio::test]
    async fn sequence_executes_in_order_with_delay_and_aborts_cleanly_on_step_error() {
        use std::sync::{Arc, Mutex as StdMutex};

        let steps = vec![
            SequenceStep {
                action: SequenceStepAction {
                    action_type: ActionType::HostPing,
                    parameters: ActionParameters::default(),
                },
                delay_ms: 15,
            },
            SequenceStep {
                action: SequenceStepAction {
                    action_type: ActionType::OpenUrl,
                    parameters: ActionParameters {
                        url: Some("https://example.com".to_string()),
                        ..Default::default()
                    },
                },
                delay_ms: 0,
            },
            SequenceStep {
                action: SequenceStepAction {
                    action_type: ActionType::TypeText,
                    parameters: ActionParameters {
                        text: Some("hi".to_string()),
                        ..Default::default()
                    },
                },
                delay_ms: 0,
            },
        ];

        let order = Arc::new(StdMutex::new(Vec::new()));
        let order_ok = Arc::clone(&order);
        let ok = execute_sequence_with_runner_async(&steps, 3, move |idx, step, _rev| {
            let log = Arc::clone(&order_ok);
            async move {
                log.lock().unwrap().push((idx, step.action_type));
                Ok("ok".to_string())
            }
        })
        .await
        .expect("sequence succeeds");
        assert!(ok.contains("3 steps"));
        assert_eq!(
            *order.lock().unwrap(),
            vec![
                (0, ActionType::HostPing),
                (1, ActionType::OpenUrl),
                (2, ActionType::TypeText)
            ]
        );

        let ran_after_fail = Arc::new(StdMutex::new(Vec::new()));
        let log_fail = Arc::clone(&ran_after_fail);
        let err = execute_sequence_with_runner_async(&steps, 3, move |idx, _step, _rev| {
            let log = Arc::clone(&log_fail);
            async move {
                log.lock().unwrap().push(idx);
                if idx == 1 {
                    return Err("boom".to_string());
                }
                Ok("ok".to_string())
            }
        })
        .await
        .expect_err("sequence must abort at step 2");
        assert!(err.contains("Step 2 (open_url) failed: boom"));
        assert_eq!(*ran_after_fail.lock().unwrap(), vec![0, 1]);
    }

    #[tokio::test]
    async fn async_dispatcher_executes_folder_child_button_and_rejects_folder_action() {
        let mut cfg = default_config();
        cfg.actions.push(ActionConfig {
            id: "act-folder".to_string(),
            name: "Tools".to_string(),
            target: ActionTarget::ClientLocal,
            enabled: true,
            action_type: ActionType::Folder,
            parameters: ActionParameters {
                grid: Some(crate::config::GridConfig {
                    columns: 3,
                    rows: 3,
                }),
                buttons: Some(vec![crate::config::ButtonItem {
                    id: "btn-nested-ping".to_string(),
                    label: "Ping".to_string(),
                    icon: Some("zap".to_string()),
                    color: Some("#0A84FF".to_string()),
                    row: 0,
                    col: 1,
                    action_id: Some("act-ping".to_string()),
                    secondary_action_id: None,
                }]),
                ..Default::default()
            },
        });
        cfg.profiles[0].pages[0].grid = crate::config::GridConfig {
            columns: 3,
            rows: 3,
        };
        cfg.profiles[0].pages[0]
            .buttons
            .push(crate::config::ButtonItem {
                id: "btn-folder".to_string(),
                label: "Tools".to_string(),
                icon: Some("folder".to_string()),
                color: Some("#FF9F0A".to_string()),
                row: 2,
                col: 0,
                action_id: Some("act-folder".to_string()),
                secondary_action_id: None,
            });

        let session = DeviceSession::paired("dev-1", "Phone", "tok");
        let nested_req = ActionRequestPayload {
            button_id: "btn-nested-ping".to_string(),
            action_id: "act-ping".to_string(),
            source_revision: 1,
            device_token: "tok".to_string(),
        };
        let nested_res = validate_and_execute_action_async(
            &session,
            &cfg,
            &nested_req,
            "m-nested",
            None,
            None,
            0,
        )
        .await;
        assert_eq!(nested_res.status, ActionStatus::Succeeded);

        let folder_req = ActionRequestPayload {
            button_id: "btn-folder".to_string(),
            action_id: "act-folder".to_string(),
            source_revision: 1,
            device_token: "tok".to_string(),
        };
        let folder_res = validate_and_execute_action_async(
            &session,
            &cfg,
            &folder_req,
            "m-folder",
            None,
            None,
            0,
        )
        .await;
        assert_eq!(folder_res.status, ActionStatus::Rejected);
        assert_eq!(folder_res.code.as_deref(), Some("folder_not_executable"));

        // Secondary hold action on a button must also pass validation and execute.
        cfg.profiles[0].pages[0].buttons[0].secondary_action_id = Some("act-ping".to_string());
        let sec_req = ActionRequestPayload {
            button_id: cfg.profiles[0].pages[0].buttons[0].id.clone(),
            action_id: "act-ping".to_string(),
            source_revision: 1,
            device_token: "tok".to_string(),
        };
        let sec_res = validate_and_execute_action_async(
            &session,
            &cfg,
            &sec_req,
            "m-secondary",
            None,
            None,
            0,
        )
        .await;
        assert_eq!(sec_res.status, ActionStatus::Succeeded);
    }

    #[test]
    fn parse_start_apps_json_filters_clutter_and_handles_single_or_array() {
        let single = r#"{"Name":"WhatsApp","AppID":"5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App"}"#;
        let parsed_single = parse_start_apps_json(single).expect("single object parses");
        assert_eq!(parsed_single.len(), 1);
        assert_eq!(parsed_single[0].name, "WhatsApp");

        let array = r#"[
            {"Name":"Spotify","AppID":"SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify"},
            {"Name":"","AppID":"Empty.Name"},
            {"Name":"Missing ID","AppID":""},
            {"Name":"Shell","AppID":"Microsoft.Windows.ShellExperienceHost_cw5n1h2txyewy!App"},
            {"Name":"Bad","AppID":"Foo&Bar!App"},
            {"Name":"PocketDeck","AppID":"com.pocketdeck.desktop"},
            {"Name":"spotify dup","AppID":"spotifyab.spotifymusic_zpdnekdrzrea0!spotify"},
            {"Name":"Calculator","AppID":"Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"}
        ]"#;
        let parsed = parse_start_apps_json(array).expect("array parses");
        let names: Vec<&str> = parsed.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(names, vec!["Calculator", "Spotify"]);
    }

    #[test]
    fn redact_sensitive_text_masks_tokens_pins_passwords_and_bearer_headers() {
        let sample = r#"url=http://192.168.1.5:9420/deck?pin=123456 {"device_token":"abcdef0123456789","password":"secret!","pin":"654321"} Authorization: Bearer my-secret-jwt-value spin=42"#;
        let redacted = redact_sensitive_text(sample);
        assert!(!redacted.contains("123456"));
        assert!(!redacted.contains("abcdef0123456789"));
        assert!(!redacted.contains("secret!"));
        assert!(!redacted.contains("654321"));
        assert!(!redacted.contains("my-secret-jwt-value"));
        assert!(redacted.contains("spin=42"));
        assert!(redacted.contains("[REDACTED]"));
    }
}

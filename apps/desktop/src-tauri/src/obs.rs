use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{mpsc, oneshot, watch, Mutex, Notify, RwLock};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use uuid::Uuid;

use crate::config::{
    validate_obs_target_name, write_atomic_json_value, ActionConfig, ActionType, ConfigStore,
    DeckConfig,
};
use crate::protocol::ObsLiveState;

pub const OBS_SETTINGS_FILE_NAME: &str = "obs-settings.json";
pub const DEFAULT_OBS_PORT: u16 = 4455;
// General (1) | Scenes (4) | Inputs (8) | Outputs (64)
const OBS_EVENT_SUBSCRIPTIONS: u32 = (1 << 0) | (1 << 2) | (1 << 3) | (1 << 6);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ObsSettings {
    #[serde(default = "default_obs_port")]
    pub port: u16,
    #[serde(default)]
    pub password: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_obs_port() -> u16 {
    DEFAULT_OBS_PORT
}

fn default_true() -> bool {
    true
}

impl Default for ObsSettings {
    fn default() -> Self {
        Self {
            port: DEFAULT_OBS_PORT,
            password: String::new(),
            enabled: true,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ObsStatusSnapshot {
    pub connected: bool,
    pub url: String,
    pub port: u16,
    pub has_password: bool,
    pub password: String,
    pub enabled: bool,
    pub last_error: Option<String>,
    pub streaming: bool,
    pub recording: bool,
    pub current_scene: Option<String>,
}

/// Computes the obs-websocket v5 authentication digest:
/// `base64(sha256(base64(sha256(password + salt)) + challenge))`
pub fn compute_obs_v5_auth(password: &str, salt: &str, challenge: &str) -> String {
    let secret_hash = Sha256::digest(format!("{password}{salt}").as_bytes());
    let secret = base64::engine::general_purpose::STANDARD.encode(secret_hash);
    let auth_hash = Sha256::digest(format!("{secret}{challenge}").as_bytes());
    base64::engine::general_purpose::STANDARD.encode(auth_hash)
}

#[derive(Debug, Deserialize)]
struct ObsEnvelope {
    op: u8,
    d: serde_json::Value,
}

pub struct ObsClient {
    settings_path: PathBuf,
    settings: RwLock<ObsSettings>,
    settings_lock: Mutex<()>,
    settings_notify: Arc<Notify>,
    state_changed_notify: Arc<Notify>,
    connected: AtomicBool,
    live_state: RwLock<ObsLiveState>,
    last_error: RwLock<Option<String>>,
    outbound_tx: RwLock<Option<mpsc::Sender<String>>>,
    pending_requests: Mutex<HashMap<String, oneshot::Sender<Result<serde_json::Value, String>>>>,
}

impl ObsClient {
    pub fn load_or_init(settings_path: PathBuf) -> Result<Arc<Self>, String> {
        let settings = if settings_path.exists() {
            let raw = fs::read_to_string(&settings_path).map_err(|err| {
                format!(
                    "Failed to read OBS settings at {}: {err}",
                    settings_path.display()
                )
            })?;
            serde_json::from_str::<ObsSettings>(&raw).unwrap_or_default()
        } else {
            let defaults = ObsSettings::default();
            write_atomic_json_value(&settings_path, &defaults)?;
            defaults
        };

        Ok(Arc::new(Self {
            settings_path,
            settings: RwLock::new(settings),
            settings_lock: Mutex::new(()),
            settings_notify: Arc::new(Notify::new()),
            state_changed_notify: Arc::new(Notify::new()),
            connected: AtomicBool::new(false),
            live_state: RwLock::new(ObsLiveState::default()),
            last_error: RwLock::new(None),
            outbound_tx: RwLock::new(None),
            pending_requests: Mutex::new(HashMap::new()),
        }))
    }

    pub fn state_changed_notify(&self) -> Arc<Notify> {
        Arc::clone(&self.state_changed_notify)
    }

    pub async fn live_state(&self) -> ObsLiveState {
        self.live_state.read().await.clone()
    }

    pub async fn status_snapshot(&self) -> ObsStatusSnapshot {
        let settings = self.settings.read().await.clone();
        let state = self.live_state.read().await.clone();
        let last_error = self.last_error.read().await.clone();
        ObsStatusSnapshot {
            connected: self.connected.load(Ordering::Acquire),
            url: format!("ws://127.0.0.1:{}", settings.port),
            port: settings.port,
            has_password: !settings.password.is_empty(),
            password: settings.password,
            enabled: settings.enabled,
            last_error,
            streaming: state.streaming,
            recording: state.recording,
            current_scene: state.current_scene,
        }
    }

    pub async fn update_settings(
        &self,
        port: Option<u16>,
        password: String,
        enabled: bool,
    ) -> Result<ObsStatusSnapshot, String> {
        let _guard = self.settings_lock.lock().await;
        let next_port = port.unwrap_or(DEFAULT_OBS_PORT);
        if next_port == 0 {
            return Err("OBS WebSocket port must be between 1 and 65535".to_string());
        }
        let next = ObsSettings {
            port: next_port,
            password,
            enabled,
        };
        write_atomic_json_value(&self.settings_path, &next)?;
        *self.settings.write().await = next;
        *self.last_error.write().await = None;
        self.settings_notify.notify_waiters();
        Ok(self.status_snapshot().await)
    }

    fn notify_state_changed(&self) {
        self.state_changed_notify.notify_one();
    }

    async fn clear_connection_state(&self, error_msg: Option<String>) {
        let was_connected = self.connected.swap(false, Ordering::AcqRel);
        *self.outbound_tx.write().await = None;
        *self.last_error.write().await = error_msg;

        let mut pending = self.pending_requests.lock().await;
        for (_, tx) in pending.drain() {
            let _ = tx.send(Err("OBS WebSocket disconnected".to_string()));
        }
        drop(pending);

        let mut state = self.live_state.write().await;
        let had_active_state = state.connected
            || state.streaming
            || state.recording
            || state.current_scene.is_some()
            || !state.muted_inputs.is_empty();
        *state = ObsLiveState::default();
        drop(state);

        if was_connected || had_active_state {
            self.notify_state_changed();
        }
    }

    pub async fn run_loop(
        self: Arc<Self>,
        config_store: Arc<ConfigStore>,
        mut shutdown_rx: watch::Receiver<bool>,
    ) {
        loop {
            if *shutdown_rx.borrow() {
                break;
            }

            let settings = self.settings.read().await.clone();
            if !settings.enabled {
                self.clear_connection_state(None).await;
                tokio::select! {
                    _ = shutdown_rx.wait_for(|v| *v) => break,
                    _ = self.settings_notify.notified() => continue,
                }
            }

            let url = format!("ws://127.0.0.1:{}", settings.port);
            let connect_fut = tokio::time::timeout(Duration::from_secs(3), connect_async(&url));

            enum ConnectAttempt {
                Shutdown,
                Reload,
                Connected(Box<tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>>),
                Retry(String),
            }

            let attempt = tokio::select! {
                _ = shutdown_rx.wait_for(|v| *v) => ConnectAttempt::Shutdown,
                _ = self.settings_notify.notified() => ConnectAttempt::Reload,
                res = connect_fut => match res {
                    Ok(Ok((stream, _))) => ConnectAttempt::Connected(Box::new(stream)),
                    Ok(Err(err)) => ConnectAttempt::Retry(format!("OBS offline ({err})")),
                    Err(_) => ConnectAttempt::Retry("OBS connection timed out".to_string()),
                },
            };

            let ws_stream = match attempt {
                ConnectAttempt::Shutdown => break,
                ConnectAttempt::Reload => continue,
                ConnectAttempt::Connected(stream) => *stream,
                ConnectAttempt::Retry(msg) => {
                    self.clear_connection_state(Some(msg)).await;
                    tokio::select! {
                        _ = shutdown_rx.wait_for(|v| *v) => break,
                        _ = self.settings_notify.notified() => continue,
                        _ = tokio::time::sleep(Duration::from_millis(2500)) => continue,
                    }
                }
            };

            let (mut ws_write, mut ws_read) = ws_stream.split();

            // Wait for Hello (op 0)
            let hello = tokio::select! {
                _ = shutdown_rx.wait_for(|v| *v) => break,
                _ = self.settings_notify.notified() => continue,
                msg = tokio::time::timeout(Duration::from_secs(4), ws_read.next()) => msg,
            };

            let hello_json = match hello {
                Ok(Some(Ok(Message::Text(txt)))) => serde_json::from_str::<ObsEnvelope>(&txt).ok(),
                _ => None,
            };

            let Some(ObsEnvelope { op: 0, d: hello_d }) = hello_json else {
                self.clear_connection_state(Some("OBS did not send Hello handshake".to_string()))
                    .await;
                tokio::select! {
                    _ = shutdown_rx.wait_for(|v| *v) => break,
                    _ = self.settings_notify.notified() => continue,
                    _ = tokio::time::sleep(Duration::from_millis(2500)) => continue,
                }
            };

            let mut identify_d = serde_json::json!({
                "rpcVersion": 1,
                "eventSubscriptions": OBS_EVENT_SUBSCRIPTIONS,
            });

            if let Some(auth_obj) = hello_d.get("authentication") {
                let challenge = auth_obj
                    .get("challenge")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let salt = auth_obj.get("salt").and_then(|v| v.as_str()).unwrap_or("");
                if settings.password.is_empty() {
                    self.clear_connection_state(Some(
                        "OBS requires a WebSocket password (configure in OBS Settings)".to_string(),
                    ))
                    .await;
                    tokio::select! {
                        _ = shutdown_rx.wait_for(|v| *v) => break,
                        _ = self.settings_notify.notified() => continue,
                        _ = tokio::time::sleep(Duration::from_secs(5)) => continue,
                    }
                }
                let auth_token = compute_obs_v5_auth(&settings.password, salt, challenge);
                identify_d["authentication"] = serde_json::Value::String(auth_token);
            }

            let identify_msg = serde_json::json!({
                "op": 1,
                "d": identify_d,
            })
            .to_string();

            if ws_write.send(Message::Text(identify_msg.into())).await.is_err() {
                self.clear_connection_state(Some("Failed to send OBS Identify frame".to_string()))
                    .await;
                continue;
            }

            // Wait for Identified (op 2)
            let identified = tokio::select! {
                _ = shutdown_rx.wait_for(|v| *v) => break,
                _ = self.settings_notify.notified() => continue,
                msg = tokio::time::timeout(Duration::from_secs(4), ws_read.next()) => msg,
            };

            let identified_ok = match identified {
                Ok(Some(Ok(Message::Text(txt)))) => {
                    matches!(serde_json::from_str::<ObsEnvelope>(&txt), Ok(ObsEnvelope { op: 2, .. }))
                }
                _ => false,
            };

            if !identified_ok {
                self.clear_connection_state(Some(
                    "OBS authentication failed (check WebSocket password)".to_string(),
                ))
                .await;
                tokio::select! {
                    _ = shutdown_rx.wait_for(|v| *v) => break,
                    _ = self.settings_notify.notified() => continue,
                    _ = tokio::time::sleep(Duration::from_secs(4)) => continue,
                }
            }

            let (out_tx, mut out_rx) = mpsc::channel::<String>(64);
            *self.outbound_tx.write().await = Some(out_tx);
            *self.last_error.write().await = None;
            self.connected.store(true, Ordering::Release);
            {
                let mut state = self.live_state.write().await;
                state.connected = true;
            }
            self.notify_state_changed();

            let writer_task = tokio::spawn(async move {
                while let Some(text) = out_rx.recv().await {
                    if ws_write.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
                let _ = ws_write.close().await;
            });

            // Sync initial OBS streaming/recording/scene/mute state in background.
            let sync_client = Arc::clone(&self);
            let sync_config_store = Arc::clone(&config_store);
            tokio::spawn(async move {
                let cfg = sync_config_store.get().await;
                sync_client.sync_initial_state(&cfg).await;
            });

            enum LoopAction {
                Shutdown,
                Reload,
                Text(String),
                Closed,
                Ignore,
            }

            loop {
                let action = tokio::select! {
                    _ = shutdown_rx.wait_for(|v| *v) => LoopAction::Shutdown,
                    _ = self.settings_notify.notified() => LoopAction::Reload,
                    incoming = ws_read.next() => match incoming {
                        Some(Ok(Message::Text(txt))) => LoopAction::Text(txt.to_string()),
                        Some(Ok(Message::Close(_))) | None | Some(Err(_)) => LoopAction::Closed,
                        Some(Ok(_)) => LoopAction::Ignore,
                    },
                };

                match action {
                    LoopAction::Shutdown => {
                        writer_task.abort();
                        self.clear_connection_state(None).await;
                        return;
                    }
                    LoopAction::Reload => {
                        writer_task.abort();
                        self.clear_connection_state(None).await;
                        break;
                    }
                    LoopAction::Text(txt) => {
                        self.handle_obs_text(&txt).await;
                    }
                    LoopAction::Closed => {
                        writer_task.abort();
                        self.clear_connection_state(Some("OBS connection closed".to_string()))
                            .await;
                        break;
                    }
                    LoopAction::Ignore => {}
                }
            }

            tokio::select! {
                _ = shutdown_rx.wait_for(|v| *v) => break,
                _ = self.settings_notify.notified() => continue,
                _ = tokio::time::sleep(Duration::from_millis(1500)) => continue,
            }
        }

        self.clear_connection_state(None).await;
    }

    async fn handle_obs_text(&self, raw: &str) {
        let Ok(env) = serde_json::from_str::<ObsEnvelope>(raw) else {
            return;
        };

        match env.op {
            5 => self.handle_obs_event(&env.d).await,
            7 => self.handle_obs_request_response(&env.d).await,
            _ => {}
        }
    }

    async fn handle_obs_event(&self, data: &serde_json::Value) {
        let Some(event_type) = data.get("eventType").and_then(|v| v.as_str()) else {
            return;
        };
        let event_data = data.get("eventData");
        let mut changed = false;

        match event_type {
            "StreamStateChanged" => {
                if let Some(active) = event_data
                    .and_then(|d| d.get("outputActive"))
                    .and_then(|v| v.as_bool())
                {
                    let mut state = self.live_state.write().await;
                    if state.streaming != active {
                        state.streaming = active;
                        changed = true;
                    }
                }
            }
            "RecordStateChanged" => {
                if let Some(active) = event_data
                    .and_then(|d| d.get("outputActive"))
                    .and_then(|v| v.as_bool())
                {
                    let mut state = self.live_state.write().await;
                    if state.recording != active {
                        state.recording = active;
                        changed = true;
                    }
                }
            }
            "CurrentProgramSceneChanged" => {
                if let Some(scene) = event_data
                    .and_then(|d| d.get("sceneName"))
                    .and_then(|v| v.as_str())
                {
                    let mut state = self.live_state.write().await;
                    if state.current_scene.as_deref() != Some(scene) {
                        state.current_scene = Some(scene.to_string());
                        changed = true;
                    }
                }
            }
            "InputMuteStateChanged" => {
                let input_name = event_data
                    .and_then(|d| d.get("inputName"))
                    .and_then(|v| v.as_str());
                let input_muted = event_data
                    .and_then(|d| d.get("inputMuted"))
                    .and_then(|v| v.as_bool());
                if let (Some(name), Some(muted)) = (input_name, input_muted) {
                    let mut state = self.live_state.write().await;
                    if state.muted_inputs.get(name).copied() != Some(muted) {
                        state.muted_inputs.insert(name.to_string(), muted);
                        changed = true;
                    }
                }
            }
            _ => {}
        }

        if changed {
            self.notify_state_changed();
        }
    }

    async fn handle_obs_request_response(&self, data: &serde_json::Value) {
        let Some(request_id) = data.get("requestId").and_then(|v| v.as_str()) else {
            return;
        };
        let tx = {
            let mut pending = self.pending_requests.lock().await;
            pending.remove(request_id)
        };
        let Some(tx) = tx else {
            return;
        };

        let result_ok = data
            .get("requestStatus")
            .and_then(|s| s.get("result"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        if result_ok {
            let response_data = data
                .get("responseData")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({}));
            let _ = tx.send(Ok(response_data));
        } else {
            let comment = data
                .get("requestStatus")
                .and_then(|s| s.get("comment"))
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let code = data
                .get("requestStatus")
                .and_then(|s| s.get("code"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let msg = comment.unwrap_or_else(|| format!("OBS request failed (code {code})"));
            let _ = tx.send(Err(msg));
        }
    }

    pub async fn send_request(
        &self,
        request_type: &str,
        request_data: Option<serde_json::Value>,
    ) -> Result<serde_json::Value, String> {
        let tx = self.outbound_tx.read().await.clone().ok_or_else(|| {
            "OBS Studio is not connected on ws://127.0.0.1:4455".to_string()
        })?;

        let request_id = Uuid::new_v4().to_string();
        let (resp_tx, resp_rx) = oneshot::channel();
        {
            let mut pending = self.pending_requests.lock().await;
            pending.insert(request_id.clone(), resp_tx);
        }

        let mut d = serde_json::json!({
            "requestType": request_type,
            "requestId": request_id,
        });
        if let Some(data) = request_data {
            d["requestData"] = data;
        }
        let payload = serde_json::json!({ "op": 6, "d": d }).to_string();

        if tx.send(payload).await.is_err() {
            let mut pending = self.pending_requests.lock().await;
            pending.remove(&request_id);
            return Err("Failed to write request to OBS WebSocket".to_string());
        }

        match tokio::time::timeout(Duration::from_secs(5), resp_rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("OBS request channel closed".to_string()),
            Err(_) => {
                let mut pending = self.pending_requests.lock().await;
                pending.remove(&request_id);
                Err("OBS request timed out".to_string())
            }
        }
    }

    pub async fn sync_initial_state(&self, config: &DeckConfig) {
        if !self.connected.load(Ordering::Acquire) {
            return;
        }

        let mut streaming = false;
        let mut recording = false;
        let mut current_scene: Option<String> = None;
        let mut muted_inputs = BTreeMap::new();

        if let Ok(data) = self.send_request("GetStreamStatus", None).await {
            streaming = data
                .get("outputActive")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
        }
        if let Ok(data) = self.send_request("GetRecordStatus", None).await {
            recording = data
                .get("outputActive")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
        }
        if let Ok(data) = self.send_request("GetCurrentProgramScene", None).await {
            current_scene = data
                .get("currentProgramSceneName")
                .or_else(|| data.get("sceneName"))
                .and_then(|v| v.as_str())
                .map(str::to_string);
        }

        for input_name in collect_obs_input_names(config) {
            if let Ok(data) = self
                .send_request(
                    "GetInputMute",
                    Some(serde_json::json!({ "inputName": input_name })),
                )
                .await
            {
                if let Some(muted) = data.get("inputMuted").and_then(|v| v.as_bool()) {
                    muted_inputs.insert(input_name, muted);
                }
            }
        }

        {
            let mut state = self.live_state.write().await;
            state.connected = self.connected.load(Ordering::Acquire);
            state.streaming = streaming;
            state.recording = recording;
            state.current_scene = current_scene;
            state.muted_inputs = muted_inputs;
        }
        self.notify_state_changed();
    }

    pub async fn refresh_input_mutes_for_config(&self, config: &DeckConfig) {
        if !self.connected.load(Ordering::Acquire) {
            return;
        }
        let inputs = collect_obs_input_names(config);
        if inputs.is_empty() {
            return;
        }
        let existing: HashSet<String> = {
            let state = self.live_state.read().await;
            state.muted_inputs.keys().cloned().collect()
        };
        let mut updated_any = false;
        for input_name in inputs {
            if existing.contains(&input_name) {
                continue;
            }
            if let Ok(data) = self
                .send_request(
                    "GetInputMute",
                    Some(serde_json::json!({ "inputName": input_name })),
                )
                .await
            {
                if let Some(muted) = data.get("inputMuted").and_then(|v| v.as_bool()) {
                    self.live_state
                        .write()
                        .await
                        .muted_inputs
                        .insert(input_name, muted);
                    updated_any = true;
                }
            }
        }
        if updated_any {
            self.notify_state_changed();
        }
    }

    #[allow(dead_code)]
    pub async fn execute_action(&self, action: &ActionConfig) -> Result<String, String> {
        self.execute_leaf(action.action_type, &action.parameters).await
    }

    pub async fn execute_leaf(
        &self,
        action_type: ActionType,
        parameters: &crate::config::ActionParameters,
    ) -> Result<String, String> {
        match action_type {
            ActionType::ObsToggleStream => {
                let data = self.send_request("ToggleStream", None).await?;
                let active = data.get("outputActive").and_then(|v| v.as_bool());
                if let Some(is_live) = active {
                    self.live_state.write().await.streaming = is_live;
                    self.notify_state_changed();
                    return Ok(if is_live {
                        "OBS stream started".to_string()
                    } else {
                        "OBS stream stopped".to_string()
                    });
                }
                Ok("Toggled OBS stream".to_string())
            }
            ActionType::ObsToggleRecord => {
                let data = self.send_request("ToggleRecord", None).await?;
                let active = data.get("outputActive").and_then(|v| v.as_bool());
                if let Some(is_rec) = active {
                    self.live_state.write().await.recording = is_rec;
                    self.notify_state_changed();
                    return Ok(if is_rec {
                        "OBS recording started".to_string()
                    } else {
                        "OBS recording stopped".to_string()
                    });
                }
                Ok("Toggled OBS recording".to_string())
            }
            ActionType::ObsSetScene => {
                let raw = parameters
                    .scene_name
                    .as_deref()
                    .ok_or_else(|| "Missing OBS scene name".to_string())?;
                let scene_name = validate_obs_target_name(raw, "scene_name")?;
                self.send_request(
                    "SetCurrentProgramScene",
                    Some(serde_json::json!({ "sceneName": scene_name })),
                )
                .await?;
                self.live_state.write().await.current_scene = Some(scene_name.clone());
                self.notify_state_changed();
                Ok(format!("OBS scene: {scene_name}"))
            }
            ActionType::ObsToggleMute => {
                let raw = parameters
                    .input_name
                    .as_deref()
                    .ok_or_else(|| "Missing OBS audio input name".to_string())?;
                let input_name = validate_obs_target_name(raw, "input_name")?;
                let data = self
                    .send_request(
                        "ToggleInputMute",
                        Some(serde_json::json!({ "inputName": input_name })),
                    )
                    .await?;
                let muted = data.get("inputMuted").and_then(|v| v.as_bool());
                if let Some(is_muted) = muted {
                    self.live_state
                        .write()
                        .await
                        .muted_inputs
                        .insert(input_name.clone(), is_muted);
                    self.notify_state_changed();
                    return Ok(if is_muted {
                        format!("{input_name} muted")
                    } else {
                        format!("{input_name} unmuted")
                    });
                }
                Ok(format!("Toggled mute for {input_name}"))
            }
            _ => Err("Unsupported action type for OBS client".to_string()),
        }
    }
}

pub fn collect_obs_input_names(config: &DeckConfig) -> Vec<String> {
    let mut names = HashSet::new();
    for action in &config.actions {
        if action.action_type == ActionType::ObsToggleMute {
            if let Some(name) = action.parameters.input_name.as_deref() {
                let trimmed = name.trim();
                if !trimmed.is_empty() {
                    names.insert(trimmed.to_string());
                }
            }
        } else if action.action_type == ActionType::Sequence {
            for step in action.parameters.steps.as_deref().unwrap_or(&[]) {
                if step.action.action_type == ActionType::ObsToggleMute {
                    if let Some(name) = step.action.parameters.input_name.as_deref() {
                        let trimmed = name.trim();
                        if !trimmed.is_empty() {
                            names.insert(trimmed.to_string());
                        }
                    }
                }
            }
        }
    }
    names.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_obs_websocket_v5_auth_digest() {
        // Test vector from obs-websocket v5 protocol specification:
        // secret = base64(sha256("supersecretpassword" + "salt"))
        // auth   = base64(sha256(secret + "challenge"))
        let actual = compute_obs_v5_auth("supersecretpassword", "salt", "challenge");
        let secret = base64::engine::general_purpose::STANDARD
            .encode(Sha256::digest(b"supersecretpasswordsalt"));
        let expected = base64::engine::general_purpose::STANDARD
            .encode(Sha256::digest(format!("{secret}challenge").as_bytes()));
        assert_eq!(actual, expected);
        assert_eq!(actual.len(), 44);
    }

    #[tokio::test]
    async fn obs_events_update_live_state_for_stream_record_scene_and_mute() {
        let path = std::env::temp_dir()
            .join("pocketdeck-tests")
            .join(format!("obs-settings-{}.json", Uuid::new_v4()));
        let client = ObsClient::load_or_init(path.clone()).expect("init obs settings");
        client.connected.store(true, Ordering::Release);
        client.live_state.write().await.connected = true;

        client
            .handle_obs_text(
                &serde_json::json!({
                    "op": 5,
                    "d": {
                        "eventType": "StreamStateChanged",
                        "eventIntent": 64,
                        "eventData": { "outputActive": true }
                    }
                })
                .to_string(),
            )
            .await;
        client
            .handle_obs_text(
                &serde_json::json!({
                    "op": 5,
                    "d": {
                        "eventType": "RecordStateChanged",
                        "eventIntent": 64,
                        "eventData": { "outputActive": true }
                    }
                })
                .to_string(),
            )
            .await;
        client
            .handle_obs_text(
                &serde_json::json!({
                    "op": 5,
                    "d": {
                        "eventType": "CurrentProgramSceneChanged",
                        "eventIntent": 4,
                        "eventData": { "sceneName": "Live Scene" }
                    }
                })
                .to_string(),
            )
            .await;
        client
            .handle_obs_text(
                &serde_json::json!({
                    "op": 5,
                    "d": {
                        "eventType": "InputMuteStateChanged",
                        "eventIntent": 8,
                        "eventData": { "inputName": "Mic/Aux", "inputMuted": true }
                    }
                })
                .to_string(),
            )
            .await;

        let state = client.live_state().await;
        assert!(state.connected);
        assert!(state.streaming);
        assert!(state.recording);
        assert_eq!(state.current_scene.as_deref(), Some("Live Scene"));
        assert_eq!(state.muted_inputs.get("Mic/Aux").copied(), Some(true));

        let _ = fs::remove_file(path);
    }
}

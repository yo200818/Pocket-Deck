use std::collections::{HashMap, HashSet, VecDeque};
use std::net::UdpSocket;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Request, State};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::get;
use axum::{Json, Router};
use rust_embed::RustEmbed;
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, watch, Mutex, Notify, RwLock};
use uuid::Uuid;

use crate::actions::{
    build_rejected_action_result, validate_and_execute_action_async, ActionDeduplicator,
    ActionFingerprint, BeginOutcome, DeviceSession,
};
use crate::config::{
    action_contains_mic_mute, validate_audio_path, ActionConfig, ActionType, ButtonItem,
    ConfigPatchPayload, ConfigStore, DeckConfig, SystemControlKind,
};
use crate::audio_mixer;
use crate::discovery::{run_discovery_loop, HostIdentity};
use crate::mdns::MdnsAdvertiser;
use crate::obs::ObsClient;
use crate::pairing::{
    render_qr_svg, PairedDeviceInfo, PairedDeviceStore, PairingPinManager, PinVerifyOutcome,
};
use crate::profile_generator::{
    insert_generated_page, should_auto_create_for_exe, StudioSettingsStore,
};
use crate::protocol::{
    ActionRequestPayload, ActionStatus, ActiveAppThemePayload, AudioMixerStatePayload,
    ButtonStateEntry, ButtonStatePayload, ButtonVisualState, MediaControlPayload, MessageType,
    ObsLiveState, PairRequestPayload, PairResultPayload, ProtocolEnvelope,
    RequestAudioMixerPayload, SetAppMutePayload, SetAppVolumePayload,
    SetDefaultAudioDevicePayload, SetMasterVolumePayload, SyncCheckRequestPayload,
    SystemTelemetryPayload, PROTOCOL_VERSION,
};
use crate::soundboard::{normalize_audio_key, SoundboardManager};
use crate::telemetry::TelemetryCollector;
use crate::theme_extractor::AppThemeCache;

pub const SERVER_PORT: u16 = 9420;
pub const BIND_ADDRESS: &str = "0.0.0.0:9420";
pub const MOBILE_PAIRING_TIP: &str = "Scan with Camera -> Add to Home Screen";
const PATCH_HISTORY_LIMIT: usize = 64;
const BROADCAST_CAPACITY: usize = 128;

#[derive(RustEmbed)]
#[folder = "../../client/dist"]
struct ClientAssets;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ServerLifecycleStatus {
    Starting,
    Running,
    Stopped,
    Error,
}

#[derive(Debug, Clone, Serialize)]
pub struct ServerStatusSnapshot {
    pub status: ServerLifecycleStatus,
    pub bind_address: String,
    pub lan_ip: String,
    pub lan_url: String,
    pub active_clients: usize,
    pub protocol_version: u32,
    pub revision: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PairingInfoSnapshot {
    pub pin: String,
    pub pairing_url: String,
    pub qr_svg: String,
    pub tip: String,
}

pub struct ServerRuntime {
    status: RwLock<ServerLifecycleStatus>,
    error: RwLock<Option<String>>,
    lan_ip: RwLock<String>,
    host_identity: HostIdentity,
    active_clients: AtomicUsize,
    config_store: Arc<ConfigStore>,
    device_store: Arc<PairedDeviceStore>,
    obs_client: Arc<ObsClient>,
    theme_cache: Arc<AppThemeCache>,
    settings_store: Arc<StudioSettingsStore>,
    soundboard: Arc<SoundboardManager>,
    toggle_indices: RwLock<HashMap<String, usize>>,
    current_theme: RwLock<Option<ActiveAppThemePayload>>,
    latest_telemetry: RwLock<Option<SystemTelemetryPayload>>,
    latest_mixer: RwLock<Option<AudioMixerStatePayload>>,
    mixer_subscribers: AtomicUsize,
    mixer_notify: Arc<Notify>,
    client_connected_notify: Arc<Notify>,
    pin_manager: Mutex<PairingPinManager>,
    deduplicator: Arc<ActionDeduplicator>,
    patch_history: RwLock<VecDeque<ConfigPatchPayload>>,
    broadcast_tx: broadcast::Sender<ProtocolEnvelope>,
    revoked_tx: broadcast::Sender<String>,
    config_changed_notify: Arc<Notify>,
    shutdown_tx: watch::Sender<bool>,
    server_stopped_tx: watch::Sender<bool>,
    discovery_stopped_tx: watch::Sender<bool>,
    discovery_active: AtomicBool,
    server_active: AtomicBool,
    mdns_advertiser: Mutex<Option<MdnsAdvertiser>>,
    app_handle: RwLock<Option<AppHandle>>,
}

struct StopSignalGuard<'a> {
    runtime: &'a ServerRuntime,
}

impl Drop for StopSignalGuard<'_> {
    fn drop(&mut self) {
        self.runtime.server_active.store(false, Ordering::Release);
        let _ = self.runtime.server_stopped_tx.send(true);
    }
}

impl ServerRuntime {
    pub fn new(
        config_store: Arc<ConfigStore>,
        device_store: Arc<PairedDeviceStore>,
        obs_client: Arc<ObsClient>,
        theme_cache: Arc<AppThemeCache>,
        settings_store: Arc<StudioSettingsStore>,
        host_identity: HostIdentity,
    ) -> Result<Arc<Self>, String> {
        let (shutdown_tx, _) = watch::channel(false);
        let (server_stopped_tx, _) = watch::channel(true);
        let (discovery_stopped_tx, _) = watch::channel(true);
        let (broadcast_tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        let (revoked_tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        let pin_manager = PairingPinManager::new()?;
        let soundboard = SoundboardManager::new();
        Ok(Arc::new(Self {
            status: RwLock::new(ServerLifecycleStatus::Starting),
            error: RwLock::new(None),
            lan_ip: RwLock::new(detect_lan_ipv4()),
            host_identity,
            active_clients: AtomicUsize::new(0),
            config_store,
            device_store,
            obs_client,
            theme_cache,
            settings_store,
            soundboard,
            toggle_indices: RwLock::new(HashMap::new()),
            current_theme: RwLock::new(None),
            latest_telemetry: RwLock::new(None),
            latest_mixer: RwLock::new(None),
            mixer_subscribers: AtomicUsize::new(0),
            mixer_notify: Arc::new(Notify::new()),
            client_connected_notify: Arc::new(Notify::new()),
            pin_manager: Mutex::new(pin_manager),
            deduplicator: ActionDeduplicator::new(),
            patch_history: RwLock::new(VecDeque::with_capacity(PATCH_HISTORY_LIMIT)),
            broadcast_tx,
            revoked_tx,
            config_changed_notify: Arc::new(Notify::new()),
            shutdown_tx,
            server_stopped_tx,
            discovery_stopped_tx,
            discovery_active: AtomicBool::new(false),
            server_active: AtomicBool::new(false),
            mdns_advertiser: Mutex::new(None),
            app_handle: RwLock::new(None),
        }))
    }

    pub fn config_store(&self) -> &Arc<ConfigStore> {
        &self.config_store
    }

    pub fn obs_client(&self) -> &Arc<ObsClient> {
        &self.obs_client
    }

    pub fn soundboard(&self) -> &Arc<SoundboardManager> {
        &self.soundboard
    }

    pub fn theme_cache(&self) -> &Arc<AppThemeCache> {
        &self.theme_cache
    }

    pub fn settings_store(&self) -> &Arc<StudioSettingsStore> {
        &self.settings_store
    }

    pub async fn current_theme(&self) -> Option<ActiveAppThemePayload> {
        self.current_theme.read().await.clone()
    }

    pub async fn latest_telemetry(&self) -> Option<SystemTelemetryPayload> {
        self.latest_telemetry.read().await.clone()
    }

    pub async fn broadcast_mixer_state_now(&self) -> AudioMixerStatePayload {
        let payload = tokio::task::spawn_blocking(audio_mixer::snapshot_mixer_state)
            .await
            .unwrap_or_default();
        *self.latest_mixer.write().await = Some(payload.clone());
        let rev = self.config_store.revision().await;
        let _ = self
            .broadcast_tx
            .send(ProtocolEnvelope::audio_mixer_state(rev, &payload));
        if let Some(app_handle) = self.app_handle.read().await.as_ref() {
            let _ = app_handle.emit("audio-mixer-state-changed", &payload);
        }
        payload
    }

    pub fn set_client_mixer_subscription(&self, subscribed: bool) {
        if subscribed {
            self.mixer_subscribers.fetch_add(1, Ordering::AcqRel);
            self.mixer_notify.notify_waiters();
        } else {
            let _ = self
                .mixer_subscribers
                .try_update(Ordering::AcqRel, Ordering::Acquire, |v| {
                    Some(v.saturating_sub(1))
                });
        }
    }

    pub fn notify_config_or_settings_changed(&self) {
        self.config_changed_notify.notify_waiters();
    }

    pub async fn get_toggle_index(&self, button_id: &str) -> usize {
        self.toggle_indices
            .read()
            .await
            .get(button_id)
            .copied()
            .unwrap_or(0)
    }

    pub async fn advance_toggle_index_if_applicable(
        &self,
        config: &DeckConfig,
        button_id: &str,
        action_id: &str,
    ) -> bool {
        let Some(action) = config.actions.iter().find(|a| a.id == action_id) else {
            return false;
        };
        if action.action_type != ActionType::Toggle {
            return false;
        }
        let state_count = action
            .parameters
            .states
            .as_deref()
            .map_or(0, |s| s.len());
        if state_count < 2 {
            return false;
        }
        let mut guard = self.toggle_indices.write().await;
        let current = guard.get(button_id).copied().unwrap_or(0) % state_count;
        let next = (current + 1) % state_count;
        guard.insert(button_id.to_string(), next);
        true
    }

    pub async fn current_button_states_payload(&self) -> ButtonStatePayload {
        let config = self.config_store.get().await;
        let mic_muted = Self::read_mic_muted_state().await;
        let obs_state = self.obs_client.live_state().await;
        let toggle_map = self.toggle_indices.read().await.clone();
        let playing_keys = self.soundboard.active_keys();
        compute_button_states(&config, mic_muted, &obs_state, &toggle_map, &playing_keys)
    }

    pub async fn pairing_info(&self) -> Result<PairingInfoSnapshot, String> {
        let lan_ip = self.lan_ip.read().await.clone();
        let pin = self.pin_manager.lock().await.current_pin().to_string();
        let pairing_url = format!("http://{lan_ip}:{SERVER_PORT}/deck?pin={pin}");
        let qr_svg = render_qr_svg(&pairing_url)?;
        Ok(PairingInfoSnapshot {
            pin,
            pairing_url,
            qr_svg,
            tip: MOBILE_PAIRING_TIP.to_string(),
        })
    }

    pub async fn regenerate_pin(&self) -> Result<PairingInfoSnapshot, String> {
        {
            let mut mgr = self.pin_manager.lock().await;
            mgr.regenerate()?;
        }
        let info = self.pairing_info().await?;
        self.emit_pairing_info().await;
        Ok(info)
    }

    pub async fn list_paired_devices(&self) -> Vec<PairedDeviceInfo> {
        self.device_store.list_devices().await
    }

    pub async fn revoke_paired_device(&self, device_id: &str) -> Result<bool, String> {
        let removed = self.device_store.revoke_device(device_id).await?;
        if removed {
            let _ = self.revoked_tx.send(device_id.to_string());
            self.emit_paired_devices().await;
        }
        Ok(removed)
    }

    pub async fn snapshot(&self) -> ServerStatusSnapshot {
        let status = *self.status.read().await;
        let error = self.error.read().await.clone();
        let lan_ip = self.lan_ip.read().await.clone();
        let revision = self.config_store.revision().await;
        ServerStatusSnapshot {
            status,
            bind_address: BIND_ADDRESS.to_string(),
            lan_url: format!("http://{lan_ip}:{SERVER_PORT}/deck"),
            lan_ip,
            active_clients: self.active_clients.load(Ordering::Acquire),
            protocol_version: PROTOCOL_VERSION,
            revision,
            error,
        }
    }

    /// Records a committed patch in bounded history, broadcasts `CONFIG_PATCH`
    /// to all live WebSocket clients, and notifies the desktop UI.
    pub async fn publish_config_update(&self, updated: &DeckConfig, patch: ConfigPatchPayload) {
        {
            let mut history = self.patch_history.write().await;
            if history.len() >= PATCH_HISTORY_LIMIT {
                history.pop_front();
            }
            history.push_back(patch.clone());
        }

        let envelope = ProtocolEnvelope::patch(&patch);
        let _ = self.broadcast_tx.send(envelope);
        self.config_changed_notify.notify_waiters();

        let obs = Arc::clone(&self.obs_client);
        let updated_clone = updated.clone();
        tokio::spawn(async move {
            obs.refresh_input_mutes_for_config(&updated_clone).await;
        });

        if let Some(app_handle) = self.app_handle.read().await.as_ref() {
            let _ = app_handle.emit("config-changed", updated);
        }
        self.emit_status().await;
    }

    pub async fn read_mic_muted_state() -> Option<bool> {
        tokio::task::spawn_blocking(crate::actions::is_default_microphone_muted)
            .await
            .ok()
            .flatten()
    }

    pub async fn broadcast_host_state(&self) {
        let config = self.config_store.get().await;
        let mic_muted = Self::read_mic_muted_state().await;
        let obs_state = self.obs_client.live_state().await;
        let toggle_map = self.toggle_indices.read().await.clone();
        let playing_keys = self.soundboard.active_keys();
        let _ = self.broadcast_tx.send(ProtocolEnvelope::host_state(
            config.revision,
            mic_muted,
            Some(obs_state.clone()),
        ));
        let button_payload =
            compute_button_states(&config, mic_muted, &obs_state, &toggle_map, &playing_keys);
        let _ = self
            .broadcast_tx
            .send(ProtocolEnvelope::button_state(config.revision, &button_payload));
        if let Some(app_handle) = self.app_handle.read().await.as_ref() {
            let _ = app_handle.emit("button-states-changed", &button_payload);
        }
    }

    pub async fn broadcast_live_state(&self) {
        self.broadcast_host_state().await;
        self.emit_obs_status().await;
    }

    /// Resolves `SYNC_CHECK` into either a `SYNC_CHECK` up-to-date acknowledgement,
    /// contiguous `CONFIG_PATCH` messages, or a full `CONFIG_SNAPSHOT`.
    pub async fn resolve_sync_check(
        &self,
        req: &SyncCheckRequestPayload,
        request_id: &str,
    ) -> Vec<ProtocolEnvelope> {
        let config = self.config_store.get().await;
        let current_revision = config.revision;
        let reply_id = Some(request_id.to_string());

        if req.force_snapshot || req.last_revision == 0 || req.last_revision > current_revision {
            return vec![ProtocolEnvelope::snapshot(&config, reply_id)];
        }

        if req.last_revision == current_revision {
            return vec![ProtocolEnvelope::sync_ack(current_revision, reply_id)];
        }

        let history = self.patch_history.read().await;
        let contiguous: Vec<ConfigPatchPayload> = history
            .iter()
            .filter(|p| p.revision > req.last_revision && p.revision <= current_revision)
            .cloned()
            .collect();

        let is_contiguous = !contiguous.is_empty()
            && contiguous.first().map(|p| p.base_revision) == Some(req.last_revision)
            && contiguous.last().map(|p| p.revision) == Some(current_revision)
            && contiguous
                .windows(2)
                .all(|pair| pair[0].revision == pair[1].base_revision);

        if is_contiguous {
            contiguous
                .iter()
                .map(ProtocolEnvelope::patch)
                .collect()
        } else {
            vec![ProtocolEnvelope::snapshot(&config, reply_id)]
        }
    }

    pub async fn start(self: &Arc<Self>, app_handle: AppHandle) {
        *self.app_handle.write().await = Some(app_handle);

        let lan_ip = detect_lan_ipv4();
        *self.lan_ip.write().await = lan_ip;

        // Spawn OBS WebSocket v5 background client & state change broadcaster.
        let obs = Arc::clone(&self.obs_client);
        let obs_cfg = Arc::clone(&self.config_store);
        let obs_shutdown = self.shutdown_tx.subscribe();
        tokio::spawn(async move {
            obs.run_loop(obs_cfg, obs_shutdown).await;
        });

        let rt_obs_events = Arc::clone(self);
        let obs_notify = self.obs_client.state_changed_notify();
        let mut obs_events_shutdown = self.shutdown_tx.subscribe();
        tokio::spawn(async move {
            loop {
                let stop = tokio::select! {
                    _ = obs_events_shutdown.wait_for(|v| *v) => true,
                    _ = obs_notify.notified() => false,
                };
                if stop {
                    break;
                }
                rt_obs_events.broadcast_live_state().await;
            }
        });

        let rt_sound_events = Arc::clone(self);
        let sound_notify = self.soundboard.state_changed_notify();
        let mut sound_events_shutdown = self.shutdown_tx.subscribe();
        tokio::spawn(async move {
            loop {
                let stop = tokio::select! {
                    _ = sound_events_shutdown.wait_for(|v| *v) => true,
                    _ = sound_notify.notified() => false,
                };
                if stop {
                    break;
                }
                rt_sound_events.broadcast_host_state().await;
            }
        });

        // Spawn lightweight foreground window watcher (active-app theming, profile auto-switch, optional auto-create).
        let rt_watcher = Arc::clone(self);
        tokio::spawn(async move {
            rt_watcher.run_foreground_window_watcher().await;
        });

        // Spawn lightweight resource telemetry task (polls every 1.5s only while a client is connected).
        let rt_telemetry = Arc::clone(self);
        tokio::spawn(async move {
            rt_telemetry.run_telemetry_loop().await;
        });

        // Spawn on-demand audio mixer + SMTC task (polls every 1s only while a mixer view is open).
        let rt_mixer = Arc::clone(self);
        tokio::spawn(async move {
            rt_mixer.run_audio_mixer_loop().await;
        });

        let listener = match TcpListener::bind(BIND_ADDRESS).await {
            Ok(listener) => listener,
            Err(err) => {
                *self.status.write().await = ServerLifecycleStatus::Error;
                *self.error.write().await = Some(format!("Failed to bind {BIND_ADDRESS}: {err}"));
                self.emit_status().await;
                return;
            }
        };

        self.serve_listener(listener, true).await;
    }

    pub async fn serve_listener(self: &Arc<Self>, listener: TcpListener, enable_mdns: bool) {
        self.server_active.store(true, Ordering::Release);
        let _ = self.server_stopped_tx.send(false);
        let _stop_guard = StopSignalGuard { runtime: self };

        if enable_mdns {
            match MdnsAdvertiser::start(SERVER_PORT) {
                Ok(advertiser) => {
                    *self.mdns_advertiser.lock().await = Some(advertiser);
                }
                Err(err) => {
                    eprintln!("PocketDeck mDNS advertisement unavailable: {err}");
                }
            }

            let disc_identity = self.host_identity.clone();
            let disc_lan_ip = self.lan_ip.read().await.clone();
            let disc_shutdown = self.shutdown_tx.subscribe();
            let disc_rt = Arc::clone(self);
            disc_rt.discovery_active.store(true, Ordering::Release);
            let _ = disc_rt.discovery_stopped_tx.send(false);
            tokio::spawn(async move {
                run_discovery_loop(disc_identity, SERVER_PORT, disc_lan_ip, disc_shutdown).await;
                disc_rt.discovery_active.store(false, Ordering::Release);
                let _ = disc_rt.discovery_stopped_tx.send(true);
            });
        }

        *self.status.write().await = ServerLifecycleStatus::Running;
        *self.error.write().await = None;
        self.emit_status().await;
        self.emit_pairing_info().await;

        let mut shutdown_rx = self.shutdown_tx.subscribe();
        let router = build_router(Arc::clone(self));

        let serve_result = axum::serve(listener, router)
            .with_graceful_shutdown(async move {
                let _ = shutdown_rx.wait_for(|shutting_down| *shutting_down).await;
            })
            .await;

        self.stop_mdns().await;

        if let Err(err) = serve_result {
            *self.status.write().await = ServerLifecycleStatus::Error;
            *self.error.write().await = Some(format!("Axum server terminated with error: {err}"));
        } else {
            *self.status.write().await = ServerLifecycleStatus::Stopped;
        }
        self.emit_status().await;
    }

    async fn stop_mdns(&self) {
        if let Some(advertiser) = self.mdns_advertiser.lock().await.take() {
            let _ = tokio::time::timeout(
                Duration::from_millis(800),
                tokio::task::spawn_blocking(move || advertiser.shutdown()),
            )
            .await;
        }
    }

    pub fn shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
    }

    /// Signals graceful shutdown, stops mDNS advertising, and waits for Axum to
    /// drop its `TcpListener` (releasing port 9420) up to `timeout`.
    pub async fn shutdown_and_wait(&self, timeout: Duration) {
        self.shutdown();
        self.soundboard.shutdown();
        self.stop_mdns().await;

        if self.server_active.load(Ordering::Acquire) {
            let mut stopped_rx = self.server_stopped_tx.subscribe();
            let _ = tokio::time::timeout(
                timeout,
                stopped_rx.wait_for(|stopped| *stopped),
            )
            .await;
        }

        if self.discovery_active.load(Ordering::Acquire) {
            let mut disc_stopped_rx = self.discovery_stopped_tx.subscribe();
            let _ = tokio::time::timeout(
                Duration::from_millis(500),
                disc_stopped_rx.wait_for(|stopped| *stopped),
            )
            .await;
        }

        *self.status.write().await = ServerLifecycleStatus::Stopped;
    }

    async fn emit_status(&self) {
        if let Some(app_handle) = self.app_handle.read().await.as_ref() {
            let snapshot = self.snapshot().await;
            let _ = app_handle.emit("server-status-changed", snapshot);
        }
    }

    async fn emit_pairing_info(&self) {
        if let Some(app_handle) = self.app_handle.read().await.as_ref() {
            if let Ok(info) = self.pairing_info().await {
                let _ = app_handle.emit("pairing-info-changed", info);
            }
        }
    }

    async fn emit_paired_devices(&self) {
        if let Some(app_handle) = self.app_handle.read().await.as_ref() {
            let devices = self.list_paired_devices().await;
            let _ = app_handle.emit("paired-devices-changed", devices);
        }
    }

    pub async fn emit_obs_status(&self) {
        if let Some(app_handle) = self.app_handle.read().await.as_ref() {
            let snapshot = self.obs_client.status_snapshot().await;
            let _ = app_handle.emit("obs-status-changed", snapshot);
        }
    }

    async fn run_foreground_window_watcher(&self) {
        let mut shutdown_rx = self.shutdown_tx.subscribe();
        let mut last_fg_exe: Option<String> = None;
        let mut none_ticks: u8 = 0;

        loop {
            if *shutdown_rx.borrow() {
                break;
            }

            let config = self.config_store.get().await;
            let has_rules = config
                .profiles
                .iter()
                .any(|p| p.auto_switch_exe.as_deref().is_some_and(|s| !s.trim().is_empty()));
            let auto_create = self.settings_store.get().auto_create_page_for_new_apps;
            let has_clients = self.active_clients.load(Ordering::Acquire) > 0;

            if !has_rules && !auto_create && !has_clients {
                last_fg_exe = None;
                none_ticks = 0;
                tokio::select! {
                    _ = shutdown_rx.wait_for(|v| *v) => break,
                    _ = self.config_changed_notify.notified() => continue,
                    _ = self.client_connected_notify.notified() => continue,
                }
            }

            let fg_info = tokio::task::spawn_blocking(crate::actions::get_foreground_process_info)
                .await
                .ok()
                .flatten();

            if let Some((exe_name, full_path)) = fg_info {
                none_ticks = 0;
                // Ignore transient Windows system overlays, background helpers, and PocketDeck itself.
                if crate::actions::is_excluded_system_app(&exe_name) || is_pocketdeck_exe(&exe_name)
                {
                    tokio::select! {
                        _ = shutdown_rx.wait_for(|v| *v) => break,
                        _ = self.config_changed_notify.notified() => {
                            last_fg_exe = None;
                            none_ticks = 0;
                        }
                        _ = tokio::time::sleep(Duration::from_millis(750)) => {}
                    }
                    continue;
                }
                let norm_exe = normalize_exe_basename(&exe_name);
                let changed = !norm_exe.is_empty()
                    && last_fg_exe
                        .as_deref()
                        .is_none_or(|prev| prev != norm_exe);
                if changed {
                    last_fg_exe = Some(norm_exe.clone());

                    // 1. Resolve & broadcast Dynamic Per-App Dashboard Color Theme.
                    let theme_cache = Arc::clone(&self.theme_cache);
                    let exe_for_theme = exe_name.clone();
                    let path_for_theme = full_path.clone();
                    if let Ok(theme) = tokio::task::spawn_blocking(move || {
                        theme_cache.resolve_theme(&exe_for_theme, Some(&path_for_theme))
                    })
                    .await
                    {
                        *self.current_theme.write().await = Some(theme.clone());
                        let rev = config.revision;
                        let _ = self
                            .broadcast_tx
                            .send(ProtocolEnvelope::active_app_theme(rev, &theme));
                        if let Some(app_handle) = self.app_handle.read().await.as_ref() {
                            let _ = app_handle.emit("active-app-theme-changed", &theme);
                        }
                    }

                    // 2. Auto-switch strictly by exact normalized exe basename, auto-create if enabled,
                    //    or return to Home if switching to a different app with no profile.
                    if let Some(target_profile_id) = match_auto_switch_profile(&config, &exe_name) {
                        if config.active_profile_id != target_profile_id {
                            if let Ok((updated, patch)) = self
                                .config_store
                                .commit_update(Some(config.revision), |prev| {
                                    let mut next = prev.clone();
                                    next.active_profile_id = target_profile_id.clone();
                                    Ok(next)
                                })
                                .await
                            {
                                self.publish_config_update(&updated, patch).await;
                            }
                        }
                    } else if auto_create && should_auto_create_for_exe(&exe_name) {
                        let theme_cache = Arc::clone(&self.theme_cache);
                        let exe_clone = exe_name.clone();
                        let path_clone = full_path.clone();
                        let base_cfg = config.clone();
                        let created = tokio::task::spawn_blocking(move || {
                            insert_generated_page(
                                &base_cfg,
                                &exe_clone,
                                Some(&path_clone),
                                None,
                                true,
                                &theme_cache,
                            )
                        })
                        .await;
                        if let Ok(Ok((next_cfg, _pid, _pgid))) = created {
                            if let Ok((updated, patch)) = self
                                .config_store
                                .commit_update(Some(config.revision), move |_| Ok(next_cfg))
                                .await
                            {
                                self.publish_config_update(&updated, patch).await;
                            }
                        }
                    } else if !is_pocketdeck_exe(&exe_name) {
                        let current_is_auto_profile = config
                            .profiles
                            .iter()
                            .find(|p| p.id == config.active_profile_id)
                            .is_some_and(|p| {
                                p.auto_switch_exe
                                    .as_deref()
                                    .is_some_and(|s| !s.trim().is_empty())
                            });
                        if current_is_auto_profile {
                            if let Some(home_id) = find_home_profile_id(&config) {
                                if config.active_profile_id != home_id {
                                    if let Ok((updated, patch)) = self
                                        .config_store
                                        .commit_update(Some(config.revision), |prev| {
                                            let mut next = prev.clone();
                                            next.active_profile_id = home_id.clone();
                                            Ok(next)
                                        })
                                        .await
                                    {
                                        self.publish_config_update(&updated, patch).await;
                                    }
                                }
                            }
                        }
                    }
                }
            } else if last_fg_exe.is_some() {
                // Wait two ticks before clearing so transient alt-tab focus gaps don't flicker.
                none_ticks = none_ticks.saturating_add(1);
                if none_ticks >= 2 {
                    none_ticks = 0;
                    last_fg_exe = None;
                    *self.current_theme.write().await = None;
                    let cleared = ActiveAppThemePayload {
                        app_name: String::new(),
                        exe_name: String::new(),
                        accent_hex: "#0A84FF".to_string(),
                        secondary_hex: "#5E5CE6".to_string(),
                        bg_tint_hex: "#0B0D14".to_string(),
                    };
                    let _ = self
                        .broadcast_tx
                        .send(ProtocolEnvelope::active_app_theme(config.revision, &cleared));
                    let current_is_auto_profile = config
                        .profiles
                        .iter()
                        .find(|p| p.id == config.active_profile_id)
                        .is_some_and(|p| {
                            p.auto_switch_exe
                                .as_deref()
                                .is_some_and(|s| !s.trim().is_empty())
                        });
                    if current_is_auto_profile {
                        if let Some(home_id) = find_home_profile_id(&config) {
                            if config.active_profile_id != home_id {
                                if let Ok((updated, patch)) = self
                                    .config_store
                                    .commit_update(Some(config.revision), |prev| {
                                        let mut next = prev.clone();
                                        next.active_profile_id = home_id.clone();
                                        Ok(next)
                                    })
                                    .await
                                {
                                    self.publish_config_update(&updated, patch).await;
                                }
                            }
                        }
                    }
                }
            }

            tokio::select! {
                _ = shutdown_rx.wait_for(|v| *v) => break,
                _ = self.config_changed_notify.notified() => {
                    // Re-evaluate immediately when profile rules or settings change.
                    last_fg_exe = None;
                    none_ticks = 0;
                }
                _ = tokio::time::sleep(Duration::from_millis(750)) => {}
            }
        }
    }

    async fn run_telemetry_loop(&self) {
        let mut shutdown_rx = self.shutdown_tx.subscribe();
        let mut collector: Option<TelemetryCollector> = None;

        loop {
            if *shutdown_rx.borrow() {
                break;
            }
            if self.active_clients.load(Ordering::Acquire) == 0 {
                collector = None;
                tokio::select! {
                    _ = shutdown_rx.wait_for(|v| *v) => break,
                    _ = self.client_connected_notify.notified() => continue,
                }
            }

            let mut coll = collector.take().unwrap_or_else(TelemetryCollector::new);
            let sample_res = tokio::task::spawn_blocking(move || {
                let sample = coll.sample();
                (coll, sample)
            })
            .await;

            if let Ok((coll_back, sample)) = sample_res {
                collector = Some(coll_back);
                *self.latest_telemetry.write().await = Some(sample.clone());
                let rev = self.config_store.revision().await;
                let _ = self
                    .broadcast_tx
                    .send(ProtocolEnvelope::system_telemetry(rev, &sample));
                if let Some(app_handle) = self.app_handle.read().await.as_ref() {
                    let _ = app_handle.emit("system-telemetry-changed", &sample);
                }
            }

            tokio::select! {
                _ = shutdown_rx.wait_for(|v| *v) => break,
                _ = tokio::time::sleep(Duration::from_millis(1500)) => {}
            }
        }
    }

    async fn run_audio_mixer_loop(&self) {
        let mut shutdown_rx = self.shutdown_tx.subscribe();

        loop {
            if *shutdown_rx.borrow() {
                break;
            }
            if self.mixer_subscribers.load(Ordering::Acquire) == 0 {
                tokio::select! {
                    _ = shutdown_rx.wait_for(|v| *v) => break,
                    _ = self.mixer_notify.notified() => continue,
                }
            }

            let _ = self.broadcast_mixer_state_now().await;

            tokio::select! {
                _ = shutdown_rx.wait_for(|v| *v) => break,
                _ = tokio::time::sleep(Duration::from_secs(1)) => {}
            }
        }
    }
}

struct ClientGuard {
    runtime: Arc<ServerRuntime>,
}

impl ClientGuard {
    async fn connect(runtime: Arc<ServerRuntime>) -> Self {
        runtime.active_clients.fetch_add(1, Ordering::AcqRel);
        runtime.client_connected_notify.notify_waiters();
        runtime.emit_status().await;
        Self { runtime }
    }
}

impl Drop for ClientGuard {
    fn drop(&mut self) {
        self.runtime.active_clients.fetch_sub(1, Ordering::AcqRel);
        let runtime = Arc::clone(&self.runtime);
        tauri::async_runtime::spawn(async move {
            runtime.emit_status().await;
        });
    }
}

fn build_router(runtime: Arc<ServerRuntime>) -> Router {
    Router::new()
        .route("/", get(|| async { Redirect::temporary("/deck/") }))
        .route("/deck", get(serve_deck_index))
        .route("/deck/", get(serve_deck_index))
        .route("/deck/{*path}", get(serve_deck_asset))
        .route("/ws", get(ws_handler))
        .route("/api/health", get(health_handler))
        .layer(middleware::from_fn(permissive_cors_layer))
        .with_state(runtime)
}

async fn permissive_cors_layer(req: Request, next: Next) -> Response {
    if req.method() == Method::OPTIONS {
        return Response::builder()
            .status(StatusCode::NO_CONTENT)
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"))
            .header(
                header::ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static("GET, POST, OPTIONS"),
            )
            .header(header::ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("*"))
            .body(axum::body::Body::empty())
            .unwrap_or_else(|_| StatusCode::NO_CONTENT.into_response());
    }

    let mut response = next.run(req).await;
    let headers = response.headers_mut();
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("*"),
    );
    response
}

async fn health_handler(State(runtime): State<Arc<ServerRuntime>>) -> impl IntoResponse {
    Json(runtime.snapshot().await)
}

async fn serve_deck_index() -> Response {
    serve_embedded_file("index.html").unwrap_or_else(|| {
        (
            StatusCode::NOT_FOUND,
            "PocketDeck client bundle is not embedded. Run `npm run build` in apps/client first.",
        )
            .into_response()
    })
}

async fn serve_deck_asset(Path(path): Path<String>) -> Response {
    let trimmed = path.trim_start_matches('/');
    if trimmed.is_empty() {
        return serve_deck_index().await;
    }

    if let Some(response) = serve_embedded_file(trimmed) {
        return response;
    }

    // SPA fallback for client-side routes without a file extension.
    if !trimmed.contains('.') {
        return serve_deck_index().await;
    }

    StatusCode::NOT_FOUND.into_response()
}

fn serve_embedded_file(path: &str) -> Option<Response> {
    let asset = ClientAssets::get(path)?;
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    let is_dynamic_bundle = path == "index.html"
        || path == "manifest.json"
        || path.ends_with(".html")
        || path.ends_with(".js")
        || path.ends_with(".css");
    let cache_control = if is_dynamic_bundle {
        "no-store, no-cache, must-revalidate"
    } else {
        "public, max-age=31536000, immutable"
    };

    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime.as_ref())
        .header(header::CACHE_CONTROL, cache_control);
    if is_dynamic_bundle {
        builder = builder
            .header(header::PRAGMA, "no-cache")
            .header(header::EXPIRES, "0");
    }

    builder
        .body(axum::body::Body::from(asset.data.into_owned()))
        .ok()
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    State(runtime): State<Arc<ServerRuntime>>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_socket(socket, runtime))
}

async fn send_envelope(socket: &mut WebSocket, envelope: &ProtocolEnvelope) -> Result<(), ()> {
    let Ok(serialized) = serde_json::to_string(envelope) else {
        return Err(());
    };
    socket
        .send(Message::Text(serialized.into()))
        .await
        .map_err(|_| ())
}

async fn handle_socket(mut socket: WebSocket, runtime: Arc<ServerRuntime>) {
    let _guard = ClientGuard::connect(Arc::clone(&runtime)).await;
    let mut session = DeviceSession::unpaired(Uuid::new_v4().to_string());
    let mut mixer_subscribed = false;
    let mut shutdown_rx = runtime.shutdown_tx.subscribe();
    let mut broadcast_rx = runtime.broadcast_tx.subscribe();
    let mut revoked_rx = runtime.revoked_tx.subscribe();
    let (action_tx, mut action_rx) = tokio::sync::mpsc::channel::<Vec<ProtocolEnvelope>>(32);

    struct MixerSubGuard {
        runtime: Arc<ServerRuntime>,
        active: bool,
    }
    impl Drop for MixerSubGuard {
        fn drop(&mut self) {
            if self.active {
                self.runtime.set_client_mixer_subscription(false);
            }
        }
    }
    let mut mixer_guard = MixerSubGuard {
        runtime: Arc::clone(&runtime),
        active: false,
    };

    loop {
        tokio::select! {
            _ = async { let _ = shutdown_rx.wait_for(|shutting_down| *shutting_down).await; } => {
                let _ = socket.send(Message::Close(None)).await;
                break;
            }
            Some(envelopes) = action_rx.recv() => {
                for envelope in envelopes {
                    if send_envelope(&mut socket, &envelope).await.is_err() {
                        return;
                    }
                }
            }
            revoked_msg = revoked_rx.recv() => {
                if let Ok(revoked_device_id) = revoked_msg {
                    if session.authorized && session.device_id == revoked_device_id {
                        session.revoke();
                        let rev = runtime.config_store.revision().await;
                        let notice = ProtocolEnvelope::error(
                            rev,
                            None,
                            "device_revoked",
                            "Device access was revoked from PocketDeck Desktop",
                        );
                        let _ = send_envelope(&mut socket, &notice).await;
                        let _ = socket.send(Message::Close(None)).await;
                        break;
                    }
                }
            }
            broadcast_msg = broadcast_rx.recv() => {
                match broadcast_msg {
                    Ok(envelope) => {
                        if session.authorized && send_envelope(&mut socket, &envelope).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        if session.authorized {
                            let config = runtime.config_store.get().await;
                            let snapshot = ProtocolEnvelope::snapshot(&config, None);
                            if send_envelope(&mut socket, &snapshot).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        let is_async_action = session.authorized
                            && serde_json::from_str::<ProtocolEnvelope>(&text).is_ok_and(|env| {
                                env.protocol_version == PROTOCOL_VERSION
                                    && env.message_type == MessageType::ActionRequest
                            });
                        if is_async_action {
                            let rt = Arc::clone(&runtime);
                            let mut sess = session.clone();
                            let tx = action_tx.clone();
                            let text_owned = text.to_string();
                            tokio::spawn(async move {
                                let mut ignored_mixer_sub = false;
                                let responses = handle_client_text(
                                    &rt,
                                    &mut sess,
                                    &mut ignored_mixer_sub,
                                    &text_owned,
                                )
                                .await;
                                let _ = tx.send(responses).await;
                            });
                        } else {
                            let responses = handle_client_text(
                                &runtime,
                                &mut session,
                                &mut mixer_subscribed,
                                &text,
                            )
                            .await;
                            if mixer_subscribed != mixer_guard.active {
                                runtime.set_client_mixer_subscription(mixer_subscribed);
                                mixer_guard.active = mixer_subscribed;
                            }
                            for envelope in responses {
                                if send_envelope(&mut socket, &envelope).await.is_err() {
                                    return;
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if socket.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                }
            }
        }
    }
}

async fn handle_client_text(
    runtime: &Arc<ServerRuntime>,
    session: &mut DeviceSession,
    mixer_subscribed: &mut bool,
    text: &str,
) -> Vec<ProtocolEnvelope> {
    let envelope = match serde_json::from_str::<ProtocolEnvelope>(text) {
        Ok(env) => env,
        Err(err) => {
            let rev = runtime.config_store.revision().await;
            return vec![ProtocolEnvelope::error(
                rev,
                None,
                "invalid_message",
                format!("Malformed envelope: {err}"),
            )];
        }
    };

    if envelope.protocol_version != PROTOCOL_VERSION {
        let rev = runtime.config_store.revision().await;
        return vec![ProtocolEnvelope::error(
            rev,
            Some(envelope.message_id),
            "unsupported_protocol",
            format!(
                "Unsupported protocol_version {}; expected {}",
                envelope.protocol_version, PROTOCOL_VERSION
            ),
        )];
    }

    if !session.authorized {
        if envelope.message_type != MessageType::PairRequest {
            let rev = runtime.config_store.revision().await;
            return vec![ProtocolEnvelope::error(
                rev,
                Some(envelope.message_id),
                "pairing_required",
                "Unpaired WebSocket clients can only send PAIR_REQUEST",
            )];
        }
        return handle_pair_request(runtime, session, &envelope.message_id, envelope.payload).await;
    }

    match envelope.message_type {
        MessageType::PairRequest => {
            handle_pair_request(runtime, session, &envelope.message_id, envelope.payload).await
        }
        MessageType::SyncCheck => {
            let Ok(req) = serde_json::from_value::<SyncCheckRequestPayload>(envelope.payload) else {
                let rev = runtime.config_store.revision().await;
                return vec![ProtocolEnvelope::error(
                    rev,
                    Some(envelope.message_id),
                    "invalid_payload",
                    "Invalid SYNC_CHECK payload",
                )];
            };
            let mut responses = runtime.resolve_sync_check(&req, &envelope.message_id).await;
            let config = runtime.config_store.get().await;
            let mic_muted = ServerRuntime::read_mic_muted_state().await;
            let obs_state = runtime.obs_client.live_state().await;
            let toggle_map = runtime.toggle_indices.read().await.clone();
            let playing_keys = runtime.soundboard.active_keys();
            responses.push(ProtocolEnvelope::host_state(
                config.revision,
                mic_muted,
                Some(obs_state.clone()),
            ));
            let button_payload =
                compute_button_states(&config, mic_muted, &obs_state, &toggle_map, &playing_keys);
            responses.push(ProtocolEnvelope::button_state(config.revision, &button_payload));
            if let Some(theme) = runtime.current_theme().await {
                responses.push(ProtocolEnvelope::active_app_theme(config.revision, &theme));
            }
            if let Some(telemetry) = runtime.latest_telemetry().await {
                responses.push(ProtocolEnvelope::system_telemetry(config.revision, &telemetry));
            }
            responses
        }
        MessageType::ActionRequest => {
            let Ok(req) = serde_json::from_value::<ActionRequestPayload>(envelope.payload) else {
                let rev = runtime.config_store.revision().await;
                return vec![ProtocolEnvelope::error(
                    rev,
                    Some(envelope.message_id),
                    "invalid_payload",
                    "Invalid ACTION_REQUEST payload",
                )];
            };
            handle_action_request(runtime, session, &envelope.message_id, &req).await
        }
        MessageType::RequestAudioMixer => {
            let Ok(req) = serde_json::from_value::<RequestAudioMixerPayload>(envelope.payload) else {
                let rev = runtime.config_store.revision().await;
                return vec![ProtocolEnvelope::error(
                    rev,
                    Some(envelope.message_id),
                    "invalid_payload",
                    "Invalid REQUEST_AUDIO_MIXER payload",
                )];
            };
            *mixer_subscribed = req.open;
            if req.open {
                let snapshot = runtime.broadcast_mixer_state_now().await;
                let rev = runtime.config_store.revision().await;
                vec![ProtocolEnvelope::audio_mixer_state(rev, &snapshot)]
            } else {
                Vec::new()
            }
        }
        MessageType::SetAppVolume => {
            let Ok(req) = serde_json::from_value::<SetAppVolumePayload>(envelope.payload) else {
                let rev = runtime.config_store.revision().await;
                return vec![ProtocolEnvelope::error(
                    rev,
                    Some(envelope.message_id),
                    "invalid_payload",
                    "Invalid SET_APP_VOLUME payload",
                )];
            };
            let vol = req.volume.clamp(0.0, 1.0);
            // Non-blocking enqueue into the coalescing Core Audio worker thread —
            // never block the WebSocket loop or trigger a full mixer snapshot storm on drag ticks.
            audio_mixer::enqueue_app_volume(req.id, req.pid, vol);
            Vec::new()
        }
        MessageType::SetAppMute => {
            let Ok(req) = serde_json::from_value::<SetAppMutePayload>(envelope.payload) else {
                let rev = runtime.config_store.revision().await;
                return vec![ProtocolEnvelope::error(
                    rev,
                    Some(envelope.message_id),
                    "invalid_payload",
                    "Invalid SET_APP_MUTE payload",
                )];
            };
            let id = req.id.clone();
            let pid = req.pid;
            let muted = req.muted;
            let _ = tokio::task::spawn_blocking(move || {
                audio_mixer::set_app_audio(id.as_deref(), pid, None, Some(muted))
            })
            .await;
            let snapshot = runtime.broadcast_mixer_state_now().await;
            let rev = runtime.config_store.revision().await;
            vec![ProtocolEnvelope::audio_mixer_state(rev, &snapshot)]
        }
        MessageType::SetMasterVolume => {
            let Ok(req) = serde_json::from_value::<SetMasterVolumePayload>(envelope.payload) else {
                let rev = runtime.config_store.revision().await;
                return vec![ProtocolEnvelope::error(
                    rev,
                    Some(envelope.message_id),
                    "invalid_payload",
                    "Invalid SET_MASTER_VOLUME payload",
                )];
            };
            let is_mic = req
                .target
                .as_deref()
                .is_some_and(|t| t.eq_ignore_ascii_case("mic"));
            let vol = req.volume.map(|v| v.clamp(0.0, 1.0));
            let muted = req.muted;

            // Pure volume drag ticks go straight to the coalescing worker thread with zero
            // Tokio blocking or full-snapshot overhead.
            if muted.is_none() {
                if let Some(v) = vol {
                    audio_mixer::enqueue_master_volume(is_mic, v);
                }
                return Vec::new();
            }

            let _ = tokio::task::spawn_blocking(move || {
                audio_mixer::set_master_audio(is_mic, vol, muted)
            })
            .await;
            let snapshot = runtime.broadcast_mixer_state_now().await;
            let rev = runtime.config_store.revision().await;
            if is_mic {
                runtime.broadcast_host_state().await;
            }
            vec![ProtocolEnvelope::audio_mixer_state(rev, &snapshot)]
        }
        MessageType::SetDefaultAudioDevice => {
            let Ok(req) = serde_json::from_value::<SetDefaultAudioDevicePayload>(envelope.payload)
            else {
                let rev = runtime.config_store.revision().await;
                return vec![ProtocolEnvelope::error(
                    rev,
                    Some(envelope.message_id),
                    "invalid_payload",
                    "Invalid SET_DEFAULT_AUDIO_DEVICE payload",
                )];
            };
            let device_id = req.device_id;
            let data_flow = req.data_flow;
            let result = tokio::task::spawn_blocking(move || {
                audio_mixer::set_default_audio_device(&device_id, data_flow)
            })
            .await;
            let mut responses = Vec::new();
            match result {
                Ok(Ok(())) => {
                    // Give Windows Core Audio a brief moment to emit endpoint changes.
                    tokio::time::sleep(Duration::from_millis(60)).await;
                }
                Ok(Err(err)) => {
                    let rev = runtime.config_store.revision().await;
                    responses.push(ProtocolEnvelope::error(
                        rev,
                        Some(envelope.message_id),
                        "audio_device_switch_failed",
                        err,
                    ));
                }
                Err(err) => {
                    let rev = runtime.config_store.revision().await;
                    responses.push(ProtocolEnvelope::error(
                        rev,
                        Some(envelope.message_id),
                        "audio_device_switch_failed",
                        format!("Audio device task failed: {err}"),
                    ));
                }
            }
            let snapshot = runtime.broadcast_mixer_state_now().await;
            let rev = runtime.config_store.revision().await;
            if data_flow == crate::protocol::AudioDataFlow::Capture {
                runtime.broadcast_host_state().await;
            }
            responses.push(ProtocolEnvelope::audio_mixer_state(rev, &snapshot));
            responses
        }
        MessageType::MediaControl => {
            let Ok(req) = serde_json::from_value::<MediaControlPayload>(envelope.payload) else {
                let rev = runtime.config_store.revision().await;
                return vec![ProtocolEnvelope::error(
                    rev,
                    Some(envelope.message_id),
                    "invalid_payload",
                    "Invalid MEDIA_CONTROL payload",
                )];
            };
            let cmd = req.command;
            let _ = tokio::task::spawn_blocking(move || audio_mixer::send_media_control(cmd)).await;
            tokio::time::sleep(Duration::from_millis(120)).await;
            let snapshot = runtime.broadcast_mixer_state_now().await;
            let rev = runtime.config_store.revision().await;
            vec![ProtocolEnvelope::audio_mixer_state(rev, &snapshot)]
        }
        MessageType::Ping => {
            let rev = runtime.config_store.revision().await;
            let pong = ProtocolEnvelope::new(
                rev,
                MessageType::Pong,
                Some(envelope.message_id),
                &serde_json::json!({ "received_type": "PING" }),
            )
            .expect("Pong serialization cannot fail");
            vec![pong]
        }
        other => {
            let rev = runtime.config_store.revision().await;
            vec![ProtocolEnvelope::error(
                rev,
                Some(envelope.message_id),
                "unsupported_message_type",
                format!("Unexpected client message type: {other:?}"),
            )]
        }
    }
}

async fn handle_pair_request(
    runtime: &Arc<ServerRuntime>,
    session: &mut DeviceSession,
    message_id: &str,
    payload: serde_json::Value,
) -> Vec<ProtocolEnvelope> {
    let rev = runtime.config_store.revision().await;
    let reply = |result: PairResultPayload| {
        vec![ProtocolEnvelope::pair_result(
            rev,
            Some(message_id.to_string()),
            &result,
        )]
    };

    let Ok(req) = serde_json::from_value::<PairRequestPayload>(payload) else {
        return reply(PairResultPayload {
            paired: false,
            device_id: None,
            device_token: None,
            device_name: None,
            pc_id: None,
            pc_name: None,
            code: Some("invalid_payload".to_string()),
            message: "Invalid PAIR_REQUEST payload".to_string(),
        });
    };

    if let Some(pin) = req.pin.as_deref().map(str::trim).filter(|p| !p.is_empty()) {
        let outcome = runtime.pin_manager.lock().await.verify_pin(pin);
        return match outcome {
            PinVerifyOutcome::Matched => {
                match runtime
                    .device_store
                    .register_device(req.device_name.as_deref())
                    .await
                {
                    Ok((info, raw_token)) => {
                        *session = DeviceSession::paired(
                            info.device_id.clone(),
                            info.device_name.clone(),
                            &raw_token,
                        );
                        runtime.emit_paired_devices().await;
                        reply(PairResultPayload {
                            paired: true,
                            device_id: Some(info.device_id),
                            device_token: Some(raw_token),
                            device_name: Some(info.device_name),
                            pc_id: Some(runtime.host_identity.pc_id.clone()),
                            pc_name: Some(runtime.host_identity.pc_name.clone()),
                            code: None,
                            message: "Device paired successfully".to_string(),
                        })
                    }
                    Err(err) => reply(PairResultPayload {
                        paired: false,
                        device_id: None,
                        device_token: None,
                        device_name: None,
                        pc_id: None,
                        pc_name: None,
                        code: Some("pairing_store_error".to_string()),
                        message: err,
                    }),
                }
            }
            PinVerifyOutcome::Invalid => reply(PairResultPayload {
                paired: false,
                device_id: None,
                device_token: None,
                device_name: None,
                pc_id: None,
                pc_name: None,
                code: Some("invalid_pin".to_string()),
                message: "Invalid 6-digit pairing PIN".to_string(),
            }),
            PinVerifyOutcome::RateLimited { retry_after_secs } => reply(PairResultPayload {
                paired: false,
                device_id: None,
                device_token: None,
                device_name: None,
                pc_id: None,
                pc_name: None,
                code: Some("rate_limited".to_string()),
                message: format!("Too many failed PIN attempts. Try again in {retry_after_secs}s."),
            }),
        };
    }

    if let Some(token) = req
        .device_token
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
    {
        return match runtime.device_store.verify_and_touch_token(token).await {
            Ok(Some(info)) => {
                if let Some(expected_id) = req.device_id.as_deref().filter(|id| !id.is_empty()) {
                    if expected_id != info.device_id {
                        session.revoke();
                        return reply(PairResultPayload {
                            paired: false,
                            device_id: None,
                            device_token: None,
                            device_name: None,
                            pc_id: None,
                            pc_name: None,
                            code: Some("invalid_token".to_string()),
                            message: "Device token does not match device_id".to_string(),
                        });
                    }
                }
                *session = DeviceSession::paired(
                    info.device_id.clone(),
                    info.device_name.clone(),
                    token,
                );
                runtime.emit_paired_devices().await;
                reply(PairResultPayload {
                    paired: true,
                    device_id: Some(info.device_id),
                    device_token: None,
                    device_name: Some(info.device_name),
                    pc_id: Some(runtime.host_identity.pc_id.clone()),
                    pc_name: Some(runtime.host_identity.pc_name.clone()),
                    code: None,
                    message: "Authenticated paired device".to_string(),
                })
            }
            Ok(None) => {
                session.revoke();
                reply(PairResultPayload {
                    paired: false,
                    device_id: None,
                    device_token: None,
                    device_name: None,
                    pc_id: None,
                    pc_name: None,
                    code: Some("invalid_token".to_string()),
                    message: "Device token is invalid or has been revoked".to_string(),
                })
            }
            Err(err) => reply(PairResultPayload {
                paired: false,
                device_id: None,
                device_token: None,
                device_name: None,
                pc_id: None,
                pc_name: None,
                code: Some("pairing_store_error".to_string()),
                message: err,
            }),
        };
    }

    reply(PairResultPayload {
        paired: false,
        device_id: None,
        device_token: None,
        device_name: None,
        pc_id: None,
        pc_name: None,
        code: Some("invalid_payload".to_string()),
        message: "PAIR_REQUEST requires either pin or device_token".to_string(),
    })
}

async fn handle_action_request(
    runtime: &Arc<ServerRuntime>,
    session: &DeviceSession,
    message_id: &str,
    req: &ActionRequestPayload,
) -> Vec<ProtocolEnvelope> {
    let current_rev = runtime.config_store.revision().await;
    if let Err(reason) = session
        .validate_action_token(&req.device_token, &runtime.device_store)
        .await
    {
        let rejected =
            build_rejected_action_result(message_id, req, "unauthorized", reason, false);
        return vec![ProtocolEnvelope::action_result(
            current_rev,
            Some(message_id.to_string()),
            &rejected,
        )];
    }

    let fingerprint = ActionFingerprint::from_request(req);
    match runtime
        .deduplicator
        .begin_request(message_id, fingerprint)
        .await
    {
        BeginOutcome::Cached(cached) => {
            vec![ProtocolEnvelope::action_result(
                current_rev,
                Some(message_id.to_string()),
                &cached,
            )]
        }
        BeginOutcome::InFlight => {
            let result = build_rejected_action_result(
                message_id,
                req,
                "duplicate_in_flight",
                "Action request is already executing",
                true,
            );
            vec![ProtocolEnvelope::action_result(
                current_rev,
                Some(message_id.to_string()),
                &result,
            )]
        }
        BeginOutcome::Conflict => {
            let result = build_rejected_action_result(
                message_id,
                req,
                "idempotency_conflict",
                "Duplicate message_id reused with different action parameters",
                true,
            );
            vec![ProtocolEnvelope::action_result(
                current_rev,
                Some(message_id.to_string()),
                &result,
            )]
        }
        BeginOutcome::Proceed => {
            let config = runtime.config_store.get().await;
            let action_ref = config.actions.iter().find(|a| a.id == req.action_id);
            let is_mic_mute = action_ref.is_some_and(action_contains_mic_mute);
            let is_kbd_shortcut = action_ref.is_some_and(|a| {
                a.action_type == ActionType::KeyboardShortcut
                    && !a
                        .parameters
                        .shortcut
                        .as_deref()
                        .is_some_and(crate::actions::is_media_only_shortcut)
            });
            if is_kbd_shortcut {
                if let Some(target_exe) = find_auto_switch_exe_for_button(&config, &req.button_id) {
                    let exe_owned = target_exe.to_string();
                    let _ = tokio::task::spawn_blocking(move || {
                        let _ = crate::actions::focus_window_for_exe(&exe_owned);
                    })
                    .await;
                }
            }
            let toggle_index = runtime.get_toggle_index(&req.button_id).await;
            let session_snapshot = session.clone();
            let req_snapshot = req.clone();
            let msg_id = message_id.to_string();
            let config_rev = config.revision;
            let result = validate_and_execute_action_async(
                &session_snapshot,
                &config,
                &req_snapshot,
                &msg_id,
                Some(&runtime.obs_client),
                Some(&runtime.soundboard),
                toggle_index,
            )
            .await;

            runtime
                .deduplicator
                .complete_request(message_id, result.clone())
                .await;

            let toggle_advanced = result.status == ActionStatus::Succeeded
                && runtime
                    .advance_toggle_index_if_applicable(&config, &req.button_id, &req.action_id)
                    .await;

            if (result.status == ActionStatus::Succeeded && is_mic_mute) || toggle_advanced {
                runtime.broadcast_host_state().await;
            }

            let mut out = vec![ProtocolEnvelope::action_result(
                config_rev,
                Some(message_id.to_string()),
                &result,
            )];
            if result.code.as_deref() == Some("revision_mismatch") {
                let latest = runtime.config_store.get().await;
                out.push(ProtocolEnvelope::snapshot(&latest, None));
            }
            out
        }
    }
}

/// Normalizes an executable path or name to its lowercase `.exe` basename.
pub fn normalize_exe_basename(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    trimmed
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(trimmed)
        .trim()
        .to_ascii_lowercase()
}

fn is_pocketdeck_exe(exe_name: &str) -> bool {
    matches!(
        normalize_exe_basename(exe_name).as_str(),
        "pocketdeck.exe" | "pocketdeck-desktop.exe" | "pocketdeck-client.exe"
    )
}

/// Returns the first non-auto-switch profile id (Home/Default), if any.
pub fn find_home_profile_id(config: &DeckConfig) -> Option<String> {
    config
        .profiles
        .iter()
        .find(|p| {
            p.auto_switch_exe
                .as_deref()
                .is_none_or(|s| s.trim().is_empty())
        })
        .map(|p| p.id.clone())
}

/// Finds the first profile whose `auto_switch_exe` exactly matches the normalized
/// foreground `.exe` basename (case-insensitive, never empty-string or substring).
pub fn match_auto_switch_profile(config: &DeckConfig, fg_exe: &str) -> Option<String> {
    let clean_fg = normalize_exe_basename(fg_exe);
    if clean_fg.is_empty() {
        return None;
    }
    config.profiles.iter().find_map(|p| {
        let rule = p.auto_switch_exe.as_deref()?;
        let clean_rule = normalize_exe_basename(rule);
        if !clean_rule.is_empty() && clean_rule == clean_fg {
            Some(p.id.clone())
        } else {
            None
        }
    })
}

/// Returns the `auto_switch_exe` of the profile containing `button_id`, if any.
fn find_auto_switch_exe_for_button<'a>(config: &'a DeckConfig, button_id: &str) -> Option<&'a str> {
    for profile in &config.profiles {
        let Some(exe) = profile
            .auto_switch_exe
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        for page in &profile.pages {
            if page.buttons.iter().any(|b| b.id == button_id) {
                return Some(exe);
            }
        }
    }
    None
}

/// Computes live visual states for stateful buttons (OBS, mic mute, toggle cycle, soundboard playback).
pub fn compute_button_states(
    config: &DeckConfig,
    mic_muted: Option<bool>,
    obs: &ObsLiveState,
    toggle_indices: &HashMap<String, usize>,
    playing_audio_keys: &HashSet<String>,
) -> ButtonStatePayload {
    let actions_by_id: HashMap<&str, &ActionConfig> =
        config.actions.iter().map(|a| (a.id.as_str(), a)).collect();
    let mut seen_buttons = HashSet::new();
    let mut states = Vec::new();

    let mut all_buttons: Vec<&ButtonItem> = config
        .profiles
        .iter()
        .flat_map(|p| p.pages.iter())
        .flat_map(|pg| pg.buttons.iter())
        .collect();
    for action in &config.actions {
        if action.action_type == ActionType::Folder {
            if let Some(btns) = action.parameters.buttons.as_deref() {
                all_buttons.extend(btns.iter());
            }
        }
    }

    for btn in all_buttons {
        if !seen_buttons.insert(btn.id.as_str()) {
            continue;
        }
        let Some(action_id) = btn.action_id.as_deref() else {
            continue;
        };
        let Some(action) = actions_by_id.get(action_id) else {
            continue;
        };

        let is_playing_button = playing_audio_keys.contains(&btn.id);

        let entry = match action.action_type {
            ActionType::ObsToggleStream => Some(ButtonStateEntry {
                button_id: btn.id.clone(),
                state: if obs.streaming {
                    ButtonVisualState::Live
                } else {
                    ButtonVisualState::Idle
                },
                detail: Some(if obs.streaming { "Live" } else { "Offline" }.to_string()),
                toggle_index: None,
                playing: None,
            }),
            ActionType::ObsToggleRecord => Some(ButtonStateEntry {
                button_id: btn.id.clone(),
                state: if obs.recording {
                    ButtonVisualState::Live
                } else {
                    ButtonVisualState::Idle
                },
                detail: Some(if obs.recording { "Recording" } else { "Idle" }.to_string()),
                toggle_index: None,
                playing: None,
            }),
            ActionType::ObsSetScene => {
                let target_scene = action.parameters.scene_name.as_deref().map(str::trim);
                let is_active = obs.connected
                    && target_scene.is_some()
                    && obs.current_scene.as_deref() == target_scene;
                Some(ButtonStateEntry {
                    button_id: btn.id.clone(),
                    state: if is_active {
                        ButtonVisualState::Active
                    } else {
                        ButtonVisualState::Idle
                    },
                    detail: obs.current_scene.clone(),
                    toggle_index: None,
                    playing: None,
                })
            }
            ActionType::ObsToggleMute => {
                let input_name = action.parameters.input_name.as_deref().map(str::trim);
                let muted = input_name.and_then(|name| obs.muted_inputs.get(name).copied());
                let state = match muted {
                    Some(true) => ButtonVisualState::Muted,
                    Some(false) => ButtonVisualState::Active,
                    None => ButtonVisualState::Idle,
                };
                Some(ButtonStateEntry {
                    button_id: btn.id.clone(),
                    state,
                    detail: None,
                    toggle_index: None,
                    playing: None,
                })
            }
            ActionType::SystemControl
                if action.parameters.control == Some(SystemControlKind::MicMute) =>
            {
                let state = match mic_muted {
                    Some(true) => ButtonVisualState::Muted,
                    Some(false) => ButtonVisualState::Active,
                    None => ButtonVisualState::Idle,
                };
                Some(ButtonStateEntry {
                    button_id: btn.id.clone(),
                    state,
                    detail: None,
                    toggle_index: None,
                    playing: None,
                })
            }
            ActionType::Toggle => {
                let total = action.parameters.states.as_deref().map_or(0, |s| s.len());
                let idx = if total > 0 {
                    toggle_indices.get(&btn.id).copied().unwrap_or(0) % total
                } else {
                    0
                };
                let label = action
                    .parameters
                    .states
                    .as_deref()
                    .and_then(|s| s.get(idx))
                    .map(|s| s.label.clone());
                Some(ButtonStateEntry {
                    button_id: btn.id.clone(),
                    state: if is_playing_button {
                        ButtonVisualState::Live
                    } else if idx > 0 {
                        ButtonVisualState::Active
                    } else {
                        ButtonVisualState::Idle
                    },
                    detail: label,
                    toggle_index: Some(idx),
                    playing: if is_playing_button { Some(true) } else { None },
                })
            }
            ActionType::Soundboard => {
                let path_key = action
                    .parameters
                    .audio_path
                    .as_deref()
                    .and_then(|raw| validate_audio_path(raw).ok())
                    .map(|p| normalize_audio_key(&p));
                let playing = is_playing_button
                    || path_key
                        .as_deref()
                        .is_some_and(|k| playing_audio_keys.contains(k));
                Some(ButtonStateEntry {
                    button_id: btn.id.clone(),
                    state: if playing {
                        ButtonVisualState::Live
                    } else {
                        ButtonVisualState::Idle
                    },
                    detail: None,
                    toggle_index: None,
                    playing: Some(playing),
                })
            }
            _ => {
                if is_playing_button {
                    Some(ButtonStateEntry {
                        button_id: btn.id.clone(),
                        state: ButtonVisualState::Live,
                        detail: None,
                        toggle_index: None,
                        playing: Some(true),
                    })
                } else {
                    None
                }
            }
        };

        if let Some(item) = entry {
            states.push(item);
        }
    }

    ButtonStatePayload {
        states,
        obs: Some(obs.clone()),
    }
}

/// Resolves the primary outbound LAN IPv4 address using the OS routing table
/// without sending network traffic. Falls back to 127.0.0.1 when offline.
pub fn detect_lan_ipv4() -> String {
    let Ok(socket) = UdpSocket::bind("0.0.0.0:0") else {
        return "127.0.0.1".to_string();
    };
    if socket.connect("8.8.8.8:80").is_err() {
        return "127.0.0.1".to_string();
    }
    match socket.local_addr() {
        Ok(addr) if addr.ip().is_ipv4() && !addr.ip().is_loopback() => addr.ip().to_string(),
        _ => "127.0.0.1".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::protocol::ActionResultPayload;

    fn test_runtime(name: &str) -> (Arc<ServerRuntime>, PathBuf, PathBuf, PathBuf) {
        let base = std::env::temp_dir().join("pocketdeck-tests");
        let id = Uuid::new_v4();
        let config_path = base.join(format!("{name}-cfg-{id}.json"));
        let devices_path = base.join(format!("{name}-dev-{id}.json"));
        let obs_path = base.join(format!("{name}-obs-{id}.json"));
        let store = Arc::new(ConfigStore::load_or_init(config_path.clone()).expect("init store"));
        let device_store =
            Arc::new(PairedDeviceStore::load_or_init(devices_path.clone()).expect("init devices"));
        let obs_client = ObsClient::load_or_init(obs_path.clone()).expect("init obs");
        let theme_cache = Arc::new(AppThemeCache::load_or_init(
            base.join(format!("{name}-themes-{id}.json")),
        ));
        let settings_store = Arc::new(StudioSettingsStore::load_or_init(
            base.join(format!("{name}-settings-{id}.json")),
        ));
        let host_identity = HostIdentity {
            pc_id: Uuid::new_v4().to_string(),
            pc_name: "Test-PC".to_string(),
        };
        let runtime = ServerRuntime::new(
            store,
            device_store,
            obs_client,
            theme_cache,
            settings_store,
            host_identity,
        )
        .expect("runtime");
        (runtime, config_path, devices_path, obs_path)
    }

    async fn pair_test_session(
        runtime: &Arc<ServerRuntime>,
        session: &mut DeviceSession,
    ) -> (String, String) {
        let pin = runtime.pairing_info().await.expect("pairing info").pin;
        let pair_req = serde_json::json!({
            "protocol_version": PROTOCOL_VERSION,
            "revision": 1,
            "message_id": "pair-msg-1",
            "type": "PAIR_REQUEST",
            "payload": {
                "pin": pin,
                "device_name": "Test Phone"
            }
        })
        .to_string();
        let mut mixer_sub = false;
        let res = handle_client_text(runtime, session, &mut mixer_sub, &pair_req).await;
        assert_eq!(res.len(), 1);
        assert_eq!(res[0].message_type, MessageType::PairResult);
        let payload: PairResultPayload =
            serde_json::from_value(res[0].payload.clone()).expect("pair payload");
        assert!(payload.paired);
        (
            payload.device_id.expect("device_id"),
            payload.device_token.expect("device_token"),
        )
    }

    #[test]
    fn embedded_client_includes_index_and_manifest_with_no_store_headers() {
        let index_resp = serve_embedded_file("index.html").expect("index.html");
        assert_eq!(
            index_resp
                .headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-store, no-cache, must-revalidate")
        );
        assert!(ClientAssets::get("manifest.json").is_some());
    }

    #[tokio::test]
    async fn runtime_snapshot_defaults_to_starting_on_port_9420() {
        let (runtime, cfg_path, dev_path, obs_path) = test_runtime("snapshot");
        let snapshot = runtime.snapshot().await;
        assert_eq!(snapshot.status, ServerLifecycleStatus::Starting);
        assert_eq!(snapshot.bind_address, "0.0.0.0:9420");
        assert!(snapshot.lan_url.ends_with(":9420/deck"));
        assert_eq!(snapshot.active_clients, 0);
        assert_eq!(snapshot.revision, 1);

        let info = runtime.pairing_info().await.expect("pairing info");
        assert_eq!(info.pin.len(), 6);
        assert!(info.pairing_url.ends_with(&format!(":9420/deck?pin={}", info.pin)));
        assert!(info.qr_svg.contains("<svg "));

        let _ = std::fs::remove_file(cfg_path);
        let _ = std::fs::remove_file(dev_path);
        let _ = std::fs::remove_file(obs_path);
    }

    #[tokio::test]
    async fn unpaired_client_can_only_send_pair_request() {
        let (runtime, cfg_path, dev_path, obs_path) = test_runtime("unpaired-gate");
        let mut session = DeviceSession::unpaired("sock-1");

        for (msg_type, payload) in [
            (
                "SYNC_CHECK",
                serde_json::json!({ "last_revision": 0, "force_snapshot": true }),
            ),
            (
                "ACTION_REQUEST",
                serde_json::json!({
                    "button_id": "btn-ping",
                    "action_id": "act-ping",
                    "source_revision": 1,
                    "device_token": "fake"
                }),
            ),
            ("PING", serde_json::json!({ "timestamp": 1 })),
        ] {
            let raw = serde_json::json!({
                "protocol_version": PROTOCOL_VERSION,
                "revision": 1,
                "message_id": format!("m-{msg_type}"),
                "type": msg_type,
                "payload": payload
            })
            .to_string();
            let mut mixer_sub = false;
            let res = handle_client_text(&runtime, &mut session, &mut mixer_sub, &raw).await;
            assert_eq!(res.len(), 1);
            assert_eq!(res[0].message_type, MessageType::Error);
            assert_eq!(res[0].payload["code"], "pairing_required");
        }

        let _ = std::fs::remove_file(cfg_path);
        let _ = std::fs::remove_file(dev_path);
        let _ = std::fs::remove_file(obs_path);
    }

    #[tokio::test]
    async fn pairing_reconnect_and_revocation_block_actions() {
        let (runtime, cfg_path, dev_path, obs_path) = test_runtime("pair-revoke");
        let mut session = DeviceSession::unpaired("sock-1");
        let (device_id, token) = pair_test_session(&runtime, &mut session).await;

        // Wrong token in ACTION_REQUEST is rejected by DeviceSession hook.
        let bad_action = serde_json::json!({
            "protocol_version": PROTOCOL_VERSION,
            "revision": 1,
            "message_id": "act-bad",
            "type": "ACTION_REQUEST",
            "payload": {
                "button_id": "btn-ping",
                "action_id": "act-ping",
                "source_revision": 1,
                "device_token": "wrong-token"
            }
        })
        .to_string();
        let mut mixer_sub = false;
        let res = handle_client_text(&runtime, &mut session, &mut mixer_sub, &bad_action).await;
        assert_eq!(res[0].message_type, MessageType::ActionResult);
        let bad_payload: ActionResultPayload =
            serde_json::from_value(res[0].payload.clone()).expect("payload");
        assert_eq!(bad_payload.status, ActionStatus::Rejected);
        assert_eq!(bad_payload.code.as_deref(), Some("unauthorized"));

        // Reconnect on a new socket using stored device_token succeeds.
        let mut session2 = DeviceSession::unpaired("sock-2");
        let reconnect_req = serde_json::json!({
            "protocol_version": PROTOCOL_VERSION,
            "revision": 1,
            "message_id": "reauth-1",
            "type": "PAIR_REQUEST",
            "payload": { "device_token": token.clone() }
        })
        .to_string();
        let mut mixer_sub2 = false;
        let reauth =
            handle_client_text(&runtime, &mut session2, &mut mixer_sub2, &reconnect_req).await;
        assert_eq!(reauth[0].message_type, MessageType::PairResult);
        assert_eq!(reauth[0].payload["paired"], true);

        // Revoke device -> live session2 ACTION_REQUEST fails immediately via DeviceSession hook.
        assert!(runtime.revoke_paired_device(&device_id).await.expect("revoke"));
        let action_after_revoke = serde_json::json!({
            "protocol_version": PROTOCOL_VERSION,
            "revision": 1,
            "message_id": "act-revoked",
            "type": "ACTION_REQUEST",
            "payload": {
                "button_id": "btn-ping",
                "action_id": "act-ping",
                "source_revision": 1,
                "device_token": token
            }
        })
        .to_string();
        let revoked_res =
            handle_client_text(&runtime, &mut session2, &mut mixer_sub2, &action_after_revoke)
                .await;
        let revoked_payload: ActionResultPayload =
            serde_json::from_value(revoked_res[0].payload.clone()).expect("payload");
        assert_eq!(revoked_payload.status, ActionStatus::Rejected);
        assert_eq!(revoked_payload.code.as_deref(), Some("unauthorized"));

        let _ = std::fs::remove_file(cfg_path);
        let _ = std::fs::remove_file(dev_path);
        let _ = std::fs::remove_file(obs_path);
    }

    #[tokio::test]
    async fn sync_check_returns_ack_patches_or_snapshot_appropriately() {
        let (runtime, cfg_path, dev_path, obs_path) = test_runtime("sync");

        // Fresh client (last_revision = 0) gets CONFIG_SNAPSHOT.
        let res = runtime
            .resolve_sync_check(
                &SyncCheckRequestPayload {
                    last_revision: 0,
                    force_snapshot: false,
                },
                "sync-1",
            )
            .await;
        assert_eq!(res.len(), 1);
        assert_eq!(res[0].message_type, MessageType::ConfigSnapshot);

        // Client at current revision gets SYNC_CHECK ack.
        let res = runtime
            .resolve_sync_check(
                &SyncCheckRequestPayload {
                    last_revision: 1,
                    force_snapshot: false,
                },
                "sync-2",
            )
            .await;
        assert_eq!(res.len(), 1);
        assert_eq!(res[0].message_type, MessageType::SyncCheck);

        // Publish two edits -> client at r1 gets 2 contiguous CONFIG_PATCH frames.
        for label in ["Step 2", "Step 3"] {
            let (updated, patch) = runtime
                .config_store()
                .commit_update(None, |prev| {
                    let mut next = prev.clone();
                    next.profiles[0].pages[0].buttons[0].label = label.to_string();
                    Ok(next)
                })
                .await
                .expect("commit");
            runtime.publish_config_update(&updated, patch).await;
        }

        let res = runtime
            .resolve_sync_check(
                &SyncCheckRequestPayload {
                    last_revision: 1,
                    force_snapshot: false,
                },
                "sync-3",
            )
            .await;
        assert_eq!(res.len(), 2);
        assert_eq!(res[0].message_type, MessageType::ConfigPatch);
        assert_eq!(res[0].revision, 2);
        assert_eq!(res[1].message_type, MessageType::ConfigPatch);
        assert_eq!(res[1].revision, 3);

        // force_snapshot overrides patch catch-up.
        let res = runtime
            .resolve_sync_check(
                &SyncCheckRequestPayload {
                    last_revision: 2,
                    force_snapshot: true,
                },
                "sync-4",
            )
            .await;
        assert_eq!(res.len(), 1);
        assert_eq!(res[0].message_type, MessageType::ConfigSnapshot);

        let _ = std::fs::remove_file(cfg_path);
        let _ = std::fs::remove_file(dev_path);
        let _ = std::fs::remove_file(obs_path);
    }

    #[tokio::test]
    async fn duplicate_action_request_message_id_does_not_double_fire() {
        let (runtime, cfg_path, dev_path, obs_path) = test_runtime("dedup-ws");
        let mut session = DeviceSession::unpaired("test-device");
        let (_device_id, token) = pair_test_session(&runtime, &mut session).await;

        let req = serde_json::json!({
            "protocol_version": PROTOCOL_VERSION,
            "revision": 1,
            "message_id": "tap-uuid-123",
            "type": "ACTION_REQUEST",
            "payload": {
                "button_id": "btn-ping",
                "action_id": "act-ping",
                "source_revision": 1,
                "device_token": token
            }
        })
        .to_string();

        let mut mixer_sub = false;
        let first = handle_client_text(&runtime, &mut session, &mut mixer_sub, &req).await;
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].message_type, MessageType::ActionResult);
        let first_payload: ActionResultPayload =
            serde_json::from_value(first[0].payload.clone()).expect("payload");
        assert_eq!(first_payload.status, ActionStatus::Succeeded);
        assert!(!first_payload.deduplicated);

        let second = handle_client_text(&runtime, &mut session, &mut mixer_sub, &req).await;
        assert_eq!(second.len(), 1);
        let second_payload: ActionResultPayload =
            serde_json::from_value(second[0].payload.clone()).expect("payload");
        assert_eq!(second_payload.status, ActionStatus::Succeeded);
        assert!(second_payload.deduplicated);

        let _ = std::fs::remove_file(cfg_path);
        let _ = std::fs::remove_file(dev_path);
        let _ = std::fs::remove_file(obs_path);
    }

    #[tokio::test]
    async fn graceful_shutdown_releases_tcp_listener_immediately() {
        let (runtime, cfg_path, dev_path, obs_path) = test_runtime("shutdown-release");
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind ephemeral port");
        let bound_addr = listener.local_addr().expect("local addr");

        let rt_clone = Arc::clone(&runtime);
        let server_task = tokio::spawn(async move {
            rt_clone.serve_listener(listener, false).await;
        });

        // Wait briefly until server transitions to Running.
        for _ in 0..40 {
            if runtime.snapshot().await.status == ServerLifecycleStatus::Running {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(runtime.snapshot().await.status, ServerLifecycleStatus::Running);

        runtime.shutdown_and_wait(Duration::from_secs(2)).await;
        server_task.await.expect("server task joined");
        assert_eq!(runtime.snapshot().await.status, ServerLifecycleStatus::Stopped);

        // Immediately rebinding the same port must succeed with zero orphaned listener.
        let rebound = TcpListener::bind(bound_addr).await;
        assert!(rebound.is_ok(), "port {bound_addr} was still held after shutdown");

        let _ = std::fs::remove_file(cfg_path);
        let _ = std::fs::remove_file(dev_path);
        let _ = std::fs::remove_file(obs_path);
    }

    #[test]
    fn computes_live_obs_button_states_and_matches_auto_switch_profiles() {
        use crate::config::{default_config, ActionParameters, ActionTarget, GridConfig, Page, Profile};
        use std::collections::BTreeMap;

        let mut cfg = default_config();
        cfg.profiles[0].auto_switch_exe = Some("Code.exe".to_string());
        cfg.profiles.push(Profile {
            id: "pf-obs".to_string(),
            name: "OBS Studio".to_string(),
            auto_switch_exe: Some("obs64.exe".to_string()),
            pages: vec![Page {
                id: "pg-obs".to_string(),
                name: "OBS".to_string(),
                grid: GridConfig { columns: 2, rows: 2 },
                buttons: vec![
                    ButtonItem {
                        id: "btn-live".to_string(),
                        label: "Go Live".to_string(),
                        icon: Some("live".to_string()),
                        color: Some("#FF453A".to_string()),
                        row: 0,
                        col: 0,
                        action_id: Some("act-live".to_string()),
                        secondary_action_id: None,
                    },
                    ButtonItem {
                        id: "btn-rec".to_string(),
                        label: "Record".to_string(),
                        icon: Some("record".to_string()),
                        color: Some("#FF453A".to_string()),
                        row: 0,
                        col: 1,
                        action_id: Some("act-rec".to_string()),
                        secondary_action_id: None,
                    },
                    ButtonItem {
                        id: "btn-scene".to_string(),
                        label: "Gaming".to_string(),
                        icon: Some("monitor".to_string()),
                        color: Some("#0A84FF".to_string()),
                        row: 1,
                        col: 0,
                        action_id: Some("act-scene".to_string()),
                        secondary_action_id: None,
                    },
                    ButtonItem {
                        id: "btn-obs-mic".to_string(),
                        label: "OBS Mic".to_string(),
                        icon: Some("mic".to_string()),
                        color: Some("#30D158".to_string()),
                        row: 1,
                        col: 1,
                        action_id: Some("act-obs-mic".to_string()),
                        secondary_action_id: None,
                    },
                ],
            }],
        });
        cfg.actions.extend([
            ActionConfig {
                id: "act-live".to_string(),
                name: "Go Live".to_string(),
                target: ActionTarget::WindowsHost,
                enabled: true,
                action_type: ActionType::ObsToggleStream,
                parameters: ActionParameters::default(),
            },
            ActionConfig {
                id: "act-rec".to_string(),
                name: "Record".to_string(),
                target: ActionTarget::WindowsHost,
                enabled: true,
                action_type: ActionType::ObsToggleRecord,
                parameters: ActionParameters::default(),
            },
            ActionConfig {
                id: "act-scene".to_string(),
                name: "Scene".to_string(),
                target: ActionTarget::WindowsHost,
                enabled: true,
                action_type: ActionType::ObsSetScene,
                parameters: ActionParameters {
                    scene_name: Some("Gaming".to_string()),
                    ..Default::default()
                },
            },
            ActionConfig {
                id: "act-obs-mic".to_string(),
                name: "Mic".to_string(),
                target: ActionTarget::WindowsHost,
                enabled: true,
                action_type: ActionType::ObsToggleMute,
                parameters: ActionParameters {
                    input_name: Some("Mic/Aux".to_string()),
                    ..Default::default()
                },
            },
        ]);

        assert_eq!(
            match_auto_switch_profile(&cfg, "OBS64.EXE").as_deref(),
            Some("pf-obs")
        );
        assert_eq!(
            match_auto_switch_profile(&cfg, "code.exe").as_deref(),
            Some("default")
        );
        assert_eq!(match_auto_switch_profile(&cfg, "notepad.exe"), None);

        let mut muted_inputs = BTreeMap::new();
        muted_inputs.insert("Mic/Aux".to_string(), true);
        let obs = ObsLiveState {
            connected: true,
            streaming: true,
            recording: false,
            current_scene: Some("Gaming".to_string()),
            muted_inputs,
        };
        let payload = compute_button_states(&cfg, Some(false), &obs, &HashMap::new(), &HashSet::new());
        let state_of = |id: &str| {
            payload
                .states
                .iter()
                .find(|s| s.button_id == id)
                .map(|s| s.state)
        };
        assert_eq!(state_of("btn-live"), Some(ButtonVisualState::Live));
        assert_eq!(state_of("btn-rec"), Some(ButtonVisualState::Idle));
        assert_eq!(state_of("btn-scene"), Some(ButtonVisualState::Active));
        assert_eq!(state_of("btn-obs-mic"), Some(ButtonVisualState::Muted));
    }

    #[tokio::test]
    async fn toggle_action_advances_state_and_syncs_button_states() {
        use crate::config::{ActionParameters, ActionTarget, SequenceStepAction, ToggleStateItem};

        let (runtime, cfg_path, dev_path, obs_path) = test_runtime("toggle-sync");
        runtime
            .config_store()
            .commit_update(None, |prev| {
                let mut next = prev.clone();
                next.actions.push(ActionConfig {
                    id: "act-toggle-1".to_string(),
                    name: "Cycle Ping".to_string(),
                    target: ActionTarget::WindowsHost,
                    enabled: true,
                    action_type: ActionType::Toggle,
                    parameters: ActionParameters {
                        states: Some(vec![
                            ToggleStateItem {
                                label: "One".to_string(),
                                icon: Some("zap".to_string()),
                                color: Some("#0A84FF".to_string()),
                                actions: vec![SequenceStepAction {
                                    action_type: ActionType::HostPing,
                                    parameters: ActionParameters::default(),
                                }],
                            },
                            ToggleStateItem {
                                label: "Two".to_string(),
                                icon: Some("star".to_string()),
                                color: Some("#30D158".to_string()),
                                actions: vec![SequenceStepAction {
                                    action_type: ActionType::HostPing,
                                    parameters: ActionParameters::default(),
                                }],
                            },
                        ]),
                        ..Default::default()
                    },
                });
                next.profiles[0].pages[0].buttons[0].action_id = Some("act-toggle-1".to_string());
                Ok(next)
            })
            .await
            .expect("commit toggle");

        let mut session = DeviceSession::unpaired("sock-1");
        let (_dev_id, token) = pair_test_session(&runtime, &mut session).await;

        let cfg = runtime.config_store().get().await;
        let btn_id = cfg.profiles[0].pages[0].buttons[0].id.clone();
        assert_eq!(runtime.get_toggle_index(&btn_id).await, 0);

        let req = ActionRequestPayload {
            button_id: btn_id.clone(),
            action_id: "act-toggle-1".to_string(),
            source_revision: cfg.revision,
            device_token: token,
        };
        let res = validate_and_execute_action_async(
            &session,
            &cfg,
            &req,
            "m-toggle-1",
            None,
            None,
            runtime.get_toggle_index(&btn_id).await,
        )
        .await;
        assert_eq!(res.status, ActionStatus::Succeeded);
        assert!(runtime
            .advance_toggle_index_if_applicable(&cfg, &btn_id, "act-toggle-1")
            .await);
        assert_eq!(runtime.get_toggle_index(&btn_id).await, 1);

        let payload = runtime.current_button_states_payload().await;
        let entry = payload
            .states
            .iter()
            .find(|s| s.button_id == btn_id)
            .expect("toggle state entry");
        assert_eq!(entry.toggle_index, Some(1));
        assert_eq!(entry.detail.as_deref(), Some("Two"));

        let _ = std::fs::remove_file(cfg_path);
        let _ = std::fs::remove_file(dev_path);
        let _ = std::fs::remove_file(obs_path);
    }

    #[tokio::test]
    async fn websocket_accepts_tauri_origins_and_pairs_cleanly() {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        use tokio_tungstenite::tungstenite::Message as WsMessage;

        let (runtime, cfg_path, dev_path, obs_path) = test_runtime("tauri-origin-ws");
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind ephemeral port");
        let bound_addr = listener.local_addr().expect("local addr");

        let rt_clone = Arc::clone(&runtime);
        let server_task = tokio::spawn(async move {
            rt_clone.serve_listener(listener, false).await;
        });

        for _ in 0..40 {
            if runtime.snapshot().await.status == ServerLifecycleStatus::Running {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        let pin = runtime.pairing_info().await.expect("pairing info").pin;
        for origin in ["http://tauri.localhost", "tauri://localhost"] {
            let mut req = format!("ws://{bound_addr}/ws")
                .into_client_request()
                .expect("ws request");
            req.headers_mut()
                .insert("Origin", origin.parse().expect("origin header"));

            let (mut ws_stream, resp) = tokio_tungstenite::connect_async(req)
                .await
                .expect("ws connect from tauri origin");
            assert_eq!(resp.status(), StatusCode::SWITCHING_PROTOCOLS);

            let pair_req = serde_json::json!({
                "protocol_version": PROTOCOL_VERSION,
                "revision": 0,
                "message_id": format!("pair-{origin}"),
                "type": "PAIR_REQUEST",
                "payload": {
                    "pin": pin,
                    "device_name": "Android"
                }
            })
            .to_string();
            ws_stream
                .send(WsMessage::Text(pair_req.into()))
                .await
                .expect("send pair");

            let pair_reply = ws_stream
                .next()
                .await
                .expect("pair response")
                .expect("valid ws frame");
            let pair_env: ProtocolEnvelope =
                serde_json::from_str(pair_reply.to_text().expect("text")).expect("json");
            assert_eq!(pair_env.message_type, MessageType::PairResult);
            assert_eq!(pair_env.payload["paired"], true);

            let sync_req = serde_json::json!({
                "protocol_version": PROTOCOL_VERSION,
                "revision": 0,
                "message_id": format!("sync-{origin}"),
                "type": "SYNC_CHECK",
                "payload": { "last_revision": 0, "force_snapshot": true }
            })
            .to_string();
            ws_stream
                .send(WsMessage::Text(sync_req.into()))
                .await
                .expect("send sync");

            let sync_reply = ws_stream
                .next()
                .await
                .expect("sync response")
                .expect("valid sync frame");
            let sync_env: ProtocolEnvelope =
                serde_json::from_str(sync_reply.to_text().expect("text")).expect("json");
            assert_eq!(sync_env.message_type, MessageType::ConfigSnapshot);

            let _ = ws_stream.close(None).await;
        }

        runtime.shutdown_and_wait(Duration::from_secs(2)).await;
        server_task.await.expect("server task joined");

        let _ = std::fs::remove_file(cfg_path);
        let _ = std::fs::remove_file(dev_path);
        let _ = std::fs::remove_file(obs_path);
    }

    #[test]
    fn auto_switch_matching_is_strict_and_never_falls_back_to_discord() {
        use crate::config::{default_config, Profile};

        let mut cfg = default_config();
        cfg.profiles[0].auto_switch_exe = None; // Home profile
        cfg.profiles.push(Profile {
            id: "pf-discord".to_string(),
            name: "Discord".to_string(),
            auto_switch_exe: Some("discord.exe".to_string()),
            pages: vec![],
        });
        cfg.profiles.push(Profile {
            id: "pf-empty-rule".to_string(),
            name: "No Rule".to_string(),
            auto_switch_exe: Some("   ".to_string()),
            pages: vec![],
        });

        assert_eq!(
            match_auto_switch_profile(&cfg, "discord.exe").as_deref(),
            Some("pf-discord")
        );
        assert_eq!(
            match_auto_switch_profile(&cfg, "DISCORD.EXE").as_deref(),
            Some("pf-discord")
        );
        assert_eq!(
            match_auto_switch_profile(&cfg, r"C:\Users\me\AppData\Local\Discord\Discord.exe")
                .as_deref(),
            Some("pf-discord")
        );
        assert_eq!(match_auto_switch_profile(&cfg, "chrome.exe"), None);
        assert_eq!(match_auto_switch_profile(&cfg, "notepad.exe"), None);
        assert_eq!(match_auto_switch_profile(&cfg, "discord"), None);
        assert_eq!(match_auto_switch_profile(&cfg, ""), None);
        assert_eq!(match_auto_switch_profile(&cfg, "   "), None);
        assert_eq!(find_home_profile_id(&cfg).as_deref(), Some("default"));
    }
}

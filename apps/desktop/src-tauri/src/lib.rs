use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, RunEvent, State, WindowEvent};

mod actions;
mod approval_relay;
mod audio_mixer;
mod config;
mod discord_mixer;
mod discovery;
mod mdns;
mod mic_level;
mod obs;
mod pairing;
mod profile_generator;
mod protocol;
mod server;
mod soundboard;
mod telemetry;
mod theme_extractor;
mod tls;

use approval_relay::ApprovalRelayManager;
use discord_mixer::{DiscordMixerManager, DiscordRpcSettings, DISCORD_SETTINGS_FILE_NAME};
use tls::{HostTlsIdentityManager, HostTlsMetadata, HOST_TLS_IDENTITY_FILE_NAME};

use config::{
    action_contains_mic_mute, build_exported_profile_config, collect_referenced_action_ids,
    import_profile_from_json, write_atomic_json, ActionConfig, ActionType, ButtonItem, ConfigStore,
    DeckConfig, GridConfig, CONFIG_FILE_NAME,
};
use discovery::{HostIdentity, HOST_IDENTITY_FILE_NAME};
use obs::{ObsClient, ObsStatusSnapshot, OBS_SETTINGS_FILE_NAME};
use pairing::{PairedDeviceInfo, PairedDeviceStore, PAIRED_DEVICES_FILE_NAME};
use profile_generator::{
    detect_template_kind, insert_generated_page, RunningAppInfo, StudioSettings,
    StudioSettingsStore, STUDIO_SETTINGS_FILE_NAME,
};
use protocol::{
    ActiveAppThemePayload, AudioDataFlow, AudioMixerStatePayload, ButtonStatePayload,
    MediaControlCommand, SystemTelemetryPayload,
};
use server::{PairingInfoSnapshot, ServerRuntime, ServerStatusSnapshot};
use theme_extractor::{friendly_app_name, AppThemeCache, THEME_CACHE_FILE_NAME};

async fn commit_and_broadcast<F>(
    runtime: &Arc<ServerRuntime>,
    expected_revision: Option<u64>,
    mutator: F,
) -> Result<DeckConfig, String>
where
    F: FnOnce(&DeckConfig) -> Result<DeckConfig, String>,
{
    let (updated, patch) = runtime
        .config_store()
        .commit_update(expected_revision, mutator)
        .await?;
    runtime.publish_config_update(&updated, patch).await;
    Ok(updated)
}

#[tauri::command]
async fn get_server_status(
    runtime: State<'_, Arc<ServerRuntime>>,
) -> Result<ServerStatusSnapshot, String> {
    Ok(runtime.snapshot().await)
}

#[tauri::command]
async fn get_pairing_info(
    runtime: State<'_, Arc<ServerRuntime>>,
) -> Result<PairingInfoSnapshot, String> {
    runtime.pairing_info().await
}

#[tauri::command]
async fn regenerate_pairing_pin(
    runtime: State<'_, Arc<ServerRuntime>>,
) -> Result<PairingInfoSnapshot, String> {
    runtime.regenerate_pin().await
}

#[tauri::command]
async fn list_paired_devices(
    runtime: State<'_, Arc<ServerRuntime>>,
) -> Result<Vec<PairedDeviceInfo>, String> {
    Ok(runtime.list_paired_devices().await)
}

#[tauri::command]
async fn revoke_paired_device(
    runtime: State<'_, Arc<ServerRuntime>>,
    device_id: String,
) -> Result<bool, String> {
    runtime.revoke_paired_device(&device_id).await
}

#[tauri::command]
async fn pick_executable() -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(actions::pick_executable)
        .await
        .map_err(|err| format!("Application picker failed: {err}"))?
}

#[tauri::command]
async fn pick_audio_file() -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(actions::pick_audio_file)
        .await
        .map_err(|err| format!("Audio file picker failed: {err}"))?
}

#[tauri::command]
async fn pick_script_file() -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(actions::pick_script_file)
        .await
        .map_err(|err| format!("Script file picker failed: {err}"))?
}

#[tauri::command]
async fn get_active_app_theme(
    runtime: State<'_, Arc<ServerRuntime>>,
) -> Result<Option<ActiveAppThemePayload>, String> {
    Ok(runtime.current_theme().await)
}

#[tauri::command]
async fn get_studio_settings(
    runtime: State<'_, Arc<ServerRuntime>>,
) -> Result<StudioSettings, String> {
    Ok(runtime.settings_store().get())
}

#[tauri::command]
async fn read_diagnostic_log() -> Result<String, String> {
    tokio::task::spawn_blocking(actions::read_diagnostic_log)
        .await
        .map_err(|err| format!("Failed to read diagnostic log: {err}"))?
}

#[tauri::command]
async fn save_studio_settings(
    runtime: State<'_, Arc<ServerRuntime>>,
    settings: StudioSettings,
) -> Result<StudioSettings, String> {
    let saved = runtime.settings_store().set(settings)?;
    runtime.notify_config_or_settings_changed();
    Ok(saved)
}

#[tauri::command]
async fn list_store_apps() -> Result<Vec<actions::StoreAppInfo>, String> {
    tokio::task::spawn_blocking(actions::list_store_apps)
        .await
        .map_err(|err| format!("Failed to list installed apps: {err}"))?
}

#[tauri::command]
async fn list_running_apps(
    runtime: State<'_, Arc<ServerRuntime>>,
) -> Result<Vec<RunningAppInfo>, String> {
    let theme_cache = Arc::clone(runtime.theme_cache());
    tokio::task::spawn_blocking(move || {
        actions::enumerate_running_windowed_apps()
            .into_iter()
            .map(|(exe_name, full_path)| {
                let theme = theme_cache.resolve_theme(&exe_name, Some(&full_path));
                let kind = detect_template_kind(&exe_name);
                RunningAppInfo {
                    display_name: friendly_app_name(&exe_name),
                    accent_hex: theme.accent_hex,
                    template_kind: kind.as_str().to_string(),
                    exe_name,
                    full_path,
                }
            })
            .collect()
    })
    .await
    .map_err(|err| format!("Failed to enumerate running apps: {err}"))
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct GeneratePageResult {
    config: DeckConfig,
    profile_id: String,
    page_id: String,
}

#[tauri::command]
async fn generate_basic_page(
    runtime: State<'_, Arc<ServerRuntime>>,
    exe_path: String,
    target_profile_id: Option<String>,
    create_new_profile: bool,
) -> Result<GeneratePageResult, String> {
    let clean_path = config::validate_app_path(&exe_path)?;
    let exe_name = clean_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "Selected executable has no filename".to_string())?
        .to_string();
    let full_path = clean_path.to_string_lossy().to_string();
    let theme_cache = Arc::clone(runtime.theme_cache());
    let base_cfg = runtime.config_store().get().await;
    let (next_cfg, profile_id, page_id) = tokio::task::spawn_blocking(move || {
        insert_generated_page(
            &base_cfg,
            &exe_name,
            Some(&full_path),
            target_profile_id.as_deref(),
            create_new_profile,
            &theme_cache,
        )
    })
    .await
    .map_err(|err| format!("Page generator failed: {err}"))??;

    let updated = commit_and_broadcast(&runtime, None, move |_| Ok(next_cfg)).await?;
    Ok(GeneratePageResult {
        config: updated,
        profile_id,
        page_id,
    })
}

#[tauri::command]
async fn get_system_telemetry(
    runtime: State<'_, Arc<ServerRuntime>>,
) -> Result<Option<SystemTelemetryPayload>, String> {
    if let Some(latest) = runtime.latest_telemetry().await {
        return Ok(Some(latest));
    }
    let sample = tokio::task::spawn_blocking(|| {
        let mut coll = telemetry::TelemetryCollector::new();
        coll.sample()
    })
    .await
    .ok();
    Ok(sample)
}

#[tauri::command]
async fn get_audio_mixer_state() -> Result<AudioMixerStatePayload, String> {
    tokio::task::spawn_blocking(audio_mixer::snapshot_mixer_state)
        .await
        .map_err(|err| format!("Audio mixer query failed: {err}"))
}

#[tauri::command]
async fn set_audio_volume(
    runtime: State<'_, Arc<ServerRuntime>>,
    id: Option<String>,
    pid: Option<u32>,
    volume: f32,
) -> Result<AudioMixerStatePayload, String> {
    tokio::task::spawn_blocking(move || {
        audio_mixer::set_app_audio(id.as_deref(), pid, Some(volume), None)
    })
    .await
    .map_err(|err| format!("Volume update failed: {err}"))??;
    Ok(runtime.broadcast_mixer_state_now().await)
}

#[tauri::command]
async fn set_audio_mute(
    runtime: State<'_, Arc<ServerRuntime>>,
    id: Option<String>,
    pid: Option<u32>,
    muted: bool,
) -> Result<AudioMixerStatePayload, String> {
    tokio::task::spawn_blocking(move || {
        audio_mixer::set_app_audio(id.as_deref(), pid, None, Some(muted))
    })
    .await
    .map_err(|err| format!("Mute update failed: {err}"))??;
    Ok(runtime.broadcast_mixer_state_now().await)
}

#[tauri::command]
async fn set_master_audio(
    runtime: State<'_, Arc<ServerRuntime>>,
    is_mic: bool,
    volume: Option<f32>,
    muted: Option<bool>,
) -> Result<AudioMixerStatePayload, String> {
    tokio::task::spawn_blocking(move || audio_mixer::set_master_audio(is_mic, volume, muted))
        .await
        .map_err(|err| format!("Master audio update failed: {err}"))??;
    if is_mic {
        runtime.broadcast_host_state().await;
    }
    Ok(runtime.broadcast_mixer_state_now().await)
}

#[tauri::command]
async fn set_default_audio_device(
    runtime: State<'_, Arc<ServerRuntime>>,
    device_id: String,
    data_flow: AudioDataFlow,
) -> Result<AudioMixerStatePayload, String> {
    tokio::task::spawn_blocking(move || {
        audio_mixer::set_default_audio_device(&device_id, data_flow)
    })
    .await
    .map_err(|err| format!("Audio device switch failed: {err}"))??;
    tokio::time::sleep(Duration::from_millis(60)).await;
    if data_flow == AudioDataFlow::Capture {
        runtime.broadcast_host_state().await;
    }
    Ok(runtime.broadcast_mixer_state_now().await)
}

#[tauri::command]
async fn media_control(
    runtime: State<'_, Arc<ServerRuntime>>,
    command: MediaControlCommand,
) -> Result<AudioMixerStatePayload, String> {
    tokio::task::spawn_blocking(move || audio_mixer::send_media_control(command))
        .await
        .map_err(|err| format!("Media control failed: {err}"))??;
    Ok(runtime.broadcast_mixer_state_now().await)
}

#[tauri::command]
async fn get_button_states(
    runtime: State<'_, Arc<ServerRuntime>>,
) -> Result<ButtonStatePayload, String> {
    Ok(runtime.current_button_states_payload().await)
}

#[tauri::command]
async fn extract_app_icon(app_path: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || actions::extract_app_icon(&app_path))
        .await
        .map_err(|err| format!("Icon extraction failed: {err}"))?
}

#[tauri::command]
async fn fetch_site_favicon(url: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || actions::fetch_site_favicon(&url))
        .await
        .map_err(|err| format!("Favicon fetch failed: {err}"))?
}

#[tauri::command]
fn start_shortcut_recording(app: tauri::AppHandle) -> Result<(), String> {
    actions::start_shortcut_recording(app)
}

#[tauri::command]
fn stop_shortcut_recording() {
    actions::stop_shortcut_recording();
}

#[tauri::command]
async fn get_host_tls_metadata(
    runtime: State<'_, Arc<ServerRuntime>>,
) -> Result<HostTlsMetadata, String> {
    Ok(runtime.tls_manager().metadata().await)
}

#[tauri::command]
async fn export_host_cert_pem(
    runtime: State<'_, Arc<ServerRuntime>>,
) -> Result<String, String> {
    Ok(runtime.tls_manager().cert_pem().await)
}

#[tauri::command]
async fn rotate_host_identity(
    runtime: State<'_, Arc<ServerRuntime>>,
) -> Result<HostTlsMetadata, String> {
    let lan_ip = runtime.snapshot().await.lan_ip;
    let meta = runtime.tls_manager().rotate_identity(&lan_ip).await?;
    Ok(meta)
}

#[tauri::command]
async fn get_discord_rpc_settings(
    runtime: State<'_, Arc<ServerRuntime>>,
) -> Result<DiscordRpcSettings, String> {
    Ok(runtime.discord_mixer().settings().await)
}

#[tauri::command]
async fn save_discord_rpc_settings(
    runtime: State<'_, Arc<ServerRuntime>>,
    settings: DiscordRpcSettings,
) -> Result<DiscordRpcSettings, String> {
    let saved = runtime.discord_mixer().update_settings(settings).await?;
    let _ = runtime.broadcast_discord_mixer_now().await;
    Ok(saved)
}

#[tauri::command]
async fn list_pending_approvals(
    runtime: State<'_, Arc<ServerRuntime>>,
) -> Result<Vec<protocol::ApprovalRequestPayload>, String> {
    Ok(runtime.approval_relay().list_pending().await)
}

#[tauri::command]
async fn send_test_approval_prompt(
    runtime: State<'_, Arc<ServerRuntime>>,
    title: Option<String>,
    detail: Option<String>,
    elevated_only: Option<bool>,
) -> Result<protocol::ApprovalRequestPayload, String> {
    let is_uac = elevated_only.unwrap_or(false);
    let (req, _rx) = runtime
        .approval_relay()
        .submit_request(
            if is_uac { "Windows UAC" } else { "PocketDeck Studio" },
            title.unwrap_or_else(|| {
                if is_uac {
                    "Admin prompt waiting on PC".to_string()
                } else {
                    "Confirm action from phone".to_string()
                }
            }),
            detail.or_else(|| {
                Some(if is_uac {
                    "Elevated Windows prompts cannot be approved remotely. Please check your PC screen.".to_string()
                } else {
                    "Tap Approve or Deny on your phone to test the encrypted approval relay.".to_string()
                })
            }),
            if is_uac {
                protocol::ApprovalKind::UacNotice
            } else {
                protocol::ApprovalKind::Integration
            },
            60,
            is_uac,
        )
        .await;
    runtime.broadcast_approval_request(&req).await;
    Ok(req)
}

#[tauri::command]
async fn get_obs_status(
    runtime: State<'_, Arc<ServerRuntime>>,
) -> Result<ObsStatusSnapshot, String> {
    Ok(runtime.obs_client().status_snapshot().await)
}

#[tauri::command]
async fn save_obs_settings(
    runtime: State<'_, Arc<ServerRuntime>>,
    port: Option<u16>,
    password: String,
    enabled: bool,
) -> Result<ObsStatusSnapshot, String> {
    let snapshot = runtime
        .obs_client()
        .update_settings(port, password, enabled)
        .await?;
    runtime.emit_obs_status().await;
    Ok(snapshot)
}

#[tauri::command]
async fn test_action(
    runtime: State<'_, Arc<ServerRuntime>>,
    action: ActionConfig,
    button_id: Option<String>,
) -> Result<String, String> {
    let cfg = runtime.config_store().get().await;
    let revision = cfg.revision;
    let is_mic_mute = action_contains_mic_mute(&action);
    let is_toggle = action.action_type == ActionType::Toggle;
    let toggle_index = match button_id.as_deref() {
        Some(bid) => runtime.get_toggle_index(bid).await,
        None => 0,
    };
    let action_id = action.id.clone();
    let outcome = actions::test_allowlisted_action_async(
        action,
        revision,
        Some(Arc::clone(runtime.obs_client())),
        Some(Arc::clone(runtime.soundboard())),
        button_id.clone(),
        toggle_index,
    )
    .await;
    if outcome.is_ok() {
        let mut should_broadcast = is_mic_mute;
        if is_toggle {
            if let Some(bid) = button_id.as_deref() {
                if runtime
                    .advance_toggle_index_if_applicable(&cfg, bid, &action_id)
                    .await
                {
                    should_broadcast = true;
                }
            }
        }
        if should_broadcast {
            runtime.broadcast_host_state().await;
        }
    }
    outcome
}

#[derive(Debug, Clone, serde::Serialize)]
struct ImportProfileResult {
    config: DeckConfig,
    profile_id: String,
    profile_name: String,
}

fn sanitize_profile_filename(name: &str) -> String {
    let cleaned: String = name
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == ' ' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "pocketdeck-profile.json".to_string()
    } else {
        format!("{trimmed}.json")
    }
}

#[tauri::command]
async fn export_profile(
    runtime: State<'_, Arc<ServerRuntime>>,
    profile_id: String,
) -> Result<Option<String>, String> {
    let current = runtime.config_store().get().await;
    let exported = build_exported_profile_config(&current, &profile_id)?;
    let default_name = exported
        .profiles
        .first()
        .map(|p| sanitize_profile_filename(&p.name))
        .unwrap_or_else(|| "pocketdeck-profile.json".to_string());

    let Some(selected_path) =
        tokio::task::spawn_blocking(move || actions::pick_save_json_file(&default_name))
            .await
            .map_err(|err| format!("Export dialog failed: {err}"))??
    else {
        return Ok(None);
    };

    let path_buf = std::path::PathBuf::from(&selected_path);
    tokio::task::spawn_blocking(move || write_atomic_json(&path_buf, &exported))
        .await
        .map_err(|err| format!("Profile export task failed: {err}"))??;

    Ok(Some(selected_path))
}

#[tauri::command]
async fn import_profile(
    runtime: State<'_, Arc<ServerRuntime>>,
) -> Result<Option<ImportProfileResult>, String> {
    const MAX_IMPORT_BYTES: u64 = 8 * 1024 * 1024;

    let Some(selected_path) = tokio::task::spawn_blocking(actions::pick_open_json_file)
        .await
        .map_err(|err| format!("Import dialog failed: {err}"))??
    else {
        return Ok(None);
    };

    let raw_json = tokio::task::spawn_blocking(move || -> Result<String, String> {
        let meta = std::fs::metadata(&selected_path)
            .map_err(|err| format!("Failed to inspect selected file: {err}"))?;
        if meta.len() > MAX_IMPORT_BYTES {
            return Err("Profile JSON file exceeds the 8 MB size limit".to_string());
        }
        std::fs::read_to_string(&selected_path)
            .map_err(|err| format!("Failed to read profile file: {err}"))
    })
    .await
    .map_err(|err| format!("Profile import read failed: {err}"))??;

    let mut imported_name = String::new();
    let mut imported_id = String::new();
    let updated = commit_and_broadcast(&runtime, None, |prev| {
        let (merged, name, id) = import_profile_from_json(prev, &raw_json)?;
        imported_name = name;
        imported_id = id;
        Ok(merged)
    })
    .await?;

    Ok(Some(ImportProfileResult {
        config: updated,
        profile_id: imported_id,
        profile_name: imported_name,
    }))
}

#[tauri::command]
async fn get_config(runtime: State<'_, Arc<ServerRuntime>>) -> Result<DeckConfig, String> {
    Ok(runtime.config_store().get().await)
}

#[tauri::command]
async fn save_config(
    runtime: State<'_, Arc<ServerRuntime>>,
    config: DeckConfig,
    expected_revision: Option<u64>,
) -> Result<DeckConfig, String> {
    commit_and_broadcast(&runtime, expected_revision, move |_| Ok(config)).await
}

#[tauri::command]
async fn update_grid_dimensions(
    runtime: State<'_, Arc<ServerRuntime>>,
    profile_id: String,
    page_id: String,
    grid: GridConfig,
    expected_revision: Option<u64>,
) -> Result<DeckConfig, String> {
    commit_and_broadcast(&runtime, expected_revision, move |prev| {
        let mut next = prev.clone();
        let profile = next
            .profiles
            .iter_mut()
            .find(|p| p.id == profile_id)
            .ok_or_else(|| format!("Profile '{profile_id}' not found"))?;
        let page = profile
            .pages
            .iter_mut()
            .find(|pg| pg.id == page_id)
            .ok_or_else(|| format!("Page '{page_id}' not found"))?;
        page.grid = grid;
        Ok(next)
    })
    .await
}

#[tauri::command]
async fn upsert_button(
    runtime: State<'_, Arc<ServerRuntime>>,
    profile_id: String,
    page_id: String,
    button: ButtonItem,
    action: Option<ActionConfig>,
    expected_revision: Option<u64>,
) -> Result<DeckConfig, String> {
    commit_and_broadcast(&runtime, expected_revision, move |prev| {
        let mut next = prev.clone();
        if let Some(new_action) = action {
            if let Some(existing) = next.actions.iter_mut().find(|a| a.id == new_action.id) {
                *existing = new_action;
            } else {
                next.actions.push(new_action);
            }
        }

        let profile = next
            .profiles
            .iter_mut()
            .find(|p| p.id == profile_id)
            .ok_or_else(|| format!("Profile '{profile_id}' not found"))?;
        let page = profile
            .pages
            .iter_mut()
            .find(|pg| pg.id == page_id)
            .ok_or_else(|| format!("Page '{page_id}' not found"))?;

        if let Some(existing) = page.buttons.iter_mut().find(|b| b.id == button.id) {
            *existing = button;
        } else {
            page.buttons.push(button);
        }
        Ok(next)
    })
    .await
}

#[tauri::command]
async fn delete_button(
    runtime: State<'_, Arc<ServerRuntime>>,
    profile_id: String,
    page_id: String,
    button_id: String,
    expected_revision: Option<u64>,
) -> Result<DeckConfig, String> {
    commit_and_broadcast(&runtime, expected_revision, move |prev| {
        let mut next = prev.clone();
        let profile = next
            .profiles
            .iter_mut()
            .find(|p| p.id == profile_id)
            .ok_or_else(|| format!("Profile '{profile_id}' not found"))?;
        let page = profile
            .pages
            .iter_mut()
            .find(|pg| pg.id == page_id)
            .ok_or_else(|| format!("Page '{page_id}' not found"))?;

        let removed_btn = page.buttons.iter().find(|b| b.id == button_id);
        let removed_action_id = removed_btn.and_then(|b| b.action_id.clone());
        let removed_secondary_action_id =
            removed_btn.and_then(|b| b.secondary_action_id.clone());

        let before = page.buttons.len();
        page.buttons.retain(|b| b.id != button_id);
        if page.buttons.len() == before {
            return Err(format!("Button '{button_id}' not found"));
        }

        let referenced = collect_referenced_action_ids(&next);
        if let Some(action_id) = removed_action_id {
            if !referenced.contains(&action_id) {
                next.actions.retain(|a| a.id != action_id);
            }
        }
        if let Some(sec_id) = removed_secondary_action_id {
            if !referenced.contains(&sec_id) {
                next.actions.retain(|a| a.id != sec_id);
            }
        }
        Ok(next)
    })
    .await
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    actions::install_panic_hook();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let app_data_dir = app
                .path()
                .app_data_dir()
                .map_err(|err| std::io::Error::other(format!("Failed to resolve app_data_dir: {err}")))?;
            let config_path = app_data_dir.join(CONFIG_FILE_NAME);
            let config_store = Arc::new(
                ConfigStore::load_or_init(config_path)
                    .map_err(std::io::Error::other)?,
            );
            let devices_path = app_data_dir.join(PAIRED_DEVICES_FILE_NAME);
            let device_store = Arc::new(
                PairedDeviceStore::load_or_init(devices_path)
                    .map_err(std::io::Error::other)?,
            );
            let obs_path = app_data_dir.join(OBS_SETTINGS_FILE_NAME);
            let obs_client = ObsClient::load_or_init(obs_path).map_err(std::io::Error::other)?;
            let theme_cache_path = app_data_dir.join(THEME_CACHE_FILE_NAME);
            let theme_cache = Arc::new(AppThemeCache::load_or_init(theme_cache_path));
            let settings_path = app_data_dir.join(STUDIO_SETTINGS_FILE_NAME);
            let settings_store = Arc::new(StudioSettingsStore::load_or_init(settings_path));
            let identity_path = app_data_dir.join(HOST_IDENTITY_FILE_NAME);
            let host_identity = HostIdentity::load_or_init(identity_path);
            let tls_path = app_data_dir.join(HOST_TLS_IDENTITY_FILE_NAME);
            let initial_lan_ip = server::detect_lan_ipv4();
            let tls_manager = HostTlsIdentityManager::load_or_init(
                tls_path,
                &host_identity.pc_id,
                &host_identity.pc_name,
                &initial_lan_ip,
            )
            .map_err(std::io::Error::other)?;
            let discord_path = app_data_dir.join(DISCORD_SETTINGS_FILE_NAME);
            let discord_mixer = DiscordMixerManager::load_or_init(discord_path);
            let approval_relay = ApprovalRelayManager::new();
            let runtime = ServerRuntime::new(
                Arc::clone(&config_store),
                Arc::clone(&device_store),
                Arc::clone(&obs_client),
                Arc::clone(&theme_cache),
                Arc::clone(&settings_store),
                host_identity,
                Arc::clone(&tls_manager),
                Arc::clone(&discord_mixer),
                Arc::clone(&approval_relay),
            )
            .map_err(std::io::Error::other)?;
            app.manage(config_store);
            app.manage(device_store);
            app.manage(obs_client);
            app.manage(theme_cache);
            app.manage(settings_store);
            app.manage(Arc::clone(&runtime));

            let open = MenuItem::with_id(app, "open", "Open PocketDeck", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit PocketDeck", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &quit])?;
            let icon = app
                .default_window_icon()
                .cloned()
                .ok_or_else(|| std::io::Error::other("PocketDeck tray icon is missing"))?;

            let quitting = Arc::new(AtomicBool::new(false));
            let quit_flag = Arc::clone(&quitting);

            let tray = TrayIconBuilder::new()
                .icon(icon)
                .menu(&menu)
                .tooltip("PocketDeck Host")
                .on_menu_event(move |app, event| match event.id().as_ref() {
                    "open" => show_main_window(app),
                    "quit" if !quit_flag.swap(true, Ordering::SeqCst) => {
                        let app_handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Some(rt) = app_handle.try_state::<Arc<ServerRuntime>>() {
                                rt.shutdown_and_wait(Duration::from_secs(2)).await;
                            }
                            if let Some(tray_icon) = app_handle.try_state::<TrayIcon>() {
                                let _ = tray_icon.set_visible(false);
                            }
                            app_handle.exit(0);
                        });
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if matches!(
                        event,
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } | TrayIconEvent::DoubleClick {
                            button: MouseButton::Left,
                            ..
                        }
                    ) {
                        show_main_window(tray.app_handle());
                    }
                })
                .build(app)?;
            app.manage(tray);

            let server_runtime = Arc::clone(&runtime);
            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                server_runtime.start(app_handle).await;
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    actions::stop_shortcut_recording();
                    let _ = window.hide();
                    api.prevent_close();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_server_status,
            get_pairing_info,
            regenerate_pairing_pin,
            list_paired_devices,
            revoke_paired_device,
            get_host_tls_metadata,
            export_host_cert_pem,
            rotate_host_identity,
            get_discord_rpc_settings,
            save_discord_rpc_settings,
            list_pending_approvals,
            send_test_approval_prompt,
            get_obs_status,
            save_obs_settings,
            pick_executable,
            pick_audio_file,
            pick_script_file,
            get_active_app_theme,
            get_studio_settings,
            save_studio_settings,
            read_diagnostic_log,
            list_running_apps,
            list_store_apps,
            generate_basic_page,
            get_system_telemetry,
            get_audio_mixer_state,
            set_audio_volume,
            set_audio_mute,
            set_master_audio,
            set_default_audio_device,
            media_control,
            get_button_states,
            extract_app_icon,
            fetch_site_favicon,
            start_shortcut_recording,
            stop_shortcut_recording,
            test_action,
            get_config,
            save_config,
            export_profile,
            import_profile,
            update_grid_dimensions,
            upsert_button,
            delete_button,
        ])
        .build(tauri::generate_context!())
        .expect("error while building PocketDeck desktop application");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit) {
            actions::stop_shortcut_recording();
            if let Some(rt) = app_handle.try_state::<Arc<ServerRuntime>>() {
                tauri::async_runtime::block_on(rt.shutdown_and_wait(Duration::from_secs(2)));
            }
            if let Some(tray_icon) = app_handle.try_state::<TrayIcon>() {
                let _ = tray_icon.set_visible(false);
            }
        }
    });
}

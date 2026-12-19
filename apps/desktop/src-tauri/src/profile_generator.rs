use std::path::PathBuf;
use std::sync::RwLock;

use uuid::Uuid;

use crate::actions;
use crate::config::{
    write_atomic_json_value, ActionConfig, ActionParameters, ActionTarget, ActionType, ButtonItem,
    DeckConfig, GridConfig, Page, Profile, SystemControlKind,
};
use crate::theme_extractor::{friendly_app_name, AppThemeCache};

pub const STUDIO_SETTINGS_FILE_NAME: &str = "studio-settings.json";

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct StudioSettings {
    #[serde(default)]
    pub auto_create_page_for_new_apps: bool,
}

pub struct StudioSettingsStore {
    path: PathBuf,
    inner: RwLock<StudioSettings>,
}

impl StudioSettingsStore {
    pub fn load_or_init(path: PathBuf) -> Self {
        let settings = std::fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<StudioSettings>(&raw).ok())
            .unwrap_or_default();
        Self {
            path,
            inner: RwLock::new(settings),
        }
    }

    pub fn get(&self) -> StudioSettings {
        self.inner.read().map(|g| g.clone()).unwrap_or_default()
    }

    pub fn set(&self, next: StudioSettings) -> Result<StudioSettings, String> {
        write_atomic_json_value(&self.path, &next)?;
        if let Ok(mut guard) = self.inner.write() {
            *guard = next.clone();
        }
        Ok(next)
    }
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningAppInfo {
    pub exe_name: String,
    pub full_path: String,
    pub display_name: String,
    pub accent_hex: String,
    pub template_kind: String,
}

fn short_id(prefix: &str) -> String {
    let raw = Uuid::new_v4().simple().to_string();
    format!("{prefix}-{}", &raw[..8])
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppTemplateKind {
    Discord,
    Spotify,
    Browser,
    VsCode,
    Obs,
    Generic,
}

impl AppTemplateKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Discord => "Discord",
            Self::Spotify => "Spotify",
            Self::Browser => "Browser",
            Self::VsCode => "VS Code",
            Self::Obs => "OBS Studio",
            Self::Generic => "Generic",
        }
    }
}

pub fn detect_template_kind(exe_name: &str) -> AppTemplateKind {
    let lower = exe_name.trim().to_ascii_lowercase();
    match lower.as_str() {
        "discord.exe" | "discordptb.exe" | "discordcanary.exe" => AppTemplateKind::Discord,
        "spotify.exe" => AppTemplateKind::Spotify,
        "chrome.exe" | "msedge.exe" | "firefox.exe" | "brave.exe" | "opera.exe"
        | "opera_gx.exe" | "vivaldi.exe" | "arc.exe" => AppTemplateKind::Browser,
        "code.exe" | "code - insiders.exe" | "cursor.exe" | "windsurf.exe" => {
            AppTemplateKind::VsCode
        }
        "obs64.exe" | "obs32.exe" => AppTemplateKind::Obs,
        _ => AppTemplateKind::Generic,
    }
}

/// Filters out Windows desktop shell/background processes from automatic profile creation.
pub fn should_auto_create_for_exe(exe_name: &str) -> bool {
    let lower = exe_name.trim().to_ascii_lowercase();
    if lower.is_empty() || !lower.ends_with(".exe") {
        return false;
    }
    !matches!(
        lower.as_str(),
        "explorer.exe"
            | "dwm.exe"
            | "searchhost.exe"
            | "searchapp.exe"
            | "shellexperiencehost.exe"
            | "startmenuexperiencehost.exe"
            | "applicationframehost.exe"
            | "lockapp.exe"
            | "taskmgr.exe"
            | "textinputhost.exe"
            | "systemsettings.exe"
            | "logonui.exe"
            | "pocketdeck.exe"
            | "pocketdeck-desktop.exe"
            | "pocketdeck-client.exe"
            | "consent.exe"
    )
}

struct TileSpec {
    label: &'static str,
    icon: &'static str,
    color: Option<&'static str>,
    action_type: ActionType,
    params: ActionParameters,
}

fn key_tile(label: &'static str, icon: &'static str, shortcut: &'static str) -> TileSpec {
    TileSpec {
        label,
        icon,
        color: None,
        action_type: ActionType::KeyboardShortcut,
        params: ActionParameters {
            shortcut: Some(shortcut.to_string()),
            ..Default::default()
        },
    }
}

fn sys_tile(label: &'static str, icon: &'static str, control: SystemControlKind) -> TileSpec {
    TileSpec {
        label,
        icon,
        color: None,
        action_type: ActionType::SystemControl,
        params: ActionParameters {
            control: Some(control),
            ..Default::default()
        },
    }
}

fn build_template_specs(kind: AppTemplateKind, app_exe_path: Option<&str>) -> Vec<TileSpec> {
    let mut specs = match kind {
        AppTemplateKind::Discord => vec![
            TileSpec {
                label: "Mute",
                icon: "mic",
                color: Some("#FF453A"),
                ..key_tile("Mute", "mic", "CTRL+SHIFT+M")
            },
            TileSpec {
                label: "Deafen",
                icon: "mute",
                color: Some("#FF9F0A"),
                ..key_tile("Deafen", "mute", "CTRL+SHIFT+D")
            },
            key_tile("PTT / Toggle", "zap", "CTRL+SHIFT+P"),
            key_tile("Screen Share", "monitor", "CTRL+SHIFT+S"),
            key_tile("Answer Call", "phone", "CTRL+ENTER"),
            key_tile("Leave Voice", "power", "CTRL+SHIFT+E"),
            sys_tile("Vol Down", "voldown", SystemControlKind::VolumeDown),
            sys_tile("Vol Up", "volume", SystemControlKind::VolumeUp),
        ],
        AppTemplateKind::Spotify => vec![
            sys_tile("Previous", "prev", SystemControlKind::MediaPrev),
            TileSpec {
                label: "Play / Pause",
                icon: "play",
                color: Some("#1DB954"),
                ..sys_tile("Play / Pause", "play", SystemControlKind::MediaPlayPause)
            },
            sys_tile("Next", "next", SystemControlKind::MediaNext),
            sys_tile("Vol Down", "voldown", SystemControlKind::VolumeDown),
            sys_tile("Vol Up", "volume", SystemControlKind::VolumeUp),
            sys_tile("Mute", "mute", SystemControlKind::MuteToggle),
            key_tile("Search", "globe", "CTRL+K"),
            key_tile("Like Song", "star", "ALT+SHIFT+B"),
        ],
        AppTemplateKind::Browser => vec![
            sys_tile("Play / Pause", "play", SystemControlKind::MediaPlayPause),
            sys_tile("Previous", "prev", SystemControlKind::MediaPrev),
            sys_tile("Next", "next", SystemControlKind::MediaNext),
            sys_tile("Vol Down", "voldown", SystemControlKind::VolumeDown),
            sys_tile("Vol Up", "volume", SystemControlKind::VolumeUp),
            sys_tile("Mute", "mute", SystemControlKind::MuteToggle),
            key_tile("New Tab", "plus", "CTRL+T"),
            key_tile("Reopen Tab", "refresh", "CTRL+SHIFT+T"),
            key_tile("Close Tab", "x", "CTRL+W"),
        ],
        AppTemplateKind::VsCode => vec![
            key_tile("Terminal", "terminal", "CTRL+BACKQUOTE"),
            key_tile("Cmd Palette", "command", "CTRL+SHIFT+P"),
            key_tile("Save All", "file", "CTRL+K"),
            TileSpec {
                label: "Run / Debug",
                icon: "play",
                color: Some("#30D158"),
                ..key_tile("Run / Debug", "play", "F5")
            },
            key_tile("Format", "code", "SHIFT+ALT+F"),
            key_tile("Git Sync", "refresh", "CTRL+SHIFT+G"),
            key_tile("Quick Open", "globe", "CTRL+P"),
            key_tile("Sidebar", "layers", "CTRL+B"),
            key_tile("Find All", "zap", "CTRL+SHIFT+F"),
        ],
        AppTemplateKind::Obs => vec![
            TileSpec {
                label: "Stream",
                icon: "live",
                color: Some("#FF453A"),
                action_type: ActionType::ObsToggleStream,
                params: ActionParameters::default(),
            },
            TileSpec {
                label: "Record",
                icon: "record",
                color: Some("#FF9F0A"),
                action_type: ActionType::ObsToggleRecord,
                params: ActionParameters::default(),
            },
            key_tile("Studio Mode", "layers", "CTRL+SHIFT+M"),
            TileSpec {
                label: "Mic Mute",
                icon: "mic",
                color: Some("#FF453A"),
                action_type: ActionType::ObsToggleMute,
                params: ActionParameters {
                    input_name: Some("Mic/Aux".to_string()),
                    ..Default::default()
                },
            },
            TileSpec {
                label: "Scene 1",
                icon: "monitor",
                color: None,
                action_type: ActionType::ObsSetScene,
                params: ActionParameters {
                    scene_name: Some("Scene 1".to_string()),
                    ..Default::default()
                },
            },
            TileSpec {
                label: "Scene 2",
                icon: "monitor",
                color: None,
                action_type: ActionType::ObsSetScene,
                params: ActionParameters {
                    scene_name: Some("Scene 2".to_string()),
                    ..Default::default()
                },
            },
            sys_tile("Vol Down", "voldown", SystemControlKind::VolumeDown),
            sys_tile("Vol Up", "volume", SystemControlKind::VolumeUp),
        ],
        AppTemplateKind::Generic => vec![
            key_tile("New Window", "plus", "CTRL+N"),
            key_tile("Maximize", "monitor", "WIN+UP"),
            key_tile("Minimize", "arrow-down", "WIN+DOWN"),
            key_tile("Save", "file", "CTRL+S"),
            key_tile("Undo", "arrow-left", "CTRL+Z"),
            key_tile("Redo", "refresh", "CTRL+Y"),
            key_tile("Screenshot", "camera", "WIN+SHIFT+S"),
            TileSpec {
                label: "Close Win",
                icon: "x",
                color: Some("#FF453A"),
                ..key_tile("Close Win", "x", "ALT+F4")
            },
            key_tile("Task Mgr", "activity", "CTRL+SHIFT+ESC"),
        ],
    };

    // If a valid app executable path was provided, add a Focus/Launch tile using its real icon!
    if let Some(p) = app_exe_path {
        if crate::config::validate_app_path(p).is_ok() {
            let launch_tile = TileSpec {
                label: "Focus App",
                icon: "app",
                color: None,
                action_type: ActionType::LaunchApp,
                params: ActionParameters {
                    app_path: Some(p.to_string()),
                    ..Default::default()
                },
            };
            if specs.len() >= 9 {
                specs[0] = launch_tile;
            } else {
                specs.insert(0, launch_tile);
            }
        }
    }

    specs
}

/// Builds a ready-to-use `Page` and its `ActionConfig`s for any app `.exe`,
/// applying extracted app icon (when available) and dominant brand accent color.
pub fn build_basic_app_page(
    exe_name: &str,
    exe_path: Option<&str>,
    theme_cache: &AppThemeCache,
    include_monitor_tile: bool,
) -> (Page, Vec<ActionConfig>, String, AppTemplateKind) {
    let theme = theme_cache.resolve_theme(exe_name, exe_path);
    let kind = detect_template_kind(exe_name);
    let display_name = friendly_app_name(exe_name);
    let app_icon_url = exe_path
        .and_then(|p| actions::extract_app_icon(p).ok())
        .filter(|url| crate::config::validate_button_icon(url).is_ok());

    let mut specs = build_template_specs(kind, exe_path);
    let max_tiles = if include_monitor_tile { 8 } else { 9 };
    specs.truncate(max_tiles);

    let columns: u16 = 3;
    let rows: u16 = 3;
    let mut buttons = Vec::new();
    let mut actions_out = Vec::new();

    for (idx, spec) in specs.into_iter().enumerate() {
        let row = (idx as u16) / columns;
        let col = (idx as u16) % columns;
        if row >= rows {
            break;
        }
        let action_id = short_id("act");
        let button_id = short_id("btn");

        let icon = if spec.action_type == ActionType::LaunchApp {
            app_icon_url
                .clone()
                .unwrap_or_else(|| spec.icon.to_string())
        } else {
            // Fall back to known icon IDs in DeckIcon.
            let mapped = if spec.icon == "command" {
                "keyboard"
            } else {
                spec.icon
            };
            mapped.to_string()
        };

        let color = spec
            .color
            .map(str::to_string)
            .unwrap_or_else(|| theme.accent_hex.clone());

        actions_out.push(ActionConfig {
            id: action_id.clone(),
            name: format!("{display_name} · {}", spec.label),
            target: ActionTarget::WindowsHost,
            enabled: true,
            action_type: spec.action_type,
            parameters: spec.params,
        });

        buttons.push(ButtonItem {
            id: button_id,
            label: spec.label.to_string(),
            icon: Some(icon),
            color: Some(color),
            row,
            col,
            action_id: Some(action_id),
            secondary_action_id: None,
        });
    }

    if include_monitor_tile && buttons.len() < (columns * rows) as usize {
        let idx = buttons.len() as u16;
        let mon_action_id = short_id("act");
        actions_out.push(ActionConfig {
            id: mon_action_id.clone(),
            name: "CPU Monitor".to_string(),
            target: ActionTarget::ClientLocal,
            enabled: true,
            action_type: ActionType::SystemMonitor,
            parameters: ActionParameters {
                monitor_metric: Some(crate::config::MonitorMetricKind::Cpu),
                ..Default::default()
            },
        });
        buttons.push(ButtonItem {
            id: short_id("btn"),
            label: "CPU".to_string(),
            icon: Some("cpu".to_string()),
            color: Some(theme.accent_hex.clone()),
            row: idx / columns,
            col: idx % columns,
            action_id: Some(mon_action_id),
            secondary_action_id: None,
        });
    }

    let page = Page {
        id: short_id("pg"),
        name: display_name,
        grid: GridConfig { columns, rows },
        buttons,
    };

    (page, actions_out, theme.accent_hex, kind)
}

/// Inserts a generated page either as a new profile (linked via `auto_switch_exe`)
/// or appended to an existing target profile.
pub fn insert_generated_page(
    current: &DeckConfig,
    exe_name: &str,
    exe_path: Option<&str>,
    target_profile_id: Option<&str>,
    create_new_profile: bool,
    theme_cache: &AppThemeCache,
) -> Result<(DeckConfig, String, String), String> {
    let clean_exe = crate::config::validate_auto_switch_exe(exe_name)?;
    let (page, new_actions, _accent, _kind) =
        build_basic_app_page(&clean_exe, exe_path, theme_cache, false);
    let page_id = page.id.clone();
    let display_name = page.name.clone();

    let mut next = current.clone();
    next.actions.extend(new_actions);

    let profile_id = if create_new_profile || target_profile_id.is_none() {
        let new_pid = short_id("prof");
        next.profiles.push(Profile {
            id: new_pid.clone(),
            name: display_name,
            auto_switch_exe: Some(clean_exe),
            pages: vec![page],
        });
        next.active_profile_id = new_pid.clone();
        new_pid
    } else {
        let pid = target_profile_id.unwrap();
        let profile = next
            .profiles
            .iter_mut()
            .find(|p| p.id == pid)
            .ok_or_else(|| format!("Profile '{pid}' not found"))?;
        if profile.auto_switch_exe.is_none() {
            profile.auto_switch_exe = Some(clean_exe);
        }
        profile.pages.push(page);
        pid.to_string()
    };

    crate::config::validate_config(&next)?;
    Ok((next, profile_id, page_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn template_detection_matches_popular_apps() {
        assert_eq!(detect_template_kind("Discord.exe"), AppTemplateKind::Discord);
        assert_eq!(detect_template_kind("spotify.exe"), AppTemplateKind::Spotify);
        assert_eq!(detect_template_kind("chrome.exe"), AppTemplateKind::Browser);
        assert_eq!(detect_template_kind("Code.exe"), AppTemplateKind::VsCode);
        assert_eq!(detect_template_kind("obs64.exe"), AppTemplateKind::Obs);
        assert_eq!(detect_template_kind("notepad.exe"), AppTemplateKind::Generic);
    }

    #[test]
    fn auto_page_generation_passes_strict_config_validation() {
        let temp = std::env::temp_dir().join("pocketdeck_gen_test_cache.json");
        let cache = AppThemeCache::load_or_init(temp.clone());
        let base = crate::config::default_config();
        let (next, pid, _pgid) =
            insert_generated_page(&base, "Discord.exe", None, None, true, &cache)
                .expect("generated Discord profile must validate");
        assert!(next.profiles.iter().any(|p| p.id == pid && p.auto_switch_exe.as_deref() == Some("Discord.exe")));
        let _ = std::fs::remove_file(temp);
    }
}

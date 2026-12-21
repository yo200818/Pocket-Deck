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
    WhatsApp,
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
            Self::WhatsApp => "WhatsApp",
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
        "whatsapp.exe" | "whatsapp.root.exe" | "whatsapp.root" => AppTemplateKind::WhatsApp,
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
    let has_valid_exe = app_exe_path.is_some_and(|p| crate::config::validate_app_path(p).is_ok());

    let mut specs = match kind {
        // Complete 15-tile set using only out-of-the-box Discord default hotkeys,
        // Focus/Launch, media/volume controls, and Windows window controls.
        AppTemplateKind::Discord => {
            let mut list = vec![
                TileSpec {
                    label: "Toggle Mute",
                    icon: "mic",
                    color: Some("#FF453A"),
                    ..key_tile("Toggle Mute", "mic", "Ctrl+Shift+M")
                },
                TileSpec {
                    label: "Toggle Deafen",
                    icon: "mute",
                    color: Some("#FF9F0A"),
                    ..key_tile("Toggle Deafen", "mute", "Ctrl+Shift+D")
                },
                TileSpec {
                    label: "Jump to Call",
                    icon: "phone",
                    color: Some("#5865F2"),
                    ..key_tile("Jump to Call", "phone", "Ctrl+Shift+Alt+V")
                },
                key_tile("Quick Switcher", "globe", "Ctrl+K"),
                key_tile("Search", "globe", "Ctrl+F"),
                key_tile("Prev Channel", "arrow-up", "Alt+Up"),
                key_tile("Next Channel", "arrow-down", "Alt+Down"),
                sys_tile("Play / Pause", "play", SystemControlKind::MediaPlayPause),
                sys_tile("Mute Audio", "mute", SystemControlKind::MuteToggle),
                sys_tile("Vol Down", "voldown", SystemControlKind::VolumeDown),
                sys_tile("Vol Up", "volume", SystemControlKind::VolumeUp),
                key_tile("Minimize", "arrow-down", "Meta+Down"),
                key_tile("Maximize", "monitor", "Meta+Up"),
                TileSpec {
                    label: "Close Win",
                    icon: "x",
                    color: Some("#FF453A"),
                    ..key_tile("Close Win", "x", "Alt+F4")
                },
            ];
            if !has_valid_exe {
                list.insert(
                    0,
                    TileSpec {
                        label: "Focus Discord",
                        icon: "app",
                        color: Some("#5865F2"),
                        action_type: ActionType::LaunchApp,
                        params: ActionParameters {
                            app_path: Some("discord://-/channels/@me".to_string()),
                            ..Default::default()
                        },
                    },
                );
            }
            list
        }
        AppTemplateKind::WhatsApp => vec![
            key_tile("New Chat", "plus", "Ctrl+N"),
            key_tile("Search", "globe", "Ctrl+F"),
            key_tile("Prev Chat", "arrow-up", "Ctrl+Shift+LBracket"),
            key_tile("Next Chat", "arrow-down", "Ctrl+Shift+RBracket"),
            key_tile("Archive", "folder", "Ctrl+E"),
            key_tile("Mark Unread", "message", "Ctrl+Shift+U"),
            key_tile("Back", "arrow-left", "Alt+Left"),
            sys_tile("Play / Pause", "play", SystemControlKind::MediaPlayPause),
            sys_tile("Mute Audio", "mute", SystemControlKind::MuteToggle),
            sys_tile("Vol Down", "voldown", SystemControlKind::VolumeDown),
            sys_tile("Vol Up", "volume", SystemControlKind::VolumeUp),
            key_tile("Minimize", "arrow-down", "Meta+Down"),
            key_tile("Maximize", "monitor", "Meta+Up"),
            TileSpec {
                label: "Close Win",
                icon: "x",
                color: Some("#FF453A"),
                ..key_tile("Close Win", "x", "Alt+F4")
            },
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
            key_tile("Like Song", "star", "Alt+Shift+B"),
            key_tile("Search", "globe", "Ctrl+K"),
            key_tile("Shuffle", "repeat", "Ctrl+S"),
            key_tile("Repeat", "refresh", "Ctrl+R"),
            key_tile("Back", "arrow-left", "Alt+Left"),
            sys_tile("Mute Audio", "mute", SystemControlKind::MuteToggle),
            sys_tile("Vol Down", "voldown", SystemControlKind::VolumeDown),
            sys_tile("Vol Up", "volume", SystemControlKind::VolumeUp),
            key_tile("Minimize", "arrow-down", "Meta+Down"),
            key_tile("Maximize", "monitor", "Meta+Up"),
            TileSpec {
                label: "Close Win",
                icon: "x",
                color: Some("#FF453A"),
                ..key_tile("Close Win", "x", "Alt+F4")
            },
        ],
        AppTemplateKind::Browser => vec![
            key_tile("New Tab", "plus", "Ctrl+T"),
            key_tile("Reopen Tab", "refresh", "Ctrl+Shift+T"),
            key_tile("Close Tab", "x", "Ctrl+W"),
            key_tile("Address Bar", "globe", "Ctrl+L"),
            key_tile("Back", "arrow-left", "Alt+Left"),
            key_tile("Forward", "arrow-right", "Alt+Right"),
            key_tile("Reload", "refresh", "Ctrl+R"),
            sys_tile("Play / Pause", "play", SystemControlKind::MediaPlayPause),
            sys_tile("Mute Audio", "mute", SystemControlKind::MuteToggle),
            sys_tile("Vol Down", "voldown", SystemControlKind::VolumeDown),
            sys_tile("Vol Up", "volume", SystemControlKind::VolumeUp),
            key_tile("Minimize", "arrow-down", "Meta+Down"),
            key_tile("Maximize", "monitor", "Meta+Up"),
            TileSpec {
                label: "Close Win",
                icon: "x",
                color: Some("#FF453A"),
                ..key_tile("Close Win", "x", "Alt+F4")
            },
        ],
        AppTemplateKind::VsCode => vec![
            key_tile("Cmd Palette", "keyboard", "Ctrl+Shift+P"),
            key_tile("Quick Open", "globe", "Ctrl+P"),
            key_tile("Terminal", "terminal", "Ctrl+Backquote"),
            key_tile("Save", "file", "Ctrl+S"),
            TileSpec {
                label: "Run / Debug",
                icon: "play",
                color: Some("#30D158"),
                ..key_tile("Run / Debug", "play", "F5")
            },
            key_tile("Format", "code", "Alt+Shift+F"),
            key_tile("Sidebar", "layers", "Ctrl+B"),
            key_tile("Git Sync", "refresh", "Ctrl+Shift+G"),
            key_tile("Find", "globe", "Ctrl+F"),
            key_tile("Undo", "arrow-left", "Ctrl+Z"),
            key_tile("Redo", "refresh", "Ctrl+Y"),
            key_tile("Minimize", "arrow-down", "Meta+Down"),
            key_tile("Maximize", "monitor", "Meta+Up"),
            TileSpec {
                label: "Close Win",
                icon: "x",
                color: Some("#FF453A"),
                ..key_tile("Close Win", "x", "Alt+F4")
            },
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
            TileSpec {
                label: "Scene 3",
                icon: "monitor",
                color: None,
                action_type: ActionType::ObsSetScene,
                params: ActionParameters {
                    scene_name: Some("Scene 3".to_string()),
                    ..Default::default()
                },
            },
            sys_tile("Play / Pause", "play", SystemControlKind::MediaPlayPause),
            sys_tile("Mute Audio", "mute", SystemControlKind::MuteToggle),
            key_tile("Screenshot", "camera", "Meta+Shift+S"),
            sys_tile("Vol Down", "voldown", SystemControlKind::VolumeDown),
            sys_tile("Vol Up", "volume", SystemControlKind::VolumeUp),
            key_tile("Minimize", "arrow-down", "Meta+Down"),
            key_tile("Maximize", "monitor", "Meta+Up"),
            TileSpec {
                label: "Close Win",
                icon: "x",
                color: Some("#FF453A"),
                ..key_tile("Close Win", "x", "Alt+F4")
            },
        ],
        AppTemplateKind::Generic => vec![
            key_tile("New Window", "plus", "Ctrl+N"),
            key_tile("Save", "file", "Ctrl+S"),
            key_tile("Undo", "arrow-left", "Ctrl+Z"),
            key_tile("Redo", "refresh", "Ctrl+Y"),
            key_tile("Find", "globe", "Ctrl+F"),
            key_tile("Back", "arrow-left", "Alt+Left"),
            key_tile("Screenshot", "camera", "Meta+Shift+S"),
            sys_tile("Play / Pause", "play", SystemControlKind::MediaPlayPause),
            sys_tile("Mute Audio", "mute", SystemControlKind::MuteToggle),
            sys_tile("Vol Down", "voldown", SystemControlKind::VolumeDown),
            sys_tile("Vol Up", "volume", SystemControlKind::VolumeUp),
            key_tile("Minimize", "arrow-down", "Meta+Down"),
            key_tile("Maximize", "monitor", "Meta+Up"),
            TileSpec {
                label: "Close Win",
                icon: "x",
                color: Some("#FF453A"),
                ..key_tile("Close Win", "x", "Alt+F4")
            },
        ],
    };

    // If a valid app executable path was provided, insert a Focus/Launch tile at slot 0 using its real icon.
    if has_valid_exe {
        if let Some(p) = app_exe_path {
            let launch_tile = TileSpec {
                label: if kind == AppTemplateKind::Discord {
                    "Focus Discord"
                } else {
                    "Focus App"
                },
                icon: "app",
                color: if kind == AppTemplateKind::Discord {
                    Some("#5865F2")
                } else {
                    None
                },
                action_type: ActionType::LaunchApp,
                params: ActionParameters {
                    app_path: Some(p.to_string()),
                    ..Default::default()
                },
            };
            if specs.len() >= 15 {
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

    let columns: u16 = 5;
    let rows: u16 = 3;
    let capacity = (columns * rows) as usize;
    let max_tiles = if include_monitor_tile {
        capacity - 1
    } else {
        capacity
    };

    let mut specs = build_template_specs(kind, exe_path);
    specs.truncate(max_tiles);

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

    let profile_id = match target_profile_id {
        Some(pid) if !create_new_profile => {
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
        }
        _ => {
            let new_pid = short_id("prof");
            next.profiles.push(Profile {
                id: new_pid.clone(),
                name: display_name,
                auto_switch_exe: Some(clean_exe),
                pages: vec![page],
            });
            next.active_profile_id = new_pid.clone();
            new_pid
        }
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
        assert_eq!(detect_template_kind("WhatsApp.Root.exe"), AppTemplateKind::WhatsApp);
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
        let exes = [
            "Discord.exe",
            "WhatsApp.Root.exe",
            "spotify.exe",
            "chrome.exe",
            "Code.exe",
            "obs64.exe",
            "notepad.exe",
        ];
        for exe in exes {
            for exe_path in [None, Some(r"C:\Apps\Example.exe")] {
                let (next, pid, _pgid) =
                    insert_generated_page(&base, exe, exe_path, None, true, &cache)
                        .unwrap_or_else(|e| panic!("generated {exe} profile must validate: {e}"));
                let created_profile = next
                    .profiles
                    .iter()
                    .find(|p| p.id == pid && p.auto_switch_exe.as_deref() == Some(exe))
                    .unwrap_or_else(|| panic!("missing created profile for {exe}"));
                assert_ne!(created_profile.name, "WhatsApp.Root");
                assert_ne!(created_profile.name, "whatsapp.root");
                let page = &created_profile.pages[0];
                assert_eq!(page.grid.columns, 5);
                assert_eq!(page.grid.rows, 3);
                assert!(
                    page.buttons.len() >= 14,
                    "expected complete button set (>=14) for {exe}, got {}",
                    page.buttons.len()
                );
                for action in &next.actions {
                    crate::config::validate_action(action)
                        .unwrap_or_else(|e| panic!("{exe} action '{}' invalid: {e}", action.name));
                    if action.action_type == ActionType::KeyboardShortcut {
                        let shortcut = action.parameters.shortcut.as_deref().unwrap_or("");
                        let tokens = crate::config::parse_keyboard_shortcut(shortcut)
                            .unwrap_or_else(|e| panic!("{exe} shortcut '{shortcut}' invalid: {e}"));
                        assert!(!tokens.is_empty(), "{exe} shortcut '{shortcut}' parsed empty");
                        for tok in &tokens {
                            assert!(
                                matches!(tok.as_str(), "CTRL" | "ALT" | "SHIFT" | "WIN")
                                    || crate::config::parse_keyboard_shortcut(tok).is_ok()
                                    || (tok.len() == 1
                                        && (tok.as_bytes()[0].is_ascii_uppercase()
                                            || tok.as_bytes()[0].is_ascii_digit()))
                                    || matches!(
                                        tok.as_str(),
                                        "BACKQUOTE"
                                            | "LBRACKET"
                                            | "RBRACKET"
                                            | "UP"
                                            | "DOWN"
                                            | "LEFT"
                                            | "RIGHT"
                                            | "ENTER"
                                    ),
                                "{exe} shortcut '{shortcut}' produced unknown token '{tok}'"
                            );
                        }
                    }
                }
            }
        }
        let _ = std::fs::remove_file(temp);
    }

    #[test]
    fn discord_template_only_uses_default_out_of_box_hotkeys() {
        let temp = std::env::temp_dir().join("pocketdeck_discord_test_cache.json");
        let cache = AppThemeCache::load_or_init(temp.clone());
        let (page, actions, _accent, kind) =
            build_basic_app_page("Discord.exe", None, &cache, false);
        assert_eq!(kind, AppTemplateKind::Discord);
        assert_eq!(page.grid.columns, 5);
        assert_eq!(page.grid.rows, 3);
        assert_eq!(actions.len(), 15);

        let shortcuts: Vec<&str> = actions
            .iter()
            .filter(|a| a.action_type == ActionType::KeyboardShortcut)
            .filter_map(|a| a.parameters.shortcut.as_deref())
            .collect();
        assert_eq!(
            shortcuts,
            vec![
                "Ctrl+Shift+M",
                "Ctrl+Shift+D",
                "Ctrl+Shift+Alt+V",
                "Ctrl+K",
                "Ctrl+F",
                "Alt+Up",
                "Alt+Down",
                "Meta+Down",
                "Meta+Up",
                "Alt+F4",
            ]
        );
        assert!(actions.iter().any(|a| a.action_type == ActionType::LaunchApp));
        assert!(actions.iter().any(|a| a.action_type == ActionType::SystemControl
            && a.parameters.control == Some(SystemControlKind::MediaPlayPause)));
        let _ = std::fs::remove_file(temp);
    }
}

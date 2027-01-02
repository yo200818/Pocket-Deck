use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, RwLock};
use uuid::Uuid;

pub const CONFIG_SCHEMA_VERSION: u32 = 2;
pub const INITIAL_REVISION: u64 = 1;
pub const MAX_GRID_COLUMNS: u16 = 8;
pub const MAX_GRID_ROWS: u16 = 8;
pub const MAX_APP_PATH_LEN: usize = 1024;
pub const MAX_TEXT_SNIPPET_CHARS: usize = 1000;
pub const MAX_ICON_DATA_URL_LEN: usize = 131_072;
pub const MAX_SEQUENCE_STEPS: usize = 32;
pub const MAX_SEQUENCE_DELAY_MS: u32 = 10_000;
pub const MIN_TOGGLE_STATES: usize = 2;
pub const MAX_TOGGLE_STATES: usize = 16;
pub const MAX_TOGGLE_ACTIONS_PER_STATE: usize = 16;
pub const MAX_WEBHOOK_BODY_BYTES: usize = 16_384;
pub const MAX_WEBHOOK_HEADERS: usize = 20;
pub const MAX_SCRIPT_ARGS_LEN: usize = 512;
pub const CONFIG_FILE_NAME: &str = "deck-config.json";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ActionTarget {
    WindowsHost,
    ClientLocal,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ActionType {
    HostPing,
    OpenUrl,
    SystemControl,
    KeyboardShortcut,
    LaunchApp,
    TypeText,
    TextSnippet,
    Soundboard,
    StopAudio,
    Toggle,
    Sequence,
    Folder,
    ObsToggleStream,
    ObsToggleRecord,
    ObsSetScene,
    ObsToggleMute,
    SystemMonitor,
    ReactiveMic,
    DiscordMixer,
    ApprovalRelay,
    Webhook,
    RunScript,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MonitorMetricKind {
    Cpu,
    Ram,
    Gpu,
    Disk,
    Network,
    Battery,
    System,
    Clock,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "UPPERCASE")]
pub enum WebhookMethod {
    Get,
    Post,
    Put,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AudioPlaybackMode {
    Overlap,
    Restart,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ToggleStateItem {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    pub actions: Vec<SequenceStepAction>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SystemControlKind {
    VolumeUp,
    VolumeDown,
    MuteToggle,
    MicMute,
    MediaPlayPause,
    MediaNext,
    MediaPrev,
    MediaStop,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct SequenceStepAction {
    #[serde(rename = "type")]
    pub action_type: ActionType,
    #[serde(default)]
    pub parameters: ActionParameters,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct SequenceStep {
    pub action: SequenceStepAction,
    #[serde(default)]
    pub delay_ms: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ActionParameters {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub control: Option<SystemControlKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shortcut: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub press_enter: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub volume: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playback_mode: Option<AudioPlaybackMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub states: Option<Vec<ToggleStateItem>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scene_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub steps: Option<Vec<SequenceStep>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grid: Option<GridConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub buttons: Option<Vec<ButtonItem>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub monitor_metric: Option<MonitorMetricKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhook_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhook_method: Option<WebhookMethod>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhook_headers: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhook_body: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub script_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub script_args: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ActionConfig {
    pub id: String,
    pub name: String,
    pub target: ActionTarget,
    pub enabled: bool,
    #[serde(rename = "type")]
    pub action_type: ActionType,
    #[serde(default)]
    pub parameters: ActionParameters,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct GridConfig {
    pub columns: u16,
    pub rows: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ButtonItem {
    pub id: String,
    pub label: String,
    pub icon: Option<String>,
    pub color: Option<String>,
    pub row: u16,
    pub col: u16,
    pub action_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secondary_action_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Page {
    pub id: String,
    pub name: String,
    pub grid: GridConfig,
    pub buttons: Vec<ButtonItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Profile {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_switch_exe: Option<String>,
    pub pages: Vec<Page>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DeckConfig {
    pub schema_version: u32,
    pub revision: u64,
    pub active_profile_id: String,
    pub profiles: Vec<Profile>,
    pub actions: Vec<ActionConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum PatchOperation {
    SetActiveProfile {
        profile_id: String,
    },
    UpsertProfile {
        profile: Profile,
        index: usize,
    },
    RemoveProfile {
        profile_id: String,
    },
    RenameProfile {
        profile_id: String,
        name: String,
    },
    SetProfileAutoSwitch {
        profile_id: String,
        auto_switch_exe: Option<String>,
    },
    UpsertPage {
        profile_id: String,
        page: Page,
        index: usize,
    },
    RemovePage {
        profile_id: String,
        page_id: String,
    },
    UpdatePageMeta {
        profile_id: String,
        page_id: String,
        name: String,
        grid: GridConfig,
    },
    UpsertButton {
        profile_id: String,
        page_id: String,
        button: ButtonItem,
    },
    RemoveButton {
        profile_id: String,
        page_id: String,
        button_id: String,
    },
    UpsertAction {
        action: Box<ActionConfig>,
    },
    RemoveAction {
        action_id: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ConfigPatchPayload {
    pub base_revision: u64,
    pub revision: u64,
    pub operations: Vec<PatchOperation>,
}

/// Validates a non-empty identifier string (alphanumeric, `_`, `-`, max 64 chars).
pub fn is_valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Returns true if raw SVG bytes are free of active script/embedding constructs.
pub fn is_safe_svg_bytes(bytes: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return false;
    };
    let trimmed = text.trim_start();
    if !(trimmed.starts_with("<svg")
        || trimmed.starts_with("<SVG")
        || (trimmed.starts_with("<?xml") && text.to_ascii_lowercase().contains("<svg")))
    {
        return false;
    }
    let lower = text.to_ascii_lowercase();
    const FORBIDDEN_SUBSTRINGS: &[&str] = &[
        "<script",
        "<foreignobject",
        "<iframe",
        "<embed",
        "<object",
        "javascript:",
        "vbscript:",
        "data:text/html",
        "<!entity",
        "<!doctype",
    ];
    if FORBIDDEN_SUBSTRINGS.iter().any(|pat| lower.contains(pat)) {
        return false;
    }
    // Reject inline event handler attributes such as onload=, onerror=, onclick=.
    let bytes_lower = lower.as_bytes();
    let mut i = 0usize;
    while i + 3 < bytes_lower.len() {
        if (bytes_lower[i].is_ascii_whitespace()
            || bytes_lower[i] == b'/'
            || bytes_lower[i] == b'"'
            || bytes_lower[i] == b'\'')
            && bytes_lower[i + 1] == b'o'
            && bytes_lower[i + 2] == b'n'
            && bytes_lower[i + 3].is_ascii_alphabetic()
        {
            let mut j = i + 3;
            while j < bytes_lower.len() && bytes_lower[j].is_ascii_alphabetic() {
                j += 1;
            }
            while j < bytes_lower.len() && bytes_lower[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes_lower.len() && bytes_lower[j] == b'=' {
                return false;
            }
        }
        i += 1;
    }
    true
}

/// Validates a button icon field: either a built-in icon identifier or a bounded safe image data URL.
pub fn validate_button_icon(icon: &str) -> Result<(), String> {
    use base64::Engine;

    let trimmed = icon.trim();
    if trimmed.is_empty() {
        return Err("Button icon cannot be empty".to_string());
    }
    if trimmed.starts_with("data:") {
        if trimmed.len() > MAX_ICON_DATA_URL_LEN {
            return Err(format!(
                "Custom icon data URL exceeds {MAX_ICON_DATA_URL_LEN} bytes"
            ));
        }
        let (mime, rest) = if let Some(r) = trimmed.strip_prefix("data:image/png;base64,") {
            ("image/png", r)
        } else if let Some(r) = trimmed.strip_prefix("data:image/jpeg;base64,") {
            ("image/jpeg", r)
        } else if let Some(r) = trimmed.strip_prefix("data:image/webp;base64,") {
            ("image/webp", r)
        } else if let Some(r) = trimmed.strip_prefix("data:image/svg+xml;base64,") {
            ("image/svg+xml", r)
        } else if let Some(r) = trimmed.strip_prefix("data:image/x-icon;base64,") {
            ("image/x-icon", r)
        } else {
            return Err(
                "Custom icon must be a base64 PNG, JPEG, WebP, SVG, or ICO data URL".to_string(),
            );
        };
        if rest.is_empty()
            || !rest
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=')
        {
            return Err("Custom icon contains invalid base64 data".to_string());
        }
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(rest)
            .map_err(|_| "Custom icon contains invalid base64 encoding".to_string())?;
        let magic_ok = match mime {
            "image/png" => decoded.starts_with(b"\x89PNG\r\n\x1a\n"),
            "image/jpeg" => decoded.starts_with(&[0xFF, 0xD8, 0xFF]),
            "image/webp" => {
                decoded.len() >= 12 && &decoded[..4] == b"RIFF" && &decoded[8..12] == b"WEBP"
            }
            "image/x-icon" => decoded.starts_with(&[0x00, 0x00, 0x01, 0x00]),
            "image/svg+xml" => is_safe_svg_bytes(&decoded),
            _ => false,
        };
        if !magic_ok {
            return Err(format!(
                "Custom icon payload does not match safe {mime} content"
            ));
        }
        return Ok(());
    }
    if !is_valid_id(trimmed) {
        return Err(format!("Invalid built-in icon id '{trimmed}'"));
    }
    Ok(())
}

/// Validates a six-digit hex color such as `#4F8CFF`.
pub fn is_valid_hex_color(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(|b| b.is_ascii_hexdigit())
}

/// Validates an HTTP(S) URL without shell metacharacters or control characters.
pub fn validate_http_url(url: &str) -> Result<(), String> {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err("URL must be between 1 and 2048 characters".to_string());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("URL must not contain whitespace or control characters".to_string());
    }
    let after_scheme = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .ok_or_else(|| "URL must start with https:// or http://".to_string())?;
    let authority = after_scheme.split('/').next().unwrap_or("");
    if authority.is_empty() {
        return Err("URL must include a host".to_string());
    }
    // Validate optional port syntax so malformed authorities are rejected early.
    if let Some(stripped) = authority.strip_prefix('[') {
        let Some(close) = stripped.find(']') else {
            return Err("Invalid IPv6 host in URL".to_string());
        };
        let host = &stripped[..close];
        if host.is_empty() {
            return Err("URL host cannot be empty".to_string());
        }
        let after = &stripped[close + 1..];
        if let Some(port_str) = after.strip_prefix(':') {
            let port = port_str
                .parse::<u16>()
                .map_err(|_| "Invalid port in URL".to_string())?;
            if port == 0 {
                return Err("URL port must be between 1 and 65535".to_string());
            }
        } else if !after.is_empty() {
            return Err("Invalid host syntax in URL".to_string());
        }
    } else if let Some((host, port_str)) = authority.rsplit_once(':') {
        if host.is_empty() {
            return Err("URL host cannot be empty".to_string());
        }
        let port = port_str
            .parse::<u16>()
            .map_err(|_| "Invalid port in URL".to_string())?;
        if port == 0 {
            return Err("URL port must be between 1 and 65535".to_string());
        }
    }
    Ok(())
}

/// Normalizes common key/modifier aliases to PocketDeck's canonical uppercase tokens.
fn normalize_shortcut_token(raw: &str) -> String {
    let upper = raw.trim().to_ascii_uppercase();
    match upper.as_str() {
        "CONTROL" | "LCTRL" | "RCTRL" => "CTRL".to_string(),
        "OPTION" | "LALT" | "RALT" => "ALT".to_string(),
        "LSHIFT" | "RSHIFT" => "SHIFT".to_string(),
        "META" | "SUPER" | "COMMAND" | "CMD" | "LWIN" | "RWIN" => "WIN".to_string(),
        "RETURN" => "ENTER".to_string(),
        "ESCAPE" => "ESC".to_string(),
        "BACKTICK" | "`" => "BACKQUOTE".to_string(),
        "MEDIAPLAYPAUSE" => "MEDIA_PLAY_PAUSE".to_string(),
        "MEDIANEXT" | "MEDIANEXTTRACK" => "MEDIA_NEXT".to_string(),
        "MEDIAPREV" | "MEDIAPREVIOUS" | "MEDIAPREVTRACK" => "MEDIA_PREV".to_string(),
        "MEDIASTOP" => "MEDIA_STOP".to_string(),
        "VOLUMEUP" => "VOLUME_UP".to_string(),
        "VOLUMEDOWN" => "VOLUME_DOWN".to_string(),
        "VOLUMEMUTE" | "MUTE" => "VOLUME_MUTE".to_string(),
        _ => upper,
    }
}

/// Parses and validates an allowlisted keyboard shortcut chord such as `CTRL+SHIFT+S` or standalone `F9`.
pub fn parse_keyboard_shortcut(raw: &str) -> Result<Vec<String>, String> {
    let tokens: Vec<String> = raw
        .split('+')
        .map(normalize_shortcut_token)
        .filter(|part| !part.is_empty())
        .collect();

    if tokens.is_empty() || tokens.len() > 5 {
        return Err(
            "Keyboard shortcut must include 1-4 modifiers + key (e.g. CTRL+SHIFT+S) or a function key (e.g. F9)"
                .to_string(),
        );
    }

    if tokens.len() == 1 {
        if is_standalone_shortcut_key(&tokens[0]) {
            return Ok(tokens);
        }
        return Err(
            "Single-key shortcuts are limited to F1-F24 and navigation/media/system keys; add Ctrl/Shift/Alt/Win for letters or digits"
                .to_string(),
        );
    }

    let (mods, key) = (&tokens[..tokens.len() - 1], &tokens[tokens.len() - 1]);
    let mut seen_mods = HashSet::new();
    for m in mods {
        if !matches!(m.as_str(), "CTRL" | "ALT" | "SHIFT" | "WIN") {
            return Err(format!("Unsupported shortcut modifier: {m}"));
        }
        if !seen_mods.insert(m.as_str()) {
            return Err(format!("Duplicate shortcut modifier: {m}"));
        }
    }

    if !is_supported_shortcut_key(key) {
        return Err(format!("Unsupported shortcut key: {key}"));
    }

    if seen_mods.len() == 1 && seen_mods.contains("WIN") && matches!(key.as_str(), "L" | "R") {
        return Err(format!("Shortcut WIN+{key} is reserved by Windows"));
    }

    Ok(tokens)
}

fn is_standalone_shortcut_key(key: &str) -> bool {
    if let Some(num) = key.strip_prefix('F').and_then(|s| s.parse::<u8>().ok()) {
        return (1..=24).contains(&num);
    }
    matches!(
        key,
        "PRINTSCREEN"
            | "PAUSE"
            | "INSERT"
            | "DELETE"
            | "HOME"
            | "END"
            | "PAGEUP"
            | "PAGEDOWN"
            | "MEDIA_PLAY_PAUSE"
            | "MEDIA_NEXT"
            | "MEDIA_PREV"
            | "MEDIA_STOP"
            | "VOLUME_UP"
            | "VOLUME_DOWN"
            | "VOLUME_MUTE"
    )
}

fn is_supported_shortcut_key(key: &str) -> bool {
    if key.len() == 1 {
        let b = key.as_bytes()[0];
        return b.is_ascii_uppercase() || b.is_ascii_digit();
    }
    if let Some(num) = key.strip_prefix('F').and_then(|s| s.parse::<u8>().ok()) {
        return (1..=24).contains(&num);
    }
    matches!(
        key,
        "ENTER"
            | "TAB"
            | "SPACE"
            | "ESC"
            | "ESCAPE"
            | "BACKSPACE"
            | "DELETE"
            | "INSERT"
            | "HOME"
            | "END"
            | "PAGEUP"
            | "PAGEDOWN"
            | "UP"
            | "DOWN"
            | "LEFT"
            | "RIGHT"
            | "PRINTSCREEN"
            | "PAUSE"
            | "MINUS"
            | "EQUAL"
            | "LBRACKET"
            | "RBRACKET"
            | "SEMICOLON"
            | "QUOTE"
            | "COMMA"
            | "PERIOD"
            | "SLASH"
            | "BACKQUOTE"
            | "BACKSLASH"
            | "MEDIA_PLAY_PAUSE"
            | "MEDIA_NEXT"
            | "MEDIA_PREV"
            | "MEDIA_STOP"
            | "VOLUME_UP"
            | "VOLUME_DOWN"
            | "VOLUME_MUTE"
    )
}

/// Validated launch target for `launch_app` actions (strict `.exe` path with
/// optional direct argv arguments, safe deep-link URI, or `shell:AppsFolder\...`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ValidatedLaunchTarget {
    Executable { path: PathBuf, args: Vec<String> },
    Uri(String),
}

const BLOCKED_LAUNCH_SCHEMES: &[&str] = &[
    "javascript",
    "vbscript",
    "jscript",
    "file",
    "data",
    "blob",
    "ftp",
    "mhtml",
    "cmd",
    "powershell",
    "pwsh",
    "wscript",
    "cscript",
    "hta",
    "jar",
    "jnlp",
    "smb",
    "dav",
    "davs",
    "rlogin",
    "telnet",
    "ssh",
    "ws",
    "wss",
    "bash",
    "wsl",
    "outlook",
    "ms-msdt",
    "ms-appinstaller",
    "ms-officecmd",
    "ms-cxh",
    "ms-cxh-full",
    "ms-help",
    "search-ms",
    "search",
    "res",
    "mk",
    "about",
    "hcp",
    "shell",
];

fn split_launch_args(raw: &str) -> Result<Vec<String>, String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let chars = raw.chars().peekable();

    for c in chars {
        if c.is_control() {
            return Err("Application arguments must not contain control characters".to_string());
        }
        match c {
            '"' => {
                in_quotes = !in_quotes;
            }
            ' ' | '\t' if !in_quotes => {
                if !current.is_empty() {
                    args.push(std::mem::take(&mut current));
                }
            }
            _ => {
                if !in_quotes && matches!(c, '&' | '|' | ';' | '<' | '>' | '`' | '$') {
                    return Err(
                        "Application arguments must not contain shell metacharacters".to_string(),
                    );
                }
                current.push(c);
            }
        }
    }
    if in_quotes {
        return Err("Application arguments contain an unclosed quote".to_string());
    }
    if !current.is_empty() {
        args.push(current);
    }
    Ok(args)
}

fn is_windows_drive_path(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
}

/// Validates a strict allowlisted Windows `.exe` application path with zero shell syntax.
pub fn validate_app_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_APP_PATH_LEN {
        return Err(format!(
            "Application path must be between 1 and {MAX_APP_PATH_LEN} characters"
        ));
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c == '"' || c == '\'')
    {
        return Err("Application path must not contain quotes or control characters".to_string());
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return Err("Application path must be an absolute path".to_string());
    }
    if path
        .components()
        .any(|comp| matches!(comp, std::path::Component::ParentDir))
    {
        return Err("Application path must not contain '..' traversal segments".to_string());
    }
    let is_exe = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"));
    if !is_exe || path.file_name().is_none() {
        return Err("Application path must target an approved .exe file".to_string());
    }
    Ok(path.to_path_buf())
}

/// Validates a `launch_app` target: an absolute `.exe` path (optionally with safe
/// direct arguments), a safe app deep-link URI (e.g. `discord://`, `steam://`), or
/// a Windows Store `shell:AppsFolder\<AppId>` entry.
pub fn validate_launch_target(raw: &str) -> Result<ValidatedLaunchTarget, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_APP_PATH_LEN {
        return Err(format!(
            "Application path must be between 1 and {MAX_APP_PATH_LEN} characters"
        ));
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("Application path must not contain control characters".to_string());
    }

    // 1. Windows Store / UWP AppsFolder AUMID: shell:AppsFolder\...
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("shell:appsfolder\\") {
        let rest = &trimmed["shell:appsfolder\\".len()..];
        if rest.is_empty()
            || rest.contains("..")
            || rest
                .chars()
                .any(|c| matches!(c, '"' | '\'' | '&' | '|' | ';' | '<' | '>' | '`' | '$'))
        {
            return Err("Invalid shell:AppsFolder application ID".to_string());
        }
        return Ok(ValidatedLaunchTarget::Uri(trimmed.to_string()));
    }

    // 2. App deep-link URIs (e.g. discord://..., steam://..., spotify://..., ms-settings:...)
    if !is_windows_drive_path(trimmed) && !trimmed.starts_with("\\\\") {
        if let Some(colon_idx) = trimmed.find(':') {
            let scheme = &trimmed[..colon_idx];
            let rest = &trimmed[colon_idx + 1..];
            let valid_scheme = !scheme.is_empty()
                && scheme.as_bytes()[0].is_ascii_alphabetic()
                && scheme
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'.' || b == b'-');
            if valid_scheme && !rest.is_empty() {
                let scheme_lower = scheme.to_ascii_lowercase();
                if BLOCKED_LAUNCH_SCHEMES.contains(&scheme_lower.as_str()) {
                    return Err(format!(
                        "URI scheme '{scheme_lower}:' is not allowed for security reasons"
                    ));
                }
                if trimmed
                    .chars()
                    .any(|c| c.is_whitespace() || c == '"' || c == '\'')
                {
                    return Err("Deep link URI must not contain whitespace or quotes".to_string());
                }
                return Ok(ValidatedLaunchTarget::Uri(trimmed.to_string()));
            }
        }
    }

    // 3. Direct .exe path with optional arguments (no shell execution).
    if let Ok(path) = validate_app_path(trimmed) {
        return Ok(ValidatedLaunchTarget::Executable {
            path,
            args: Vec::new(),
        });
    }

    // Support `.exe` followed by whitespace and direct argv arguments.
    if let Some(pos) = lower.find(".exe ") {
        let exe_part = &trimmed[..pos + 4];
        let args_part = trimmed[pos + 4..].trim();
        let path = validate_app_path(exe_part)?;
        let args = if args_part.is_empty() {
            Vec::new()
        } else {
            split_launch_args(args_part)?
        };
        return Ok(ValidatedLaunchTarget::Executable { path, args });
    }

    // Support quoted `.exe` path followed by optional arguments.
    if let Some(after_open) = trimmed.strip_prefix('"') {
        if let Some(close_idx) = after_open.find('"') {
            let exe_part = &after_open[..close_idx];
            let args_part = after_open[close_idx + 1..].trim();
            let path = validate_app_path(exe_part)?;
            let args = if args_part.is_empty() {
                Vec::new()
            } else {
                split_launch_args(args_part)?
            };
            return Ok(ValidatedLaunchTarget::Executable { path, args });
        }
    }

    // Fall back to validate_app_path so standard error messages stay consistent.
    let path = validate_app_path(trimmed)?;
    Ok(ValidatedLaunchTarget::Executable {
        path,
        args: Vec::new(),
    })
}

pub fn validate_audio_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_APP_PATH_LEN {
        return Err(format!(
            "Audio file path must be between 1 and {MAX_APP_PATH_LEN} characters"
        ));
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c == '"' || c == '\'')
    {
        return Err("Audio file path must not contain quotes or control characters".to_string());
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return Err("Audio file path must be an absolute path".to_string());
    }
    if path
        .components()
        .any(|comp| matches!(comp, std::path::Component::ParentDir))
    {
        return Err("Audio file path must not contain '..' traversal segments".to_string());
    }
    let is_supported_audio = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            ext.eq_ignore_ascii_case("mp3")
                || ext.eq_ignore_ascii_case("wav")
                || ext.eq_ignore_ascii_case("ogg")
        });
    if !is_supported_audio || path.file_name().is_none() {
        return Err("Audio file path must target an .mp3, .wav, or .ogg file".to_string());
    }
    Ok(path.to_path_buf())
}

/// Validates a bounded text snippet for Unicode keyboard injection.
pub fn validate_text_snippet(raw: &str) -> Result<(), String> {
    if raw.is_empty() {
        return Err("Text snippet cannot be empty".to_string());
    }
    if raw.chars().count() > MAX_TEXT_SNIPPET_CHARS {
        return Err(format!(
            "Text snippet must be at most {MAX_TEXT_SNIPPET_CHARS} characters"
        ));
    }
    if raw
        .chars()
        .any(|c| c.is_control() && c != '\n' && c != '\r' && c != '\t')
    {
        return Err(
            "Text snippet contains unsupported control characters (only newline and tab are allowed)"
                .to_string(),
        );
    }
    Ok(())
}

pub fn validate_obs_target_name(raw: &str, field: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err(format!("{field} must be between 1 and 128 characters"));
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err(format!("{field} must not contain control characters"));
    }
    Ok(trimmed.to_string())
}

/// Validates an optional `auto_switch_exe` filename such as `obs64.exe` or `Code.exe`.
pub fn validate_auto_switch_exe(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err("auto_switch_exe must be between 1 and 128 characters".to_string());
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c == '"' || c == '\'' || c == '/' || c == '\\')
        || trimmed.contains("..")
    {
        return Err(
            "auto_switch_exe must be an executable filename (e.g. obs64.exe) without paths or quotes"
                .to_string(),
        );
    }
    let has_exe = Path::new(trimmed)
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"));
    if !has_exe {
        return Err("auto_switch_exe must end with .exe (e.g. obs64.exe)".to_string());
    }
    Ok(trimmed.to_string())
}

/// Validates a strict allowlisted local script path (`.ps1`, `.bat`, or `.py`).
pub fn validate_script_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_APP_PATH_LEN {
        return Err(format!(
            "Script path must be between 1 and {MAX_APP_PATH_LEN} characters"
        ));
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c == '"' || c == '\'')
    {
        return Err("Script path must not contain quotes or control characters".to_string());
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return Err("Script path must be an absolute path".to_string());
    }
    if path
        .components()
        .any(|comp| matches!(comp, std::path::Component::ParentDir))
    {
        return Err("Script path must not contain '..' traversal segments".to_string());
    }
    let is_supported = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            ext.eq_ignore_ascii_case("ps1")
                || ext.eq_ignore_ascii_case("bat")
                || ext.eq_ignore_ascii_case("py")
        });
    if !is_supported || path.file_name().is_none() {
        return Err("Script path must target a .ps1, .bat, or .py file".to_string());
    }
    Ok(path.to_path_buf())
}

pub fn validate_script_args(raw: &str) -> Result<(), String> {
    if raw.len() > MAX_SCRIPT_ARGS_LEN {
        return Err(format!(
            "Script arguments must be at most {MAX_SCRIPT_ARGS_LEN} characters"
        ));
    }
    if raw
        .chars()
        .any(|c| c.is_control() || matches!(c, '&' | '|' | ';' | '<' | '>' | '`' | '^' | '%' | '!'))
    {
        return Err(
            "Script arguments must not contain control characters or shell metacharacters"
                .to_string(),
        );
    }
    Ok(())
}

pub fn validate_webhook_headers(headers: &BTreeMap<String, String>) -> Result<(), String> {
    if headers.len() > MAX_WEBHOOK_HEADERS {
        return Err(format!(
            "Webhook supports at most {MAX_WEBHOOK_HEADERS} custom headers"
        ));
    }
    for (k, v) in headers {
        let name = k.trim();
        if name.is_empty() || name.len() > 128 {
            return Err("Webhook header names must be between 1 and 128 characters".to_string());
        }
        if name
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == ':')
        {
            return Err(format!("Invalid webhook header name '{name}'"));
        }
        if v.len() > 1024 || v.chars().any(|c| c.is_control()) {
            return Err(format!("Invalid value for webhook header '{name}'"));
        }
    }
    Ok(())
}

pub fn validate_webhook_body(body: &str) -> Result<(), String> {
    if body.len() > MAX_WEBHOOK_BODY_BYTES {
        return Err(format!(
            "Webhook body exceeds {MAX_WEBHOOK_BODY_BYTES} bytes"
        ));
    }
    Ok(())
}

fn validate_leaf_action(
    context: &str,
    target: ActionTarget,
    action_type: ActionType,
    params: &ActionParameters,
) -> Result<(), String> {
    if params.steps.is_some()
        || params.grid.is_some()
        || params.buttons.is_some()
        || params.states.is_some()
    {
        return Err(format!(
            "Action '{context}' contains sequence, toggle, or folder parameters not allowed for this type"
        ));
    }

    let has_app_path = params
        .app_path
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());
    let has_obs_params = params.scene_name.is_some() || params.input_name.is_some();
    let has_audio_params =
        params.audio_path.is_some() || params.volume.is_some() || params.playback_mode.is_some();
    let has_text_params = params.text.is_some() || params.press_enter.is_some();
    let has_webhook_params = params.webhook_url.is_some()
        || params.webhook_method.is_some()
        || params.webhook_headers.is_some()
        || params.webhook_body.is_some();
    let has_script_params = params.script_path.is_some() || params.script_args.is_some();
    let has_monitor_params = params.monitor_metric.is_some();
    let has_v12_extra = has_webhook_params || has_script_params || has_monitor_params;

    match action_type {
        ActionType::HostPing => {
            if params.url.is_some()
                || params.control.is_some()
                || params.shortcut.is_some()
                || has_app_path
                || has_text_params
                || has_audio_params
                || has_obs_params
            {
                return Err(format!(
                    "Action '{context}' (host_ping) does not accept extra parameters"
                ));
            }
        }
        ActionType::OpenUrl => {
            let Some(url) = params.url.as_deref() else {
                return Err(format!(
                    "Action '{context}' (open_url) requires parameters.url"
                ));
            };
            if params.control.is_some()
                || params.shortcut.is_some()
                || has_app_path
                || has_text_params
                || has_audio_params
                || has_obs_params
            {
                return Err(format!(
                    "Action '{context}' (open_url) contains unsupported parameters"
                ));
            }
            validate_http_url(url)?;
        }
        ActionType::SystemControl => {
            if target != ActionTarget::WindowsHost {
                return Err(format!(
                    "Action '{context}' (system_control) must target windows_host"
                ));
            }
            if params.control.is_none()
                || params.url.is_some()
                || params.shortcut.is_some()
                || has_app_path
                || has_text_params
                || has_audio_params
                || has_obs_params
            {
                return Err(format!(
                    "Action '{context}' (system_control) requires only parameters.control"
                ));
            }
        }
        ActionType::KeyboardShortcut => {
            if target != ActionTarget::WindowsHost {
                return Err(format!(
                    "Action '{context}' (keyboard_shortcut) must target windows_host"
                ));
            }
            let Some(shortcut) = params.shortcut.as_deref() else {
                return Err(format!(
                    "Action '{context}' (keyboard_shortcut) requires parameters.shortcut"
                ));
            };
            if params.url.is_some()
                || params.control.is_some()
                || has_app_path
                || has_text_params
                || has_audio_params
                || has_obs_params
            {
                return Err(format!(
                    "Action '{context}' (keyboard_shortcut) contains unsupported parameters"
                ));
            }
            parse_keyboard_shortcut(shortcut)?;
        }
        ActionType::LaunchApp => {
            if target != ActionTarget::WindowsHost {
                return Err(format!(
                    "Action '{context}' (launch_app) must target windows_host"
                ));
            }
            let Some(app_path) = params.app_path.as_deref() else {
                return Err(format!(
                    "Action '{context}' (launch_app) requires parameters.app_path"
                ));
            };
            if params.url.is_some()
                || params.control.is_some()
                || params.shortcut.is_some()
                || has_text_params
                || has_audio_params
                || has_obs_params
            {
                return Err(format!(
                    "Action '{context}' (launch_app) contains unsupported parameters"
                ));
            }
            validate_launch_target(app_path)?;
        }
        ActionType::TypeText | ActionType::TextSnippet => {
            if target != ActionTarget::WindowsHost {
                return Err(format!(
                    "Action '{context}' (text) must target windows_host"
                ));
            }
            let Some(text) = params.text.as_deref() else {
                return Err(format!("Action '{context}' requires parameters.text"));
            };
            if params.url.is_some()
                || params.control.is_some()
                || params.shortcut.is_some()
                || has_app_path
                || has_audio_params
                || has_obs_params
            {
                return Err(format!(
                    "Action '{context}' contains unsupported parameters"
                ));
            }
            validate_text_snippet(text)?;
        }
        ActionType::Soundboard => {
            if target != ActionTarget::WindowsHost {
                return Err(format!(
                    "Action '{context}' (soundboard) must target windows_host"
                ));
            }
            let Some(audio_path) = params.audio_path.as_deref() else {
                return Err(format!(
                    "Action '{context}' (soundboard) requires parameters.audio_path"
                ));
            };
            if params.url.is_some()
                || params.control.is_some()
                || params.shortcut.is_some()
                || has_app_path
                || has_text_params
                || has_obs_params
            {
                return Err(format!(
                    "Action '{context}' (soundboard) contains unsupported parameters"
                ));
            }
            validate_audio_path(audio_path)?;
            if let Some(vol) = params.volume {
                if vol > 100 {
                    return Err(format!(
                        "Action '{context}' (soundboard) volume ({vol}) must be between 0 and 100"
                    ));
                }
            }
        }
        ActionType::StopAudio => {
            if target != ActionTarget::WindowsHost {
                return Err(format!(
                    "Action '{context}' (stop_audio) must target windows_host"
                ));
            }
            if params.url.is_some()
                || params.control.is_some()
                || params.shortcut.is_some()
                || has_app_path
                || has_text_params
                || has_audio_params
                || has_obs_params
            {
                return Err(format!(
                    "Action '{context}' (stop_audio) does not accept extra parameters"
                ));
            }
        }
        ActionType::ObsToggleStream | ActionType::ObsToggleRecord => {
            if target != ActionTarget::WindowsHost {
                return Err(format!("Action '{context}' (OBS) must target windows_host"));
            }
            if params.url.is_some()
                || params.control.is_some()
                || params.shortcut.is_some()
                || has_app_path
                || has_text_params
                || has_audio_params
                || has_obs_params
            {
                return Err(format!(
                    "Action '{context}' does not accept extra parameters"
                ));
            }
        }
        ActionType::ObsSetScene => {
            if target != ActionTarget::WindowsHost {
                return Err(format!(
                    "Action '{context}' (obs_set_scene) must target windows_host"
                ));
            }
            let Some(scene_name) = params.scene_name.as_deref() else {
                return Err(format!(
                    "Action '{context}' (obs_set_scene) requires parameters.scene_name"
                ));
            };
            if params.url.is_some()
                || params.control.is_some()
                || params.shortcut.is_some()
                || has_app_path
                || has_text_params
                || has_audio_params
                || params.input_name.is_some()
            {
                return Err(format!(
                    "Action '{context}' (obs_set_scene) contains unsupported parameters"
                ));
            }
            validate_obs_target_name(scene_name, "parameters.scene_name")?;
        }
        ActionType::ObsToggleMute => {
            if target != ActionTarget::WindowsHost {
                return Err(format!(
                    "Action '{context}' (obs_toggle_mute) must target windows_host"
                ));
            }
            let Some(input_name) = params.input_name.as_deref() else {
                return Err(format!(
                    "Action '{context}' (obs_toggle_mute) requires parameters.input_name"
                ));
            };
            if params.url.is_some()
                || params.control.is_some()
                || params.shortcut.is_some()
                || has_app_path
                || has_text_params
                || has_audio_params
                || params.scene_name.is_some()
            {
                return Err(format!(
                    "Action '{context}' (obs_toggle_mute) contains unsupported parameters"
                ));
            }
            validate_obs_target_name(input_name, "parameters.input_name")?;
        }
        ActionType::Sequence | ActionType::Folder | ActionType::Toggle => {
            return Err(format!(
                "Action '{context}' cannot nest sequence, toggle, or folder as a leaf step"
            ));
        }
        ActionType::SystemMonitor => {
            return Err(format!(
                "Action '{context}' (system_monitor) is a live display tile and cannot run as a step"
            ));
        }
        ActionType::ReactiveMic => {
            if target != ActionTarget::WindowsHost {
                return Err(format!(
                    "Action '{context}' (reactive_mic) must target windows_host"
                ));
            }
        }
        ActionType::DiscordMixer | ActionType::ApprovalRelay => {
            return Err(format!(
                "Action '{context}' is an interactive client view and cannot run as a step"
            ));
        }
        ActionType::Webhook => {
            if target != ActionTarget::WindowsHost {
                return Err(format!(
                    "Action '{context}' (webhook) must target windows_host"
                ));
            }
            let Some(url) = params.webhook_url.as_deref() else {
                return Err(format!(
                    "Action '{context}' (webhook) requires parameters.webhook_url"
                ));
            };
            if params.url.is_some()
                || params.control.is_some()
                || params.shortcut.is_some()
                || has_app_path
                || has_text_params
                || has_audio_params
                || has_obs_params
                || has_script_params
                || has_monitor_params
            {
                return Err(format!(
                    "Action '{context}' (webhook) contains unsupported parameters"
                ));
            }
            validate_http_url(url)?;
            if let Some(headers) = params.webhook_headers.as_ref() {
                validate_webhook_headers(headers)?;
            }
            if let Some(body) = params.webhook_body.as_deref() {
                validate_webhook_body(body)?;
            }
        }
        ActionType::RunScript => {
            if target != ActionTarget::WindowsHost {
                return Err(format!(
                    "Action '{context}' (run_script) must target windows_host"
                ));
            }
            let Some(script_path) = params.script_path.as_deref() else {
                return Err(format!(
                    "Action '{context}' (run_script) requires parameters.script_path"
                ));
            };
            if params.url.is_some()
                || params.control.is_some()
                || params.shortcut.is_some()
                || has_app_path
                || has_text_params
                || has_audio_params
                || has_obs_params
                || has_webhook_params
                || has_monitor_params
            {
                return Err(format!(
                    "Action '{context}' (run_script) contains unsupported parameters"
                ));
            }
            validate_script_path(script_path)?;
            if let Some(args) = params.script_args.as_deref() {
                validate_script_args(args)?;
            }
        }
    }

    let _ = has_v12_extra;
    Ok(())
}

pub fn validate_action(action: &ActionConfig) -> Result<(), String> {
    if !is_valid_id(&action.id) {
        return Err(format!("Invalid action id: '{}'", action.id));
    }
    let name = action.name.trim();
    if name.is_empty() || name.len() > 64 {
        return Err(format!(
            "Action '{}' must have a name (1..=64 chars)",
            action.id
        ));
    }

    match action.action_type {
        ActionType::Toggle => {
            if action.target != ActionTarget::WindowsHost {
                return Err(format!(
                    "Action '{}' (toggle) must target windows_host",
                    action.id
                ));
            }
            if action.parameters.url.is_some()
                || action.parameters.control.is_some()
                || action.parameters.shortcut.is_some()
                || action
                    .parameters
                    .app_path
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty())
                || action.parameters.text.is_some()
                || action.parameters.press_enter.is_some()
                || action.parameters.audio_path.is_some()
                || action.parameters.volume.is_some()
                || action.parameters.playback_mode.is_some()
                || action.parameters.scene_name.is_some()
                || action.parameters.input_name.is_some()
                || action.parameters.steps.is_some()
                || action.parameters.grid.is_some()
                || action.parameters.buttons.is_some()
            {
                return Err(format!(
                    "Action '{}' (toggle) contains unsupported parameters",
                    action.id
                ));
            }
            let Some(states) = action.parameters.states.as_deref() else {
                return Err(format!(
                    "Action '{}' (toggle) requires parameters.states",
                    action.id
                ));
            };
            if states.len() < MIN_TOGGLE_STATES || states.len() > MAX_TOGGLE_STATES {
                return Err(format!(
                    "Action '{}' (toggle) must define {MIN_TOGGLE_STATES}..={MAX_TOGGLE_STATES} states",
                    action.id
                ));
            }
            for (s_idx, state) in states.iter().enumerate() {
                let s_label = state.label.trim();
                if s_label.is_empty() || s_label.len() > 64 {
                    return Err(format!(
                        "Action '{}' state {} label must be 1..=64 chars",
                        action.id,
                        s_idx + 1
                    ));
                }
                if let Some(color) = state.color.as_deref() {
                    if !is_valid_hex_color(color) {
                        return Err(format!(
                            "Action '{}' state {} has invalid color '{color}'; expected #RRGGBB",
                            action.id,
                            s_idx + 1
                        ));
                    }
                }
                if let Some(icon) = state.icon.as_deref() {
                    if let Err(err) = validate_button_icon(icon) {
                        return Err(format!(
                            "Action '{}' state {} has invalid icon: {err}",
                            action.id,
                            s_idx + 1
                        ));
                    }
                }
                if state.actions.is_empty() || state.actions.len() > MAX_TOGGLE_ACTIONS_PER_STATE {
                    return Err(format!(
                        "Action '{}' state {} must contain 1..={MAX_TOGGLE_ACTIONS_PER_STATE} sub-actions",
                        action.id,
                        s_idx + 1
                    ));
                }
                for (a_idx, sub) in state.actions.iter().enumerate() {
                    if matches!(
                        sub.action_type,
                        ActionType::Sequence | ActionType::Folder | ActionType::Toggle
                    ) {
                        return Err(format!(
                            "Action '{}' state {} sub-action {} cannot be a sequence, toggle, or folder",
                            action.id,
                            s_idx + 1,
                            a_idx + 1
                        ));
                    }
                    let ctx = format!("{} state {} action {}", action.id, s_idx + 1, a_idx + 1);
                    validate_leaf_action(&ctx, action.target, sub.action_type, &sub.parameters)?;
                }
            }
        }
        ActionType::Sequence => {
            if action.target != ActionTarget::WindowsHost {
                return Err(format!(
                    "Action '{}' (sequence) must target windows_host",
                    action.id
                ));
            }
            if action.parameters.url.is_some()
                || action.parameters.control.is_some()
                || action.parameters.shortcut.is_some()
                || action
                    .parameters
                    .app_path
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty())
                || action.parameters.text.is_some()
                || action.parameters.press_enter.is_some()
                || action.parameters.audio_path.is_some()
                || action.parameters.volume.is_some()
                || action.parameters.playback_mode.is_some()
                || action.parameters.states.is_some()
                || action.parameters.scene_name.is_some()
                || action.parameters.input_name.is_some()
                || action.parameters.grid.is_some()
                || action.parameters.buttons.is_some()
            {
                return Err(format!(
                    "Action '{}' (sequence) contains unsupported parameters",
                    action.id
                ));
            }
            let Some(steps) = action.parameters.steps.as_deref() else {
                return Err(format!(
                    "Action '{}' (sequence) requires parameters.steps",
                    action.id
                ));
            };
            if steps.is_empty() || steps.len() > MAX_SEQUENCE_STEPS {
                return Err(format!(
                    "Action '{}' (sequence) must contain 1..={MAX_SEQUENCE_STEPS} steps",
                    action.id
                ));
            }
            for (idx, step) in steps.iter().enumerate() {
                if step.delay_ms > MAX_SEQUENCE_DELAY_MS {
                    return Err(format!(
                        "Action '{}' step {} delay_ms ({}) exceeds max {MAX_SEQUENCE_DELAY_MS} ms",
                        action.id,
                        idx + 1,
                        step.delay_ms
                    ));
                }
                if matches!(
                    step.action.action_type,
                    ActionType::Sequence | ActionType::Folder | ActionType::Toggle
                ) {
                    return Err(format!(
                        "Action '{}' step {} cannot be a sequence, toggle, or folder",
                        action.id,
                        idx + 1
                    ));
                }
                let step_ctx = format!("{} step {}", action.id, idx + 1);
                validate_leaf_action(
                    &step_ctx,
                    action.target,
                    step.action.action_type,
                    &step.action.parameters,
                )?;
            }
        }
        ActionType::Folder => {
            if action.parameters.url.is_some()
                || action.parameters.control.is_some()
                || action.parameters.shortcut.is_some()
                || action
                    .parameters
                    .app_path
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty())
                || action.parameters.text.is_some()
                || action.parameters.press_enter.is_some()
                || action.parameters.audio_path.is_some()
                || action.parameters.volume.is_some()
                || action.parameters.playback_mode.is_some()
                || action.parameters.states.is_some()
                || action.parameters.scene_name.is_some()
                || action.parameters.input_name.is_some()
                || action.parameters.steps.is_some()
            {
                return Err(format!(
                    "Action '{}' (folder) contains unsupported parameters",
                    action.id
                ));
            }
            if let Some(grid) = action.parameters.grid {
                if !(1..=MAX_GRID_COLUMNS).contains(&grid.columns)
                    || !(1..=MAX_GRID_ROWS).contains(&grid.rows)
                {
                    return Err(format!(
                        "Folder '{}' grid must be within 1..={} columns and 1..={} rows",
                        action.id, MAX_GRID_COLUMNS, MAX_GRID_ROWS
                    ));
                }
            }
            if action.parameters.buttons.is_none() {
                return Err(format!(
                    "Action '{}' (folder) requires parameters.buttons",
                    action.id
                ));
            }
        }
        ActionType::SystemMonitor => {
            if action.parameters.monitor_metric.is_none() {
                return Err(format!(
                    "Action '{}' (system_monitor) requires parameters.monitor_metric",
                    action.id
                ));
            }
            if action.parameters.url.is_some()
                || action.parameters.control.is_some()
                || action.parameters.shortcut.is_some()
                || action
                    .parameters
                    .app_path
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty())
                || action.parameters.text.is_some()
                || action.parameters.press_enter.is_some()
                || action.parameters.audio_path.is_some()
                || action.parameters.volume.is_some()
                || action.parameters.playback_mode.is_some()
                || action.parameters.states.is_some()
                || action.parameters.scene_name.is_some()
                || action.parameters.input_name.is_some()
                || action.parameters.steps.is_some()
                || action.parameters.grid.is_some()
                || action.parameters.buttons.is_some()
                || action.parameters.webhook_url.is_some()
                || action.parameters.webhook_method.is_some()
                || action.parameters.webhook_headers.is_some()
                || action.parameters.webhook_body.is_some()
                || action.parameters.script_path.is_some()
                || action.parameters.script_args.is_some()
            {
                return Err(format!(
                    "Action '{}' (system_monitor) contains unsupported parameters",
                    action.id
                ));
            }
        }
        ActionType::ReactiveMic => {
            if action.target != ActionTarget::WindowsHost {
                return Err(format!(
                    "Action '{}' (reactive_mic) must target windows_host",
                    action.id
                ));
            }
        }
        ActionType::DiscordMixer | ActionType::ApprovalRelay => {
            if action.target != ActionTarget::ClientLocal {
                return Err(format!(
                    "Action '{}' must target client_local",
                    action.id
                ));
            }
        }
        other => {
            validate_leaf_action(&action.id, action.target, other, &action.parameters)?;
        }
    }

    Ok(())
}

fn validate_button_collection<'a>(
    owner_label: &str,
    buttons: &'a [ButtonItem],
    grid: GridConfig,
    global_ids: &mut HashSet<&'a str>,
    action_ids: &HashSet<&str>,
) -> Result<(), String> {
    let mut occupied_cells = HashSet::new();
    for button in buttons {
        if !is_valid_id(&button.id) {
            return Err(format!("Invalid button id '{}'", button.id));
        }
        if !global_ids.insert(button.id.as_str()) {
            return Err(format!("Duplicate identifier '{}'", button.id));
        }
        let blabel = button.label.trim();
        if blabel.is_empty() || blabel.len() > 64 {
            return Err(format!("Button '{}' label must be 1..=64 chars", button.id));
        }
        if let Some(color) = button.color.as_deref() {
            if !is_valid_hex_color(color) {
                return Err(format!(
                    "Button '{}' has invalid color '{}'; expected #RRGGBB",
                    button.id, color
                ));
            }
        }
        if let Some(icon) = button.icon.as_deref() {
            if let Err(err) = validate_button_icon(icon) {
                return Err(format!("Button '{}' has invalid icon: {err}", button.id));
            }
        }
        if button.row >= grid.rows || button.col >= grid.columns {
            return Err(format!(
                "Button '{}' position ({}, {}) exceeds {owner_label} grid {}x{}",
                button.id, button.row, button.col, grid.columns, grid.rows
            ));
        }
        if !occupied_cells.insert((button.row, button.col)) {
            return Err(format!(
                "{owner_label} has multiple buttons at row {}, col {}",
                button.row, button.col
            ));
        }
        if let Some(action_id) = button.action_id.as_deref() {
            if !action_ids.contains(action_id) {
                return Err(format!(
                    "Button '{}' references unknown action '{}'",
                    button.id, action_id
                ));
            }
        }
        if let Some(secondary_id) = button.secondary_action_id.as_deref() {
            if !action_ids.contains(secondary_id) {
                return Err(format!(
                    "Button '{}' references unknown secondary action '{}'",
                    button.id, secondary_id
                ));
            }
        }
    }
    Ok(())
}

fn check_folder_cycle<'a>(
    folder_id: &'a str,
    actions_by_id: &HashMap<&'a str, &'a ActionConfig>,
    visit_state: &mut HashMap<&'a str, u8>,
) -> Result<(), String> {
    match visit_state.get(folder_id).copied() {
        Some(1) => {
            return Err(format!(
                "Folder '{folder_id}' contains a cyclic folder reference"
            ));
        }
        Some(2) => return Ok(()),
        _ => {}
    }
    visit_state.insert(folder_id, 1);

    if let Some(action) = actions_by_id.get(folder_id) {
        if let Some(buttons) = action.parameters.buttons.as_deref() {
            for btn in buttons {
                for aid in [btn.action_id.as_deref(), btn.secondary_action_id.as_deref()]
                    .into_iter()
                    .flatten()
                {
                    if let Some(child_action) = actions_by_id.get(aid) {
                        if child_action.action_type == ActionType::Folder {
                            check_folder_cycle(aid, actions_by_id, visit_state)?;
                        }
                    }
                }
            }
        }
    }

    visit_state.insert(folder_id, 2);
    Ok(())
}

/// Validates schema version, global ID uniqueness, grid bounds, slot collisions,
/// button appearance fields, and allowlisted action parameters.
pub fn validate_config(config: &DeckConfig) -> Result<(), String> {
    if config.schema_version != CONFIG_SCHEMA_VERSION {
        return Err(format!(
            "Unsupported schema_version {}; expected {}",
            config.schema_version, CONFIG_SCHEMA_VERSION
        ));
    }
    if config.revision < INITIAL_REVISION {
        return Err(format!("Revision must be >= {INITIAL_REVISION}"));
    }
    if config.profiles.is_empty() {
        return Err("Configuration must include at least one profile".to_string());
    }

    let mut global_ids = HashSet::new();
    let mut action_ids = HashSet::new();
    let mut actions_by_id = HashMap::new();
    for action in &config.actions {
        validate_action(action)?;
        if !global_ids.insert(action.id.as_str()) {
            return Err(format!("Duplicate identifier '{}'", action.id));
        }
        action_ids.insert(action.id.as_str());
        actions_by_id.insert(action.id.as_str(), action);
    }

    for action in &config.actions {
        if action.action_type == ActionType::Folder {
            let folder_grid = action.parameters.grid.unwrap_or(GridConfig {
                columns: MAX_GRID_COLUMNS,
                rows: MAX_GRID_ROWS,
            });
            if let Some(buttons) = action.parameters.buttons.as_deref() {
                let owner = format!("Folder '{}'", action.id);
                validate_button_collection(
                    &owner,
                    buttons,
                    folder_grid,
                    &mut global_ids,
                    &action_ids,
                )?;
            }
        }
    }

    let mut visit_state = HashMap::new();
    for action in &config.actions {
        if action.action_type == ActionType::Folder {
            check_folder_cycle(action.id.as_str(), &actions_by_id, &mut visit_state)?;
        }
    }

    let mut active_profile_found = false;
    for profile in &config.profiles {
        if !is_valid_id(&profile.id) {
            return Err(format!("Invalid profile id '{}'", profile.id));
        }
        if !global_ids.insert(profile.id.as_str()) {
            return Err(format!("Duplicate identifier '{}'", profile.id));
        }
        let pname = profile.name.trim();
        if pname.is_empty() || pname.len() > 64 {
            return Err(format!(
                "Profile '{}' name must be 1..=64 chars",
                profile.id
            ));
        }
        if let Some(exe) = profile.auto_switch_exe.as_deref() {
            validate_auto_switch_exe(exe).map_err(|err| {
                format!(
                    "Profile '{}' has invalid auto_switch_exe: {err}",
                    profile.id
                )
            })?;
        }
        if profile.id == config.active_profile_id {
            active_profile_found = true;
        }
        if profile.pages.is_empty() {
            return Err(format!(
                "Profile '{}' must have at least one page",
                profile.id
            ));
        }

        for page in &profile.pages {
            if !is_valid_id(&page.id) {
                return Err(format!("Invalid page id '{}'", page.id));
            }
            if !global_ids.insert(page.id.as_str()) {
                return Err(format!("Duplicate identifier '{}'", page.id));
            }
            let pg_name = page.name.trim();
            if pg_name.is_empty() || pg_name.len() > 64 {
                return Err(format!("Page '{}' name must be 1..=64 chars", page.id));
            }
            if !(1..=MAX_GRID_COLUMNS).contains(&page.grid.columns)
                || !(1..=MAX_GRID_ROWS).contains(&page.grid.rows)
            {
                return Err(format!(
                    "Page '{}' grid must be within 1..={} columns and 1..={} rows",
                    page.id, MAX_GRID_COLUMNS, MAX_GRID_ROWS
                ));
            }

            let owner = format!("Page '{}'", page.id);
            validate_button_collection(
                &owner,
                &page.buttons,
                page.grid,
                &mut global_ids,
                &action_ids,
            )?;
        }
    }

    if !active_profile_found {
        return Err(format!(
            "active_profile_id '{}' does not match any profile",
            config.active_profile_id
        ));
    }

    Ok(())
}

/// Computes an ordered, deterministic `ConfigPatchPayload` transforming `old` into `new`.
pub fn compute_config_patch(old: &DeckConfig, new: &DeckConfig) -> ConfigPatchPayload {
    let mut operations = Vec::new();

    if old.active_profile_id != new.active_profile_id {
        operations.push(PatchOperation::SetActiveProfile {
            profile_id: new.active_profile_id.clone(),
        });
    }

    let old_actions: HashMap<&str, &ActionConfig> =
        old.actions.iter().map(|a| (a.id.as_str(), a)).collect();
    let new_actions: HashMap<&str, &ActionConfig> =
        new.actions.iter().map(|a| (a.id.as_str(), a)).collect();

    for old_action in &old.actions {
        if !new_actions.contains_key(old_action.id.as_str()) {
            operations.push(PatchOperation::RemoveAction {
                action_id: old_action.id.clone(),
            });
        }
    }
    for new_action in &new.actions {
        if old_actions.get(new_action.id.as_str()) != Some(&new_action) {
            operations.push(PatchOperation::UpsertAction {
                action: Box::new(new_action.clone()),
            });
        }
    }

    let old_profiles: HashMap<&str, &Profile> =
        old.profiles.iter().map(|p| (p.id.as_str(), p)).collect();
    let new_profiles: HashMap<&str, &Profile> =
        new.profiles.iter().map(|p| (p.id.as_str(), p)).collect();

    for old_profile in &old.profiles {
        if !new_profiles.contains_key(old_profile.id.as_str()) {
            operations.push(PatchOperation::RemoveProfile {
                profile_id: old_profile.id.clone(),
            });
        }
    }

    for (profile_idx, new_profile) in new.profiles.iter().enumerate() {
        let Some(old_profile) = old_profiles.get(new_profile.id.as_str()) else {
            operations.push(PatchOperation::UpsertProfile {
                profile: new_profile.clone(),
                index: profile_idx,
            });
            continue;
        };

        if old_profile.name != new_profile.name {
            operations.push(PatchOperation::RenameProfile {
                profile_id: new_profile.id.clone(),
                name: new_profile.name.clone(),
            });
        }
        if old_profile.auto_switch_exe != new_profile.auto_switch_exe {
            operations.push(PatchOperation::SetProfileAutoSwitch {
                profile_id: new_profile.id.clone(),
                auto_switch_exe: new_profile.auto_switch_exe.clone(),
            });
        }

        let old_pages: HashMap<&str, &Page> = old_profile
            .pages
            .iter()
            .map(|pg| (pg.id.as_str(), pg))
            .collect();
        let new_pages: HashMap<&str, &Page> = new_profile
            .pages
            .iter()
            .map(|pg| (pg.id.as_str(), pg))
            .collect();

        for old_page in &old_profile.pages {
            if !new_pages.contains_key(old_page.id.as_str()) {
                operations.push(PatchOperation::RemovePage {
                    profile_id: new_profile.id.clone(),
                    page_id: old_page.id.clone(),
                });
            }
        }

        for (page_idx, new_page) in new_profile.pages.iter().enumerate() {
            let Some(old_page) = old_pages.get(new_page.id.as_str()) else {
                operations.push(PatchOperation::UpsertPage {
                    profile_id: new_profile.id.clone(),
                    page: new_page.clone(),
                    index: page_idx,
                });
                continue;
            };

            if old_page.name != new_page.name || old_page.grid != new_page.grid {
                operations.push(PatchOperation::UpdatePageMeta {
                    profile_id: new_profile.id.clone(),
                    page_id: new_page.id.clone(),
                    name: new_page.name.clone(),
                    grid: new_page.grid,
                });
            }

            let old_buttons: HashMap<&str, &ButtonItem> = old_page
                .buttons
                .iter()
                .map(|b| (b.id.as_str(), b))
                .collect();
            let new_buttons: HashMap<&str, &ButtonItem> = new_page
                .buttons
                .iter()
                .map(|b| (b.id.as_str(), b))
                .collect();

            for old_btn in &old_page.buttons {
                if !new_buttons.contains_key(old_btn.id.as_str()) {
                    operations.push(PatchOperation::RemoveButton {
                        profile_id: new_profile.id.clone(),
                        page_id: new_page.id.clone(),
                        button_id: old_btn.id.clone(),
                    });
                }
            }
            for new_btn in &new_page.buttons {
                if old_buttons.get(new_btn.id.as_str()) != Some(&new_btn) {
                    operations.push(PatchOperation::UpsertButton {
                        profile_id: new_profile.id.clone(),
                        page_id: new_page.id.clone(),
                        button: new_btn.clone(),
                    });
                }
            }
        }
    }

    ConfigPatchPayload {
        base_revision: old.revision,
        revision: new.revision,
        operations,
    }
}

/// Generates the default starter DeckConfig on initial launch.
pub fn default_config() -> DeckConfig {
    DeckConfig {
        schema_version: CONFIG_SCHEMA_VERSION,
        revision: INITIAL_REVISION,
        active_profile_id: "default".to_string(),
        profiles: vec![Profile {
            id: "default".to_string(),
            name: "Default".to_string(),
            auto_switch_exe: None,
            pages: vec![Page {
                id: "main".to_string(),
                name: "Main Deck".to_string(),
                grid: GridConfig {
                    columns: 3,
                    rows: 2,
                },
                buttons: vec![
                    ButtonItem {
                        id: "btn-ping".to_string(),
                        label: "Host Ping".to_string(),
                        icon: Some("zap".to_string()),
                        color: Some("#4F8CFF".to_string()),
                        row: 0,
                        col: 0,
                        action_id: Some("act-ping".to_string()),
                        secondary_action_id: None,
                    },
                    ButtonItem {
                        id: "btn-vol-up".to_string(),
                        label: "Volume +".to_string(),
                        icon: Some("volume-2".to_string()),
                        color: Some("#22C55E".to_string()),
                        row: 0,
                        col: 1,
                        action_id: Some("act-vol-up".to_string()),
                        secondary_action_id: None,
                    },
                    ButtonItem {
                        id: "btn-mute".to_string(),
                        label: "Mute".to_string(),
                        icon: Some("volume-x".to_string()),
                        color: Some("#EF4444".to_string()),
                        row: 0,
                        col: 2,
                        action_id: Some("act-mute".to_string()),
                        secondary_action_id: None,
                    },
                    ButtonItem {
                        id: "btn-play".to_string(),
                        label: "Play / Pause".to_string(),
                        icon: Some("play".to_string()),
                        color: Some("#A855F7".to_string()),
                        row: 1,
                        col: 0,
                        action_id: Some("act-play-pause".to_string()),
                        secondary_action_id: None,
                    },
                    ButtonItem {
                        id: "btn-next".to_string(),
                        label: "Next Track".to_string(),
                        icon: Some("skip-forward".to_string()),
                        color: Some("#06B6D4".to_string()),
                        row: 1,
                        col: 1,
                        action_id: Some("act-next-track".to_string()),
                        secondary_action_id: None,
                    },
                    ButtonItem {
                        id: "btn-docs".to_string(),
                        label: "Open Local".to_string(),
                        icon: Some("globe".to_string()),
                        color: Some("#F59E0B".to_string()),
                        row: 1,
                        col: 2,
                        action_id: Some("act-open-docs".to_string()),
                        secondary_action_id: None,
                    },
                ],
            }],
        }],
        actions: vec![
            ActionConfig {
                id: "act-ping".to_string(),
                name: "Verify Host Connection".to_string(),
                target: ActionTarget::WindowsHost,
                enabled: true,
                action_type: ActionType::HostPing,
                parameters: ActionParameters::default(),
            },
            ActionConfig {
                id: "act-vol-up".to_string(),
                name: "Volume Up".to_string(),
                target: ActionTarget::WindowsHost,
                enabled: true,
                action_type: ActionType::SystemControl,
                parameters: ActionParameters {
                    control: Some(SystemControlKind::VolumeUp),
                    ..Default::default()
                },
            },
            ActionConfig {
                id: "act-mute".to_string(),
                name: "Mute Toggle".to_string(),
                target: ActionTarget::WindowsHost,
                enabled: true,
                action_type: ActionType::SystemControl,
                parameters: ActionParameters {
                    control: Some(SystemControlKind::MuteToggle),
                    ..Default::default()
                },
            },
            ActionConfig {
                id: "act-play-pause".to_string(),
                name: "Media Play / Pause".to_string(),
                target: ActionTarget::WindowsHost,
                enabled: true,
                action_type: ActionType::SystemControl,
                parameters: ActionParameters {
                    control: Some(SystemControlKind::MediaPlayPause),
                    ..Default::default()
                },
            },
            ActionConfig {
                id: "act-next-track".to_string(),
                name: "Media Next Track".to_string(),
                target: ActionTarget::WindowsHost,
                enabled: true,
                action_type: ActionType::SystemControl,
                parameters: ActionParameters {
                    control: Some(SystemControlKind::MediaNext),
                    ..Default::default()
                },
            },
            ActionConfig {
                id: "act-open-docs".to_string(),
                name: "Open PocketDeck Page".to_string(),
                target: ActionTarget::WindowsHost,
                enabled: true,
                action_type: ActionType::OpenUrl,
                parameters: ActionParameters {
                    url: Some("https://tauri.app/".to_string()),
                    ..Default::default()
                },
            },
        ],
    }
}

/// Finds a button by ID across all profile pages and nested folder actions.
pub fn find_button_by_id<'a>(config: &'a DeckConfig, button_id: &str) -> Option<&'a ButtonItem> {
    if let Some(btn) = config
        .profiles
        .iter()
        .flat_map(|p| p.pages.iter())
        .flat_map(|pg| pg.buttons.iter())
        .find(|b| b.id == button_id)
    {
        return Some(btn);
    }

    config
        .actions
        .iter()
        .filter(|a| a.action_type == ActionType::Folder)
        .filter_map(|a| a.parameters.buttons.as_deref())
        .flat_map(|btns| btns.iter())
        .find(|b| b.id == button_id)
}

/// Collects all action IDs reachable from any profile page or nested folder.
pub fn collect_referenced_action_ids(config: &DeckConfig) -> HashSet<String> {
    let actions_by_id: HashMap<&str, &ActionConfig> =
        config.actions.iter().map(|a| (a.id.as_str(), a)).collect();
    let mut referenced = HashSet::new();
    let mut stack: Vec<String> = config
        .profiles
        .iter()
        .flat_map(|p| p.pages.iter())
        .flat_map(|pg| pg.buttons.iter())
        .flat_map(|b| [b.action_id.clone(), b.secondary_action_id.clone()])
        .flatten()
        .collect();

    while let Some(action_id) = stack.pop() {
        if !referenced.insert(action_id.clone()) {
            continue;
        }
        if let Some(action) = actions_by_id.get(action_id.as_str()) {
            if action.action_type == ActionType::Folder {
                if let Some(buttons) = action.parameters.buttons.as_deref() {
                    for btn in buttons {
                        for child_id in [&btn.action_id, &btn.secondary_action_id]
                            .into_iter()
                            .flatten()
                        {
                            if !referenced.contains(child_id) {
                                stack.push(child_id.clone());
                            }
                        }
                    }
                }
            }
        }
    }

    referenced
}

/// Returns true if an action (or any step/state in a sequence/toggle action) toggles the microphone mute state.
pub fn action_contains_mic_mute(action: &ActionConfig) -> bool {
    match action.action_type {
        ActionType::ReactiveMic => true,
        ActionType::SystemControl => action.parameters.control == Some(SystemControlKind::MicMute),
        ActionType::Sequence => action
            .parameters
            .steps
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .any(|step| {
                step.action.action_type == ActionType::ReactiveMic
                    || (step.action.action_type == ActionType::SystemControl
                        && step.action.parameters.control == Some(SystemControlKind::MicMute))
            }),
        ActionType::Toggle => action
            .parameters
            .states
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .flat_map(|st| st.actions.iter())
            .any(|sub| {
                sub.action_type == ActionType::ReactiveMic
                    || (sub.action_type == ActionType::SystemControl
                        && sub.parameters.control == Some(SystemControlKind::MicMute))
            }),
        _ => false,
    }
}

fn collect_profile_action_ids(
    profile: &Profile,
    actions_by_id: &HashMap<&str, &ActionConfig>,
) -> HashSet<String> {
    let mut referenced = HashSet::new();
    let mut stack: Vec<String> = profile
        .pages
        .iter()
        .flat_map(|pg| pg.buttons.iter())
        .flat_map(|b| [b.action_id.clone(), b.secondary_action_id.clone()])
        .flatten()
        .collect();

    while let Some(action_id) = stack.pop() {
        if !referenced.insert(action_id.clone()) {
            continue;
        }
        if let Some(action) = actions_by_id.get(action_id.as_str()) {
            if action.action_type == ActionType::Folder {
                if let Some(buttons) = action.parameters.buttons.as_deref() {
                    for btn in buttons {
                        for child_id in [&btn.action_id, &btn.secondary_action_id]
                            .into_iter()
                            .flatten()
                        {
                            if !referenced.contains(child_id) {
                                stack.push(child_id.clone());
                            }
                        }
                    }
                }
            }
        }
    }

    referenced
}

/// Builds a standalone validated `DeckConfig` containing a single profile and all actions it references.
pub fn build_exported_profile_config(
    config: &DeckConfig,
    profile_id: &str,
) -> Result<DeckConfig, String> {
    let profile = config
        .profiles
        .iter()
        .find(|p| p.id == profile_id)
        .cloned()
        .ok_or_else(|| format!("Profile '{profile_id}' not found"))?;

    let actions_by_id: HashMap<&str, &ActionConfig> =
        config.actions.iter().map(|a| (a.id.as_str(), a)).collect();
    let referenced = collect_profile_action_ids(&profile, &actions_by_id);

    let exported = DeckConfig {
        schema_version: CONFIG_SCHEMA_VERSION,
        revision: INITIAL_REVISION,
        active_profile_id: profile.id.clone(),
        profiles: vec![profile],
        actions: config
            .actions
            .iter()
            .filter(|a| referenced.contains(&a.id))
            .cloned()
            .collect(),
    };

    validate_config(&exported)?;
    Ok(exported)
}

fn collect_all_identifiers(config: &DeckConfig) -> HashSet<String> {
    let mut ids = HashSet::new();
    for action in &config.actions {
        ids.insert(action.id.clone());
        if let Some(buttons) = action.parameters.buttons.as_deref() {
            for btn in buttons {
                ids.insert(btn.id.clone());
            }
        }
    }
    for profile in &config.profiles {
        ids.insert(profile.id.clone());
        for page in &profile.pages {
            ids.insert(page.id.clone());
            for btn in &page.buttons {
                ids.insert(btn.id.clone());
            }
        }
    }
    ids
}

fn alloc_unique_id(prefix: &str, preferred: &str, used_ids: &mut HashSet<String>) -> String {
    if is_valid_id(preferred) && used_ids.insert(preferred.to_string()) {
        return preferred.to_string();
    }
    loop {
        let short = Uuid::new_v4().to_string();
        let candidate = format!("{prefix}-{}", &short[..8]);
        if used_ids.insert(candidate.clone()) {
            return candidate;
        }
    }
}

/// Parses and validates an imported profile JSON document (`DeckConfig`), remaps any colliding IDs,
/// merges the imported profile(s) and actions into `current`, and validates the merged config.
/// Returns `(merged_config, first_imported_profile_name, first_imported_profile_id)`.
pub fn import_profile_from_json(
    current: &DeckConfig,
    raw_json: &str,
) -> Result<(DeckConfig, String, String), String> {
    let imported: DeckConfig =
        serde_json::from_str(raw_json).map_err(|err| format!("Invalid profile JSON: {err}"))?;
    validate_config(&imported)?;

    let mut used_ids = collect_all_identifiers(current);
    let mut action_id_map: HashMap<String, String> = HashMap::new();

    for action in &imported.actions {
        let next_id = alloc_unique_id("act", &action.id, &mut used_ids);
        action_id_map.insert(action.id.clone(), next_id);
    }

    let mut remapped_actions = Vec::with_capacity(imported.actions.len());
    for mut action in imported.actions {
        if let Some(mapped_id) = action_id_map.get(&action.id) {
            action.id = mapped_id.clone();
        }
        if let Some(buttons) = action.parameters.buttons.as_mut() {
            for btn in buttons.iter_mut() {
                btn.id = alloc_unique_id("btn", &btn.id, &mut used_ids);
                if let Some(aid) = btn.action_id.as_ref() {
                    if let Some(mapped_aid) = action_id_map.get(aid) {
                        btn.action_id = Some(mapped_aid.clone());
                    }
                }
                if let Some(said) = btn.secondary_action_id.as_ref() {
                    if let Some(mapped_said) = action_id_map.get(said) {
                        btn.secondary_action_id = Some(mapped_said.clone());
                    }
                }
            }
        }
        remapped_actions.push(action);
    }

    let mut remapped_profiles = Vec::with_capacity(imported.profiles.len());
    for mut profile in imported.profiles {
        profile.id = alloc_unique_id("pf", &profile.id, &mut used_ids);
        for page in &mut profile.pages {
            page.id = alloc_unique_id("pg", &page.id, &mut used_ids);
            for btn in &mut page.buttons {
                btn.id = alloc_unique_id("btn", &btn.id, &mut used_ids);
                if let Some(aid) = btn.action_id.as_ref() {
                    if let Some(mapped_aid) = action_id_map.get(aid) {
                        btn.action_id = Some(mapped_aid.clone());
                    }
                }
                if let Some(said) = btn.secondary_action_id.as_ref() {
                    if let Some(mapped_said) = action_id_map.get(said) {
                        btn.secondary_action_id = Some(mapped_said.clone());
                    }
                }
            }
        }
        remapped_profiles.push(profile);
    }

    let first_imported = remapped_profiles
        .first()
        .ok_or_else(|| "Imported file contains no profiles".to_string())?;
    let imported_profile_name = first_imported.name.clone();
    let imported_profile_id = first_imported.id.clone();

    let mut merged = current.clone();
    merged.active_profile_id = imported_profile_id.clone();
    merged.profiles.extend(remapped_profiles);
    merged.actions.extend(remapped_actions);

    validate_config(&merged)?;
    Ok((merged, imported_profile_name, imported_profile_id))
}

/// Restricts a file's permissions to the current OS user (and SYSTEM/Administrators on Windows).
pub fn restrict_file_to_current_user(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|err| {
            format!(
                "Failed to set 0600 permissions on {}: {err}",
                path.display()
            )
        })
    }
    #[cfg(target_os = "windows")]
    {
        win_acl::restrict_file_to_current_user(path)
    }
    #[cfg(not(any(unix, target_os = "windows")))]
    {
        let _ = path;
        Ok(())
    }
}

#[cfg(target_os = "windows")]
mod win_acl {
    use std::ffi::c_void;
    use std::path::Path;

    const TOKEN_QUERY: u32 = 0x0008;
    const TOKEN_USER_INFO_CLASS: u32 = 1;
    const SDDL_REVISION_1: u32 = 1;
    const SE_FILE_OBJECT: u32 = 1;
    const DACL_SECURITY_INFORMATION: u32 = 0x0000_0004;
    const PROTECTED_DACL_SECURITY_INFORMATION: u32 = 0x8000_0000;

    #[repr(C)]
    struct SidAndAttributes {
        sid: *mut c_void,
        attributes: u32,
    }

    #[repr(C)]
    struct TokenUser {
        user: SidAndAttributes,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> isize;
        fn CloseHandle(h_object: isize) -> i32;
        fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn OpenProcessToken(
            process_handle: isize,
            desired_access: u32,
            token_handle: *mut isize,
        ) -> i32;
        fn GetTokenInformation(
            token_handle: isize,
            token_information_class: u32,
            token_information: *mut c_void,
            token_information_length: u32,
            return_length: *mut u32,
        ) -> i32;
        fn ConvertSidToStringSidW(sid: *mut c_void, string_sid: *mut *mut u16) -> i32;
        fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
            string_security_descriptor: *const u16,
            string_sd_revision: u32,
            security_descriptor: *mut *mut c_void,
            security_descriptor_size: *mut u32,
        ) -> i32;
        fn GetSecurityDescriptorDacl(
            security_descriptor: *mut c_void,
            dacl_present: *mut i32,
            dacl: *mut *mut c_void,
            dacl_defaulted: *mut i32,
        ) -> i32;
        fn SetNamedSecurityInfoW(
            object_name: *mut u16,
            object_type: u32,
            security_info: u32,
            owner_sid: *mut c_void,
            group_sid: *mut c_void,
            dacl: *mut c_void,
            sacl: *mut c_void,
        ) -> u32;
    }

    struct HandleGuard(isize);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if self.0 != 0 {
                unsafe { CloseHandle(self.0) };
            }
        }
    }

    struct LocalMemGuard(*mut c_void);
    impl Drop for LocalMemGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { LocalFree(self.0) };
            }
        }
    }

    fn current_user_sid_string() -> Result<String, String> {
        let mut token: isize = 0;
        let ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) };
        if ok == 0 || token == 0 {
            return Err("OpenProcessToken failed".to_string());
        }
        let _token_guard = HandleGuard(token);

        let mut needed: u32 = 0;
        unsafe {
            GetTokenInformation(
                token,
                TOKEN_USER_INFO_CLASS,
                std::ptr::null_mut(),
                0,
                &mut needed,
            );
        }
        if needed == 0 {
            return Err("GetTokenInformation size query failed".to_string());
        }

        let mut buf = vec![0u8; needed as usize];
        let ok = unsafe {
            GetTokenInformation(
                token,
                TOKEN_USER_INFO_CLASS,
                buf.as_mut_ptr().cast(),
                needed,
                &mut needed,
            )
        };
        if ok == 0 {
            return Err("GetTokenInformation failed".to_string());
        }

        let token_user = unsafe { &*(buf.as_ptr() as *const TokenUser) };
        let mut sid_str_ptr: *mut u16 = std::ptr::null_mut();
        let ok = unsafe { ConvertSidToStringSidW(token_user.user.sid, &mut sid_str_ptr) };
        if ok == 0 || sid_str_ptr.is_null() {
            return Err("ConvertSidToStringSidW failed".to_string());
        }
        let _sid_guard = LocalMemGuard(sid_str_ptr.cast());

        let mut len = 0usize;
        unsafe {
            while *sid_str_ptr.add(len) != 0 {
                len += 1;
            }
            Ok(String::from_utf16_lossy(std::slice::from_raw_parts(
                sid_str_ptr,
                len,
            )))
        }
    }

    pub fn restrict_file_to_current_user(path: &Path) -> Result<(), String> {
        let user_sid = current_user_sid_string()?;
        // Protected DACL: Full Access strictly to SYSTEM, Builtin Administrators, and current user SID.
        let sddl = format!("D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;{user_sid})");
        let sddl_w: Vec<u16> = sddl.encode_utf16().chain(std::iter::once(0)).collect();

        let mut sd: *mut c_void = std::ptr::null_mut();
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl_w.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 || sd.is_null() {
            return Err("ConvertStringSecurityDescriptorToSecurityDescriptorW failed".to_string());
        }
        let _sd_guard = LocalMemGuard(sd);

        let mut dacl_present: i32 = 0;
        let mut dacl: *mut c_void = std::ptr::null_mut();
        let mut dacl_defaulted: i32 = 0;
        let ok = unsafe {
            GetSecurityDescriptorDacl(sd, &mut dacl_present, &mut dacl, &mut dacl_defaulted)
        };
        if ok == 0 || dacl_present == 0 || dacl.is_null() {
            return Err("GetSecurityDescriptorDacl failed".to_string());
        }

        let mut path_w: Vec<u16> = path
            .to_string_lossy()
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let win_err = unsafe {
            SetNamedSecurityInfoW(
                path_w.as_mut_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                dacl,
                std::ptr::null_mut(),
            )
        };
        if win_err != 0 {
            return Err(format!(
                "SetNamedSecurityInfoW failed on {} (error {win_err})",
                path.display()
            ));
        }
        Ok(())
    }
}

/// Atomically writes any serializable JSON document to `target_path` by writing to a sibling
/// temporary file, flushing OS buffers (`sync_all`), and renaming onto `target_path`.
pub fn write_atomic_json_value<T: Serialize>(target_path: &Path, value: &T) -> Result<(), String> {
    if let Some(parent) = target_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("Failed to create config directory: {err}"))?;
    }

    let serialized = serde_json::to_vec_pretty(value)
        .map_err(|err| format!("Failed to serialize configuration: {err}"))?;

    let file_name = target_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(CONFIG_FILE_NAME);
    let tmp_path = target_path.with_file_name(format!("{file_name}.tmp.{}", Uuid::new_v4()));

    let write_result = (|| -> Result<(), String> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts
            .open(&tmp_path)
            .map_err(|err| format!("Failed to create temp config file: {err}"))?;
        let _ = restrict_file_to_current_user(&tmp_path);
        file.write_all(&serialized)
            .map_err(|err| format!("Failed to write temp config file: {err}"))?;
        file.sync_all()
            .map_err(|err| format!("Failed to flush temp config file: {err}"))?;
        drop(file);

        fs::rename(&tmp_path, target_path)
            .map_err(|err| format!("Failed to atomically replace config file: {err}"))?;
        let _ = restrict_file_to_current_user(target_path);
        Ok(())
    })();

    if write_result.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }

    write_result
}

/// Atomically writes `config` to `target_path`.
pub fn write_atomic_json(target_path: &Path, config: &DeckConfig) -> Result<(), String> {
    write_atomic_json_value(target_path, config)
}

/// Thread-safe configuration store owning the authoritative `DeckConfig`,
/// atomic disk persistence, and monotonic `revision` increments.
pub struct ConfigStore {
    path: PathBuf,
    current: RwLock<DeckConfig>,
    write_lock: Mutex<()>,
}

impl ConfigStore {
    pub fn load_or_init(path: PathBuf) -> Result<Self, String> {
        let loaded = if path.exists() {
            let raw = fs::read_to_string(&path)
                .map_err(|err| format!("Failed to read config at {}: {err}", path.display()))?;
            let parsed: DeckConfig = serde_json::from_str(&raw)
                .map_err(|err| format!("Failed to parse config at {}: {err}", path.display()))?;
            validate_config(&parsed)?;
            parsed
        } else {
            let seeded = default_config();
            validate_config(&seeded)?;
            write_atomic_json(&path, &seeded)?;
            seeded
        };

        Ok(Self {
            path,
            current: RwLock::new(loaded),
            write_lock: Mutex::new(()),
        })
    }

    pub async fn get(&self) -> DeckConfig {
        self.current.read().await.clone()
    }

    pub async fn revision(&self) -> u64 {
        self.current.read().await.revision
    }

    /// Validates, assigns `current.revision + 1`, persists atomically, updates in-memory state,
    /// and returns `(updated_config, patch_from_previous)`.
    pub async fn commit_update<F>(
        &self,
        expected_revision: Option<u64>,
        mutator: F,
    ) -> Result<(DeckConfig, ConfigPatchPayload), String>
    where
        F: FnOnce(&DeckConfig) -> Result<DeckConfig, String>,
    {
        let _guard = self.write_lock.lock().await;
        let previous = self.current.read().await.clone();

        if let Some(expected) = expected_revision {
            if expected != previous.revision {
                return Err(format!(
                    "Revision conflict: expected {}, current is {}",
                    expected, previous.revision
                ));
            }
        }

        let mut candidate = mutator(&previous)?;
        candidate.schema_version = CONFIG_SCHEMA_VERSION;
        candidate.revision = previous
            .revision
            .checked_add(1)
            .ok_or_else(|| "Revision overflow".to_string())?;

        validate_config(&candidate)?;
        write_atomic_json(&self.path, &candidate)?;

        let patch = compute_config_patch(&previous, &candidate);
        *self.current.write().await = candidate.clone();
        Ok((candidate, patch))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_config_path(name: &str) -> PathBuf {
        std::env::temp_dir()
            .join("pocketdeck-tests")
            .join(format!("{name}-{}.json", Uuid::new_v4()))
    }

    #[test]
    fn default_config_is_valid() {
        let cfg = default_config();
        assert_eq!(cfg.schema_version, CONFIG_SCHEMA_VERSION);
        assert_eq!(cfg.revision, INITIAL_REVISION);
        assert!(validate_config(&cfg).is_ok());
    }

    #[test]
    fn rejects_invalid_grid_and_duplicate_cell_and_bad_url() {
        let mut cfg = default_config();
        cfg.profiles[0].pages[0].grid.columns = 99;
        assert!(validate_config(&cfg).is_err());

        let mut cfg = default_config();
        cfg.profiles[0].pages[0].buttons[1].row = 0;
        cfg.profiles[0].pages[0].buttons[1].col = 0;
        assert!(validate_config(&cfg).is_err());

        let mut cfg = default_config();
        cfg.actions.push(ActionConfig {
            id: "bad-url".to_string(),
            name: "Bad".to_string(),
            target: ActionTarget::WindowsHost,
            enabled: true,
            action_type: ActionType::OpenUrl,
            parameters: ActionParameters {
                url: Some("javascript:alert(1)".to_string()),
                ..Default::default()
            },
        });
        assert!(validate_config(&cfg).is_err());
    }

    #[tokio::test]
    async fn atomic_persistence_increments_revision_and_recovers_from_disk() {
        let path = temp_config_path("atomic");
        let store = ConfigStore::load_or_init(path.clone()).expect("init store");
        assert_eq!(store.revision().await, 1);

        let (updated, patch) = store
            .commit_update(Some(1), |prev| {
                let mut next = prev.clone();
                next.profiles[0].pages[0].buttons[0].label = "Ping Host!".to_string();
                next.profiles[0].pages[0].grid.columns = 4;
                Ok(next)
            })
            .await
            .expect("commit update");

        assert_eq!(updated.revision, 2);
        assert_eq!(patch.base_revision, 1);
        assert_eq!(patch.revision, 2);
        assert!(!patch.operations.is_empty());

        // Stale expected_revision is rejected without mutating disk or memory.
        let stale = store.commit_update(Some(1), |prev| Ok(prev.clone())).await;
        assert!(stale.is_err());

        // Reloading from disk returns revision 2 and updated fields.
        let reloaded = ConfigStore::load_or_init(path.clone()).expect("reload");
        let reloaded_cfg = reloaded.get().await;
        assert_eq!(reloaded_cfg.revision, 2);
        assert_eq!(reloaded_cfg.profiles[0].pages[0].grid.columns, 4);
        assert_eq!(
            reloaded_cfg.profiles[0].pages[0].buttons[0].label,
            "Ping Host!"
        );

        restrict_file_to_current_user(&path).expect("apply restrictive OS ACL");
        let _ = fs::read_to_string(&path).expect("current user retains read access");

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn launch_app_and_type_text_enforce_strict_allowlist() {
        assert!(validate_app_path(r"C:\Program Files\OBS Studio\bin\64bit\obs64.exe").is_ok());
        assert!(validate_app_path(r"relative\app.exe").is_err());
        assert!(validate_app_path(r"C:\Windows\..\Windows\System32\calc.exe").is_err());
        assert!(validate_app_path(r"C:\Scripts\run.bat").is_err());
        assert!(validate_app_path(r#""C:\Windows\System32\notepad.exe""#).is_err());

        // Extended launch_app targets: deep links, shell:AppsFolder, and .exe with args up to 1024 chars.
        assert!(validate_launch_target("discord://-/channels/@me").is_ok());
        assert!(validate_launch_target("steam://rungameid/730").is_ok());
        assert!(validate_launch_target("  spotify://  ").is_ok());
        assert!(validate_launch_target(
            r"shell:AppsFolder\Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"
        )
        .is_ok());
        assert!(validate_launch_target(
            r"C:\Program Files\Discord\Update.exe --processStart Discord.exe"
        )
        .is_ok());
        let long_uri = format!("discord://{}", "a".repeat(900));
        assert!(long_uri.len() <= MAX_APP_PATH_LEN);
        assert!(validate_launch_target(&long_uri).is_ok());
        let too_long_uri = format!("discord://{}", "a".repeat(1030));
        assert!(validate_launch_target(&too_long_uri).is_err());
        assert!(validate_launch_target("javascript:alert(1)").is_err());
        assert!(validate_launch_target("file:///C:/Windows/System32/cmd.exe").is_err());
        assert!(validate_launch_target("cmd:/c whoami").is_err());
        assert!(validate_launch_target("powershell:-Command calc").is_err());
        assert!(validate_launch_target(r"C:\Windows\System32\notepad.exe & calc").is_err());

        // Empty app_path on non-launch_app actions must not trigger validation errors.
        let ping_with_empty_app = ActionConfig {
            id: "act-ping-empty-app".to_string(),
            name: "Ping".to_string(),
            target: ActionTarget::WindowsHost,
            enabled: true,
            action_type: ActionType::HostPing,
            parameters: ActionParameters {
                app_path: Some("   ".to_string()),
                ..Default::default()
            },
        };
        assert!(validate_action(&ping_with_empty_app).is_ok());

        assert!(validate_text_snippet("Hello\nWorld\t123").is_ok());
        assert!(validate_text_snippet("").is_err());
        assert!(validate_text_snippet("bad\0null").is_err());
        assert!(validate_text_snippet(&"a".repeat(MAX_TEXT_SNIPPET_CHARS + 1)).is_err());
    }

    #[test]
    fn validates_button_icons_and_expanded_shortcuts_and_controls() {
        assert!(validate_button_icon("zap").is_ok());
        assert!(validate_button_icon("volume-2").is_ok());
        assert!(validate_button_icon("data:image/png;base64,iVBORw0KGgo=").is_ok());
        assert!(validate_button_icon("data:image/jpeg;base64,/9j/4AAQ").is_ok());
        assert!(validate_button_icon("data:image/x-icon;base64,AAABAAEAEBAAAA==").is_ok());
        assert!(validate_button_icon("data:image/png;base64,PHNjcmlwdD4=").is_err());
        assert!(validate_button_icon(
            "data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+"
        )
        .is_err());
        assert!(validate_button_icon("data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciPjxjaXJjbGUgY3g9IjEiIGN5PSIxIiByPSIxIi8+PC9zdmc+").is_ok());
        assert!(validate_button_icon("data:text/html;base64,PHNjcmlwdD4=").is_err());
        assert!(validate_button_icon("data:image/png;base64,not valid!").is_err());
        assert!(validate_script_args("-Configuration Release").is_ok());
        assert!(validate_script_args("-x & whoami").is_err());
        assert!(validate_launch_target("ms-appinstaller:?source=https://evil.test").is_err());
        assert!(validate_http_url("https://example.com:99999/test").is_err());

        assert_eq!(parse_keyboard_shortcut("F9").unwrap(), vec!["F9"]);
        assert_eq!(parse_keyboard_shortcut("f24").unwrap(), vec!["F24"]);
        assert!(parse_keyboard_shortcut("A").is_err());
        assert_eq!(
            parse_keyboard_shortcut("Ctrl+Shift+M").unwrap(),
            vec!["CTRL", "SHIFT", "M"]
        );
        assert_eq!(
            parse_keyboard_shortcut("Win+Alt+Slash").unwrap(),
            vec!["WIN", "ALT", "SLASH"]
        );

        let mic_action = ActionConfig {
            id: "act-mic".to_string(),
            name: "Mic Mute".to_string(),
            target: ActionTarget::WindowsHost,
            enabled: true,
            action_type: ActionType::SystemControl,
            parameters: ActionParameters {
                control: Some(SystemControlKind::MicMute),
                ..Default::default()
            },
        };
        assert!(validate_action(&mic_action).is_ok());
    }

    #[tokio::test]
    async fn button_data_url_icon_survives_patch_and_snapshot_roundtrip() {
        let path = temp_config_path("icon-roundtrip");
        let store = ConfigStore::load_or_init(path.clone()).expect("init store");
        let data_icon = format!(
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB{}",
            "AAAA".repeat(128)
        );

        let (updated, patch) = store
            .commit_update(Some(1), |prev| {
                let mut next = prev.clone();
                next.profiles[0].pages[0].buttons[0].icon = Some(data_icon.clone());
                Ok(next)
            })
            .await
            .expect("commit icon update");

        assert_eq!(
            updated.profiles[0].pages[0].buttons[0].icon.as_deref(),
            Some(data_icon.as_str())
        );

        let patch_json = serde_json::to_string(&patch).expect("serialize patch");
        let parsed_patch: ConfigPatchPayload =
            serde_json::from_str(&patch_json).expect("deserialize patch");
        let has_upsert_with_icon = parsed_patch.operations.iter().any(|op| {
            matches!(
                op,
                PatchOperation::UpsertButton { button, .. }
                    if button.icon.as_deref() == Some(data_icon.as_str())
            )
        });
        assert!(
            has_upsert_with_icon,
            "CONFIG_PATCH must include full data:image/... icon"
        );

        let snapshot_env = crate::protocol::ProtocolEnvelope::snapshot(&updated, None);
        let snapshot_json = serde_json::to_string(&snapshot_env).expect("serialize snapshot");
        let parsed_env: crate::protocol::ProtocolEnvelope =
            serde_json::from_str(&snapshot_json).expect("deserialize envelope");
        let snap_cfg: DeckConfig =
            serde_json::from_value(parsed_env.payload["config"].clone()).expect("extract config");
        assert_eq!(
            snap_cfg.profiles[0].pages[0].buttons[0].icon.as_deref(),
            Some(data_icon.as_str())
        );

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn validates_sequence_and_folder_constraints() {
        let mut cfg = default_config();
        cfg.actions.push(ActionConfig {
            id: "act-seq".to_string(),
            name: "Macro".to_string(),
            target: ActionTarget::WindowsHost,
            enabled: true,
            action_type: ActionType::Sequence,
            parameters: ActionParameters {
                steps: Some(vec![
                    SequenceStep {
                        action: SequenceStepAction {
                            action_type: ActionType::HostPing,
                            parameters: ActionParameters::default(),
                        },
                        delay_ms: 250,
                    },
                    SequenceStep {
                        action: SequenceStepAction {
                            action_type: ActionType::KeyboardShortcut,
                            parameters: ActionParameters {
                                shortcut: Some("CTRL+SHIFT+M".to_string()),
                                ..Default::default()
                            },
                        },
                        delay_ms: 0,
                    },
                ]),
                ..Default::default()
            },
        });
        assert!(validate_config(&cfg).is_ok());

        // Delay above MAX_SEQUENCE_DELAY_MS must fail.
        let mut bad_delay = cfg.clone();
        bad_delay
            .actions
            .last_mut()
            .unwrap()
            .parameters
            .steps
            .as_mut()
            .unwrap()[0]
            .delay_ms = MAX_SEQUENCE_DELAY_MS + 1;
        assert!(validate_config(&bad_delay).is_err());

        // Empty sequence must fail.
        let mut empty_seq = cfg.clone();
        empty_seq.actions.last_mut().unwrap().parameters.steps = Some(vec![]);
        assert!(validate_config(&empty_seq).is_err());

        // Nested sequence inside sequence must fail.
        let mut nested_seq = cfg.clone();
        nested_seq
            .actions
            .last_mut()
            .unwrap()
            .parameters
            .steps
            .as_mut()
            .unwrap()[0]
            .action
            .action_type = ActionType::Sequence;
        assert!(validate_config(&nested_seq).is_err());

        // Folder with valid nested button passes; cyclic folder fails.
        cfg.actions.push(ActionConfig {
            id: "act-folder".to_string(),
            name: "Stream Folder".to_string(),
            target: ActionTarget::ClientLocal,
            enabled: true,
            action_type: ActionType::Folder,
            parameters: ActionParameters {
                grid: Some(GridConfig {
                    columns: 3,
                    rows: 3,
                }),
                buttons: Some(vec![ButtonItem {
                    id: "btn-in-folder".to_string(),
                    label: "Run Macro".to_string(),
                    icon: Some("layers".to_string()),
                    color: Some("#0A84FF".to_string()),
                    row: 0,
                    col: 1,
                    action_id: Some("act-seq".to_string()),
                    secondary_action_id: None,
                }]),
                ..Default::default()
            },
        });
        assert!(validate_config(&cfg).is_ok());
        assert!(find_button_by_id(&cfg, "btn-in-folder").is_some());

        // Self-referential folder cycle must fail.
        let mut cyclic = cfg.clone();
        cyclic
            .actions
            .last_mut()
            .unwrap()
            .parameters
            .buttons
            .as_mut()
            .unwrap()[0]
            .action_id = Some("act-folder".to_string());
        assert!(validate_config(&cyclic).is_err());
    }

    #[test]
    fn export_and_import_profile_roundtrip_and_reject_corrupt_json() {
        let mut cfg = default_config();
        cfg.actions.push(ActionConfig {
            id: "act-folder".to_string(),
            name: "Nested Folder".to_string(),
            target: ActionTarget::ClientLocal,
            enabled: true,
            action_type: ActionType::Folder,
            parameters: ActionParameters {
                grid: Some(GridConfig {
                    columns: 3,
                    rows: 3,
                }),
                buttons: Some(vec![ButtonItem {
                    id: "btn-nested-ping".to_string(),
                    label: "Nested Ping".to_string(),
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
        cfg.profiles[0].pages[0].grid = GridConfig {
            columns: 3,
            rows: 3,
        };
        cfg.profiles[0].pages[0].buttons.push(ButtonItem {
            id: "btn-folder-open".to_string(),
            label: "Tools".to_string(),
            icon: Some("folder".to_string()),
            color: Some("#FF9F0A".to_string()),
            row: 2,
            col: 0,
            action_id: Some("act-folder".to_string()),
            secondary_action_id: None,
        });

        let exported = build_exported_profile_config(&cfg, "default").expect("export profile");
        let raw_json = serde_json::to_string_pretty(&exported).expect("serialize export");

        // Importing the exported profile back remaps colliding IDs safely.
        let (merged, imported_name, imported_id) =
            import_profile_from_json(&cfg, &raw_json).expect("import profile");
        assert_eq!(imported_name, "Default");
        assert_ne!(imported_id, "default");
        assert_eq!(merged.profiles.len(), 2);
        assert_eq!(merged.active_profile_id, imported_id);
        assert!(validate_config(&merged).is_ok());

        // Corrupt JSON or failed validation must be rejected.
        assert!(import_profile_from_json(&cfg, "{not json").is_err());
        assert!(import_profile_from_json(&cfg, r#"{"schema_version":999}"#).is_err());

        let mut bad_export = exported.clone();
        bad_export.profiles[0].pages[0].grid.columns = 99;
        let bad_json = serde_json::to_string(&bad_export).unwrap();
        assert!(import_profile_from_json(&cfg, &bad_json).is_err());
    }

    #[test]
    fn validates_toggle_soundboard_stop_audio_and_text_snippet_actions() {
        let mut cfg = default_config();
        cfg.actions.push(ActionConfig {
            id: "act-toggle".to_string(),
            name: "Mute Cycle".to_string(),
            target: ActionTarget::WindowsHost,
            enabled: true,
            action_type: ActionType::Toggle,
            parameters: ActionParameters {
                states: Some(vec![
                    ToggleStateItem {
                        label: "Live".to_string(),
                        icon: Some("mic".to_string()),
                        color: Some("#30D158".to_string()),
                        actions: vec![SequenceStepAction {
                            action_type: ActionType::HostPing,
                            parameters: ActionParameters::default(),
                        }],
                    },
                    ToggleStateItem {
                        label: "Muted".to_string(),
                        icon: Some("mute".to_string()),
                        color: Some("#FF453A".to_string()),
                        actions: vec![SequenceStepAction {
                            action_type: ActionType::StopAudio,
                            parameters: ActionParameters::default(),
                        }],
                    },
                ]),
                ..Default::default()
            },
        });
        cfg.actions.push(ActionConfig {
            id: "act-sfx".to_string(),
            name: "Airhorn".to_string(),
            target: ActionTarget::WindowsHost,
            enabled: true,
            action_type: ActionType::Soundboard,
            parameters: ActionParameters {
                audio_path: Some(r"C:\Sounds\horn.mp3".to_string()),
                volume: Some(85),
                playback_mode: Some(AudioPlaybackMode::Restart),
                ..Default::default()
            },
        });
        cfg.actions.push(ActionConfig {
            id: "act-snip".to_string(),
            name: "Greeting".to_string(),
            target: ActionTarget::WindowsHost,
            enabled: true,
            action_type: ActionType::TextSnippet,
            parameters: ActionParameters {
                text: Some("Hello world".to_string()),
                press_enter: Some(true),
                ..Default::default()
            },
        });
        assert!(validate_config(&cfg).is_ok());

        let bad_audio = ActionConfig {
            id: "act-bad-sfx".to_string(),
            name: "Bad".to_string(),
            target: ActionTarget::WindowsHost,
            enabled: true,
            action_type: ActionType::Soundboard,
            parameters: ActionParameters {
                audio_path: Some(r"C:\Sounds\..\bad.exe".to_string()),
                ..Default::default()
            },
        };
        assert!(validate_action(&bad_audio).is_err());

        let bad_toggle = ActionConfig {
            id: "act-bad-toggle".to_string(),
            name: "Bad Toggle".to_string(),
            target: ActionTarget::WindowsHost,
            enabled: true,
            action_type: ActionType::Toggle,
            parameters: ActionParameters {
                states: Some(vec![ToggleStateItem {
                    label: "Only One".to_string(),
                    icon: None,
                    color: None,
                    actions: vec![SequenceStepAction {
                        action_type: ActionType::HostPing,
                        parameters: ActionParameters::default(),
                    }],
                }]),
                ..Default::default()
            },
        };
        assert!(validate_action(&bad_toggle).is_err());
    }

    #[test]
    fn validates_obs_actions_and_profile_auto_switch_exe() {
        let mut cfg = default_config();
        cfg.profiles[0].auto_switch_exe = Some("obs64.exe".to_string());
        cfg.actions.extend([
            ActionConfig {
                id: "act-obs-stream".to_string(),
                name: "Go Live".to_string(),
                target: ActionTarget::WindowsHost,
                enabled: true,
                action_type: ActionType::ObsToggleStream,
                parameters: ActionParameters::default(),
            },
            ActionConfig {
                id: "act-obs-record".to_string(),
                name: "Record".to_string(),
                target: ActionTarget::WindowsHost,
                enabled: true,
                action_type: ActionType::ObsToggleRecord,
                parameters: ActionParameters::default(),
            },
            ActionConfig {
                id: "act-obs-scene".to_string(),
                name: "Main Scene".to_string(),
                target: ActionTarget::WindowsHost,
                enabled: true,
                action_type: ActionType::ObsSetScene,
                parameters: ActionParameters {
                    scene_name: Some("Gaming".to_string()),
                    ..Default::default()
                },
            },
            ActionConfig {
                id: "act-obs-mute".to_string(),
                name: "Mic/Aux".to_string(),
                target: ActionTarget::WindowsHost,
                enabled: true,
                action_type: ActionType::ObsToggleMute,
                parameters: ActionParameters {
                    input_name: Some("Mic/Aux".to_string()),
                    ..Default::default()
                },
            },
        ]);
        assert!(validate_config(&cfg).is_ok());

        let mut bad_exe = cfg.clone();
        bad_exe.profiles[0].auto_switch_exe = Some(r"C:\obs64.exe".to_string());
        assert!(validate_config(&bad_exe).is_err());

        let mut bad_scene = cfg.clone();
        bad_scene.actions.push(ActionConfig {
            id: "act-bad-scene".to_string(),
            name: "Bad Scene".to_string(),
            target: ActionTarget::WindowsHost,
            enabled: true,
            action_type: ActionType::ObsSetScene,
            parameters: ActionParameters::default(),
        });
        assert!(validate_config(&bad_scene).is_err());

        let old = default_config();
        let mut next = old.clone();
        next.revision = 2;
        next.profiles[0].auto_switch_exe = Some("Code.exe".to_string());
        let patch = compute_config_patch(&old, &next);
        assert!(patch.operations.iter().any(|op| matches!(
            op,
            PatchOperation::SetProfileAutoSwitch {
                auto_switch_exe: Some(exe),
                ..
            } if exe == "Code.exe"
        )));
    }

    #[test]
    fn serde_roundtrip_covers_toggle_soundboard_text_webhook_script_and_monitor() {
        let mut headers = BTreeMap::new();
        headers.insert("Authorization".to_string(), "Bearer tok".to_string());

        let actions = vec![
            ActionConfig {
                id: "act-rt-toggle".to_string(),
                name: "Toggle Cycle".to_string(),
                target: ActionTarget::WindowsHost,
                enabled: true,
                action_type: ActionType::Toggle,
                parameters: ActionParameters {
                    states: Some(vec![
                        ToggleStateItem {
                            label: "On".to_string(),
                            icon: Some("mic".to_string()),
                            color: Some("#30D158".to_string()),
                            actions: vec![SequenceStepAction {
                                action_type: ActionType::KeyboardShortcut,
                                parameters: ActionParameters {
                                    shortcut: Some("Ctrl+Shift+M".to_string()),
                                    ..Default::default()
                                },
                            }],
                        },
                        ToggleStateItem {
                            label: "Off".to_string(),
                            icon: Some("mute".to_string()),
                            color: Some("#FF453A".to_string()),
                            actions: vec![SequenceStepAction {
                                action_type: ActionType::SystemControl,
                                parameters: ActionParameters {
                                    control: Some(SystemControlKind::MediaPlayPause),
                                    ..Default::default()
                                },
                            }],
                        },
                    ]),
                    ..Default::default()
                },
            },
            ActionConfig {
                id: "act-rt-sound".to_string(),
                name: "Sound Clip".to_string(),
                target: ActionTarget::WindowsHost,
                enabled: true,
                action_type: ActionType::Soundboard,
                parameters: ActionParameters {
                    audio_path: Some(r"C:\Sounds\ding.wav".to_string()),
                    volume: Some(75),
                    playback_mode: Some(AudioPlaybackMode::Overlap),
                    ..Default::default()
                },
            },
            ActionConfig {
                id: "act-rt-snippet".to_string(),
                name: "Text Snippet".to_string(),
                target: ActionTarget::WindowsHost,
                enabled: true,
                action_type: ActionType::TextSnippet,
                parameters: ActionParameters {
                    text: Some("On my way!".to_string()),
                    press_enter: Some(false),
                    ..Default::default()
                },
            },
            ActionConfig {
                id: "act-rt-webhook".to_string(),
                name: "Home Assistant".to_string(),
                target: ActionTarget::WindowsHost,
                enabled: true,
                action_type: ActionType::Webhook,
                parameters: ActionParameters {
                    webhook_url: Some("https://example.com/api/webhook/desk".to_string()),
                    webhook_method: Some(WebhookMethod::Post),
                    webhook_headers: Some(headers),
                    webhook_body: Some(r#"{"scene":"focus"}"#.to_string()),
                    ..Default::default()
                },
            },
            ActionConfig {
                id: "act-rt-script".to_string(),
                name: "Run Script".to_string(),
                target: ActionTarget::WindowsHost,
                enabled: true,
                action_type: ActionType::RunScript,
                parameters: ActionParameters {
                    script_path: Some(r"C:\Scripts\build.ps1".to_string()),
                    script_args: Some("-Configuration Release".to_string()),
                    ..Default::default()
                },
            },
            ActionConfig {
                id: "act-rt-monitor".to_string(),
                name: "CPU Monitor".to_string(),
                target: ActionTarget::ClientLocal,
                enabled: true,
                action_type: ActionType::SystemMonitor,
                parameters: ActionParameters {
                    monitor_metric: Some(MonitorMetricKind::Cpu),
                    ..Default::default()
                },
            },
        ];

        for action in &actions {
            validate_action(action)
                .unwrap_or_else(|e| panic!("action '{}' failed validation: {e}", action.id));
            let json = serde_json::to_string(action).expect("serialize action");
            let decoded: ActionConfig = serde_json::from_str(&json).expect("deserialize action");
            assert_eq!(&decoded, action, "roundtrip mismatch for '{}'", action.id);
            validate_action(&decoded)
                .unwrap_or_else(|e| panic!("decoded '{}' failed validation: {e}", action.id));
        }

        let mut cfg = default_config();
        cfg.actions.extend(actions);
        let cfg_json = serde_json::to_string(&cfg).expect("serialize config");
        let cfg_decoded: DeckConfig = serde_json::from_str(&cfg_json).expect("deserialize config");
        assert_eq!(cfg_decoded, cfg);
        assert!(validate_config(&cfg_decoded).is_ok());
    }
}

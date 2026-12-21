use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

use crate::actions;
use crate::config::write_atomic_json_value;
use crate::protocol::ActiveAppThemePayload;

pub const THEME_CACHE_FILE_NAME: &str = "app-theme-cache.json";

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct CachedThemeEntry {
    app_name: String,
    exe_name: String,
    accent_hex: String,
    secondary_hex: String,
    bg_tint_hex: String,
}

impl CachedThemeEntry {
    fn into_payload(self) -> ActiveAppThemePayload {
        ActiveAppThemePayload {
            app_name: self.app_name,
            exe_name: self.exe_name,
            accent_hex: self.accent_hex,
            secondary_hex: self.secondary_hex,
            bg_tint_hex: self.bg_tint_hex,
        }
    }

    fn from_payload(p: &ActiveAppThemePayload) -> Self {
        Self {
            app_name: p.app_name.clone(),
            exe_name: p.exe_name.clone(),
            accent_hex: p.accent_hex.clone(),
            secondary_hex: p.secondary_hex.clone(),
            bg_tint_hex: p.bg_tint_hex.clone(),
        }
    }
}

pub struct AppThemeCache {
    cache_path: PathBuf,
    entries: RwLock<HashMap<String, CachedThemeEntry>>,
}

impl AppThemeCache {
    pub fn load_or_init(cache_path: PathBuf) -> Self {
        let entries = std::fs::read_to_string(&cache_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<HashMap<String, CachedThemeEntry>>(&raw).ok())
            .unwrap_or_default();
        Self {
            cache_path,
            entries: RwLock::new(entries),
        }
    }

    pub fn resolve_theme(&self, exe_name: &str, exe_path: Option<&str>) -> ActiveAppThemePayload {
        let cache_key = exe_path
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(exe_name)
            .to_ascii_lowercase();

        if let Ok(guard) = self.entries.read() {
            if let Some(hit) = guard.get(&cache_key) {
                let mut payload = hit.clone().into_payload();
                payload.app_name = friendly_app_name(&payload.exe_name);
                return payload;
            }
        }

        let app_name = friendly_app_name(exe_name);
        let accent = curated_brand_accent(exe_name)
            .map(|(a, s)| (a.to_string(), s.to_string()))
            .or_else(|| {
                let p = exe_path?;
                let path = Path::new(p);
                if !path.is_file() {
                    return None;
                }
                let (_w, _h, rgba) = actions::extract_app_icon_rgba(path).ok()?;
                let dominant = sample_vibrant_accent_hex(&rgba)?;
                let secondary = derive_secondary_hex(&dominant);
                Some((dominant, secondary))
            })
            .unwrap_or_else(|| ("#0A84FF".to_string(), "#5E5CE6".to_string()));

        let bg_tint_hex = derive_bg_tint_hex(&accent.0);
        let payload = ActiveAppThemePayload {
            app_name,
            exe_name: exe_name.to_string(),
            accent_hex: accent.0,
            secondary_hex: accent.1,
            bg_tint_hex,
        };

        if let Ok(mut guard) = self.entries.write() {
            // Bound cache size to keep memory minimal.
            if guard.len() >= 256 {
                guard.clear();
            }
            guard.insert(cache_key, CachedThemeEntry::from_payload(&payload));
            let snapshot = guard.clone();
            let path = self.cache_path.clone();
            drop(guard);
            let _ = write_atomic_json_value(&path, &snapshot);
        }

        payload
    }
}

fn normalize_app_key(raw: &str) -> String {
    let trimmed = raw.trim();
    let base = trimmed
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(trimmed)
        .trim();
    let lower = base.to_ascii_lowercase();
    lower.strip_suffix(".exe").unwrap_or(&lower).to_string()
}

fn title_case_identifier(stem: &str) -> String {
    let mut cleaned = stem.trim().to_ascii_lowercase();
    loop {
        let stripped = cleaned
            .strip_suffix(".exe")
            .or_else(|| cleaned.strip_suffix(".root"))
            .or_else(|| cleaned.strip_suffix(".desktop"))
            .or_else(|| cleaned.strip_suffix(".uwp"))
            .or_else(|| cleaned.strip_suffix(".app"))
            .or_else(|| cleaned.strip_suffix(".bin"))
            .or_else(|| cleaned.strip_suffix("-win64-shipping"))
            .or_else(|| cleaned.strip_suffix("_win64_shipping"));
        match stripped {
            Some(next) if !next.is_empty() => cleaned = next.to_string(),
            _ => break,
        }
    }

    let words: Vec<String> = cleaned
        .split(['.', '_', '-', ' '])
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                None => String::new(),
            }
        })
        .collect();

    if words.is_empty() {
        stem.trim().to_string()
    } else {
        words.join(" ")
    }
}

pub fn friendly_app_name(exe_name: &str) -> String {
    let key = normalize_app_key(exe_name);
    let known = match key.as_str() {
        "discord" | "discordptb" | "discordcanary" => Some("Discord"),
        "whatsapp" | "whatsapp.root" | "whatsapp.desktop" => Some("WhatsApp"),
        "applicationframehost" => Some("Windows App"),
        "spotify" => Some("Spotify"),
        "chrome" => Some("Google Chrome"),
        "msedge" => Some("Microsoft Edge"),
        "firefox" => Some("Firefox"),
        "brave" => Some("Brave"),
        "opera" | "opera_gx" => Some("Opera"),
        "vivaldi" => Some("Vivaldi"),
        "arc" => Some("Arc"),
        "code" | "code - insiders" => Some("VS Code"),
        "antigravity" => Some("Antigravity"),
        "cursor" => Some("Cursor"),
        "windsurf" => Some("Windsurf"),
        "idea64" => Some("IntelliJ IDEA"),
        "pycharm64" => Some("PyCharm"),
        "webstorm64" => Some("WebStorm"),
        "clion64" => Some("CLion"),
        "goland64" => Some("GoLand"),
        "rider64" => Some("Rider"),
        "rubymine64" => Some("RubyMine"),
        "phpstorm64" => Some("PhpStorm"),
        "datagrip64" => Some("DataGrip"),
        "obs64" | "obs32" => Some("OBS Studio"),
        "streamlabs obs" => Some("Streamlabs"),
        "youtube music" | "youtube-music" | "ytmdesktop" | "pear-desktop" => {
            Some("YouTube Music")
        }
        "adobe premiere pro" => Some("Premiere Pro"),
        "afterfx" => Some("After Effects"),
        "photoshop" => Some("Photoshop"),
        "illustrator" => Some("Illustrator"),
        "steam" | "steamwebhelper" => Some("Steam"),
        "valorant" | "valorant-win64-shipping" => Some("VALORANT"),
        "cs2" | "csgo" => Some("Counter-Strike 2"),
        "fortniteclient-win64-shipping" => Some("Fortnite"),
        "minecraft" | "javaw" => Some("Minecraft"),
        "slack" => Some("Slack"),
        "teams" | "ms-teams" | "ms-teamsupdate" => Some("Microsoft Teams"),
        "notion" => Some("Notion"),
        "telegram" | "telegram.desktop" => Some("Telegram"),
        "blender" => Some("Blender"),
        "figma" => Some("Figma"),
        "davinci resolve" | "resolve" => Some("DaVinci Resolve"),
        "windowsterminal" => Some("Windows Terminal"),
        "powershell" | "pwsh" => Some("PowerShell"),
        "explorer" => Some("Explorer"),
        "taskmgr" => Some("Task Manager"),
        "notepad" => Some("Notepad"),
        "notepad++" => Some("Notepad++"),
        "calc" | "calculatorapp" => Some("Calculator"),
        "windowscamera" => Some("Camera"),
        "microsoft.photos" | "photosapp" => Some("Photos"),
        "microsoft.media.player" | "wmplayer" => Some("Media Player"),
        "vlc" => Some("VLC"),
        "zoom" => Some("Zoom"),
        "pocketdeck" | "pocketdeck-desktop" | "pocketdeck-client" => Some("PocketDeck"),
        _ => None,
    };
    if let Some(name) = known {
        return name.to_string();
    }

    title_case_identifier(&key)
}

/// Curated dominant accent & secondary colors for popular desktop apps.
pub fn curated_brand_accent(exe_name: &str) -> Option<(&'static str, &'static str)> {
    let key = normalize_app_key(exe_name);
    match key.as_str() {
        "discord" | "discordptb" | "discordcanary" => Some(("#5865F2", "#7983F5")),
        "whatsapp" | "whatsapp.root" | "whatsapp.desktop" => Some(("#25D366", "#128C7E")),
        "spotify" => Some(("#1DB954", "#1ED760")),
        "chrome" => Some(("#4285F4", "#34A853")),
        "msedge" => Some(("#0078D4", "#00B4D8")),
        "firefox" => Some(("#FF7139", "#9059FF")),
        "brave" => Some(("#FB542B", "#FF7F50")),
        "opera" | "opera_gx" => Some(("#FA1E4E", "#FF4B6E")),
        "vivaldi" => Some(("#EF3939", "#FF6B6B")),
        "arc" => Some(("#5A7BFF", "#8AA2FF")),
        "code" | "code - insiders" => Some(("#007ACC", "#3FA9F5")),
        "cursor" => Some(("#6E56CF", "#9E8CFC")),
        "windsurf" => Some(("#09B6A2", "#2BD4C0")),
        "obs64" | "obs32" => Some(("#4A9EFF", "#302E31")),
        "adobe premiere pro" => Some(("#9999FF", "#EA77FF")),
        "afterfx" => Some(("#9999FF", "#CF96FD")),
        "photoshop" => Some(("#31A8FF", "#001E36")),
        "illustrator" => Some(("#FF9A00", "#FFBC42")),
        "steam" | "steamwebhelper" => Some(("#66C0F4", "#1B2838")),
        "valorant" | "valorant-win64-shipping" => Some(("#FF4655", "#FD4556")),
        "cs2" | "csgo" => Some(("#DE9B35", "#F2C14E")),
        "fortniteclient-win64-shipping" => Some(("#9D4DFF", "#00D2FF")),
        "rocketleague" => Some(("#0099FF", "#FF8800")),
        "leagueclient" | "league of legends" => Some(("#C8AA6E", "#0AC8B9")),
        "minecraft" | "javaw" => Some(("#62B47A", "#8B6F4E")),
        "epicgameslauncher" => Some(("#4E9EFF", "#2A2A2E")),
        "slack" => Some(("#E01E5A", "#36C5F0")),
        "teams" | "ms-teams" => Some(("#6264A7", "#8B8CC7")),
        "notion" => Some(("#E2E2E8", "#787774")),
        "telegram" | "telegram.desktop" => Some(("#26A5E4", "#54C1F0")),
        "blender" => Some(("#F5792A", "#265787")),
        "figma" => Some(("#A259FF", "#1ABCFE")),
        "davinci resolve" | "resolve" => Some(("#FF5E5B", "#4ECDC4")),
        "windowsterminal" => Some(("#4EC9B0", "#0A84FF")),
        "powershell" | "pwsh" => Some(("#2B7DE9", "#54A0FF")),
        "explorer" => Some(("#F5C542", "#0A84FF")),
        "notepad++" => Some(("#90E59A", "#4CAF50")),
        "vlc" => Some(("#FF8800", "#FFB020")),
        "zoom" => Some(("#2D8CFF", "#0B5CFF")),
        _ => None,
    }
}

/// Samples vibrant pixels from an RGBA icon buffer and picks the dominant saturated hue cluster.
pub fn sample_vibrant_accent_hex(rgba: &[u8]) -> Option<String> {
    const BUCKETS: usize = 24;
    let mut bucket_weight = [0.0_f64; BUCKETS];
    let mut bucket_r = [0.0_f64; BUCKETS];
    let mut bucket_g = [0.0_f64; BUCKETS];
    let mut bucket_b = [0.0_f64; BUCKETS];

    let mut fallback_weight = 0.0_f64;
    let mut fallback_r = 0.0_f64;
    let mut fallback_g = 0.0_f64;
    let mut fallback_b = 0.0_f64;

    for px in rgba.as_chunks::<4>().0 {
        let a = px[3];
        if a < 128 {
            continue;
        }
        let r = px[0] as f64 / 255.0;
        let g = px[1] as f64 / 255.0;
        let b = px[2] as f64 / 255.0;

        let max = r.max(g).max(b);
        let min = r.min(g).min(b);
        let delta = max - min;
        let lum = (max + min) * 0.5;

        // Ignore near-black and near-white pixels for fallback too.
        if lum > 0.12 && lum < 0.90 {
            fallback_weight += 1.0;
            fallback_r += r;
            fallback_g += g;
            fallback_b += b;
        }

        if delta < 0.14 || lum < 0.16 || lum > 0.86 {
            continue;
        }
        let sat = if lum <= 0.5 {
            delta / (max + min)
        } else {
            delta / (2.0 - max - min)
        };
        if sat < 0.22 {
            continue;
        }

        let mut hue = if (max - r).abs() < f64::EPSILON {
            ((g - b) / delta).rem_euclid(6.0)
        } else if (max - g).abs() < f64::EPSILON {
            ((b - r) / delta) + 2.0
        } else {
            ((r - g) / delta) + 4.0
        };
        hue *= 60.0;
        let idx = ((hue / 360.0) * BUCKETS as f64).floor() as usize % BUCKETS;
        // Favor saturated, mid-luminance pixels.
        let weight = (sat * sat) * (1.0 - (lum - 0.52).abs() * 1.4).max(0.25);
        bucket_weight[idx] += weight;
        bucket_r[idx] += r * weight;
        bucket_g[idx] += g * weight;
        bucket_b[idx] += b * weight;
    }

    let best = bucket_weight
        .iter()
        .enumerate()
        .max_by(|a, b| a.1.partial_cmp(b.1).unwrap_or(std::cmp::Ordering::Equal))?;

    let (r, g, b) = if *best.1 > 0.01 {
        let i = best.0;
        (
            bucket_r[i] / bucket_weight[i],
            bucket_g[i] / bucket_weight[i],
            bucket_b[i] / bucket_weight[i],
        )
    } else if fallback_weight > 0.5 {
        (
            fallback_r / fallback_weight,
            fallback_g / fallback_weight,
            fallback_b / fallback_weight,
        )
    } else {
        return None;
    };

    // Slightly brighten dark extracted accents so they look crisp on dark OLED decks.
    let (h, s, l) = rgb_to_hsl(r, g, b);
    let adjusted_l = l.clamp(0.46, 0.64);
    let adjusted_s = s.clamp(0.35, 0.92);
    let (nr, ng, nb) = hsl_to_rgb(h, adjusted_s, adjusted_l);
    Some(format_hex(nr, ng, nb))
}

pub fn derive_secondary_hex(accent_hex: &str) -> String {
    let Some((r, g, b)) = parse_hex(accent_hex) else {
        return "#5E5CE6".to_string();
    };
    let (h, s, l) = rgb_to_hsl(r, g, b);
    let (nr, ng, nb) = hsl_to_rgb((h + 28.0) % 360.0, (s * 0.85).clamp(0.2, 0.9), (l + 0.08).clamp(0.35, 0.72));
    format_hex(nr, ng, nb)
}

pub fn derive_bg_tint_hex(accent_hex: &str) -> String {
    let Some((r, g, b)) = parse_hex(accent_hex) else {
        return "#0B0D14".to_string();
    };
    // Subtle dark ambient tint blended over OLED charcoal (#050506).
    let base_r = 5.0 / 255.0;
    let base_g = 5.0 / 255.0;
    let base_b = 6.0 / 255.0;
    let mix = 0.14;
    let nr = base_r * (1.0 - mix) + r * mix;
    let ng = base_g * (1.0 - mix) + g * mix;
    let nb = base_b * (1.0 - mix) + b * mix;
    format_hex(nr, ng, nb)
}

fn parse_hex(hex: &str) -> Option<(f64, f64, f64)> {
    let clean = hex.trim().strip_prefix('#')?;
    if clean.len() != 6 {
        return None;
    }
    let r = u8::from_str_radix(&clean[0..2], 16).ok()? as f64 / 255.0;
    let g = u8::from_str_radix(&clean[2..4], 16).ok()? as f64 / 255.0;
    let b = u8::from_str_radix(&clean[4..6], 16).ok()? as f64 / 255.0;
    Some((r, g, b))
}

fn format_hex(r: f64, g: f64, b: f64) -> String {
    let ru = (r.clamp(0.0, 1.0) * 255.0).round() as u8;
    let gu = (g.clamp(0.0, 1.0) * 255.0).round() as u8;
    let bu = (b.clamp(0.0, 1.0) * 255.0).round() as u8;
    format!("#{ru:02X}{gu:02X}{bu:02X}")
}

fn rgb_to_hsl(r: f64, g: f64, b: f64) -> (f64, f64, f64) {
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let l = (max + min) * 0.5;
    let delta = max - min;
    if delta < 1e-6 {
        return (0.0, 0.0, l);
    }
    let s = if l <= 0.5 {
        delta / (max + min)
    } else {
        delta / (2.0 - max - min)
    };
    let h = if (max - r).abs() < 1e-6 {
        ((g - b) / delta).rem_euclid(6.0)
    } else if (max - g).abs() < 1e-6 {
        ((b - r) / delta) + 2.0
    } else {
        ((r - g) / delta) + 4.0
    } * 60.0;
    (h, s, l)
}

fn hsl_to_rgb(h: f64, s: f64, l: f64) -> (f64, f64, f64) {
    let c = (1.0 - (2.0 * l - 1.0).abs()) * s;
    let hp = (h.rem_euclid(360.0)) / 60.0;
    let x = c * (1.0 - (hp.rem_euclid(2.0) - 1.0).abs());
    let (r1, g1, b1) = match hp as u32 {
        0 => (c, x, 0.0),
        1 => (x, c, 0.0),
        2 => (0.0, c, x),
        3 => (0.0, x, c),
        4 => (x, 0.0, c),
        _ => (c, 0.0, x),
    };
    let m = l - c * 0.5;
    (r1 + m, g1 + m, b1 + m)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn curated_apps_resolve_expected_brand_colors() {
        assert_eq!(curated_brand_accent("Discord.exe"), Some(("#5865F2", "#7983F5")));
        assert_eq!(curated_brand_accent("spotify.exe"), Some(("#1DB954", "#1ED760")));
        assert_eq!(curated_brand_accent("Code.exe"), Some(("#007ACC", "#3FA9F5")));
        assert_eq!(curated_brand_accent("chrome.exe"), Some(("#4285F4", "#34A853")));
        assert_eq!(curated_brand_accent("obs64.exe"), Some(("#4A9EFF", "#302E31")));
        assert_eq!(curated_brand_accent("steam.exe"), Some(("#66C0F4", "#1B2838")));
    }

    #[test]
    fn icon_sampler_picks_vibrant_dominant_hue() {
        let mut rgba = Vec::new();
        // Mostly transparent + some neutral dark gray + vibrant green pixels.
        for _ in 0..10 {
            rgba.extend_from_slice(&[0, 0, 0, 0]);
        }
        for _ in 0..6 {
            rgba.extend_from_slice(&[30, 30, 30, 255]);
        }
        for _ in 0..12 {
            rgba.extend_from_slice(&[29, 185, 84, 255]);
        }
        let hex = sample_vibrant_accent_hex(&rgba).expect("dominant green");
        let (r, g, b) = parse_hex(&hex).expect("valid hex");
        assert!(g > r && g > b, "expected green-dominant hex, got {hex}");
    }

    #[test]
    fn bg_tint_stays_dark_for_oled_deck() {
        let tint = derive_bg_tint_hex("#5865F2");
        let (r, g, b) = parse_hex(&tint).expect("valid hex");
        assert!(r < 0.25 && g < 0.25 && b < 0.3, "expected dark tint, got {tint}");
    }

    #[test]
    fn friendly_app_name_cleans_uwp_and_raw_process_names() {
        assert_eq!(friendly_app_name("WhatsApp.Root"), "WhatsApp");
        assert_eq!(friendly_app_name("whatsapp.root.exe"), "WhatsApp");
        assert_eq!(friendly_app_name("WhatsApp.exe"), "WhatsApp");
        assert_eq!(friendly_app_name("ApplicationFrameHost.exe"), "Windows App");
        assert_eq!(friendly_app_name("discord.exe"), "Discord");
        assert_eq!(friendly_app_name("my_cool-tool.root.exe"), "My Cool Tool");
        assert_eq!(curated_brand_accent("WhatsApp.Root.exe"), Some(("#25D366", "#128C7E")));
    }
}

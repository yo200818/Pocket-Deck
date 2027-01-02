#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running PocketDeck client application");
}

#[cfg(test)]
mod tests {
    #[test]
    fn tauri_conf_version_csp_and_android_version_code_are_hardened() {
        let raw = include_str!("../tauri.conf.json");
        let expected_version = format!("\"version\": \"{}\"", env!("CARGO_PKG_VERSION"));
        assert!(
            raw.contains(&expected_version),
            "tauri.conf.json version must match Cargo.toml"
        );
        assert!(raw.contains("\"versionCode\": 1004000"));
        assert!(raw.contains("\"minSdkVersion\": 24"));
        assert!(!raw.contains("script-src 'unsafe-inline'"));
        assert!(!raw.contains("script-src 'unsafe-eval'"));
        assert!(raw.contains("object-src 'none'"));
        assert!(raw.contains("base-uri 'self'"));
        assert!(raw.contains("form-action 'self'"));
    }

    #[test]
    fn client_capability_follows_least_privilege() {
        let raw = include_str!("../capabilities/default.json");
        assert!(raw.contains("\"core:default\""));
        assert!(!raw.contains("\"updater:"));
        assert!(!raw.contains("\"process:"));
        assert!(!raw.contains("\"shell:"));
        assert!(!raw.contains("\"fs:"));
        assert!(!raw.contains("\"http:"));
    }

    #[test]
    fn ios_info_plist_declares_local_network_and_bonjour() {
        let plist = include_str!("../Info.ios.plist");
        assert!(plist.contains("NSLocalNetworkUsageDescription"));
        assert!(plist.contains("_pocketdeck._tcp"));
    }
}

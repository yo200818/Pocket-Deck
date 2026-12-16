use std::time::Duration;

use mdns_sd::{ServiceDaemon, ServiceInfo};

pub const MDNS_SERVICE_TYPE: &str = "_pocketdeck._tcp.local.";

/// Sanitizes an OS hostname into a valid DNS label (lowercase ASCII `[a-z0-9-]`, 1..=48 chars).
pub fn sanitize_dns_label(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(48));
    let mut last_dash = false;

    for ch in raw.chars() {
        if out.len() >= 48 {
            break;
        }
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if (ch == '-' || ch == '_' || ch == ' ') && !out.is_empty() && !last_dash {
            out.push('-');
            last_dash = true;
        }
    }

    while out.ends_with('-') {
        out.pop();
    }

    if out.is_empty() {
        "pocketdeck-host".to_string()
    } else {
        out
    }
}

fn resolve_host_label() -> String {
    let raw = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "pocketdeck-host".to_string());
    sanitize_dns_label(&raw)
}

pub fn build_service_info(port: u16) -> Result<ServiceInfo, String> {
    let host_label = resolve_host_label();
    let instance_name = format!("PocketDeck ({host_label})");
    let host_name = format!("{host_label}.local.");
    let properties = [("protocol_version", "2"), ("path", "/deck"), ("ws", "/ws")];

    ServiceInfo::new(
        MDNS_SERVICE_TYPE,
        &instance_name,
        &host_name,
        (),
        port,
        &properties[..],
    )
    .map(ServiceInfo::enable_addr_auto)
    .map_err(|err| format!("Failed to construct mDNS ServiceInfo: {err}"))
}

pub struct MdnsAdvertiser {
    daemon: ServiceDaemon,
    fullname: String,
}

impl MdnsAdvertiser {
    pub fn start(port: u16) -> Result<Self, String> {
        let daemon = ServiceDaemon::new()
            .map_err(|err| format!("Failed to start mDNS daemon: {err}"))?;
        let service_info = build_service_info(port)?;
        let fullname = service_info.get_fullname().to_string();

        if let Err(err) = daemon.register(service_info) {
            let _ = daemon.shutdown();
            return Err(format!("Failed to register mDNS service '{fullname}': {err}"));
        }

        Ok(Self { daemon, fullname })
    }

    pub fn shutdown(self) {
        if let Ok(rx) = self.daemon.unregister(&self.fullname) {
            let _ = rx.recv_timeout(Duration::from_millis(250));
        }
        if let Ok(rx) = self.daemon.shutdown() {
            let _ = rx.recv_timeout(Duration::from_millis(500));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_dns_label_normalizes_windows_names() {
        assert_eq!(sanitize_dns_label("DESKTOP-ABC_123"), "desktop-abc-123");
        assert_eq!(sanitize_dns_label("My Studio PC!"), "my-studio-pc");
        assert_eq!(sanitize_dns_label("---"), "pocketdeck-host");
        assert_eq!(sanitize_dns_label(""), "pocketdeck-host");
    }

    #[test]
    fn build_service_info_sets_pocketdeck_type_port_and_txt_records() {
        let info = build_service_info(9420).expect("build service info");
        assert_eq!(info.get_type(), MDNS_SERVICE_TYPE);
        assert_eq!(info.get_port(), 9420);
        assert!(info.get_hostname().ends_with(".local."));
        assert!(info.is_addr_auto());
        assert_eq!(
            info.get_property_val_str("protocol_version"),
            Some("2")
        );
        assert_eq!(info.get_property_val_str("path"), Some("/deck"));
        assert_eq!(info.get_property_val_str("ws"), Some("/ws"));
    }
}

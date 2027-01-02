use std::net::{Ipv4Addr, SocketAddr, UdpSocket as StdUdpSocket};
use std::path::PathBuf;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::net::UdpSocket;
use tokio::sync::watch;
use tokio::time::MissedTickBehavior;
use uuid::Uuid;

use crate::config::write_atomic_json_value;

pub const HOST_IDENTITY_FILE_NAME: &str = "host-identity.json";
pub const DISCOVERY_PORT: u16 = 9421;
pub const DISCOVERY_PROBE: &[u8] = b"POCKETDECK_DISCOVER";
pub const DISCOVERY_BROADCAST_INTERVAL: Duration = Duration::from_millis(2500);
pub const DISCOVERY_SERVICE_NAME: &str = "pocketdeck";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostIdentity {
    pub pc_id: String,
    pub pc_name: String,
}

impl HostIdentity {
    pub fn generate() -> Self {
        Self {
            pc_id: Uuid::new_v4().to_string(),
            pc_name: resolve_os_hostname(),
        }
    }

    pub fn load_or_init(path: PathBuf) -> Self {
        if let Ok(raw) = std::fs::read_to_string(&path) {
            if let Ok(mut parsed) = serde_json::from_str::<HostIdentity>(&raw) {
                let id_valid = !parsed.pc_id.trim().is_empty()
                    && Uuid::parse_str(parsed.pc_id.trim()).is_ok();
                if id_valid {
                    parsed.pc_id = parsed.pc_id.trim().to_string();
                    let name_trimmed = parsed.pc_name.trim().to_string();
                    if name_trimmed.is_empty() {
                        parsed.pc_name = resolve_os_hostname();
                        let _ = write_atomic_json_value(&path, &parsed);
                    } else {
                        parsed.pc_name = name_trimmed;
                    }
                    return parsed;
                }
            }
        }

        let created = Self::generate();
        if let Err(err) = write_atomic_json_value(&path, &created) {
            eprintln!(
                "PocketDeck failed to persist host identity at {}: {err}",
                path.display()
            );
        }
        created
    }
}

pub fn resolve_os_hostname() -> String {
    let raw = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_default();
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        "PocketDeck PC".to_string()
    } else {
        trimmed.chars().take(64).collect()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveryBeacon {
    pub service: String,
    pub pc_id: String,
    pub pc_name: String,
    pub port: u16,
    pub version: String,
    #[serde(default)]
    pub tls: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_key_sha256: Option<String>,
}

impl DiscoveryBeacon {
    #[cfg(test)]
    pub fn for_host(identity: &HostIdentity, ws_port: u16) -> Self {
        Self::for_host_with_tls(identity, ws_port, None)
    }

    pub fn for_host_with_tls(
        identity: &HostIdentity,
        ws_port: u16,
        public_key_sha256: Option<String>,
    ) -> Self {
        Self {
            service: DISCOVERY_SERVICE_NAME.to_string(),
            pc_id: identity.pc_id.clone(),
            pc_name: identity.pc_name.clone(),
            port: ws_port,
            version: env!("CARGO_PKG_VERSION").to_string(),
            tls: public_key_sha256.is_some(),
            public_key_sha256,
        }
    }

    pub fn to_json_bytes(&self) -> Vec<u8> {
        serde_json::to_vec(self).expect("DiscoveryBeacon serialization cannot fail")
    }
}

pub fn bind_discovery_socket(bind_addr: &str) -> Result<UdpSocket, String> {
    let std_socket = StdUdpSocket::bind(bind_addr)
        .map_err(|err| format!("Failed to bind UDP discovery socket on {bind_addr}: {err}"))?;
    std_socket
        .set_broadcast(true)
        .map_err(|err| format!("Failed to enable SO_BROADCAST on discovery socket: {err}"))?;
    std_socket
        .set_nonblocking(true)
        .map_err(|err| format!("Failed to set discovery socket nonblocking: {err}"))?;
    UdpSocket::from_std(std_socket)
        .map_err(|err| format!("Failed to register UDP discovery socket with Tokio: {err}"))
}

pub fn compute_broadcast_targets(lan_ip: &str, discovery_port: u16) -> Vec<SocketAddr> {
    let mut targets = Vec::with_capacity(2);
    if let Ok(ip) = lan_ip.trim().parse::<Ipv4Addr>() {
        if !ip.is_loopback() && !ip.is_unspecified() {
            let octets = ip.octets();
            let subnet_bcast = Ipv4Addr::new(octets[0], octets[1], octets[2], 255);
            targets.push(SocketAddr::from((subnet_bcast, discovery_port)));
        }
    }
    let global = SocketAddr::from((Ipv4Addr::BROADCAST, discovery_port));
    if !targets.contains(&global) {
        targets.push(global);
    }
    targets
}

pub async fn run_discovery_loop(
    identity: HostIdentity,
    ws_port: u16,
    lan_ip: String,
    public_key_sha256: Option<String>,
    shutdown_rx: watch::Receiver<bool>,
) {
    let bind_addr = format!("0.0.0.0:{DISCOVERY_PORT}");
    let socket = match bind_discovery_socket(&bind_addr) {
        Ok(s) => s,
        Err(err) => {
            eprintln!("PocketDeck UDP discovery unavailable: {err}");
            return;
        }
    };

    run_discovery_on_socket(socket, identity, ws_port, lan_ip, public_key_sha256, shutdown_rx).await;
}

pub async fn run_discovery_on_socket(
    socket: UdpSocket,
    identity: HostIdentity,
    ws_port: u16,
    lan_ip: String,
    public_key_sha256: Option<String>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let payload = DiscoveryBeacon::for_host_with_tls(&identity, ws_port, public_key_sha256).to_json_bytes();
    let targets = compute_broadcast_targets(&lan_ip, DISCOVERY_PORT);
    let mut interval = tokio::time::interval(DISCOVERY_BROADCAST_INTERVAL);
    interval.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut buf = [0u8; 512];

    enum DiscoveryEvent {
        Shutdown,
        Packet(std::io::Result<(usize, SocketAddr)>),
        BroadcastTick,
    }

    loop {
        if *shutdown_rx.borrow() {
            break;
        }

        let event = tokio::select! {
            _ = shutdown_rx.wait_for(|shutting_down| *shutting_down) => DiscoveryEvent::Shutdown,
            recv = socket.recv_from(&mut buf) => DiscoveryEvent::Packet(recv),
            _ = interval.tick() => DiscoveryEvent::BroadcastTick,
        };

        match event {
            DiscoveryEvent::Shutdown => break,
            DiscoveryEvent::Packet(Ok((len, src))) => {
                if buf[..len].trim_ascii() == DISCOVERY_PROBE {
                    let _ = socket.send_to(&payload, src).await;
                }
            }
            DiscoveryEvent::Packet(Err(_)) => {}
            DiscoveryEvent::BroadcastTick => {
                for target in &targets {
                    let _ = socket.send_to(&payload, target).await;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_identity_persists_stable_uuid_and_name() {
        let dir = std::env::temp_dir().join("pocketdeck-tests");
        let path = dir.join(format!("identity-{}.json", Uuid::new_v4()));

        let first = HostIdentity::load_or_init(path.clone());
        assert!(Uuid::parse_str(&first.pc_id).is_ok());
        assert!(!first.pc_name.trim().is_empty());

        let second = HostIdentity::load_or_init(path.clone());
        assert_eq!(second, first);

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn beacon_json_matches_expected_schema() {
        let id = HostIdentity {
            pc_id: "11111111-2222-4333-8444-555555555555".to_string(),
            pc_name: "STUDIO-PC".to_string(),
        };
        let beacon = DiscoveryBeacon::for_host(&id, 9420);
        let value: serde_json::Value =
            serde_json::from_slice(&beacon.to_json_bytes()).expect("parse beacon JSON");
        assert_eq!(value["service"], "pocketdeck");
        assert_eq!(value["pcId"], "11111111-2222-4333-8444-555555555555");
        assert_eq!(value["pcName"], "STUDIO-PC");
        assert_eq!(value["port"], 9420);
        assert_eq!(value["version"], env!("CARGO_PKG_VERSION"));
    }

    #[test]
    fn broadcast_targets_include_subnet_and_limited_broadcast() {
        let targets = compute_broadcast_targets("192.168.1.42", 9421);
        assert_eq!(targets.len(), 2);
        assert_eq!(targets[0], "192.168.1.255:9421".parse().unwrap());
        assert_eq!(targets[1], "255.255.255.255:9421".parse().unwrap());

        let offline = compute_broadcast_targets("127.0.0.1", 9421);
        assert_eq!(offline, vec!["255.255.255.255:9421".parse().unwrap()]);
    }

    #[tokio::test]
    async fn udp_discovery_responds_immediately_to_probe() {
        let server_sock = bind_discovery_socket("127.0.0.1:0").expect("bind server");
        let server_addr = server_sock.local_addr().expect("server addr");

        let client_sock = bind_discovery_socket("127.0.0.1:0").expect("bind client");
        let (tx, rx) = watch::channel(false);
        let identity = HostIdentity {
            pc_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee".to_string(),
            pc_name: "TEST-RIG".to_string(),
        };

        let task = tokio::spawn(run_discovery_on_socket(
            server_sock,
            identity.clone(),
            9420,
            "127.0.0.1".to_string(),
            Some("a".repeat(64)),
            rx,
        ));

        client_sock
            .send_to(DISCOVERY_PROBE, server_addr)
            .await
            .expect("send probe");

        let mut buf = [0u8; 512];
        let (len, from) = tokio::time::timeout(
            Duration::from_secs(2),
            client_sock.recv_from(&mut buf),
        )
        .await
        .expect("probe reply timeout")
        .expect("recv reply");

        assert_eq!(from, server_addr);
        let parsed: DiscoveryBeacon =
            serde_json::from_slice(&buf[..len]).expect("parse beacon reply");
        assert_eq!(parsed.service, "pocketdeck");
        assert_eq!(parsed.pc_id, identity.pc_id);
        assert_eq!(parsed.pc_name, "TEST-RIG");
        assert_eq!(parsed.port, 9420);

        let _ = tx.send(true);
        tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .expect("discovery task shutdown timeout")
            .expect("task join");
    }
}

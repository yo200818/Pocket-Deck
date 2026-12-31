use std::fmt::Write as _;
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use qrcode::{Color, QrCode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, RwLock};
use uuid::Uuid;

use crate::config::write_atomic_json_value;

pub const PAIRED_DEVICES_FILE_NAME: &str = "paired-devices.json";
const PAIRED_DEVICES_SCHEMA_VERSION: u32 = 1;
const MAX_FAILED_PIN_ATTEMPTS: u32 = 5;
const PIN_COOLDOWN: Duration = Duration::from_secs(30);
const LAST_SEEN_PERSIST_INTERVAL_MS: u64 = 60_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PairedDeviceRecord {
    pub device_id: String,
    pub device_name: String,
    pub token_hash: String,
    pub paired_at_epoch_ms: u64,
    pub last_seen_epoch_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PairedDeviceInfo {
    pub device_id: String,
    pub device_name: String,
    pub paired_at_epoch_ms: u64,
    pub last_seen_epoch_ms: u64,
}

impl From<&PairedDeviceRecord> for PairedDeviceInfo {
    fn from(record: &PairedDeviceRecord) -> Self {
        Self {
            device_id: record.device_id.clone(),
            device_name: record.device_name.clone(),
            paired_at_epoch_ms: record.paired_at_epoch_ms,
            last_seen_epoch_ms: record.last_seen_epoch_ms,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PairedDevicesFile {
    schema_version: u32,
    devices: Vec<PairedDeviceRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PinVerifyOutcome {
    Matched,
    Invalid,
    RateLimited { retry_after_secs: u64 },
}

/// Manages the ephemeral 6-digit pairing PIN with brute-force cooldown.
pub struct PairingPinManager {
    pin: String,
    failed_attempts: u32,
    locked_until: Option<Instant>,
}

impl PairingPinManager {
    pub fn new() -> Result<Self, String> {
        Ok(Self {
            pin: generate_pairing_pin()?,
            failed_attempts: 0,
            locked_until: None,
        })
    }

    pub fn current_pin(&self) -> &str {
        &self.pin
    }

    pub fn regenerate(&mut self) -> Result<String, String> {
        self.pin = generate_pairing_pin()?;
        self.failed_attempts = 0;
        self.locked_until = None;
        Ok(self.pin.clone())
    }

    pub fn verify_pin(&mut self, candidate: &str) -> PinVerifyOutcome {
        let now = Instant::now();
        if let Some(until) = self.locked_until {
            if now < until {
                let remaining = until.saturating_duration_since(now).as_secs().max(1);
                return PinVerifyOutcome::RateLimited {
                    retry_after_secs: remaining,
                };
            }
            self.locked_until = None;
            self.failed_attempts = 0;
        }

        let trimmed = candidate.trim();
        let valid_format = trimmed.len() == 6 && trimmed.bytes().all(|b| b.is_ascii_digit());
        if valid_format && constant_time_eq(self.pin.as_bytes(), trimmed.as_bytes()) {
            self.failed_attempts = 0;
            self.locked_until = None;
            return PinVerifyOutcome::Matched;
        }

        self.failed_attempts = self.failed_attempts.saturating_add(1);
        if self.failed_attempts >= MAX_FAILED_PIN_ATTEMPTS {
            self.locked_until = Some(now + PIN_COOLDOWN);
            return PinVerifyOutcome::RateLimited {
                retry_after_secs: PIN_COOLDOWN.as_secs(),
            };
        }
        PinVerifyOutcome::Invalid
    }
}

/// Atomic disk-backed registry of paired devices (stores SHA-256 token digests only).
pub struct PairedDeviceStore {
    path: PathBuf,
    devices: RwLock<Vec<PairedDeviceRecord>>,
    write_lock: Mutex<()>,
}

impl PairedDeviceStore {
    pub fn load_or_init(path: PathBuf) -> Result<Self, String> {
        let devices = if path.exists() {
            let raw = fs::read_to_string(&path).map_err(|err| {
                format!("Failed to read paired devices at {}: {err}", path.display())
            })?;
            let parsed: PairedDevicesFile = serde_json::from_str(&raw).map_err(|err| {
                format!(
                    "Failed to parse paired devices at {}: {err}",
                    path.display()
                )
            })?;
            if parsed.schema_version != PAIRED_DEVICES_SCHEMA_VERSION {
                return Err(format!(
                    "Unsupported paired devices schema_version {}; expected {}",
                    parsed.schema_version, PAIRED_DEVICES_SCHEMA_VERSION
                ));
            }
            parsed.devices
        } else {
            let empty = PairedDevicesFile {
                schema_version: PAIRED_DEVICES_SCHEMA_VERSION,
                devices: Vec::new(),
            };
            write_atomic_json_value(&path, &empty)?;
            empty.devices
        };

        Ok(Self {
            path,
            devices: RwLock::new(devices),
            write_lock: Mutex::new(()),
        })
    }

    pub async fn list_devices(&self) -> Vec<PairedDeviceInfo> {
        self.devices
            .read()
            .await
            .iter()
            .map(PairedDeviceInfo::from)
            .collect()
    }

    pub async fn register_device(
        &self,
        raw_name: Option<&str>,
    ) -> Result<(PairedDeviceInfo, String), String> {
        let _guard = self.write_lock.lock().await;
        let now_ms = current_epoch_ms();
        let device_id = Uuid::new_v4().to_string();
        let raw_token = generate_device_token()?;
        let token_hash = hash_device_token(&raw_token);
        let device_name = sanitize_device_name(raw_name);

        let record = PairedDeviceRecord {
            device_id,
            device_name,
            token_hash,
            paired_at_epoch_ms: now_ms,
            last_seen_epoch_ms: now_ms,
        };
        let info = PairedDeviceInfo::from(&record);

        let mut next_devices = self.devices.read().await.clone();
        next_devices.push(record);
        self.persist(&next_devices)?;
        *self.devices.write().await = next_devices;

        Ok((info, raw_token))
    }

    /// Validates a bearer token during `PAIR_REQUEST` reconnect and updates `last_seen_epoch_ms`.
    pub async fn verify_and_touch_token(
        &self,
        token: &str,
    ) -> Result<Option<PairedDeviceInfo>, String> {
        let trimmed = token.trim();
        if trimmed.is_empty() || trimmed.len() > 256 {
            return Ok(None);
        }
        let candidate_hash = hash_device_token(trimmed);
        let _guard = self.write_lock.lock().await;
        let mut next_devices = self.devices.read().await.clone();

        let Some(record) = next_devices
            .iter_mut()
            .find(|rec| constant_time_eq(rec.token_hash.as_bytes(), candidate_hash.as_bytes()))
        else {
            return Ok(None);
        };

        let now_ms = current_epoch_ms();
        let should_persist =
            now_ms.saturating_sub(record.last_seen_epoch_ms) >= LAST_SEEN_PERSIST_INTERVAL_MS;
        record.last_seen_epoch_ms = now_ms;
        let info = PairedDeviceInfo::from(&*record);

        if should_persist {
            self.persist(&next_devices)?;
        }
        *self.devices.write().await = next_devices;
        Ok(Some(info))
    }

    /// Fast in-memory verification hook called on every `ACTION_REQUEST` so revoked
    /// devices are blocked immediately even on an already-open WebSocket.
    pub async fn is_device_token_active(&self, device_id: &str, token: &str) -> bool {
        let trimmed = token.trim();
        if trimmed.is_empty() || trimmed.len() > 256 {
            return false;
        }
        let candidate_hash = hash_device_token(trimmed);
        self.is_device_hash_active(device_id, &candidate_hash).await
    }

    /// Fast in-memory check using a pre-computed SHA-256 token hash so every
    /// protected WebSocket message enforces immediate revocation without re-hashing.
    pub async fn is_device_hash_active(&self, device_id: &str, token_hash: &str) -> bool {
        if device_id.is_empty() || token_hash.is_empty() {
            return false;
        }
        let devices = self.devices.read().await;
        devices.iter().any(|rec| {
            rec.device_id == device_id
                && constant_time_eq(rec.token_hash.as_bytes(), token_hash.as_bytes())
        })
    }

    pub async fn revoke_device(&self, device_id: &str) -> Result<bool, String> {
        let _guard = self.write_lock.lock().await;
        let mut next_devices = self.devices.read().await.clone();
        let before = next_devices.len();
        next_devices.retain(|rec| rec.device_id != device_id);
        if next_devices.len() == before {
            return Ok(false);
        }
        self.persist(&next_devices)?;
        *self.devices.write().await = next_devices;
        Ok(true)
    }

    fn persist(&self, devices: &[PairedDeviceRecord]) -> Result<(), String> {
        let doc = PairedDevicesFile {
            schema_version: PAIRED_DEVICES_SCHEMA_VERSION,
            devices: devices.to_vec(),
        };
        write_atomic_json_value(&self.path, &doc)
    }
}

/// Generates a uniform CSPRNG 6-digit PIN (`000000`..`999999`) via rejection sampling.
pub fn generate_pairing_pin() -> Result<String, String> {
    const RANGE: u32 = 1_000_000;
    const LIMIT: u32 = u32::MAX - (u32::MAX % RANGE);
    let mut buf = [0u8; 4];
    loop {
        getrandom::fill(&mut buf)
            .map_err(|err| format!("Failed to generate random PIN entropy: {err}"))?;
        let candidate = u32::from_le_bytes(buf);
        if candidate < LIMIT {
            return Ok(format!("{:06}", candidate % RANGE));
        }
    }
}

/// Generates a 256-bit CSPRNG hex bearer token.
pub fn generate_device_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes)
        .map_err(|err| format!("Failed to generate random device token: {err}"))?;
    Ok(hex_encode(&bytes))
}

pub fn hash_device_token(token: &str) -> String {
    let digest = Sha256::digest(token.as_bytes());
    hex_encode(&digest)
}

/// Renders an offline compact SVG QR code with a 4-module quiet zone.
pub fn render_qr_svg(data: &str) -> Result<String, String> {
    let code =
        QrCode::new(data.as_bytes()).map_err(|err| format!("Failed to encode QR code: {err}"))?;
    let width = code.width();
    let quiet = 4usize;
    let total = width + quiet * 2;
    let colors = code.to_colors();

    let mut path_data = String::new();
    for y in 0..width {
        for x in 0..width {
            if colors[y * width + x] == Color::Dark {
                let _ = write!(path_data, "M{},{}h1v1h-1z", x + quiet, y + quiet);
            }
        }
    }

    Ok(format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {total} {total}\" shape-rendering=\"crispEdges\" role=\"img\" aria-label=\"PocketDeck pairing QR code\"><rect width=\"100%\" height=\"100%\" fill=\"#ffffff\"/><path d=\"{path_data}\" fill=\"#0b0e14\"/></svg>"
    ))
}

pub fn sanitize_device_name(raw: Option<&str>) -> String {
    let cleaned: String = raw
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(64)
        .collect();
    if cleaned.is_empty() {
        "Mobile Deck".to_string()
    } else {
        cleaned
    }
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn current_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_devices_path(name: &str) -> PathBuf {
        std::env::temp_dir()
            .join("pocketdeck-tests")
            .join(format!("{name}-{}.json", Uuid::new_v4()))
    }

    #[test]
    fn pin_generation_and_rate_limiting_work() {
        let mut mgr = PairingPinManager::new().expect("pin manager");
        let pin = mgr.current_pin().to_string();
        assert_eq!(pin.len(), 6);
        assert!(pin.bytes().all(|b| b.is_ascii_digit()));

        assert_eq!(mgr.verify_pin(&pin), PinVerifyOutcome::Matched);

        let wrong = if pin == "000000" { "999999" } else { "000000" };
        for _ in 0..4 {
            assert_eq!(mgr.verify_pin(wrong), PinVerifyOutcome::Invalid);
        }
        assert!(matches!(
            mgr.verify_pin(wrong),
            PinVerifyOutcome::RateLimited { .. }
        ));
        assert!(matches!(
            mgr.verify_pin(&pin),
            PinVerifyOutcome::RateLimited { .. }
        ));

        let next_pin = mgr.regenerate().expect("regenerate");
        assert_eq!(next_pin.len(), 6);
        assert_eq!(mgr.verify_pin(&next_pin), PinVerifyOutcome::Matched);
    }

    #[test]
    fn qr_svg_encodes_pairing_url_offline() {
        let svg = render_qr_svg("http://192.168.1.42:9420/deck?pin=123456").expect("qr svg");
        assert!(svg.starts_with("<svg "));
        assert!(svg.contains("<path d=\"M"));
        assert!(svg.ends_with("</svg>"));
    }

    #[tokio::test]
    async fn atomic_device_store_persists_verifies_and_revokes() {
        let path = temp_devices_path("devices");
        let store = PairedDeviceStore::load_or_init(path.clone()).expect("init store");
        assert!(store.list_devices().await.is_empty());

        let (info, token) = store
            .register_device(Some("  iPhone\nTest  "))
            .await
            .expect("register");
        assert_eq!(info.device_name, "iPhoneTest");
        assert_eq!(token.len(), 64);

        let raw_disk = fs::read_to_string(&path).expect("read disk");
        assert!(
            !raw_disk.contains(&token),
            "raw token must never be stored on disk"
        );
        assert!(store.is_device_token_active(&info.device_id, &token).await);

        let reloaded = PairedDeviceStore::load_or_init(path.clone()).expect("reload");
        let verified = reloaded
            .verify_and_touch_token(&token)
            .await
            .expect("verify")
            .expect("device found");
        assert_eq!(verified.device_id, info.device_id);

        assert!(reloaded
            .revoke_device(&info.device_id)
            .await
            .expect("revoke"));
        assert!(
            !reloaded
                .is_device_token_active(&info.device_id, &token)
                .await
        );
        assert!(reloaded
            .verify_and_touch_token(&token)
            .await
            .expect("verify revoked")
            .is_none());

        let _ = fs::remove_file(path);
    }
}

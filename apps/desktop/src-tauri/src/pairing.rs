use std::collections::HashMap;
use std::fmt::Write as _;
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use qrcode::{Color, QrCode};
use ring::hmac;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use spake2::{Ed25519Group, Identity, Password, Spake2};
use tokio::sync::{Mutex, RwLock};
use uuid::Uuid;

use crate::config::write_atomic_json_value;

pub const PAIRED_DEVICES_FILE_NAME: &str = "paired-devices.json";
pub const SECURITY_VERSION_V140: u32 = 2;
const PAIRED_DEVICES_SCHEMA_VERSION: u32 = 1;
const MAX_FAILED_PIN_ATTEMPTS: u32 = 5;
const PIN_COOLDOWN: Duration = Duration::from_secs(30);
pub const PIN_TTL: Duration = Duration::from_secs(60);
const SPAKE2_SESSION_TTL: Duration = Duration::from_secs(30);
const LAST_SEEN_PERSIST_INTERVAL_MS: u64 = 60_000;
const SPAKE2_ID_CLIENT: &[u8] = b"pocketdeck-client-v1.4";
const SPAKE2_ID_HOST: &[u8] = b"pocketdeck-host-v1.4";

fn default_legacy_security_version() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PairedDeviceRecord {
    pub device_id: String,
    pub device_name: String,
    pub token_hash: String,
    pub paired_at_epoch_ms: u64,
    pub last_seen_epoch_ms: u64,
    #[serde(default = "default_legacy_security_version")]
    pub security_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_key_fingerprint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PairedDeviceInfo {
    pub device_id: String,
    pub device_name: String,
    pub paired_at_epoch_ms: u64,
    pub last_seen_epoch_ms: u64,
    pub security_version: u32,
    pub needs_repair: bool,
}

impl From<&PairedDeviceRecord> for PairedDeviceInfo {
    fn from(record: &PairedDeviceRecord) -> Self {
        Self {
            device_id: record.device_id.clone(),
            device_name: record.device_name.clone(),
            paired_at_epoch_ms: record.paired_at_epoch_ms,
            last_seen_epoch_ms: record.last_seen_epoch_ms,
            security_version: record.security_version,
            needs_repair: record.security_version < SECURITY_VERSION_V140,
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

struct PendingSpake2Session {
    confirm_client_key: Vec<u8>,
    device_name: Option<String>,
    expires_at: Instant,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Spake2Challenge {
    pub session_id: String,
    pub msg_b_b64: String,
    pub host_mac_b64: String,
}

/// Manages the ephemeral 6-digit pairing PIN (60s expiry, single-use, auto-rotated),
/// single-use QR credential, SPAKE2 handshakes, and 5-attempt / 30s brute-force cooldown.
pub struct PairingPinManager {
    pin: String,
    qr_token: String,
    issued_at: Instant,
    issued_at_epoch_ms: u64,
    failed_attempts: u32,
    locked_until: Option<Instant>,
    spake_sessions: HashMap<String, PendingSpake2Session>,
}

impl PairingPinManager {
    pub fn new() -> Result<Self, String> {
        Ok(Self {
            pin: generate_pairing_pin()?,
            qr_token: generate_device_token()?,
            issued_at: Instant::now(),
            issued_at_epoch_ms: current_epoch_ms(),
            failed_attempts: 0,
            locked_until: None,
            spake_sessions: HashMap::new(),
        })
    }

    fn rotate_if_expired(&mut self) -> Result<(), String> {
        if self.issued_at.elapsed() >= PIN_TTL {
            self.pin = generate_pairing_pin()?;
            self.qr_token = generate_device_token()?;
            self.issued_at = Instant::now();
            self.issued_at_epoch_ms = current_epoch_ms();
            self.spake_sessions.clear();
        }
        let now = Instant::now();
        self.spake_sessions.retain(|_, s| s.expires_at > now);
        Ok(())
    }

    #[cfg(test)]
    pub fn current_pin(&mut self) -> &str {
        let _ = self.rotate_if_expired();
        &self.pin
    }

    pub fn current_credentials(&mut self) -> (String, String, u64, u64) {
        let _ = self.rotate_if_expired();
        let elapsed = self.issued_at.elapsed();
        let remaining_secs = PIN_TTL.saturating_sub(elapsed).as_secs();
        let expires_at_epoch_ms = self
            .issued_at_epoch_ms
            .saturating_add(PIN_TTL.as_millis() as u64);
        (
            self.pin.clone(),
            self.qr_token.clone(),
            expires_at_epoch_ms,
            remaining_secs,
        )
    }

    pub fn regenerate(&mut self) -> Result<String, String> {
        self.pin = generate_pairing_pin()?;
        self.qr_token = generate_device_token()?;
        self.issued_at = Instant::now();
        self.issued_at_epoch_ms = current_epoch_ms();
        self.failed_attempts = 0;
        self.locked_until = None;
        self.spake_sessions.clear();
        Ok(self.pin.clone())
    }

    /// Consumes the current PIN and QR token after a successful pairing (single-use).
    pub fn consume_and_rotate(&mut self) -> Result<String, String> {
        self.regenerate()
    }

    fn check_rate_limit(&mut self) -> Option<u64> {
        let now = Instant::now();
        if let Some(until) = self.locked_until {
            if now < until {
                return Some(until.saturating_duration_since(now).as_secs().max(1));
            }
            self.locked_until = None;
            self.failed_attempts = 0;
        }
        None
    }

    fn record_failure(&mut self) -> PinVerifyOutcome {
        self.failed_attempts = self.failed_attempts.saturating_add(1);
        if self.failed_attempts >= MAX_FAILED_PIN_ATTEMPTS {
            self.locked_until = Some(Instant::now() + PIN_COOLDOWN);
            return PinVerifyOutcome::RateLimited {
                retry_after_secs: PIN_COOLDOWN.as_secs(),
            };
        }
        PinVerifyOutcome::Invalid
    }

    pub fn verify_qr_token(&mut self, candidate: &str) -> PinVerifyOutcome {
        if let Some(retry_after_secs) = self.check_rate_limit() {
            return PinVerifyOutcome::RateLimited { retry_after_secs };
        }
        let _ = self.rotate_if_expired();
        let trimmed = candidate.trim();
        if trimmed.len() == 64 && constant_time_eq(self.qr_token.as_bytes(), trimmed.as_bytes()) {
            self.failed_attempts = 0;
            self.locked_until = None;
            return PinVerifyOutcome::Matched;
        }
        self.record_failure()
    }

    pub fn verify_pin(&mut self, candidate: &str) -> PinVerifyOutcome {
        if let Some(retry_after_secs) = self.check_rate_limit() {
            return PinVerifyOutcome::RateLimited { retry_after_secs };
        }
        let _ = self.rotate_if_expired();

        let trimmed = candidate.trim();
        let valid_format = trimmed.len() == 6 && trimmed.bytes().all(|b| b.is_ascii_digit());
        if valid_format && constant_time_eq(self.pin.as_bytes(), trimmed.as_bytes()) {
            self.failed_attempts = 0;
            self.locked_until = None;
            return PinVerifyOutcome::Matched;
        }

        self.record_failure()
    }

    /// Starts server-side SPAKE2 (Ed25519Group) using the active 6-digit PIN.
    /// Directional confirmation keys are bound to `host_spki_sha256` and the transcript.
    pub fn start_spake2(
        &mut self,
        msg_a_b64: &str,
        device_name: Option<String>,
        host_spki_sha256: &str,
    ) -> Result<Spake2Challenge, PinVerifyOutcome> {
        if let Some(retry_after_secs) = self.check_rate_limit() {
            return Err(PinVerifyOutcome::RateLimited { retry_after_secs });
        }
        let _ = self.rotate_if_expired();

        let msg_a = BASE64
            .decode(msg_a_b64.trim())
            .map_err(|_| PinVerifyOutcome::Invalid)?;
        if msg_a.len() != 33 {
            return Err(self.record_failure());
        }

        let (spake_b, msg_b) = Spake2::<Ed25519Group>::start_b(
            &Password::new(self.pin.as_bytes()),
            &Identity::new(SPAKE2_ID_CLIENT),
            &Identity::new(SPAKE2_ID_HOST),
        );
        let shared_key = spake_b.finish(&msg_a).map_err(|_| self.record_failure())?;

        let (confirm_host_key, confirm_client_key) =
            derive_spake2_confirm_keys(&shared_key, host_spki_sha256, &msg_a, &msg_b);
        let host_mac = compute_hmac(&confirm_host_key, b"pocketdeck-host-confirm");
        let session_id = Uuid::new_v4().to_string();

        // Cap pending SPAKE2 handshakes to prevent unbounded memory growth.
        if self.spake_sessions.len() >= 16 {
            let oldest_key = self
                .spake_sessions
                .iter()
                .min_by_key(|(_, s)| s.expires_at)
                .map(|(k, _)| k.clone());
            if let Some(k) = oldest_key {
                self.spake_sessions.remove(&k);
            }
        }
        self.spake_sessions.insert(
            session_id.clone(),
            PendingSpake2Session {
                confirm_client_key,
                device_name,
                expires_at: Instant::now() + SPAKE2_SESSION_TTL,
            },
        );

        Ok(Spake2Challenge {
            session_id,
            msg_b_b64: BASE64.encode(&msg_b),
            host_mac_b64: BASE64.encode(&host_mac),
        })
    }

    /// Completes server-side SPAKE2 by verifying the client's HMAC confirmation tag.
    /// Single-use: removes the pending handshake regardless of outcome.
    pub fn finish_spake2(
        &mut self,
        session_id: &str,
        client_mac_b64: &str,
    ) -> Result<Option<String>, PinVerifyOutcome> {
        if let Some(retry_after_secs) = self.check_rate_limit() {
            return Err(PinVerifyOutcome::RateLimited { retry_after_secs });
        }
        let Some(pending) = self.spake_sessions.remove(session_id.trim()) else {
            return Err(self.record_failure());
        };
        if Instant::now() > pending.expires_at {
            return Err(PinVerifyOutcome::Invalid);
        }
        let Ok(candidate_mac) = BASE64.decode(client_mac_b64.trim()) else {
            return Err(self.record_failure());
        };
        let expected_mac = compute_hmac(&pending.confirm_client_key, b"pocketdeck-client-confirm");
        if !constant_time_eq(&expected_mac, &candidate_mac) {
            return Err(self.record_failure());
        }
        self.failed_attempts = 0;
        self.locked_until = None;
        Ok(pending.device_name)
    }
}

pub fn derive_spake2_confirm_keys(
    shared_key: &[u8],
    host_spki_sha256: &str,
    msg_a: &[u8],
    msg_b: &[u8],
) -> (Vec<u8>, Vec<u8>) {
    let mut host_h = Sha256::new();
    host_h.update(b"pocketdeck-spake2-host-v1.4");
    host_h.update(shared_key);
    host_h.update(host_spki_sha256.trim().to_ascii_lowercase().as_bytes());
    host_h.update(msg_a);
    host_h.update(msg_b);
    let host_key = host_h.finalize().to_vec();

    let mut client_h = Sha256::new();
    client_h.update(b"pocketdeck-spake2-client-v1.4");
    client_h.update(shared_key);
    client_h.update(host_spki_sha256.trim().to_ascii_lowercase().as_bytes());
    client_h.update(msg_a);
    client_h.update(msg_b);
    let client_key = client_h.finalize().to_vec();

    (host_key, client_key)
}

pub fn compute_hmac(key: &[u8], message: &[u8]) -> Vec<u8> {
    let signing_key = hmac::Key::new(hmac::HMAC_SHA256, key);
    hmac::sign(&signing_key, message).as_ref().to_vec()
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

    #[cfg(test)]
    pub async fn register_device(
        &self,
        raw_name: Option<&str>,
    ) -> Result<(PairedDeviceInfo, String), String> {
        self.register_device_with_identity(raw_name, None).await
    }

    pub async fn register_device_with_identity(
        &self,
        raw_name: Option<&str>,
        host_key_fingerprint: Option<String>,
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
            security_version: SECURITY_VERSION_V140,
            host_key_fingerprint,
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

    #[test]
    fn spake2_exchange_succeeds_and_rejects_wrong_pin() {
        let mut mgr = PairingPinManager::new().expect("pin manager");
        let pin = mgr.current_pin().to_string();
        let fp = "a".repeat(64);

        let (spake_a, msg_a) = Spake2::<Ed25519Group>::start_a(
            &Password::new(pin.as_bytes()),
            &Identity::new(SPAKE2_ID_CLIENT),
            &Identity::new(SPAKE2_ID_HOST),
        );
        let challenge = mgr
            .start_spake2(&BASE64.encode(&msg_a), Some("Pixel 9".to_string()), &fp)
            .expect("start spake2");
        let msg_b = BASE64.decode(&challenge.msg_b_b64).expect("decode msg_b");
        let client_shared = spake_a.finish(&msg_b).expect("finish client");
        let (host_key, client_key) = derive_spake2_confirm_keys(&client_shared, &fp, &msg_a, &msg_b);
        let expected_host_mac = compute_hmac(&host_key, b"pocketdeck-host-confirm");
        assert_eq!(
            BASE64.decode(&challenge.host_mac_b64).expect("decode host mac"),
            expected_host_mac
        );
        let client_mac = compute_hmac(&client_key, b"pocketdeck-client-confirm");
        let device_name = mgr
            .finish_spake2(&challenge.session_id, &BASE64.encode(&client_mac))
            .expect("finish spake2");
        assert_eq!(device_name.as_deref(), Some("Pixel 9"));

        // Replay of the same SPAKE2 session must fail.
        assert!(mgr
            .finish_spake2(&challenge.session_id, &BASE64.encode(&client_mac))
            .is_err());

        // Wrong PIN fails confirmation.
        let wrong_pin = if pin == "000000" { "111111" } else { "000000" };
        let (bad_a, bad_msg_a) = Spake2::<Ed25519Group>::start_a(
            &Password::new(wrong_pin.as_bytes()),
            &Identity::new(SPAKE2_ID_CLIENT),
            &Identity::new(SPAKE2_ID_HOST),
        );
        let bad_challenge = mgr
            .start_spake2(&BASE64.encode(&bad_msg_a), None, &fp)
            .expect("start bad spake2");
        let bad_msg_b = BASE64.decode(&bad_challenge.msg_b_b64).expect("decode bad msg_b");
        let bad_shared = bad_a.finish(&bad_msg_b).expect("finish bad client");
        let (_, bad_client_key) =
            derive_spake2_confirm_keys(&bad_shared, &fp, &bad_msg_a, &bad_msg_b);
        let bad_mac = compute_hmac(&bad_client_key, b"pocketdeck-client-confirm");
        assert_eq!(
            mgr.finish_spake2(&bad_challenge.session_id, &BASE64.encode(&bad_mac)),
            Err(PinVerifyOutcome::Invalid)
        );
    }

    #[test]
    fn qr_token_matches_and_rotates_on_consume() {
        let mut mgr = PairingPinManager::new().expect("pin manager");
        let (_, qr1, _, _) = mgr.current_credentials();
        assert_eq!(qr1.len(), 64);
        assert_eq!(mgr.verify_qr_token(&qr1), PinVerifyOutcome::Matched);
        let _ = mgr.consume_and_rotate().expect("rotate");
        let (_, qr2, _, _) = mgr.current_credentials();
        assert_ne!(qr1, qr2);
        assert_eq!(mgr.verify_qr_token(&qr1), PinVerifyOutcome::Invalid);
    }
}

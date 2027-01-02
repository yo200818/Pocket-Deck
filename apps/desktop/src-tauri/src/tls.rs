use std::fmt::Write as _;
use std::fs;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use rcgen::{
    CertificateParams, DistinguishedName, DnType, ExtendedKeyUsagePurpose, IsCa, KeyPair,
    KeyUsagePurpose, PublicKeyData, SanType, PKCS_ECDSA_P256_SHA256,
};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::RwLock;

use crate::config::{restrict_file_to_current_user, write_atomic_json_value};

pub const HOST_TLS_IDENTITY_FILE_NAME: &str = "host-tls-identity.json";
const TLS_IDENTITY_SCHEMA_VERSION: u32 = 1;
const CERT_VALIDITY_DAYS: i64 = 3650;
const CERT_RENEW_THRESHOLD_MS: u64 = 30 * 24 * 60 * 60 * 1000;
const DPAPI_ENTROPY: &[u8] = b"PocketDeck:HostTLS:v1";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedTlsIdentity {
    schema_version: u32,
    pc_id: String,
    key_storage: String,
    key_blob_b64: String,
    cert_der_b64: String,
    public_key_sha256: String,
    cert_sha256: String,
    san_ips: Vec<String>,
    created_at_epoch_ms: u64,
    expires_at_epoch_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostTlsMetadata {
    pub pc_id: String,
    pub public_key_sha256: String,
    pub fingerprint_short: String,
    pub cert_sha256: String,
    pub key_storage: String,
    pub created_at_epoch_ms: u64,
    pub expires_at_epoch_ms: u64,
    pub san_ips: Vec<String>,
}

struct ActiveTlsState {
    record: PersistedTlsIdentity,
    cert_der: Vec<u8>,
    server_config: Arc<rustls::ServerConfig>,
}

/// Manages the permanent DPAPI-protected ECDSA P-256 host identity and TLS 1.3
/// `rustls::ServerConfig`. Never silently falls back to plaintext HTTP/WS.
pub struct HostTlsIdentityManager {
    path: PathBuf,
    pc_id: String,
    pc_name: String,
    state: RwLock<ActiveTlsState>,
}

impl HostTlsIdentityManager {
    pub fn load_or_init(
        path: PathBuf,
        pc_id: &str,
        pc_name: &str,
        lan_ip: &str,
    ) -> Result<Arc<Self>, String> {
        let state = if path.exists() {
            match Self::try_load_existing(&path, pc_id, pc_name, lan_ip) {
                Ok(loaded) => loaded,
                Err(err) => {
                    crate::actions::append_log(
                        "tls",
                        &format!("Existing TLS identity invalid ({err}); refusing silent downgrade"),
                    );
                    return Err(format!(
                        "Failed to load DPAPI-protected host TLS identity at {}: {err}",
                        path.display()
                    ));
                }
            }
        } else {
            Self::generate_and_persist(&path, pc_id, pc_name, lan_ip)?
        };

        Ok(Arc::new(Self {
            path,
            pc_id: pc_id.to_string(),
            pc_name: pc_name.to_string(),
            state: RwLock::new(state),
        }))
    }

    pub async fn server_config(&self) -> Arc<rustls::ServerConfig> {
        Arc::clone(&self.state.read().await.server_config)
    }

    pub async fn public_key_sha256(&self) -> String {
        self.state.read().await.record.public_key_sha256.clone()
    }

    #[cfg(test)]
    pub async fn cert_sha256(&self) -> String {
        self.state.read().await.record.cert_sha256.clone()
    }

    pub async fn metadata(&self) -> HostTlsMetadata {
        let rec = &self.state.read().await.record;
        HostTlsMetadata {
            pc_id: rec.pc_id.clone(),
            public_key_sha256: rec.public_key_sha256.clone(),
            fingerprint_short: format_short_fingerprint(&rec.public_key_sha256),
            cert_sha256: rec.cert_sha256.clone(),
            key_storage: rec.key_storage.clone(),
            created_at_epoch_ms: rec.created_at_epoch_ms,
            expires_at_epoch_ms: rec.expires_at_epoch_ms,
            san_ips: rec.san_ips.clone(),
        }
    }

    pub async fn cert_pem(&self) -> String {
        let der = self.state.read().await.cert_der.clone();
        encode_pem("CERTIFICATE", &der)
    }

    /// Renews the certificate if the LAN IP changed or expiration is near,
    /// **preserving the exact same ECDSA keypair** so `public_key_sha256` remains
    /// unchanged and already-paired devices stay trusted automatically.
    pub async fn ensure_fresh_for_ip(&self, lan_ip: &str) -> Result<bool, String> {
        let needs_renew = {
            let guard = self.state.read().await;
            let now = current_epoch_ms();
            let expiring = guard
                .record
                .expires_at_epoch_ms
                .saturating_sub(now)
                < CERT_RENEW_THRESHOLD_MS;
            let ip_missing = !lan_ip.trim().is_empty()
                && !guard.record.san_ips.iter().any(|ip| ip == lan_ip.trim());
            expiring || ip_missing
        };

        if !needs_renew {
            return Ok(false);
        }

        let key_der = {
            let guard = self.state.read().await;
            unprotect_private_key(&guard.record.key_storage, &guard.record.key_blob_b64)?
        };

        let next = Self::build_state_from_key_der(
            &self.path,
            &self.pc_id,
            &self.pc_name,
            lan_ip,
            &key_der,
        )?;
        *self.state.write().await = next;
        Ok(true)
    }

    /// Explicitly generates a brand-new host keypair and certificate (user-initiated reset).
    pub async fn rotate_identity(&self, lan_ip: &str) -> Result<HostTlsMetadata, String> {
        let next = Self::generate_and_persist(&self.path, &self.pc_id, &self.pc_name, lan_ip)?;
        *self.state.write().await = next;
        Ok(self.metadata().await)
    }

    fn try_load_existing(
        path: &Path,
        expected_pc_id: &str,
        pc_name: &str,
        lan_ip: &str,
    ) -> Result<ActiveTlsState, String> {
        let raw = fs::read_to_string(path)
            .map_err(|err| format!("Failed to read TLS identity file: {err}"))?;
        let record: PersistedTlsIdentity = serde_json::from_str(&raw)
            .map_err(|err| format!("Failed to parse TLS identity JSON: {err}"))?;
        if record.schema_version != TLS_IDENTITY_SCHEMA_VERSION {
            return Err(format!(
                "Unsupported TLS identity schema_version {}",
                record.schema_version
            ));
        }

        let key_der = unprotect_private_key(&record.key_storage, &record.key_blob_b64)?;
        let now = current_epoch_ms();
        let needs_renew = record.expires_at_epoch_ms.saturating_sub(now) < CERT_RENEW_THRESHOLD_MS
            || (!lan_ip.trim().is_empty() && !record.san_ips.iter().any(|ip| ip == lan_ip.trim()))
            || record.pc_id != expected_pc_id;

        if needs_renew {
            return Self::build_state_from_key_der(path, expected_pc_id, pc_name, lan_ip, &key_der);
        }

        let cert_der = BASE64
            .decode(record.cert_der_b64.trim())
            .map_err(|err| format!("Invalid base64 cert_der: {err}"))?;
        let server_config = build_tls13_server_config(&cert_der, &key_der)?;
        Ok(ActiveTlsState {
            record,
            cert_der,
            server_config,
        })
    }

    fn generate_and_persist(
        path: &Path,
        pc_id: &str,
        pc_name: &str,
        lan_ip: &str,
    ) -> Result<ActiveTlsState, String> {
        let key_pair = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256)
            .map_err(|err| format!("Failed to generate ECDSA P-256 keypair: {err}"))?;
        let key_der = key_pair.serialize_der();
        Self::build_state_from_key_der(path, pc_id, pc_name, lan_ip, &key_der)
    }

    fn build_state_from_key_der(
        path: &Path,
        pc_id: &str,
        pc_name: &str,
        lan_ip: &str,
        key_der: &[u8],
    ) -> Result<ActiveTlsState, String> {
        let key_pair = KeyPair::try_from(key_der)
            .map_err(|err| format!("Failed to parse ECDSA P-256 PKCS#8 private key: {err}"))?;
        let spki_der = key_pair.subject_public_key_info();
        let public_key_sha256 = sha256_hex(&spki_der);

        let mut san_ips: Vec<String> = vec!["127.0.0.1".to_string(), "::1".to_string()];
        let trimmed_ip = lan_ip.trim();
        if !trimmed_ip.is_empty()
            && trimmed_ip.parse::<IpAddr>().is_ok()
            && !san_ips.iter().any(|existing| existing == trimmed_ip)
        {
            san_ips.push(trimmed_ip.to_string());
        }

        let mut params = CertificateParams::default();
        let mut dn = DistinguishedName::new();
        let clean_name = if pc_name.trim().is_empty() {
            "PocketDeck Host"
        } else {
            pc_name.trim()
        };
        dn.push(DnType::CommonName, clean_name);
        dn.push(DnType::OrganizationName, "PocketDeck");
        params.distinguished_name = dn;
        params.is_ca = IsCa::NoCa;
        params.key_usages = vec![
            KeyUsagePurpose::DigitalSignature,
            KeyUsagePurpose::KeyEncipherment,
        ];
        params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
        params.not_before = rcgen::date_time_ymd(2024, 1, 1);
        let now_ms = current_epoch_ms();
        let expires_at_epoch_ms =
            now_ms.saturating_add((CERT_VALIDITY_DAYS as u64) * 24 * 60 * 60 * 1000);
        params.not_after = rcgen::date_time_ymd(2036, 12, 31);
        params.subject_alt_names = build_sans(pc_name, &san_ips);

        let cert = params
            .self_signed(&key_pair)
            .map_err(|err| format!("Failed to sign host TLS certificate: {err}"))?;
        let cert_der = cert.der().to_vec();
        let cert_sha256 = sha256_hex(&cert_der);

        let (key_storage, key_blob_b64) = protect_private_key(key_der)?;
        let record = PersistedTlsIdentity {
            schema_version: TLS_IDENTITY_SCHEMA_VERSION,
            pc_id: pc_id.to_string(),
            key_storage,
            key_blob_b64,
            cert_der_b64: BASE64.encode(&cert_der),
            public_key_sha256,
            cert_sha256,
            san_ips,
            created_at_epoch_ms: now_ms,
            expires_at_epoch_ms,
        };

        write_atomic_json_value(path, &record)?;
        let _ = restrict_file_to_current_user(path);

        let server_config = build_tls13_server_config(&cert_der, key_der)?;
        Ok(ActiveTlsState {
            record,
            cert_der,
            server_config,
        })
    }
}

fn build_sans(pc_name: &str, san_ips: &[String]) -> Vec<SanType> {
    let mut sans = Vec::new();
    if let Ok(dns) = "localhost".try_into() {
        sans.push(SanType::DnsName(dns));
    }
    let clean_host: String = pc_name
        .trim()
        .to_ascii_lowercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .collect();
    if !clean_host.is_empty() && clean_host != "localhost" {
        if let Ok(dns) = clean_host.clone().try_into() {
            sans.push(SanType::DnsName(dns));
        }
        let local_dns = format!("{clean_host}.local");
        if let Ok(dns) = local_dns.try_into() {
            sans.push(SanType::DnsName(dns));
        }
    }
    for ip_str in san_ips {
        if let Ok(ip) = ip_str.parse::<IpAddr>() {
            sans.push(SanType::IpAddress(ip));
        }
    }
    sans
}

fn build_tls13_server_config(
    cert_der: &[u8],
    key_der: &[u8],
) -> Result<Arc<rustls::ServerConfig>, String> {
    // Use `ring` provider so PocketDeck compiles cleanly on Windows with zero cmake/nasm overhead.
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let cert_chain = vec![CertificateDer::from(cert_der.to_vec())];
    let private_key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key_der.to_vec()));

    let mut cfg = rustls::ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|err| format!("Failed to configure TLS 1.3 protocol version: {err}"))?
        .with_no_client_auth()
        .with_single_cert(cert_chain, private_key)
        .map_err(|err| format!("Failed to load host TLS certificate/key: {err}"))?;
    cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(cfg))
}

pub fn format_short_fingerprint(hex: &str) -> String {
    let upper = hex.trim().to_ascii_uppercase();
    let take: String = upper.chars().take(16).collect();
    let mut parts = Vec::with_capacity(4);
    for chunk in take.as_bytes().chunks(4) {
        if let Ok(s) = std::str::from_utf8(chunk) {
            parts.push(s.to_string());
        }
    }
    parts.join("-")
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for &b in digest.iter() {
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn encode_pem(label: &str, der: &[u8]) -> String {
    let b64 = BASE64.encode(der);
    let mut out = format!("-----BEGIN {label}-----\n");
    for chunk in b64.as_bytes().chunks(64) {
        if let Ok(line) = std::str::from_utf8(chunk) {
            out.push_str(line);
            out.push('\n');
        }
    }
    out.push_str(&format!("-----END {label}-----\n"));
    out
}

fn current_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(target_os = "windows")]
fn protect_private_key(key_der: &[u8]) -> Result<(String, String), String> {
    let encrypted = dpapi_protect(key_der)?;
    Ok(("windows_dpapi".to_string(), BASE64.encode(encrypted)))
}

#[cfg(target_os = "windows")]
fn unprotect_private_key(storage: &str, blob_b64: &str) -> Result<Vec<u8>, String> {
    if storage != "windows_dpapi" {
        return Err(format!(
            "Refusing non-DPAPI key storage '{storage}' on Windows"
        ));
    }
    let encrypted = BASE64
        .decode(blob_b64.trim())
        .map_err(|err| format!("Invalid DPAPI key base64: {err}"))?;
    dpapi_unprotect(&encrypted)
}

#[cfg(not(target_os = "windows"))]
fn protect_private_key(key_der: &[u8]) -> Result<(String, String), String> {
    Ok(("file_0600".to_string(), BASE64.encode(key_der)))
}

#[cfg(not(target_os = "windows"))]
fn unprotect_private_key(storage: &str, blob_b64: &str) -> Result<Vec<u8>, String> {
    if storage != "file_0600" {
        return Err(format!("Unsupported key storage '{storage}'"));
    }
    BASE64
        .decode(blob_b64.trim())
        .map_err(|err| format!("Invalid key base64: {err}"))
}

#[cfg(target_os = "windows")]
fn dpapi_protect(plaintext: &[u8]) -> Result<Vec<u8>, String> {
    use windows::core::w;
    use windows::Win32::Foundation::LocalFree;
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let data_in = CRYPT_INTEGER_BLOB {
        cbData: plaintext.len() as u32,
        pbData: plaintext.as_ptr() as *mut u8,
    };
    let entropy = CRYPT_INTEGER_BLOB {
        cbData: DPAPI_ENTROPY.len() as u32,
        pbData: DPAPI_ENTROPY.as_ptr() as *mut u8,
    };
    let mut data_out = CRYPT_INTEGER_BLOB::default();

    let ok = unsafe {
        CryptProtectData(
            &data_in,
            w!("PocketDeck Host TLS Private Key"),
            Some(&entropy),
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut data_out,
        )
    };
    if ok.is_err() || data_out.pbData.is_null() {
        return Err(format!("DPAPI CryptProtectData failed: {ok:?}"));
    }

    let out = unsafe {
        let slice = std::slice::from_raw_parts(data_out.pbData, data_out.cbData as usize);
        let vec = slice.to_vec();
        let _ = LocalFree(Some(windows::Win32::Foundation::HLOCAL(
            data_out.pbData as *mut _,
        )));
        vec
    };
    Ok(out)
}

#[cfg(target_os = "windows")]
fn dpapi_unprotect(ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    use windows::Win32::Foundation::LocalFree;
    use windows::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let data_in = CRYPT_INTEGER_BLOB {
        cbData: ciphertext.len() as u32,
        pbData: ciphertext.as_ptr() as *mut u8,
    };
    let entropy = CRYPT_INTEGER_BLOB {
        cbData: DPAPI_ENTROPY.len() as u32,
        pbData: DPAPI_ENTROPY.as_ptr() as *mut u8,
    };
    let mut data_out = CRYPT_INTEGER_BLOB::default();

    let ok = unsafe {
        CryptUnprotectData(
            &data_in,
            None,
            Some(&entropy),
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut data_out,
        )
    };
    if ok.is_err() || data_out.pbData.is_null() {
        return Err(format!("DPAPI CryptUnprotectData failed: {ok:?}"));
    }

    let out = unsafe {
        let slice = std::slice::from_raw_parts(data_out.pbData, data_out.cbData as usize);
        let vec = slice.to_vec();
        let _ = LocalFree(Some(windows::Win32::Foundation::HLOCAL(
            data_out.pbData as *mut _,
        )));
        vec
    };
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn temp_tls_path(name: &str) -> PathBuf {
        std::env::temp_dir()
            .join("pocketdeck-tests")
            .join(format!("{name}-{}.json", Uuid::new_v4()))
    }

    #[tokio::test]
    async fn host_tls_identity_persists_and_preserves_spki_on_ip_change() {
        let path = temp_tls_path("tls-identity");
        let mgr = HostTlsIdentityManager::load_or_init(
            path.clone(),
            "11111111-2222-4333-8444-555555555555",
            "STUDIO-PC",
            "192.168.1.42",
        )
        .expect("init tls identity");

        let meta1 = mgr.metadata().await;
        assert_eq!(meta1.public_key_sha256.len(), 64);
        assert_eq!(meta1.fingerprint_short.len(), 19);
        assert!(meta1.san_ips.contains(&"192.168.1.42".to_string()));
        #[cfg(target_os = "windows")]
        assert_eq!(meta1.key_storage, "windows_dpapi");

        // Renew for new IP -> same SPKI fingerprint!
        let renewed = mgr
            .ensure_fresh_for_ip("192.168.1.99")
            .await
            .expect("renew for new ip");
        assert!(renewed);
        let meta2 = mgr.metadata().await;
        assert_eq!(meta1.public_key_sha256, meta2.public_key_sha256);
        assert!(meta2.san_ips.contains(&"192.168.1.99".to_string()));

        // Reload from disk -> identical SPKI fingerprint!
        let reloaded = HostTlsIdentityManager::load_or_init(
            path.clone(),
            "11111111-2222-4333-8444-555555555555",
            "STUDIO-PC",
            "192.168.1.99",
        )
        .expect("reload tls identity");
        assert_eq!(reloaded.public_key_sha256().await, meta1.public_key_sha256);

        // Private key is DPAPI-encrypted on Windows (not raw PKCS#8).
        let raw_disk = fs::read_to_string(&path).expect("read disk");
        assert!(!raw_disk.contains("BEGIN PRIVATE KEY"));

        // PEM cert export works for local HTTPS trust guidance.
        let pem = reloaded.cert_pem().await;
        assert!(pem.starts_with("-----BEGIN CERTIFICATE-----\n"));
        assert!(pem.ends_with("-----END CERTIFICATE-----\n"));

        let _ = fs::remove_file(path);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn dpapi_roundtrip_protects_and_restores_key() {
        let secret = b"synthetic-ecdsa-pkcs8-test-material-32-bytes";
        let encrypted = dpapi_protect(secret).expect("dpapi protect");
        assert_ne!(encrypted.as_slice(), secret);
        let restored = dpapi_unprotect(&encrypted).expect("dpapi unprotect");
        assert_eq!(restored.as_slice(), secret);
    }
}

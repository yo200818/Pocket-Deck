use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use tokio::sync::{oneshot, Mutex};
use uuid::Uuid;

use crate::protocol::{
    ApprovalDecision, ApprovalKind, ApprovalRequestPayload, ApprovalResolvedPayload,
};

const MAX_PENDING_APPROVALS: usize = 32;
const MAX_REPLAY_IDS: usize = 512;

struct PendingApproval {
    payload: ApprovalRequestPayload,
    responder: Option<oneshot::Sender<ApprovalDecision>>,
}

/// Manages single-use, expiring user-mode approval requests forwarded to
/// authenticated PocketDeck mobile clients.
///
/// Strict OS security boundary: Windows UAC Secure Desktop prompts are NOT
/// hooked, bypassed, or automated. Use `kind: ApprovalKind::UacNotice` with
/// `elevated_only: true` to send informational notices only.
pub struct ApprovalRelayManager {
    pending: Mutex<HashMap<String, PendingApproval>>,
    consumed_ids: Mutex<HashSet<String>>,
}

impl ApprovalRelayManager {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            pending: Mutex::new(HashMap::new()),
            consumed_ids: Mutex::new(HashSet::new()),
        })
    }

    pub async fn submit_request(
        &self,
        source_app: impl Into<String>,
        title: impl Into<String>,
        detail: Option<String>,
        kind: ApprovalKind,
        ttl_secs: u64,
        elevated_only: bool,
    ) -> (ApprovalRequestPayload, oneshot::Receiver<ApprovalDecision>) {
        let now_ms = current_epoch_ms();
        let clamped_ttl = ttl_secs.clamp(10, 300);
        let request_id = Uuid::new_v4().to_string();
        let payload = ApprovalRequestPayload {
            request_id: request_id.clone(),
            source_app: sanitize_text(&source_app.into(), 80),
            title: sanitize_text(&title.into(), 120),
            detail: detail.map(|d| sanitize_text(&d, 400)),
            kind,
            timestamp_epoch_ms: now_ms,
            expires_at_epoch_ms: now_ms.saturating_add(clamped_ttl * 1000),
            elevated_only: elevated_only || kind == ApprovalKind::UacNotice,
        };
        let (tx, rx) = oneshot::channel();

        let mut guard = self.pending.lock().await;
        prune_expired_locked(&mut guard, now_ms);
        if guard.len() >= MAX_PENDING_APPROVALS {
            if let Some(oldest_id) = guard
                .iter()
                .min_by_key(|(_, entry)| entry.payload.timestamp_epoch_ms)
                .map(|(k, _)| k.clone())
            {
                guard.remove(&oldest_id);
            }
        }
        guard.insert(
            request_id,
            PendingApproval {
                payload: payload.clone(),
                responder: Some(tx),
            },
        );
        (payload, rx)
    }

    pub async fn list_pending(&self) -> Vec<ApprovalRequestPayload> {
        let now_ms = current_epoch_ms();
        let mut guard = self.pending.lock().await;
        prune_expired_locked(&mut guard, now_ms);
        let mut list: Vec<ApprovalRequestPayload> =
            guard.values().map(|p| p.payload.clone()).collect();
        list.sort_by_key(|p| p.timestamp_epoch_ms);
        list
    }

    /// Consumes a single-use approval request ID and returns its resolution event.
    /// Rejects replays, expired IDs, and approve/deny attempts on `elevated_only` UAC notices.
    pub async fn resolve_from_client(
        &self,
        request_id: &str,
        decision: ApprovalDecision,
    ) -> Result<ApprovalResolvedPayload, String> {
        let clean_id = request_id.trim();
        if clean_id.is_empty() || clean_id.len() > 64 {
            return Err("Invalid approval request_id".to_string());
        }

        let mut consumed = self.consumed_ids.lock().await;
        if consumed.contains(clean_id) {
            return Err("Approval request was already answered or expired".to_string());
        }

        let now_ms = current_epoch_ms();
        let mut guard = self.pending.lock().await;
        prune_expired_locked(&mut guard, now_ms);
        let Some(mut entry) = guard.remove(clean_id) else {
            return Err("Approval request not found or expired".to_string());
        };

        if entry.payload.elevated_only && decision != ApprovalDecision::Dismiss {
            guard.insert(clean_id.to_string(), entry);
            return Err(
                "Elevated Windows admin prompts (UAC) must be answered directly on the PC screen."
                    .to_string(),
            );
        }

        if consumed.len() >= MAX_REPLAY_IDS {
            consumed.clear();
        }
        consumed.insert(clean_id.to_string());

        if let Some(tx) = entry.responder.take() {
            let _ = tx.send(decision);
        }

        let outcome = match decision {
            ApprovalDecision::Approve => "approved",
            ApprovalDecision::Deny => "denied",
            ApprovalDecision::Dismiss => "dismissed",
        };
        Ok(ApprovalResolvedPayload {
            request_id: clean_id.to_string(),
            outcome: outcome.to_string(),
            message: Some(format!("Request {outcome} from mobile device")),
        })
    }

    #[allow(dead_code)]
    pub async fn resolve_on_pc(&self, request_id: &str) -> Option<ApprovalResolvedPayload> {
        let mut guard = self.pending.lock().await;
        let _entry = guard.remove(request_id.trim())?;
        let mut consumed = self.consumed_ids.lock().await;
        if consumed.len() >= MAX_REPLAY_IDS {
            consumed.clear();
        }
        consumed.insert(request_id.trim().to_string());
        Some(ApprovalResolvedPayload {
            request_id: request_id.trim().to_string(),
            outcome: "answered_on_pc".to_string(),
            message: Some("Answered on PC".to_string()),
        })
    }
}

fn prune_expired_locked(map: &mut HashMap<String, PendingApproval>, now_ms: u64) {
    map.retain(|_, entry| entry.payload.expires_at_epoch_ms > now_ms);
}

fn sanitize_text(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .filter(|c| !c.is_control() || *c == '\n')
        .collect::<String>()
        .trim()
        .chars()
        .take(max_chars)
        .collect()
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

    #[tokio::test]
    async fn approval_is_single_use_and_blocks_uac_remote_approval() {
        let mgr = ApprovalRelayManager::new();
        let (req, rx) = mgr
            .submit_request(
                "PocketDeck Studio",
                "Run backup script",
                Some("backup.ps1".to_string()),
                ApprovalKind::Script,
                60,
                false,
            )
            .await;
        let resolved = mgr
            .resolve_from_client(&req.request_id, ApprovalDecision::Approve)
            .await
            .expect("approve once");
        assert_eq!(resolved.outcome, "approved");
        assert_eq!(rx.await.expect("oneshot"), ApprovalDecision::Approve);

        // Replay must fail.
        assert!(mgr
            .resolve_from_client(&req.request_id, ApprovalDecision::Approve)
            .await
            .is_err());

        // UAC notice must reject Approve/Deny and allow Dismiss.
        let (uac, _rx2) = mgr
            .submit_request(
                "Windows UAC",
                "Admin prompt waiting on PC",
                None,
                ApprovalKind::UacNotice,
                60,
                true,
            )
            .await;
        assert!(mgr
            .resolve_from_client(&uac.request_id, ApprovalDecision::Approve)
            .await
            .is_err());
        let dismissed = mgr
            .resolve_from_client(&uac.request_id, ApprovalDecision::Dismiss)
            .await
            .expect("dismiss uac notice");
        assert_eq!(dismissed.outcome, "dismissed");
    }
}

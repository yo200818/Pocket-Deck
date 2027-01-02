import { useEffect, useRef, useState } from "react";
import {
  DeckIcon,
  type ApprovalDecision,
  type ApprovalRequestPayload,
} from "@pocketdeck/protocol";

interface ApprovalPopupOverlayProps {
  requests: ApprovalRequestPayload[];
  onRespond: (requestId: string, decision: ApprovalDecision) => void;
  onHaptic: (ms?: number) => void;
  dark?: boolean;
}

export function ApprovalPopupOverlay({
  requests,
  onRespond,
  onHaptic,
  dark = true,
}: ApprovalPopupOverlayProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const cardRef = useRef<HTMLDivElement | null>(null);
  const safeBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (requests.length === 0) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 250);
    return () => window.clearInterval(id);
  }, [requests.length]);

  const activeRequests = requests.filter((r) => r.expiresAtEpochMs > nowMs);
  const active = activeRequests[0] ?? null;
  const activeId = active?.requestId ?? null;

  useEffect(() => {
    if (!activeId) return;
    prevFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    // Focus the non-destructive Dismiss button so Enter can never auto-approve.
    safeBtnRef.current?.focus({ preventScroll: true });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onHaptic(6);
        onRespond(activeId, "dismiss");
        return;
      }
      if (e.key === "Tab" && cardRef.current) {
        const focusable = Array.from(
          cardRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusable.length === 0) return;
        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      prevFocusRef.current?.focus?.({ preventScroll: true });
    };
  }, [activeId, onHaptic, onRespond]);

  if (!active) return null;

  const totalMs = Math.max(1000, active.expiresAtEpochMs - active.timestampEpochMs);
  const remainMs = Math.max(0, active.expiresAtEpochMs - nowMs);
  const remainSecs = Math.ceil(remainMs / 1000);
  const pct = Math.min(100, Math.max(0, (remainMs / totalMs) * 100));
  const timeLabel = new Date(active.timestampEpochMs).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  return (
    <div
      className={`approval-overlay-backdrop${dark ? " is-dark" : " is-light"}`}
      role="alertdialog"
      aria-modal="true"
      aria-label={`Approval request from ${active.sourceApp}`}
      aria-describedby={`approval-detail-${active.requestId}`}
    >
      <div className="approval-card" ref={cardRef}>
        <div className="approval-card-head">
          <span className="approval-badge" data-uac={active.elevatedOnly}>
            <DeckIcon name={active.elevatedOnly ? "alert" : "shield"} size={16} />
            {active.elevatedOnly ? "Admin Prompt on PC" : "Approval Request"}
          </span>
          <div className="approval-head-right">
            {activeRequests.length > 1 && (
              <span className="approval-queue-pill" aria-live="polite">
                1 of {activeRequests.length}
              </span>
            )}
            <span className="approval-timer">{remainSecs}s</span>
          </div>
        </div>

        <h3 className="approval-title">{active.title}</h3>
        <div className="approval-meta">
          <strong>{active.sourceApp}</strong>
          <span>· {timeLabel}</span>
        </div>
        <div id={`approval-detail-${active.requestId}`}>
          {active.detail && <p className="approval-detail">{active.detail}</p>}
          {active.elevatedOnly && (
            <p className="approval-uac-note">
              Windows isolates elevated admin (UAC) dialogs for security. Please
              respond directly on your PC screen.
            </p>
          )}
        </div>

        <div className="approval-progress" aria-hidden="true">
          <div style={{ transform: `scaleX(${pct / 100})` }} />
        </div>

        {!active.elevatedOnly ? (
          <div className="approval-actions-stack">
            <div className="approval-actions-decision">
              <button
                type="button"
                className="approval-btn deny"
                onClick={() => {
                  onHaptic(10);
                  onRespond(active.requestId, "deny");
                }}
              >
                Deny
              </button>
              <button
                type="button"
                className="approval-btn approve"
                onClick={() => {
                  onHaptic(12);
                  onRespond(active.requestId, "approve");
                }}
              >
                Approve
              </button>
            </div>
            <button
              ref={safeBtnRef}
              type="button"
              className="approval-btn dismiss"
              onClick={() => {
                onHaptic(6);
                onRespond(active.requestId, "dismiss");
              }}
            >
              Dismiss (keep open on PC)
            </button>
          </div>
        ) : (
          <div className="approval-actions">
            <button
              ref={safeBtnRef}
              type="button"
              className="approval-btn dismiss"
              onClick={() => {
                onHaptic(6);
                onRespond(active.requestId, "dismiss");
              }}
            >
              Dismiss
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

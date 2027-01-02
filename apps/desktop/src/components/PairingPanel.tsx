import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { DeckIcon } from "@pocketdeck/protocol";

export interface PairingInfo {
  pin: string;
  qr_token?: string;
  pairing_url: string;
  pairing_uri?: string;
  qr_svg: string;
  expires_at_epoch_ms?: number;
  remaining_secs?: number;
  host_public_key_sha256?: string;
  fingerprint_short?: string;
  tip: string;
}

export interface PairedDeviceInfo {
  device_id: string;
  device_name: string;
  paired_at_epoch_ms: number;
  last_seen_epoch_ms: number;
  security_version?: number;
  needs_repair?: boolean;
}

interface PairingPanelProps {
  pairingInfo: PairingInfo | null;
  lanUrl: string;
  activeClients: number;
  pairedDevices: PairedDeviceInfo[];
  busyPin: boolean;
  revokingId: string | null;
  onRegeneratePin: () => Promise<void>;
  onRevokeDevice: (deviceId: string) => Promise<void>;
  onClose: () => void;
}

function formatEpochTime(epochMs: number): string {
  if (!epochMs) return "Unknown";
  try {
    return new Date(epochMs).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "Unknown";
  }
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}

export function PairingPanel({
  pairingInfo,
  lanUrl,
  activeClients,
  pairedDevices,
  busyPin,
  revokingId,
  onRegeneratePin,
  onRevokeDevice,
  onClose,
}: PairingPanelProps) {
  const [copied, setCopied] = useState(false);
  const [copiedCert, setCopiedCert] = useState(false);
  const [showTrustGuide, setShowTrustGuide] = useState(false);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const timerRef = useRef<number | null>(null);
  const autoRotatedRef = useRef<number>(0);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => {
      window.clearInterval(id);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const remainingSecs = pairingInfo?.expires_at_epoch_ms
    ? Math.max(0, Math.ceil((pairingInfo.expires_at_epoch_ms - nowMs) / 1000))
    : null;

  useEffect(() => {
    if (
      remainingSecs === 0 &&
      pairingInfo?.expires_at_epoch_ms &&
      autoRotatedRef.current !== pairingInfo.expires_at_epoch_ms &&
      !busyPin
    ) {
      autoRotatedRef.current = pairingInfo.expires_at_epoch_ms;
      void onRegeneratePin();
    }
  }, [busyPin, onRegeneratePin, pairingInfo?.expires_at_epoch_ms, remainingSecs]);

  const handleCopyUrl = async () => {
    const ok = await copyText(lanUrl);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => setCopied(false), 1600);
  };

  const handleCopyCertPem = async () => {
    try {
      const pem = await invoke<string>("export_host_cert_pem");
      if (await copyText(pem)) {
        setCopiedCert(true);
        window.setTimeout(() => setCopiedCert(false), 1800);
      }
    } catch {
      // Ignore if unavailable outside Tauri.
    }
  };

  const pinFmt = pairingInfo
    ? `${pairingInfo.pin.slice(0, 3)} ${pairingInfo.pin.slice(3)}`
    : "··· ···";

  const legacyDevices = pairedDevices.filter((d) => d.needs_repair);

  return (
    <>
      <div className="scrim" onClick={onClose} />
      <div className="popover" role="dialog" aria-label="Pair and devices">
        <div className="pop-head">
          <h2>Pair a device</h2>
          <button
            type="button"
            className="icon-btn sm"
            onClick={onClose}
            aria-label="Close"
          >
            <DeckIcon name="x" size={13} />
          </button>
        </div>

        <div className="pair-row">
          <div className="qr-card">
            {pairingInfo ? (
              <img
                src={`data:image/svg+xml;utf8,${encodeURIComponent(pairingInfo.qr_svg)}`}
                alt="Verified pairing QR code"
              />
            ) : (
              <span className="caption">Generating…</span>
            )}
          </div>

          <div className="pin-col">
            <p className="caption">
              End-to-end encrypted local pairing. Single-use QR and PIN rotate
              every 60s and after pairing.
            </p>
            <div>
              <div className="sub-label">
                Pairing PIN
                {remainingSecs !== null ? ` · ${remainingSecs}s` : ""}
              </div>
              <div className="pin" aria-live="polite">
                {pinFmt}
              </div>
            </div>
            {pairingInfo?.fingerprint_short && (
              <div className="caption pair-key-id">
                Key ID: {pairingInfo.fingerprint_short}
              </div>
            )}
            <button
              type="button"
              className="ghost-sm"
              disabled={busyPin || !pairingInfo}
              onClick={() => void onRegeneratePin()}
            >
              <DeckIcon name="refresh" size={13} />
              {busyPin ? "Rotating…" : "Regenerate"}
            </button>
          </div>
        </div>

        <button
          type="button"
          className={`url-chip${copied ? " done" : ""}`}
          onClick={() => void handleCopyUrl()}
          aria-label={`Copy HTTPS web deck URL ${lanUrl}`}
        >
          <DeckIcon name="lock" size={13} className="pair-lock-icon" />
          <code>{lanUrl}</code>
          <span className="cp" aria-live="polite">
            <DeckIcon name={copied ? "check" : "copy"} size={12} />
            {copied ? "Copied" : "Copy"}
          </span>
        </button>

        <div className="pair-trust-wrap">
          <button
            type="button"
            className="ghost-sm"
            aria-expanded={showTrustGuide}
            onClick={() => setShowTrustGuide((v) => !v)}
          >
            <DeckIcon name="shield" size={12} />
            {showTrustGuide ? "Hide Security & Trust Guide" : "Security & Trust Guide"}
          </button>
          {showTrustGuide && (
            <div className="empty-note pair-trust-body">
              Encrypted over <strong>TLS 1.3 + SPAKE2</strong>. Native iOS and
              Android apps pin this PC&apos;s public key automatically. If
              opening <code>{lanUrl}</code> in Safari or Chrome on your phone,
              accept the local certificate warning only after confirming Key ID{" "}
              <strong>{pairingInfo?.fingerprint_short ?? "shown above"}</strong>,
              or copy the PEM certificate below.
              <div className="pair-trust-actions">
                <button
                  type="button"
                  className="ghost-sm"
                  onClick={() => void handleCopyCertPem()}
                >
                  <DeckIcon name={copiedCert ? "check" : "copy"} size={12} />
                  {copiedCert ? "Certificate Copied" : "Copy Host Certificate (PEM)"}
                </button>
              </div>
            </div>
          )}
        </div>

        {legacyDevices.length > 0 && (
          <div className="pair-repair-banner" role="status">
            <strong>Re-pairing required for v1.4.0:</strong>{" "}
            {legacyDevices.length} device{legacyDevices.length === 1 ? "" : "s"}{" "}
            paired on v1.3.1 must re-pair using the new TLS 1.3 QR code or
            6-digit PIN.
          </div>
        )}

        <div className="devices">
          <div className="sub-label">
            Connected devices ({activeClients} live · {pairedDevices.length}{" "}
            paired)
          </div>
          {pairedDevices.length === 0 && (
            <div className="empty-note">No devices paired yet.</div>
          )}
          {pairedDevices.map((d) => {
            const isConfirming = confirmRevokeId === d.device_id;
            const isRevoking = revokingId === d.device_id;
            return (
              <div className="device" key={d.device_id}>
                <span className="icon-btn pair-device-icon" aria-hidden="true">
                  <DeckIcon name="phone" size={15} />
                </span>
                <div className="meta">
                  <div className="name">
                    {d.device_name}
                    {d.needs_repair && (
                      <span className="pair-repair-badge">Re-pair</span>
                    )}
                  </div>
                  <div className="st">
                    ID {d.device_id.slice(0, 8)} ·{" "}
                    {formatEpochTime(d.last_seen_epoch_ms)}
                  </div>
                </div>
                {isConfirming ? (
                  <div className="pair-confirm-row" role="group" aria-label={`Confirm revoking ${d.device_name}`}>
                    <button
                      type="button"
                      className="revoke is-confirm"
                      disabled={isRevoking}
                      onClick={() => {
                        setConfirmRevokeId(null);
                        void onRevokeDevice(d.device_id);
                      }}
                    >
                      {isRevoking ? "Revoking…" : "Confirm"}
                    </button>
                    <button
                      type="button"
                      className="ghost-sm pair-cancel-btn"
                      disabled={isRevoking}
                      onClick={() => setConfirmRevokeId(null)}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="revoke"
                    disabled={isRevoking}
                    onClick={() => setConfirmRevokeId(d.device_id)}
                  >
                    {isRevoking ? "Revoking…" : "Revoke"}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}

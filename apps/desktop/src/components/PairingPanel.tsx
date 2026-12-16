import { useEffect, useRef, useState } from "react";
import { DeckIcon } from "@pocketdeck/protocol";

export interface PairingInfo {
  pin: string;
  pairing_url: string;
  qr_svg: string;
  tip: string;
}

export interface PairedDeviceInfo {
  device_id: string;
  device_name: string;
  paired_at_epoch_ms: number;
  last_seen_epoch_ms: number;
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
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopyUrl = async () => {
    const ok = await copyText(lanUrl);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => setCopied(false), 1600);
  };

  const pinFmt = pairingInfo
    ? `${pairingInfo.pin.slice(0, 3)} ${pairingInfo.pin.slice(3)}`
    : "··· ···";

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
                alt="Pairing QR code"
              />
            ) : (
              <span className="caption">Generating…</span>
            )}
          </div>

          <div className="pin-col">
            <p className="caption">
              Scan with your phone camera, or enter this PIN. Works offline on
              your local network.
            </p>
            <div>
              <div className="sub-label">Pairing PIN</div>
              <div className="pin" aria-live="polite">
                {pinFmt}
              </div>
            </div>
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
          aria-label={`Copy web deck URL ${lanUrl}`}
        >
          <DeckIcon name="globe" size={13} style={{ color: "#8e8e93" }} />
          <code>{lanUrl}</code>
          <span className="cp" aria-live="polite">
            <DeckIcon name={copied ? "check" : "file"} size={12} />
            {copied ? "Copied" : "Copy"}
          </span>
        </button>

        <div className="devices">
          <div className="sub-label">
            Connected devices ({activeClients} live · {pairedDevices.length}{" "}
            paired)
          </div>
          {pairedDevices.length === 0 && (
            <div className="empty-note">No devices paired yet.</div>
          )}
          {pairedDevices.map((d) => (
            <div className="device" key={d.device_id}>
              <span
                className="icon-btn"
                style={{ background: "rgba(255,255,255,0.06)" }}
              >
                <DeckIcon name="phone" size={15} />
              </span>
              <div className="meta">
                <div className="name">{d.device_name}</div>
                <div className="st">
                  ID {d.device_id.slice(0, 8)} ·{" "}
                  {formatEpochTime(d.last_seen_epoch_ms)}
                </div>
              </div>
              <button
                type="button"
                className="revoke"
                disabled={revokingId === d.device_id}
                onClick={() => void onRevokeDevice(d.device_id)}
              >
                {revokingId === d.device_id ? "Revoking…" : "Revoke"}
              </button>
            </div>
          ))}
        </div>
      </div>
    </>
  );
}

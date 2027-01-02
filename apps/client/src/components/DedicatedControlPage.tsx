import { useCallback, useEffect, useRef, useState } from "react";
import {
  DeckIcon,
  formatKbps,
  type ActionConfig,
  type ApprovalDecision,
  type ApprovalRequestPayload,
  type AudioDataFlow,
  type AudioMixerStatePayload,
  type ButtonItem,
  type DiscordMixerStatePayload,
  type MediaControlCommand,
  type MicLevelPayload,
  type ObsLiveState,
  type SystemTelemetryPayload,
} from "@pocketdeck/protocol";
import { ReactiveMicVisual } from "./ReactiveMicVisual";

const SLIDER_THROTTLE_MS = 40;
const SLIDER_RELEASE_LOCK_MS = 600;

export interface DedicatedControlPageProps {
  button: ButtonItem;
  action?: ActionConfig;
  telemetry: SystemTelemetryPayload | null;
  micLevel: MicLevelPayload | null;
  hostMicMuted: boolean | null;
  mixer: AudioMixerStatePayload | null;
  discordMixer: DiscordMixerStatePayload | null;
  approvals: ApprovalRequestPayload[];
  obsState: ObsLiveState | null;
  connected: boolean;
  dark?: boolean;
  onBack: () => void;
  onTrigger: () => void;
  onMasterAudio: (target: "output" | "mic", volume?: number, muted?: boolean) => void;
  onSelectDevice: (deviceId: string, dataFlow: AudioDataFlow) => void;
  onMediaControl: (cmd: MediaControlCommand) => void;
  onRequestDiscordMixer: (open: boolean) => void;
  onDiscordUserVolume: (provider: string, userId: string, volumePercent: number) => void;
  onDiscordUserMute: (provider: string, userId: string, muted: boolean, deafened?: boolean) => void;
  onRespondApproval: (requestId: string, decision: ApprovalDecision) => void;
  onRequestMixer: (open: boolean) => void;
  onHaptic: (ms?: number) => void;
}

function formatUptime(secs: number): string {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return `${h}h ${m}m`;
}

export function DedicatedControlPage({
  button,
  action,
  telemetry,
  micLevel,
  hostMicMuted,
  mixer,
  discordMixer,
  approvals,
  obsState,
  connected,
  dark = true,
  onBack,
  onTrigger,
  onMasterAudio,
  onSelectDevice,
  onMediaControl,
  onRequestDiscordMixer,
  onDiscordUserVolume,
  onDiscordUserMute,
  onRespondApproval,
  onRequestMixer,
  onHaptic,
}: DedicatedControlPageProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [localSlider, setLocalSlider] = useState<Record<string, number>>({});
  const draggingRef = useRef<Set<string>>(new Set());
  const lockedUntilRef = useRef<Record<string, number>>({});
  const lastSendAtRef = useRef<Record<string, number>>({});
  const trailingTimersRef = useRef<Record<string, number>>({});
  const latestPendingRef = useRef<Record<string, () => void>>({});
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;

  const isMicControl =
    action?.type === "reactive_mic" ||
    (action?.type === "system_control" && action.parameters.control === "mic_mute");
  const isMonitor = action?.type === "system_monitor";
  const isDiscord = action?.type === "discord_mixer";
  const isApproval = action?.type === "approval_relay";
  const isAudioOrMedia =
    action?.type === "system_control" &&
    action.parameters.control !== "mic_mute";
  const isObs = Boolean(action?.type.startsWith("obs_"));

  // Handle Escape and Android hardware Back (popstate) so Back returns to the deck.
  useEffect(() => {
    const stateKey = "pocketdeckControlPage";
    let pushed = false;
    try {
      if (!window.history.state?.[stateKey]) {
        window.history.pushState({ [stateKey]: true }, "");
      }
      pushed = true;
    } catch {
      // Ignore history restrictions.
    }
    const onPopState = () => {
      pushed = false;
      onBackRef.current();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (document.querySelector(".approval-overlay-backdrop")) return;
      e.preventDefault();
      onBackRef.current();
    };
    window.addEventListener("popstate", onPopState);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("keydown", onKeyDown);
      if (pushed && window.history.state?.[stateKey]) {
        window.history.back();
      }
    };
  }, []);

  useEffect(() => {
    const timers = trailingTimersRef.current;
    return () => {
      for (const timer of Object.values(timers)) {
        window.clearTimeout(timer);
      }
    };
  }, []);

  // Reconcile incoming server values only for sliders not dragging or in cooldown.
  useEffect(() => {
    const now = performance.now();
    setLocalSlider((prev) => {
      let changed = false;
      const next = { ...prev };
      const sync = (key: string, val: number) => {
        if (draggingRef.current.has(key)) return;
        if ((lockedUntilRef.current[key] ?? 0) > now) return;
        const rounded = Math.round(val);
        if (next[key] !== undefined && next[key] !== rounded) {
          delete next[key];
          changed = true;
        }
      };
      if (mixer) {
        sync("ctl-mic", (mixer.micVolume ?? 1) * 100);
        sync("ctl-out", (mixer.masterVolume ?? 1) * 100);
      }
      for (const p of discordMixer?.participants ?? []) {
        sync(`dc:${p.provider}:${p.userId}`, p.volumePercent);
      }
      return changed ? next : prev;
    });
  }, [discordMixer, mixer]);

  const scheduleThrottled = useCallback((key: string, fn: () => void) => {
    latestPendingRef.current[key] = fn;
    const now = performance.now();
    const elapsed = now - (lastSendAtRef.current[key] ?? 0);
    if (elapsed >= SLIDER_THROTTLE_MS) {
      if (trailingTimersRef.current[key] !== undefined) {
        window.clearTimeout(trailingTimersRef.current[key]);
        delete trailingTimersRef.current[key];
      }
      lastSendAtRef.current[key] = now;
      delete latestPendingRef.current[key];
      fn();
      return;
    }
    if (trailingTimersRef.current[key] === undefined) {
      const wait = Math.max(8, SLIDER_THROTTLE_MS - elapsed);
      trailingTimersRef.current[key] = window.setTimeout(() => {
        delete trailingTimersRef.current[key];
        const pending = latestPendingRef.current[key];
        if (pending) {
          delete latestPendingRef.current[key];
          lastSendAtRef.current[key] = performance.now();
          pending();
        }
      }, wait);
    }
  }, []);

  const endSliderDrag = useCallback((key: string, finalVal: number, send: (val: number) => void) => {
    draggingRef.current.delete(key);
    lockedUntilRef.current[key] = performance.now() + SLIDER_RELEASE_LOCK_MS;
    if (trailingTimersRef.current[key] !== undefined) {
      window.clearTimeout(trailingTimersRef.current[key]);
      delete trailingTimersRef.current[key];
    }
    delete latestPendingRef.current[key];
    lastSendAtRef.current[key] = performance.now();
    setLocalSlider((prev) => ({ ...prev, [key]: Math.round(finalVal) }));
    send(finalVal);
  }, []);

  useEffect(() => {
    if (isMicControl || isAudioOrMedia) {
      onRequestMixer(true);
      return () => onRequestMixer(false);
    }
    return undefined;
  }, [isAudioOrMedia, isMicControl, onRequestMixer]);

  useEffect(() => {
    if (isDiscord) {
      onRequestDiscordMixer(true);
      return () => onRequestDiscordMixer(false);
    }
    return undefined;
  }, [isDiscord, onRequestDiscordMixer]);

  useEffect(() => {
    if (!isApproval || approvals.length === 0) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [approvals.length, isApproval]);

  const micMuted = hostMicMuted ?? micLevel?.muted ?? mixer?.micMuted ?? false;
  const micGainPct = localSlider["ctl-mic"] ?? Math.round((mixer?.micVolume ?? 1) * 100);
  const masterOutPct = localSlider["ctl-out"] ?? Math.round((mixer?.masterVolume ?? 1) * 100);

  return (
    <section
      className={`control-page${dark ? " is-dark" : " is-light"}`}
      aria-label={`${button.label} controls`}
    >
      <header className="control-page-header">
        <button
          type="button"
          className="control-back-btn"
          onClick={() => {
            onHaptic(8);
            onBack();
          }}
        >
          <DeckIcon name="arrow-left" size={18} />
          <span>Back</span>
        </button>
        <div className="control-page-title">
          <strong>{button.label}</strong>
          <small>{connected ? "Live control" : "Offline"}</small>
        </div>
      </header>

      <div className="control-page-body">
        {isMicControl && (
          <div className="control-card">
            <div className="control-mic-hero">
              <ReactiveMicVisual
                micLevel={micLevel}
                muted={micMuted}
                size={44}
              />
              <div className="control-mic-meta">
                <strong>
                  {micMuted
                    ? "Muted"
                    : micLevel?.speaking
                      ? "Speaking"
                      : "Idle / Ready"}
                </strong>
                <small>
                  {micLevel?.deviceName ||
                    mixer?.inputDevices?.find((d) => d.isDefault)?.name ||
                    "Default microphone"}
                </small>
              </div>
              <button
                type="button"
                className={`control-pill-btn${micMuted ? " is-danger" : " is-active"}`}
                disabled={!connected}
                onClick={() => {
                  onHaptic(10);
                  onMasterAudio("mic", undefined, !micMuted);
                }}
              >
                {micMuted ? "Unmute" : "Mute"}
              </button>
            </div>

            <div className="control-meter-track" aria-label="Input level meter">
              <div
                className="control-meter-fill"
                style={{
                  transform: `scaleX(${micMuted ? 0 : Math.min(1, micLevel?.level ?? 0)})`,
                }}
              />
            </div>

            <label className="control-slider-block">
              <span>
                Input gain: {micGainPct}%
              </span>
              <input
                type="range"
                className="control-range"
                min={0}
                max={100}
                value={micGainPct}
                aria-label="Microphone input gain"
                aria-valuetext={`${micGainPct}%`}
                disabled={!connected}
                onPointerDown={() => {
                  draggingRef.current.add("ctl-mic");
                  delete lockedUntilRef.current["ctl-mic"];
                }}
                onTouchStart={() => {
                  draggingRef.current.add("ctl-mic");
                  delete lockedUntilRef.current["ctl-mic"];
                }}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  setLocalSlider((prev) => ({ ...prev, "ctl-mic": val }));
                  scheduleThrottled("ctl-mic", () =>
                    onMasterAudio("mic", val / 100, undefined),
                  );
                }}
                onPointerUp={(e) =>
                  endSliderDrag("ctl-mic", Number(e.currentTarget.value), (v) =>
                    onMasterAudio("mic", v / 100, undefined),
                  )
                }
                onTouchEnd={(e) =>
                  endSliderDrag("ctl-mic", Number(e.currentTarget.value), (v) =>
                    onMasterAudio("mic", v / 100, undefined),
                  )
                }
                onPointerCancel={() =>
                  endSliderDrag("ctl-mic", micGainPct, (v) =>
                    onMasterAudio("mic", v / 100, undefined),
                  )
                }
                onTouchCancel={() =>
                  endSliderDrag("ctl-mic", micGainPct, (v) =>
                    onMasterAudio("mic", v / 100, undefined),
                  )
                }
              />
            </label>

            {mixer?.inputDevices && mixer.inputDevices.length > 0 && (
              <div className="control-list">
                <h3>Input device</h3>
                {mixer.inputDevices.map((dev) => (
                  <button
                    key={dev.id}
                    type="button"
                    className={`control-list-row${dev.isDefault ? " is-selected" : ""}`}
                    disabled={!connected}
                    onClick={() => {
                      onHaptic(8);
                      onSelectDevice(dev.id, "capture");
                    }}
                  >
                    <span>{dev.name}</span>
                    {dev.isDefault && <DeckIcon name="check" size={16} />}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {isMonitor && (
          <div className="control-monitor-grid">
            <div className="control-card">
              <h3>CPU</h3>
              <div className="control-stat-row">
                <strong>{Math.round(telemetry?.cpuPercent ?? 0)}%</strong>
                <small>
                  {telemetry?.cpuClockMhz ? `${telemetry.cpuClockMhz} MHz` : ""}
                  {telemetry?.cpuTempC ? ` · ${telemetry.cpuTempC}°C` : ""}
                </small>
              </div>
              {telemetry?.cpuPerCore && telemetry.cpuPerCore.length > 0 && (
                <div className="core-sparkline" aria-label="Per-core utilization">
                  {telemetry.cpuPerCore.map((val, idx) => (
                    <span
                      key={idx}
                      className="core-bar"
                      title={`Core ${idx + 1}: ${Math.round(val)}%`}
                      style={{
                        transform: `scaleY(${Math.max(0.06, Math.min(1, val / 100))})`,
                        background: val >= 85 ? "#FF453A" : val >= 65 ? "#FF9F0A" : "#64D2FF",
                      }}
                    />
                  ))}
                </div>
              )}
            </div>

            <div className="control-card">
              <h3>GPU</h3>
              <div className="control-stat-row">
                <strong>
                  {telemetry?.gpuPercent !== null && telemetry?.gpuPercent !== undefined
                    ? `${Math.round(telemetry.gpuPercent)}%`
                    : "N/A"}
                </strong>
                <small>
                  {telemetry?.gpuVramUsedMb ? `${Math.round(telemetry.gpuVramUsedMb)} MB VRAM` : "VRAM unavailable"}
                  {telemetry?.gpuTempC ? ` · ${telemetry.gpuTempC}°C` : ""}
                  {telemetry?.gpuClockMhz ? ` · ${telemetry.gpuClockMhz} MHz` : ""}
                </small>
              </div>
            </div>

            <div className="control-card">
              <h3>Memory</h3>
              <div className="control-stat-row">
                <strong>{Math.round(telemetry?.ramPercent ?? 0)}%</strong>
                <small>
                  {telemetry
                    ? `${telemetry.ramUsedGb.toFixed(1)} / ${telemetry.ramTotalGb.toFixed(1)} GB (${(telemetry.ramAvailableGb ?? 0).toFixed(1)} GB free)`
                    : "Syncing…"}
                </small>
              </div>
            </div>

            <div className="control-card">
              <h3>Storage</h3>
              <div className="control-stat-row">
                <strong>{Math.round(telemetry?.diskPercent ?? 0)}%</strong>
                <small>
                  R {formatKbps(telemetry?.diskReadKbps ?? 0)} · W{" "}
                  {formatKbps(telemetry?.diskWriteKbps ?? 0)}
                </small>
              </div>
              {telemetry?.disks?.map((d) => (
                <div key={d.mountPoint} className="control-drive-row">
                  <span>{d.mountPoint || d.name}</span>
                  <small>
                    {d.usedGb.toFixed(0)}/{d.totalGb.toFixed(0)} GB ({d.freeGb.toFixed(0)} free)
                  </small>
                </div>
              ))}
            </div>

            <div className="control-card">
              <h3>Network</h3>
              <div className="control-stat-row">
                <strong>↓ {formatKbps(telemetry?.networkDownKbps ?? 0)}</strong>
                <small>↑ {formatKbps(telemetry?.networkUpKbps ?? 0)}</small>
              </div>
              {telemetry?.networkAdapters?.slice(0, 4).map((a) => (
                <div key={a.name} className="control-drive-row">
                  <span>{a.name}</span>
                  <small>
                    ↓ {formatKbps(a.downKbps)} · ↑ {formatKbps(a.upKbps)}
                  </small>
                </div>
              ))}
            </div>

            <div className="control-card">
              <h3>System &amp; Power</h3>
              <div className="control-stat-row">
                <strong>
                  {telemetry?.batteryPercent !== null && telemetry?.batteryPercent !== undefined
                    ? `${Math.round(telemetry.batteryPercent)}%`
                    : telemetry?.powerPluggedIn
                      ? "AC"
                      : "Desktop"}
                </strong>
                <small>
                  {telemetry?.batteryCharging
                    ? "Charging"
                    : telemetry?.powerPluggedIn
                      ? "Plugged in"
                      : "Battery"}{" "}
                  · Up {formatUptime(telemetry?.uptimeSeconds ?? 0)}
                </small>
              </div>
            </div>
          </div>
        )}

        {isDiscord && (
          <div className="control-card">
            <div className="control-stat-row">
              <strong>
                {discordMixer?.authorized
                  ? discordMixer.channelName || "Discord Voice"
                  : "App Voice Fallback"}
              </strong>
              <small>
                {discordMixer?.fallbackMode ? "Windows Core Audio" : "Discord RPC"}
              </small>
            </div>
            <p className="control-note">
              {discordMixer?.statusMessage || "Loading voice participants…"}
            </p>
            <div className="control-list">
              {(discordMixer?.participants ?? []).length === 0 ? (
                <p className="control-note">No active voice or audio sessions right now.</p>
              ) : (
                (discordMixer?.participants ?? []).map((p) => {
                  const maxVol = p.provider === "discord" ? 200 : 100;
                  const sliderKey = `dc:${p.provider}:${p.userId}`;
                  const vol = Math.min(
                    maxVol,
                    Math.max(0, localSlider[sliderKey] ?? Math.round(p.volumePercent)),
                  );
                  return (
                    <div key={`${p.provider}:${p.userId}`} className="discord-user-row">
                      <div className="discord-user-head">
                        <strong>{p.displayName}</strong>
                        <small>{vol}%</small>
                        <button
                          type="button"
                          className={`control-pill-btn${p.muted ? " is-danger" : ""}`}
                          aria-pressed={p.muted}
                          aria-label={`${p.muted ? "Unmute" : "Mute"} ${p.displayName}`}
                          disabled={!connected}
                          onClick={() => {
                            onHaptic(8);
                            onDiscordUserMute(p.provider, p.userId, !p.muted, p.deafened);
                          }}
                        >
                          {p.muted ? "Unmute" : "Mute"}
                        </button>
                      </div>
                      <input
                        type="range"
                        className="control-range"
                        min={0}
                        max={maxVol}
                        value={vol}
                        aria-label={`${p.displayName} volume`}
                        aria-valuetext={`${vol}%`}
                        disabled={!connected}
                        onPointerDown={() => {
                          draggingRef.current.add(sliderKey);
                          delete lockedUntilRef.current[sliderKey];
                        }}
                        onTouchStart={() => {
                          draggingRef.current.add(sliderKey);
                          delete lockedUntilRef.current[sliderKey];
                        }}
                        onChange={(e) => {
                          const nextVal = Number(e.target.value);
                          setLocalSlider((prev) => ({ ...prev, [sliderKey]: nextVal }));
                          scheduleThrottled(sliderKey, () =>
                            onDiscordUserVolume(p.provider, p.userId, nextVal),
                          );
                        }}
                        onPointerUp={(e) =>
                          endSliderDrag(sliderKey, Number(e.currentTarget.value), (v) =>
                            onDiscordUserVolume(p.provider, p.userId, v),
                          )
                        }
                        onTouchEnd={(e) =>
                          endSliderDrag(sliderKey, Number(e.currentTarget.value), (v) =>
                            onDiscordUserVolume(p.provider, p.userId, v),
                          )
                        }
                        onPointerCancel={() =>
                          endSliderDrag(sliderKey, vol, (v) =>
                            onDiscordUserVolume(p.provider, p.userId, v),
                          )
                        }
                        onTouchCancel={() =>
                          endSliderDrag(sliderKey, vol, (v) =>
                            onDiscordUserVolume(p.provider, p.userId, v),
                          )
                        }
                      />
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {isApproval && (
          <div className="control-card">
            <h3>Pending PC Approvals</h3>
            {approvals.filter((a) => a.expiresAtEpochMs > nowMs).length === 0 ? (
              <p className="control-note">
                No approval prompts waiting. Supported user-mode requests appear
                here automatically over TLS 1.3. Elevated Windows UAC dialogs
                always display as informational notices only.
              </p>
            ) : (
              approvals
                .filter((a) => a.expiresAtEpochMs > nowMs)
                .map((req) => (
                  <div key={req.requestId} className="approval-queue-item">
                    <strong>{req.title}</strong>
                    <small>
                      {req.sourceApp} ·{" "}
                      {Math.max(0, Math.ceil((req.expiresAtEpochMs - nowMs) / 1000))}s left
                    </small>
                    {req.detail && <p className="control-note">{req.detail}</p>}
                    <div className="approval-actions">
                      {!req.elevatedOnly && (
                        <>
                          <button
                            type="button"
                            className="approval-btn approve"
                            onClick={() => onRespondApproval(req.requestId, "approve")}
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            className="approval-btn deny"
                            onClick={() => onRespondApproval(req.requestId, "deny")}
                          >
                            Deny
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className="approval-btn dismiss"
                        onClick={() => onRespondApproval(req.requestId, "dismiss")}
                      >
                        Dismiss
                      </button>
                    </div>
                  </div>
                ))
            )}
          </div>
        )}

        {isAudioOrMedia && (
          <div className="control-card">
            <h3>Output &amp; Media</h3>
            <label className="control-slider-block">
              <span>Master Volume: {masterOutPct}%</span>
              <input
                type="range"
                className="control-range"
                min={0}
                max={100}
                value={masterOutPct}
                aria-label="Master output volume"
                aria-valuetext={`${masterOutPct}%`}
                disabled={!connected}
                onPointerDown={() => {
                  draggingRef.current.add("ctl-out");
                  delete lockedUntilRef.current["ctl-out"];
                }}
                onTouchStart={() => {
                  draggingRef.current.add("ctl-out");
                  delete lockedUntilRef.current["ctl-out"];
                }}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  setLocalSlider((prev) => ({ ...prev, "ctl-out": val }));
                  scheduleThrottled("ctl-out", () =>
                    onMasterAudio("output", val / 100, undefined),
                  );
                }}
                onPointerUp={(e) =>
                  endSliderDrag("ctl-out", Number(e.currentTarget.value), (v) =>
                    onMasterAudio("output", v / 100, undefined),
                  )
                }
                onTouchEnd={(e) =>
                  endSliderDrag("ctl-out", Number(e.currentTarget.value), (v) =>
                    onMasterAudio("output", v / 100, undefined),
                  )
                }
                onPointerCancel={() =>
                  endSliderDrag("ctl-out", masterOutPct, (v) =>
                    onMasterAudio("output", v / 100, undefined),
                  )
                }
                onTouchCancel={() =>
                  endSliderDrag("ctl-out", masterOutPct, (v) =>
                    onMasterAudio("output", v / 100, undefined),
                  )
                }
              />
            </label>
            <div className="approval-actions">
              <button type="button" className="control-pill-btn" onClick={() => onMediaControl("prev")}>
                Prev
              </button>
              <button type="button" className="control-pill-btn is-active" onClick={() => onMediaControl("play_pause")}>
                Play / Pause
              </button>
              <button type="button" className="control-pill-btn" onClick={() => onMediaControl("next")}>
                Next
              </button>
            </div>
          </div>
        )}

        {isObs && (
          <div className="control-card">
            <h3>OBS Studio</h3>
            <p className="control-note">
              {obsState?.connected
                ? `Connected · Scene: ${obsState.current_scene ?? "Unknown"} · ${obsState.streaming ? "LIVE" : "Offline"} · ${obsState.recording ? "REC" : "Not recording"}`
                : "OBS Studio is not connected."}
            </p>
            <button
              type="button"
              className="control-pill-btn is-active"
              disabled={!connected}
              onClick={() => {
                onHaptic(10);
                onTrigger();
              }}
            >
              Trigger Action
            </button>
          </div>
        )}

        {!isMicControl && !isMonitor && !isDiscord && !isApproval && !isAudioOrMedia && !isObs && (
          <div className="control-card">
            <h3>{action?.name || button.label}</h3>
            <p className="control-note">
              {action?.type === "sequence"
                ? `${action.parameters.steps?.length ?? 0} sequential steps`
                : action?.type === "toggle"
                  ? `${action.parameters.states?.length ?? 0} toggle states`
                  : "Action ready to execute."}
            </p>
            <button
              type="button"
              className="control-pill-btn is-active"
              disabled={!connected || !action?.enabled}
              onClick={() => {
                onHaptic(10);
                onTrigger();
              }}
            >
              Run Now
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

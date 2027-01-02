import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import {
  DeckIcon,
  type AudioDataFlow,
  type AudioDeviceInfo,
  type AudioMixerStatePayload,
  type DiscordMixerStatePayload,
  type MediaControlCommand,
} from "@pocketdeck/protocol";
import { AndroidIcon } from "./AndroidMotion";
import { AndroidSheet, AndroidSheetHost } from "./AndroidShell";

const SLIDER_THROTTLE_MS = 40;
const SLIDER_RELEASE_LOCK_MS = 600;

interface AudioMixerDrawerProps {
  mixer: AudioMixerStatePayload | null;
  mixerError: string | null;
  connected: boolean;
  discordMixer?: DiscordMixerStatePayload | null;
  onRequestDiscordMixer?: (open: boolean) => void;
  onDiscordUserVolume?: (
    provider: string,
    userId: string,
    volumePercent: number,
  ) => void;
  onDiscordUserMute?: (
    provider: string,
    userId: string,
    muted: boolean,
    deafened?: boolean,
  ) => void;
  onMasterChange: (
    target: "output" | "mic",
    volume?: number,
    muted?: boolean,
    skipOptimistic?: boolean,
  ) => void;
  onAppVolume: (
    id: string,
    pid: number,
    volume: number,
    skipOptimistic?: boolean,
  ) => void;
  onAppMute: (id: string, pid: number, muted: boolean) => void;
  onSelectDevice: (deviceId: string, dataFlow: AudioDataFlow) => void;
  onClearError: () => void;
  onMediaControl: (command: MediaControlCommand) => void;
  onHaptic: (ms?: number) => void;
}

function appIconForSession(exeName: string): string {
  const lower = exeName.toLowerCase();
  if (lower.includes("discord")) return "message";
  if (lower.includes("spotify") || lower.includes("music") || lower.includes("vlc"))
    return "music";
  if (
    lower.includes("chrome") ||
    lower.includes("edge") ||
    lower.includes("firefox") ||
    lower.includes("brave") ||
    lower.includes("opera")
  )
    return "globe";
  if (lower.includes("obs")) return "live";
  if (lower.includes("steam") || lower.includes("valorant") || lower.includes("cs2"))
    return "zap";
  if (lower.includes("code") || lower.includes("cursor")) return "code";
  return "volume";
}

export function AudioMixerDrawer({
  mixer,
  mixerError,
  connected,
  discordMixer,
  onRequestDiscordMixer,
  onDiscordUserVolume,
  onDiscordUserMute,
  onMasterChange,
  onAppVolume,
  onAppMute,
  onSelectDevice,
  onClearError,
  onMediaControl,
  onHaptic,
}: AudioMixerDrawerProps) {
  const [pickerFlow, setPickerFlow] = useState<AudioDataFlow | null>(null);
  const [discordOpen, setDiscordOpen] = useState(false);
  const [localPct, setLocalPct] = useState<Record<string, number>>({});

  const draggingKeysRef = useRef<Set<string>>(new Set());
  const lockedUntilRef = useRef<Record<string, number>>({});
  const lastSendAtRef = useRef<Record<string, number>>({});
  const trailingTimersRef = useRef<Record<string, number>>({});
  const latestPendingRef = useRef<Record<string, () => void>>({});

  useEffect(() => {
    const timers = trailingTimersRef.current;
    return () => {
      for (const timer of Object.values(timers)) {
        window.clearTimeout(timer);
      }
    };
  }, []);

  useEffect(() => {
    if (!onRequestDiscordMixer || !discordOpen) return undefined;
    onRequestDiscordMixer(true);
    return () => onRequestDiscordMixer(false);
  }, [discordOpen, onRequestDiscordMixer]);

  // Sync incoming broadcast values ONLY for sliders that are not dragging or in release cooldown.
  useEffect(() => {
    if (!mixer && !discordMixer) return;
    const now = performance.now();
    setLocalPct((prev) => {
      let changed = false;
      const next = { ...prev };
      const syncKey = (key: string, serverVol: number) => {
        if (draggingKeysRef.current.has(key)) return;
        if ((lockedUntilRef.current[key] ?? 0) > now) return;
        const pct = Math.round(Math.max(0, serverVol));
        if (next[key] !== undefined && next[key] !== pct) {
          delete next[key];
          changed = true;
        }
      };
      if (mixer) {
        syncKey("master-out", Math.min(1, mixer.masterVolume) * 100);
        syncKey("master-mic", Math.min(1, mixer.micVolume) * 100);
        for (const sess of mixer.sessions) {
          syncKey(sess.id, Math.min(1, sess.volume) * 100);
        }
      }
      for (const p of discordMixer?.participants ?? []) {
        const maxVol = p.provider === "discord" ? 200 : 100;
        syncKey(`dc:${p.provider}:${p.userId}`, Math.min(maxVol, p.volumePercent));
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

  const flushImmediately = useCallback((key: string, fn: () => void) => {
    if (trailingTimersRef.current[key] !== undefined) {
      window.clearTimeout(trailingTimersRef.current[key]);
      delete trailingTimersRef.current[key];
    }
    delete latestPendingRef.current[key];
    lastSendAtRef.current[key] = performance.now();
    fn();
  }, []);

  const beginDrag = useCallback((key: string) => {
    draggingKeysRef.current.add(key);
    delete lockedUntilRef.current[key];
  }, []);

  const endDrag = useCallback(
    (
      key: string,
      finalPct: number,
      sendFinal: (vol: number) => void,
      maxPct = 100,
    ) => {
      draggingKeysRef.current.delete(key);
      lockedUntilRef.current[key] = performance.now() + SLIDER_RELEASE_LOCK_MS;
      const clamped = Math.max(0, Math.min(maxPct, Math.round(finalPct)));
      setLocalPct((prev) => ({ ...prev, [key]: clamped }));
      flushImmediately(key, () => sendFinal(clamped / 100));
    },
    [flushImmediately],
  );

  const outputDevices = mixer?.outputDevices ?? [];
  const inputDevices = mixer?.inputDevices ?? [];
  const activeOutput =
    outputDevices.find((d) => d.isDefault) ?? outputDevices[0] ?? null;
  const activeInput =
    inputDevices.find((d) => d.isDefault) ?? inputDevices[0] ?? null;
  const media = mixer?.media ?? null;

  const pickerDevices: AudioDeviceInfo[] =
    pickerFlow === "render"
      ? outputDevices
      : pickerFlow === "capture"
        ? inputDevices
        : [];

  if (typeof window !== "undefined" && window.PocketDeckAndroid) {
    const controlsDisabled = !connected || !mixer;
    const renderChannel = (target: "output" | "mic") => {
      const isMic = target === "mic";
      const key = isMic ? "master-mic" : "master-out";
      const localVal = localPct[key];
      const muted = Boolean(isMic ? mixer?.micMuted : mixer?.masterMuted);
      const sendVol = (vol: number) => onMasterChange(target, vol, undefined, true);
      const title = isMic ? "Microphone" : "Master output";
      const activeDev = isMic ? activeInput : activeOutput;
      const devList = isMic ? inputDevices : outputDevices;

      return (
        <div className="pd-channel">
          <button
            type="button"
            className="pd-device"
            aria-haspopup="dialog"
            aria-label={`${isMic ? "Input device" : "Output device"}${activeDev ? `, ${activeDev.name}` : ""}`}
            disabled={controlsDisabled || devList.length === 0}
            onClick={() => {
              onHaptic(8);
              setPickerFlow(isMic ? "capture" : "render");
            }}
          >
            <span className="pd-copy">
              <strong>{title}</strong>
              <small key={activeDev?.id}>
                {activeDev?.name ||
                  (connected
                    ? isMic
                      ? "Default recording"
                      : "Default playback"
                    : "Offline")}
              </small>
            </span>
            <AndroidIcon name="right" size={19} />
          </button>

          <MixerStripRow
            studio
            sliderKey={key}
            label={title}
            icon={isMic ? "mic" : "volume"}
            volume={
              localVal === undefined
                ? (isMic ? mixer?.micVolume : mixer?.masterVolume) ?? 0
                : localVal / 100
            }
            muted={muted}
            disabled={controlsDisabled}
            onDragStart={beginDrag}
            onDragChange={(k, pct) => {
              setLocalPct((prev) => ({ ...prev, [k]: pct }));
              scheduleThrottled(k, () => sendVol(pct / 100));
            }}
            onDragEnd={(k, pct) => endDrag(k, pct, sendVol)}
            onMuteToggle={() => {
              onHaptic(9);
              onMasterChange(target, undefined, !muted);
            }}
          />
        </div>
      );
    };

    return (
      <main className="pd-mixer" aria-label="Sound mixer">
        <div className="pd-mixscroll">
          <div className="pd-mixbody">
            {mixerError && (
              <div className="pd-alert" role="alert">
                <span>{mixerError}</span>
                <button
                  aria-label="Dismiss audio error"
                  type="button"
                  className="pd-icon"
                  onClick={onClearError}
                >
                  <AndroidIcon name="close" />
                </button>
              </div>
            )}

            <section className="pd-io" aria-label="Audio devices">
              {renderChannel("output")}
              {renderChannel("mic")}
            </section>

            <section className="pd-sessions">
              <div className="pd-line">
                <h2>App volumes</h2>
                <small>
                  {connected
                    ? mixer
                      ? `${mixer.sessions.length} active`
                      : "Syncing…"
                    : "Offline"}
                </small>
              </div>

              {!mixer || mixer.sessions.length === 0 ? (
                <div className="pd-noaudio" role="status">
                  <AndroidIcon name="mixer" size={26} />
                  <span>
                    {connected
                      ? mixer
                        ? "No active apps"
                        : "Getting audio levels…"
                      : "Reconnect to your PC to control audio."}
                  </span>
                  {connected && mixer && (
                    <small>
                      Apps appear here when they play audio on your PC.
                    </small>
                  )}
                </div>
              ) : (
                mixer.sessions.map((sess) => {
                  const localVal = localPct[sess.id];
                  const sendVol = (vol: number) =>
                    onAppVolume(sess.id, sess.pid, vol, true);
                  return (
                    <div key={sess.id} className="pd-channel pd-session">
                      <div className="pd-session-label">
                        <DeckIcon name={appIconForSession(sess.exeName)} size={19} />
                        <strong title={sess.exeName}>{sess.name}</strong>
                      </div>
                      <MixerStripRow
                        studio
                        sliderKey={sess.id}
                        label={sess.name}
                        icon="volume"
                        volume={localVal === undefined ? sess.volume : localVal / 100}
                        muted={sess.muted}
                        disabled={controlsDisabled}
                        onDragStart={beginDrag}
                        onDragChange={(k, pct) => {
                          setLocalPct((prev) => ({ ...prev, [k]: pct }));
                          scheduleThrottled(k, () => sendVol(pct / 100));
                        }}
                        onDragEnd={(k, pct) => endDrag(k, pct, sendVol)}
                        onMuteToggle={() => {
                          onHaptic(9);
                          onAppMute(sess.id, sess.pid, !sess.muted);
                        }}
                      />
                    </div>
                  );
                })
              )}
            </section>

            {onRequestDiscordMixer && onDiscordUserVolume && onDiscordUserMute && (
              <section className="pd-sessions pd-discord-section">
                <button
                  type="button"
                  className="pd-device pd-discord-toggle"
                  aria-expanded={discordOpen}
                  disabled={!connected}
                  onClick={() => {
                    onHaptic(8);
                    setDiscordOpen((v) => !v);
                  }}
                >
                  <span className="pd-copy">
                    <strong>Voice / Discord</strong>
                    <small>
                      {discordOpen
                        ? discordMixer?.authorized
                          ? discordMixer.channelName || "Discord Voice"
                          : discordMixer?.fallbackMode
                            ? "Windows Core Audio fallback"
                            : "Loading voice sessions…"
                        : discordMixer && discordMixer.participants.length > 0
                          ? `${discordMixer.participants.length} active`
                          : "Tap to manage per-user volume"}
                    </small>
                  </span>
                  <AndroidIcon name={discordOpen ? "down" : "right"} size={19} />
                </button>

                {discordOpen && (
                  <div className="pd-discord-list">
                    {!discordMixer || discordMixer.participants.length === 0 ? (
                      <div className="pd-noaudio" role="status">
                        <AndroidIcon name="mic" size={24} />
                        <span>
                          {discordMixer?.statusMessage ||
                            "No active voice participants right now."}
                        </span>
                      </div>
                    ) : (
                      discordMixer.participants.map((p) => {
                        const maxVol = p.provider === "discord" ? 200 : 100;
                        const sKey = `dc:${p.provider}:${p.userId}`;
                        const localVal = localPct[sKey];
                        const volPct = localVal === undefined ? p.volumePercent : localVal;
                        return (
                          <div key={sKey} className="pd-channel pd-session">
                            <div className="pd-session-label">
                              <DeckIcon name="message" size={18} />
                              <strong>{p.displayName}</strong>
                            </div>
                            <MixerStripRow
                              studio
                              sliderKey={sKey}
                              label={p.displayName}
                              icon="mic"
                              maxPct={maxVol}
                              volume={volPct / 100}
                              muted={p.muted}
                              disabled={!connected}
                              onDragStart={beginDrag}
                              onDragChange={(k, pct) => {
                                setLocalPct((prev) => ({ ...prev, [k]: pct }));
                                scheduleThrottled(k, () =>
                                  onDiscordUserVolume(p.provider, p.userId, pct),
                                );
                              }}
                              onDragEnd={(k, pct) =>
                                endDrag(
                                  k,
                                  pct,
                                  (v) =>
                                    onDiscordUserVolume(
                                      p.provider,
                                      p.userId,
                                      Math.round(v * 100),
                                    ),
                                  maxVol,
                                )
                              }
                              onMuteToggle={() => {
                                onHaptic(9);
                                onDiscordUserMute(
                                  p.provider,
                                  p.userId,
                                  !p.muted,
                                  p.deafened,
                                );
                              }}
                            />
                          </div>
                        );
                      })
                    )}
                  </div>
                )}
              </section>
            )}
          </div>
        </div>

        <section aria-label="Media" className="pd-media">
          <div className="pd-transport">
            <div className="pd-media-art">
              <AndroidIcon name="music" size={21} />
            </div>
            <div
              className="pd-copy"
              key={JSON.stringify([media?.title, media?.artist])}
            >
              <strong>{media?.title || "Nothing playing"}</strong>
              <small>
                {media?.artist ||
                  media?.appName ||
                  (connected ? "No active media session" : "PC disconnected")}
              </small>
            </div>
            {(["prev", "play_pause", "next"] as const).map((cmd) => (
              <button
                key={cmd}
                type="button"
                className="pd-icon"
                data-command={cmd}
                data-main={cmd === "play_pause"}
                disabled={!connected}
                aria-label={
                  cmd === "prev"
                    ? "Previous track"
                    : cmd === "next"
                      ? "Next track"
                      : media?.isPlaying
                        ? "Pause media"
                        : "Play media"
                }
                onClick={() => {
                  onHaptic(8);
                  onMediaControl(cmd);
                }}
              >
                {cmd === "play_pause" ? (
                  <span
                    className="pd-play-shape"
                    data-playing={Boolean(media?.isPlaying)}
                    aria-hidden="true"
                  />
                ) : (
                  <DeckIcon name={cmd} size={21} />
                )}
              </button>
            ))}
          </div>
        </section>

        <AndroidSheetHost>
          {pickerFlow && (
            <AndroidSheet
              title={pickerFlow === "render" ? "Output device" : "Input device"}
              close={() => setPickerFlow(null)}
            >
              <div
                className="pd-picker"
                role="group"
                aria-label="Available devices"
              >
                {pickerDevices.length === 0 ? (
                  <p>No devices available.</p>
                ) : (
                  pickerDevices.map((dev) => (
                    <button
                      key={dev.id}
                      className="pd-menu-row"
                      aria-pressed={dev.isDefault}
                      type="button"
                      disabled={!connected}
                      onClick={() => {
                        onHaptic(10);
                        if (!dev.isDefault) {
                          onSelectDevice(dev.id, pickerFlow);
                        }
                        setPickerFlow(null);
                      }}
                    >
                      <AndroidIcon
                        name={pickerFlow === "render" ? "speaker" : "mic"}
                      />
                      <span>{dev.name}</span>
                      {dev.isDefault && <AndroidIcon name="check" size={21} />}
                    </button>
                  ))
                )}
              </div>
              <button
                type="button"
                className="pd-done"
                onClick={() => setPickerFlow(null)}
              >
                Done
              </button>
            </AndroidSheet>
          )}
        </AndroidSheetHost>
      </main>
    );
  }

  return (
    <section className="mixer-page" aria-label="Windows Audio Mixer">
      <div className="mixer-scroll">
        {/* AUDIO DEVICES */}
        <div className="hw-group">
          <h2 className="hw-section-header">AUDIO DEVICES</h2>
          <div className="hw-card device-switch-grid">
            <button
              type="button"
              className="device-switch-btn"
              disabled={!connected || outputDevices.length === 0}
              onClick={() => {
                onHaptic(8);
                setPickerFlow("render");
              }}
            >
              <span className="device-switch-top">
                <DeckIcon name="volume" size={14} />
                <span className="device-switch-label">OUTPUT</span>
              </span>
              <span className="device-switch-name">
                {activeOutput?.name ?? (connected ? "Default Output" : "Offline")}
              </span>
            </button>

            <button
              type="button"
              className="device-switch-btn"
              disabled={!connected || inputDevices.length === 0}
              onClick={() => {
                onHaptic(8);
                setPickerFlow("capture");
              }}
            >
              <span className="device-switch-top">
                <DeckIcon name="mic" size={14} />
                <span className="device-switch-label">INPUT</span>
              </span>
              <span className="device-switch-name">
                {activeInput?.name ?? (connected ? "Default Input" : "Offline")}
              </span>
            </button>
          </div>
          {mixerError && (
            <div className="hw-error-banner" role="alert">
              <span className="hw-error-text">{mixerError}</span>
              <button
                type="button"
                className="hw-error-dismiss"
                aria-label="Dismiss audio error"
                onClick={onClearError}
              >
                <DeckIcon name="x" size={14} />
              </button>
            </div>
          )}
        </div>

        {/* MASTER & APP VOLUMES */}
        <div className="hw-group">
          <div className="hw-section-row">
            <h2 className="hw-section-header">APP VOLUMES</h2>
            <span className="hw-section-meta skeleton-inline">
              {!mixer && <span className="spinner" style={{ width: 12, height: 12 }} aria-hidden="true" />}
              {mixer ? `${mixer.sessions.length} active` : "Syncing…"}
            </span>
          </div>
          <div className="hw-card mixer-strip-list">
            <MixerStripRow
              sliderKey="master-out"
              label="Master Output"
              subtitle={activeOutput?.name ?? "Default playback"}
              icon="volume"
              volume={
                localPct["master-out"] !== undefined
                  ? localPct["master-out"] / 100
                  : (mixer?.masterVolume ?? 1)
              }
              muted={Boolean(mixer?.masterMuted)}
              disabled={!connected}
              onDragStart={beginDrag}
              onDragChange={(key, pct) => {
                setLocalPct((prev) => ({ ...prev, [key]: pct }));
                scheduleThrottled(key, () =>
                  onMasterChange("output", pct / 100, undefined, true),
                );
              }}
              onDragEnd={(key, pct) =>
                endDrag(key, pct, (v) => onMasterChange("output", v, undefined, true))
              }
              onMuteToggle={() => {
                onHaptic(10);
                onMasterChange("output", undefined, !mixer?.masterMuted);
              }}
            />
            <MixerStripRow
              sliderKey="master-mic"
              label="Microphone"
              subtitle={activeInput?.name ?? "Default recording"}
              icon="mic"
              volume={
                localPct["master-mic"] !== undefined
                  ? localPct["master-mic"] / 100
                  : (mixer?.micVolume ?? 1)
              }
              muted={Boolean(mixer?.micMuted)}
              disabled={!connected}
              accent="#30d158"
              onDragStart={beginDrag}
              onDragChange={(key, pct) => {
                setLocalPct((prev) => ({ ...prev, [key]: pct }));
                scheduleThrottled(key, () =>
                  onMasterChange("mic", pct / 100, undefined, true),
                );
              }}
              onDragEnd={(key, pct) =>
                endDrag(key, pct, (v) => onMasterChange("mic", v, undefined, true))
              }
              onMuteToggle={() => {
                onHaptic(10);
                onMasterChange("mic", undefined, !mixer?.micMuted);
              }}
            />

            {!mixer ? (
              <div role="status" aria-label="Loading Windows audio sessions">
                {[0, 1].map((i) => (
                  <div key={i} className="skeleton-row" style={{ borderTop: "1px solid #252830" }} aria-hidden="true">
                    <span className="skeleton skeleton-line" />
                    <span className="skeleton skeleton-line short" />
                  </div>
                ))}
              </div>
            ) : mixer.sessions.length === 0 ? (
              <p className="mixer-empty">No active app audio sessions.</p>
            ) : (
              mixer.sessions.map((sess) => (
                <MixerStripRow
                  key={sess.id}
                  sliderKey={sess.id}
                  label={sess.name}
                  subtitle={sess.exeName}
                  icon={appIconForSession(sess.exeName)}
                  volume={
                    localPct[sess.id] !== undefined
                      ? localPct[sess.id] / 100
                      : sess.volume
                  }
                  muted={sess.muted}
                  disabled={!connected}
                  onDragStart={beginDrag}
                  onDragChange={(key, pct) => {
                    setLocalPct((prev) => ({ ...prev, [key]: pct }));
                    scheduleThrottled(key, () =>
                      onAppVolume(sess.id, sess.pid, pct / 100, true),
                    );
                  }}
                  onDragEnd={(key, pct) =>
                    endDrag(key, pct, (v) => onAppVolume(sess.id, sess.pid, v, true))
                  }
                  onMuteToggle={() => {
                    onHaptic(10);
                    onAppMute(sess.id, sess.pid, !sess.muted);
                  }}
                />
              ))
            )}
          </div>
        </div>

        {/* VOICE / DISCORD */}
        {onRequestDiscordMixer && onDiscordUserVolume && onDiscordUserMute && (
          <div className="hw-group">
            <div className="hw-section-row">
              <h2 className="hw-section-header">VOICE / DISCORD</h2>
              <button
                type="button"
                className="pair-inline-btn"
                aria-expanded={discordOpen}
                disabled={!connected}
                onClick={() => {
                  onHaptic(8);
                  setDiscordOpen((v) => !v);
                }}
              >
                {discordOpen ? "Hide" : "Show"}
              </button>
            </div>
            {discordOpen && (
              <div className="hw-card mixer-strip-list">
                {!discordMixer || discordMixer.participants.length === 0 ? (
                  <p className="mixer-empty">
                    {discordMixer?.statusMessage ||
                      "No active voice or Discord sessions right now."}
                  </p>
                ) : (
                  discordMixer.participants.map((p) => {
                    const maxVol = p.provider === "discord" ? 200 : 100;
                    const sKey = `dc:${p.provider}:${p.userId}`;
                    const localVal = localPct[sKey];
                    const volPct = localVal === undefined ? p.volumePercent : localVal;
                    return (
                      <MixerStripRow
                        key={sKey}
                        sliderKey={sKey}
                        label={p.displayName}
                        subtitle={
                          p.provider === "discord"
                            ? discordMixer.channelName || "Discord Voice"
                            : "Core Audio fallback"
                        }
                        icon="message"
                        maxPct={maxVol}
                        volume={volPct / 100}
                        muted={p.muted}
                        disabled={!connected}
                        onDragStart={beginDrag}
                        onDragChange={(k, pct) => {
                          setLocalPct((prev) => ({ ...prev, [k]: pct }));
                          scheduleThrottled(k, () =>
                            onDiscordUserVolume(p.provider, p.userId, pct),
                          );
                        }}
                        onDragEnd={(k, pct) =>
                          endDrag(
                            k,
                            pct,
                            (v) =>
                              onDiscordUserVolume(
                                p.provider,
                                p.userId,
                                Math.round(v * 100),
                              ),
                            maxVol,
                          )
                        }
                        onMuteToggle={() => {
                          onHaptic(10);
                          onDiscordUserMute(
                            p.provider,
                            p.userId,
                            !p.muted,
                            p.deafened,
                          );
                        }}
                      />
                    );
                  })
                )}
              </div>
            )}
          </div>
        )}

        {/* MEDIA */}
        <div className="hw-group">
          <h2 className="hw-section-header">MEDIA</h2>
          <div className="hw-card media-strip">
            <div className="media-strip-meta">
              <strong className="media-strip-title">
                {media?.title || "Nothing playing"}
              </strong>
              <span className="media-strip-artist">
                {media?.artist ||
                  (connected ? "No active media session" : "Host disconnected")}
              </span>
            </div>
            <div className="media-strip-controls">
              <button
                type="button"
                className="media-ctrl-btn"
                disabled={!connected}
                aria-label="Previous track"
                onClick={() => {
                  onHaptic(8);
                  onMediaControl("prev");
                }}
              >
                <DeckIcon name="prev" size={16} />
              </button>
              <button
                type="button"
                className="media-ctrl-btn primary"
                disabled={!connected}
                aria-label={media?.isPlaying ? "Pause media" : "Play media"}
                onClick={() => {
                  onHaptic(10);
                  onMediaControl("play_pause");
                }}
              >
                <DeckIcon name={media?.isPlaying ? "pause" : "play"} size={17} />
              </button>
              <button
                type="button"
                className="media-ctrl-btn"
                disabled={!connected}
                aria-label="Next track"
                onClick={() => {
                  onHaptic(8);
                  onMediaControl("next");
                }}
              >
                <DeckIcon name="next" size={16} />
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Tap-to-switch Audio Device Bottom Sheet */}
      {pickerFlow && (
        <div
          className="device-sheet-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={
            pickerFlow === "render"
              ? "Select output device"
              : "Select input device"
          }
          onClick={() => setPickerFlow(null)}
        >
          <div
            className="device-sheet"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="device-sheet-head">
              <strong>
                {pickerFlow === "render" ? "Output Device" : "Input Device"}
              </strong>
              <button
                type="button"
                className="device-sheet-close"
                onClick={() => setPickerFlow(null)}
              >
                Done
              </button>
            </div>
            <div className="device-sheet-list">
              {pickerDevices.length === 0 ? (
                <p className="mixer-empty">No active devices found.</p>
              ) : (
                pickerDevices.map((dev) => (
                  <button
                    key={dev.id}
                    type="button"
                    className={`device-option${dev.isDefault ? " is-default" : ""}`}
                    onClick={() => {
                      onHaptic(10);
                      onSelectDevice(dev.id, pickerFlow);
                      setPickerFlow(null);
                    }}
                  >
                    <DeckIcon
                      name={pickerFlow === "render" ? "volume" : "mic"}
                      size={16}
                    />
                    <span className="device-option-name">{dev.name}</span>
                    {dev.isDefault && (
                      <span className="device-option-check" aria-label="Active">
                        <DeckIcon name="check" size={15} />
                      </span>
                    )}
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function MixerStripRow({
  studio = false,
  sliderKey,
  label,
  subtitle,
  icon,
  volume,
  muted,
  disabled,
  accent,
  maxPct = 100,
  onDragStart,
  onDragChange,
  onDragEnd,
  onMuteToggle,
}: {
  studio?: boolean;
  sliderKey: string;
  label: string;
  subtitle?: string;
  icon: string;
  volume: number;
  muted: boolean;
  disabled: boolean;
  accent?: string;
  maxPct?: number;
  onDragStart: (key: string) => void;
  onDragChange: (key: string, pct: number) => void;
  onDragEnd: (key: string, pct: number) => void;
  onMuteToggle: () => void;
}) {
  const pct = Math.round(Math.max(0, Math.min(maxPct, volume * 100)));
  const fillPct = maxPct > 0 ? Math.min(100, Math.max(0, (pct / maxPct) * 100)) : 0;
  const currentPctRef = useRef<number>(pct);
  currentPctRef.current = pct;
  const activeRef = useRef<boolean>(false);

  const fillColor = muted ? "var(--red, #ff453a)" : (accent ?? "var(--accent, #3b82f6)");

  const handleRelease = (fallbackVal?: number) => {
    if (!activeRef.current) return;
    activeRef.current = false;
    onDragEnd(sliderKey, fallbackVal ?? currentPctRef.current);
  };

  const rangeEl = (
    <input
      type="range"
      className={studio ? "pd-range" : "mixer-slider"}
      aria-valuetext={`${pct}%`}
      min={0}
      max={maxPct}
      step={1}
      value={pct}
      disabled={disabled}
      aria-label={`${label} volume`}
      onPointerDown={() => {
        activeRef.current = true;
        onDragStart(sliderKey);
      }}
      onTouchStart={() => {
        activeRef.current = true;
        onDragStart(sliderKey);
      }}
      onChange={(e) => {
        const val = Number(e.target.value);
        currentPctRef.current = val;
        if (activeRef.current) {
          onDragChange(sliderKey, val);
        } else {
          // Keyboard/accessibility or post-release synthetic change: send and lock cleanly.
          onDragEnd(sliderKey, val);
        }
      }}
      onPointerUp={(e) => handleRelease(Number(e.currentTarget.value))}
      onPointerCancel={() => handleRelease()}
      onTouchEnd={(e) => handleRelease(Number(e.currentTarget.value))}
      onTouchCancel={() => handleRelease()}
      onKeyUp={(e) => handleRelease(Number(e.currentTarget.value))}
      onBlur={() => handleRelease()}
    />
  );

  if (studio) {
    return (
      <div
        className="pd-fader"
        data-muted={muted}
        style={{ "--pct": `${fillPct}%` } as CSSProperties}
      >
        <button
          className="pd-icon"
          type="button"
          disabled={disabled}
          aria-pressed={muted}
          aria-label={`${muted ? "Unmute " : "Mute "}${label}`}
          onClick={onMuteToggle}
        >
          <AndroidIcon
            key={muted ? "off" : "on"}
            name={
              icon === "mic"
                ? muted
                  ? "micOff"
                  : "mic"
                : muted
                  ? "quiet"
                  : "speaker"
            }
            size={21}
          />
        </button>
        {rangeEl}
        <span className="pd-percent">{pct}%</span>
      </div>
    );
  }

  return (
    <div className={`mixer-strip${muted ? " is-muted" : ""}`}>
      <div className="mixer-strip-head">
        <span className="mixer-strip-icon" aria-hidden="true">
          <DeckIcon name={icon} size={15} />
        </span>
        <div className="mixer-strip-meta">
          <strong>{label}</strong>
          {subtitle && <span>{subtitle}</span>}
        </div>
        <span className="mixer-strip-pct">{muted ? "MUTE" : `${pct}%`}</span>
        <button
          type="button"
          className={`mixer-strip-mute${muted ? " active" : ""}`}
          disabled={disabled}
          aria-pressed={muted}
          aria-label={muted ? `Unmute ${label}` : `Mute ${label}`}
          onClick={onMuteToggle}
        >
          <DeckIcon name={muted ? "mute" : icon === "mic" ? "mic" : "volume"} size={15} />
        </button>
      </div>
      <div
        className="mixer-slider-wrap"
        style={{ "--pct": `${fillPct}%`, "--fill": fillColor } as CSSProperties}
      >
        <div className="mixer-slider-track" aria-hidden="true">
          <div className="mixer-slider-fill" />
        </div>
        {rangeEl}
      </div>
    </div>
  );
}

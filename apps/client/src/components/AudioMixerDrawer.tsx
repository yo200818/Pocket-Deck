import { useRef } from "react";
import {
  DeckIcon,
  type AudioMixerStatePayload,
  type MediaControlCommand,
} from "@pocketdeck/protocol";

interface AudioMixerDrawerProps {
  mixer: AudioMixerStatePayload | null;
  connected: boolean;
  onMasterChange: (target: "output" | "mic", volume?: number, muted?: boolean) => void;
  onAppVolume: (id: string, pid: number, volume: number) => void;
  onAppMute: (id: string, pid: number, muted: boolean) => void;
  onMediaControl: (command: MediaControlCommand) => void;
  onHaptic: (ms?: number) => void;
}

export function AudioMixerDrawer({
  mixer,
  connected,
  onMasterChange,
  onAppVolume,
  onAppMute,
  onMediaControl,
  onHaptic,
}: AudioMixerDrawerProps) {
  const lastSendRef = useRef<Record<string, number>>({});

  const throttledSend = (key: string, fn: () => void) => {
    const now = performance.now();
    if (now - (lastSendRef.current[key] ?? 0) >= 35) {
      lastSendRef.current[key] = now;
      fn();
    }
  };

  const media = mixer?.media ?? null;

  return (
    <section className="mixer-page" aria-label="Windows Audio Mixer">
      <div className="mixer-scroll">
        {/* Now Playing / Media Controls */}
        <div className="mixer-card mixer-media-card">
          <div className="mixer-media-meta">
            <span className="mixer-media-badge">
              <DeckIcon name="music" size={14} />
              {media?.isPlaying ? "Now Playing" : "Media Controls"}
            </span>
            <strong className="mixer-track-title">
              {media?.title || "Nothing playing"}
            </strong>
            <span className="mixer-track-artist">
              {media?.artist ||
                (connected ? "Play music or video on your PC" : "Host disconnected")}
            </span>
          </div>
          <div className="mixer-media-btns">
            <button
              type="button"
              className="mixer-media-btn"
              disabled={!connected}
              aria-label="Previous track"
              onClick={() => {
                onHaptic(8);
                onMediaControl("prev");
              }}
            >
              <DeckIcon name="prev" size={18} />
            </button>
            <button
              type="button"
              className="mixer-media-btn primary"
              disabled={!connected}
              aria-label={media?.isPlaying ? "Pause media" : "Play media"}
              onClick={() => {
                onHaptic(10);
                onMediaControl("play_pause");
              }}
            >
              <DeckIcon name={media?.isPlaying ? "pause" : "play"} size={20} />
            </button>
            <button
              type="button"
              className="mixer-media-btn"
              disabled={!connected}
              aria-label="Next track"
              onClick={() => {
                onHaptic(8);
                onMediaControl("next");
              }}
            >
              <DeckIcon name="next" size={18} />
            </button>
          </div>
        </div>

        {/* Master Output & Mic */}
        <div className="mixer-card">
          <h2 className="mixer-heading">Master Channels</h2>
          <MixerChannelRow
            label="Master Output"
            icon={mixer?.masterMuted ? "mute" : "volume"}
            volume={mixer?.masterVolume ?? 1}
            muted={Boolean(mixer?.masterMuted)}
            disabled={!connected}
            onVolume={(v) =>
              throttledSend("master-out", () => onMasterChange("output", v, undefined))
            }
            onMuteToggle={() => {
              onHaptic(10);
              onMasterChange("output", undefined, !mixer?.masterMuted);
            }}
          />
          <MixerChannelRow
            label="Microphone"
            icon={mixer?.micMuted ? "mute" : "mic"}
            volume={mixer?.micVolume ?? 1}
            muted={Boolean(mixer?.micMuted)}
            disabled={!connected}
            accentOverride="#30d158"
            onVolume={(v) =>
              throttledSend("master-mic", () => onMasterChange("mic", v, undefined))
            }
            onMuteToggle={() => {
              onHaptic(10);
              onMasterChange("mic", undefined, !mixer?.micMuted);
            }}
          />
        </div>

        {/* Per-App Audio Sessions */}
        <div className="mixer-card">
          <div className="mixer-head-row">
            <h2 className="mixer-heading">App Mixer</h2>
            <span className="mixer-count">
              {mixer?.sessions.length ?? 0} active
            </span>
          </div>
          {!mixer ? (
            <p className="mixer-empty">Loading Windows audio sessions…</p>
          ) : mixer.sessions.length === 0 ? (
            <p className="mixer-empty">
              No active app audio sessions detected right now.
            </p>
          ) : (
            <div className="mixer-sessions">
              {mixer.sessions.map((sess) => (
                <MixerChannelRow
                  key={sess.id}
                  label={sess.name}
                  subtitle={sess.exeName}
                  icon={sess.muted ? "mute" : "volume"}
                  volume={sess.volume}
                  muted={sess.muted}
                  disabled={!connected}
                  onVolume={(v) =>
                    throttledSend(sess.id, () => onAppVolume(sess.id, sess.pid, v))
                  }
                  onMuteToggle={() => {
                    onHaptic(10);
                    onAppMute(sess.id, sess.pid, !sess.muted);
                  }}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function MixerChannelRow({
  label,
  subtitle,
  icon,
  volume,
  muted,
  disabled,
  accentOverride,
  onVolume,
  onMuteToggle,
}: {
  label: string;
  subtitle?: string;
  icon: string;
  volume: number;
  muted: boolean;
  disabled: boolean;
  accentOverride?: string;
  onVolume: (next: number) => void;
  onMuteToggle: () => void;
}) {
  const pct = Math.round(Math.max(0, Math.min(1, volume)) * 100);
  const fillColor = muted ? "#ff453a" : accentOverride ?? "var(--accent)";

  return (
    <div className={`mixer-row${muted ? " is-muted" : ""}`}>
      <div className="mixer-row-top">
        <div className="mixer-row-label">
          <strong>{label}</strong>
          {subtitle && <span>{subtitle}</span>}
        </div>
        <span className="mixer-pct">{muted ? "MUTE" : `${pct}%`}</span>
        <button
          type="button"
          className={`mixer-mute-btn${muted ? " active" : ""}`}
          disabled={disabled}
          aria-pressed={muted}
          aria-label={muted ? `Unmute ${label}` : `Mute ${label}`}
          onClick={onMuteToggle}
        >
          <DeckIcon name={icon} size={16} />
        </button>
      </div>
      <div className="mixer-slider-wrap">
        <div
          className="mixer-slider-track"
          aria-hidden="true"
        >
          <div
            className="mixer-slider-fill"
            style={{ width: `${pct}%`, background: fillColor }}
          />
        </div>
        <input
          type="range"
          className="mixer-slider"
          min={0}
          max={100}
          step={1}
          value={pct}
          disabled={disabled}
          aria-label={`${label} volume`}
          onChange={(e) => onVolume(Number(e.target.value) / 100)}
        />
      </div>
    </div>
  );
}

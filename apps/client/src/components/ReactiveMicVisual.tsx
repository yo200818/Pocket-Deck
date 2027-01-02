import type { CSSProperties } from "react";
import { DeckIcon, type MicLevelPayload } from "@pocketdeck/protocol";

interface ReactiveMicVisualProps {
  micLevel: MicLevelPayload | null;
  muted: boolean;
  size?: number;
  accent?: string;
}

/**
 * GPU-accelerated reactive microphone icon whose ring glow and scale respond
 * directly to live Windows Core Audio peak level (zero audio recording).
 * Stops pulsing immediately when muted.
 */
export function ReactiveMicVisual({
  micLevel,
  muted,
  size = 32,
  accent,
}: ReactiveMicVisualProps) {
  const isMuted = muted || Boolean(micLevel?.muted);
  const level = isMuted ? 0 : Math.min(1, Math.max(0, micLevel?.level ?? 0));
  const speaking = !isMuted && Boolean(micLevel?.speaking);
  const ringScale = 1 + level * 0.48;
  const iconScale = 1 + level * 0.14;
  const ringOpacity = speaking ? Math.min(0.88, 0.25 + level * 0.72) : 0;

  return (
    <span
      className={`reactive-mic-wrap${speaking ? " is-speaking" : ""}${isMuted ? " is-muted" : ""}`}
      aria-label={isMuted ? "Microphone muted" : speaking ? "Microphone active, speaking" : "Microphone ready"}
      style={
        {
          ...(accent && !isMuted ? { "--mic-active": accent } : {}),
          "--mic-ring-scale": ringScale.toFixed(3),
          "--mic-icon-scale": iconScale.toFixed(3),
          "--mic-ring-opacity": ringOpacity.toFixed(3),
        } as CSSProperties
      }
    >
      <span className="reactive-mic-ring" aria-hidden="true" />
      <span className="reactive-mic-icon">
        <DeckIcon name={isMuted ? "mute" : "mic"} size={size} />
      </span>
    </span>
  );
}

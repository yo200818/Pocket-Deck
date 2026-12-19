import { useCallback, useEffect, useRef, useState } from "react";

export type WakeLockMode = "android" | "wakelock" | "video" | "off";

const KEEP_AWAKE_STORAGE_KEY = "pocketdeck:keep_awake:v1";

function loadKeepAwakePreference(): boolean {
  try {
    const raw = window.localStorage.getItem(KEEP_AWAKE_STORAGE_KEY);
    if (raw === "false") return false;
    return true;
  } catch {
    return true;
  }
}

function persistKeepAwakePreference(value: boolean): void {
  try {
    window.localStorage.setItem(KEEP_AWAKE_STORAGE_KEY, value ? "true" : "false");
  } catch {
    // Ignore storage errors.
  }
}

function getAndroidBridge():
  | { setKeepScreenOn?: (enabled: boolean) => boolean }
  | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window as Window & {
      PocketDeckAndroid?: { setKeepScreenOn?: (enabled: boolean) => boolean };
    }
  ).PocketDeckAndroid;
}

export interface WakeLockState {
  supported: boolean;
  active: boolean;
  enabled: boolean;
  mode: WakeLockMode;
  setKeepAwake: (next: boolean) => Promise<void>;
  toggle: () => Promise<void>;
  retry: () => Promise<void>;
  ensureFromGesture: () => void;
}

/**
 * Generates a tiny silent 2x2 MediaStream from an offscreen canvas so mobile
 * browsers over plain LAN `http://` (where `navigator.wakeLock` is unavailable)
 * keep the screen awake via a muted looping `<video>` element.
 */
function createSilentCanvasStream(): {
  stream: MediaStream | null;
  stop: () => void;
} {
  if (typeof document === "undefined") {
    return { stream: null, stop: () => {} };
  }
  const canvas = document.createElement("canvas");
  canvas.width = 2;
  canvas.height = 2;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return { stream: null, stop: () => {} };
  }

  let tick = false;
  const drawFrame = () => {
    tick = !tick;
    ctx.fillStyle = tick ? "#090b10" : "#0a0c12";
    ctx.fillRect(0, 0, 2, 2);
  };
  drawFrame();

  const captureFn =
    (canvas as HTMLCanvasElement & { captureStream?: (fps?: number) => MediaStream })
      .captureStream ||
    (
      canvas as HTMLCanvasElement & {
        mozCaptureStream?: (fps?: number) => MediaStream;
      }
    ).mozCaptureStream;

  if (typeof captureFn !== "function") {
    return { stream: null, stop: () => {} };
  }

  try {
    const stream = captureFn.call(canvas, 1);
    const intervalId = window.setInterval(drawFrame, 12000);
    return {
      stream,
      stop: () => {
        window.clearInterval(intervalId);
        for (const track of stream.getTracks()) {
          track.stop();
        }
      },
    };
  } catch {
    return { stream: null, stop: () => {} };
  }
}

/**
 * Keeps mobile screens awake while `connected` is true and the page is visible.
 * Uses `navigator.wakeLock` in secure contexts (HTTPS / localhost / Tauri) and
 * automatically falls back to a lightweight silent looping `<video>` on LAN `http://`.
 */
export function useWakeLock(connected: boolean): WakeLockState {
  const androidKeepScreenOnSupported = Boolean(
    getAndroidBridge()?.setKeepScreenOn,
  );
  const nativeWakeLockSupported =
    typeof navigator !== "undefined" &&
    "wakeLock" in navigator &&
    Boolean(navigator.wakeLock);
  const videoFallbackSupported =
    typeof document !== "undefined" &&
    typeof HTMLVideoElement !== "undefined";
  const supported =
    androidKeepScreenOnSupported ||
    nativeWakeLockSupported ||
    videoFallbackSupported;

  const [enabled, setEnabled] = useState(loadKeepAwakePreference);
  const [active, setActive] = useState(false);
  const [mode, setMode] = useState<WakeLockMode>("off");

  const sentinelRef = useRef<WakeLockSentinel | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamStopRef = useRef<(() => void) | null>(null);
  const enabledRef = useRef(enabled);
  const connectedRef = useRef(connected);
  enabledRef.current = enabled;
  connectedRef.current = connected;

  const stopVideoFallback = useCallback(() => {
    const video = videoRef.current;
    if (video) {
      try {
        video.pause();
        video.srcObject = null;
        video.removeAttribute("src");
        video.remove();
      } catch {
        // Ignore cleanup errors.
      }
      videoRef.current = null;
    }
    if (streamStopRef.current) {
      streamStopRef.current();
      streamStopRef.current = null;
    }
  }, []);

  const release = useCallback(async () => {
    const sentinel = sentinelRef.current;
    sentinelRef.current = null;
    stopVideoFallback();
    try {
      getAndroidBridge()?.setKeepScreenOn?.(false);
    } catch {
      // Ignore Android bridge errors.
    }
    setActive(false);
    setMode("off");
    if (sentinel) {
      try {
        await sentinel.release();
      } catch {
        // Ignore already-released sentinel errors.
      }
    }
  }, [stopVideoFallback]);

  const startVideoFallback = useCallback(async (): Promise<boolean> => {
    if (!videoFallbackSupported || !enabledRef.current || !connectedRef.current) {
      return false;
    }
    if (document.visibilityState !== "visible") {
      return false;
    }

    if (videoRef.current && !videoRef.current.paused) {
      setActive(true);
      setMode("video");
      return true;
    }

    let video = videoRef.current;
    if (!video) {
      const { stream, stop } = createSilentCanvasStream();
      if (!stream) {
        return false;
      }
      video = document.createElement("video");
      video.muted = true;
      video.defaultMuted = true;
      video.playsInline = true;
      video.loop = true;
      video.setAttribute("muted", "");
      video.setAttribute("playsinline", "");
      video.setAttribute("webkit-playsinline", "");
      video.setAttribute("aria-hidden", "true");
      video.style.position = "fixed";
      video.style.width = "1px";
      video.style.height = "1px";
      video.style.opacity = "0.001";
      video.style.pointerEvents = "none";
      video.style.bottom = "0";
      video.style.right = "0";
      video.srcObject = stream;
      document.body.appendChild(video);
      videoRef.current = video;
      streamStopRef.current = stop;
    }

    try {
      await video.play();
      if (!enabledRef.current || !connectedRef.current) {
        stopVideoFallback();
        return false;
      }
      setActive(true);
      setMode("video");
      return true;
    } catch {
      // Autoplay on LAN HTTP typically requires a user gesture first.
      setActive(false);
      setMode("off");
      return false;
    }
  }, [stopVideoFallback, videoFallbackSupported]);

  const acquire = useCallback(async () => {
    if (!supported || !enabledRef.current || !connectedRef.current) {
      return;
    }
    if (document.visibilityState !== "visible") {
      return;
    }
    const androidBridge = getAndroidBridge();
    if (androidBridge?.setKeepScreenOn) {
      try {
        androidBridge.setKeepScreenOn(true);
        stopVideoFallback();
        setActive(true);
        setMode("android");
        return;
      } catch {
        // Fall through to Web WakeLock / video fallback.
      }
    }
    if (sentinelRef.current && !sentinelRef.current.released) {
      setActive(true);
      setMode("wakelock");
      return;
    }

    if (nativeWakeLockSupported) {
      try {
        const sentinel = await navigator.wakeLock.request("screen");
        if (!enabledRef.current || !connectedRef.current) {
          await sentinel.release();
          return;
        }
        stopVideoFallback();
        sentinelRef.current = sentinel;
        setActive(true);
        setMode("wakelock");
        sentinel.addEventListener("release", () => {
          if (sentinelRef.current === sentinel) {
            sentinelRef.current = null;
            if (!videoRef.current || videoRef.current.paused) {
              setActive(false);
              setMode("off");
            }
          }
        });
        return;
      } catch {
        sentinelRef.current = null;
      }
    }

    await startVideoFallback();
  }, [
    nativeWakeLockSupported,
    startVideoFallback,
    stopVideoFallback,
    supported,
  ]);

  const ensureFromGesture = useCallback(() => {
    if (!enabledRef.current || !connectedRef.current) return;
    if (getAndroidBridge()?.setKeepScreenOn) {
      void acquire();
      return;
    }
    if (sentinelRef.current && !sentinelRef.current.released) return;
    if (videoRef.current && !videoRef.current.paused) return;
    void acquire();
  }, [acquire]);

  useEffect(() => {
    if (connected && enabled) {
      void acquire();
    } else {
      void release();
    }
  }, [acquire, connected, enabled, release]);

  useEffect(() => {
    const handleResume = () => {
      if (
        document.visibilityState === "visible" &&
        connectedRef.current &&
        enabledRef.current
      ) {
        void acquire();
      }
    };

    document.addEventListener("visibilitychange", handleResume);
    window.addEventListener("pageshow", handleResume);
    return () => {
      document.removeEventListener("visibilitychange", handleResume);
      window.removeEventListener("pageshow", handleResume);
      void release();
    };
  }, [acquire, release]);

  const setKeepAwake = useCallback(
    async (next: boolean) => {
      enabledRef.current = next;
      setEnabled(next);
      persistKeepAwakePreference(next);
      if (next) {
        await acquire();
      } else {
        await release();
      }
    },
    [acquire, release],
  );

  const toggle = useCallback(async () => {
    await setKeepAwake(!enabledRef.current);
  }, [setKeepAwake]);

  return {
    supported,
    active,
    enabled,
    mode,
    setKeepAwake,
    toggle,
    retry: acquire,
    ensureFromGesture,
  };
}

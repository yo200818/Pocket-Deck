import { useCallback, useEffect, useRef, useState } from "react";
import {
  PROTOCOL_VERSION,
  applyConfigPatch,
  type ActionRequestPayload,
  type ActionResultPayload,
  type ActiveAppThemePayload,
  type AudioDataFlow,
  type AudioMixerStatePayload,
  type ButtonStateEntry,
  type ButtonStatePayload,
  type ConfigPatchPayload,
  type ConfigSnapshotPayload,
  type DeckConfig,
  type ErrorPayload,
  type HostStatePayload,
  type MediaControlCommand,
  type MessageType,
  type ObsLiveState,
  type PairRequestPayload,
  type PairResultPayload,
  type ProtocolEnvelope,
  type SyncCheckRequestPayload,
  type SyncCheckResponsePayload,
  type SystemTelemetryPayload,
} from "@pocketdeck/protocol";

export type ConnectionState = "connecting" | "connected" | "disconnected";
export type PairingState = "checking" | "needs_pin" | "pairing" | "paired";

export interface ButtonFeedback {
  status: "pending" | "succeeded" | "failed" | "rejected";
  message: string;
  updatedAt: number;
}

interface StoredDeviceAuth {
  device_id: string;
  device_token: string;
  device_name: string;
}

const CONFIG_STORAGE_KEY = "pocketdeck:config_cache:v3";
const DEVICE_AUTH_STORAGE_KEY = "pocketdeck:device_auth:v2";
const HOST_STORAGE_KEY = "pocketdeck:host_address:v1";
const DEFAULT_HOST_PORT = "9420";
const SYNC_WATCHDOG_MS = 1500;
const HEARTBEAT_INTERVAL_MS = 20000;
const RESUME_DEBOUNCE_MS = 200;

export function isTauriShell(): boolean {
  if (typeof window === "undefined") return false;
  return (
    "__TAURI_INTERNALS__" in window ||
    window.location.protocol === "tauri:" ||
    window.location.hostname === "tauri.localhost"
  );
}

export function parseHostInput(
  raw: string,
): { host: string; hostname: string; port: string; pin: string | null } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  try {
    const withScheme = /^[a-z]+:\/\//i.test(trimmed)
      ? trimmed
      : `http://${trimmed}`;
    const url = new URL(withScheme);
    const rawHostname = url.hostname.trim();
    const hostname =
      rawHostname.startsWith("[") && rawHostname.endsWith("]")
        ? rawHostname.slice(1, -1)
        : rawHostname;
    if (!hostname || /\s/.test(hostname)) {
      return null;
    }
    const port = url.port || DEFAULT_HOST_PORT;
    const host = hostname.includes(":")
      ? `[${hostname}]:${port}`
      : `${hostname}:${port}`;
    const rawPin = url.searchParams.get("pin")?.trim() ?? "";
    const pin = /^\d{6}$/.test(rawPin) ? rawPin : null;
    return { host, hostname, port, pin };
  } catch {
    return null;
  }
}

function formatCloseEvent(event: CloseEvent, wsUrl: string): string {
  const reason = event.reason?.trim();
  if (reason) {
    return `WebSocket closed (code ${event.code}: ${reason})`;
  }
  if (event.code === 1006) {
    return `Connection failed or closed abnormally (code 1006) for ${wsUrl}`;
  }
  return `WebSocket closed (code ${event.code})`;
}

function loadStoredHost(): string | null {
  try {
    const raw = window.localStorage.getItem(HOST_STORAGE_KEY);
    if (!raw) return null;
    return parseHostInput(raw)?.host ?? null;
  } catch {
    return null;
  }
}

function persistStoredHost(host: string): void {
  try {
    window.localStorage.setItem(HOST_STORAGE_KEY, host);
  } catch {
    // Ignore storage errors.
  }
}

function createMessageId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `msg-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function resolveWebSocketUrl(storedHost: string | null): string | null {
  if (isTauriShell()) {
    if (!storedHost) return null;
    return `ws://${storedHost}/ws`;
  }
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/ws`;
}

export function detectDefaultDeviceName(): string {
  if (typeof navigator === "undefined") return "Mobile Deck";
  const ua = navigator.userAgent;
  if (/iPhone/i.test(ua)) return "iPhone";
  if (/iPad/i.test(ua)) return "iPad";
  if (/Android/i.test(ua)) return "Android";
  if (/Macintosh/i.test(ua)) return "Mac Browser";
  if (/Windows/i.test(ua)) return "Windows Browser";
  return "Mobile Deck";
}

function extractAndClearUrlPin(): string | null {
  try {
    const url = new URL(window.location.href);
    const pin = url.searchParams.get("pin")?.trim() ?? "";
    if (!/^\d{6}$/.test(pin)) {
      return null;
    }
    url.searchParams.delete("pin");
    const nextSearch = url.searchParams.toString();
    const cleanUrl = `${url.pathname}${nextSearch ? `?${nextSearch}` : ""}${url.hash}`;
    window.history.replaceState({}, "", cleanUrl);
    return pin;
  } catch {
    return null;
  }
}

function loadStoredAuth(): StoredDeviceAuth | null {
  try {
    const raw = window.localStorage.getItem(DEVICE_AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredDeviceAuth;
    if (
      parsed &&
      typeof parsed.device_id === "string" &&
      parsed.device_id.length > 0 &&
      typeof parsed.device_token === "string" &&
      parsed.device_token.length > 0
    ) {
      return {
        device_id: parsed.device_id,
        device_token: parsed.device_token,
        device_name:
          typeof parsed.device_name === "string" && parsed.device_name
            ? parsed.device_name
            : detectDefaultDeviceName(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function persistStoredAuth(auth: StoredDeviceAuth): void {
  try {
    window.localStorage.setItem(DEVICE_AUTH_STORAGE_KEY, JSON.stringify(auth));
  } catch {
    // Ignore storage quota / private mode failures gracefully.
  }
}

function clearStoredAuth(): void {
  try {
    window.localStorage.removeItem(DEVICE_AUTH_STORAGE_KEY);
    window.localStorage.removeItem(CONFIG_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

function loadCachedConfig(): DeckConfig | null {
  try {
    const raw = window.localStorage.getItem(CONFIG_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as DeckConfig;
    if (
      parsed &&
      typeof parsed.revision === "number" &&
      Array.isArray(parsed.profiles) &&
      Array.isArray(parsed.actions)
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function persistCachedConfig(config: DeckConfig): void {
  try {
    window.localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Ignore storage quota / private mode failures gracefully.
  }
}

export function useDeckSocket() {
  const nativeShell = isTauriShell();
  const initialAuth = loadStoredAuth();
  const initialUrlPin = extractAndClearUrlPin();
  const initialHost = nativeShell ? loadStoredHost() : null;
  const initialConfig = initialAuth ? loadCachedConfig() : null;

  const [hostAddress, setHostAddress] = useState<string>(initialHost ?? "");
  const [connectionState, setConnectionState] = useState<ConnectionState>(
    nativeShell && !initialHost ? "disconnected" : "connecting",
  );
  const [pairingState, setPairingState] = useState<PairingState>(
    nativeShell && !initialHost
      ? "needs_pin"
      : initialUrlPin
        ? "pairing"
        : initialAuth
          ? "checking"
          : "needs_pin",
  );
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [pairedDeviceName, setPairedDeviceName] = useState<string | null>(
    initialAuth?.device_name ?? null,
  );
  const [config, setConfig] = useState<DeckConfig | null>(initialConfig);
  const [revision, setRevision] = useState<number>(initialConfig?.revision ?? 0);
  const [lastEvent, setLastEvent] = useState<string>(
    nativeShell && !initialHost
      ? "Enter host IP and 6-digit PIN to pair"
      : initialUrlPin
        ? "Pairing with host..."
        : initialAuth
          ? "Authenticating..."
          : "Enter 6-digit PIN to pair",
  );
  const [buttonFeedback, setButtonFeedback] = useState<
    Record<string, ButtonFeedback>
  >({});
  const [hostMicMuted, setHostMicMuted] = useState<boolean | null>(null);
  const [obsState, setObsState] = useState<ObsLiveState | null>(null);
  const [buttonStates, setButtonStates] = useState<
    Record<string, ButtonStateEntry>
  >({});
  const [activeAppTheme, setActiveAppTheme] =
    useState<ActiveAppThemePayload | null>(null);
  const [systemTelemetry, setSystemTelemetry] =
    useState<SystemTelemetryPayload | null>(null);
  const [audioMixerState, setAudioMixerState] =
    useState<AudioMixerStatePayload | null>(null);
  const [audioMixerError, setAudioMixerError] = useState<string | null>(null);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);

  const hostRef = useRef<string | null>(initialHost);
  const lastPingSentAtRef = useRef<number | null>(null);
  const authRef = useRef<StoredDeviceAuth | null>(initialAuth);
  const pendingPinRef = useRef<{ pin: string; deviceName: string } | null>(
    initialUrlPin
      ? { pin: initialUrlPin, deviceName: detectDefaultDeviceName() }
      : null,
  );
  const pairedOnSocketRef = useRef<boolean>(false);
  const configRef = useRef<DeckConfig | null>(initialConfig);
  const revisionRef = useRef<number>(initialConfig?.revision ?? 0);
  const socketRef = useRef<WebSocket | null>(null);
  const replacedSocketsRef = useRef<WeakSet<WebSocket>>(new WeakSet());
  const serverPairingErrorRef = useRef<string | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const syncWatchdogRef = useRef<number | null>(null);
  const attemptRef = useRef<number>(0);
  const unmountedRef = useRef<boolean>(false);
  const lastResumeAtRef = useRef<number>(0);

  const closeSocketSilently = useCallback((ws: WebSocket | null) => {
    if (!ws) return;
    replacedSocketsRef.current.add(ws);
    if (socketRef.current === ws) {
      socketRef.current = null;
    }
    try {
      ws.close();
    } catch {
      // Ignore close errors on stale/replacing socket.
    }
  }, []);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const clearSyncWatchdog = useCallback(() => {
    if (syncWatchdogRef.current !== null) {
      window.clearTimeout(syncWatchdogRef.current);
      syncWatchdogRef.current = null;
    }
  }, []);

  const sendEnvelope = useCallback(
    <T,>(type: MessageType, payload: T): string | null => {
      const ws = socketRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        return null;
      }
      const messageId = createMessageId();
      const envelope: ProtocolEnvelope<T> = {
        protocol_version: PROTOCOL_VERSION,
        revision: revisionRef.current,
        message_id: messageId,
        type,
        payload,
      };
      ws.send(JSON.stringify(envelope));
      return messageId;
    },
    [],
  );

  const sendSyncCheck = useCallback(
    (forceSnapshot = false) => {
      if (!pairedOnSocketRef.current) return null;
      const payload: SyncCheckRequestPayload = {
        last_revision: revisionRef.current,
        ...(forceSnapshot ? { force_snapshot: true } : {}),
      };
      return sendEnvelope("SYNC_CHECK", payload);
    },
    [sendEnvelope],
  );

  const measureLatency = useCallback(() => {
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !pairedOnSocketRef.current) {
      return;
    }
    lastPingSentAtRef.current = performance.now();
    sendEnvelope("PING", { timestamp: Date.now() });
  }, [sendEnvelope]);

  const sendPairHandshake = useCallback(() => {
    if (pendingPinRef.current) {
      setPairingState("pairing");
      setPairingError(null);
      const payload: PairRequestPayload = {
        pin: pendingPinRef.current.pin,
        device_name: pendingPinRef.current.deviceName,
      };
      return sendEnvelope("PAIR_REQUEST", payload);
    }

    if (authRef.current) {
      setPairingState("checking");
      setPairingError(null);
      const payload: PairRequestPayload = {
        device_token: authRef.current.device_token,
        device_id: authRef.current.device_id,
      };
      return sendEnvelope("PAIR_REQUEST", payload);
    }

    setPairingState("needs_pin");
    return null;
  }, [sendEnvelope]);

  const commitLocalConfig = useCallback((nextConfig: DeckConfig) => {
    configRef.current = nextConfig;
    revisionRef.current = nextConfig.revision;
    setConfig(nextConfig);
    setRevision(nextConfig.revision);
    persistCachedConfig(nextConfig);
  }, []);

  const resetAuthToNeedsPin = useCallback((reason: string) => {
    pairedOnSocketRef.current = false;
    pendingPinRef.current = null;
    authRef.current = null;
    configRef.current = null;
    revisionRef.current = 0;
    clearStoredAuth();
    setConfig(null);
    setRevision(0);
    setHostMicMuted(null);
    setObsState(null);
    setButtonStates({});
    setActiveAppTheme(null);
    setSystemTelemetry(null);
    setAudioMixerState(null);
    setAudioMixerError(null);
    setPairedDeviceName(null);
    setPairingState("needs_pin");
    setPairingError(reason);
    setLastEvent(reason);
  }, []);

  const connect = useCallback(() => {
    if (unmountedRef.current) return;

    const existing = socketRef.current;
    if (
      existing &&
      (existing.readyState === WebSocket.OPEN ||
        existing.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    clearReconnectTimer();
    clearSyncWatchdog();

    const wsUrl = resolveWebSocketUrl(hostRef.current);
    if (!wsUrl) {
      setConnectionState("disconnected");
      setPairingState("needs_pin");
      setLastEvent("Enter host IP and 6-digit PIN to pair");
      return;
    }

    setConnectionState("connecting");
    setLastEvent(`Connecting to ${wsUrl}…`);

    const ws = new WebSocket(wsUrl);
    socketRef.current = ws;

    ws.onopen = () => {
      if (replacedSocketsRef.current.has(ws)) {
        return;
      }
      if (unmountedRef.current) {
        closeSocketSilently(ws);
        return;
      }
      attemptRef.current = 0;
      pairedOnSocketRef.current = false;
      serverPairingErrorRef.current = null;
      setConnectionState("connected");
      setLastEvent("Connected · sending pairing handshake…");
      sendPairHandshake();
    };

    ws.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data as string) as ProtocolEnvelope;
        clearSyncWatchdog();

        switch (parsed.type) {
          case "PAIR_RESULT": {
            const res = parsed.payload as PairResultPayload;
            if (res?.paired) {
              pairedOnSocketRef.current = true;
              pendingPinRef.current = null;
              serverPairingErrorRef.current = null;
              if (res.device_id && res.device_token) {
                const stored: StoredDeviceAuth = {
                  device_id: res.device_id,
                  device_token: res.device_token,
                  device_name: res.device_name || detectDefaultDeviceName(),
                };
                authRef.current = stored;
                persistStoredAuth(stored);
              }
              setPairedDeviceName(
                authRef.current?.device_name ?? res.device_name ?? "Paired",
              );
              setPairingState("paired");
              setPairingError(null);
              setLastEvent("Paired · syncing deck...");
              sendSyncCheck(configRef.current === null);
              lastPingSentAtRef.current = performance.now();
              sendEnvelope("PING", { timestamp: Date.now() });
            } else {
              const reason = res?.message ?? "Pairing failed";
              serverPairingErrorRef.current = reason;
              if (
                res?.code === "invalid_token" ||
                res?.code === "device_revoked"
              ) {
                resetAuthToNeedsPin(reason);
              } else {
                pairedOnSocketRef.current = false;
                pendingPinRef.current = null;
                setPairingState("needs_pin");
                setPairingError(reason);
                setLastEvent(reason);
              }
            }
            break;
          }
          case "CONFIG_SNAPSHOT": {
            const payload = parsed.payload as ConfigSnapshotPayload;
            if (payload?.config) {
              commitLocalConfig(payload.config);
              setLastEvent(`Snapshot synced (r${payload.config.revision})`);
            }
            break;
          }
          case "CONFIG_PATCH": {
            const patch = parsed.payload as ConfigPatchPayload;
            if (!patch) break;
            if (patch.revision <= revisionRef.current) {
              break;
            }
            const current = configRef.current;
            if (!current || patch.base_revision > revisionRef.current) {
              setLastEvent("Patch gap detected — requesting snapshot");
              sendSyncCheck(true);
              break;
            }
            const next = applyConfigPatch(current, patch);
            if (!next) {
              setLastEvent("Patch mismatch — requesting snapshot");
              sendSyncCheck(true);
              break;
            }
            commitLocalConfig(next);
            setLastEvent(`Live patch applied (r${next.revision})`);
            break;
          }
          case "SYNC_CHECK": {
            const payload = parsed.payload as SyncCheckResponsePayload;
            if (
              typeof payload?.current_revision === "number" &&
              (payload.current_revision !== revisionRef.current ||
                configRef.current === null)
            ) {
              sendSyncCheck(true);
            } else {
              setLastEvent(`Up to date (r${revisionRef.current})`);
            }
            break;
          }
          case "ACTION_RESULT": {
            const res = parsed.payload as ActionResultPayload;
            if (res?.button_id) {
              setButtonFeedback((prev) => ({
                ...prev,
                [res.button_id]: {
                  status: res.status,
                  message: res.message,
                  updatedAt: Date.now(),
                },
              }));
              setLastEvent(
                res.deduplicated
                  ? `${res.message} (dedup)`
                  : `${res.status}: ${res.message}`,
              );
              if (res.code === "unauthorized" && !authRef.current) {
                setPairingState("needs_pin");
              }
            }
            break;
          }
          case "PONG": {
            if (lastPingSentAtRef.current !== null) {
              const rtt = Math.max(
                1,
                Math.round(performance.now() - lastPingSentAtRef.current),
              );
              lastPingSentAtRef.current = null;
              setLatencyMs(rtt);
            }
            setLastEvent(`Host alive (r${parsed.revision})`);
            break;
          }
          case "HOST_STATE": {
            const state = parsed.payload as HostStatePayload;
            if (typeof state?.mic_muted === "boolean") {
              setHostMicMuted(state.mic_muted);
            } else if (state?.mic_muted === null) {
              setHostMicMuted(null);
            }
            if (state?.obs !== undefined) {
              setObsState(state.obs ?? null);
            }
            break;
          }
          case "BUTTON_STATE": {
            const payload = parsed.payload as ButtonStatePayload;
            if (Array.isArray(payload?.states)) {
              const nextMap: Record<string, ButtonStateEntry> = {};
              for (const entry of payload.states) {
                if (entry?.button_id && entry?.state) {
                  nextMap[entry.button_id] = entry;
                }
              }
              setButtonStates(nextMap);
            }
            if (payload?.obs !== undefined) {
              setObsState(payload.obs ?? null);
            }
            break;
          }
          case "ACTIVE_APP_THEME": {
            const payload = parsed.payload as ActiveAppThemePayload;
            if (
              !payload ||
              !payload.exeName?.trim() ||
              !payload.appName?.trim()
            ) {
              setActiveAppTheme(null);
            } else if (payload.accentHex) {
              setActiveAppTheme(payload);
            }
            break;
          }
          case "SYSTEM_TELEMETRY": {
            const payload = parsed.payload as SystemTelemetryPayload;
            if (typeof payload?.cpuPercent === "number") {
              setSystemTelemetry(payload);
            }
            break;
          }
          case "AUDIO_MIXER_STATE": {
            const payload = parsed.payload as AudioMixerStatePayload;
            if (payload && Array.isArray(payload.sessions)) {
              setAudioMixerState(payload);
            }
            break;
          }
          case "ERROR": {
            const err = parsed.payload as ErrorPayload;
            const msg = err?.message ?? "unknown";
            const formatted = err?.code ? `Host error (${err.code}): ${msg}` : `Host error: ${msg}`;
            if (err?.code === "device_revoked" || err?.code === "invalid_token") {
              serverPairingErrorRef.current = msg;
              resetAuthToNeedsPin(msg);
            } else if (err?.code === "pairing_required") {
              serverPairingErrorRef.current = msg;
              pairedOnSocketRef.current = false;
              setPairingState("needs_pin");
              setPairingError(msg);
              setLastEvent(msg);
            } else if (err?.code === "audio_device_switch_failed") {
              setAudioMixerError(msg);
              setLastEvent(formatted);
            } else {
              if (!pairedOnSocketRef.current) {
                serverPairingErrorRef.current = formatted;
                setPairingError(formatted);
              }
              setLastEvent(formatted);
            }
            break;
          }
          default:
            setLastEvent(`Received ${parsed.type}`);
        }
      } catch {
        setLastEvent("Received non-JSON frame");
      }
    };

    ws.onerror = () => {
      if (replacedSocketsRef.current.has(ws)) return;
      setLastEvent(`WebSocket transport error (${wsUrl})`);
    };

    ws.onclose = (event: CloseEvent) => {
      if (replacedSocketsRef.current.has(ws)) {
        return;
      }
      if (socketRef.current === ws) {
        socketRef.current = null;
      }
      const wasPaired = pairedOnSocketRef.current;
      pairedOnSocketRef.current = false;
      clearSyncWatchdog();
      if (unmountedRef.current) return;

      setConnectionState("disconnected");
      setLatencyMs(null);
      const closeDetail = formatCloseEvent(event, wsUrl);
      setLastEvent(`${closeDetail} · retrying…`);
      if (!wasPaired && !serverPairingErrorRef.current) {
        setPairingError(closeDetail);
      }

      const delay = Math.min(500 * 2 ** attemptRef.current, 10000);
      attemptRef.current += 1;
      clearReconnectTimer();
      reconnectTimerRef.current = window.setTimeout(() => {
        connect();
      }, delay);
    };
  }, [
    clearReconnectTimer,
    clearSyncWatchdog,
    closeSocketSilently,
    commitLocalConfig,
    resetAuthToNeedsPin,
    sendPairHandshake,
    sendSyncCheck,
  ]);

  const reconnectAndSyncOnResume = useCallback(() => {
    if (unmountedRef.current) return;
    if (document.visibilityState !== "visible") return;

    const now = Date.now();
    if (now - lastResumeAtRef.current < RESUME_DEBOUNCE_MS) {
      return;
    }
    lastResumeAtRef.current = now;

    attemptRef.current = 0;
    clearReconnectTimer();

    const ws = socketRef.current;
    if (
      !ws ||
      ws.readyState === WebSocket.CLOSED ||
      ws.readyState === WebSocket.CLOSING
    ) {
      connect();
      return;
    }

    if (
      ws.readyState === WebSocket.OPEN ||
      ws.readyState === WebSocket.CONNECTING
    ) {
      if (ws.readyState === WebSocket.OPEN) {
        if (pairedOnSocketRef.current) {
          sendSyncCheck(configRef.current === null);
        } else {
          sendPairHandshake();
          return;
        }
      }
      clearSyncWatchdog();
      syncWatchdogRef.current = window.setTimeout(() => {
        if (unmountedRef.current) return;
        const stale = socketRef.current;
        if (stale && stale === ws) {
          pairedOnSocketRef.current = false;
          closeSocketSilently(stale);
          connect();
        }
      }, SYNC_WATCHDOG_MS);
    }
  }, [
    clearReconnectTimer,
    clearSyncWatchdog,
    closeSocketSilently,
    connect,
    sendPairHandshake,
    sendSyncCheck,
  ]);

  useEffect(() => {
    unmountedRef.current = false;
    connect();

    const heartbeatId = window.setInterval(() => {
      if (
        socketRef.current?.readyState === WebSocket.OPEN &&
        pairedOnSocketRef.current
      ) {
        lastPingSentAtRef.current = performance.now();
        sendEnvelope("PING", { timestamp: Date.now() });
      }
    }, HEARTBEAT_INTERVAL_MS);

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        reconnectAndSyncOnResume();
      }
    };

    const handlePageShow = () => {
      reconnectAndSyncOnResume();
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("pageshow", handlePageShow);

    return () => {
      unmountedRef.current = true;
      window.clearInterval(heartbeatId);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("pageshow", handlePageShow);
      clearReconnectTimer();
      clearSyncWatchdog();
      closeSocketSilently(socketRef.current);
    };
  }, [
    clearReconnectTimer,
    clearSyncWatchdog,
    closeSocketSilently,
    connect,
    reconnectAndSyncOnResume,
    sendEnvelope,
  ]);

  const submitPinPairing = useCallback(
    (rawPin: string, rawDeviceName?: string, rawHost?: string) => {
      let cleanPin = rawPin.replace(/\D/g, "").slice(0, 6);
      let nextHost = hostRef.current;

      if (nativeShell) {
        const parsedHost = parseHostInput(rawHost ?? hostRef.current ?? "");
        if (!parsedHost) {
          setPairingError(
            "Enter your Windows host IP or .local address (e.g. 192.168.1.50:9420).",
          );
          return false;
        }
        nextHost = parsedHost.host;
        if (!cleanPin && parsedHost.pin) {
          cleanPin = parsedHost.pin;
        }
      }

      if (cleanPin.length !== 6) {
        setPairingError("Enter the 6-digit PIN displayed on PocketDeck Desktop.");
        return false;
      }

      if (nativeShell && nextHost) {
        const hostChanged = hostRef.current !== nextHost;
        hostRef.current = nextHost;
        persistStoredHost(nextHost);
        setHostAddress(nextHost);
        if (hostChanged && socketRef.current) {
          closeSocketSilently(socketRef.current);
        }
      }

      const deviceName =
        rawDeviceName?.trim().slice(0, 64) || detectDefaultDeviceName();
      pendingPinRef.current = { pin: cleanPin, deviceName };
      serverPairingErrorRef.current = null;
      setPairingError(null);

      if (socketRef.current?.readyState === WebSocket.OPEN) {
        sendPairHandshake();
      } else {
        setPairingState("pairing");
        attemptRef.current = 0;
        connect();
      }
      return true;
    },
    [closeSocketSilently, connect, nativeShell, sendPairHandshake],
  );

  const unpairLocalDevice = useCallback(() => {
    serverPairingErrorRef.current = null;
    resetAuthToNeedsPin("Device unpaired locally");
    closeSocketSilently(socketRef.current);
  }, [closeSocketSilently, resetAuthToNeedsPin]);

  const switchHostConnection = useCallback(() => {
    pairedOnSocketRef.current = false;
    pendingPinRef.current = null;
    serverPairingErrorRef.current = null;
    clearReconnectTimer();
    clearSyncWatchdog();
    closeSocketSilently(socketRef.current);
    setConnectionState("disconnected");
    setPairingState("needs_pin");
    setPairingError(null);
    setLastEvent("Enter host IP and 6-digit PIN to pair");
  }, [clearReconnectTimer, clearSyncWatchdog, closeSocketSilently]);

  const triggerAction = useCallback(
    (buttonId: string, actionId: string) => {
      const token = authRef.current?.device_token;
      if (!pairedOnSocketRef.current || !token) {
        setPairingState("needs_pin");
        setLastEvent("Device is not paired — pair with 6-digit PIN first");
        return false;
      }
      const payload: ActionRequestPayload = {
        button_id: buttonId,
        action_id: actionId,
        source_revision: revisionRef.current,
        device_token: token,
      };
      const sentId = sendEnvelope("ACTION_REQUEST", payload);
      if (!sentId) {
        setLastEvent("Host offline — cannot execute");
        return false;
      }
      setButtonFeedback((prev) => ({
        ...prev,
        [buttonId]: {
          status: "pending",
          message: "Sending...",
          updatedAt: Date.now(),
        },
      }));
      setLastEvent("Executing action...");
      return true;
    },
    [sendEnvelope],
  );

  const requestFullSnapshot = useCallback(
    () => sendSyncCheck(true),
    [sendSyncCheck],
  );

  const setMixerOpen = useCallback(
    (open: boolean) => {
      if (!pairedOnSocketRef.current) return null;
      return sendEnvelope("REQUEST_AUDIO_MIXER", { open });
    },
    [sendEnvelope],
  );

  const setAppVolume = useCallback(
    (id: string, pid: number, volume: number, skipOptimistic = false) => {
      const clamped = Math.max(0, Math.min(1, volume));
      if (!skipOptimistic) {
        setAudioMixerState((prev) =>
          prev
            ? {
                ...prev,
                sessions: prev.sessions.map((s) =>
                  s.id === id ? { ...s, volume: clamped } : s,
                ),
              }
            : prev,
        );
      }
      return sendEnvelope("SET_APP_VOLUME", { id, pid, volume: clamped });
    },
    [sendEnvelope],
  );

  const setAppMute = useCallback(
    (id: string, pid: number, muted: boolean) => {
      setAudioMixerState((prev) =>
        prev
          ? {
              ...prev,
              sessions: prev.sessions.map((s) =>
                s.id === id ? { ...s, muted } : s,
              ),
            }
          : prev,
      );
      return sendEnvelope("SET_APP_MUTE", { id, pid, muted });
    },
    [sendEnvelope],
  );

  const setMasterVolume = useCallback(
    (
      target: "output" | "mic",
      volume?: number,
      muted?: boolean,
      skipOptimistic = false,
    ) => {
      const clamped =
        typeof volume === "number" ? Math.max(0, Math.min(1, volume)) : undefined;
      if (!skipOptimistic) {
        setAudioMixerState((prev) => {
          if (!prev) return prev;
          if (target === "mic") {
            return {
              ...prev,
              micVolume: clamped ?? prev.micVolume,
              micMuted: muted ?? prev.micMuted,
            };
          }
          return {
            ...prev,
            masterVolume: clamped ?? prev.masterVolume,
            masterMuted: muted ?? prev.masterMuted,
          };
        });
      }
      return sendEnvelope("SET_MASTER_VOLUME", {
        target,
        ...(clamped !== undefined ? { volume: clamped } : {}),
        ...(muted !== undefined ? { muted } : {}),
      });
    },
    [sendEnvelope],
  );

  const clearAudioMixerError = useCallback(() => {
    setAudioMixerError(null);
  }, []);

  const setDefaultAudioDevice = useCallback(
    (deviceId: string, dataFlow: AudioDataFlow) => {
      setAudioMixerError(null);
      setAudioMixerState((prev) => {
        if (!prev) return prev;
        if (dataFlow === "capture") {
          return {
            ...prev,
            inputDevices: (prev.inputDevices ?? []).map((d) => ({
              ...d,
              isDefault: d.id === deviceId,
            })),
          };
        }
        return {
          ...prev,
          outputDevices: (prev.outputDevices ?? []).map((d) => ({
            ...d,
            isDefault: d.id === deviceId,
          })),
        };
      });
      return sendEnvelope("SET_DEFAULT_AUDIO_DEVICE", { deviceId, dataFlow });
    },
    [sendEnvelope],
  );

  const sendMediaControl = useCallback(
    (command: MediaControlCommand) => sendEnvelope("MEDIA_CONTROL", { command }),
    [sendEnvelope],
  );

  const reconnectNow = useCallback(() => {
    attemptRef.current = 0;
    connect();
  }, [connect]);

  return {
    isNativeShell: nativeShell,
    hostAddress,
    connectionState,
    pairingState,
    pairingError,
    pairedDeviceName,
    config,
    revision,
    lastEvent,
    latencyMs,
    buttonFeedback,
    hostMicMuted,
    obsState,
    buttonStates,
    activeAppTheme,
    systemTelemetry,
    audioMixerState,
    audioMixerError,
    submitPinPairing,
    switchHostConnection,
    unpairLocalDevice,
    triggerAction,
    measureLatency,
    requestFullSnapshot,
    setMixerOpen,
    setAppVolume,
    setAppMute,
    setMasterVolume,
    setDefaultAudioDevice,
    clearAudioMixerError,
    sendMediaControl,
    reconnectNow,
  };
}

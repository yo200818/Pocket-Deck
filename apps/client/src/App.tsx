import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
} from "react";
import {
  DeckIcon,
  LAST_SEEN_VERSION_STORAGE_KEY,
  SYSTEM_CONTROL_OPTIONS,
  extractDominantAccentFromDataUrl,
  formatVersionNotesFallback,
  getCachedIconAccent,
  isAutoOrNeutralColor,
  normalizeVersion,
  resolveBrandAccentForAction,
  type ActionConfig,
  type ButtonItem,
  type ButtonStateEntry,
  type ButtonVisualState,
  type MicLevelPayload,
  type ObsLiveState,
  type Profile,
  type SystemTelemetryPayload,
} from "@pocketdeck/protocol";
import { ApprovalPopupOverlay } from "./components/ApprovalPopupOverlay";
import { AudioMixerDrawer } from "./components/AudioMixerDrawer";
import {
  AndroidSheet,
  AndroidSheetHost,
  AndroidShell,
} from "./components/AndroidShell";
import { DedicatedControlPage } from "./components/DedicatedControlPage";
import { ReactiveMicVisual } from "./components/ReactiveMicVisual";
import { SystemMonitorTile } from "./components/SystemMonitorTile";
import { WhatsNewModal } from "./components/WhatsNewModal";

declare const __APP_VERSION__: string;
import {
  detectDefaultDeviceName,
  formatPairingError,
  getPairingNoticeKind,
  parseHostInput,
  useDeckSocket,
} from "./hooks/useDeckSocket";
import { useWakeLock } from "./hooks/useWakeLock";

interface AndroidUpdateEvent {
  status:
    | "downloading"
    | "ready"
    | "permission_required"
    | "installing"
    | "error";
  progress?: number;
  version?: string;
  message?: string;
}

interface AndroidUpdateManifestResult {
  ok: boolean;
  status: number;
  body?: string;
  error?: string;
}

interface AndroidBridge {
  triggerHaptic?: (ms?: number) => void;
  getAppVersion?: () => string;
  setFullscreen?: (enabled: boolean) => boolean;
  setKeepScreenOn?: (enabled: boolean) => boolean;
  canInstallPackages?: () => boolean;
  openInstallPermissionSettings?: () => void;
  fetchUpdateManifest?: (url: string) => void;
  downloadAndInstallUpdate?: (url: string, version: string) => void;
  installDownloadedUpdate?: () => boolean;
}

type MobileGridPresetId = "3x5" | "3x4" | "4x6";

const MOBILE_GRID_PRESETS: Record<
  MobileGridPresetId,
  {
    id: MobileGridPresetId;
    label: string;
    subtitle: string;
    portraitCols: number;
    portraitRows: number;
    landscapeCols: number;
    landscapeRows: number;
  }
> = {
  "3x5": {
    id: "3x5",
    label: "3×5 (Standard)",
    subtitle: "3×5 portrait · 5×3 landscape",
    portraitCols: 3,
    portraitRows: 5,
    landscapeCols: 5,
    landscapeRows: 3,
  },
  "3x4": {
    id: "3x4",
    label: "3×4 (Large Keys)",
    subtitle: "3×4 portrait · 4×3 landscape",
    portraitCols: 3,
    portraitRows: 4,
    landscapeCols: 4,
    landscapeRows: 3,
  },
  "4x6": {
    id: "4x6",
    label: "4×6 (Compact)",
    subtitle: "4×6 portrait · 6×4 landscape",
    portraitCols: 4,
    portraitRows: 6,
    landscapeCols: 6,
    landscapeRows: 4,
  },
};

const GRID_PRESET_STORAGE_KEY = "pocketdeck:grid_preset:v1";
const HAPTICS_STORAGE_KEY = "pocketdeck:haptics_enabled:v1";
const DYNAMIC_COLORS_STORAGE_KEY = "pocketdeck:dynamic_colors:v1";

function loadDynamicColorsEnabled(): boolean {
  try {
    return window.localStorage.getItem(DYNAMIC_COLORS_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

function persistDynamicColorsEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(
      DYNAMIC_COLORS_STORAGE_KEY,
      enabled ? "true" : "false",
    );
  } catch {
    // Ignore storage write errors.
  }
}

function loadGridPreset(): MobileGridPresetId {
  try {
    const raw = window.localStorage.getItem(GRID_PRESET_STORAGE_KEY);
    if (raw === "3x5" || raw === "3x4" || raw === "4x6") return raw;
  } catch {
    // Ignore storage read errors.
  }
  return "3x5";
}

function persistGridPreset(preset: MobileGridPresetId): void {
  try {
    window.localStorage.setItem(GRID_PRESET_STORAGE_KEY, preset);
  } catch {
    // Ignore storage write errors.
  }
}

function loadHapticsEnabled(): boolean {
  try {
    return window.localStorage.getItem(HAPTICS_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

function persistHapticsEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(HAPTICS_STORAGE_KEY, enabled ? "true" : "false");
  } catch {
    // Ignore storage write errors.
  }
}

interface AndroidUpdateManifest {
  version: string;
  notes?: string;
  releaseNotes?: string;
  pub_date?: string;
  url: string;
}

declare global {
  interface Window {
    PocketDeckAndroid?: AndroidBridge;
    __pocketdeckUpdateEvent?: (event: AndroidUpdateEvent) => void;
    __pocketdeckUpdateManifestResult?: (
      result: AndroidUpdateManifestResult,
    ) => void;
  }
}

const ANDROID_UPDATE_MANIFEST_URL =
  "https://github.com/yo200818/Pocket-Deck/releases/latest/download/android-latest.json";

function triggerHaptic(ms = 10): void {
  if (typeof window === "undefined") return;
  if (window.PocketDeckAndroid?.triggerHaptic) {
    try {
      window.PocketDeckAndroid.triggerHaptic(ms);
      return;
    } catch {
      // Fall back to Web Vibration API below.
    }
  }
  window.navigator?.vibrate?.(ms);
}

function compareSemver(a: string, b: string): number {
  const parse = (raw: string): number[] =>
    raw
      .trim()
      .replace(/^v/i, "")
      .split("-")[0]
      .split(".")
      .map((part) => {
        const n = Number.parseInt(part, 10);
        return Number.isFinite(n) ? n : 0;
      });
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

function isStandaloneDisplay(): boolean {
  if (typeof window === "undefined") return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  return (
    nav.standalone === true ||
    window.matchMedia?.("(display-mode: standalone)")?.matches === true
  );
}

function getIsPortrait(): boolean {
  if (typeof window === "undefined") return true;
  if (window.matchMedia) {
    return window.matchMedia("(orientation: portrait)").matches;
  }
  return window.innerHeight > window.innerWidth;
}

function canUseFullscreen(): boolean {
  if (typeof document === "undefined") return false;
  const docEl = document.documentElement as HTMLElement & {
    webkitRequestFullscreen?: () => Promise<void> | void;
  };
  return Boolean(
    document.fullscreenEnabled ||
      typeof docEl.requestFullscreen === "function" ||
      typeof docEl.webkitRequestFullscreen === "function",
  );
}

const FOLDER_BACK_BUTTON_ID = "__pocketdeck_folder_back__";

const KNOWN_APP_DISPLAY_NAMES: Record<string, string> = {
  whatsapp: "WhatsApp",
  "whatsapp.root": "WhatsApp",
  "whatsapp.desktop": "WhatsApp",
  discord: "Discord",
  discordptb: "Discord",
  discordcanary: "Discord",
  spotify: "Spotify",
  chrome: "Google Chrome",
  msedge: "Microsoft Edge",
  firefox: "Firefox",
  brave: "Brave",
  opera: "Opera",
  opera_gx: "Opera",
  vivaldi: "Vivaldi",
  arc: "Arc",
  code: "VS Code",
  "code - insiders": "VS Code",
  cursor: "Cursor",
  windsurf: "Windsurf",
  obs64: "OBS Studio",
  obs32: "OBS Studio",
  slack: "Slack",
  teams: "Microsoft Teams",
  "ms-teams": "Microsoft Teams",
  notion: "Notion",
  telegram: "Telegram",
  "telegram.desktop": "Telegram",
  explorer: "File Explorer",
  notepad: "Notepad",
  windowsterminal: "Windows Terminal",
  powershell: "PowerShell",
  pwsh: "PowerShell",
  pocketdeck: "PocketDeck",
  "pocketdeck-desktop": "PocketDeck",
  "pocketdeck-client": "PocketDeck",
};

function normalizeExeBasename(raw: string | null | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed) return "";
  const base = trimmed.split("/").pop() ?? "";
  return base.trim().toLowerCase();
}

function matchProfileByExe(
  profiles: readonly Profile[],
  rawExe: string | null | undefined,
): Profile | null {
  const target = normalizeExeBasename(rawExe);
  if (!target) return null;
  return (
    profiles.find((p) => {
      const rule = normalizeExeBasename(p.auto_switch_exe);
      return rule.length > 0 && rule === target;
    }) ?? null
  );
}

function formatCleanAppName(
  rawName: string | null | undefined,
  exeName: string | null | undefined,
): string | null {
  const candidates = [rawName, exeName];
  for (const candidate of candidates) {
    const base = normalizeExeBasename(candidate);
    if (!base) continue;
    const withoutExe = base.replace(/\.exe$/i, "");
    if (!withoutExe || withoutExe === "applicationframehost") continue;
    if (KNOWN_APP_DISPLAY_NAMES[withoutExe]) {
      return KNOWN_APP_DISPLAY_NAMES[withoutExe];
    }
    const rawTrimmed = candidate?.trim() ?? "";
    if (
      rawTrimmed &&
      !rawTrimmed.toLowerCase().includes(".root") &&
      !rawTrimmed.toLowerCase().endsWith(".exe") &&
      !rawTrimmed.toLowerCase().includes("applicationframehost")
    ) {
      return rawTrimmed;
    }
    let cleaned = withoutExe;
    while (/\.(root|desktop|uwp|app|bin)$/i.test(cleaned)) {
      cleaned = cleaned.replace(/\.(root|desktop|uwp|app|bin)$/i, "");
    }
    const words = cleaned
      .split(/[._\-\s]+/)
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1));
    if (words.length > 0) {
      return words.join(" ");
    }
  }
  return null;
}

function formatActionTypeLabel(action?: ActionConfig): string {
  if (!action) return "Unassigned";
  switch (action.type) {
    case "host_ping":
      return "Host Ping";
    case "open_url":
      return "Open Website";
    case "launch_app":
      return "Launch Application";
    case "keyboard_shortcut":
      return "Keyboard Shortcut";
    case "system_control":
      return "System / Media";
    case "type_text":
    case "text_snippet":
      return "Text Snippet";
    case "soundboard":
      return "Soundboard";
    case "stop_audio":
      return "Stop All Audio";
    case "toggle":
      return "Toggle / Cycle";
    case "sequence":
      return "Multi-Action Sequence";
    case "folder":
      return "Folder";
    case "obs_toggle_stream":
      return "OBS Stream";
    case "obs_toggle_record":
      return "OBS Recording";
    case "obs_set_scene":
      return "OBS Scene";
    case "obs_toggle_mute":
      return "OBS Audio Mute";
    case "system_monitor":
      return "Live System Monitor";
    case "reactive_mic":
      return "Reactive Microphone";
    case "discord_mixer":
      return "Discord & App Voice Mixer";
    case "approval_relay":
      return "PC Approval Relay";
    case "webhook":
      return "HTTP Webhook";
    case "run_script":
      return "Run Script";
  }
}

function formatActionTargetSummary(action?: ActionConfig): string {
  if (!action) return "No target action bound to this keycap.";
  switch (action.type) {
    case "host_ping":
      return "Sends a diagnostic ping to verify host latency.";
    case "open_url":
      return action.parameters.url || "No URL configured";
    case "launch_app":
      return action.parameters.app_path || "No executable path configured";
    case "keyboard_shortcut":
      return action.parameters.shortcut || "No shortcut chord configured";
    case "system_control": {
      const match = SYSTEM_CONTROL_OPTIONS.find(
        (opt) => opt.value === action.parameters.control,
      );
      return match?.label ?? action.parameters.control ?? "System control";
    }
    case "type_text":
    case "text_snippet":
      return action.parameters.text
        ? `"${action.parameters.text}"${action.parameters.press_enter ? " (↵)" : ""}`
        : "Empty text snippet";
    case "soundboard":
      return action.parameters.audio_path || "No audio file configured";
    case "stop_audio":
      return "Stops all playing soundboard clips";
    case "toggle": {
      const states = action.parameters.states ?? [];
      return `${states.length} state${states.length === 1 ? "" : "s"}`;
    }
    case "sequence": {
      const steps = action.parameters.steps ?? [];
      return `${steps.length} step${steps.length === 1 ? "" : "s"}`;
    }
    case "folder": {
      const buttons = action.parameters.buttons ?? [];
      return `${buttons.length} key${buttons.length === 1 ? "" : "s"}`;
    }
    case "obs_toggle_stream":
      return "Toggles OBS Studio streaming output";
    case "obs_toggle_record":
      return "Toggles OBS Studio recording output";
    case "obs_set_scene":
      return action.parameters.scene_name || "No OBS scene configured";
    case "obs_toggle_mute":
      return action.parameters.input_name || "No OBS input configured";
    case "system_monitor":
      return `Live ${(action.parameters.monitor_metric ?? "cpu").toUpperCase()} telemetry tile`;
    case "reactive_mic":
      return "Live mic reactivity · tap mutes, hold opens input controls";
    case "discord_mixer":
      return "Per-user voice volume mixer (Discord RPC / Core Audio fallback)";
    case "approval_relay":
      return "User-mode PC approval queue over TLS 1.3";
    case "webhook":
      return `${action.parameters.webhook_method ?? "POST"} ${action.parameters.webhook_url || "No URL"}`;
    case "run_script":
      return action.parameters.script_path || "No script configured";
  }
}

function HeaderIcon({
  kind,
}: {
  kind:
    | "sun"
    | "sun-dim"
    | "max"
    | "min"
    | "wifi-off"
    | "update"
    | "settings"
    | "sliders"
    | "close";
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {kind === "settings" && (
        <>
          <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
          <circle cx="12" cy="12" r="3" />
        </>
      )}
      {kind === "close" && (
        <>
          <path d="M18 6 6 18" />
          <path d="m6 6 12 12" />
        </>
      )}
      {kind === "sliders" && (
        <>
          <line x1="4" x2="4" y1="21" y2="14" />
          <line x1="4" x2="4" y1="10" y2="3" />
          <line x1="12" x2="12" y1="21" y2="12" />
          <line x1="12" x2="12" y1="8" y2="3" />
          <line x1="20" x2="20" y1="21" y2="16" />
          <line x1="20" x2="20" y1="12" y2="3" />
          <line x1="2" x2="6" y1="14" y2="14" />
          <line x1="10" x2="14" y1="8" y2="8" />
          <line x1="18" x2="22" y1="16" y2="16" />
        </>
      )}
      {kind === "update" && (
        <>
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="7 10 12 15 17 10" />
          <line x1="12" y1="15" x2="12" y2="3" />
        </>
      )}
      {kind === "sun" && (
        <>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2" />
          <path d="M12 20v2" />
          <path d="m4.93 4.93 1.41 1.41" />
          <path d="m17.66 17.66 1.41 1.41" />
          <path d="M2 12h2" />
          <path d="M20 12h2" />
          <path d="m6.34 17.66-1.41 1.41" />
          <path d="m19.07 4.93-1.41 1.41" />
        </>
      )}
      {kind === "sun-dim" && (
        <>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 4h.01" />
          <path d="M20 12h.01" />
          <path d="M12 20h.01" />
          <path d="M4 12h.01" />
          <path d="M17.657 6.343h.01" />
          <path d="M17.657 17.657h.01" />
          <path d="M6.343 17.657h.01" />
          <path d="M6.343 6.343h.01" />
        </>
      )}
      {kind === "max" && (
        <>
          <polyline points="15 3 21 3 21 9" />
          <polyline points="9 21 3 21 3 15" />
          <line x1="21" x2="14" y1="3" y2="10" />
          <line x1="3" x2="10" y1="21" y2="14" />
        </>
      )}
      {kind === "min" && (
        <>
          <polyline points="4 14 10 14 10 20" />
          <polyline points="20 10 14 10 14 4" />
          <line x1="14" x2="21" y1="10" y2="3" />
          <line x1="3" x2="10" y1="21" y2="14" />
        </>
      )}
      {kind === "wifi-off" && (
        <>
          <path d="M12 20h.01" />
          <path d="M8.5 16.429a5 5 0 0 1 7 0" />
          <path d="M5 12.859a10 10 0 0 1 5.17-2.69" />
          <path d="M19 12.859a10 10 0 0 0-2.007-1.523" />
          <path d="M2 8.82a15 15 0 0 1 4.177-2.643" />
          <path d="M22 8.82a15 15 0 0 0-11.288-3.764" />
          <path d="m2 2 20 20" />
        </>
      )}
    </svg>
  );
}

type ToggleVisualState = "on" | "muted" | "off";

function getStatefulControlKind(
  action?: ActionConfig,
): "mic_mute" | "mute_toggle" | "media_play_pause" | null {
  if (action?.type === "reactive_mic") return "mic_mute";
  if (action?.type !== "system_control") return null;
  const ctrl = action.parameters.control;
  if (ctrl === "mic_mute" || ctrl === "mute_toggle" || ctrl === "media_play_pause") {
    return ctrl;
  }
  return null;
}

function supportsDedicatedControlPage(action?: ActionConfig): boolean {
  if (!action) return false;
  return (
    action.type === "reactive_mic" ||
    action.type === "system_monitor" ||
    action.type === "discord_mixer" ||
    action.type === "approval_relay" ||
    action.type === "system_control" ||
    action.type === "sequence" ||
    action.type === "toggle" ||
    action.type.startsWith("obs_")
  );
}

function resolveObsTileState(
  action: ActionConfig | undefined,
  serverState: ButtonVisualState | undefined,
  obsState: ObsLiveState | null,
): ButtonVisualState | null {
  if (!action) return null;
  switch (action.type) {
    case "obs_toggle_stream":
      return obsState?.streaming || serverState === "live" ? "live" : "idle";
    case "obs_toggle_record":
      return obsState?.recording || serverState === "live" ? "live" : "idle";
    case "obs_set_scene": {
      const target = action.parameters.scene_name?.trim();
      const matched =
        Boolean(obsState?.connected && target && obsState.current_scene === target) ||
        serverState === "active";
      return matched ? "active" : "idle";
    }
    case "obs_toggle_mute": {
      const input = action.parameters.input_name?.trim();
      const obsMuted =
        input && obsState?.muted_inputs
          ? obsState.muted_inputs[input]
          : undefined;
      if (obsMuted === true || serverState === "muted") return "muted";
      if (obsMuted === false || serverState === "active") return "active";
      return "idle";
    }
    default:
      return null;
  }
}

interface PeekState {
  button: ButtonItem;
  action?: ActionConfig;
  secondaryAction?: ActionConfig;
}

interface DeckTileProps {
  button: ButtonItem;
  action: ActionConfig | undefined;
  index: number;
  serverEntry: ButtonStateEntry | undefined;
  obsState: ObsLiveState | null;
  telemetry: SystemTelemetryPayload | null;
  micLevel: MicLevelPayload | null;
  toggleState: ToggleVisualState;
  visualStatus: "pending" | "succeeded" | "failed" | "rejected" | undefined;
  isFlashing: boolean;
  connectionConnected: boolean;
  onTilePointerDown: (
    button: ButtonItem,
    clientX: number,
    clientY: number,
    disabled: boolean,
  ) => void;
  onTilePointerMove: (clientX: number, clientY: number) => void;
  onTilePointerUp: (button: ButtonItem, disabled: boolean) => void;
  onTilePointerCancel: () => void;
  onTileKeyboardClick: (button: ButtonItem) => void;
}

const DeckTile = memo(function DeckTile({
  button,
  action,
  index,
  serverEntry,
  obsState,
  telemetry,
  micLevel,
  toggleState,
  visualStatus,
  isFlashing,
  connectionConnected,
  onTilePointerDown,
  onTilePointerMove,
  onTilePointerUp,
  onTilePointerCancel,
  onTileKeyboardClick,
}: DeckTileProps) {
  const isLocalFolder = action?.type === "folder";
  const isMonitorTile = action?.type === "system_monitor";
  const isLocalInteractive =
    action?.type === "discord_mixer" || action?.type === "approval_relay";
  const disabled = isLocalFolder || isMonitorTile || isLocalInteractive
    ? !action?.enabled
    : !connectionConnected || !action || !action.enabled;

  const ctrlKind = getStatefulControlKind(action);
  const obsTileState = resolveObsTileState(
    action,
    serverEntry?.state,
    obsState,
  );
  const toggleStatesList =
    action?.type === "toggle" ? (action.parameters.states ?? []) : [];
  const isToggleAction = toggleStatesList.length >= 2;
  const toggleIndex = isToggleAction
    ? (serverEntry?.toggle_index ?? 0) % toggleStatesList.length
    : 0;
  const activeToggleItem = isToggleAction
    ? toggleStatesList[toggleIndex]
    : undefined;
  const isSoundPlaying = Boolean(serverEntry?.playing);
  const isStateful = ctrlKind !== null || obsTileState !== null || isToggleAction;

  let stateClass = "";
  if (visualStatus === "failed" || visualStatus === "rejected") {
    stateClass = " is-muted";
  } else if (obsTileState !== null) {
    if (obsTileState === "live") {
      stateClass = " is-live";
    } else if (obsTileState === "muted") {
      stateClass = " is-muted";
    } else if (obsTileState === "active") {
      stateClass = " is-on";
    }
    if (isFlashing) {
      stateClass += " flash";
    }
  } else if (isToggleAction) {
    if (toggleIndex > 0) {
      stateClass = " is-on";
    }
    if (isFlashing) {
      stateClass += " flash";
    }
  } else if (isStateful) {
    if (toggleState === "muted") {
      stateClass = " is-muted";
    } else if (toggleState === "on") {
      stateClass = " is-on";
    }
    if (isFlashing) {
      stateClass += " flash";
    }
  } else {
    if (isFlashing) {
      stateClass = " flash";
    } else if (visualStatus === "succeeded") {
      stateClass = " is-succeeded";
    }
  }
  if (isSoundPlaying) {
    stateClass += " is-playing";
  }

  const effectiveIcon = activeToggleItem?.icon || button.icon;
  const brandHint = useMemo(() => resolveBrandAccentForAction(action), [action]);
  const [extractedColor, setExtractedColor] = useState<string | null>(() => {
    const cached = getCachedIconAccent(effectiveIcon);
    return cached ?? null;
  });

  useEffect(() => {
    if (!effectiveIcon || !effectiveIcon.startsWith("data:image/")) {
      setExtractedColor(null);
      return;
    }
    const cached = getCachedIconAccent(effectiveIcon);
    if (cached !== undefined) {
      setExtractedColor(cached);
      return;
    }
    let cancelled = false;
    void extractDominantAccentFromDataUrl(effectiveIcon).then((hex) => {
      if (!cancelled) setExtractedColor(hex);
    });
    return () => {
      cancelled = true;
    };
  }, [effectiveIcon]);

  const rawManualColor = activeToggleItem?.color || button.color;
  const hasManualColor = !isAutoOrNeutralColor(rawManualColor);
  const effectiveColor = hasManualColor
    ? rawManualColor!
    : (extractedColor ?? brandHint ?? rawManualColor ?? "#8e8e93");

  const dataCommand =
    action?.type === "system_control"
      ? action.parameters.control
      : action?.type;

  const cls = `key${stateClass}`;
  const keyStyle = {
    "--i": index,
    "--c": effectiveColor,
    ...(obsTileState === "live"
      ? { "--dot": "#ff453a" }
      : isSoundPlaying || (isStateful && effectiveColor)
        ? { "--dot": effectiveColor }
        : {}),
  } as CSSProperties;

  const showStatusDot =
    obsTileState === "live" ||
    obsTileState === "active" ||
    isSoundPlaying ||
    (ctrlKind !== null && toggleState === "on");

  const baseLabel =
    ctrlKind === "mic_mute" && toggleState === "muted"
      ? "Mic Muted"
      : ctrlKind === "mute_toggle" && toggleState === "muted"
        ? "Muted"
        : action?.type === "obs_toggle_mute" && obsTileState === "muted"
          ? `${button.label} (Muted)`
          : button.label;
  const displayLabel = activeToggleItem?.label || baseLabel;

  return (
    <button
      type="button"
      className={cls}
      style={keyStyle}
      data-command={dataCommand}
      data-result={visualStatus}
      data-tint={hasManualColor ? "manual" : "auto"}
      aria-pressed={
        obsTileState !== null
          ? obsTileState !== "idle"
          : isToggleAction
            ? toggleIndex > 0
            : isStateful
              ? toggleState !== "off"
              : undefined
      }
      disabled={
        isLocalFolder
          ? !action?.enabled
          : connectionConnected && (!action || !action.enabled)
      }
      aria-disabled={disabled}
      title={displayLabel}
      onContextMenu={(e) => e.preventDefault()}
      onPointerDown={(e) => {
        if (e.button !== 0 && e.pointerType === "mouse") {
          return;
        }
        onTilePointerDown(button, e.clientX, e.clientY, disabled);
      }}
      onPointerMove={(e) => onTilePointerMove(e.clientX, e.clientY)}
      onPointerUp={() => onTilePointerUp(button, disabled)}
      onPointerCancel={() => onTilePointerCancel()}
      onClick={() => onTileKeyboardClick(button)}
    >
      {showStatusDot && <span className="key-dot" aria-hidden="true" />}
      {isToggleAction && (
        <span className="key-toggle-pill" aria-hidden="true">
          {toggleIndex + 1}/{toggleStatesList.length}
        </span>
      )}
      {isMonitorTile ? (
        <SystemMonitorTile
          metric={action?.parameters.monitor_metric ?? "cpu"}
          telemetry={telemetry}
          accent={effectiveColor}
          label={displayLabel}
        />
      ) : ctrlKind === "mic_mute" ? (
        <>
          <ReactiveMicVisual
            micLevel={micLevel}
            muted={toggleState === "muted"}
            size={32}
            accent={effectiveColor}
          />
          <span className="label">{displayLabel}</span>
        </>
      ) : (
        <>
          <DeckIcon name={effectiveIcon} size={32} />
          <span className="label">{displayLabel}</span>
        </>
      )}
    </button>
  );
});

export function App() {
  const deckSocket = useDeckSocket();
  const {
    isNativeShell,
    discoverySupported,
    hostAddress,
    savedHost,
    discoveredDesktops,
    isScanningDesktops,
    selectedDesktop,
    scanDesktops,
    selectDesktop,
    connectionState,
    pairingState,
    pairingError,
    pairedDeviceName,
    config,
    lastEvent,
    latencyMs,
    buttonFeedback,
    hostMicMuted,
    obsState,
    buttonStates,
    activeAppTheme,
    systemTelemetry,
    micLevel,
    discordMixerState,
    approvalRequests,
    audioMixerState,
    audioMixerError,
    submitPinPairing,
    switchHostConnection,
    unpairLocalDevice,
    triggerAction,
    measureLatency,
    setMixerOpen,
    setAppVolume,
    setAppMute,
    setMasterVolume,
    setDefaultAudioDevice,
    clearAudioMixerError,
    sendMediaControl,
    requestDiscordMixer,
    setDiscordUserVolume,
    setDiscordUserMute,
    respondApproval,
    reconnectNow,
  } = deckSocket;

  const wakeLock = useWakeLock(
    connectionState === "connected" && pairingState === "paired",
  );
  const [selectedPageId, setSelectedPageId] = useState<string | null>(null);
  const [pausedAutoSwitchForExe, setPausedAutoSwitchForExe] = useState<
    string | null
  >(null);
  const [manualProfileId, setManualProfileId] = useState<string | null>(null);
  const [folderStackByPage, setFolderStackByPage] = useState<
    Record<string, string[]>
  >({});
  const [dir, setDir] = useState<number>(1);
  const [enterKey, setEnterKey] = useState<number>(0);
  const [feedbackTick, setFeedbackTick] = useState<number>(Date.now());
  const [hostInput, setHostInput] = useState<string>(hostAddress);
  const [showManualIp, setShowManualIp] = useState<boolean>(false);
  const [pinInput, setPinInput] = useState<string>("");
  const [deviceNameInput, setDeviceNameInput] = useState<string>(() =>
    detectDefaultDeviceName(),
  );
  const [isPortrait, setIsPortrait] = useState<boolean>(getIsPortrait);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [mixerDrawerOpen, setMixerDrawerOpen] = useState<boolean>(false);
  const [gridPreset, setGridPreset] = useState<MobileGridPresetId>(loadGridPreset);
  const [hapticsEnabled, setHapticsEnabled] = useState<boolean>(loadHapticsEnabled);
  const [dynamicColorsEnabled, setDynamicColorsEnabled] = useState<boolean>(
    loadDynamicColorsEnabled,
  );
  const [peekTarget, setPeekTarget] = useState<PeekState | null>(null);
  const [controlPageTarget, setControlPageTarget] = useState<{
    button: ButtonItem;
    action?: ActionConfig;
  } | null>(null);
  const [whatsNewOpen, setWhatsNewOpen] = useState<boolean>(false);
  const checkedWhatsNewRef = useRef(false);
  const [toggleStates, setToggleStates] = useState<
    Record<string, ToggleVisualState>
  >({});
  const [momentaryFlashId, setMomentaryFlashId] = useState<string | null>(null);
  const isAndroidNative =
    typeof window !== "undefined" && Boolean(window.PocketDeckAndroid);
  const appVersion = useMemo(() => {
    const fallback =
      typeof __APP_VERSION__ === "string"
        ? normalizeVersion(__APP_VERSION__)
        : "1.4.0";
    if (isAndroidNative && window.PocketDeckAndroid?.getAppVersion) {
      try {
        return normalizeVersion(
          window.PocketDeckAndroid.getAppVersion() || fallback,
        );
      } catch {
        return fallback;
      }
    }
    return fallback;
  }, [isAndroidNative]);

  const handleDismissWhatsNew = useCallback(() => {
    try {
      window.localStorage.setItem(
        LAST_SEEN_VERSION_STORAGE_KEY,
        normalizeVersion(appVersion),
      );
    } catch {
      // Ignore storage errors.
    }
    setWhatsNewOpen(false);
  }, [appVersion]);

  useEffect(() => {
    if (checkedWhatsNewRef.current || pairingState === "checking") return;
    checkedWhatsNewRef.current = true;
    const current = normalizeVersion(appVersion);
    let lastSeen: string | null = null;
    try {
      lastSeen = window.localStorage.getItem(LAST_SEEN_VERSION_STORAGE_KEY);
    } catch {
      return;
    }
    if (!lastSeen) {
      const hasExistingDeck =
        pairingState === "paired" || Boolean(config && config.profiles.length > 0);
      if (!hasExistingDeck) {
        // Brand-new first-time install with empty deck: record version quietly.
        try {
          window.localStorage.setItem(LAST_SEEN_VERSION_STORAGE_KEY, current);
        } catch {
          // Ignore storage errors.
        }
        return;
      }
      setWhatsNewOpen(true);
      return;
    }
    if (normalizeVersion(lastSeen) !== current) {
      setWhatsNewOpen(true);
    }
  }, [appVersion, config, pairingState]);

  // Notify host to poll audio mixer every 1s only while the mixer drawer is open.
  useEffect(() => {
    if (pairingState !== "paired" || connectionState !== "connected") return;
    setMixerOpen(mixerDrawerOpen);
    return () => {
      if (mixerDrawerOpen) {
        setMixerOpen(false);
      }
    };
  }, [connectionState, mixerDrawerOpen, pairingState, setMixerOpen]);

  const fireHaptic = useCallback(
    (ms = 10) => {
      if (!hapticsEnabled) return;
      triggerHaptic(ms);
    },
    [hapticsEnabled],
  );

  const [updateState, setUpdateState] = useState<{
    checking: boolean;
    available: AndroidUpdateManifest | null;
    phase:
      | "idle"
      | "available"
      | "downloading"
      | "ready"
      | "permission_required"
      | "installing"
      | "error";
    progress: number;
    statusMessage: string | null;
    dismissed: boolean;
  }>({
    checking: false,
    available: null,
    phase: "idle",
    progress: 0,
    statusMessage: null,
    dismissed: false,
  });

  const checkForAndroidUpdate = useCallback(
    async (manual: boolean) => {
      if (!isAndroidNative) return;
      setUpdateState((prev) => ({
        ...prev,
        checking: true,
        dismissed: manual ? false : prev.dismissed,
        statusMessage: manual ? "Checking for updates..." : prev.statusMessage,
      }));
      try {
        const url = `${ANDROID_UPDATE_MANIFEST_URL}?t=${Date.now()}`;
        let rawJsonText: string;

        if (window.PocketDeckAndroid?.fetchUpdateManifest) {
          rawJsonText = await new Promise<string>((resolve, reject) => {
            const timeoutId = window.setTimeout(() => {
              delete window.__pocketdeckUpdateManifestResult;
              reject(new Error("Update check timed out (20s)"));
            }, 22000);
            window.__pocketdeckUpdateManifestResult = (res) => {
              window.clearTimeout(timeoutId);
              delete window.__pocketdeckUpdateManifestResult;
              if (res.ok && typeof res.body === "string") {
                resolve(res.body);
              } else {
                const detail =
                  res.error?.trim() ||
                  (res.status ? `HTTP ${res.status}` : "Network error");
                reject(new Error(detail));
              }
            };
            try {
              window.PocketDeckAndroid!.fetchUpdateManifest!(url);
            } catch (bridgeErr) {
              window.clearTimeout(timeoutId);
              delete window.__pocketdeckUpdateManifestResult;
              reject(bridgeErr instanceof Error ? bridgeErr : new Error(String(bridgeErr)));
            }
          });
        } else {
          const res = await fetch(url, { cache: "no-store" });
          if (!res.ok) {
            throw new Error(
              res.status === 404
                ? "HTTP 404 — No published Android update manifest found yet."
                : `HTTP ${res.status}`,
            );
          }
          rawJsonText = await res.text();
        }

        const manifest = JSON.parse(rawJsonText) as AndroidUpdateManifest;
        if (
          manifest &&
          typeof manifest.version === "string" &&
          typeof manifest.url === "string" &&
          compareSemver(manifest.version, appVersion) > 0
        ) {
          setUpdateState({
            checking: false,
            available: manifest,
            phase: "available",
            progress: 0,
            statusMessage: `Update v${manifest.version} available`,
            dismissed: false,
          });
        } else {
          setUpdateState((prev) => ({
            ...prev,
            checking: false,
            available: null,
            phase: "idle",
            statusMessage: manual ? `Up to date (v${appVersion})` : null,
          }));
        }
      } catch (err) {
        setUpdateState((prev) => ({
          ...prev,
          checking: false,
          phase: manual ? "error" : prev.phase,
          statusMessage: manual
            ? `Update check failed: ${
                err instanceof Error ? err.message : String(err)
              }`
            : null,
        }));
      }
    },
    [appVersion, isAndroidNative],
  );

  useEffect(() => {
    if (!isAndroidNative) return;
    void checkForAndroidUpdate(false);
    const periodicTimer = window.setInterval(() => {
      void checkForAndroidUpdate(false);
    }, 6 * 60 * 60 * 1000);
    return () => {
      window.clearInterval(periodicTimer);
    };
  }, [checkForAndroidUpdate, isAndroidNative]);

  useEffect(() => {
    if (!isAndroidNative) return;
    window.__pocketdeckUpdateEvent = (event: AndroidUpdateEvent) => {
      setUpdateState((prev) => ({
        ...prev,
        dismissed: false,
        phase: event.status,
        progress:
          typeof event.progress === "number"
            ? Math.max(0, Math.min(100, event.progress))
            : prev.progress,
        statusMessage: event.message ?? prev.statusMessage,
      }));
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      setUpdateState((prev) => {
        if (
          prev.phase === "permission_required" &&
          window.PocketDeckAndroid?.canInstallPackages?.()
        ) {
          return {
            ...prev,
            phase: "ready",
            statusMessage: "Permission granted. Tap Install to finish updating.",
          };
        }
        return prev;
      });
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      delete window.__pocketdeckUpdateEvent;
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [isAndroidNative]);

  const handleTriggerUpdateAction = () => {
    const manifest = updateState.available;
    if (!manifest || !window.PocketDeckAndroid) return;
    if (updateState.phase === "permission_required") {
      if (window.PocketDeckAndroid.canInstallPackages?.()) {
        window.PocketDeckAndroid.installDownloadedUpdate?.();
      } else {
        window.PocketDeckAndroid.openInstallPermissionSettings?.();
      }
      return;
    }
    if (updateState.phase === "ready") {
      if (window.PocketDeckAndroid.canInstallPackages?.() === false) {
        setUpdateState((prev) => ({
          ...prev,
          phase: "permission_required",
          statusMessage: "Allow installing unknown apps for PocketDeck to update.",
        }));
        window.PocketDeckAndroid.openInstallPermissionSettings?.();
        return;
      }
      window.PocketDeckAndroid.installDownloadedUpdate?.();
      return;
    }
    setUpdateState((prev) => ({
      ...prev,
      phase: "downloading",
      progress: 0,
      statusMessage: `Downloading v${manifest.version}...`,
    }));
    window.PocketDeckAndroid.downloadAndInstallUpdate?.(
      manifest.url,
      manifest.version,
    );
  };

  const swipeStartRef = useRef<{ x: number; y: number } | null>(null);
  const swipeConsumedRef = useRef<boolean>(false);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressOriginRef = useRef<{ x: number; y: number } | null>(null);
  const longPressConsumedRef = useRef<boolean>(false);
  const pointerMovedRef = useRef<boolean>(false);
  const pointerHandledClickRef = useRef<boolean>(false);
  const pointerDownHapticFiredRef = useRef<boolean>(false);
  const lastProcessedFeedbackRef = useRef<Record<string, number>>({});
  const flashTimerRef = useRef<number | null>(null);

  const fullscreenSupported = useMemo(
    () => isAndroidNative || canUseFullscreen(),
    [isAndroidNative],
  );

  useEffect(() => {
    if (hostAddress && !hostInput) {
      setHostInput(hostAddress);
    }
  }, [hostAddress, hostInput]);

  useEffect(() => {
    const now = Date.now();
    const hasRecentFeedback = Object.values(buttonFeedback).some(
      (fb) => fb.status === "pending" || now - fb.updatedAt < 4000,
    );
    if (!hasRecentFeedback) return;
    const timer = window.setInterval(() => {
      setFeedbackTick(Date.now());
    }, 350);
    return () => window.clearInterval(timer);
  }, [buttonFeedback]);

  useEffect(() => {
    const updateOrientation = () => {
      setIsPortrait(getIsPortrait());
    };
    const mql = window.matchMedia?.("(orientation: portrait)");
    mql?.addEventListener?.("change", updateOrientation);
    window.addEventListener("resize", updateOrientation);
    return () => {
      mql?.removeEventListener?.("change", updateOrientation);
      window.removeEventListener("resize", updateOrientation);
    };
  }, []);

  useEffect(() => {
    const handleFsChange = () => {
      const doc = document as Document & { webkitFullscreenElement?: Element };
      setIsFullscreen(
        Boolean(document.fullscreenElement || doc.webkitFullscreenElement),
      );
    };
    document.addEventListener("fullscreenchange", handleFsChange);
    document.addEventListener("webkitfullscreenchange", handleFsChange);
    return () => {
      document.removeEventListener("fullscreenchange", handleFsChange);
      document.removeEventListener("webkitfullscreenchange", handleFsChange);
    };
  }, []);

  useEffect(() => {
    if (!peekTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPeekTarget(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [peekTarget]);

  const currentFgExeLower = normalizeExeBasename(activeAppTheme?.exeName) || null;
  const cleanActiveAppName = useMemo(
    () => formatCleanAppName(activeAppTheme?.appName, activeAppTheme?.exeName),
    [activeAppTheme?.appName, activeAppTheme?.exeName],
  );

  const homeProfile = useMemo(() => {
    if (!config || config.profiles.length === 0) return null;
    return (
      config.profiles.find((p) => !p.auto_switch_exe?.trim()) ??
      config.profiles[0]
    );
  }, [config]);

  // Strict exact case-insensitive match on the normalized .exe basename.
  // Never uses empty-string or substring fallbacks.
  const matchedFgProfile = useMemo(() => {
    if (!config || !currentFgExeLower) return null;
    return matchProfileByExe(config.profiles, currentFgExeLower);
  }, [config, currentFgExeLower]);

  // Clear pausedAutoSwitchForExe and hide the Resume popup whenever the paused app
  // is closed, no longer foreground, or has no matching auto-switch profile.
  useEffect(() => {
    if (!pausedAutoSwitchForExe) return;
    if (
      !currentFgExeLower ||
      currentFgExeLower !== pausedAutoSwitchForExe ||
      !matchedFgProfile
    ) {
      setPausedAutoSwitchForExe(null);
      setManualProfileId(null);
      setSelectedPageId(null);
    }
  }, [currentFgExeLower, matchedFgProfile, pausedAutoSwitchForExe]);

  const hostActiveProfile = useMemo(() => {
    if (!config || config.profiles.length === 0) return null;
    return (
      config.profiles.find((p) => p.id === config.active_profile_id) ??
      homeProfile
    );
  }, [config, homeProfile]);

  const activeProfile = useMemo(() => {
    if (!config || config.profiles.length === 0) return null;
    if (
      pausedAutoSwitchForExe &&
      currentFgExeLower === pausedAutoSwitchForExe &&
      matchedFgProfile &&
      manualProfileId
    ) {
      const pinned = config.profiles.find((p) => p.id === manualProfileId);
      if (pinned) return pinned;
    }
    if (matchedFgProfile) {
      return matchedFgProfile;
    }
    // Never fall back to a stale auto-switch profile (e.g. Discord) when the live
    // foreground app has no matching profile of its own.
    if (hostActiveProfile && !hostActiveProfile.auto_switch_exe?.trim()) {
      return hostActiveProfile;
    }
    return homeProfile;
  }, [
    config,
    currentFgExeLower,
    homeProfile,
    hostActiveProfile,
    manualProfileId,
    matchedFgProfile,
    pausedAutoSwitchForExe,
  ]);

  const showResumeAutoSwitch = Boolean(
    !settingsOpen &&
      !mixerDrawerOpen &&
      pairingState === "paired" &&
      pausedAutoSwitchForExe !== null &&
      currentFgExeLower !== null &&
      currentFgExeLower === pausedAutoSwitchForExe &&
      matchedFgProfile !== null,
  );

  const activePageIndex = useMemo(() => {
    if (!activeProfile || activeProfile.pages.length === 0) return -1;
    const idx = activeProfile.pages.findIndex((pg) => pg.id === selectedPageId);
    return idx >= 0 ? idx : 0;
  }, [activeProfile, selectedPageId]);

  const activePage =
    activeProfile && activePageIndex >= 0
      ? activeProfile.pages[activePageIndex]
      : null;

  const actionsById = useMemo(() => {
    const map = new Map<string, ActionConfig>();
    for (const action of config?.actions ?? []) {
      map.set(action.id, action);
    }
    return map;
  }, [config]);

  const activeFolderChain = useMemo(() => {
    if (!activePage) return [];
    const rawStack = folderStackByPage[activePage.id] ?? [];
    const chain: Array<{ action: ActionConfig; label: string }> = [];
    let parentButtons = activePage.buttons;
    for (const folderActionId of rawStack) {
      const action = actionsById.get(folderActionId);
      if (!action || action.type !== "folder" || !action.enabled) break;
      const parentBtn = parentButtons.find((b) => b.action_id === folderActionId);
      chain.push({
        action,
        label: parentBtn?.label ?? action.name ?? "Folder",
      });
      parentButtons = action.parameters.buttons ?? [];
    }
    return chain;
  }, [activePage, actionsById, folderStackByPage]);

  const activeFolder =
    activeFolderChain.length > 0
      ? activeFolderChain[activeFolderChain.length - 1]
      : null;

  const showHomeBackButton = Boolean(
    !settingsOpen &&
      !mixerDrawerOpen &&
      pairingState === "paired" &&
      activeFolderChain.length === 0 &&
      homeProfile &&
      activeProfile &&
      activeProfile.id !== homeProfile.id,
  );

  const activeSurface = useMemo(() => {
    if (!activePage) return null;
    if (activeFolder) {
      return {
        isFolder: true as const,
        name: activeFolder.label,
        grid: activeFolder.action.parameters.grid ?? activePage.grid,
        buttons: activeFolder.action.parameters.buttons ?? [],
      };
    }
    return {
      isFolder: false as const,
      name: activePage.name,
      grid: activePage.grid,
      buttons: activePage.buttons,
    };
  }, [activeFolder, activePage]);

  const presetMeta = MOBILE_GRID_PRESETS[gridPreset];

  const shouldTranspose = useMemo(() => {
    if (!activeSurface) return false;
    const { columns, rows } = activeSurface.grid;
    if (columns === rows) return false;
    if (isPortrait) {
      return (
        columns > rows &&
        columns <= presetMeta.portraitRows &&
        rows <= presetMeta.portraitCols
      );
    }
    return (
      rows > columns &&
      rows <= presetMeta.landscapeCols &&
      columns <= presetMeta.landscapeRows
    );
  }, [activeSurface, isPortrait, presetMeta]);

  const gridDimensions = useMemo(() => {
    const portraitCols = presetMeta.portraitCols;
    let portraitRows = presetMeta.portraitRows;
    const landscapeCols = presetMeta.landscapeCols;
    let landscapeRows = presetMeta.landscapeRows;

    if (activeSurface) {
      const btnCount =
        (activeSurface.isFolder
          ? activeSurface.buttons.filter((b) => !(b.row === 0 && b.col === 0))
              .length + 1
          : activeSurface.buttons.length);
      portraitRows = Math.max(portraitRows, Math.ceil(btnCount / portraitCols));
      landscapeRows = Math.max(landscapeRows, Math.ceil(btnCount / landscapeCols));
    }

    return {
      landscapeCols,
      landscapeRows,
      portraitCols,
      portraitRows,
      effectiveCols: isPortrait ? portraitCols : landscapeCols,
      effectiveRows: isPortrait ? portraitRows : landscapeRows,
    };
  }, [activeSurface, isPortrait, presetMeta]);

  const gridSlots = useMemo(() => {
    if (!activeSurface) return [];
    const cols = gridDimensions.effectiveCols;
    const rows = gridDimensions.effectiveRows;
    const slots: Array<{
      row: number;
      col: number;
      button: ButtonItem | null;
      isFolderBack?: boolean;
    }> = [];

    const makeBackButton = (): ButtonItem => ({
      id: FOLDER_BACK_BUTTON_ID,
      label: "Back",
      icon: "arrow-left",
      color: "#8E8E93",
      row: 0,
      col: 0,
      action_id: null,
    });

    const cellGrid: Array<Array<{ button: ButtonItem | null; isFolderBack?: boolean }>> =
      Array.from({ length: rows }, () =>
        Array.from({ length: cols }, () => ({ button: null })),
      );

    if (activeSurface.isFolder && rows > 0 && cols > 0) {
      cellGrid[0][0] = { button: makeBackButton(), isFolderBack: true };
    }

    const overflow: ButtonItem[] = [];
    for (const btn of activeSurface.buttons) {
      if (activeSurface.isFolder && btn.row === 0 && btn.col === 0) {
        continue;
      }
      const vRow = shouldTranspose ? btn.col : btn.row;
      const vCol = shouldTranspose ? btn.row : btn.col;
      if (
        vRow >= 0 &&
        vRow < rows &&
        vCol >= 0 &&
        vCol < cols &&
        cellGrid[vRow][vCol].button === null
      ) {
        cellGrid[vRow][vCol] = { button: btn };
      } else {
        overflow.push(btn);
      }
    }

    let overflowIdx = 0;
    for (let r = 0; r < rows && overflowIdx < overflow.length; r += 1) {
      for (let c = 0; c < cols && overflowIdx < overflow.length; c += 1) {
        if (cellGrid[r][c].button === null) {
          cellGrid[r][c] = { button: overflow[overflowIdx] };
          overflowIdx += 1;
        }
      }
    }

    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < cols; col += 1) {
        slots.push({
          row,
          col,
          button: cellGrid[row][col].button,
          isFolderBack: cellGrid[row][col].isFolderBack,
        });
      }
    }
    return slots;
  }, [
    activeSurface,
    gridDimensions.effectiveCols,
    gridDimensions.effectiveRows,
    shouldTranspose,
  ]);

  const latestErrorFeedback = useMemo(() => {
    let latest: { message: string; updatedAt: number } | null = null;
    for (const fb of Object.values(buttonFeedback)) {
      if (
        (fb.status === "failed" || fb.status === "rejected") &&
        feedbackTick - fb.updatedAt < 4000 &&
        (!latest || fb.updatedAt > latest.updatedAt)
      ) {
        latest = { message: fb.message, updatedAt: fb.updatedAt };
      }
    }
    return latest;
  }, [buttonFeedback, feedbackTick]);

  const clearLongPressTimer = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressOriginRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      clearLongPressTimer();
      if (flashTimerRef.current !== null) {
        window.clearTimeout(flashTimerRef.current);
      }
    };
  }, [clearLongPressTimer]);

  // Sync real Windows microphone mute state from HOST_STATE on load / reconnect / remote change.
  useEffect(() => {
    if (hostMicMuted === null || !config) return;
    const nextMicState: ToggleVisualState = hostMicMuted ? "muted" : "on";
    setToggleStates((prev) => {
      let changed = false;
      const next = { ...prev };
      const allButtons = [
        ...config.profiles.flatMap((p) => p.pages.flatMap((pg) => pg.buttons)),
        ...config.actions
          .filter((a) => a.type === "folder")
          .flatMap((a) => a.parameters.buttons ?? []),
      ];
      for (const btn of allButtons) {
        const action = btn.action_id ? actionsById.get(btn.action_id) : undefined;
        if (
          getStatefulControlKind(action) === "mic_mute" &&
          next[btn.id] !== nextMicState
        ) {
          next[btn.id] = nextMicState;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [actionsById, config, hostMicMuted]);

  // Sync stateful toggle keys (mic_mute, mute_toggle, media_play_pause) from ACTION_RESULT.
  useEffect(() => {
    if (!config) return;
    const buttonsById = new Map<string, ButtonItem>();
    for (const profile of config.profiles) {
      for (const page of profile.pages) {
        for (const btn of page.buttons) {
          buttonsById.set(btn.id, btn);
        }
      }
    }
    for (const action of config.actions) {
      if (action.type === "folder") {
        for (const btn of action.parameters.buttons ?? []) {
          buttonsById.set(btn.id, btn);
        }
      }
    }

    for (const [buttonId, fb] of Object.entries(buttonFeedback)) {
      if (fb.status !== "succeeded") continue;
      if (lastProcessedFeedbackRef.current[buttonId] === fb.updatedAt) continue;
      lastProcessedFeedbackRef.current[buttonId] = fb.updatedAt;

      const btn = buttonsById.get(buttonId);
      const action = btn?.action_id ? actionsById.get(btn.action_id) : undefined;
      const ctrlKind = getStatefulControlKind(action);
      if (!ctrlKind) continue;

      setToggleStates((prev) => {
        if (ctrlKind === "mic_mute") {
          const msg = fb.message.toLowerCase();
          const nextState: ToggleVisualState = msg.includes("unmuted")
            ? "on"
            : msg.includes("muted")
              ? "muted"
              : prev[buttonId] === "muted"
                ? "on"
                : "muted";
          return { ...prev, [buttonId]: nextState };
        }
        if (ctrlKind === "mute_toggle") {
          const nextState: ToggleVisualState =
            prev[buttonId] === "muted" ? "off" : "muted";
          return { ...prev, [buttonId]: nextState };
        }
        // media_play_pause
        const nextState: ToggleVisualState =
          prev[buttonId] === "on" ? "off" : "on";
        return { ...prev, [buttonId]: nextState };
      });
    }
  }, [actionsById, buttonFeedback, config]);

  const setPage = useCallback(
    (index: number, explicitDir?: number) => {
      if (!activeProfile || activeProfile.pages.length <= 1) return;
      const count = activeProfile.pages.length;
      const wrapped = ((index % count) + count) % count;
      const nextPage = activeProfile.pages[wrapped];
      if (!nextPage || nextPage.id === activePage?.id) return;
      if (
        currentFgExeLower &&
        matchedFgProfile &&
        activeProfile.auto_switch_exe?.trim()
      ) {
        setPausedAutoSwitchForExe(currentFgExeLower);
        setManualProfileId(activeProfile.id);
      }
      setDir(explicitDir ?? (wrapped > activePageIndex ? 1 : -1));
      setEnterKey((k) => k + 1);
      setSelectedPageId(nextPage.id);
    },
    [
      activePage?.id,
      activePageIndex,
      activeProfile,
      currentFgExeLower,
      matchedFgProfile,
    ],
  );

  const handleReturnHome = useCallback(() => {
    if (!homeProfile) return;
    fireHaptic(8);
    wakeLock.ensureFromGesture();
    if (currentFgExeLower && matchedFgProfile) {
      setPausedAutoSwitchForExe(currentFgExeLower);
      setManualProfileId(homeProfile.id);
    } else {
      setPausedAutoSwitchForExe(null);
      setManualProfileId(null);
    }
    setDir(-1);
    setEnterKey((k) => k + 1);
    setSelectedPageId(homeProfile.pages[0]?.id ?? null);
    setFolderStackByPage((prev) => {
      const homePageId = homeProfile.pages[0]?.id;
      if (!homePageId || !prev[homePageId]?.length) return prev;
      return { ...prev, [homePageId]: [] };
    });
  }, [
    currentFgExeLower,
    fireHaptic,
    homeProfile,
    matchedFgProfile,
    wakeLock,
  ]);

  const handleResumeAutoSwitch = useCallback(() => {
    fireHaptic(8);
    wakeLock.ensureFromGesture();
    setPausedAutoSwitchForExe(null);
    setManualProfileId(null);
    setDir(1);
    setEnterKey((k) => k + 1);
    // Switch strictly to the current live foreground app's matched page, or Home if none.
    const targetProfile = matchedFgProfile ?? homeProfile;
    setSelectedPageId(targetProfile?.pages[0]?.id ?? null);
  }, [fireHaptic, homeProfile, matchedFgProfile, wakeLock]);

  useEffect(() => {
    if (pairingState !== "paired") return;
    const onKey = (e: KeyboardEvent) => {
      if (peekTarget) return;
      if (e.key === "ArrowRight") setPage(activePageIndex + 1, 1);
      if (e.key === "ArrowLeft") setPage(activePageIndex - 1, -1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activePageIndex, pairingState, peekTarget, setPage]);

  const popFolder = useCallback(() => {
    if (!activePage) return;
    fireHaptic(8);
    wakeLock.ensureFromGesture();
    setDir(-1);
    setEnterKey((k) => k + 1);
    setFolderStackByPage((prev) => {
      const current = prev[activePage.id] ?? [];
      if (current.length === 0) return prev;
      return {
        ...prev,
        [activePage.id]: current.slice(0, -1),
      };
    });
  }, [activePage, fireHaptic, wakeLock]);

  const pushFolder = useCallback(
    (folderActionId: string) => {
      if (!activePage) return;
      setDir(1);
      setEnterKey((k) => k + 1);
      setFolderStackByPage((prev) => {
        const validIds = activeFolderChain.map((item) => item.action.id);
        return {
          ...prev,
          [activePage.id]: [...validIds, folderActionId],
        };
      });
    },
    [activeFolderChain, activePage],
  );

  const handleTileExecute = useCallback(
    (button: ButtonItem, skipHaptic = false) => {
      if (!skipHaptic) {
        fireHaptic(10);
      }
      wakeLock.ensureFromGesture();
      const action = button.action_id
        ? actionsById.get(button.action_id)
        : undefined;
      if (action?.type === "folder" && action.enabled) {
        pushFolder(action.id);
        return;
      }
      if (action?.type === "discord_mixer" || action?.type === "approval_relay") {
        setControlPageTarget({ button, action });
        return;
      }
      if (action?.type === "system_monitor") {
        return;
      }
      if (!getStatefulControlKind(action)) {
        setMomentaryFlashId(button.id);
        if (flashTimerRef.current !== null) {
          window.clearTimeout(flashTimerRef.current);
        }
        flashTimerRef.current = window.setTimeout(() => {
          setMomentaryFlashId((cur) => (cur === button.id ? null : cur));
        }, 220);
      }
      if (connectionState !== "connected") {
        reconnectNow();
        return;
      }
      if (!button.action_id) return;
      triggerAction(button.id, button.action_id);
    },
    [
      actionsById,
      connectionState,
      fireHaptic,
      pushFolder,
      reconnectNow,
      triggerAction,
      wakeLock,
    ],
  );

  const beginSwipe = useCallback((x: number, y: number) => {
    swipeStartRef.current = { x, y };
    swipeConsumedRef.current = false;
  }, []);

  const finishSwipe = useCallback(
    (x: number, y: number) => {
      const start = swipeStartRef.current;
      swipeStartRef.current = null;
      if (!start) return;
      const dx = x - start.x;
      const dy = y - start.y;
      if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.35) {
        if (activeFolderChain.length > 0 && dx > 0) {
          swipeConsumedRef.current = true;
          popFolder();
          return;
        }
        if (
          activeFolderChain.length === 0 &&
          activeProfile &&
          activeProfile.pages.length > 1
        ) {
          swipeConsumedRef.current = true;
          fireHaptic(6);
          const d = dx < 0 ? 1 : -1;
          setPage(activePageIndex + d, d);
        }
      }
    },
    [activeFolderChain.length, activePageIndex, activeProfile, fireHaptic, popFolder, setPage],
  );

  const handleTilePointerDown = useCallback(
    (button: ButtonItem, clientX: number, clientY: number, disabled: boolean) => {
      clearLongPressTimer();
      longPressConsumedRef.current = false;
      pointerMovedRef.current = false;
      pointerHandledClickRef.current = false;
      pointerDownHapticFiredRef.current = false;
      longPressOriginRef.current = { x: clientX, y: clientY };
      if (!disabled) {
        fireHaptic(8);
        pointerDownHapticFiredRef.current = true;
      }
      longPressTimerRef.current = window.setTimeout(() => {
        longPressConsumedRef.current = true;
        longPressTimerRef.current = null;
        fireHaptic(18);
        const secondaryAction = button.secondary_action_id
          ? actionsById.get(button.secondary_action_id)
          : undefined;
        if (button.secondary_action_id && secondaryAction?.enabled) {
          if (secondaryAction.type === "folder") {
            pushFolder(secondaryAction.id);
            return;
          }
          setMomentaryFlashId(button.id);
          if (flashTimerRef.current !== null) {
            window.clearTimeout(flashTimerRef.current);
          }
          flashTimerRef.current = window.setTimeout(() => {
            setMomentaryFlashId((cur) => (cur === button.id ? null : cur));
          }, 220);
          if (connectionState === "connected") {
            triggerAction(button.id, secondaryAction.id);
          } else {
            reconnectNow();
          }
          return;
        }
        const action = button.action_id
          ? actionsById.get(button.action_id)
          : undefined;
        if (supportsDedicatedControlPage(action)) {
          setControlPageTarget({ button, action });
          return;
        }
        setPeekTarget({ button, action, secondaryAction });
      }, 420);
    },
    [
      actionsById,
      clearLongPressTimer,
      connectionState,
      fireHaptic,
      pushFolder,
      reconnectNow,
      triggerAction,
    ],
  );

  const handleTilePointerMove = useCallback(
    (clientX: number, clientY: number) => {
      const origin = longPressOriginRef.current;
      if (!origin) return;
      if (Math.hypot(clientX - origin.x, clientY - origin.y) > 12) {
        pointerMovedRef.current = true;
        clearLongPressTimer();
      }
    },
    [clearLongPressTimer],
  );

  const handleTilePointerUp = useCallback(
    (button: ButtonItem, disabled: boolean) => {
      clearLongPressTimer();
      pointerHandledClickRef.current = true;
      if (
        disabled ||
        pointerMovedRef.current ||
        longPressConsumedRef.current ||
        swipeConsumedRef.current
      ) {
        longPressConsumedRef.current = false;
        swipeConsumedRef.current = false;
        pointerMovedRef.current = false;
        return;
      }
      handleTileExecute(button, pointerDownHapticFiredRef.current);
    },
    [clearLongPressTimer, handleTileExecute],
  );

  const handleTilePointerCancel = useCallback(() => {
    clearLongPressTimer();
    pointerMovedRef.current = false;
    longPressConsumedRef.current = false;
    pointerDownHapticFiredRef.current = false;
  }, [clearLongPressTimer]);

  const handleTileKeyboardClick = useCallback(
    (button: ButtonItem) => {
      if (pointerHandledClickRef.current) {
        pointerHandledClickRef.current = false;
        return;
      }
      if (longPressConsumedRef.current) {
        longPressConsumedRef.current = false;
        return;
      }
      if (swipeConsumedRef.current) {
        swipeConsumedRef.current = false;
        return;
      }
      handleTileExecute(button);
    },
    [handleTileExecute],
  );

  const handleToggleFullscreen = async () => {
    if (isAndroidNative && window.PocketDeckAndroid?.setFullscreen) {
      const next = !isFullscreen;
      window.PocketDeckAndroid.setFullscreen(next);
      setIsFullscreen(next);
      return;
    }
    const doc = document as Document & {
      webkitFullscreenElement?: Element;
      webkitExitFullscreen?: () => Promise<void> | void;
    };
    const docEl = document.documentElement as HTMLElement & {
      webkitRequestFullscreen?: () => Promise<void> | void;
    };
    try {
      if (document.fullscreenElement || doc.webkitFullscreenElement) {
        if (document.exitFullscreen) {
          await document.exitFullscreen();
        } else if (doc.webkitExitFullscreen) {
          await doc.webkitExitFullscreen();
        }
      } else if (docEl.requestFullscreen) {
        await docEl.requestFullscreen();
      } else if (docEl.webkitRequestFullscreen) {
        await docEl.webkitRequestFullscreen();
      }
    } catch {
      // Ignore fullscreen denials on restricted browsers.
    }
  };

  const handleHostInputChange = (value: string) => {
    setHostInput(value);
    const parsed = parseHostInput(value);
    if (parsed?.pin) {
      setPinInput(parsed.pin);
    }
  };

  const handlePasteQrUrl = async () => {
    try {
      const text = await navigator.clipboard?.readText();
      if (text) {
        const trimmed = text.trim();
        const parsed = parseHostInput(trimmed);
        setHostInput(parsed ? parsed.host : trimmed);
        if (parsed?.pin) {
          setPinInput(parsed.pin);
        }
      }
    } catch {
      // Clipboard read may be denied by OS/browser policy.
    }
  };

  const handlePairSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const useManual = isNativeShell && (showManualIp || !discoverySupported);
    const ok = submitPinPairing(
      pinInput,
      deviceNameInput,
      useManual ? hostInput : undefined,
    );
    if (ok && useManual) {
      const parsed = parseHostInput(hostInput);
      if (parsed) {
        setHostInput(parsed.host);
      }
    }
  };

  const showInstallHint = !isStandaloneDisplay() && !isNativeShell;
  const headerTitle = settingsOpen
    ? "Settings"
    : mixerDrawerOpen
      ? "Sound Mixer"
      : pairingState === "paired"
        ? (activeFolder?.label ??
            activePage?.name ??
            activeProfile?.name ??
            "PocketDeck")
        : "PocketDeck";
  const headerSubtitle =
    !settingsOpen && !mixerDrawerOpen && pairingState === "paired" && activeProfile
      ? activeFolder && activePage
        ? `${activeProfile.name} · ${activePage.name}`
        : dynamicColorsEnabled && cleanActiveAppName
          ? `${activeProfile.name} · ${cleanActiveAppName}`
          : activeProfile.name
      : null;

  const dynamicThemeStyle: CSSProperties =
    dynamicColorsEnabled && activeAppTheme
      ? ({
          "--accent": activeAppTheme.accentHex,
          "--accent-glow": `color-mix(in srgb, ${activeAppTheme.accentHex} 38%, transparent)`,
          "--surface-tint": activeAppTheme.bgTintHex,
        } as CSSProperties)
      : {};

  const preferredDark = (() => {
    if (!isAndroidNative) return true;
    try {
      return window.localStorage.getItem("pocketdeck:android_theme") === "dark";
    } catch {
      return false;
    }
  })();

  if (controlPageTarget) {
    return (
      <>
        <DedicatedControlPage
          button={controlPageTarget.button}
          action={controlPageTarget.action}
          telemetry={systemTelemetry}
          micLevel={micLevel}
          hostMicMuted={hostMicMuted}
          mixer={audioMixerState}
          discordMixer={discordMixerState}
          approvals={approvalRequests}
          obsState={obsState}
          connected={connectionState === "connected"}
          dark={preferredDark}
          onBack={() => setControlPageTarget(null)}
          onTrigger={() => handleTileExecute(controlPageTarget.button)}
          onMasterAudio={setMasterVolume}
          onSelectDevice={setDefaultAudioDevice}
          onMediaControl={sendMediaControl}
          onRequestDiscordMixer={requestDiscordMixer}
          onDiscordUserVolume={setDiscordUserVolume}
          onDiscordUserMute={setDiscordUserMute}
          onRespondApproval={respondApproval}
          onRequestMixer={setMixerOpen}
          onHaptic={fireHaptic}
        />
        <ApprovalPopupOverlay
          requests={approvalRequests}
          onRespond={respondApproval}
          onHaptic={fireHaptic}
          dark={preferredDark}
        />
      </>
    );
  }

  if (isAndroidNative) {
    const peekAction = peekTarget?.action;
    const renderDeckContent = () => (
      <>
        {showResumeAutoSwitch && matchedFgProfile && (
          <div className="autoswitch-bar" role="status" aria-live="polite">
            <span className="autoswitch-bar-label">
              Auto-switch paused
              {matchedFgProfile.name
                ? ` (${matchedFgProfile.name})`
                : cleanActiveAppName
                  ? ` (${cleanActiveAppName})`
                  : ""}
            </span>
            <button
              type="button"
              className="autoswitch-resume-btn"
              onClick={handleResumeAutoSwitch}
            >
              Resume Auto-Switch
            </button>
          </div>
        )}

        <main
          className="stage"
          onTouchStart={(e: ReactTouchEvent<HTMLElement>) => {
            const t = e.touches[0];
            if (t) beginSwipe(t.clientX, t.clientY);
          }}
          onTouchEnd={(e: ReactTouchEvent<HTMLElement>) => {
            const t = e.changedTouches[0];
            if (t) finishSwipe(t.clientX, t.clientY);
          }}
          onTouchCancel={() => {
            swipeStartRef.current = null;
          }}
          onPointerDown={(e: ReactPointerEvent<HTMLElement>) => {
            if (e.pointerType === "mouse") beginSwipe(e.clientX, e.clientY);
          }}
          onPointerUp={(e: ReactPointerEvent<HTMLElement>) => {
            if (e.pointerType === "mouse") finishSwipe(e.clientX, e.clientY);
          }}
          onContextMenu={(e) => e.preventDefault()}
        >
          {activePage && activeSurface ? (
            <div className="tray">
              <div
                key={`${activePage.id}-${activeFolder?.action.id ?? "root"}-${enterKey}`}
                className="grid enter"
                role="group"
                aria-label={`${activeSurface.name} keys`}
                style={
                  {
                    "--dir": dir,
                    "--cols-landscape": gridDimensions.landscapeCols,
                    "--rows-landscape": gridDimensions.landscapeRows,
                    "--cols-portrait": gridDimensions.portraitCols,
                    "--rows-portrait": gridDimensions.portraitRows,
                  } as CSSProperties
                }
              >
                {gridSlots.map(({ row, col, button, isFolderBack }, index) => {
                  if (!button) {
                    return (
                      <div
                        key={`empty-${row}-${col}`}
                        className="key-empty"
                        style={{ "--i": index } as CSSProperties}
                        aria-hidden="true"
                      />
                    );
                  }

                  if (isFolderBack) {
                    return (
                      <button
                        key={button.id}
                        type="button"
                        className="key"
                        data-tint={
                          isAutoOrNeutralColor(button.color) ? "auto" : "manual"
                        }
                        style={
                          {
                            "--i": index,
                            "--c": button.color || "#8e8e93",
                          } as CSSProperties
                        }
                        title="Back"
                        aria-label="Back to parent grid"
                        onContextMenu={(e) => e.preventDefault()}
                        onPointerDown={(e) => {
                          if (e.button !== 0 && e.pointerType === "mouse") {
                            return;
                          }
                          pointerMovedRef.current = false;
                          pointerHandledClickRef.current = false;
                          longPressOriginRef.current = {
                            x: e.clientX,
                            y: e.clientY,
                          };
                        }}
                        onPointerMove={(e) =>
                          handleTilePointerMove(e.clientX, e.clientY)
                        }
                        onPointerUp={() => {
                          pointerHandledClickRef.current = true;
                          if (
                            pointerMovedRef.current ||
                            swipeConsumedRef.current
                          ) {
                            pointerMovedRef.current = false;
                            swipeConsumedRef.current = false;
                            return;
                          }
                          popFolder();
                        }}
                        onPointerCancel={() => {
                          pointerMovedRef.current = false;
                        }}
                        onClick={() => {
                          if (pointerHandledClickRef.current) {
                            pointerHandledClickRef.current = false;
                            return;
                          }
                          if (swipeConsumedRef.current) {
                            swipeConsumedRef.current = false;
                            return;
                          }
                          popFolder();
                        }}
                      >
                        <DeckIcon name={button.icon} size={32} />
                        <span className="label">{button.label}</span>
                      </button>
                    );
                  }

                  const action = button.action_id
                    ? actionsById.get(button.action_id)
                    : undefined;
                  const recentFeedback = buttonFeedback[button.id];
                  const showFeedback =
                    recentFeedback &&
                    (recentFeedback.status === "pending" ||
                      feedbackTick - recentFeedback.updatedAt < 900);
                  const visualStatus = showFeedback
                    ? recentFeedback.status
                    : undefined;
                  const ctrlKind = getStatefulControlKind(action);
                  const toggleState: ToggleVisualState =
                    toggleStates[button.id] ??
                    (ctrlKind === "mic_mute"
                      ? hostMicMuted === true
                        ? "muted"
                        : "on"
                      : "off");
                  const isFlashing =
                    momentaryFlashId === button.id ||
                    visualStatus === "pending";

                  return (
                    <DeckTile
                      key={button.id}
                      button={button}
                      action={action}
                      index={index}
                      serverEntry={buttonStates[button.id]}
                      obsState={obsState}
                      telemetry={systemTelemetry}
                      micLevel={micLevel}
                      toggleState={toggleState}
                      visualStatus={visualStatus}
                      isFlashing={isFlashing}
                      connectionConnected={connectionState === "connected"}
                      onTilePointerDown={handleTilePointerDown}
                      onTilePointerMove={handleTilePointerMove}
                      onTilePointerUp={handleTilePointerUp}
                      onTilePointerCancel={handleTilePointerCancel}
                      onTileKeyboardClick={handleTileKeyboardClick}
                    />
                  );
                })}
              </div>
            </div>
          ) : (
            <section className="deck-empty-state">
              <p>
                {connectionState === "connected"
                  ? "Waiting for host deck configuration…"
                  : "Connecting to PocketDeck host…"}
              </p>
            </section>
          )}
          <p className="sr-only">Swipe left or right to change pages.</p>
        </main>

        {latestErrorFeedback && (
          <div className="pd-toast" role="status">
            {latestErrorFeedback.message}
          </div>
        )}

        <AndroidSheetHost>
          {peekTarget && (
            <AndroidSheet
              title={peekTarget.button.label}
              close={() => setPeekTarget(null)}
            >
              <div className="peek-header">
                <span
                  className="peek-icon"
                  style={
                    peekTarget.button.color
                      ? {
                          color: peekTarget.button.color,
                          borderColor: peekTarget.button.color,
                        }
                      : undefined
                  }
                >
                  <DeckIcon name={peekTarget.button.icon} size={28} />
                </span>
                <div className="peek-titles">
                  <strong>{peekTarget.button.label}</strong>
                  <span>{formatActionTypeLabel(peekAction)}</span>
                </div>
                <span
                  className="peek-status-tag"
                  data-enabled={peekAction?.enabled ? "true" : "false"}
                >
                  {!peekAction
                    ? "Unassigned"
                    : peekAction.enabled
                      ? "Enabled"
                      : "Disabled"}
                </span>
              </div>

              <div className="peek-target-box">
                <span className="peek-target-label">
                  {peekAction?.name || "Configured Target"}
                </span>
                <code className="peek-target-value">
                  {formatActionTargetSummary(peekAction)}
                </code>
              </div>

              <div className="peek-actions">
                {peekAction?.enabled && (
                  <button
                    type="button"
                    className="pd-primary"
                    onClick={() => {
                      const targetBtn = peekTarget.button;
                      setPeekTarget(null);
                      handleTileExecute(targetBtn);
                    }}
                  >
                    {peekAction.type === "folder"
                      ? "Open Folder"
                      : "Trigger Now"}
                  </button>
                )}
                <button
                  type="button"
                  className="pd-done"
                  onClick={() => setPeekTarget(null)}
                >
                  Close
                </button>
              </div>
            </AndroidSheet>
          )}
        </AndroidSheetHost>
      </>
    );

    return (
      <AndroidShell
        socket={deckSocket}
        wake={wakeLock}
        version={appVersion}
        settings={settingsOpen}
        mixer={mixerDrawerOpen}
        fullscreen={isFullscreen}
        grid={gridPreset}
        dynamic={dynamicColorsEnabled}
        haptic={hapticsEnabled}
        pin={pinInput}
        address={hostInput}
        name={deviceNameInput}
        manual={showManualIp}
        profile={activeProfile?.name ?? "PocketDeck"}
        page={activePage?.name ?? "Main"}
        pages={activeProfile?.pages ?? []}
        pageIndex={activePageIndex}
        folder={activeFolder?.label}
        goUp={popFolder}
        goHome={showHomeBackButton ? handleReturnHome : undefined}
        selectPage={(idx, explicitDir) =>
          setPage(idx, explicitDir ?? (idx > activePageIndex ? 1 : -1))
        }
        navigate={(nextRoute) => {
          setSettingsOpen(nextRoute === "settings");
          setMixerDrawerOpen(nextRoute === "mixer");
        }}
        toggleFullscreen={() => void handleToggleFullscreen()}
        setGrid={(nextPreset) => {
          fireHaptic(8);
          setGridPreset(nextPreset);
          persistGridPreset(nextPreset);
        }}
        setDynamic={() => {
          fireHaptic(8);
          setDynamicColorsEnabled((prev) => {
            const next = !prev;
            persistDynamicColorsEnabled(next);
            return next;
          });
        }}
        setHaptic={() => {
          setHapticsEnabled((prev) => {
            const next = !prev;
            persistHapticsEnabled(next);
            if (next) triggerHaptic(10);
            return next;
          });
        }}
        changePin={setPinInput}
        changeAddress={handleHostInputChange}
        changeName={setDeviceNameInput}
        setManual={setShowManualIp}
        feedback={fireHaptic}
        whatsNew={whatsNewOpen}
        showNews={() => setWhatsNewOpen(true)}
        dismissNews={handleDismissWhatsNew}
        peekOpen={Boolean(peekTarget)}
        update={updateState}
        checkUpdate={() => void checkForAndroidUpdate(true)}
        startUpdate={handleTriggerUpdateAction}
        dismissUpdate={() =>
          setUpdateState((prev) => ({ ...prev, dismissed: true }))
        }
        themeStyle={dynamicThemeStyle}
      >
        {mixerDrawerOpen ? (
          <AudioMixerDrawer
            mixer={audioMixerState}
            mixerError={audioMixerError}
            connected={connectionState === "connected"}
            discordMixer={discordMixerState}
            onRequestDiscordMixer={requestDiscordMixer}
            onDiscordUserVolume={setDiscordUserVolume}
            onDiscordUserMute={setDiscordUserMute}
            onMasterChange={setMasterVolume}
            onAppVolume={setAppVolume}
            onAppMute={setAppMute}
            onSelectDevice={setDefaultAudioDevice}
            onClearError={clearAudioMixerError}
            onMediaControl={sendMediaControl}
            onHaptic={fireHaptic}
          />
        ) : (
          renderDeckContent()
        )}
        <ApprovalPopupOverlay
          requests={approvalRequests}
          onRespond={respondApproval}
          onHaptic={fireHaptic}
          dark={preferredDark}
        />
      </AndroidShell>
    );
  }

  return (
    <div
      className={`app${dynamicColorsEnabled && activeAppTheme ? " has-app-theme" : ""}`}
      style={dynamicThemeStyle}
    >
      <header className="header">
        {showHomeBackButton && (
          <button
            type="button"
            className="home-back-btn"
            aria-label="Back to Home page"
            title="Return to Home and pause auto-switch for this app"
            onClick={handleReturnHome}
          >
            ← Home
          </button>
        )}
        <div className="title-wrap">
          <h1
            className="title"
            style={{ "--dir": dir } as CSSProperties}
            aria-live="polite"
          >
            <span
              key={
                activeFolder?.action.id ?? activePage?.id ?? pairingState
              }
            >
              {headerTitle}
            </span>
          </h1>
          {headerSubtitle && (
            <span className="profile-subtle">{headerSubtitle}</span>
          )}
        </div>

        {connectionState !== "connected" && (
          <button
            type="button"
            className="offline"
            role="status"
            onClick={() => {
              if (connectionState === "disconnected") reconnectNow();
            }}
          >
            <HeaderIcon kind="wifi-off" />
            {connectionState === "disconnected"
              ? "Disconnected"
              : "Reconnecting…"}
          </button>
        )}

        {isNativeShell &&
          pairingState === "paired" &&
          connectionState !== "connected" && (
            <button
              type="button"
              className="pair-inline-btn"
              onClick={switchHostConnection}
              title="Change Windows host IP or re-pair"
            >
              Switch Host
            </button>
          )}

        {pairingState === "paired" && (
          <>
            <button
              type="button"
              className="ctl"
              aria-pressed={wakeLock.active}
              disabled={!wakeLock.supported}
              aria-label="Keep screen awake"
              title={
                !wakeLock.supported
                  ? "Wake lock unavailable"
                  : wakeLock.active
                    ? wakeLock.mode === "video"
                      ? "Screen kept awake (LAN video)"
                      : "Keep awake active"
                    : "Keep screen awake"
              }
              onClick={() => {
                if (
                  wakeLock.supported &&
                  wakeLock.enabled &&
                  connectionState === "connected" &&
                  !wakeLock.active
                ) {
                  void wakeLock.retry();
                  return;
                }
                void wakeLock.toggle();
              }}
            >
              <HeaderIcon kind={wakeLock.active ? "sun" : "sun-dim"} />
            </button>

            {fullscreenSupported && (
              <button
                type="button"
                className="ctl"
                aria-pressed={isFullscreen}
                aria-label="Fullscreen"
                title={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
                onClick={() => void handleToggleFullscreen()}
              >
                <HeaderIcon kind={isFullscreen ? "min" : "max"} />
              </button>
            )}
          </>
        )}

        {isAndroidNative && !settingsOpen && (
          <button
            type="button"
            className="ctl"
            disabled={updateState.checking}
            aria-label="Check for updates"
            title={`Check updates (v${appVersion})`}
            onClick={() => void checkForAndroidUpdate(true)}
          >
            {updateState.checking ? (
              <span className="spinner" aria-hidden="true" />
            ) : (
              <HeaderIcon kind="update" />
            )}
          </button>
        )}

        {pairingState === "paired" && (
          <button
            type="button"
            className="ctl"
            aria-pressed={mixerDrawerOpen}
            aria-label={mixerDrawerOpen ? "Close sound mixer" : "Open sound mixer"}
            title={mixerDrawerOpen ? "Close sound mixer" : "Sound Mixer"}
            onClick={() => {
              fireHaptic(8);
              setSettingsOpen(false);
              setMixerDrawerOpen((open) => !open);
            }}
          >
            <HeaderIcon kind={mixerDrawerOpen ? "close" : "sliders"} />
          </button>
        )}

        <button
          type="button"
          className="ctl"
          aria-pressed={settingsOpen}
          aria-label={settingsOpen ? "Close settings" : "Settings"}
          title={settingsOpen ? "Close settings" : "Settings"}
          onClick={() => {
            setMixerDrawerOpen(false);
            setSettingsOpen((open) => {
              const next = !open;
              if (next && connectionState === "connected") {
                measureLatency();
              }
              return next;
            });
          }}
        >
          <HeaderIcon kind={settingsOpen ? "close" : "settings"} />
        </button>
      </header>

      {showResumeAutoSwitch && matchedFgProfile && (
        <div className="autoswitch-bar" role="status" aria-live="polite">
          <span className="autoswitch-bar-label">
            Auto-switch paused
            {matchedFgProfile.name
              ? ` (${matchedFgProfile.name})`
              : cleanActiveAppName
                ? ` (${cleanActiveAppName})`
                : ""}
          </span>
          <button
            type="button"
            className="autoswitch-resume-btn"
            onClick={handleResumeAutoSwitch}
          >
            Resume Auto-Switch
          </button>
        </div>
      )}

      {isAndroidNative &&
        !updateState.dismissed &&
        (updateState.available !== null || updateState.statusMessage !== null) && (
          <div className="update-banner" role="status" aria-live="polite">
            <div className="update-banner-copy">
              <strong>
                {updateState.available
                  ? `Update Available — v${updateState.available.version}`
                  : `PocketDeck v${appVersion}`}
              </strong>
              <span>
                {updateState.statusMessage ||
                  updateState.available?.releaseNotes ||
                  updateState.available?.notes ||
                  "A newer Android release is ready to install."}
              </span>
              {updateState.available &&
                updateState.phase !== "downloading" &&
                (() => {
                  const previewItems = formatVersionNotesFallback(
                    updateState.available.releaseNotes ||
                      updateState.available.notes,
                    updateState.available.version,
                  );
                  if (previewItems.length === 0) return null;
                  return (
                    <ul className="update-notes-preview">
                      {previewItems.slice(0, 4).map((item, idx) => (
                        <li key={idx}>{item.text}</li>
                      ))}
                    </ul>
                  );
                })()}
              {updateState.phase === "downloading" && (
                <div className="update-progress-track" aria-hidden="true">
                  <div
                    className="update-progress-fill"
                    style={{
                      transform: `scaleX(${Math.max(0, Math.min(1, updateState.progress / 100))})`,
                    }}
                  />
                </div>
              )}
            </div>
            <div className="update-banner-actions">
              {updateState.available && updateState.phase !== "downloading" && (
                <button
                  type="button"
                  className="update-banner-btn primary"
                  onClick={handleTriggerUpdateAction}
                >
                  {updateState.phase === "ready"
                    ? "Install"
                    : updateState.phase === "permission_required"
                      ? "Allow Install"
                      : "Download / Update Now"}
                </button>
              )}
              {updateState.phase === "downloading" && (
                <span className="update-pct">{updateState.progress}%</span>
              )}
              {updateState.phase !== "downloading" && (
                <button
                  type="button"
                  className="update-banner-btn"
                  onClick={() =>
                    setUpdateState((prev) => ({
                      ...prev,
                      dismissed: true,
                      statusMessage: prev.available ? prev.statusMessage : null,
                    }))
                  }
                >
                  Later
                </button>
              )}
            </div>
          </div>
        )}

      {settingsOpen ? (
        <section className="settings-page" aria-label="PocketDeck Settings">
          <div className="settings-scroll">
            <div className="hw-group">
              <h2 className="hw-section-header">DISPLAY &amp; GRID</h2>
              <div className="hw-card hw-list">
                <div className="hw-row hw-row-col">
                  <div className="hw-row-copy">
                    <strong>Grid Layout</strong>
                    <span>{MOBILE_GRID_PRESETS[gridPreset].subtitle}</span>
                  </div>
                  <div
                    className="hw-segmented"
                    role="radiogroup"
                    aria-label="Grid layout"
                  >
                    {(Object.values(MOBILE_GRID_PRESETS) as Array<
                      (typeof MOBILE_GRID_PRESETS)[MobileGridPresetId]
                    >).map((opt) => {
                      const selected = gridPreset === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          className={selected ? "active" : ""}
                          onClick={() => {
                            fireHaptic(8);
                            setGridPreset(opt.id);
                            persistGridPreset(opt.id);
                          }}
                        >
                          {opt.id.replace("x", "×")}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="hw-row">
                  <div className="hw-row-copy">
                    <strong>Dynamic App Accent</strong>
                    <span>Match subtle tint to active Windows app</span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-label="Dynamic App Accent"
                    aria-checked={dynamicColorsEnabled}
                    className={`hw-toggle${dynamicColorsEnabled ? " on" : ""}`}
                    onClick={() => {
                      fireHaptic(8);
                      const next = !dynamicColorsEnabled;
                      setDynamicColorsEnabled(next);
                      persistDynamicColorsEnabled(next);
                    }}
                  >
                    <span className="hw-toggle-thumb" />
                  </button>
                </div>

                <div className="hw-row">
                  <div className="hw-row-copy">
                    <strong>Haptic Feedback</strong>
                    <span>Pulse on key press and hold</span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-label="Haptic Feedback"
                    aria-checked={hapticsEnabled}
                    className={`hw-toggle${hapticsEnabled ? " on" : ""}`}
                    onClick={() => {
                      const next = !hapticsEnabled;
                      setHapticsEnabled(next);
                      persistHapticsEnabled(next);
                      if (next) triggerHaptic(12);
                    }}
                  >
                    <span className="hw-toggle-thumb" />
                  </button>
                </div>

                <div className="hw-row">
                  <div className="hw-row-copy">
                    <strong>Keep Screen Awake</strong>
                    <span>
                      {!wakeLock.supported
                        ? "Unavailable in this browser"
                        : wakeLock.mode === "android"
                          ? "Active while connected"
                          : wakeLock.active
                            ? "Preventing auto-sleep"
                            : wakeLock.enabled
                              ? "Ready when connected"
                              : "Allow normal timeout"}
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-label="Keep Screen Awake"
                    disabled={!wakeLock.supported}
                    aria-checked={wakeLock.enabled}
                    className={`hw-toggle${wakeLock.enabled ? " on" : ""}`}
                    onClick={() => {
                      fireHaptic(8);
                      void wakeLock.setKeepAwake(!wakeLock.enabled);
                    }}
                  >
                    <span className="hw-toggle-thumb" />
                  </button>
                </div>
              </div>
            </div>

            <div className="hw-group">
              <h2 className="hw-section-header">CONNECTION</h2>
              <div className="hw-card hw-list">
                <div className="hw-row">
                  <span className="hw-row-label">Host PC</span>
                  <code className="hw-code">
                    {savedHost?.pcName
                      ? `${savedHost.pcName}${hostAddress ? ` · ${hostAddress}` : ""}`
                      : hostAddress ||
                        (typeof window !== "undefined"
                          ? window.location.host
                          : "Not set")}
                  </code>
                </div>
                <div className="hw-row">
                  <span className="hw-row-label">Status</span>
                  <span className="hw-status" data-state={connectionState}>
                    <i className="hw-status-dot" aria-hidden="true" />
                    {connectionState === "connected"
                      ? latencyMs !== null
                        ? `${latencyMs} ms`
                        : "Connected"
                      : connectionState === "connecting"
                        ? "Connecting…"
                        : "Offline"}
                  </span>
                </div>
                {pairedDeviceName && (
                  <div className="hw-row">
                    <span className="hw-row-label">Device</span>
                    <span className="hw-row-val">{pairedDeviceName}</span>
                  </div>
                )}
                <div className="hw-row hw-row-actions">
                  {connectionState === "connected" && (
                    <button
                      type="button"
                      className="hw-btn"
                      onClick={() => {
                        fireHaptic(6);
                        measureLatency();
                      }}
                    >
                      Ping Host
                    </button>
                  )}
                  <button
                    type="button"
                    className="hw-btn danger"
                    onClick={() => {
                      setSettingsOpen(false);
                      if (isNativeShell) {
                        switchHostConnection();
                      } else {
                        unpairLocalDevice();
                      }
                    }}
                  >
                    {isNativeShell ? "Switch Host" : "Unpair"}
                  </button>
                </div>
              </div>
            </div>

            <div className="hw-group">
              <h2 className="hw-section-header">APP UPDATE</h2>
              <div className="hw-card hw-list">
                <div className="hw-row">
                  <span className="hw-row-label">Installed Version</span>
                  <code className="hw-code">v{appVersion}</code>
                </div>
                <div className="hw-row">
                  <span className="hw-row-label">What&apos;s New</span>
                  <button
                    type="button"
                    className="hw-btn"
                    onClick={() => setWhatsNewOpen(true)}
                  >
                    View Changelog
                  </button>
                </div>
                {isAndroidNative ? (
                  <>
                    {updateState.statusMessage && (
                      <div className="hw-row">
                        <span
                          className={`hw-update-msg${
                            updateState.phase === "error" ? " is-error" : ""
                          }`}
                        >
                          {updateState.statusMessage}
                        </span>
                      </div>
                    )}
                    {updateState.available &&
                      updateState.phase !== "downloading" &&
                      (updateState.available.releaseNotes ||
                        updateState.available.notes) && (
                        <div className="hw-row">
                          <span className="hw-update-msg">
                            {updateState.available.releaseNotes ||
                              updateState.available.notes}
                          </span>
                        </div>
                      )}
                    {updateState.phase === "downloading" && (
                      <div className="hw-row">
                        <div className="update-progress-track" aria-hidden="true">
                          <div
                            className="update-progress-fill"
                            style={{
                              transform: `scaleX(${Math.max(0, Math.min(1, updateState.progress / 100))})`,
                            }}
                          />
                        </div>
                      </div>
                    )}
                    <div className="hw-row hw-row-actions">
                      <button
                        type="button"
                        className="hw-btn"
                        disabled={
                          updateState.checking || updateState.phase === "downloading"
                        }
                        onClick={() => void checkForAndroidUpdate(true)}
                      >
                        {updateState.checking && (
                          <span className="spinner" aria-hidden="true" />
                        )}
                        {updateState.checking ? "Checking…" : "Check for Updates"}
                      </button>
                      {updateState.available && updateState.phase !== "downloading" && (
                        <button
                          type="button"
                          className="hw-btn primary"
                          onClick={handleTriggerUpdateAction}
                        >
                          {updateState.phase === "ready"
                            ? "Install"
                            : updateState.phase === "permission_required"
                              ? "Allow Install"
                              : `Update v${updateState.available.version}`}
                        </button>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="hw-row">
                    <span className="hw-update-msg">
                      Web and iOS sessions update automatically from PocketDeck Studio.
                    </span>
                  </div>
                )}
              </div>
            </div>
          </div>
        </section>
      ) : mixerDrawerOpen && pairingState === "paired" ? (
        <AudioMixerDrawer
          mixer={audioMixerState}
          mixerError={audioMixerError}
          connected={connectionState === "connected"}
          discordMixer={discordMixerState}
          onRequestDiscordMixer={requestDiscordMixer}
          onDiscordUserVolume={setDiscordUserVolume}
          onDiscordUserMute={setDiscordUserMute}
          onMasterChange={setMasterVolume}
          onAppVolume={setAppVolume}
          onAppMute={setAppMute}
          onSelectDevice={setDefaultAudioDevice}
          onClearError={clearAudioMixerError}
          onMediaControl={sendMediaControl}
          onHaptic={fireHaptic}
        />
      ) : pairingState !== "paired" ? (
        <section className="pair-gate" aria-label="Device Pairing">
          <div className="pair-card">
            <h2>
              {pairingState === "pairing"
                ? "Pairing Device…"
                : pairingState === "checking"
                  ? "Verifying Device…"
                  : "Pair with PocketDeck"}
            </h2>
            <p className="pair-subtitle">
              {pairingState === "needs_pin"
                ? "Enter the 6-digit PIN shown on PocketDeck Studio, or scan the QR code with your camera."
                : "Establishing an authenticated session with your Windows host…"}
            </p>

            {lastEvent && (
              <div className="pair-status" role="status" aria-live="polite">
                {lastEvent}
              </div>
            )}

            {pairingError && (() => {
              const kind = getPairingNoticeKind(pairingError);
              const friendly = formatPairingError(pairingError);
              const title =
                kind === "revoked"
                  ? "Access revoked on PC"
                  : kind === "re_pair"
                    ? "Security upgrade requires re-pairing"
                    : kind === "http_mismatch"
                      ? "Switch to HTTPS"
                      : null;
              return (
                <div
                  className={title ? "pair-notice" : "pair-error"}
                  data-kind={kind ?? "error"}
                  role="alert"
                >
                  {title && <strong>{title}</strong>}
                  <span>{friendly}</span>
                </div>
              );
            })()}

            {pairingState === "needs_pin" ? (
              <form className="pair-form" onSubmit={handlePairSubmit}>
                {isNativeShell && (
                  <div className="nearby-pcs-card">
                    <div className="nearby-pcs-head">
                      <span className="nearby-pcs-title">
                        <span>Nearby PCs</span>
                        {isScanningDesktops && (
                          <span
                            className="spinner nearby-spinner"
                            aria-label="Scanning for PCs"
                          />
                        )}
                      </span>
                      {discoverySupported && (
                        <button
                          type="button"
                          className="pair-inline-btn"
                          disabled={isScanningDesktops}
                          onClick={() => void scanDesktops()}
                        >
                          {isScanningDesktops ? "Scanning…" : "Rescan"}
                        </button>
                      )}
                    </div>

                    {discoveredDesktops.length > 0 ? (
                      <div className="nearby-pcs-list" role="radiogroup" aria-label="Nearby PocketDeck PCs">
                        {discoveredDesktops.map((pc) => {
                          const isSelected = selectedDesktop?.pcId === pc.pcId;
                          return (
                            <button
                              key={pc.pcId}
                              type="button"
                              role="radio"
                              aria-checked={isSelected}
                              className={`nearby-pc-row${isSelected ? " is-selected" : ""}`}
                              onClick={() => {
                                fireHaptic(8);
                                setShowManualIp(false);
                                selectDesktop(pc);
                              }}
                            >
                              <span className="nearby-pc-icon" aria-hidden="true">
                                <DeckIcon name="monitor" size={16} />
                              </span>
                              <span className="nearby-pc-meta">
                                <strong>{pc.pcName}</strong>
                                <span>
                                  {pc.ip}:{pc.port}
                                  {pc.version ? ` · v${pc.version}` : ""}
                                </span>
                              </span>
                              <span
                                className="nearby-pc-check"
                                aria-hidden="true"
                              >
                                {isSelected && <DeckIcon name="check" size={14} />}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="nearby-pcs-empty">
                        {isScanningDesktops ? (
                          <span>Scanning your Wi-Fi for PocketDeck Studio…</span>
                        ) : discoverySupported ? (
                          <span>
                            No PCs found yet. Make sure PocketDeck Studio is running on the same Wi-Fi, then tap Rescan.
                          </span>
                        ) : (
                          <span>
                            Automatic LAN discovery is available in the Android app. Use Advanced → Manual IP below to connect.
                          </span>
                        )}
                      </div>
                    )}

                    <div className="advanced-ip-wrap">
                      <button
                        type="button"
                        className="advanced-ip-toggle"
                        aria-expanded={showManualIp || !discoverySupported}
                        onClick={() => setShowManualIp((v) => !v)}
                      >
                        <span>Advanced → Manual IP</span>
                        <span
                          className={`advanced-ip-arrow${showManualIp || !discoverySupported ? " open" : ""}`}
                          aria-hidden="true"
                        >
                          ▾
                        </span>
                      </button>

                      {(showManualIp || !discoverySupported) && (
                        <label className="pair-field advanced-ip-field">
                          <span className="pair-field-head">
                            <span>Host Address (VLAN / VPN fallback)</span>
                            <button
                              type="button"
                              className="pair-inline-btn"
                              onClick={() => void handlePasteQrUrl()}
                            >
                              Paste QR URL
                            </button>
                          </span>
                          <input
                            type="text"
                            inputMode="url"
                            autoCapitalize="none"
                            autoCorrect="off"
                            value={hostInput}
                            onChange={(e) => handleHostInputChange(e.target.value)}
                            placeholder="192.168.1.50:9420"
                          />
                        </label>
                      )}
                    </div>
                  </div>
                )}

                <label className="pair-field">
                  <span>6-Digit PIN</span>
                  <input
                    type="text"
                    className="pair-pin-input"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    autoComplete="one-time-code"
                    maxLength={6}
                    value={pinInput}
                    onChange={(e) =>
                      setPinInput(e.target.value.replace(/\D/g, "").slice(0, 6))
                    }
                    placeholder="000000"
                    required
                  />
                </label>

                <label className="pair-field">
                  <span>Device Name</span>
                  <input
                    type="text"
                    maxLength={64}
                    value={deviceNameInput}
                    onChange={(e) => setDeviceNameInput(e.target.value)}
                    placeholder="iPhone"
                  />
                </label>

                <button
                  type="submit"
                  className="pair-submit-btn"
                  disabled={
                    pinInput.length !== 6 ||
                    (isNativeShell &&
                      !selectedDesktop &&
                      !(showManualIp || !discoverySupported)) ||
                    (isNativeShell &&
                      (showManualIp || !discoverySupported) &&
                      !hostInput.trim())
                  }
                >
                  Pair Device
                </button>
              </form>
            ) : isNativeShell ? (
              <button
                type="button"
                className="pair-secondary-btn"
                onClick={switchHostConnection}
              >
                Change Host / Re-pair
              </button>
            ) : null}

            {showInstallHint && (
              <p className="pair-install-tip">
                Tip: In iOS Safari, tap Share → Add to Home Screen for a
                full-screen deck. Enter the 6-digit PIN once inside the Home Screen
                app to authorize it.
              </p>
            )}

            {isAndroidNative && (
              <button
                type="button"
                className="pair-inline-btn skeleton-inline"
                disabled={updateState.checking}
                onClick={() => void checkForAndroidUpdate(true)}
              >
                {updateState.checking && (
                  <span className="spinner" aria-hidden="true" />
                )}
                {updateState.checking
                  ? "Checking Updates..."
                  : `Check Updates (v${appVersion})`}
              </button>
            )}
          </div>
        </section>
      ) : (
        <>
          <main
            className="stage"
            onTouchStart={(e: ReactTouchEvent<HTMLElement>) => {
              const t = e.touches[0];
              if (t) beginSwipe(t.clientX, t.clientY);
            }}
            onTouchEnd={(e: ReactTouchEvent<HTMLElement>) => {
              const t = e.changedTouches[0];
              if (t) finishSwipe(t.clientX, t.clientY);
            }}
            onTouchCancel={() => {
              swipeStartRef.current = null;
            }}
            onPointerDown={(e: ReactPointerEvent<HTMLElement>) => {
              if (e.pointerType === "mouse") beginSwipe(e.clientX, e.clientY);
            }}
            onPointerUp={(e: ReactPointerEvent<HTMLElement>) => {
              if (e.pointerType === "mouse") finishSwipe(e.clientX, e.clientY);
            }}
            onContextMenu={(e) => e.preventDefault()}
          >
            {activePage && activeSurface ? (
              <div className="tray">
                <div
                  key={`${activePage.id}-${activeFolder?.action.id ?? "root"}-${enterKey}`}
                  className="grid enter"
                  role="group"
                  aria-label={`${activeSurface.name} keys`}
                  style={
                    {
                      "--dir": dir,
                      "--cols-landscape": gridDimensions.landscapeCols,
                      "--rows-landscape": gridDimensions.landscapeRows,
                      "--cols-portrait": gridDimensions.portraitCols,
                      "--rows-portrait": gridDimensions.portraitRows,
                    } as CSSProperties
                  }
                >
                  {gridSlots.map(({ row, col, button, isFolderBack }, index) => {
                    if (!button) {
                      return (
                        <div
                          key={`empty-${row}-${col}`}
                          className="key-empty"
                          style={{ "--i": index } as CSSProperties}
                          aria-hidden="true"
                        />
                      );
                    }

                    if (isFolderBack) {
                      return (
                        <button
                          key={button.id}
                          type="button"
                          className="key"
                          style={
                            {
                              "--i": index,
                              "--c": button.color || "#8e8e93",
                            } as CSSProperties
                          }
                          title="Back"
                          aria-label="Back to parent grid"
                          onContextMenu={(e) => e.preventDefault()}
                          onPointerDown={(e) => {
                            if (e.button !== 0 && e.pointerType === "mouse") return;
                            pointerMovedRef.current = false;
                            pointerHandledClickRef.current = false;
                            longPressOriginRef.current = { x: e.clientX, y: e.clientY };
                          }}
                          onPointerMove={(e) => handleTilePointerMove(e.clientX, e.clientY)}
                          onPointerUp={() => {
                            pointerHandledClickRef.current = true;
                            if (pointerMovedRef.current || swipeConsumedRef.current) {
                              pointerMovedRef.current = false;
                              swipeConsumedRef.current = false;
                              return;
                            }
                            popFolder();
                          }}
                          onPointerCancel={() => {
                            pointerMovedRef.current = false;
                          }}
                          onClick={() => {
                            if (pointerHandledClickRef.current) {
                              pointerHandledClickRef.current = false;
                              return;
                            }
                            if (swipeConsumedRef.current) {
                              swipeConsumedRef.current = false;
                              return;
                            }
                            popFolder();
                          }}
                        >
                          <DeckIcon name={button.icon} size={32} />
                          <span className="label">{button.label}</span>
                        </button>
                      );
                    }

                    const action = button.action_id
                      ? actionsById.get(button.action_id)
                      : undefined;
                    const recentFeedback = buttonFeedback[button.id];
                    const showFeedback =
                      recentFeedback &&
                      (recentFeedback.status === "pending" ||
                        feedbackTick - recentFeedback.updatedAt < 900);
                    const visualStatus = showFeedback
                      ? recentFeedback.status
                      : undefined;
                    const ctrlKind = getStatefulControlKind(action);
                    const toggleState: ToggleVisualState =
                      toggleStates[button.id] ??
                      (ctrlKind === "mic_mute"
                        ? hostMicMuted === true
                          ? "muted"
                          : "on"
                        : "off");
                    const isFlashing =
                      momentaryFlashId === button.id ||
                      visualStatus === "pending";

                    return (
                      <DeckTile
                        key={button.id}
                        button={button}
                        action={action}
                        index={index}
                        serverEntry={buttonStates[button.id]}
                        obsState={obsState}
                        telemetry={systemTelemetry}
                        micLevel={micLevel}
                        toggleState={toggleState}
                        visualStatus={visualStatus}
                        isFlashing={isFlashing}
                        connectionConnected={connectionState === "connected"}
                        onTilePointerDown={handleTilePointerDown}
                        onTilePointerMove={handleTilePointerMove}
                        onTilePointerUp={handleTilePointerUp}
                        onTilePointerCancel={handleTilePointerCancel}
                        onTileKeyboardClick={handleTileKeyboardClick}
                      />
                    );
                  })}
                </div>
              </div>
            ) : (
              <section className="deck-empty-state">
                <p>
                  {connectionState === "connected"
                    ? "Waiting for host deck configuration…"
                    : "Connecting to PocketDeck host…"}
                </p>
              </section>
            )}
            <p className="sr-only">Swipe left or right to change pages.</p>
          </main>

          {activeProfile && activeProfile.pages.length > 0 && (
            <nav className="pager" aria-label="Key pages">
              <div className="dots">
                {activeProfile.pages.map((page, index) => {
                  const isCurrent = activePage?.id === page.id;
                  return (
                    <button
                      key={page.id}
                      type="button"
                      aria-label={`${page.name} page`}
                      aria-current={isCurrent ? "true" : undefined}
                      title={page.name}
                      onClick={() =>
                        setPage(index, index > activePageIndex ? 1 : -1)
                      }
                    >
                      <i />
                    </button>
                  );
                })}
              </div>
            </nav>
          )}

          {latestErrorFeedback && (
            <div className="action-error-toast" role="status">
              {latestErrorFeedback.message}
            </div>
          )}
        </>
      )}

      {peekTarget && (
        <div
          className="peek-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`Action details for ${peekTarget.button.label}`}
          onClick={() => setPeekTarget(null)}
        >
          <div className="peek-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="peek-header">
              <span
                className="peek-icon"
                style={
                  peekTarget.button.color
                    ? {
                        color: peekTarget.button.color,
                        borderColor: peekTarget.button.color,
                      }
                    : undefined
                }
              >
                <DeckIcon name={peekTarget.button.icon} size={28} />
              </span>
              <div className="peek-titles">
                <strong>{peekTarget.button.label}</strong>
                <span>{formatActionTypeLabel(peekTarget.action)}</span>
              </div>
              <span
                className="peek-status-tag"
                data-enabled={peekTarget.action?.enabled ? "true" : "false"}
              >
                {!peekTarget.action
                  ? "Unassigned"
                  : peekTarget.action.enabled
                    ? "Enabled"
                    : "Disabled"}
              </span>
            </div>

            <div className="peek-target-box">
              <span className="peek-target-label">
                {peekTarget.action?.name || "Configured Target"}
              </span>
              <code className="peek-target-value">
                {formatActionTargetSummary(peekTarget.action)}
              </code>
            </div>

            <div className="peek-actions">
              {peekTarget.action?.enabled && (
                <button
                  type="button"
                  className="peek-run-btn"
                  onClick={() => {
                    const targetBtn = peekTarget.button;
                    setPeekTarget(null);
                    handleTileExecute(targetBtn);
                  }}
                >
                  {peekTarget.action.type === "folder"
                    ? "Open Folder"
                    : "Trigger Now"}
                </button>
              )}
              <button
                type="button"
                className="peek-close-btn"
                onClick={() => setPeekTarget(null)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
      {whatsNewOpen && (
        <WhatsNewModal
          currentVersion={appVersion}
          onDismiss={handleDismissWhatsNew}
        />
      )}
      <ApprovalPopupOverlay
        requests={approvalRequests}
        onRespond={respondApproval}
        onHaptic={fireHaptic}
      />
    </div>
  );
}

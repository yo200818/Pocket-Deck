import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  DECK_COLORS,
  DECK_ICONS,
  DeckIcon,
  MAX_GRID_COLUMNS,
  MAX_GRID_ROWS,
  MAX_SEQUENCE_DELAY_MS,
  MAX_SEQUENCE_STEPS,
  MAX_TOGGLE_ACTIONS_PER_STATE,
  MAX_TOGGLE_STATES,
  MIN_TOGGLE_STATES,
  MONITOR_METRIC_OPTIONS,
  SYSTEM_CONTROL_OPTIONS,
  extractDominantAccentFromDataUrl,
  getCachedIconAccent,
  isAutoOrNeutralColor,
  resolveBrandAccentForAction,
  type ActionConfig,
  type ActionParameters,
  type ActionType,
  type AudioPlaybackMode,
  type ButtonItem,
  type ButtonStateEntry,
  type ButtonStatePayload,
  type DeckConfig,
  type GridConfig,
  type LeafActionType,
  type MonitorMetricKind,
  type Page,
  type Profile,
  type SequenceStep,
  type SystemControlKind,
  type SystemTelemetryPayload,
  type ToggleStateItem,
  type WebhookMethod,
} from "@pocketdeck/protocol";
import {
  ColorWheelPicker,
  loadSavedSwatches,
  persistSavedSwatches,
} from "./ColorWheelPicker";
import { SystemMonitorTile } from "./SystemMonitorTile";
import {
  MotionLayer,
  cancelElementAnimation,
  flipCaps,
  measureCaps,
  useDeckTransition,
  useTrayPlace,
} from "./StudioMotion";
import {
  ChoiceSheet,
  MiniGrid,
  Sheet,
  StudioIcon,
  profileIconFor,
  type ChoiceOption,
} from "./StudioUI";

export interface ImportProfileResult {
  config: DeckConfig;
  profile_id: string;
  profile_name: string;
}

interface DeckEditorProps {
  config: DeckConfig;
  deviceCount: number;
  onPendingChange?: (dirty: boolean) => void;
  onConfigUpdated: (next: DeckConfig, notice?: string) => void;
  onExportProfile: (profileId: string, profileName: string) => Promise<void>;
  onImportProfile: () => Promise<ImportProfileResult | null>;
  onToast: (msg: string, ok?: boolean) => void;
}

interface SlotPos {
  r: number;
  c: number;
}

interface ButtonDraft {
  label: string;
  icon: string;
  color: string | null;
  action: ActionConfig;
  secondaryAction: ActionConfig | null;
  secondaryActionId: string | null;
}

interface StoreAppInfo {
  name: string;
  appId: string;
}

let cachedStoreApps: StoreAppInfo[] | null = null;

function StoreAppPicker({
  onSelect,
  onError,
}: {
  onSelect: (app: StoreAppInfo) => void;
  onError: (msg: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [apps, setApps] = useState<StoreAppInfo[]>(cachedStoreApps ?? []);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const dropdownRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const focusTimer = window.setTimeout(() => {
      searchInputRef.current?.focus();
    }, 30);
    const rafId = window.requestAnimationFrame(() => {
      dropdownRef.current?.scrollIntoView({
        block: "nearest",
        behavior: "smooth",
      });
    });
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        e.stopImmediatePropagation();
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onDocClick);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.clearTimeout(focusTimer);
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("mousedown", onDocClick);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const handleToggle = () => {
    const next = !open;
    setOpen(next);
    if (next && cachedStoreApps === null && !loading) {
      setLoading(true);
      void invoke<StoreAppInfo[]>("list_store_apps")
        .then((list) => {
          cachedStoreApps = list;
          setApps(list);
        })
        .catch((err) => {
          onError(`Could not load installed apps: ${String(err)}`);
        })
        .finally(() => setLoading(false));
    }
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return apps;
    return apps.filter(
      (a) =>
        a.name.toLowerCase().includes(q) || a.appId.toLowerCase().includes(q),
    );
  }, [apps, query]);

  return (
    <div className="store-app-picker" ref={rootRef}>
      <button
        type="button"
        className="btn2 dropdown-trigger"
        aria-expanded={open}
        aria-haspopup="listbox"
        onClick={handleToggle}
      >
        {loading ? (
          <span className="spinner" aria-hidden="true" />
        ) : (
          <DeckIcon name="app" size={13} />
        )}
        <span>Installed Apps</span>
        <DeckIcon name="chevron-down" size={13} className="dropdown-chevron" />
      </button>
      <div
        ref={dropdownRef}
        className={`store-app-dropdown dropdown-menu${open ? " is-open" : ""}`}
        data-open={open ? "true" : "false"}
        aria-hidden={!open}
        role="dialog"
        aria-label="Installed Apps (incl. Microsoft Store)"
      >
        <input
          ref={searchInputRef}
          type="text"
          className="store-app-search"
          placeholder="Search installed / Store apps…"
          aria-label="Search installed apps"
          tabIndex={open ? 0 : -1}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="store-app-list" role="list">
          {loading ? (
            <>
              <div className="skeleton-status" role="status" aria-live="polite">
                <span className="spinner" aria-hidden="true" />
                <span>Scanning Start Menu &amp; Store apps…</span>
              </div>
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="skeleton-row" aria-hidden="true">
                  <span className="skeleton skeleton-line" />
                  <span className="skeleton skeleton-line short" />
                </div>
              ))}
            </>
          ) : filtered.length === 0 ? (
            <p className="hint" style={{ padding: "8px 10px", margin: 0 }}>
              {apps.length === 0
                ? "No installed apps found."
                : "No matches found."}
            </p>
          ) : (
            filtered.map((app) => (
              <button
                key={app.appId}
                type="button"
                role="listitem"
                tabIndex={open ? 0 : -1}
                className="store-app-row dropdown-item"
                title={`${app.name}\n${app.appId}`}
                onClick={() => {
                  onSelect(app);
                  setOpen(false);
                  setQuery("");
                }}
              >
                <strong>{app.name}</strong>
                <small>{app.appId}</small>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

type StudioKey = ButtonItem & {
  isNew?: boolean;
};

const GRID_PRESETS: readonly [number, number][] = [
  [3, 2],
  [3, 3],
  [4, 3],
  [5, 3],
];

const DEFAULT_LABELS = new Set([
  "",
  "website",
  "app",
  "hotkey",
  "snippet",
  "play",
  "toggle",
  "sound",
  "stop audio",
  "sequence",
  "folder",
  "go live",
  "obs stream",
  "obs record",
  "obs scene",
  "obs mute",
  "untitled",
]);

interface StarterPreset {
  id:
    | "website"
    | "app"
    | "hotkey"
    | "snippet"
    | "media"
    | "toggle"
    | "soundboard"
    | "stop_audio"
    | "sequence"
    | "folder"
    | "obs"
    | "monitor"
    | "reactive_mic"
    | "discord_mixer"
    | "approval_relay"
    | "webhook"
    | "script";
  label: string;
  icon: string;
  targetType: ActionType;
  make: (actionId: string) => {
    label: string;
    icon: string;
    color: string | null;
    action: ActionConfig;
  };
}

const STARTER_PRESETS: readonly StarterPreset[] = [
  {
    id: "website",
    label: "Website",
    icon: "globe",
    targetType: "open_url",
    make: (actionId) => ({
      label: "Website",
      icon: "globe",
      color: null,
      action: {
        id: actionId,
        name: "Open Website",
        target: "windows_host",
        enabled: true,
        type: "open_url",
        parameters: { url: "https://" },
      },
    }),
  },
  {
    id: "app",
    label: "App (.exe)",
    icon: "app",
    targetType: "launch_app",
    make: (actionId) => ({
      label: "App",
      icon: "app",
      color: null,
      action: {
        id: actionId,
        name: "Launch App",
        target: "windows_host",
        enabled: true,
        type: "launch_app",
        parameters: { app_path: "" },
      },
    }),
  },
  {
    id: "hotkey",
    label: "Hotkey",
    icon: "keyboard",
    targetType: "keyboard_shortcut",
    make: (actionId) => ({
      label: "Hotkey",
      icon: "keyboard",
      color: "#64D2FF",
      action: {
        id: actionId,
        name: "Keyboard Shortcut",
        target: "windows_host",
        enabled: true,
        type: "keyboard_shortcut",
        parameters: { shortcut: "" },
      },
    }),
  },
  {
    id: "snippet",
    label: "Snippet",
    icon: "type",
    targetType: "text_snippet",
    make: (actionId) => ({
      label: "Snippet",
      icon: "type",
      color: "#FFD60A",
      action: {
        id: actionId,
        name: "Text Snippet",
        target: "windows_host",
        enabled: true,
        type: "text_snippet",
        parameters: { text: "", press_enter: false },
      },
    }),
  },
  {
    id: "media",
    label: "Media",
    icon: "play",
    targetType: "system_control",
    make: (actionId) => ({
      label: "Play",
      icon: "play",
      color: "#30D158",
      action: {
        id: actionId,
        name: "Play / Pause Media",
        target: "windows_host",
        enabled: true,
        type: "system_control",
        parameters: { control: "media_play_pause" },
      },
    }),
  },
  {
    id: "toggle",
    label: "Toggle",
    icon: "repeat",
    targetType: "toggle",
    make: (actionId) => ({
      label: "State 1",
      icon: "repeat",
      color: "#30D158",
      action: {
        id: actionId,
        name: "Toggle Cycle",
        target: "windows_host",
        enabled: true,
        type: "toggle",
        parameters: {
          states: [
            {
              label: "State 1",
              icon: "zap",
              color: "#30D158",
              actions: [{ type: "host_ping", parameters: {} }],
            },
            {
              label: "State 2",
              icon: "moon",
              color: "#FF453A",
              actions: [{ type: "host_ping", parameters: {} }],
            },
          ],
        },
      },
    }),
  },
  {
    id: "soundboard",
    label: "Sound",
    icon: "music",
    targetType: "soundboard",
    make: (actionId) => ({
      label: "Sound",
      icon: "music",
      color: "#64D2FF",
      action: {
        id: actionId,
        name: "Soundboard Clip",
        target: "windows_host",
        enabled: true,
        type: "soundboard",
        parameters: { audio_path: "", volume: 100, playback_mode: "overlap" },
      },
    }),
  },
  {
    id: "stop_audio",
    label: "Stop Audio",
    icon: "stop",
    targetType: "stop_audio",
    make: (actionId) => ({
      label: "Stop Audio",
      icon: "stop",
      color: "#FF453A",
      action: {
        id: actionId,
        name: "Stop All Audio",
        target: "windows_host",
        enabled: true,
        type: "stop_audio",
        parameters: {},
      },
    }),
  },
  {
    id: "sequence",
    label: "Sequence",
    icon: "layers",
    targetType: "sequence",
    make: (actionId) => ({
      label: "Sequence",
      icon: "layers",
      color: "#5865F2",
      action: {
        id: actionId,
        name: "Multi-Action Sequence",
        target: "windows_host",
        enabled: true,
        type: "sequence",
        parameters: {
          steps: [
            {
              action: { type: "host_ping", parameters: {} },
              delay_ms: 0,
            },
          ],
        },
      },
    }),
  },
  {
    id: "folder",
    label: "Folder",
    icon: "folder",
    targetType: "folder",
    make: (actionId) => ({
      label: "Folder",
      icon: "folder",
      color: "#FF9F0A",
      action: {
        id: actionId,
        name: "Folder",
        target: "client_local",
        enabled: true,
        type: "folder",
        parameters: {
          grid: { columns: 3, rows: 3 },
          buttons: [],
        },
      },
    }),
  },
  {
    id: "obs",
    label: "OBS",
    icon: "live",
    targetType: "obs_toggle_stream",
    make: (actionId) => ({
      label: "Go Live",
      icon: "live",
      color: "#FF453A",
      action: {
        id: actionId,
        name: "OBS Toggle Stream",
        target: "windows_host",
        enabled: true,
        type: "obs_toggle_stream",
        parameters: {},
      },
    }),
  },
  {
    id: "monitor",
    label: "Monitor",
    icon: "activity",
    targetType: "system_monitor",
    make: (actionId) => ({
      label: "CPU",
      icon: "cpu",
      color: "#64D2FF",
      action: {
        id: actionId,
        name: "System Monitor",
        target: "client_local",
        enabled: true,
        type: "system_monitor",
        parameters: { monitor_metric: "cpu" },
      },
    }),
  },
  {
    id: "reactive_mic",
    label: "Live Mic",
    icon: "mic",
    targetType: "reactive_mic",
    make: (actionId) => ({
      label: "Mic",
      icon: "mic",
      color: "#30D158",
      action: {
        id: actionId,
        name: "Reactive Mic",
        target: "windows_host",
        enabled: true,
        type: "reactive_mic",
        parameters: {},
      },
    }),
  },
  {
    id: "discord_mixer",
    label: "Voice Mixer",
    icon: "users",
    targetType: "discord_mixer",
    make: (actionId) => ({
      label: "Voice",
      icon: "users",
      color: "#5865F2",
      action: {
        id: actionId,
        name: "Discord & Voice Mixer",
        target: "client_local",
        enabled: true,
        type: "discord_mixer",
        parameters: {},
      },
    }),
  },
  {
    id: "approval_relay",
    label: "Approvals",
    icon: "shield",
    targetType: "approval_relay",
    make: (actionId) => ({
      label: "Approvals",
      icon: "shield",
      color: "#FF9F0A",
      action: {
        id: actionId,
        name: "PC Approval Relay",
        target: "client_local",
        enabled: true,
        type: "approval_relay",
        parameters: {},
      },
    }),
  },
  {
    id: "webhook",
    label: "Webhook",
    icon: "webhook",
    targetType: "webhook",
    make: (actionId) => ({
      label: "Webhook",
      icon: "webhook",
      color: "#BF5AF2",
      action: {
        id: actionId,
        name: "HTTP Webhook",
        target: "windows_host",
        enabled: true,
        type: "webhook",
        parameters: { webhook_url: "https://", webhook_method: "POST" },
      },
    }),
  },
  {
    id: "script",
    label: "Script",
    icon: "script",
    targetType: "run_script",
    make: (actionId) => ({
      label: "Script",
      icon: "script",
      color: "#30D158",
      action: {
        id: actionId,
        name: "Run Script",
        target: "windows_host",
        enabled: true,
        type: "run_script",
        parameters: { script_path: "" },
      },
    }),
  },
];

type InspectorActionTab =
  | "open_url"
  | "launch_app"
  | "keyboard_shortcut"
  | "text_snippet"
  | "system_control"
  | "soundboard"
  | "stop_audio"
  | "toggle"
  | "obs"
  | "system_monitor"
  | "reactive_mic"
  | "discord_mixer"
  | "approval_relay"
  | "webhook"
  | "run_script"
  | "sequence"
  | "folder";

const ACTION_TABS: readonly {
  id: InspectorActionTab;
  short: string;
  name: string;
  icon: string;
}[] = [
  { id: "open_url", short: "URL", name: "Open URL", icon: "globe" },
  { id: "launch_app", short: "App", name: "Launch App", icon: "app" },
  {
    id: "keyboard_shortcut",
    short: "Shortcut",
    name: "Keyboard Shortcut",
    icon: "keyboard",
  },
  { id: "text_snippet", short: "Snippet", name: "Text Snippet Typer", icon: "type" },
  {
    id: "system_control",
    short: "System",
    name: "System & Media Control",
    icon: "sliders",
  },
  { id: "soundboard", short: "Sound", name: "Soundboard Audio", icon: "music" },
  { id: "stop_audio", short: "Stop", name: "Stop All Audio", icon: "stop" },
  { id: "toggle", short: "Toggle", name: "Multi-Action Toggle", icon: "repeat" },
  {
    id: "obs",
    short: "OBS",
    name: "OBS Studio Control",
    icon: "live",
  },
  {
    id: "system_monitor",
    short: "Monitor",
    name: "Live System Monitor",
    icon: "activity",
  },
  {
    id: "reactive_mic",
    short: "Live Mic",
    name: "Reactive Microphone",
    icon: "mic",
  },
  {
    id: "discord_mixer",
    short: "Voice",
    name: "Discord & App Voice Mixer",
    icon: "users",
  },
  {
    id: "approval_relay",
    short: "Approvals",
    name: "PC Approval Relay",
    icon: "shield",
  },
  {
    id: "webhook",
    short: "Webhook",
    name: "HTTP Webhook Request",
    icon: "webhook",
  },
  {
    id: "run_script",
    short: "Script",
    name: "Run Local Script",
    icon: "script",
  },
  {
    id: "sequence",
    short: "Sequence",
    name: "Multi-Action Sequence",
    icon: "layers",
  },
  {
    id: "folder",
    short: "Folder",
    name: "Nested Folder",
    icon: "folder",
  },
];

const OBS_CONTROLS: readonly {
  id: "obs_toggle_stream" | "obs_toggle_record" | "obs_set_scene" | "obs_toggle_mute";
  label: string;
  icon: string;
}[] = [
  { id: "obs_toggle_stream", label: "Stream", icon: "live" },
  { id: "obs_toggle_record", label: "Record", icon: "record" },
  { id: "obs_set_scene", label: "Scene", icon: "monitor" },
  { id: "obs_toggle_mute", label: "Audio Mute", icon: "mic" },
];

const SEQUENCE_STEP_TYPES: readonly {
  type: LeafActionType;
  label: string;
}[] = [
  { type: "open_url", label: "Open URL" },
  { type: "launch_app", label: "Launch App" },
  { type: "keyboard_shortcut", label: "Keyboard Shortcut" },
  { type: "text_snippet", label: "Text Snippet" },
  { type: "soundboard", label: "Soundboard Audio" },
  { type: "stop_audio", label: "Stop All Audio" },
  { type: "system_control", label: "System & Media" },
  { type: "obs_toggle_stream", label: "OBS: Toggle Stream" },
  { type: "obs_toggle_record", label: "OBS: Toggle Record" },
  { type: "obs_set_scene", label: "OBS: Set Scene" },
  { type: "obs_toggle_mute", label: "OBS: Toggle Mute" },
  { type: "webhook", label: "HTTP Webhook" },
  { type: "run_script", label: "Run Script" },
  { type: "host_ping", label: "Host Ping" },
];

const MEDIA_CONTROLS: readonly {
  id: SystemControlKind | "host_ping";
  label: string;
  icon: string;
}[] = [
  { id: "media_play_pause", label: "Play/Pause", icon: "play" },
  { id: "media_prev", label: "Previous", icon: "prev" },
  { id: "media_next", label: "Next", icon: "next" },
  { id: "volume_down", label: "Vol Down", icon: "voldown" },
  { id: "volume_up", label: "Vol Up", icon: "volume" },
  { id: "mute_toggle", label: "Mute", icon: "mute" },
  { id: "mic_mute", label: "Mic Mute", icon: "mic" },
  { id: "media_stop", label: "Stop", icon: "power" },
  { id: "host_ping", label: "Host Ping", icon: "zap" },
];

const STANDALONE_KEYS = new Set([
  "F1",
  "F2",
  "F3",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
  "F9",
  "F10",
  "F11",
  "F12",
  "F13",
  "F14",
  "F15",
  "F16",
  "F17",
  "F18",
  "F19",
  "F20",
  "F21",
  "F22",
  "F23",
  "F24",
  "PrintScreen",
  "Pause",
  "Insert",
  "Delete",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

const SPECIAL_CODE_MAP: Record<string, string> = {
  Enter: "Enter",
  NumpadEnter: "Enter",
  Tab: "Tab",
  Space: "Space",
  Escape: "Esc",
  Backspace: "Backspace",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  PrintScreen: "PrintScreen",
  Pause: "Pause",
  Minus: "Minus",
  Equal: "Equal",
  BracketLeft: "LBracket",
  BracketRight: "RBracket",
  Semicolon: "Semicolon",
  Quote: "Quote",
  Comma: "Comma",
  Period: "Period",
  Slash: "Slash",
  Backquote: "Backquote",
  Backslash: "Backslash",
};

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

function makeUniqueId(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(16).slice(2, 10);
  return `${prefix}-${rand}`;
}

function surfaceSig(
  grid: GridConfig,
  buttons: ButtonItem[],
  newIds: ReadonlySet<string>,
): string {
  const keys = buttons
    .filter((b) => !newIds.has(b.id))
    .map((b) => `${b.id}@${b.row},${b.col}`)
    .sort()
    .join(";");
  return `${grid.columns}x${grid.rows}|${keys}`;
}

function collectReachableButtons(
  profiles: Profile[],
  actionsById: Map<string, ActionConfig>,
): ButtonItem[] {
  const out: ButtonItem[] = [];
  const visitedFolders = new Set<string>();
  const queue: ButtonItem[] = profiles.flatMap((p) =>
    p.pages.flatMap((g) => g.buttons),
  );

  while (queue.length > 0) {
    const btn = queue.shift()!;
    out.push(btn);
    if (!btn.action_id) continue;
    const action = actionsById.get(btn.action_id);
    if (
      action?.type === "folder" &&
      !visitedFolders.has(action.id) &&
      Array.isArray(action.parameters.buttons)
    ) {
      visitedFolders.add(action.id);
      queue.push(...action.parameters.buttons);
    }
  }
  return out;
}

function defaultParametersForLeafType(type: LeafActionType): ActionParameters {
  switch (type) {
    case "open_url":
      return { url: "https://" };
    case "launch_app":
      return { app_path: "" };
    case "keyboard_shortcut":
      return { shortcut: "" };
    case "type_text":
    case "text_snippet":
      return { text: "", press_enter: false };
    case "soundboard":
      return { audio_path: "", volume: 100, playback_mode: "overlap" };
    case "system_control":
      return { control: "media_play_pause" as SystemControlKind };
    case "obs_set_scene":
      return { scene_name: "" };
    case "obs_toggle_mute":
      return { input_name: "Mic/Aux" };
    case "webhook":
      return { webhook_url: "https://", webhook_method: "POST" as WebhookMethod };
    case "run_script":
      return { script_path: "" };
    case "obs_toggle_stream":
    case "obs_toggle_record":
    case "stop_audio":
    case "reactive_mic":
    case "host_ping":
      return {};
  }
}

function serializeDraftSnapshot(d: ButtonDraft): string {
  return JSON.stringify({
    label: d.label,
    icon: d.icon,
    color: d.color ? d.color.toUpperCase() : null,
    action: {
      type: d.action.type,
      enabled: d.action.enabled,
      parameters: d.action.parameters,
    },
    secondaryActionId: d.secondaryActionId ?? null,
    secondaryAction: d.secondaryAction
      ? {
          type: d.secondaryAction.type,
          enabled: d.secondaryAction.enabled,
          parameters: d.secondaryAction.parameters,
        }
      : null,
  });
}

function buildActionForButton(
  button: ButtonItem,
  action: ActionConfig | undefined,
): ActionConfig {
  if (action) return structuredClone(action);
  return {
    id: button.action_id ?? makeUniqueId("act"),
    name: button.label || "Host Ping",
    target: "windows_host",
    enabled: true,
    type: "host_ping",
    parameters: {},
  };
}

function fmtShortcutTokens(s: string): string[] {
  return s
    .split("+")
    .map((x) => x.trim())
    .filter(Boolean);
}

async function resizeCustomIconToPngDataUrl(file: File): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () =>
        reject(new Error("Could not decode uploaded icon image."));
      el.src = objectUrl;
    });

    const targetSize = Math.min(
      64,
      Math.max(48, Math.max(img.width, img.height)),
    );
    const canvas = document.createElement("canvas");
    canvas.width = targetSize;
    canvas.height = targetSize;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("2D canvas unavailable for icon resizing.");

    ctx.clearRect(0, 0, targetSize, targetSize);
    const scale = Math.min(targetSize / img.width, targetSize / img.height);
    const drawW = Math.max(1, Math.round(img.width * scale));
    const drawH = Math.max(1, Math.round(img.height * scale));
    const dx = Math.floor((targetSize - drawW) / 2);
    const dy = Math.floor((targetSize - drawH) / 2);
    ctx.drawImage(img, dx, dy, drawW, drawH);

    const dataUrl = canvas.toDataURL("image/png");
    if (dataUrl.length > 131_072) {
      throw new Error("Resized icon exceeds 128 KB limit.");
    }
    return dataUrl;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/* ---------- Sidebar EditableRow ---------- */
function EditableRow({
  item,
  active,
  lead,
  tag,
  kind,
  canDelete,
  onSelect,
  onRename,
  onDelete,
}: {
  item: { id: string; name: string };
  active: boolean;
  lead: ReactNode;
  tag: number | string;
  kind: string;
  canDelete: boolean;
  onSelect: (id: string) => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");

  const start = () => {
    setDraft(item.name);
    setEditing(true);
  };
  const commit = () => {
    const trimmed = draft.trim();
    if (trimmed && trimmed !== item.name) {
      onRename(item.id, trimmed);
    }
    setEditing(false);
  };

  if (editing) {
    return (
      <div className="row active">
        {lead}
        <input
          className="rename"
          autoFocus
          value={draft}
          maxLength={24}
          aria-label={`${kind} name`}
          onFocus={(e) => e.target.select()}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
            if (e.key === "Escape") {
              e.stopPropagation();
              setEditing(false);
            }
          }}
        />
      </div>
    );
  }

  return (
    <div
      className={`row${active ? " active" : ""}`}
      role="button"
      tabIndex={0}
      aria-current={active ? "true" : undefined}
      onClick={() => onSelect(item.id)}
      onDoubleClick={start}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter") onSelect(item.id);
        if (e.key === "F2") start();
      }}
    >
      {lead}
      <span className="lbl">{item.name}</span>
      <span className="tag">{tag}</span>
      <span className="row-tools">
        <button
          type="button"
          className="icon-btn sm"
          aria-label={`Rename ${item.name}`}
          onClick={(e) => {
            e.stopPropagation();
            start();
          }}
        >
          <DeckIcon name="pencil" size={13} />
        </button>
        <button
          type="button"
          className="icon-btn sm"
          aria-label={`Delete ${item.name}`}
          disabled={!canDelete}
          style={{ opacity: canDelete ? 1 : 0.3 }}
          onClick={(e) => {
            e.stopPropagation();
            onDelete(item.id);
          }}
        >
          <DeckIcon name="trash" size={13} />
        </button>
      </span>
    </div>
  );
}

/* ---------- Shared Leaf Field Helpers ---------- */
function extractFileName(filePath: string): string {
  const parts = filePath.split(/[/\\]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : "";
}

function TextSnippetFields({
  id,
  ariaLabel,
  text,
  pressEnter,
  onChange,
}: {
  id?: string;
  ariaLabel?: string;
  text: string;
  pressEnter: boolean;
  onChange: (next: { text: string; press_enter: boolean }) => void;
}) {
  return (
    <div className="field">
      {id && <label htmlFor={id}>Text to type</label>}
      <textarea
        id={id}
        className="input"
        rows={3}
        maxLength={1000}
        aria-label={ariaLabel}
        value={text}
        placeholder="Type any text, greeting, or multi-line message here..."
        onChange={(e) => onChange({ text: e.target.value, press_enter: pressEnter })}
      />
      <p className="hint">
        Types this exact text into whichever window is active on your PC (supports multiple lines and emojis).
      </p>
      <label className="check-row">
        <input
          type="checkbox"
          checked={pressEnter}
          onChange={(e) => onChange({ text, press_enter: e.target.checked })}
        />
        <span>Press Enter after typing</span>
      </label>
    </div>
  );
}

function SoundboardFields({
  id,
  audioPath,
  volume,
  playbackMode,
  onChange,
  onBrowseAudio,
  onPreviewSound,
}: {
  id?: string;
  audioPath: string;
  volume: number;
  playbackMode: AudioPlaybackMode;
  onChange: (next: {
    audio_path: string;
    volume: number;
    playback_mode: AudioPlaybackMode;
  }) => void;
  onBrowseAudio: () => void;
  onPreviewSound: () => void;
}) {
  const cleanFileName = extractFileName(audioPath);

  return (
    <div className="field">
      {id && <label htmlFor={id}>Sound clip</label>}
      <button
        id={id}
        type="button"
        className="btn2 sound-pick-btn"
        onClick={onBrowseAudio}
      >
        <DeckIcon name="music" size={14} /> Choose Audio File (.mp3 / .wav)
      </button>
      <div
        className={`sound-file-card${cleanFileName ? "" : " empty"}`}
        title={audioPath || "No audio file selected yet"}
      >
        <DeckIcon name="music" size={13} />
        <span className="sound-file-name">
          {cleanFileName || "No audio file chosen yet"}
        </span>
        {cleanFileName && (
          <button
            type="button"
            className="sound-preview-btn"
            onClick={onPreviewSound}
          >
            <DeckIcon name="play" size={11} /> Test Sound
          </button>
        )}
      </div>
      <div className="sound-row">
        <span className="flabel">Volume ({volume}%)</span>
        <input
          type="range"
          min={0}
          max={100}
          step={1}
          value={volume}
          aria-label="Soundboard volume"
          onChange={(e) =>
            onChange({
              audio_path: audioPath,
              volume: clamp(Number(e.target.value) || 0, 0, 100),
              playback_mode: playbackMode,
            })
          }
        />
      </div>
      <div className="seg" role="group" aria-label="Soundboard playback mode">
        <button
          type="button"
          aria-pressed={playbackMode === "overlap"}
          onClick={() =>
            onChange({ audio_path: audioPath, volume, playback_mode: "overlap" })
          }
        >
          Overlap sounds
        </button>
        <button
          type="button"
          aria-pressed={playbackMode === "restart"}
          onClick={() =>
            onChange({ audio_path: audioPath, volume, playback_mode: "restart" })
          }
        >
          Restart on tap
        </button>
      </div>
    </div>
  );
}

function LeafActionParamsEditor({
  actionType,
  parameters,
  contextLabel,
  onChange,
  onBrowseExe,
  onBrowseAudio,
  onPreviewSound,
  onError,
}: {
  actionType: LeafActionType;
  parameters: ActionParameters;
  contextLabel: string;
  onChange: (nextParams: ActionParameters) => void;
  onBrowseExe: () => void;
  onBrowseAudio: () => void;
  onPreviewSound: (params: {
    audio_path: string;
    volume: number;
    playback_mode: AudioPlaybackMode;
  }) => void;
  onError: (msg: string) => void;
}) {
  switch (actionType) {
    case "open_url":
      return (
        <input
          className="input mono"
          placeholder="https://example.com"
          aria-label={`${contextLabel} URL`}
          spellCheck={false}
          value={parameters.url ?? ""}
          onChange={(e) => onChange({ url: e.target.value })}
        />
      );
    case "launch_app":
      return (
        <div className="input-row">
          <input
            className="input mono"
            placeholder="C:\App\app.exe, discord://, or shell:AppsFolder\..."
            aria-label={`${contextLabel} executable path`}
            maxLength={1024}
            spellCheck={false}
            value={parameters.app_path ?? ""}
            onChange={(e) => onChange({ app_path: e.target.value })}
          />
          <button type="button" className="btn2" onClick={onBrowseExe}>
            <DeckIcon name="folder" size={12} /> Browse
          </button>
        </div>
      );
    case "keyboard_shortcut":
      return (
        <ShortcutField
          value={parameters.shortcut ?? ""}
          onChange={(shortcut) => onChange({ shortcut })}
          onError={onError}
        />
      );
    case "type_text":
    case "text_snippet":
      return (
        <TextSnippetFields
          ariaLabel={`${contextLabel} text`}
          text={parameters.text ?? ""}
          pressEnter={Boolean(parameters.press_enter)}
          onChange={(next) => onChange(next)}
        />
      );
    case "soundboard":
      return (
        <SoundboardFields
          audioPath={parameters.audio_path ?? ""}
          volume={parameters.volume ?? 100}
          playbackMode={parameters.playback_mode ?? "overlap"}
          onChange={(next) => onChange(next)}
          onBrowseAudio={onBrowseAudio}
          onPreviewSound={() =>
            onPreviewSound({
              audio_path: parameters.audio_path ?? "",
              volume: parameters.volume ?? 100,
              playback_mode: parameters.playback_mode ?? "overlap",
            })
          }
        />
      );
    case "stop_audio":
      return <p className="hint">Halts all active soundboard audio on the host.</p>;
    case "system_control":
      return (
        <select
          className="input"
          aria-label={`${contextLabel} system control`}
          value={parameters.control ?? "media_play_pause"}
          onChange={(e) => onChange({ control: e.target.value as SystemControlKind })}
        >
          {SYSTEM_CONTROL_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      );
    case "obs_set_scene":
      return (
        <input
          className="input"
          placeholder="OBS Scene name"
          aria-label={`${contextLabel} OBS scene name`}
          maxLength={128}
          value={parameters.scene_name ?? ""}
          onChange={(e) => onChange({ scene_name: e.target.value })}
        />
      );
    case "obs_toggle_mute":
      return (
        <input
          className="input"
          placeholder="OBS Audio input (e.g. Mic/Aux)"
          aria-label={`${contextLabel} OBS audio input name`}
          maxLength={128}
          value={parameters.input_name ?? ""}
          onChange={(e) => onChange({ input_name: e.target.value })}
        />
      );
    case "obs_toggle_stream":
    case "obs_toggle_record":
      return <p className="hint">Triggers OBS Studio WebSocket v5 command.</p>;
    case "webhook":
      return (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ display: "flex", gap: 6 }}>
            <select
              className="input"
              style={{ width: 84 }}
              aria-label={`${contextLabel} webhook method`}
              value={parameters.webhook_method ?? "POST"}
              onChange={(e) =>
                onChange({ ...parameters, webhook_method: e.target.value as WebhookMethod })
              }
            >
              <option value="GET">GET</option>
              <option value="POST">POST</option>
              <option value="PUT">PUT</option>
            </select>
            <input
              className="input mono"
              placeholder="https://homeassistant.local/api/..."
              aria-label={`${contextLabel} webhook URL`}
              value={parameters.webhook_url ?? ""}
              onChange={(e) => onChange({ ...parameters, webhook_url: e.target.value })}
            />
          </div>
          {(parameters.webhook_method ?? "POST") !== "GET" && (
            <textarea
              className="input mono"
              rows={2}
              placeholder='{"entity_id": "light.desk"}'
              aria-label={`${contextLabel} webhook JSON body`}
              value={parameters.webhook_body ?? ""}
              onChange={(e) =>
                onChange({
                  ...parameters,
                  webhook_body: e.target.value || undefined,
                })
              }
            />
          )}
        </div>
      );
    case "run_script":
      return (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ display: "flex", gap: 6 }}>
            <input
              className="input mono"
              placeholder="C:\Scripts\my-action.ps1"
              aria-label={`${contextLabel} script path`}
              value={parameters.script_path ?? ""}
              onChange={(e) => onChange({ ...parameters, script_path: e.target.value })}
            />
            <button
              type="button"
              className="icon-btn sm"
              title="Browse script (.ps1, .bat, .py)"
              onClick={() => {
                void invoke<string | null>("pick_script_file")
                  .then((picked) => {
                    if (picked) onChange({ ...parameters, script_path: picked });
                  })
                  .catch((err) => onError(String(err)));
              }}
            >
              <DeckIcon name="folder" size={13} />
            </button>
          </div>
          <input
            className="input mono"
            placeholder="Optional arguments"
            aria-label={`${contextLabel} script args`}
            value={parameters.script_args ?? ""}
            onChange={(e) =>
              onChange({
                ...parameters,
                script_args: e.target.value || undefined,
              })
            }
          />
        </div>
      );
    case "host_ping":
      return <p className="hint">Verifies host connection.</p>;
  }
}

function useAutoTileColor(
  icon: string | null | undefined,
  action: ActionConfig | undefined,
  manualColor: string | null | undefined,
): string {
  const brandHint = useMemo(() => resolveBrandAccentForAction(action), [action]);
  const [extracted, setExtracted] = useState<string | null>(() => {
    const cached = getCachedIconAccent(icon);
    return cached ?? null;
  });

  useEffect(() => {
    if (!icon || !icon.startsWith("data:image/")) {
      setExtracted(null);
      return;
    }
    const cached = getCachedIconAccent(icon);
    if (cached !== undefined) {
      setExtracted(cached);
      return;
    }
    let cancelled = false;
    void extractDominantAccentFromDataUrl(icon).then((hex) => {
      if (!cancelled) setExtracted(hex);
    });
    return () => {
      cancelled = true;
    };
  }, [icon]);

  if (!isAutoOrNeutralColor(manualColor)) {
    return manualColor!;
  }
  return extracted ?? brandHint ?? (manualColor || "#0A84FF");
}

/* ---------- Hardware Deck Keycap & Tray ---------- */
function Keycap({
  k,
  liveState,
  telemetry,
  size,
  selected,
  dragging,
  dragOffset,
  onClick,
  onPointerDown,
  capRef,
}: {
  k: ButtonDraft & { id: string };
  liveState?: ButtonStateEntry;
  telemetry?: SystemTelemetryPayload | null;
  size: number;
  selected: boolean;
  dragging: boolean;
  dragOffset?: { x: number; y: number } | null;
  onClick: () => void;
  onPointerDown: (e: ReactPointerEvent<HTMLButtonElement>) => void;
  capRef: (el: HTMLButtonElement | null) => void;
}) {
  const glyph = Math.round(size * 0.305);
  const fs = clamp(size * 0.095, 11, 16);
  const isMonitor = k.action.type === "system_monitor";
  const toggleStates =
    k.action.type === "toggle" ? (k.action.parameters.states ?? []) : [];
  const toggleIdx =
    toggleStates.length >= 2
      ? (liveState?.toggle_index ?? 0) % toggleStates.length
      : -1;
  const activeToggle = toggleIdx >= 0 ? toggleStates[toggleIdx] : null;
  const displayLabel = activeToggle?.label?.trim() || k.label;
  const displayIcon = activeToggle?.icon || k.icon;
  const autoResolvedColor = useAutoTileColor(displayIcon, k.action, k.color);
  const displayColor = activeToggle?.color || autoResolvedColor;
  const isPlaying = Boolean(liveState?.playing);
  const hasManualTint = Boolean(activeToggle?.color || k.color);
  const style = (
    dragging && dragOffset
      ? {
          "--c": displayColor,
          transform: `translate3d(${dragOffset.x}px, ${dragOffset.y}px, 0) scale(var(--key-lift, 1.04))`,
        }
      : { "--c": displayColor }
  ) as unknown as CSSProperties;

  return (
    <button
      ref={capRef}
      data-tint={hasManualTint ? "manual" : "auto"}
      type="button"
      className={`cap${selected ? " sel-ring" : ""}${dragging ? " dragging" : ""}${isPlaying ? " is-playing" : ""}`}
      style={style}
      draggable={false}
      onDragStart={(e) => e.preventDefault()}
      onClick={onClick}
      onPointerDown={onPointerDown}
      aria-pressed={selected}
      aria-label={displayLabel || "Unnamed key"}
      title={`${displayLabel || "Unnamed key"} · Drag or use Alt + arrow keys to move`}
    >
      {toggleStates.length >= 2 && (
        <span className="cap-badge" aria-hidden="true">
          {toggleIdx + 1}/{toggleStates.length}
        </span>
      )}
      {isMonitor ? (
        <SystemMonitorTile
          metric={k.action.parameters.monitor_metric ?? "cpu"}
          telemetry={telemetry ?? null}
          accent={displayColor}
          size={size}
          label={displayLabel || (k.action.parameters.monitor_metric ?? "cpu").toUpperCase()}
        />
      ) : (
        <>
          <span className="glyph">
            <DeckIcon name={displayIcon} size={glyph} />
          </span>
          {displayLabel && (
            <span className="lbl" style={{ fontSize: fs }}>
              {displayLabel}
            </span>
          )}
        </>
      )}
    </button>
  );
}

function KeyColorSheet({
  draft,
  automatic,
  swatches,
  onSaveSwatch,
  close,
  apply,
}: {
  draft: ButtonDraft;
  automatic: string;
  swatches: string[];
  onSaveSwatch: (hex: string) => void;
  close: () => void;
  apply: (color: string | null) => void;
}) {
  const [picked, setPicked] = useState<string | null>(draft.color);
  const [lastCustom, setLastCustom] = useState<string>(draft.color ?? automatic);
  const activeHex = picked ?? automatic;

  return (
    <Sheet title="Key color" close={close} small>
      <div className="color-preview">
        <div className="slot" aria-hidden="true">
          <div
            className="cap"
            data-tint={picked === null ? "auto" : "manual"}
            style={{ "--c": activeHex } as CSSProperties}
          >
            <span className="glyph">
              <DeckIcon name={draft.icon} size={31} />
            </span>
            <span className="lbl">{draft.label}</span>
          </div>
        </div>
        <div className="color-options">
          <button
            type="button"
            role="switch"
            aria-checked={picked === null}
            className="auto-color"
            onClick={() => {
              if (picked !== null) setLastCustom(picked);
              setPicked(picked === null ? lastCustom : null);
            }}
          >
            Match icon <span />
          </button>
          <div className="hint">
            {picked === null
              ? "The key follows its icon. Pick a color to override it."
              : "The key keeps this color when you change the icon."}
          </div>
        </div>
      </div>

      <ColorWheelPicker
        value={activeHex}
        swatches={swatches}
        onChange={(hex) => setPicked(hex)}
        onSaveSwatch={onSaveSwatch}
      />

      <div className="dialog-buttons">
        <button type="button" className="btn ghost" onClick={close}>
          Cancel
        </button>
        <button
          type="button"
          className="btn primary done"
          onClick={() => apply(picked)}
        >
          Done
        </button>
      </div>
    </Sheet>
  );
}

const DRAG_THRESHOLD_PX = 6;

function DeckStage({
  wide,
  zoom,
  place,
  surface,
  isFolder,
  effective,
  buttonStates,
  telemetry,
  selected,
  setSelected,
  onSwap,
  onFolderBack,
}: {
  wide: boolean;
  zoom: number;
  place: () => void;
  surface: { name: string; grid: GridConfig; buttons: ButtonItem[] };
  isFolder: boolean;
  effective: (b: ButtonItem) => ButtonDraft & { id: string };
  buttonStates: Record<string, ButtonStateEntry>;
  telemetry: SystemTelemetryPayload | null;
  selected: SlotPos | null;
  setSelected: (pos: SlotPos | null) => void;
  onSwap: (from: SlotPos, to: SlotPos) => void;
  onFolderBack?: () => void;
}) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState({ w: 560, h: 520 });
  const [dragFrom, setDragFrom] = useState<SlotPos | null>(null);
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number } | null>(
    null,
  );
  const [over, setOver] = useState<SlotPos | null>(null);
  const [dragAnnouncement, setDragAnnouncement] = useState("");
  const els = useRef<Map<string, HTMLButtonElement>>(new Map());
  const prevRects = useRef<Map<string, DOMRect> | null>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    from: SlotPos;
    active: boolean;
    over: SlotPos | null;
    sourceEl: HTMLButtonElement | null;
  } | null>(null);
  const lastDragEndAtRef = useRef<number>(0);
  const onSwapRef = useRef(onSwap);
  onSwapRef.current = onSwap;
  const isFolderRef = useRef(isFolder);
  isFolderRef.current = isFolder;
  const buttonsRef = useRef(surface.buttons);
  buttonsRef.current = surface.buttons;
  const effectiveRef = useRef(effective);
  effectiveRef.current = effective;

  const announceMove = (from: SlotPos, to: SlotPos) => {
    const movedBtn = buttonsRef.current.find(
      (k) => k.row === from.r && k.col === from.c,
    );
    const targetBtn = buttonsRef.current.find(
      (k) => k.row === to.r && k.col === to.c,
    );
    const movedLabel = movedBtn
      ? effectiveRef.current(movedBtn).label || "key"
      : "key";
    if (targetBtn) {
      const targetLabel = effectiveRef.current(targetBtn).label || "key";
      setDragAnnouncement(
        `Swapped ${movedLabel} with ${targetLabel} at row ${to.r + 1}, column ${to.c + 1}.`,
      );
    } else {
      setDragAnnouncement(
        `Moved ${movedLabel} to row ${to.r + 1}, column ${to.c + 1}.`,
      );
    }
  };

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => setBox({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [wide]);

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (el && el.clientWidth === box.w && el.clientHeight === box.h) {
      place();
    }
  }, [place, wide, box, zoom]);

  useLayoutEffect(() => {
    const prev = prevRects.current;
    if (!prev) return;
    prevRects.current = null;
    flipCaps(els.current, prev);
  }, [surface.buttons, dragFrom]);

  useEffect(() => {
    const findTargetSlot = (clientX: number, clientY: number): SlotPos | null => {
      const stack =
        typeof document.elementsFromPoint === "function"
          ? document.elementsFromPoint(clientX, clientY)
          : [];
      for (const el of stack) {
        if (!(el instanceof HTMLElement)) continue;
        const slotEl = el.closest("[data-slot-r][data-slot-c]");
        if (!(slotEl instanceof HTMLElement)) continue;
        const r = Number(slotEl.dataset.slotR);
        const c = Number(slotEl.dataset.slotC);
        if (!Number.isInteger(r) || !Number.isInteger(c)) continue;
        if (isFolderRef.current && r === 0 && c === 0) return null;
        return { r, c };
      }
      return null;
    };

    const clearDrag = () => {
      const activeState = dragStateRef.current;
      if (activeState?.sourceEl) {
        try {
          if (activeState.sourceEl.hasPointerCapture(activeState.pointerId)) {
            activeState.sourceEl.releasePointerCapture(activeState.pointerId);
          }
        } catch {
          // Ignore release errors when element unmounted.
        }
      }
      document.body.classList.remove("deck-dragging");
      dragStateRef.current = null;
      setDragFrom(null);
      setDragOffset(null);
      setOver(null);
    };

    const handlePointerMove = (e: PointerEvent) => {
      const state = dragStateRef.current;
      if (!state || e.pointerId !== state.pointerId) return;
      const dx = e.clientX - state.startX;
      const dy = e.clientY - state.startY;
      if (!state.active) {
        if (Math.hypot(dx, dy) <= DRAG_THRESHOLD_PX) return;
        state.active = true;
        try {
          state.sourceEl?.setPointerCapture(e.pointerId);
        } catch {
          // Window listeners still track pointer safely if capture unavailable.
        }
        document.body.classList.add("deck-dragging");
        window.getSelection()?.removeAllRanges();
        setDragFrom(state.from);
      }
      e.preventDefault();
      setDragOffset({ x: dx, y: dy });
      const target = findTargetSlot(e.clientX, e.clientY);
      const changed =
        (target?.r ?? -1) !== (state.over?.r ?? -1) ||
        (target?.c ?? -1) !== (state.over?.c ?? -1);
      if (changed) {
        state.over = target;
        setOver(target);
      }
    };

    const handlePointerEnd = (e: PointerEvent) => {
      const state = dragStateRef.current;
      if (!state || e.pointerId !== state.pointerId) return;
      const wasActive = state.active;
      const from = state.from;
      const target =
        e.type === "pointerup"
          ? findTargetSlot(e.clientX, e.clientY) ?? state.over
          : null;
      if (wasActive) {
        prevRects.current = measureCaps(els.current);
        lastDragEndAtRef.current = performance.now();
      }
      clearDrag();
      if (
        wasActive &&
        target &&
        !(isFolderRef.current && target.r === 0 && target.c === 0) &&
        (target.r !== from.r || target.c !== from.c)
      ) {
        announceMove(from, target);
        onSwapRef.current(from, target);
      }
    };

    const handleAbortDrag = () => {
      if (!dragStateRef.current) return;
      if (dragStateRef.current.active) {
        prevRects.current = measureCaps(els.current);
        lastDragEndAtRef.current = performance.now();
      }
      clearDrag();
    };

    const handleKeyCancel = (e: KeyboardEvent) => {
      if (e.key === "Escape" && dragStateRef.current?.active) {
        e.preventDefault();
        e.stopImmediatePropagation();
        handleAbortDrag();
      }
    };

    window.addEventListener("keydown", handleKeyCancel, true);
    window.addEventListener("blur", handleAbortDrag);
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerEnd);
    window.addEventListener("pointercancel", handlePointerEnd);
    return () => {
      document.body.classList.remove("deck-dragging");
      window.removeEventListener("keydown", handleKeyCancel, true);
      window.removeEventListener("blur", handleAbortDrag);
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerEnd);
      window.removeEventListener("pointercancel", handlePointerEnd);
    };
  }, []);

  const { columns: cols, rows } = surface.grid;
  const cellSpan = Math.min(box.w / cols, box.h / rows);
  const gap = clamp(Math.round(cellSpan * 0.065), 9, 16);
  const pad = clamp(Math.round(cellSpan * 0.105), 13, 25);
  const fitSize = Math.min(
    196,
    (box.w - Math.min(110, box.w * 0.15) - pad * 2 - gap * (cols - 1)) / cols,
    (box.h - Math.min(100, box.h * 0.155) - pad * 2 - gap * (rows - 1)) / rows,
  );
  const size = Math.max(44, Math.floor((fitSize * zoom) / 100));
  const at = (r: number, c: number) =>
    surface.buttons.find((k) => k.row === r && k.col === c);
  const hidden = surface.buttons.filter(
    (k) => k.row >= rows || k.col >= cols || (isFolder && k.row === 0 && k.col === 0),
  ).length;

  const startPendingDrag = (
    e: ReactPointerEvent<HTMLButtonElement>,
    r: number,
    c: number,
  ) => {
    if (!e.isPrimary || (e.pointerType === "mouse" && e.button !== 0)) return;
    cancelElementAnimation(e.currentTarget);
    dragStateRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      from: { r, c },
      active: false,
      over: null,
      sourceEl: e.currentTarget,
    };
  };

  const slots = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const isReservedBack = isFolder && r === 0 && c === 0;
      const k = isReservedBack ? undefined : at(r, c);
      const isSel = selected !== null && selected.r === r && selected.c === c;
      const isDraggingThis =
        dragFrom !== null && dragFrom.r === r && dragFrom.c === c;
      const isDropTarget =
        dragFrom !== null &&
        !isReservedBack &&
        over !== null &&
        over.r === r &&
        over.c === c &&
        !(dragFrom.r === r && dragFrom.c === c);
      const glyphSize = Math.round(size * 0.31);
      const fs = clamp(size * 0.105, 11, 17);
      slots.push(
        <div
          key={`${r}-${c}`}
          data-slot-r={r}
          data-slot-c={c}
          className={`slot${isDropTarget ? " over" : ""}`}
          style={{ width: size, height: size }}
        >
          {isReservedBack ? (
            <button
              type="button"
              className="cap folder-back-cap"
              style={{ "--c": "#8E8E93" } as CSSProperties}
              onClick={onFolderBack}
              title="Reserved Back key (returns to parent grid)"
              aria-label="Back to parent grid"
            >
              <span className="glyph">
                <DeckIcon name="arrow-left" size={glyphSize} />
              </span>
              <span className="lbl" style={{ fontSize: fs }}>
                Back
              </span>
            </button>
          ) : k ? (
            <Keycap
              k={effective(k)}
              liveState={buttonStates[k.id]}
              telemetry={telemetry}
              size={size}
              selected={isSel}
              dragging={isDraggingThis}
              dragOffset={isDraggingThis ? dragOffset : null}
              capRef={(el) => {
                if (el) els.current.set(k.id, el);
                else els.current.delete(k.id);
              }}
              onClick={() => {
                if (performance.now() - lastDragEndAtRef.current < 260) {
                  return;
                }
                setSelected({ r, c });
              }}
              onPointerDown={(e) => startPendingDrag(e, r, c)}
            />
          ) : (
            <button
              type="button"
              className={`slot-empty${isSel ? " sel sel-ring" : ""}`}
              onClick={() => {
                if (performance.now() - lastDragEndAtRef.current < 260) {
                  return;
                }
                setSelected({ r, c });
              }}
              aria-label={`Empty slot row ${r + 1} column ${c + 1}`}
            >
              <DeckIcon name="plus" size={Math.round(size * 0.18)} />
            </button>
          )}
        </div>,
      );
    }
  }

  return (
    <div
      role="group"
      aria-label="Deck canvas"
      className="stage"
      ref={stageRef}
      aria-description="Select a key to edit it. Drag it or use Alt and an arrow key to rearrange."
    >
      <div
        className="tray"
        style={
          {
            gridTemplateColumns: `repeat(${cols}, ${size}px)`,
            gap,
            padding: pad,
            borderRadius: Math.min(50, Math.round(size * 0.15) + pad),
            "--key": `${size}px`,
          } as CSSProperties
        }
        onKeyDown={(e) => {
          const slotEl = (e.target as HTMLElement).closest("[data-slot-r]");
          if (
            !slotEl ||
            !["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)
          ) {
            return;
          }
          e.preventDefault();
          const r = Number((slotEl as HTMLElement).dataset.slotR);
          const c = Number((slotEl as HTMLElement).dataset.slotC);
          const nr = r + Number(e.key === "ArrowDown") - Number(e.key === "ArrowUp");
          const nc = c + Number(e.key === "ArrowRight") - Number(e.key === "ArrowLeft");
          const nextBtn = e.currentTarget.querySelector<HTMLButtonElement>(
            `[data-slot-r="${nr}"][data-slot-c="${nc}"] button`,
          );
          if (nextBtn) {
            if (
              e.altKey &&
              at(r, c) &&
              !(isFolder && ((nr === 0 && nc === 0) || (r === 0 && c === 0)))
            ) {
              prevRects.current = measureCaps(els.current);
              announceMove({ r, c }, { r: nr, c: nc });
              onSwap({ r, c }, { r: nr, c: nc });
              const tray = e.currentTarget;
              queueMicrotask(() =>
                tray
                  .querySelector<HTMLButtonElement>(
                    `[data-slot-r="${nr}"][data-slot-c="${nc}"] button`,
                  )
                  ?.focus({ preventScroll: true }),
              );
            }
            nextBtn.focus({ preventScroll: true });
          }
        }}
        role="group"
        aria-label={`${surface.name} deck, ${cols} by ${rows}`}
      >
        {slots}
      </div>
      <div className="stage-foot">
        {hidden > 0 && (
          <span className="hidden-note" role="status">
            {hidden} key{hidden > 1 ? "s" : ""} outside grid ·
          </span>
        )}
        <span className="stage-hint">
          Drag to reorder · <kbd>Alt</kbd>+<kbd>Arrow</kbd> to move selected key
        </span>
      </div>
      <span className="sr-only" role="status" aria-live="polite">
        {dragAnnouncement}
      </span>
    </div>
  );
}

/* ---------- Shortcut Recorder + Manual Input ---------- */
function ShortcutField({
  value,
  onChange,
  onError,
}: {
  value: string;
  onChange: (next: string) => void;
  onError: (msg: string) => void;
}) {
  const [rec, setRec] = useState(false);
  const [usingNativeHook, setUsingNativeHook] = useState(false);
  const [modsHint, setModsHint] = useState("");
  const unlistenRef = useRef<Array<() => void>>([]);

  const cleanupListeners = useCallback(() => {
    for (const fn of unlistenRef.current) {
      fn();
    }
    unlistenRef.current = [];
  }, []);

  const stopRecording = useCallback(() => {
    cleanupListeners();
    setRec(false);
    setUsingNativeHook(false);
    setModsHint("");
    void invoke("stop_shortcut_recording").catch(() => {});
  }, [cleanupListeners]);

  useEffect(() => {
    return () => {
      cleanupListeners();
      void invoke("stop_shortcut_recording").catch(() => {});
    };
  }, [cleanupListeners]);

  useEffect(() => {
    if (!rec || usingNativeHook) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();

      if (e.key === "Escape" && !e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
        stopRecording();
        return;
      }
      if (["Control", "Shift", "Alt", "Meta", "OS"].includes(e.key)) {
        const m: string[] = [];
        if (e.ctrlKey) m.push("Ctrl");
        if (e.shiftKey) m.push("Shift");
        if (e.altKey) m.push("Alt");
        if (e.metaKey) m.push("Win");
        setModsHint(m.length ? `${m.join("+")}+…` : "");
        return;
      }

      const mods: string[] = [];
      if (e.ctrlKey) mods.push("Ctrl");
      if (e.shiftKey) mods.push("Shift");
      if (e.altKey) mods.push("Alt");
      if (e.metaKey) mods.push("Win");

      let primary: string | null = null;
      if (/^Key[A-Z]$/.test(e.code)) primary = e.code.slice(3);
      else if (/^Digit[0-9]$/.test(e.code)) primary = e.code.slice(5);
      else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(e.code)) primary = e.code;
      else if (SPECIAL_CODE_MAP[e.code]) primary = SPECIAL_CODE_MAP[e.code];
      else if (/^[a-zA-Z0-9]$/.test(e.key)) primary = e.key.toUpperCase();

      if (!primary) {
        onError(`Unsupported key "${e.key}"`);
        return;
      }
      if (mods.length === 0 && !STANDALONE_KEYS.has(primary)) {
        onError("Add Ctrl/Shift/Alt/Win for letters, or use F1–F24");
        return;
      }

      onChange(mods.length ? `${mods.join("+")}+${primary}` : primary);
      stopRecording();
    };

    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onChange, onError, rec, stopRecording, usingNativeHook]);

  const toggleRecord = async () => {
    if (rec) {
      stopRecording();
      return;
    }
    cleanupListeners();
    setModsHint("");
    setRec(true);
    try {
      const u1 = await listen<string>("shortcut-recording-mods", (ev) => {
        setModsHint(ev.payload ? `${ev.payload}+…` : "");
      });
      const u2 = await listen<string>("shortcut-recorded", (ev) => {
        cleanupListeners();
        setRec(false);
        setUsingNativeHook(false);
        setModsHint("");
        if (ev.payload) onChange(ev.payload);
      });
      const u3 = await listen("shortcut-recording-cancelled", () => {
        cleanupListeners();
        setRec(false);
        setUsingNativeHook(false);
        setModsHint("");
      });
      unlistenRef.current = [u1, u2, u3];
      await invoke("start_shortcut_recording");
      setUsingNativeHook(true);
    } catch {
      cleanupListeners();
      setUsingNativeHook(false);
    }
  };

  const parts = fmtShortcutTokens(value);

  return (
    <div className="field">
      <span className="flabel">Shortcut</span>
      <button
        type="button"
        className={`record${rec ? " on" : ""}`}
        onClick={() => void toggleRecord()}
        aria-live="polite"
      >
        {rec ? (
          modsHint || "Press keys… (Esc to cancel)"
        ) : parts.length ? (
          parts.map((p, i) => <kbd key={i}>{p}</kbd>)
        ) : (
          <>
            <DeckIcon name="keyboard" size={14} /> Record Shortcut
          </>
        )}
      </button>
      <input
        className="input mono"
        aria-label="Shortcut text"
        placeholder="Ctrl+Shift+M or F5"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

/* ---------- Main Studio Component ---------- */
export function DeckEditor({
  config,
  deviceCount,
  onPendingChange,
  onConfigUpdated,
  onExportProfile,
  onImportProfile,
  onToast,
}: DeckEditorProps) {
  const [modal, setModal] = useState<
    null | "grid" | "action" | "hold" | "icon" | "color" | "remove" | "discard"
  >(null);
  const closeModal = () => setModal(null);
  const [focusMode, setFocusMode] = useState(false);
  const [zoom, setZoom] = useState(100);
  const [editOpen, setEditOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [autoExpanded, setAutoExpanded] = useState(false);

  useEffect(() => {
    const resetPanels = () => {
      setNavOpen(false);
      setEditOpen(false);
    };
    const mqEdit = window.matchMedia("(max-width: 780px)");
    const mqNav = window.matchMedia("(max-width: 1040px)");
    mqEdit.addEventListener("change", resetPanels);
    mqNav.addEventListener("change", resetPanels);
    return () => {
      mqEdit.removeEventListener("change", resetPanels);
      mqNav.removeEventListener("change", resetPanels);
    };
  }, []);

  const [workingConfig, setWorkingConfig] = useState<DeckConfig>(() =>
    structuredClone(config),
  );
  const [pid, setPidRaw] = useState<string>(config.active_profile_id);
  const [pgByProfile, setPgByProfile] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      config.profiles.map((p) => [p.id, p.pages[0]?.id ?? ""]),
    ),
  );
  const [folderPath, setFolderPath] = useState<string[]>([]);
  const [selected, setSelected] = useState<SlotPos | null>({ r: 0, c: 0 });
  const [drafts, setDrafts] = useState<Record<string, ButtonDraft>>({});
  const [newKeyIds, setNewKeyIds] = useState<Set<string>>(() => new Set());
  const [swatches, setSwatches] = useState<string[]>(loadSavedSwatches);
  const [busyAction, setBusyAction] = useState<
    "site" | "app" | "save" | "io" | null
  >(null);
  const [autoSwitchInput, setAutoSwitchInput] = useState<string>("");
  const [testStatus, setTestStatus] = useState<{
    ok: boolean;
    msg: string;
  } | null>(null);
  const [buttonStates, setButtonStates] = useState<
    Record<string, ButtonStateEntry>
  >({});
  const [telemetry, setTelemetry] = useState<SystemTelemetryPayload | null>(null);
  const [discordPresetOpen, setDiscordPresetOpen] = useState<boolean>(false);
  const [discordChannelUrl, setDiscordChannelUrl] = useState<string>(
    "https://discord.com/channels/",
  );
  const [discordLeaveHotkey, setDiscordLeaveHotkey] =
    useState<string>("Ctrl+Shift+H");

  const fileRef = useRef<HTMLInputElement | null>(null);
  const testTimerRef = useRef<number | null>(null);
  const lastRevisionRef = useRef<number>(config.revision);
  const configRef = useRef<DeckConfig>(config);
  configRef.current = config;
  const swapQueueRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    const applyPayload = (payload: ButtonStatePayload) => {
      if (!Array.isArray(payload?.states)) return;
      const next: Record<string, ButtonStateEntry> = {};
      for (const entry of payload.states) {
        if (entry?.button_id) {
          next[entry.button_id] = entry;
        }
      }
      setButtonStates(next);
    };

    void invoke<ButtonStatePayload>("get_button_states")
      .then(applyPayload)
      .catch(() => {});

    const unlisten = listen<ButtonStatePayload>(
      "button-states-changed",
      (ev) => applyPayload(ev.payload),
    );
    void invoke<SystemTelemetryPayload | null>("get_system_telemetry")
      .then((snap) => {
        if (snap) setTelemetry(snap);
      })
      .catch(() => {});
    const unlistenTel = listen<SystemTelemetryPayload>(
      "system-telemetry-changed",
      (ev) => setTelemetry(ev.payload),
    );
    return () => {
      void unlisten.then((fn) => fn());
      void unlistenTel.then((fn) => fn());
    };
  }, []);

  // Sync incoming external revisions when no local edits are pending, or after Save & Sync.
  useEffect(() => {
    if (config.revision !== lastRevisionRef.current) {
      lastRevisionRef.current = config.revision;
      setWorkingConfig(structuredClone(config));
      setDrafts({});
      setNewKeyIds(new Set());
      setPgByProfile((prev) => {
        const next: Record<string, string> = {};
        for (const p of config.profiles) {
          const cur = prev[p.id];
          next[p.id] = p.pages.some((pg) => pg.id === cur)
            ? cur
            : (p.pages[0]?.id ?? "");
        }
        return next;
      });
    }
  }, [config]);

  useEffect(() => {
    return () => {
      if (testTimerRef.current !== null) {
        window.clearTimeout(testTimerRef.current);
      }
    };
  }, []);

  const savedActionsById = useMemo(() => {
    const map = new Map<string, ActionConfig>();
    for (const a of config.actions) map.set(a.id, a);
    return map;
  }, [config.actions]);

  const workingActionsById = useMemo(() => {
    const map = new Map<string, ActionConfig>();
    for (const a of workingConfig.actions) map.set(a.id, a);
    for (const d of Object.values(drafts)) {
      map.set(d.action.id, d.action);
      if (d.secondaryAction) {
        map.set(d.secondaryAction.id, d.secondaryAction);
      }
    }
    return map;
  }, [drafts, workingConfig.actions]);

  const profile = useMemo(
    () =>
      workingConfig.profiles.find((p) => p.id === pid) ??
      workingConfig.profiles.find(
        (p) => p.id === workingConfig.active_profile_id,
      ) ??
      workingConfig.profiles[0],
    [pid, workingConfig],
  );

  const pg = useMemo(() => {
    if (!profile) return undefined;
    return (
      profile.pages.find((g) => g.id === pgByProfile[profile.id]) ??
      profile.pages[0]
    );
  }, [pgByProfile, profile]);

  useEffect(() => {
    setAutoSwitchInput(profile?.auto_switch_exe ?? "");
  }, [profile?.auto_switch_exe, profile?.id]);

  const folderChain = useMemo(() => {
    const crumbs: { action: ActionConfig; label: string }[] = [];
    if (!pg) return crumbs;
    let parentButtons = pg.buttons;
    for (const folderActionId of folderPath) {
      const action = workingActionsById.get(folderActionId);
      if (!action || action.type !== "folder") break;
      const parentBtn = parentButtons.find((b) => b.action_id === folderActionId);
      const label =
        (parentBtn ? drafts[parentBtn.id]?.label ?? parentBtn.label : undefined) ??
        action.name ??
        "Folder";
      crumbs.push({ action, label });
      parentButtons = action.parameters.buttons ?? [];
    }
    return crumbs;
  }, [drafts, folderPath, pg, workingActionsById]);

  const activeFolder =
    folderChain.length > 0 ? folderChain[folderChain.length - 1] : null;

  const activeSurface = useMemo(() => {
    if (activeFolder) {
      return {
        kind: "folder" as const,
        id: activeFolder.action.id,
        name: activeFolder.label,
        grid: activeFolder.action.parameters.grid ?? { columns: 3, rows: 3 },
        buttons: activeFolder.action.parameters.buttons ?? [],
      };
    }
    if (!pg) return null;
    return {
      kind: "page" as const,
      id: pg.id,
      name: pg.name,
      grid: pg.grid,
      buttons: pg.buttons,
    };
  }, [activeFolder, pg]);

  const workspaceRef = useDeckTransition({
    profile: profile?.id ?? "",
    page: pg?.id ?? "",
    index: profile?.pages.findIndex((p) => p.id === pg?.id) ?? 0,
    depth: folderChain.length,
    surface: activeSurface?.id ?? "",
  });
  const { capture: captureTray, place: placeTray } = useTrayPlace(workspaceRef);

  const savedButtonsById = useMemo(() => {
    const map = new Map<string, ButtonItem>();
    for (const b of collectReachableButtons(config.profiles, savedActionsById)) {
      map.set(b.id, b);
    }
    return map;
  }, [config.profiles, savedActionsById]);

  const savedPrimaryActionIds = useMemo(() => {
    const set = new Set<string>();
    for (const b of savedButtonsById.values()) {
      if (b.action_id) set.add(b.action_id);
    }
    return set;
  }, [savedButtonsById]);

  const savedDraftOf = useCallback(
    (b: ButtonItem): ButtonDraft => {
      const sec =
        b.secondary_action_id && savedActionsById.get(b.secondary_action_id)
          ? savedActionsById.get(b.secondary_action_id)!
          : undefined;
      const isSharedOrFolder =
        Boolean(sec) &&
        (sec!.type === "folder" || savedPrimaryActionIds.has(sec!.id));
      return {
        label: b.label,
        icon: b.icon ?? "zap",
        color: b.color ? b.color.toUpperCase() : null,
        action: buildActionForButton(
          b,
          b.action_id ? savedActionsById.get(b.action_id) : undefined,
        ),
        secondaryAction: sec && !isSharedOrFolder ? structuredClone(sec) : null,
        secondaryActionId: sec && isSharedOrFolder ? sec.id : null,
      };
    },
    [savedActionsById, savedPrimaryActionIds],
  );

  const allWorkingButtons = useMemo(
    () => collectReachableButtons(workingConfig.profiles, workingActionsById),
    [workingActionsById, workingConfig.profiles],
  );

  const workingPrimaryActionIds = useMemo(() => {
    const set = new Set<string>();
    for (const b of allWorkingButtons) {
      if (b.action_id) set.add(b.action_id);
    }
    return set;
  }, [allWorkingButtons]);

  const effective = useCallback(
    (b: ButtonItem): ButtonDraft & { id: string } => {
      const d = drafts[b.id];
      if (d) return { id: b.id, ...d };
      const sec =
        b.secondary_action_id && workingActionsById.get(b.secondary_action_id)
          ? workingActionsById.get(b.secondary_action_id)!
          : undefined;
      const isSharedOrFolder =
        Boolean(sec) &&
        (sec!.type === "folder" || workingPrimaryActionIds.has(sec!.id));
      return {
        id: b.id,
        label: b.label,
        icon: b.icon ?? "zap",
        color: b.color ? b.color.toUpperCase() : null,
        action: buildActionForButton(
          b,
          b.action_id ? workingActionsById.get(b.action_id) : undefined,
        ),
        secondaryAction: sec && !isSharedOrFolder ? structuredClone(sec) : null,
        secondaryActionId: sec && isSharedOrFolder ? sec.id : null,
      };
    },
    [drafts, workingActionsById, workingPrimaryActionIds],
  );

  const isKeyDirty = useCallback(
    (b: ButtonItem): boolean => {
      if (newKeyIds.has(b.id)) return true;
      const d = drafts[b.id];
      if (!d) return false;
      const savedBtn = savedButtonsById.get(b.id);
      if (!savedBtn) return true;
      return serializeDraftSnapshot(d) !== serializeDraftSnapshot(savedDraftOf(savedBtn));
    },
    [drafts, newKeyIds, savedButtonsById, savedDraftOf],
  );

  const keyDirtyCount = useMemo(
    () => allWorkingButtons.filter(isKeyDirty).length,
    [allWorkingButtons, isKeyDirty],
  );

  const savedSurfaceSigs = useMemo(() => {
    const emptySet = new Set<string>();
    const map = new Map<string, string>();
    for (const p of config.profiles) {
      for (const g of p.pages) {
        map.set(`page:${g.id}`, surfaceSig(g.grid, g.buttons, emptySet));
      }
    }
    for (const a of config.actions) {
      if (a.type === "folder") {
        map.set(
          `folder:${a.id}`,
          surfaceSig(
            a.parameters.grid ?? { columns: 3, rows: 3 },
            a.parameters.buttons ?? [],
            emptySet,
          ),
        );
      }
    }
    return map;
  }, [config.actions, config.profiles]);

  const layoutDirtyCount = useMemo(() => {
    let count = 0;
    for (const p of workingConfig.profiles) {
      for (const g of p.pages) {
        if (
          savedSurfaceSigs.get(`page:${g.id}`) !==
          surfaceSig(g.grid, g.buttons, newKeyIds)
        ) {
          count += 1;
        }
      }
    }
    const seenFolders = new Set<string>();
    for (const b of allWorkingButtons) {
      if (!b.action_id) continue;
      const a = workingActionsById.get(b.action_id);
      if (a?.type === "folder" && !seenFolders.has(a.id)) {
        seenFolders.add(a.id);
        const curSig = surfaceSig(
          a.parameters.grid ?? { columns: 3, rows: 3 },
          a.parameters.buttons ?? [],
          newKeyIds,
        );
        const prevSig = savedSurfaceSigs.get(`folder:${a.id}`);
        if (prevSig !== undefined && prevSig !== curSig) {
          count += 1;
        }
      }
    }
    return count;
  }, [
    allWorkingButtons,
    newKeyIds,
    savedSurfaceSigs,
    workingActionsById,
    workingConfig.profiles,
  ]);

  const dirtyCount = keyDirtyCount + layoutDirtyCount;

  useEffect(() => {
    onPendingChange?.(dirtyCount > 0);
  }, [dirtyCount, onPendingChange]);

  const selKey: StudioKey | null = useMemo(() => {
    if (!activeSurface || !selected) return null;
    if (activeSurface.kind === "folder" && selected.r === 0 && selected.c === 0) {
      return null;
    }
    const found = activeSurface.buttons.find(
      (b) =>
        b.row === selected.r &&
        b.col === selected.c &&
        b.row < activeSurface.grid.rows &&
        b.col < activeSurface.grid.columns,
    );
    if (!found) return null;
    return { ...found, isNew: newKeyIds.has(found.id) };
  }, [activeSurface, newKeyIds, selected]);

  const eff = selKey ? effective(selKey) : null;
  const inspectorAutoColor = useAutoTileColor(eff?.icon, eff?.action, eff?.color);

  useEffect(() => {
    setTestStatus(null);
    setModal((prev) => (prev === "grid" ? prev : null));
  }, [selKey?.id]);

  const updateActiveSurface = (
    fn: (surface: { grid: GridConfig; buttons: ButtonItem[] }) => {
      grid: GridConfig;
      buttons: ButtonItem[];
    },
  ) => {
    if (!profile || !pg) return;
    if (activeFolder) {
      const fid = activeFolder.action.id;
      const currentGrid = activeFolder.action.parameters.grid ?? {
        columns: 3,
        rows: 3,
      };
      const currentButtons = activeFolder.action.parameters.buttons ?? [];
      const nextSurface = fn({ grid: currentGrid, buttons: currentButtons });
      setWorkingConfig((prev) => ({
        ...prev,
        actions: prev.actions.map((a) =>
          a.id !== fid
            ? a
            : {
                ...a,
                parameters: {
                  ...a.parameters,
                  grid: nextSurface.grid,
                  buttons: nextSurface.buttons,
                },
              },
        ),
      }));
      setDrafts((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [btnId, draft] of Object.entries(prev)) {
          if (draft.action.id === fid) {
            changed = true;
            next[btnId] = {
              ...draft,
              action: {
                ...draft.action,
                parameters: {
                  ...draft.action.parameters,
                  grid: nextSurface.grid,
                  buttons: nextSurface.buttons,
                },
              },
            };
          }
        }
        return changed ? next : prev;
      });
      return;
    }

    setWorkingConfig((prev) => ({
      ...prev,
      profiles: prev.profiles.map((p) =>
        p.id !== profile.id
          ? p
          : {
              ...p,
              pages: p.pages.map((g) => {
                if (g.id !== pg.id) return g;
                const nextSurface = fn({ grid: g.grid, buttons: g.buttons });
                return {
                  ...g,
                  grid: nextSurface.grid,
                  buttons: nextSurface.buttons,
                };
              }),
            },
      ),
    }));
  };

  const commitMetaConfig = async (
    nextConfig: DeckConfig,
    notice: string,
    afterCommit?: (updated: DeckConfig) => void,
  ) => {
    setBusyAction("save");
    try {
      const updated = await invoke<DeckConfig>("save_config", {
        config: nextConfig,
        expectedRevision: config.revision,
      });
      lastRevisionRef.current = updated.revision;
      setWorkingConfig(structuredClone(updated));
      onConfigUpdated(updated, notice);
      afterCommit?.(updated);
    } catch (err) {
      onToast(String(err), false);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSelectProfile = async (nextPid: string) => {
    setPidRaw(nextPid);
    setFolderPath([]);
    setSelected(null);
    if (config.active_profile_id !== nextPid) {
      const target = config.profiles.find((p) => p.id === nextPid);
      if (target) {
        await commitMetaConfig(
          { ...config, active_profile_id: nextPid },
          `Switched to "${target.name}" · synced`,
        );
      }
    }
  };

  const handleAddProfile = async () => {
    const newId = makeUniqueId("pf");
    const newPgId = makeUniqueId("pg");
    const nextProfile: Profile = {
      id: newId,
      name: `Profile ${config.profiles.length + 1}`,
      pages: [
        {
          id: newPgId,
          name: "Main",
          grid: { columns: 3, rows: 3 },
          buttons: [],
        },
      ],
    };
    await commitMetaConfig(
      {
        ...config,
        active_profile_id: newId,
        profiles: [...config.profiles, nextProfile],
      },
      `Added "${nextProfile.name}" · synced to devices`,
      () => {
        setPgByProfile((m) => ({ ...m, [newId]: newPgId }));
        setPidRaw(newId);
        setFolderPath([]);
        setSelected(null);
      },
    );
  };

  const handleRenameProfile = async (targetId: string, name: string) => {
    await commitMetaConfig(
      {
        ...config,
        profiles: config.profiles.map((p) =>
          p.id === targetId ? { ...p, name } : p,
        ),
      },
      `Renamed profile to "${name}"`,
    );
  };

  const handleDeleteProfile = async (targetId: string) => {
    if (config.profiles.length < 2) return;
    const gone = config.profiles.find((p) => p.id === targetId);
    const remaining = config.profiles.filter((p) => p.id !== targetId);
    const nextActive =
      config.active_profile_id === targetId
        ? remaining[0].id
        : config.active_profile_id;

    // Clean orphan actions (including nested folder actions & secondary hold actions)
    const referenced = new Set(
      collectReachableButtons(remaining, savedActionsById)
        .flatMap((b) => [b.action_id, b.secondary_action_id])
        .filter((x): x is string => Boolean(x)),
    );
    await commitMetaConfig(
      {
        ...config,
        active_profile_id: nextActive,
        profiles: remaining,
        actions: config.actions.filter((a) => referenced.has(a.id)),
      },
      `Deleted profile "${gone?.name ?? ""}" · synced to devices`,
      () => {
        if (pid === targetId) {
          setPidRaw(remaining[0].id);
          setFolderPath([]);
          setSelected(null);
        }
      },
    );
  };

  const handleAddPage = async () => {
    if (!profile) return;
    const newPgId = makeUniqueId("pg");
    const newPage: Page = {
      id: newPgId,
      name: `Page ${profile.pages.length + 1}`,
      grid: { columns: 3, rows: 3 },
      buttons: [],
    };
    await commitMetaConfig(
      {
        ...config,
        profiles: config.profiles.map((p) =>
          p.id !== profile.id ? p : { ...p, pages: [...p.pages, newPage] },
        ),
      },
      `Added ${newPage.name} · synced to devices`,
      () => {
        setPgByProfile((m) => ({ ...m, [profile.id]: newPgId }));
        setFolderPath([]);
        setSelected(null);
      },
    );
  };

  const handleRenamePage = async (pageId: string, name: string) => {
    if (!profile) return;
    await commitMetaConfig(
      {
        ...config,
        profiles: config.profiles.map((p) =>
          p.id !== profile.id
            ? p
            : {
                ...p,
                pages: p.pages.map((g) =>
                  g.id === pageId ? { ...g, name } : g,
                ),
              },
        ),
      },
      `Renamed page to "${name}"`,
    );
  };

  const handleDeletePage = async (pageId: string) => {
    if (!profile || profile.pages.length < 2) return;
    const gone = profile.pages.find((g) => g.id === pageId);
    const rest = profile.pages.filter((g) => g.id !== pageId);
    const nextProfiles = config.profiles.map((p) =>
      p.id !== profile.id ? p : { ...p, pages: rest },
    );
    const referenced = new Set(
      collectReachableButtons(nextProfiles, savedActionsById)
        .flatMap((b) => [b.action_id, b.secondary_action_id])
        .filter((x): x is string => Boolean(x)),
    );
    await commitMetaConfig(
      {
        ...config,
        profiles: nextProfiles,
        actions: config.actions.filter((a) => referenced.has(a.id)),
      },
      `Deleted page "${gone?.name ?? ""}" · synced to devices`,
      () => {
        if (pg?.id === pageId) {
          setPgByProfile((m) => ({ ...m, [profile.id]: rest[0].id }));
          setFolderPath([]);
          setSelected(null);
        }
      },
    );
  };

  const setGrid = (cols: number, rows: number) => {
    const nextCols = clamp(cols, 1, MAX_GRID_COLUMNS);
    const nextRows = clamp(rows, 1, MAX_GRID_ROWS);
    updateActiveSurface((s) => ({
      ...s,
      grid: { columns: nextCols, rows: nextRows },
    }));
    if (selected && (selected.r >= nextRows || selected.c >= nextCols)) {
      setSelected(null);
    }
  };

  const patchSelected = (partial: Partial<ButtonDraft>) => {
    if (!selKey || !eff) return;
    setDrafts((prev) => ({
      ...prev,
      [selKey.id]: {
        label: eff.label,
        icon: eff.icon,
        color: eff.color,
        action: eff.action,
        secondaryAction: eff.secondaryAction,
        secondaryActionId: eff.secondaryActionId,
        ...partial,
      },
    }));
  };

  const patchSelectedAction = (partial: Partial<ActionConfig>) => {
    if (!eff) return;
    patchSelected({
      action: {
        ...eff.action,
        ...partial,
        parameters: partial.parameters
          ? partial.parameters
          : eff.action.parameters,
      },
    });
  };

  const onPreset = (preset: StarterPreset) => {
    if (!selected) return;
    if (activeFolder && selected.r === 0 && selected.c === 0) {
      return;
    }
    if (!selKey) {
      const btnId = makeUniqueId("btn");
      const actId = makeUniqueId("act");
      const tpl = preset.make(actId);
      const newBtn: ButtonItem = {
        id: btnId,
        label: tpl.label,
        icon: tpl.icon,
        color: tpl.color,
        row: selected.r,
        col: selected.c,
        action_id: actId,
      };
      setWorkingConfig((prev) => ({
        ...prev,
        actions: [...prev.actions, tpl.action],
      }));
      updateActiveSurface((s) => ({
        ...s,
        buttons: [...s.buttons, newBtn],
      }));
      setNewKeyIds((prev) => new Set(prev).add(btnId));
      setDrafts((prev) => ({
        ...prev,
        [btnId]: {
          label: tpl.label,
          icon: tpl.icon,
          color: tpl.color,
          action: tpl.action,
          secondaryAction: null,
          secondaryActionId: null,
        },
      }));
      return;
    }

    if (!eff) return;
    const tpl = preset.make(eff.action.id);
    const isDefaultLabel = DEFAULT_LABELS.has(
      (eff.label || "").trim().toLowerCase(),
    );
    const mergedParams =
      preset.targetType === "open_url"
        ? { url: eff.action.parameters.url || tpl.action.parameters.url || "https://" }
        : preset.targetType === "folder" && eff.action.type === "folder"
          ? {
              grid: eff.action.parameters.grid ?? { columns: 3, rows: 3 },
              buttons: eff.action.parameters.buttons ?? [],
            }
          : tpl.action.parameters;
    patchSelected({
      icon: tpl.icon,
      action: {
        ...eff.action,
        name: tpl.action.name,
        target: tpl.action.target,
        type: tpl.action.type,
        parameters: mergedParams,
      },
      ...(isDefaultLabel ? { label: tpl.label, color: tpl.color } : {}),
    });
  };

  const onSwap = (a: SlotPos, b: SlotPos) => {
    if (!profile || !pg) return;
    if (activeFolder && ((a.r === 0 && a.c === 0) || (b.r === 0 && b.c === 0))) {
      return;
    }
    const swapButtons = (buttons: ButtonItem[]): ButtonItem[] =>
      buttons.map((k) =>
        k.row === a.r && k.col === a.c
          ? { ...k, row: b.r, col: b.c }
          : k.row === b.r && k.col === b.c
            ? { ...k, row: a.r, col: a.c }
            : k,
      );

    const activeButtons = activeSurface?.buttons ?? [];
    const btnA = activeButtons.find((k) => k.row === a.r && k.col === a.c);
    const btnB = activeButtons.find((k) => k.row === b.r && k.col === b.c);
    if (!btnA && !btnB) return;

    // Optimistically update working surface so the keycaps stay in place immediately.
    updateActiveSurface((s) => ({
      ...s,
      buttons: swapButtons(s.buttons),
    }));
    setSelected(b);

    // Do not persist a swap referencing unsaved newly-created keys; Save & Sync commits those.
    if (
      (btnA && newKeyIds.has(btnA.id)) ||
      (btnB && newKeyIds.has(btnB.id))
    ) {
      return;
    }

    let nextSaved: DeckConfig | null = null;
    if (activeFolder) {
      const fid = activeFolder.action.id;
      const existsInSaved = config.actions.some(
        (act) => act.id === fid && act.type === "folder",
      );
      if (existsInSaved) {
        nextSaved = {
          ...config,
          actions: config.actions.map((act) => {
            if (act.id !== fid || act.type !== "folder") return act;
            const currentBtns = act.parameters.buttons ?? [];
            return {
              ...act,
              parameters: {
                ...act.parameters,
                buttons: swapButtons(currentBtns),
              },
            };
          }),
        };
      }
    } else {
      nextSaved = {
        ...config,
        profiles: config.profiles.map((p) =>
          p.id !== profile.id
            ? p
            : {
                ...p,
                pages: p.pages.map((g) =>
                  g.id !== pg.id
                    ? g
                    : { ...g, buttons: swapButtons(g.buttons) },
                ),
              },
        ),
      };
    }

    if (!nextSaved) return;
    const hasPendingEdits = dirtyCount > 0;
    const activeFolderId = activeFolder?.action.id ?? null;
    const activeProfileId = profile.id;
    const activePageId = pg.id;

    // Serialize rapid back-to-back drag swaps so each write uses the latest committed revision.
    swapQueueRef.current = swapQueueRef.current.then(async () => {
      const base = configRef.current;
      const queuedNext: DeckConfig = activeFolderId
        ? {
            ...base,
            actions: base.actions.map((act) => {
              if (act.id !== activeFolderId || act.type !== "folder") return act;
              return {
                ...act,
                parameters: {
                  ...act.parameters,
                  buttons: swapButtons(act.parameters.buttons ?? []),
                },
              };
            }),
          }
        : {
            ...base,
            profiles: base.profiles.map((p) =>
              p.id !== activeProfileId
                ? p
                : {
                    ...p,
                    pages: p.pages.map((g) =>
                      g.id !== activePageId
                        ? g
                        : { ...g, buttons: swapButtons(g.buttons) },
                    ),
                  },
            ),
          };
      try {
        const updated = await invoke<DeckConfig>("save_config", {
          config: queuedNext,
          expectedRevision: base.revision,
        });
        configRef.current = updated;
        lastRevisionRef.current = updated.revision;
        if (!hasPendingEdits) {
          setWorkingConfig(structuredClone(updated));
        }
        onConfigUpdated(
          updated,
          `Rearranged keys · synced to ${deviceCount} device${deviceCount === 1 ? "" : "s"}`,
        );
      } catch (err) {
        setWorkingConfig(structuredClone(configRef.current));
        onToast(`Reorder failed: ${String(err)}`, false);
      }
    });
  };

  const onRemoveKey = () => {
    if (!selKey || !eff) return;
    updateActiveSurface((s) => ({
      ...s,
      buttons: s.buttons.filter((k) => k.id !== selKey.id),
    }));
    setDrafts((d) => {
      const next = { ...d };
      delete next[selKey.id];
      return next;
    });
    setNewKeyIds((prev) => {
      const next = new Set(prev);
      next.delete(selKey.id);
      return next;
    });
    onToast(`Removed “${eff.label || "key"}”`);
  };

  const onDiscard = useCallback(() => {
    setWorkingConfig(structuredClone(config));
    setDrafts({});
    setNewKeyIds(new Set());
    if (selected && profile && pg && folderChain.length === 0) {
      const savedPg = config.profiles
        .find((p) => p.id === profile.id)
        ?.pages.find((g) => g.id === pg.id);
      if (
        savedPg &&
        (selected.r >= savedPg.grid.rows || selected.c >= savedPg.grid.columns)
      ) {
        setSelected(null);
      }
    }
    onToast(`Discarded ${dirtyCount} change${dirtyCount === 1 ? "" : "s"}`);
  }, [config, dirtyCount, folderChain.length, onToast, pg, profile, selected]);

  const onSave = useCallback(async () => {
    if (!dirtyCount) return;

    // Guard against buttons clipped outside shrunk grids before hitting Rust validate_config.
    for (const p of workingConfig.profiles) {
      for (const g of p.pages) {
        const outside = g.buttons.filter(
          (b) => b.row >= g.grid.rows || b.col >= g.grid.columns,
        ).length;
        if (outside > 0) {
          onToast(
            `${outside} key${outside > 1 ? "s" : ""} outside ${g.name} grid — move or resize before saving`,
            false,
          );
          return;
        }
      }
    }

    const actionMap = new Map<string, ActionConfig>();
    for (const a of workingConfig.actions) {
      actionMap.set(a.id, structuredClone(a));
    }

    const sanitizeActionForSave = (a: ActionConfig): ActionConfig => {
      const next = structuredClone(a);
      if (next.type === "launch_app") {
        next.parameters.app_path = (next.parameters.app_path ?? "").trim();
      } else if (next.parameters.app_path !== undefined) {
        delete next.parameters.app_path;
      }
      if (next.type === "open_url" && typeof next.parameters.url === "string") {
        next.parameters.url = next.parameters.url.trim();
      }
      if (Array.isArray(next.parameters.steps)) {
        next.parameters.steps = next.parameters.steps.map((step) => {
          const params = { ...step.action.parameters };
          if (step.action.type === "launch_app") {
            params.app_path = (params.app_path ?? "").trim();
          } else if (params.app_path !== undefined) {
            delete params.app_path;
          }
          return { ...step, action: { ...step.action, parameters: params } };
        });
      }
      if (Array.isArray(next.parameters.states)) {
        next.parameters.states = next.parameters.states.map((st) => ({
          ...st,
          actions: st.actions.map((sub) => {
            const params = { ...sub.parameters };
            if (sub.type === "launch_app") {
              params.app_path = (params.app_path ?? "").trim();
            } else if (params.app_path !== undefined) {
              delete params.app_path;
            }
            return { ...sub, parameters: params };
          }),
        }));
      }
      return next;
    };

    const applyButtonDraft = (b: ButtonItem): ButtonItem => {
      const d = drafts[b.id];
      if (!d) return b;
      const cleanLabel = d.label.trim() || "Key";
      const nextAction = sanitizeActionForSave({
        ...d.action,
        name: d.action.name.trim() || cleanLabel,
      });
      actionMap.set(nextAction.id, nextAction);
      let nextSecondaryId: string | null = d.secondaryActionId ?? null;
      if (!nextSecondaryId && d.secondaryAction) {
        const nextSec = sanitizeActionForSave({
          ...d.secondaryAction,
          name: d.secondaryAction.name.trim() || `${cleanLabel} (Hold)`,
        });
        actionMap.set(nextSec.id, nextSec);
        nextSecondaryId = nextSec.id;
      }
      const nextColor =
        d.color && /^#[0-9A-Fa-f]{6}$/.test(d.color)
          ? d.color.toUpperCase()
          : null;
      return {
        ...b,
        label: cleanLabel,
        icon: d.icon || "zap",
        color: nextColor,
        action_id: nextAction.id,
        secondary_action_id: nextSecondaryId,
      };
    };

    const nextProfiles: Profile[] = workingConfig.profiles.map((p) => ({
      ...p,
      pages: p.pages.map((g) => ({
        ...g,
        buttons: g.buttons.map(applyButtonDraft),
      })),
    }));

    // Traverse reachable folders via BFS so nested folder child drafts & action references are committed.
    const referencedActionIds = new Set<string>();
    const queue: string[] = nextProfiles
      .flatMap((p) => p.pages)
      .flatMap((g) => g.buttons)
      .flatMap((b) => [b.action_id, b.secondary_action_id])
      .filter((x): x is string => Boolean(x));

    while (queue.length > 0) {
      const actionId = queue.shift()!;
      if (referencedActionIds.has(actionId)) continue;
      referencedActionIds.add(actionId);

      const action = actionMap.get(actionId);
      if (!action || action.type !== "folder") continue;

      const folderGrid = action.parameters.grid ?? { columns: 3, rows: 3 };
      const folderButtons = (action.parameters.buttons ?? []).map(applyButtonDraft);
      const outside = folderButtons.filter(
        (b) => b.row >= folderGrid.rows || b.col >= folderGrid.columns,
      ).length;
      if (outside > 0) {
        onToast(
          `${outside} key${outside > 1 ? "s" : ""} outside folder "${action.name}" grid — move or resize before saving`,
          false,
        );
        return;
      }

      action.parameters = {
        ...action.parameters,
        grid: folderGrid,
        buttons: folderButtons,
      };

      for (const childBtn of folderButtons) {
        for (const aid of [childBtn.action_id, childBtn.secondary_action_id]) {
          if (aid && !referencedActionIds.has(aid)) {
            queue.push(aid);
          }
        }
      }
    }

    const committed: DeckConfig = {
      ...workingConfig,
      profiles: nextProfiles,
      actions: Array.from(actionMap.values()).filter((a) =>
        referencedActionIds.has(a.id),
      ),
    };

    const countToReport = dirtyCount;
    setBusyAction("save");
    try {
      const updated = await invoke<DeckConfig>("save_config", {
        config: committed,
        expectedRevision: config.revision,
      });
      lastRevisionRef.current = updated.revision;
      setWorkingConfig(structuredClone(updated));
      setDrafts({});
      setNewKeyIds(new Set());
      onConfigUpdated(
        updated,
        `Saved ${countToReport} change${countToReport === 1 ? "" : "s"} · synced to ${deviceCount} device${deviceCount === 1 ? "" : "s"}`,
      );
    } catch (err) {
      onToast(String(err), false);
    } finally {
      setBusyAction(null);
    }
  }, [
    config.revision,
    deviceCount,
    dirtyCount,
    drafts,
    onConfigUpdated,
    onToast,
    workingConfig,
  ]);

  // Global keyboard shortcuts: Ctrl+S / Cmd+S to save, Esc to deselect / blur.
  const latestRef = useRef({ onSave });
  latestRef.current = { onSave };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        document.querySelector(
          "dialog[open], .motion-layer:not([inert]) :is(.popover,.whatsnew-modal)",
        )
      ) {
        return;
      }
      if (
        e.key === "Escape" &&
        document.querySelector(
          ".workspace.nav-open, .workspace.edit-open, .workspace.focus-mode",
        )
      ) {
        if (document.querySelector(".workspace.focus-mode")) {
          captureTray();
        }
        setEditOpen(false);
        setNavOpen(false);
        setFocusMode(false);
        return;
      }
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        e.key.toLowerCase() === "s"
      ) {
        e.preventDefault();
        void latestRef.current.onSave();
        return;
      }
      if (e.key === "Escape") {
        const target = e.target as HTMLElement | null;
        if (target && /^(INPUT|TEXTAREA)$/.test(target.tagName)) {
          target.blur();
          return;
        }
        setSelected(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [captureTray]);

  const fetchSiteLogo = async (urlRaw: string, silentIfMissing = false) => {
    const trimmed = urlRaw.trim();
    if (!/^https?:\/\/\S+/i.test(trimmed)) {
      if (!silentIfMissing) onToast("Enter a valid URL first", false);
      return;
    }
    setBusyAction("site");
    try {
      const dataUrl = await invoke<string>("fetch_site_favicon", {
        url: trimmed,
      });
      void extractDominantAccentFromDataUrl(dataUrl);
      patchSelected({
        icon: dataUrl,
        ...(isAutoOrNeutralColor(eff?.color) ? { color: null } : {}),
      });
      const host = new URL(trimmed).hostname.replace(/^www\./, "");
      onToast(`Fetched logo for ${host}`);
    } catch (err) {
      if (!silentIfMissing) {
        onToast(String(err), false);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const extractExeIcon = async (pathRaw: string, silent = false) => {
    const trimmed = pathRaw.trim();
    if (!trimmed) {
      if (!silent) onToast("Choose an .exe first", false);
      return;
    }
    setBusyAction("app");
    try {
      const dataUrl = await invoke<string>("extract_app_icon", {
        appPath: trimmed,
      });
      void extractDominantAccentFromDataUrl(dataUrl);
      patchSelected({
        icon: dataUrl,
        ...(isAutoOrNeutralColor(eff?.color) ? { color: null } : {}),
      });
      const base = trimmed.split(/[/\\]/).pop() || "app.exe";
      onToast(`Extracted icon from ${base}`);
    } catch (err) {
      if (!silent) onToast(String(err), false);
    } finally {
      setBusyAction(null);
    }
  };

  const handleBrowseExe = async () => {
    try {
      const picked = await invoke<string | null>("pick_executable");
      if (!picked || !eff) return;
      const baseName =
        picked.split(/[/\\]/).pop()?.replace(/\.exe$/i, "") ?? "";
      const isDefaultLabel = DEFAULT_LABELS.has(
        (eff.label || "").trim().toLowerCase(),
      );
      let nextIcon = eff.icon;
      setBusyAction("app");
      try {
        nextIcon = await invoke<string>("extract_app_icon", {
          appPath: picked,
        });
        void extractDominantAccentFromDataUrl(nextIcon);
      } catch {
        // Keep current icon if extraction fails.
      } finally {
        setBusyAction(null);
      }
      patchSelected({
        icon: nextIcon,
        ...(isAutoOrNeutralColor(eff.color) ? { color: null } : {}),
        ...(isDefaultLabel && baseName ? { label: baseName } : {}),
        action: {
          ...eff.action,
          type: "launch_app",
          name: baseName ? `Launch ${baseName}` : eff.action.name,
          parameters: { app_path: picked },
        },
      });
    } catch (err) {
      onToast(String(err), false);
    }
  };

  const handleUploadCustomIcon = async (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    try {
      const dataUrl = await resizeCustomIconToPngDataUrl(f);
      void extractDominantAccentFromDataUrl(dataUrl);
      patchSelected({
        icon: dataUrl,
        ...(isAutoOrNeutralColor(eff?.color) ? { color: null } : {}),
      });
      onToast(`Uploaded icon ${f.name}`);
    } catch (err) {
      onToast(String(err), false);
    }
  };

  const handleTestAction = async () => {
    if (!eff) return;
    setTestStatus(null);
    try {
      const msg = await invoke<string>("test_action", {
        action: eff.action,
        buttonId: selKey?.id ?? null,
      });
      setTestStatus({ ok: true, msg: msg || "Succeeded" });
    } catch (err) {
      setTestStatus({ ok: false, msg: `Failed · ${String(err)}` });
    }
    if (testTimerRef.current !== null) {
      window.clearTimeout(testTimerRef.current);
    }
    testTimerRef.current = window.setTimeout(() => setTestStatus(null), 2600);
  };

  const handlePreviewSound = async (params: {
    audio_path: string;
    volume: number;
    playback_mode: AudioPlaybackMode;
  }) => {
    if (!params.audio_path.trim()) {
      onToast("Choose an audio file first", false);
      return;
    }
    try {
      const msg = await invoke<string>("test_action", {
        action: {
          id: makeUniqueId("preview"),
          name: "Soundboard Preview",
          target: "windows_host",
          enabled: true,
          type: "soundboard",
          parameters: params,
        },
        buttonId: selKey?.id ?? null,
      });
      onToast(msg || "Playing preview...");
    } catch (err) {
      onToast(`Preview failed: ${String(err)}`, false);
    }
  };

  const ancestorFolderIds = new Set(folderChain.map((c) => c.action.id));
  const holdableExistingActions = Array.from(workingActionsById.values())
    .filter(
      (a) =>
        a.id !== eff?.action.id &&
        !ancestorFolderIds.has(a.id) &&
        (a.type === "folder" || workingPrimaryActionIds.has(a.id)),
    )
    .sort((a, b) => a.name.localeCompare(b.name));

  const handleSaveSwatch = (hex: string) => {
    const upper = hex.toUpperCase();
    if (swatches.some((c) => c.toUpperCase() === upper)) {
      onToast("Swatch already saved", false);
      return;
    }
    const next = [...swatches, upper].slice(-12);
    setSwatches(next);
    persistSavedSwatches(next);
    onToast(`Saved swatch ${upper}`);
  };

  if (!profile || !pg || !activeSurface) return null;

  const handleSaveAutoSwitchExe = async (rawValue: string) => {
    if (!profile) return;
    if (dirtyCount > 0) {
      onToast("Save or discard pending edits before updating auto-switch", false);
      return;
    }
    const trimmed = rawValue.trim();
    const nextValue = trimmed ? trimmed : null;
    if (nextValue === (profile.auto_switch_exe ?? null)) return;
    await commitMetaConfig(
      {
        ...config,
        profiles: config.profiles.map((p) =>
          p.id === profile.id ? { ...p, auto_switch_exe: nextValue } : p,
        ),
      },
      nextValue
        ? `Auto-switch "${profile.name}" on ${nextValue}`
        : `Cleared auto-switch for "${profile.name}"`,
    );
  };

  const handleBrowseAutoSwitchExe = async () => {
    try {
      const picked = await invoke<string | null>("pick_executable");
      if (!picked) return;
      const baseName = picked.split(/[/\\]/).pop() ?? "";
      if (!baseName) return;
      setAutoSwitchInput(baseName);
      await handleSaveAutoSwitchExe(baseName);
    } catch (err) {
      onToast(String(err), false);
    }
  };

  const isMac =
    typeof navigator !== "undefined" &&
    /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const saveHint = isMac ? "⌘S" : "Ctrl+S";

  const activeTabId: InspectorActionTab =
    eff?.action.type === "host_ping"
      ? "system_control"
      : eff?.action.type === "type_text"
        ? "text_snippet"
        : eff?.action.type === "obs_toggle_stream" ||
            eff?.action.type === "obs_toggle_record" ||
            eff?.action.type === "obs_set_scene" ||
            eff?.action.type === "obs_toggle_mute"
          ? "obs"
          : (eff?.action.type ?? "open_url");
  const activeTabMeta =
    ACTION_TABS.find((t) => t.id === activeTabId) ?? ACTION_TABS[0];

  const activePreset = eff
    ? STARTER_PRESETS.find((p) =>
        p.id === "obs"
          ? eff.action.type.startsWith("obs_")
          : p.id === "snippet"
            ? eff.action.type === "text_snippet" || eff.action.type === "type_text"
            : p.targetType === eff.action.type,
      )?.id
    : undefined;

  const isCustomIcon = eff ? eff.icon.startsWith("data:image/") : false;

  const switchActionType = (nextType: InspectorActionTab) => {
    if (!eff) return;
    const prevParams = eff.action.parameters;
    if (nextType === "obs") {
      const keepObsType = eff.action.type.startsWith("obs_")
        ? eff.action.type
        : "obs_toggle_stream";
      patchSelectedAction({
        type: keepObsType,
        target: "windows_host",
        parameters:
          keepObsType === "obs_set_scene"
            ? { scene_name: prevParams.scene_name || "" }
            : keepObsType === "obs_toggle_mute"
              ? { input_name: prevParams.input_name || "Mic/Aux" }
              : {},
      });
      return;
    }
    if (nextType === "toggle") {
      const existingStates = prevParams.states;
      patchSelectedAction({
        type: "toggle",
        target: "windows_host",
        parameters: {
          states:
            existingStates && existingStates.length >= MIN_TOGGLE_STATES
              ? existingStates
              : [
                  {
                    label: eff.label || "State 1",
                    icon: eff.icon || "zap",
                    color: eff.color || "#30D158",
                    actions: [{ type: "host_ping", parameters: {} }],
                  },
                  {
                    label: "State 2",
                    icon: "moon",
                    color: "#FF453A",
                    actions: [{ type: "host_ping", parameters: {} }],
                  },
                ],
        },
      });
      return;
    }
    if (nextType === "sequence") {
      const existingSteps = prevParams.steps;
      patchSelectedAction({
        type: "sequence",
        target: "windows_host",
        parameters: {
          steps:
            existingSteps && existingSteps.length > 0
              ? existingSteps
              : [{ action: { type: "host_ping", parameters: {} }, delay_ms: 0 }],
        },
      });
      return;
    }
    if (nextType === "system_monitor") {
      patchSelectedAction({
        type: "system_monitor",
        target: "client_local",
        parameters: { monitor_metric: prevParams.monitor_metric ?? "cpu" },
      });
      return;
    }
    if (nextType === "reactive_mic") {
      patchSelectedAction({
        type: "reactive_mic",
        target: "windows_host",
        parameters: {},
      });
      return;
    }
    if (nextType === "discord_mixer" || nextType === "approval_relay") {
      patchSelectedAction({
        type: nextType,
        target: "client_local",
        parameters: {},
      });
      return;
    }
    if (nextType === "webhook") {
      patchSelectedAction({
        type: "webhook",
        target: "windows_host",
        parameters: {
          webhook_url: prevParams.webhook_url || "https://",
          webhook_method: prevParams.webhook_method ?? "POST",
          ...(prevParams.webhook_headers ? { webhook_headers: prevParams.webhook_headers } : {}),
          ...(prevParams.webhook_body ? { webhook_body: prevParams.webhook_body } : {}),
        },
      });
      return;
    }
    if (nextType === "run_script") {
      patchSelectedAction({
        type: "run_script",
        target: "windows_host",
        parameters: {
          script_path: prevParams.script_path || "",
          ...(prevParams.script_args ? { script_args: prevParams.script_args } : {}),
        },
      });
      return;
    }
    if (nextType === "folder") {
      patchSelectedAction({
        type: "folder",
        target: "client_local",
        parameters: {
          grid: prevParams.grid ?? { columns: 3, rows: 3 },
          buttons: prevParams.buttons ?? [],
        },
      });
      return;
    }

    const nextParams: ActionParameters =
      nextType === "open_url"
        ? { url: prevParams.url || "https://" }
        : nextType === "launch_app"
          ? { app_path: prevParams.app_path || "" }
          : nextType === "keyboard_shortcut"
            ? { shortcut: prevParams.shortcut || "" }
            : nextType === "text_snippet"
              ? {
                  text: prevParams.text || "",
                  press_enter: Boolean(prevParams.press_enter),
                }
              : nextType === "soundboard"
                ? {
                    audio_path: prevParams.audio_path || "",
                    volume: prevParams.volume ?? 100,
                    playback_mode: prevParams.playback_mode ?? "overlap",
                  }
                : nextType === "stop_audio"
                  ? {}
                  : { control: prevParams.control || "media_play_pause" };
    patchSelectedAction({
      type: nextType,
      target: "windows_host",
      parameters: nextParams,
    });
  };

  const updateSequenceSteps = (updater: (steps: SequenceStep[]) => SequenceStep[]) => {
    if (!eff) return;
    const current = eff.action.parameters.steps ?? [];
    patchSelectedAction({
      parameters: {
        ...eff.action.parameters,
        steps: updater(current),
      },
    });
  };

  const updateToggleStates = (
    updater: (states: ToggleStateItem[]) => ToggleStateItem[],
  ) => {
    if (!eff) return;
    const current = eff.action.parameters.states ?? [];
    patchSelectedAction({
      parameters: {
        ...eff.action.parameters,
        states: updater(current),
      },
    });
  };

  const pickExePath = async (): Promise<string | null> => {
    try {
      return await invoke<string | null>("pick_executable");
    } catch (err) {
      onToast(String(err), false);
      return null;
    }
  };

  const pickAudioPath = async (): Promise<string | null> => {
    try {
      return await invoke<string | null>("pick_audio_file");
    } catch (err) {
      onToast(String(err), false);
      return null;
    }
  };

  const handleBrowseStepExe = async (stepIndex: number) => {
    const picked = await pickExePath();
    if (!picked) return;
    updateSequenceSteps((steps) =>
      steps.map((s, i) =>
        i === stepIndex
          ? {
              ...s,
              action: { type: "launch_app", parameters: { app_path: picked } },
            }
          : s,
      ),
    );
  };

  const handleBrowseStepAudio = async (stepIndex: number) => {
    const picked = await pickAudioPath();
    if (!picked) return;
    updateSequenceSteps((steps) =>
      steps.map((s, i) =>
        i === stepIndex
          ? {
              ...s,
              action: {
                type: "soundboard",
                parameters: {
                  ...s.action.parameters,
                  audio_path: picked,
                  volume: s.action.parameters.volume ?? 100,
                  playback_mode: s.action.parameters.playback_mode ?? "overlap",
                },
              },
            }
          : s,
      ),
    );
  };

  const handleBrowseTopSoundboard = async () => {
    const picked = await pickAudioPath();
    if (!picked || !eff) return;
    const baseName = picked.split(/[/\\]/).pop()?.replace(/\.(mp3|wav|ogg)$/i, "") ?? "";
    const isDefaultLabel = DEFAULT_LABELS.has(
      (eff.label || "").trim().toLowerCase(),
    );
    patchSelected({
      ...(isDefaultLabel && baseName ? { label: baseName.slice(0, 24) } : {}),
      action: {
        ...eff.action,
        type: "soundboard",
        name: baseName ? `Sound: ${baseName}` : eff.action.name,
        parameters: {
          audio_path: picked,
          volume: eff.action.parameters.volume ?? 100,
          playback_mode: eff.action.parameters.playback_mode ?? "overlap",
        },
      },
    });
  };

  const handleOpenFolder = () => {
    if (!eff || eff.action.type !== "folder") return;
    setFolderPath((prev) => [...prev, eff.action.id]);
    setSelected(null);
  };

  const handleExportClick = async () => {
    if (dirtyCount > 0) {
      onToast("Save or discard pending edits before exporting", false);
      return;
    }
    setBusyAction("io");
    try {
      await onExportProfile(profile.id, profile.name);
    } finally {
      setBusyAction(null);
    }
  };

  const handleImportClick = async () => {
    if (dirtyCount > 0) {
      onToast("Save or discard pending edits before importing", false);
      return;
    }
    setBusyAction("io");
    try {
      const res = await onImportProfile();
      if (res) {
        lastRevisionRef.current = res.config.revision;
        setWorkingConfig(structuredClone(res.config));
        setDrafts({});
        setNewKeyIds(new Set());
        setFolderPath([]);
        setPidRaw(res.profile_id);
        setSelected(null);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const footer = (
    <div className="footer">
      <button
        type="button"
        className="btn ghost test-btn"
        onClick={() => void handleTestAction()}
        disabled={!eff || eff.action.type === "folder"}
        title={
          eff?.action.type === "folder"
            ? "Folders open locally on the mobile client"
            : "Test this action on host"
        }
      >
        <DeckIcon name="play" size={16} /> Test action
      </button>
      <span className="spacer">
        <MotionLayer>
          {testStatus && (
            <span
              className={`status ${testStatus.ok ? "ok" : "fail"}`}
              role="status"
            >
              <DeckIcon name={testStatus.ok ? "check" : "alert"} size={13} />
              {testStatus.msg}
            </span>
          )}
        </MotionLayer>
      </span>
      <button
        type="button"
        className="discard-btn"
        aria-label="Discard all changes"
        title="Discard all changes"
        onClick={() => setModal("discard")}
        disabled={dirtyCount === 0}
      >
        <DeckIcon name="refresh" size={16} />
      </button>
      <button
        type="button"
        className="btn primary"
        onClick={() => void onSave()}
        disabled={dirtyCount === 0 || busyAction === "save"}
        title={`Save & Sync (${saveHint})`}
        aria-keyshortcuts={saveHint === "⌘S" ? "Meta+S" : "Control+S"}
      >
        {busyAction === "save" ? "Saving…" : "Save & sync"}
      </button>
    </div>
  );

  const presetsRow = (
    <div className="presets" role="group" aria-label="Quick starter presets">
      {STARTER_PRESETS.map((p) => (
        <button
          key={p.id}
          type="button"
          className="preset"
          aria-pressed={eff ? activePreset === p.id : false}
          onClick={() => onPreset(p)}
        >
          <DeckIcon name={p.icon} size={16} />
          {p.label}
        </button>
      ))}
    </div>
  );

  const actionChoices: ChoiceOption[] = STARTER_PRESETS.map((p) => {
    const tab = ACTION_TABS.find(
      (t) => t.id === (p.id === "obs" ? "obs" : p.targetType),
    );
    return {
      id: p.id,
      icon: p.icon,
      keywords: [p.label, p.targetType, tab?.short].filter(Boolean).join(" "),
      name: tab?.name ?? p.label,
    };
  });

  const holdChoices: ChoiceOption[] = [
    { id: "", name: "Show key info", icon: "info" },
    ...holdableExistingActions.map((act) => ({
      id: `existing:${act.id}`,
      name: act.name,
      group: "On this deck",
      icon: act.type === "folder" ? "folder" : "grid",
      detail: act.type.replace(/_/g, " "),
    })),
    ...SEQUENCE_STEP_TYPES.map((opt) => ({
      id: `custom:${opt.type}`,
      name: opt.label,
      group: "Custom action",
      icon:
        ACTION_TABS.find((t) => t.id === opt.type)?.icon ??
        (opt.type === "host_ping" ? "activity" : "live"),
    })),
  ];

  const holdValue = eff?.secondaryActionId
    ? `existing:${eff.secondaryActionId}`
    : eff?.secondaryAction
      ? `custom:${eff.secondaryAction.type}`
      : "";
  const holdDisplayName =
    holdChoices.find((c) => c.id === holdValue)?.name ?? "Show key info";

  const currentAppPath = eff?.action.parameters.app_path?.trim() ?? "";
  const currentAppLabel = currentAppPath.startsWith("shell:AppsFolder")
    ? eff?.action.name.replace(/^Launch /, "") || "Installed app"
    : currentAppPath.includes("://")
      ? currentAppPath.split("://")[0]
      : extractFileName(currentAppPath)
          .split(/\.exe\b/i)[0]
          .replace(/^"/, "");

  const selectSlot = (pos: SlotPos | null) => {
    setSelected(pos);
    if (pos && window.matchMedia("(max-width: 780px)").matches) {
      setEditOpen(true);
    }
  };

  return (
    <div
      ref={workspaceRef}
      className={`workspace${focusMode ? " focus-mode" : ""}${navOpen ? " nav-open" : ""}${editOpen && selected ? " edit-open" : ""}`}
    >
      {(navOpen || (editOpen && selected)) && (
        <button
          type="button"
          className="phone-scrim"
          aria-label="Close panel"
          onClick={() => {
            setNavOpen(false);
            setEditOpen(false);
          }}
        />
      )}

      <MotionLayer>
        {modal === "discard" && (
          <Sheet title="Discard all changes?" close={closeModal} small>
            <p className="explain">
              This restores the last saved layout and removes unsaved edits on
              every page.
            </p>
            <div className="dialog-buttons">
              <button type="button" className="btn ghost" onClick={closeModal}>
                Keep editing
              </button>
              <button
                type="button"
                className="btn danger"
                onClick={() => {
                  closeModal();
                  onDiscard();
                }}
              >
                Discard
              </button>
            </div>
          </Sheet>
        )}
      </MotionLayer>

      {/* LEFT SIDEBAR */}
      <aside className="sidebar" aria-label="Profiles and pages">
        <section>
          <div className="sec-head">
            <h3>Profiles</h3>
            <button
              type="button"
              className="icon-btn sm"
              onClick={() => void handleAddProfile()}
              aria-label="Add profile"
            >
              <DeckIcon name="plus" size={13} />
            </button>
          </div>
          <div className="list">
            {workingConfig.profiles.map((p) => (
              <EditableRow
                key={p.id}
                item={p}
                kind="Profile"
                active={p.id === profile.id}
                lead={profileIconFor(p.name, true)}
                tag={p.pages.length}
                canDelete={workingConfig.profiles.length > 1}
                onSelect={(id) => {
                  void handleSelectProfile(id);
                  setNavOpen(false);
                }}
                onRename={(id, name) => void handleRenameProfile(id, name)}
                onDelete={(id) => void handleDeleteProfile(id)}
              />
            ))}
          </div>
        </section>

        <section>
          <div className="sec-head">
            <h3>Pages</h3>
            <button
              type="button"
              className="icon-btn sm"
              onClick={() => void handleAddPage()}
              aria-label="Add page"
            >
              <DeckIcon name="plus" size={13} />
            </button>
          </div>
          <div className="list">
            {profile.pages.map((p) => (
              <EditableRow
                key={p.id}
                item={p}
                kind="Page"
                active={p.id === pg.id}
                lead={
                  <MiniGrid
                    columns={p.grid.columns}
                    rows={p.grid.rows}
                    cells={p.buttons}
                  />
                }
                tag={p.buttons.length}
                canDelete={profile.pages.length > 1}
                onSelect={(id) => {
                  setNavOpen(false);
                  setPgByProfile((m) => ({ ...m, [profile.id]: id }));
                  setFolderPath([]);
                  setSelected(null);
                }}
                onRename={(id, name) => void handleRenamePage(id, name)}
                onDelete={(id) => void handleDeletePage(id)}
              />
            ))}
          </div>
        </section>

        <section className="profile-extras">
          <button
            className="auto-button"
            type="button"
            aria-expanded={autoExpanded}
            onClick={() => setAutoExpanded((prev) => !prev)}
          >
            <DeckIcon name="repeat" /> Auto-switch{" "}
            <small>{profile.auto_switch_exe ? "On" : "Off"}</small>
            <DeckIcon name="chevron-down" />
          </button>
          <div
            className="auto-disclosure"
            inert={!autoExpanded}
            data-expanded={autoExpanded}
          >
            <div>
              <div className="auto-switch-box">
                <label htmlFor="auto-switch-exe">Auto-switch app (.exe)</label>
                <div className="auto-switch-row">
                  <input
                    id="auto-switch-exe"
                    className="input mono"
                    placeholder="e.g. obs64.exe"
                    spellCheck={false}
                    value={autoSwitchInput}
                    onChange={(e) => setAutoSwitchInput(e.target.value)}
                    onBlur={() => void handleSaveAutoSwitchExe(autoSwitchInput)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.currentTarget.blur();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="icon-btn sm"
                    title="Pick .exe filename"
                    aria-label="Pick executable for auto-switch"
                    onClick={() => void handleBrowseAutoSwitchExe()}
                  >
                    <DeckIcon name="folder" size={13} />
                  </button>
                  {profile.auto_switch_exe && (
                    <button
                      type="button"
                      className="icon-btn sm"
                      title="Clear auto-switch"
                      aria-label="Clear auto-switch app"
                      onClick={() => {
                        setAutoSwitchInput("");
                        void handleSaveAutoSwitchExe("");
                      }}
                    >
                      <DeckIcon name="x" size={13} />
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>

          <div className="profile-io">
            <button
              type="button"
              className="chip-btn"
              onClick={() => void handleExportClick()}
              disabled={busyAction === "io"}
              title="Export active profile to JSON"
            >
              <DeckIcon name="download" size={12} />
              Export profile
            </button>
            <button
              type="button"
              className="chip-btn"
              onClick={() => void handleImportClick()}
              disabled={busyAction === "io"}
              title="Import profile from JSON"
            >
              <DeckIcon name="upload" size={12} />
              Import profile
            </button>
          </div>
        </section>
      </aside>

      {/* CENTER STAGE */}
      <main className="center">
        <div className="center-head">
          <div className="crumbs">
            <button
              type="button"
              className="icon-btn side-toggle"
              aria-label="Show profiles and pages"
              onClick={() => setNavOpen(true)}
            >
              <StudioIcon name="nav" />
            </button>
            {folderChain.length > 0 && (
              <button
                type="button"
                className="crumb-back"
                onClick={() => {
                  setFolderPath((prev) => prev.slice(0, -1));
                  setSelected(null);
                }}
                title="Back to parent grid"
              >
                <DeckIcon name="arrow-left" size={12} /> Back
              </button>
            )}
            <span>{profile.name}</span>
            <DeckIcon name="chevron-right" size={14} />
            {folderChain.length === 0 ? (
              <b>{pg.name}</b>
            ) : (
              <button
                type="button"
                className="crumb-link"
                onClick={() => {
                  setFolderPath([]);
                  setSelected(null);
                }}
              >
                {pg.name}
              </button>
            )}
            {folderChain.map((crumb, idx) => {
              const isLast = idx === folderChain.length - 1;
              return (
                <span key={crumb.action.id} className="crumb-seg">
                  <DeckIcon name="chevron-right" size={14} />
                  {isLast ? (
                    <b>{crumb.label}</b>
                  ) : (
                    <button
                      type="button"
                      className="crumb-link"
                      onClick={() => {
                        setFolderPath((prev) => prev.slice(0, idx + 1));
                        setSelected(null);
                      }}
                    >
                      {crumb.label}
                    </button>
                  )}
                </span>
              );
            })}
          </div>
        </div>

        <div className="canvas-actions" role="group" aria-label="Deck view">
          <button
            type="button"
            className="grid-trigger"
            title={`Grid size · ${activeSurface.buttons.length + (activeFolder ? 1 : 0)} of ${activeSurface.grid.columns * activeSurface.grid.rows} keys`}
            aria-label={`${activeSurface.grid.columns} × ${activeSurface.grid.rows} grid size`}
            onClick={() => setModal("grid")}
          >
            <StudioIcon name="keys" size={16} />
            {activeSurface.grid.columns} × {activeSurface.grid.rows}
            <DeckIcon name="chevron-down" />
          </button>
          <span className="tool-divider" aria-hidden="true" />
          <div className="zoom-controls" role="group" aria-label="Deck zoom">
            <button
              type="button"
              className="icon-btn"
              onClick={() => {
                captureTray();
                setZoom((z) => Math.max(50, z - 10));
              }}
              disabled={zoom <= 50}
              title="Zoom out"
              aria-label="Zoom out"
            >
              <StudioIcon name="smaller" size={18} />
            </button>
            <button
              type="button"
              className="zoom-reset"
              aria-label={`${zoom}%, reset zoom to fit`}
              title="Reset zoom to fit"
              onClick={() => {
                if (zoom !== 100) {
                  captureTray();
                  setZoom(100);
                }
              }}
            >
              {zoom}%
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => {
                captureTray();
                setZoom((z) => Math.min(160, z + 10));
              }}
              disabled={zoom >= 160}
              title="Zoom in"
              aria-label="Zoom in"
            >
              <StudioIcon name="larger" size={18} />
            </button>
          </div>
          <span className="tool-divider" aria-hidden="true" />
          <button
            type="button"
            className="icon-btn focus-toggle"
            aria-label={focusMode ? "Exit focus mode" : "Focus on deck"}
            title={focusMode ? "Exit focus mode" : "Focus on deck"}
            onClick={() => {
              captureTray();
              setFocusMode((prev) => !prev);
            }}
          >
            <StudioIcon name={focusMode ? "collapse" : "expand"} />
          </button>
        </div>

        <MotionLayer>
          {modal === "grid" && (
            <Sheet
              title={activeFolder ? "Folder grid" : "Grid size"}
              close={closeModal}
              small
            >
              <section className="grid-settings">
                <div className="sec-head">
                  <h3>Presets</h3>
                </div>
                <div
                  className="seg"
                  role="group"
                  aria-label="Grid size presets"
                >
                  {GRID_PRESETS.map(([c, r]) => (
                    <button
                      key={`${c}x${r}`}
                      type="button"
                      aria-pressed={
                        c === activeSurface.grid.columns &&
                        r === activeSurface.grid.rows
                      }
                      onClick={() => setGrid(c, r)}
                    >
                      {c}×{r}
                    </button>
                  ))}
                </div>
                <div className="steppers">
                  {(
                    [
                      [
                        "Columns",
                        activeSurface.grid.columns,
                        (v: number) => setGrid(v, activeSurface.grid.rows),
                        1,
                        MAX_GRID_COLUMNS,
                      ],
                      [
                        "Rows",
                        activeSurface.grid.rows,
                        (v: number) => setGrid(activeSurface.grid.columns, v),
                        1,
                        MAX_GRID_ROWS,
                      ],
                    ] as const
                  ).map(([k, v, setter, mn, mx]) => (
                    <div className="stepper" key={k}>
                      <span className="k">{k}</span>
                      <span className="ctl">
                        <button
                          type="button"
                          className="icon-btn sm"
                          aria-label={`Decrease ${k}`}
                          onClick={() => setter(clamp(v - 1, mn, mx))}
                        >
                          <DeckIcon name="minus" size={13} />
                        </button>
                        <span className="v" aria-live="polite">
                          {v}
                        </span>
                        <button
                          type="button"
                          className="icon-btn sm"
                          aria-label={`Increase ${k}`}
                          onClick={() => setter(clamp(v + 1, mn, mx))}
                        >
                          <DeckIcon name="plus" size={13} />
                        </button>
                      </span>
                    </div>
                  ))}
                </div>
              </section>
              <button
                type="button"
                className="btn primary done"
                onClick={closeModal}
              >
                Done
              </button>
            </Sheet>
          )}
        </MotionLayer>

        <div className="canvas-status">
          {dirtyCount > 0 && (
            <button
              type="button"
              className="compact-save"
              onClick={() => void onSave()}
              disabled={busyAction === "save"}
            >
              Save &amp; sync
            </button>
          )}
          {dirtyCount > 0 ? (
            <span
              className="unsaved"
              role="status"
              title={`${saveHint} to save & sync`}
            >
              Unsaved changes{dirtyCount > 1 ? ` (${dirtyCount})` : ""}
            </span>
          ) : (
            <span className="synced" role="status">
              <StudioIcon name="cloudcheck" size={18} />{" "}
              {deviceCount
                ? `Synced to ${deviceCount} ${deviceCount === 1 ? "device" : "devices"}`
                : "Saved locally"}
            </span>
          )}
        </div>

        <DeckStage
          key={activeSurface.id}
          wide={focusMode}
          zoom={zoom}
          place={placeTray}
          surface={activeSurface}
          isFolder={Boolean(activeFolder)}
          effective={effective}
          buttonStates={buttonStates}
          telemetry={telemetry}
          selected={selected}
          setSelected={(pos) => {
            if (focusMode) {
              captureTray();
              setFocusMode(false);
            }
            selectSlot(pos);
          }}
          onSwap={onSwap}
          onFolderBack={() => {
            setFolderPath((prev) => prev.slice(0, -1));
            setSelected(null);
          }}
        />
      </main>

      {/* RIGHT INSPECTOR */}
      {!selected ? (
        <aside className="inspector" aria-label="Inspector">
          <div className="insp-empty">
            <div className="glyph-box">
              <DeckIcon name="pointer" size={20} />
            </div>
            <b>No key selected</b>
            Select a key on the deck to edit its appearance and action.
          </div>
          {footer}
        </aside>
      ) : !eff || !selKey ? (
        <aside className="inspector" aria-label="Inspector">
          <div className="insp-body">
            <div className="group">
              <div className="inspector-title">
                <MiniGrid
                  rows={activeSurface.grid.rows}
                  columns={activeSurface.grid.columns}
                  active={selected}
                />
                <div className="selected-key-title">
                  <h2>Add a key</h2>
                  <span className="position">
                    Row {selected.r + 1}, column {selected.c + 1}
                  </span>
                </div>
                <button
                  type="button"
                  className="icon-btn"
                  title="Close editor"
                  aria-label="Close editor"
                  onClick={() => {
                    setSelected(null);
                    setEditOpen(false);
                  }}
                >
                  <DeckIcon name="x" />
                </button>
              </div>
              <p className="group-title">Choose an action</p>
              {presetsRow}
            </div>
          </div>
          {footer}
        </aside>
      ) : (
        <aside className="inspector" aria-label="Inspector">
          <div className="insp-body">
            <div className="inspector-title">
              <MiniGrid
                rows={activeSurface.grid.rows}
                columns={activeSurface.grid.columns}
                active={selected}
              />
              <div className="selected-key-title">
                <h2>Key settings</h2>
                <span className="position">
                  Row {selected.r + 1}, column {selected.c + 1}
                </span>
              </div>
              <button
                type="button"
                className="icon-btn trash"
                title="Remove key"
                aria-label="Remove key"
                onClick={() => setModal("remove")}
              >
                <DeckIcon name="trash" />
              </button>
              <button
                type="button"
                className="icon-btn edit-back"
                aria-label="Back to deck"
                onClick={() => setEditOpen(false)}
              >
                <DeckIcon name="x" />
              </button>
            </div>

            <MotionLayer>
              {modal === "remove" && (
                <Sheet title="Remove this key?" close={closeModal} small>
                  <p className="explain">
                    &ldquo;{eff.label || "Untitled"}&rdquo; will be removed from
                    this deck. Discard changes to restore the saved layout.
                  </p>
                  <div className="dialog-buttons">
                    <button
                      type="button"
                      className="btn ghost"
                      onClick={closeModal}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn danger"
                      onClick={() => {
                        closeModal();
                        onRemoveKey();
                      }}
                    >
                      Remove key
                    </button>
                  </div>
                </Sheet>
              )}
            </MotionLayer>

            <div className="group tap">
              <div className="field">
                <span className="flabel">Tap action</span>
                <button
                  type="button"
                  className="selector"
                  aria-label={`Tap action, ${activeTabMeta.name}`}
                  aria-haspopup="dialog"
                  onClick={() => setModal("action")}
                >
                  <DeckIcon name={activeTabMeta.icon} />
                  <span key={activeTabMeta.name}>{activeTabMeta.name}</span>
                  <DeckIcon name="chevron-down" />
                </button>
              </div>

              <MotionLayer>
                {modal === "action" && (
                  <ChoiceSheet
                    title="Tap action"
                    choices={actionChoices}
                    current={activePreset}
                    placeholder="Search actions"
                    close={closeModal}
                    choose={(id) => {
                      const preset = STARTER_PRESETS.find((p) => p.id === id);
                      if (preset && preset.id !== activePreset) {
                        const targetTab: InspectorActionTab =
                          preset.id === "obs"
                            ? "obs"
                            : preset.id === "snippet"
                              ? "text_snippet"
                              : (preset.targetType as InspectorActionTab);
                        switchActionType(targetTab);
                      }
                      closeModal();
                    }}
                  />
                )}
              </MotionLayer>

              {eff.action.type === "open_url" && (
                <div className="field">
                  <label htmlFor="url">URL</label>
                  <input
                    id="url"
                    className="input mono"
                    value={eff.action.parameters.url ?? ""}
                    placeholder="https://example.com"
                    spellCheck={false}
                    onChange={(e) =>
                      patchSelectedAction({
                        parameters: { url: e.target.value },
                      })
                    }
                    onBlur={() => {
                      const u = eff.action.parameters.url ?? "";
                      if (
                        /^https?:\/\/\S+/i.test(u.trim()) &&
                        !eff.icon.startsWith("data:image/") &&
                        (eff.icon === "globe" || eff.icon === "zap")
                      ) {
                        void fetchSiteLogo(u, true);
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn2"
                    style={{ alignSelf: "flex-start" }}
                    onClick={() =>
                      void fetchSiteLogo(eff.action.parameters.url ?? "", false)
                    }
                    disabled={busyAction === "site"}
                  >
                    <DeckIcon name="globe" size={13} />
                    {busyAction === "site" ? "Fetching…" : "Fetch Site Logo"}
                  </button>
                </div>
              )}

              {eff.action.type === "launch_app" && (
                <div className="field">
                  <div className="field-label">Application</div>
                  <details
                    key={selKey.id}
                    className="path-card"
                    onToggle={(e) => {
                      if (e.currentTarget.open) {
                        e.currentTarget.querySelector("input")?.focus();
                      }
                    }}
                  >
                    <summary title={currentAppPath || "Set an application path"}>
                      <DeckIcon name={eff.icon} size={21} />
                      <span>{currentAppLabel || "Enter a path or URI"}</span>
                      <DeckIcon name="pencil" />
                    </summary>
                    <div className="field manual">
                      <label htmlFor="exe">Application path or URI</label>
                      <div className="input-row">
                        <input
                          id="exe"
                          className="input mono"
                          maxLength={1024}
                          value={eff.action.parameters.app_path ?? ""}
                          placeholder="C:\App\app.exe, discord://, or shell:AppsFolder\..."
                          spellCheck={false}
                          onChange={(e) =>
                            patchSelectedAction({
                              parameters: { app_path: e.target.value },
                            })
                          }
                        />
                      </div>
                      <p className="hint">
                        Use an .exe path with optional arguments, a deep link or a Store URI.
                      </p>
                    </div>
                  </details>
                  <div className="launch-picker-row">
                    <button
                      type="button"
                      className="btn2"
                      onClick={() => void handleBrowseExe()}
                    >
                      <DeckIcon name="folder" size={13} /> Browse
                    </button>
                    <StoreAppPicker
                      onSelect={(app) => {
                        const uri = `shell:AppsFolder\\${app.appId}`;
                        const isDefaultLabel = DEFAULT_LABELS.has(
                          (eff.label || "").trim().toLowerCase(),
                        );
                        patchSelected({
                          ...(isDefaultLabel && app.name ? { label: app.name } : {}),
                          action: {
                            ...eff.action,
                            type: "launch_app",
                            name: app.name ? `Launch ${app.name}` : eff.action.name,
                            parameters: { app_path: uri },
                          },
                        });
                      }}
                      onError={(msg) => onToast(msg, false)}
                    />
                  </div>
                </div>
              )}

              {eff.action.type === "keyboard_shortcut" && (
                <ShortcutField
                  value={eff.action.parameters.shortcut ?? ""}
                  onChange={(next) =>
                    patchSelectedAction({
                      parameters: { shortcut: next },
                    })
                  }
                  onError={(msg) => onToast(msg, false)}
                />
              )}

              {(eff.action.type === "type_text" ||
                eff.action.type === "text_snippet") && (
                <TextSnippetFields
                  id="snip"
                  text={eff.action.parameters.text ?? ""}
                  pressEnter={Boolean(eff.action.parameters.press_enter)}
                  onChange={(next) => patchSelectedAction({ parameters: next })}
                />
              )}

              {eff.action.type === "soundboard" && (
                <SoundboardFields
                  id="soundboard-path"
                  audioPath={eff.action.parameters.audio_path ?? ""}
                  volume={eff.action.parameters.volume ?? 100}
                  playbackMode={eff.action.parameters.playback_mode ?? "overlap"}
                  onChange={(next) => patchSelectedAction({ parameters: next })}
                  onBrowseAudio={() => void handleBrowseTopSoundboard()}
                  onPreviewSound={() =>
                    void handlePreviewSound({
                      audio_path: eff.action.parameters.audio_path ?? "",
                      volume: eff.action.parameters.volume ?? 100,
                      playback_mode:
                        eff.action.parameters.playback_mode ?? "overlap",
                    })
                  }
                />
              )}

              {eff.action.type === "stop_audio" && (
                <p className="hint">
                  Immediately stops all active soundboard clips playing on the Windows host.
                </p>
              )}

              {eff.action.type === "toggle" && (
                <div className="seq-editor">
                  <div className="toggle-mode-bar">
                    <span className="toggle-mode-badge">
                      {(eff.action.parameters.states?.length ?? 2) === 2
                        ? "2-State Switch (ON / OFF)"
                        : `Multi-Step Cycle (${eff.action.parameters.states?.length ?? 0} steps)`}
                    </span>
                    <button
                      type="button"
                      className="btn2"
                      onClick={() => setDiscordPresetOpen((open) => !open)}
                    >
                      <DeckIcon name="mic" size={12} /> Quick Preset: Discord Join / Leave Call
                    </button>
                  </div>

                  {discordPresetOpen && (
                    <div className="preset-helper-card">
                      <p className="hint">
                        Enter your Discord voice channel link and disconnect shortcut to build a 2-state ON/OFF call switch automatically.
                      </p>
                      <div className="field">
                        <label htmlFor="discord-channel-url">Voice Channel Link</label>
                        <input
                          id="discord-channel-url"
                          className="input mono"
                          spellCheck={false}
                          placeholder="https://discord.com/channels/123456/789012"
                          value={discordChannelUrl}
                          onChange={(e) => setDiscordChannelUrl(e.target.value)}
                        />
                      </div>
                      <div className="field">
                        <label>Disconnect Hotkey</label>
                        <ShortcutField
                          value={discordLeaveHotkey}
                          onChange={(val) => setDiscordLeaveHotkey(val)}
                          onError={(msg) => onToast(msg, false)}
                        />
                      </div>
                      <div className="row">
                        <button
                          type="button"
                          className="btn2"
                          onClick={() => {
                            const url = discordChannelUrl.trim();
                            const hotkey = discordLeaveHotkey.trim();
                            if (!/^https?:\/\/\S+/i.test(url)) {
                              onToast(
                                "Enter a valid https:// Discord channel link",
                                false,
                              );
                              return;
                            }
                            if (!hotkey) {
                              onToast("Enter a Discord disconnect hotkey", false);
                              return;
                            }
                            const isDefaultLabel = DEFAULT_LABELS.has(
                              (eff.label || "").trim().toLowerCase(),
                            );
                            patchSelected({
                              ...(isDefaultLabel
                                ? { label: "Voice Call", icon: "mic", color: "#30D158" }
                                : {}),
                              action: {
                                ...eff.action,
                                type: "toggle",
                                parameters: {
                                  states: [
                                    {
                                      label: "Join Call",
                                      icon: "mic",
                                      color: "#30D158",
                                      actions: [
                                        {
                                          type: "open_url",
                                          parameters: { url },
                                        },
                                      ],
                                    },
                                    {
                                      label: "Leave Call",
                                      icon: "volume-x",
                                      color: "#FF453A",
                                      actions: [
                                        {
                                          type: "keyboard_shortcut",
                                          parameters: { shortcut: hotkey },
                                        },
                                      ],
                                    },
                                  ],
                                },
                              },
                            });
                            setDiscordPresetOpen(false);
                            onToast("Built 2-state Discord Call switch");
                          }}
                        >
                          Build 2-State Switch
                        </button>
                        <button
                          type="button"
                          className="btn2"
                          onClick={() => setDiscordPresetOpen(false)}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="seq-list">
                    {(eff.action.parameters.states ?? []).map((st, sIdx, allStates) => (
                      <div key={sIdx} className="seq-step">
                        <div className="seq-step-head">
                          <span className="seq-badge">
                            {allStates.length === 2
                              ? sIdx === 0
                                ? "ON"
                                : "OFF"
                              : `Step ${sIdx + 1}`}
                          </span>
                          <input
                            className="input"
                            style={{ flex: 1, minWidth: 0, height: 26, fontSize: 12 }}
                            maxLength={24}
                            aria-label={`Step ${sIdx + 1} label`}
                            placeholder={
                              allStates.length === 2
                                ? sIdx === 0
                                  ? "ON label (e.g. Join)"
                                  : "OFF label (e.g. Leave)"
                                : `Step ${sIdx + 1}`
                            }
                            value={st.label}
                            onChange={(e) => {
                              const label = e.target.value;
                              updateToggleStates((states) =>
                                states.map((item, i) =>
                                  i === sIdx ? { ...item, label } : item,
                                ),
                              );
                            }}
                          />
                          <div className="seq-tools">
                            <button
                              type="button"
                              className="icon-btn sm"
                              aria-label={`Move state ${sIdx + 1} up`}
                              disabled={sIdx === 0}
                              onClick={() =>
                                updateToggleStates((states) => {
                                  const next = [...states];
                                  [next[sIdx - 1], next[sIdx]] = [
                                    next[sIdx],
                                    next[sIdx - 1],
                                  ];
                                  return next;
                                })
                              }
                            >
                              <DeckIcon name="arrow-up" size={12} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn sm"
                              aria-label={`Move state ${sIdx + 1} down`}
                              disabled={sIdx === allStates.length - 1}
                              onClick={() =>
                                updateToggleStates((states) => {
                                  const next = [...states];
                                  [next[sIdx], next[sIdx + 1]] = [
                                    next[sIdx + 1],
                                    next[sIdx],
                                  ];
                                  return next;
                                })
                              }
                            >
                              <DeckIcon name="arrow-down" size={12} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn sm"
                              aria-label={`Delete state ${sIdx + 1}`}
                              disabled={allStates.length <= MIN_TOGGLE_STATES}
                              onClick={() =>
                                updateToggleStates((states) =>
                                  states.filter((_, i) => i !== sIdx),
                                )
                              }
                            >
                              <DeckIcon name="trash" size={12} />
                            </button>
                          </div>
                        </div>

                        <div className="toggle-style-row">
                          <select
                            className="seq-select"
                            aria-label={`State ${sIdx + 1} icon`}
                            value={st.icon ?? eff.icon}
                            onChange={(e) => {
                              const icon = e.target.value;
                              updateToggleStates((states) =>
                                states.map((item, i) =>
                                  i === sIdx ? { ...item, icon } : item,
                                ),
                              );
                            }}
                          >
                            {DECK_ICONS.map((ic) => (
                              <option key={ic.id} value={ic.id}>
                                Icon: {ic.label}
                              </option>
                            ))}
                          </select>
                          <div className="toggle-colors" role="group" aria-label={`State ${sIdx + 1} color`}>
                            {DECK_COLORS.map((hex) => (
                              <button
                                key={hex}
                                type="button"
                                className={`toggle-color-dot${(st.color ?? eff.color ?? inspectorAutoColor).toUpperCase() === hex ? " on" : ""}`}
                                style={{ background: hex }}
                                aria-label={`Color ${hex}`}
                                onClick={() =>
                                  updateToggleStates((states) =>
                                    states.map((item, i) =>
                                      i === sIdx ? { ...item, color: hex } : item,
                                    ),
                                  )
                                }
                              />
                            ))}
                          </div>
                        </div>

                        {st.actions.map((sub, aIdx, allSubs) => (
                          <div key={aIdx} className="toggle-subaction">
                            <div className="seq-step-head">
                              <span className="seq-badge">Action {aIdx + 1}</span>
                              <select
                                className="seq-select"
                                aria-label={`State ${sIdx + 1} action ${aIdx + 1} type`}
                                value={sub.type}
                                onChange={(e) => {
                                  const nextType = e.target.value as LeafActionType;
                                  updateToggleStates((states) =>
                                    states.map((item, i) =>
                                      i === sIdx
                                        ? {
                                            ...item,
                                            actions: item.actions.map((a, j) =>
                                              j === aIdx
                                                ? {
                                                    type: nextType,
                                                    parameters:
                                                      defaultParametersForLeafType(
                                                        nextType,
                                                      ),
                                                  }
                                                : a,
                                            ),
                                          }
                                        : item,
                                    ),
                                  );
                                }}
                              >
                                {SEQUENCE_STEP_TYPES.map((opt) => (
                                  <option key={opt.type} value={opt.type}>
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                              <button
                                type="button"
                                className="icon-btn sm"
                                aria-label={`Delete state ${sIdx + 1} action ${aIdx + 1}`}
                                disabled={allSubs.length <= 1}
                                onClick={() =>
                                  updateToggleStates((states) =>
                                    states.map((item, i) =>
                                      i === sIdx
                                        ? {
                                            ...item,
                                            actions: item.actions.filter(
                                              (_, j) => j !== aIdx,
                                            ),
                                          }
                                        : item,
                                    ),
                                  )
                                }
                              >
                                <DeckIcon name="trash" size={12} />
                              </button>
                            </div>

                            <LeafActionParamsEditor
                              actionType={sub.type}
                              parameters={sub.parameters}
                              contextLabel={`State ${sIdx + 1} action ${aIdx + 1}`}
                              onChange={(parameters) =>
                                updateToggleStates((states) =>
                                  states.map((item, i) =>
                                    i === sIdx
                                      ? {
                                          ...item,
                                          actions: item.actions.map((a, j) =>
                                            j === aIdx ? { ...a, parameters } : a,
                                          ),
                                        }
                                      : item,
                                  ),
                                )
                              }
                              onBrowseExe={() => {
                                void pickExePath().then((picked) => {
                                  if (!picked) return;
                                  updateToggleStates((states) =>
                                    states.map((item, i) =>
                                      i === sIdx
                                        ? {
                                            ...item,
                                            actions: item.actions.map((a, j) =>
                                              j === aIdx
                                                ? {
                                                    type: "launch_app",
                                                    parameters: { app_path: picked },
                                                  }
                                                : a,
                                            ),
                                          }
                                        : item,
                                    ),
                                  );
                                });
                              }}
                              onBrowseAudio={() => {
                                void pickAudioPath().then((picked) => {
                                  if (!picked) return;
                                  updateToggleStates((states) =>
                                    states.map((item, i) =>
                                      i === sIdx
                                        ? {
                                            ...item,
                                            actions: item.actions.map((a, j) =>
                                              j === aIdx
                                                ? {
                                                    type: "soundboard",
                                                    parameters: {
                                                      ...a.parameters,
                                                      audio_path: picked,
                                                      volume:
                                                        a.parameters.volume ?? 100,
                                                      playback_mode:
                                                        a.parameters.playback_mode ??
                                                        "overlap",
                                                    },
                                                  }
                                                : a,
                                            ),
                                          }
                                        : item,
                                    ),
                                  );
                                });
                              }}
                              onPreviewSound={(params) =>
                                void handlePreviewSound(params)
                              }
                              onError={(msg) => onToast(msg, false)}
                            />
                          </div>
                        ))}

                        <button
                          type="button"
                          className="btn2"
                          style={{ alignSelf: "flex-start" }}
                          disabled={st.actions.length >= MAX_TOGGLE_ACTIONS_PER_STATE}
                          onClick={() =>
                            updateToggleStates((states) =>
                              states.map((item, i) =>
                                i === sIdx
                                  ? {
                                      ...item,
                                      actions: [
                                        ...item.actions,
                                        {
                                          type: "keyboard_shortcut",
                                          parameters: { shortcut: "" },
                                        },
                                      ],
                                    }
                                  : item,
                              ),
                            )
                          }
                        >
                          <DeckIcon name="plus" size={12} /> Add Action
                        </button>
                      </div>
                    ))}
                  </div>

                  <button
                    type="button"
                    className="btn2"
                    style={{ alignSelf: "flex-start" }}
                    disabled={
                      (eff.action.parameters.states?.length ?? 0) >=
                      MAX_TOGGLE_STATES
                    }
                    onClick={() =>
                      updateToggleStates((states) => [
                        ...states,
                        {
                          label: `Step ${states.length + 1}`,
                          icon: eff.icon || "zap",
                          color:
                            DECK_COLORS[states.length % DECK_COLORS.length],
                          actions: [{ type: "host_ping", parameters: {} }],
                        },
                      ])
                    }
                  >
                    <DeckIcon name="plus" size={13} /> Add Another Step
                  </button>
                </div>
              )}

              {(eff.action.type === "system_control" ||
                eff.action.type === "host_ping") && (
                <div
                  className="media-grid"
                  role="group"
                  aria-label="System and media controls"
                >
                  {MEDIA_CONTROLS.map((m) => {
                    const pressed =
                      m.id === "host_ping"
                        ? eff.action.type === "host_ping"
                        : eff.action.type === "system_control" &&
                          eff.action.parameters.control === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        aria-pressed={pressed}
                        onClick={() => {
                          if (m.id === "host_ping") {
                            patchSelectedAction({
                              type: "host_ping",
                              name: "Host Ping",
                              parameters: {},
                            });
                          } else {
                            patchSelectedAction({
                              type: "system_control",
                              name: m.label,
                              parameters: { control: m.id },
                            });
                          }
                        }}
                      >
                        <DeckIcon name={m.icon} size={13} />
                        {m.label}
                      </button>
                    );
                  })}
                </div>
              )}

              {(eff.action.type === "obs_toggle_stream" ||
                eff.action.type === "obs_toggle_record" ||
                eff.action.type === "obs_set_scene" ||
                eff.action.type === "obs_toggle_mute") && (
                <div className="field">
                  <div
                    className="media-grid obs-grid"
                    role="group"
                    aria-label="OBS Studio controls"
                  >
                    {OBS_CONTROLS.map((ctrl) => (
                      <button
                        key={ctrl.id}
                        type="button"
                        aria-pressed={eff.action.type === ctrl.id}
                        onClick={() => {
                          patchSelectedAction({
                            type: ctrl.id,
                            name: `OBS ${ctrl.label}`,
                            target: "windows_host",
                            parameters:
                              ctrl.id === "obs_set_scene"
                                ? {
                                    scene_name:
                                      eff.action.parameters.scene_name || "",
                                  }
                                : ctrl.id === "obs_toggle_mute"
                                  ? {
                                      input_name:
                                        eff.action.parameters.input_name ||
                                        "Mic/Aux",
                                    }
                                  : {},
                          });
                        }}
                      >
                        <DeckIcon name={ctrl.icon} size={13} />
                        {ctrl.label}
                      </button>
                    ))}
                  </div>

                  {eff.action.type === "obs_set_scene" && (
                    <div className="field">
                      <label htmlFor="obs-scene">Scene name</label>
                      <input
                        id="obs-scene"
                        className="input"
                        placeholder="e.g. Main Gaming"
                        maxLength={128}
                        value={eff.action.parameters.scene_name ?? ""}
                        onChange={(e) =>
                          patchSelectedAction({
                            parameters: { scene_name: e.target.value },
                          })
                        }
                      />
                    </div>
                  )}

                  {eff.action.type === "obs_toggle_mute" && (
                    <div className="field">
                      <label htmlFor="obs-input">Audio input name</label>
                      <input
                        id="obs-input"
                        className="input"
                        placeholder="e.g. Mic/Aux or Desktop Audio"
                        maxLength={128}
                        value={eff.action.parameters.input_name ?? ""}
                        onChange={(e) =>
                          patchSelectedAction({
                            parameters: { input_name: e.target.value },
                          })
                        }
                      />
                    </div>
                  )}

                  <p className="hint">
                    Connects to OBS WebSocket v5 on 127.0.0.1:4455 (configure password in Studio Settings).
                  </p>
                </div>
              )}

              {eff.action.type === "sequence" && (
                <div className="seq-editor">
                  <div className="seq-list">
                    {(eff.action.parameters.steps ?? []).map((step, idx, all) => (
                      <div key={idx} className="seq-step">
                        <div className="seq-step-head">
                          <span className="seq-badge">Step {idx + 1}</span>
                          <select
                            className="seq-select"
                            aria-label={`Step ${idx + 1} action type`}
                            value={step.action.type}
                            onChange={(e) => {
                              const nextType = e.target.value as LeafActionType;
                              updateSequenceSteps((steps) =>
                                steps.map((s, i) =>
                                  i === idx
                                    ? {
                                        ...s,
                                        action: {
                                          type: nextType,
                                          parameters: defaultParametersForLeafType(nextType),
                                        },
                                      }
                                    : s,
                                ),
                              );
                            }}
                          >
                            {SEQUENCE_STEP_TYPES.map((opt) => (
                              <option key={opt.type} value={opt.type}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                          <div className="seq-tools">
                            <button
                              type="button"
                              className="icon-btn sm"
                              aria-label={`Move step ${idx + 1} up`}
                              disabled={idx === 0}
                              onClick={() =>
                                updateSequenceSteps((steps) => {
                                  const next = [...steps];
                                  [next[idx - 1], next[idx]] = [
                                    next[idx],
                                    next[idx - 1],
                                  ];
                                  return next;
                                })
                              }
                            >
                              <DeckIcon name="arrow-up" size={12} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn sm"
                              aria-label={`Move step ${idx + 1} down`}
                              disabled={idx === all.length - 1}
                              onClick={() =>
                                updateSequenceSteps((steps) => {
                                  const next = [...steps];
                                  [next[idx], next[idx + 1]] = [
                                    next[idx + 1],
                                    next[idx],
                                  ];
                                  return next;
                                })
                              }
                            >
                              <DeckIcon name="arrow-down" size={12} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn sm"
                              aria-label={`Delete step ${idx + 1}`}
                              disabled={all.length <= 1}
                              onClick={() =>
                                updateSequenceSteps((steps) =>
                                  steps.filter((_, i) => i !== idx),
                                )
                              }
                            >
                              <DeckIcon name="trash" size={12} />
                            </button>
                          </div>
                        </div>

                        <LeafActionParamsEditor
                          actionType={step.action.type}
                          parameters={step.action.parameters}
                          contextLabel={`Step ${idx + 1}`}
                          onChange={(parameters) =>
                            updateSequenceSteps((steps) =>
                              steps.map((s, i) =>
                                i === idx
                                  ? {
                                      ...s,
                                      action: { ...s.action, parameters },
                                    }
                                  : s,
                              ),
                            )
                          }
                          onBrowseExe={() => void handleBrowseStepExe(idx)}
                          onBrowseAudio={() => void handleBrowseStepAudio(idx)}
                          onPreviewSound={(params) =>
                            void handlePreviewSound(params)
                          }
                          onError={(msg) => onToast(msg, false)}
                        />

                        <div className="seq-delay-row">
                          <label htmlFor={`seq-delay-${idx}`}>
                            Delay after step (ms)
                          </label>
                          <input
                            id={`seq-delay-${idx}`}
                            type="number"
                            className="input mono seq-delay-input"
                            min={0}
                            max={MAX_SEQUENCE_DELAY_MS}
                            step={50}
                            value={step.delay_ms}
                            onChange={(e) => {
                              const raw = Number(e.target.value);
                              const delay_ms = Number.isFinite(raw)
                                ? clamp(Math.round(raw), 0, MAX_SEQUENCE_DELAY_MS)
                                : 0;
                              updateSequenceSteps((steps) =>
                                steps.map((s, i) =>
                                  i === idx ? { ...s, delay_ms } : s,
                                ),
                              );
                            }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>

                  <button
                    type="button"
                    className="btn2"
                    style={{ alignSelf: "flex-start" }}
                    disabled={
                      (eff.action.parameters.steps?.length ?? 0) >=
                      MAX_SEQUENCE_STEPS
                    }
                    onClick={() =>
                      updateSequenceSteps((steps) => [
                        ...steps,
                        {
                          action: {
                            type: "keyboard_shortcut",
                            parameters: { shortcut: "" },
                          },
                          delay_ms: 0,
                        },
                      ])
                    }
                  >
                    <DeckIcon name="plus" size={13} /> Add Step
                  </button>
                </div>
              )}

              {eff.action.type === "reactive_mic" && (
                <p className="hint">
                  Animates in real time from Windows microphone peak level (zero audio recording).
                  Tap toggles mic mute; long-press opens input device &amp; gain controls on your phone.
                </p>
              )}

              {eff.action.type === "discord_mixer" && (
                <p className="hint">
                  Opens the per-user voice mixer for Discord RPC (with consent in Settings) or
                  falls back cleanly to Windows per-app audio sessions.
                </p>
              )}

              {eff.action.type === "approval_relay" && (
                <p className="hint">
                  Opens the encrypted PC approval queue on your phone. Elevated Windows UAC dialogs
                  are isolated by Windows and display as informational alerts only.
                </p>
              )}

              {eff.action.type === "system_monitor" && (
                <div className="field">
                  <label htmlFor="mon-metric">Live Metric</label>
                  <select
                    id="mon-metric"
                    className="input"
                    value={eff.action.parameters.monitor_metric ?? "cpu"}
                    onChange={(e) => {
                      const metric = e.target.value as MonitorMetricKind;
                      patchSelectedAction({
                        target: "client_local",
                        parameters: { monitor_metric: metric },
                      });
                    }}
                  >
                    {MONITOR_METRIC_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <p className="hint">
                    Updates every 1.5s while a device is connected. Color shifts amber above 75% and red above 90%.
                  </p>
                </div>
              )}

              {eff.action.type === "webhook" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div className="field">
                    <label htmlFor="wh-method">Method</label>
                    <select
                      id="wh-method"
                      className="input"
                      value={eff.action.parameters.webhook_method ?? "POST"}
                      onChange={(e) =>
                        patchSelectedAction({
                          parameters: {
                            ...eff.action.parameters,
                            webhook_method: e.target.value as WebhookMethod,
                          },
                        })
                      }
                    >
                      <option value="GET">GET</option>
                      <option value="POST">POST</option>
                      <option value="PUT">PUT</option>
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="wh-url">Webhook URL</label>
                    <input
                      id="wh-url"
                      className="input mono"
                      placeholder="http://homeassistant.local:8123/api/services/light/toggle"
                      value={eff.action.parameters.webhook_url ?? ""}
                      onChange={(e) =>
                        patchSelectedAction({
                          parameters: {
                            ...eff.action.parameters,
                            webhook_url: e.target.value,
                          },
                        })
                      }
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="wh-headers">Headers (JSON object, optional)</label>
                    <textarea
                      id="wh-headers"
                      className="input mono"
                      rows={2}
                      placeholder='{"Authorization": "Bearer ..."}'
                      value={
                        eff.action.parameters.webhook_headers
                          ? JSON.stringify(eff.action.parameters.webhook_headers)
                          : ""
                      }
                      onChange={(e) => {
                        const raw = e.target.value.trim();
                        if (!raw) {
                          patchSelectedAction({
                            parameters: {
                              ...eff.action.parameters,
                              webhook_headers: undefined,
                            },
                          });
                          return;
                        }
                        try {
                          const parsed = JSON.parse(raw) as Record<string, string>;
                          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                            patchSelectedAction({
                              parameters: {
                                ...eff.action.parameters,
                                webhook_headers: parsed,
                              },
                            });
                          }
                        } catch {
                          // Allow user to finish typing valid JSON.
                        }
                      }}
                    />
                  </div>
                  {(eff.action.parameters.webhook_method ?? "POST") !== "GET" && (
                    <div className="field">
                      <label htmlFor="wh-body">JSON Body (optional)</label>
                      <textarea
                        id="wh-body"
                        className="input mono"
                        rows={3}
                        placeholder='{"entity_id": "light.studio"}'
                        value={eff.action.parameters.webhook_body ?? ""}
                        onChange={(e) =>
                          patchSelectedAction({
                            parameters: {
                              ...eff.action.parameters,
                              webhook_body: e.target.value || undefined,
                            },
                          })
                        }
                      />
                    </div>
                  )}
                </div>
              )}

              {eff.action.type === "run_script" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div className="field">
                    <label htmlFor="script-path">Script file (.ps1, .bat, .py)</label>
                    <div className="auto-switch-row">
                      <input
                        id="script-path"
                        className="input mono"
                        placeholder="C:\Scripts\toggle-lights.ps1"
                        value={eff.action.parameters.script_path ?? ""}
                        onChange={(e) =>
                          patchSelectedAction({
                            parameters: {
                              ...eff.action.parameters,
                              script_path: e.target.value,
                            },
                          })
                        }
                      />
                      <button
                        type="button"
                        className="icon-btn sm"
                        title="Browse script file"
                        onClick={() => {
                          void invoke<string | null>("pick_script_file")
                            .then((picked) => {
                              if (picked) {
                                patchSelectedAction({
                                  parameters: {
                                    ...eff.action.parameters,
                                    script_path: picked,
                                  },
                                });
                              }
                            })
                            .catch((err) => onToast(String(err), false));
                        }}
                      >
                        <DeckIcon name="folder" size={13} />
                      </button>
                    </div>
                  </div>
                  <div className="field">
                    <label htmlFor="script-args">Arguments (optional)</label>
                    <input
                      id="script-args"
                      className="input mono"
                      placeholder="--mode quiet"
                      value={eff.action.parameters.script_args ?? ""}
                      onChange={(e) =>
                        patchSelectedAction({
                          parameters: {
                            ...eff.action.parameters,
                            script_args: e.target.value || undefined,
                          },
                        })
                      }
                    />
                  </div>
                  <p className="hint">
                    Runs silently in the background with no flashing console window. Only scripts configured on this PC can execute.
                  </p>
                </div>
              )}

              {eff.action.type === "folder" && (
                <div className="folder-box">
                  <div className="folder-meta">
                    <span>
                      {(eff.action.parameters.buttons ?? []).length} key
                      {(eff.action.parameters.buttons ?? []).length === 1
                        ? ""
                        : "s"}
                    </span>
                    <span aria-hidden="true">·</span>
                    <code>
                      {(eff.action.parameters.grid ?? { columns: 3, rows: 3 }).columns}
                      ×
                      {(eff.action.parameters.grid ?? { columns: 3, rows: 3 }).rows}
                    </code>
                  </div>
                  <p className="hint">
                    Slot (1, 1) inside the folder is automatically reserved as a Back keycap on connected decks.
                  </p>
                  <button
                    type="button"
                    className="btn primary"
                    style={{ alignSelf: "flex-start" }}
                    onClick={handleOpenFolder}
                  >
                    <DeckIcon name="folder" size={13} /> Open Folder
                  </button>
                </div>
              )}
            </div>

            <div className="group hold">
              <div className="field">
                <div className="field-label">
                  <span>Hold action</span>
                  <small>After 0.5 s</small>
                </div>
                <button
                  type="button"
                  className="selector"
                  aria-label={`Hold action, ${holdDisplayName}`}
                  aria-haspopup="dialog"
                  onClick={() => setModal("hold")}
                >
                  <StudioIcon
                    name={
                      holdChoices.find((c) => c.id === holdValue)?.icon ??
                      "info"
                    }
                  />
                  <span key={holdDisplayName}>{holdDisplayName}</span>
                  <DeckIcon name="chevron-down" />
                </button>
              </div>

              <MotionLayer>
                {modal === "hold" && (
                  <ChoiceSheet
                    title="Hold action"
                    choices={holdChoices}
                    current={holdValue}
                    placeholder="Search hold actions"
                    close={closeModal}
                    choose={(raw) => {
                      if (!raw) {
                        patchSelected({
                          secondaryAction: null,
                          secondaryActionId: null,
                        });
                      } else if (raw.startsWith("existing:")) {
                        patchSelected({
                          secondaryActionId: raw.slice("existing:".length),
                          secondaryAction: null,
                        });
                      } else {
                        const leafType = raw.slice(
                          "custom:".length,
                        ) as LeafActionType;
                        const secId =
                          eff.secondaryAction?.id ?? makeUniqueId("act");
                        patchSelected({
                          secondaryActionId: null,
                          secondaryAction: {
                            id: secId,
                            name: `${eff.label || "Key"} (Hold)`,
                            target: "windows_host",
                            enabled: true,
                            type: leafType,
                            parameters: defaultParametersForLeafType(leafType),
                          },
                        });
                      }
                      closeModal();
                    }}
                  />
                )}
              </MotionLayer>

              {eff.secondaryActionId && (
                <p className="hint">
                  Holding 0.5s triggers “
                  {workingActionsById.get(eff.secondaryActionId)?.name ||
                    "Selected action"}
                  ”.
                </p>
              )}

              {!eff.secondaryActionId && eff.secondaryAction && (
                <LeafActionParamsEditor
                  actionType={eff.secondaryAction.type as LeafActionType}
                  parameters={eff.secondaryAction.parameters}
                  contextLabel="Hold action"
                  onChange={(parameters) =>
                    patchSelected({
                      secondaryAction: {
                        ...eff.secondaryAction!,
                        parameters,
                      },
                    })
                  }
                  onBrowseExe={() => {
                    void pickExePath().then((picked) => {
                      if (!picked || !eff.secondaryAction) return;
                      patchSelected({
                        secondaryAction: {
                          ...eff.secondaryAction,
                          type: "launch_app",
                          parameters: { app_path: picked },
                        },
                      });
                    });
                  }}
                  onBrowseAudio={() => {
                    void pickAudioPath().then((picked) => {
                      if (!picked || !eff.secondaryAction) return;
                      patchSelected({
                        secondaryAction: {
                          ...eff.secondaryAction,
                          type: "soundboard",
                          parameters: {
                            ...eff.secondaryAction.parameters,
                            audio_path: picked,
                            volume: eff.secondaryAction.parameters.volume ?? 100,
                            playback_mode:
                              eff.secondaryAction.parameters.playback_mode ??
                              "overlap",
                          },
                        },
                      });
                    });
                  }}
                  onPreviewSound={(params) => void handlePreviewSound(params)}
                  onError={(msg) => onToast(msg, false)}
                />
              )}
            </div>

            <div className="group appearance">
              <h3>Appearance</h3>
              <div className="field">
                <div className="label-line-labels">
                  <span>Icon</span>
                  <label htmlFor="lbl">Label</label>
                </div>
                <div className="label-line">
                  <button
                    type="button"
                    className="icon-box"
                    aria-label="Choose icon"
                    title="Choose icon"
                    onClick={() => setModal("icon")}
                  >
                    <DeckIcon name={eff.icon} size={22} />
                    <span>
                      <DeckIcon name="pencil" size={10} />
                    </span>
                  </button>
                  <input
                    id="lbl"
                    className="input"
                    maxLength={24}
                    value={eff.label}
                    placeholder="Key label"
                    onChange={(e) => patchSelected({ label: e.target.value })}
                  />
                </div>
              </div>

              <div className="field">
                <div className="field-label">
                  <span>Key color</span>
                </div>
                <button
                  type="button"
                  className="selector"
                  aria-label="Key color"
                  aria-haspopup="dialog"
                  onClick={() => setModal("color")}
                >
                  <span
                    className="current-tint"
                    style={{ background: eff.color ?? inspectorAutoColor }}
                    aria-hidden="true"
                  />
                  <span>
                    {eff.color === null
                      ? "Automatic"
                      : eff.color.toUpperCase()}
                  </span>
                  <DeckIcon name="chevron-down" />
                </button>
              </div>

              <MotionLayer>
                {modal === "icon" && (
                  <Sheet title="Key icon" close={closeModal}>
                    <div
                      className="icon-grid"
                      role="group"
                      aria-label="Built-in icons"
                    >
                      {DECK_ICONS.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          title={item.label}
                          aria-label={item.label}
                          aria-pressed={eff.icon === item.id}
                          onClick={() => {
                            patchSelected({ icon: item.id });
                            closeModal();
                          }}
                        >
                          <DeckIcon name={item.id} size={18} />
                        </button>
                      ))}
                    </div>

                    <div className="chips">
                      {isCustomIcon && (
                        <span className="icon-preview">
                          <span className="ph">
                            <DeckIcon name={eff.icon} size={16} />
                          </span>
                          Custom Logo
                          <button
                            type="button"
                            className="icon-btn sm"
                            aria-label="Remove custom icon"
                            onClick={() =>
                              patchSelected({
                                icon:
                                  STARTER_PRESETS.find(
                                    (p) => p.targetType === eff.action.type,
                                  )?.icon ?? "zap",
                              })
                            }
                          >
                            <DeckIcon name="x" size={13} />
                          </button>
                        </span>
                      )}

                      <button
                        type="button"
                        className="chip-btn"
                        onClick={() =>
                          void extractExeIcon(
                            eff.action.parameters.app_path ?? "",
                          )
                        }
                        disabled={
                          eff.action.type !== "launch_app" ||
                          busyAction === "app"
                        }
                        title={
                          eff.action.type !== "launch_app"
                            ? "Available for Launch App actions"
                            : "Extract icon from .exe"
                        }
                      >
                        <DeckIcon name="app" size={13} />
                        {busyAction === "app"
                          ? "Extracting…"
                          : "Extract App Icon"}
                      </button>

                      <button
                        type="button"
                        className="chip-btn"
                        onClick={() => fileRef.current?.click()}
                      >
                        <DeckIcon name="upload" size={13} /> Upload Custom Icon
                      </button>
                      <input
                        ref={fileRef}
                        type="file"
                        accept="image/png,image/svg+xml,image/webp,image/jpeg"
                        hidden
                        onChange={(e) => void handleUploadCustomIcon(e)}
                      />
                    </div>
                  </Sheet>
                )}
              </MotionLayer>

              <MotionLayer>
                {modal === "color" && (
                  <KeyColorSheet
                    draft={eff}
                    automatic={inspectorAutoColor}
                    swatches={swatches}
                    onSaveSwatch={handleSaveSwatch}
                    close={closeModal}
                    apply={(nextColor) => {
                      patchSelected({ color: nextColor });
                      closeModal();
                    }}
                  />
                )}
              </MotionLayer>
            </div>
          </div>
          {footer}
        </aside>
      )}
    </div>
  );
}

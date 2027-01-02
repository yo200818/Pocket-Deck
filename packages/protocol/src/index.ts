export const PROTOCOL_VERSION = 2;
export const CONFIG_SCHEMA_VERSION = 2;
export const MAX_GRID_COLUMNS = 8;
export const MAX_GRID_ROWS = 8;
export const MAX_SEQUENCE_STEPS = 32;
export const MAX_SEQUENCE_DELAY_MS = 10000;
export const MIN_TOGGLE_STATES = 2;
export const MAX_TOGGLE_STATES = 16;
export const MAX_TOGGLE_ACTIONS_PER_STATE = 16;

export { DeckIcon } from "./DeckIcon";
export {
  extractDominantAccentFromDataUrl,
  getCachedIconAccent,
  isAutoOrNeutralColor,
  resolveBrandAccentForAction,
  sampleVibrantAccentFromRgba,
} from "./iconColor";
export {
  LAST_SEEN_VERSION_STORAGE_KEY,
  RELEASE_NOTES,
  formatVersionNotesFallback,
  getReleaseNoteForVersion,
  normalizeVersion,
  type ReleaseNoteEntry,
  type ReleaseNoteItem,
  type ReleaseNoteTag,
} from "./releaseNotes";

export type ActionTarget = "windows_host" | "client_local";

export type ActionType =
  | "host_ping"
  | "open_url"
  | "system_control"
  | "keyboard_shortcut"
  | "launch_app"
  | "type_text"
  | "text_snippet"
  | "soundboard"
  | "stop_audio"
  | "toggle"
  | "sequence"
  | "folder"
  | "obs_toggle_stream"
  | "obs_toggle_record"
  | "obs_set_scene"
  | "obs_toggle_mute"
  | "system_monitor"
  | "reactive_mic"
  | "discord_mixer"
  | "approval_relay"
  | "webhook"
  | "run_script";

export type LeafActionType = Exclude<
  ActionType,
  "sequence" | "folder" | "toggle" | "system_monitor" | "discord_mixer" | "approval_relay"
>;

export type MonitorMetricKind =
  | "cpu"
  | "ram"
  | "gpu"
  | "disk"
  | "network"
  | "battery"
  | "system"
  | "clock";

export type WebhookMethod = "GET" | "POST" | "PUT";

export type MediaControlCommand = "play_pause" | "next" | "prev" | "stop";

export type AudioPlaybackMode = "overlap" | "restart";

export type SystemControlKind =
  | "volume_up"
  | "volume_down"
  | "mute_toggle"
  | "mic_mute"
  | "media_play_pause"
  | "media_next"
  | "media_prev"
  | "media_stop";

export interface SequenceStepAction {
  type: LeafActionType;
  parameters: ActionParameters;
}

export interface SequenceStep {
  action: SequenceStepAction;
  delay_ms: number;
}

export interface ToggleStateItem {
  label: string;
  icon?: string | null;
  color?: string | null;
  actions: SequenceStepAction[];
}

export interface ActionParameters {
  url?: string;
  control?: SystemControlKind;
  shortcut?: string;
  app_path?: string;
  text?: string;
  press_enter?: boolean;
  audio_path?: string;
  volume?: number;
  playback_mode?: AudioPlaybackMode;
  states?: ToggleStateItem[];
  scene_name?: string;
  input_name?: string;
  steps?: SequenceStep[];
  grid?: GridConfig;
  buttons?: ButtonItem[];
  monitor_metric?: MonitorMetricKind;
  webhook_url?: string;
  webhook_method?: WebhookMethod;
  webhook_headers?: Record<string, string>;
  webhook_body?: string;
  script_path?: string;
  script_args?: string;
}

export interface ActionConfig {
  id: string;
  name: string;
  target: ActionTarget;
  enabled: boolean;
  type: ActionType;
  parameters: ActionParameters;
}

export interface GridConfig {
  columns: number;
  rows: number;
}

export interface ButtonItem {
  id: string;
  label: string;
  icon: string | null;
  color: string | null;
  row: number;
  col: number;
  action_id: string | null;
  secondary_action_id?: string | null;
}

export interface Page {
  id: string;
  name: string;
  grid: GridConfig;
  buttons: ButtonItem[];
}

export interface Profile {
  id: string;
  name: string;
  auto_switch_exe?: string | null;
  pages: Page[];
}

export interface DeckConfig {
  schema_version: number;
  revision: number;
  active_profile_id: string;
  profiles: Profile[];
  actions: ActionConfig[];
}

export type MessageType =
  | "PAIR_REQUEST"
  | "PAIR_RESULT"
  | "SPAKE2_INIT"
  | "SPAKE2_CHALLENGE"
  | "SPAKE2_FINISH"
  | "CONFIG_SNAPSHOT"
  | "CONFIG_PATCH"
  | "SYNC_CHECK"
  | "ACTION_REQUEST"
  | "ACTION_RESULT"
  | "PING"
  | "PONG"
  | "HOST_STATE"
  | "BUTTON_STATE"
  | "ACTIVE_APP_THEME"
  | "SYSTEM_TELEMETRY"
  | "MIC_LEVEL"
  | "AUDIO_MIXER_STATE"
  | "REQUEST_AUDIO_MIXER"
  | "SET_APP_VOLUME"
  | "SET_APP_MUTE"
  | "SET_MASTER_VOLUME"
  | "SET_DEFAULT_AUDIO_DEVICE"
  | "MEDIA_CONTROL"
  | "DISCORD_MIXER_STATE"
  | "REQUEST_DISCORD_MIXER"
  | "SET_DISCORD_USER_VOLUME"
  | "SET_DISCORD_USER_MUTE"
  | "APPROVAL_REQUEST"
  | "APPROVAL_RESPONSE"
  | "APPROVAL_RESOLVED"
  | "ERROR";

export interface ProtocolEnvelope<T = unknown> {
  protocol_version: number;
  revision: number;
  message_id: string;
  type: MessageType;
  in_reply_to?: string;
  payload: T;
}

export interface ConfigSnapshotPayload {
  config: DeckConfig;
}

export type PatchOperation =
  | { op: "set_active_profile"; profile_id: string }
  | { op: "upsert_profile"; profile: Profile; index: number }
  | { op: "remove_profile"; profile_id: string }
  | { op: "rename_profile"; profile_id: string; name: string }
  | {
      op: "set_profile_auto_switch";
      profile_id: string;
      auto_switch_exe: string | null;
    }
  | { op: "upsert_page"; profile_id: string; page: Page; index: number }
  | { op: "remove_page"; profile_id: string; page_id: string }
  | {
      op: "update_page_meta";
      profile_id: string;
      page_id: string;
      name: string;
      grid: GridConfig;
    }
  | { op: "upsert_button"; profile_id: string; page_id: string; button: ButtonItem }
  | {
      op: "remove_button";
      profile_id: string;
      page_id: string;
      button_id: string;
    }
  | { op: "upsert_action"; action: ActionConfig }
  | { op: "remove_action"; action_id: string };

export interface ConfigPatchPayload {
  base_revision: number;
  revision: number;
  operations: PatchOperation[];
}

export interface SyncCheckRequestPayload {
  last_revision: number;
  force_snapshot?: boolean;
}

export interface SyncCheckResponsePayload {
  up_to_date: boolean;
  current_revision: number;
}

export interface PairRequestPayload {
  pin?: string;
  qr_token?: string;
  device_token?: string;
  device_id?: string;
  device_name?: string;
}

export interface Spake2InitPayload {
  msg_a_b64: string;
  device_name?: string;
}

export interface Spake2ChallengePayload {
  session_id: string;
  msg_b_b64: string;
  host_mac_b64: string;
  pc_id: string;
  pc_name: string;
  host_public_key_sha256: string;
}

export interface Spake2FinishPayload {
  session_id: string;
  client_mac_b64: string;
  device_name?: string;
}

export interface DiscoveredDesktop {
  service?: string;
  pcId: string;
  pcName: string;
  ip: string;
  port: number;
  version: string;
  tls?: boolean;
  publicKeySha256?: string | null;
}

export interface PairResultPayload {
  paired: boolean;
  device_id?: string | null;
  device_token?: string | null;
  device_name?: string | null;
  pc_id?: string | null;
  pc_name?: string | null;
  host_public_key_sha256?: string | null;
  security_version?: number | null;
  code?: string | null;
  message: string;
}

export interface ActionRequestPayload {
  button_id: string;
  action_id: string;
  source_revision: number;
  device_token: string;
}

export type ActionStatus = "succeeded" | "failed" | "rejected";

export interface ActionResultPayload {
  request_message_id: string;
  button_id: string;
  action_id: string;
  status: ActionStatus;
  code?: string | null;
  message: string;
  deduplicated: boolean;
}

export interface ObsLiveState {
  connected: boolean;
  streaming: boolean;
  recording: boolean;
  current_scene?: string | null;
  muted_inputs: Record<string, boolean>;
}

export type ButtonVisualState = "idle" | "active" | "live" | "muted";

export interface ButtonStateEntry {
  button_id: string;
  state: ButtonVisualState;
  detail?: string | null;
  toggle_index?: number | null;
  playing?: boolean | null;
}

export interface ButtonStatePayload {
  states: ButtonStateEntry[];
  obs?: ObsLiveState | null;
}

export interface HostStatePayload {
  mic_muted?: boolean | null;
  obs?: ObsLiveState | null;
}

export interface ActiveAppThemePayload {
  appName: string;
  exeName: string;
  accentHex: string;
  secondaryHex: string;
  bgTintHex: string;
}

export interface DiskDriveTelemetry {
  name: string;
  mountPoint: string;
  totalGb: number;
  usedGb: number;
  freeGb: number;
  percent: number;
}

export interface NetworkAdapterTelemetry {
  name: string;
  upKbps: number;
  downKbps: number;
  active: boolean;
}

export interface SystemTelemetryPayload {
  cpuPercent: number;
  ramUsedGb: number;
  ramTotalGb: number;
  ramPercent: number;
  gpuPercent: number | null;
  diskPercent: number;
  networkUpKbps: number;
  networkDownKbps: number;
  uptimeSeconds: number;
  cpuPerCore?: number[];
  cpuClockMhz?: number | null;
  cpuTempC?: number | null;
  gpuVramUsedMb?: number | null;
  gpuVramTotalMb?: number | null;
  gpuClockMhz?: number | null;
  gpuTempC?: number | null;
  ramAvailableGb?: number;
  diskReadKbps?: number;
  diskWriteKbps?: number;
  disks?: DiskDriveTelemetry[];
  networkAdapters?: NetworkAdapterTelemetry[];
  batteryPercent?: number | null;
  batteryCharging?: boolean | null;
  powerPluggedIn?: boolean | null;
}

export interface MicLevelPayload {
  level: number;
  peak: number;
  muted: boolean;
  speaking: boolean;
  deviceName?: string | null;
}

export interface PerUserAudioParticipant {
  provider: string;
  userId: string;
  displayName: string;
  volumePercent: number;
  muted: boolean;
  deafened: boolean;
  speaking: boolean;
}

export interface DiscordMixerStatePayload {
  connected: boolean;
  authorized: boolean;
  fallbackMode: boolean;
  statusMessage: string;
  channelName?: string | null;
  participants: PerUserAudioParticipant[];
}

export interface RequestDiscordMixerPayload {
  open: boolean;
}

export interface SetDiscordUserVolumePayload {
  provider: string;
  userId: string;
  volumePercent: number;
}

export interface SetDiscordUserMutePayload {
  provider: string;
  userId: string;
  muted: boolean;
  deafened?: boolean;
}

export type ApprovalKind =
  | "pairing"
  | "script"
  | "macro"
  | "config_import"
  | "integration"
  | "toast"
  | "uac_notice";

export type ApprovalDecision = "approve" | "deny" | "dismiss";

export interface ApprovalRequestPayload {
  requestId: string;
  sourceApp: string;
  title: string;
  detail?: string | null;
  kind: ApprovalKind;
  timestampEpochMs: number;
  expiresAtEpochMs: number;
  elevatedOnly: boolean;
}

export interface ApprovalResponsePayload {
  requestId: string;
  decision: ApprovalDecision;
}

export interface ApprovalResolvedPayload {
  requestId: string;
  outcome: "approved" | "denied" | "dismissed" | "expired" | "answered_on_pc";
  message?: string | null;
}

export interface AudioSessionInfo {
  id: string;
  name: string;
  exeName: string;
  pid: number;
  volume: number;
  muted: boolean;
}

export interface MediaTrackInfo {
  title: string;
  artist: string;
  album?: string | null;
  appName?: string | null;
  isPlaying: boolean;
}

export type AudioDataFlow = "render" | "capture";

export interface AudioDeviceInfo {
  id: string;
  name: string;
  isDefault: boolean;
}

export interface AudioMixerStatePayload {
  masterVolume: number;
  masterMuted: boolean;
  micVolume: number;
  micMuted: boolean;
  sessions: AudioSessionInfo[];
  outputDevices?: AudioDeviceInfo[];
  inputDevices?: AudioDeviceInfo[];
  media?: MediaTrackInfo | null;
}

export interface SetDefaultAudioDevicePayload {
  deviceId: string;
  dataFlow: AudioDataFlow;
}

export interface RequestAudioMixerPayload {
  open: boolean;
}

export interface SetAppVolumePayload {
  id?: string;
  pid?: number;
  volume: number;
}

export interface SetAppMutePayload {
  id?: string;
  pid?: number;
  muted: boolean;
}

export interface SetMasterVolumePayload {
  target?: "output" | "mic";
  volume?: number;
  muted?: boolean;
}

export interface MediaControlPayload {
  command: MediaControlCommand;
}

export interface ErrorPayload {
  code: string;
  message: string;
}

export interface DeckIconDefinition {
  id: string;
  label: string;
}

export const DECK_ICONS: readonly DeckIconDefinition[] = [
  { id: "globe", label: "Web" },
  { id: "app", label: "App" },
  { id: "keyboard", label: "Shortcut" },
  { id: "type", label: "Text" },
  { id: "play", label: "Play" },
  { id: "next", label: "Next" },
  { id: "prev", label: "Previous" },
  { id: "volume", label: "Volume" },
  { id: "mute", label: "Mute" },
  { id: "mic", label: "Mic" },
  { id: "camera", label: "Camera" },
  { id: "monitor", label: "Monitor" },
  { id: "music", label: "Music" },
  { id: "terminal", label: "Terminal" },
  { id: "folder", label: "Folder" },
  { id: "mail", label: "Mail" },
  { id: "message", label: "Message" },
  { id: "zap", label: "Zap" },
  { id: "star", label: "Star" },
  { id: "home", label: "Home" },
  { id: "sliders", label: "Sliders" },
  { id: "power", label: "Power" },
  { id: "lock", label: "Lock" },
  { id: "moon", label: "Moon" },
  { id: "code", label: "Code" },
  { id: "film", label: "Film" },
  { id: "live", label: "Live" },
  { id: "record", label: "Record" },
  { id: "scissors", label: "Cut" },
  { id: "coffee", label: "Break" },
  { id: "layers", label: "Layers" },
  { id: "file", label: "File" },
  { id: "repeat", label: "Toggle" },
  { id: "stop", label: "Stop Audio" },
  { id: "activity", label: "Monitor" },
  { id: "cpu", label: "CPU" },
  { id: "clock", label: "Clock" },
  { id: "webhook", label: "Webhook" },
  { id: "script", label: "Script" },
  { id: "wand", label: "Auto-Page" },
  { id: "shield", label: "Approval" },
  { id: "users", label: "Voice Mixer" },
  { id: "battery", label: "Battery" },
] as const;

export const MONITOR_METRIC_OPTIONS: readonly {
  value: MonitorMetricKind;
  label: string;
}[] = [
  { value: "cpu", label: "CPU Usage" },
  { value: "ram", label: "RAM Usage" },
  { value: "gpu", label: "GPU Usage" },
  { value: "disk", label: "Storage / Disk" },
  { value: "network", label: "Network Speed" },
  { value: "battery", label: "Battery / Power" },
  { value: "system", label: "System Overview" },
  { value: "clock", label: "Digital Clock" },
] as const;

export const DECK_COLORS: readonly string[] = [
  "#FF453A",
  "#FF9F0A",
  "#FFD60A",
  "#30D158",
  "#64D2FF",
  "#0A84FF",
  "#5865F2",
  "#AEAEB2",
] as const;

export const SYSTEM_CONTROL_OPTIONS: readonly {
  value: SystemControlKind;
  label: string;
}[] = [
  { value: "volume_up", label: "Volume Up" },
  { value: "volume_down", label: "Volume Down" },
  { value: "mute_toggle", label: "Speaker Mute" },
  { value: "mic_mute", label: "Mic Mute / Unmute" },
  { value: "media_play_pause", label: "Play / Pause Media" },
  { value: "media_next", label: "Next Track" },
  { value: "media_prev", label: "Previous Track" },
  { value: "media_stop", label: "Stop Media" },
] as const;

/**
 * Formats a throughput rate in KB/s with consistent units across Desktop and Client.
 */
export function formatKbps(kbps: number): string {
  const safe = Number.isFinite(kbps) && kbps > 0 ? kbps : 0;
  if (safe >= 1024) return `${(safe / 1024).toFixed(1)} MB/s`;
  return `${Math.round(safe)} KB/s`;
}

/**
 * Applies a validated CONFIG_PATCH onto a candidate copy of DeckConfig.
 * Returns null if the base_revision does not match or a target parent is missing,
 * signaling the client to request a full CONFIG_SNAPSHOT.
 */
export function applyConfigPatch(
  current: DeckConfig,
  patch: ConfigPatchPayload,
): DeckConfig | null {
  if (current.revision !== patch.base_revision) {
    return null;
  }
  if (patch.revision !== patch.base_revision + 1) {
    return null;
  }

  const next: DeckConfig = structuredClone(current);

  for (const op of patch.operations) {
    switch (op.op) {
      case "set_active_profile":
        next.active_profile_id = op.profile_id;
        break;
      case "upsert_profile": {
        const idx = next.profiles.findIndex((p) => p.id === op.profile.id);
        if (idx >= 0) {
          next.profiles[idx] = op.profile;
        } else {
          const insertAt = Math.min(Math.max(0, op.index), next.profiles.length);
          next.profiles.splice(insertAt, 0, op.profile);
        }
        break;
      }
      case "remove_profile":
        next.profiles = next.profiles.filter((p) => p.id !== op.profile_id);
        break;
      case "rename_profile": {
        const profile = next.profiles.find((p) => p.id === op.profile_id);
        if (!profile) return null;
        profile.name = op.name;
        break;
      }
      case "set_profile_auto_switch": {
        const profile = next.profiles.find((p) => p.id === op.profile_id);
        if (!profile) return null;
        profile.auto_switch_exe = op.auto_switch_exe;
        break;
      }
      case "upsert_page": {
        const profile = next.profiles.find((p) => p.id === op.profile_id);
        if (!profile) return null;
        const idx = profile.pages.findIndex((pg) => pg.id === op.page.id);
        if (idx >= 0) {
          profile.pages[idx] = op.page;
        } else {
          const insertAt = Math.min(Math.max(0, op.index), profile.pages.length);
          profile.pages.splice(insertAt, 0, op.page);
        }
        break;
      }
      case "remove_page": {
        const profile = next.profiles.find((p) => p.id === op.profile_id);
        if (!profile) return null;
        profile.pages = profile.pages.filter((pg) => pg.id !== op.page_id);
        break;
      }
      case "update_page_meta": {
        const profile = next.profiles.find((p) => p.id === op.profile_id);
        const page = profile?.pages.find((pg) => pg.id === op.page_id);
        if (!page) return null;
        page.name = op.name;
        page.grid = op.grid;
        break;
      }
      case "upsert_button": {
        const profile = next.profiles.find((p) => p.id === op.profile_id);
        const page = profile?.pages.find((pg) => pg.id === op.page_id);
        if (!page) return null;
        const idx = page.buttons.findIndex((b) => b.id === op.button.id);
        if (idx >= 0) {
          page.buttons[idx] = op.button;
        } else {
          page.buttons.push(op.button);
        }
        break;
      }
      case "remove_button": {
        const profile = next.profiles.find((p) => p.id === op.profile_id);
        const page = profile?.pages.find((pg) => pg.id === op.page_id);
        if (!page) return null;
        page.buttons = page.buttons.filter((b) => b.id !== op.button_id);
        break;
      }
      case "upsert_action": {
        const idx = next.actions.findIndex((a) => a.id === op.action.id);
        if (idx >= 0) {
          next.actions[idx] = op.action;
        } else {
          next.actions.push(op.action);
        }
        break;
      }
      case "remove_action":
        next.actions = next.actions.filter((a) => a.id !== op.action_id);
        break;
    }
  }

  next.revision = patch.revision;
  return next;
}

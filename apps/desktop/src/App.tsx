import { useCallback, useEffect, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import {
  DeckIcon,
  LAST_SEEN_VERSION_STORAGE_KEY,
  normalizeVersion,
  type ActiveAppThemePayload,
  type DeckConfig,
} from "@pocketdeck/protocol";
import { AutoPageModal, type GeneratePageResult } from "./components/AutoPageModal";
import { DeckEditor, type ImportProfileResult } from "./components/DeckEditor";
import {
  PairingPanel,
  type PairedDeviceInfo,
  type PairingInfo,
} from "./components/PairingPanel";
import { WhatsNewModal } from "./components/WhatsNewModal";
import { MotionLayer } from "./components/StudioMotion";
import { AppearanceSwitch, StudioMark } from "./components/StudioUI";
import { PhonePreviewDialog } from "./components/PhonePreviewDialog";

declare const __APP_VERSION__: string;

interface StudioSettings {
  auto_create_page_for_new_apps: boolean;
}

interface ServerStatus {
  status: "starting" | "running" | "stopped" | "error";
  bind_address: string;
  lan_ip: string;
  lan_url: string;
  active_clients: number;
  protocol_version: number;
  revision: number;
  error: string | null;
}

interface ObsStatusSnapshot {
  connected: boolean;
  url: string;
  port: number;
  has_password: boolean;
  password: string;
  enabled: boolean;
  last_error: string | null;
  streaming: boolean;
  recording: boolean;
  current_scene: string | null;
}

const INITIAL_OBS_STATUS: ObsStatusSnapshot = {
  connected: false,
  url: "ws://127.0.0.1:4455",
  port: 4455,
  has_password: false,
  password: "",
  enabled: true,
  last_error: null,
  streaming: false,
  recording: false,
  current_scene: null,
};

const INITIAL_STATUS: ServerStatus = {
  status: "starting",
  bind_address: "0.0.0.0:9420",
  lan_ip: "127.0.0.1",
  lan_url: "https://127.0.0.1:9420/deck",
  active_clients: 0,
  protocol_version: 2,
  revision: 1,
  error: null,
};

export function App() {
  const [serverStatus, setServerStatus] =
    useState<ServerStatus>(INITIAL_STATUS);
  const [config, setConfig] = useState<DeckConfig | null>(null);
  const [pairingInfo, setPairingInfo] = useState<PairingInfo | null>(null);
  const [pairedDevices, setPairedDevices] = useState<PairedDeviceInfo[]>([]);
  const [busyPin, setBusyPin] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [pairOpen, setPairOpen] = useState(false);
  const [obsOpen, setObsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [autoPageOpen, setAutoPageOpen] = useState(false);
  const [phonePreviewOpen, setPhonePreviewOpen] = useState(false);
  const [hasPendingEdits, setHasPendingEdits] = useState(false);
  const [whatsNewOpen, setWhatsNewOpen] = useState(false);
  const [appVersion, setAppVersion] = useState<string>(() =>
    typeof __APP_VERSION__ === "string"
      ? normalizeVersion(__APP_VERSION__)
      : "1.4.0",
  );
  const checkedWhatsNewRef = useRef(false);
  const [activeTheme, setActiveTheme] = useState<ActiveAppThemePayload | null>(null);
  const [studioSettings, setStudioSettings] = useState<StudioSettings>({
    auto_create_page_for_new_apps: false,
  });
  const [obsStatus, setObsStatus] = useState<ObsStatusSnapshot>(INITIAL_OBS_STATUS);
  const [obsPortInput, setObsPortInput] = useState<string>("4455");
  const [obsPasswordInput, setObsPasswordInput] = useState<string>("");
  const [obsEnabledInput, setObsEnabledInput] = useState<boolean>(true);
  const [savingObs, setSavingObs] = useState(false);
  const [checking, setChecking] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [availableUpdate, setAvailableUpdate] = useState<Update | null>(null);
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<number | null>(null);
  const [toastMsg, setToastMsg] = useState<{
    msg: string;
    tone: "ok" | "error" | "progress";
    t: number;
    sticky?: boolean;
    actionLabel?: string;
    onAction?: () => void;
    dismissible?: boolean;
  } | null>(null);

  const toastTimerRef = useRef<number | null>(null);
  const pendingUpdateRef = useRef<Update | null>(null);
  const checkingRef = useRef(false);

  const clearToastTimer = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
  }, []);

  const dismissToast = useCallback(() => {
    clearToastTimer();
    setToastMsg(null);
  }, [clearToastTimer]);

  const toast = useCallback(
    (
      msg: string,
      okOrOptions:
        | boolean
        | {
            tone?: "ok" | "error" | "progress";
            sticky?: boolean;
            durationMs?: number;
            actionLabel?: string;
            onAction?: () => void;
            dismissible?: boolean;
          } = true,
    ) => {
      clearToastTimer();
      const opts =
        typeof okOrOptions === "boolean"
          ? { tone: okOrOptions ? ("ok" as const) : ("error" as const) }
          : okOrOptions;
      setToastMsg({
        msg,
        tone: opts.tone ?? "ok",
        t: Date.now(),
        sticky: opts.sticky,
        actionLabel: opts.actionLabel,
        onAction: opts.onAction,
        dismissible: opts.dismissible,
      });
      if (!opts.sticky) {
        toastTimerRef.current = window.setTimeout(() => {
          setToastMsg(null);
        }, opts.durationMs ?? 2600);
      }
    },
    [clearToastTimer],
  );

  const refreshState = useCallback(async () => {
    try {
      const [nextStatus, nextConfig, nextPairing, nextDevices, nextObs, nextTheme, nextSettings] =
        await Promise.all([
          invoke<ServerStatus>("get_server_status"),
          invoke<DeckConfig>("get_config"),
          invoke<PairingInfo>("get_pairing_info"),
          invoke<PairedDeviceInfo[]>("list_paired_devices"),
          invoke<ObsStatusSnapshot>("get_obs_status"),
          invoke<ActiveAppThemePayload | null>("get_active_app_theme").catch(() => null),
          invoke<StudioSettings>("get_studio_settings").catch(() => ({
            auto_create_page_for_new_apps: false,
          })),
        ]);
      setServerStatus(nextStatus);
      setConfig(nextConfig);
      setPairingInfo(nextPairing);
      setPairedDevices(nextDevices);
      setObsStatus(nextObs);
      setActiveTheme(nextTheme);
      setStudioSettings(nextSettings);
      setObsPortInput(String(nextObs.port));
      setObsPasswordInput(nextObs.password);
      setObsEnabledInput(nextObs.enabled);
    } catch {
      // Browser preview without Tauri runtime falls back cleanly.
    }
  }, []);

  useEffect(() => {
    void refreshState();

    void getVersion()
      .then((ver) => {
        if (ver) setAppVersion(normalizeVersion(ver));
      })
      .catch(() => {
        // Browser preview fallback keeps __APP_VERSION__.
      });

    const unlistenStatus = listen<ServerStatus>(
      "server-status-changed",
      (event) => {
        setServerStatus(event.payload);
      },
    );
    const unlistenConfig = listen<DeckConfig>("config-changed", (event) => {
      setConfig(event.payload);
    });
    const unlistenPairing = listen<PairingInfo>(
      "pairing-info-changed",
      (event) => {
        setPairingInfo(event.payload);
      },
    );
    const unlistenDevices = listen<PairedDeviceInfo[]>(
      "paired-devices-changed",
      (event) => {
        setPairedDevices(event.payload);
      },
    );
    const unlistenObs = listen<ObsStatusSnapshot>(
      "obs-status-changed",
      (event) => {
        setObsStatus(event.payload);
      },
    );
    const unlistenTheme = listen<ActiveAppThemePayload>(
      "active-app-theme-changed",
      (event) => {
        setActiveTheme(event.payload);
      },
    );

    const intervalId = window.setInterval(() => {
      void invoke<ServerStatus>("get_server_status")
        .then(setServerStatus)
        .catch(() => {});
    }, 2000);

    return () => {
      window.clearInterval(intervalId);
      clearToastTimer();
      if (pendingUpdateRef.current) {
        void pendingUpdateRef.current.close().catch(() => {});
        pendingUpdateRef.current = null;
      }
      void unlistenStatus.then((unlisten) => unlisten());
      void unlistenConfig.then((unlisten) => unlisten());
      void unlistenPairing.then((unlisten) => unlisten());
      void unlistenDevices.then((unlisten) => unlisten());
      void unlistenObs.then((unlisten) => unlisten());
      void unlistenTheme.then((unlisten) => unlisten());
    };
  }, [clearToastTimer, refreshState]);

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
    if (checkedWhatsNewRef.current || !config) return;
    checkedWhatsNewRef.current = true;
    const current = normalizeVersion(appVersion);
    let lastSeen: string | null = null;
    try {
      lastSeen = window.localStorage.getItem(LAST_SEEN_VERSION_STORAGE_KEY);
    } catch {
      return;
    }
    if (!lastSeen) {
      const hasExistingData =
        config.revision > 1 ||
        config.profiles.length > 1 ||
        pairedDevices.length > 0;
      if (!hasExistingData) {
        // First-time install with default empty deck: record version quietly.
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
  }, [appVersion, config, pairedDevices.length]);

  useEffect(() => {
    if (!pairOpen && !obsOpen && !settingsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPairOpen(false);
        setObsOpen(false);
        setSettingsOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [obsOpen, pairOpen, settingsOpen]);

  const handleRegeneratePin = async () => {
    setBusyPin(true);
    try {
      const next = await invoke<PairingInfo>("regenerate_pairing_pin");
      setPairingInfo(next);
      toast("Generated new 6-digit pairing PIN");
    } catch (err) {
      toast(`PIN rotation failed: ${String(err)}`, false);
    } finally {
      setBusyPin(false);
    }
  };

  const handleRevokeDevice = async (deviceId: string) => {
    const dev = pairedDevices.find((d) => d.device_id === deviceId);
    setRevokingId(deviceId);
    try {
      await invoke<boolean>("revoke_paired_device", { deviceId });
      const updated = await invoke<PairedDeviceInfo[]>("list_paired_devices");
      setPairedDevices(updated);
      toast(`Revoked ${dev?.device_name ?? "device"}`);
    } catch (err) {
      toast(`Revoke failed: ${String(err)}`, false);
    } finally {
      setRevokingId(null);
    }
  };

  const handleConfigUpdated = useCallback(
    (next: DeckConfig, notice?: string) => {
      setConfig(next);
      setServerStatus((prev) => ({ ...prev, revision: next.revision }));
      if (notice) toast(notice, true);
    },
    [toast],
  );

  const handleExportProfile = useCallback(
    async (profileId: string, profileName: string) => {
      try {
        const exportedPath = await invoke<string | null>("export_profile", {
          profileId,
        });
        if (exportedPath) {
          toast(`Exported "${profileName}"`);
        }
      } catch (err) {
        toast(`Export failed: ${String(err)}`, false);
      }
    },
    [toast],
  );

  const handleImportProfile = useCallback(async (): Promise<ImportProfileResult | null> => {
    try {
      const res = await invoke<ImportProfileResult | null>("import_profile");
      if (res) {
        handleConfigUpdated(
          res.config,
          `Imported "${res.profile_name}" · synced to devices`,
        );
      }
      return res;
    } catch (err) {
      toast(`Import failed: ${String(err)}`, false);
      return null;
    }
  }, [handleConfigUpdated, toast]);

  const handleInstallUpdate = useCallback(
    async (update: Update) => {
      if (installingUpdate) return;
      setInstallingUpdate(true);
      setUpdateProgress(0);
      let downloaded = 0;
      let contentLength = 0;

      toast(`Downloading v${update.version}…`, {
        tone: "progress",
        sticky: true,
      });

      try {
        await update.downloadAndInstall((event) => {
          if (event.event === "Started") {
            contentLength = event.data.contentLength ?? 0;
            downloaded = 0;
            setUpdateProgress(0);
          } else if (event.event === "Progress") {
            downloaded += event.data.chunkLength;
            if (contentLength > 0) {
              const pct = Math.min(
                100,
                Math.round((downloaded / contentLength) * 100),
              );
              setUpdateProgress(pct);
              toast(`Downloading v${update.version}… ${pct}%`, {
                tone: "progress",
                sticky: true,
              });
            }
          } else if (event.event === "Finished") {
            setUpdateProgress(100);
            toast(`Installing v${update.version} & restarting…`, {
              tone: "progress",
              sticky: true,
            });
          }
        });
        if (pendingUpdateRef.current === update) {
          pendingUpdateRef.current = null;
        }
        setAvailableUpdate(null);
        await relaunch();
      } catch (err) {
        toast(`Update failed: ${String(err)}`, {
          tone: "error",
          durationMs: 4500,
        });
      } finally {
        setInstallingUpdate(false);
        setUpdateProgress(null);
      }
    },
    [installingUpdate, toast],
  );

  const checkForDesktopUpdates = useCallback(
    async (manual: boolean) => {
      if (checkingRef.current || installingUpdate) return;
      checkingRef.current = true;
      if (manual) {
        setChecking(true);
        toast("Checking for updates…", {
          tone: "progress",
          sticky: true,
        });
      }

      try {
        const update = await check({ timeout: 15000 });
        if (update) {
          if (
            pendingUpdateRef.current &&
            pendingUpdateRef.current !== update &&
            pendingUpdateRef.current.version !== update.version
          ) {
            const previous = pendingUpdateRef.current;
            void previous.close().catch(() => {});
          }
          pendingUpdateRef.current = update;
          setAvailableUpdate(update);
          setUpdateBannerDismissed(false);
          if (manual) {
            dismissToast();
          }
        } else {
          if (pendingUpdateRef.current) {
            const previous = pendingUpdateRef.current;
            pendingUpdateRef.current = null;
            void previous.close().catch(() => {});
          }
          setAvailableUpdate(null);
          if (manual) {
            toast("PocketDeck Studio is up to date", {
              tone: "ok",
              durationMs: 3000,
            });
          }
        }
      } catch (err) {
        if (manual) {
          const message = err instanceof Error ? err.message : String(err);
          toast(`Update check failed: ${message}`, {
            tone: "error",
            durationMs: 4500,
          });
        }
      } finally {
        checkingRef.current = false;
        if (manual) {
          setChecking(false);
        }
      }
    },
    [dismissToast, installingUpdate, toast],
  );

  const handleCheckUpdates = () => {
    void checkForDesktopUpdates(true);
  };

  useEffect(() => {
    const startupTimer = window.setTimeout(() => {
      void checkForDesktopUpdates(false);
    }, 2500);
    const periodicTimer = window.setInterval(() => {
      void checkForDesktopUpdates(false);
    }, 6 * 60 * 60 * 1000);
    return () => {
      window.clearTimeout(startupTimer);
      window.clearInterval(periodicTimer);
    };
  }, [checkForDesktopUpdates]);

  const handleSaveObsSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedPort = Number(obsPortInput);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      toast("OBS port must be between 1 and 65535", false);
      return;
    }
    setSavingObs(true);
    try {
      const next = await invoke<ObsStatusSnapshot>("save_obs_settings", {
        port: parsedPort,
        password: obsPasswordInput,
        enabled: obsEnabledInput,
      });
      setObsStatus(next);
      toast(
        obsEnabledInput
          ? `Saved OBS WebSocket settings (${next.url})`
          : "Disabled OBS WebSocket connection",
      );
    } catch (err) {
      toast(`OBS settings failed: ${String(err)}`, false);
    } finally {
      setSavingObs(false);
    }
  };

  const handleToggleAutoCreate = async (nextVal: boolean) => {
    const nextSettings = {
      ...studioSettings,
      auto_create_page_for_new_apps: nextVal,
    };
    setStudioSettings(nextSettings);
    try {
      const saved = await invoke<StudioSettings>("save_studio_settings", {
        settings: nextSettings,
      });
      setStudioSettings(saved);
      toast(
        nextVal
          ? "Auto-Create Page for new apps enabled"
          : "Auto-Create Page for new apps disabled",
      );
    } catch (err) {
      toast(`Settings save failed: ${String(err)}`, false);
    }
  };

  const handleCopyDiagnosticLog = async () => {
    try {
      const text = await invoke<string>("read_diagnostic_log");
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      toast("Copied diagnostic log to clipboard");
    } catch (err) {
      toast(`Failed to copy diagnostic log: ${String(err)}`, false);
    }
  };

  const handleAutoPageGenerated = (res: GeneratePageResult, appName: string) => {
    handleConfigUpdated(
      res.config,
      `Generated "${appName}" page · synced to devices`,
    );
  };

  const hostEndpoint = `${serverStatus.lan_ip}:9420`;
  const serverLabel =
    serverStatus.status === "running"
      ? "Server online"
      : serverStatus.status === "starting"
        ? "Starting Server"
        : serverStatus.status === "error"
          ? "Server Error"
          : "Server Stopped";
  const hasConnected = serverStatus.active_clients > 0;
  const activeProfileObj = config
    ? config.profiles.find((p) => p.id === config.active_profile_id) ??
      config.profiles[0]
    : null;

  return (
    <div
      className="app"
      style={
        activeTheme
          ? ({ "--active-app-accent": activeTheme.accentHex } as React.CSSProperties)
          : undefined
      }
    >
      <header className="topbar">
        <div className="brand">
          <StudioMark />
          <span className="brand-title">
            PocketDeck <span>Studio</span>
          </span>
          <span className="divider" />
          <button
            type="button"
            className="server"
            title={`${serverLabel} · ${hostEndpoint}`}
            aria-label={`${serverLabel}, ${hostEndpoint}. Open Devices and pairing`}
            onClick={() => {
              setObsOpen(false);
              setSettingsOpen(false);
              setPairOpen((open) => !open);
            }}
          >
            <span
              className="live-dot"
              data-status={serverStatus.status}
              aria-hidden="true"
            />
            <span className="server-label">{serverLabel}</span>
            <code>{hostEndpoint}</code>
          </button>
        </div>

        <div className="top-actions">
          {activeTheme && (
            <span
              className="active-app-chip"
              title={`Active app theme: ${activeTheme.appName} (${activeTheme.accentHex})`}
            >
              <span
                className="swatch-dot"
                style={{ background: activeTheme.accentHex }}
                aria-hidden="true"
              />
              {activeTheme.appName}
            </span>
          )}

          <button
            type="button"
            className="pill-btn"
            onClick={() => {
              if (hasPendingEdits) {
                toast("Save or discard your edits before generating another page.", false);
                return;
              }
              setObsOpen(false);
              setPairOpen(false);
              setSettingsOpen(false);
              setAutoPageOpen(true);
            }}
            aria-label="Generate page"
            title="Auto-generate a ready-to-edit page for any running or installed app"
          >
            <DeckIcon name="wand" size={14} />
            <span className="wide-label">Generate page</span>
          </button>

          <button
            type="button"
            className="pill-btn demo-phone"
            disabled={!config}
            title="Preview the last saved deck on a phone"
            aria-label="Phone preview"
            onClick={() => {
              setObsOpen(false);
              setPairOpen(false);
              setSettingsOpen(false);
              setPhonePreviewOpen(true);
            }}
          >
            <svg
              width="17"
              height="17"
              viewBox="0 0 24 24"
              stroke="currentColor"
              fill="none"
              strokeWidth="1.8"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <rect x="6" y="2" width="12" height="20" rx="3" />
              <path d="M11 18h2" />
            </svg>
            <span className="wide-label">Phone preview</span>
          </button>

          <button
            type="button"
            className="pill-btn"
            aria-label={`Devices ${pairedDevices.length}, pair and manage`}
            aria-expanded={pairOpen}
            aria-haspopup="dialog"
            onClick={() => {
              setObsOpen(false);
              setSettingsOpen(false);
              setPairOpen((open) => !open);
            }}
          >
            <span className="ph-wrap">
              <DeckIcon name="phone" size={14} />
              {hasConnected && <span className="conn" aria-hidden="true" />}
            </span>
            <span className="wide-label">Devices</span>{" "}
            <span className="count">{pairedDevices.length}</span>
            {hasConnected && (
              <span className="sr-only">, a device is connected</span>
            )}
          </button>

          <span aria-hidden="true" className="tool-divider" />

          <AppearanceSwitch />

          <button
            type="button"
            className="icon-btn"
            aria-expanded={settingsOpen}
            aria-haspopup="dialog"
            aria-label="Studio settings"
            title="Studio Settings"
            onClick={() => {
              setObsOpen(false);
              setPairOpen(false);
              setSettingsOpen((open) => !open);
            }}
          >
            <DeckIcon name="settings" size={16} />
          </button>

          <button
            type="button"
            className="icon-btn"
            onClick={() => void handleCheckUpdates()}
            disabled={checking || installingUpdate}
            aria-label="Check for updates"
            title="Check Updates"
          >
            {checking || installingUpdate ? (
              <span className="spinner" aria-hidden="true" />
            ) : (
              <DeckIcon name="download" size={16} />
            )}
          </button>
        </div>
      </header>

      <MotionLayer>
        {settingsOpen && (
          <>
            <div className="scrim" onClick={() => setSettingsOpen(false)} />
            <div
              className="popover obs-popover settings-popover"
              role="dialog"
              aria-label="PocketDeck Studio Settings"
            >
              <div className="pop-head">
                <h2>Studio Settings</h2>
                <button
                  type="button"
                  className="icon-btn sm"
                  onClick={() => setSettingsOpen(false)}
                  aria-label="Close Studio settings"
                >
                  <DeckIcon name="x" size={14} />
                </button>
              </div>
              <div className="settings-section">
                <div className="settings-section-label">General</div>
                <label className="obs-toggle">
                  <input
                    type="checkbox"
                    checked={studioSettings.auto_create_page_for_new_apps}
                    onChange={(e) => void handleToggleAutoCreate(e.target.checked)}
                  />
                  <span>Auto-Create Page for New Apps</span>
                </label>
                <p className="hint" style={{ margin: 0 }}>
                  Automatically creates a basic deck profile with smart shortcuts,
                  app icon, and brand color when you open an app with no profile yet.
                </p>
              </div>

              <div className="settings-section">
                <div className="settings-section-label">Integrations</div>
                <button
                  type="button"
                  className="btn2 settings-menu-btn"
                  onClick={() => {
                    setSettingsOpen(false);
                    setPairOpen(false);
                    setObsOpen(true);
                  }}
                >
                  <DeckIcon name="live" size={14} />
                  OBS WebSocket Settings…
                </button>
              </div>

              <div className="settings-section">
                <div className="settings-section-label">Updates &amp; Release Notes</div>
                <button
                  type="button"
                  className="btn2 settings-menu-btn"
                  onClick={() => {
                    setSettingsOpen(false);
                    setWhatsNewOpen(true);
                  }}
                >
                  <DeckIcon name="sparkles" size={14} />
                  What&apos;s New (v{appVersion})
                </button>
                <button
                  type="button"
                  className="btn2 settings-menu-btn"
                  disabled={checking || installingUpdate}
                  onClick={() => {
                    setSettingsOpen(false);
                    void handleCheckUpdates();
                  }}
                >
                  {checking ? (
                    <span className="spinner" aria-hidden="true" />
                  ) : (
                    <DeckIcon name="download" size={14} />
                  )}
                  {checking ? "Checking…" : "Check for Updates"}
                </button>
              </div>

              <details className="settings-dev-details">
                <summary>Diagnostics &amp; Developer Tools</summary>
                <div className="settings-dev-body">
                  <button
                    type="button"
                    className="btn2 settings-menu-btn"
                    onClick={() => void handleCopyDiagnosticLog()}
                  >
                    <DeckIcon name="copy" size={14} />
                    Copy Diagnostic Log
                  </button>
                  <div className="settings-dev-row">
                    <button
                      type="button"
                      className="btn2"
                      onClick={() => {
                        void invoke("send_test_approval_prompt", { elevatedOnly: false })
                          .then(() => toast("Sent approval prompt to connected phones"))
                          .catch((err) => toast(`Approval test failed: ${String(err)}`, false));
                      }}
                    >
                      <DeckIcon name="shield" size={13} />
                      Test Approval Relay
                    </button>
                    <button
                      type="button"
                      className="btn2"
                      onClick={() => {
                        void invoke("send_test_approval_prompt", { elevatedOnly: true })
                          .then(() => toast("Sent UAC notice alert to connected phones"))
                          .catch((err) => toast(`Notice failed: ${String(err)}`, false));
                      }}
                    >
                      <DeckIcon name="alert" size={13} />
                      Test UAC Notice
                    </button>
                  </div>
                </div>
              </details>
            </div>
          </>
        )}
      </MotionLayer>

      <MotionLayer>
        {autoPageOpen && activeProfileObj && (
          <AutoPageModal
            activeProfileId={activeProfileObj.id}
            activeProfileName={activeProfileObj.name}
            onClose={() => setAutoPageOpen(false)}
            onGenerated={handleAutoPageGenerated}
            onError={(msg) => toast(msg, false)}
          />
        )}
      </MotionLayer>

      <MotionLayer>
        {phonePreviewOpen && config && (
          <PhonePreviewDialog
            config={config}
            close={() => setPhonePreviewOpen(false)}
          />
        )}
      </MotionLayer>

      {serverStatus.error && (
        <div className="error-banner" role="alert">
          Server error: {serverStatus.error}
        </div>
      )}

      {availableUpdate && !updateBannerDismissed && (
        <div
          className="update-available-banner"
          role="status"
          aria-live="polite"
        >
          <div className="update-available-copy">
            <span className="update-available-dot" aria-hidden="true" />
            <div className="update-available-text">
              <strong>Update Available — v{normalizeVersion(availableUpdate.version)}</strong>
              <span>
                {installingUpdate
                  ? updateProgress !== null
                    ? `Downloading update… ${updateProgress}%`
                    : "Downloading & installing update…"
                  : `You are running v${appVersion}. Ready to install.`}
              </span>
            </div>
          </div>
          {installingUpdate && updateProgress !== null && (
            <div className="update-available-progress" aria-hidden="true">
              <div style={{ width: `${updateProgress}%` }} />
            </div>
          )}
          <div className="update-available-actions">
            <button
              type="button"
              className="update-btn-primary"
              disabled={installingUpdate}
              onClick={() => void handleInstallUpdate(availableUpdate)}
            >
              {installingUpdate && (
                <span className="spinner dark" aria-hidden="true" />
              )}
              {installingUpdate ? "Updating…" : "Download / Update Now"}
            </button>
            <button
              type="button"
              className="update-btn-later"
              disabled={installingUpdate}
              onClick={() => setUpdateBannerDismissed(true)}
            >
              Later
            </button>
          </div>
        </div>
      )}

      <MotionLayer>
        {obsOpen && (
          <>
            <div className="scrim" onClick={() => setObsOpen(false)} />
            <div
              className="popover obs-popover"
              role="dialog"
              aria-label="OBS Studio WebSocket Settings"
            >
              <div className="pop-head">
                <div className="obs-head-left">
                  <button
                    type="button"
                    className="icon-btn sm"
                    onClick={() => {
                      setObsOpen(false);
                      setSettingsOpen(true);
                    }}
                    aria-label="Back to Studio settings"
                    title="Back to Settings"
                  >
                    <DeckIcon name="arrow-left" size={14} />
                  </button>
                  <h2>OBS Studio WebSocket v5</h2>
                </div>
                <button
                  type="button"
                  className="icon-btn sm"
                  onClick={() => setObsOpen(false)}
                  aria-label="Close OBS settings"
                >
                  <DeckIcon name="x" size={14} />
                </button>
              </div>
              <div className="obs-status-row">
                <span
                  className="obs-dot"
                  data-state={
                    !obsStatus.enabled
                      ? "off"
                      : obsStatus.streaming || obsStatus.recording
                        ? "live"
                        : obsStatus.connected
                          ? "connected"
                          : "waiting"
                  }
                  aria-hidden="true"
                />
                <span className="obs-status-text">
                  {!obsStatus.enabled
                    ? "OBS integration disabled"
                    : obsStatus.connected
                      ? `Connected · ${obsStatus.current_scene ?? "Ready"}`
                      : obsStatus.last_error || `Waiting for OBS on ${obsStatus.url}`}
                </span>
              </div>

              <form className="obs-form" onSubmit={(e) => void handleSaveObsSettings(e)}>
                <label className="obs-toggle">
                  <input
                    type="checkbox"
                    checked={obsEnabledInput}
                    onChange={(e) => setObsEnabledInput(e.target.checked)}
                  />
                  <span>Connect automatically to OBS Studio</span>
                </label>

                <div className="field">
                  <label htmlFor="obs-port">WebSocket Port (127.0.0.1)</label>
                  <input
                    id="obs-port"
                    type="number"
                    className="input mono"
                    min={1}
                    max={65535}
                    value={obsPortInput}
                    onChange={(e) => setObsPortInput(e.target.value)}
                  />
                </div>

                <div className="field">
                  <label htmlFor="obs-pass">WebSocket Password (optional)</label>
                  <input
                    id="obs-pass"
                    type="password"
                    className="input mono"
                    placeholder="Leave blank if auth disabled in OBS"
                    value={obsPasswordInput}
                    onChange={(e) => setObsPasswordInput(e.target.value)}
                  />
                </div>

                <button
                  type="submit"
                  className="btn primary"
                  disabled={savingObs}
                  style={{ alignSelf: "flex-end" }}
                >
                  {savingObs && <span className="spinner dark" aria-hidden="true" />}
                  {savingObs ? "Saving…" : "Save & Reconnect"}
                </button>
              </form>
            </div>
          </>
        )}
      </MotionLayer>

      <MotionLayer>
        {pairOpen && (
          <PairingPanel
            pairingInfo={pairingInfo}
            lanUrl={serverStatus.lan_url}
            activeClients={serverStatus.active_clients}
            pairedDevices={pairedDevices}
            busyPin={busyPin}
            revokingId={revokingId}
            onRegeneratePin={handleRegeneratePin}
            onRevokeDevice={handleRevokeDevice}
            onClose={() => setPairOpen(false)}
          />
        )}
      </MotionLayer>

      {config ? (
        <DeckEditor
          config={config}
          deviceCount={serverStatus.active_clients}
          onPendingChange={setHasPendingEdits}
          onConfigUpdated={handleConfigUpdated}
          onExportProfile={handleExportProfile}
          onImportProfile={handleImportProfile}
          onToast={toast}
        />
      ) : (
        <div className="insp-empty">
          <div className="glyph-box">
            <span className="spinner" aria-hidden="true" />
          </div>
          <b>Loading PocketDeck Studio…</b>
          Waiting for Tauri host runtime to load configuration.
        </div>
      )}

      <MotionLayer>
        {whatsNewOpen && (
          <WhatsNewModal
            currentVersion={appVersion}
            onDismiss={handleDismissWhatsNew}
          />
        )}
      </MotionLayer>

      <MotionLayer>
        {toastMsg && (
          <div
            className="toast"
            role="status"
            data-tone={toastMsg.tone}
            key={toastMsg.tone === "progress" ? "progress" : toastMsg.t}
          >
            {toastMsg.tone === "progress" ? (
              <span className="spinner" aria-hidden="true" />
            ) : (
              <span>
                <DeckIcon
                  name={toastMsg.tone === "ok" ? "check" : "alert"}
                  size={14}
                  style={{
                    color: toastMsg.tone === "ok" ? "#30d158" : "#ff8a82",
                  }}
                />
              </span>
            )}
            <span>{toastMsg.msg}</span>
            {toastMsg.actionLabel && toastMsg.onAction && (
              <button
                type="button"
                className="toast-action"
                onClick={toastMsg.onAction}
                disabled={installingUpdate}
              >
                {toastMsg.actionLabel}
              </button>
            )}
            {toastMsg.dismissible && (
              <button
                type="button"
                className="icon-btn sm toast-dismiss"
                onClick={() => {
                  if (pendingUpdateRef.current) {
                    void pendingUpdateRef.current.close().catch(() => {});
                    pendingUpdateRef.current = null;
                  }
                  dismissToast();
                }}
                aria-label="Dismiss update notification"
              >
                <DeckIcon name="x" size={12} />
              </button>
            )}
          </div>
        )}
      </MotionLayer>
    </div>
  );
}

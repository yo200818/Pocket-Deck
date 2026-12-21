import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { DeckIcon, type DeckConfig } from "@pocketdeck/protocol";

export interface RunningAppInfo {
  exeName: string;
  fullPath: string;
  displayName: string;
  accentHex: string;
  templateKind: string;
}

export interface GeneratePageResult {
  config: DeckConfig;
  profileId: string;
  pageId: string;
}

interface AutoPageModalProps {
  activeProfileId: string;
  activeProfileName: string;
  onClose: () => void;
  onGenerated: (res: GeneratePageResult, appName: string) => void;
  onError: (msg: string) => void;
}

const APP_CATEGORY_BY_EXE: Record<string, string> = {
  "antigravity.exe": "IDE",
  "code.exe": "IDE",
  "code - insiders.exe": "IDE",
  "cursor.exe": "IDE",
  "windsurf.exe": "IDE",
  "devenv.exe": "IDE",
  "idea64.exe": "IDE",
  "pycharm64.exe": "IDE",
  "webstorm64.exe": "IDE",
  "clion64.exe": "IDE",
  "goland64.exe": "IDE",
  "rider64.exe": "IDE",
  "rubymine64.exe": "IDE",
  "phpstorm64.exe": "IDE",
  "datagrip64.exe": "IDE",
  "chrome.exe": "Browser",
  "msedge.exe": "Browser",
  "firefox.exe": "Browser",
  "brave.exe": "Browser",
  "opera.exe": "Browser",
  "opera_gx.exe": "Browser",
  "vivaldi.exe": "Browser",
  "arc.exe": "Browser",
  "discord.exe": "Chat",
  "discordptb.exe": "Chat",
  "discordcanary.exe": "Chat",
  "whatsapp.exe": "Chat",
  "whatsapp.root.exe": "Chat",
  "whatsapp.root": "Chat",
  "slack.exe": "Chat",
  "teams.exe": "Chat",
  "ms-teams.exe": "Chat",
  "telegram.exe": "Chat",
  "spotify.exe": "Media",
  "vlc.exe": "Media",
  "wmplayer.exe": "Media",
  "microsoft.media.player.exe": "Media",
  "youtube music.exe": "Media",
  "youtube-music.exe": "Media",
  "ytmdesktop.exe": "Media",
  "pear-desktop.exe": "Media",
  "audacity.exe": "Media",
  "obs64.exe": "Streaming",
  "obs32.exe": "Streaming",
  "streamlabs obs.exe": "Streaming",
  "explorer.exe": "System",
  "windowsterminal.exe": "System",
  "powershell.exe": "System",
  "pwsh.exe": "System",
  "cmd.exe": "System",
  "taskmgr.exe": "System",
  "notepad.exe": "System",
  "notepad++.exe": "System",
  "calc.exe": "System",
  "calculatorapp.exe": "System",
};

function resolveAppCategory(app: RunningAppInfo): string | null {
  const exe = app.exeName.trim().toLowerCase();
  if (APP_CATEGORY_BY_EXE[exe]) {
    return APP_CATEGORY_BY_EXE[exe];
  }
  switch (app.templateKind.trim().toLowerCase()) {
    case "vs code":
      return "IDE";
    case "browser":
      return "Browser";
    case "discord":
    case "whatsapp":
      return "Chat";
    case "spotify":
      return "Media";
    case "obs studio":
      return "Streaming";
    case "generic":
    case "":
      return null;
    default:
      return null;
  }
}

export function AutoPageModal({
  activeProfileId,
  activeProfileName,
  onClose,
  onGenerated,
  onError,
}: AutoPageModalProps) {
  const [apps, setApps] = useState<RunningAppInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [createNewProfile, setCreateNewProfile] = useState(true);

  useEffect(() => {
    let active = true;
    void invoke<RunningAppInfo[]>("list_running_apps")
      .then((list) => {
        if (active) setApps(list);
      })
      .catch((err) => {
        if (active) onError(`Could not list running apps: ${String(err)}`);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [onError]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const handleGenerate = async (exePath: string, displayName: string) => {
    setBusyPath(exePath);
    try {
      const res = await invoke<GeneratePageResult>("generate_basic_page", {
        exePath,
        targetProfileId: createNewProfile ? null : activeProfileId,
        createNewProfile,
      });
      onGenerated(res, displayName);
      onClose();
    } catch (err) {
      onError(`Page generator failed: ${String(err)}`);
    } finally {
      setBusyPath(null);
    }
  };

  const handleBrowse = async () => {
    try {
      const picked = await invoke<string | null>("pick_executable");
      if (!picked) return;
      const file = picked.split(/[\\/]/).pop() ?? picked;
      const name = file.replace(/\.exe$/i, "");
      await handleGenerate(picked, name);
    } catch (err) {
      onError(`Browse failed: ${String(err)}`);
    }
  };

  return (
    <>
      <div className="scrim" onClick={onClose} />
      <div
        className="popover auto-page-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Generate Basic Page for Any App"
      >
        <div className="pop-head">
          <h2>Generate Basic Page</h2>
          <button
            type="button"
            className="icon-btn sm"
            onClick={onClose}
            aria-label="Close generator"
          >
            <DeckIcon name="x" size={14} />
          </button>
        </div>

        <p className="hint" style={{ marginTop: 0 }}>
          Auto-builds a ready-to-edit page with smart shortcuts, extracted app icon,
          and dominant brand accent color.
        </p>

        <div className="auto-page-mode">
          <label className="obs-toggle">
            <input
              type="radio"
              name="gen-mode"
              checked={createNewProfile}
              onChange={() => setCreateNewProfile(true)}
            />
            <span>Create new profile (auto-switches on focus)</span>
          </label>
          <label className="obs-toggle">
            <input
              type="radio"
              name="gen-mode"
              checked={!createNewProfile}
              onChange={() => setCreateNewProfile(false)}
            />
            <span>Add page to &ldquo;{activeProfileName}&rdquo;</span>
          </label>
        </div>

        <div className="auto-page-list" role="list" aria-label="Running applications">
          {loading ? (
            <>
              <div className="skeleton-status" role="status" aria-live="polite">
                <span className="spinner" aria-hidden="true" />
                <span>Scanning open Windows apps…</span>
              </div>
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="skeleton-row" aria-hidden="true">
                  <span className="skeleton skeleton-line" />
                  <span className="skeleton skeleton-line short" />
                </div>
              ))}
            </>
          ) : apps.length === 0 ? (
            <p className="hint" style={{ padding: "12px 4px" }}>
              No windowed apps found. Browse for any .exe below.
            </p>
          ) : (
            apps.map((app) => {
              const category = resolveAppCategory(app);
              return (
                <button
                  key={app.fullPath}
                  type="button"
                  className="auto-page-row dropdown-item"
                  role="listitem"
                  disabled={busyPath !== null}
                  onClick={() => void handleGenerate(app.fullPath, app.displayName)}
                >
                  <span
                    className="swatch-dot"
                    style={{ background: app.accentHex }}
                    aria-hidden="true"
                  />
                  <span className="auto-page-meta">
                    <strong>{app.displayName}</strong>
                    <small>{app.exeName}</small>
                  </span>
                  {category && (
                    <span className="auto-page-badge">{category}</span>
                  )}
                  {busyPath === app.fullPath && (
                    <span className="auto-page-badge" style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                      <span className="spinner" style={{ width: 11, height: 11 }} aria-hidden="true" />
                      Building…
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>

        <div className="auto-page-footer">
          <button
            type="button"
            className="btn2"
            disabled={busyPath !== null}
            onClick={() => void handleBrowse()}
          >
            <DeckIcon name="folder" size={13} />
            Browse .exe…
          </button>
          <button type="button" className="btn2" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </>
  );
}

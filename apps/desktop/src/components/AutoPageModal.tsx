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
            <p className="hint" style={{ padding: "12px 4px" }}>
              Scanning open Windows apps…
            </p>
          ) : apps.length === 0 ? (
            <p className="hint" style={{ padding: "12px 4px" }}>
              No windowed apps found. Browse for any .exe below.
            </p>
          ) : (
            apps.map((app) => (
              <button
                key={app.fullPath}
                type="button"
                className="auto-page-row"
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
                <span className="auto-page-badge">{app.templateKind}</span>
                {busyPath === app.fullPath && (
                  <span className="auto-page-badge">Building…</span>
                )}
              </button>
            ))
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

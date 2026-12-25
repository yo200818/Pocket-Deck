import { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  DeckIcon,
  isAutoOrNeutralColor,
  resolveBrandAccentForAction,
  type ActionConfig,
  type ButtonItem,
  type DeckConfig,
} from "@pocketdeck/protocol";

interface PhonePreviewDialogProps {
  config: DeckConfig;
  close: () => void;
}

/**
 * Interactive preview of the last saved DeckConfig inside Studio's native
 * phone preview dialog. Does not send any commands to the host PC.
 */
export function PhonePreviewDialog({ config, close }: PhonePreviewDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const profile =
    config.profiles.find((p) => p.id === config.active_profile_id) ??
    config.profiles[0];

  const [pageIndex, setPageIndex] = useState(0);
  const [folderStack, setFolderStack] = useState<string[]>([]);
  const [previewDark, setPreviewDark] = useState(false);
  const [lastTapped, setLastTapped] = useState<string | null>(null);
  const tapTimerRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => {
      if (tapTimerRef.current !== null) window.clearTimeout(tapTimerRef.current);
      if (dialog.open) dialog.close();
    };
  }, []);

  const actionsById = useMemo(() => {
    const map = new Map<string, ActionConfig>();
    for (const a of config.actions) map.set(a.id, a);
    return map;
  }, [config.actions]);

  const safePageIdx = profile
    ? Math.min(pageIndex, Math.max(0, profile.pages.length - 1))
    : 0;
  const page = profile?.pages[safePageIdx];

  const activeFolder = useMemo(() => {
    if (folderStack.length === 0) return null;
    const action = actionsById.get(folderStack[folderStack.length - 1]);
    return action?.type === "folder" ? action : null;
  }, [actionsById, folderStack]);

  const grid = activeFolder
    ? activeFolder.parameters.grid ?? { columns: 3, rows: 3 }
    : page?.grid ?? { columns: 3, rows: 3 };
  const buttons: ButtonItem[] = activeFolder
    ? activeFolder.parameters.buttons ?? []
    : page?.buttons ?? [];

  const handleSimulatedTap = (label: string) => {
    setLastTapped(label);
    if (tapTimerRef.current !== null) window.clearTimeout(tapTimerRef.current);
    tapTimerRef.current = window.setTimeout(() => setLastTapped(null), 1100);
  };

  return (
    <dialog
      ref={dialogRef}
      className="demo-screen"
      aria-label="Phone preview"
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div className="phone-preview-head">
        <strong>Phone preview</strong>
        <span className="phone-preview-controls">
          <button
            type="button"
            className="phone-preview-theme"
            aria-label={
              previewDark ? "Switch preview to light" : "Switch preview to dark"
            }
            onClick={() => setPreviewDark((prev) => !prev)}
          >
            {previewDark ? "Light" : "Dark"}
          </button>
          <button
            type="button"
            title="Close"
            aria-label="Close preview"
            onClick={close}
          >
            ×
          </button>
        </span>
      </div>

      <div
        className={`phone-preview-viewport${previewDark ? " is-dark" : ""}`}
      >
        <div className="phone-preview-bar">
          <span className="phone-preview-title">
            {activeFolder ? (
              <button
                type="button"
                className="phone-preview-back"
                onClick={() => setFolderStack((s) => s.slice(0, -1))}
              >
                <DeckIcon name="arrow-left" size={14} />
                {activeFolder.name}
              </button>
            ) : (
              <>
                <span className="phone-preview-profile">
                  {profile?.name ?? "Deck"}
                </span>
                <span aria-hidden="true">/</span>
                <strong>{page?.name ?? "Main"}</strong>
              </>
            )}
          </span>
          {!activeFolder && profile && profile.pages.length > 1 && (
            <span className="phone-preview-pager">
              <button
                type="button"
                aria-label="Previous page"
                disabled={safePageIdx <= 0}
                onClick={() => setPageIndex((i) => Math.max(0, i - 1))}
              >
                ‹
              </button>
              <span>
                {safePageIdx + 1}/{profile.pages.length}
              </span>
              <button
                type="button"
                aria-label="Next page"
                disabled={safePageIdx >= profile.pages.length - 1}
                onClick={() =>
                  setPageIndex((i) =>
                    Math.min(profile.pages.length - 1, i + 1),
                  )
                }
              >
                ›
              </button>
            </span>
          )}
        </div>

        <div className="phone-preview-stage">
          <div
            className="phone-preview-tray"
            style={{
              gridTemplateColumns: `repeat(${grid.columns}, minmax(0, 1fr))`,
              gridTemplateRows: `repeat(${grid.rows}, minmax(0, 1fr))`,
            }}
          >
            {Array.from({ length: grid.columns * grid.rows }, (_, idx) => {
              const r = Math.floor(idx / grid.columns);
              const c = idx % grid.columns;
              if (activeFolder && r === 0 && c === 0) {
                return (
                  <button
                    key="back"
                    type="button"
                    className="phone-preview-key"
                    onClick={() => setFolderStack((s) => s.slice(0, -1))}
                  >
                    <DeckIcon name="arrow-left" size={20} />
                    <span>Back</span>
                  </button>
                );
              }
              const btn = buttons.find((b) => b.row === r && b.col === c);
              if (!btn) {
                return (
                  <div
                    key={`${r}-${c}`}
                    className="phone-preview-empty"
                    aria-hidden="true"
                  />
                );
              }
              const action = btn.action_id
                ? actionsById.get(btn.action_id)
                : undefined;
              const manual = !isAutoOrNeutralColor(btn.color);
              const color = manual
                ? btn.color!
                : resolveBrandAccentForAction(action) ?? "#8e8e93";
              return (
                <button
                  key={btn.id}
                  type="button"
                  className={`phone-preview-key${
                    lastTapped === btn.id ? " is-hit" : ""
                  }`}
                  data-tint={manual ? "manual" : "auto"}
                  style={{ "--c": color } as React.CSSProperties}
                  onClick={() => {
                    if (action?.type === "folder") {
                      setFolderStack((s) => [...s, action.id]);
                    } else {
                      handleSimulatedTap(btn.id);
                    }
                  }}
                >
                  <DeckIcon name={btn.icon} size={22} />
                  <span>{btn.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <p>
        {lastTapped
          ? "Simulated tap · Saved layout"
          : "Saved layout · Simulated controls"}
      </p>
    </dialog>
  );
}

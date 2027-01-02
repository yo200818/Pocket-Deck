import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import {
  RELEASE_NOTES,
  normalizeVersion,
  type Page,
} from "@pocketdeck/protocol";
import {
  formatPairingError,
  getPairingNoticeKind,
  parseHostInput,
  type useDeckSocket,
} from "../hooks/useDeckSocket";
import type { useWakeLock } from "../hooks/useWakeLock";
import {
  AndroidIcon,
  AndroidMark,
  prefersReducedMotion,
  revealTheme,
  useAndroidMotion,
  type AndroidIconName,
  type AndroidRoute,
} from "./AndroidMotion";

export type AndroidGridPreset = "3x5" | "3x4" | "4x6";

export interface AndroidUpdateState {
  checking: boolean;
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
  available: {
    version: string;
    notes?: string;
    releaseNotes?: string;
    url: string;
  } | null;
}

export interface AndroidShellProps {
  socket: ReturnType<typeof useDeckSocket>;
  wake: ReturnType<typeof useWakeLock>;
  version: string;
  settings: boolean;
  mixer: boolean;
  fullscreen: boolean;
  grid: AndroidGridPreset;
  dynamic: boolean;
  haptic: boolean;
  pin: string;
  address: string;
  name: string;
  manual: boolean;
  profile: string;
  page: string;
  pages: Page[];
  pageIndex: number;
  folder?: string;
  goUp: () => void;
  goHome?: () => void;
  selectPage: (index: number, dir?: number) => void;
  navigate: (route: "deck" | "mixer" | "settings") => void;
  toggleFullscreen: () => void;
  setGrid: (preset: AndroidGridPreset) => void;
  setDynamic: () => void;
  setHaptic: () => void;
  changePin: (next: string) => void;
  changeAddress: (next: string) => void;
  changeName: (next: string) => void;
  setManual: (open: boolean) => void;
  feedback: (ms?: number) => void;
  whatsNew: boolean;
  showNews: () => void;
  dismissNews: () => void;
  peekOpen: boolean;
  update: AndroidUpdateState;
  checkUpdate: () => void;
  startUpdate: () => void;
  dismissUpdate: () => void;
  themeStyle?: CSSProperties;
  children: ReactNode;
}

const ANDROID_THEME_KEY = "pocketdeck:android_theme";

export function AndroidSwitch({
  icon,
  label,
  detail,
  on,
  toggle,
  disabled = false,
}: {
  icon: AndroidIconName;
  label: string;
  detail: string;
  on: boolean;
  toggle: (e: React.MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
}) {
  return (
    <button
      className="pd-setting"
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={on}
      disabled={disabled}
      onClick={toggle}
    >
      <AndroidIcon name={icon} />
      <span className="pd-copy">
        <strong>{label}</strong>
        <small>{detail}</small>
      </span>
      <span className="pd-track" aria-hidden="true">
        <i />
      </span>
    </button>
  );
}

export function AndroidSheetHost({ children }: { children: ReactNode }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const open = Boolean(children);
  const [state, setState] = useState<{
    children: ReactNode;
    open: boolean;
    version: number;
  }>({ children, open, version: 0 });

  if (open !== state.open || (open && state.children !== children)) {
    setState({
      children: open ? children : state.children,
      open,
      version: state.version + Number(open && !state.open),
    });
  }

  useLayoutEffect(() => {
    if (open) return;
    const dialog = hostRef.current?.querySelector("dialog");
    if (!dialog) return;
    dialog.close();
    const finish = () =>
      setState((prev) => (prev.open ? prev : { ...prev, children: null }));
    if (prefersReducedMotion()) {
      finish();
      return;
    }
    const timer = window.setTimeout(finish, 175);
    return () => window.clearTimeout(timer);
  }, [open]);

  return (
    <div ref={hostRef} key={state.version} inert={!open}>
      {children || state.children}
    </div>
  );
}

export function AndroidSheet({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const headingId = useId();

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  return (
    <dialog
      className="pd-sheet"
      ref={dialogRef}
      aria-labelledby={headingId}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="pd-sheet-inner" key={title}>
        <div className="pd-line">
          <h2 id={headingId}>{title}</h2>
          <button
            className="pd-icon"
            type="button"
            aria-label="Close"
            onClick={close}
          >
            <AndroidIcon name="close" />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}

function PinCodeInput({
  value,
  change,
  retry,
}: {
  value: string;
  change: (next: string) => void;
  retry: boolean;
}) {
  const [caret, setCaret] = useState(value.length);

  return (
    <div className="pd-code">
      <input
        id="pd-pin"
        type="text"
        inputMode="numeric"
        pattern="[0-9]{6}"
        autoComplete="one-time-code"
        required
        value={value}
        maxLength={6}
        aria-label="6-digit pairing PIN"
        aria-describedby="pd-hint"
        enterKeyHint="next"
        onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
        onFocus={(e) => setCaret(e.currentTarget.selectionStart ?? value.length)}
        onClick={(e) => {
          const input = e.currentTarget;
          if (retry) {
            input.select();
            setCaret(0);
            return;
          }
          const rect = input.getBoundingClientRect();
          const idx = e.detail
            ? Math.min(
                value.length,
                Math.max(0, Math.floor(((e.clientX - rect.x) / rect.width) * 6)),
              )
            : value.length;
          input.setSelectionRange(idx, Math.min(value.length, idx + 1));
          setCaret(idx);
        }}
        onPaste={(e) => {
          const digits = e.clipboardData
            .getData("text")
            .replace(/\D/g, "")
            .slice(0, 6);
          if (digits) {
            e.preventDefault();
            change(digits);
            setCaret(digits.length);
          }
        }}
        onChange={(e) => {
          const digits = e.target.value.replace(/\D/g, "").slice(0, 6);
          change(digits);
          setCaret(e.target.selectionStart ?? digits.length);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            document.getElementById("pd-device")?.focus();
          }
        }}
      />
      {Array.from({ length: 6 }, (_, idx) => (
        <span
          key={idx}
          aria-hidden="true"
          className={idx === Math.min(caret, 5) ? "pd-caret" : ""}
        >
          {value[idx] ? <b key={value[idx]}>{value[idx]}</b> : <i />}
        </span>
      ))}
    </div>
  );
}

function UpdateControls({ p }: { p: AndroidShellProps }) {
  const u = p.update;
  const busy =
    u.checking || u.phase === "downloading" || u.phase === "installing";
  return (
    <div className="pd-update">
      {(u.statusMessage || u.available) && (
        <div
          className="pd-update-status"
          data-error={u.phase === "error"}
          role="status"
        >
          {u.statusMessage || `Update available · v${u.available?.version}`}
          {u.available && u.phase === "available" && (
            <p>{u.available.releaseNotes || u.available.notes}</p>
          )}
        </div>
      )}
      {u.phase === "downloading" && (
        <div className="pd-line">
          <progress aria-label="Update progress" max={100} value={u.progress} />
          {u.progress}%
        </div>
      )}
      {u.available && !busy && (
        <button className="pd-primary" type="button" onClick={p.startUpdate}>
          {u.phase === "permission_required"
            ? "Allow installation"
            : u.phase === "ready"
              ? "Install now"
              : `Update to v${u.available.version}`}
        </button>
      )}
      <button
        className="pd-action"
        type="button"
        disabled={busy}
        onClick={p.checkUpdate}
      >
        {u.checking ? (
          <i className="pd-busy" />
        ) : (
          <AndroidIcon name="refresh" size={19} />
        )}
        {u.checking ? "Checking…" : "Check for updates"}
      </button>
    </div>
  );
}

function AndroidSettings({
  p,
  switchPC,
  dark,
  toggleDark,
}: {
  p: AndroidShellProps;
  switchPC: () => void;
  dark: boolean;
  toggleDark: (e: React.MouseEvent<HTMLButtonElement>) => void;
}) {
  const { socket, wake, grid } = p;
  const connected =
    socket.connectionState === "connected" && socket.pairingState === "paired";
  const hostName =
    socket.savedHost?.pcName || socket.hostAddress || "No PC paired";
  const [cols, rows] = grid.split("x");

  return (
    <div className="pd-content pd-settings">
      <section>
        <h2>Display &amp; controls</h2>
        <div className="pd-panel">
          <div className="pd-layout">
            <div className="pd-line">
              <strong>Grid layout</strong>
              <small aria-live="polite">
                {rows} × {cols} in landscape
              </small>
            </div>
            <div
              className="pd-options"
              role="radiogroup"
              aria-label="Grid layout"
            >
              {(["3x5", "3x4", "4x6"] as const).map((preset, idx) => {
                const [c, r] = preset.split("x").map(Number);
                const selected = preset === grid;
                return (
                  <button
                    key={preset}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    tabIndex={selected ? 0 : -1}
                    aria-label={`${c} by ${r} portrait, ${r} by ${c} landscape`}
                    onClick={() => {
                      if (!selected) p.setGrid(preset);
                    }}
                    onKeyDown={(e) => {
                      const delta = ["ArrowRight", "ArrowDown"].includes(e.key)
                        ? 1
                        : ["ArrowLeft", "ArrowUp"].includes(e.key)
                          ? -1
                          : 0;
                      if (!delta) return;
                      e.preventDefault();
                      e.stopPropagation();
                      const buttons =
                        e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
                          "button",
                        );
                      const next = buttons?.[(idx + delta + 3) % 3];
                      next?.focus();
                      next?.click();
                    }}
                  >
                    <svg
                      className="pd-grid"
                      viewBox={`0 0 ${c * 6 - 1} ${r * 6 - 1}`}
                      aria-hidden="true"
                    >
                      {Array.from({ length: c * r }, (_, cellIdx) => (
                        <rect
                          key={cellIdx}
                          style={{
                            animationDelay: `${((cellIdx % c) + Math.floor(cellIdx / c)) * 21}ms`,
                          }}
                          x={(cellIdx % c) * 6}
                          y={Math.floor(cellIdx / c) * 6}
                          width="4.6"
                          height="4.6"
                          rx="1.15"
                          fill="currentColor"
                        />
                      ))}
                    </svg>
                    {c} × {r}
                  </button>
                );
              })}
            </div>
          </div>

          <AndroidSwitch
            icon="moon"
            label="Dark theme"
            detail="Use dark surfaces throughout the app"
            on={dark}
            toggle={toggleDark}
          />
          <AndroidSwitch
            icon="palette"
            label="Dynamic app accent"
            detail="Tint the deck to match the active PC app"
            on={p.dynamic}
            toggle={p.setDynamic}
          />
          <AndroidSwitch
            icon="sound"
            label="Haptic feedback"
            detail="Vibrate on tap and hold"
            on={p.haptic}
            toggle={p.setHaptic}
          />
          <AndroidSwitch
            icon="sun"
            label="Keep screen awake"
            detail={
              wake.supported
                ? wake.active
                  ? "Screen will stay on"
                  : wake.enabled
                    ? "While connected to your PC"
                    : "Use system timeout"
                : "Unavailable on this device"
            }
            on={wake.enabled}
            disabled={!wake.supported}
            toggle={() => {
              p.feedback(8);
              wake.setKeepAwake(!wake.enabled);
            }}
          />
        </div>
      </section>

      <section>
        <h2>Connection</h2>
        <div className="pd-panel">
          <div className="pd-setting pd-host">
            <AndroidIcon name="pc" />
            <span className="pd-copy">
              <strong>{hostName}</strong>
              <small>
                {socket.hostAddress && socket.savedHost?.pcName
                  ? socket.hostAddress
                  : "Host PC"}
              </small>
              <small className="pd-latency" data-live={connected}>
                {connected
                  ? socket.latencyMs !== null
                    ? `Connected · ${socket.latencyMs} ms`
                    : "Connected"
                  : socket.connectionState === "connecting"
                    ? "Connecting…"
                    : "Offline"}
              </small>
            </span>
            {connected && (
              <button
                type="button"
                className="pd-action"
                onClick={() => {
                  p.feedback(6);
                  socket.measureLatency();
                }}
              >
                <AndroidIcon name="ping" size={18} />
                Ping
              </button>
            )}
          </div>

          <div className="pd-setting">
            <AndroidIcon name="phone" />
            <span className="pd-copy">Device name</span>
            <span className="pd-value">
              {socket.pairedDeviceName || p.name.trim() || "Android"}
            </span>
          </div>

          <button
            className="pd-setting pd-link-row"
            type="button"
            onClick={switchPC}
          >
            <AndroidIcon name="swap" />
            <span className="pd-copy">
              {socket.savedHost || socket.hostAddress || connected
                ? "Switch PC"
                : "Choose a PC"}
            </span>
            <AndroidIcon name="right" size={18} />
          </button>
        </div>
      </section>

      <section>
        <div className="pd-line">
          <h2>App updates</h2>
          <small>v{p.version}</small>
        </div>
        <div className="pd-panel">
          <button className="pd-setting" type="button" onClick={p.showNews}>
            <AndroidIcon name="notes" />
            <span className="pd-copy">What’s new</span>
            <AndroidIcon name="right" size={18} />
          </button>
          <UpdateControls p={p} />
        </div>
      </section>
    </div>
  );
}

function AndroidPairing({
  p,
  openQr,
  focusAddress,
}: {
  p: AndroidShellProps;
  openQr: () => void;
  focusAddress: () => void;
}) {
  const socket = p.socket;
  const [pasteHint, setPasteHint] = useState("");
  const manualOpen = p.manual || !socket.discoverySupported;
  const selectedPc = socket.discoveredDesktops.find(
    (d) => d.pcId === socket.selectedDesktop?.pcId,
  );
  const canSubmit =
    p.pin.length === 6 &&
    (manualOpen
      ? Boolean(parseHostInput(p.address))
      : Boolean(selectedPc) && !socket.isScanningDesktops);
  const pairingBusy = socket.pairingState !== "needs_pin";
  const scanning = socket.isScanningDesktops;
  const rawError = socket.pairingError;
  const [dismissedError, setDismissedError] = useState<string | null>(null);

  useEffect(() => {
    setDismissedError(null);
  }, [rawError, pairingBusy]);

  const noticeKind =
    rawError && dismissedError !== rawError
      ? getPairingNoticeKind(rawError)
      : null;
  const displayError =
    rawError && dismissedError !== rawError
      ? formatPairingError(rawError)
      : null;
  const noticeTitle =
    noticeKind === "revoked"
      ? "Access revoked on your PC"
      : noticeKind === "re_pair"
        ? "Re-pair required for v1.4.0"
        : noticeKind === "http_mismatch"
          ? "HTTPS required"
          : null;

  const applyHostInput = (val: string) => {
    setPasteHint("");
    setDismissedError(rawError);
    const parsed = parseHostInput(val);
    if (parsed?.pin) {
      p.changePin(parsed.pin);
      p.changeAddress(parsed.host);
    } else {
      p.changeAddress(val);
    }
  };

  const handlePaste = async () => {
    try {
      const clip = await navigator.clipboard?.readText();
      if (clip?.trim()) {
        applyHostInput(clip.trim());
        return;
      }
    } catch {
      // Fall back to hint below.
    }
    setPasteHint("Touch and hold the address field, then choose Paste.");
    focusAddress();
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!canSubmit || pairingBusy) return;
    if (!manualOpen && selectedPc && selectedPc !== socket.selectedDesktop) {
      socket.selectDesktop(selectedPc);
    }
    setDismissedError(null);
    p.feedback(10);
    socket.submitPinPairing(
      p.pin,
      p.name,
      manualOpen ? p.address : undefined,
    );
  };

  return (
    <div className="pd-content pd-pair">
      <div className="pd-intro">
        <h1>
          {pairingBusy
            ? socket.pairingState === "checking"
              ? "Reconnecting…"
              : "Pairing device…"
            : "Connect to your PC"}
        </h1>
        <p>
          {pairingBusy
            ? "Keep PocketDeck Studio open on your PC."
            : "Open PocketDeck Studio on your computer. Connect both devices to the same Wi-Fi."}
        </p>
      </div>

      {pairingBusy ? (
        <div className="pd-wait">
          <div role="status">
            <i className="pd-busy" />
            {socket.savedHost?.pcName && socket.pairingState === "checking"
              ? `Looking for ${socket.savedHost.pcName}`
              : "Connecting to Studio…"}
          </div>
          {displayError && (
            <p role="alert" className="pd-error">
              {displayError}
            </p>
          )}
          <button
            type="button"
            className="pd-action"
            onClick={() => {
              p.changePin("");
              socket.switchHostConnection();
            }}
          >
            Choose another PC
          </button>
        </div>
      ) : (
        <form onSubmit={handleSubmit}>
          {socket.discoverySupported && (
            <div className="pd-line pd-near">
              <h2>Nearby PCs</h2>
              <button
                className="pd-action"
                type="button"
                disabled={scanning}
                onClick={() => {
                  p.feedback(6);
                  socket.scanDesktops();
                }}
              >
                {scanning ? (
                  <i className="pd-busy" />
                ) : (
                  <AndroidIcon name="refresh" size={17} />
                )}
                {scanning ? "Scanning…" : "Rescan"}
              </button>
            </div>
          )}

          <div className="pd-panel pd-discovery">
            {socket.discoverySupported && (
              <div aria-live="polite" aria-busy={scanning}>
                {socket.discoveredDesktops.length > 0 ? (
                  <div role="group" aria-label="Nearby PCs">
                    {socket.discoveredDesktops.map((pc) => {
                      const chosen =
                        selectedPc?.pcId === pc.pcId && !manualOpen;
                      return (
                        <button
                          key={pc.pcId}
                          type="button"
                          aria-pressed={chosen}
                          className="pd-setting pd-pc"
                          onClick={() => {
                            if (chosen) return;
                            p.feedback(7);
                            p.setManual(false);
                            socket.selectDesktop(pc);
                          }}
                        >
                          <span className="pd-tile">
                            <AndroidIcon name="pc" />
                          </span>
                          <span className="pd-copy">
                            <strong>{pc.pcName}</strong>
                            <small>
                              {pc.ip}:{pc.port}
                              {pc.version ? ` · v${pc.version}` : ""}
                            </small>
                          </span>
                          <span className="pd-radio">
                            {chosen && <AndroidIcon name="check" size={16} />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="pd-setting pd-empty">
                    <span className="pd-tile">
                      <AndroidIcon name={scanning ? "pc" : "search"} />
                    </span>
                    <span className="pd-copy">
                      <strong>
                        {scanning ? "Looking for PCs…" : "No PCs found"}
                      </strong>
                      <small>
                        {scanning
                          ? "Searching your Wi-Fi network"
                          : "Make sure Studio is running."}
                      </small>
                    </span>
                  </div>
                )}
              </div>
            )}

            {socket.discoverySupported && (
              <button
                className="pd-setting pd-manual"
                type="button"
                aria-expanded={manualOpen}
                aria-controls="pd-address-area"
                onClick={() => {
                  p.setManual(!manualOpen);
                  if (!manualOpen) focusAddress();
                }}
              >
                <span className="pd-copy">Enter address manually</span>
                <AndroidIcon name="down" size={19} />
              </button>
            )}

            <div
              id="pd-address-area"
              className="pd-reveal"
              data-open={manualOpen}
              inert={!manualOpen}
            >
              <div>
                <div className="pd-address">
                  <div className="pd-line">
                    <label htmlFor="pd-address">IP address or QR link</label>
                    <button
                      className="pd-action"
                      type="button"
                      onClick={() => void handlePaste()}
                    >
                      Paste
                    </button>
                  </div>
                  <input
                    id="pd-address"
                    type="text"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    autoComplete="off"
                    inputMode="url"
                    value={p.address}
                    onChange={(e) => applyHostInput(e.target.value)}
                    placeholder="192.168.1.50:9420"
                    disabled={!manualOpen}
                  />
                  {pasteHint && <p role="status">{pasteHint}</p>}
                  {p.address.trim() && !parseHostInput(p.address) && (
                    <p className="pd-error">
                      Enter a valid PC address or pairing link.
                    </p>
                  )}
                </div>
              </div>
            </div>
          </div>

          <div className="pd-line pd-pin-head">
            <label htmlFor="pd-pin">Pairing PIN</label>
            <button className="pd-action" type="button" onClick={openQr}>
              <AndroidIcon name="qr" size={18} />
              QR code
            </button>
          </div>

          <PinCodeInput
            retry={Boolean(displayError)}
            value={p.pin}
            change={(digits) => {
              setDismissedError(rawError);
              p.changePin(digits);
            }}
          />

          <p id="pd-hint" className="pd-hint">
            {p.pin.length === 6 && !manualOpen && !selectedPc
              ? "Select a PC or enter its IP address to pair."
              : "Enter the 6-digit PIN shown in Studio under Devices."}
          </p>

          <label htmlFor="pd-device" className="pd-name">
            Device name
          </label>
          <div className="pd-input">
            <AndroidIcon name="phone" size={21} />
            <input
              id="pd-device"
              type="text"
              maxLength={64}
              autoComplete="off"
              value={p.name}
              placeholder="Android"
              onChange={(e) => p.changeName(e.target.value)}
              enterKeyHint="done"
            />
            <AndroidIcon name="edit" size={17} />
          </div>

          {displayError && (
            <div
              className={noticeTitle ? "pd-notice" : "pd-error"}
              data-kind={noticeKind ?? "error"}
              role="alert"
            >
              {noticeTitle && <strong>{noticeTitle}</strong>}
              <span>{displayError}</span>
            </div>
          )}

          <button
            className="pd-primary pd-pair-button"
            disabled={!canSubmit}
            type="submit"
          >
            Pair device
          </button>
        </form>
      )}
    </div>
  );
}

export function AndroidShell(p: AndroidShellProps) {
  const { socket, settings, update } = p;
  const connected =
    socket.connectionState === "connected" && socket.pairingState === "paired";
  const connecting =
    socket.connectionState === "connecting" ||
    (!connected && socket.pairingState === "pairing");

  const [sheet, setSheet] = useState<
    null | "pages" | "tools" | "switch" | "qr" | "update"
  >(null);
  const [qrLink, setQrLink] = useState("");
  const [qrHint, setQrHint] = useState("");
  const parsedQr = parseHostInput(qrLink);

  const paired = socket.pairingState === "paired";
  const route: AndroidRoute = settings
    ? "settings"
    : paired
      ? p.mixer
        ? "mixer"
        : "deck"
      : "pair";
  const isFullDeck = paired && p.fullscreen && route === "deck";
  const isFullMixer = paired && p.fullscreen && route === "mixer";

  const motion = useAndroidMotion(route, p.fullscreen, p.folder, p.pageIndex);

  const handleToggleFullscreen = () => {
    motion.measureDeck();
    p.feedback(7);
    p.toggleFullscreen();
  };

  const [dark, setDark] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(ANDROID_THEME_KEY) === "dark";
    } catch {
      return false;
    }
  });

  const handleToggleDark = (e: React.MouseEvent<HTMLButtonElement>) => {
    p.feedback(6);
    const nextDark = !dark;
    revealTheme(e.currentTarget, () => {
      flushSync(() => setDark(nextDark));
    });
    try {
      window.localStorage.setItem(
        ANDROID_THEME_KEY,
        nextDark ? "dark" : "light",
      );
    } catch {
      // Ignore storage errors.
    }
  };

  useEffect(() => {
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute("content", dark ? "#18191d" : "#ffffff");
  }, [dark]);

  const inOverlayRoute = settings || p.mixer;
  const hasBackTarget =
    inOverlayRoute ||
    Boolean(sheet || p.whatsNew || p.folder || p.fullscreen || p.peekOpen);

  const goRoute = (next: "deck" | "mixer" | "settings") => {
    if (next !== route) {
      p.feedback(6);
      p.navigate(next);
    }
  };

  const [returnedFromSettings, setReturnedFromSettings] = useState(false);
  const backAnchorRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const keepFocusedInputVisible = () => {
      const el = document.activeElement;
      if (!(el instanceof HTMLInputElement) || !el.closest(".pd-android")) {
        return;
      }
      const rect = el.getBoundingClientRect();
      const topBarBottom =
        document.querySelector(".pd-top")?.getBoundingClientRect().bottom || 0;
      const vh = window.visualViewport?.height || window.innerHeight;
      if (rect.bottom > vh - 12 || rect.top < topBarBottom + 8) {
        el.scrollIntoView({ block: "center", behavior: "instant" });
      }
    };
    window.addEventListener("resize", keepFocusedInputVisible);
    window.visualViewport?.addEventListener("resize", keepFocusedInputVisible);
    return () => {
      window.removeEventListener("resize", keepFocusedInputVisible);
      window.visualViewport?.removeEventListener(
        "resize",
        keepFocusedInputVisible,
      );
    };
  }, []);

  useEffect(() => {
    if (!paired && p.mixer) p.navigate("deck");
  }, [paired, p.mixer, p.navigate]);

  useEffect(() => {
    if (paired && sheet === "qr") setSheet(null);
  }, [paired, sheet]);

  const doSwitchHost = () => {
    p.changePin("");
    p.setManual(false);
    p.changeAddress("");
    p.navigate("deck");
    socket.switchHostConnection();
  };

  const leaveToDeck = () => {
    setReturnedFromSettings(true);
    p.navigate("deck");
  };

  const hasUpdateBadge = Boolean(update.available) && !update.dismissed;

  const closeSheet = () => {
    if (sheet === "update") p.dismissUpdate();
    setSheet(null);
    setQrLink("");
    setQrHint("");
  };

  const handleBack = () => {
    if (p.whatsNew) {
      p.dismissNews();
    } else if (sheet) {
      closeSheet();
    } else if (inOverlayRoute) {
      leaveToDeck();
    } else if (p.folder) {
      p.goUp();
    } else if (p.fullscreen) {
      handleToggleFullscreen();
    }
  };

  const handleBackRef = useRef(handleBack);
  handleBackRef.current = handleBack;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key !== "Escape" ||
        e.defaultPrevented ||
        document.querySelector(".pd-sheet[open]")
      ) {
        return;
      }
      handleBackRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (!hasBackTarget) return;
    const stateKey = "pocketdeckPanel";
    let pushed = false;
    try {
      if (!window.history.state?.[stateKey]) {
        window.history.pushState({ [stateKey]: true }, "");
      }
      pushed = true;
    } catch {
      // Ignore history restrictions.
    }
    const onPopState = () => {
      pushed = false;
      const openDialog = document.querySelector(".pd-sheet[open]");
      if (openDialog) {
        openDialog.dispatchEvent(new Event("cancel", { cancelable: true }));
      } else {
        handleBackRef.current();
      }
      try {
        window.history.pushState({ [stateKey]: true }, "");
        pushed = true;
      } catch {
        // Ignore history restrictions.
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
      if (pushed && window.history.state?.[stateKey]) {
        window.history.back();
      }
    };
  }, [hasBackTarget]);

  useLayoutEffect(() => {
    if (!paired && (settings || returnedFromSettings)) {
      backAnchorRef.current?.focus({ preventScroll: true });
    }
  }, [settings, returnedFromSettings, paired]);

  const focusAddress = () => {
    requestAnimationFrame(() => {
      const input = document.getElementById("pd-address");
      input?.focus({ preventScroll: true });
      input?.scrollIntoView({ block: "nearest" });
    });
  };

  const triggerUpdateCheck = () => {
    if (
      !update.checking &&
      update.phase !== "downloading" &&
      update.phase !== "installing"
    ) {
      p.checkUpdate();
    }
  };

  const handlePasteQr = async () => {
    try {
      const text = await navigator.clipboard?.readText();
      if (text) {
        setQrLink(text.trim());
        return;
      }
    } catch {
      // Fallback below.
    }
    setQrHint("Touch and hold the field, then choose Paste.");
    document.getElementById("pd-qr-link")?.focus();
  };

  const currentRelease =
    RELEASE_NOTES.find(
      (entry) => normalizeVersion(entry.version) === normalizeVersion(p.version),
    ) ?? RELEASE_NOTES[0];
  const previousReleases = RELEASE_NOTES.filter(
    (entry) => entry.version !== currentRelease?.version,
  );

  return (
    <div
      className={`pd-android${dark ? " pd-dark" : ""}${isFullDeck ? " pd-full" : isFullMixer ? " pd-full-mixer" : ""}`}
      ref={motion.root}
      onPointerDownCapture={motion.onPress}
      onKeyDownCapture={motion.onKeyPress}
      onLoadCapture={motion.onImage}
      data-route={route}
      style={p.themeStyle}
    >
      <header className="pd-top">
        {isFullMixer && (
          <button
            type="button"
            onClick={() => goRoute("deck")}
            className="pd-icon pd-back pd-deck-return"
            aria-label="Back to deck"
          >
            <AndroidIcon name="back" />
          </button>
        )}
        {settings && !paired && (
          <button
            ref={backAnchorRef}
            type="button"
            aria-label="Back"
            className="pd-icon pd-back"
            onClick={leaveToDeck}
          >
            <AndroidIcon name="back" />
          </button>
        )}
        {route === "deck" || route === "pair" ? (
          <div className="pd-brand">
            <AndroidMark />
            PocketDeck
          </div>
        ) : (
          <h1>{settings ? "Settings" : "Sound mixer"}</h1>
        )}

        <div className="pd-end">
          {connected ? (
            <span className="pd-hostname">
              <i />
              {socket.savedHost?.pcName ? (
                <>
                  <span className="pd-a11y">Connected to </span>
                  {socket.savedHost.pcName}
                </>
              ) : (
                "Connected"
              )}
            </span>
          ) : (
            <button
              type="button"
              className="pd-status"
              disabled={connecting}
              aria-label={connecting ? "Connecting" : "Offline. Reconnect"}
              onClick={() => {
                p.feedback(8);
                socket.reconnectNow();
              }}
            >
              {connecting ? (
                <i className="pd-busy" />
              ) : (
                <AndroidIcon name="wifiOff" size={16} />
              )}
              {connecting ? "Connecting" : "Offline"}
            </button>
          )}

          {paired ? (
            <>
              <button
                className="pd-icon pd-expand"
                type="button"
                aria-label={p.fullscreen ? "Exit fullscreen" : "Fullscreen"}
                aria-pressed={p.fullscreen}
                onClick={handleToggleFullscreen}
              >
                <AndroidIcon
                  name={p.fullscreen ? "restore" : "full"}
                  size={20}
                />
              </button>
              <button
                className="pd-icon pd-more"
                aria-label="Quick controls"
                aria-haspopup="dialog"
                type="button"
                data-ready={hasUpdateBadge}
                onClick={() => setSheet("tools")}
              >
                <AndroidIcon name="more" />
              </button>
            </>
          ) : (
            !settings && (
              <>
                <button
                  type="button"
                  className="pd-icon pd-download"
                  aria-label="App updates"
                  data-ready={hasUpdateBadge}
                  onClick={() => {
                    setSheet("update");
                    if (!update.available) triggerUpdateCheck();
                  }}
                >
                  <AndroidIcon name="download" size={20} />
                </button>
                <button
                  type="button"
                  className="pd-icon pd-gear"
                  ref={backAnchorRef}
                  aria-label="Settings"
                  onClick={() => goRoute("settings")}
                >
                  <AndroidIcon name="gear" />
                </button>
              </>
            )
          )}
        </div>
      </header>

      {hasUpdateBadge && !settings && (
        <button
          className="pd-banner"
          type="button"
          onClick={() => setSheet("update")}
        >
          <AndroidIcon name="download" size={18} />
          <span>
            {update.phase === "downloading"
              ? `Downloading · ${update.progress}%`
              : `Update available · v${update.available?.version}`}
          </span>
          <AndroidIcon name="right" size={17} />
        </button>
      )}

      {route === "deck" && (
        <div className="pd-pagebar">
          {p.folder ? (
            <button
              type="button"
              className="pd-icon"
              aria-label="Back to page"
              onClick={p.goUp}
            >
              <AndroidIcon name="back" size={19} />
            </button>
          ) : p.goHome ? (
            <button
              type="button"
              className="pd-icon"
              aria-label="Return to home profile"
              onClick={p.goHome}
            >
              <AndroidIcon name="home" size={19} />
            </button>
          ) : null}

          <button
            type="button"
            className="pd-breadcrumb"
            disabled={p.folder !== undefined || p.pages.length < 2}
            aria-label={`${p.folder || p.profile}, ${p.page}`}
            onClick={() => setSheet("pages")}
          >
            {!isFullDeck && (
              <>
                <span>{p.folder ? p.page : p.profile}</span>
                <AndroidIcon name="right" size={15} />
              </>
            )}
            <strong>{p.folder || p.page}</strong>
            {!p.folder && p.pages.length > 1 && (
              <AndroidIcon name="down" size={15} />
            )}
          </button>

          {!p.folder && p.pages.length > 1 && (
            <div className="pd-steppers">
              <button
                className="pd-icon"
                type="button"
                aria-label="Previous page"
                onClick={() => {
                  p.feedback(6);
                  p.selectPage(p.pageIndex - 1, -1);
                }}
              >
                <AndroidIcon name="left" size={18} />
              </button>
              <span aria-live="polite">
                {p.pageIndex + 1} / {p.pages.length}
              </span>
              <button
                className="pd-icon"
                type="button"
                aria-label="Next page"
                onClick={() => {
                  p.feedback(6);
                  p.selectPage(p.pageIndex + 1, 1);
                }}
              >
                <AndroidIcon name="right" size={18} />
              </button>
            </div>
          )}

          {isFullDeck && (
            <>
              <button
                type="button"
                className="pd-mix-shortcut"
                onClick={() => goRoute("mixer")}
                aria-label="Mixer"
              >
                <AndroidIcon name="mixer" size={20} />
                <span>Mixer</span>
              </button>
              <button
                className="pd-icon pd-exit"
                type="button"
                aria-label="Exit fullscreen"
                onClick={handleToggleFullscreen}
              >
                <AndroidIcon name="restore" size={19} />
              </button>
            </>
          )}
        </div>
      )}

      {settings || !paired ? (
        <main className="pd-scroll" key={route}>
          {settings ? (
            <AndroidSettings
              p={p}
              toggleDark={handleToggleDark}
              dark={dark}
              switchPC={() => {
                if (paired || socket.pairingState === "checking") {
                  setSheet("switch");
                } else {
                  doSwitchHost();
                }
              }}
            />
          ) : (
            <AndroidPairing
              p={p}
              openQr={() => setSheet("qr")}
              focusAddress={focusAddress}
            />
          )}
        </main>
      ) : (
        <div className="pd-route" key={route}>
          {p.children}
        </div>
      )}

      {paired && (
        <nav className="pd-nav" aria-label="PocketDeck">
          {(
            [
              ["deck", "box", "Deck"],
              ["mixer", "mixer", "Mixer"],
              ["settings", "gear", "Settings"],
            ] as const
          ).map(([id, iconName, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => goRoute(id)}
              aria-current={route === id ? "page" : undefined}
            >
              {id === "mixer" ? (
                <svg
                  className="pd-sliders"
                  width="23"
                  height="23"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={1.8}
                  strokeLinecap="round"
                  aria-hidden="true"
                >
                  <path d="M5 3v18M12 3v18M19 3v18" />
                  {[10, 16, 8].map((y, idx) => (
                    <g key={y}>
                      <path
                        stroke="var(--paper)"
                        strokeWidth="7"
                        d={`M${5 + 7 * idx} ${y}h.01`}
                      />
                      <path d={`M${2 + 7 * idx} ${y}h6`} />
                    </g>
                  ))}
                </svg>
              ) : (
                <AndroidIcon name={iconName} size={23} />
              )}
              <span>{label}</span>
            </button>
          ))}
        </nav>
      )}

      <AndroidSheetHost>
        {p.whatsNew ? (
          <AndroidSheet
            title={`What’s new in v${p.version}`}
            close={p.dismissNews}
          >
            {currentRelease ? (
              currentRelease.highlights.map((item, idx) => (
                <p key={`${currentRelease.version}-${idx}`} className="pd-note">
                  <b>{item.tag}</b>
                  {item.text}
                </p>
              ))
            ) : (
              <p>No release notes for this version.</p>
            )}
            {previousReleases.length > 0 && (
              <div style={{ marginTop: 18, paddingTop: 14, borderTop: "1px solid var(--line)" }}>
                <small style={{ display: "block", marginBottom: 10, fontWeight: 600 }}>
                  Previous releases
                </small>
                {previousReleases.map((entry) => (
                  <div key={entry.version} style={{ marginBottom: 14 }}>
                    <small style={{ display: "block", marginBottom: 6, color: "var(--ink)", fontWeight: 600 }}>
                      v{entry.version} · {entry.date}
                    </small>
                    {entry.highlights.map((item, idx) => (
                      <p key={`${entry.version}-${idx}`} className="pd-note">
                        <b>{item.tag}</b>
                        {item.text}
                      </p>
                    ))}
                  </div>
                ))}
              </div>
            )}
            <button
              type="button"
              className="pd-primary"
              onClick={p.dismissNews}
            >
              Got it
            </button>
          </AndroidSheet>
        ) : sheet === "pages" ? (
          <AndroidSheet title={p.profile} close={closeSheet}>
            {p.pages.map((pg, idx) => (
              <button
                key={pg.id}
                type="button"
                className="pd-menu-row"
                aria-current={p.pageIndex === idx ? "page" : undefined}
                onClick={() => {
                  p.feedback(6);
                  p.selectPage(idx);
                  closeSheet();
                }}
              >
                <AndroidIcon name="box" size={19} />
                <span>{pg.name}</span>
                {p.pageIndex === idx && <AndroidIcon name="check" size={19} />}
              </button>
            ))}
          </AndroidSheet>
        ) : sheet === "tools" ? (
          <AndroidSheet title="Quick controls" close={closeSheet}>
            {isFullMixer && (
              <button
                className="pd-menu-row"
                type="button"
                onClick={() => {
                  closeSheet();
                  goRoute("settings");
                }}
              >
                <AndroidIcon name="gear" />
                <span>Settings</span>
                <AndroidIcon name="right" size={18} />
              </button>
            )}
            <AndroidSwitch
              icon="sun"
              label="Keep screen awake"
              detail={
                p.wake.active
                  ? "Active"
                  : p.wake.enabled
                    ? "Ready when connected"
                    : "Use system timeout"
              }
              on={p.wake.enabled}
              disabled={!p.wake.supported}
              toggle={() => {
                p.feedback(7);
                p.wake.setKeepAwake(!p.wake.enabled);
              }}
            />
            <AndroidSwitch
              icon="moon"
              label="Dark theme"
              detail="Applies to all screens"
              on={dark}
              toggle={handleToggleDark}
            />
            <button
              type="button"
              className="pd-menu-row"
              onClick={() => {
                setSheet("update");
                if (!update.available) triggerUpdateCheck();
              }}
            >
              <AndroidIcon name="download" />
              <span>App updates</span>
              <small>v{p.version}</small>
              <AndroidIcon name="right" size={18} />
            </button>
            <button
              type="button"
              className="pd-menu-row"
              onClick={() => setSheet("switch")}
            >
              <AndroidIcon name="swap" />
              <span>Switch PC</span>
              <AndroidIcon name="right" size={18} />
            </button>
          </AndroidSheet>
        ) : sheet === "switch" ? (
          <AndroidSheet title="Switch PC?" close={closeSheet}>
            <p>
              This ends the current connection and searches for nearby PCs.
              You’ll need a PIN to pair again.
            </p>
            <button
              type="button"
              className="pd-primary"
              onClick={() => {
                closeSheet();
                doSwitchHost();
              }}
            >
              Switch PC
            </button>
            <button type="button" className="pd-action" onClick={closeSheet}>
              Cancel
            </button>
          </AndroidSheet>
        ) : sheet === "qr" ? (
          <AndroidSheet title="Pair with a QR code" close={closeSheet}>
            <p>
              In PocketDeck Studio, open Devices. Scan the QR code with your
              phone’s camera and copy the link. Paste it here to fill in the
              address and PIN.
            </p>
            <div className="pd-line">
              <label htmlFor="pd-qr-link">Pairing link</label>
              <button
                className="pd-action"
                type="button"
                onClick={() => void handlePasteQr()}
              >
                Paste
              </button>
            </div>
            <input
              type="text"
              inputMode="url"
              spellCheck={false}
              autoComplete="off"
              autoCapitalize="none"
              placeholder="Paste the link from Studio"
              id="pd-qr-link"
              value={qrLink}
              onChange={(e) => {
                setQrLink(e.target.value);
                setQrHint("");
              }}
            />
            {qrHint && <p role="status">{qrHint}</p>}
            {qrLink.trim() && !parsedQr?.pin && (
              <p className="pd-error">
                Use the full pairing link with its 6-digit PIN.
              </p>
            )}
            <button
              type="button"
              className="pd-primary"
              disabled={!parsedQr?.pin}
              onClick={() => {
                if (!parsedQr?.pin) return;
                p.setManual(true);
                p.changePin(parsedQr.pin);
                p.changeAddress(parsedQr.host);
                closeSheet();
                requestAnimationFrame(() =>
                  document
                    .querySelector(".pd-pair-button")
                    ?.scrollIntoView({ block: "nearest" }),
                );
              }}
            >
              Use pairing link
            </button>
          </AndroidSheet>
        ) : sheet === "update" ? (
          <AndroidSheet title="App updates" close={closeSheet}>
            <p>Installed version · v{p.version}</p>
            <UpdateControls p={p} />
            {update.available && update.phase !== "downloading" && (
              <button type="button" className="pd-action" onClick={closeSheet}>
                Later
              </button>
            )}
          </AndroidSheet>
        ) : null}
      </AndroidSheetHost>
    </div>
  );
}

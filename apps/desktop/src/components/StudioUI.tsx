import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { DeckIcon } from "@pocketdeck/protocol";

const STUDIO_THEME_KEY = "pocketdeck.studio.appearance";

const STUDIO_ICON_PATHS: Record<string, string> = {
  sun: "M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5M16.4 12a4.4 4.4 0 1 1-8.8 0 4.4 4.4 0 0 1 8.8 0",
  night: "M20.7 14.1A9 9 0 0 1 9.9 3.3 9 9 0 1 0 20.7 14.1Z",
  smaller: "M5 12h14",
  larger: "M5 12h14M12 5v14",
  info: "M21 12a9 9 0 1 0-18 0 9 9 0 1 0 18 0M12 11v5m0-9v.5",
  keys: "M3 3h7v7H3zm11 0h7v7h-7zM3 14h7v7H3zm11 0h7v7h-7z",
  cloudcheck:
    "M6 18a5 5 0 1 1-1-9.9A7 7 0 0 1 18.4 9a4.55 4.55 0 0 1 .6 9m-10-2 2.5 2.5L16 14",
  game: "M7 6h10c2 0 3 2 3.5 4l1.4 7c.5 3-2.4 4-4 2l-2.7-3H8.8l-2.7 3c-1.6 2-4.5 1-4-2l1.4-7C4 8 5 6 7 6Zm-.5 5h4m-2-2v4m7-1h.1m2-2h.1",
  case: "M3 6.5h18v13H3z M8.5 6V3.5h7V6 M3 11l7 2h4l7-2m-9 1v2",
  expand: "M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5",
  collapse: "M4 9h5V4m6 0v5h5m0 6h-5v5m-6 0v-5H4",
  hand: "M8 12V4a1.5 1.5 0 0 1 3 0v7-5a1.5 1.5 0 1 1 3 0v5-3a1.5 1.5 0 1 1 3 0v4-2a1.5 1.5 0 0 1 3 0v5c0 5-4 7-7 7-4 0-6-3-10-9a1.5 1.5 0 0 1 2-2l3 3v-2",
  mouse: "M5 10a7 7 0 0 1 14 0v4a7 7 0 1 1-14 0zM12 7v3",
  move: "M12 2v20m-3-17 3-3 3 3M9 19l3 3 3-3M2 12h20m-3-3 3 3-3 3M5 9l-3 3 3 3",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0ZM15 15l6 6",
  user: "M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4.5 21v-1a5 5 0 0 1 5-5h5a5 5 0 0 1 5 5v1",
  cloud:
    "M6 18H5a4 4 0 0 1-1-7.9 7 7 0 0 1 13.7-1.3A4.6 4.6 0 0 1 18 18h-1m-8-4 3-3 3 3m-3-3v10",
  pages: "M5 4h14v16H5zM5 9h14m-9 0v11",
  nav: "M3 4h18v16H3zM9 4v16",
  drive: "M3 4h18v12H3zM12 16v4m-4 0h8",
  tick: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0zM8 12l3 3 5-6",
  dots: "M5 12h.1M12 12h.1M19 12h.1",
};

export function StudioMark() {
  return (
    <svg
      className="studio-mark"
      viewBox="0 0 32 32"
      width="30"
      height="30"
      aria-hidden="true"
    >
      <rect x="0.5" y="0.5" width="31" height="31" rx="8.75" fill="currentColor" />
      <g fill="var(--mark-ink)">
        <rect x="6.6" y="6.6" width="8.1" height="8.1" rx="2.4" />
        <rect x="17.3" y="6.6" width="8.1" height="8.1" rx="2.4" />
        <rect x="6.6" y="17.3" width="8.1" height="8.1" rx="2.4" />
        <circle cx="21.35" cy="21.35" r="4.2" fill="var(--mark-dot)" />
      </g>
    </svg>
  );
}

export function StudioIcon({ name, size = 18 }: { name: string; size?: number }) {
  const path = STUDIO_ICON_PATHS[name];
  if (!path) {
    return <DeckIcon name={name} size={size} />;
  }
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      stroke="currentColor"
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth={name === "dots" ? 3 : 1.75}
    >
      <path d={path} />
    </svg>
  );
}

export function AppearanceSwitch() {
  const [dark, setDark] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(STUDIO_THEME_KEY) === "dark";
    } catch {
      return false;
    }
  });

  useLayoutEffect(() => {
    const mode = dark ? "dark" : "light";
    document.documentElement.dataset.studioTheme = mode;
    try {
      window.localStorage.setItem(STUDIO_THEME_KEY, mode);
    } catch {
      // Ignore storage errors.
    }
  }, [dark]);

  useEffect(() => {
    const root = document.documentElement;
    if (!root.dataset.themeSwitch) return;
    const timer = window.setTimeout(() => {
      delete root.dataset.themeSwitch;
    }, 210);
    return () => window.clearTimeout(timer);
  }, [dark]);

  const label = dark ? "Switch to light mode" : "Switch to dark mode";

  return (
    <button
      type="button"
      className="icon-btn appearance-switch"
      title={label}
      aria-label={label}
      onClick={() => {
        document.documentElement.dataset.themeSwitch = "true";
        setDark((prev) => !prev);
      }}
    >
      <StudioIcon key={label} name={dark ? "sun" : "night"} size={19} />
    </button>
  );
}

export function MiniGrid({
  columns,
  rows,
  cells,
  active,
}: {
  columns: number;
  rows: number;
  cells?: Array<{ row: number; col: number }>;
  active?: { r: number; c: number };
}) {
  const step = 30 / Math.max(columns, rows);
  const occupied = new Set(cells?.map((cell) => cell.row * columns + cell.col));
  return (
    <svg
      className="mini-grid"
      width="30"
      height="30"
      aria-hidden="true"
      viewBox="0 0 32 32"
    >
      {Array.from({ length: rows * columns }, (_, idx) => {
        const r = Math.floor(idx / columns);
        const c = idx % columns;
        const size = step * 0.78;
        const isCurrent = active?.r === r && active?.c === c;
        return (
          <rect
            key={idx}
            x={16 + (c - columns / 2 + 0.11) * step}
            y={16 + (r - rows / 2 + 0.11) * step}
            width={size}
            height={size}
            rx={size * 0.25}
            className={
              isCurrent ? "current-cell" : occupied.has(idx) ? "occupied" : "unused"
            }
          />
        );
      })}
    </svg>
  );
}

export function profileIconFor(name: string, isProfile = false): ReactNode {
  const icon = /gam|playstation|xbox/i.test(name)
    ? "game"
    : /stream|obs|broadcast/i.test(name)
      ? "live"
      : /work|office/i.test(name)
        ? "case"
        : /media|music|audio/i.test(name)
          ? "music"
          : /tool|util|system|control/i.test(name)
            ? "sliders"
            : /code|develop/i.test(name)
              ? "code"
              : /personal|default/i.test(name)
                ? "user"
                : isProfile
                  ? "layers"
                  : /main|home/i.test(name)
                    ? "grid"
                    : "pages";
  return <StudioIcon name={icon} />;
}

export function Sheet({
  title,
  close,
  children,
  small = false,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  small?: boolean;
}) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    dialog.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className={`sheet${small ? " small" : ""}`}
      aria-label={title}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
      }}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div className="sheet-body">
        <div className="sheet-head">
          <h2>{title}</h2>
          <button
            type="button"
            className="icon-btn"
            aria-label="Close"
            onClick={close}
          >
            <DeckIcon name="x" />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}

export interface ChoiceOption {
  id: string;
  name: string;
  icon: string;
  keywords?: string;
  detail?: string;
  group?: string;
}

export function ChoiceSheet({
  title,
  choices,
  current,
  choose,
  close,
  placeholder,
  waiting = false,
}: {
  title: string;
  choices: ChoiceOption[];
  current?: string;
  choose: (id: string) => void;
  close: () => void;
  placeholder: string;
  waiting?: boolean;
}) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const filtered = choices
    .filter((c) =>
      [c.name, c.keywords, c.detail, c.group]
        .join(" ")
        .toLowerCase()
        .includes(needle),
    )
    .sort(
      (a, b) =>
        Number(b.name.toLowerCase().startsWith(needle)) -
        Number(a.name.toLowerCase().startsWith(needle)),
    );

  return (
    <Sheet title={title} close={close}>
      <label className="lookup">
        <StudioIcon name="search" />
        <input
          type="search"
          value={query}
          aria-label={placeholder}
          placeholder={placeholder}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && filtered.length > 0) {
              e.preventDefault();
              choose(filtered[0].id);
            }
            if (e.key === "ArrowDown") {
              e.preventDefault();
              e.currentTarget
                .closest("dialog")
                ?.querySelector<HTMLButtonElement>(".choice")
                ?.focus();
            }
          }}
        />
      </label>

      <div
        className="choice-list"
        onKeyDown={(e) => {
          if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
          e.preventDefault();
          const buttons = Array.from(
            e.currentTarget.querySelectorAll<HTMLButtonElement>("button"),
          );
          const nextIdx =
            buttons.indexOf(e.target as HTMLButtonElement) +
            (e.key === "ArrowDown" ? 1 : -1);
          if (nextIdx < 0) {
            e.currentTarget
              .closest("dialog")
              ?.querySelector<HTMLInputElement>("input")
              ?.focus();
          } else {
            buttons[nextIdx]?.focus();
          }
        }}
      >
        {waiting ? (
          <p className="hint" role="status">
            Looking for installed apps…
          </p>
        ) : filtered.length === 0 ? (
          <p className="hint" role="status">
            No matches. Try another name.
          </p>
        ) : (
          filtered.map((item, idx) => (
            <div key={item.id}>
              {item.group && item.group !== filtered[idx - 1]?.group && (
                <h3 className="choice-group">{item.group}</h3>
              )}
              <button
                type="button"
                className="choice"
                aria-pressed={item.id === current}
                title={item.keywords || item.name}
                onClick={() => choose(item.id)}
              >
                <StudioIcon name={item.icon} size={20} />
                <span>
                  {item.name}
                  {item.detail && <small>{item.detail}</small>}
                </span>
                {item.id === current && <DeckIcon name="check" />}
              </button>
            </div>
          ))
        )}
      </div>
    </Sheet>
  );
}

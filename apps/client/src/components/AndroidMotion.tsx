import {
  useLayoutEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type SyntheticEvent,
} from "react";

const PD_EASE_OUT = "cubic-bezier(.17,.82,.24,1)";
const PD_EASE_SPRING = "cubic-bezier(.22,1.32,.36,1)";

export const prefersReducedMotion = (): boolean =>
  typeof window !== "undefined" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const activeAnims = new WeakMap<Element, Animation>();

export function runAnim(
  el: Element | null | undefined,
  keyframes: Keyframe[] | PropertyIndexedKeyframes,
  duration = 260,
  delay = 0,
  easing: string = PD_EASE_OUT,
): void {
  if (!el || typeof el.animate !== "function") return;
  activeAnims.get(el)?.cancel();
  const anim = el.animate(keyframes, {
    duration,
    delay,
    fill: "backwards",
    easing,
  });
  activeAnims.set(el, anim);
}

export function enterAnim(
  el: Element | null | undefined,
  fromTransform: string,
  duration = 270,
  delay = 0,
  fromOpacity = 0.15,
): void {
  runAnim(
    el,
    [
      { opacity: fromOpacity, transform: fromTransform },
      { opacity: 1, transform: "none" },
    ],
    duration,
    delay,
  );
}

function slideGlyph(el: Element | null | undefined, dir: number): void {
  runAnim(
    el,
    [
      { transform: "none" },
      { transform: `translateX(${dir * 6}px)`, opacity: 0.2, offset: 0.45 },
      { transform: `translateX(${dir * -5}px)`, opacity: 0, offset: 0.48 },
      { transform: "none", opacity: 1 },
    ],
    242,
    0,
    "ease-in-out",
  );
}

const ANDROID_ICON_PATHS = {
  left: "m15 6-6 6 6 6",
  mixer:
    "M5 3v4m0 6v8m7-18v10m0 6v2m7-18v2m0 6v10M2 10h6m1 6h6m1-8h6",
  full: "M9 4H4v5m11-5h5v5m0 6v5h-5m-6 0H4v-5",
  restore: "M4 9h5V4m11 5h-5V4m5 11h-5v5M4 15h5v5",
  moon: "M20.9 14A9.3 9.3 0 0 1 10 3.1 9.2 9.2 0 1 0 20.9 14Z",
  more: "M12 5h.01M12 12h.01M12 19h.01",
  user: "M15.8 7.1a3.8 3.8 0 1 1-7.6 0 3.8 3.8 0 1 1 7.6 0ZM4.7 21v-1.7c0-3.1 2.3-5.4 5.6-5.4h3.4c3.3 0 5.6 2.3 5.6 5.4V21",
  home: "M3 10l9-7 9 7v10H15V13H9v7H3z",
  mic: "M9 5a3 3 0 1 1 6 0v6a3 3 0 1 1-6 0zM5 10v1a7 7 0 0 0 14 0v-1m-7 8v4",
  micOff:
    "M2 2l20 20M9 5a3 3 0 0 1 6 0v6m-6-2v2a3 3 0 0 0 3 3m-7-4v1a7 7 0 0 0 11.5 5.4M19 10v1q0 1-.35 2M12 18v4",
  speaker: "M3 9v6h4l5 5V4L7 9zM16 9a5 5 0 0 1 0 6M19 6a9 9 0 0 1 0 12",
  quiet: "M3 9v6h4l5 5V4L7 9zM16 10l5 5m0-5-5 5",
  music:
    "M9 17V5l12-2v12m-12 2a3 2.8 0 1 0-6 0 3 2.8 0 0 0 6 0Zm12-2a3 2.8 0 1 0-6 0 3 2.8 0 0 0 6 0Z",
  back: "M20 12H4m7-7-7 7 7 7",
  close: "m6 6 12 12M18 6 6 18",
  right: "m9 6 6 6-6 6",
  down: "m6 9 6 6 6-6",
  refresh: "M20 10a8.25 8.25 0 1 0-1.4 7M20 4v6h-6",
  check: "m5 12 4.5 4.5L19 7",
  address:
    "M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM7 10l3 3-3 3m6 0h4",
  wifiOff:
    "M3 3l18 18M2 8q1.5-1.3 3.3-2M9.3 4.5Q16 3.5 22 8M5.5 12q2-1.6 4.3-2m5-0.1q2.1.6 3.7 2.1M9 16a4.7 4.7 0 0 1 6 0M12 20h.01",
  pc: "M4 4h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM12 17v4m-4 0h8",
  search:
    "M10 17H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h15a2 2 0 0 1 2 2v3M9 17v4m-3 0h6m7.6-3.5L22 20m-1.7-5.5a4.3 4.3 0 1 1-8.6 0 4.3 4.3 0 1 1 8.6 0Z",
  phone:
    "M8 2h8a2.5 2.5 0 0 1 2.5 2.5v15A2.5 2.5 0 0 1 16 22H8a2.5 2.5 0 0 1-2.5-2.5v-15A2.5 2.5 0 0 1 8 2Zm3 16.6h2",
  edit: "m4 15 11-11a2.2 2.2 0 0 1 3 0l2 2a2.2 2.2 0 0 1 0 3L9 20l-6 1zM13.5 5.5l5 5",
  qr: "M3 3h6v6H3zM15 3h6v6h-6zM3 15h6v6H3zM14 14h3v3h-3v4m7-7v1m-3 6h3v-3",
  link: "M10 13.8a4.65 4.65 0 0 0 6.5 0l3.8-3.8a4.5 4.5 0 0 0-6.4-6.4l-2 2M14 10.2a4.65 4.65 0 0 0-6.5 0L3.7 14a4.5 4.5 0 1 0 6.4 6.4l2-2",
  sound:
    "M9.5 5h5A1.5 1.5 0 0 1 16 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-5A1.5 1.5 0 0 1 8 17.5v-11A1.5 1.5 0 0 1 9.5 5ZM4.5 8v8M1 10v4m18.5-6v8m3.5-6v4",
  sun: "M12 7a5 5 0 1 1 0 10 5 5 0 1 1 0-10ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5",
  palette:
    "M12 2a10 10 0 1 0 0 20c2 0 2.9-1.8 1.8-3.5-1.2-1.9-.2-3.5 1.8-3.5H18c2.4 0 4-1.7 4-4 0-4.7-4.7-9-10-9ZM7.2 10h.1M11 6.9h.1m4.7 1.3h.1M7.6 15h.1",
  swap: "M3 8h17l-4-4M21 16H4l4 4",
  download:
    "M12 3v12m-5-5 5 5 5-5M3 15v3.5A2.5 2.5 0 0 0 5.5 21h13a2.5 2.5 0 0 0 2.5-2.5V15",
  box: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
  notes:
    "M6 3h9l4 4v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM9 12h6m-6 4h4M14 3v5h5",
  ping: "M2 12h4L10 4l4 16 4-8h4",
  gear: "M10 2h4l.65 2.6 2.05 1.18 2.6-.74 2 3.46-1.95 1.88v3.24l1.95 1.88-2 3.46-2.6-.74-2.05 1.18L14 22h-4l-.65-2.6-2.05-1.18-2.6.74-2-3.46 1.95-1.88v-3.24L2.7 8.5l2-3.46 2.6.74L9.35 4.6ZM12 8.4a3.6 3.6 0 1 1 0 7.2 3.6 3.6 0 1 1 0-7.2Z",
} as const;

export type AndroidIconName = keyof typeof ANDROID_ICON_PATHS;

export function AndroidIcon({
  name,
  size = 22,
}: {
  name: AndroidIconName;
  size?: number;
}) {
  return (
    <svg
      data-symbol={name}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={name === "more" ? 3.4 : 1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ANDROID_ICON_PATHS[name]} />
    </svg>
  );
}

export function AndroidMark() {
  return (
    <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true">
      <rect x=".5" y=".5" width="31" height="31" rx="9" fill="currentColor" />
      <g fill="var(--pd-mark-ink)">
        <rect x="6.6" y="6.6" width="8.1" height="8.1" rx="2.4" />
        <rect x="17.3" y="6.6" width="8.1" height="8.1" rx="2.4" />
        <rect x="6.6" y="17.3" width="8.1" height="8.1" rx="2.4" />
        <circle cx="21.35" cy="21.35" r="4.2" fill="var(--pd-mark-dot)" />
      </g>
    </svg>
  );
}

/**
 * Samples loaded data-URI key images to flag pale, dark, or dim artwork so
 * icons remain legible on both white (light) and graphite (dark) keycaps.
 */
export function onImageToneLoad(e: SyntheticEvent<HTMLElement>): void {
  const target = e.target;
  if (!(target instanceof HTMLImageElement) || !target.matches(".key > img")) {
    return;
  }
  delete target.dataset.tone;
  if (!target.src.startsWith("data:image/")) return;
  const canvas = document.createElement("canvas");
  canvas.width = 20;
  canvas.height = 20;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  try {
    ctx.drawImage(target, 0, 0, 20, 20);
    const data = ctx.getImageData(0, 0, 20, 20).data;
    let visible = 0;
    let pale = 0;
    let dark = 0;
    let dim = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 105) continue;
      visible += 1;
      const lum = data[i] * 0.21 + data[i + 1] * 0.72 + data[i + 2] * 0.07;
      if (lum < 116) dim += 1;
      if (Math.min(data[i], data[i + 1], data[i + 2]) > 207) pale += 1;
      if (Math.max(data[i], data[i + 1], data[i + 2]) < 47) dark += 1;
    }
    if (visible > 0 && visible < 365) {
      if (pale / visible > 0.96) {
        target.dataset.tone = "pale";
      }
      if (dark / visible > 0.96) {
        target.dataset.tone = "dark";
      } else if (dim / visible > 0.93) {
        target.dataset.tone = "dim";
      }
    }
  } catch {
    // Ignore tainted canvas errors.
  }
}

function triggerPressFeedback(target: EventTarget | null): void {
  if (prefersReducedMotion() || !(target instanceof Element)) return;
  const btn = target.closest<HTMLElement>(
    "button:enabled:not([aria-disabled=true])",
  );
  if (!btn) return;
  const glyph = btn.querySelector(":scope > svg, :scope > img");
  const cmd = btn.dataset.command;

  if (btn.matches(".key")) {
    runAnim(
      btn,
      [
        { transform: "none" },
        { transform: "translateY(2px) scale(.951)", offset: 0.29 },
        { transform: "translateY(-.5px) scale(1.008)", offset: 0.73 },
        { transform: "none" },
      ],
      228,
      0,
      "ease-in-out",
    );
    if (cmd === "volume_down" || cmd === "volume_up") {
      runAnim(
        glyph,
        [
          { transform: "none" },
          {
            transform: `translateY(${cmd === "volume_up" ? -4 : 4}px) scale(1.12)`,
          },
          { transform: "none" },
        ],
        248,
      );
    } else if (cmd === "media_prev" || cmd === "media_next") {
      slideGlyph(glyph, cmd === "media_next" ? 1 : -1);
    } else if (cmd === "mic_mute" || cmd === "mute_toggle") {
      runAnim(
        glyph,
        [
          { transform: "none" },
          { transform: "scaleX(.6) rotate(-12deg)" },
          { transform: "none" },
        ],
        240,
      );
    } else if (cmd === "launch_app" || cmd === "open_url") {
      runAnim(
        glyph,
        [
          { transform: "none" },
          { transform: "translateY(-4px) scale(1.12)" },
          { transform: "none" },
        ],
        335,
      );
    } else if (cmd === "keyboard_shortcut") {
      runAnim(
        glyph,
        [
          { opacity: 1 },
          { opacity: 0.28, transform: "scale(.88)" },
          { opacity: 1 },
        ],
        200,
      );
    } else {
      enterAnim(glyph, "scale(.77)", 212, 0, 0.75);
    }
    return;
  }

  if (btn.closest(".pd-nav") || btn.matches(".pd-expand,.pd-exit")) return;

  if (btn.matches("[role=switch]")) {
    const knob = btn.querySelector(".pd-track i");
    runAnim(
      knob,
      [{ scale: "1" }, { scale: "1.28 .82", offset: 0.39 }, { scale: "1" }],
      230,
    );
    if (glyph?.getAttribute("data-symbol") === "sound") {
      runAnim(
        glyph,
        [-1, 2, -2, 1, 0].map((dx) => ({ transform: `translateX(${dx}px)` })),
        235,
        0,
        "ease-in-out",
      );
    } else {
      enterAnim(glyph, "rotate(-22deg) scale(.8)", 270, 0, 0.72);
    }
    return;
  }

  if (cmd === "prev" || cmd === "next") {
    slideGlyph(glyph, cmd === "next" ? 1 : -1);
    return;
  }

  if (btn.closest(".pd-host")) {
    runAnim(
      glyph,
      [{ clipPath: "inset(0 100% 0 0)" }, { clipPath: "inset(0)" }],
      390,
    );
  } else if (btn.matches(".pd-device,.pd-link-row,.pd-menu-row")) {
    runAnim(
      btn,
      [
        { transform: "none" },
        { transform: "translateX(4px)" },
        { transform: "none" },
      ],
      205,
    );
  } else if (btn.matches(".pd-more")) {
    runAnim(
      glyph,
      [
        { transform: "none" },
        { transform: "rotate(90deg)" },
        { transform: "rotate(180deg)" },
      ],
      290,
    );
  } else if (btn.closest(".pd-steppers")) {
    slideGlyph(glyph, btn === btn.parentElement?.firstElementChild ? -1 : 1);
  } else if (btn.matches(".pd-gear,.pd-download,.pd-mix-shortcut")) {
    enterAnim(
      glyph,
      btn.matches(".pd-gear") ? "rotate(-55deg)" : "translateY(-5px)",
      240,
    );
  } else if (!btn.matches(".pd-manual")) {
    runAnim(
      btn,
      [
        { scale: "1" },
        { scale: btn.clientWidth > 140 ? ".975" : ".89", offset: 0.32 },
        { scale: "1" },
      ],
      200,
      0,
      "ease-in-out",
    );
  }
}

export type AndroidRoute = "pair" | "deck" | "mixer" | "settings";

export function useAndroidMotion(
  route: AndroidRoute,
  fullscreen: boolean,
  folder: string | undefined,
  pageIndex: number,
) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const prevRef = useRef({ route, fullscreen, folder, pageIndex });
  const prevTrayRectRef = useRef<DOMRect | null>(null);

  const measureDeck = () => {
    prevTrayRectRef.current =
      rootRef.current?.querySelector(".tray")?.getBoundingClientRect() ?? null;
  };

  useLayoutEffect(() => {
    const root = rootRef.current;
    const prev = prevRef.current;
    prevRef.current = { route, fullscreen, folder, pageIndex };
    const oldRect = prevTrayRectRef.current;
    prevTrayRectRef.current = null;
    if (!root || prefersReducedMotion()) return;

    const q = (sel: string) => root.querySelector(sel);
    const tray = q(".tray");

    if (prev.fullscreen !== fullscreen) {
      enterAnim(q(fullscreen ? ".pd-mix-shortcut" : ".pd-expand"), "scale(.68)", 260, 30);
      if (tray && oldRect) {
        const nextRect = tray.getBoundingClientRect();
        if (nextRect.width && nextRect.height) {
          const dx = oldRect.x - nextRect.x + (oldRect.width - nextRect.width) / 2;
          const dy = oldRect.y - nextRect.y + (oldRect.height - nextRect.height) / 2;
          runAnim(
            tray,
            [
              {
                transform: `translate(${dx}px,${dy}px) scale(${oldRect.width / nextRect.width},${oldRect.height / nextRect.height})`,
              },
              { transform: "none" },
            ],
            320,
          );
        }
      }
      if (!fullscreen) {
        enterAnim(q(".pd-nav"), "translateY(14px)", 220);
      }
    }

    if (route !== prev.route) {
      const order: Record<AndroidRoute, number> = {
        pair: -1,
        deck: 0,
        mixer: 1,
        settings: 2,
      };
      const dir = Math.sign(order[route] - order[prev.route]);
      const shiftX = (px: number) => `translateX(${dir * px}px)`;
      enterAnim(q(".pd-top h1,.pd-top .pd-brand"), shiftX(13), 220);
      if (route === "deck") {
        enterAnim(
          tray,
          prev.route === "pair"
            ? "translateY(30px) scale(.95)"
            : `${shiftX(32)} scale(.975)`,
          328,
        );
        enterAnim(q(".pd-pagebar"), shiftX(15), 242);
      } else if (route === "mixer") {
        root
          .querySelectorAll(".pd-io .pd-channel,.pd-sessions")
          .forEach((el, idx) => enterAnim(el, shiftX(28), 275, idx * 34));
        enterAnim(q(".pd-media"), "translateY(24px)", 280, 65);
      } else if (route === "settings") {
        root
          .querySelectorAll(".pd-settings section")
          .forEach((el, idx) => enterAnim(el, shiftX(23), 286, idx * 38));
      } else {
        enterAnim(q(".pd-intro"), "translateY(-10px)", 240);
        enterAnim(q(".pd-pair form"), "translateY(18px)", 285, 35);
      }

      const activeNavSvg = q('.pd-nav [aria-current="page"] svg');
      if (route === "settings") {
        enterAnim(activeNavSvg, "rotate(-55deg) scale(.82)", 320, 0, 0.7);
      } else if (route === "deck") {
        runAnim(
          activeNavSvg,
          [{ transform: "scale(.72)" }, { transform: "scale(1)" }],
          285,
          0,
          PD_EASE_SPRING,
        );
      } else if (route === "mixer") {
        activeNavSvg?.querySelectorAll("g").forEach((g, idx) => {
          runAnim(
            g,
            [
              { transform: `translateY(${idx === 1 ? -8 : 7}px)` },
              { transform: "none" },
            ],
            336,
            idx * 35,
            PD_EASE_SPRING,
          );
        });
      }
    } else if (route === "deck" && (prev.folder !== folder || prev.pageIndex !== pageIndex)) {
      const grid = q(".grid");
      if (folder !== prev.folder) {
        enterAnim(grid, folder ? "scale(.86)" : "scale(1.07)", 264);
      } else {
        const dir =
          grid instanceof HTMLElement
            ? Number(grid.style.getPropertyValue("--dir")) || 1
            : 1;
        enterAnim(grid, `translateX(${dir * 36}px)`, 245);
        enterAnim(q(".pd-breadcrumb strong"), `translateX(${dir * 11}px)`, 219);
        enterAnim(q(".pd-steppers span"), `translateY(${dir * 7}px)`, 194);
      }
    }
  }, [route, fullscreen, folder, pageIndex]);

  return {
    root: rootRef,
    measureDeck,
    onPress: (e: ReactPointerEvent<HTMLElement>) => {
      if (e.isPrimary && e.button === 0) triggerPressFeedback(e.target);
    },
    onKeyPress: (e: ReactKeyboardEvent<HTMLElement>) => {
      if (!e.repeat && (e.key === "Enter" || e.key === " ")) {
        triggerPressFeedback(e.target);
      }
    },
    onImage: onImageToneLoad,
  };
}

export function revealTheme(originEl: HTMLElement, apply: () => void): void {
  const docEl = document.documentElement;
  if (
    prefersReducedMotion() ||
    typeof document.startViewTransition !== "function" ||
    !CSS.supports("selector(::view-transition-new(root))") ||
    document.visibilityState !== "visible" ||
    docEl.classList.contains("pd-theme-change")
  ) {
    apply();
    return;
  }

  const rect = (originEl.querySelector(".pd-track") ?? originEl).getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const radius = Math.hypot(
    Math.max(cx, window.innerWidth - cx),
    Math.max(cy, window.innerHeight - cy),
  );
  docEl.style.setProperty("--pd-origin", `${cx}px ${cy}px`);
  docEl.style.setProperty("--pd-radius", `${Math.ceil(radius)}px`);
  docEl.classList.add("pd-theme-change");

  const cleanup = () => {
    docEl.classList.remove("pd-theme-change");
    docEl.style.removeProperty("--pd-origin");
    docEl.style.removeProperty("--pd-radius");
  };

  let done = false;
  const runOnce = () => {
    if (done) return;
    done = true;
    apply();
  };

  try {
    const vt = document.startViewTransition(runOnce);
    vt.ready.catch(() => {});
    vt.finished.then(cleanup, () => {
      cleanup();
      runOnce();
    });
  } catch {
    cleanup();
    runOnce();
  }
}

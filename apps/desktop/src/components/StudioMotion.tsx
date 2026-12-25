import {
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
const PD_OUT = "cubic-bezier(.2,.76,.22,1)";

const activeAnimations = new Set<Animation>();
const elementAnimations = new WeakMap<Element, Animation>();

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    window.matchMedia(REDUCED_MOTION_QUERY).matches
  );
}

if (typeof window !== "undefined") {
  const mq = window.matchMedia(REDUCED_MOTION_QUERY);
  const cancelAll = () => {
    if (mq.matches) {
      for (const anim of activeAnimations) {
        anim.cancel();
      }
    }
  };
  mq.addEventListener?.("change", cancelAll);
}

export function cancelElementAnimation(el: Element | null | undefined): void {
  if (!el) return;
  const existing = elementAnimations.get(el);
  if (existing) {
    existing.cancel();
    activeAnimations.delete(existing);
    elementAnimations.delete(el);
  }
}

export function animateElement(
  el: Element | null | undefined,
  keyframes: Keyframe[] | PropertyIndexedKeyframes,
  duration: number,
  easing: string = PD_OUT,
): void {
  if (!el) return;
  cancelElementAnimation(el);
  if (prefersReducedMotion() || typeof el.animate !== "function") return;
  const anim = el.animate(keyframes, { duration, easing });
  elementAnimations.set(el, anim);
  activeAnimations.add(anim);
  const cleanup = () => {
    activeAnimations.delete(anim);
    if (elementAnimations.get(el) === anim) {
      elementAnimations.delete(el);
    }
  };
  anim.finished.then(cleanup, cleanup);
}

/**
 * Manages mount/exit animation, popover transform-origin, focus trapping, and
 * focus restoration for Studio popovers, dialogs, toasts, and status banners.
 */
export function MotionLayer({ children }: { children: ReactNode }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const shown = Boolean(children);
  const [state, setState] = useState<{
    node: ReactNode;
    shown: boolean;
    epoch: number;
  }>({ node: children, shown, epoch: 0 });

  if (state.shown !== shown || (shown && state.node !== children)) {
    setState({
      node: shown ? children : state.node,
      shown,
      epoch: state.epoch + Number(shown && !state.shown),
    });
  }

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    if (!shown) {
      host.querySelector<HTMLDialogElement>("dialog[open]")?.close();
      const finish = () =>
        setState((prev) => (prev.shown ? prev : { ...prev, node: null }));
      if (prefersReducedMotion()) {
        finish();
        return;
      }
      const timer = window.setTimeout(finish, 135);
      return () => window.clearTimeout(timer);
    }

    const panel = host.querySelector<HTMLElement>(".popover,.whatsnew-modal");
    if (!panel) return;

    const trigger =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    if (trigger?.closest(".top-actions")) {
      const panelRect = panel.getBoundingClientRect();
      const triggerRect = trigger.getBoundingClientRect();
      const origin = Math.max(
        12,
        Math.min(
          panelRect.width - 12,
          triggerRect.left + triggerRect.width / 2 - panelRect.left,
        ),
      );
      panel.style.setProperty("--origin", `${origin}px`);
    }

    panel
      .querySelector<HTMLButtonElement>(".pop-head button,.whatsnew-head button")
      ?.focus({ preventScroll: true });

    return () => {
      if (
        trigger?.isConnected &&
        (!document.activeElement ||
          document.activeElement === document.body ||
          panel.contains(document.activeElement))
      ) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [shown]);

  if (!shown && !state.node) return null;

  return (
    <div
      className="motion-layer"
      ref={hostRef}
      key={state.epoch}
      inert={!shown}
      data-exiting={!shown ? "" : undefined}
      onKeyDown={(e) => {
        if (e.key !== "Tab") return;
        const panel = e.currentTarget.querySelector<HTMLElement>(
          ".popover,.whatsnew-modal",
        );
        if (!panel) return;
        const focusable = Array.from(
          panel.querySelectorAll<HTMLElement>(
            "button:enabled,input:enabled,select:enabled,textarea:enabled,a[href]",
          ),
        ).filter((el) => el.getClientRects().length > 0);
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (first && e.target === (e.shiftKey ? first : last)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        }
      }}
    >
      {shown ? children : state.node}
    </div>
  );
}

export function useDeckTransition(meta: {
  profile: string;
  page: string;
  index: number;
  depth: number;
  surface: string;
}): RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement | null>(null);
  const prevRef = useRef(meta);

  useLayoutEffect(() => {
    const prev = prevRef.current;
    prevRef.current = meta;
    const tray = ref.current?.querySelector<HTMLElement>(".tray");
    if (
      !tray ||
      prefersReducedMotion() ||
      (prev.surface === meta.surface &&
        prev.profile === meta.profile &&
        prev.page === meta.page)
    ) {
      return;
    }

    if (prev.profile === meta.profile && prev.page === meta.page) {
      const scale = meta.depth > prev.depth ? 0.963 : 1.027;
      animateElement(
        tray,
        [
          { opacity: 0.52, scale: String(scale) },
          { opacity: 1, scale: "1" },
        ],
        195,
      );
    } else {
      const dx =
        prev.profile === meta.profile ? Math.sign(meta.index - prev.index) * 12 : 0;
      animateElement(
        tray,
        [
          { opacity: 0.63, translate: `${dx}px 0` },
          { opacity: 1, translate: "0 0" },
        ],
        175,
      );
    }
  }, [meta.profile, meta.page, meta.index, meta.depth, meta.surface]);

  return ref;
}

export function useTrayPlace(rootRef: RefObject<HTMLDivElement | null>) {
  const snapshotRef = useRef<{
    box: DOMRect;
    tools?: DOMRect;
  } | null>(null);

  return {
    capture: () => {
      const tray = rootRef.current?.querySelector<HTMLElement>(".tray");
      if (!tray) return;
      snapshotRef.current = {
        box: tray.getBoundingClientRect(),
        tools: rootRef.current
          ?.querySelector<HTMLElement>(".canvas-actions")
          ?.getBoundingClientRect(),
      };
    },
    place: () => {
      const snap = snapshotRef.current;
      if (!snap) return;
      snapshotRef.current = null;
      const stage = rootRef.current?.querySelector<HTMLElement>(".stage");
      const tray = stage?.querySelector<HTMLElement>(".tray");
      if (!stage || !tray) return;
      cancelElementAnimation(tray);
      stage.scrollLeft = (stage.scrollWidth - stage.clientWidth) / 2;
      stage.scrollTop = (stage.scrollHeight - stage.clientHeight) / 2;
      const nextBox = tray.getBoundingClientRect();
      const prevBox = snap.box;
      if (!nextBox.width || !prevBox.width) return;
      const dx =
        prevBox.x + prevBox.width / 2 - (nextBox.x + nextBox.width / 2);
      const dy =
        prevBox.y + prevBox.height / 2 - (nextBox.y + nextBox.height / 2);
      const scale = prevBox.width / nextBox.width;
      if (Math.abs(dx) + Math.abs(dy) > 0.5 || Math.abs(scale - 1) > 0.002) {
        animateElement(
          tray,
          [
            { transform: `translate(${dx}px,${dy}px) scale(${scale})` },
            { transform: "none" },
          ],
          205,
        );
      }
      const tools = rootRef.current?.querySelector<HTMLElement>(".canvas-actions");
      if (tools && snap.tools) {
        cancelElementAnimation(tools);
        const toolsDx = snap.tools.left - tools.getBoundingClientRect().left;
        if (Math.abs(toolsDx) > 0.5) {
          animateElement(
            tools,
            [{ translate: `${toolsDx}px 0` }, { translate: "0 0" }],
            205,
          );
        }
      }
    },
  };
}

export function measureCaps(
  caps: Map<string, HTMLElement>,
): Map<string, DOMRect> | null {
  if (prefersReducedMotion()) return null;
  const map = new Map<string, DOMRect>();
  caps.forEach((el, id) => {
    map.set(id, el.getBoundingClientRect());
  });
  return map;
}

export function flipCaps(
  caps: Map<string, HTMLElement>,
  prevRects: Map<string, DOMRect>,
): void {
  if (prefersReducedMotion()) return;
  caps.forEach((el) => cancelElementAnimation(el));
  const pending: Array<[HTMLElement, Keyframe]> = [];
  caps.forEach((el, id) => {
    const prev = prevRects.get(id);
    if (!prev) return;
    const next = el.getBoundingClientRect();
    if (!next.width || !prev.width) return;
    const dx = prev.left - next.left + (prev.width - next.width) / 2;
    const dy = prev.top - next.top + (prev.height - next.height) / 2;
    const scale = prev.width / next.width;
    if (Math.abs(dx) + Math.abs(dy) < 0.5 && Math.abs(scale - 1) < 0.002) {
      return;
    }
    pending.push([
      el,
      { transform: `translate3d(${dx}px,${dy}px,0) scale(${scale})` },
    ]);
  });
  for (const [el, from] of pending) {
    const z = el.classList.contains("sel-ring") ? { zIndex: 2 } : {};
    animateElement(el, [{ ...from, ...z }, { transform: "none", ...z }], 190);
  }
}

import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { DECK_COLORS } from "@pocketdeck/protocol";

const CUSTOM_SWATCHES_KEY = "pocketdeck:custom_swatches:v1";

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  const full =
    h.length === 3
      ? h
          .split("")
          .map((x) => x + x)
          .join("")
      : h;
  const n = Number.parseInt(full || "0A84FF", 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const rgbToHex = (r: number, g: number, b: number) =>
  "#" +
  [r, g, b]
    .map((v) => Math.round(v).toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();

function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  r /= 255;
  g /= 255;
  b /= 255;
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const d = mx - mn;
  let h = 0;
  if (d) {
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return [h, mx ? d / mx : 0, mx];
}

function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}

const hsvToHex = (h: number, s: number, v: number) =>
  rgbToHex(...hsvToRgb(h, s, v));

const isHex = (s: string) => /^#?[0-9a-f]{6}$/i.test(s);

export function loadSavedSwatches(): string[] {
  try {
    const raw = window.localStorage.getItem(CUSTOM_SWATCHES_KEY);
    if (!raw) return [...DECK_COLORS];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return [...DECK_COLORS];
    return parsed
      .filter((x): x is string => typeof x === "string" && isHex(x))
      .map((x) => `#${x.replace("#", "").toUpperCase()}`)
      .slice(0, 12);
  } catch {
    return [...DECK_COLORS];
  }
}

export function persistSavedSwatches(swatches: string[]): void {
  try {
    window.localStorage.setItem(CUSTOM_SWATCHES_KEY, JSON.stringify(swatches));
  } catch {
    // Ignore storage errors.
  }
}

interface ColorWheelPickerProps {
  value: string;
  swatches: string[];
  onChange: (nextHex: string) => void;
  onSaveSwatch: (hex: string) => void;
}

export function ColorWheelPicker({
  value,
  swatches,
  onChange,
  onSaveSwatch,
}: ColorWheelPickerProps) {
  const validHex = isHex(value)
    ? `#${value.replace("#", "").toUpperCase()}`
    : "#0A84FF";
  const [hsv, setHsv] = useState<[number, number, number]>(() =>
    rgbToHsv(...hexToRgb(validHex)),
  );
  const [hexText, setHexText] = useState(validHex);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wheelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (hsvToHex(...hsv) !== validHex) {
      setHsv(rgbToHsv(...hexToRgb(validHex)));
    }
    setHexText(validHex);
  }, [validHex]);

  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    const N = 264;
    const R = N / 2;
    cv.width = N;
    cv.height = N;
    const ctx = cv.getContext("2d");
    if (!ctx) return;
    const img = ctx.createImageData(N, N);
    for (let y = 0; y < N; y += 1) {
      for (let x = 0; x < N; x += 1) {
        const dx = (x + 0.5 - R) / R;
        const dy = (y + 0.5 - R) / R;
        const d = Math.hypot(dx, dy);
        const i = (y * N + x) * 4;
        if (d > 1.01) {
          img.data[i + 3] = 0;
          continue;
        }
        const h = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
        const [r, g, b] = hsvToRgb(h, Math.min(d, 1), 1);
        img.data[i] = r;
        img.data[i + 1] = g;
        img.data[i + 2] = b;
        img.data[i + 3] = clamp((1.01 - d) * R * 2, 0, 1) * 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  }, []);

  const set = (next: [number, number, number]) => {
    setHsv(next);
    onChange(hsvToHex(...next));
  };

  const fromPointer = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = wheelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const dx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    const dy = ((e.clientY - rect.top) / rect.height) * 2 - 1;
    set([
      ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360,
      Math.min(1, Math.hypot(dx, dy)),
      hsv[2] < 0.05 ? 1 : hsv[2],
    ]);
  };

  const [h, s, v] = hsv;
  const tx = 50 + Math.cos((h * Math.PI) / 180) * s * 50;
  const ty = 50 + Math.sin((h * Math.PI) / 180) * s * 50;
  const cur = hsvToHex(h, s, v);
  const full = hsvToHex(h, s, 1);

  return (
    <>
      <div className="color-row">
        <div
          className="wheel"
          ref={wheelRef}
          role="slider"
          aria-label="Hue and saturation"
          aria-valuetext={cur}
          tabIndex={0}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            fromPointer(e);
          }}
          onPointerMove={(e) => {
            if (e.buttons) fromPointer(e);
          }}
          onKeyDown={(e: ReactKeyboardEvent<HTMLDivElement>) => {
            const deltas: Record<string, [number, number]> = {
              ArrowLeft: [-6, 0],
              ArrowRight: [6, 0],
              ArrowUp: [0, 0.05],
              ArrowDown: [0, -0.05],
            };
            const st = deltas[e.key];
            if (st) {
              e.preventDefault();
              set([(h + st[0] + 360) % 360, clamp(s + st[1], 0, 1), v]);
            }
          }}
        >
          <canvas ref={canvasRef} />
          <div className="shade" style={{ opacity: 1 - v }} />
          <div
            className="thumb"
            style={{ left: `${tx}%`, top: `${ty}%`, background: cur }}
          />
        </div>

        <div className="color-side">
          <div className="field">
            <label htmlFor="bright">Brightness</label>
            <input
              id="bright"
              className="range"
              type="range"
              min={0}
              max={100}
              value={Math.round(v * 100)}
              style={{
                background: `linear-gradient(90deg, #000, ${full})`,
              }}
              onChange={(e) => set([h, s, Number(e.target.value) / 100])}
            />
          </div>

          <div className="field">
            <label htmlFor="hex">Hex</label>
            <div className="hex-wrap">
              <span className="sw" style={{ background: cur }} />
              <input
                id="hex"
                className="input mono"
                value={hexText}
                maxLength={7}
                spellCheck={false}
                onChange={(e) => {
                  const t = e.target.value;
                  setHexText(t);
                  if (isHex(t)) {
                    const n = `#${t.replace("#", "").toUpperCase()}`;
                    setHsv(rgbToHsv(...hexToRgb(n)));
                    onChange(n);
                  }
                }}
                onBlur={() => setHexText(validHex)}
              />
            </div>
          </div>
        </div>
      </div>

      <div className="swatches" role="group" aria-label="Saved swatches">
        {swatches.map((c) => (
          <button
            key={c}
            type="button"
            className="swatch"
            style={{ background: c }}
            aria-label={`Use ${c}`}
            aria-pressed={c.toUpperCase() === cur}
            onClick={() => onChange(c)}
          />
        ))}
        <button
          type="button"
          className="save-sw"
          onClick={() => onSaveSwatch(cur)}
        >
          + Save
        </button>
      </div>
    </>
  );
}

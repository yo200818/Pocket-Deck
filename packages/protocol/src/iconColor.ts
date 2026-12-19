import type { ActionConfig } from "./index";

const MAX_CACHE_ENTRIES = 256;
const colorCache = new Map<string, string | null>();
const inflightExtractions = new Map<string, Promise<string | null>>();

const EXE_BRAND_COLORS: Record<string, string> = {
  "discord.exe": "#5865F2",
  "discordptb.exe": "#5865F2",
  "discordcanary.exe": "#FAA61A",
  "spotify.exe": "#1DB954",
  "chrome.exe": "#4285F4",
  "msedge.exe": "#0078D4",
  "firefox.exe": "#FF7139",
  "brave.exe": "#FB542B",
  "opera.exe": "#FA1E4E",
  "opera_gx.exe": "#FA1E4E",
  "vivaldi.exe": "#EF3939",
  "arc.exe": "#5A7BFF",
  "code.exe": "#007ACC",
  "code - insiders.exe": "#24BFA5",
  "cursor.exe": "#6E56CF",
  "windsurf.exe": "#09B6A2",
  "obs64.exe": "#4A9EFF",
  "obs32.exe": "#4A9EFF",
  "adobe premiere pro.exe": "#9999FF",
  "afterfx.exe": "#9999FF",
  "photoshop.exe": "#31A8FF",
  "illustrator.exe": "#FF9A00",
  "steam.exe": "#66C0F4",
  "steamwebhelper.exe": "#66C0F4",
  "valorant.exe": "#FF4655",
  "valorant-win64-shipping.exe": "#FF4655",
  "cs2.exe": "#DE9B35",
  "csgo.exe": "#DE9B35",
  "fortniteclient-win64-shipping.exe": "#9D4DFF",
  "rocketleague.exe": "#0099FF",
  "leagueclient.exe": "#C8AA6E",
  "league of legends.exe": "#C8AA6E",
  "minecraft.exe": "#62B47A",
  "javaw.exe": "#62B47A",
  "epicgameslauncher.exe": "#4E9EFF",
  "slack.exe": "#E01E5A",
  "teams.exe": "#6264A7",
  "ms-teams.exe": "#6264A7",
  "telegram.exe": "#26A5E4",
  "whatsapp.exe": "#25D366",
  "blender.exe": "#F5792A",
  "figma.exe": "#A259FF",
  "davinci resolve.exe": "#FF5E5B",
  "resolve.exe": "#FF5E5B",
  "windowsterminal.exe": "#4EC9B0",
  "powershell.exe": "#2B7DE9",
  "pwsh.exe": "#2B7DE9",
  "explorer.exe": "#F5C542",
  "vlc.exe": "#FF8800",
  "zoom.exe": "#2D8CFF",
  "obsidian.exe": "#7C3AED",
  "notion.exe": "#8E93A6",
  "audacity.exe": "#0066CC",
  "notepad++.exe": "#90E59A",
};

const SCHEME_BRAND_COLORS: Record<string, string> = {
  discord: "#5865F2",
  spotify: "#1DB954",
  steam: "#66C0F4",
  obsidian: "#7C3AED",
  vscode: "#007ACC",
  "vscode-insiders": "#24BFA5",
  cursor: "#6E56CF",
  figma: "#A259FF",
  slack: "#E01E5A",
  tg: "#26A5E4",
  msteams: "#6264A7",
  "ms-settings": "#0A84FF",
  "com.epicgames.launcher": "#4E9EFF",
  "battle.net": "#00AEFF",
  riotclient: "#FF4655",
  zoommtg: "#2D8CFF",
  whatsapp: "#25D366",
  notion: "#8E93A6",
  netflix: "#E50914",
};

const HOST_BRAND_COLORS: readonly [string, string][] = [
  ["youtube.com", "#FF0033"],
  ["youtu.be", "#FF0033"],
  ["twitch.tv", "#9146FF"],
  ["netflix.com", "#E50914"],
  ["reddit.com", "#FF4500"],
  ["discord.com", "#5865F2"],
  ["discord.gg", "#5865F2"],
  ["spotify.com", "#1DB954"],
  ["github.com", "#6E8BFF"],
  ["figma.com", "#A259FF"],
  ["linear.app", "#5E6AD2"],
  ["slack.com", "#E01E5A"],
  ["stackoverflow.com", "#F48024"],
  ["linkedin.com", "#0A66C2"],
  ["instagram.com", "#E1306C"],
  ["x.com", "#1D9BF0"],
  ["twitter.com", "#1D9BF0"],
  ["mail.google.com", "#EA4335"],
  ["gmail.com", "#EA4335"],
  ["drive.google.com", "#34A853"],
  ["docs.google.com", "#4285F4"],
  ["calendar.google.com", "#4285F4"],
  ["gemini.google.com", "#4E86F5"],
  ["claude.ai", "#D97757"],
  ["chatgpt.com", "#10A37F"],
  ["openai.com", "#10A37F"],
  ["vercel.com", "#64D2FF"],
  ["amazon.", "#FF9900"],
  ["kick.com", "#53FC18"],
  ["soundcloud.com", "#FF5500"],
  ["apple.com", "#0A84FF"],
];

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) * 0.5;
  const delta = max - min;
  if (delta < 1e-6) return [0, 0, l];
  const s = l <= 0.5 ? delta / (max + min) : delta / (2 - max - min);
  let h: number;
  if (Math.abs(max - r) < 1e-6) {
    h = ((g - b) / delta + 6) % 6;
  } else if (Math.abs(max - g) < 1e-6) {
    h = (b - r) / delta + 2;
  } else {
    h = (r - g) / delta + 4;
  }
  return [h * 60, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (hp < 1) [r1, g1, b1] = [c, x, 0];
  else if (hp < 2) [r1, g1, b1] = [x, c, 0];
  else if (hp < 3) [r1, g1, b1] = [0, c, x];
  else if (hp < 4) [r1, g1, b1] = [0, x, c];
  else if (hp < 5) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  const m = l - c * 0.5;
  return [r1 + m, g1 + m, b1 + m];
}

function formatHex(r: number, g: number, b: number): string {
  const toHex = (v: number) =>
    Math.round(clamp(v, 0, 1) * 255)
      .toString(16)
      .padStart(2, "0")
      .toUpperCase();
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function cacheKeyForDataUrl(dataUrl: string): string {
  const len = dataUrl.length;
  return `${len}:${dataUrl.slice(0, 64)}:${dataUrl.slice(-48)}`;
}

function setCache(key: string, value: string | null): void {
  if (colorCache.size >= MAX_CACHE_ENTRIES) {
    colorCache.clear();
  }
  colorCache.set(key, value);
}

/**
 * Extracts a vibrant dominant accent color from an RGBA pixel buffer,
 * skipping transparent, near-black, near-white, and desaturated gray pixels.
 */
export function sampleVibrantAccentFromRgba(
  rgba: ArrayLike<number>,
): string | null {
  const BUCKETS = 24;
  const weight = new Float64Array(BUCKETS);
  const sumR = new Float64Array(BUCKETS);
  const sumG = new Float64Array(BUCKETS);
  const sumB = new Float64Array(BUCKETS);

  let fbWeight = 0;
  let fbR = 0;
  let fbG = 0;
  let fbB = 0;

  for (let i = 0; i + 3 < rgba.length; i += 4) {
    const a = rgba[i + 3];
    if (a < 120) continue;

    const r = rgba[i] / 255;
    const g = rgba[i + 1] / 255;
    const b = rgba[i + 2] / 255;

    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const delta = max - min;
    const lum = (max + min) * 0.5;

    if (lum > 0.12 && lum < 0.9) {
      fbWeight += 1;
      fbR += r;
      fbG += g;
      fbB += b;
    }

    // Filter out washed-out grays, pure white, and near-black pixels.
    if (delta < 0.14 || lum < 0.14 || lum > 0.88) continue;
    const sat = lum <= 0.5 ? delta / (max + min) : delta / (2 - max - min);
    if (sat < 0.22) continue;

    let hue: number;
    if (max === r) hue = ((g - b) / delta + 6) % 6;
    else if (max === g) hue = (b - r) / delta + 2;
    else hue = (r - g) / delta + 4;
    hue *= 60;

    const bucket = Math.floor((hue / 360) * BUCKETS) % BUCKETS;
    const w = sat * sat * Math.max(0.25, 1 - Math.abs(lum - 0.52) * 1.4);
    weight[bucket] += w;
    sumR[bucket] += r * w;
    sumG[bucket] += g * w;
    sumB[bucket] += b * w;
  }

  let bestIdx = -1;
  let bestWeight = 0;
  for (let i = 0; i < BUCKETS; i += 1) {
    if (weight[i] > bestWeight) {
      bestWeight = weight[i];
      bestIdx = i;
    }
  }

  let r: number;
  let g: number;
  let b: number;
  if (bestIdx >= 0 && bestWeight > 0.01) {
    r = sumR[bestIdx] / bestWeight;
    g = sumG[bestIdx] / bestWeight;
    b = sumB[bestIdx] / bestWeight;
  } else if (fbWeight > 0.5) {
    r = fbR / fbWeight;
    g = fbG / fbWeight;
    b = fbB / fbWeight;
  } else {
    return null;
  }

  const [h, s, l] = rgbToHsl(r, g, b);
  const adjustedS = clamp(s, 0.42, 0.92);
  const adjustedL = clamp(l, 0.48, 0.66);
  const [nr, ng, nb] = hslToRgb(h, adjustedS, adjustedL);
  return formatHex(nr, ng, nb);
}

export function getCachedIconAccent(dataUrl?: string | null): string | null | undefined {
  if (!dataUrl || !dataUrl.startsWith("data:image/")) return undefined;
  const key = cacheKeyForDataUrl(dataUrl);
  return colorCache.has(key) ? colorCache.get(key) : undefined;
}

/**
 * Decodes an image data URL on a 32x32 offscreen canvas and extracts its
 * dominant vibrant accent hex color (cached in memory).
 */
export function extractDominantAccentFromDataUrl(
  dataUrl: string,
): Promise<string | null> {
  if (
    typeof document === "undefined" ||
    !dataUrl ||
    !dataUrl.startsWith("data:image/")
  ) {
    return Promise.resolve(null);
  }
  const key = cacheKeyForDataUrl(dataUrl);
  if (colorCache.has(key)) {
    return Promise.resolve(colorCache.get(key) ?? null);
  }
  const existing = inflightExtractions.get(key);
  if (existing) return existing;

  const task = new Promise<string | null>((resolve) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      try {
        const size = 32;
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) {
          setCache(key, null);
          resolve(null);
          return;
        }
        ctx.clearRect(0, 0, size, size);
        ctx.drawImage(img, 0, 0, size, size);
        const { data } = ctx.getImageData(0, 0, size, size);
        const hex = sampleVibrantAccentFromRgba(data);
        setCache(key, hex);
        resolve(hex);
      } catch {
        setCache(key, null);
        resolve(null);
      } finally {
        inflightExtractions.delete(key);
      }
    };
    img.onerror = () => {
      setCache(key, null);
      inflightExtractions.delete(key);
      resolve(null);
    };
    img.src = dataUrl;
  });

  inflightExtractions.set(key, task);
  return task;
}

/**
 * Resolves a synchronous curated brand accent color from an action's
 * executable name, deep-link scheme, shell:AppsFolder ID, or website URL.
 */
export function resolveBrandAccentForAction(
  action?: ActionConfig | null,
): string | null {
  if (!action) return null;

  if (action.type === "launch_app") {
    const raw = (action.parameters.app_path ?? "").trim();
    if (!raw) return null;
    const lower = raw.toLowerCase();

    if (lower.startsWith("shell:appsfolder\\")) {
      if (lower.includes("spotify")) return "#1DB954";
      if (lower.includes("discord")) return "#5865F2";
      if (lower.includes("netflix")) return "#E50914";
      if (lower.includes("xbox") || lower.includes("gaming")) return "#107C10";
      if (lower.includes("calculator")) return "#0A84FF";
      if (lower.includes("terminal")) return "#4EC9B0";
      if (lower.includes("whatsapp")) return "#25D366";
      if (lower.includes("settings")) return "#0A84FF";
      if (lower.includes("store")) return "#0078D4";
      return null;
    }

    const schemeMatch = lower.match(/^([a-z][a-z0-9+.-]*):/);
    if (schemeMatch && schemeMatch[1].length > 1) {
      const hit = SCHEME_BRAND_COLORS[schemeMatch[1]];
      if (hit) return hit;
    }

    // Extract .exe filename (handling optional trailing arguments or quotes).
    const exeMatch = lower.match(/([^/\\"]+\.exe)\b/);
    if (exeMatch) {
      const hit = EXE_BRAND_COLORS[exeMatch[1]];
      if (hit) return hit;
    }
  }

  if (action.type === "open_url") {
    const raw = (action.parameters.url ?? "").trim();
    if (!raw) return null;
    try {
      const host = new URL(raw).hostname.toLowerCase().replace(/^www\./, "");
      for (const [pattern, hex] of HOST_BRAND_COLORS) {
        if (host === pattern || host.endsWith(`.${pattern}`) || host.includes(pattern)) {
          return hex;
        }
      }
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Returns true if the stored color represents an unset / legacy neutral default
 * where automatic icon coloring should apply.
 */
export function isAutoOrNeutralColor(color?: string | null): boolean {
  if (!color) return true;
  const upper = color.trim().toUpperCase();
  return upper === "" || upper === "#AEAEB2" || upper === "#8E8E93";
}

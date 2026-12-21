export type ReleaseNoteTag = "New" | "Fixed" | "Improved";

export interface ReleaseNoteItem {
  tag: ReleaseNoteTag;
  text: string;
}

export interface ReleaseNoteEntry {
  version: string;
  date: string;
  highlights: ReleaseNoteItem[];
}

export const LAST_SEEN_VERSION_STORAGE_KEY = "pocketdeck_last_seen_version";

export const RELEASE_NOTES: readonly ReleaseNoteEntry[] = [
  {
    version: "1.2.5",
    date: "Dec 2026",
    highlights: [
      {
        tag: "Fixed",
        text: "The Installed Apps menu now fits cleanly inside the editor panel with smooth scrolling, neat padding, shortened long app IDs, and a single clean search highlight.",
      },
      {
        tag: "Improved",
        text: "Switched to the clean Inter font across Desktop Studio and mobile/web—built right in so it looks sharp even offline.",
      },
      {
        tag: "Improved",
        text: "Menus and selectors now open and close with smooth, snappy animations and rotating arrows that match the matte dark look.",
      },
      {
        tag: "New",
        text: "Added subtle loading placeholders and spinners while scanning apps, checking for updates, or syncing live stats and audio.",
      },
    ],
  },
  {
    version: "1.2.4",
    date: "Dec 2026",
    highlights: [
      {
        tag: "New",
        text: "Generated app pages now include complete 15-button layouts covering focus, core shortcuts, navigation, media, and window controls.",
      },
      {
        tag: "New",
        text: "Launch buttons now include a searchable Installed Apps picker supporting Microsoft Store apps.",
      },
      {
        tag: "New",
        text: "Added this What's New changelog popup so you can see updates right after installing and anytime from Settings.",
      },
      {
        tag: "Fixed",
        text: "Drag-to-rearrange in Desktop Studio now swaps buttons smoothly and syncs immediately to connected phones.",
      },
      {
        tag: "Fixed",
        text: "The Resume Auto-Switch banner now disappears properly when an app closes and never shows raw names like WhatsApp.Root.",
      },
      {
        tag: "Fixed",
        text: "Switching to other apps no longer jumps back to Discord when that app doesn't have its own page.",
      },
      {
        tag: "Improved",
        text: "Running Apps picker hides Windows background clutter, shows clean category badges, and uses a sleek dark scrollbar.",
      },
    ],
  },
  {
    version: "1.2.3",
    date: "Dec 2026",
    highlights: [
      {
        tag: "New",
        text: "Added Pause / Resume Auto-Switch so you can stay on Home while working in an app.",
      },
      {
        tag: "Improved",
        text: "Refined default app templates with reliable out-of-the-box shortcuts and safer window focusing.",
      },
      {
        tag: "Fixed",
        text: "Added diagnostic log copying in Studio Settings for easier troubleshooting.",
      },
    ],
  },
  {
    version: "1.2.2",
    date: "Dec 2026",
    highlights: [
      {
        tag: "New",
        text: "Switch default Windows speaker and microphone devices directly from the mobile Sound Mixer.",
      },
      {
        tag: "Improved",
        text: "Volume sliders respond much faster with smoother, lag-free updates.",
      },
    ],
  },
];

export function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v/i, "");
}

export function getReleaseNoteForVersion(
  version: string,
): ReleaseNoteEntry | null {
  const clean = normalizeVersion(version);
  return RELEASE_NOTES.find((entry) => normalizeVersion(entry.version) === clean) ?? null;
}

export function formatVersionNotesFallback(
  rawNotes: string | undefined,
  version: string,
): ReleaseNoteItem[] {
  const trimmed = rawNotes?.trim();
  if (trimmed) {
    const lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.replace(/^[-*•]\s*/, "").trim())
      .filter(Boolean);
    if (lines.length > 0) {
      return lines.map((text) => ({ tag: "Improved" as const, text }));
    }
  }
  const known = getReleaseNoteForVersion(version);
  return known ? known.highlights : [];
}

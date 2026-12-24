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
    version: "1.2.6",
    date: "Dec 2026",
    highlights: [
      {
        tag: "New",
        text: "Plug-and-play LAN discovery replaces manual IP entry. PocketDeck automatically finds nearby Studio PCs on your Wi-Fi and reconnects silently even if your PC gets a new IP after a restart.",
      },
      {
        tag: "New",
        text: "Proactive update notifications on Desktop Studio and Android alert you in the background when a new release is ready, with Update Now and Later options.",
      },
      {
        tag: "Improved",
        text: "Advanced Manual IP entry stays neatly tucked away as an optional fallback for isolated VLANs or VPNs.",
      },
      {
        tag: "Improved",
        text: "What's New now focuses solely on the current installed version so release notes stay quick and easy to scan.",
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
  return (
    RELEASE_NOTES.find((entry) => normalizeVersion(entry.version) === clean) ??
    null
  );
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

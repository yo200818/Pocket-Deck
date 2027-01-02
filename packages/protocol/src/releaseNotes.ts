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
    version: "1.4.0",
    date: "Jan 2027",
    highlights: [
      {
        tag: "New",
        text: "End-to-end TLS 1.3 encryption (WSS/HTTPS via rustls) replaces unencrypted port 9420 traffic with zero silent downgrade, paired with a permanent DPAPI-protected Windows host identity and public-key pinning.",
      },
      {
        tag: "New",
        text: "Cryptographically verified pairing: QR codes carry a single-use credential and host public-key fingerprint, while 6-digit PIN pairing uses SPAKE2 with 60-second expiry, single-use rotation, and 5-attempt/30s cooldown.",
      },
      {
        tag: "New",
        text: "Android Keystore-backed encrypted vault and native TLS 1.3 WSS client keep device auth tokens and host trust credentials completely out of WebView JavaScript and localStorage, with blanket cleartext traffic disabled.",
      },
      {
        tag: "New",
        text: "Long-press any supported deck button to open a dedicated live control page with sliders, real-time readouts, and a consistent Back button that preserves your active page and connection state.",
      },
      {
        tag: "New",
        text: "Expanded real-time resource monitoring tiles (CPU per-core sparkline/clock/temp, GPU/VRAM, RAM, Disk drives & R/W throughput, Network adapters, and laptop Battery/power).",
      },
      {
        tag: "New",
        text: "Reactive Microphone button animates live from Windows Core Audio peak levels (zero audio recording) with distinct Idle, Speaking, and Muted states.",
      },
      {
        tag: "New",
        text: "Dedicated Discord & Supported Apps Voice Mixer with per-user volume (0–200%) and mute controls via local Discord RPC (with clean fallback to Windows per-app Core Audio sliders).",
      },
      {
        tag: "New",
        text: "PC Approval Relay forwards user-mode confirmation prompts to your phone with single-use request IDs and countdown timers. Elevated Windows UAC dialogs remain isolated and display as informational notices only.",
      },
      {
        tag: "Fixed",
        text: "Fixed drag-and-drop button reordering in PocketDeck Studio using pointer capture, disabled WebView2 native OLE drag interception, timestamped click suppression, and serialized revision-safe swaps.",
      },
    ],
  },
  {
    version: "1.3.1",
    date: "Dec 2026",
    highlights: [
      {
        tag: "Improved",
        text: "GitHub Actions workflows now pin every external action to an immutable 40-character commit SHA with least-privilege permissions and weekly Dependabot tracking.",
      },
      {
        tag: "Improved",
        text: "Hardened Tauri Content Security Policy directives (object-src 'none', base-uri 'self', form-action 'self') and narrowed desktop updater IPC capabilities to check and downloadAndInstall only.",
      },
      {
        tag: "Improved",
        text: "Hardened the LAN WebSocket server with message and frame size limits, per-connection and global rate limits, connection and idle timeouts, Origin validation, strict payload checks, and immediate revocation across all protected messages.",
      },
      {
        tag: "Improved",
        text: "Added magic-byte and SVG safety checks for custom icons, stricter URL scheme and script argument validation, HTTPS downgrade protection for favicon fetching, and automatic redaction of tokens, PINs, passwords, and Bearer headers in diagnostic logs and panic reports.",
      },
      {
        tag: "Fixed",
        text: "Verified active workspace dependencies report zero npm vulnerabilities; legacy code warnings remain isolated outside the active build. Encrypted LAN WebSocket transport (TLS 1.3 / WSS) is deferred to v1.4.0.",
      },
    ],
  },
  {
    version: "1.3.0",
    date: "Dec 2026",
    highlights: [
      {
        tag: "New",
        text: "Complete PocketDeck Studio redesign with Light and Dark themes, keeping the graphite deck surface consistent across both themes, plus a live Phone preview of your last saved deck.",
      },
      {
        tag: "New",
        text: "Complete Android client redesign with crisp white raised keycaps and recessed slots in Light mode, graphite keys in Dark mode, bottom navigation, landscape rail, and shared native bottom sheets.",
      },
      {
        tag: "New",
        text: "Tactile motion across both apps: action-specific key press feedback, directional page and folder transitions, smooth mixer entry, play/pause shape morph, circular theme reveal, and full reduced-motion support.",
      },
      {
        tag: "Improved",
        text: "Fullscreen deck navigation keeps Mixer one tap away in portrait and landscape, with Back returning from sheets first and then back to the same fullscreen deck page.",
      },
      {
        tag: "Improved",
        text: "Scrollable release history in What's New with versioned New, Fixed, and Improved badges alongside the update progress banner.",
      },
      {
        tag: "Fixed",
        text: "Installed Apps dropdown alignment, chevron rotation, and smooth open/close transitions plus refined icon tone detection across light and dark keycaps.",
      },
    ],
  },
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
        text: "What's New highlights the latest installed version with quick scanning.",
      },
    ],
  },
  {
    version: "1.2.5",
    date: "Dec 2026",
    highlights: [
      {
        tag: "Fixed",
        text: "The Installed Apps menu fits cleanly inside the editor panel with smooth scrolling, neat padding, and shortened app IDs.",
      },
      {
        tag: "Improved",
        text: "Bundled Inter font across Desktop Studio and mobile/web so typography stays sharp offline.",
      },
      {
        tag: "New",
        text: "Subtle skeleton shimmer loaders and inline spinners while scanning apps, checking for updates, or syncing live stats and audio.",
      },
    ],
  },
  {
    version: "1.2.4",
    date: "Dec 2026",
    highlights: [
      {
        tag: "New",
        text: "Generated app pages include 15-button layouts covering focus, shortcuts, navigation, media, and window controls.",
      },
      {
        tag: "New",
        text: "Launch buttons include a searchable Installed Apps picker supporting Microsoft Store apps.",
      },
      {
        tag: "Fixed",
        text: "Drag-to-rearrange swaps buttons smoothly and syncs immediately to connected phones.",
      },
    ],
  },
  {
    version: "1.2.3",
    date: "Dec 2026",
    highlights: [
      {
        tag: "New",
        text: "Pause / Resume Auto-Switch lets you stay on Home while working in an app.",
      },
      {
        tag: "Improved",
        text: "Refined default app templates with reliable shortcuts and safer window focusing.",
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
        text: "Volume sliders respond faster with smoother, coalesced updates.",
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

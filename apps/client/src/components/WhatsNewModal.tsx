import { useEffect } from "react";
import {
  DeckIcon,
  RELEASE_NOTES,
  normalizeVersion,
  type ReleaseNoteEntry,
} from "@pocketdeck/protocol";

interface WhatsNewModalProps {
  currentVersion: string;
  onDismiss: () => void;
}

export function WhatsNewModal({
  currentVersion,
  onDismiss,
}: WhatsNewModalProps) {
  const cleanVersion = normalizeVersion(currentVersion);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onDismiss();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onDismiss]);

  const currentEntry: ReleaseNoteEntry | undefined = RELEASE_NOTES.find(
    (entry) => normalizeVersion(entry.version) === cleanVersion,
  );
  const previousEntries = RELEASE_NOTES.filter(
    (entry) => normalizeVersion(entry.version) !== cleanVersion,
  );
  const primaryEntry = currentEntry ?? RELEASE_NOTES[0];
  const secondaryEntries = currentEntry
    ? previousEntries
    : RELEASE_NOTES.slice(1);

  return (
    <div
      className="whatsnew-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`What's New in v${cleanVersion}`}
      onClick={onDismiss}
    >
      <div className="whatsnew-card" onClick={(e) => e.stopPropagation()}>
        <div className="whatsnew-head">
          <div>
            <h2>What&apos;s New in v{cleanVersion}</h2>
            {primaryEntry?.date && (
              <span className="whatsnew-date">{primaryEntry.date}</span>
            )}
          </div>
          <button
            type="button"
            className="whatsnew-close"
            onClick={onDismiss}
            aria-label="Close What's New"
          >
            <DeckIcon name="x" size={16} />
          </button>
        </div>

        <div className="whatsnew-body">
          {primaryEntry && (
            <ul className="whatsnew-list">
              {primaryEntry.highlights.map((item, idx) => (
                <li key={`${primaryEntry.version}-${idx}`} className="whatsnew-item">
                  <span
                    className={`whatsnew-badge is-${item.tag.toLowerCase()}`}
                  >
                    {item.tag}
                  </span>
                  <span className="whatsnew-text">{item.text}</span>
                </li>
              ))}
            </ul>
          )}

          {secondaryEntries.length > 0 && (
            <div className="whatsnew-history">
              <div className="whatsnew-history-label">Previous Updates</div>
              {secondaryEntries.map((entry) => (
                <div key={entry.version} className="whatsnew-prev-block">
                  <div className="whatsnew-prev-head">
                    <strong>v{entry.version}</strong>
                    <span>{entry.date}</span>
                  </div>
                  <ul className="whatsnew-list">
                    {entry.highlights.map((item, idx) => (
                      <li key={`${entry.version}-${idx}`} className="whatsnew-item">
                        <span
                          className={`whatsnew-badge is-${item.tag.toLowerCase()}`}
                        >
                          {item.tag}
                        </span>
                        <span className="whatsnew-text">{item.text}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="whatsnew-foot">
          <button
            type="button"
            className="whatsnew-got-it"
            onClick={onDismiss}
          >
            Got it
          </button>
        </div>
      </div>
    </div>
  );
}

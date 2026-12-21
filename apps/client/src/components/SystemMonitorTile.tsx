import { useEffect, useState, type CSSProperties } from "react";
import type {
  MonitorMetricKind,
  SystemTelemetryPayload,
} from "@pocketdeck/protocol";

function thresholdColor(pct: number, fallback: string): string {
  if (pct >= 90) return "#ff453a";
  if (pct >= 75) return "#ff9f0a";
  return fallback;
}

function formatKbps(kbps: number): string {
  if (kbps >= 1024) return `${(kbps / 1024).toFixed(1)} MB/s`;
  if (kbps >= 100) return `${Math.round(kbps)} KB/s`;
  return `${kbps.toFixed(0)} KB/s`;
}

export function SystemMonitorTile({
  metric,
  telemetry,
  accent,
  label,
}: {
  metric: MonitorMetricKind;
  telemetry: SystemTelemetryPayload | null;
  accent: string;
  label: string;
}) {
  const [clock, setClock] = useState(() => new Date());

  useEffect(() => {
    if (metric !== "clock") return;
    const id = window.setInterval(() => setClock(new Date()), 1000);
    return () => window.clearInterval(id);
  }, [metric]);

  if (metric === "clock") {
    const hh = String(clock.getHours()).padStart(2, "0");
    const mm = String(clock.getMinutes()).padStart(2, "0");
    const ss = String(clock.getSeconds()).padStart(2, "0");
    return (
      <div className="mon-tile mon-clock" style={{ "--c": accent } as CSSProperties}>
        <span className="mon-clock-time">
          {hh}:{mm}
        </span>
        <span className="mon-sub">:{ss} · {label}</span>
      </div>
    );
  }

  if (metric === "network") {
    if (!telemetry) {
      return (
        <div className="mon-tile mon-net" style={{ "--c": accent } as CSSProperties} aria-label={`${label} loading`}>
          <span className="skeleton" style={{ width: 46, height: 10 }} aria-hidden="true" />
          <span className="skeleton" style={{ width: 38, height: 10 }} aria-hidden="true" />
          <span className="mon-sub">{label}</span>
        </div>
      );
    }
    const down = formatKbps(telemetry.networkDownKbps);
    const up = formatKbps(telemetry.networkUpKbps);
    return (
      <div className="mon-tile mon-net" style={{ "--c": accent } as CSSProperties}>
        <span className="mon-net-down" style={{ color: accent }}>↓ {down}</span>
        <span className="mon-net-up">↑ {up}</span>
        <span className="mon-sub">{label}</span>
      </div>
    );
  }

  if (!telemetry) {
    return (
      <div className="mon-tile" aria-label={`${label} loading`}>
        <span
          className="skeleton"
          style={{
            width: "min(50px, calc(var(--key) * 0.5))",
            height: "min(50px, calc(var(--key) * 0.5))",
            borderRadius: "50%",
          }}
          aria-hidden="true"
        />
        <span className="skeleton" style={{ width: "72%", height: 3 }} aria-hidden="true" />
        <span className="mon-sub">{label}</span>
      </div>
    );
  }

  const pct =
    metric === "cpu"
      ? telemetry?.cpuPercent ?? 0
      : metric === "ram"
        ? telemetry?.ramPercent ?? 0
        : metric === "gpu"
          ? telemetry?.gpuPercent ?? null
          : telemetry?.diskPercent ?? 0;

  const displayVal = pct === null ? "N/A" : `${Math.round(pct)}%`;
  const ringPct = pct === null ? 0 : Math.min(100, Math.max(0, pct));
  const strokeColor = pct === null ? accent : thresholdColor(ringPct, accent);
  const subLabel =
    metric === "ram" && telemetry
      ? `${telemetry.ramUsedGb.toFixed(1)}/${telemetry.ramTotalGb.toFixed(0)}G`
      : label;

  const r = 18;
  const circ = 2 * Math.PI * r;
  const offset = circ * (1 - ringPct / 100);

  return (
    <div className="mon-tile">
      <div className="mon-ring-wrap">
        <svg viewBox="0 0 44 44" className="mon-ring-svg" aria-hidden="true">
          <circle cx="22" cy="22" r={r} className="mon-ring-track" />
          <circle
            cx="22"
            cy="22"
            r={r}
            className="mon-ring-fill"
            style={{
              stroke: strokeColor,
              strokeDasharray: circ,
              strokeDashoffset: offset,
            }}
          />
        </svg>
        <span
          className="mon-ring-text"
          style={{ color: ringPct >= 75 ? strokeColor : "#fff" }}
        >
          {displayVal}
        </span>
      </div>
      <div className="mon-bar" aria-hidden="true">
        <div
          className="mon-bar-fill"
          style={{ width: `${ringPct}%`, background: strokeColor }}
        />
      </div>
      <span className="mon-sub">{subLabel}</span>
    </div>
  );
}

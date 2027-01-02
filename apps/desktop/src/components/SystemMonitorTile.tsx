import { useEffect, useState } from "react";
import {
  formatKbps,
  type MonitorMetricKind,
  type SystemTelemetryPayload,
} from "@pocketdeck/protocol";

function thresholdClass(pct: number): "ok" | "warn" | "crit" {
  if (pct >= 90) return "crit";
  if (pct >= 75) return "warn";
  return "ok";
}

export function SystemMonitorTile({
  metric,
  telemetry,
  accent,
  size,
  label,
}: {
  metric: MonitorMetricKind;
  telemetry: SystemTelemetryPayload | null;
  accent: string;
  size: number;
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
      <div className="mon-tile mon-clock" style={{ "--c": accent } as React.CSSProperties}>
        <span className="mon-val" style={{ fontSize: Math.max(13, Math.round(size * 0.22)) }}>
          {hh}:{mm}
        </span>
        <span className="mon-sub">:{ss} · {label}</span>
      </div>
    );
  }

  if (metric === "battery") {
    const batPct = telemetry?.batteryPercent;
    const charging = telemetry?.batteryCharging;
    const plugged = telemetry?.powerPluggedIn;
    if (batPct === null || batPct === undefined) {
      return (
        <div className="mon-tile" style={{ "--c": accent } as React.CSSProperties}>
          <span className="mon-val" style={{ fontSize: Math.max(12, Math.round(size * 0.2)) }}>
            AC
          </span>
          <span className="mon-sub">{plugged ? "Plugged In" : "Desktop"}</span>
        </div>
      );
    }
    const batLevel = batPct <= 15 && !charging ? "crit" : charging ? "good" : "ok";
    return (
      <div className="mon-tile" style={{ "--c": accent } as React.CSSProperties} data-level={batLevel}>
        <span className="mon-val" style={{ fontSize: Math.max(13, Math.round(size * 0.22)) }}>
          {charging ? "⚡" : ""}{Math.round(batPct)}%
        </span>
        <span className="mon-sub">{charging ? "Charging" : label}</span>
      </div>
    );
  }

  if (metric === "system") {
    if (!telemetry) {
      return (
        <div className="mon-tile" style={{ "--c": accent } as React.CSSProperties} aria-label={`${label} loading`}>
          <span className="skeleton" style={{ width: 42, height: 10 }} aria-hidden="true" />
          <span className="mon-sub">{label}</span>
        </div>
      );
    }
    return (
      <div className="mon-tile" style={{ "--c": accent } as React.CSSProperties}>
        <span className="mon-net-line is-primary">CPU {Math.round(telemetry.cpuPercent)}%</span>
        <span className="mon-net-line is-secondary">RAM {Math.round(telemetry.ramPercent)}%</span>
        <span className="mon-sub">{label}</span>
      </div>
    );
  }

  if (metric === "network") {
    if (!telemetry) {
      return (
        <div className="mon-tile" style={{ "--c": accent } as React.CSSProperties} aria-label={`${label} loading`}>
          <span className="skeleton" style={{ width: 42, height: 10 }} aria-hidden="true" />
          <span className="skeleton" style={{ width: 36, height: 10 }} aria-hidden="true" />
          <span className="mon-sub">{label}</span>
        </div>
      );
    }
    const down = formatKbps(telemetry.networkDownKbps);
    const up = formatKbps(telemetry.networkUpKbps);
    return (
      <div className="mon-tile" style={{ "--c": accent } as React.CSSProperties}>
        <span className="mon-net-line is-primary">↓ {down}</span>
        <span className="mon-net-line is-secondary">↑ {up}</span>
        <span className="mon-sub">{label}</span>
      </div>
    );
  }

  if (!telemetry) {
    const ringSize = Math.max(36, Math.round(size * 0.46));
    return (
      <div className="mon-tile" aria-label={`${label} loading`}>
        <span
          className="skeleton"
          style={{ width: ringSize, height: ringSize, borderRadius: "50%" }}
          aria-hidden="true"
        />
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
  const level = pct === null ? "ok" : thresholdClass(ringPct);
  const sub =
    metric === "ram" && telemetry
      ? `${telemetry.ramUsedGb.toFixed(1)}G`
      : label;

  const r = 18;
  const circ = 2 * Math.PI * r;
  const offset = circ * (1 - ringPct / 100);
  const ringSize = Math.max(36, Math.round(size * 0.46));

  return (
    <div className="mon-tile" style={{ "--c": accent } as React.CSSProperties} data-level={level}>
      <div className="mon-ring-wrap" style={{ width: ringSize, height: ringSize }}>
        <svg viewBox="0 0 44 44" className="mon-ring-svg" aria-hidden="true">
          <circle cx="22" cy="22" r={r} className="mon-ring-track" />
          <circle
            cx="22"
            cy="22"
            r={r}
            className="mon-ring-fill"
            style={{
              strokeDasharray: circ,
              strokeDashoffset: offset,
            }}
          />
        </svg>
        <span
          className="mon-ring-text"
          style={{ fontSize: Math.max(9, Math.round(ringSize * 0.24)) }}
        >
          {displayVal}
        </span>
      </div>
      <span className="mon-sub">{sub}</span>
    </div>
  );
}

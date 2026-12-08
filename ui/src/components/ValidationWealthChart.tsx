import type { Data } from "plotly.js";
import type { PairedComparison, Period } from "../types";
import Plot from "./Plot";

type WealthPaths = NonNullable<
  PairedComparison["results"][number]["wealth_log_f32"]
>;

function wealthSeries(encoded: string) {
  const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  return Array.from({ length: bytes.length / 4 }, (_, month) => {
    const log = view.getFloat32(month * 4, true);
    if (log === -Infinity) return 0;
    return Number.isFinite(log)
      ? Math.max(
          Number.MIN_VALUE,
          Math.exp(Math.min(log, Math.log(Number.MAX_VALUE))),
        )
      : null;
  });
}

function validationMonths(start: string, length: number) {
  const [year, month] = start.split("-").map(Number);
  // Each path starts with $1 before the first Validation month's return.
  const baseline = year * 12 + month - 2;
  return Array.from({ length }, (_, offset) => {
    const index = baseline + offset;
    return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
  });
}

export function ValidationChartButton({
  label,
  available,
  expanded,
  chartId,
  onToggle,
}: {
  label: string;
  available: boolean;
  expanded: boolean;
  chartId: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className="secondary"
      disabled={!available}
      aria-label={label}
      aria-expanded={expanded}
      aria-controls={expanded ? chartId : undefined}
      title={available ? "Кривые капитала" : "Кривые капитала недоступны"}
      onClick={onToggle}
    >
      <span aria-hidden="true">↗</span>
    </button>
  );
}

export default function ValidationWealthChart({
  title,
  paths,
  userLabel,
  optimizedLabel = "Оптимизированный портфель",
  period,
}: {
  title: string;
  paths: WealthPaths;
  userLabel: string;
  optimizedLabel?: string;
  period?: Period;
}) {
  const data: Data[] = [];
  for (const [key, name, color] of [
    ["user", userLabel, "#197b83"],
    ["optimized", optimizedLabel, "#b34b71"],
  ] as const) {
    if (!paths[key]) continue;
    const y = wealthSeries(paths[key]);
    data.push({
      type: "scatter",
      mode: "lines",
      name,
      y,
      x: period
        ? validationMonths(period.start, y.length)
        : y.map((_, month) => month),
      line: { color },
      hovertemplate: "%{y:.4g}<extra>%{fullData.name}</extra>",
    });
  }
  return (
    <Plot
      title={title}
      data={data}
      height={340}
      layout={{
        hovermode: "x unified",
        xaxis: period
          ? {
              type: "date",
              title: { text: "Месяц Validation" },
              hoverformat: "%Y-%m",
            }
          : { title: { text: "Месяц выборки" } },
        yaxis: {
          type: "log",
          title: { text: "Капитал из $1 после комиссий и налогов (лог.)" },
        },
      }}
    />
  );
}

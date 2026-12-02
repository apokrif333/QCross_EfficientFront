import { useState } from "react";
import type { Data } from "plotly.js";
import type { BenchmarkHistory } from "../types";
import { matchedBenchmark } from "../lib/benchmark";
import Plot from "./Plot";

export function drawdowns(wealth: (number | null)[]): (number | null)[] {
  let peak = 0;
  let missing = false;
  return wealth.map((value) => {
    if (value == null || !Number.isFinite(value) || value < 0) missing = true;
    if (missing || value == null) return null;
    peak = Math.max(peak, value);
    return peak > 0 ? value / peak - 1 : null;
  });
}

export default function PortfolioPathCharts({
  titleSuffix,
  months,
  paths,
  benchmark,
  gross,
}: {
  titleSuffix: string;
  months: string[];
  paths: { name: string; wealth: (number | null)[] }[];
  benchmark?: BenchmarkHistory;
  gross?: boolean;
}) {
  const [scale, setScale] = useState<"linear" | "log">("linear");
  const overlap =
    benchmark &&
    paths[0] &&
    matchedBenchmark(
      { months, wealth: paths[0].wealth },
      benchmark,
      gross ? "gross" : "net",
    )[0];
  let dates = [months[0], ...months];
  let displayed = paths;
  if (benchmark && overlap) {
    const { start, months: common, benchmarkWealth } = overlap;
    const [year, month] = common[0].split("-").map(Number);
    dates = [
      month === 1
        ? `${year - 1}-12`
        : `${year}-${String(month - 1).padStart(2, "0")}`,
      ...common,
    ];
    displayed = paths.map(({ name, wealth }) => {
      const initial = wealth[start];
      return {
        name,
        wealth: wealth
          .slice(start, start + common.length + 1)
          .map((value) =>
            value == null || initial == null || initial <= 0
              ? null
              : value / initial,
          ),
      };
    });
    displayed.push({
      name: `Benchmark · ${benchmark.ticker}`,
      wealth: benchmarkWealth,
    });
  }
  return (
    <>
      <div className="wealth-scale">
        <div className="segmented" role="group" aria-label="Шкала капитала">
          <button
            type="button"
            className={scale === "linear" ? "active" : ""}
            aria-pressed={scale === "linear"}
            onClick={() => setScale("linear")}
          >
            Обычная
          </button>
          <button
            type="button"
            className={scale === "log" ? "active" : ""}
            aria-pressed={scale === "log"}
            onClick={() => setScale("log")}
          >
            Логарифмическая
          </button>
        </div>
      </div>
      {overlap && (
        <p className="hint">
          Общий непрерывный период сравнения {overlap.months[0]} —{" "}
          {overlap.months.at(-1)}. Начальный капитал каждого ряда равен 1.
        </p>
      )}
      <Plot
        title={`Капитал: ${titleSuffix}`}
        data={displayed.map(({ name, wealth }): Data => ({
          type: "scatter",
          mode: "lines",
          name,
          x: dates,
          y:
            scale === "log"
              ? wealth.map((value) => (value === 0 ? null : value))
              : wealth,
        }))}
        layout={{ yaxis: { type: scale } }}
      />
      <Plot
        title={`Просадки: ${titleSuffix}`}
        data={displayed.map(({ name, wealth }): Data => ({
          type: "scatter",
          mode: "lines",
          name,
          x: dates,
          y: drawdowns(wealth),
          hovertemplate: "%{fullData.name}<br>%{x}: %{y:.2%}<extra></extra>",
        }))}
        layout={{ yaxis: { title: { text: "Просадка" }, tickformat: ".0%" } }}
      />
    </>
  );
}

import { useState } from "react";
import type { Data } from "plotly.js";
import type {
  DownsideSensitivity as Sensitivity,
  DownsideSensitivityStats,
  DownsideStrategy,
} from "../types";
import Plot from "./Plot";

const strategies: Record<DownsideStrategy, string> = {
  portfolio: "Portfolio TV",
  per_asset_hedge: "Per-Asset TV → Hedge Portfolio",
  per_asset_remaining: "Per-Asset TV → Remaining Assets",
};
const metrics: Record<keyof DownsideSensitivityStats, string> = {
  cagr: "CAGR",
  drawdown: "Макс. просадка",
  volatility: "Годовая волатильность",
};

export default function DownsideSensitivity({
  sensitivity,
  side: selectedSide,
}: {
  sensitivity: Sensitivity;
  side?: "net" | "gross";
}) {
  const [localSide, setLocalSide] = useState<"net" | "gross">("net");
  const side = selectedSide ?? localSide;
  const [dimension, setDimension] = useState<
    "lookback_months" | "target_annual"
  >("lookback_months");
  const [metric, setMetric] = useState<keyof DownsideSensitivityStats>("cagr");
  const byLookback = dimension === "lookback_months";
  const data = (Object.entries(strategies) as [DownsideStrategy, string][]).map(
    ([strategy, name]): Data => {
      const points = sensitivity.points.filter(
        (p) =>
          p.strategy === strategy &&
          (byLookback
            ? p.target_annual === sensitivity.target_annual
            : p.lookback_months === sensitivity.lookback_months),
      );
      points.sort((a, b) => a[dimension] - b[dimension]);
      return {
        type: "scatter",
        mode: "lines+markers",
        name,
        x: points.map((p) => p[dimension]),
        y: points.map((p) => p[side][metric]),
      };
    },
  );
  const x = sensitivity.points.map((p) => p[dimension]);
  const benchmark = (name: string, value: number | null): Data => ({
    type: "scatter",
    mode: "lines",
    name,
    x: [Math.min(...x), Math.max(...x)],
    y: [value, value],
    line: { dash: "dot" },
  });
  data.push(benchmark("Пассивный портфель", sensitivity.passive[side][metric]));
  if (sensitivity.optimized)
    data.push(
      benchmark(
        sensitivity.optimized.objective
          ? `Efficient Frontier · ${sensitivity.optimized.objective}`
          : "Efficient Frontier",
        sensitivity.optimized[side][metric],
      ),
    );

  return (
    <>
      <h4>Чувствительность Target Volatility</h4>
      <div className="rolling-controls">
        {!selectedSide && (
          <label>
            База доходности TV
            <select
              value={side}
              onChange={(e) => setLocalSide(e.target.value as typeof localSide)}
            >
              <option value="net">После комиссий и налогов</option>
              <option value="gross">До комиссий и налогов</option>
            </select>
          </label>
        )}
        <label>
          Изменяемый параметр TV
          <select
            value={dimension}
            onChange={(e) => setDimension(e.target.value as typeof dimension)}
          >
            <option value="lookback_months">Период, месяцев</option>
            <option value="target_annual">Целевая downside volatility</option>
          </select>
        </label>
        <label>
          Метрика чувствительности TV
          <select
            value={metric}
            onChange={(e) => setMetric(e.target.value as typeof metric)}
          >
            {Object.entries(metrics).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="hint">
        {sensitivity.scope === "bootstrap_validation"
          ? `Медианы по ${sensitivity.iterations} общим сценариям Bootstrap Validation.`
          : "Сравнение на полном историческом периоде."}{" "}
        Второй параметр фиксирован на значении исходного расчёта.
      </p>
      <Plot
        title="Чувствительность Target Volatility"
        data={data}
        layout={{
          hovermode: "x unified",
          xaxis: {
            title: {
              text: byLookback
                ? "Период, месяцев"
                : "Целевая downside volatility",
            },
            tickformat: byLookback ? "d" : ".2%",
          },
          yaxis: { title: { text: metrics[metric] }, tickformat: ".1%" },
        }}
      />
    </>
  );
}

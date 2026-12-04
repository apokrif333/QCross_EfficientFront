import { useMemo, useState } from "react";
import type { Data } from "plotly.js";
import { escapeHtml, number, percent } from "../lib/display";
import {
  isRatio,
  stabilityHeatmapRows,
  stabilityMetrics,
  summarizeStability,
  unit,
  type StabilityMetric,
  type StabilityResult,
  type StabilitySample,
} from "../lib/rebalancingStability";
import Plot from "./Plot";
import { useTableSort } from "./useTableSort";

const summaryColumns = [
  ["mean", "Mean"],
  ["median", "Median"],
  ["sd", "SD"],
  ["p5", "P5"],
  ["p95", "P95"],
  ["min", "Min"],
  ["max", "Max"],
  ["win", "Win Rate"],
  ["plateau", "В плато"],
  ["count", "Ребалансировок"],
  ["annualCount", "Ребалансировок в год"],
  ["noRebalancing", "Без ребалансировок"],
  ["maxDeviation", "Макс. отклонение веса"],
  ["turnover", "Оборот в год"],
  ["commissions", "Комиссии в год"],
  ["tax", "Налог в год"],
] as const;
const displayPercent = new Set([
  "win",
  "plateau",
  "noRebalancing",
  "maxDeviation",
  "turnover",
  "commissions",
  "tax",
]);

export function StabilityDiagnostics({ sample }: { sample: StabilitySample }) {
  const diagnostics = sample.diagnostics;
  if (!diagnostics) return null;
  return (
    <details className="settings-disclosure">
      <summary>Диагностика синтетических активов</summary>
      <p className="hint">
        Δ означает синтетическое значение минус исходное. MAE — среднее
        абсолютное отклонение.
      </p>
      <div className="table-scroll">
        <table aria-label="Отклонения CAGR и волатильности">
          <thead>
            <tr>
              <th>Актив</th>
              <th>
                Δ CAGR, п. п.
                <br />
                Mean / P5 / P95 / MAE
              </th>
              <th>
                Δ Vol, п. п.
                <br />
                Mean / P5 / P95 / MAE
              </th>
            </tr>
          </thead>
          <tbody>
            {diagnostics.assets.map(({ ticker, cagr, volatility }, i) => (
              <tr key={i}>
                <th scope="row">{ticker}</th>
                {[cagr, volatility].map((values, j) => (
                  <td key={j}>
                    {[values.mean, values.p5, values.p95, values.mae]
                      .map((v) => number(v == null ? v : 100 * v, 4))
                      .join(" / ")}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="table-scroll">
        <table aria-label="Отклонения корреляций">
          <thead>
            <tr>
              <th>Пара активов</th>
              <th>Mean</th>
              <th>P5</th>
              <th>P95</th>
              <th>MAE</th>
            </tr>
          </thead>
          <tbody>
            {diagnostics.correlations.map((row, i) => (
              <tr key={i}>
                <th scope="row">{row.pair}</th>
                {[row.mean, row.p5, row.p95, row.mae].map((value, j) => (
                  <td key={j}>{number(value, 4)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

export default function RebalancingStabilityResults({
  result,
  historical,
}: {
  result: StabilityResult;
  historical: boolean;
}) {
  const [metric, setMetric] = useState<StabilityMetric>("sharpe");
  const [plateauMetric, setPlateauMetric] = useState<StabilityMetric>("sharpe");
  const [tolerance, setTolerance] = useState(0.02);
  const [baseline, setBaseline] = useState("calendar_12");
  const heatmap = useMemo(
    () => stabilityHeatmapRows(result, baseline),
    [result, baseline],
  );
  const rows = useMemo(
    () =>
      summarizeStability(result, metric, baseline, plateauMetric, tolerance),
    [result, metric, baseline, plateauMetric, tolerance],
  );
  const table = useTableSort(
    rows,
    (row, key: "label" | (typeof summaryColumns)[number][0]) => row[key],
  );
  const title = stabilityMetrics[metric];
  const ruleLabels = result.rules.map(({ label }) => label);
  const benchmarkLabel = result.rules.find(({ id }) => id === baseline)!.label;
  const options = Object.entries(stabilityMetrics).map(([key, label]) => (
    <option key={key} value={key}>
      {label}
    </option>
  ));
  const graph: Data[] = (["mean", "median", "p5", "p95"] as const).map(
    (key, i) => ({
      type: "scatter",
      mode: "lines+markers",
      x: ruleLabels,
      y: rows.map((row) => row[key]),
      name: ["Mean", "Median", "P5", "P95"][i],
    }),
  );
  graph.push({
    type: "scatter",
    mode: "lines+markers",
    x: ruleLabels,
    y: rows.map((row) => row.win),
    yaxis: "y2",
    name: "Win Rate",
  });

  return (
    <>
      <div className="rolling-controls">
        <label>
          Benchmark правил
          <select
            value={baseline}
            onChange={(e) => setBaseline(e.target.value)}
          >
            <option value="calendar_12">Каждый год</option>
            <option value="calendar_None">Buy & Hold</option>
          </select>
        </label>
        <label>
          Метрика плато
          <select
            value={plateauMetric}
            onChange={(e) =>
              setPlateauMetric(e.target.value as StabilityMetric)
            }
          >
            {options}
          </select>
        </label>
        <label>
          Допуск плато{isRatio(plateauMetric) ? "" : ", п. п."}
          <input
            type="number"
            min={0}
            step="any"
            value={tolerance}
            onChange={(e) => setTolerance(Math.max(0, Number(e.target.value)))}
          />
        </label>
      </div>
      <p className="hint">
        {result.return_basis === "real" ? "Real" : "Nominal"} · Net. Δ = правило
        − Benchmark на той же траектории. Цвет показывает среднее Δ по всей
        выборке. Зелёный означает улучшение, насыщенность рассчитывается
        отдельно для каждой метрики.
      </p>
      <Plot
        title={
          historical
            ? "Исторические замены · среднее Δ по правилам"
            : "Stationary Bootstrap · среднее Δ по правилам"
        }
        height={390}
        data={[
          {
            type: "heatmap",
            x: ruleLabels,
            y: heatmap.map(({ metric }) => stabilityMetrics[metric]),
            z: heatmap.map(({ colors }) => colors),
            customdata: heatmap.map(({ metric, cells }) =>
              cells.map(
                ({ mean, count }) =>
                  `${mean != null && mean > 0 ? "+" : ""}${number(mean, 4)}${unit(metric)}<br>Сопоставимых наблюдений: ${count}`,
              ),
            ),
            colorscale: [
              [0, "#a5454b"],
              [0.5, "#f4f8f8"],
              [1, "#236b4f"],
            ],
            zmin: -1,
            zmax: 1,
            hoverongaps: false,
            colorbar: {
              tickvals: [-1, 0, 1],
              ticktext: ["Хуже", "0", "Лучше"],
            },
            hovertemplate: `%{y} · %{x}<br>Benchmark: ${escapeHtml(benchmarkLabel)}<br>Среднее Δ: %{customdata}<extra></extra>`,
          },
        ]}
        layout={{
          xaxis: { automargin: true, tickangle: -40 },
          yaxis: { type: "category", autorange: "reversed", automargin: true },
        }}
      />
      <label className="settings-field">
        Метрика сводки
        <select
          value={metric}
          onChange={(e) => setMetric(e.target.value as StabilityMetric)}
        >
          {options}
        </select>
      </label>
      <Plot
        title={`Сводка по правилам · ${title}`}
        data={graph}
        layout={{
          xaxis: { automargin: true },
          yaxis: { title: { text: `Δ ${title}${unit(metric)}` } },
          yaxis2: {
            overlaying: "y",
            side: "right",
            range: [0, 1],
            tickformat: ".0%",
            title: { text: "Win Rate" },
          },
        }}
      />
      <div className="table-scroll">
        <table aria-label="Сводка устойчивости правил ребалансировки">
          <thead>
            <tr>
              {table.header("label", "Правило", {
                firstDirection: "ascending",
              })}
              {summaryColumns.map(([key, label]) => table.header(key, label))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row) => (
              <tr key={row.id}>
                <th scope="row">
                  {row.label}
                  <br />
                  <small>
                    Δ: {row.valid} · плато: {row.plateauAvailable}
                  </small>
                </th>
                {summaryColumns.map(([key]) => (
                  <td key={key}>
                    {displayPercent.has(key)
                      ? percent(row[key])
                      : number(row[key])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="hint">
        Максимальное отклонение веса измеряется перед сделками. Ликвидация
        входит в затраты и оборот. Плато измеряется от лучшего допустимого
        значения выбранной метрики внутри траектории. Win Rate считает строгие
        победы среди сопоставимых наблюдений. Портфели с общими активами и
        пересекающейся историей статистически зависимы.
      </p>
    </>
  );
}

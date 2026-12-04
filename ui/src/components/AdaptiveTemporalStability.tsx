import { useState } from "react";
import type { Data, Layout } from "plotly.js";
import {
  adaptiveStrategyName,
  type AdaptiveAdvantageMetric,
  type AdaptiveTemporalHorizon,
  type AdaptiveTemporalResult,
  type AdaptiveWindowMetric,
  type AdaptiveWindowMode,
} from "../lib/adaptiveMomentum";
import { number, percent } from "../lib/display";
import { range } from "../lib/pairwiseMomentum";
import Plot from "./Plot";

const metrics = [
  ["cagr", "CAGR", percent, ".1%"],
  ["volatility", "Годовая волатильность", percent, ".1%"],
  ["drawdown", "Максимальная просадка", percent, ".1%"],
  ["sharpe", "Sharpe Ratio", number, ".2f"],
  ["risk_exposure", "Рыночная экспозиция", percent, ".1%"],
] as const satisfies readonly [
  AdaptiveWindowMetric,
  string,
  typeof number,
  string,
][];
const advantages = [
  ["cagr_delta", "Δ CAGR", " п. п."],
  ["sharpe_delta", "Δ Sharpe", ""],
  ["volatility_reduction", "Сокращение волатильности", "%"],
  ["drawdown_reduction", "Сокращение максимальной просадки", "%"],
] as const satisfies readonly [AdaptiveAdvantageMetric, string, string][];
const statistics = ["mean", "median", "sd", "p5", "p95", "min", "max"] as const;
const palette = ["#23656b", "#5376a1", "#602c47", "#a47337", "#6745a2"];
const advantageValue = (value: number | null | undefined, unit: string) =>
  value == null ? "—" : `${number(value, 2)}${unit}`;

export default function AdaptiveTemporalStability({
  results,
}: {
  results: Record<AdaptiveTemporalHorizon, AdaptiveTemporalResult>;
}) {
  const [horizon, setHorizon] = useState<AdaptiveTemporalHorizon>("10");
  const [mode, setMode] = useState<AdaptiveWindowMode>("rolling");
  const [chartMetric, setChartMetric] = useState<
    AdaptiveWindowMetric | AdaptiveAdvantageMetric
  >("cagr");
  const data = results[horizon];
  const windows =
    mode === "rolling"
      ? data.windows
      : data.windows.filter((_, i) => i % Number(horizon) === 0);
  const summary = data.summaries[mode];
  const fixed = Object.keys(summary).find((key) => key.startsWith("mom_"));
  const strategies = [
    "buy_hold",
    ...(fixed ? [fixed] : []),
    "adaptive",
    "static",
    ...("optimized_static" in summary ? ["optimized_static"] : []),
  ];
  const rivals = strategies.filter((key) => key !== "adaptive");
  const colors = Object.fromEntries(
    strategies.map((key, i) => [key, palette[i]]),
  );
  const dates = windows.map(range);
  const baseLayout: Partial<Layout> = {
    xaxis: { type: "category", tickangle: -30, automargin: true },
    legend: {
      orientation: "h",
      x: 0,
      y: 1.05,
      yanchor: "bottom",
      font: { size: 11 },
    },
    margin: { l: 65, r: 24, t: 42, b: 115 },
  };
  const trace = (
    key: string,
    y: (number | null)[],
    format: string,
    unit = "",
  ): Data => ({
    type: "scatter",
    mode: "lines+markers",
    name: adaptiveStrategyName(key),
    x: dates,
    y,
    line: { color: colors[key] },
    hovertemplate: `%{x}<br>%{y:${format}}${unit}`,
  });
  const strategyMetric = metrics.find(([key]) => key === chartMetric);
  const advantageMetric = advantages.find(([key]) => key === chartMetric);
  const chartTitle = strategyMetric?.[1] ?? advantageMetric?.[1];
  const chartData = strategyMetric
    ? strategies.map((key) =>
        trace(
          key,
          windows.map((row) => row.strategies[key][strategyMetric[0]]),
          strategyMetric[3],
        ),
      )
    : advantageMetric
      ? rivals.map((key) =>
          trace(
            key,
            windows.map((row) => row.advantages[key][advantageMetric[0]]),
            ".2f",
            advantageMetric[2],
          ),
        )
      : [];
  return (
    <section
      className="subsection"
      aria-label="Устойчивость Adaptive Momentum во времени"
    >
      <h3 className="settings-subheading">Устойчивость во времени</h3>
      <div className="rolling-controls">
        <label>
          Длина интервала
          <select
            value={horizon}
            onChange={(e) =>
              setHorizon(e.target.value as AdaptiveTemporalHorizon)
            }
          >
            <option value="5">5 лет</option>
            <option value="10">10 лет</option>
            <option value="20">20 лет</option>
          </select>
        </label>
        <label>
          Тип интервалов
          <select
            value={mode}
            onChange={(e) => setMode(e.target.value as AdaptiveWindowMode)}
          >
            <option value="rolling">Скользящие, шаг 12 месяцев</option>
            <option value="disjoint">Непересекающиеся блоки</option>
          </select>
        </label>
        <label>
          Показатель на графике
          <select
            value={chartMetric}
            onChange={(e) =>
              setChartMetric(e.target.value as typeof chartMetric)
            }
          >
            <optgroup label="Показатели стратегий">
              {metrics.map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </optgroup>
            <optgroup label="Преимущества Adaptive MOM">
              {advantages.map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
      </div>
      <p className="hint">
        Все показатели рассчитаны после комиссий и налогов. Скользящие окна
        статистически зависимы из-за пересечения. Непересекающиеся окна тоже
        могут быть зависимы.
      </p>
      {windows.length === 0 ? (
        <p role="status">
          После разминки истории недостаточно для полного интервала выбранной
          длины.
        </p>
      ) : (
        <>
          <Plot
            title={`${chartTitle} по интервалам`}
            data={chartData}
            layout={{
              ...baseLayout,
              yaxis: {
                title: { text: chartTitle },
                automargin: true,
                ...(strategyMetric
                  ? { tickformat: strategyMetric[3] }
                  : {
                      ticksuffix: advantageMetric?.[2],
                      zeroline: true,
                      rangemode: "tozero",
                    }),
              },
            }}
          />
          <h4>Сводка преимуществ</h4>
          <p className="hint">
            Положительные значения означают преимущество Adaptive MOM. Доля
            побед считается среди интервалов с доступным сравнением.
          </p>
          <div className="table-scroll">
            <table aria-label="Сводка преимуществ Adaptive MOM по интервалам">
              <thead>
                <tr>
                  {[
                    "Стратегия сравнения",
                    "Показатель",
                    "Mean",
                    "Median",
                    "SD",
                    "P5",
                    "P95",
                    "Min",
                    "Max",
                    "Сопоставимых окон",
                    "Доля побед",
                  ].map((title) => (
                    <th key={title} scope="col">
                      {title}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rivals.flatMap((key) =>
                  advantages.map(([metric, title, unit]) => {
                    const row = summary[key][metric];
                    return (
                      <tr key={`${key}-${metric}`}>
                        <th scope="row">{adaptiveStrategyName(key)}</th>
                        <td>{title}</td>
                        {statistics.map((stat) => (
                          <td key={stat}>{advantageValue(row[stat], unit)}</td>
                        ))}
                        <td>{row.count}</td>
                        <td>{percent(row.win_share, 1)}</td>
                      </tr>
                    );
                  }),
                )}
              </tbody>
            </table>
          </div>
          <h4>Результаты по интервалам</h4>
          <p className="hint">
            Последние четыре колонки сравнивают Adaptive MOM со стратегией в
            строке.
          </p>
          <div className="table-scroll trend-table-scroll">
            <table
              className="trend-table"
              aria-label="Подробные результаты Adaptive MOM по интервалам"
            >
              <thead>
                <tr>
                  <th scope="col">Интервал</th>
                  <th scope="col">Стратегия</th>
                  {metrics.map(([key, title]) => (
                    <th key={key} scope="col">
                      {title}
                    </th>
                  ))}
                  {advantages.map(([key, title]) => (
                    <th key={key} scope="col">
                      {title}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {windows.flatMap((row) =>
                  strategies.map((key) => (
                    <tr key={`${row.start}-${key}`}>
                      <th scope="row">{range(row)}</th>
                      <td>{adaptiveStrategyName(key)}</td>
                      {metrics.map(([metric, , format]) => (
                        <td key={metric}>
                          {format(row.strategies[key][metric], 2)}
                        </td>
                      ))}
                      {advantages.map(([metric, , unit]) => (
                        <td key={metric}>
                          {advantageValue(row.advantages[key]?.[metric], unit)}
                        </td>
                      ))}
                    </tr>
                  )),
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

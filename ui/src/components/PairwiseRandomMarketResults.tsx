import { useState } from "react";
import { percent } from "../lib/display";
import {
  fmtPoints,
  range,
  type RandomMarketResult,
} from "../lib/pairwiseMomentum";
import Plot from "./Plot";

export default function RandomMarketResults({
  result,
}: {
  result: RandomMarketResult;
}) {
  const [scope, setScope] = useState("full");
  const active = result.temporal
    ? result.comparisons.interval
    : (result.comparisons[scope] ?? result.comparisons.full);
  const rows = [
    {
      name: "Максимальная доля попаданий в плато",
      values: active.plateau_share,
      format: percent,
      factor: 100,
      unit: "%",
    },
    {
      name: result.temporal
        ? `Медианная Timing Premium MOM ${result.temporal.lookback}`
        : "Медианная Timing Premium лучшего MOM",
      values: active.median_timing_premium,
      format: fmtPoints,
      factor: 100,
      unit: "п. п.",
    },
  ];
  return (
    <>
      <p className="hint">
        {result.temporal && `${range(result.temporal)} · `}
        {result.generations} синхронных перестановок · seed {result.seed}.
      </p>
      {result.comparisons.intervals && (
        <label>
          Выборка Random Market
          <select value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="full">Весь период оценки</option>
            <option value="intervals">Пара × интервал</option>
          </select>
        </label>
      )}
      <p>Лучший MOM на исторических данных — {active.lookback} мес.</p>
      <div className="table-scroll">
        <table
          aria-label={
            result.temporal
              ? "Распределение Random Market по интервалу"
              : "Распределение Random Market"
          }
        >
          <thead>
            <tr>
              {[
                "Показатель",
                "История",
                "Mean",
                "Median",
                "P5",
                "P95",
                "Эмпирический перцентиль",
              ].map((label) => (
                <th key={label}>{label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ name, values, format }) => (
              <tr key={name}>
                <th scope="row">{name}</th>
                <td>{format(values.historical)}</td>
                <td>{format(values.mean)}</td>
                <td>{format(values.median)}</td>
                <td>{format(values.p5)}</td>
                <td>{format(values.p95)}</td>
                <td>{percent(values.percentile, 1)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.map(({ name, values, factor, unit }) => {
        const historical = values.historical * factor;
        return (
          <Plot
            key={name}
            title={name}
            data={[
              {
                type: "histogram",
                x: values.samples.map((v) => v * factor),
                name: "Перестановки",
                marker: { color: "#599391" },
              },
            ]}
            layout={{
              xaxis: { title: { text: unit } },
              yaxis: { title: { text: "Число перестановок" } },
              shapes: [
                {
                  type: "line",
                  x0: historical,
                  x1: historical,
                  y0: 0,
                  y1: 1,
                  yref: "paper",
                  line: { color: "#602c47", width: 2 },
                },
              ],
            }}
          />
        );
      })}
      <p className="hint">
        Вертикальная линия отмечает исторический результат. Пары с общими
        активами зависимы.
      </p>
    </>
  );
}

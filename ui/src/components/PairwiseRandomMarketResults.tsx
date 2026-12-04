import { useState } from "react";
import type { Data, Layout } from "plotly.js";
import { number, percent } from "../lib/display";
import {
  fmtPoints,
  range,
  type NullDistribution,
  type RandomMarketFixedLookback,
  type RandomMarketResult,
} from "../lib/pairwiseMomentum";
import Plot from "./Plot";
import { useTableSort } from "./useTableSort";

const FIXED_COLUMNS = [
  ["historical", "Историческая медианная Timing Premium"],
  ["mean", "Random Mean"],
  ["median", "Random Median"],
  ["sd", "Random SD"],
  ["p5", "Random P5"],
  ["p95", "Random P95"],
  ["positive_share", "Положительная Timing Premium"],
  ["plateau_share", "Перестановки с попаданием в плато"],
  ["percentile", "Эмпирический перцентиль"],
  ["p_value", "Permutation p-value"],
] as const;

function RandomHistogram({
  title,
  values,
  unit,
}: {
  title: string;
  values: NullDistribution;
  unit: string;
}) {
  const historical = values.historical * 100;
  return (
    <Plot
      title={title}
      data={[
        {
          type: "histogram",
          x: values.samples.map((value) => value * 100),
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
}

function FixedMomentumHistogram({
  rows,
  defaultLookback,
}: {
  rows: RandomMarketFixedLookback[];
  defaultLookback: number;
}) {
  const [lookback, setLookback] = useState(defaultLookback);
  const row = rows.find((item) => item.lookback === lookback) ?? rows[0];
  return (
    <>
      <label className="settings-field">
        MOM для гистограммы, месяцев
        <select
          value={row.lookback}
          onChange={(e) => setLookback(+e.target.value)}
        >
          {rows.map(({ lookback }) => (
            <option key={lookback}>{lookback}</option>
          ))}
        </select>
      </label>
      <p className="hint">
        Вертикальная линия отмечает историческую Timing Premium выбранного MOM.
      </p>
      <RandomHistogram
        title={`Распределение Timing Premium · MOM ${row.lookback}`}
        values={row}
        unit="Timing Premium, п. п."
      />
    </>
  );
}

function FixedMomentumResults({
  rows,
  defaultLookback,
}: {
  rows: RandomMarketFixedLookback[];
  defaultLookback: number;
}) {
  const table = useTableSort(
    rows,
    (row, key: "lookback" | (typeof FIXED_COLUMNS)[number][0]) => row[key],
    { column: "lookback", direction: "ascending" },
  );
  const x = rows.map((row) => row.lookback);
  const xaxis: Partial<Layout>["xaxis"] = {
    title: { text: "MOM, месяцев" },
    tickmode: "array",
    tickvals: x.filter((month) => month === 1 || month % 3 === 0),
  };
  const premiumLine = (
    key: "historical" | "median" | "p5" | "p95",
    name: string,
    color: string,
  ): Data => ({
    type: "scatter",
    mode: "lines",
    name,
    x,
    y: rows.map((row) => row[key] * 100),
    line: { color },
    hovertemplate: "MOM %{x} мес.<br>%{y:.2f} п. п.",
  });
  const shareLine = (
    key: "positive_share" | "plateau_share" | "percentile",
    name: string,
    color: string,
  ): Data => ({
    type: "scatter",
    mode: "lines",
    name,
    x,
    y: rows.map((row) => row[key]),
    line: { color },
    hovertemplate: "MOM %{x} мес.<br>%{y:.1%}",
  });
  return (
    <section className="subsection">
      <h4>Фиксированные периоды MOM</h4>
      <p className="hint">
        Для нескольких пар Timing Premium в каждой перестановке — медиана по
        парам. Для выборки «Пара × интервал» медиана считается по всем этим
        комбинациям. Попадание в плато оценивается по кривой медиан каждого
        случайного рынка с текущим допуском.
      </p>
      <div className="table-scroll trend-table-scroll">
        <table
          className="trend-table"
          aria-label="Random Market по фиксированным MOM"
        >
          <thead>
            <tr>
              {table.header("lookback", "MOM, мес.", {
                firstDirection: "ascending",
              })}
              {FIXED_COLUMNS.map(([key, label]) => table.header(key, label))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row) => (
              <tr key={row.lookback}>
                <th scope="row">{row.lookback}</th>
                <td>{fmtPoints(row.historical)}</td>
                <td>{fmtPoints(row.mean)}</td>
                <td>{fmtPoints(row.median)}</td>
                <td>{fmtPoints(row.sd)}</td>
                <td>{fmtPoints(row.p5)}</td>
                <td>{fmtPoints(row.p95)}</td>
                <td>{percent(row.positive_share, 1)}</td>
                <td>{percent(row.plateau_share, 1)}</td>
                <td>{percent(row.percentile, 1)}</td>
                <td>{number(row.p_value, 4)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="hint">
        p-value фиксированного MOM приведён без поправки на ретроспективный
        выбор периода или пары активов.
      </p>
      <h5>Timing Premium фиксированных MOM</h5>
      <Plot
        title="Timing Premium фиксированных MOM"
        data={[
          {
            ...premiumLine("p5", "Random P5", "transparent"),
            showlegend: false,
            hoverinfo: "skip",
          },
          {
            ...premiumLine("p95", "Random P5–P95", "transparent"),
            fill: "tonexty",
            fillcolor: "rgba(89, 147, 145, 0.22)",
          },
          premiumLine("median", "Медиана перестановок", "#397772"),
          premiumLine("historical", "Историческая Timing Premium", "#602c47"),
        ]}
        layout={{
          xaxis,
          yaxis: {
            title: { text: "Timing Premium, п. п." },
            rangemode: "tozero",
            zeroline: true,
            zerolinecolor: "#87969d",
            zerolinewidth: 1,
          },
        }}
      />
      <h5>Устойчивость гиперпараметров</h5>
      <Plot
        title="Устойчивость гиперпараметров"
        data={[
          shareLine(
            "positive_share",
            "Перестановки с положительной Timing Premium",
            "#397772",
          ),
          shareLine(
            "plateau_share",
            "Перестановки с попаданием в плато",
            "#21576e",
          ),
          shareLine("percentile", "Эмпирический перцентиль", "#602c47"),
        ]}
        layout={{ xaxis, yaxis: { range: [0, 1], tickformat: ".0%" } }}
      />
      <FixedMomentumHistogram rows={rows} defaultLookback={defaultLookback} />
    </section>
  );
}

export default function RandomMarketResults({
  result,
}: {
  result: RandomMarketResult;
}) {
  const [scope, setScope] = useState("full");
  const activeScope = result.temporal
    ? "interval"
    : result.comparisons[scope]
      ? scope
      : "full";
  const active = result.comparisons[activeScope];
  const fixedLookbacks = result.fixed_lookbacks?.[activeScope];
  const rows = [
    {
      name: "Максимальная доля попаданий в плато",
      values: active.plateau_share,
      format: percent,
      unit: "%",
    },
    {
      name: result.temporal
        ? `Медианная Timing Premium MOM ${result.temporal.lookback}`
        : "Медианная Timing Premium лучшего MOM",
      values: active.median_timing_premium,
      format: fmtPoints,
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
        <label className="settings-field">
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
                "Permutation p-value",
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
                <td>{number(values.p_value, 4)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="hint">
        Перцентиль включает результаты, равные историческому. Односторонний
        permutation p-value учитывает перестановки с результатом, равным
        историческому или выше. Если все перестановки дали тот же результат,
        перцентиль равен 100%, а p-value равен 1.
      </p>
      {rows.map(({ name, values, unit }) => (
        <RandomHistogram key={name} title={name} values={values} unit={unit} />
      ))}
      <p className="hint">
        Вертикальная линия отмечает исторический результат. Пары с общими
        активами зависимы.
      </p>
      {!!fixedLookbacks?.length && (
        <FixedMomentumResults
          rows={fixedLookbacks}
          defaultLookback={result.temporal?.lookback ?? 10}
        />
      )}
    </>
  );
}

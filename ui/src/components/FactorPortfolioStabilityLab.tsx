import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Data } from "plotly.js";
import { requestJson, runFactorLab } from "../lib/api";
import { number, percent } from "../lib/display";
import type { Mode } from "../types";
import { historyChanged } from "./MonthlyHistoryStatus";
import Plot from "./Plot";
import { useTableSort } from "./useTableSort";

type M = Record<string, number | null>;
type Summary = M & { n: number };
type Rule = { id: string; label: string };
type Row = {
  combination: number[];
  count: number;
  rule: string;
  history: string[];
  months: number;
  metrics: M;
  delta: M & {
    higher_cagr_no_more_volatility?: boolean;
    higher_cagr_no_more_drawdown?: boolean;
  };
  summary: Record<string, Summary>;
  correlations: M;
  recent: Record<string, { history: string[]; delta: M }>;
};
type Interval = {
  history: string[][];
  metrics: Record<string, (number | null)[]>;
};
type Source = {
  code: string;
  official_name?: string;
  observations?: number;
  missing_months?: number;
  start?: string;
  end?: string;
  launch_date?: string;
  backtested?: boolean;
  optimization_currency?: string;
  official_variant?: string;
  segments?: { start: string; end: string; source: string }[];
  user_approved_archive?: {
    file: string;
    start: string;
    end: string;
    variant: string | null;
  };
};
type Fold = {
  train: string[];
  test: string[];
  train_windows: number;
  combination: number[];
  rule: string;
  train_score: number;
  metrics: M;
  delta: M;
  fixed: Record<string, M>;
};
type DiversificationRow = Pick<Row, "combination" | "correlations">;
type CorrelationData = {
  history?: string[];
  factors: string[];
  ordinary: (number | null)[][];
  active: (number | null)[][];
  portfolios?: {
    combination: number[];
    ordinary: (number | null)[];
    active: (number | null)[];
  }[];
  diversification?: DiversificationRow[];
};
type Regional = {
  rows: Row[];
  rebalancing?: {
    periods: Record<string, string[]>;
    rows: AlignedRow[];
    rules: string[];
  } | null;
  skipped: number[][];
  intervals: Record<string, Interval>;
  interval_cache?: Record<string, string>;
  historical_period?: string[] | null;
  train: Fold[];
  correlations: CorrelationData | null;
  correlation_periods?: Record<string, CorrelationData>;
  provenance: Source[];
  warnings: string[];
  references: { inflation_assumed_zero_months?: string[] };
};
type Historical = {
  regions: Record<string, Regional>;
  unavailable: Record<string, string>;
  rules: Rule[];
  historical_period?: string[] | null;
  historical_summary?: Record<string, Record<string, Summary>> | null;
  cross_regional?: {
    periods: Record<string, string[]>;
    regions: Record<string, AlignedRow[]>;
  } | null;
};
type AlignedRow = Pick<Row, "combination" | "rule"> & {
  deltas: Record<string, M>;
  win_rate?: number | null;
  win_rate_by_period?: M;
};
type Sample = {
  id: string;
  history: string[];
  months: number;
  iterations: number;
};
type Samples = { samples: Record<string, Sample> };
type BootstrapRow = Pick<Row, "combination" | "rule" | "summary"> & {
  metrics: Record<string, Summary>;
  premiums: Record<string, Record<string, Summary>>;
};
type Bootstrap = {
  rules: Rule[];
  unavailable: Record<string, string>;
  regions: Record<
    string,
    { months: number; rows: BootstrapRow[]; warnings?: string[] }
  >;
};
type Detail = {
  region: string;
  combination: number[];
  rule: string;
  months: string[];
  relative: (number | null)[];
  rolling_cagr_difference: (number | null)[];
  paths: Record<
    string,
    {
      wealth: number[];
      drawdown: number[];
      metrics: Record<string, (number | null)[]>;
      gross_metrics: Record<string, (number | null)[]>;
    }
  >;
  premiums: Record<string, Record<string, (number | null)[]>>;
  diversification_return: (number | null)[];
};

const FC = ["Small Value", "Momentum", "Quality", "Min Vol", "Large Growth"];
const PRIMARY_REGIONS = ["USA", "EAFE", "EM"];
const REGIONS = [...PRIMARY_REGIONS, "Europe", "World", "ACWI"];
const HOLD = "calendar_None";
const INITIAL = {
  regions: [...PRIMARY_REGIONS],
  factors: FC,
  count: 0,
  start_date: "",
  end_date: "",
  history_mode: "common",
  joint_history: false,
  return_basis: "nominal",
  transaction_fee_rate: 0,
  capital_gains_tax_rate: 0,
  liquidate: false,
  factor_expense: 0,
  benchmark_expense: 0,
  risk_free_source: "historical_bil",
  risk_free_rate: 3,
  rules: [HOLD, "calendar_12"],
  window_years: 5,
  window_mode: "rolling_12",
  train_test: false,
  train_years: 10,
  test_years: 5,
  train_criterion: "median_cagr",
  bootstrap_years: 10,
  bootstrap_iterations: 1000,
  block_length: 7,
  random_seed: 42,
};
type Settings = typeof INITIAL;
type Stamped<T> = { data: T; key: string; versions?: Record<string, string> };
type Choices = readonly (readonly [string | number, string])[];
const WIN_RATE_CAGR = "win_rate_cagr";
const LABEL: Record<string, string> = {
  cagr: "Δ CAGR",
  [WIN_RATE_CAGR]: "Win Rate CAGR ↑",
  sharpe: "Δ Sharpe",
  sortino: "Δ Sortino",
  calmar: "Δ Calmar",
  volatility: "Δ волатильности",
  drawdown: "Δ просадки",
  rebalancing_premium: "Rebalancing Premium",
  selection_premium: "Selection Premium",
  total_premium: "Total Premium",
  arithmetic: "Арифметическая доходность",
  downside: "Downside Volatility",
  tracking_error: "Tracking Error",
  information_ratio: "Information Ratio",
  capital: "Конечный капитал",
  annualized_commissions: "Комиссии",
  annualized_capital_gains_tax: "Налог",
  annualized_turnover: "Оборот",
  total_annual_costs: "Годовые издержки",
  rebalances: "Ребалансировок",
};
const DELTAS = [
  "cagr",
  "sharpe",
  "sortino",
  "calmar",
  "volatility",
  "drawdown",
  "rebalancing_premium",
  "selection_premium",
];
const RATIOS = [
  "sharpe",
  "sortino",
  "calmar",
  "information_ratio",
  "capital",
  "rebalances",
];
const PERIODS = [
  ["full", "Полная история"],
  ["last_20", "Последние 20 лет"],
  ["last_15", "Последние 15 лет"],
  ["last_10", "Последние 10 лет"],
  ["live", "Live index history"],
] as const;
const names = (values: readonly string[]): Choices => values.map((x) => [x, x]);
const span = (dates: string[]) => dates.join(" — ");
const combo = (ids: number[]) =>
  ids.map((i) => FC[i - 1]).join(" + ") || "Benchmark";
const id = (r: Pick<Row, "combination" | "rule">) =>
  r.combination.join("+") + "/" + r.rule;
const direction = (metric: string) =>
  metric === "volatility" || metric === "drawdown" ? -1 : 1;
const fmt = (metric: string, value?: number | null, delta = false) =>
  metric === WIN_RATE_CAGR
    ? percent(value)
    : RATIOS.includes(metric)
      ? number(value, metric === "rebalances" ? 0 : 2)
      : value == null
        ? "—"
        : delta
          ? (value * 100).toFixed(2) + " п.п."
          : percent(value);

function Select({
  label,
  value,
  choices,
  onChange,
}: {
  label: string;
  value: string | number;
  choices: Choices;
  onChange: (x: string) => void;
}) {
  return (
    <label className="theme-field">
      {label}
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {choices.map(([key, text]) => (
          <option key={key} value={key}>
            {text}
          </option>
        ))}
      </select>
    </label>
  );
}
const HEATMAP_COLORS = {
  negative: [164, 66, 73],
  neutral: [244, 247, 247],
  positive: [33, 112, 79],
} as const;
const rgb = (channels: readonly number[]) => `rgb(${channels.join(", ")})`;

function correlationColor(value: number | null, min: number, max: number) {
  if (value === null || !Number.isFinite(value)) return undefined;
  // Keep zero neutral on a mixed scale. On a one-sided scale the end
  // nearest zero is the lightest cell.
  let relative = value;
  if (min < max) {
    if (min >= 0) relative = (value - min) / (max - min);
    else if (max <= 0) relative = (value - max) / (max - min);
    else relative = value / (value < 0 ? -min : max);
  }
  const strength = Math.min(1, Math.abs(relative));
  const target = value < 0 ? HEATMAP_COLORS.negative : HEATMAP_COLORS.positive;
  const channels = HEATMAP_COLORS.neutral.map((neutral, index) =>
    Math.round(neutral + strength * (target[index] - neutral)),
  );
  const [r, g, b] = channels.map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return {
    backgroundColor: rgb(channels),
    color: luminance > 0.179 ? "#000" : "#fff",
  };
}

function Heatmap({
  title,
  x,
  y,
  values,
  metric,
  corr = false,
}: {
  title: string;
  x: string[];
  y: string[];
  values: (number | null | undefined)[][];
  metric: string;
  corr?: boolean;
}) {
  const winRate = metric === WIN_RATE_CAGR;
  const factor = corr || winRate || RATIOS.includes(metric) ? 1 : 100;
  const z = values.map((row) =>
    row.map((v) => (v == null ? null : v * factor)),
  );
  const max =
    corr || winRate
      ? 1
      : Math.max(
          1e-12,
          ...z
            .flat()
            .filter((n): n is number => n != null)
            .map(Math.abs),
        );
  const reverse = !corr && direction(metric) < 0;
  return (
    <Plot
      title={title}
      height={Math.max(340, Math.min(790, y.length * 20 + 145))}
      data={[
        {
          type: "heatmap",
          x,
          y,
          z,
          zmin: winRate ? 0 : -max,
          zmax: max,
          hoverongaps: false,
          colorscale: [
            [
              0,
              rgb(reverse ? HEATMAP_COLORS.positive : HEATMAP_COLORS.negative),
            ],
            [0.5, rgb(HEATMAP_COLORS.neutral)],
            [
              1,
              rgb(reverse ? HEATMAP_COLORS.negative : HEATMAP_COLORS.positive),
            ],
          ],
          colorbar: winRate
            ? { tickformat: ".0%" }
            : { ticksuffix: factor === 100 ? " п.п." : "" },
          hovertemplate: winRate
            ? "%{y}<br>%{x}<br>Win Rate CAGR ↑ %{z:.1%}<extra></extra>"
            : "%{y}<br>%{x}<br>%{z:.3f}<extra></extra>",
        } as Data,
      ]}
      layout={{
        margin: { l: 145, b: 125, r: 30, t: 35 },
        xaxis: { automargin: true },
        yaxis: { autorange: "reversed", automargin: true },
      }}
    />
  );
}

function Notes({ region }: { region: Regional }) {
  return (
    <details>
      <summary>Источники и покрытие</summary>
      {!!region.references.inflation_assumed_zero_months?.length && (
        <p className="warning">
          Временно нулевая инфляция ·{" "}
          {region.references.inflation_assumed_zero_months.join(", ")}
        </p>
      )}
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Код и индекс</th>
              <th>История</th>
              <th>Месяцев</th>
              <th>Пропуски</th>
              <th>Запуск</th>
              <th>Источники</th>
            </tr>
          </thead>
          <tbody>
            {region.provenance.map((p) => (
              <tr key={p.code}>
                <th>
                  {p.code} <small>{p.official_name}</small>
                </th>
                <td>{p.start ? span([p.start, p.end!]) : "Н/Д"}</td>
                <td>{p.observations ?? "—"}</td>
                <td>{p.missing_months ?? "—"}</td>
                <td>
                  {p.launch_date ?? "—"}
                  {p.backtested && <div>Есть backtest</div>}
                </td>
                <td>
                  {p.official_variant && (
                    <div>
                      USD {p.official_variant}
                      {p.optimization_currency &&
                        " · оптимизация " + p.optimization_currency}
                    </div>
                  )}
                  {p.segments?.map((s) => (
                    <div key={s.start}>
                      {s.source === "archive" ? "Архив" : "MSCI"} · {s.start} —{" "}
                      {s.end}
                    </div>
                  ))}
                  {p.user_approved_archive && (
                    <div className="warning">
                      Прокси ·{" "}
                      {p.user_approved_archive.variant ?? "тип не подтверждён"}{" "}
                      · {p.user_approved_archive.file}
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}
function DetailView({ item }: { item: Detail }) {
  const [metric, setMetric] = useState("wealth");
  const names: Record<string, string> = {
    benchmark: "Benchmark",
    hold: "Buy & Hold",
    rebalanced: "Ребалансируемый",
  };
  const data: Data[] =
    metric === "wealth" || metric === "drawdown"
      ? Object.entries(item.paths).map(([k, p]) => ({
          type: "scatter",
          mode: "lines",
          name: names[k],
          x: item.months,
          y: p[metric],
        }))
      : [
          {
            type: "scatter",
            mode: "lines",
            x: item.months,
            y:
              metric === "relative"
                ? item.relative
                : item.rolling_cagr_difference,
          },
        ];
  const keys = [
    "cagr",
    "arithmetic",
    "volatility",
    "downside",
    "drawdown",
    "sharpe",
    "sortino",
    "calmar",
    "tracking_error",
    "information_ratio",
    "capital",
    "annualized_commissions",
    "annualized_capital_gains_tax",
    "annualized_turnover",
    "total_annual_costs",
    "rebalances",
  ];
  return (
    <section>
      <Select
        label="График комбинации"
        value={metric}
        choices={[
          ["wealth", "Накопленный капитал"],
          ["drawdown", "Абсолютная просадка"],
          ["relative", "Капитал относительно Benchmark"],
          ["rolling", "Скользящая Δ CAGR · 3 года"],
        ]}
        onChange={setMetric}
      />
      <Plot
        title="Динамика комбинации"
        data={data}
        layout={{
          yaxis: {
            tickformat:
              metric === "drawdown" || metric === "rolling" ? ".1%" : undefined,
          },
        }}
      />
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Премия</th>
              <th>Gross</th>
              <th>Net</th>
            </tr>
          </thead>
          <tbody>
            {["total_premium", "selection_premium", "rebalancing_premium"].map(
              (k) => (
                <tr key={k}>
                  <th>{LABEL[k]}</th>
                  <td>{fmt(k, item.premiums.gross[k]?.[0], true)}</td>
                  <td>{fmt(k, item.premiums.net[k]?.[0], true)}</td>
                </tr>
              ),
            )}
            <tr>
              <th>Diversification Return · годовой логарифм</th>
              <td>{fmt("cagr", item.diversification_return[0], true)}</td>
              <td>—</td>
            </tr>
          </tbody>
        </table>
      </div>
      <details>
        <summary>Метрики стратегии</summary>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Метрика</th>
                {Object.keys(item.paths).map((k) => (
                  <th key={k}>{names[k]}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {keys.map((k) => (
                <tr key={k}>
                  <th>{LABEL[k]?.replace(/^Δ /, "")}</th>
                  {Object.entries(item.paths).map(([key, p]) => (
                    <td key={key}>{fmt(k, p.metrics[k]?.[0])}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  );
}

const COLUMNS = [
  ["Комбинация", (r: Row) => combo(r.combination)],
  ["Факторов", (r: Row) => r.count],
  ["Правило", (r: Row) => r.rule],
  ["CAGR", (r: Row) => r.metrics.cagr],
  ["Δ CAGR", (r: Row) => r.delta.cagr],
  ["Median Δ CAGR", (r: Row) => r.summary.cagr?.median],
  ["P5 Δ CAGR", (r: Row) => r.summary.cagr?.p5],
  ["Win Rate CAGR", (r: Row) => r.summary.cagr?.win_rate],
  ["Δ Sharpe", (r: Row) => r.delta.sharpe],
  ["Δ макс. просадки", (r: Row) => r.delta.drawdown],
  ["Rebalancing Premium", (r: Row) => r.delta.rebalancing_premium],
  ["Средняя корреляция", (r: Row) => r.correlations.mean],
  ["Активная корреляция", (r: Row) => r.correlations.mean_active],
  ["Годовые издержки", (r: Row) => r.metrics.total_annual_costs],
] as const;
const STATS = [
  "mean",
  "median",
  "sd",
  "p5",
  "p25",
  "p75",
  "p95",
  "min",
  "max",
  "win_rate",
  "n",
];
const STAT_NAMES = [
  "Mean",
  "Median",
  "SD",
  "P5",
  "P25",
  "P75",
  "P95",
  "Min",
  "Max",
  "Win Rate",
  "N",
];
const q = (sorted: number[], p: number) => {
  const i = (sorted.length - 1) * p,
    lo = Math.floor(i),
    hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
};
type MetricValue = number | null | undefined;
const sortedValues = (values: MetricValue[]) =>
  values.filter((v): v is number => v != null).sort((a, b) => a - b);

type ComparisonRow = {
  name: string;
  p5?: MetricValue;
  p95?: MetricValue;
  median?: MetricValue;
  mean?: MetricValue;
};
const comparisonRows = (
  names: string[],
  values: MetricValue[][],
): ComparisonRow[] =>
  names.map((name, index) => {
    const scores = sortedValues(values[index]);
    return {
      name,
      p5: scores.length ? q(scores, 0.05) : null,
      p95: scores.length ? q(scores, 0.95) : null,
      median: scores.length ? q(scores, 0.5) : null,
      mean: scores.length
        ? scores.reduce((sum, score) => sum + score, 0) / scores.length
        : null,
    };
  });

function ComparisonSummary({
  title,
  rows,
  metric,
}: {
  title: string;
  rows: ComparisonRow[];
  metric: string;
}) {
  const [mutedRows, setMutedRows] = useState(() => new Set<string>());
  const statsColumns = [
    ["p5", "P5"],
    ["p95", "P95"],
    ["median", "Median"],
    ["mean", "Mean"],
  ] as const;
  const sort = useTableSort(
    rows,
    (row, column: keyof ComparisonRow) => row[column],
  );
  return (
    <div className="table-scroll">
      <table aria-label={title}>
        <caption>{title}</caption>
        <thead>
          <tr>
            {sort.header("name", "Комбинация", { firstDirection: "ascending" })}
            {statsColumns.map(([column, label]) => sort.header(column, label))}
          </tr>
        </thead>
        <tbody>
          {sort.rows.map((row) => {
            const muted = mutedRows.has(row.name);
            return (
              <tr
                key={row.name}
                className={muted ? "factor-summary-muted" : undefined}
              >
                <th scope="row">
                  <label className="factor-summary-mark">
                    <input
                      type="checkbox"
                      checked={muted}
                      aria-label={`Приглушить ${row.name}`}
                      onChange={(event) => {
                        const checked = event.currentTarget.checked;
                        setMutedRows((current) => {
                          const updated = new Set(current);
                          if (checked) updated.add(row.name);
                          else updated.delete(row.name);
                          return updated;
                        });
                      }}
                    />
                    <span className="factor-summary-name">{row.name}</span>
                  </label>
                </th>
                {statsColumns.map(([column]) => (
                  <td key={column}>{fmt(metric, row[column], true)}</td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function PortfolioCorrelations({ data }: { data: CorrelationData }) {
  const portfolios = data.portfolios;
  if (!portfolios?.length) return null;
  return (
    <>
      <p className="hint">
        Равные веса, ежегодная ребалансировка, месячные доходности до издержек.
        Для активной корреляции из каждого ряда вычитается доходность Benchmark.
      </p>
      {(
        [
          ["ordinary", "Комбинации и факторы · корреляция доходностей"],
          ["active", "Комбинации и факторы · активная корреляция"],
        ] as const
      ).map(([key, title]) => {
        const values = portfolios
          .flatMap((row) => row[key])
          .filter(
            (value): value is number => value != null && Number.isFinite(value),
          );
        const min = Math.min(...values);
        const max = Math.max(...values);
        return (
          <div className="table-scroll" key={key}>
            <table aria-label={title}>
              <caption>{title}</caption>
              <thead>
                <tr>
                  <th>Комбинация</th>
                  {data.factors.map((factor) => (
                    <th key={factor}>{factor}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {portfolios.map((row) => (
                  <tr key={row.combination.join("+")}>
                    <th scope="row">{combo(row.combination)}</th>
                    {data.factors.map((factor, index) => {
                      const value = row[key][index];
                      return (
                        <td
                          key={factor}
                          style={correlationColor(value, min, max)}
                        >
                          {number(value, 3)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })}
    </>
  );
}
function DiversificationTable({ rows }: { rows: DiversificationRow[] }) {
  const columns = [
    [
      "mean",
      "Средняя",
      "Среднее попарных корреляций Пирсона месячных доходностей факторов внутри комбинации.",
    ],
    [
      "mean_active",
      "Средняя активная",
      "Среднее попарных корреляций Пирсона после вычитания месячной доходности регионального Benchmark из доходности каждого фактора.",
    ],
    [
      "max",
      "Максимальная",
      "Наибольшая попарная корреляция Пирсона месячных доходностей факторов внутри комбинации.",
    ],
    ["equal_weight_volatility", "Vol равных весов"],
    ["diversification_ratio", "Diversification Ratio"],
  ] as const;
  const sort = useTableSort(rows, (row, key: string) =>
    key === "combination" ? combo(row.combination) : row.correlations[key],
  );
  return (
    <details>
      <summary>Диверсификация комбинаций</summary>
      <div className="table-scroll">
        <table aria-label="Диверсификация комбинаций">
          <thead>
            <tr>
              {sort.header("combination", "Комбинация", {
                firstDirection: "ascending",
              })}
              {columns.map(([key, label, title]) =>
                sort.header(key, label, { title }),
              )}
            </tr>
          </thead>
          <tbody>
            {sort.rows.map((row) => (
              <tr key={row.combination.join("+")}>
                <th scope="row">{combo(row.combination)}</th>
                {columns.map(([key]) => (
                  <td key={key}>
                    {key === "equal_weight_volatility"
                      ? percent(row.correlations[key])
                      : number(row.correlations[key])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function Distribution({
  rows,
  metric,
  label,
  delta = true,
}: {
  rows: Pick<Row, "combination" | "rule" | "summary">[];
  metric: string;
  label: (k: string) => string;
  delta?: boolean;
}) {
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th>Комбинация</th>
            <th>Правило</th>
            {STAT_NAMES.map((k) => (
              <th key={k}>{k}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={id(r)}>
              <th>{combo(r.combination)}</th>
              <td>{label(r.rule)}</td>
              {STATS.map((k) => (
                <td key={k}>
                  {k === "n"
                    ? (r.summary[metric]?.n ?? 0)
                    : k === "win_rate"
                      ? delta
                        ? percent(r.summary[metric]?.[k])
                        : "—"
                      : fmt(metric, r.summary[metric]?.[k], delta)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
function Train({
  rows,
  label,
}: {
  rows: Fold[];
  label: (id: string) => string;
}) {
  const fixed = [...new Set(rows.flatMap((f) => Object.keys(f.fixed)))];
  if (!rows.length)
    return (
      <p className="hint">
        Нет полных Test-блоков с подходящими Train-интервалами.
      </p>
    );
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th>Train</th>
            <th>Test</th>
            <th>Выбрано на Train</th>
            <th>Критерий Train</th>
            <th>CAGR Test</th>
            <th>Δ CAGR Test</th>
            <th>Δ Sharpe Test</th>
            <th>Δ просадки Test</th>
            {fixed.map((k) => (
              <th key={k}>
                {k === "benchmark"
                  ? "Benchmark"
                  : combo(k.split("+").map(Number))}{" "}
                · Δ CAGR
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((f) => (
            <tr key={span(f.test)}>
              <td>
                {span(f.train)}
                <div className="hint">Интервалов · {f.train_windows}</div>
              </td>
              <td>{span(f.test)}</td>
              <th>
                {combo(f.combination)}
                <div className="hint">{label(f.rule)}</div>
              </th>
              <td>{number(f.train_score, 4)}</td>
              <td>{percent(f.metrics.cagr)}</td>
              <td>{fmt("cagr", f.delta.cagr, true)}</td>
              <td>{fmt("sharpe", f.delta.sharpe, true)}</td>
              <td>{fmt("drawdown", f.delta.drawdown, true)}</td>
              {fixed.map((k) => (
                <td key={k}>{fmt("cagr", f.fixed[k]?.cagr, true)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
function Results({
  history,
  boot,
  onDetail,
  detail,
  busy,
  trainEnabled,
}: {
  history?: Historical;
  boot?: Bootstrap;
  onDetail: (region: string, row: Row) => void;
  detail?: Detail;
  busy: boolean;
  trainEnabled: boolean;
}) {
  const [view, setView] = useState("table"),
    [region, setRegion] = useState(""),
    [rule, setRule] = useState("calendar_12");
  const [selectedMetric, setMetric] = useState("cagr"),
    [period, setPeriod] = useState("full"),
    [filter, setFilter] = useState("");
  const [tableRule, setTableRule] = useState("");
  const [bootstrapMetric, setBootstrapMetric] = useState("delta"),
    [bootstrapKey, setBootstrapKey] = useState("cagr");
  const regions = REGIONS.filter(
    (r) => r in (history?.regions ?? {}) || r in (boot?.regions ?? {}),
  );
  const active = regions.includes(region) ? region : (regions[0] ?? "");
  const regionData = history?.regions[active],
    rows = regionData?.rows ?? [];
  const correlationData =
    period === "full"
      ? regionData?.correlations
      : regionData?.correlation_periods?.[period];
  const show = !history && boot ? "bootstrap" : view;
  const sensitivity = regionData?.rebalancing;
  const cross = history?.cross_regional;
  const crossRegions = REGIONS.filter((r) => r in (cross?.regions ?? {}));
  const crossRows = cross?.regions[crossRegions[0]] ?? [];
  const rules = history?.rules ?? boot?.rules ?? [];
  const label = (key: string) => rules.find((r) => r.id === key)?.label ?? key;
  const ruleRows = show === "cross" ? crossRows : rows;
  const availableRules = rules.filter((rule) =>
    show === "rebalance" || show === "number"
      ? sensitivity?.rules.includes(rule.id)
      : ruleRows.some((r) => r.rule === rule.id),
  );
  const ruleChoices = availableRules.map((r) => [r.id, r.label] as const);
  const activeRule = availableRules.some((r) => r.id === rule)
    ? rule
    : availableRules[0]?.id;
  const winRateAvailable =
    show === "cross" || show === "number" || show === "history";
  const winRate = winRateAvailable && selectedMetric === WIN_RATE_CAGR;
  const metric =
    selectedMetric === WIN_RATE_CAGR && !winRate ? "cagr" : selectedMetric;
  const regionalHistory = regionData?.historical_period;
  const archiveId =
    show === "history" && regionalHistory && activeRule
      ? regionData?.interval_cache?.[activeRule]
      : undefined;
  const intervalCache = useRef(new Map<string, Record<string, Interval>>());
  const [archive, setArchive] = useState<{
    id: string;
    data?: Record<string, Interval>;
    error?: string;
  }>();
  useEffect(() => {
    if (!archiveId) return;
    const cached = intervalCache.current.get(archiveId);
    if (cached) {
      setArchive({ id: archiveId, data: cached });
      return;
    }
    const controller = new AbortController();
    requestJson<Record<string, Interval>>(
      `/api/v1/analytics/factor-intervals/${archiveId}`,
      {},
      controller.signal,
    )
      .then((data) => {
        if (controller.signal.aborted) return;
        intervalCache.current.set(archiveId, data);
        setArchive({ id: archiveId, data });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setArchive({ id: archiveId, error: String(error) });
      });
    return () => controller.abort();
  }, [archiveId]);
  const currentArchive = archive?.id === archiveId ? archive : undefined;
  const historyIntervals = archiveId
    ? currentArchive?.data
    : regionData?.intervals;
  const byRule = rows.filter((r) => r.rule === activeRule || r.count === 1);
  const visible = rows.filter(
    (r) =>
      (!tableRule || r.rule === tableRule || r.count === 1) &&
      combo(r.combination).toLowerCase().includes(filter.trim().toLowerCase()),
  );
  const sort = useTableSort(
    visible,
    (row, key: string) =>
      key === "Правило"
        ? label(row.rule)
        : COLUMNS.find((c) => c[0] === key)![1](row),
    { column: "Δ CAGR", direction: "descending" },
  );
  const csv = () => {
    const encode = (v: unknown) =>
      '"' + String(v ?? "").replace(/"/g, '""') + '"';
    const lines = [
      [...COLUMNS.map((x) => x[0]), "Начало", "Конец", "Месяцев"],
      ...sort.rows.map((r) => [
        ...COLUMNS.map(([k, get]) =>
          k === "Правило" ? label(r.rule) : get(r),
        ),
        ...r.history,
        r.months,
      ]),
    ];
    const url = URL.createObjectURL(
      new Blob(
        ["\uFEFF" + lines.map((x) => x.map(encode).join(",")).join("\r\n")],
        { type: "text/csv;charset=utf-8" },
      ),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = "factor-portfolios-" + active + ".csv";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const comparisonPeriod = winRate && show === "number" ? "full" : period;
  const numberDates = sensitivity?.periods[comparisonPeriod];
  const numberRows =
    show === "number" && numberDates
      ? (sensitivity?.rows ?? []).filter(
          (row) => row.rule === activeRule || row.combination.length === 1,
        )
      : [];
  const grouped = [1, 2, 3, 4, 5]
    .map((n) => {
      const combinations = numberRows.filter((r) => r.combination.length === n);
      return {
        n,
        count: combinations.length,
        values: sortedValues(
          combinations.map((r) =>
            winRate ? r.win_rate : r.deltas[comparisonPeriod]?.[metric],
          ),
        ),
      };
    })
    .filter((x) => x.count);
  const intervalRows =
    show === "history"
      ? byRule
          .map((r) => ({ r, interval: historyIntervals?.[id(r)] }))
          .filter((x): x is { r: Row; interval: Interval } => !!x.interval)
      : [];
  const intervals = [
    ...new Set(intervalRows.flatMap((x) => x.interval.history.map(span))),
  ].sort();
  const intervalCombinations = intervalRows.map(({ r }) =>
    combo(r.combination),
  );
  const intervalMetric = winRate ? "cagr" : metric;
  const intervalScores = intervalRows.map(({ interval }) => {
    const datesToValues = new Map(
      interval.history.map((dates, index) => [
        span(dates),
        interval.metrics[intervalMetric]?.[index],
      ]),
    );
    return intervals.map((dates) => {
      const score = datesToValues.get(dates);
      return winRate && score != null ? Number(score > 0) : score;
    });
  });
  const historicalSummary =
    show === "history"
      ? byRule.flatMap((row) => {
          const summary = history?.historical_summary?.[id(row)];
          return summary ? [{ ...row, summary }] : [];
        })
      : [];
  const crossDates = cross?.periods[comparisonPeriod];
  const crossCombinations = crossRows
    .filter((r) => r.rule === activeRule || r.combination.length === 1)
    .map((r) => combo(r.combination));
  const crossScores =
    show === "cross"
      ? crossCombinations.map((name) =>
          crossRegions.map((region) => {
            const row = cross?.regions[region].find(
              (item) =>
                combo(item.combination) === name &&
                (item.rule === activeRule || item.combination.length === 1),
            );
            if (!winRate) return row?.deltas[comparisonPeriod]?.[metric];
            return comparisonPeriod === "full"
              ? row?.win_rate
              : row?.win_rate_by_period?.[comparisonPeriod];
          }),
        )
      : [];
  const primaryColumns = crossRegions
    .map((region, index) => (PRIMARY_REGIONS.includes(region) ? index : -1))
    .filter((column) => column >= 0);
  const rebalanceDates = sensitivity?.periods[period];
  const rebalanceRows = show === "rebalance" ? (sensitivity?.rows ?? []) : [];
  const rebalanceCombinations = [
    ...new Map(
      rebalanceRows.map((r) => [combo(r.combination), r.combination]),
    ).values(),
  ];
  const rebalanceByRule = new Map(rebalanceRows.map((row) => [id(row), row]));
  const rebalanceMatrix = rebalanceCombinations.map((combination) =>
    availableRules.map(({ id: ruleId }) => {
      const row = rebalanceByRule.get(
        id({
          combination,
          rule: combination.length === 1 ? HOLD : ruleId,
        }),
      );
      return row?.deltas[period]?.[metric];
    }),
  );
  const byRebalance = availableRules.map((r, column) => ({
    label: r.label,
    values: rebalanceMatrix
      .map((row) => row[column])
      .filter((v): v is number => v != null)
      .sort((a, b) => a - b),
  }));
  const bootRows = (boot?.regions[active]?.rows || []).filter(
    (r) => !tableRule || r.rule === tableRule || r.combination.length === 1,
  );
  return (
    <>
      <div className="factor-settings">
        <Select
          label="Регион результатов"
          value={active}
          choices={names(regions)}
          onChange={setRegion}
        />
        <Select
          label="Представление"
          value={show}
          choices={[
            ["table", "Сводная таблица"],
            ["number", "Number of Factors"],
            ["cross", "Cross-Regional Stability"],
            ["rebalance", "Rebalancing Sensitivity"],
            ["history", "Historical Stability"],
            ["corr", "Корреляции"],
            ["train", "Train → Test"],
            ["bootstrap", "Stationary Bootstrap"],
          ]}
          onChange={setView}
        />
        {show !== "corr" && (
          <Select
            label="Метрика преимущества"
            value={metric}
            choices={(winRateAvailable
              ? [...DELTAS, WIN_RATE_CAGR]
              : DELTAS
            ).map((k) => [k, LABEL[k]])}
            onChange={setMetric}
          />
        )}
        {["number", "cross", "history"].includes(show) && (
          <Select
            label="Правило"
            value={activeRule ?? ""}
            choices={ruleChoices}
            onChange={setRule}
          />
        )}
        {(show === "cross" ||
          show === "rebalance" ||
          show === "corr" ||
          (show === "number" && !winRate)) && (
          <Select
            label="Сравниваемый период"
            value={period}
            choices={PERIODS}
            onChange={setPeriod}
          />
        )}
      </div>
      {Object.entries({ ...history?.unavailable, ...boot?.unavailable }).map(
        ([r, e]) => (
          <p className="warning" key={r}>
            {r} · {e}
          </p>
        ),
      )}
      {regionData?.warnings.map((w) => (
        <p className="warning" key={w}>
          {w}
        </p>
      ))}
      {!!regionData?.skipped.length && (
        <p className="warning">
          Недостаточно истории · {regionData.skipped.map(combo).join(", ")}
        </p>
      )}
      {show === "table" && (
        <>
          <div className="factor-settings">
            <label className="theme-field">
              Фильтр комбинаций
              <input
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </label>
            <Select
              label="Фильтр правил"
              value={tableRule}
              choices={[["", "Все"], ...ruleChoices]}
              onChange={setTableRule}
            />
          </div>
          <button type="button" disabled={!visible.length} onClick={csv}>
            Экспорт CSV
          </button>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  {COLUMNS.map(([k]) => sort.header(k, k))}
                  <th>История</th>
                  <th>Детали</th>
                </tr>
              </thead>
              <tbody>
                {sort.rows.map((r) => (
                  <tr key={id(r)}>
                    {COLUMNS.map(([k, get], i) => {
                      const v = get(r);
                      return i === 0 ? (
                        <th key={k} scope="row">
                          {v}
                        </th>
                      ) : (
                        <td key={k}>
                          {typeof v === "string"
                            ? label(v)
                            : i === 1 || [8, 11, 12].includes(i)
                              ? number(v, i === 1 ? 0 : 2)
                              : [4, 5, 6, 9, 10].includes(i)
                                ? fmt("cagr", v, true)
                                : percent(v)}
                        </td>
                      );
                    })}
                    <td>
                      {span(r.history)}
                      <div className="hint">
                        {r.months} мес. · {r.summary.cagr?.n ?? 0} окон
                      </div>
                    </td>
                    <td>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onDetail(active, r)}
                      >
                        График
                      </button>
                      <div className="hint">
                        CAGR ↑ при Vol ≤ ·{" "}
                        {r.delta.higher_cagr_no_more_volatility ? "да" : "нет"}
                      </div>
                      <div className="hint">
                        CAGR ↑ при MDD ≤ ·{" "}
                        {r.delta.higher_cagr_no_more_drawdown ? "да" : "нет"}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {detail?.region === active && (
            <>
              <h3>
                {combo(detail.combination)} · {label(detail.rule)}
              </h3>
              <DetailView item={detail} />
            </>
          )}
        </>
      )}
      {show === "number" &&
        (numberDates && grouped.length ? (
          <>
            <p className="hint">
              Общий период для всех комбинаций · {span(numberDates)}.
              {winRate &&
                " Для каждой комбинации показана доля окон с CAGR выше Benchmark."}
            </p>
            {grouped.some((g) => g.values.length) && (
              <Plot
                title="Number of Factors"
                layout={
                  winRate
                    ? { yaxis: { tickformat: ".0%", range: [0, 1] } }
                    : undefined
                }
                data={grouped
                  .filter((g) => g.values.length)
                  .map(
                    (g) =>
                      ({
                        type: "box",
                        name: String(g.n),
                        y: g.values,
                        boxpoints: "all",
                      }) as Data,
                  )}
              />
            )}
            <div className="table-scroll">
              <table aria-label="Статистика по количеству факторов">
                <thead>
                  <tr>
                    <th>Факторов</th>
                    <th>Комбинаций</th>
                    <th>Median</th>
                    <th>P5</th>
                    <th>P95</th>
                    <th>Лучший</th>
                  </tr>
                </thead>
                <tbody>
                  {grouped.map((g) => (
                    <tr key={g.n}>
                      <th>{g.n}</th>
                      <td>{g.count}</td>
                      {[0.5, 0.05, 0.95, direction(metric) > 0 ? 1 : 0].map(
                        (p) => (
                          <td key={p}>
                            {fmt(
                              metric,
                              g.values.length ? q(g.values, p) : null,
                              true,
                            )}
                          </td>
                        ),
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <p className="hint">
            {regionData?.rebalancing === undefined
              ? "Рассчитайте историю заново для сравнения количества факторов."
              : "Для периода нет сопоставимых комбинаций."}
          </p>
        ))}
      {show === "cross" && (
        <>
          <p className="hint">
            Основной набор · USA, EAFE и EM. Europe, World и ACWI частично
            перекрывают эти рынки.
          </p>
          {cross && crossDates && crossCombinations.length > 0 ? (
            <>
              <p className="hint">
                Общий календарный период · {span(crossDates)}.
                {winRate &&
                  " Показана доля окон с CAGR выше регионального Benchmark."}
              </p>
              {winRate &&
                !crossScores.some((scores) =>
                  scores.some((value) => value != null),
                ) && (
                  <p className="hint">
                    За выбранный период нет рассчитанных окон Win Rate.
                  </p>
                )}
              <Heatmap
                title="Преимущество по регионам"
                x={crossRegions}
                y={crossCombinations}
                metric={metric}
                values={crossScores}
              />
              {primaryColumns.length ? (
                <ComparisonSummary
                  title={`Статистика по регионам · ${primaryColumns.map((column) => crossRegions[column]).join(", ")}`}
                  rows={comparisonRows(
                    crossCombinations,
                    crossScores.map((scores) =>
                      primaryColumns.map((column) => scores[column]),
                    ),
                  )}
                  metric={metric}
                />
              ) : (
                <p className="hint">
                  Для сводной таблицы выберите USA, EAFE или EM.
                </p>
              )}
            </>
          ) : (
            <p className="hint">
              {regions.length < 2
                ? "Выберите несколько регионов."
                : history?.cross_regional === undefined
                  ? "Рассчитайте историю заново для сравнения регионов."
                  : "Для выбранных регионов и периода нет общей истории."}
            </p>
          )}
        </>
      )}
      {show === "rebalance" &&
        (rebalanceDates && rebalanceCombinations.length ? (
          <>
            <p className="hint">
              Общий период для всех комбинаций · {span(rebalanceDates)}.
            </p>
            <Heatmap
              title="Чувствительность к ребалансировке"
              x={availableRules.map((r) => r.label)}
              y={rebalanceCombinations.map(combo)}
              metric={metric}
              values={rebalanceMatrix}
            />
            <h3>
              {LABEL[metric]} по комбинациям для каждого правила ребалансировки
            </h3>
            <p className="hint">
              Каждая точка обобщает значения по всем комбинациям с доступной
              метрикой в выбранном регионе за общий период. Mean — среднее,
              Median — медиана, P5 и P95 — 5-й и 95-й процентили. Win Rate по
              правой оси — доля комбинаций с улучшением по выбранной метрике.
            </p>
            <Plot
              title="Статистика по правилам"
              layout={{
                yaxis2: {
                  overlaying: "y",
                  side: "right",
                  tickformat: ".0%",
                  range: [0, 1],
                },
              }}
              data={[
                ...(
                  [
                    ["Mean", null],
                    ["Median", 0.5],
                    ["P5", 0.05],
                    ["P95", 0.95],
                  ] as const
                ).map(
                  ([name, p]) =>
                    ({
                      type: "scatter",
                      mode: "lines+markers",
                      name,
                      x: byRebalance.map((g) => g.label),
                      y: byRebalance.map((g) =>
                        g.values.length
                          ? p === null
                            ? g.values.reduce((a, b) => a + b, 0) /
                              g.values.length
                            : q(g.values, p)
                          : null,
                      ),
                    }) as Data,
                ),
                {
                  type: "scatter",
                  mode: "lines+markers",
                  name: "Win Rate",
                  yaxis: "y2",
                  x: byRebalance.map((g) => g.label),
                  y: byRebalance.map((g) =>
                    g.values.length
                      ? g.values.filter((v) => v * direction(metric) > 0)
                          .length / g.values.length
                      : null,
                  ),
                } as Data,
              ]}
            />
          </>
        ) : (
          <p className="hint">
            {regionData?.rebalancing === undefined
              ? "Рассчитайте историю заново для сравнения правил."
              : "Для выбранного региона и периода нет общей истории."}
          </p>
        ))}
      {show === "history" &&
        (regionalHistory === undefined ? (
          <p className="hint">
            Рассчитайте историю заново для выравнивания окон по регионам.
          </p>
        ) : currentArchive?.error ? (
          <p role="alert" className="warning">
            {currentArchive.error}
          </p>
        ) : archiveId && !currentArchive?.data ? (
          <p role="status">Загрузка исторических окон…</p>
        ) : intervals.length ? (
          <>
            <p className="hint">
              {PRIMARY_REGIONS.includes(active)
                ? "Единый период основной группы"
                : "Период региона"}{" "}
              · {span(regionalHistory ?? [])}. Окон · {intervals.length}.
              Пересекающиеся окна зависимы. Непересекающиеся блоки также могут
              быть зависимы.
              {winRate &&
                " 100% означает победу над Benchmark в этом окне, 0% — равный или более низкий CAGR."}
            </p>
            <Heatmap
              title="Исторические интервалы"
              x={intervalCombinations}
              y={intervals}
              metric={metric}
              values={intervals.map((_, index) =>
                intervalScores.map((scores) => scores[index]),
              )}
            />
          </>
        ) : (
          <p className="hint">Горизонт не помещается в доступную историю.</p>
        ))}
      {show === "history" && historicalSummary.length > 0 && (
        <>
          <p className="hint">
            {history?.historical_period &&
              `Общий период USA, EAFE и EM · ${span(history.historical_period)}. `}
            В сводке каждый результат региона в отдельном окне имеет одинаковый
            вес.
            {winRate &&
              " Mean показывает долю побед по всем парам «регион × окно» с данными."}
          </p>
          <ComparisonSummary
            title="Статистика по историческим окнам · USA, EAFE, EM"
            rows={historicalSummary.map((row) => ({
              name: combo(row.combination),
              ...row.summary[metric],
            }))}
            metric={metric}
          />
          <details>
            <summary>
              {winRate
                ? "Распределение Δ CAGR по регионам и окнам"
                : "Распределение по регионам и окнам"}
            </summary>
            <Distribution
              rows={historicalSummary}
              metric={intervalMetric}
              label={label}
            />
          </details>
        </>
      )}
      {show === "history" && history?.historical_summary === null && (
        <p className="hint">
          Для общей таблицы нужны USA, EAFE и EM на одних датах.
        </p>
      )}
      {show === "corr" &&
        (correlationData ? (
          <>
            {correlationData.history && (
              <p className="hint">
                Период корреляций · {span(correlationData.history)}.
              </p>
            )}
            <Heatmap
              title="Pearson · доходности"
              x={correlationData.factors}
              y={correlationData.factors}
              values={correlationData.ordinary}
              metric={metric}
              corr
            />
            <Heatmap
              title="Pearson · активные доходности"
              x={correlationData.factors}
              y={correlationData.factors}
              values={correlationData.active}
              metric={metric}
              corr
            />
            <PortfolioCorrelations data={correlationData} />
            <DiversificationTable
              rows={correlationData.diversification ?? byRule}
            />
          </>
        ) : (
          <p className="hint">
            {period !== "full" && regionData?.correlation_periods === undefined
              ? "Рассчитайте историю заново для сравнения корреляций по периодам."
              : period === "live"
                ? "Недостаточно общей истории после официального запуска выбранных индексов."
                : "Для выбранного периода нет общей истории."}
          </p>
        ))}
      {show === "train" &&
        (trainEnabled ? (
          <>
            <p className="hint">
              Комбинация и правило выбираются на Train и проверяются на
              следующем Test-блоке. После проверки блок добавляется к Train.
              Заданные стратегии используют ежегодную ребалансировку.
            </p>
            <Train rows={regionData?.train ?? []} label={label} />
          </>
        ) : (
          <p className="hint">
            Train → Test выключен. Отметьте «Добавить Expanding Train → Test» и
            нажмите «Рассчитать историю».
          </p>
        ))}
      {show === "bootstrap" &&
        (bootRows.length ? (
          <>
            <p className="hint">
              Условные оценки на основании исторического распределения ·{" "}
              {boot?.regions[active]?.months} месяцев на траекторию.
            </p>
            {boot?.regions[active]?.warnings
              ?.filter((w) => !regionData?.warnings.includes(w))
              .map((w) => (
                <p className="warning" key={w}>
                  {w}
                </p>
              ))}
            <Select
              label="Правило Bootstrap"
              value={tableRule}
              choices={[
                ["", "Все"],
                ...rules.map((r) => [r.id, r.label] as const),
              ]}
              onChange={setTableRule}
            />
            <Select
              label="Показатели Bootstrap"
              value={bootstrapMetric}
              choices={[
                ["delta", "Разницы к Benchmark"],
                ["net", "Метрики Net"],
                ["gross", "Премии Gross"],
              ]}
              onChange={(v) => {
                setBootstrapMetric(v);
                setBootstrapKey(v === "gross" ? "rebalancing_premium" : "cagr");
              }}
            />
            {bootstrapMetric !== "delta" && (
              <Select
                label="Метрика Bootstrap"
                value={bootstrapKey}
                choices={Object.keys(
                  bootstrapMetric === "net"
                    ? bootRows[0].metrics
                    : bootRows[0].premiums.gross,
                ).map((k) => [k, LABEL[k]?.replace(/^Δ /, "") ?? k])}
                onChange={setBootstrapKey}
              />
            )}
            <Distribution
              rows={
                bootstrapMetric === "delta"
                  ? bootRows
                  : bootRows.map((r) => ({
                      ...r,
                      summary:
                        bootstrapMetric === "net"
                          ? r.metrics
                          : r.premiums.gross,
                    }))
              }
              metric={bootstrapMetric === "delta" ? metric : bootstrapKey}
              label={label}
              delta={bootstrapMetric !== "net"}
            />
          </>
        ) : (
          <p className="hint">
            Сгенерируйте траектории и запустите анализ Bootstrap.
          </p>
        ))}
      {regionData && <Notes region={regionData} />}
    </>
  );
}

export default function FactorPortfolioStabilityLab({
  mode,
  historyVersions,
}: {
  mode: Mode;
  historyVersions?: Record<string, string>;
}) {
  const [s, setSettings] = useState<Settings>(INITIAL);
  const [rules, setRules] = useState<Rule[]>([
    { id: HOLD, label: "Buy & Hold" },
    { id: "calendar_12", label: "Каждый год" },
  ]);
  const [history, setHistory] = useState<Stamped<Historical>>(),
    [samples, setSamples] = useState<Stamped<Samples>>();
  const [boot, setBoot] = useState<Stamped<Bootstrap>>(),
    [detail, setDetail] = useState<Stamped<Detail>>();
  const [pending, setPending] = useState(""),
    [progress, setProgress] = useState(""),
    [error, setError] = useState("");
  const running = useRef<AbortController | null>(null);
  useEffect(() => {
    if (mode !== "live") return;
    const controller = new AbortController();
    void requestJson<{ rules: Rule[] }>(
      "/api/v1/analytics/factor-catalog",
      {},
      controller.signal,
    )
      .then((r) => setRules(r.rules))
      .catch((e) => {
        if (!controller.signal.aborted)
          setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      controller.abort();
      running.current?.abort();
    };
  }, [mode]);
  const requests = {
    ...s,
    start_date: s.start_date || null,
    end_date: s.end_date || null,
    transaction_fee_rate: s.transaction_fee_rate / 100,
    capital_gains_tax_rate: s.capital_gains_tax_rate / 100,
    factor_expense: s.factor_expense / 100,
    benchmark_expense: s.benchmark_expense / 100,
    risk_free_rate: s.risk_free_rate / 100,
  };
  const {
    bootstrap_years,
    bootstrap_iterations,
    block_length,
    random_seed,
    window_years,
    window_mode,
    train_test,
    train_years,
    test_years,
    train_criterion,
    history_mode,
    ...portfolioSettings
  } = s;
  const sampleKey = JSON.stringify([
    s.regions,
    s.start_date,
    s.end_date,
    s.joint_history,
    s.return_basis,
    s.risk_free_source,
    bootstrap_years,
    bootstrap_iterations,
    block_length,
    random_seed,
  ]);
  const detailKey = JSON.stringify([portfolioSettings, history_mode]);
  const historyKey = JSON.stringify([
    detailKey,
    window_years,
    window_mode,
    train_test,
    train_years,
    test_years,
    train_criterion,
  ]);
  const bootstrapKey = JSON.stringify([portfolioSettings, sampleKey]);
  const read = <T,>(result: Stamped<T> | undefined, key: string) =>
    result?.key === key && !historyChanged(result.versions, historyVersions)
      ? result.data
      : undefined;
  const hist = read(history, historyKey),
    bootstrap = read(boot, bootstrapKey),
    sample = read(samples, sampleKey)?.samples;
  const changed =
    (history && !hist) || (boot && !bootstrap) || (samples && !sample);
  const set = <K extends keyof Settings>(key: K, value: Settings[K]) =>
    setSettings((old) => ({ ...old, [key]: value }));
  const numeric = (
    key:
      | "transaction_fee_rate"
      | "capital_gains_tax_rate"
      | "factor_expense"
      | "benchmark_expense"
      | "risk_free_rate"
      | "train_years"
      | "test_years"
      | "bootstrap_iterations"
      | "block_length"
      | "random_seed",
    label: string,
    min: number,
    max: number,
    step = "1",
  ) => (
    <label className="theme-field">
      {label}
      <input
        type="number"
        min={min}
        max={max}
        step={step}
        value={s[key]}
        onChange={(e) => set(key, Number(e.target.value))}
      />
    </label>
  );
  const select = (
    key:
      | "return_basis"
      | "history_mode"
      | "risk_free_source"
      | "window_mode"
      | "train_criterion",
    label: string,
    choices: Choices,
  ) => (
    <Select
      label={label}
      value={s[key]}
      choices={choices}
      onChange={(v) => set(key, v)}
    />
  );
  const selectNumber = (
    key: "count" | "window_years" | "bootstrap_years",
    label: string,
    choices: Choices,
  ) => (
    <Select
      label={label}
      value={s[key]}
      choices={choices}
      onChange={(v) => set(key, Number(v))}
    />
  );
  const flag = (
    key: "liquidate" | "joint_history" | "train_test",
    text: string,
  ) => (
    <label className="factor-check">
      <input
        type="checkbox"
        checked={s[key]}
        onChange={(e) => set(key, e.target.checked)}
      />
      {text}
    </label>
  );
  const toggle = (field: "regions" | "factors" | "rules", key: string) => {
    const current = s[field],
      next = current.includes(key)
        ? current.filter((x) => x !== key)
        : [...current, key];
    if (next.length)
      setSettings((old) => ({
        ...old,
        [field]: next,
        count: field === "factors" && next.length < old.count ? 0 : old.count,
      }));
  };
  const group = (field: "regions" | "factors" | "rules", items: Choices) => (
    <div className="factor-options">
      {items.map(([key, name]) => (
        <label className="factor-check" key={key}>
          <input
            type="checkbox"
            checked={s[field].includes(String(key))}
            onChange={() => toggle(field, String(key))}
          />
          {name}
        </label>
      ))}
    </div>
  );
  async function execute<T>(
    kind: Parameters<typeof runFactorLab>[0],
    description: string,
    body: object,
    key: string,
    save: (x: Stamped<T>) => void,
  ) {
    if (running.current || mode !== "live") return;
    const controller = new AbortController();
    running.current = controller;
    setError("");
    setProgress("");
    setPending(description);
    try {
      const result = await runFactorLab<T>(
        kind,
        body,
        (job) => {
          const p = job.progress;
          setProgress(
            p?.total_steps
              ? String(p.completed_steps) + " / " + String(p.total_steps)
              : "",
          );
        },
        controller.signal,
      );
      if (!controller.signal.aborted)
        save({
          data: result.data,
          key,
          versions: result.reproducibility.data_versions,
        });
    } catch (e) {
      if (!controller.signal.aborted)
        setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (running.current === controller) {
        running.current = null;
        setPending("");
        setProgress("");
      }
    }
  }
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setDetail(undefined);
    void execute(
      "factor-analysis",
      "Исторический расчёт",
      requests,
      historyKey,
      setHistory,
    );
  };
  return (
    <section className="card factor-lab">
      <h2>Factor Portfolio Stability Lab</h2>
      <p className="hint">
        Равные веса факторов MSCI. Momentum — пассивное владение индексом.
        Benchmark Standard охватывает крупные и средние компании, Small Value
        использует другую вселенную капитализации.
      </p>
      {mode !== "live" && (
        <p className="warning">
          Для расчёта выберите Live и загрузите базу MSCI.
        </p>
      )}
      <form onSubmit={submit}>
        <fieldset disabled={!!pending || mode !== "live"}>
          <h3>Регионы</h3>
          {group("regions", names(REGIONS))}
          <button type="button" onClick={() => set("regions", REGIONS)}>
            Все регионы
          </button>
          <h3>Факторы</h3>
          {group("factors", names(FC))}
          <div className="factor-settings">
            {selectNumber("count", "Количество факторов", [
              [0, "Все комбинации"],
              ...s.factors.map((_, i) => [i + 1, String(i + 1)] as const),
            ])}
            <label className="theme-field">
              Начало
              <input
                type="date"
                value={s.start_date}
                onChange={(e) => set("start_date", e.target.value)}
              />
            </label>
            <label className="theme-field">
              Конец
              <input
                type="date"
                value={s.end_date}
                onChange={(e) => set("end_date", e.target.value)}
              />
            </label>
            {select("history_mode", "История", [
              ["common", "Common History"],
              ["maximum", "Maximum Available History"],
            ])}
            {select("return_basis", "База доходности", [
              ["nominal", "Nominal"],
              ["real", "Real"],
            ])}
            {select("risk_free_source", "Безрисковая ставка", [
              ["historical_bil", "Historical BIL"],
              ["fixed_annual", "Фиксированная"],
            ])}
            {s.risk_free_source === "fixed_annual" &&
              numeric(
                "risk_free_rate",
                "Безрисковая ставка, % годовых",
                -99,
                1000,
                "0.01",
              )}
          </div>
          {flag("joint_history", "Единый календарный период по регионам")}
          <details>
            <summary>Правила ребалансировки</summary>
            {group(
              "rules",
              rules.map((r) => [r.id, r.label]),
            )}
            <button
              type="button"
              onClick={() =>
                set(
                  "rules",
                  rules.map((r) => r.id),
                )
              }
            >
              Все правила
            </button>
            <p className="hint">
              Для одного фактора используется одна симуляция Buy & Hold.
            </p>
          </details>
          <details>
            <summary>Издержки</summary>
            <div className="factor-settings">
              {numeric(
                "transaction_fee_rate",
                "Комиссия за сделку, %",
                0,
                99,
                "0.01",
              )}
              {numeric(
                "capital_gains_tax_rate",
                "Налог на прирост капитала, %",
                0,
                100,
                "0.01",
              )}
              {numeric(
                "factor_expense",
                "Годовые расходы факторов, %",
                0,
                99,
                "0.01",
              )}
              {numeric(
                "benchmark_expense",
                "Годовые расходы Benchmark, %",
                0,
                99,
                "0.01",
              )}
            </div>
            {flag("liquidate", "Ликвидировать в финале")}
            <p className="hint">
              Комиссии и налоги относятся к сделкам между индексами. Внутренние
              издержки индексов можно задать отдельно.
            </p>
          </details>
          <details>
            <summary>Исторические интервалы и Train → Test</summary>
            <div className="factor-settings">
              {selectNumber("window_years", "Горизонт", [
                [0, "Полная история"],
                ...[3, 5, 10, 15, 20].map((y) => [y, y + " лет"] as const),
              ])}
              {select("window_mode", "Тип интервалов", [
                ["blocks", "Непересекающиеся"],
                ["rolling_12", "Скользящие · шаг 12 месяцев"],
                ["rolling_1", "Скользящие · шаг 1 месяц"],
              ])}
            </div>
            {flag("train_test", "Добавить Expanding Train → Test")}
            {s.train_test && (
              <div className="factor-settings">
                {numeric("train_years", "Минимум Train, лет", 3, 40)}
                {numeric("test_years", "Длина Test, лет", 1, 20)}
                {select("train_criterion", "Критерий Train", [
                  ["median_cagr", "Median Δ CAGR"],
                  ["mean_cagr", "Mean Δ CAGR"],
                  ["median_sharpe", "Median Δ Sharpe"],
                  ["p5_cagr", "P5 Δ CAGR"],
                  ["win_cagr", "Win Rate CAGR"],
                ])}
              </div>
            )}
          </details>
          <button type="submit">Рассчитать историю</button>
          <details>
            <summary>Stationary Bootstrap</summary>
            <div className="factor-settings">
              {selectNumber("bootstrap_years", "Горизонт Bootstrap", [
                [0, "Полная история"],
                ...[5, 10, 15, 20].map((y) => [y, y + " лет"] as const),
              ])}
              {numeric(
                "block_length",
                "Средняя длина блока, мес.",
                1,
                24,
                "0.1",
              )}
              {numeric("bootstrap_iterations", "Генераций", 1, 3000)}
              {numeric("random_seed", "Random Seed", 0, 2 ** 32 - 1)}
            </div>
            <button
              type="button"
              onClick={() =>
                void execute(
                  "factor-samples",
                  "Генерация траекторий",
                  requests,
                  sampleKey,
                  setSamples,
                )
              }
            >
              Сгенерировать траектории
            </button>{" "}
            <button
              type="button"
              disabled={!sample || !Object.keys(sample).length}
              onClick={() =>
                void execute(
                  "factor-bootstrap",
                  "Анализ Bootstrap",
                  {
                    ...requests,
                    sample_ids: Object.fromEntries(
                      Object.entries(sample ?? {}).map(([k, v]) => [k, v.id]),
                    ),
                  },
                  bootstrapKey,
                  setBoot,
                )
              }
            >
              Рассчитать Bootstrap
            </button>
            {sample && (
              <p className="hint">
                {Object.entries(sample)
                  .map(
                    ([k, v]) =>
                      k + " · " + v.iterations + " × " + v.months + " мес.",
                  )
                  .join(" · ")}
              </p>
            )}
          </details>
        </fieldset>
      </form>
      {pending && (
        <p role="status">
          {pending} · {progress || "выполняется"}
        </p>
      )}
      {error && (
        <p role="alert" className="warning">
          {error}
        </p>
      )}
      {changed && (
        <p className="warning">
          Параметры или история изменились. Запустите соответствующий расчёт
          заново.
        </p>
      )}
      {(hist || bootstrap) && (
        <Results
          history={hist}
          boot={bootstrap}
          detail={read(detail, detailKey)}
          busy={!!pending || mode !== "live"}
          trainEnabled={s.train_test}
          onDetail={(region, row) =>
            void execute(
              "factor-detail",
              "Детализация",
              { ...requests, region, combo: row.combination, rule: row.rule },
              detailKey,
              setDetail,
            )
          }
        />
      )}
    </section>
  );
}

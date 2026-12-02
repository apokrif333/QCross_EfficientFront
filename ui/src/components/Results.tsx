import { useEffect, useMemo, useState } from "react";
import type { Data, PlotMouseEvent } from "plotly.js";
import type {
  BenchmarkHistory,
  BootstrapResult,
  BootstrapObjective,
  Calculation,
  CVResult,
  FrontierResult,
  Instrument,
  Portfolio,
  ResampledResult,
  EfficiencyDistance,
  EfficiencyDistribution,
  RollingEfficiencyResult,
  SimulationStats,
} from "../types";
import { METHODS } from "../types";
import { compatible } from "../lib/snapshot";
import { comparePassiveBootstrap } from "../lib/passiveBootstrapComparison";
import { annualCostHint, costLabels } from "../lib/tradingCosts";
import { threeYearReturnCounts } from "../lib/rollingReturns";
import {
  displayedVolatility,
  escapeHtml as escape,
  number,
  percent,
  ticker,
  visibleWeights,
} from "../lib/display";
import Plot from "./Plot";
import PortfolioTable from "./PortfolioTable";
import PortfolioPathCharts from "./PortfolioPathCharts";
import PairedComparisonView from "./PairedComparisonView";
import PairedDifferenceHistogram from "./PairedDifferenceHistogram";
import BootstrapTrendSensitivity from "./BootstrapTrendSensitivity";
import DownsideSensitivity from "./DownsideSensitivity";
import CombinedControlsResults from "./CombinedControlsResults";

const AXES = {
  xaxis: { title: { text: "Годовая волатильность" }, tickformat: ".1%" },
  yaxis: {
    title: { text: "Ожидаемая доходность (арифм.)" },
    tickformat: ".1%",
  },
};
function hover(p: Portfolio, label: string, instruments: Instrument[]) {
  const m = p.metrics;
  const digits = p.status === "historical_path" ? 3 : 2;
  const rolling =
    m?.rolling_3y ??
    threeYearReturnCounts(m?.wealth_history?.months, m?.wealth_history?.net);
  const positiveWindows = rolling?.total
    ? `${rolling.positive} (${percent(rolling.positive / rolling.total)})`
    : rolling
      ? "Нет полных окон"
      : "— (нужен пересчёт)";
  return `<b>${escape(label)}</b><br>${p.status === "historical_path" ? "Историческая" : "Ожидаемая"} (арифм.) ${percent(m?.expected_return, digits)}<br>Историческая CAGR ${percent(m?.historical_cagr, digits)}<br>Волатильность ${percent(displayedVolatility(m), digits)}<br>Максимальная просадка (DD) ${percent(m?.historical_max_drawdown, digits)}<br>Sharpe ${number(m?.historical_sharpe_ratio, p.status === "historical_path" ? 4 : 3)}<br>Положительные (3 года): ${positiveWindows}<br>${visibleWeights(
    p.weights ?? {},
  )
    .map(([a, w]) => `${escape(ticker(a, instruments))}: ${percent(w)}`)
    .join("<br>")}<extra></extra>`;
}
const EFFICIENCY_LABELS = {
  heading:
    "\u0423\u0441\u0442\u043e\u0439\u0447\u0438\u0432\u043e\u0441\u0442\u044c \u043f\u043e\u0440\u0442\u0444\u0435\u043b\u044f",
  retrospective:
    "\u0413\u0440\u0430\u043d\u0438\u0446\u0430 \u043e\u0446\u0435\u043d\u0438\u0432\u0430\u0435\u0442\u0441\u044f \u0440\u0435\u0442\u0440\u043e\u0441\u043f\u0435\u043a\u0442\u0438\u0432\u043d\u043e \u0434\u043b\u044f \u043a\u0430\u0436\u0434\u043e\u0433\u043e \u043e\u043a\u043d\u0430/\u0441\u0446\u0435\u043d\u0430\u0440\u0438\u044f.",
  shortfall:
    "\u0423\u043f\u0443\u0449\u0435\u043d\u043d\u0430\u044f \u0433\u043e\u0434\u043e\u0432\u0430\u044f \u0434\u043e\u0445\u043e\u0434\u043d\u043e\u0441\u0442\u044c, \u043f.\u043f.",
  excessRisk:
    "\u0418\u0437\u0431\u044b\u0442\u043e\u0447\u043d\u0430\u044f \u0433\u043e\u0434\u043e\u0432\u0430\u044f \u0432\u043e\u043b\u0430\u0442\u0438\u043b\u044c\u043d\u043e\u0441\u0442\u044c, \u043f.\u043f.",
  counts:
    "\u0423\u0441\u043f\u0435\u0448\u043d\u043e / \u043e\u0448\u0438\u0431\u043a\u0438",
  rolling:
    "\u0421\u043a\u043e\u043b\u044c\u0437\u044f\u0449\u0438\u0435 10-\u043b\u0435\u0442\u043d\u0438\u0435 \u043e\u043a\u043d\u0430",
};
function ResultStatus({
  status,
  diagnostics,
}: {
  status: string;
  diagnostics?: Record<string, unknown>;
}) {
  if (status === "optimal") return <>{status}</>;
  const details = diagnostics ?? {};
  const detail = [
    details.reason,
    details.return_error,
    details.risk_error,
    details.solver_status,
    details.return_solver,
    details.risk_solver,
  ]
    .filter(
      (item): item is string => typeof item === "string" && item.length > 0,
    )
    .join("; ");
  const explanation = /singular or nearly singular/i.test(detail)
    ? `Матрица ковариации вырождена или близка к вырожденной: доходности активов линейно зависимы, например когда один из активов почти не менялся. Попробуйте Sample Covariance или Ledoit-Wolf. (${detail})`
    : detail || "Причина ошибки не была передана в диагностике этого расчёта.";
  return (
    <span className="failure-status" tabIndex={0} title={explanation}>
      {status}
    </span>
  );
}
function formatEfficiencySummary(
  v: EfficiencyDistribution["return_shortfall"],
) {
  return v
    ? `mean ${(v.mean * 100).toFixed(2)} п.п.; median ${(v.median * 100).toFixed(2)}; P5-P95 ${(v.p5 * 100).toFixed(2)}-${(v.p95 * 100).toFixed(2)}; max ${(v.maximum * 100).toFixed(2)}`
    : "-";
}
const hiddenBootstrapPortfolioMetrics = new Set([
  "annualized_arithmetic_return",
  "terminal_wealth",
  "total_commissions",
  "total_capital_gains_tax",
  "total_costs",
]);

function BootstrapPortfolioMetrics({
  result,
  objective,
  passive = false,
}: {
  result: BootstrapResult;
  objective?: BootstrapObjective;
  passive?: boolean;
}) {
  const [gross, setGross] = useState(false);
  const robustness = passive
    ? result.passive_portfolio_metrics
    : (objective ?? result.efficiency_robustness);
  const joined =
    result.methodology === "bidirectional_block_cv_stationary_bootstrap_v1";
  const taxed = !!result.simulation_settings?.capital_gains_tax_rate;
  const controlled =
    !passive &&
    result.efficiency_robustness?.user_portfolio_mode === "controlled";
  if (!robustness?.distributions || !robustness.horizon) return null;
  const labels: Record<string, string> = {
    annualized_cagr: "CAGR, % годовых",
    annualized_arithmetic_return: "Арифметическая доходность, % годовых",
    annualized_volatility: "Годовая волатильность (историческая), %",
    maximum_drawdown: "Максимальная просадка за горизонт, %",
    historical_sharpe_ratio: "Исторический Sharpe",
    terminal_wealth: "Стоимость из $1 к концу горизонта",
    calmar_ratio: "Calmar",
    sortino_ratio: "Исторический Sortino",
    ...costLabels,
    annualized_turnover: "Годовой двусторонний оборот",
  };
  const format = (key: string, value: number | null) => {
    if (value == null) return "—";
    if (
      ["historical_sharpe_ratio", "sortino_ratio", "calmar_ratio"].includes(key)
    )
      return number(value);
    if (key === "terminal_wealth" || key.startsWith("total_"))
      return `$${number(value, 3)}`;
    if (key === "return_shortfall" || key === "excess_volatility")
      return `${(value * 100).toFixed(2)} п.п.`;
    return percent(value);
  };
  return (
    <section className="subsection">
      <h3>
        {passive
          ? "Показатели пассивного портфеля на объединённой Validation"
          : objective
            ? "Показатели оптимизатора на объединённой Validation"
            : controlled
              ? "Показатели портфеля под управлением"
              : "Показатели фиксированного портфеля"}
      </h3>
      {robustness.gross_distributions && (
        <div className="segmented">
          <button aria-pressed={!gross} onClick={() => setGross(false)}>
            {taxed ? "После комиссий и налогов" : "После комиссий"}
          </button>
          <button aria-pressed={gross} onClick={() => setGross(true)}>
            {taxed ? "До комиссий и налогов" : "До комиссий"}
          </button>
        </div>
      )}
      <p className="hint">
        Горизонт каждой выборки: {robustness.horizon.months} мес. (
        {number(robustness.horizon.years, 2)} лет) ·{" "}
        {result.return_basis === "real" ? "Real" : "Nominal"} USD. Полная длина
        выбранной истории. Ребалансировка:{" "}
        {result.simulation_settings?.rebalancing_interval_months === null
          ? objective
            ? "при смене целевых весов Fold"
            : "Buy & Hold"
          : `каждые ${result.simulation_settings?.rebalancing_interval_months ?? 1} мес.`}
        . {objective && "На границах Fold применяются новые целевые веса. "}
        Показатели {gross ? "до" : "после"} комиссий{taxed ? " и налогов" : ""}.
      </p>
      <p className="hint">
        P5/P95 описывают исторические бутстрап-сценарии и не являются
        калиброванными вероятностями будущей доходности.{" "}
        {!objective &&
          !controlled &&
          "В Real стоимость $1 выражена в покупательной способности начала периода. "}
        Для каждого показателя указано число доступных значений.
      </p>
      <div className="table-scroll">
        <table
          aria-label={
            objective
              ? "Распределения показателей оптимизатора"
              : "Распределения показателей фиксированного портфеля"
          }
        >
          <thead>
            <tr>
              <th>Показатель</th>
              <th>Горизонт</th>
              <th>Среднее</th>
              <th>Медиана</th>
              {joined && <th>SD</th>}
              <th>P5</th>
              <th>P95</th>
              <th>Min</th>
              <th>Max</th>
              <th>Доступно / всего</th>
            </tr>
          </thead>
          <tbody>
            {Object.entries(
              (gross
                ? robustness.gross_distributions
                : robustness.distributions) ?? {},
            )
              .filter(
                ([key]) =>
                  key !== "return_shortfall" &&
                  key !== "excess_volatility" &&
                  (!(objective || controlled) ||
                    !hiddenBootstrapPortfolioMetrics.has(key)) &&
                  (taxed || !key.includes("capital_gains_tax")),
              )
              .map(([key, d]) => (
                <tr key={key}>
                  <td>{labels[key] ?? key}</td>
                  <td>
                    {d.horizon_months} мес. ({number(d.horizon_years, 2)} лет)
                  </td>
                  {(
                    [
                      "mean",
                      "median",
                      ...(joined ? (["standard_deviation"] as const) : []),
                      "p5",
                      "p95",
                      "minimum",
                      "maximum",
                    ] as const
                  ).map((stat) => (
                    <td key={stat}>{format(key, d[stat] ?? null)}</td>
                  ))}
                  <td>
                    {d.valid_count} / {d.valid_count + d.unavailable_count}
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>
      {!gross && robustness.distributions.annualized_total_costs && (
        <p className="hint">{annualCostHint}</p>
      )}
      {!gross && !!robustness.tax_insolvent_count && (
        <p className="warning">
          Сценарии с непогашенным налогом включены в статистику (
          {robustness.tax_insolvent_count}).
        </p>
      )}
    </section>
  );
}

export function RollingEfficiencyView({
  result,
  instruments = [],
}: {
  result: RollingEfficiencyResult;
  instruments?: Instrument[];
}) {
  const [metric, setMetric] = useState<
    "return_shortfall" | "excess_volatility"
  >("return_shortfall");
  const windows = result.windows;
  const chartTitle =
    metric === "return_shortfall"
      ? EFFICIENCY_LABELS.shortfall
      : EFFICIENCY_LABELS.excessRisk;
  const chart = (
    key: "return_shortfall" | "excess_volatility",
    title: string,
  ): Data => ({
    type: "scatter",
    mode: "lines+markers",
    name: title,
    x: windows.map((w) => w.end_month),
    y: windows.map((w) =>
      w.status !== "optimal" || w[key] == null ? null : w[key]! * 100,
    ),
    customdata: windows.map((w) => [w.start_month, w.end_month]),
    hovertemplate: `<b>${title}</b><br>Период: %{customdata[0]} — %{customdata[1]}<br>Значение: %{y:.2f} п.п.<extra></extra>`,
    connectgaps: false,
  });
  return (
    <section className="subsection">
      <h3>
        {EFFICIENCY_LABELS.heading} - {EFFICIENCY_LABELS.rolling}
      </h3>
      <p className="hint">
        {result.return_basis === "real" ? "Real" : "Nominal"} USD -{" "}
        {result.period.start} - {result.period.end}
      </p>
      <p className="hint">
        Ваш портфель (веса одинаковы во всех окнах):{" "}
        {visibleWeights(result.user_weights)
          .map(([a, w]) => {
            const symbol =
              instruments.find((item) => String(item.id) === a)?.ticker ??
              result.source_metadata.find(
                (item) => String(item.instrument_id) === a,
              )?.ticker ??
              `Актив ${a}`;
            return `${symbol} ${percent(w)}`;
          })
          .join(" - ")}
        . {EFFICIENCY_LABELS.retrospective}
      </p>
      <div className="metrics efficiency-metrics">
        <span>
          {EFFICIENCY_LABELS.shortfall}
          <b className="efficiency-summary">
            {formatEfficiencySummary(result.summary.return_shortfall)}
          </b>
        </span>
        <span>
          {EFFICIENCY_LABELS.excessRisk}
          <b className="efficiency-summary">
            {formatEfficiencySummary(result.summary.excess_volatility)}
          </b>
        </span>
        <span>
          {EFFICIENCY_LABELS.counts}
          <b>
            {result.summary.valid_count} / {result.summary.failed_count}
          </b>
        </span>
      </div>
      <div className="segmented" role="group" aria-label="Показатель графика">
        <button
          type="button"
          className={metric === "return_shortfall" ? "active" : ""}
          aria-pressed={metric === "return_shortfall"}
          onClick={() => setMetric("return_shortfall")}
        >
          Упущенная годовая доходность
        </button>
        <button
          type="button"
          className={metric === "excess_volatility" ? "active" : ""}
          aria-pressed={metric === "excess_volatility"}
          onClick={() => setMetric("excess_volatility")}
        >
          Избыточная годовая волатильность
        </button>
      </div>
      <h4>{chartTitle}</h4>
      <p className="hint">
        {metric === "return_shortfall"
          ? "На сколько выше могла быть годовая доходность при волатильности не выше волатильности вашего портфеля и заданных ограничениях."
          : "На сколько ниже могла быть годовая волатильность при доходности не ниже доходности вашего портфеля и заданных ограничениях."}
      </p>
      <Plot
        title={chartTitle}
        data={[chart(metric, chartTitle)]}
        layout={{
          xaxis: { title: { text: "Конец 10-летнего окна" } },
          yaxis: { title: { text: "п.п." } },
        }}
      />
    </section>
  );
}
function trace(
  points: Portfolio[],
  label: string,
  color: string,
  instruments: Instrument[],
  line = false,
): Data {
  const good = points.filter(
    (p) => p.metrics && (p.weights || p.status === "historical_path"),
  );
  return {
    type: "scatter",
    mode: line ? "lines+markers" : "markers",
    name: label,
    x: good.map((p) => displayedVolatility(p.metrics) ?? null),
    y: good.map((p) => p.metrics!.expected_return),
    marker: { color, size: line ? 4 : 12 },
    line: { color, width: 2.5 },
    customdata: good as never,
    hovertemplate: good.map((p) => hover(p, label, instruments)),
  };
}
function assetTrace(
  portfolios: Record<string, Portfolio> | undefined,
  instruments: Instrument[],
): Data[] {
  if (!portfolios || !Object.keys(portfolios).length) return [];
  const entries = Object.entries(portfolios).filter(
    ([, p]) => p.metrics && p.weights,
  );
  return [
    {
      type: "scatter",
      mode: "text+markers",
      name: "Активы",
      x: entries.map(([, p]) => displayedVolatility(p.metrics) ?? null),
      y: entries.map(([, p]) => p.metrics!.expected_return),
      text: entries.map(([id]) => ticker(id, instruments)),
      textposition: "top center",
      textfont: { color: "#d14b74", size: 11 },
      marker: {
        color: "#d14b74",
        symbol: "diamond",
        size: 12,
        line: { color: "#fff", width: 1 },
      },
      customdata: entries.map(([, p]) => p) as never,
      hovertemplate: entries.map(([id, p]) =>
        hover(p, ticker(id, instruments), instruments),
      ),
    },
  ];
}
export function PointDetail({
  selected,
  instruments,
  historicalSharpeOnly = false,
}: {
  selected: { label: string; portfolio: Portfolio } | null;
  instruments: Instrument[];
  historicalSharpeOnly?: boolean;
}) {
  if (!selected)
    return (
      <div className="point-detail muted">
        Выберите точку на графике или портфель в таблице, чтобы увидеть
        распределение.
      </div>
    );
  const { portfolio: p, label } = selected;
  return (
    <div className="point-detail">
      <h3>{label}</h3>
      <div className="metrics">
        <span>
          {p.status === "historical_path"
            ? "Историческая (арифм.)"
            : "Ожидаемая (арифм.)"}
          <b>
            {percent(
              p.metrics?.expected_return,
              p.status === "historical_path" ? 3 : 2,
            )}
          </b>
        </span>
        <span>
          Волатильность
          <b>
            {percent(
              displayedVolatility(p.metrics),
              p.status === "historical_path" ? 3 : 2,
            )}
          </b>
        </span>
        <span>
          {historicalSharpeOnly ||
          p.status === "historical_path" ||
          p.diagnostics.asset_id != null ? (
            <>
              {historicalSharpeOnly ? "Sharpe" : "Historical Sharpe"}
              <b>
                {number(
                  p.metrics?.historical_sharpe_ratio,
                  p.status === "historical_path" ||
                    p.diagnostics.asset_id != null
                    ? 4
                    : 3,
                )}
              </b>
            </>
          ) : (
            <>
              Estimated Sharpe<b>{number(p.metrics?.sharpe_ratio)}</b>
              <small>
                Historical Sharpe {number(p.metrics?.historical_sharpe_ratio)}
              </small>
            </>
          )}
        </span>
        <span>
          Историческая CAGR
          <b>
            {percent(
              p.metrics?.historical_cagr,
              p.status === "historical_path" ? 3 : 2,
            )}
          </b>
        </span>
      </div>
      <div className="allocations">
        {visibleWeights(p.weights).map(([a, w]) => (
          <div key={a}>
            <span>
              {ticker(a, instruments)} <b>{percent(w)}</b>
            </span>
            <div className="allocation-track">
              <i style={{ width: `${w * 100}%` }} />
            </div>
          </div>
        ))}
      </div>
      {p.feasible === false && (
        <p className="warning">
          Unconstrained reference: нарушает заданные ограничения.
        </p>
      )}
    </div>
  );
}
export function FrontierView({
  calculation,
  related,
  instruments,
  compare = false,
  controlGross = false,
  onGrossChange,
  benchmark,
}: {
  calculation: Calculation;
  related: Calculation[];
  instruments: Instrument[];
  compare?: boolean;
  controlGross?: boolean;
  onGrossChange?: (value: boolean) => void;
  benchmark?: BenchmarkHistory;
}) {
  const [selected, setSelected] = useState<{
    label: string;
    portfolio: Portfolio;
  } | null>(null);
  const [localGross, setLocalGross] = useState(false);
  const gross = onGrossChange ? controlGross : localGross;
  const setGross = onGrossChange ?? setLocalGross;
  useEffect(() => setSelected(null), [controlGross]);
  const result = calculation.result as FrontierResult;
  const wealthHistory = (result.user_portfolio ?? result.selected_portfolio)
    .metrics?.wealth_history;
  const historyLabel = result.user_portfolio
    ? "ваш пассивный портфель"
    : "пассивный портфель по выбранной цели";
  const control = (
    result as FrontierResult & {
      portfolio_controls?: {
        baseline: { net: SimulationStats; gross: SimulationStats };
        controlled: { net: SimulationStats; gross: SimulationStats };
      };
    }
  ).portfolio_controls;
  const historicalPortfolio = (
    stats: SimulationStats,
    wealth: (number | null)[] | undefined,
  ): Portfolio => ({
    status: "historical_path",
    weights: null,
    diagnostics: {},
    metrics: {
      expected_return: stats.annualized_arithmetic_return,
      volatility: stats.annualized_volatility,
      historical_volatility: stats.annualized_volatility,
      sharpe_ratio: null,
      historical_sharpe_ratio: stats.historical_sharpe_ratio,
      historical_cagr: stats.annualized_cagr,
      historical_max_drawdown: stats.maximum_drawdown,
      rolling_3y: threeYearReturnCounts(control?.months, wealth),
    },
  });
  const rows = useMemo(() => {
    if (compare)
      return related
        .filter((c) => c.kind === "frontier" && compatible(calculation, c))
        .flatMap((c) => {
          const r = c.result as FrontierResult;
          const name = METHODS.find(
            (m) => m.value === c.request.covariance_method,
          )!.short;
          return [
            { label: `${name} · GMV`, portfolio: r.gmv },
            { label: `${name} · Max Sharpe`, portfolio: r.max_sharpe },
            ...(r.user_portfolio
              ? [
                  {
                    label: `${name} · Ваш портфель`,
                    portfolio: r.user_portfolio,
                  },
                ]
              : []),
          ];
        });
    const rows = [
      { label: "GMV", portfolio: result.gmv },
      {
        label: result.max_sharpe.label ?? "Max Sharpe",
        portfolio: result.max_sharpe,
      },
      { label: "Equal Weight", portfolio: result.equal_weight },
      ...(result.user_portfolio && !control
        ? [{ label: "Ваш портфель", portfolio: result.user_portfolio }]
        : []),
      ...(control
        ? [
            {
              label: "Портфель (пассивный)",
              portfolio: {
                ...historicalPortfolio(
                  control.baseline[controlGross ? "gross" : "net"],
                  control.baseline.net_wealth,
                ),
                weights: result.user_portfolio?.weights ?? null,
              },
            },
            {
              label: "Портфель (под управлением)",
              weightsLabel: `Динамические веса · Satellite ${percent(control.config?.satellite_share ?? calculation.request.portfolio_controls?.satellite_share ?? 1, 0)}`,
              portfolio: historicalPortfolio(
                control.controlled[controlGross ? "gross" : "net"],
                control.controlled.net_wealth,
              ),
            },
          ]
        : []),
    ];
    for (const c of related.filter(
      (c) =>
        compatible(calculation, c) &&
        c.request.covariance_method === calculation.request.covariance_method,
    )) {
      if (c.kind === "cross-validation") {
        const r = c.result as CVResult;
        if (r.ensemble)
          rows.push({ label: "CV Ensemble", portfolio: r.ensemble });
      }
      if (c.kind === "bootstrap")
        for (const [o, r] of Object.entries(
          (c.result as BootstrapResult).objectives,
        ))
          if (r.resampled)
            rows.push({ label: `Resampled ${o}`, portfolio: r.resampled });
    }
    return rows;
  }, [calculation, related, result, compare, controlGross]);
  const data = useMemo(() => {
    const curves = compare
      ? related.filter(
          (c) => c.kind === "frontier" && compatible(calculation, c),
        )
      : [calculation];
    const d = curves.map((c) => {
      const m = METHODS.find((m) => m.value === c.request.covariance_method)!;
      return trace(
        (c.result as FrontierResult).frontier,
        m.short,
        m.color,
        instruments,
        true,
      );
    });
    if (!compare)
      for (const c of related.filter(
        (c) =>
          c.kind === "resampled-frontier" &&
          compatible(calculation, c) &&
          c.request.covariance_method === calculation.request.covariance_method,
      ))
        d.push({
          ...trace(
            (c.result as ResampledResult).frontier,
            "Resampled Frontier",
            "#a88b61",
            instruments,
            true,
          ),
          line: { color: "#a88b61", dash: "dash" },
        } as Data);
    rows.forEach((row, i) =>
      d.push(
        trace(
          [row.portfolio],
          row.label,
          ["#173847", "#c0873a", "#85929a", "#548b79", "#8c7499"][i % 5],
          instruments,
          false,
        ),
      ),
    );
    d.push(...assetTrace(result.asset_portfolios, instruments));
    return d;
  }, [
    calculation,
    related,
    compare,
    instruments,
    rows,
    result.asset_portfolios,
  ]);
  const click = (e: PlotMouseEvent) => {
    const p = e.points[0];
    if (p?.customdata)
      setSelected({
        label:
          p.data.name === "Активы"
            ? ticker(
                String(
                  (p.customdata as unknown as Portfolio).diagnostics.asset_id,
                ),
                instruments,
              )
            : (p.data.name ?? "Frontier point"),
        portfolio: p.customdata as unknown as Portfolio,
      });
  };
  return (
    <>
      <Plot
        title={compare ? "Сравнение методов ковариации" : "Efficient Frontier"}
        data={data}
        layout={
          control && !compare
            ? {
                ...AXES,
                yaxis: {
                  ...AXES.yaxis,
                  title: { text: "Годовая доходность (арифм.)" },
                },
              }
            : AXES
        }
        onSelect={click}
        height={490}
      />
      {control && !compare && (
        <p className="hint">
          Точки пассивного и управляемого портфелей показывают историческую
          арифметическую доходность и фактическую волатильность{" "}
          {controlGross ? "до" : "после"} комиссий
          {result.simulation_settings?.capital_gains_tax_rate
            ? " и налогов."
            : "."}{" "}
          Кривая и остальные точки основаны на модельных оценках.
        </p>
      )}
      <PointDetail
        selected={selected}
        instruments={instruments}
        historicalSharpeOnly
      />
      <PortfolioTable
        rows={rows}
        instruments={instruments}
        historicalSharpeOnly
        showAnnualCosts={false}
        onSelect={(portfolio, label) => setSelected({ portfolio, label })}
      />
      {compare && (
        <p className="hint">
          На графике только расчёты с одинаковыми данными, датами и
          ограничениями. Цвет кривой соответствует методу; розовые ромбы —
          отдельные активы.
        </p>
      )}
      <p className="hint">
        Доходность — арифметическая оценка, CAGR — историческое накопление. CV
        Ensemble и Resampled оценены на исходной полной выборке, а не независимо
        out-of-sample. Resampled Frontier — отдельная усреднённая кривая.
      </p>
      {!compare && wealthHistory && (
        <section className="subsection">
          <button onClick={() => setGross(!gross)}>
            {gross ? "До комиссий" : "После комиссий"}
            {result.simulation_settings?.capital_gains_tax_rate
              ? " и налогов"
              : ""}
          </button>
          <PortfolioPathCharts
            titleSuffix={historyLabel}
            months={wealthHistory.months}
            benchmark={benchmark}
            gross={gross}
            paths={[
              {
                name: result.user_portfolio ? "Ваш портфель" : "Выбранная цель",
                wealth: gross ? wealthHistory.gross : wealthHistory.net,
              },
            ]}
          />
        </section>
      )}
    </>
  );
}
export function CVView({
  result: r,
  instruments,
}: {
  result: CVResult;
  instruments: Instrument[];
}) {
  const userEfficiency =
    r.efficiency_robustness &&
    Object.values(r.efficiency_robustness.user_weights ?? {}).some(
      (weight) => weight > 0,
    )
      ? r.efficiency_robustness
      : null;
  const data = useMemo(
    () =>
      r.assets.map(
        (a, i) =>
          ({
            type: "bar",
            name: ticker(a, instruments),
            x: [...r.folds.map((f) => `Fold ${f.fold}`), "Ensemble"],
            y: [
              ...r.folds.map((f) => f.weights?.[a] ?? null),
              r.ensemble?.weights?.[a] ?? null,
            ],
            marker: {
              color: ["#256478", "#b98943", "#7b7099", "#579b7d"][i % 4],
            },
            hovertemplate: "%{x}<br>%{y:.2%}<extra>%{fullData.name}</extra>",
          }) as Data,
      ),
    [r, instruments],
  );
  return (
    <>
      <p className="hint">
        Двунаправленная односторонняя блочная CV: обучение одним непрерывным
        периодом до или после проверки. Веса фиксированы, разрыва нет.
        Диагностика чувствительности к выборке и устойчивости аллокации; метрики
        проверки не являются историческим торговым бэктестом или независимым
        forward out-of-sample результатом. Проверка: {r.validation_observations}{" "}
        из {r.total_observations} мес. (
        {percent(r.validation_coverage_fraction)}).
        {r.validation_coverage_fraction < 1 &&
          " Центральные месяцы не входят в проверку при K=2."}
      </p>
      <Plot
        title="Веса CV-фолдов"
        data={data}
        layout={{
          barmode: "stack",
          yaxis: { tickformat: ".0%", title: { text: "Вес" } },
        }}
      />
      {r.stability && (
        <>
          <h3>Устойчивость весов</h3>
          <div className="metrics">
            <span>
              Среднее отклонение
              <b>{percent(r.stability.mean_absolute_weight_deviation)}</b>
            </span>
            <span>
              Макс. отклонение
              <b>{percent(r.stability.maximum_weight_deviation)}</b>
            </span>
            <span>
              Средний turnover
              <b>
                {percent(r.stability.mean_allocation_turnover_from_original)}
              </b>
            </span>
          </div>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Актив</th>
                  <th>SD</th>
                  <th>Min</th>
                  <th>Max</th>
                  <th>На нижней границе</th>
                  <th>На верхней</th>
                </tr>
              </thead>
              <tbody>
                {r.assets.map((a) => (
                  <tr key={a}>
                    <td>{ticker(a, instruments)}</td>
                    {[
                      r.stability!.standard_deviation,
                      r.stability!.minimum,
                      r.stability!.maximum,
                      r.stability!.lower_bound_frequency,
                      r.stability!.upper_bound_frequency,
                    ].map((v, i) => (
                      <td key={i}>{percent(v[a])}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      <h3>Сравнение на полной выборке</h3>
      <PortfolioTable
        rows={[
          { label: "Original", portfolio: r.original },
          ...(r.ensemble
            ? [{ label: "CV Ensemble", portfolio: r.ensemble }]
            : []),
        ]}
        instruments={instruments}
      />
      <p className="hint">
        Статистики Ensemble рассчитаны по исходной полной выборке; независимая
        проверка показана отдельно в строках фолдов.
      </p>
      <PairedComparisonView
        value={r.paired_comparison}
        instruments={instruments}
      />
      {r.combined_comparison && (
        <CombinedControlsResults comparison={r.combined_comparison} />
      )}
      {r.paired_comparison &&
        r.objective &&
        r.objective !== "max_return_at_user_risk" && (
          <p className="hint">
            В таблице фолдов показан портфель выбранной цели. Разницы на
            Validation рассчитаны для цели «Мой портфель».
          </p>
        )}
      {userEfficiency && (
        <details>
          <summary>
            Ретроспективные расстояния до границы (дополнительная диагностика)
          </summary>
          <div className="metrics efficiency-metrics cv-efficiency-summary">
            <span>
              Упущенная годовая доходность (указанного портфеля), п.п.
              <b className="efficiency-summary">
                {formatEfficiencySummary(userEfficiency.return_shortfall)}
              </b>
            </span>
            <span>
              Избыточная годовая волатильность (указанного портфеля), п.п.
              <b className="efficiency-summary">
                {formatEfficiencySummary(userEfficiency.excess_volatility)}
              </b>
            </span>
          </div>
        </details>
      )}
      {userEfficiency &&
        !r.paired_comparison &&
        !r.folds.some((f) => f.paired_comparison?.user) && (
          <p className="hint">
            Для CAGR, волатильности и просадки вашего портфеля повторите расчёт
            CV.
          </p>
        )}
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Fold</th>
              <th>Обучение</th>
              <th>Проверка</th>
              <th>Веса</th>
              <th>Train CAGR / vol / DD</th>
              <th>Validation CAGR / vol / DD</th>
              {(userEfficiency || r.paired_comparison) && (
                <th>
                  {r.paired_comparison?.user_portfolio_mode === "controlled"
                    ? "Controlled Port on Valid CAGR / vol / DD"
                    : "Your Port on Valid CAGR / vol / DD"}
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {r.folds.map((f) => {
              const paired =
                f.paired_comparison ??
                r.paired_comparison?.results.find((p) => p.fold === f.fold);
              return (
                <tr key={f.fold}>
                  <td>
                    {f.fold}
                    <small>
                      <ResultStatus
                        status={f.status}
                        diagnostics={f.diagnostics}
                      />
                    </small>
                  </td>
                  <td>
                    {f.training.observations} мес.
                    <small>
                      {f.training_direction === "train_before_validation"
                        ? "До проверки"
                        : "После проверки"}
                    </small>
                    <small>
                      {f.training.segments
                        ?.map((s) => `${s.start}—${s.end}`)
                        .join("; ")}
                    </small>
                  </td>
                  <td>
                    {f.validation.start}—{f.validation.end}
                    <small>{f.validation.observations} мес.</small>
                  </td>
                  <td>
                    {visibleWeights(f.weights).map(([a, w]) => (
                      <small key={a}>
                        {ticker(a, instruments)} {percent(w)}
                      </small>
                    ))}
                  </td>
                  <td>
                    {percent(f.training_metrics?.historical_cagr)} /{" "}
                    {percent(
                      f.training_metrics?.historical_volatility != null &&
                        f.training.observations > 1
                        ? f.training_metrics.historical_volatility *
                            (r.simulation_settings
                              ? 1
                              : Math.sqrt(
                                  f.training.observations /
                                    (f.training.observations - 1),
                                ))
                        : null,
                    )}{" "}
                    / {percent(f.training_metrics?.historical_max_drawdown)}
                  </td>
                  <td>
                    {percent(f.validation_metrics?.historical_cagr)} /{" "}
                    {percent(f.validation_metrics?.realized_annual_volatility)}{" "}
                    / {percent(f.validation_metrics?.historical_max_drawdown)}
                    {f.validation_metrics?.tax_insolvent && (
                      <small>
                        Непогашенный налог: $
                        {number(
                          f.validation_metrics.trading_costs
                            ?.unpaid_capital_gains_tax,
                          4,
                        )}
                      </small>
                    )}
                  </td>
                  {(userEfficiency || r.paired_comparison) && (
                    <td>
                      {paired?.user ? (
                        `${percent(paired.user.annualized_cagr)} / ${percent(paired.user.annualized_volatility)} / ${percent(paired.user.maximum_drawdown)}`
                      ) : paired?.status && paired.status !== "optimal" ? (
                        <ResultStatus
                          status={paired.status}
                          diagnostics={paired.diagnostics}
                        />
                      ) : (
                        "—"
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
export function BootstrapView({
  result: r,
  resampled,
  instruments,
  sensitivityBusy,
  onCalculateSensitivity,
}: {
  result: BootstrapResult;
  resampled?: ResampledResult;
  instruments: Instrument[];
  sensitivityBusy?: boolean;
  onCalculateSensitivity?: () => void;
}) {
  const [objective, setObjective] = useState("gmv");
  const [comparePassive, setComparePassive] = useState(false);
  const o = r.objectives[objective] ?? Object.values(r.objectives)[0];
  const controlSamples = r.portfolio_control_samples;
  const control = r.reproducibility.api_request?.portfolio_controls;
  const downside =
    control?.mode === "downside_vol" && control.satellite_share !== 0;
  const combined =
    control?.mode === "trend_tv" && control.satellite_share !== 0;
  const canComparePassive =
    o === r.objectives.max_return_at_user_risk && !!controlSamples?.length;
  const showPassive = canComparePassive && comparePassive;
  const weights =
    r.efficiency_robustness?.user_weights ??
    r.reproducibility.api_request?.user_weights;
  const comparison = useMemo(
    () =>
      showPassive && controlSamples
        ? comparePassiveBootstrap(
            controlSamples,
            r.period.observations,
            weights,
          )
        : r.paired_comparison,
    [
      showPassive,
      controlSamples,
      r.period.observations,
      weights,
      r.paired_comparison,
    ],
  );
  const isTarget = o.target_return != null;
  const joined =
    r.methodology === "bidirectional_block_cv_stationary_bootstrap_v1";
  const assets = r.assets,
    stats = o.stability?.assets;
  const data = useMemo(() => {
    if (!stats) return [];
    const labels = assets.map((a) => ticker(a, instruments));
    return [
      {
        type: "bar",
        name: "Original",
        x: labels,
        y: assets.map((a) => stats[a].original),
        marker: { color: "#256478" },
      },
      {
        type: "bar",
        name: "Bootstrap mean",
        x: labels,
        y: assets.map((a) => stats[a].mean),
        marker: { color: "#b98943" },
      },
      ...assets.map((a) => ({
        type: "scatter",
        mode: "lines+markers",
        name: "P5–P95",
        showlegend: a === assets[0],
        x: [ticker(a, instruments), ticker(a, instruments)],
        y: [stats[a].p5, stats[a].p95],
        line: { color: "#142b38", width: 3 },
        marker: { symbol: "line-ew", size: 12 },
      })),
    ] as Data[];
  }, [assets, stats, instruments]);
  const distributions = useMemo(
    () =>
      assets.map(
        (a, i) =>
          ({
            type: "histogram",
            name: ticker(a, instruments),
            x: o.iterations.flatMap((b) =>
              joined
                ? b.status === "optimal"
                  ? (b.folds ?? []).flatMap((fold) =>
                      fold.weights ? [fold.weights[a]] : [],
                    )
                  : []
                : b.weights
                  ? [b.weights[a]]
                  : [],
            ),
            opacity: 0.6,
            marker: {
              color: ["#256478", "#b98943", "#7b7099", "#579b7d"][i % 4],
            },
            nbinsx: 30,
          }) as Data,
      ),
    [assets, o, instruments, joined],
  );
  return (
    <>
      {joined ? (
        <p className="hint">
          {r.cv_folds} Fold на генерацию. Все показатели рассчитаны по полной
          объединённой Validation.
        </p>
      ) : (
        <p className="warning">
          Предыдущая методология Stationary Bootstrap. Этот результат использует
          ресэмплирование полной истории.
        </p>
      )}
      <div className="segmented">
        {Object.keys(r.objectives).map((key) => (
          <button
            key={key}
            className={o === r.objectives[key] ? "active" : ""}
            onClick={() => setObjective(key)}
          >
            {key === "gmv"
              ? "GMV"
              : key === "target_return"
                ? "Target expected return"
                : key === "max_return_at_user_risk"
                  ? "Мой портфель"
                  : "Max Sharpe"}
          </button>
        ))}
      </div>
      {canComparePassive && (
        <div
          className="segmented"
          role="group"
          aria-label="С чем сравнивать мой портфель"
        >
          <button
            type="button"
            className={!showPassive ? "active" : undefined}
            aria-pressed={!showPassive}
            onClick={() => setComparePassive(false)}
          >
            Validation
          </button>
          <button
            type="button"
            className={showPassive ? "active" : undefined}
            aria-pressed={showPassive}
            onClick={() => setComparePassive(true)}
          >
            Пассивный портфель
          </button>
        </div>
      )}
      <PairedComparisonView
        key={String(showPassive)}
        value={comparison}
        instruments={instruments}
        bootstrap
      />
      <PairedDifferenceHistogram value={comparison} />
      <BootstrapPortfolioMetrics result={r} />
      {joined && showPassive && (
        <BootstrapPortfolioMetrics result={r} passive />
      )}
      {joined && <BootstrapPortfolioMetrics result={r} objective={o} />}
      {combined ? (
        <>
          <CombinedControlsResults
            key={r.sample_fingerprint}
            sensitivity={r.combined_sensitivity}
          />
          {!r.combined_sensitivity && onCalculateSensitivity && (
            <button
              type="button"
              disabled={sensitivityBusy}
              onClick={onCalculateSensitivity}
            >
              Рассчитать чувствительность Trend Following + TV
            </button>
          )}
        </>
      ) : downside ? (
        r.downside_sensitivity ? (
          <DownsideSensitivity
            key={r.sample_fingerprint}
            sensitivity={r.downside_sensitivity}
          />
        ) : (
          onCalculateSensitivity && (
            <button
              type="button"
              disabled={sensitivityBusy}
              onClick={onCalculateSensitivity}
            >
              Рассчитать чувствительность Target Volatility
            </button>
          )
        )
      ) : (
        <BootstrapTrendSensitivity
          key={r.sample_fingerprint}
          value={r.trend_sensitivity}
          instruments={instruments}
          busy={sensitivityBusy}
          onCalculate={onCalculateSensitivity}
        />
      )}
      {isTarget ? (
        <>
          <p title="Доля исторических бутстрап-выборок, в которых заданная ожидаемая доходность достижима при выбранных ограничениях. Не является вероятностью будущей доходности.">
            <strong>
              Достижимость целевой доходности в Bootstrap:{" "}
              {percent(o.target_feasibility_rate, 0)}
            </strong>
          </p>
          <p className={o.status === "complete" ? "hint" : "warning"}>
            Статус вычислений: {o.computational_status} · достижима{" "}
            {o.target_feasible_iterations} / {o.requested_iterations}
            {" · "}недостижима {o.target_infeasible_iterations} · численных
            ошибок {o.numerical_failure_iterations}
            {o.feasibility_unknown_iterations
              ? ` · достижимость не определена ${o.feasibility_unknown_iterations}`
              : ""}
          </p>
          {o.original_target_feasible === false && (
            <p className="hint">
              Цель недостижима на исходной выборке. Исходного целевого портфеля
              нет.
            </p>
          )}
          {o.stability && (
            <p className="hint">
              Средние веса и P5–P95 рассчитаны только по успешным выборкам с
              достижимой целью.
            </p>
          )}
          {o.numerical_failure_iterations ? (
            <p className="hint">
              Усреднение не выполнено из-за технических ошибок.
            </p>
          ) : null}
          {o.resampled_target_evaluation && (
            <p>
              Усреднённый портфель на исходной выборке:{" "}
              {percent(o.resampled_target_evaluation.expected_return)}
              {" · "}
              {o.resampled_target_evaluation.meets_target
                ? "цель выполнена"
                : "цель не выполнена"}
              {" · "}недобор{" "}
              {percent(o.resampled_target_evaluation.target_shortfall)}
              {" · "}превышение{" "}
              {percent(o.resampled_target_evaluation.target_surplus)}.
              Усреднение не гарантирует выполнения цели.
            </p>
          )}
        </>
      ) : (
        <p className={o.status === "complete" ? "hint" : "warning"}>
          Статус {o.status} · {o.successful_iterations} /{" "}
          {o.requested_iterations} успешных · ошибок {o.failed_iterations}
        </p>
      )}
      {o.failed_iterations > 0 && (
        <details open>
          <summary>Ошибки итераций</summary>
          <pre>
            {JSON.stringify(
              { reasons: o.failure_reasons, failures: o.failures },
              null,
              2,
            )}
          </pre>
        </details>
      )}
      <p className="hint">
        {joined
          ? "Веса ниже описывают обучения отдельных Fold для успешных генераций. "
          : null}
        Геометрические блоки, совместная выборка месячных векторов, circular
        wrap. P5–P95 описывает чувствительность весов, а не будущую доходность.
        {r.conditional_bootstrap &&
          " Conditional bootstrap: shrinkage-параметры фиксированы; неопределённость их выбора не включена."}
      </p>
      {(!isTarget || stats) && (
        <Plot
          title={
            joined ? "Веса Train по Fold и P5–P95" : "Bootstrap веса и P5–P95"
          }
          data={data}
          layout={{
            barmode: "group",
            yaxis: { tickformat: ".0%", title: { text: "Вес" } },
          }}
        />
      )}
      {stats && (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Актив</th>
                {[
                  "Original",
                  "Mean",
                  "Median",
                  "SD",
                  "P5",
                  "P95",
                  "Min",
                  "Max",
                  "Lower hit",
                  "Upper hit",
                ].map((k) => (
                  <th key={k}>{k}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {assets.map((a) => (
                <tr key={a}>
                  <td>{ticker(a, instruments)}</td>
                  {(
                    [
                      "original",
                      "mean",
                      "median",
                      "standard_deviation",
                      "p5",
                      "p95",
                      "minimum",
                      "maximum",
                      "lower_bound_frequency",
                      "upper_bound_frequency",
                    ] as const
                  ).map((k) => (
                    <td key={k}>{percent(stats[a][k])}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {o.stability?.allocation_distance && (
        <div className="metrics">
          <span>
            Allocation distance · mean
            <b>{percent(o.stability.allocation_distance.mean)}</b>
          </span>
          <span>
            Median<b>{percent(o.stability.allocation_distance.median)}</b>
          </span>
          <span>
            P5–P95
            <b>
              {percent(o.stability.allocation_distance.p5)} —{" "}
              {percent(o.stability.allocation_distance.p95)}
            </b>
          </span>
        </div>
      )}
      {(!isTarget || stats) && (
        <Plot
          title={
            joined
              ? "Распределение весов Train по Fold"
              : "Распределение bootstrap весов"
          }
          data={distributions}
          layout={{
            barmode: "overlay",
            xaxis: { tickformat: ".0%", title: { text: "Вес" } },
            yaxis: { title: { text: "Количество итераций" } },
          }}
        />
      )}
      {!joined && (
        <PortfolioTable
          rows={[
            { label: "Original", portfolio: o.original },
            ...(o.resampled
              ? [{ label: "Resampled Portfolio", portfolio: o.resampled }]
              : []),
          ]}
          instruments={instruments}
        />
      )}
      {resampled && (
        <>
          <h3>Resampled Frontier</h3>
          <p className={resampled.status === "complete" ? "hint" : "warning"}>
            {resampled.successful_iterations} / {resampled.requested_iterations}{" "}
            успешных · {resampled.failed_iterations} ошибок · {resampled.status}
            . Самостоятельный расчёт на выборках полной истории с общими
            risk-aversion параметрами.
          </p>
          <ResampledView result={resampled} instruments={instruments} />
        </>
      )}
    </>
  );
}
export function ResampledView({
  result: r,
  instruments,
}: {
  result: ResampledResult;
  instruments: Instrument[];
}) {
  const controlled = r.user_portfolio_mode === "controlled";
  const originalLabel = controlled
    ? "Портфель под управлением — исходная выборка"
    : "Ваш портфель — исходная выборка";
  const averageLabel = controlled
    ? "Портфель под управлением — среднее Bootstrap"
    : "Ваш портфель — среднее Bootstrap";
  const data = useMemo(
    () => [
      trace(r.frontier, "Resampled Frontier", "#b98943", instruments, true),
      ...assetTrace(r.asset_portfolios, instruments),
      ...(r.user_portfolio?.metrics && r.user_portfolio.weights
        ? [trace([r.user_portfolio], originalLabel, "#1d7880", instruments)]
        : []),
      ...(r.user_sample_average
        ? [
            {
              type: "scatter",
              mode: "markers",
              name: averageLabel,
              x: [r.user_sample_average.volatility],
              y: [r.user_sample_average.expected_return],
              marker: { color: "#893e88", size: 14, symbol: "star" },
              hovertemplate: `<b>${averageLabel}</b><br>Средняя годовая ${controlled ? "историческая арифметическая доходность после комиссий" : "доходность"}: %{y:.2%}<br>Средняя годовая ${controlled ? "историческая " : ""}волатильность: %{x:.2%}<br>Успешных выборок: ${r.user_sample_average.successful_samples}<extra></extra>`,
            } as Data,
          ]
        : []),
    ],
    [r, instruments, originalLabel, averageLabel, controlled],
  );
  const [selected, setSelected] = useState<{
    label: string;
    portfolio: Portfolio;
  } | null>(null);
  return (
    <>
      <Plot
        title="Resampled Frontier"
        data={data}
        layout={AXES}
        onSelect={(e) => {
          if (e.points[0]?.customdata)
            setSelected({
              label:
                e.points[0].data.name === "Активы"
                  ? ticker(
                      String(
                        (e.points[0].customdata as unknown as Portfolio)
                          .diagnostics.asset_id,
                      ),
                      instruments,
                    )
                  : e.points[0].data.name === originalLabel
                    ? originalLabel
                    : "Resampled point",
              portfolio: e.points[0].customdata as unknown as Portfolio,
            });
        }}
      />
      <PointDetail selected={selected} instruments={instruments} />
      <p className="hint">
        Усреднены веса при одинаковой risk aversion. Это не точная классическая
        efficient frontier.
        {controlled &&
          " Обе точки вашего портфеля показывают управляемые траектории после комиссий: на исходной истории и в среднем по Bootstrap. Каждая выборка использует собственную траекторию управления. Кривая построена по модельным оценкам; точки управляемого портфеля показывают исторические показатели."}
        {r.user_sample_average &&
          " Кривая и исходная точка оценены на полной выборке; средняя точка — среднее доходности и волатильности вашего портфеля в успешных Bootstrap-выборках."}
      </p>
      {controlled && r.user_sample_diagnostics?.reused_samples != null && (
        <p className="hint">
          Сохранённых траекторий Bootstrap использовано:{" "}
          {r.user_sample_diagnostics.reused_samples}. Рассчитано заново:{" "}
          {r.user_sample_diagnostics.computed_samples}.
        </p>
      )}
      {!!r.user_sample_diagnostics?.failed_control_samples && (
        <p className="warning">
          Ошибок расчёта управления:{" "}
          {r.user_sample_diagnostics.failed_control_samples}. Средняя точка
          использует {r.user_sample_diagnostics.successful_samples} успешных
          выборок.
        </p>
      )}
      {r.failed_iterations > 0 && (
        <pre>{JSON.stringify(r.failure_reasons, null, 2)}</pre>
      )}
    </>
  );
}

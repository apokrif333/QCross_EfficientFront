import { Fragment, useId, useState } from "react";
import type { Data } from "plotly.js";
import { number, percent, ticker, visibleWeights } from "../lib/display";
import type {
  ApiRequest,
  ConsensusSharpe,
  ConsensusPortfolio,
  CVResult,
  Instrument,
  PairedComparison,
  RegretAggregation,
} from "../types";
import PairedComparisonView from "./PairedComparisonView";
import Plot from "./Plot";
import ValidationWealthChart, {
  ValidationChartButton,
} from "./ValidationWealthChart";

type Objective = ApiRequest["objective"];
type ComparisonMethod = "train" | "consensus";
const aggregations = ["mean", "rmse", "minimax"] as const;
const aggregationLabels = { mean: "Mean", rmse: "RMSE", minimax: "Minimax" };
type ConsensusAggregations = Record<RegretAggregation, ConsensusPortfolio>;
const objectives: Record<Objective, string> = {
  gmv: "GMV",
  max_sharpe: "Max Sharpe",
  target_return: "Target Return",
  max_return_at_user_risk: "Мой портфель",
};
const statusLabels: Record<string, string> = {
  optimal: "Оптимум найден",
  local_optimum: "Найден локальный оптимум",
  feasible_candidate: "Допустимое решение без подтверждённой сходимости",
  infeasible: "Общего допустимого решения нет",
  unavailable: "Расчёт недоступен",
  estimation_failed: "Оценка ковариации недоступна",
  constraint_violation: "Ограничения нарушены",
  undefined_sharpe: "Sharpe не определён",
  unbounded_sharpe: "Sharpe не имеет конечного максимума",
  sharpe_optimization_error: "Численная ошибка оптимизации Sharpe",
  regret_optimization_error: "Численная ошибка оптимизации Regret",
  optimal_inaccurate: "Точность решения не подтверждена",
  infeasible_inaccurate: "Допустимость задачи не подтверждена",
  solver_error: "Ошибка решателя",
  shortfall_optimization_error: "Точность Minimum Shortfall не подтверждена",
  target_unreachable_on_all_folds:
    "Цель недостижима ни на одном Validation-фолде",
};

const shortfallPoints = (value: number) => `${number(value * 100, 2)} п.п.`;

function consensusStatus(outcome: ConsensusPortfolio) {
  const { status, diagnostics, folds } = outcome;
  if (status === "optimal" && diagnostics.constraint_mode === "strict") {
    return "Оптимум найден. Исходные ограничения соблюдены на всех фолдах";
  }
  if (
    status === "optimal" &&
    diagnostics.constraint_mode === "minimum_shortfall" &&
    typeof diagnostics.target_folds === "number"
  ) {
    return `Оптимум найден с минимальным отклонением от цели. Цель достигнута на ${diagnostics.target_folds} из ${folds.length} фолдов`;
  }
  return statusLabels[status] ?? status;
}

const regretMetrics = [
  ["mean", "Mean Regret"],
  ["rmse", "RMSE Regret"],
  ["median", "Median Regret"],
  ["standard_deviation", "Standard Deviation Regret"],
  ["p5", "P5 Regret"],
  ["p95", "P95 Regret"],
  ["maximum", "Max Regret"],
] as const;
const consensusNetMetrics = [
  ["historical_sharpe_ratio", "Historical Sharpe", number, true],
  ["annualized_cagr", "CAGR", percent, true],
  ["annualized_volatility", "Volatility", percent, false],
  ["maximum_drawdown", "Maximum Drawdown", percent, false],
  ["calmar_ratio", "Calmar", number, true],
  ["sortino_ratio", "Sortino", number, true],
] as const;

function RegretComparison({
  methods,
  formatRegret,
}: {
  methods: ConsensusAggregations;
  formatRegret: (value: number | null | undefined) => string;
}) {
  const rows = [
    ...regretMetrics.map(([key, label]) => ({
      label,
      values: aggregations.map((method) => methods[method].regret?.[key]),
      format: formatRegret,
      higher: false,
    })),
    {
      label: "Mean Model Sharpe",
      values: aggregations.map(
        (method) => methods[method].mean_metrics?.modeled_sharpe,
      ),
      format: number,
      higher: true,
    },
    ...consensusNetMetrics.map(([key, label, format, higher]) => ({
      label: `Mean ${label}`,
      values: aggregations.map((method) => methods[method].mean_metrics?.[key]),
      format,
      higher,
    })),
  ];
  const chart: Data[] = aggregations.map((method) => ({
    type: "scatter",
    mode: "lines+markers",
    name: aggregationLabels[method],
    x: methods[method].folds.map((fold) => fold.fold),
    y: methods[method].folds.map((fold) =>
      methods[method].weights ? fold.regret : null,
    ),
    text: methods[method].folds.map(
      (fold) => `${fold.validation.start} — ${fold.validation.end}`,
    ),
    hovertemplate:
      "Fold %{x}<br>%{text}<br>Regret %{y:.6g}<extra>%{fullData.name}</extra>",
  }));
  return (
    <>
      <h4>Сравнение методов Regret Aggregation</h4>
      <p className="hint">
        Средние рассчитаны по всем Validation-фолдам. Исторические показатели
        получены из симуляции Net. Лучшие значения выделены зелёным.
      </p>
      <div className="table-scroll">
        <table aria-label="Сравнение методов Regret Aggregation">
          <thead>
            <tr>
              <th scope="col">Метрика</th>
              {aggregations.map((method) => (
                <th scope="col" key={method}>
                  {aggregationLabels[method]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Статус</th>
              {aggregations.map((method) => {
                const outcome = methods[method];
                const { diagnostics } = outcome;
                return (
                  <td key={method}>
                    {consensusStatus(outcome)}
                    {typeof diagnostics.reason === "string" && (
                      <small>{diagnostics.reason}</small>
                    )}
                  </td>
                );
              })}
            </tr>
            {rows.map(({ label, values, format, higher }) => {
              const eligible = (index: number) => {
                const method = methods[aggregations[index]];
                return (
                  method.weights &&
                  method.status !== "regret_optimization_error"
                );
              };
              const scores = values.filter(
                (value, index): value is number =>
                  value != null && !!eligible(index),
              );
              const best = higher ? Math.max(...scores) : Math.min(...scores);
              return (
                <tr key={label}>
                  <th scope="row">{label}</th>
                  {values.map((value, index) => (
                    <td key={aggregations[index]}>
                      {value != null &&
                      eligible(index) &&
                      Math.abs(value - best) <=
                        1e-10 * Math.max(1, Math.abs(best)) ? (
                        <strong
                          className="consensus-best"
                          title="Лучший результат"
                        >
                          {format(value)}
                        </strong>
                      ) : (
                        format(value)
                      )}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {aggregations.some((method) => methods[method].weights) && (
        <Plot
          title="Regret по Validation-фолдам"
          data={chart}
          height={330}
          layout={{
            xaxis: { title: { text: "Fold" }, dtick: 1 },
            yaxis: { title: { text: "Regret" } },
          }}
        />
      )}
    </>
  );
}

function SharpeDetails({ values }: { values?: ConsensusSharpe | null }) {
  if (!values) return null;
  const volatility = (value: number | null) =>
    value != null && value !== 0 && Math.abs(value) < 1e-6
      ? `${(100 * value).toExponential(2)}%`
      : percent(value, 4);
  return (
    <>
      <small>Модельная вол. {volatility(values.modeled_volatility)}</small>
      <small>
        Историческая вол. {volatility(values.historical_volatility)}
      </small>
      <small>Historical Sharpe {number(values.historical_sharpe, 4)}</small>
    </>
  );
}

function FoldConstraints({
  fold,
  commonAllocation,
  showCommonDiagnostic,
}: {
  fold: ConsensusPortfolio["folds"][number];
  commonAllocation: boolean;
  showCommonDiagnostic: boolean;
}) {
  const achievedReturn = commonAllocation
    ? fold.consensus_modeled_return
    : (fold.individual_modeled_return ?? fold.maximum_individual_return);
  const volatility = commonAllocation
    ? fold.consensus_modeled_volatility
    : fold.individual_modeled_volatility;
  let status = "—";
  if (fold.original_constraint_satisfied != null) {
    status = fold.original_constraint_satisfied
      ? "Цель достигнута"
      : "Цель не достигнута";
  } else if (fold.constraint_satisfied != null) {
    status = fold.constraint_satisfied ? "Соблюдены" : "Нарушены";
  } else if (!commonAllocation && fold.individual_value != null) {
    status =
      fold.minimum_return != null
        ? "Цель достижима с отдельными весами"
        : "Индивидуальный оптимум найден";
  } else if (
    fold.individual_status === "infeasible" ||
    fold.individual_status === "risk_infeasible"
  ) {
    status =
      fold.minimum_return != null
        ? "Цель недостижима на фолде"
        : "Нет допустимого портфеля на фолде";
  }
  return (
    <td>
      {status}
      {fold.minimum_return != null && (
        <small>
          {achievedReturn != null && (
            <>
              {fold.maximum_individual_return != null && !commonAllocation
                ? "Максимум на фолде"
                : commonAllocation
                  ? "Доходность"
                  : "Доходность индивидуального оптимума"}{" "}
              {percent(achievedReturn)} /{" "}
            </>
          )}
          {fold.original_constraint_satisfied == null ? "минимум" : "цель"}{" "}
          {percent(fold.minimum_return)}
        </small>
      )}
      {showCommonDiagnostic && fold.diagnostic_common_return != null && (
        <small>
          На диагностических общих весах{" "}
          {percent(fold.diagnostic_common_return)}
          {fold.minimum_return != null &&
            fold.diagnostic_common_return < fold.minimum_return - 1e-7 &&
            " · ниже цели"}
        </small>
      )}
      {fold.volatility_limit != null && (
        <small>
          {volatility != null && <>Волатильность {percent(volatility)} / </>}
          лимит {percent(fold.volatility_limit)}
        </small>
      )}
      {fold.shortfall != null && (
        <small>Shortfall {shortfallPoints(fold.shortfall)}</small>
      )}
      {(fold.adjusted_minimum_return != null ||
        fold.adjusted_volatility_limit != null) && (
        <>
          <small>
            Скорректированное ограничение{" "}
            {fold.adjusted_minimum_return != null
              ? `≥ ${percent(fold.adjusted_minimum_return)}`
              : `≤ ${percent(fold.adjusted_volatility_limit)}`}
          </small>
          {fold.constraint_satisfied != null && (
            <small>
              {fold.constraint_satisfied
                ? "Скорректированное ограничение соблюдено"
                : "Скорректированное ограничение нарушено"}
            </small>
          )}
        </>
      )}
      {fold.sharpe_warning && <small>{fold.sharpe_warning}</small>}
    </td>
  );
}

function FoldNetMetrics({
  metrics,
  error,
}: {
  metrics?: Record<string, number | null> | null;
  error?: string | null;
}) {
  return (
    <td>
      {metrics
        ? consensusNetMetrics.map(([key, label, formatValue]) => (
            <small key={key}>
              {label} {formatValue(metrics[key])}
            </small>
          ))
        : (error ?? "—")}
    </td>
  );
}

function ConsensusPortfolioView({
  result,
  instruments,
  objective,
  aggregation,
  onAggregation,
}: {
  result: CVResult;
  instruments: Instrument[];
  objective: Objective;
  aggregation: RegretAggregation;
  onAggregation: (value: RegretAggregation) => void;
}) {
  const methods = result.consensus_aggregations?.[objective];
  const outcome =
    methods?.[aggregation] ?? result.cross_fold_consensus?.[objective];
  if (!outcome) return null;
  const variance = objective === "gmv" || objective === "target_return";
  const annualReturn = objective === "max_return_at_user_risk";
  const format = (value: number | null | undefined, regret = false) =>
    annualReturn
      ? value != null && regret
        ? `${number(value * 100, 3)} п. п.`
        : percent(value)
      : number(value, variance ? 8 : 4);
  const headings = [
    "Мой портфель",
    "Оптимум на всей истории",
    "Averaged Train Portfolio",
    ...(methods
      ? aggregations.map((method) => `Consensus ${aggregationLabels[method]}`)
      : ["Cross-Fold Consensus"]),
  ];
  const weights = [
    outcome.weights_comparison.user,
    outcome.weights_comparison.full_history,
    outcome.weights_comparison.averaged_train,
    ...(methods
      ? aggregations.map((method) => methods[method].weights)
      : [outcome.weights]),
  ];
  const activeColumn = methods ? 3 + aggregations.indexOf(aggregation) : 3;
  const { regret, diagnostics } = outcome;
  const maximumCommonReturn =
    typeof diagnostics.maximum_common_return === "number"
      ? diagnostics.maximum_common_return
      : null;
  const individuallyFeasible =
    outcome.status === "infeasible" &&
    objective === "target_return" &&
    outcome.folds.length > 0 &&
    outcome.folds.every((fold) => fold.individual_value != null);
  const missingDiagnostics =
    individuallyFeasible &&
    outcome.folds.every((fold) => fold.individual_modeled_return == null);
  const showIndividualNet = !outcome.weights;
  const unreachable = outcome.status === "target_unreachable_on_all_folds";
  return (
    <section className="subsection" aria-label="Cross-Fold Consensus Portfolio">
      <h3>Cross-Fold Consensus Portfolio</h3>
      <p className="hint">
        Ретроспективная оптимизация на Validation. Каждый метод подбирает единые
        целевые веса для всех фолдов.
      </p>
      <p className="hint">Цель расчёта — {objectives[objective]}</p>
      {methods && (
        <div className="rolling-controls">
          <label>
            Regret Aggregation
            <select
              value={aggregation}
              onChange={(event) =>
                onAggregation(event.target.value as RegretAggregation)
              }
            >
              {aggregations.map((method) => (
                <option key={method} value={method}>
                  {aggregationLabels[method]}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      <p role="status">
        {consensusStatus(outcome)}
        {outcome.weights &&
          diagnostics.constraint_mode == null &&
          " · Ограничения соблюдены на каждом фолде"}
        {diagnostics.constraint_mode === "minimum_shortfall" &&
          typeof diagnostics.mean_shortfall === "number" &&
          typeof diagnostics.max_shortfall === "number" &&
          ` · Среднее отклонение ${shortfallPoints(diagnostics.mean_shortfall)}, максимальное ${shortfallPoints(diagnostics.max_shortfall)}`}
        {typeof diagnostics.reason === "string" && ` · ${diagnostics.reason}`}
      </p>
      {individuallyFeasible && (
        <p className="hint">
          Для каждого фолда подобраны свои веса, которые достигают цели. Единого
          набора весов, удовлетворяющего всем фолдам, нет.
        </p>
      )}
      {missingDiagnostics && (
        <p className="hint">
          В этом результате сохранены только значения индивидуальных оптимумов.
          Запустите Cross-Validation заново, чтобы увидеть диагностику общих
          весов, модельные доходности и результаты Net по фолдам.
        </p>
      )}
      {maximumCommonReturn != null && (
        <p className="hint">
          Лучший достижимый минимум модельной доходности при единых весах —{" "}
          {percent(maximumCommonReturn)}. В столбце «Ограничения» показаны
          доходности этих диагностических весов по фолдам.
        </p>
      )}
      {objective === "max_sharpe" && (
        <p className="hint">
          Модельный Sharpe показан крупным шрифтом. Волатильность и Historical
          Sharpe рассчитаны по избыточным доходностям на указанных целевых
          весах. Consensus ищет локальное решение с нескольких стартов.
        </p>
      )}
      {outcome.folds.some(
        (fold) => fold.risk_budget_source === "controlled_validation_net",
      ) && (
        <p className="hint">
          Для управляемого портфеля лимит риска каждого фолда равен
          реализованной волатильности Net этого портфеля. Волатильность
          Consensus оценивается по ковариационной матрице фолда.
        </p>
      )}
      <div className="table-scroll">
        <table aria-label="Сравнение весов Consensus">
          <thead>
            <tr>
              <th scope="col">Актив</th>
              {headings.map((label, index) => (
                <th
                  scope="col"
                  key={label}
                  aria-current={
                    methods && index === activeColumn ? "true" : undefined
                  }
                >
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {result.assets.map((asset) => (
              <tr key={asset}>
                <th scope="row">{ticker(asset, instruments)}</th>
                {weights.map((allocation, index) => (
                  <td
                    key={headings[index]}
                    className={
                      methods && index === activeColumn
                        ? "consensus-selected"
                        : undefined
                    }
                  >
                    {percent(allocation?.[asset])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {methods && (
        <RegretComparison
          methods={methods}
          formatRegret={(value) => format(value, true)}
        />
      )}
      <h4>Модельная ошибка по фолдам</h4>
      <p className="hint">
        Единица измерения —{" "}
        {variance
          ? "годовая дисперсия (доля²)"
          : annualReturn
            ? "годовая арифметическая доходность"
            : "модельный Sharpe"}
        .
      </p>
      {regret && (
        <div className="metrics">
          {(
            [
              ["mean", "Средняя ошибка"],
              ["rmse", "RMSE"],
              ["median", "Median"],
              ["standard_deviation", "SD"],
              ["p5", "P5"],
              ["p95", "P95"],
              ["minimum", "Min"],
              ["maximum", "Max"],
            ] as const
          ).map(([key, label]) => (
            <span key={key}>
              {label}
              <b>{format(regret[key], true)}</b>
            </span>
          ))}
        </div>
      )}
      <div className="table-scroll">
        <table aria-label="Ошибка Consensus по Validation-фолдам">
          <thead>
            <tr>
              <th scope="col">Fold</th>
              <th scope="col">Validation</th>
              <th scope="col">Индивидуальный оптимум</th>
              <th scope="col">Consensus</th>
              <th scope="col">Regret</th>
              <th scope="col">Ограничения</th>
              {methods && (
                <th scope="col">
                  Результаты Net
                  {showIndividualNet && !unreachable && (
                    <small>Индивидуальный оптимум</small>
                  )}
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {outcome.folds.map((fold) => (
              <tr key={fold.fold}>
                <th scope="row">{fold.fold}</th>
                <td>
                  {fold.validation.start} — {fold.validation.end}
                </td>
                <td>
                  {format(fold.individual_value)}
                  <SharpeDetails values={fold.individual_sharpe} />
                  {fold.individual_value == null && !unreachable && (
                    <small>
                      {fold.reason ??
                        statusLabels[fold.individual_status] ??
                        fold.individual_status}
                    </small>
                  )}
                </td>
                <td>
                  {format(fold.consensus_value)}
                  {objective !== "max_sharpe" && fold.consensus_sharpe && (
                    <small>
                      Модельный Sharpe{" "}
                      {number(fold.consensus_sharpe.modeled_sharpe, 4)}
                    </small>
                  )}
                  <SharpeDetails values={fold.consensus_sharpe} />
                </td>
                <td>
                  {format(fold.regret, true)}
                  {fold.optimization_error && (
                    <small>{fold.optimization_error}</small>
                  )}
                </td>
                {unreachable ? (
                  <td>—</td>
                ) : (
                  <FoldConstraints
                    fold={fold}
                    commonAllocation={!!outcome.weights}
                    showCommonDiagnostic={maximumCommonReturn != null}
                  />
                )}
                {methods && (
                  <FoldNetMetrics
                    metrics={
                      showIndividualNet
                        ? fold.individual_realized_metrics
                        : fold.realized_metrics
                    }
                    error={
                      showIndividualNet
                        ? fold.individual_realized_error
                        : fold.realized_error
                    }
                  />
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const realizedMetrics = [
  ["annualized_cagr", "CAGR"],
  ["historical_sharpe_ratio", "Historical Sharpe"],
  ["annualized_volatility", "Волатильность"],
  ["maximum_drawdown", "Просадка"],
] as const;

function ValidationFolds({
  value,
  method,
  folds,
  instruments,
}: {
  value: PairedComparison;
  method: ComparisonMethod;
  folds: CVResult["folds"];
  instruments: Instrument[];
}) {
  const [selected, setSelected] = useState<number | null>(null);
  const chartId = useId();
  const showTraining = method === "train";
  const userLabel =
    value.user_portfolio_mode === "controlled"
      ? "Ваш портфель под управлением"
      : "Ваш портфель";
  return (
    <div className="table-scroll">
      <table aria-label="Сравнение по Validation-фолдам">
        <thead>
          <tr>
            <th scope="col">Fold</th>
            {showTraining && <th scope="col">Обучение</th>}
            <th scope="col">Validation</th>
            {showTraining && <th scope="col">Веса</th>}
            {realizedMetrics.map(([key, label]) => (
              <th scope="col" key={key}>
                {label}
              </th>
            ))}
            <th scope="col">Статус</th>
            <th scope="col">График</th>
          </tr>
        </thead>
        <tbody>
          {value.results.map((fold, index) => {
            const foldNumber = fold.fold ?? index + 1;
            const training =
              fold.training ??
              folds.find((item) => item.fold === foldNumber)?.training;
            const weights = showTraining
              ? visibleWeights(fold.weights ?? undefined)
              : [];
            const paths = fold.wealth_log_f32;
            const available = !!(paths?.user || paths?.optimized);
            const expanded = selected === foldNumber && available;
            return (
              <Fragment key={foldNumber}>
                <tr>
                  <th scope="row">{foldNumber}</th>
                  {showTraining && (
                    <td>
                      {training ? `${training.start} — ${training.end}` : "—"}
                    </td>
                  )}
                  <td>
                    {fold.validation
                      ? `${fold.validation.start} — ${fold.validation.end}`
                      : "—"}
                  </td>
                  {showTraining && (
                    <td>
                      {weights.length
                        ? weights.map(([asset, weight]) => (
                            <small key={asset}>
                              {ticker(asset, instruments)} {percent(weight)}
                            </small>
                          ))
                        : "—"}
                    </td>
                  )}
                  {realizedMetrics.map(([key]) => {
                    const format =
                      key === "historical_sharpe_ratio" ? number : percent;
                    return (
                      <td key={key}>
                        {format(fold.optimized?.[key])}
                        <small>Ваш {format(fold.user?.[key])}</small>
                      </td>
                    );
                  })}
                  <td>
                    {fold.optimized
                      ? "Рассчитано"
                      : (statusLabels[fold.status] ?? fold.status)}
                    {!fold.optimized &&
                      typeof fold.diagnostics?.reason === "string" && (
                        <small>{fold.diagnostics.reason}</small>
                      )}
                  </td>
                  <td>
                    <ValidationChartButton
                      label={`График капитала Validation · Fold ${foldNumber}`}
                      available={available}
                      expanded={expanded}
                      chartId={chartId}
                      onToggle={() => setSelected(expanded ? null : foldNumber)}
                    />
                  </td>
                </tr>
                {expanded && paths && (
                  <tr>
                    <td
                      colSpan={realizedMetrics.length + (showTraining ? 6 : 4)}
                      id={chartId}
                    >
                      <ValidationWealthChart
                        title={`Капитал на Validation · Fold ${foldNumber}`}
                        paths={paths}
                        userLabel={userLabel}
                        optimizedLabel={
                          showTraining
                            ? "Train → Validation"
                            : "Cross-Fold Consensus"
                        }
                        period={fold.validation}
                      />
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function CVValidationComparison({
  result,
  instruments,
  objective,
  aggregation,
}: {
  result: CVResult;
  instruments: Instrument[];
  objective: Objective;
  aggregation: RegretAggregation;
}) {
  const [method, setMethod] = useState<ComparisonMethod>("train");
  const competitors = result.validation_competitors?.[objective];
  if (!competitors)
    return (
      <PairedComparisonView
        value={result.paired_comparison}
        instruments={instruments}
      />
    );
  const comparison =
    method === "consensus" && aggregation !== "mean" ? aggregation : method;
  const value = competitors[comparison];
  return (
    <PairedComparisonView
      value={value}
      instruments={instruments}
      cvMethod={method}
      cvUserRisk={objective === "max_return_at_user_risk"}
      controls={
        <div className="rolling-controls">
          <label>
            Конкурент на Validation
            <select
              value={method}
              onChange={(event) =>
                setMethod(event.target.value as ComparisonMethod)
              }
            >
              <option value="train">Train → Validation</option>
              <option value="consensus">Cross-Fold Consensus</option>
            </select>
          </label>
        </div>
      }
    >
      {value && (
        <p className="hint">
          По каждому фолду указаны реализованные метрики Net конкурента и вашего
          портфеля. Столбец «График» раскрывает кривые капитала за период
          Validation.
        </p>
      )}
      {value?.results.some((row) => row.user || row.optimized) &&
        !value.results.some(
          (row) => row.wealth_log_f32?.user || row.wealth_log_f32?.optimized,
        ) && (
          <p className="hint">
            Кривые капитала появятся после нового расчёта Cross-Validation.
          </p>
        )}
      {value && (
        <ValidationFolds
          key={`${objective}-${comparison}`}
          value={value}
          method={method}
          folds={result.folds}
          instruments={instruments}
        />
      )}
    </PairedComparisonView>
  );
}

export function CVConsensusResults({
  result,
  instruments,
}: {
  result: CVResult;
  instruments: Instrument[];
}) {
  const [selected, setSelected] = useState<RegretAggregation>("mean");
  const objective = result.objective ?? "gmv";
  const aggregation = result.consensus_aggregations?.[objective]
    ? selected
    : "mean";
  const props = { result, instruments, objective, aggregation };
  return (
    <>
      <ConsensusPortfolioView {...props} onAggregation={setSelected} />
      <CVValidationComparison {...props} />
    </>
  );
}

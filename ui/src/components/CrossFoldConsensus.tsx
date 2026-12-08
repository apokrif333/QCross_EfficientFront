import { useState } from "react";
import { number, percent, ticker, visibleWeights } from "../lib/display";
import type {
  ApiRequest,
  CVResult,
  Instrument,
  PairedComparison,
} from "../types";
import PairedComparisonView from "./PairedComparisonView";

type Objective = ApiRequest["objective"];
type ComparisonMethod = "train" | "consensus";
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
};

function ConsensusPortfolioView({
  result,
  instruments,
  objective,
}: {
  result: CVResult;
  instruments: Instrument[];
  objective: Objective;
}) {
  const outcome = result.cross_fold_consensus?.[objective];
  if (!outcome) return null;
  const variance = objective === "gmv" || objective === "target_return";
  const annualReturn = objective === "max_return_at_user_risk";
  const format = (value: number | null, regret = false) =>
    annualReturn
      ? value != null && regret
        ? `${number(value * 100, 3)} п. п.`
        : percent(value)
      : number(value, variance ? 8 : 4);
  const headings = [
    "Мой портфель",
    "Оптимум на всей истории",
    "Averaged Train Portfolio",
    "Cross-Fold Consensus",
  ];
  const weights = [
    outcome.weights_comparison.user,
    outcome.weights_comparison.full_history,
    outcome.weights_comparison.averaged_train,
    outcome.weights,
  ];
  const { regret, diagnostics } = outcome;
  return (
    <section className="subsection" aria-label="Cross-Fold Consensus Portfolio">
      <h3>Cross-Fold Consensus Portfolio</h3>
      <p className="hint">
        Ретроспективная оптимизация на Validation. Все фолды имеют одинаковый
        вес в средней ошибке. Веса фиксированы для всех фолдов.
      </p>
      <p className="hint">Цель расчёта — {objectives[objective]}</p>
      <p role="status">
        {statusLabels[outcome.status] ?? outcome.status}
        {outcome.weights && " · Ограничения соблюдены на каждом фолде"}
        {typeof diagnostics.reason === "string" && ` · ${diagnostics.reason}`}
      </p>
      {objective === "max_sharpe" && (
        <p className="hint">
          Max Sharpe использует несколько стартовых точек. Глобальный оптимум не
          гарантируется.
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
              {headings.map((label) => (
                <th scope="col" key={label}>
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
                  <td key={headings[index]}>{percent(allocation?.[asset])}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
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
              ["median", "Median"],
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
                  {fold.individual_value == null && (
                    <small>
                      {fold.reason ??
                        statusLabels[fold.individual_status] ??
                        fold.individual_status}
                    </small>
                  )}
                </td>
                <td>{format(fold.consensus_value)}</td>
                <td>{format(fold.regret, true)}</td>
                <td>
                  {fold.constraint_satisfied == null
                    ? "—"
                    : fold.constraint_satisfied
                      ? "Соблюдены"
                      : "Нарушены"}
                  {fold.minimum_return != null && (
                    <small>
                      Доходность {percent(fold.consensus_modeled_return)} /
                      минимум {percent(fold.minimum_return)}
                    </small>
                  )}
                  {fold.volatility_limit != null && (
                    <small>
                      Волатильность {percent(fold.consensus_modeled_volatility)}{" "}
                      / лимит {percent(fold.volatility_limit)}
                    </small>
                  )}
                </td>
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
  const showTraining = method === "train";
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
            return (
              <tr key={foldNumber}>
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
              </tr>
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
}: {
  result: CVResult;
  instruments: Instrument[];
  objective: Objective;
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
  const value = competitors[method];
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
          портфеля.
        </p>
      )}
      {value && (
        <ValidationFolds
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
  const props = { result, instruments, objective: result.objective ?? "gmv" };
  return (
    <>
      <ConsensusPortfolioView {...props} />
      <CVValidationComparison {...props} />
    </>
  );
}

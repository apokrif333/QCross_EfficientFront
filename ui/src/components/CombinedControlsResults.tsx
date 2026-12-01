import { useState } from "react";
import type {
  CombinedComparison,
  CombinedParameter,
  CombinedSensitivity,
  ControlStrategy,
} from "../types";
import { number, percent } from "../lib/display";
import Plot from "./Plot";

const strategyNames: Record<ControlStrategy, string> = {
  passive: "Пассивный",
  trend: "Trend Following",
  downside_vol: "Target Volatility",
  trend_tv: "Trend Following + TV",
};
const labels: Record<string, string> = {
  cagr: "CAGR",
  volatility: "Годовая волатильность",
  drawdown: "Максимальная просадка",
  sharpe: "Sharpe",
  sortino: "Sortino",
  calmar: "Calmar",
  annualized_commissions: "Годовые комиссии",
  annualized_capital_gains_tax: "Годовой налог",
  annualized_total_costs: "Годовые издержки",
  annualized_turnover: "Годовой оборот",
};
const ratio = (k: string) => ["sharpe", "sortino", "calmar"].includes(k);
const format = (key: string, value: number | null | undefined) =>
  ratio(key) ? number(value, 3) : percent(value);
const statisticLabels = {
  mean: "Mean",
  median: "Median",
  p5: "P5",
  p95: "P95",
} as const;
const statistics = Object.keys(
  statisticLabels,
) as (keyof typeof statisticLabels)[];
const frequency = (wins: number, count: number) =>
  count > 0 ? `${wins}/${count} (${percent(wins / count, 1)})` : "—";

const parameters: Record<CombinedParameter, string> = {
  trend_lookback: "Период SMA/Momentum, месяцев",
  tv_lookback: "Период TV, месяцев",
  tv_target: "Целевая downside volatility",
};

export default function CombinedControlsResults({
  comparison,
  sensitivity,
  side: selectedSide,
}: {
  comparison?: CombinedComparison | null;
  sensitivity?: CombinedSensitivity | null;
  side?: "net" | "gross";
}) {
  const [metric, setMetric] = useState("cagr");
  const [selectedParameter, setParameter] =
    useState<CombinedParameter>("trend_lookback");
  const [localSide, setLocalSide] = useState<"net" | "gross">("net");
  if (!comparison && !sensitivity) return null;
  const side = selectedSide ?? localSide;
  const isHistorical = comparison?.requested === 1;
  const columns = isHistorical ? (["median"] as const) : statistics;
  const available = new Set(sensitivity?.points.map((p) => p.parameter));
  const parameter = available.has(selectedParameter)
    ? selectedParameter
    : (available.values().next().value ?? "tv_lookback");
  const points =
    sensitivity?.points.filter((p) => p.parameter === parameter) ?? [];
  const metricKey =
    side === "gross" &&
    metric.startsWith("annualized_") &&
    metric !== "annualized_turnover"
      ? "cagr"
      : metric;
  const rivals = comparison
    ? (Object.entries(comparison.comparisons) as [
        Exclude<ControlStrategy, "trend_tv">,
        CombinedComparison["comparisons"]["passive"],
      ][])
    : [];

  return (
    <section
      className="subsection"
      aria-label={
        comparison
          ? "Сравнение Trend Following и Target Volatility"
          : "Чувствительность Trend Following + TV"
      }
    >
      {comparison && <h3>Trend Following + TV</h3>}
      <div className="rolling-controls">
        {!selectedSide && (
          <label>
            База доходности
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
          Показатель Trend + TV
          <select value={metricKey} onChange={(e) => setMetric(e.target.value)}>
            {Object.entries(labels)
              .filter(
                ([key]) =>
                  side === "net" ||
                  !key.startsWith("annualized_") ||
                  key === "annualized_turnover",
              )
              .map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
          </select>
        </label>
      </div>
      {comparison && (
        <>
          <h4>Сравнение четырёх стратегий</h4>
          {comparison.validation_sample_fingerprint ? (
            <p className="hint">
              Полные пары по Validation Fold — {comparison.valid} из{" "}
              {comparison.requested}. Частоты описывают эти сценарии и не
              оценивают будущее превосходство.
            </p>
          ) : (
            !isHistorical && (
              <p className="hint">
                Полные пары Validation по фолдам CV — {comparison.valid} из{" "}
                {comparison.requested}.
              </p>
            )
          )}
          <div className="table-scroll">
            <table aria-label="Результаты четырёх стратегий">
              <thead>
                <tr>
                  <th>Стратегия</th>
                  {columns.map((stat) => (
                    <th key={stat}>
                      {isHistorical ? "Значение" : statisticLabels[stat]}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {(Object.keys(strategyNames) as ControlStrategy[]).map(
                  (key) => (
                    <tr key={key}>
                      <th scope="row">{strategyNames[key]}</th>
                      {columns.map((stat) => (
                        <td key={stat}>
                          {format(
                            metricKey,
                            comparison.strategies[key][side][metricKey]?.[stat],
                          )}
                        </td>
                      ))}
                    </tr>
                  ),
                )}
              </tbody>
            </table>
          </div>
          <h4>Парные разницы после комиссий и налогов</h4>
          <p className="hint">
            Trend Following + TV минус стратегия сравнения. Разницы процентных
            метрик приведены в процентных пунктах.
          </p>
          <div className="table-scroll">
            <table aria-label="Парные разницы комбинированной стратегии">
              <thead>
                <tr>
                  <th>Стратегия сравнения</th>
                  {columns.map((stat) => (
                    <th key={stat}>
                      {isHistorical ? "Разница" : statisticLabels[stat]}
                    </th>
                  ))}
                  <th>Лучше</th>
                </tr>
              </thead>
              <tbody>
                {rivals.map(([key, rival]) => {
                  const d = rival.differences[metricKey];
                  return (
                    <tr key={key}>
                      <th scope="row">{strategyNames[key]}</th>
                      {columns.map((stat) => (
                        <td key={stat}>
                          {ratio(metricKey)
                            ? number(d?.[stat], 3)
                            : d?.[stat] == null
                              ? "—"
                              : `${number(d[stat]! * 100, 2)} п. п.`}
                        </td>
                      ))}
                      <td>{frequency(d?.wins ?? 0, d?.count ?? 0)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="table-scroll">
            <table aria-label="Парное сравнение доходности и риска">
              <thead>
                <tr>
                  <th>Стратегия сравнения</th>
                  <th>CAGR ≥ при меньшей волатильности</th>
                  <th>CAGR ≥ при меньшей просадке</th>
                  <th>Волатильность и просадка ниже</th>
                  <th>Потеря CAGR при снижении риска, медиана (P5–P95)</th>
                </tr>
              </thead>
              <tbody>
                {rivals.map(([key, rival]) => {
                  const loss = rival.cagr_loss_when_risk_falls;
                  return (
                    <tr key={key}>
                      <th scope="row">{strategyNames[key]}</th>
                      <td>
                        {frequency(
                          rival.cagr_preserved_lower_volatility,
                          rival.joint_count,
                        )}
                      </td>
                      <td>
                        {frequency(
                          rival.cagr_preserved_lower_drawdown,
                          rival.joint_count,
                        )}
                      </td>
                      <td>
                        {frequency(
                          rival.lower_volatility_and_drawdown,
                          rival.joint_count,
                        )}
                      </td>
                      <td>
                        {loss.count
                          ? `${percent(loss.median)} (${percent(loss.p5)}–${percent(loss.p95)}), n=${loss.count}`
                          : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
      {sensitivity && points.length > 0 && (
        <>
          <h4>Чувствительность Trend Following + TV</h4>
          <label>
            Изменяемый параметр Trend + TV
            <select
              value={parameter}
              onChange={(e) =>
                setParameter(e.target.value as CombinedParameter)
              }
            >
              {(Object.entries(parameters) as [CombinedParameter, string][])
                .filter(([key]) => available.has(key))
                .map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
            </select>
          </label>
          <p className="hint">
            {sensitivity.scope === "bootstrap_validation"
              ? `Медианы по ${sensitivity.iterations} сценариям Validation. `
              : ""}
            Остальные параметры фиксированы на значениях исходного расчёта.
          </p>
          <Plot
            title="Чувствительность Trend Following + TV"
            data={[
              {
                type: "scatter",
                mode: "lines+markers",
                name: labels[metricKey],
                x: points.map((p) => p.value),
                y: points.map((p) => p[side][metricKey]),
              },
            ]}
            layout={{
              xaxis: {
                title: { text: parameters[parameter] },
                tickformat: parameter === "tv_target" ? ".2%" : "d",
              },
              yaxis: {
                title: { text: labels[metricKey] },
                tickformat: ratio(metricKey) ? ".3g" : ".1%",
              },
            }}
          />
        </>
      )}
    </section>
  );
}

import { useState } from "react";
import Plot from "./Plot";
import DownsideSensitivity from "./DownsideSensitivity";
import CombinedControlsResults from "./CombinedControlsResults";
import HistoricalTrendTable from "./HistoricalTrendTable";
import ControlTemporalSensitivity from "./ControlTemporalSensitivity";
import { hasCompleteAssetTrendMetrics } from "../lib/validation";
import PortfolioPathCharts from "./PortfolioPathCharts";
import { number, percent, ticker, escapeHtml } from "../lib/display";
import {
  costLabels,
  annualCostKeys,
  annualCostHint,
  eventLabels,
} from "../lib/tradingCosts";
import type {
  AssetTrendSensitivityResult,
  BenchmarkHistory,
  ControlTemporalSensitivity as TemporalSensitivity,
  Instrument,
  TrendSensitivityPoint,
} from "../types";

function sensitivityRegression(
  points: TrendSensitivityPoint[],
  side: "gross" | "net",
) {
  const pairs = points.flatMap((point) => {
    const x = point[side].maximum_drawdown;
    const y = point[side].annualized_cagr;
    return typeof x === "number" &&
      Number.isFinite(x) &&
      typeof y === "number" &&
      Number.isFinite(y)
      ? [{ x, y }]
      : [];
  });
  if (pairs.length < 2) return null;
  const x = [
    Math.min(...pairs.map((p) => p.x)),
    Math.max(...pairs.map((p) => p.x)),
  ];
  const yMin = Math.min(...pairs.map((p) => p.y));
  const yMax = Math.max(...pairs.map((p) => p.y));
  if (x[0] === x[1]) return null;
  const meanX = pairs.reduce((sum, p) => sum + p.x, 0) / pairs.length;
  const meanY = pairs.reduce((sum, p) => sum + p.y, 0) / pairs.length;
  const xx = pairs.reduce((sum, p) => sum + (p.x - meanX) ** 2, 0);
  const yy = pairs.reduce((sum, p) => sum + (p.y - meanY) ** 2, 0);
  if (xx === 0) return null;
  const xy = pairs.reduce((sum, p) => sum + (p.x - meanX) * (p.y - meanY), 0);
  const correlation =
    yMin === yMax || yy === 0
      ? null
      : Math.max(-1, Math.min(1, xy / Math.sqrt(xx * yy)));
  const y = x.map((value) => meanY + (xy / xx) * (value - meanX));
  return { correlation, x, y };
}

const labels: Record<string, string> = {
  annualized_cagr: "CAGR",
  annualized_arithmetic_return: "Годовая арифметическая доходность",
  annualized_volatility: "Историческая годовая волатильность",
  annualized_downside_volatility: "Нисходящая годовая волатильность",
  historical_sharpe_ratio: "Historical Sharpe",
  sortino_ratio: "Sortino",
  maximum_drawdown: "Максимальная просадка",
  terminal_wealth: "Капитал из $1",
  average_annual_commission: "Среднегодовые комиссии, % капитала",
  ...costLabels,
  trade_count: "Количество сделок",
  rebalancing_events: "Ребалансировки",
  annualized_turnover: "Оборот в год",
};
const metric = (key: string, v: number | null) =>
  [
    "historical_sharpe_ratio",
    "sortino_ratio",
    "trade_count",
    "rebalancing_events",
  ].includes(key)
    ? number(v, key.includes("count") || key === "rebalancing_events" ? 0 : 3)
    : key === "terminal_wealth"
      ? `$${number(v, 4)}`
      : key.startsWith("total_")
        ? v == null
          ? "—"
          : `$${number(v, 4)}`
        : percent(v, key in costLabels ? 4 : 3);

export default function ControlResults({
  result,
  instruments,
  gross: selectedGross,
  onGrossChange,
  userWeights,
  sensitivityBusy,
  onCalculateSensitivity,
  benchmark,
}: {
  result: any;
  instruments: Instrument[];
  gross?: boolean;
  onGrossChange?: (value: boolean) => void;
  userWeights?: Record<string, number> | null;
  sensitivityBusy?: boolean;
  onCalculateSensitivity?: () => void;
  benchmark?: BenchmarkHistory;
}) {
  const [localGross, setLocalGross] = useState(false);
  const [sensitivityAsset, setSensitivityAsset] = useState<string | null>(null);
  const gross = selectedGross ?? localGross;
  const setGross = onGrossChange ?? setLocalGross;
  const c = result.portfolio_controls;
  if (!c) return null;
  const taxed = !!result.simulation_settings?.capital_gains_tax_rate;
  const side = gross ? "gross" : "net";
  const tv = c.config.downside_vol;
  const combined = c.config.mode === "trend_tv";
  const usingTv = combined || c.config.mode === "downside_vol";
  const temporal: TemporalSensitivity | undefined = c.temporal_sensitivity;
  const satelliteShare: number = c.config.satellite_share ?? 1;
  const destination =
    combined || c.config.mode === "trend"
      ? c.config.trend?.destination
      : tv?.destination;
  const hedgeShares = c.controlled.signal_history.map(
    (signal: { hedge_allocation: number }) => signal.hedge_allocation,
  ) as number[];
  const annualized = c.baseline.annualized_commissions != null;
  const costKeys = Object.keys(costLabels).filter(
    (key) =>
      key !== "unpaid_capital_gains_tax" &&
      c.baseline[key] != null &&
      (taxed || !key.includes("capital_gains_tax")),
  );
  const name = (a: string) =>
    a === "BIL_REFERENCE" ? "BIL" : ticker(a, instruments);
  const portfolioSensitivity: TrendSensitivityPoint[] =
    c.sensitivity?.scope === "common_lookback" ? c.sensitivity.points : [];
  const byAsset: Record<string, AssetTrendSensitivityResult> =
    result.asset_trend_sensitivity ?? {};
  const trendAssets = (c.assets as string[]).filter((asset) => {
    const indicator = c.config.trend?.asset_rules?.[asset]?.indicator;
    return (
      (userWeights?.[asset] ?? 0) > 0 &&
      (indicator === "sma" || indicator === "momentum")
    );
  });
  const pages = [null, ...trendAssets.filter((asset) => byAsset[asset])];
  const page = Math.max(0, pages.indexOf(sensitivityAsset));
  const activeAsset = pages[page];
  const assetSeries = activeAsset === null ? undefined : byAsset[activeAsset];
  const sensitivity = assetSeries?.points ?? portfolioSensitivity;
  const regression = sensitivityRegression(sensitivity, side);
  const annualCommission = (path: any): number | null => {
    if (
      !Array.isArray(path.events) ||
      !Array.isArray(path.positions) ||
      !c.months?.length
    )
      return null;
    const years = new Map<string, number>(
      c.months.map((month: string) => [month.slice(0, 4), 0]),
    );
    for (const event of path.events) {
      const month = c.months[Math.max(0, event.month_index)];
      if (!month) continue;
      const positions = path.positions[event.month_index + 1];
      const before =
        event.month_index < 0
          ? 1
          : Array.isArray(positions)
            ? positions.reduce((sum: number, value: number) => sum + value, 0) +
              event.commissions +
              (event.capital_gains_tax ?? 0)
            : 0;
      if (before > 0)
        years.set(
          month.slice(0, 4),
          (years.get(month.slice(0, 4)) ?? 0) + event.commissions / before,
        );
    }
    return years.size
      ? [...years.values()].reduce((a, b) => a + b, 0) / years.size
      : null;
  };
  return (
    <section className="subsection">
      <h3>Управление портфелем: исходный / управляемый</h3>
      {c.signal_basis === "nominal" && (
        <p className="hint">
          Сигналы рассчитываются по доходностям до инфляции при любой базе
          отчётности.
        </p>
      )}
      <button onClick={() => setGross(!gross)}>
        {gross ? "До комиссий" : "После комиссий"}
        {taxed ? " и налогов" : ""}
      </button>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Метрика</th>
              <th>Исходный</th>
              <th>Управляемый</th>
            </tr>
          </thead>
          <tbody>
            {Object.keys(c.baseline[side]).map((k) => (
              <tr key={k}>
                <td>{labels[k] ?? k}</td>
                <td>{metric(k, c.baseline[side][k])}</td>
                <td>{metric(k, c.controlled[side][k])}</td>
              </tr>
            ))}
            {[
              ...(!gross
                ? [
                    ...(!annualized ? ["average_annual_commission"] : []),
                    ...costKeys,
                  ]
                : []),
              "trade_count",
              "rebalancing_events",
              "annualized_turnover",
            ].map((k) => (
              <tr key={k}>
                <td>{labels[k] ?? k}</td>
                <td>
                  {k === "average_annual_commission"
                    ? percent(annualCommission(c.baseline), 4)
                    : metric(k, c.baseline[k])}
                </td>
                <td>
                  {k === "average_annual_commission"
                    ? percent(annualCommission(c.controlled), 4)
                    : metric(k, c.controlled[k])}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!gross && annualized && <p className="hint">{annualCostHint}</p>}
      {!gross && (c.baseline.tax_insolvent || c.controlled.tax_insolvent) && (
        <p className="warning">
          Непогашенный налог на $1 начального капитала · исходный{" "}
          {number(c.baseline.unpaid_capital_gains_tax, 4)}, управляемый{" "}
          {number(c.controlled.unpaid_capital_gains_tax, 4)}.
        </p>
      )}
      {!gross && !annualized && (
        <p className="hint">
          Среднегодовые комиссии: сумма долей капитала перед каждой сделкой за
          календарный год, затем среднее по годам выбранного периода, включая
          неполные годы и первоначальную покупку.
        </p>
      )}
      <PortfolioPathCharts
        titleSuffix="исходный и управляемый"
        months={c.months}
        benchmark={benchmark}
        gross={gross}
        paths={["baseline", "controlled"].map((k) => ({
          name: k === "baseline" ? "Исходный" : "Управляемый",
          wealth: c[k][`${side}_wealth`],
        }))}
      />
      <Plot
        title="Управляемый портфель: фактические веса"
        data={c.assets
          .map((a: string, i: number) => ({ a, i }))
          .filter(({ i }: { i: number }) =>
            c.controlled.weight_history.some(
              (w: number[]) => Math.abs(w[i]) > 1e-12,
            ),
          )
          .map(({ a, i }: { a: string; i: number }) => ({
            type: "scatter",
            mode: "lines",
            stackgroup: "weights",
            name: name(a),
            x: c.months,
            y: c.controlled.weight_history.map((w: number[]) => w[i]),
            customdata: c.controlled.weight_history.map((w: number[]) => w[i]),
            hovertemplate: `${escapeHtml(name(a))}<br>%{x}: %{customdata:.2%}<extra></extra>`,
          }))}
        layout={{ yaxis: { tickformat: ".0%" } }}
      />
      {usingTv && tv?.tv_mode === "per_asset" && (
        <>
          <p className="hint">
            Per-Asset TV ·{" "}
            {(combined ? c.config.trend.destination : tv.destination) ===
            "remaining"
              ? "Remaining Assets"
              : "Hedge Portfolio"}{" "}
            · {tv.lookback_months} мес. Экспозиция рассчитывается от
            стратегического веса каждого актива для следующего месяца.
          </p>
          <Plot
            title="Нисходящая волатильность по активам"
            data={[
              ...Object.keys(
                c.controlled.signal_history[0]?.asset_signals ?? {},
              ).map((asset) => ({
                type: "scatter" as const,
                mode: "lines" as const,
                name: name(asset),
                x: c.months,
                y: c.controlled.signal_history.map(
                  (s: any) => s.asset_signals?.[asset]?.downside_volatility,
                ),
                customdata: c.controlled.signal_history.map(
                  (s: any) => s.asset_signals?.[asset]?.alpha,
                ),
                hovertemplate:
                  "%{y:.2%}<br>Коэффициент экспозиции: %{customdata:.2%}<extra>%{fullData.name}</extra>",
              })),
              {
                type: "scatter",
                mode: "lines",
                name: "Цель",
                x: c.months,
                y: c.months.map(() => tv.target_annual),
                line: { dash: "dot" },
              },
            ]}
            layout={{ yaxis: { tickformat: ".0%" } }}
          />
        </>
      )}
      {usingTv && tv?.tv_mode !== "per_asset" && (
        <>
          <p className="hint">
            Нисходящая волатильность годовая: рассчитана по последним{" "}
            {tv.lookback_months} месяцам{" "}
            {combined
              ? "активной рискованной части"
              : "исходного портфеля с фиксированными весами"}
            . Alpha — коэффициент экспозиции по сигналу TV на следующий месяц.
          </p>
          <Plot
            title="Downside volatility и экспозиция"
            data={[
              combined ? "tv_alpha" : "alpha",
              "downside_volatility",
              "target_downside_volatility",
            ].map((k) => ({
              type: "scatter",
              mode: "lines",
              name: k,
              x: c.months,
              y: c.controlled.signal_history.map((s: any) =>
                k === "alpha" ? (s.satellite_alpha ?? s.alpha) : s[k],
              ),
            }))}
          />
        </>
      )}
      <Plot
        title="Целевые доли Core и Satellite"
        data={[
          { name: "Core", y: hedgeShares.map(() => 1 - satelliteShare) },
          {
            name: "Satellite в основных активах",
            y: hedgeShares.map((hedge) => satelliteShare - hedge),
          },
          { name: "Satellite в хедже", y: hedgeShares },
        ].map(({ name, y }) => ({
          type: "scatter",
          mode: "lines",
          stackgroup: "sleeves",
          name,
          x: c.months,
          y,
          customdata: y,
          hovertemplate: "%{fullData.name}: %{customdata:.1%}<extra></extra>",
        }))}
        layout={{ yaxis: { tickformat: ".0%" } }}
      />
      {destination === "remaining" && (
        <p className="hint">
          Remaining Assets меняет веса внутри Satellite. Если есть активы,
          которым можно передать капитал, доля хеджа остаётся нулевой.
        </p>
      )}
      {c.downside_sensitivity && (
        <DownsideSensitivity sensitivity={c.downside_sensitivity} side={side} />
      )}
      {combined && (
        <CombinedControlsResults
          comparison={c.combined_comparison}
          sensitivity={c.combined_sensitivity}
          side={side}
        />
      )}
      {combined && c.combined_sensitivity_error && (
        <p className="warning">
          Чувствительность Trend Following + TV: {c.combined_sensitivity_error}
        </p>
      )}
      {usingTv && temporal && (
        <ControlTemporalSensitivity sensitivity={temporal} side={side} />
      )}
      {(c.config.mode === "trend" || combined) && (
        <Plot
          title="SMA/Momentum: активные сигналы"
          data={Object.keys(
            combined
              ? (c.controlled.signal_history[0]?.signals ?? {})
              : c.config.trend.asset_rules,
          ).map((a) => ({
            type: "scatter",
            mode: "lines",
            name: name(a),
            x: c.months,
            y: c.controlled.signal_history.map((s: any) =>
              s.signals?.[a]?.active ? 1 : 0,
            ),
            line: { shape: "hv" },
          }))}
          layout={{
            yaxis: { tickvals: [0, 1], ticktext: ["Неактивен", "Активен"] },
          }}
        />
      )}
      {portfolioSensitivity.length > 0 && (
        <>
          <h4>Чувствительность к периоду SMA/Momentum</h4>
          {onCalculateSensitivity &&
            trendAssets.some(
              (asset) => !hasCompleteAssetTrendMetrics(byAsset[asset]),
            ) && (
              <button
                type="button"
                disabled={sensitivityBusy}
                onClick={onCalculateSensitivity}
              >
                Рассчитать для активов
              </button>
            )}
          {pages.length > 1 && (
            <div
              className="sensitivity-actions"
              aria-label="Выбор графика чувствительности"
            >
              <button
                type="button"
                aria-label="Предыдущий график"
                onClick={() =>
                  setSensitivityAsset(
                    pages[(page - 1 + pages.length) % pages.length],
                  )
                }
              >
                ←
              </button>
              <strong aria-live="polite">
                {activeAsset === null ? "Весь портфель" : name(activeAsset)}
              </strong>
              <button
                type="button"
                aria-label="Следующий график"
                onClick={() =>
                  setSensitivityAsset(pages[(page + 1) % pages.length])
                }
              >
                →
              </button>
            </div>
          )}
          <p className="hint">
            {assetSeries
              ? `${name(assetSeries.asset_id)}: 100% начального веса, ${assetSeries.indicator === "sma" ? "SMA" : "Momentum"}. При выходе по сигналу капитал переходит в заданный хедж.`
              : "Для каждой точки один период применяется ко всем активам с включённым SMA или Momentum."}{" "}
            Число над точкой — период в месяцах.
          </p>
          <p>
            Корреляция Пирсона (r): {number(regression?.correlation)}
            {regression?.correlation != null
              ? ` · R²: ${number(regression.correlation ** 2)}`
              : " · недостаточно различающихся данных"}
          </p>
          <Plot
            title="Чувствительность к периоду SMA/Momentum"
            data={[
              {
                type: "scatter",
                mode: "text+markers",
                x: sensitivity.map((p) => p[side].maximum_drawdown),
                y: sensitivity.map((p) => p[side].annualized_cagr),
                text: sensitivity.map((p) => String(p.lookback_months)),
                textposition: "top center",
                cliponaxis: false,
                marker: { color: "#0072b2", size: 8 },
                customdata: sensitivity.map((p) =>
                  gross || p.trading_costs?.annualized_total_costs == null
                    ? ""
                    : annualCostKeys
                        .map(
                          (key) =>
                            `<br>${costLabels[key]}: ${percent(p.trading_costs?.[key], 4)}`,
                        )
                        .join(""),
                ),
                hovertemplate:
                  "Период: %{text} мес.<br>Максимальная просадка: %{x:.2%}<br>CAGR: %{y:.2%}%{customdata}<extra></extra>",
              },
              ...(regression
                ? [
                    {
                      type: "scatter" as const,
                      mode: "lines" as const,
                      name: "Линейная регрессия",
                      x: regression.x,
                      y: regression.y,
                      line: {
                        color: "#c0873a",
                        width: 2,
                        dash: "dash" as const,
                      },
                      hovertemplate:
                        "Линейная регрессия<br>Максимальная просадка: %{x:.2%}<br>CAGR: %{y:.2%}<extra></extra>",
                    },
                  ]
                : []),
            ]}
            layout={{
              xaxis: {
                title: { text: "Максимальная просадка портфеля" },
                tickformat: ".1%",
              },
              yaxis: { title: { text: "CAGR портфеля" }, tickformat: ".1%" },
            }}
          />
          <HistoricalTrendTable points={sensitivity} side={side} />
          {!usingTv && temporal && (
            <ControlTemporalSensitivity sensitivity={temporal} side={side} />
          )}
        </>
      )}
      {c.sensitivity && c.sensitivity.scope !== "common_lookback" && (
        <p className="hint">
          Чтобы увидеть чувствительность к общему периоду SMA/Momentum,
          повторите расчёт.
        </p>
      )}
      <details>
        <summary>Сигналы и сделки Net</summary>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Месяц</th>
                <th scope="col">Событие</th>
                <th scope="col">Комиссия, % капитала</th>
                <th scope="col">Сделки, $</th>
              </tr>
            </thead>
            <tbody>
              {c.controlled.events.map((e: any, i: number) => (
                <tr key={i}>
                  <td>
                    {e.month_index < 0
                      ? "Начальная покупка"
                      : c.months[e.month_index]}
                  </td>
                  <td>
                    {eventLabels[e.kind] ?? eventLabels[e.reason] ?? e.kind}
                    {e.capital_gains_tax > 0 && (
                      <small>
                        Уплачено налога: ${number(e.capital_gains_tax, 5)}
                      </small>
                    )}
                    {e.unpaid_capital_gains_tax > 0 && (
                      <small>
                        Непогашенный налог: $
                        {number(e.unpaid_capital_gains_tax, 5)}
                      </small>
                    )}
                    <br />
                    {e.control_state?.entries?.length > 0 &&
                      `Вход: ${e.control_state.entries.map(name).join(", ")}`}
                    {e.control_state?.exits?.length > 0 &&
                      ` Выход: ${e.control_state.exits.map(name).join(", ")}`}
                  </td>
                  <td>
                    {percent(
                      e.turnover *
                        (result.simulation_settings?.transaction_fee_rate ?? 0),
                      4,
                    )}
                  </td>
                  <td>
                    {c.assets.map(
                      (a: string, index: number) =>
                        Math.abs(e.trades[index]) > 1e-12 && (
                          <small key={a}>
                            {name(a)}:{" "}
                            {e.trades[index] > 0 ? "покупка" : "продажа"} $
                            {number(Math.abs(e.trades[index]), 5)}
                          </small>
                        ),
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
      {result.folds && (
        <details>
          <summary>CV: управляемый портфель на Validation</summary>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Fold / Validation</th>
                  <th>Портфель</th>
                  {[
                    "annualized_cagr",
                    "annualized_volatility",
                    "historical_sharpe_ratio",
                    "maximum_drawdown",
                  ].map((k) => (
                    <th key={k}>{labels[k]}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {result.folds.flatMap((f: any) =>
                  ["baseline", "controlled"].map((k) => (
                    <tr key={`${f.fold}-${k}`}>
                      <td>
                        {f.fold}: {f.validation.start}—{f.validation.end}
                      </td>
                      <td>{k === "baseline" ? "Исходный" : "Управляемый"}</td>
                      {[
                        "annualized_cagr",
                        "annualized_volatility",
                        "historical_sharpe_ratio",
                        "maximum_drawdown",
                      ].map((m) => (
                        <td key={m}>
                          {metric(m, f.portfolio_controls?.[k]?.[side]?.[m])}
                        </td>
                      ))}
                    </tr>
                  )),
                )}
              </tbody>
            </table>
          </div>
        </details>
      )}
      {result.portfolio_control_samples?.length > 0 && (
        <details>
          <summary>
            Bootstrap: {result.portfolio_control_samples.length} сценариев,
            управляемые результаты
          </summary>
          <p className="hint">
            Полная длина истории: {result.period.observations} месяцев.
            Исторические синтетические сценарии, не вероятности будущей
            доходности. Ошибок управления:{" "}
            {
              result.portfolio_control_samples.filter(
                (s: any) => s.status === "failed",
              ).length
            }
            .
          </p>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Портфель / метрика</th>
                  <th>Mean</th>
                  <th>Median</th>
                  <th>P5</th>
                  <th>P95</th>
                  <th>Min</th>
                  <th>Max</th>
                  <th>N</th>
                </tr>
              </thead>
              <tbody>
                {["baseline", "controlled"].flatMap((k) =>
                  Object.keys(c.baseline[side]).map((m) => {
                    const values = result.portfolio_control_samples
                      .map((s: any) => s[k]?.[side]?.[m])
                      .filter(
                        (v: any) => typeof v === "number" && Number.isFinite(v),
                      )
                      .sort((a: number, b: number) => a - b);
                    const q = (p: number) => {
                      const pos = (values.length - 1) * p;
                      const lo = Math.floor(pos);
                      return values.length
                        ? values[lo] +
                            (values[Math.ceil(pos)] - values[lo]) * (pos - lo)
                        : null;
                    };
                    return (
                      <tr key={`${k}-${m}`}>
                        <td>
                          {k === "baseline" ? "Исходный" : "Управляемый"} ·{" "}
                          {labels[m]}
                        </td>
                        {[
                          values.length
                            ? values.reduce(
                                (a: number, b: number) => a + b,
                                0,
                              ) / values.length
                            : null,
                          q(0.5),
                          q(0.05),
                          q(0.95),
                          q(0),
                          q(1),
                        ].map((v, i) => (
                          <td key={i}>{metric(m, v)}</td>
                        ))}
                        <td>{values.length}</td>
                      </tr>
                    );
                  }),
                )}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </section>
  );
}

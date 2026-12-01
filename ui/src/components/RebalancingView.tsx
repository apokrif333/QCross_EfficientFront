import { useMemo, useState } from "react";
import type { Data } from "plotly.js";
import type {
  Instrument,
  RebalancingResult,
  RebalancingStrategy,
} from "../types";
import { number, percent, ticker, escapeHtml } from "../lib/display";
import {
  annualCostHint,
  annualCostKeys,
  costLabels,
  eventLabels,
} from "../lib/tradingCosts";
import Plot from "./Plot";
import { drawdowns } from "./PortfolioPathCharts";

const columns = [
  ["annualized_cagr", "CAGR"],
  ["annualized_arithmetic_return", "Арифм. доходность"],
  ["annualized_volatility", "Волатильность"],
  ["historical_sharpe_ratio", "Sharpe"],
  ["sortino_ratio", "Sortino"],
  ["calmar_ratio", "Calmar"],
  ["maximum_drawdown", "Макс. просадка"],
  ["terminal_wealth", "Капитал из $1"],
  ...annualCostKeys
    .filter((key) => key !== "annualized_total_costs")
    .map((key) => [key, costLabels[key]] as const),
  ["trade_count", "Сделки"],
  ["rebalancing_events", "Ребалансировки"],
  ["annualized_turnover", "Оборот в год"],
  ["maximum_weight_deviation", "Макс. отклонение, п.п."],
] as const;
type SortKey = (typeof columns)[number][0];

function shortStrategy(s: RebalancingStrategy): string {
  if (s.threshold_percent != null) return `${s.threshold_percent}%`;
  const labels: Record<string, string> = {
    calendar_1: "месяц",
    calendar_3: "квартал",
    calendar_12: "год",
    calendar_24: "2 года",
    calendar_36: "3 года",
    calendar_48: "4 года",
    calendar_60: "5 лет",
    calendar_None:
      s.label === "Только сигналы Trend + TV"
        ? "Trend + TV"
        : s.label === "Только сигналы TV"
          ? "TV"
          : "B&H",
  };
  return labels[s.id] ?? s.label;
}

const byName = (a: RebalancingStrategy, b: RebalancingStrategy) =>
  a.label.localeCompare(b.label, "ru", { numeric: true });

export default function RebalancingView({
  result: r,
  instruments,
}: {
  result: RebalancingResult;
  instruments: Instrument[];
}) {
  const [gross, setGross] = useState(false),
    [selected, setSelected] = useState("calendar_12");
  const [sort, setSort] = useState<SortKey>("annualized_cagr"),
    [descending, setDescending] = useState(true);
  const [riskAxis, setRiskAxis] = useState<"volatility" | "drawdown">(
    "volatility",
  );
  const [logScale, setLogScale] = useState(false);
  const side = gross ? "gross" : "net";
  const taxed = !!r.capital_gains_tax_rate;
  const visibleColumns = columns.filter(
    ([key]) =>
      !(key in costLabels) ||
      (!gross &&
        (taxed || !key.includes("capital_gains_tax")) &&
        r.strategies.some((s) => s[key as keyof typeof costLabels] != null)),
  );
  const value = (s: RebalancingStrategy, key: SortKey): number | null =>
    key === "calmar_ratio"
      ? s[side].annualized_cagr != null && s[side].maximum_drawdown > 0
        ? s[side].annualized_cagr / s[side].maximum_drawdown
        : null
      : key in s[side]
        ? s[side][key as keyof typeof s.net]
        : (s[key as keyof RebalancingStrategy] as number);
  const format = (s: RebalancingStrategy, key: SortKey) => {
    const v = value(s, key);
    if (key === "terminal_wealth") return v == null ? "—" : `$${number(v, 4)}`;
    if (key in costLabels) return percent(v, 4);
    if (
      [
        "historical_sharpe_ratio",
        "sortino_ratio",
        "calmar_ratio",
        "trade_count",
        "rebalancing_events",
      ].includes(key)
    )
      return number(
        v,
        key.endsWith("count") || key === "rebalancing_events" ? 0 : 3,
      );
    return key === "maximum_weight_deviation"
      ? `${number(v == null ? null : v * 100, 2)} п.п.`
      : percent(v);
  };
  const rows = [...r.strategies].sort((a, b) => {
    const x = value(a, sort),
      y = value(b, sort);
    return x == null
      ? y == null
        ? 0
        : 1
      : y == null
        ? -1
        : (descending ? -1 : 1) * (x - y);
  });
  const active = r.strategies.find((s) => s.id === selected) ?? r.strategies[0];
  const plotData = useMemo(() => {
    const hover = (s: RebalancingStrategy) =>
      `<b>${escapeHtml(s.label)}</b><br>CAGR: ${percent(s[side].annualized_cagr)}<br>Волатильность: ${percent(s[side].annualized_volatility)}<br>Sharpe: ${number(s[side].historical_sharpe_ratio)}<br>Просадка: ${percent(s[side].maximum_drawdown)}${
        side === "net"
          ? annualCostKeys
              .filter((key) => s[key] != null)
              .map((key) => `<br>${costLabels[key]}: ${percent(s[key], 4)}`)
              .join("")
          : ""
      }<extra></extra>`;
    const calendar = [...r.strategies].sort(byName);
    const points = calendar.map((s) => ({
      x:
        riskAxis === "volatility"
          ? s[side].annualized_volatility
          : s[side].maximum_drawdown,
      y: s[side].annualized_cagr,
    }));
    const axes = {
      yaxis: { title: { text: "CAGR, % годовых" }, tickformat: ".1%" },
      xaxis: {
        title: {
          text:
            riskAxis === "volatility"
              ? "Историческая волатильность"
              : "Макс. просадка",
        },
        tickformat: ".1%",
      },
    };
    return {
      calendar: calendar.map(
        (s, i) =>
          ({
            type: "scatter",
            mode: "text+markers",
            name: s.label,
            legendgroup: s.id,
            x: [points[i].x],
            y: [points[i].y],
            text: [shortStrategy(s)],
            textposition: "top center",
            hovertemplate: hover(s),
            showlegend: true,
            marker: {
              size: 12,
              color: s.annual_baseline ? "#b98943" : "#287f8e",
            },
          }) as Data,
      ),
      axes,
    };
  }, [r, side, riskAxis]);
  const dates = [
    `${r.months[0]}-01`,
    `${r.months[0]}-01`,
    ...r.months.map((m) => {
      const [y, month] = m.split("-").map(Number);
      return new Date(Date.UTC(y, month, 0)).toISOString().slice(0, 10);
    }),
  ];
  const wealthPath = (s: RebalancingStrategy) =>
    gross
      ? [1, ...s.gross_wealth]
      : [
          1,
          s.initial_net_wealth ?? 1 - (s.events[0]?.commissions ?? 0),
          ...s.net_wealth.slice(1),
        ];
  return (
    <>
      <p className="hint">
        Историческое сравнение на выбранной выборке. Первое место по CAGR не
        означает универсально лучшую стратегию. Начальные веса одинаковы; полная
        ребалансировка выполняется после наблюдения доходности месяца. Комиссия:{" "}
        {percent(r.transaction_fee_rate)} от каждой покупки и продажи, включая
        вход.
        {r.return_basis === "real" &&
          " В Real капитал и комиссии выражены в покупательной способности начала периода."}
      </p>
      <div className="segmented">
        <button
          aria-pressed={!gross}
          className={!gross ? "active" : ""}
          onClick={() => setGross(false)}
        >
          {taxed ? "После комиссий и налогов" : "После комиссий"}
        </button>
        <button
          aria-pressed={gross}
          className={gross ? "active" : ""}
          onClick={() => setGross(true)}
        >
          {taxed ? "До комиссий и налогов" : "До комиссий"}
        </button>
      </div>
      <div className="table-scroll rebalancing-table">
        <table aria-label="Сравнение правил ребалансировки">
          <thead>
            <tr>
              <th>Стратегия</th>
              {visibleColumns.map(([key, label]) => (
                <th
                  key={key}
                  aria-sort={
                    sort === key
                      ? descending
                        ? "descending"
                        : "ascending"
                      : "none"
                  }
                >
                  <button
                    className="secondary"
                    onClick={() => {
                      setSort(key);
                      setDescending(sort === key ? !descending : true);
                    }}
                  >
                    {label}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr
                key={s.id}
                className={s.annual_baseline ? "annual-baseline" : ""}
              >
                <td>
                  <button
                    className="secondary"
                    onClick={() => setSelected(s.id)}
                  >
                    {s.label}
                    {s.annual_baseline ? " · базовый" : ""}
                  </button>
                </td>
                {visibleColumns.map(([k]) => (
                  <td key={k}>{format(s, k)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="hint">
        Комиссии и число сделок относятся к фактическому исполнению после
        затрат. Оборот — сумма покупок и продаж / капитал до сделки, в год, без
        первоначального входа.
      </p>
      <h4>Правила ребалансировки: фактические доходность и риск</h4>
      <div className="segmented" aria-label="Показатель оси X">
        <button
          aria-pressed={riskAxis === "volatility"}
          className={riskAxis === "volatility" ? "active" : ""}
          onClick={() => setRiskAxis("volatility")}
        >
          Историческая волатильность
        </button>
        <button
          aria-pressed={riskAxis === "drawdown"}
          className={riskAxis === "drawdown" ? "active" : ""}
          onClick={() => setRiskAxis("drawdown")}
        >
          Макс. просадки
        </button>
      </div>
      <Plot
        title="Правила ребалансировки: фактические доходность и риск"
        data={plotData.calendar}
        layout={plotData.axes}
      />
      {!gross && active.annualized_total_costs != null && (
        <p className="hint">{annualCostHint}</p>
      )}
      {!gross && r.strategies.some((s) => s.tax_insolvent) && (
        <p className="warning">
          Непогашенный налог на $1 начального капитала ·{" "}
          {r.strategies
            .filter((s) => s.tax_insolvent)
            .map((s) => `${s.label} ${number(s.unpaid_capital_gains_tax, 4)}`)
            .join(" · ")}
        </p>
      )}
      <h3>
        Кривые капитала {gross ? "до" : "после"} комиссий
        {taxed ? " и налогов" : ""}
      </h3>
      <div className="segmented" aria-label="Шкала капитала">
        <button
          aria-pressed={!logScale}
          className={!logScale ? "active" : ""}
          onClick={() => setLogScale(false)}
        >
          Линейная
        </button>
        <button
          aria-pressed={logScale}
          className={logScale ? "active" : ""}
          onClick={() => setLogScale(true)}
        >
          Логарифмическая
        </button>
      </div>
      <Plot
        title="Капитал по правилам ребалансировки"
        data={[...r.strategies].sort(byName).map(
          (s) =>
            ({
              type: "scatter",
              mode: "lines",
              name: s.label,
              x: dates,
              y: wealthPath(s),
              visible:
                s.annual_baseline ||
                s.id === selected ||
                s.id === "calendar_1" ||
                s.id === "calendar_None"
                  ? true
                  : "legendonly",
              line: { width: s.annual_baseline ? 3 : 1.5 },
              hovertemplate: `${escapeHtml(s.label)}<br>%{x}<br>Капитал из $1: %{y:.4f}<extra></extra>`,
            }) as Data,
        )}
        layout={{
          yaxis: {
            title: { text: "Капитал из $1" },
            type: logScale ? "log" : "linear",
          },
          xaxis: { title: { text: "Месяц" } },
        }}
      />
      <h3>
        Просадки {gross ? "до" : "после"} комиссий
        {taxed ? " и налогов" : ""}
      </h3>
      <Plot
        title="Просадки по правилам ребалансировки"
        data={[...r.strategies].sort(byName).map(
          (s) =>
            ({
              type: "scatter",
              mode: "lines",
              name: s.label,
              x: dates,
              y: drawdowns(wealthPath(s)),
              visible:
                s.annual_baseline || s.id === "calendar_None"
                  ? true
                  : "legendonly",
              line: { width: s.annual_baseline ? 3 : 1.5 },
              hovertemplate: `${escapeHtml(s.label)}<br>%{x}<br>Просадка: %{y:.2%}<extra></extra>`,
            }) as Data,
        )}
        layout={{
          yaxis: {
            title: { text: "Просадка" },
            type: "linear",
            tickformat: ".0%",
          },
          xaxis: { title: { text: "Месяц" } },
        }}
      />
      <label>
        Стратегия для весов и сделок
        <select value={active.id} onChange={(e) => setSelected(e.target.value)}>
          {[...r.strategies].sort(byName).map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
      </label>
      <h3>Фактические веса Net после исполнения на конец месяца</h3>
      <Plot
        title="Фактические веса портфеля"
        data={r.assets
          .map((a, i) => ({ a, i }))
          .filter(({ i }) =>
            active.weight_history.some((w) => Math.abs(w[i]) > 1e-12),
          )
          .map(
            ({ a, i }) =>
              ({
                type: "scatter",
                mode: "lines",
                name: ticker(a, instruments),
                x: r.months,
                y: active.weight_history.map((w) => w[i]),
                customdata: active.weight_history.map((w) => w[i]),
                stackgroup: "weights",
                hovertemplate: `${escapeHtml(ticker(a, instruments))}<br>%{x}: %{customdata:.2%}<extra></extra>`,
              }) as Data,
          )}
        layout={{
          yaxis: { tickformat: ".0%", range: [0, 1] },
          shapes: [
            ...active.events
              .filter((e) => e.kind !== "initial_purchase")
              .map((e) => ({
                type: "line" as const,
                xref: "x" as const,
                yref: "paper" as const,
                x0: e.date,
                x1: e.date,
                y0: 0,
                y1: 1,
                line: {
                  color: "rgba(50,50,50,0.4)",
                  width: 1,
                  dash: "dot" as const,
                },
              })),
          ],
        }}
      />
      <details>
        <summary>Сделки и события: {active.label} · Net</summary>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Месяц / момент</th>
                <th>Триггеры</th>
                <th>Веса перед ребалансировкой</th>
                <th>Сделки, $</th>
                <th>Оборот</th>
                <th title="Доля капитала непосредственно перед сделкой">
                  Комиссии, % капитала
                </th>
                {taxed && <th>Налог, $</th>}
              </tr>
            </thead>
            <tbody>
              {active.events.map((e, i) => (
                <tr key={i}>
                  <td>
                    {e.date} · {eventLabels[e.kind] ?? "конец месяца"}
                  </td>
                  <td>
                    {e.triggering_assets
                      .map((a) => ticker(a, instruments))
                      .join(", ") || "—"}
                  </td>
                  <td>
                    {e.kind === "initial_purchase"
                      ? "—"
                      : r.assets
                          .map((a, index) => ({
                            a,
                            weight:
                              active.pretrade_weight_history[e.month_index]?.[
                                index
                              ] ?? 0,
                          }))
                          .filter(({ weight }) => weight > 1e-12)
                          .map(({ a, weight }) => (
                            <small key={a}>
                              {ticker(a, instruments)} {percent(weight)}
                            </small>
                          ))}
                  </td>
                  <td>
                    {Object.entries(e.trades)
                      .filter(([, v]) => Math.abs(v) > 1e-12)
                      .map(([a, v]) => (
                        <small key={a}>
                          {ticker(a, instruments)}{" "}
                          {v > 0 ? "покупка" : "продажа"} $
                          {number(Math.abs(v), 5)}
                        </small>
                      ))}
                  </td>
                  <td>{percent(e.turnover)}</td>
                  <td>{percent(e.turnover * r.transaction_fee_rate, 4)}</td>
                  {taxed && (
                    <td>
                      {number(e.capital_gains_tax, 5)}
                      {(e.unpaid_capital_gains_tax ?? 0) > 0 && (
                        <small>
                          Не погашено: {number(e.unpaid_capital_gains_tax, 5)}
                        </small>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </>
  );
}

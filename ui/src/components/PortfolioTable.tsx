import type { Instrument, Portfolio } from "../types";
import { annualCostKeys, costLabels } from "../lib/tradingCosts";
import { useTableSort } from "./useTableSort";
import {
  displayedVolatility,
  number,
  percent,
  ticker,
  visibleWeights,
} from "../lib/display";
export default function PortfolioTable({
  rows: portfolios,
  instruments,
  onSelect,
  historicalSharpeOnly = false,
  showAnnualCosts = true,
}: {
  rows: { label: string; portfolio: Portfolio; weightsLabel?: string }[];
  instruments: Instrument[];
  onSelect?: (p: Portfolio, label: string) => void;
  historicalSharpeOnly?: boolean;
  showAnnualCosts?: boolean;
}) {
  const visibleCosts = annualCostKeys.filter(
    (key) =>
      showAnnualCosts &&
      portfolios.some(
        ({ portfolio }) => portfolio.metrics?.trading_costs?.[key] != null,
      ),
  );
  const { rows, header } = useTableSort(
    portfolios,
    (
      { label, portfolio },
      key:
        | "label"
        | "expected_return"
        | "volatility"
        | "sharpe_ratio"
        | "historical_sharpe_ratio"
        | "historical_cagr"
        | "historical_max_drawdown"
        | (typeof annualCostKeys)[number],
    ) => {
      switch (key) {
        case "label":
          return label;
        case "volatility":
          return displayedVolatility(portfolio.metrics);
        case "expected_return":
        case "sharpe_ratio":
        case "historical_sharpe_ratio":
        case "historical_cagr":
        case "historical_max_drawdown":
          return portfolio.metrics?.[key];
        default:
          return portfolio.metrics?.trading_costs?.[key];
      }
    },
  );
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            {header("label", "Портфель", { firstDirection: "ascending" })}
            {header(
              "expected_return",
              portfolios.some(
                ({ portfolio }) => portfolio.status === "historical_path",
              )
                ? "Годовая доходность (арифм.)"
                : "Ожидаемая (арифм.)",
            )}
            {header("volatility", "Волатильность")}
            {!historicalSharpeOnly &&
              header("sharpe_ratio", "Estimated Sharpe")}
            {header(
              "historical_sharpe_ratio",
              historicalSharpeOnly ? "Sharpe" : "Historical Sharpe",
            )}
            {header("historical_cagr", "Историческая CAGR")}
            {header("historical_max_drawdown", "Просадка")}
            {visibleCosts.map((key) => header(key, `${costLabels[key]} Net`))}
            <th>Веса</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ label, portfolio: p, weightsLabel }) => (
            <tr key={label}>
              <td>
                <button
                  className="text-button"
                  onClick={() => onSelect?.(p, label)}
                >
                  {label}
                </button>
                {p.feasible === false && (
                  <small>Вне ограничений · reference</small>
                )}
                {p.metrics?.tax_insolvent && (
                  <small>
                    Непогашенный налог на $1: $
                    {number(
                      p.metrics.trading_costs?.unpaid_capital_gains_tax,
                      4,
                    )}
                  </small>
                )}
              </td>
              <td>
                {percent(
                  p.metrics?.expected_return,
                  p.status === "historical_path" ? 3 : 2,
                )}
              </td>
              <td>
                {percent(
                  displayedVolatility(p.metrics),
                  p.status === "historical_path" ? 3 : 2,
                )}
              </td>
              {!historicalSharpeOnly && (
                <td>{number(p.metrics?.sharpe_ratio)}</td>
              )}
              <td>
                {number(
                  p.metrics?.historical_sharpe_ratio,
                  p.status === "historical_path" ? 4 : 3,
                )}
              </td>
              <td>
                {percent(
                  p.metrics?.historical_cagr,
                  p.status === "historical_path" ? 3 : 2,
                )}
              </td>
              <td>
                {percent(
                  p.metrics?.historical_max_drawdown,
                  p.status === "historical_path" ? 3 : 2,
                )}
              </td>
              {visibleCosts.map((key) => (
                <td key={key}>{percent(p.metrics?.trading_costs?.[key], 4)}</td>
              ))}
              <td className="weight-cell">
                {p.weights ? (
                  visibleWeights(p.weights, 1).map(([a, w]) => (
                    <span key={a}>
                      {ticker(a, instruments)} <b>{percent(w, 1)}</b>
                    </span>
                  ))
                ) : (
                  <span>
                    {weightsLabel ??
                      (p.status === "historical_path"
                        ? "Динамические веса"
                        : p.status)}
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

import { number, percent } from "../lib/display";
import { trendHeatmap } from "../lib/statistics";
import type { TrendSensitivityPoint } from "../types";
import { useTableSort } from "./useTableSort";
import TableGroups from "./TableGroups";

const COLUMNS = [
  { key: "annualized_cagr", label: "CAGR", format: percent },
  {
    key: "annualized_volatility",
    label: "Vol",
    format: percent,
    lowerIsBetter: true,
  },
  {
    key: "maximum_drawdown",
    label: "DD",
    format: percent,
    lowerIsBetter: true,
  },
  { key: "historical_sharpe_ratio", label: "Sharpe", format: number },
  { key: "sortino_ratio", label: "Sortino", format: number },
  { key: "calmar_ratio", label: "Calmar", format: number },
] as const;

export default function HistoricalTrendTable({
  points,
  side,
}: {
  points: TrendSensitivityPoint[];
  side: "gross" | "net";
}) {
  const { rows, header } = useTableSort(
    points,
    (point, key: "lookback_months" | (typeof COLUMNS)[number]["key"]) =>
      key === "lookback_months" ? point[key] : point[side][key],
    { column: "lookback_months", direction: "ascending" },
  );
  const columns = COLUMNS.map((column) => ({
    ...column,
    colors: trendHeatmap(
      rows.map((point) => point[side][column.key]),
      "lowerIsBetter" in column && column.lowerIsBetter,
    ),
  }));
  return (
    <TableGroups
      rows={rows}
      label="Показатели по периодам SMA/Momentum"
      minWidth={396}
      groupClassName="trend-table-scroll"
    >
      {(rows, label, firstRow) => (
        <table className="trend-table" aria-label={label}>
          <thead>
            <tr>
              {header("lookback_months", "Период", {
                firstDirection: "ascending",
              })}
              {columns.map(({ key, label }) => header(key, label))}
            </tr>
          </thead>
          <tbody>
            {rows.map((point, i) => (
              <tr key={point.lookback_months}>
                <th scope="row">{point.lookback_months} мес.</th>
                {columns.map(({ key, format, colors }) => (
                  <td
                    key={key}
                    style={{ backgroundColor: colors[firstRow + i] }}
                  >
                    {format(point[side][key])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </TableGroups>
  );
}

import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import FrontierRollingReturns from "../components/FrontierRollingReturns";
import PortfolioPathCharts from "../components/PortfolioPathCharts";
import { calendarReturns } from "../lib/benchmark";
import { createSnapshot, parseSnapshot } from "../lib/snapshot";
import type { BenchmarkHistory, FrontierResult } from "../types";
import { instruments, saved } from "./fixtures";

vi.mock("../components/Plot", () => ({
  default: ({ title, data }: { title: string; data: unknown }) => (
    <div role="img" aria-label={title}>
      {JSON.stringify(data)}
    </div>
  ),
}));

function history(
  months: string[],
  gross: (number | null)[],
  net = gross,
): BenchmarkHistory {
  return {
    request: {
      instrument_id: 1,
      currency: "USD",
      return_basis: "nominal",
      transaction_fee_rate: 0,
      capital_gains_tax_rate: 0,
      inflation_version: null,
      start_month: months[0],
      end_month: months.at(-1)!,
    },
    ticker: "REF",
    series_id: 1,
    months,
    gross,
    net,
  };
}

it("aligns and rebases both chart series on the first common month", () => {
  const months = ["2020-01", "2020-02", "2020-03"];
  const benchmark = history(months.slice(1), [0.1, -0.5], [0.09, -0.5]);
  render(
    <PortfolioPathCharts
      titleSuffix="тест"
      months={months}
      paths={[{ name: "Portfolio", wealth: [1, 2, 3, 1.5] }]}
      benchmark={benchmark}
    />,
  );
  const capital = JSON.parse(
    screen.getByRole("img", { name: "Капитал: тест" }).textContent!,
  );
  expect(capital[0].x).toEqual(["2020-01", "2020-02", "2020-03"]);
  expect(capital[1].x).toEqual(capital[0].x);
  expect(capital[0].y).toEqual([1, 1.5, 0.75]);
  expect(capital[1].y).toEqual([1, 1.09, 0.545]);
  const drawdown = JSON.parse(
    screen.getByRole("img", { name: "Просадки: тест" }).textContent!,
  );
  expect(drawdown.map((path: { y: number[] }) => path.y)).toEqual([
    [0, 0, -0.5],
    [0, 0, -0.5],
  ]);
});

it("compounds exactly the portfolio's calendar months and labels partial years", () => {
  const months = ["2025-11", "2025-12", "2026-01", "2026-02"];
  const benchmark = history(months.slice(1), [0.1, -0.1, 0.2]);
  const rows = calendarReturns(
    { months, wealth: [1, 0.9, 1.1, 1.2, 1.21] },
    benchmark,
    "net",
    "2026",
  );
  expect(rows.map(({ year, annotation }) => [year, annotation])).toEqual([
    ["2026", "YTD"],
    ["2025", "неполный"],
  ]);
  expect(rows[0].user).toBeCloseTo(0.1);
  expect(rows[0].reference).toBeCloseTo(0.08);
  expect(rows[0].difference).toBeCloseTo(0.02);
  expect(rows[1].user).toBeCloseTo(0.1);
  expect(rows[1].reference).toBeNull();
  expect(rows[1].difference).toBeNull();
});

it("excludes incomplete rolling windows and keeps Benchmark out of the forward sections", () => {
  const months = [2020, 2021].flatMap((year) =>
    Array.from(
      { length: 12 },
      (_, i) => `${year}-${String(i + 1).padStart(2, "0")}`,
    ),
  );
  const benchmark = history(
    months.slice(4),
    months.slice(4).map((m) => (m === "2020-08" ? null : 0.01)),
  );
  const calculation = saved();
  const result = calculation.result as FrontierResult;
  result.user_portfolio = {
    ...result.selected_portfolio,
    metrics: {
      ...result.selected_portfolio.metrics!,
      wealth_history: {
        months,
        gross: Array(25).fill(1),
        net: Array(25).fill(1),
      },
    },
  };
  render(<FrontierRollingReturns result={result} benchmark={benchmark} />);
  fireEvent.change(screen.getByLabelText("Портфель"), {
    target: { value: "benchmark-difference" },
  });
  const [plot] = JSON.parse(
    screen.getByRole("img", { name: "Разница скользящей доходности" })
      .textContent!,
  );
  expect(plot.customdata[0][0]).toBe("2020-09 — 2021-08");
  expect(plot.x).toHaveLength(5);
  expect(plot.y[0]).toBeCloseTo((1.01 ** 12 - 1) * 100);
  const future = screen.getByRole("img", {
    name: "Скользящая будущая доходность после комиссий и налогов",
  });
  expect(future.textContent).not.toContain("Benchmark");
  expect(
    within(screen.getByLabelText("Исследуемый портфель")).queryByRole(
      "option",
      { name: /Benchmark/ },
    ),
  ).toBeNull();
  const annual = screen.getByRole("table", {
    name: "Доходность по календарным годам",
  });
  expect(within(annual).getAllByRole("row")[1]).toHaveTextContent(
    "202112.68%0.00%-12.68",
  );
  expect(within(annual).getAllByRole("row")[2]).toHaveTextContent(
    "2020—0.00%—",
  );
});

it("restores the selection and path from a snapshot without changing the calculation request", () => {
  const calculation = saved();
  const benchmark = {
    instrument_id: 1,
    histories: [history(["2020-01"], [0.02])],
  };
  const snapshot = createSnapshot([calculation], instruments, benchmark);
  const restored = parseSnapshot(JSON.stringify(snapshot));
  expect(restored.benchmark).toEqual(benchmark);
  expect(restored.calculations[0].request).toEqual(calculation.request);
});

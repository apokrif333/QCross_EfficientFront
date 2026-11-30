import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import RebalancingView from "../components/RebalancingView";
import { rebalancingFixture } from "./rebalancingFixture";
import { createSnapshot, parseSnapshot } from "../lib/snapshot";
import { requestSchemaFor } from "../lib/validation";
import { instruments } from "./fixtures";
import type { Calculation } from "../types";
const plots = vi.hoisted(() => vi.fn());
vi.mock("../components/Plot", () => ({
  default: (props: unknown) => {
    plots(props);
    return <div />;
  },
}));
const result = rebalancingFixture();
it.each(["downside_vol", "trend"])(
  "accepts TV requests and reads historical %s snapshots",
  (mode) => {
    const request = {
      ...result.reproducibility.api_request!,
      portfolio_controls: {
        mode,
        hedge_weights: { "1": 1 },
        downside_vol: { target_annual: 0.06, lookback_months: 1 },
        trend: { destination: "hedge", asset_rules: {} },
      },
    };
    const parsed = requestSchemaFor("rebalancing-optimization").safeParse(
      request,
    );
    expect(parsed.success).toBe(mode === "downside_vol");
    if (!parsed.success)
      expect(
        parsed.error.issues.some((i) =>
          i.message.includes("пассивного портфеля и Target Volatility"),
        ),
      ).toBe(true);
    const historical = structuredClone(result);
    historical.reproducibility.api_request = request as never;
    const calculation = {
      id: "historical-managed",
      kind: "rebalancing-optimization",
      request,
      result: historical,
      origin: "live",
      created_at: "test",
    } as Calculation;
    const snapshot = parseSnapshot(
      JSON.stringify(createSnapshot([calculation], instruments)),
    );
    expect(snapshot.calculations[0].request.portfolio_controls?.mode).toBe(
      mode,
    );
  },
);
afterEach(() => {
  cleanup();
  plots.mockClear();
});
it("plots all strategies with volatility on X and CAGR on Y", () => {
  render(<RebalancingView result={result} instruments={instruments} />);
  const calendar = plots.mock.calls.find(
    ([p]) =>
      p.title === "Правила ребалансировки: фактические доходность и риск",
  )![0];
  const markers = calendar.data.filter(
    (trace: { showlegend: boolean }) => trace.showlegend,
  );
  expect(markers).toHaveLength(21);
  const ordered = [...result.strategies].sort((a, b) =>
    a.label.localeCompare(b.label, "ru", { numeric: true }),
  );
  expect(markers.map((trace: { name: string }) => trace.name)).toEqual(
    ordered.map((s) => s.label),
  );
  expect(markers[0].x[0]).toBe(ordered[0].net.annualized_volatility);
  expect(markers[0].y[0]).toBe(ordered[0].net.annualized_cagr);
  expect(calendar.data[0].z).toBeUndefined();
  expect(
    calendar.data
      .filter((trace: { mode: string }) => trace.mode === "text+markers")
      .map((trace: { text: string[] }) => trace.text[0]),
  ).toEqual(expect.arrayContaining(["10%", "B&H", "год"]));
  const equity = plots.mock.calls.find(
    ([p]) => p.title === "Капитал по правилам ребалансировки",
  )![0];
  expect(equity.data.map((trace: { name: string }) => trace.name)).toEqual(
    ordered.map((s) => s.label),
  );
  const drawdowns = plots.mock.calls.find(
    ([p]) => p.title === "Просадки по правилам ребалансировки",
  )![0];
  expect(drawdowns.data.map((trace: { name: string }) => trace.name)).toEqual(
    ordered.map((s) => s.label),
  );
  expect(
    drawdowns.data.map((trace: { visible: boolean | string }) => trace.visible),
  ).toEqual(
    ordered.map((s) =>
      s.annual_baseline || s.id === "calendar_None" ? true : "legendonly",
    ),
  );
  expect(drawdowns.layout.yaxis.type).toBe("linear");
  expect(drawdowns.data[0].x).toEqual(equity.data[0].x);
  let peak = 0;
  for (const [index, value] of equity.data[0].y.entries()) {
    if (value == null) break;
    peak = Math.max(peak, value);
    expect(drawdowns.data[0].y[index]).toBeCloseTo(value / peak - 1);
  }
  fireEvent.click(screen.getByRole("button", { name: "Макс. просадки" }));
  const drawdownPlot = [...plots.mock.calls]
    .reverse()
    .find(
      ([p]) =>
        p.title === "Правила ребалансировки: фактические доходность и риск",
    )![0];
  expect(drawdownPlot.data[0].x[0]).toBe(ordered[0].net.maximum_drawdown);
  expect(drawdownPlot.layout.xaxis.title.text).toBe("Макс. просадка");
  fireEvent.click(screen.getByRole("button", { name: "Логарифмическая" }));
  const logPlot = [...plots.mock.calls]
    .reverse()
    .find(([p]) => p.title === "Капитал по правилам ребалансировки")![0];
  expect(logPlot.layout.yaxis.type).toBe("log");
  expect(logPlot.data[0].y).toEqual(equity.data[0].y);
  fireEvent.click(screen.getByRole("button", { name: "Линейная" }));
  fireEvent.click(
    screen.getByRole("button", { name: "Историческая волатильность" }),
  );
  const weights = plots.mock.calls.find(
    ([p]) => p.title === "Фактические веса портфеля",
  )![0];
  expect(weights.data[0].customdata).toEqual(weights.data[0].y);
  expect(weights.data[0].hovertemplate).toContain("%{customdata:.2%}");
  expect(
    weights.layout.shapes.some((s: { xref: string }) => s.xref === "x"),
  ).toBe(true);
  expect(
    weights.layout.shapes.every((s: { xref: string }) => s.xref === "x"),
  ).toBe(true);
  expect(screen.getByText("Веса перед ребалансировкой")).toBeInTheDocument();
  expect(screen.getByText("Комиссии, % капитала")).toBeInTheDocument();
  const table = screen.getByRole("table", {
    name: "Сравнение правил ребалансировки",
  });
  expect(within(table).getAllByRole("row")).toHaveLength(22);
  const headers = within(table).getAllByRole("columnheader");
  expect(headers).toHaveLength(14);
  expect(headers[6]).toHaveTextContent("Calmar");
  const annual = result.strategies.find((s) => s.id === "calendar_12")!;
  const annualRow = within(table)
    .getAllByRole("row")
    .find((row) => row.textContent?.includes(annual.label))!;
  expect(within(annualRow).getAllByRole("cell")[6]).toHaveTextContent(
    (annual.net.annualized_cagr! / annual.net.maximum_drawdown).toFixed(3),
  );
  expect(screen.getByText(/Каждый год · базовый/).closest("tr")).toHaveClass(
    "annual-baseline",
  );
  fireEvent.click(screen.getByRole("button", { name: "До комиссий" }));
  const updated = [...plots.mock.calls]
    .reverse()
    .find(
      ([p]) =>
        p.title === "Правила ребалансировки: фактические доходность и риск",
    )![0];
  expect(updated.data[0].x).not.toEqual(calendar.data[0].x);
  const grossDrawdowns = [...plots.mock.calls]
    .reverse()
    .find(([p]) => p.title === "Просадки по правилам ребалансировки")![0];
  expect(grossDrawdowns.data[0].y[1]).toBe(0);
  expect(grossDrawdowns.data[0].y).not.toEqual(drawdowns.data[0].y);
});
it("round-trips actual simulation results and validates explicit user weights", () => {
  const request = result.reproducibility.api_request!;
  const calculation = {
    id: "rebalancing-test",
    kind: "rebalancing-optimization",
    request,
    result,
    origin: "demo",
    created_at: "test",
  } as Calculation;
  const snapshot = parseSnapshot(
    JSON.stringify(createSnapshot([calculation], instruments)),
  );
  expect(snapshot.calculations[0].result).toEqual(result);
  expect(
    requestSchemaFor("rebalancing-optimization").safeParse({
      ...request,
      user_weights: null,
    }).success,
  ).toBe(false);
  expect(
    requestSchemaFor("rebalancing-optimization").safeParse({
      ...request,
      objective: "target_return",
      target_return: null,
    }).success,
  ).toBe(true);
});

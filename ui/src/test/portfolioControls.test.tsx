import { useState } from "react";
import {
  render,
  screen,
  fireEvent,
  cleanup,
  within,
} from "@testing-library/react";
import { afterEach, it, expect, vi } from "vitest";
import PortfolioControls from "../components/PortfolioControls";
import ControlResults from "../components/ControlResults";
import DownsideSensitivity from "../components/DownsideSensitivity";
import {
  DEFAULT_REQUEST,
  type ApiRequest,
  type DownsideStrategy,
} from "../types";
import { instruments, saved } from "./fixtures";
import { requestSchemaFor } from "../lib/validation";
import { requestFromRows, rowsFromRequest } from "../lib/allocations";
import { createSnapshot, parseSnapshot, settingsKey } from "../lib/snapshot";

const plots = vi.hoisted(() => vi.fn());
vi.mock("../components/Plot", () => ({
  default: (p: unknown) => {
    plots(p);
    return <div />;
  },
}));
afterEach(() => {
  cleanup();
  plots.mockClear();
});

it("round-trips Satellite and treats an omitted legacy share as full control", () => {
  const calculation = saved();
  const legacy: ApiRequest = {
    ...calculation.request,
    portfolio_controls: {
      mode: "downside_vol",
      hedge_weights: { BIL_REFERENCE: 1 },
      downside_vol: { target_annual: 0.09, lookback_months: 12 },
    },
  };
  const request = (satellite_share: number): ApiRequest => ({
    ...legacy,
    portfolio_controls: { ...legacy.portfolio_controls!, satellite_share },
  });
  expect(settingsKey(legacy)).toBe(settingsKey(request(1)));
  expect(settingsKey(legacy)).not.toBe(settingsKey(request(0.5)));
  expect(settingsKey(request(0))).toBe(
    settingsKey({ ...legacy, portfolio_controls: undefined }),
  );
  expect(requestSchemaFor("frontier").safeParse(request(0.45)).success).toBe(
    true,
  );
  expect(requestSchemaFor("frontier").safeParse(request(0.52)).success).toBe(
    false,
  );
  calculation.request = calculation.result.reproducibility.api_request =
    request(0.5);
  const snapshot = parseSnapshot(
    JSON.stringify(createSnapshot([calculation], instruments)),
  );
  expect(
    snapshot.calculations[0].request.portfolio_controls?.satellite_share,
  ).toBe(0.5);
});

it("keeps legacy Portfolio TV settings equivalent and round-trips Per-Asset TV", () => {
  const calculation = saved();
  const legacy: ApiRequest = {
    ...calculation.request,
    portfolio_controls: {
      mode: "downside_vol",
      hedge_weights: { BIL_REFERENCE: 1 },
      downside_vol: { target_annual: 0.09, lookback_months: 12 },
    },
  };
  const settings = legacy.portfolio_controls!.downside_vol!;
  const mode = (
    tv_mode: "portfolio" | "per_asset",
    destination: "hedge" | "remaining",
  ): ApiRequest => ({
    ...legacy,
    portfolio_controls: {
      ...legacy.portfolio_controls!,
      downside_vol: { ...settings, tv_mode, destination },
    },
  });
  expect(settingsKey(legacy)).toBe(settingsKey(mode("portfolio", "hedge")));
  expect(settingsKey(legacy)).not.toBe(settingsKey(mode("per_asset", "hedge")));
  const request = mode("per_asset", "remaining");
  expect(settingsKey(request)).not.toBe(
    settingsKey(mode("per_asset", "hedge")),
  );
  calculation.request = calculation.result.reproducibility.api_request =
    request;
  const restored = parseSnapshot(
    JSON.stringify(createSnapshot([calculation], instruments)),
  );
  expect(
    restored.calculations[0].request.portfolio_controls?.downside_vol,
  ).toEqual(request.portfolio_controls?.downside_vol);
  expect(
    requestSchemaFor("frontier").safeParse(mode("portfolio", "remaining"))
      .success,
  ).toBe(false);
});

it("plots the two TV sweeps with all strategies and both benchmarks", () => {
  const strategies: DownsideStrategy[] = [
    "portfolio",
    "per_asset_hedge",
    "per_asset_remaining",
  ];
  const metrics = {
    net: { cagr: 0.04, drawdown: 0.1, volatility: 0.08 },
    gross: { cagr: 0.05, drawdown: 0.09, volatility: 0.08 },
  };
  render(
    <DownsideSensitivity
      sensitivity={{
        scope: "historical",
        iterations: 1,
        validation_sample_fingerprint: null,
        lookback_months: 12,
        target_annual: 0.05,
        passive: metrics,
        optimized: metrics,
        points: strategies.flatMap((strategy) => [
          { strategy, target_annual: 0.05, lookback_months: 3, ...metrics },
          { strategy, target_annual: 0.05, lookback_months: 12, ...metrics },
          { strategy, target_annual: 0.08, lookback_months: 12, ...metrics },
        ]),
      }}
    />,
  );
  expect(
    plots.mock.lastCall?.[0].data.map((trace: { x: number[] }) => trace.x),
  ).toEqual(Array(5).fill([3, 12]));
  fireEvent.change(screen.getByLabelText("Изменяемый параметр TV"), {
    target: { value: "target_annual" },
  });
  fireEvent.change(screen.getByLabelText("База доходности TV"), {
    target: { value: "gross" },
  });
  expect(
    plots.mock.lastCall?.[0].data.map((trace: { x: number[] }) => trace.x),
  ).toEqual(Array(5).fill([0.05, 0.08]));
  expect(
    plots.mock.lastCall?.[0].data.map((trace: { y: number[] }) => trace.y),
  ).toEqual(Array(5).fill([0.05, 0.05]));
});

it("removes trend rules for deleted and replaced assets while retaining hedge weights", () => {
  const request: ApiRequest = {
    ...DEFAULT_REQUEST,
    instrument_ids: [1, 2, 3, 4],
    user_weights: { "1": 1 },
    portfolio_controls: {
      mode: "trend",
      hedge_weights: { "2": 1 },
      trend: {
        destination: "remaining",
        asset_rules: {
          "1": { indicator: "momentum", lookback_months: 8 },
          "2": { indicator: "momentum", lookback_months: 24 },
          "3": { indicator: "sma", lookback_months: 12 },
          "4": { indicator: "sma", lookback_months: 9 },
        },
      },
    },
  };
  const rows = rowsFromRequest(request);
  rows.splice(1, 1);
  rows[1].instrumentId = 5;
  const updated = requestFromRows(rows, request);
  expect(updated.instrument_ids).toEqual([1, 5, 4]);
  expect(updated.portfolio_controls?.trend?.asset_rules).toEqual({
    "1": { indicator: "momentum", lookback_months: 8 },
    "4": { indicator: "sma", lookback_months: 9 },
  });
  expect(updated.portfolio_controls?.hedge_weights).toEqual({ "2": 1 });
});

it("offers indicators only for assets with positive portfolio weights and no sensitivity selector", () => {
  const [a, b, c] = instruments;
  const rule = { indicator: "sma" as const, lookback_months: 12 };
  const request: ApiRequest = {
    ...DEFAULT_REQUEST,
    instrument_ids: [a.id, b.id, c.id],
    user_weights: { [a.id]: 0.6, [b.id]: 0.4, [c.id]: 0 },
    portfolio_controls: {
      mode: "trend",
      hedge_weights: { [a.id]: 1 },
      trend: {
        destination: "hedge",
        asset_rules: { [a.id]: rule, [c.id]: rule },
        sensitivity_asset: String(c.id),
      },
    },
  };
  const { rerender } = render(
    <PortfolioControls
      request={request}
      instruments={instruments}
      onChange={() => {}}
      locked={false}
    />,
  );
  expect(screen.getByRole("combobox", { name: a.ticker })).toBeInTheDocument();
  expect(screen.getByRole("combobox", { name: b.ticker })).toBeInTheDocument();
  expect(screen.queryByRole("combobox", { name: c.ticker })).toBeNull();
  expect(
    screen.queryByRole("combobox", { name: /чувствительности/i }),
  ).toBeNull();
  const changed = {
    ...request,
    user_weights: { [a.id]: 0.6, [b.id]: 0, [c.id]: 0.4 },
  };
  rerender(
    <PortfolioControls
      request={changed}
      instruments={instruments}
      onChange={() => {}}
      locked={false}
    />,
  );
  expect(screen.queryByRole("combobox", { name: b.ticker })).toBeNull();
  expect(screen.getByRole("combobox", { name: c.ticker })).toBeInTheDocument();
});
it("offers four modes, per-asset combined defaults and a reusable BIL hedge", () => {
  function Editor() {
    const [request, set] = useState<ApiRequest>({
      ...DEFAULT_REQUEST,
      user_weights: { "1": 1 },
    });
    return (
      <PortfolioControls
        request={request}
        onChange={set}
        instruments={instruments}
        locked={false}
      />
    );
  }
  render(<Editor />);
  const mode = screen.getByRole("combobox", { name: "Режим" });
  expect(mode.querySelectorAll("option")).toHaveLength(4);
  fireEvent.change(mode, { target: { value: "trend" } });
  const satellite = screen.getByRole("slider", { name: /Satellite/ });
  expect(satellite).toHaveValue("50");
  expect(satellite).toHaveAttribute("step", "5");
  fireEvent.change(satellite, { target: { value: "0" } });
  expect(satellite).toHaveValue("0");
  fireEvent.change(satellite, { target: { value: "100" } });
  expect(satellite).toHaveValue("100");
  expect(screen.queryByText("Целевая downside volatility, %")).toBeNull();
  const hedge = screen.getByPlaceholderText("Тикер или ID · BIL_REFERENCE");
  fireEvent.change(hedge, { target: { value: "BIL_REFERENCE" } });
  fireEvent.click(screen.getByRole("button", { name: "Добавить в хедж" }));
  expect(screen.getByLabelText("Хедж BIL_REFERENCE, %")).toBeInTheDocument();
  fireEvent.change(mode, { target: { value: "downside_vol" } });
  expect(
    screen.getByText("Целевая downside volatility, %"),
  ).toBeInTheDocument();
  const tv = screen.getByRole("combobox", { name: "Режим TV" });
  const redistribution = screen.getByRole("combobox", {
    name: "Перераспределение капитала",
  });
  expect(tv).toHaveValue("portfolio");
  expect(redistribution).toBeDisabled();
  fireEvent.change(tv, { target: { value: "per_asset" } });
  expect(redistribution).toBeEnabled();
  fireEvent.change(redistribution, { target: { value: "remaining" } });
  expect(redistribution).toHaveValue("remaining");
  expect(
    screen.getAllByLabelText("Целевая downside volatility, %"),
  ).toHaveLength(1);
  expect(screen.getAllByLabelText("Период, месяцев")).toHaveLength(1);
  fireEvent.change(tv, { target: { value: "portfolio" } });
  expect(redistribution).toHaveValue("hedge");
  fireEvent.change(mode, { target: { value: "trend_tv" } });
  expect(screen.getByLabelText("Режим TV")).toHaveValue("per_asset");
  expect(screen.getByLabelText("Период TV, месяцев")).toHaveValue(3);
  expect(screen.getByLabelText("Целевая downside volatility, %")).toHaveValue(
    10,
  );
  expect(screen.queryByLabelText("Общий индикатор")).not.toBeInTheDocument();
  expect(
    screen.queryByLabelText("Общий период тренда, месяцев"),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Применить ко всем активам" }),
  ).not.toBeInTheDocument();
  const asset = screen.getByRole("combobox", {
    name: instruments.find((instrument) => instrument.id === 1)?.ticker ?? "1",
  });
  expect(asset).toHaveValue("momentum");
  expect(screen.getByLabelText("Период, месяцев")).toHaveValue(10);
  fireEvent.change(asset, { target: { value: "sma" } });
  expect(asset).toHaveValue("sma");
});
it("validates hedge totals, lookbacks, modes and legacy absence", () => {
  const schema = requestSchemaFor("frontier");
  const base = { ...DEFAULT_REQUEST, user_weights: { "1": 1 } };
  expect(schema.safeParse(base).success).toBe(true);
  expect(
    schema.safeParse({
      ...base,
      portfolio_controls: {
        mode: "downside_vol",
        hedge_weights: { BIL_REFERENCE: 1 },
        downside_vol: { target_annual: 0.09, lookback_months: 1 },
      },
    }).success,
  ).toBe(true);
  expect(
    schema.safeParse({
      ...base,
      portfolio_controls: {
        mode: "trend_tv",
        hedge_weights: { BIL_REFERENCE: 1 },
      },
    }).success,
  ).toBe(true);
  const controls = {
    mode: "trend",
    hedge_weights: { BIL_REFERENCE: 1 },
    trend: {
      destination: "hedge",
      asset_rules: { "1": { indicator: "momentum", lookback_months: 1 } },
    },
  };
  expect(
    schema.safeParse({ ...base, portfolio_controls: controls }).success,
  ).toBe(true);
  expect(
    schema.safeParse({
      ...base,
      portfolio_controls: {
        ...controls,
        hedge_weights: { BIL_REFERENCE: 0.9 },
      },
    }).success,
  ).toBe(false);
  expect(
    schema.safeParse({
      ...base,
      portfolio_controls: { ...controls, mode: "both" },
    }).success,
  ).toBe(false);
});
it("plots a single labeled point per common period with drawdown on X and CAGR on Y", () => {
  const stats = {
    annualized_cagr: 0.1,
    annualized_volatility: 0.2,
    annualized_downside_volatility: 0.12,
    historical_sharpe_ratio: 0.3,
    maximum_drawdown: 0.1,
  };
  const path = {
    net: stats,
    gross: stats,
    net_wealth: [1, 1.01],
    gross_wealth: [1, 1.01],
    weight_history: [[1]],
    signal_history: [
      { alpha: 1, hedge_allocation: 0, signals: { "1": { active: true } } },
    ],
    events: [],
  };
  const points = Array.from({ length: 36 }, (_, i) => ({
    lookback_months: i + 1,
    net: {
      ...stats,
      annualized_cagr: 0.1 - i / 1000,
      maximum_drawdown: 0.2 + i / 1000,
    },
    gross: stats,
    total_commissions: 0.001,
  }));
  const result = {
    portfolio_controls: {
      config: {
        mode: "trend",
        trend: { asset_rules: { "1": { indicator: "sma" } } },
      },
      months: ["2000-01"],
      assets: ["1"],
      baseline: path,
      controlled: path,
      sensitivity: { scope: "common_lookback", points },
    },
  };
  const props = {
    instruments,
    userWeights: { "1": 1 },
    onCalculateSensitivity: vi.fn(),
  };
  const legacy = { annualized_cagr: 0.07, maximum_drawdown: 0.13 };
  const assetSeries = {
    asset_id: "1",
    indicator: "sma",
    points: points.map(({ lookback_months }) => ({
      lookback_months,
      gross: legacy,
      net: legacy,
    })),
  };
  const { rerender } = render(
    <ControlResults
      {...props}
      result={{ ...result, asset_trend_sensitivity: { "1": assetSeries } }}
    />,
  );
  const sensitivity = () =>
    plots.mock.calls
      .filter(([p]) => p.title === "Чувствительность к периоду SMA/Momentum")
      .at(-1)![0];
  const p = sensitivity();
  expect(
    screen.getByText("Нисходящая годовая волатильность"),
  ).toBeInTheDocument();
  const weights = plots.mock.calls.find(
    ([p]) => p.title === "Управляемый портфель: фактические веса",
  )![0];
  expect(weights.data[0].hovertemplate).toContain(
    instruments.find((i) => i.id === 1)!.ticker,
  );
  expect(p.threeD).toBeUndefined();
  expect(p.layout.xaxis.title.text).toBe("Максимальная просадка портфеля");
  expect(p.layout.yaxis.title.text).toBe("CAGR портфеля");
  expect(p.data).toHaveLength(2);
  expect(p.data[1].name).toBe("Линейная регрессия");
  expect(p.data[1].x).toEqual([0.2, 0.23500000000000001]);
  expect(p.data[1].y[0]).toBeCloseTo(0.1);
  expect(p.data[1].y[1]).toBeCloseTo(0.065);
  expect(screen.getByText(/Корреляция Пирсона/)).toHaveTextContent(
    "r): -1.000 · R²: 1.000",
  );
  expect(p.data[0].mode).toBe("text+markers");
  expect(p.data[0].textposition).toBe("top center");
  expect(p.data[0].text).toEqual(points.map((p) => String(p.lookback_months)));
  expect(p.data[0].x).toEqual(points.map((p) => p.net.maximum_drawdown));
  expect(p.data[0].y).toEqual(points.map((p) => p.net.annualized_cagr));
  const table = screen.getByRole("table", {
    name: "Показатели по периодам SMA/Momentum",
  });
  for (const label of [
    "Период",
    "CAGR",
    "Vol",
    "DD",
    "Sharpe",
    "Sortino",
    "Calmar",
  ])
    expect(
      within(table).getByRole("columnheader", { name: label }),
    ).toBeVisible();
  const rows = within(table).getAllByRole("row").slice(1);
  expect(within(rows[0]).getByRole("rowheader")).toHaveTextContent("1 мес.");
  expect(within(rows[35]).getByRole("rowheader")).toHaveTextContent("36 мес.");
  const first = within(rows[0]).getAllByRole("cell");
  const last = within(rows[35]).getAllByRole("cell");
  expect(first[0]).toHaveStyle({ backgroundColor: "rgb(188, 245, 188)" });
  expect(first[2]).toHaveStyle({ backgroundColor: "rgb(188, 245, 188)" });
  expect(last[2]).toHaveStyle({ backgroundColor: "rgb(245, 188, 188)" });
  fireEvent.click(within(table).getByRole("button", { name: "DD" }));
  const sortedRows = within(table).getAllByRole("row").slice(1);
  expect(sortedRows[0]).toBe(rows[35]);
  expect(sortedRows[35]).toBe(rows[0]);
  expect(within(sortedRows[0]).getAllByRole("cell")[2]).toHaveStyle({
    backgroundColor: "rgb(245, 188, 188)",
  });
  expect(within(sortedRows[35]).getAllByRole("cell")[2]).toHaveStyle({
    backgroundColor: "rgb(188, 245, 188)",
  });
  fireEvent.click(screen.getByRole("button", { name: "После комиссий" }));
  expect(sensitivity().data[0].x).toEqual(
    points.map((p) => p.gross.maximum_drawdown),
  );
  expect(sensitivity().data).toHaveLength(1);
  expect(screen.getByText(/Корреляция Пирсона/)).toHaveTextContent(
    "недостаточно различающихся данных",
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Рассчитать для активов" }),
  );
  expect(props.onCalculateSensitivity).toHaveBeenCalledOnce();
  const updated = {
    ...legacy,
    annualized_volatility: 0.23,
    historical_sharpe_ratio: 0.5,
    sortino_ratio: null,
    calmar_ratio: 0.54,
  };
  rerender(
    <ControlResults
      {...props}
      result={{
        ...result,
        asset_trend_sensitivity: {
          "1": {
            ...assetSeries,
            points: points.map(({ lookback_months }) => ({
              lookback_months,
              net: updated,
              gross: updated,
            })),
          },
        },
      }}
    />,
  );
  expect(
    screen.queryByRole("button", { name: "Рассчитать для активов" }),
  ).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Следующий график" }));
  const assetCells = within(rows[0]).getAllByRole("cell");
  expect(assetCells.map((cell) => cell.textContent)).toEqual([
    "7.00%",
    "23.00%",
    "13.00%",
    "0.500",
    "—",
    "0.540",
  ]);
});

it("averages annual commission ratios including zero and partial years", () => {
  const stats = { annualized_cagr: 0.1 };
  const path = {
    net: stats,
    gross: stats,
    positions: [[0.99], [0.99], [1.98], [1.98], [1.98]],
    events: [
      {
        month_index: -1,
        commissions: 0.01,
        trades: [0.99],
        turnover: 0.99,
        kind: "initial_purchase",
      },
      {
        month_index: 0,
        commissions: 0.01,
        trades: [0.01],
        turnover: 0.01,
        kind: "rebalance",
      },
      {
        month_index: 1,
        commissions: 0.02,
        trades: [0.02],
        turnover: 0.01,
        kind: "rebalance",
      },
    ],
    net_wealth: [1, 1, 1, 1, 1],
    gross_wealth: [1, 1, 1, 1, 1],
    weight_history: [[1], [1], [1], [1]],
    signal_history: [],
  };
  render(
    <ControlResults
      instruments={instruments}
      result={{
        portfolio_controls: {
          config: { mode: "trend", trend: { asset_rules: {} } },
          months: ["2020-12", "2021-01", "2021-02", "2022-01"],
          assets: ["1"],
          baseline: path,
          controlled: path,
        },
      }}
    />,
  );
  const row = screen
    .getByText("Среднегодовые комиссии, % капитала")
    .closest("tr")!;
  expect(within(row).getAllByText("1.0000%")).toHaveLength(2);
});

it("plots drawdowns for both portfolios and follows the commission toggle", () => {
  const stats = { annualized_cagr: 0.1 };
  const base = {
    net: stats,
    gross: stats,
    net_wealth: [1, 1.2, 0.9, 1.3, 0],
    gross_wealth: [1, 1.2, 1.08, 1.3, 1.3],
    weight_history: [[1], [1], [1], [1]],
    signal_history: [],
    events: [],
  };
  const managed = {
    ...base,
    net_wealth: [1, 1.1, 1.1, 0.88, 1.2],
    gross_wealth: [1, 1.1, 1.1, 0.99, 1.2],
    signal_history: [0, 0.125, 0, 0.5].map((hedge_allocation) => ({
      hedge_allocation,
    })),
  };
  render(
    <ControlResults
      instruments={instruments}
      result={{
        portfolio_controls: {
          config: {
            mode: "trend",
            satellite_share: 0.5,
            trend: { asset_rules: {}, destination: "remaining" },
          },
          months: ["2020-01", "2020-02", "2020-03", "2020-04"],
          assets: ["1"],
          baseline: base,
          controlled: managed,
        },
      }}
    />,
  );
  const getDrawdowns = () =>
    plots.mock.calls
      .filter(([p]) => p.title === "Просадки: исходный и управляемый")
      .at(-1)![0];
  const net = getDrawdowns();
  const shares = plots.mock.calls.find(
    ([p]) => p.title === "Целевые доли Core и Satellite",
  )![0];
  expect(
    shares.data.map((line: { name: string; y: number[] }) => [
      line.name,
      line.y,
    ]),
  ).toEqual([
    ["Core", [0.5, 0.5, 0.5, 0.5]],
    ["Satellite в основных активах", [0.5, 0.375, 0.5, 0]],
    ["Satellite в хедже", [0, 0.125, 0, 0.5]],
  ]);
  expect(
    screen.getByText(/Remaining Assets меняет веса внутри Satellite/),
  ).toBeVisible();
  expect(net.data.map((line: { name: string }) => line.name)).toEqual([
    "Исходный",
    "Управляемый",
  ]);
  expect(net.data[0].y[2]).toBeCloseTo(-0.25);
  expect(net.data[0].y[3]).toBe(0);
  expect(net.data[0].y[4]).toBe(-1);
  expect(net.data[1].y[3]).toBeCloseTo(-0.2);
  expect(net.data[0].x).toEqual([
    "2020-01",
    "2020-01",
    "2020-02",
    "2020-03",
    "2020-04",
  ]);
  expect(net.layout.yaxis.tickformat).toBe(".0%");
  fireEvent.click(screen.getByRole("button", { name: "После комиссий" }));
  const gross = getDrawdowns();
  expect(gross.data[0].y[2]).toBeCloseTo(-0.1);
  expect(gross.data[1].y[3]).toBeCloseTo(-0.1);
});

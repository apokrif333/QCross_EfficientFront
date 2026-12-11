import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { within } from "@testing-library/react";
import FactorPortfolioStabilityLab from "../components/FactorPortfolioStabilityLab";

const { rpc, request } = vi.hoisted(() => ({ rpc: vi.fn(), request: vi.fn() }));
const rules = [
  { id: "calendar_None", label: "Buy & Hold" },
  { id: "calendar_12", label: "Каждый год" },
];
vi.mock("../lib/api", () => ({
  requestJson: request,
  runFactorLab: rpc,
}));
vi.mock("../components/Plot", () => ({
  default: ({ title, data }: { title: string; data: unknown[] }) => (
    <div role="img" aria-label={title} data-trace={JSON.stringify(data[0])} />
  ),
}));

const regional = {
  rows: [
    {
      combination: [1],
      count: 1,
      rule: "calendar_None",
      history: ["2000-01", "2024-12"],
      months: 300,
      metrics: { cagr: 0.08, total_annual_costs: 0 },
      delta: {
        cagr: 0.01,
        sharpe: 0.1,
        drawdown: -0.01,
        rebalancing_premium: 0,
      },
      summary: {
        cagr: { mean: 0.012, median: 0.01, p5: -0.01, n: 12, win_rate: 0.7 },
      },
      correlations: {},
      recent: {},
    },
  ],
  provenance: [],
  references: {},
  warnings: [],
  skipped: [],
  rebalancing: {
    periods: { full: ["2000-01", "2024-12"] },
    rules: ["calendar_None", "calendar_12"],
    rows: [
      {
        combination: [1],
        rule: "calendar_None",
        deltas: { full: { cagr: 0.01, sharpe: 0.1 } },
        win_rate: 0.7,
      },
    ],
  },
  intervals: {},
  train: [],
  correlations: null,
};

describe("Factor Portfolio Stability Lab", () => {
  request.mockImplementation(async (url: string) =>
    url.includes("/factor-intervals/")
      ? {
          "1/calendar_None": {
            history: [
              ["2000-01", "2004-12"],
              ["2001-01", "2005-12"],
              ["2002-01", "2006-12"],
              ["2003-01", "2007-12"],
            ],
            metrics: {
              cagr: [0.01, 0.03, 0, null],
              sharpe: [0.1, 0.3, 0, null],
            },
          },
        }
      : { rules },
  );

  it("changes the chart metric without recalculating and marks old data stale", async () => {
    rpc.mockReset();
    rpc.mockResolvedValue({
      data: { regions: { USA: regional }, unavailable: {}, rules },
      reproducibility: { data_versions: { series: "1" } },
    });
    const { rerender } = render(
      <FactorPortfolioStabilityLab
        mode="live"
        historyVersions={{ series: "1" }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Рассчитать историю" }));
    await screen.findByRole("button", { name: "Экспорт CSV" });
    expect(
      screen.getByRole("rowheader", { name: "Small Value" }),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Представление"), {
      target: { value: "number" },
    });
    fireEvent.change(screen.getByLabelText("Метрика преимущества"), {
      target: { value: "sharpe" },
    });
    expect(
      await screen.findByRole("img", { name: "Number of Factors" }),
    ).toBeInTheDocument();
    expect(rpc).toHaveBeenCalledTimes(1);
    rerender(
      <FactorPortfolioStabilityLab
        mode="live"
        historyVersions={{ series: "2" }}
      />,
    );
    expect(
      screen.getByText(/Параметры или история изменились/),
    ).toBeInTheDocument();
  });

  it("loads historical windows once and preserves them when only Bootstrap settings change", async () => {
    rpc.mockReset();
    request.mockClear();
    rpc.mockResolvedValue({
      data: {
        regions: {
          USA: {
            ...regional,
            interval_cache: { calendar_None: "example" },
            historical_period: ["2000-01", "2024-12"],
          },
        },
        historical_period: ["2000-01", "2024-12"],
        historical_summary: {
          "1/calendar_None": {
            cagr: { p5: -0.02, p95: 0.04, median: 0.01, mean: 0.02 },
            win_rate_cagr: { p5: 0, p95: 1, median: 0.5, mean: 0.5 },
          },
        },
        unavailable: {},
        rules,
      },
      reproducibility: {},
    });
    render(<FactorPortfolioStabilityLab mode="live" />);
    fireEvent.click(screen.getByRole("button", { name: "Рассчитать историю" }));
    await screen.findByRole("button", { name: "Экспорт CSV" });
    fireEvent.change(screen.getByLabelText("Представление"), {
      target: { value: "history" },
    });
    await screen.findByRole("img", { name: "Исторические интервалы" });
    const summary = screen.getByRole("table", {
      name: "Статистика по историческим окнам · USA, EAFE, EM",
    });
    expect(
      within(summary)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    ).toEqual(["-2.00 п.п.", "4.00 п.п.", "1.00 п.п.", "2.00 п.п."]);
    const mark = within(summary).getByRole("checkbox", {
      name: "Приглушить Small Value",
    });
    fireEvent.click(mark);
    expect(mark.closest("tr")).toHaveClass("factor-summary-muted");
    const mean = within(summary).getByRole("button", { name: "Mean" });
    fireEvent.click(mean);
    expect(mean.closest("th")).toHaveAttribute("aria-sort", "descending");
    fireEvent.click(mean);
    expect(mean.closest("th")).toHaveAttribute("aria-sort", "ascending");
    fireEvent.change(screen.getByLabelText("Метрика преимущества"), {
      target: { value: "win_rate_cagr" },
    });
    expect(mark).toBeChecked();
    expect(mark.closest("tr")).toHaveClass("factor-summary-muted");
    expect(
      JSON.parse(
        screen
          .getByRole("img", { name: "Исторические интервалы" })
          .getAttribute("data-trace")!,
      ),
    ).toMatchObject({ z: [[1], [1], [0], [null]] });
    expect(
      within(summary).getAllByRole("cell", { name: "50.00%" }),
    ).toHaveLength(2);
    fireEvent.change(screen.getByLabelText("Генераций"), {
      target: { value: "200" },
    });
    expect(
      screen.getByRole("img", { name: "Исторические интервалы" }),
    ).toBeInTheDocument();
    expect(
      request.mock.calls.filter(([url]) => url.includes("/factor-intervals/"))
        .length,
    ).toBe(1);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("plots all regions and aggregates only USA, EAFE and EM", async () => {
    rpc.mockReset();
    const usaRow = regional.rows[0];
    const eafeRow = {
      ...usaRow,
      summary: { cagr: { ...usaRow.summary.cagr, win_rate: 0 } },
    };
    const unmatched = {
      ...eafeRow,
      combination: [2],
      history: ["2001-01", "2024-12"],
    };
    rpc.mockResolvedValue({
      data: {
        regions: {
          USA: { ...regional, rows: [usaRow, { ...usaRow, combination: [2] }] },
          EAFE: { ...regional, rows: [eafeRow, unmatched] },
          EM: regional,
          Europe: regional,
        },
        cross_regional: {
          periods: {
            full: ["2001-01", "2024-12"],
            last_10: ["2015-01", "2024-12"],
          },
          regions: {
            USA: [
              {
                combination: [1],
                rule: usaRow.rule,
                deltas: { full: { cagr: 0.02 } },
                win_rate: 0.6,
                win_rate_by_period: { last_10: 0.2 },
              },
              {
                combination: [2],
                rule: usaRow.rule,
                deltas: { full: { cagr: 0.03 } },
                win_rate: 0.8,
                win_rate_by_period: { last_10: 0.4 },
              },
            ],
            EAFE: [
              {
                combination: [1],
                rule: usaRow.rule,
                deltas: { full: { cagr: -0.01 } },
                win_rate: 0,
              },
              {
                combination: [2],
                rule: usaRow.rule,
                deltas: { full: { cagr: 0.01 } },
                win_rate: 0.5,
              },
            ],
            EM: [
              {
                combination: [1],
                rule: usaRow.rule,
                deltas: { full: { cagr: 0.04 } },
                win_rate: 0.9,
              },
            ],
            Europe: [
              {
                combination: [1],
                rule: usaRow.rule,
                deltas: { full: { cagr: 0.12 } },
                win_rate: 0.99,
              },
            ],
          },
        },
        unavailable: {},
        rules,
      },
      reproducibility: {},
    });
    render(<FactorPortfolioStabilityLab mode="live" />);
    fireEvent.click(screen.getByRole("button", { name: "Рассчитать историю" }));
    await screen.findByRole("button", { name: "Экспорт CSV" });
    const view = screen.getByLabelText("Представление");
    fireEvent.change(view, { target: { value: "cross" } });
    const chart = screen.getByRole("img", { name: "Преимущество по регионам" });
    expect(JSON.parse(chart.getAttribute("data-trace")!)).toMatchObject({
      x: ["USA", "EAFE", "EM", "Europe"],
      z: [
        [2, -1, 4, 12],
        [3, 1, null, null],
      ],
    });
    const muted = screen.getByRole("checkbox", {
      name: "Приглушить Small Value",
    });
    fireEvent.click(muted);
    expect(muted.closest("tr")).toHaveClass("factor-summary-muted");
    fireEvent.change(screen.getByLabelText("Метрика преимущества"), {
      target: { value: "win_rate_cagr" },
    });
    expect(muted).toBeChecked();
    expect(muted.closest("tr")).toHaveClass("factor-summary-muted");

    expect(JSON.parse(chart.getAttribute("data-trace")!)).toMatchObject({
      x: ["USA", "EAFE", "EM", "Europe"],
      z: [
        [0.6, 0, 0.9, 0.99],
        [0.8, 0.5, null, null],
      ],
      zmin: 0,
      zmax: 1,
      colorbar: { tickformat: ".0%" },
    });
    const summary = screen.getByRole("table", {
      name: "Статистика по регионам · USA, EAFE, EM",
    });
    expect(
      within(summary)
        .getAllByRole("cell")
        .slice(0, 4)
        .map((cell) => cell.textContent),
    ).toEqual(["6.00%", "87.00%", "60.00%", "50.00%"]);
    const p5 = within(summary).getByRole("button", { name: "P5" });
    fireEvent.click(p5);
    expect(muted).toBeChecked();
    expect(muted.closest("tr")).toHaveClass("factor-summary-muted");
    fireEvent.click(muted);
    expect(muted).not.toBeChecked();
    expect(muted.closest("tr")).not.toHaveClass("factor-summary-muted");
    expect(within(summary).getAllByRole("rowheader")[0]).toHaveTextContent(
      "Momentum",
    );
    fireEvent.click(p5);
    expect(within(summary).getAllByRole("rowheader")[0]).toHaveTextContent(
      "Small Value",
    );
    fireEvent.click(
      within(summary).getByRole("button", { name: "Комбинация" }),
    );
    expect(within(summary).getAllByRole("rowheader")[0]).toHaveTextContent(
      "Momentum",
    );
    const comparePeriod = screen.getByLabelText("Сравниваемый период");
    expect(comparePeriod).toHaveValue("full");
    fireEvent.change(comparePeriod, { target: { value: "last_10" } });
    expect(comparePeriod).toHaveValue("last_10");
    expect(JSON.parse(chart.getAttribute("data-trace")!)).toMatchObject({
      z: [
        [0.2, null, null, null],
        [0.4, null, null, null],
      ],
    });
    fireEvent.change(view, { target: { value: "number" } });
    expect(screen.getByLabelText("Метрика преимущества")).toHaveValue(
      "win_rate_cagr",
    );
    expect(screen.getAllByRole("cell", { name: "70.00%" })).toHaveLength(4);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("counts every combination on the aligned Number of Factors dates", async () => {
    rpc.mockReset();
    const combinations = Array.from({ length: 31 }, (_, i) =>
      [1, 2, 3, 4, 5].filter((factor) => (i + 1) & (1 << (factor - 1))),
    );
    rpc.mockResolvedValue({
      data: {
        regions: {
          USA: {
            ...regional,
            rebalancing: {
              ...regional.rebalancing,
              rows: combinations.map((combination) => ({
                combination,
                rule:
                  combination.length === 1 ? "calendar_None" : "calendar_12",
                deltas: { full: { cagr: 0.01 } },
                win_rate: 0.7,
              })),
            },
          },
        },
        unavailable: {},
        rules,
      },
      reproducibility: {},
    });
    render(<FactorPortfolioStabilityLab mode="live" />);
    fireEvent.click(screen.getByRole("button", { name: "Рассчитать историю" }));
    await screen.findByRole("button", { name: "Экспорт CSV" });
    fireEvent.change(screen.getByLabelText("Представление"), {
      target: { value: "number" },
    });
    const summary = screen.getByRole("table", {
      name: "Статистика по количеству факторов",
    });
    const groups = within(summary).getAllByRole("row").slice(1);
    expect(
      groups.map((row) => within(row).getAllByRole("cell")[0].textContent),
    ).toEqual(["5", "10", "10", "5", "1"]);
  });

  it("renders portfolio correlations against factors and active factors", async () => {
    rpc.mockReset();
    const first = regional.rows[0];
    rpc.mockResolvedValue({
      data: {
        regions: {
          USA: {
            ...regional,
            rows: [
              { ...first, correlations: { equal_weight_volatility: 0.09 } },
              {
                ...first,
                combination: [2],
                correlations: { equal_weight_volatility: 0.1 },
              },
            ],
            correlations: {
              factors: ["Small Value", "Momentum"],
              ordinary: [
                [1, 0.5],
                [0.5, 1],
              ],
              active: [
                [1, -0.4],
                [-0.4, 1],
              ],
              history: ["2000-01", "2024-12"],
              portfolios: [
                {
                  combination: [1, 2],
                  ordinary: [0.8, 0.9],
                  active: [-0.1, 0.2],
                },
              ],
            },
            correlation_periods: {
              last_10: {
                factors: ["Small Value", "Momentum"],
                history: ["2015-01", "2024-12"],
                ordinary: [
                  [1, 0.25],
                  [0.25, 1],
                ],
                active: [
                  [1, -0.6],
                  [-0.6, 1],
                ],
                portfolios: [
                  {
                    combination: [1, 2],
                    ordinary: [0.6, 0.8],
                    active: [-0.5, 0.3],
                  },
                ],
                diversification: [
                  { combination: [1, 2], correlations: { mean: 0.25 } },
                ],
              },
            },
          },
        },
        unavailable: {},
        rules,
      },
      reproducibility: {},
    });
    render(<FactorPortfolioStabilityLab mode="live" />);
    fireEvent.click(screen.getByRole("button", { name: "Рассчитать историю" }));
    await screen.findByRole("button", { name: "Экспорт CSV" });
    fireEvent.change(screen.getByLabelText("Представление"), {
      target: { value: "corr" },
    });
    const ordinary = screen.getByRole("table", {
      name: "Комбинации и факторы · корреляция доходностей",
    });
    const active = screen.getByRole("table", {
      name: "Комбинации и факторы · активная корреляция",
    });
    expect(within(ordinary).getByRole("cell", { name: "0.800" })).toHaveStyle({
      backgroundColor: "rgb(244, 247, 247)",
    });
    expect(within(ordinary).getByRole("cell", { name: "0.900" })).toHaveStyle({
      backgroundColor: "rgb(33, 112, 79)",
    });
    expect(within(active).getByRole("cell", { name: "-0.100" })).toHaveStyle({
      backgroundColor: "rgb(164, 66, 73)",
    });
    expect(within(active).getByRole("cell", { name: "0.200" })).toHaveStyle({
      backgroundColor: "rgb(33, 112, 79)",
    });
    fireEvent.click(
      screen.getByText("Диверсификация комбинаций", { selector: "summary" }),
    );
    const diversification = screen.getByRole("table", {
      name: "Диверсификация комбинаций",
    });
    for (const [name, description] of [
      ["Средняя", /Среднее попарных корреляций Пирсона месячных доходностей/],
      [
        "Средняя активная",
        /после вычитания месячной доходности регионального Benchmark/,
      ],
      ["Максимальная", /Наибольшая попарная корреляция Пирсона/],
    ] as const) {
      expect(
        within(diversification).getByRole("button", { name }),
      ).toHaveAttribute("title", expect.stringMatching(description));
    }
    const volatility = within(diversification).getByRole("button", {
      name: "Vol равных весов",
    });
    fireEvent.click(volatility);
    expect(
      within(diversification).getAllByRole("rowheader")[0],
    ).toHaveTextContent("Momentum");
    fireEvent.click(volatility);
    expect(
      within(diversification).getAllByRole("rowheader")[0],
    ).toHaveTextContent("Small Value");
    const period = screen.getByLabelText("Сравниваемый период");
    fireEvent.change(period, { target: { value: "last_10" } });
    const plot = screen.getByRole("img", { name: "Pearson · доходности" });
    expect(JSON.parse(plot.getAttribute("data-trace")!)).toMatchObject({
      z: [
        [1, 0.25],
        [0.25, 1],
      ],
    });
    expect(
      within(ordinary).getByRole("cell", { name: "0.600" }),
    ).toBeInTheDocument();
    expect(
      within(active).getByRole("cell", { name: "-0.500" }),
    ).toBeInTheDocument();
    expect(
      within(diversification).getByRole("cell", { name: "0.250" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Период корреляций · 2015-01 — 2024-12."),
    ).toBeInTheDocument();
    fireEvent.change(period, { target: { value: "live" } });
    expect(
      screen.getByText(/Недостаточно общей истории после официального запуска/),
    ).toBeInTheDocument();
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("uses the same aligned combinations for the rebalancing heatmap and summary", async () => {
    rpc.mockReset();
    const first = regional.rows[0];
    const pair = {
      ...first,
      combination: [1, 2],
      count: 2,
      history: ["2001-01", "2024-12"],
    };
    rpc.mockResolvedValue({
      data: {
        regions: {
          USA: {
            ...regional,
            rows: [first, pair, { ...pair, rule: "calendar_12" }],
            rebalancing: {
              periods: { full: pair.history },
              rules: ["calendar_None", "calendar_12"],
              rows: [
                {
                  combination: [1],
                  rule: "calendar_None",
                  deltas: { full: { cagr: 0.02 } },
                },
                {
                  combination: [1, 2],
                  rule: "calendar_None",
                  deltas: { full: { cagr: -0.01 } },
                },
                {
                  combination: [1, 2],
                  rule: "calendar_12",
                  deltas: { full: { cagr: 0.04 } },
                },
              ],
            },
          },
        },
        unavailable: {},
        rules,
      },
      reproducibility: {},
    });
    render(<FactorPortfolioStabilityLab mode="live" />);
    fireEvent.click(screen.getByRole("button", { name: "Рассчитать историю" }));
    await screen.findByRole("button", { name: "Экспорт CSV" });
    fireEvent.change(screen.getByLabelText("Представление"), {
      target: { value: "rebalance" },
    });
    const heatmap = screen.getByRole("img", {
      name: "Чувствительность к ребалансировке",
    });
    expect(JSON.parse(heatmap.getAttribute("data-trace")!)).toMatchObject({
      x: ["Buy & Hold", "Каждый год"],
      z: [
        [2, 2],
        [-1, 4],
      ],
    });
    expect(
      screen.getByRole("heading", {
        name: "Δ CAGR по комбинациям для каждого правила ребалансировки",
      }),
    ).toBeVisible();
    const stats = screen.getByRole("img", { name: "Статистика по правилам" });
    expect(JSON.parse(stats.getAttribute("data-trace")!)).toMatchObject({
      name: "Mean",
      y: [0.005, 0.03],
    });
    expect(screen.queryByLabelText("Единые даты")).not.toBeInTheDocument();
  });

  it("distinguishes disabled Train → Test from a calculation with no complete blocks", async () => {
    rpc.mockReset();
    rpc.mockResolvedValue({
      data: { regions: { USA: regional }, unavailable: {}, rules },
      reproducibility: {},
    });
    render(<FactorPortfolioStabilityLab mode="live" />);
    fireEvent.click(screen.getByRole("button", { name: "Рассчитать историю" }));
    await screen.findByRole("button", { name: "Экспорт CSV" });
    fireEvent.change(screen.getByLabelText("Представление"), {
      target: { value: "train" },
    });
    expect(screen.getByText(/Train → Test выключен/)).toBeInTheDocument();
    expect(
      screen.queryByText(/Нет полных Test-блоков/),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Добавить Expanding Train → Test"));
    fireEvent.click(screen.getByRole("button", { name: "Рассчитать историю" }));
    await screen.findByRole("button", { name: "Экспорт CSV" });
    fireEvent.change(screen.getByLabelText("Представление"), {
      target: { value: "train" },
    });
    expect(screen.getByText(/Нет полных Test-блоков/)).toBeInTheDocument();
    expect(rpc.mock.calls[1][1]).toMatchObject({ train_test: true });
  });

  it("keeps samples usable across changes to commissions", async () => {
    rpc.mockReset();
    rpc.mockResolvedValueOnce({
      data: {
        samples: {
          USA: {
            id: "sample",
            history: ["2000-01", "2024-12"],
            months: 120,
            iterations: 1000,
          },
        },
      },
      reproducibility: {},
    });
    rpc.mockResolvedValueOnce({
      data: { regions: {}, rules },
      reproducibility: {},
    });
    render(<FactorPortfolioStabilityLab mode="live" />);
    fireEvent.click(
      screen.getByRole("button", { name: "Сгенерировать траектории" }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Рассчитать Bootstrap" }),
      ).toBeEnabled(),
    );
    fireEvent.change(screen.getByLabelText("Комиссия за сделку, %"), {
      target: { value: "0.2" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Рассчитать Bootstrap" }),
    );
    await waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
    expect(rpc.mock.calls[1][0]).toBe("factor-bootstrap");
    expect(rpc.mock.calls[1][1]).toMatchObject({
      transaction_fee_rate: 0.002,
      sample_ids: { USA: "sample" },
    });
  });
});

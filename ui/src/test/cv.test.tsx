import { render, screen, cleanup, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { CVConsensusResults } from "../components/CrossFoldConsensus";
import Settings from "../components/Settings";
import { CV_FOLDS, cvHistoryError, minimumCVHistory } from "../lib/cv";
import { requestSchema, requestSchemaFor } from "../lib/validation";
import { runJob } from "../lib/api";
import {
  DEFAULT_REQUEST,
  type ConsensusPortfolio,
  type CVResult,
  type PairedComparison,
} from "../types";
import type { PlotProps } from "../components/Plot";

const plots = vi.hoisted(() => vi.fn());
vi.mock("../components/Plot", () => ({
  default: (props: PlotProps) => {
    plots(props);
    return <div role="img" aria-label={props.title} />;
  },
}));

afterEach(() => {
  cleanup();
  plots.mockClear();
  vi.unstubAllGlobals();
});

it("defaults to four, accepts only supported even K and checks both minimum tables", () => {
  expect(DEFAULT_REQUEST.cv_folds).toBe(4);
  expect(DEFAULT_REQUEST.covariance_method).toBe("nonlinear");
  for (const k of CV_FOLDS) {
    expect(
      requestSchema.safeParse({ ...DEFAULT_REQUEST, cv_folds: k }).success,
    ).toBe(true);
    expect(minimumCVHistory(k)).toBe(k === 2 ? 180 : k * 60);
    expect(minimumCVHistory(k, true)).toBe(k === 2 ? 90 : k * 30);
  }
  for (const k of [0, 1, 3, 5, 19, 21]) {
    expect(
      requestSchema.safeParse({ ...DEFAULT_REQUEST, cv_folds: k }).success,
    ).toBe(false);
  }
});

it("validates history for the requested operation", () => {
  expect(cvHistoryError(DEFAULT_REQUEST, "frontier", 120)).toBeNull();
  expect(cvHistoryError(DEFAULT_REQUEST, "cross-validation", 120)).toContain(
    "240",
  );
  const covariance = {
    ...DEFAULT_REQUEST,
    covariance_method: "cv_linear" as const,
  };
  expect(cvHistoryError(covariance, "frontier", 120)).toBeNull();
  expect(
    cvHistoryError({ ...covariance, cv_folds: 6 }, "frontier", 120),
  ).toContain("180");
  expect(
    cvHistoryError({ ...covariance, cv_folds: 2 }, "cross-validation", 180),
  ).toBeNull();
});

it("allows rolling robustness independently of the selected optimization objective", () => {
  expect(
    requestSchemaFor("rolling-efficiency").safeParse({
      ...DEFAULT_REQUEST,
      objective: "target_return",
      target_return: null,
      user_weights: Object.fromEntries(
        DEFAULT_REQUEST.instrument_ids.map((id) => [
          String(id),
          1 / DEFAULT_REQUEST.instrument_ids.length,
        ]),
      ),
      rolling_window_months: 120,
      rolling_step_months: 12,
    }).success,
  ).toBe(true);
  expect(
    cvHistoryError(
      {
        ...DEFAULT_REQUEST,
        user_weights: { "1": 0.4, "2": 0.3, "3": 0.3 },
      },
      "rolling-efficiency",
      119,
    ),
  ).toContain("120");
});

it("offers only even folds and disables unavailable portfolio folds using actual history", async () => {
  const onChange = vi.fn();
  render(
    <Settings
      value={DEFAULT_REQUEST}
      instruments={[]}
      locked={false}
      onChange={onChange}
      onPreview={vi.fn()}
      observations={180}
      portfolioCV
    />,
  );
  const select = screen.getByLabelText("Число CV-фолдов");
  expect(
    Array.from(select.querySelectorAll("option")).map((o) => Number(o.value)),
  ).toEqual(CV_FOLDS);
  expect(
    Array.from(select.querySelectorAll("option")).map((o) =>
      o.textContent?.trim(),
    ),
  ).toEqual(CV_FOLDS.map(String));
  expect(select.querySelector('option[value="2"]')).not.toBeDisabled();
  expect(select.querySelector('option[value="4"]')).toBeDisabled();
  await userEvent.selectOptions(select, "2");
  expect(onChange.mock.calls[0][0].cv_folds).toBe(2);
});

it("keeps four-fold internal covariance CV available with 120 months", () => {
  render(
    <Settings
      value={{ ...DEFAULT_REQUEST, covariance_method: "cv_linear" }}
      instruments={[]}
      locked={false}
      onChange={vi.fn()}
      onPreview={vi.fn()}
      observations={120}
    />,
  );
  const select = screen.getByLabelText("Число CV-фолдов");
  expect(select.querySelector('option[value="4"]')).not.toBeDisabled();
  expect(select.querySelector('option[value="6"]')).toBeDisabled();
});

it("rejects odd K before submitting an API job", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await expect(
    runJob(
      "frontier",
      { ...DEFAULT_REQUEST, cv_folds: 5 },
      vi.fn(),
      new AbortController().signal,
    ),
  ).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

it("opens and closes the selected fold's calendar-dated chart for either competitor", async () => {
  function encode(wealth: number[]) {
    const bytes = new Uint8Array(wealth.length * 4);
    const view = new DataView(bytes.buffer);
    wealth.forEach((value, i) => view.setFloat32(i * 4, Math.log(value), true));
    return btoa(String.fromCharCode(...bytes));
  }
  function comparison(last: number): PairedComparison {
    return {
      valid_count: 1,
      failed_count: 1,
      requested_comparisons: 2,
      differences: {},
      win_frequencies: {},
      results: [
        {
          fold: 1,
          status: "optimal",
          validation: { start: "2019-12", end: "2020-01", observations: 2 },
          wealth_log_f32: {
            user: encode([1, 1.1, 1.2]),
            optimized: encode([1, 1.3, last]),
          },
        },
        { fold: 2, status: "failed" },
      ],
    };
  }
  const result = {
    assets: ["1", "2"],
    objective: "gmv",
    folds: [],
    validation_competitors: {
      gmv: { train: comparison(1.4), consensus: comparison(1.5) },
    },
  } as unknown as CVResult;
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  render(<CVConsensusResults result={result} instruments={[]} />);
  const button = () => screen.getByRole("button", { name: /График.*Fold 1/ });
  const chart = () => screen.queryByRole("img", { name: /Капитал.*Fold 1/ });
  const chartData = () => (plots.mock.lastCall?.[0] as PlotProps).data;
  expect(screen.getByRole("button", { name: /График.*Fold 2/ })).toBeDisabled();
  expect(chart()).not.toBeInTheDocument();
  await userEvent.click(button());
  expect(chart()).toBeVisible();
  expect(button()).toHaveAttribute("aria-expanded", "true");
  expect(chartData()[0]).toMatchObject({
    name: "Ваш портфель",
    x: ["2019-11", "2019-12", "2020-01"],
    y: [1, expect.closeTo(1.1), expect.closeTo(1.2)],
  });
  expect(chartData()[1]).toMatchObject({
    name: "Train → Validation",
    y: [1, expect.closeTo(1.3), expect.closeTo(1.4)],
  });
  await userEvent.click(button());
  expect(chart()).not.toBeInTheDocument();
  await userEvent.click(button());
  await userEvent.selectOptions(
    screen.getByLabelText("Конкурент на Validation"),
    "consensus",
  );
  expect(chart()).not.toBeInTheDocument();
  await userEvent.click(button());
  expect(chart()).toBeVisible();
  expect(chartData()[1]).toMatchObject({
    name: "Cross-Fold Consensus",
    y: [1, expect.closeTo(1.3), expect.closeTo(1.5)],
  });
  expect(fetch).not.toHaveBeenCalled();
});

it("uses the saved CV objective for both competitors and shows training details only on Train", async () => {
  function report(weights: Record<string, number>): ConsensusPortfolio {
    return {
      evaluation: "retrospective_validation_optimization",
      status: "optimal",
      weights,
      weights_comparison: {
        user: { "1": 1, "2": 0 },
        full_history: null,
        averaged_train: null,
      },
      diagnostics: {},
      regret: null,
      folds: [],
    };
  }
  function comparison(
    cagr: number,
    weights?: Record<string, number>,
  ): PairedComparison {
    const delta = cagr - 0.05;
    return {
      valid_count: 1,
      failed_count: 0,
      requested_comparisons: 1,
      differences: {
        delta_cagr: {
          mean: delta,
          median: delta,
          p5: delta,
          p95: delta,
          minimum: delta,
          maximum: delta,
          valid_count: 1,
        },
        delta_sharpe: {
          mean: 0.15805,
          median: 0.12156,
          p5: -0.36142,
          p95: 0.85381,
          minimum: -0.43982,
          maximum: 0.92449,
          valid_count: 1,
        },
      },
      win_frequencies: {
        higher_cagr: { fraction: Number(delta > 0), denominator: 1 },
      },
      results: [
        {
          fold: 1,
          status: "optimal",
          weights,
          training: {
            start: "1945-05",
            end: "2026-11",
            observations: 979,
          },
          validation: {
            start: "1940-05",
            end: "1945-04",
            observations: 60,
          },
          user: { annualized_cagr: 0.05 },
          optimized: { annualized_cagr: cagr },
        },
      ],
    };
  }
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const gmv = { "1": 0.2, "2": 0.8 };
  const userRisk = { "1": 0.999, "2": 0.001 };
  const result = {
    assets: ["1", "2"],
    objective: "gmv",
    cross_fold_consensus: {
      gmv: report(gmv),
      max_return_at_user_risk: report(userRisk),
    },
    validation_competitors: {
      max_return_at_user_risk: {
        train: comparison(0.06),
        consensus: comparison(0.050012, userRisk),
      },
      gmv: {
        train: comparison(0.08, { "1": 0.3, "2": 0.7 }),
        consensus: comparison(0.03, gmv),
      },
    },
  } as CVResult;
  const { rerender } = render(
    <CVConsensusResults result={result} instruments={[]} />,
  );
  const method = screen.getByLabelText("Конкурент на Validation");
  const comparisonTable = () =>
    within(
      screen.getByRole("table", { name: "Сравнение по Validation-фолдам" }),
    );
  const weightsTable = within(
    screen.getByRole("table", { name: "Сравнение весов Consensus" }),
  );
  expect(method).toHaveValue("train");
  expect(screen.getAllByRole("combobox")).toHaveLength(1);
  expect(screen.getByText("Цель расчёта — GMV")).toBeVisible();
  expect(weightsTable.getByText("20.00%")).toBeVisible();
  expect(comparisonTable().getByText("8.00%")).toBeVisible();
  expect(
    comparisonTable()
      .getAllByRole("columnheader")
      .slice(0, 4)
      .map((header) => header.textContent),
  ).toEqual(["Fold", "Обучение", "Validation", "Веса"]);
  expect(comparisonTable().getByText("1945-05 — 2026-11")).toBeVisible();
  const firstWeight = comparisonTable().getByText("1 30.00%", {
    selector: "small",
  });
  expect(firstWeight).toBeVisible();
  expect(firstWeight.nextElementSibling).toHaveTextContent("2 70.00%");
  await userEvent.selectOptions(method, "consensus");
  expect(comparisonTable().getByText("3.00%")).toBeVisible();
  expect(
    comparisonTable().queryByRole("columnheader", { name: "Обучение" }),
  ).not.toBeInTheDocument();
  expect(
    comparisonTable().queryByRole("columnheader", { name: "Веса" }),
  ).not.toBeInTheDocument();
  expect(screen.queryByText("8.00%")).not.toBeInTheDocument();
  expect(
    screen.getByText(/Целевые веса Consensus в симуляции.*20.00%/),
  ).toBeVisible();
  expect(
    screen.getByText(/Ретроспективная оптимизация на этих же/),
  ).toBeVisible();
  rerender(
    <CVConsensusResults
      result={{ ...result, objective: "max_return_at_user_risk" }}
      instruments={[]}
    />,
  );
  expect(screen.getByText("Цель расчёта — Мой портфель")).toBeVisible();
  expect(method).toHaveValue("consensus");
  expect(
    screen.getByText(/Целевые веса Consensus в симуляции.*99.90%/),
  ).toBeVisible();
  const cagrDelta = screen.getByText("Δ CAGR").closest("tr")!;
  expect(within(cagrDelta).getAllByText("0.00%")).toHaveLength(2);
  const sharpeDelta = screen.getByText("Δ Historical Sharpe").closest("tr")!;
  expect(within(sharpeDelta).getByText("0.16")).toBeVisible();
  expect(within(sharpeDelta).getByText("-0.36 — 0.85")).toBeVisible();
  expect(fetch).not.toHaveBeenCalled();
});

it("switches the active Consensus allocation, fold metrics and comparison without a request", async () => {
  const validation = { start: "2020-01", end: "2024-12", observations: 60 };
  function report(
    weight: number,
    value: number,
    regret: number,
  ): ConsensusPortfolio {
    return {
      evaluation: "retrospective_validation_optimization",
      status: "optimal",
      weights: { "1": weight, "2": 1 - weight },
      weights_comparison: {
        user: null,
        full_history: null,
        averaged_train: null,
      },
      diagnostics: {},
      regret: {
        mean: regret,
        median: regret,
        p5: regret,
        p95: regret,
        minimum: regret,
        maximum: regret,
        standard_deviation: 0,
        rmse: regret,
      },
      mean_metrics: { annualized_cagr: weight / 10 },
      folds: [
        {
          fold: 1,
          validation,
          individual_status: "optimal",
          individual_value: 0.01,
          consensus_value: value,
          regret,
          constraint_satisfied: true,
          realized_metrics: { annualized_cagr: weight / 10 },
        },
      ],
    };
  }
  function comparison(cagr: number): PairedComparison {
    return {
      valid_count: 1,
      failed_count: 0,
      requested_comparisons: 1,
      differences: {},
      win_frequencies: {},
      results: [
        {
          fold: 1,
          validation,
          status: "optimal",
          user: { annualized_cagr: 0.01 },
          optimized: { annualized_cagr: cagr },
        },
      ],
    };
  }
  const result = {
    assets: ["1", "2"],
    objective: "gmv",
    folds: [],
    consensus_aggregations: {
      gmv: {
        mean: report(0.2, 0.023, 0.013),
        rmse: report(0.4, 0.024, 0.014),
        minimax: report(0.6, 0.025, 0.015),
      },
    },
    validation_competitors: {
      gmv: {
        train: comparison(0.07),
        consensus: comparison(0.02),
        rmse: comparison(0.04),
        minimax: comparison(0.06),
      },
    },
  } as unknown as CVResult;
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  render(<CVConsensusResults result={result} instruments={[]} />);
  const aggregation = screen.getByLabelText("Regret Aggregation");
  const table = (name: string) => within(screen.getByRole("table", { name }));
  const weights = table("Сравнение весов Consensus");
  const model = table("Ошибка Consensus по Validation-фолдам");
  const paired = () => table("Сравнение по Validation-фолдам");
  expect(aggregation).toHaveValue("mean");
  expect(
    weights.getByRole("columnheader", { name: "Consensus Mean" }),
  ).toHaveAttribute("aria-current", "true");
  const summary = table("Сравнение методов Regret Aggregation");
  expect(
    within(summary.getByRole("row", { name: /Mean CAGR/ })).getByTitle(
      "Лучший результат",
    ),
  ).toHaveTextContent("6.00%");
  expect(
    plots.mock.calls
      .find(([plot]) => plot.title === "Regret по Validation-фолдам")?.[0]
      .data.map((trace: { name: string }) => trace.name),
  ).toEqual(["Mean", "RMSE", "Minimax"]);
  await userEvent.selectOptions(aggregation, "rmse");
  expect(
    weights.getByRole("columnheader", { name: "Consensus RMSE" }),
  ).toHaveAttribute("aria-current", "true");
  expect(model.getByText("CAGR 4.00%")).toBeVisible();
  expect(paired().getByText("7.00%")).toBeVisible();
  await userEvent.selectOptions(
    screen.getByLabelText("Конкурент на Validation"),
    "consensus",
  );
  expect(paired().getByText("4.00%")).toBeVisible();
  await userEvent.selectOptions(aggregation, "minimax");
  expect(model.getByText("CAGR 6.00%")).toBeVisible();
  expect(paired().getByText("6.00%")).toBeVisible();
  expect(
    weights.getByRole("columnheader", { name: "Consensus Minimax" }),
  ).toHaveAttribute("aria-current", "true");
  expect(fetch).not.toHaveBeenCalled();
});

it("shows the target return field only for the Target Return objective in CV", () => {
  const props = {
    instruments: [],
    locked: false,
    onChange: vi.fn(),
    onPreview: vi.fn(),
    portfolioCV: true,
  };
  const value = {
    ...DEFAULT_REQUEST,
    objective: "gmv" as const,
    target_return: 0.08,
  };
  const label = /Целевая арифметическая доходность/;
  const { rerender } = render(<Settings {...props} value={value} />);
  expect(screen.queryByLabelText(label)).not.toBeInTheDocument();
  rerender(
    <Settings {...props} value={{ ...value, objective: "target_return" }} />,
  );
  expect(screen.getByLabelText(label)).toHaveValue(8);
});

it("shows successful individual results and identifies genuinely unreachable targets", () => {
  const first = {
    fold: 1,
    validation: { start: "2000-01", end: "2004-12", observations: 60 },
    individual_status: "optimal",
    individual_value: 0.002,
    individual_modeled_return: 0.06,
    individual_realized_metrics: { annualized_cagr: 0.045 },
    consensus_value: null,
    regret: null,
    minimum_return: 0.06,
    constraint_satisfied: null,
  };
  const secondPeriod = { start: "2005-01", end: "2009-12", observations: 60 };
  function renderResult(locallyInfeasible: boolean, legacy = false) {
    const report: ConsensusPortfolio = {
      evaluation: "retrospective_validation_optimization",
      status: "infeasible",
      weights: null,
      weights_comparison: {
        user: null,
        full_history: null,
        averaged_train: null,
      },
      regret: null,
      diagnostics:
        locallyInfeasible || legacy ? {} : { maximum_common_return: 0.0556 },
      folds: [
        {
          ...first,
          diagnostic_common_return: locallyInfeasible ? null : 0.0556,
        },
        locallyInfeasible
          ? {
              ...first,
              fold: 2,
              validation: secondPeriod,
              individual_status: "infeasible",
              individual_value: null,
              individual_modeled_return: null,
              individual_realized_metrics: null,
              maximum_individual_return: 0.04,
            }
          : {
              ...first,
              fold: 2,
              validation: secondPeriod,
              diagnostic_common_return: 0.07,
            },
      ].map((fold) =>
        legacy
          ? {
              ...fold,
              individual_modeled_return: null,
              individual_realized_metrics: null,
            }
          : fold,
      ),
    };
    const result = {
      assets: [],
      objective: "target_return",
      folds: [],
      consensus_aggregations: {
        target_return: { mean: report, rmse: report, minimax: report },
      },
    } as unknown as CVResult;
    return <CVConsensusResults result={result} instruments={[]} />;
  }
  const { rerender } = render(renderResult(false));
  const table = within(
    screen.getByRole("table", {
      name: "Ошибка Consensus по Validation-фолдам",
    }),
  );
  const row = (fold: number) =>
    within(table.getByRole("rowheader", { name: String(fold) }).closest("tr")!);
  expect(screen.getByText(/при единых весах — 5.56%/)).toBeVisible();
  expect(row(1).getByText("Цель достижима с отдельными весами")).toBeVisible();
  expect(row(1).getByText(/5.56% · ниже цели/)).toBeVisible();
  expect(row(1).getByText("CAGR 4.50%")).toBeVisible();
  expect(row(1).getAllByRole("cell")[2]).toHaveTextContent(/^—$/);
  expect(row(2).getByText("Цель достижима с отдельными весами")).toBeVisible();
  rerender(renderResult(true));
  expect(row(1).getByText("CAGR 4.50%")).toBeVisible();
  expect(row(2).getByText("Цель недостижима на фолде")).toBeVisible();
  expect(
    row(2).getByText("Максимум на фолде 4.00% / минимум 6.00%"),
  ).toBeVisible();
  expect(row(2).getAllByRole("cell").at(-1)).toHaveTextContent(/^—$/);
  rerender(renderResult(false, true));
  expect(screen.getByText(/Запустите Cross-Validation заново/)).toBeVisible();
  expect(row(1).getAllByRole("cell").at(-1)).toHaveTextContent(/^—$/);
});

it("reports Minimum Shortfall in the existing rows and leaves unreachable Consensus results blank", () => {
  const fold = {
    fold: 1,
    validation: { start: "2020-01", end: "2024-12", observations: 60 },
    individual_status: "optimal",
    individual_value: 0.01,
    consensus_value: 0.02,
    regret: 0.01,
    minimum_return: 0.06,
    adjusted_minimum_return: 0.0554,
    consensus_modeled_return: 0.0554,
    shortfall: 0.0046,
    original_constraint_satisfied: false,
    constraint_satisfied: true,
    realized_metrics: { annualized_cagr: 0.04 },
  };
  const weights_comparison = {
    user: { "1": 0.5, "2": 0.5 },
    full_history: { "1": 0.6, "2": 0.4 },
    averaged_train: { "1": 0.7, "2": 0.3 },
  };
  const shortfall: ConsensusPortfolio = {
    evaluation: "retrospective_validation_optimization",
    status: "optimal",
    weights: { "1": 0.8, "2": 0.2 },
    weights_comparison,
    regret: null,
    diagnostics: {
      constraint_mode: "minimum_shortfall",
      target_folds: 0,
      mean_shortfall: 0.0046,
      max_shortfall: 0.0046,
    },
    folds: [fold],
  };
  const impossible: ConsensusPortfolio = {
    ...shortfall,
    status: "target_unreachable_on_all_folds",
    weights: null,
    diagnostics: {},
    folds: [
      {
        ...fold,
        individual_status: "infeasible",
        individual_value: null,
        consensus_value: null,
        regret: null,
        constraint_satisfied: null,
        realized_metrics: null,
      },
    ],
  };
  function view(report: ConsensusPortfolio) {
    const result = {
      assets: ["1", "2"],
      objective: "target_return",
      folds: [],
      consensus_aggregations: {
        target_return: { mean: report, rmse: report, minimax: report },
      },
    } as unknown as CVResult;
    return <CVConsensusResults result={result} instruments={[]} />;
  }
  const { rerender } = render(view(shortfall));
  const status = () => screen.getByRole("status");
  expect(status()).toHaveTextContent(/Цель достигнута на 0 из 1 фолдов/);
  expect(status()).toHaveTextContent(
    /Среднее отклонение 0.46 п.п., максимальное 0.46 п.п./,
  );
  const table = within(
    screen.getByRole("table", {
      name: "Ошибка Consensus по Validation-фолдам",
    }),
  );
  expect(table.getByText("Цель не достигнута")).toBeVisible();
  expect(table.getByText("Доходность 5.54% / цель 6.00%")).toBeVisible();
  expect(table.getByText("Shortfall 0.46 п.п.")).toBeVisible();
  expect(
    table.getByText("Скорректированное ограничение соблюдено"),
  ).toBeVisible();
  expect(table.getByText("CAGR 4.00%")).toBeVisible();
  rerender(view(impossible));
  expect(status()).toHaveTextContent(
    "Цель недостижима ни на одном Validation-фолде",
  );
  expect(table.queryByText("CAGR 4.00%")).not.toBeInTheDocument();
  const weights = within(
    screen.getByRole("table", { name: "Сравнение весов Consensus" }),
  );
  expect(weights.getByText("60.00%")).toBeVisible();
  expect(weights.getByText("70.00%")).toBeVisible();
});

it("shows both Sharpe denominators and an optimization error on the affected fold", () => {
  const result = {
    assets: ["1", "2"],
    objective: "max_sharpe",
    cross_fold_consensus: {
      max_sharpe: {
        evaluation: "retrospective_validation_optimization",
        status: "sharpe_optimization_error",
        weights: null,
        weights_comparison: {
          user: null,
          full_history: null,
          averaged_train: null,
        },
        diagnostics: {},
        regret: null,
        folds: [
          {
            fold: 1,
            validation: { start: "1944-07", end: "1949-12", observations: 66 },
            individual_status: "optimal",
            individual_value: 0.8,
            consensus_value: 1.0,
            regret: -0.2,
            constraint_satisfied: true,
            individual_sharpe: {
              modeled_volatility: 0.1,
              historical_volatility: 0.08,
              modeled_sharpe: 0.8,
              historical_sharpe: 1,
            },
            optimization_error: "Candidate exceeded the fold maximum.",
          },
        ],
      },
    },
  } as CVResult;
  render(<CVConsensusResults result={result} instruments={[]} />);
  const table = within(
    screen.getByRole("table", {
      name: "Ошибка Consensus по Validation-фолдам",
    }),
  );
  expect(table.getByText("Модельная вол. 10.0000%")).toBeVisible();
  expect(table.getByText("Историческая вол. 8.0000%")).toBeVisible();
  expect(table.getByText("Historical Sharpe 1.0000")).toBeVisible();
  expect(table.getByText("-0.2000")).toBeVisible();
  expect(table.getByText("Candidate exceeded the fold maximum.")).toBeVisible();
});

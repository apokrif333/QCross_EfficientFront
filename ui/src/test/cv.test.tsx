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

afterEach(() => {
  cleanup();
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
  const comparisonTable = within(
    screen.getByRole("table", { name: "Сравнение по Validation-фолдам" }),
  );
  const weightsTable = within(
    screen.getByRole("table", { name: "Сравнение весов Consensus" }),
  );
  expect(method).toHaveValue("train");
  expect(screen.getAllByRole("combobox")).toHaveLength(1);
  expect(screen.getByText("Цель расчёта — GMV")).toBeVisible();
  expect(weightsTable.getByText("20.00%")).toBeVisible();
  expect(comparisonTable.getByText("8.00%")).toBeVisible();
  expect(
    comparisonTable
      .getAllByRole("columnheader")
      .slice(0, 4)
      .map((header) => header.textContent),
  ).toEqual(["Fold", "Обучение", "Validation", "Веса"]);
  expect(comparisonTable.getByText("1945-05 — 2026-11")).toBeVisible();
  const firstWeight = comparisonTable.getByText("1 30.00%", {
    selector: "small",
  });
  expect(firstWeight).toBeVisible();
  expect(firstWeight.nextElementSibling).toHaveTextContent("2 70.00%");
  await userEvent.selectOptions(method, "consensus");
  expect(comparisonTable.getByText("3.00%")).toBeVisible();
  expect(
    comparisonTable.queryByRole("columnheader", { name: "Обучение" }),
  ).not.toBeInTheDocument();
  expect(
    comparisonTable.queryByRole("columnheader", { name: "Веса" }),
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

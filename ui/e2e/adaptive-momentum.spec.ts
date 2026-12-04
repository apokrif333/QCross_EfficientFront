import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import {
  DEFAULT_MARKETS,
  type AdaptiveResult,
  type AnalysisSettings,
  type ExampleResult,
  type MarketsResult,
  type RealResult,
} from "../src/lib/adaptiveMomentum";

test("Adaptive Momentum reuses generated markets and checks the frozen formula", async ({
  page,
}) => {
  const { catalog } = JSON.parse(
    await readFile("public/demo/manifest.json", "utf8"),
  );
  const instrument = catalog.instruments[0] as { id: number; ticker: string };
  const markets: MarketsResult = {
    market_id: "cached-markets",
    config: DEFAULT_MARKETS,
    warmup: 36,
    split_sizes: [6000, 2000, 2000],
    held_out_axes: ["cagr", "base_vol"],
    held_out_paths: 1000,
    reused: false,
  };
  const distribution = {
    mean: 0.08,
    median: 0.07,
    sd: 0.03,
    p5: 0.01,
    p95: 0.13,
    min: -0.02,
    max: 0.2,
  };
  const metrics = { cagr: distribution, drawdown: distribution };
  const strategies = {
    buy_hold: metrics,
    adaptive: metrics,
    static: metrics,
    optimized_static: metrics,
    mom_6: metrics,
  };
  const analysis: Omit<AdaptiveResult, "settings"> = {
    market_id: markets.market_id,
    formula: [11, 0, 1],
    train_best_formula: [11, 0, 1],
    best_fixed: 6,
    best_fixed_feasible: true,
    static_exposure: 0.6418,
    optimized_static: {
      risk_exposure: 0.51,
      train: { cagr: 0.14, drawdown: 0.18 },
      validation: { cagr: 0.13, drawdown: 0.2 },
    },
    test_paths: 2000,
    test: {
      all: { paths: 2000, strategies },
      held_out: { paths: 1000, strategies },
    },
    period_histogram: Array.from({ length: 36 }, (_, i) => i),
    length_heatmap: {
      s: [0, 1],
      vr: [0.5, 1],
      lengths: [
        [11, 6],
        [11, 6],
      ],
    },
    train_floor: 0.12,
    validation_floor: 0.11,
    sensitivity: [
      {
        a: 11,
        b: 0,
        c: 1,
        train_cagr: 0.14,
        train_drawdown: 0.2,
        validation_cagr: 0.13,
        validation_drawdown: 0.19,
        feasible: true,
      },
    ],
  };
  const sample = {
    wealth: [1, 1.08, 1.04],
    metrics: { annualized_cagr: 0.05 },
    commissions: 0,
    taxes: 0,
    turnover: 0.12,
    risk_exposure: 0.5,
  };
  const scenario: ExampleResult = {
    months: [1, 2],
    paths: { buy_hold: sample, adaptive: sample, optimized_static: sample },
    lengths: [11, 6],
    market_type: "iid",
  };
  const dates = Array.from(
    { length: 240 },
    (_, i) =>
      `${1990 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`,
  );
  const windowMetrics = {
    cagr: 0.05,
    volatility: 0.11,
    drawdown: 0.17,
    sharpe: 0.62,
    risk_exposure: 0.6,
  };
  const strategyKeys = [
    "buy_hold",
    "mom_6",
    "adaptive",
    "static",
    "optimized_static",
  ];
  const advantages = {
    cagr_delta: 1.25,
    sharpe_delta: 0.2,
    volatility_reduction: 8,
    drawdown_reduction: 6,
  };
  const benchmarkKeys = strategyKeys.filter((key) => key !== "adaptive");
  const exposure = (key: string, selected: AdaptiveResult) =>
    key === "static"
      ? selected.static_exposure
      : key === "optimized_static"
        ? selected.optimized_static!.risk_exposure
        : windowMetrics.risk_exposure;
  const temporal = (selected: AdaptiveResult) =>
    Object.fromEntries(
      [5, 10, 20].map((years) => {
        const months = years * 12;
        const windows = dates.flatMap((start, i) =>
          i % 12 === 0 && dates[i + months - 1]
            ? [
                {
                  start,
                  end: dates[i + months - 1],
                  strategies: Object.fromEntries(
                    strategyKeys.map((key) => [
                      key,
                      {
                        ...windowMetrics,
                        risk_exposure: exposure(key, selected),
                      },
                    ]),
                  ),
                  advantages: Object.fromEntries(
                    benchmarkKeys.map((key) => [key, advantages]),
                  ),
                },
              ]
            : [],
        );
        const summary = (count: number) =>
          Object.fromEntries(
            benchmarkKeys.map((key) => [
              key,
              Object.fromEntries(
                Object.entries(advantages).map(([metric, value]) => [
                  metric,
                  { ...distribution, mean: value, count, win_share: 1 },
                ]),
              ),
            ]),
          );
        return [
          years,
          {
            windows,
            summaries: {
              rolling: summary(windows.length),
              disjoint: summary(Math.ceil(windows.length / years)),
            },
          },
        ];
      }),
    );
  let generated = 0;
  let reviewed = 0;
  let optimized = 0;
  const completed = new Map<string, AdaptiveResult>();
  const api = "**/api/v1/analytics";
  await page.route(`${api}/catalog`, (route) =>
    route.fulfill({ json: catalog }),
  );
  await page.route(`${api}/data-preview`, (route) => route.abort());
  await page.route(`${api}/adaptive-*`, async (route) => {
    const kind = route.request().url().split("/").at(-1)!;
    const payload = route.request().postDataJSON();
    let data: unknown;
    let action: string;
    let jobId = kind;
    switch (kind) {
      case "adaptive-markets":
        generated += 1;
        expect(payload).toEqual(DEFAULT_MARKETS);
        data = markets;
        action = "markets";
        break;
      case "adaptive-momentum": {
        jobId = `adaptive-momentum-${++optimized}`;
        const { market_id, ...settings } = payload as AnalysisSettings & {
          market_id: string;
        };
        expect(market_id).toEqual(markets.market_id);
        expect(settings.a_max).toBe(24);
        const selected = { ...analysis, settings };
        if (optimized === 2) {
          selected.formula = [12, 0.5, 1];
          selected.static_exposure = 0.6385;
          selected.optimized_static = {
            ...analysis.optimized_static!,
            risk_exposure: 0.42,
          };
        }
        completed.set(jobId, selected);
        data = selected;
        action = "analysis";
        break;
      }
      case "adaptive-momentum-path":
        expect(payload).toEqual({
          analysis_job_id: "adaptive-momentum-1",
          index: 0,
        });
        data = scenario;
        action = "path";
        break;
      default: {
        jobId = `adaptive-momentum-real-${++reviewed}`;
        expect(payload).toEqual({
          analysis_job_id: `adaptive-momentum-${reviewed === 1 ? 1 : 2}`,
          instrument_id: instrument.id,
        });
        // One response deliberately returns the previous optimization.
        const analysisId =
          reviewed === 2 ? "adaptive-momentum-1" : payload.analysis_job_id;
        const selected = completed.get(analysisId)!;
        const historical: RealResult = {
          ...scenario,
          analysis_job_id: analysisId,
          parameters: {
            formula: selected.formula!,
            best_fixed: selected.best_fixed,
            static_exposure: selected.static_exposure,
            optimized_static_exposure: selected.optimized_static!.risk_exposure,
            settings: selected.settings,
          },
          months: dates,
          paths: Object.fromEntries(
            strategyKeys.map((key) => [
              key,
              {
                ...sample,
                wealth: Array.from({ length: 241 }, (_, i) => 1 + i / 240),
                risk_exposure: exposure(key, selected)!,
              },
            ]),
          ),
          lengths: dates.map(() => selected.formula![0]),
          temporal: temporal(selected),
          baseline_month: "1989-12",
          ticker: instrument.ticker,
        };
        data = historical;
        action = "real";
      }
    }
    const result_url = `/api/v1/analytics/jobs/${jobId}/result`;
    await page.route(`**${result_url}`, (result) =>
      result.fulfill({
        json: { result: { adaptive_lab: true, action, data } },
      }),
    );
    await route.fulfill({
      status: 202,
      json: {
        job_id: jobId,
        kind,
        status: "completed",
        timeout_seconds: 1800,
        elapsed_seconds: 0.1,
        result_url,
      },
    });
  });
  await page.goto("/");
  await expect(page.locator(".js-plotly-plot")).toHaveCount(1);
  await page.getByRole("button", { name: "Live", exact: true }).click();
  await page
    .getByRole("button", { name: "Adaptive Momentum Lab", exact: true })
    .click();
  for (const [name, initial] of [
    ["Траектории", "10000"],
    ["Месяцы оценки", "360"],
    ["Random Seed", "42"],
  ]) {
    const input = page.getByRole("spinbutton", { name, exact: true });
    await expect(input).toHaveValue(initial);
    const max = (await input.getAttribute("max"))!;
    await input.fill(max);
    expect(
      await input.evaluate((element: HTMLInputElement) => {
        const style = getComputedStyle(element);
        const context = document.createElement("canvas").getContext("2d")!;
        context.font = `${style.fontSize} ${style.fontFamily}`;
        const valueWidth = context.measureText(element.value).width;
        const availableWidth =
          element.clientWidth -
          parseFloat(style.paddingLeft) -
          parseFloat(style.paddingRight);
        return availableWidth - valueWidth;
      }),
    ).toBeGreaterThan(16); // Space for the native stepper alongside the digits.
    await input.fill(initial);
  }
  const run = page.getByRole("button", { name: "Подобрать формулу" });
  await expect(run).toBeDisabled();
  await page.getByRole("button", { name: "Сгенерировать рынки" }).click();
  await expect(page.getByText(/Train 6000/)).toBeVisible();
  await page.getByLabel("a максимум").fill("24");
  await run.click();
  await expect(page.getByText(/L = round/)).toBeVisible();
  await expect(page.getByText(/51% в рисковом активе/)).toBeVisible();
  const optimizedReport = page.getByRole("table", {
    name: "Optimized Static на Train и Validation",
  });
  await expect(
    optimizedReport.getByRole("row", { name: /Train/ }).getByText("14.00%"),
  ).toBeVisible();
  await expect(
    optimizedReport
      .getByRole("row", { name: /Validation/ })
      .getByText("20.00%"),
  ).toBeVisible();
  await page.getByLabel("Тип рынка").selectOption("held_out");
  await expect(page.getByText(/Net · 1000 траекторий/)).toBeVisible();
  await expect(
    page
      .getByRole("table", { name: "Результаты Adaptive Momentum на Test" })
      .getByRole("rowheader", { name: "Optimized Static" }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("img", { name: "Длина Momentum по S и VR" })
      .locator(".heatmaplayer"),
  ).toBeVisible();
  await page.getByRole("button", { name: "Показать траекторию" }).click();
  await expect(
    page
      .getByRole("table", { name: "Показатели Net · IID" })
      .getByRole("rowheader", { name: "Optimized Static" }),
  ).toBeVisible();
  await page
    .getByLabel("Инструмент исторической проверки")
    .selectOption(String(instrument.id));
  const check = page.getByRole("button", { name: "Проверить формулу" });
  await check.click();
  await expect(
    page.getByRole("table", { name: `Показатели Net · ${instrument.ticker}` }),
  ).toBeVisible();
  const stability = page.getByRole("region", {
    name: "Устойчивость Adaptive Momentum во времени",
  });
  const horizon = stability.getByLabel("Длина интервала");
  const mode = stability.getByLabel("Тип интервалов");
  await expect(horizon).toHaveValue("10");
  await expect(mode).toHaveValue("rolling");
  await expect(
    stability
      .getByRole("table", {
        name: "Сводка преимуществ Adaptive MOM по интервалам",
      })
      .getByRole("row"),
  ).toHaveCount(17);
  const details = stability.getByRole("table", {
    name: "Подробные результаты Adaptive MOM по интервалам",
  });
  await expect(details.getByRole("row")).toHaveCount(56);
  const cagr = stability.getByRole("img", {
    name: "CAGR по интервалам",
    exact: true,
  });
  for (const name of [
    "Buy & Hold",
    "MOM 6",
    "Adaptive MOM",
    "Статический эталон",
    "Optimized Static",
  ])
    await expect(cagr.getByText(name, { exact: true })).toBeVisible();
  const chartMetric = stability.getByLabel("Показатель на графике");
  await expect(chartMetric).toHaveValue("cagr");
  await expect(chartMetric.getByRole("option")).toHaveCount(9);
  const chart = stability.locator('.plot-wrap[role="img"]');
  await expect(chart).toHaveCount(1);
  await chartMetric.selectOption("volatility");
  await expect(chart).toHaveAttribute(
    "aria-label",
    "Годовая волатильность по интервалам",
  );
  await chartMetric.selectOption("cagr_delta");
  const delta = stability.getByRole("img", {
    name: "Δ CAGR по интервалам",
    exact: true,
  });
  await expect(
    delta.getByText("Статический эталон", { exact: true }),
  ).toBeVisible();
  await expect(delta.getByText("Adaptive MOM", { exact: true })).toHaveCount(0);
  await expect(
    delta.getByText("Optimized Static", { exact: true }),
  ).toBeVisible();
  await expect(chart).toHaveCount(1);
  await expect(details.getByText("1991-01 — 2000-12").first()).toBeVisible();
  await mode.selectOption("disjoint");
  await expect(details.getByRole("row")).toHaveCount(11);
  await expect(details.getByText("2000-01 — 2009-12").first()).toBeVisible();
  await horizon.selectOption("20");
  await expect(chartMetric).toHaveValue("cagr_delta");
  await expect(details.getByRole("row")).toHaveCount(6);
  const inputs = [
    ["Комиссия за сделку, %", "0.3", "0.2"],
    ["Налог на прирост капитала, %", "11", "10"],
    ["Доходность защиты, % годовых", "4", "3"],
    ["Допустимая потеря CAGR, п. п.", "3", "2"],
  ] as const;
  for (const [label, changed] of inputs) {
    const input = page.getByRole("spinbutton", { name: label, exact: true });
    const original = await input.inputValue();
    await input.fill(changed);
    await expect(check).toBeDisabled();
    await expect(stability).toHaveCount(0);
    await input.fill(original);
    await expect(check).toBeEnabled();
  }
  for (const [label, , updated] of inputs)
    await page
      .getByRole("spinbutton", { name: label, exact: true })
      .fill(updated);
  await expect(check).toBeDisabled();
  expect(reviewed).toBe(1);
  await run.click();
  await expect(page.getByText(/42% в рисковом активе/)).toBeVisible();
  await expect(stability).toHaveCount(0);
  await check.click();
  await expect(page.getByRole("alert")).toContainText(
    "данные другой оптимизации",
  );
  await expect(stability).toHaveCount(0);
  await check.click();
  const parameters = page.getByRole("region", {
    name: "Параметры исторической проверки",
  });
  for (const value of [
    "adaptive-momentum-2",
    "a = 12, b = 0.5, c = 1",
    "Fixed MOM 6",
    "Static 63.85%",
    "Optimized Static 42.00%",
    "Комиссия за сделку 0.20%",
    "Налог на прирост капитала 10.00%",
    "Доходность защиты 3.00%",
    "Допустимая потеря CAGR при подборе 2.00",
  ])
    await expect(parameters).toContainText(value);
  await expect(
    details.getByRole("row", { name: /Optimized Static/ }).first(),
  ).toContainText("42.00%");
  await expect(
    details.getByRole("row", { name: /Статический эталон/ }).first(),
  ).toContainText("63.85%");
  expect(generated).toBe(1);
  expect(optimized).toBe(2);
  expect(reviewed).toBe(3);
});

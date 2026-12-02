import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import {
  DEFAULT_MARKETS,
  type AdaptiveResult,
  type AnalysisSettings,
  type ExampleResult,
  type MarketsResult,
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
    mom_6: metrics,
  };
  const analysis: Omit<AdaptiveResult, "settings"> = {
    market_id: markets.market_id,
    formula: [11, 0, 1],
    train_best_formula: [11, 0, 1],
    best_fixed: 6,
    best_fixed_feasible: true,
    static_exposure: 0.6,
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
    paths: { buy_hold: sample, adaptive: sample },
    lengths: [11, 6],
    market_type: "iid",
  };
  let generated = 0;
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
    switch (kind) {
      case "adaptive-markets":
        generated += 1;
        expect(payload).toEqual(DEFAULT_MARKETS);
        data = markets;
        action = "markets";
        break;
      case "adaptive-momentum": {
        const { market_id, ...settings } = payload as AnalysisSettings & {
          market_id: string;
        };
        expect(market_id).toEqual(markets.market_id);
        expect(settings.a_max).toBe(24);
        data = { ...analysis, settings };
        action = "analysis";
        break;
      }
      case "adaptive-momentum-path":
        expect(payload).toEqual({
          analysis_job_id: "adaptive-momentum",
          index: 0,
        });
        data = scenario;
        action = "path";
        break;
      default:
        expect(payload).toEqual({
          analysis_job_id: "adaptive-momentum",
          instrument_id: instrument.id,
        });
        data = {
          ...scenario,
          months: ["1990-01", "1990-02"],
          baseline_month: "1989-12",
          ticker: instrument.ticker,
        };
        action = "real";
    }
    const result_url = `/api/v1/analytics/jobs/${kind}/result`;
    await page.route(`**${result_url}`, (result) =>
      result.fulfill({
        json: { result: { adaptive_lab: true, action, data } },
      }),
    );
    await route.fulfill({
      status: 202,
      json: {
        job_id: kind,
        kind,
        status: "completed",
        timeout_seconds: 1800,
        elapsed_seconds: 0.1,
        result_url,
      },
    });
  });
  await page.goto("/");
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
  await page.getByLabel("Тип рынка").selectOption("held_out");
  await expect(page.getByText(/Net · 1000 траекторий/)).toBeVisible();
  await expect(
    page
      .getByRole("img", { name: "Длина Momentum по S и VR" })
      .locator(".heatmaplayer"),
  ).toBeVisible();
  await page.getByRole("button", { name: "Показать траекторию" }).click();
  await expect(
    page.getByRole("table", { name: "Показатели Net · IID" }),
  ).toBeVisible();
  await page
    .getByLabel("Инструмент исторической проверки")
    .selectOption(String(instrument.id));
  await page.getByRole("button", { name: "Проверить формулу" }).click();
  await expect(
    page.getByRole("table", { name: `Показатели Net · ${instrument.ticker}` }),
  ).toBeVisible();
  expect(generated).toBe(1);
});

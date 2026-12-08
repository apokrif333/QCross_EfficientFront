import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";

test("one-sided CV overview and controls render on desktop and mobile", async ({
  page,
}, testInfo) => {
  await page.route("**/api/**", (route) => route.abort());
  await page.goto("/");
  await expect(
    page.getByRole("combobox", { name: "Метод ковариации", exact: true }),
  ).toHaveValue("nonlinear");
  await page
    .getByRole("combobox", { name: "Метод в Demo", exact: true })
    .selectOption("sample");
  await page
    .getByRole("button", { name: "Cross-validation", exact: true })
    .click();
  await expect(
    page.getByText(/Двунаправленная односторонняя блочная CV/),
  ).toBeVisible();
  await expect(
    page.getByText(/Ретроспективные расстояния до границы/),
  ).toHaveCount(0);
  await expect(
    page.getByRole("columnheader", { name: "Train CAGR / vol / DD" }),
  ).toHaveCount(0);
  await expect(page.getByLabel("Число CV-фолдов")).toHaveValue("4");
  await expect(
    page.getByRole("heading", {
      name: "Bidirectional One-Sided Block Cross-Validation",
    }),
  ).toBeVisible();
  await expect(page.locator(".barlayer .point").first()).toBeVisible();
  await expect(
    page.getByLabel("Число CV-фолдов").locator("option"),
  ).toHaveCount(10);
  await page.screenshot({
    path: testInfo.outputPath("one-sided-cv-desktop.png"),
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator(".settings-shell>summary").click();
  await expect(page.locator(".barlayer .point").first()).toBeVisible();
  await expect
    .poll(() =>
      page
        .locator(".plot-wrap .main-svg")
        .first()
        .evaluate((el) => el.getBoundingClientRect().width),
    )
    .toBeLessThan(365);
  await page.screenshot({
    path: testInfo.outputPath("one-sided-cv-mobile.png"),
    fullPage: true,
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});

test("CV switches Consensus aggregations and renders the selected fold's wealth", async ({
  page,
}) => {
  const manifest = JSON.parse(
    await readFile("public/demo/manifest.json", "utf8"),
  );
  const result = JSON.parse(
    await readFile("public/demo/cross-validation.json", "utf8"),
  );
  const fold = result.folds[0];
  function wealth(monthlyReturn: number) {
    const bytes = Buffer.alloc(4 * (fold.validation.observations + 1));
    for (let i = 0; i <= fold.validation.observations; i++) {
      bytes.writeFloatLE(i * Math.log1p(monthlyReturn), 4 * i);
    }
    return bytes.toString("base64");
  }
  function comparison(monthlyReturn: number) {
    return {
      valid_count: 1,
      failed_count: 0,
      requested_comparisons: 1,
      differences: {},
      win_frequencies: {},
      results: [
        {
          fold: fold.fold,
          status: "optimal",
          training: fold.training,
          validation: fold.validation,
          weights: fold.weights,
          user: { annualized_cagr: 0.06 },
          optimized: {
            annualized_cagr: Math.expm1(12 * Math.log1p(monthlyReturn)),
          },
          wealth_log_f32: {
            user: wealth(0.005),
            optimized: wealth(monthlyReturn),
          },
        },
      ],
    };
  }
  result.validation_competitors = {
    [result.objective]: {
      train: comparison(0.006),
      consensus: comparison(0.007),
      rmse: comparison(0.008),
      minimax: comparison(0.009),
    },
  };
  function report(regret: number) {
    return {
      evaluation: "retrospective_validation_optimization",
      status: "optimal",
      weights: fold.weights,
      weights_comparison: {
        user: null,
        full_history: null,
        averaged_train: null,
      },
      diagnostics: {},
      regret: { mean: regret },
      folds: [
        {
          fold: fold.fold,
          validation: fold.validation,
          individual_status: "optimal",
          individual_value: 0.01,
          consensus_value: 0.01 + regret,
          regret,
          constraint_satisfied: true,
        },
      ],
    };
  }
  result.consensus_aggregations = {
    [result.objective]: {
      mean: report(0.001),
      rmse: report(0.002),
      minimax: report(0.003),
    },
  };
  await page.route("**/api/**", (route) => route.abort());
  await page.goto("/");
  await expect(page.locator(".js-plotly-plot")).toHaveCount(1);
  await page.locator("input[type=file]").setInputFiles({
    name: "cv-wealth.json",
    mimeType: "application/json",
    buffer: Buffer.from(
      JSON.stringify({
        schema: "qcross-portfolio-lab/v1",
        created_at: "test",
        instruments: manifest.catalog.instruments,
        calculations: [
          {
            id: "cv-wealth",
            kind: "cross-validation",
            origin: "demo",
            created_at: "test",
            request: result.reproducibility.api_request,
            result,
          },
        ],
      }),
    ),
  });
  await expect(page.getByText(/Снимок загружен локально/)).toBeVisible();
  await expect(page.getByLabel("Метод в снимке")).toHaveValue("sample");
  await page
    .getByRole("button", { name: "Cross-validation", exact: true })
    .click();
  const table = page.getByRole("table", {
    name: "Сравнение по Validation-фолдам",
  });
  const toggle = table.getByRole("button", { name: /График капитала/ });
  const chart = table.getByRole("img", { name: /Капитал на Validation/ });
  const curves = chart.locator(".scatterlayer .js-line");
  await toggle.click({ timeout: 20000 });
  await expect(curves).toHaveCount(2);
  await expect(
    chart.getByText("Train → Validation", { exact: true }),
  ).toBeVisible();
  await toggle.click();
  await expect(chart).toHaveCount(0);
  await page.getByLabel("Конкурент на Validation").selectOption("consensus");
  await toggle.click();
  await expect(curves).toHaveCount(2);
  await expect(
    chart.getByText("Cross-Fold Consensus", { exact: true }),
  ).toBeVisible();
  const finalWealth = () =>
    chart
      .locator(".js-plotly-plot")
      .evaluate((element) =>
        (element as HTMLElement & { data: { y: number[] }[] }).data[1].y.at(-1),
      );
  const meanWealth = await finalWealth();
  const aggregation = page.getByRole("combobox", { name: "Regret Aggregation" });
  await expect(aggregation).toHaveValue("mean");
  await expect(
    page
      .getByRole("img", { name: "Regret по Validation-фолдам" })
      .locator(".legendtext"),
  ).toHaveText(["Mean", "RMSE", "Minimax"]);
  await aggregation.selectOption("rmse");
  await expect(chart).toHaveCount(0);
  await toggle.click();
  await expect(curves).toHaveCount(2);
  expect(await finalWealth()).toBeGreaterThan(meanWealth!);
  await aggregation.selectOption("minimax");
  await expect(
    page.getByRole("columnheader", { name: "Consensus Minimax" }),
  ).toHaveAttribute("aria-current", "true");
});

import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { ANNUAL_TAX_METHODOLOGY } from "../src/lib/snapshot";
import type { DownsideSensitivity, DownsideStrategy, Job } from "../src/types";
import {
  clickGenerateBootstrapSamples,
  mockBootstrapSamples,
  sampleId,
} from "./bootstrap-samples";

test("Bootstrap requests TV sensitivity on the completed Validation sample", async ({
  page,
}) => {
  const [manifest, result] = await Promise.all(
    ["manifest", "bootstrap"].map(async (name) =>
      JSON.parse(await readFile(`public/demo/${name}.json`, "utf8")),
    ),
  );
  const [first, second] = result.assets;
  const request = {
    ...result.reproducibility.api_request,
    user_weights: { [first]: 0.7, [second]: 0.3 },
    portfolio_controls: {
      mode: "downside_vol",
      hedge_weights: { [second]: 1 },
      downside_vol: {
        tv_mode: "per_asset",
        destination: "remaining",
        target_annual: 0.05,
        lookback_months: 12,
      },
    },
  };
  result.reproducibility.api_request = request;
  result.reproducibility.tax_methodology = ANNUAL_TAX_METHODOLOGY;
  result.validation_sample_fingerprint = "a".repeat(64);
  const stats = {
    net: { cagr: 0.045, drawdown: 0.08, volatility: 0.07 },
    gross: { cagr: 0.06, drawdown: 0.08, volatility: 0.07 },
  };
  const strategies: DownsideStrategy[] = [
    "portfolio",
    "per_asset_hedge",
    "per_asset_remaining",
  ];
  const downside_sensitivity: DownsideSensitivity = {
    scope: "bootstrap_validation",
    iterations: 100,
    validation_sample_fingerprint: result.validation_sample_fingerprint,
    target_annual: 0.05,
    lookback_months: 12,
    passive: stats,
    optimized: { ...stats, objective: "gmv" },
    points: strategies.flatMap((strategy) => [
      { ...stats, strategy, target_annual: 0.05, lookback_months: 6 },
      { ...stats, strategy, target_annual: 0.05, lookback_months: 12 },
      { ...stats, strategy, target_annual: 0.075, lookback_months: 12 },
    ]),
  };
  const bootstrap: Job = {
    job_id: "tv-bootstrap",
    kind: "bootstrap",
    status: "completed",
    elapsed_seconds: 1,
    timeout_seconds: 30,
    error: null,
    status_url: "/api/v1/analytics/jobs/tv-bootstrap",
    result_url: "/api/v1/analytics/jobs/tv-bootstrap/result",
    bootstrap_downside_sensitivity_available: true,
  };
  const sensitivity: Job = {
    ...bootstrap,
    job_id: "tv-sensitivity",
    kind: "bootstrap-downside-sensitivity",
    status_url: "/api/v1/analytics/jobs/tv-sensitivity",
    result_url: "/api/v1/analytics/jobs/tv-sensitivity/result",
  };
  await page.route("**/api/v1/analytics/catalog", (route) =>
    route.fulfill({ json: manifest.catalog }),
  );
  await page.route("**/api/v1/analytics/data-preview", (route) =>
    route.fulfill({ json: { period: result.period, warnings: [] } }),
  );
  await mockBootstrapSamples(page, result.period);
  await page.route("**/api/v1/analytics/bootstrap-analysis", (route) => {
    expect(route.request().postDataJSON().sample_id).toBe(sampleId);
    return route.fulfill({ status: 202, json: bootstrap });
  });
  await page.route(`**${bootstrap.result_url}`, (route) =>
    route.fulfill({ json: { ...bootstrap, result } }),
  );
  await page.route(
    "**/api/v1/analytics/bootstrap-downside-sensitivity",
    (route) => {
      expect(route.request().postDataJSON()).toEqual({
        bootstrap_job_id: bootstrap.job_id,
      });
      return route.fulfill({ status: 202, json: sensitivity });
    },
  );
  await page.route(`**${sensitivity.result_url}`, (route) =>
    route.fulfill({
      json: {
        ...sensitivity,
        result: {
          downside_sensitivity,
          reproducibility: result.reproducibility,
        },
      },
    }),
  );

  await page.goto("/");
  await expect(page.locator(".js-plotly-plot")).toHaveCount(1);
  await page.locator("input[type=file]").setInputFiles({
    name: "bootstrap-tv.json",
    mimeType: "application/json",
    buffer: Buffer.from(
      JSON.stringify({
        schema: "qcross-portfolio-lab/v1",
        created_at: "test",
        instruments: manifest.catalog.instruments,
        calculations: [
          {
            id: "bootstrap-tv",
            kind: "bootstrap",
            origin: "demo",
            created_at: "test",
            request,
            result,
          },
        ],
      }),
    ),
  });
  await expect(page.getByText(/Снимок загружен локально/)).toBeVisible();
  await page.getByRole("button", { name: "Live", exact: true }).click();
  await page.getByRole("button", { name: "Bootstrap", exact: true }).click();
  await clickGenerateBootstrapSamples(page);
  await page.getByRole("button", { name: "Run Bootstrap Analysis" }).click();
  await page
    .getByRole("button", {
      name: "Рассчитать чувствительность Target Volatility",
    })
    .click();
  const chart = page.getByRole("img", {
    name: "Чувствительность Target Volatility",
  });
  await expect(chart.locator(".legend .traces")).toHaveCount(5);
  await expect(
    chart.getByText("Per-Asset TV → Remaining Assets"),
  ).toBeVisible();
  await expect(chart.getByText("Efficient Frontier · gmv")).toBeVisible();
  await page.getByLabel("Изменяемый параметр TV").selectOption("target_annual");
  await expect(chart.locator(".xtitle")).toHaveText(
    "Целевая downside volatility",
  );
});

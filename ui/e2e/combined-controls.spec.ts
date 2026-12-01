import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import {
  clickGenerateBootstrapSamples,
  mockBootstrapSamples,
  sampleId,
} from "./bootstrap-samples";

test("Demo shows combined wealth, CV pairs and Bootstrap sensitivity", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByLabel("Пример Demo").selectOption("combined");
  const settings = page.getByRole("region", {
    name: "Управление портфелем (Satellite)",
  });
  await expect(
    settings.getByRole("combobox", { name: "Режим", exact: true }),
  ).toHaveValue("trend_tv");
  await expect(
    settings.getByRole("combobox", { name: "Режим TV" }),
  ).toHaveValue("per_asset");
  await expect(settings.getByLabel("Период TV, месяцев")).toHaveValue("3");
  await expect(
    settings.getByLabel("Целевая downside volatility, %"),
  ).toHaveValue("10");
  await expect(
    settings.getByRole("combobox", { name: "Общий индикатор" }),
  ).toHaveCount(0);
  await expect(
    settings.getByRole("combobox", { name: "VTI", exact: true }),
  ).toHaveValue("momentum");
  await expect(
    settings.getByRole("combobox", { name: "GLD", exact: true }),
  ).toHaveValue("momentum");
  const trendPeriods = settings.getByRole("spinbutton", {
    name: "Период, месяцев",
    exact: true,
  });
  await expect(trendPeriods).toHaveCount(2);
  await expect(trendPeriods.first()).toHaveValue("10");
  await expect(trendPeriods.last()).toHaveValue("10");
  const rolling = page.getByRole("img", {
    name: "Скользящая будущая доходность после комиссий и налогов",
  });
  await expect(
    rolling.getByText("Ваш портфель под управлением", { exact: true }),
  ).toBeVisible();
  await expect(
    rolling.getByText("Ваш пассивный портфель", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Динамические веса · Satellite 100%"),
  ).toBeVisible();
  await expect(
    page.getByRole("img", { name: "Целевые доли Core и Satellite" }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("table", { name: "Результаты четырёх стратегий" })
      .getByRole("row"),
  ).toHaveCount(5);
  await page
    .getByRole("button", { name: "Cross-validation", exact: true })
    .click();
  await expect(
    page.getByRole("table", {
      name: "Парные разницы комбинированной стратегии",
    }),
  ).toHaveCount(2);
  await page.getByRole("button", { name: "Bootstrap", exact: true }).click();
  await expect(
    page.getByRole("table", { name: "Результаты четырёх стратегий" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("table", {
      name: "Парные разницы комбинированной стратегии",
    }),
  ).toHaveCount(0);
  await page
    .getByLabel("Изменяемый параметр Trend + TV")
    .selectOption("tv_lookback");
  const sensitivity = page.getByRole("img", {
    name: "Чувствительность Trend Following + TV",
  });
  await expect(sensitivity.locator(".xtitle")).toHaveText("Период TV, месяцев");
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "Сохранить JSON" }).click();
  const localPath = await (await downloaded).path();
  await page.locator("input[type=file]").setInputFiles(localPath);
  await expect(page.getByText(/Снимок загружен локально/)).toBeVisible();
  await page.getByRole("button", { name: "Bootstrap", exact: true }).click();
  await expect(sensitivity).toBeVisible();

  const manifest = JSON.parse(
    await readFile("public/demo/manifest.json", "utf8"),
  );
  const { combined_sensitivity, ...result } = JSON.parse(
    await readFile("public/demo/bootstrap-trend-tv.json", "utf8"),
  );
  const job = {
    job_id: "combined-demo-replay",
    status: "completed",
    kind: "bootstrap",
    timeout_seconds: 300,
    elapsed_seconds: 1,
    error: null,
    status_url: "/api/v1/analytics/jobs/combined-demo-replay",
    result_url: "/api/v1/analytics/jobs/combined-demo-replay/result",
    bootstrap_combined_sensitivity_available: true,
  };
  const sensitivityJob = {
    ...job,
    job_id: "combined-demo-sensitivity",
    kind: "bootstrap-combined-sensitivity",
    result_url: "/api/v1/analytics/jobs/combined-demo-sensitivity/result",
  };
  await page.route("**/api/v1/analytics/catalog", (route) =>
    route.fulfill({ json: manifest.catalog }),
  );
  await page.route("**/api/v1/analytics/data-preview", (route) =>
    route.fulfill({ json: { period: result.period, warnings: [] } }),
  );
  await mockBootstrapSamples(page, result.period);
  await page.route("**/api/v1/analytics/bootstrap-analysis", (route) => {
    const body = route.request().postDataJSON();
    expect(body.portfolio_controls.mode).toBe("trend_tv");
    expect(body.portfolio_controls.satellite_share).toBe(0.5);
    expect(body.sample_id).toBe(sampleId);
    result.reproducibility.api_request = {
      ...result.reproducibility.api_request,
      portfolio_controls: body.portfolio_controls,
    };
    return route.fulfill({ status: 202, json: job });
  });
  await page.route(`**${job.result_url}`, (route) =>
    route.fulfill({ json: { ...job, result } }),
  );
  await page.route(
    "**/api/v1/analytics/bootstrap-combined-sensitivity",
    (route) => {
      expect(route.request().postDataJSON()).toEqual({
        bootstrap_job_id: job.job_id,
      });
      return route.fulfill({ status: 202, json: sensitivityJob });
    },
  );
  await page.route(`**${sensitivityJob.result_url}`, (route) =>
    route.fulfill({
      json: {
        ...sensitivityJob,
        result: {
          combined_sensitivity,
          reproducibility: result.reproducibility,
        },
      },
    }),
  );
  await page.getByRole("button", { name: "Live", exact: true }).click();
  await clickGenerateBootstrapSamples(page);
  const satellite = page.getByRole("slider", { name: /Satellite/ });
  await expect(satellite).toHaveValue("100");
  await satellite.fill("50");
  const stale = page.getByText(
    /На экране расчёт с Satellite 100%. Сейчас выбрано 50%/,
  );
  await expect(stale).toBeVisible();
  await page.getByRole("button", { name: "Run Bootstrap Analysis" }).click();
  await expect(stale).toHaveCount(0);
  await page
    .getByRole("button", {
      name: "Рассчитать чувствительность Trend Following + TV",
      exact: true,
    })
    .click();
  await expect(sensitivity).toBeVisible();
});

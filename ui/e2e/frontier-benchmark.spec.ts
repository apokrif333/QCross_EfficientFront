import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";

test("Benchmark switches on an existing Frontier and survives snapshot export", async ({
  page,
}) => {
  const manifest = JSON.parse(
    await readFile("public/demo/manifest.json", "utf8"),
  );
  const result = JSON.parse(
    await readFile("public/demo/frontier-trend-tv.json", "utf8"),
  );
  const request = result.reproducibility.api_request;
  const instruments = manifest.catalog.instruments;
  const [a, b] = instruments;
  const snapshot = {
    schema: "qcross-portfolio-lab/v1",
    created_at: "test",
    instruments,
    calculations: [
      {
        id: "existing",
        kind: "frontier",
        request,
        result,
        origin: "demo",
        created_at: "test",
      },
    ],
  };
  const months = result.portfolio_controls.months.slice(-24);
  let calls = 0;
  let optimizations = 0;
  await page.route("**/api/v1/analytics/catalog", (route) =>
    route.fulfill({ json: manifest.catalog }),
  );
  await page.route("**/api/v1/analytics/data-preview", (route) =>
    route.fulfill({ json: { period: result.period, warnings: [] } }),
  );
  await page.route("**/api/v1/analytics/frontier", (route) => {
    optimizations++;
    return route.abort();
  });
  await page.route("**/api/v1/analytics/frontier-benchmark", (route) => {
    calls++;
    const query = route.request().postDataJSON();
    expect(query.start_month).toBe(result.period.start);
    expect(query.end_month).toBe(result.period.end);
    return route.fulfill({
      json: {
        request: query,
        ticker: instruments.find(
          (i: { id: number }) => i.id === query.instrument_id,
        ).ticker,
        series_id: 1,
        months,
        gross: months.map(() => 0.01),
        net: months.map(() => 0.01),
      },
    });
  });
  await page.goto("/");
  await expect(page.locator(".js-plotly-plot")).toHaveCount(1);
  const file = page.locator("input[type=file]");
  await file.setInputFiles({
    name: "frontier.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(snapshot)),
  });
  await expect(page.getByText(/Снимок загружен/)).toBeVisible();
  await page.getByRole("button", { name: "Live", exact: true }).click();
  await page.getByRole("button", { name: "Frontier", exact: true }).click();
  const selector = page.getByRole("combobox", {
    name: "Benchmark",
    exact: true,
  });
  await expect(selector).toHaveValue("");
  const annual = page.getByRole("table", {
    name: "Доходность по календарным годам",
  });
  await expect(annual.getByRole("columnheader")).toHaveCount(2);
  await selector.selectOption(String(a.id));
  await expect(
    annual.getByRole("columnheader", {
      name: `Доходность Benchmark · ${a.ticker}`,
    }),
  ).toBeVisible();
  await selector.selectOption(String(b.id));
  await expect(
    annual.getByRole("columnheader", {
      name: `Доходность Benchmark · ${b.ticker}`,
    }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("img", { name: /^Капитал:/ })
      .getByText(`Benchmark · ${b.ticker}`, { exact: true }),
  ).toBeVisible();
  expect(calls).toBe(2);
  expect(optimizations).toBe(0);
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "Сохранить JSON" }).click();
  await file.setInputFiles((await (await downloaded).path())!);
  await page.getByRole("button", { name: "Frontier", exact: true }).click();
  await expect(selector).toHaveValue(String(b.id));
  await expect(
    annual.getByRole("columnheader", {
      name: `Доходность Benchmark · ${b.ticker}`,
    }),
  ).toBeVisible();
  expect(calls).toBe(2);
});

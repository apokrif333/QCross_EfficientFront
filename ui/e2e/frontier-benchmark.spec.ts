import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";

test("Benchmark switches on an existing Frontier and survives snapshot export", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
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
  const annual = page.getByRole("region", {
    name: "Доходность по календарным годам",
  });
  const groups = annual.getByRole("table");
  await expect(groups).toHaveCount(3);
  await expect(annual.getByRole("columnheader")).toHaveCount(6);
  await selector.selectOption(String(a.id));
  await expect(
    annual.getByRole("columnheader", {
      name: `Доходность Benchmark · ${a.ticker}`,
    }),
  ).toHaveCount(3);
  await selector.selectOption(String(b.id));
  await expect(
    annual.getByRole("columnheader", {
      name: `Доходность Benchmark · ${b.ticker}`,
    }),
  ).toHaveCount(3);
  const years = [
    ...new Set<string>(
      result.portfolio_controls.months.map((month: string) =>
        month.slice(0, 4),
      ),
    ),
  ].reverse();
  const renderedYears = () => annual.getByRole("rowheader").allTextContents();
  expect((await renderedYears()).map((label) => label.slice(0, 4))).toEqual(
    years,
  );
  const desktopHeight = (await annual.boundingBox())!.height;
  expect(desktopHeight).toBeLessThan(430);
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
  ).toHaveCount(3);
  expect(calls).toBe(2);

  const columnValues = (column: number) =>
    annual
      .locator("tbody tr")
      .evaluateAll(
        (rows, index) =>
          rows.map((row) => row.children[index].textContent?.trim() ?? ""),
        column,
      );
  const assertSort = async (
    label: string,
    column: number,
    ascending: boolean,
  ) => {
    await annual
      .getByRole("button", { name: label, exact: true })
      .last()
      .click();
    const values = await columnValues(column);
    const available = values.filter((value) => value !== "—").map(parseFloat);
    expect(available.length).toBeGreaterThan(1);
    expect(available).toEqual(
      [...available].sort((a, b) => (ascending ? a - b : b - a)),
    );
    expect(values.slice(available.length)).toEqual(
      Array(values.length - available.length).fill("—"),
    );
    await expect(
      annual.locator(
        `th[aria-sort="${ascending ? "ascending" : "descending"}"]`,
      ),
    ).toHaveCount(3);
  };
  await assertSort("Доходность управляемого портфеля", 2, false);
  await assertSort("Доходность управляемого портфеля", 2, true);
  await assertSort(`Доходность Benchmark · ${b.ticker}`, 1, false);
  await assertSort("Портфель − Benchmark, п. п.", 3, false);
  await assertSort("Год", 0, false);
  await expect(
    groups.first().getByRole("columnheader", { name: "Год" }),
  ).toHaveCSS("background-color", "rgb(36, 73, 84)");

  await page.setViewportSize({ width: 1080, height: 900 });
  await expect(groups).toHaveCount(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(groups).toHaveCount(1);
  expect((await renderedYears()).map((label) => label.slice(0, 4))).toEqual(
    years,
  );
  const mobileGroup = groups.first().locator("..");
  expect(
    await mobileGroup.evaluate((element) => element.scrollWidth),
  ).toBeLessThanOrEqual(
    await mobileGroup.evaluate((element) => element.clientWidth),
  );
});

import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import type { RefreshPriority } from "../src/lib/api";

test("shows refresh progress while the site and its labs open", async ({
  page,
}) => {
  let triggers = 0;
  let published = false;
  await page.route("**/api/v1/returns-refresh", (route) => {
    if (route.request().method() === "POST") triggers++;
    return route.fulfill({
      json: {
        state: published ? "current" : "updating",
        target_month: "2026-11",
        latest_month: published ? "2026-11" : "2026-10",
        latest_published_inflation_month: published ? "2026-10" : "2026-09",
        missing_instruments: published ? 0 : 1,
        total_pairs: 1,
        processed_pairs: published ? 1 : 0,
        updated_instruments: published ? 1 : 0,
        extended_instruments: published ? 1 : 0,
        historical_observations_added: published ? 1476 : 0,
        extensions: published
          ? [
              {
                ticker: "VTI",
                currency: "CAD",
                previous_start_date: "1973-01-31",
                new_start_date: "1850-01-31",
                added_observations: 1476,
              },
            ]
          : [],
        missing: published
          ? []
          : [
              {
                ticker: "VTI",
                currency: "CAD",
                from_month: "2026-11",
                reason: "pending",
              },
            ],
        last_successful_check: published ? "2026-12-05T14:00:00Z" : null,
        last_successful_extension_check: published
          ? "2026-12-05T14:00:00Z"
          : null,
        next_retry_at: null,
        history_revision: published ? "updated" : "initial",
      },
    });
  });
  await page.goto("/");
  const summary = page.getByText(/^LazyPortfolioETF ·/);
  await expect(summary).toContainText("Загружаем данные");
  await summary.click();
  await expect(
    page.getByRole("progressbar", { name: "Загрузка месячных доходностей" }),
  ).toBeVisible();
  await expect(
    page.getByRole("row", { name: /VTI CAD 2026-11/ }),
  ).toBeVisible();
  const before = triggers;
  await page
    .getByRole("button", { name: "Adaptive Momentum Lab", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Adaptive Momentum Lab" }),
  ).toBeVisible();
  await expect.poll(() => triggers).toBeGreaterThan(before);
  published = true;
  await expect(summary).toContainText("Данные актуальны · 2026-11");
  await expect(page.getByText(/Обновлено инструментов 1/)).toBeVisible();
  await expect(page.getByText(/Добавлено наблюдений 1476/)).toBeVisible();
  await expect(
    page.getByText(/Опубликованная инфляция по 2026-10/),
  ).toBeVisible();
  await expect(
    page.getByRole("row", { name: /VTI CAD 1973-01-31 1850-01-31 1476/ }),
  ).toBeVisible();
});

test("promotes assets visible in the picker and selected for the portfolio", async ({
  page,
}) => {
  const manifest = JSON.parse(
    await readFile("public/demo/manifest.json", "utf8"),
  );
  const catalog = manifest.catalog;
  const available = catalog.instruments.find(
    (item: { ticker: string }) => item.ticker === "VTI",
  );
  const fallback = {
    ...catalog.instruments[0],
    id: 9999,
    ticker: "XYZ_PRIORITY",
    name: "Visible priority fixture",
  };
  await page.route("**/api/v1/analytics/catalog", (route) =>
    route.fulfill({
      json: { ...catalog, instruments: [...catalog.instruments, fallback] },
    }),
  );
  await page.route("**/api/v1/analytics/data-preview", (route) =>
    route.fulfill({
      status: 422,
      json: { detail: "No calculation needed for this test." },
    }),
  );
  let priorities: RefreshPriority | undefined;
  await page.route("**/api/v1/returns-refresh", (route) => {
    if (route.request().method() === "POST" && route.request().postData()) {
      priorities = route.request().postDataJSON();
    }
    return route.fulfill({ json: { state: "updating", missing: [] } });
  });
  await page.goto("/");
  await expect(page.locator(".js-plotly-plot").first()).toBeVisible();
  await page.getByRole("button", { name: "Live", exact: true }).click();
  await expect.poll(() => priorities?.portfolio_ids).toContain(available.id);
  const picker = page.getByRole("combobox", { name: "Тикер 4", exact: true });
  await picker.click();
  await picker.fill("XYZ_PRIORITY");
  const choice = page
    .getByRole("listbox")
    .getByRole("option", { name: /XYZ_PRIORITY/ });
  await expect(choice).toBeVisible();
  await expect.poll(() => priorities?.visible_ids).toEqual([fallback.id]);
  await choice.click();
  await expect.poll(() => priorities?.portfolio_ids).toContain(fallback.id);
  await expect.poll(() => priorities?.visible_ids).toEqual([]);
});

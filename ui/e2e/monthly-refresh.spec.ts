import { expect, test } from "@playwright/test";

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
    page.getByRole("row", { name: /VTI CAD 1973-01-31 1850-01-31 1476/ }),
  ).toBeVisible();
});

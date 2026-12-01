import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

test.setTimeout(45000);
test.use({ actionTimeout: 10000 });

test("rebalancing supports passive portfolios and both TV modes", async ({
  page,
}) => {
  const manifest = JSON.parse(
    await readFile(resolve("public/demo/manifest.json"), "utf8"),
  );
  await page.route("**/api/v1/analytics/catalog", (route) =>
    route.fulfill({ json: manifest.catalog }),
  );
  await page.route("**/api/v1/analytics/data-preview", (route) =>
    route.fulfill({
      json: {
        period: { start: "2000-01", end: "2025-12", observations: 312 },
        warnings: [],
      },
    }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Live", exact: true }).click();
  await page
    .getByRole("button", { name: "Rebalancing Optimization", exact: true })
    .click();
  const calculate = page.getByRole("button", {
    name: "Рассчитать",
    exact: true,
  });
  await expect(
    page.getByText(
      "Оптимизация ребалансировки доступна для пассивного портфеля, Target Volatility и Trend Following + TV.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(calculate).toBeEnabled();
  const mode = page
    .getByRole("region", { name: "Управление портфелем (Satellite)" })
    .getByRole("combobox", { name: "Режим", exact: true });
  await mode.selectOption("downside_vol");
  const tv = page.getByRole("combobox", { name: "Режим TV" });
  await expect(tv).toHaveValue("portfolio");
  await expect(calculate).toBeEnabled();
  await tv.selectOption("per_asset");
  await page
    .getByRole("combobox", { name: "Перераспределение капитала" })
    .selectOption("remaining");
  await expect(calculate).toBeEnabled();
  await mode.selectOption("trend_tv");
  await expect(tv).toHaveValue("per_asset");
  await expect(calculate).toBeEnabled();
  await mode.selectOption("trend");
  await expect(calculate).toBeDisabled();
  await expect(
    page.getByText(/Для расчёта выберите режим «Без управления»/),
  ).toBeVisible();
  await mode.selectOption("none");
  await expect(calculate).toBeEnabled();
});

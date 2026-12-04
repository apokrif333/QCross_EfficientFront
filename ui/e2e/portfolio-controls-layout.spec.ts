import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

for (const width of [1440, 390]) {
  test(`portfolio controls align with asset card at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    const assets = page.getByRole("region", {
      name: "Активы и пользовательский портфель",
    });
    const controls = page.getByRole("region", {
      name: "Управление портфелем (Satellite)",
    });
    await expect(controls).toBeVisible();
    const a = await assets.boundingBox(),
      b = await controls.boundingBox();
    expect(Math.abs(a!.x - b!.x)).toBeLessThan(1);
    expect(Math.abs(a!.width - b!.width)).toBeLessThan(1);
    expect(
      await controls.evaluate((el) => getComputedStyle(el).backgroundColor),
    ).toBe("rgb(255, 255, 255)");
    for (const panel of [assets, controls]) {
      await expect(panel.getByRole("heading", { level: 2 })).toHaveCSS(
        "background-color",
        "rgb(36, 73, 84)",
      );
      expect(await panel.evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(
        await panel.evaluate((el) => el.clientWidth),
      );
    }
  });
}

test("last asset picker opens above portfolio controls", async ({ page }) => {
  const manifest = JSON.parse(
    await readFile(resolve("public/demo/manifest.json"), "utf8"),
  );
  await page.route("**/api/v1/analytics/catalog", (route) =>
    route.fulfill({ json: manifest.catalog }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Live", exact: true }).click();
  const picker = page.getByRole("combobox", { name: /^Тикер \d+$/ }).last();
  await picker.scrollIntoViewIfNeeded();
  await picker.click();
  await page.evaluate(() => window.scrollBy(0, 300));
  const menu = page.getByRole("listbox").last();
  const controls = page.getByRole("region", {
    name: "Управление портфелем (Satellite)",
  });
  await expect(menu).toBeVisible();
  const bounds = await menu.boundingBox(),
    card = await controls.boundingBox();
  expect(bounds!.y + bounds!.height).toBeGreaterThan(card!.y);
  const x = bounds!.x + 20,
    y = card!.y + 10;
  expect(
    await menu.evaluate(
      (el, point) => el.contains(document.elementFromPoint(point.x, point.y)),
      { x, y },
    ),
  ).toBe(true);
});

test("settings panels share the table palette and keep controls within their panels", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const manifest = JSON.parse(
    await readFile(resolve("public/demo/manifest.json"), "utf8"),
  );
  await page.route("**/api/v1/analytics/catalog", (route) =>
    route.fulfill({ json: manifest.catalog }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Live", exact: true }).click();
  const sidebar = page.locator("details.settings-shell");
  const summary = sidebar.getByText("Настройки расчёта", { exact: true });
  await expect(summary).toHaveCSS("background-color", "rgb(36, 73, 84)");
  await summary.click();
  await expect(
    sidebar.getByRole("combobox", { name: "Benchmark" }),
  ).toBeHidden();
  await summary.click();
  await expect(
    sidebar.getByRole("combobox", { name: "Benchmark" }),
  ).toBeVisible();

  const controls = page.getByRole("region", {
    name: "Управление портфелем (Satellite)",
  });
  await controls
    .getByRole("combobox", { name: "Режим", exact: true })
    .selectOption("trend_tv");
  await expect(controls.getByRole("slider")).toHaveValue("50");
  await expect(
    controls.getByRole("combobox", { name: "Режим TV" }),
  ).toHaveValue("per_asset");
  await expect(controls.getByLabel("Период TV, месяцев")).toHaveValue("3");
  expect(await controls.evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(
    await controls.evaluate((el) => el.clientWidth),
  );

  for (const [tab, title, label] of [
    [
      "Bootstrap Calibration",
      "Bootstrap Block Length Calibration",
      "Начальная историческая дата",
    ],
    [
      "Устойчивость парного Momentum",
      "Устойчивость парного Momentum",
      "Длина интервала, лет",
    ],
    ["Adaptive Momentum Lab", "Adaptive Momentum Lab", "Траектории"],
  ]) {
    await page.getByRole("button", { name: tab, exact: true }).click();
    const heading = page.getByRole("heading", { name: title, exact: true });
    await expect(heading).toHaveCSS("background-color", "rgb(36, 73, 84)");
    const panel = heading.locator("..");
    const field = panel.getByLabel(label);
    await expect(field).toBeVisible();
    await expect(field.locator("..")).toHaveCSS(
      "background-color",
      "rgb(228, 243, 244)",
    );
    expect(await panel.evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(
      await panel.evaluate((el) => el.clientWidth),
    );
  }
});

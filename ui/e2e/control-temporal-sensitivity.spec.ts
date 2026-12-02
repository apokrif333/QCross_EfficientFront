import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";

test("historical control stability displays four comparable heatmaps and reuses stored windows", async ({
  page,
}) => {
  const manifest = JSON.parse(
    await readFile("public/demo/manifest.json", "utf8"),
  );
  const result = JSON.parse(
    await readFile("public/demo/frontier-trend-tv.json", "utf8"),
  );
  const request = result.reproducibility.api_request;
  const months = result.portfolio_controls.months as string[];
  const horizons = ["5", "10", "20"] as const;
  const windows = Object.fromEntries(
    horizons.map((horizon) => {
      const width = Number(horizon) * 12;
      return [
        horizon,
        months.flatMap((start, i) =>
          i % 12 === 0 && months[i + width - 1]
            ? [{ start, end: months[i + width - 1] }]
            : [],
        ),
      ];
    }),
  );
  expect(windows["10"].length).toBeGreaterThan(2);
  const grid = {
    cagr_delta: [-1, 2],
    volatility_reduction: [10, null],
    drawdown_reduction: [30, 20],
    sharpe_delta: [0.1, -0.2],
  };
  const metrics = { net: grid, gross: { ...grid, cagr_delta: [3, 4] } };
  const byHorizon = Object.fromEntries(
    horizons.map((horizon) => [horizon, windows[horizon].map(() => metrics)]),
  );
  result.portfolio_controls.temporal_sensitivity = {
    windows,
    parameters: {
      trend_lookback: { values: [1, 36], horizons: byHorizon },
      tv_target: { values: [0.05, 0.1], horizons: byHorizon },
    },
  };
  const snapshot = {
    schema: "qcross-portfolio-lab/v1",
    created_at: "test",
    instruments: manifest.catalog.instruments,
    calculations: [
      {
        id: "historical-controls",
        kind: "frontier",
        request,
        result,
        origin: "demo",
        created_at: "test",
      },
    ],
  };
  await page.goto("/");
  await expect(page.locator(".js-plotly-plot")).toHaveCount(1);
  await page.locator("input[type=file]").setInputFiles({
    name: "historical-controls.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(snapshot)),
  });
  await expect(page.getByText(/Снимок загружен/)).toBeVisible();
  await page.getByRole("button", { name: "Frontier", exact: true }).click();
  const section = page.getByText("Устойчивость во времени", { exact: true });
  await expect(section).toBeVisible();
  await section.click();
  await expect(page.getByLabel("Горизонт оценки")).toHaveValue("10");
  const chart = page.getByRole("img", { name: "Разница CAGR", exact: true });
  const traces = () =>
    chart.locator(".js-plotly-plot").evaluate(
      (plot) =>
        (
          plot as HTMLElement & {
            data: { z: number[][]; zmin: number; zmax: number }[];
          }
        ).data,
    );
  await expect(chart.locator(".heatmaplayer")).toBeVisible();
  await expect
    .poll(async () => (await traces())[0].z.length)
    .toBe(Math.ceil(windows["10"].length / 10));
  expect((await traces())[0]).toMatchObject({ zmin: -2, zmax: 2 });
  for (const name of [
    "Разница CAGR",
    "Относительное снижение волатильности",
    "Относительное снижение максимальной просадки",
    "Разница Historical Sharpe",
  ]) {
    await expect(
      page.getByRole("heading", { name, exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("img", { name, exact: true }).locator(".heatmaplayer"),
    ).toBeVisible();
  }
  const hoverCell = async (name: string, fraction: number) => {
    const plot = page.getByRole("img", { name, exact: true });
    const area = plot.locator(".nsewdrag");
    await area.scrollIntoViewIfNeeded();
    const bounds = (await area.boundingBox())!;
    await area.hover({
      position: { x: bounds.width * fraction, y: bounds.height / 4 },
    });
    return plot.locator(".hoverlayer .hovertext");
  };
  const cagrHover = await hoverCell("Разница CAGR", 0.25);
  await expect(cagrHover).toContainText("Разница CAGR");
  await expect(cagrHover).toContainText("Интервал");
  await expect(cagrHover).toContainText("Период SMA/Momentum 1 мес.");
  await expect(cagrHover).toContainText("-1.00 п. п.");
  await expect(cagrHover).toContainText("CAGR управляемого портфеля ниже");
  await expect(
    page
      .getByRole("img", { name: "Относительное снижение волатильности" })
      .getByText("N/A")
      .first(),
  ).toBeVisible();
  const volatilityHover = await hoverCell(
    "Относительное снижение волатильности",
    0.25,
  );
  await expect(volatilityHover).toContainText(
    "Волатильность управляемого портфеля ниже",
  );
  const unavailableHover = await hoverCell(
    "Относительное снижение волатильности",
    0.75,
  );
  await expect(unavailableHover).toContainText("Результат N/A");
  await expect(unavailableHover).toContainText(
    "нулевой волатильности пассивного портфеля",
  );
  await page.getByLabel("Исторические интервалы").selectOption("rolling");
  await expect
    .poll(async () => (await traces())[0].z.length)
    .toBe(windows["10"].length);
  await page.getByLabel("Горизонт оценки").selectOption("5");
  await expect
    .poll(async () => (await traces())[0].z.length)
    .toBe(windows["5"].length);
  await page
    .getByLabel("Параметр для сравнения во времени")
    .selectOption("tv_target");
  await expect(chart.locator(".xtitle")).toHaveText(
    "Целевая downside volatility",
  );
  const targetHover = await hoverCell("Разница CAGR", 0.25);
  await expect(targetHover).toContainText("Целевая downside volatility 5%");
});

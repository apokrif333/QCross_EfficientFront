import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { rebalancingFixture } from "../src/test/rebalancingFixture";
import { stabilityMetrics } from "../src/lib/rebalancingStability";

test("stability lab prepares both samples and refreshes analysis after a fee change", async ({
  page,
}) => {
  const { catalog } = JSON.parse(
    await readFile("public/demo/manifest.json", "utf8"),
  );
  const original = rebalancingFixture(0.1);
  await page.route("**/api/v1/analytics/catalog", (route) =>
    route.fulfill({ json: catalog }),
  );
  await page.route("**/api/v1/analytics/data-preview", (route) =>
    route.abort(),
  );
  const calls: { kind: string; payload: Record<string, unknown> }[] = [];
  const rules = [
    { id: "calendar_12", label: "Каждый год" },
    { id: "calendar_None", label: "Buy & Hold" },
    { id: "threshold_10", label: "Порог 10%" },
  ];
  await page.route("**/api/v1/analytics/stability-*", async (route) => {
    const kind = new URL(route.request().url()).pathname.split("/").at(-1)!;
    const payload = route.request().postDataJSON();
    calls.push({ kind, payload });
    if (kind === "stability-preview") {
      await route.fulfill({
        json: {
          slots: [
            {
              id: 1,
              ticker: "AAA",
              class: "Equity",
              weight: 0.6,
              replacements: 1,
              candidates: ["CCC"],
            },
          ],
          potential: "4",
        },
      });
      return;
    }
    const period = ["1976-01", "2026-08"];
    const id = String(payload.sample_id ?? payload.experiment);
    const sampleId = id === "historical" ? "a".repeat(32) : "b".repeat(32);
    const data =
      kind === "stability-samples"
        ? {
            sample_id: sampleId,
            count: 61,
            period,
            fingerprint: "fixture",
            rules,
            notes: [],
            diagnostics: null,
          }
        : {
            sample_id: payload.sample_id,
            return_basis: "nominal",
            rules,
            weights: [0.6, 0.4],
            metrics: Object.keys(stabilityMetrics),
            rows: Array.from({ length: 61 }, (_, i) => ({
              history: period,
              months: 608,
              tickers: ["AAA", "BBB"],
              asset_ids: [1, 2],
              values: [
                [0.1, 0.65, 0.9, 0.45, 0.19, 0.2, 0, 0.002, 0.25],
                [0.09, 0.62, 0.7, 0.41, 0.2, 0.24, 0, 0.001, 0],
                [
                  0.12,
                  i === 60 ? 0.11 : 0.72,
                  1,
                  0.52,
                  0.16,
                  0.17,
                  0.002,
                  0.003,
                  0.4,
                ],
              ],
              counts: [50, 0, 62],
              average_weights: [
                [0.61, 0.39],
                [0.7, 0.3],
                [0.6, 0.4],
              ],
              deviations: [
                [0.05, 0.05],
                [0.14, 0.14],
                [0.03, 0.03],
              ],
            })),
          };
    const job_id = `stability-${calls.length}`;
    const result_url = `/api/v1/analytics/jobs/${job_id}/result`;
    await page.route(`**${result_url}`, (result) =>
      result.fulfill({ json: { result: { stability_lab: true, data } } }),
    );
    await route.fulfill({
      status: 202,
      json: {
        job_id,
        kind,
        status: "completed",
        result_url,
        timeout_seconds: 300,
      },
    });
  });
  await page.goto("/");
  await page.locator("input[type=file]").setInputFiles({
    name: "stability.json",
    mimeType: "application/json",
    buffer: Buffer.from(
      JSON.stringify({
        schema: "qcross-portfolio-lab/v1",
        created_at: "test",
        instruments: catalog.instruments,
        calculations: [
          {
            id: "test",
            kind: "rebalancing-optimization",
            request: original.reproducibility.api_request,
            result: original,
            origin: "demo",
            created_at: "test",
          },
        ],
      }),
    ),
  });
  await expect(page.getByText(/Снимок загружен локально/)).toBeVisible();
  await page.getByRole("button", { name: "Live", exact: true }).click();
  await page
    .getByRole("spinbutton", { name: "Аллокация 1", exact: true })
    .fill("60");
  await page
    .getByRole("spinbutton", { name: "Аллокация 2", exact: true })
    .fill("40");
  await page
    .getByRole("spinbutton", { name: "Аллокация 3", exact: true })
    .fill("0");
  await page
    .getByRole("button", { name: "Rebalancing Optimization", exact: true })
    .click();
  const lab = page.getByRole("region", { name: "Rebalancing Stability Lab" });
  await lab.getByRole("button", { name: "Проверить доступные замены" }).click();
  await expect(
    lab.getByRole("table", { name: "Доступные замены" }),
  ).toContainText("CCC");
  await lab.getByRole("button", { name: "Сформировать портфели" }).click();
  await lab.getByRole("button", { name: "Проанализировать выборку" }).click();
  const heatmap = lab.getByRole("img", { name: /Исторические замены/ });
  await expect(heatmap.locator(".heatmaplayer")).toBeVisible();
  const heatmapData = () =>
    heatmap.locator(".js-plotly-plot").evaluate(
      (element) =>
        (
          element as HTMLElement & {
            data: { y: string[]; z: number[][]; customdata: string[][] }[];
          }
        ).data[0],
    );
  const heatmapValues = await heatmapData();
  expect(heatmapValues.y).toEqual(Object.values(stabilityMetrics));
  expect(heatmapValues.z).toHaveLength(9);
  expect(heatmapValues.customdata[1][2]).toContain("+0.0600");
  expect(heatmapValues.customdata[1][2]).toContain(
    "Сопоставимых наблюдений: 61",
  );
  expect(heatmapValues.customdata[4][2]).toContain("-3.0000 п. п.");
  expect(heatmapValues.z[4][2]).toBe(1);
  await expect(
    lab.getByRole("button", { name: "Следующие строки" }),
  ).toHaveCount(0);
  await lab
    .getByRole("combobox", { name: "Метрика сводки" })
    .selectOption("volatility");
  await lab
    .getByRole("combobox", { name: "Benchmark правил" })
    .selectOption("calendar_None");
  await expect
    .poll(async () => (await heatmapData()).customdata[1][2])
    .toContain("+0.0900");
  await expect(
    lab.getByRole("table", {
      name: "Сводка устойчивости правил ребалансировки",
    }),
  ).toBeVisible();
  await page
    .getByLabel("Комиссия от суммы сделки, %", { exact: true })
    .fill("0.4");
  await expect(
    lab.getByRole("img", { name: /Исторические замены/ }),
  ).toHaveCount(0);
  await lab.getByLabel("Ликвидировать портфель в финале").check();
  await lab.getByRole("button", { name: "Проанализировать выборку" }).click();
  await expect(
    lab.getByRole("img", { name: /Исторические замены/ }),
  ).toBeVisible();
  expect(calls.filter(({ kind }) => kind === "stability-samples")).toHaveLength(
    1,
  );
  expect(calls.at(-1)?.payload).toMatchObject({
    sample_id: "a".repeat(32),
    transaction_fee_rate: 0.004,
    liquidate: true,
  });
  await lab
    .getByRole("button", { name: "Matched Stationary Bootstrap" })
    .click();
  await expect(
    lab.getByRole("spinbutton", { name: "Количество генераций" }),
  ).toHaveValue("1000");
  await lab.getByRole("button", { name: "Сгенерировать траектории" }).click();
  await lab.getByRole("button", { name: "Проанализировать выборку" }).click();
  await expect(
    lab.getByRole("img", { name: /Stationary Bootstrap · среднее Δ/ }),
  ).toBeVisible();
  expect(
    calls.find(({ payload }) => payload.experiment === "bootstrap")?.payload,
  ).toMatchObject({
    method: "matched",
    block_length: 7,
    months: null,
  });
});

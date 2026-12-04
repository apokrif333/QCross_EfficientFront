import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";

test("pairwise Momentum opens its own charts and runs Random Market on the completed job", async ({
  page,
}) => {
  const { catalog } = JSON.parse(
    await readFile("public/demo/manifest.json", "utf8"),
  );
  catalog.instruments.push({
    ...catalog.instruments[0],
    id: 900001,
    ticker: "LATE",
    name: "Late history",
    start_date: "2015-03-31",
    end_date: "2020-08-31",
  });
  const points = Array.from({ length: 36 }, (_, i) => ({
    lookback: i + 1,
    timing_premium: i / 10000,
    plateau: i === 5 || i === 9,
    net_cagr: 0.08,
    net_volatility: 0.12,
    net_drawdown: 0.07,
    net_sharpe: 0.6,
    net_sortino: 1.2,
    calmar: 1,
    turnover: 0.3,
    annualized_commissions: 0.002,
    annualized_capital_gains_tax: 0.004,
    time_left: 0.6,
    time_right: 0.4,
  }));
  const scope = {
    start: "1990-01",
    end: "2024-12",
    months: 420,
    rows: [{ left: "AAA", right: "BBB", left_id: 1, right_id: 2, points }],
    plateau_share: points.map((p) => Number(p.plateau)),
  };
  const historical = {
    sample_sha256: "matched",
    warmup_months: 36,
    scopes: [scope, { ...scope, end: "2009-12", months: 240 }],
    summary: points.map((p) => ({
      lookback: p.lookback,
      full_plateau_share: Number(p.plateau),
      interval_plateau_share: Number(p.plateau),
      median_timing_premium: p.timing_premium,
      median_net_cagr: p.net_cagr,
    })),
    best: {
      full: { lookback: 6, plateau_share: 1, median_timing_premium: 0.005 },
    },
  };
  const distribution = {
    historical: 1,
    mean: 0.5,
    median: 0.5,
    p5: 0.2,
    p95: 0.7,
    percentile: 0.98,
    p_value: 0.0319,
    samples: [0.2, 0.7, 0.5],
  };
  const fixed = points.map((point) => ({
    ...distribution,
    lookback: point.lookback,
    historical: point.timing_premium,
    sd: 0.005,
    positive_share: 0.6,
    plateau_share: Number(point.plateau) / 2,
    samples: Array.from({ length: 500 }, () => point.timing_premium),
  }));
  let randomJobs = 0;
  const random = {
    sample_sha256: "matched",
    generations: 500,
    seed: 42,
    comparisons: {
      full: {
        lookback: 6,
        plateau_share: distribution,
        median_timing_premium: { ...distribution, historical: 0.005 },
      },
      intervals: {
        lookback: 10,
        plateau_share: { ...distribution, p_value: 1 },
        median_timing_premium: { ...distribution, historical: 0.013 },
      },
    },
    fixed_lookbacks: {
      full: fixed,
      intervals: fixed.map((row) => ({
        ...row,
        historical: row.historical + 0.01,
      })),
    },
  };
  const temporalRows = [
    ["1990-01", "1999-12"],
    ["1991-01", "2000-12"],
  ].map(([start, end], i) => ({
    start,
    end,
    plateau_share: points.map((p) =>
      Number(p.plateau && (i === 0 || p.lookback !== 6)),
    ),
    median_timing_premium: points.map(
      (p) => p.timing_premium - (i === 0 ? 0.001 : 0.003),
    ),
    best: { lookback: 10, plateau_share: 1, median_timing_premium: 0.0005 },
    selected_positive_share: 0.67,
    selected_p5: -0.012,
    selected_p95: 0.023,
    selected_median_net_cagr_delta: -0.0025,
  }));
  const job = (kind: string, id: string) => ({
    job_id: id,
    kind,
    status: "completed",
    timeout_seconds: 300,
    elapsed_seconds: 0.1,
    error: null,
    result_url: `/api/v1/analytics/jobs/${id}/result`,
  });
  await page.route("**/api/v1/analytics/catalog", (route) =>
    route.fulfill({ json: catalog }),
  );
  await page.route("**/api/v1/analytics/data-preview", (route) =>
    route.abort(),
  );
  await page.route("**/api/v1/analytics/pairwise-momentum", (route) => {
    expect(route.request().postDataJSON()).toMatchObject({
      interval_years: 20,
      plateau_tolerance: 0.005,
      start_date: null,
      end_date: null,
    });
    return route.fulfill({
      status: 202,
      json: job("pairwise-momentum", "history"),
    });
  });
  await page.route("**/api/v1/analytics/jobs/history/result", (route) =>
    route.fulfill({ json: { result: historical } }),
  );
  await page.route(
    "**/api/v1/analytics/pairwise-momentum-temporal",
    (route) => {
      expect(route.request().postDataJSON()).toEqual({
        historical_job_id: "history",
        horizon_years: 10,
        window_mode: "rolling",
        lookback: 10,
      });
      return route.fulfill({
        status: 202,
        json: job("pairwise-momentum-temporal", "temporal"),
      });
    },
  );
  await page.route("**/api/v1/analytics/jobs/temporal/result", (route) =>
    route.fulfill({
      json: {
        result: {
          historical_job_id: "history",
          sample_sha256: "matched",
          horizon_years: 10,
          window_mode: "rolling",
          lookback: 10,
          pair_count: 3,
          intervals: temporalRows,
        },
      },
    }),
  );
  await page.route("**/api/v1/analytics/pairwise-momentum-random", (route) => {
    randomJobs += 1;
    const body = route.request().postDataJSON();
    expect(body).toEqual(
      body.temporal_job_id
        ? {
            historical_job_id: "history",
            temporal_job_id: "temporal",
            interval_index: 1,
          }
        : { historical_job_id: "history" },
    );
    return route.fulfill({
      status: 202,
      json: job(
        "pairwise-momentum-random",
        body.temporal_job_id ? "random-window" : "random",
      ),
    });
  });
  await page.route("**/api/v1/analytics/jobs/random/result", (route) =>
    route.fulfill({ json: { result: random } }),
  );
  await page.route("**/api/v1/analytics/jobs/random-window/result", (route) =>
    route.fulfill({
      json: {
        result: {
          ...random,
          temporal: { start: "1991-01", end: "2000-12", lookback: 10 },
          comparisons: { interval: random.comparisons.full },
          fixed_lookbacks: { interval: fixed },
        },
      },
    }),
  );
  await page.goto("/");
  await expect(page.locator(".js-plotly-plot")).toHaveCount(1);
  await page.getByRole("button", { name: "Live", exact: true }).click();
  await page.getByLabel("Начало", { exact: true }).fill("1990-01-01");
  await page.getByLabel("Конец", { exact: true }).fill("2020-12-31");
  await page
    .getByRole("button", { name: "Устойчивость парного Momentum", exact: true })
    .click();
  await expect(page.getByLabel("Начало истории", { exact: true })).toHaveValue(
    "",
  );
  await expect(page.getByLabel("Конец истории", { exact: true })).toHaveValue(
    "",
  );
  const picker = page.getByRole("combobox", {
    name: "Инструмент",
    exact: true,
  });
  await expect(
    picker.getByRole("option", { name: /LATE · с 2015-03/ }),
  ).toHaveCount(1);
  await picker.selectOption("900001");
  await page.getByRole("button", { name: "Добавить", exact: true }).click();
  const remove = page.getByRole("button", {
    name: "Удалить LATE, история с 2015-03",
  });
  await expect(remove).toBeVisible();
  await expect(
    page.getByText(
      /Общая история по базе 2015-03 — 2020-08\. Начало задаёт LATE\. Конец задаёт LATE\./,
    ),
  ).toBeVisible();
  await remove.click();
  await expect(page.getByText(/Начало задаёт LATE/)).toHaveCount(0);
  await page
    .getByRole("button", { name: "Рассчитать устойчивость", exact: true })
    .click();
  const heatmap = page.getByRole("img", {
    name: "Timing Premium по парам и MOM",
  });
  await expect(heatmap.locator(".heatmaplayer")).toBeVisible();
  await expect(
    page.getByLabel("Допуск плато к максимуму, п. п."),
  ).toHaveAccessibleDescription(
    /При 0 п. п. в плато входят только положительные максимумы/,
  );
  await expect(
    page
      .getByRole("img", { name: "Доля попаданий в плато" })
      .getByText("Пары с положительной Timing Premium"),
  ).toBeVisible();
  await expect(
    page
      .getByLabel("Исторический интервал")
      .getByRole("option", { name: /Весь период оценки/ }),
  ).toHaveCount(1);
  const summary = page.getByRole("region", { name: "Сводка по MOM" });
  const summaryPeriods = summary.getByRole("rowheader");
  await expect(summaryPeriods).toHaveCount(36);
  await expect(summaryPeriods.first()).toHaveText("1");
  await summary
    .getByRole("button", { name: "MOM, мес.", exact: true })
    .last()
    .click();
  await expect(summaryPeriods.first()).toHaveText("36");
  await expect(summaryPeriods.last()).toHaveText("1");
  await page.getByLabel("Исторический интервал").selectOption("1");
  await page.getByLabel("MOM для просмотра метрик, месяцев").selectOption("10");
  await expect(
    page
      .getByRole("table", { name: "Метрики парного Momentum" })
      .getByText("Да"),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Запустить Random Market Test" })
    .click();
  await expect(
    page
      .getByRole("table", { name: "Распределение Random Market" })
      .getByText("98.0%")
      .first(),
  ).toBeVisible();
  const randomTable = page.getByRole("table", {
    name: "Распределение Random Market",
    exact: true,
  });
  await expect(
    randomTable.getByRole("columnheader", { name: "Permutation p-value" }),
  ).toBeVisible();
  const fixedTable = page.getByRole("table", {
    name: "Random Market по фиксированным MOM",
    exact: true,
  });
  await expect(fixedTable.getByRole("row")).toHaveCount(37);
  await expect(
    page
      .getByRole("img", { name: "Timing Premium фиксированных MOM" })
      .getByText("Random P5–P95"),
  ).toBeVisible();
  await expect(
    page
      .getByRole("img", { name: "Устойчивость гиперпараметров" })
      .getByText("Эмпирический перцентиль"),
  ).toBeVisible();
  const histogram = page.getByLabel("MOM для гистограммы, месяцев");
  await histogram.selectOption("36");
  const chosen = page.getByRole("img", {
    name: "Распределение Timing Premium · MOM 36",
    exact: true,
  });
  await expect(chosen.locator(".barlayer")).toBeVisible();
  expect(
    await chosen
      .locator(".js-plotly-plot")
      .evaluate(
        (plot) => (plot as HTMLElement & { data: { x: number[] }[] }).data[0].x,
      ),
  ).toHaveLength(500);
  await page.getByLabel("Выборка Random Market").selectOption("intervals");
  await expect(
    fixedTable.getByRole("row").nth(1).getByText("1.00 п. п.", { exact: true }),
  ).toBeVisible();
  await expect(randomTable.getByText("1.0000")).toBeVisible();
  expect(randomJobs).toBe(1);
  await expect(page.getByLabel("Горизонт оценки")).toHaveValue("10");
  await expect(
    page.getByLabel("MOM для анализа во времени, месяцев"),
  ).toHaveValue("10");
  await page.getByLabel("Режим интервалов").selectOption("rolling");
  await page
    .getByRole("button", { name: "Рассчитать устойчивость во времени" })
    .click();
  const coverage = page.getByRole("img", { name: "Покрытие плато во времени" });
  const timing = page.getByRole("img", {
    name: "Медианная Timing Premium во времени",
  });
  const coverageTicks = coverage.locator(".xaxislayer-above .xtick:has(text)");
  const timingTicks = timing.locator(".xaxislayer-above .xtick:has(text)");
  await expect(coverage.locator(".heatmaplayer")).toBeVisible();
  await expect(timing.locator(".heatmaplayer")).toBeVisible();
  await expect(coverageTicks).toHaveCount(36);
  await expect(timingTicks).toHaveCount(36);
  await expect(coverageTicks.nth(5).locator("tspan")).toHaveText(["6", "50.0"]);
  await expect(coverageTicks.nth(9).locator("tspan")).toHaveText([
    "10",
    "100.0",
  ]);
  await expect(timingTicks.first().locator("tspan")).toHaveText(["1", "-0.20"]);
  await expect(timingTicks.last().locator("tspan")).toHaveText(["36", "0.15"]);
  await expect(
    page
      .getByRole("img", { name: "Устойчивость MOM 10" })
      .getByText("P5 Timing Premium"),
  ).toBeVisible();
  await expect(
    page
      .getByRole("table", { name: "Устойчивость по историческим интервалам" })
      .getByRole("row"),
  ).toHaveCount(3);
  await page.getByLabel("Интервал для Random Market").selectOption("1");
  await page
    .getByRole("button", { name: "Запустить Random Market для интервала" })
    .click();
  await expect(
    page
      .getByRole("table", { name: "Распределение Random Market по интервалу" })
      .getByText("Медианная Timing Premium MOM 10"),
  ).toBeVisible();
  await expect(fixedTable).toHaveCount(2);
  expect(randomJobs).toBe(2);
  await page
    .getByLabel("MOM для анализа во времени, месяцев")
    .selectOption("12");
  await expect(
    page.getByRole("button", { name: "Запустить Random Market для интервала" }),
  ).toHaveCount(0);
});

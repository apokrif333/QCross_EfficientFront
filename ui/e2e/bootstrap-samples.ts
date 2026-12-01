import { expect, type Page } from "@playwright/test";
import type { BootstrapSamplesResult, Job, Period } from "../src/types";

export const sampleId = "b".repeat(64);

export async function mockBootstrapSamples(page: Page, period: Period) {
  const job = {
    job_id: "sample-pack",
    kind: "bootstrap-samples",
    status: "completed",
    timeout_seconds: 30,
    elapsed_seconds: 0.1,
    error: null,
    status_url: "/api/v1/analytics/jobs/sample-pack",
    result_url: "/api/v1/analytics/jobs/sample-pack/result",
  } satisfies Job<BootstrapSamplesResult>;
  let sample: BootstrapSamplesResult["sample"];
  await page.route("**/api/v1/analytics/bootstrap-samples", (route) => {
    const body = route.request().postDataJSON();
    expect(body).not.toHaveProperty("user_weights");
    expect(body).not.toHaveProperty("covariance_method");
    expect(body).not.toHaveProperty("portfolio_controls");
    sample = {
      ...period,
      sample_id: sampleId,
      bootstrap_iterations: body.bootstrap_iterations,
      cv_folds: body.cv_folds,
    };
    return route.fulfill({ status: 202, json: job });
  });
  await page.route(`**${job.result_url}`, (route) =>
    route.fulfill({ json: { ...job, result: { sample, reused: false } } }),
  );
}

export async function clickGenerateBootstrapSamples(page: Page) {
  await page
    .getByRole("button", { name: "Generate Bootstrap Samples" })
    .click();
  await expect(page.getByText(/Выборки готовы/)).toBeVisible();
}

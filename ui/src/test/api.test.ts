import { afterEach, expect, it, vi } from "vitest";
import { getHistoryRefresh, requestJson, runJob } from "../lib/api";
import { historyChanged } from "../components/MonthlyHistoryStatus";
import { saved } from "./fixtures";
afterEach(() => vi.unstubAllGlobals());
it("marks results stale only when one of their input series changes", () => {
  const current = { "1": "same", "2": "new", inflation: "published" };
  expect(historyChanged({ "1": "same" }, current)).toBe(false);
  expect(
    historyChanged({ "1": "same", inflation: "provisional" }, current),
  ).toBe(true);
  expect(historyChanged({ "2": "old" }, current)).toBe(true);
});
const reply = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status });
it("surfaces validation and capacity errors", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(reply({ detail: "infeasible allocations" }, 422)),
  );
  await expect(requestJson("/api/test")).rejects.toThrow(
    "infeasible allocations",
  );
});
it("never produces a result for failed or timed-out jobs", async () => {
  for (const status of ["failed", "timed_out"]) {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          reply({ status, error: "solver failed", timeout_seconds: 300 }, 202),
        ),
    );
    await expect(
      runJob(
        "frontier",
        saved().request,
        vi.fn(),
        new AbortController().signal,
      ),
    ).rejects.toThrow("solver failed");
  }
});
it("returns incomplete responses honestly", async () => {
  const result = { ...saved().result, status: "incomplete" };
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(
        reply(
          { status: "completed", result_url: "/result", timeout_seconds: 300 },
          202,
        ),
      )
      .mockResolvedValueOnce(reply({ result })),
  );
  expect(
    (
      await runJob(
        "frontier",
        saved().request,
        vi.fn(),
        new AbortController().signal,
      )
    ).status,
  ).toBe("incomplete");
});
it("submits analytics while the background refresh is active", async () => {
  const result = saved().result;
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(reply({ state: "updating" }, 202))
    .mockResolvedValueOnce(
      reply({ status: "completed", result_url: "/result" }, 202),
    )
    .mockResolvedValueOnce(reply({ result }));
  vi.stubGlobal("fetch", fetch);
  const priorities = { portfolio_ids: [1], visible_ids: [2, 3] };
  expect((await getHistoryRefresh(true, undefined, priorities)).state).toBe(
    "updating",
  );
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual(priorities);
  const job = runJob(
    "frontier",
    saved().request,
    vi.fn(),
    new AbortController().signal,
  );
  expect(await job).toEqual(result);
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([
    "/api/v1/returns-refresh",
    "/api/v1/analytics/frontier",
    "/result",
  ]);
});
it("reports backend outage without a fallback success", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockRejectedValue(new TypeError("network error")),
  );
  await expect(requestJson("/api/test")).rejects.toThrow(/недоступен/);
});

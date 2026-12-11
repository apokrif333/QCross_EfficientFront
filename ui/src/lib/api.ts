import type {
  ApiRequest,
  AssetTrendSensitivitySeries,
  BenchmarkHistory,
  BenchmarkRequest,
  BootstrapControlCache,
  BootstrapSamplesResult,
  BootstrapTrendSensitivity,
  Catalog,
  CombinedSensitivity,
  DownsideSensitivity,
  Job,
  Kind,
  Provenance,
  Result,
} from "../types";
import { hasCompleteAssetTrendMetrics, requestSchemaFor } from "./validation";
import type { AdaptiveJob } from "./adaptiveMomentum";
import type {
  MomentumRequest,
  MomentumResult,
  RandomMarketResult,
  TemporalMomentumResult,
  TemporalSettings,
} from "./pairwiseMomentum";
import type {
  CalibrationDetail,
  CalibrationPreview,
  CalibrationRequest,
  CalibrationResult,
} from "./calibration";
const BASE = import.meta.env.VITE_API_BASE_URL || "";
const REFRESH_PATH = "/api/v1/returns-refresh";
export interface RefreshPriority {
  portfolio_ids: number[];
  visible_ids: number[];
}

export interface MonthlyRefreshStatus {
  state:
    | "idle"
    | "checking"
    | "skipped"
    | "current"
    | "updating"
    | "waiting"
    | "failed"
    | "disabled";
  target_month: string | null;
  latest_month: string | null;
  latest_published_inflation_month?: string | null;
  missing_instruments: number;
  total_pairs: number;
  processed_pairs: number;
  updated_instruments: number;
  extended_instruments?: number;
  historical_observations_added?: number;
  extensions?: {
    ticker: string;
    currency: string;
    previous_start_date: string;
    new_start_date: string;
    added_observations: number;
  }[];
  missing: {
    ticker: string;
    currency: string;
    from_month: string;
    reason: "pending" | "unpublished" | "error";
  }[];
  last_successful_check: string | null;
  last_successful_extension_check?: string | null;
  next_retry_at: string | null;
  history_revision: string | null;
  data_versions?: Record<string, string>;
}

export const historyIsRefreshing = (status?: MonthlyRefreshStatus) =>
  status?.state === "checking" || status?.state === "updating";

export function getHistoryRefresh(
  trigger: boolean,
  signal?: AbortSignal,
  priority?: RefreshPriority,
) {
  return requestJson<MonthlyRefreshStatus>(
    REFRESH_PATH,
    {
      method: trigger ? "POST" : "GET",
      ...(trigger && priority
        ? {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(priority),
          }
        : {}),
    },
    signal,
  );
}

function waitForPoll(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new ApiError("Ожидание отменено."));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}

export class ApiError extends Error {
  constructor(
    message: string,
    public status?: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}
export async function requestJson<T>(
  path: string,
  init: RequestInit = {},
  signal?: AbortSignal,
): Promise<T> {
  const timeout = AbortSignal.timeout(15000);
  try {
    const response = await fetch(`${BASE}${path}`, {
      ...init,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      throw new ApiError(
        `Ответ API не является JSON (HTTP ${response.status}).`,
        response.status,
      );
    }
    if (!response.ok) {
      const detail = body.detail;
      throw new ApiError(
        typeof detail === "string"
          ? detail
          : Array.isArray(detail)
            ? detail.map((d: { msg: string }) => d.msg).join("; ")
            : `Ошибка API: HTTP ${response.status}`,
        response.status,
      );
    }
    return body as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (signal?.aborted)
      throw new ApiError(
        "Ожидание отменено. Задание на сервере может продолжать работу.",
      );
    throw new ApiError(
      "Бэкенд недоступен или запрос превысил 15 секунд. Проверьте FastAPI на порту 8000.",
    );
  }
}
export const fetchCatalog = (signal?: AbortSignal) =>
  requestJson<Catalog>("/api/v1/analytics/catalog", {}, signal);
export function fetchBenchmark(body: BenchmarkRequest, signal: AbortSignal) {
  return requestJson<BenchmarkHistory>(
    "/api/v1/analytics/frontier-benchmark",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    signal,
  );
}
export async function runJob(
  kind: Kind,
  body: ApiRequest,
  onProgress: (job: Job) => void,
  signal: AbortSignal,
  controlCache?: BootstrapControlCache,
  sampleId?: string,
): Promise<Result> {
  body = {
    ...body,
    return_basis: body.return_basis ?? "nominal",
    risk_free_source: body.risk_free_source ?? "fixed_annual",
  };
  requestSchemaFor(kind).parse(body);
  if (kind === "bootstrap" && sampleId)
    return submitJob<Result>(
      "bootstrap-analysis",
      { ...body, sample_id: sampleId, include_paired_comparison: true },
      onProgress,
      signal,
    );
  return submitJob<Result>(
    kind,
    kind === "resampled-frontier" && controlCache
      ? { ...body, bootstrap_control_cache: controlCache }
      : body,
    onProgress,
    signal,
  );
}

export function bootstrapSampleSettings(body: ApiRequest) {
  return {
    instrument_ids: [...body.instrument_ids].sort((a, b) => a - b),
    currency: body.currency,
    start_date: body.start_date ?? null,
    end_date: body.end_date ?? null,
    bootstrap_iterations: body.bootstrap_iterations,
    cv_folds: body.cv_folds,
    expected_block_length: body.expected_block_length,
    random_seed: body.random_seed,
  };
}

export function generateBootstrapSamples(
  body: ApiRequest,
  onProgress: (job: Job<BootstrapSamplesResult>) => void,
  signal: AbortSignal,
) {
  return submitJob<BootstrapSamplesResult>(
    "bootstrap-samples",
    {
      ...bootstrapSampleSettings(body),
      // Keep configured hedge coverage when the current Satellite share is zero.
      hedge_ids:
        body.portfolio_controls && body.portfolio_controls.mode !== "none"
          ? Object.keys(body.portfolio_controls.hedge_weights)
          : [],
    },
    onProgress,
    signal,
  );
}

export function runAssetTrendSensitivity(
  body: ApiRequest,
  referenceHash: string,
  onProgress: (job: Job<unknown>) => void,
  signal: AbortSignal,
) {
  return submitJob<{
    by_asset: Record<string, AssetTrendSensitivitySeries>;
    reproducibility: Provenance;
  }>(
    "asset-trend-sensitivity",
    {
      ...body,
      reference_panel_sha256: referenceHash,
    },
    onProgress,
    signal,
  )
    .then((result) => {
      if (
        Object.values(result.by_asset).some(
          (series) => !hasCompleteAssetTrendMetrics(series),
        )
      ) {
        throw new ApiError(
          "FastAPI вернул неполные показатели по активам. Перезапустите сервер из текущей версии проекта и повторите расчёт.",
        );
      }
      return result;
    })
    .catch((error) => {
      if (
        error instanceof ApiError &&
        error.status === 404 &&
        error.message === "Not Found"
      )
        throw new ApiError(
          "Запущенный FastAPI не поддерживает этот расчёт. Перезапустите сервер из текущей версии проекта.",
          404,
        );
      throw error;
    });
}

export function runBootstrapTrendSensitivity(
  bootstrapJobId: string,
  onProgress: (job: Job<unknown>) => void,
  signal: AbortSignal,
) {
  return submitJob<{ trend_sensitivity: BootstrapTrendSensitivity }>(
    "bootstrap-trend-sensitivity",
    { bootstrap_job_id: bootstrapJobId },
    onProgress,
    signal,
  );
}

export function runBootstrapDownsideSensitivity(
  bootstrapJobId: string,
  onProgress: (job: Job<unknown>) => void,
  signal: AbortSignal,
) {
  return submitJob<{
    downside_sensitivity: DownsideSensitivity;
    reproducibility: Provenance;
  }>(
    "bootstrap-downside-sensitivity",
    { bootstrap_job_id: bootstrapJobId },
    onProgress,
    signal,
  );
}

export function runBootstrapCombinedSensitivity(
  bootstrapJobId: string,
  onProgress: (job: Job<unknown>) => void,
  signal: AbortSignal,
) {
  return submitJob<{
    combined_sensitivity: CombinedSensitivity;
    reproducibility: Provenance;
  }>(
    "bootstrap-combined-sensitivity",
    { bootstrap_job_id: bootstrapJobId },
    onProgress,
    signal,
  );
}

const CALIBRATION_PATH = "/api/v1/analytics/bootstrap-calibration";

export function previewCalibration(body: CalibrationRequest) {
  return requestJson<CalibrationPreview>(CALIBRATION_PATH + "/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function runCalibration(
  body: CalibrationRequest | { calibration_job_id: string },
  onProgress: (job: Job<CalibrationResult>) => void,
  signal: AbortSignal,
) {
  return submitJob<CalibrationResult>(
    "calibration_job_id" in body
      ? "bootstrap-calibration-holdout"
      : "bootstrap-calibration",
    body,
    onProgress,
    signal,
  );
}

export function fetchCalibrationDetail(
  jobId: string,
  fold: string,
  horizon: string,
  metrics: string[],
  member: string[],
  lengths: number[],
  signal: AbortSignal,
) {
  const search = new URLSearchParams({ fold, horizon });
  metrics.forEach((metric) => search.append("metrics", metric));
  member.forEach((asset) => search.append("member", asset));
  lengths.forEach((length) => search.append("lengths", String(length)));
  return requestJson<CalibrationDetail>(
    CALIBRATION_PATH + "/" + jobId + "/detail?" + search.toString(),
    {},
    signal,
  );
}

export function cancelCalibration(jobId: string) {
  return requestJson<Job>(CALIBRATION_PATH + "/" + jobId, { method: "DELETE" });
}

export function runPairwiseMomentum(
  request: MomentumRequest,
  onProgress: (job: Job<MomentumResult>) => void,
  signal: AbortSignal,
) {
  return submitJob<MomentumResult>(
    "pairwise-momentum",
    request,
    onProgress,
    signal,
  );
}

export function runRandomMarket(
  jobId: string,
  onProgress: (job: Job<RandomMarketResult>) => void,
  signal: AbortSignal,
  temporal?: { temporal_job_id: string; interval_index: number },
) {
  return submitJob<RandomMarketResult>(
    "pairwise-momentum-random",
    { historical_job_id: jobId, ...temporal },
    onProgress,
    signal,
  );
}

export function runTemporalMomentum(
  jobId: string,
  settings: TemporalSettings,
  onProgress: (job: Job<TemporalMomentumResult>) => void,
  signal: AbortSignal,
) {
  return submitJob<TemporalMomentumResult>(
    "pairwise-momentum-temporal",
    { historical_job_id: jobId, ...settings },
    onProgress,
    signal,
  );
}

export function runAdaptiveLab<T>(
  kind:
    | "adaptive-markets"
    | "adaptive-momentum"
    | "adaptive-momentum-path"
    | "adaptive-momentum-real",
  body: object,
  onProgress: (job: Job<AdaptiveJob<T>>) => void,
  signal: AbortSignal,
) {
  return submitJob<AdaptiveJob<T>>(kind, body, onProgress, signal);
}

export function runRebalancingStability<T>(
  kind: "stability-samples" | "stability-analysis",
  body: object,
  onProgress: (job: Job<{ data: T }>) => void,
  signal: AbortSignal,
) {
  return submitJob<{ data: T }>(kind, body, onProgress, signal);
}

export function runFactorLab<T>(
  kind: "factor-analysis" | "factor-samples" | "factor-bootstrap" | "factor-detail",
  body: object,
  onProgress: (job: Job<{data: T; reproducibility: {data_versions?: Record<string, string>}}>) => void,
  signal: AbortSignal,
) {
  return submitJob<{data: T; reproducibility: {data_versions?: Record<string, string>}}>(kind, body, onProgress, signal);
}

async function submitJob<T>(
  kind: Job["kind"] | "bootstrap-analysis",
  body: object,
  onProgress: (job: Job<T>) => void,
  signal: AbortSignal,
): Promise<T> {
  let job = await requestJson<Job<T>>(
    `/api/v1/analytics/${kind}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    signal,
  );
  onProgress(job);
  const deadline = Date.now() + (job.timeout_seconds + 15) * 1000;
  while (job.status === "running") {
    if (Date.now() > deadline)
      throw new ApiError(
        "Превышено время ожидания задания. Проверьте его статус на сервере.",
      );
    await waitForPoll(350, signal);
    job = await requestJson<Job<T>>(job.status_url, {}, signal);
    onProgress(job);
  }
  if (job.status !== "completed")
    throw new ApiError(job.error || `Задание: ${job.status}`);
  const finished = await requestJson<Job<T>>(job.result_url, {}, signal);
  if (!finished.result)
    throw new ApiError("API завершил задание без результата.");
  return finished.result;
}

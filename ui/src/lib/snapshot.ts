import type {
  ApiRequest,
  BenchmarkSelection,
  BootstrapResult,
  Calculation,
  Instrument,
  Snapshot,
} from "../types";
import {
  benchmarkSelectionSchema,
  instrumentSchema,
  validateRecord,
} from "./validation";
export const ANNUAL_TAX_METHODOLOGY = "annual_net_realized_average_cost_v1";
export function stable(value: unknown): string {
  const normalize = (item: unknown): unknown =>
    Array.isArray(item)
      ? item.map(normalize)
      : item && typeof item === "object"
        ? Object.fromEntries(
            Object.entries(item)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, v]) => [k, normalize(v)]),
          )
        : item;
  return JSON.stringify(normalize(value));
}
export function effectiveRequest(request: ApiRequest): ApiRequest {
  const controls = request.portfolio_controls;
  const satellite_share = controls?.satellite_share ?? 1;
  const tv = controls?.downside_vol;
  return {
    ...request,
    portfolio_controls:
      controls?.mode === "none" || satellite_share === 0
        ? undefined
        : controls?.mode === "trend_tv"
          ? {
              ...controls,
              satellite_share,
              trading_threshold: 0.1,
              trend: controls.trend ?? {
                destination: "hedge",
                asset_rules: {},
              },
              downside_vol: {
                target_annual: 0.1,
                lookback_months: 3,
                tv_mode: "per_asset",
                ...tv,
                destination: tv?.destination ?? "hedge",
              },
            }
          : controls && tv
            ? {
                ...controls,
                satellite_share,
                trading_threshold: undefined,
                downside_vol: {
                  ...tv,
                  tv_mode: tv.tv_mode ?? "portfolio",
                  destination: tv.destination ?? "hedge",
                },
              }
            : controls && {
                ...controls,
                satellite_share,
                trading_threshold: undefined,
              },
    transaction_fee_rate: request.transaction_fee_rate ?? 0,
    capital_gains_tax_rate: request.capital_gains_tax_rate ?? 0,
    rebalancing_interval_months:
      request.rebalancing_interval_months === undefined
        ? 1
        : request.rebalancing_interval_months,
    include_paired_comparison: request.include_paired_comparison ?? false,
    include_efficiency_robustness:
      request.include_efficiency_robustness ?? true,
    rolling_window_months: request.rolling_window_months ?? 120,
    rolling_step_months: request.rolling_step_months ?? 12,
  };
}
export function settingsKey(request: ApiRequest): string {
  const {
    covariance_method: _method,
    bootstrap_iterations: _iterations,
    bootstrap_objectives: _objectives,
    risk_aversions: _aversions,
    ...rest
  } = {
    ...effectiveRequest(request),
    return_basis: request.return_basis ?? "nominal",
    risk_free_source: request.risk_free_source ?? "fixed_annual",
  };
  return stable(rest);
}
export function compatible(a: Calculation, b: Calculation): boolean {
  return (
    settingsKey(a.request) === settingsKey(b.request) &&
    usesLegacyRiskEngine(a.result.reproducibility.engine.version) ===
      usesLegacyRiskEngine(b.result.reproducibility.engine.version) &&
    a.result.reproducibility.tax_methodology ===
      b.result.reproducibility.tax_methodology &&
    a.result.reproducibility.reference_panel_sha256 ===
      b.result.reproducibility.reference_panel_sha256 &&
    a.result.reproducibility.returns_matrix_sha256 ===
      b.result.reproducibility.returns_matrix_sha256
  );
}

function usesLegacyRiskEngine(version: string): boolean {
  const [major, minor = 0] = version.split(".").map(Number);
  return major < 4 || (major === 4 && minor < 4);
}

export function needsRiskRecalculation(calculation: Calculation): boolean {
  const { kind, request, result } = calculation;
  const affected =
    kind === "frontier" ||
    kind === "cross-validation" ||
    kind === "bootstrap" ||
    kind === "resampled-frontier" ||
    kind === "rolling-efficiency";
  return (
    affected &&
    (request.covariance_method === "nonlinear" ||
      kind === "frontier" ||
      request.objective === "max_sharpe" ||
      (kind === "bootstrap" &&
        (!request.bootstrap_objectives ||
          request.bootstrap_objectives.includes("max_sharpe")))) &&
    usesLegacyRiskEngine(result.reproducibility.engine.version)
  );
}
export function createSnapshot(
  calculations: Calculation[],
  instruments: Instrument[],
  benchmark?: BenchmarkSelection,
): Snapshot {
  return {
    schema: "qcross-portfolio-lab/v1",
    created_at: new Date().toISOString(),
    instruments,
    calculations,
    ...(benchmark && { benchmark }),
  };
}
export function parseSnapshot(text: string): Snapshot {
  if (text.length > 80 * 1024 * 1024)
    throw new Error("Максимальный размер снимка — 80 MB.");
  const value = JSON.parse(text);
  if (
    value.schema !== "qcross-portfolio-lab/v1" ||
    !Array.isArray(value.calculations) ||
    !value.calculations.length ||
    !Array.isArray(value.instruments)
  )
    throw new Error("Это не полный снимок QCross Portfolio Lab v1.");
  if (text.length > 80 * 1024 * 1024 || value.calculations.length > 32)
    throw new Error("Снимок превышает допустимый размер: 80 MB / 32 расчёта.");
  if (
    value.benchmark !== undefined &&
    !benchmarkSelectionSchema.safeParse(value.benchmark).success
  )
    throw new Error("Снимок повреждён: неверная история Benchmark.");
  for (const record of value.calculations) {
    try {
      validateRecord(record);
    } catch {
      throw new Error(
        "Снимок повреждён: неверный запрос, результат или provenance.",
      );
    }
    const provenance = record.result?.reproducibility;
    if (
      ![
        "frontier",
        "cross-validation",
        "bootstrap",
        "resampled-frontier",
        "rolling-efficiency",
        "rebalancing-optimization",
      ].includes(record.kind) ||
      !record.request ||
      !Array.isArray(record.request.instrument_ids) ||
      !provenance?.engine?.version ||
      !/^[a-f0-9]{64}$/.test(provenance.returns_matrix_sha256) ||
      !Array.isArray(provenance.source_series) ||
      !["complete", "incomplete"].includes(record.result.status)
    )
      throw new Error(
        "Снимок повреждён: отсутствуют запрос, результат или сведения о воспроизводимости.",
      );
  }
  for (const instrument of value.instruments)
    instrumentSchema.parse(instrument);
  for (const record of value.calculations)
    if (
      record.request.instrument_ids.some(
        (id: number) => !value.instruments.some((i: Instrument) => i.id === id),
      )
    )
      throw new Error("В снимке отсутствует каталог выбранных инструментов.");
  return value as Snapshot;
}
export interface Difference {
  path: string;
  before: unknown;
  after: unknown;
  difference?: number;
  tolerance?: number;
}
export interface Comparison {
  differences: Difference[];
  warnings: string[];
  numericFields: number;
  maxAbsoluteDifference: number;
}
const TIMING =
  /(?:^|\.)(execution_seconds|wall_seconds|solve_seconds|solve_time|elapsed_seconds|submitted_at|created_at|last_updated_at)$|\.diagnostics\.iterations$/;
export function compareCalculations(
  before: Calculation,
  after: Calculation,
  absoluteTolerance: number,
  relativeTolerance: number,
): Comparison {
  if (
    ![absoluteTolerance, relativeTolerance].every(
      (n) => Number.isFinite(n) && n >= 0,
    )
  )
    throw new Error("Допуски должны быть конечными неотрицательными числами.");
  const differences: Difference[] = [],
    warnings: string[] = [];
  let numericFields = 0,
    maxAbsoluteDifference = 0;
  const walk = (a: unknown, b: unknown, path: string) => {
    if (TIMING.test(path)) return;
    if (typeof a === "number" && typeof b === "number") {
      numericFields++;
      const difference = Math.abs(a - b),
        tolerance = absoluteTolerance + relativeTolerance * Math.abs(a);
      maxAbsoluteDifference = Math.max(maxAbsoluteDifference, difference);
      if (!Number.isFinite(a) || !Number.isFinite(b) || difference > tolerance)
        differences.push({ path, before: a, after: b, difference, tolerance });
    } else if (
      a &&
      b &&
      typeof a === "object" &&
      typeof b === "object" &&
      Array.isArray(a) === Array.isArray(b)
    ) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)]))
        walk(
          (a as Record<string, unknown>)[key],
          (b as Record<string, unknown>)[key],
          path ? `${path}.${key}` : key,
        );
    } else if (a !== b) differences.push({ path, before: a, after: b });
  };
  const pa = before.result.reproducibility,
    pb = after.result.reproducibility;
  if (stable(pa.engine) !== stable(pb.engine))
    warnings.push(
      "Версия движка, исходного кода или численных библиотек изменилась.",
    );
  if (pa.returns_matrix_sha256 !== pb.returns_matrix_sha256)
    warnings.push("SHA-256 использованной матрицы доходностей изменился.");
  if (stable(pa.source_series) !== stable(pb.source_series))
    warnings.push(
      "Идентификаторы, версии или даты обновления исходных рядов отличаются.",
    );
  if (stable(before.request) !== stable(after.request))
    warnings.push("Полные API-запросы отличаются.");
  if (before.kind !== after.kind)
    warnings.push("Сравниваются разные виды задания.");
  if (pa.tax_methodology !== pb.tax_methodology) {
    warnings.push(
      "В снимках разные методологии налога на прирост капитала. Результаты напрямую несопоставимы.",
    );
    return { differences, warnings, numericFields, maxAbsoluteDifference };
  }
  if (
    before.kind === "bootstrap" &&
    after.kind === "bootstrap" &&
    ((before.result as BootstrapResult).methodology ??
      "stationary_bootstrap") !==
      ((after.result as BootstrapResult).methodology ?? "stationary_bootstrap")
  ) {
    warnings.push(
      "Снимки используют разные методологии Bootstrap. Численные результаты напрямую несопоставимы.",
    );
    return { differences, warnings, numericFields, maxAbsoluteDifference };
  }
  // Provenance is compared explicitly above. Runtime and solver iteration counts
  // are observational diagnostics, not numerical portfolio reproducibility.
  const { reproducibility: _pa, ...a } = before.result;
  const { reproducibility: _pb, ...b } = after.result;
  walk(a, b, "result");
  return { differences, warnings, numericFields, maxAbsoluteDifference };
}
export function downloadJson(filename: string, value: unknown): void {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }),
  );
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

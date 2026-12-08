import { linearQuantile } from "./statistics";

export const stabilityMetrics = {
  cagr: "CAGR",
  sharpe: "Sharpe",
  sortino: "Sortino",
  calmar: "Calmar",
  volatility: "Волатильность",
  drawdown: "Максимальная просадка",
  annualized_capital_gains_tax: "Годовой налог",
  annualized_commissions: "Годовые комиссии",
  annualized_turnover: "Годовой оборот",
} as const;

export type StabilityMetric = keyof typeof stabilityMetrics;
export const direction = (metric: StabilityMetric) =>
  ["cagr", "sharpe", "sortino", "calmar"].includes(metric) ? 1 : -1;
export const isRatio = (metric: StabilityMetric) =>
  ["sharpe", "sortino", "calmar"].includes(metric);
export const unit = (metric: StabilityMetric) =>
  isRatio(metric) ? "" : " п. п.";
export const scale = (metric: StabilityMetric) => (isRatio(metric) ? 1 : 100);

interface Distribution {
  mean: number | null;
  median: number | null;
  sd: number | null;
  p5: number | null;
  p95: number | null;
  min: number | null;
  max: number | null;
  mae?: number | null;
}

export interface StabilitySample {
  data_versions?: Record<string, string> | null;
  sample_id: string;
  history_revision?: string | null;
  count: number;
  period: [string, string];
  fingerprint: string;
  notes: string[];
  rules: { id: string; label: string }[];
  diagnostics: {
    assets: { ticker: string; cagr: Distribution; volatility: Distribution }[];
    correlations: ({ pair: string } & Distribution)[];
  } | null;
}

export interface StabilityPreview {
  slots: {
    id: number;
    ticker: string;
    class: string | null;
    weight: number;
    replacements: number;
    candidates: string[];
  }[];
  potential: string;
}

export interface StabilityResult {
  sample_id: string;
  rules: { id: string; label: string }[];
  metrics: StabilityMetric[];
  weights: number[];
  return_basis: "nominal" | "real";
  rows: {
    history: [string, string];
    months: number;
    tickers: string[];
    asset_ids: number[];
    values: (number | null)[][];
    counts: number[];
    average_weights: number[][];
    deviations: number[][];
  }[];
}

function average(values: number[]) {
  return values.length
    ? values.reduce((a, b) => a + b, 0) / values.length
    : null;
}

function distribution(values: number[]): Distribution {
  const mean = average(values);
  if (mean == null)
    return {
      mean,
      median: null,
      sd: null,
      p5: null,
      p95: null,
      min: null,
      max: null,
    };
  values.sort((a, b) => a - b);
  return {
    mean,
    median: linearQuantile(values, 0.5),
    sd:
      values.length > 1
        ? Math.sqrt(
            values.reduce((sum, x) => sum + (x - mean) ** 2, 0) /
              (values.length - 1),
          )
        : null,
    p5: linearQuantile(values, 0.05),
    p95: linearQuantile(values, 0.95),
    min: values[0],
    max: values.at(-1)!,
  };
}

function pairedDelta(rule: number | null, reference: number | null) {
  return rule == null || reference == null ? null : rule - reference;
}

export function stabilityHeatmapRows(
  result: StabilityResult,
  benchmark: string,
) {
  const baseline = result.rules.findIndex(({ id }) => id === benchmark);
  return result.metrics.map((metric, index) => {
    const cells = result.rules.map((_, i) => {
      let sum = 0;
      let count = 0;
      for (const { values } of result.rows) {
        const delta = pairedDelta(values[i][index], values[baseline][index]);
        if (delta == null) continue;
        sum += delta;
        count++;
      }
      return { mean: count ? (sum / count) * scale(metric) : null, count };
    });
    const cap = Math.max(...cells.map(({ mean }) => Math.abs(mean ?? 0)));
    return {
      metric,
      cells,
      colors: cells.map(({ mean }) =>
        mean == null ? null : cap === 0 ? 0 : (direction(metric) * mean) / cap,
      ),
    };
  });
}

export function summarizeStability(
  result: StabilityResult,
  metric: StabilityMetric,
  benchmark: string,
  plateauMetric: StabilityMetric,
  tolerance: number,
) {
  const index = result.metrics.indexOf(metric);
  const baseline = result.rules.findIndex(({ id }) => id === benchmark);
  const plateauIndex = result.metrics.indexOf(plateauMetric);
  const favorable = direction(plateauMetric);
  const best = result.rows.map(({ values }) =>
    Math.max(
      -Infinity,
      ...values.flatMap((rule) =>
        rule[plateauIndex] == null ? [] : [rule[plateauIndex]! * favorable],
      ),
    ),
  );
  const deltaScale = scale(metric);
  const columnMean = (metric: StabilityMetric, i: number) =>
    average(
      result.rows.flatMap(({ values }) => {
        const value = values[i][result.metrics.indexOf(metric)];
        return value == null ? [] : [value];
      }),
    );
  const rows = result.rules.map((rule, i) => {
    const values = result.rows.flatMap(({ values }) => {
      const delta = pairedDelta(values[i][index], values[baseline][index]);
      return delta == null ? [] : [delta * deltaScale];
    });
    const counts = result.rows.map((row) => row.counts[i]);
    let maxDeviation = 0;
    let plateauCount = 0;
    let plateauAvailable = 0;
    for (const [j, row] of result.rows.entries()) {
      const value = row.values[i][plateauIndex];
      if (value != null && Number.isFinite(best[j])) {
        plateauAvailable++;
        if (
          (best[j] - favorable * value) * scale(plateauMetric) <=
          tolerance + 1e-10
        )
          plateauCount++;
      }
      maxDeviation = Math.max(maxDeviation, ...row.deviations[i]);
    }
    return {
      ...rule,
      ...distribution(values),
      valid: values.length,
      win: average(
        values.map((value) => Number(direction(metric) * value > 1e-10)),
      ),
      plateau: plateauAvailable ? plateauCount / plateauAvailable : null,
      plateauAvailable,
      count: average(counts),
      annualCount: average(
        counts.map((value, j) => (value * 12) / result.rows[j].months),
      ),
      noRebalancing: average(counts.map((value) => Number(value === 0))),
      maxDeviation,
      turnover: columnMean("annualized_turnover", i),
      tax: columnMean("annualized_capital_gains_tax", i),
      commissions: columnMean("annualized_commissions", i),
    };
  });
  return rows;
}

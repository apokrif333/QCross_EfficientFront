export const MARKET_RANGES = [
  ["cagr", "Долгосрочная CAGR, %", 0, 20, 100],
  ["base_vol", "Базовая волатильность, %", 5, 40, 100],
  ["crisis_slope", "Годовой лог-наклон в кризис, %", -80, -5, 100],
  ["crisis_vol", "Волатильность в кризис, %", 15, 80, 100],
  ["crisis_months", "Кризис, мес.", 1, 36, 1],
  ["recovery_months", "Восстановление, мес.", 1, 36, 1],
] as const;

export type MarketConfig = {
  paths: number;
  months: number;
  seed: number;
  innovations: "normal" | "student_t";
} & Record<(typeof MARKET_RANGES)[number][0], [number, number]>;

export const DEFAULT_MARKETS: MarketConfig = {
  paths: 10000,
  months: 360,
  seed: 42,
  innovations: "normal",
  cagr: [0, 0.2],
  base_vol: [0.05, 0.4],
  crisis_slope: [-0.8, -0.05],
  crisis_vol: [0.15, 0.8],
  crisis_months: [1, 36],
  recovery_months: [1, 36],
};

export interface MarketsResult {
  market_id: string;
  config: MarketConfig;
  warmup: number;
  split_sizes: [number, number, number];
  held_out_axes: string[];
  held_out_paths: number;
  reused: boolean;
}

export interface AnalysisSettings {
  hedge_return: number;
  cagr_tolerance: number;
  transaction_fee_rate: number;
  capital_gains_tax_rate: number;
  a_min: number;
  a_max: number;
  b_values: number[];
  c_values: number[];
}

export type Distribution = Record<
  "mean" | "median" | "sd" | "p5" | "p95" | "min" | "max",
  number | null
>;

export interface AdaptiveResult {
  market_id: string;
  settings: AnalysisSettings;
  formula: [number, number, number] | null;
  train_best_formula: [number, number, number] | null;
  best_fixed: number;
  best_fixed_feasible: boolean;
  static_exposure: number | null;
  optimized_static?: {
    risk_exposure: number;
    train: { cagr: number; drawdown: number };
    validation: { cagr: number; drawdown: number };
  } | null;
  test_paths: number;
  test: Record<
    string,
    { paths: number; strategies: Record<string, Record<string, Distribution>> }
  >;
  period_histogram: number[];
  length_heatmap: { s: number[]; vr: number[]; lengths: number[][] } | null;
  train_floor: number;
  validation_floor: number;
  sensitivity: {
    a: number;
    b: number;
    c: number;
    train_cagr: number;
    train_drawdown: number;
    validation_cagr: number;
    validation_drawdown: number;
    feasible: boolean;
    feasible_neighbors?: number;
    neighbors?: number;
  }[];
}

export interface ExampleResult {
  months: (number | string)[];
  paths: Record<
    string,
    {
      wealth: (number | null)[];
      metrics: Record<string, number | null>;
      commissions: number;
      taxes: number;
      turnover: number;
      risk_exposure: number;
    }
  >;
  lengths: number[] | null;
  ticker?: string;
  baseline_month?: string;
  market_type?: string;
  held_out?: boolean;
  temporal?: Record<AdaptiveTemporalHorizon, AdaptiveTemporalResult>;
}

export interface RealResult extends ExampleResult {
  analysis_job_id: string;
  parameters: Pick<
    AdaptiveResult,
    "best_fixed" | "static_exposure" | "settings"
  > & {
    formula: NonNullable<AdaptiveResult["formula"]>;
    optimized_static_exposure: number | null;
  };
}

export type AdaptiveTemporalHorizon = "5" | "10" | "20";
export type AdaptiveWindowMode = "rolling" | "disjoint";
export type AdaptiveWindowMetric =
  "cagr" | "volatility" | "drawdown" | "sharpe" | "risk_exposure";
export type AdaptiveAdvantageMetric =
  "cagr_delta" | "sharpe_delta" | "volatility_reduction" | "drawdown_reduction";

export interface AdaptiveTemporalResult {
  windows: {
    start: string;
    end: string;
    strategies: Record<string, Record<AdaptiveWindowMetric, number | null>>;
    advantages: Record<string, Record<AdaptiveAdvantageMetric, number | null>>;
  }[];
  summaries: Record<
    AdaptiveWindowMode,
    Record<
      string,
      Record<
        AdaptiveAdvantageMetric,
        Distribution & { count: number; win_share: number | null }
      >
    >
  >;
}

export function adaptiveStrategyName(key: string) {
  return (
    {
      buy_hold: "Buy & Hold",
      adaptive: "Adaptive MOM",
      static: "Статический эталон",
      optimized_static: "Optimized Static",
    }[key] ?? `MOM ${key.slice(4)}`
  );
}

export interface AdaptiveJob<T> {
  reproducibility?: { data_versions?: Record<string, string> };
  adaptive_lab: true;
  action: string;
  data: T;
}

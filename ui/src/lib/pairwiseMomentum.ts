export interface MomentumRequest {
  instrument_ids: number[];
  start_date: string | null;
  end_date: string | null;
  interval_years: number;
  plateau_tolerance: number;
  transaction_fee_rate: number;
  capital_gains_tax_rate: number;
  risk_free_rate: number;
}

export interface MomentumPoint {
  lookback: number;
  timing_premium: number;
  plateau: boolean;
  net_cagr: number | null;
  net_volatility: number | null;
  net_drawdown: number | null;
  net_sharpe: number | null;
  net_sortino: number | null;
  calmar: number | null;
  turnover: number | null;
  annualized_commissions: number | null;
  annualized_capital_gains_tax: number | null;
  annualized_total_costs: number | null;
  time_left: number;
  time_right: number;
}

export interface MomentumScope {
  start: string;
  end: string;
  months: number;
  plateau_share: number[];
  rows: {
    left: string;
    right: string;
    left_id: number;
    right_id: number;
    points: MomentumPoint[];
  }[];
}

export interface BestMomentum {
  lookback: number;
  plateau_share: number;
  median_timing_premium: number;
}

export interface MomentumResult {
  reproducibility?: { data_versions?: Record<string, string> };
  sample_sha256: string;
  warmup_months: number;
  scopes: MomentumScope[];
  summary: {
    lookback: number;
    full_plateau_share: number;
    interval_plateau_share: number | null;
    median_timing_premium: number;
    median_net_cagr: number | null;
  }[];
  best: { full: BestMomentum; intervals?: BestMomentum };
}

export interface NullDistribution {
  historical: number;
  mean: number;
  median: number;
  p5: number;
  p95: number;
  percentile: number;
  p_value?: number;
  samples: number[];
}

export interface RandomMarketFixedLookback extends NullDistribution {
  lookback: number;
  sd: number;
  positive_share: number;
  plateau_share: number;
}

export interface RandomMarketResult {
  sample_sha256: string;
  generations: number;
  seed: number;
  temporal?: { start: string; end: string; lookback: number } | null;
  fixed_lookbacks?: Record<string, RandomMarketFixedLookback[]>;
  comparisons: Record<
    string,
    {
      lookback: number;
      plateau_share: NullDistribution;
      median_timing_premium: NullDistribution;
    }
  >;
}
import { number } from "./display";

export const lookbacks = Array.from({ length: 36 }, (_, i) => i + 1);
export const fmtPoints = (value: number | null) =>
  value == null ? "—" : `${number(value * 100, 2)} п. п.`;
export const range = (scope: { start: string; end: string }) =>
  `${scope.start} — ${scope.end}`;

export interface TemporalSettings {
  horizon_years: 5 | 10 | 20;
  window_mode: "disjoint" | "rolling";
  lookback: number;
}

export interface TemporalMomentumResult extends TemporalSettings {
  historical_job_id: string;
  sample_sha256: string;
  pair_count: number;
  intervals: {
    start: string;
    end: string;
    plateau_share: number[];
    median_timing_premium: number[];
    best: BestMomentum;
    selected_positive_share: number;
    selected_p5: number;
    selected_p95: number;
    selected_median_net_cagr_delta: number | null;
  }[];
}

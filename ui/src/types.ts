export type Method = "sample" | "ledoit_wolf" | "nonlinear" | "cv_linear";
export type Kind =
  | "frontier"
  | "cross-validation"
  | "bootstrap"
  | "resampled-frontier"
  | "rolling-efficiency"
  | "rebalancing-optimization";
export type Mode = "demo" | "live";
export type Bounds = { min: number; max: number };
export interface ApiRequest {
  portfolio_controls?: PortfolioControls;
  instrument_ids: number[];
  currency: "USD";
  start_date: string | null;
  end_date: string | null;
  covariance_method: Method;
  shrinkage_target: "identity" | "diagonal";
  return_basis?: "nominal" | "real";
  risk_free_source?: "historical_bil" | "fixed_annual";
  transaction_fee_rate?: number;
  capital_gains_tax_rate?: number;
  rebalancing_interval_months?: number | null;
  risk_free_rate: number;
  objective: "gmv" | "max_sharpe" | "target_return" | "max_return_at_user_risk";
  target_return: number | null;
  asset_constraints: Record<string, Bounds>;
  group_constraints: Record<string, Bounds>;
  asset_groups?: Record<string, number>;
  user_weights?: Record<string, number> | null;
  frontier_points: number;
  cv_folds: number;
  bootstrap_iterations: number;
  expected_block_length: number;
  random_seed: number;
  bootstrap_objectives:
    | ("gmv" | "max_sharpe" | "target_return" | "max_return_at_user_risk")[]
    | null;
  risk_aversions: number[] | null;
  include_efficiency_robustness?: boolean;
  include_paired_comparison?: boolean;
  rolling_window_months?: number;
  rolling_step_months?: number;
}
export interface PortfolioControls {
  mode: "none" | "downside_vol" | "trend" | "trend_tv";
  satellite_share?: number;
  trading_threshold?: 0.1 | null;
  hedge_weights: Record<string, number>;
  downside_vol?: {
    target_annual: number;
    lookback_months: number;
    tv_mode?: "portfolio" | "per_asset";
    destination?: "hedge" | "remaining";
  };
  trend?: {
    destination: "remaining" | "hedge";
    asset_rules: Record<
      string,
      { indicator: "disabled" | "sma" | "momentum"; lookback_months: number }
    >;
    sensitivity_asset?: string | null;
  };
}
export interface Engine {
  name: string;
  version: string;
  source_sha256: string;
  dependencies: Record<string, string>;
}
export interface SeriesIdentity {
  instrument_id: number;
  series_id: number;
  series_version: string;
  series_sha256: string;
  last_updated_at: string;
  source: string;
  currency: string;
  observation_count: number;
}
export interface Provenance {
  data_versions?: Record<string, string>;
  tax_methodology?: string;
  engine: Engine;
  returns_matrix_sha256: string;
  reference_panel_sha256?: string;
  matrix_encoding: string;
  source_series: SeriesIdentity[];
  api_request?: ApiRequest;
  random_seed?: number;
  optimization_parameters?: unknown;
}
export interface Instrument {
  id: number;
  ticker: string;
  name: string | null;
  category: string | null;
  groups: string[];
  start_date: string;
  end_date: string;
  observation_count: number;
  series_id: number;
}
export interface Catalog {
  engine: Engine;
  instruments: Instrument[];
}
export interface BenchmarkRequest {
  instrument_id: number;
  currency: "USD";
  start_month: string;
  end_month: string;
  return_basis: "nominal" | "real";
  transaction_fee_rate: number;
  capital_gains_tax_rate: number;
  inflation_version: string | null;
}
export interface BenchmarkHistory {
  request: BenchmarkRequest;
  ticker: string;
  series_id: number;
  months: string[];
  gross: (number | null)[];
  net: (number | null)[];
}
export interface BenchmarkSelection {
  instrument_id: number;
  histories: BenchmarkHistory[];
}
export interface Metrics {
  trading_costs?: TradingCosts;
  tax_insolvent?: boolean;
  rolling_3y?: { positive: number; total: number };
  wealth_history?: {
    months: string[];
    net: (number | null)[];
    gross: (number | null)[];
  };
  expected_return: number;
  volatility: number;
  historical_volatility?: number;
  sharpe_ratio: number | null;
  historical_sharpe_ratio?: number | null;
  risk_free_mean_return?: number;
  historical_cagr: number | null;
  historical_max_drawdown: number;
}
export interface Portfolio {
  status: string;
  weights: Record<string, number> | null;
  metrics: Metrics | null;
  diagnostics: Record<string, unknown>;
  target_return?: number;
  risk_aversion?: number;
  feasible?: boolean;
  label?: string;
}
export interface Period {
  start: string;
  end: string;
  observations: number;
}
export interface BaseResult {
  simulation_settings?: {
    transaction_fee_rate: number;
    capital_gains_tax_rate?: number;
    rebalancing_interval_months: number | null;
  };
  paired_comparison?: PairedComparison | null;
  return_basis?: "nominal" | "real";
  risk_free_source?: "historical_bil" | "fixed_annual";
  reference_metadata?: Record<string, unknown>;
  risk_free_mean_return?: number;
  differential_covariance_parameters?: Record<string, unknown>;
  differential_covariance_diagnostics?: Record<string, unknown>;
  asset_portfolios?: Record<string, Portfolio>;
  status: "complete" | "incomplete";
  assets: string[];
  currency: "USD";
  period: Period;
  source_metadata: {
    instrument_id: number;
    ticker: string;
    groups: string[];
    series_id: number;
    start_date: string;
    end_date: string;
  }[];
  covariance_method: Method;
  covariance_parameters: Record<string, unknown>;
  covariance_diagnostics: Record<string, unknown>;
  warnings: string[];
  execution_seconds: number;
  reproducibility: Provenance;
}
export interface FrontierResult extends BaseResult {
  portfolio_controls?: {
    months: string[];
    config?: PortfolioControls;
    baseline: Pick<RebalancingStrategy, "net_wealth"> &
      Partial<Pick<RebalancingStrategy, "gross_wealth">>;
    controlled: Pick<RebalancingStrategy, "net_wealth"> &
      Partial<Pick<RebalancingStrategy, "gross_wealth">>;
  };
  user_portfolio?: Portfolio | null;
  frontier: Portfolio[];
  gmv: Portfolio;
  max_sharpe: Portfolio;
  equal_weight: Portfolio;
  selected_portfolio: Portfolio;
  maximum_return: Portfolio;
}
export interface Fold {
  fold: number;
  training_direction: "train_before_validation" | "train_after_validation";
  status: string;
  weights: Record<string, number> | null;
  training: Period & { segments: Period[] };
  validation: Period;
  training_metrics?: Metrics | null;
  validation_metrics?: {
    trading_costs?: TradingCosts;
    tax_insolvent?: boolean;
    historical_cagr?: number | null;
    historical_max_drawdown?: number | null;
    realized_annual_arithmetic_return: number;
    realized_annual_volatility: number;
    realized_sharpe_ratio: number | null;
    realized_total_return: number;
  } | null;
  diagnostics: Record<string, unknown>;
  paired_comparison?: PairedComparison["results"][number] | null;
}
export interface ConsensusSharpe {
  modeled_volatility: number;
  historical_volatility: number | null;
  modeled_sharpe: number | null;
  historical_sharpe: number | null;
}
export type RegretAggregation = "mean" | "rmse" | "minimax";
export interface ConsensusPortfolio {
  evaluation: "retrospective_validation_optimization";
  status: string;
  diagnostics: Record<string, unknown>;
  weights: Record<string, number> | null;
  weights_comparison: Record<
    "user" | "full_history" | "averaged_train",
    Record<string, number> | null
  >;
  regret:
    | (Record<
        "mean" | "median" | "p5" | "p95" | "minimum" | "maximum",
        number
      > &
        Partial<Record<"rmse" | "standard_deviation", number>>)
    | null;
  mean_metrics?: Record<string, number | null> | null;
  folds: {
    fold: number;
    validation: Period;
    individual_status: string;
    individual_value: number | null;
    consensus_value: number | null;
    regret: number | null;
    constraint_satisfied: boolean | null;
    minimum_return?: number | null;
    adjusted_minimum_return?: number | null;
    individual_modeled_return?: number | null;
    maximum_individual_return?: number | null;
    diagnostic_common_return?: number | null;
    consensus_modeled_return?: number | null;
    volatility_limit?: number | null;
    adjusted_volatility_limit?: number | null;
    minimum_achievable_volatility?: number | null;
    shortfall?: number | null;
    original_constraint_satisfied?: boolean | null;
    individual_modeled_volatility?: number | null;
    consensus_modeled_volatility?: number | null;
    risk_budget_source?: string | null;
    reason?: string | null;
    individual_sharpe?: ConsensusSharpe | null;
    consensus_sharpe?: ConsensusSharpe | null;
    sharpe_warning?: string | null;
    optimization_error?: string | null;
    realized_metrics?: Record<string, number | null> | null;
    realized_error?: string | null;
    individual_realized_metrics?: Record<string, number | null> | null;
    individual_realized_error?: string | null;
  }[];
}

export interface CVResult extends BaseResult {
  objective?: ApiRequest["objective"];
  combined_comparison?: CombinedComparison | null;
  cv_folds: number;
  methodology: "bidirectional_one_sided_block_kfold";
  total_observations: number;
  validation_observations: number;
  validation_coverage_fraction: number;
  validation_interpretation: string;
  original: Portfolio;
  ensemble: Portfolio | null;
  stability: {
    standard_deviation: Record<string, number>;
    minimum: Record<string, number>;
    maximum: Record<string, number>;
    mean_absolute_weight_deviation: number;
    maximum_weight_deviation: number;
    mean_allocation_turnover_from_original: number;
    lower_bound_frequency: Record<string, number>;
    upper_bound_frequency: Record<string, number>;
  } | null;
  efficiency_robustness?: EfficiencyDistribution | null;
  folds: (Fold & { efficiency_robustness?: EfficiencyDistance })[];
  cross_fold_consensus?: Partial<
    Record<ApiRequest["objective"], ConsensusPortfolio>
  > | null;
  consensus_aggregations?: Partial<
    Record<
      ApiRequest["objective"],
      Record<RegretAggregation, ConsensusPortfolio>
    >
  > | null;
  validation_competitors?: Partial<
    Record<
      ApiRequest["objective"],
      Record<"train" | "consensus", PairedComparison> &
        Partial<Record<"rmse" | "minimax", PairedComparison>>
    >
  > | null;
}
export interface EfficiencyDistance {
  status: string;
  user_weights?: Record<string, number>;
  user_expected_return?: number | null;
  user_volatility?: number | null;
  return_shortfall: number | null;
  excess_volatility: number | null;
  diagnostics: Record<string, unknown>;
}
export interface EfficiencyDistribution {
  tax_insolvent_count?: number;
  user_portfolio_mode?: "passive" | "controlled";
  user_weights: Record<string, number>;
  evaluation?: string;
  valid_count: number;
  failed_count: number;
  horizon?: {
    months: number;
    years: number;
    initial_wealth: number;
    sample_length_policy: string;
    rebalancing: string;
  };
  distributions?: Record<string, BootstrapMetricDistribution>;
  gross_distributions?: Record<string, BootstrapMetricDistribution>;
  return_shortfall: {
    mean: number;
    median: number;
    p5: number;
    p95: number;
    minimum?: number;
    maximum: number;
  } | null;
  excess_volatility: {
    mean: number;
    median: number;
    p5: number;
    p95: number;
    minimum?: number;
    maximum: number;
  } | null;
  results?: (EfficiencyDistance & {
    window_number?: number;
    start_month?: string;
    end_month?: string;
    fold?: number;
    iteration?: number;
    observations?: number;
    portfolio_metrics?: Record<string, number | null>;
  })[];
}
export interface BootstrapMetricDistribution {
  mean: number | null;
  median: number | null;
  standard_deviation?: number | null;
  p5: number | null;
  p95: number | null;
  minimum: number | null;
  maximum: number | null;
  valid_count: number;
  unavailable_count: number;
  horizon_months: number;
  horizon_years: number;
  annualized: boolean;
  units: string;
}
export interface WeightStats {
  original: number | null;
  mean: number;
  median: number;
  standard_deviation: number;
  p5: number;
  p95: number;
  minimum: number;
  maximum: number;
  lower_bound_frequency: number;
  upper_bound_frequency: number;
}
export interface BootstrapObjective {
  tax_insolvent_count?: number;
  horizon?: EfficiencyDistribution["horizon"];
  distributions?: EfficiencyDistribution["distributions"];
  gross_distributions?: EfficiencyDistribution["gross_distributions"];
  status: string;
  computational_status?: string | null;
  target_return?: number | null;
  target_feasibility_rate?: number | null;
  target_feasible_iterations?: number | null;
  target_infeasible_iterations?: number | null;
  numerical_failure_iterations?: number | null;
  feasibility_unknown_iterations?: number | null;
  original_target_feasible?: boolean | null;
  statistics_condition?: string | null;
  averaging_policy?: string | null;
  resampled_target_evaluation?: {
    expected_return: number;
    target_return: number;
    target_shortfall: number;
    target_surplus: number;
    meets_target: boolean;
    evaluation: string;
    target_guaranteed: boolean;
  } | null;
  requested_iterations: number;
  successful_iterations: number;
  failed_iterations: number;
  original: Portfolio;
  resampled: Portfolio | null;
  stability: {
    assets: Record<string, WeightStats>;
    allocation_distance: {
      mean: number;
      median: number;
      p5: number;
      p95: number;
    } | null;
  } | null;
  iterations: {
    iteration: number;
    status: string;
    weights: Record<string, number> | null;
    folds?: {
      fold: number;
      status: string;
      weights: Record<string, number> | null;
    }[];
    metrics?: Metrics;
    diagnostics?: Record<string, unknown>;
    reason?: string;
  }[];
  failure_reasons: Record<string, number>;
  failures: unknown[];
}
export interface BootstrapResult extends BaseResult {
  methodology?: string;
  cv_folds?: number;
  validation_sample_fingerprint?: string;
  portfolio_control_cache?: BootstrapControlCache;
  portfolio_control_samples?: BootstrapControlSample[];
  passive_portfolio_metrics?: Pick<
    EfficiencyDistribution,
    "horizon" | "distributions" | "gross_distributions" | "tax_insolvent_count"
  > | null;
  conditional_bootstrap: boolean;
  sample_fingerprint: string;
  bootstrap_sample_id?: string | null;
  objectives: Record<string, BootstrapObjective>;
  efficiency_robustness?: EfficiencyDistribution | null;
  trend_sensitivity?: BootstrapTrendSensitivity | null;
  downside_sensitivity?: DownsideSensitivity | null;
  combined_sensitivity?: CombinedSensitivity | null;
}
export interface BootstrapSamplesResult {
  sample: {
    sample_id: string;
    start: string;
    end: string;
    observations: number;
    bootstrap_iterations: number;
    cv_folds: number;
  };
  reused: boolean;
}
export type ControlStrategy = "passive" | "trend" | "downside_vol" | "trend_tv";
export type CombinedParameter = "trend_lookback" | "tv_lookback" | "tv_target";
export interface CombinedSensitivity {
  scope: "historical" | "bootstrap_validation";
  iterations: number;
  validation_sample_fingerprint: string | null;
  points: {
    parameter: CombinedParameter;
    value: number;
    net: Record<string, number | null>;
    gross: Record<string, number | null>;
  }[];
}
export interface CombinedDistribution {
  mean: number | null;
  median: number | null;
  p5: number | null;
  p95: number | null;
  count: number;
}
export interface CombinedComparison {
  requested: number;
  valid: number;
  validation_sample_fingerprint: string | null;
  strategies: Record<
    ControlStrategy,
    Record<"net" | "gross", Record<string, CombinedDistribution>>
  >;
  comparisons: Record<
    Exclude<ControlStrategy, "trend_tv">,
    {
      differences: Record<string, CombinedDistribution & { wins: number }>;
      joint_count: number;
      cagr_preserved_lower_volatility: number;
      cagr_preserved_lower_drawdown: number;
      lower_volatility_and_drawdown: number;
      cagr_loss_when_risk_falls: CombinedDistribution;
    }
  >;
}
export type DownsideStrategy =
  "portfolio" | "per_asset_hedge" | "per_asset_remaining";
export type DownsideSensitivityStats = Record<
  "cagr" | "drawdown" | "volatility",
  number | null
>;
export interface DownsideSensitivityBenchmark {
  gross: DownsideSensitivityStats;
  net: DownsideSensitivityStats;
  objective?: string | null;
}
export interface DownsideSensitivity {
  scope: "historical" | "bootstrap_validation";
  iterations: number;
  validation_sample_fingerprint: string | null;
  target_annual: number;
  lookback_months: number;
  passive: DownsideSensitivityBenchmark;
  optimized: DownsideSensitivityBenchmark | null;
  points: (DownsideSensitivityBenchmark & {
    strategy: DownsideStrategy;
    target_annual: number;
    lookback_months: number;
  })[];
}
export interface BootstrapControlSample {
  status?: string;
  baseline?: BootstrapControlPath;
  controlled?: BootstrapControlPath;
}
export type ControlTemporalHorizon = "5" | "10" | "20";
export interface ControlTemporalDeltas {
  cagr_delta: (number | null)[];
  volatility_reduction: (number | null)[];
  drawdown_reduction: (number | null)[];
  sharpe_delta: (number | null)[];
}
export interface ControlTemporalSensitivity {
  windows: Record<ControlTemporalHorizon, { start: string; end: string }[]>;
  parameters: Partial<
    Record<
      CombinedParameter,
      {
        values: number[];
        horizons: Record<
          ControlTemporalHorizon,
          { net: ControlTemporalDeltas; gross: ControlTemporalDeltas }[]
        >;
      }
    >
  >;
}
export interface TradingCosts {
  total_commissions?: number;
  annualized_commissions?: number;
  total_capital_gains_tax?: number;
  annualized_capital_gains_tax?: number;
  total_costs?: number;
  annualized_total_costs?: number;
  unpaid_capital_gains_tax?: number;
}
interface BootstrapControlPath extends TradingCosts {
  net?: Partial<SimulationStats> & { calmar_ratio?: number | null };
  annualized_turnover?: number;
}
type BootstrapTrendMetrics = [
  cagr: number | null,
  drawdown: number | null,
  volatility: number | null,
];
export type BootstrapTrendPoint =
  | BootstrapTrendMetrics
  | [
      ...net: BootstrapTrendMetrics,
      ...gross: BootstrapTrendMetrics,
      annualizedCommissions: number | null,
      annualizedTax?: number | null,
      annualizedCosts?: number | null,
      totalCommissions?: number | null,
      totalTax?: number | null,
      totalCosts?: number | null,
      unpaidTax?: number | null,
      netSharpe?: number | null,
      netSortino?: number | null,
      grossSharpe?: number | null,
      grossSortino?: number | null,
    ];
// The outer array is ordered by lookback (1–36 months) and the inner by generation.
export type BootstrapTrendSeries = BootstrapTrendPoint[][];
export interface BootstrapTrendSensitivity {
  iterations: number;
  validation_sample_fingerprint?: string;
  commission_basis?: "pretrade_nav";
  tax_methodology?: string;
  metric_order?: string[];
  portfolio: BootstrapTrendSeries;
  by_asset: Record<string, BootstrapTrendSeries>;
}
export interface ResampledResult extends BaseResult {
  user_portfolio_mode?: "passive" | "controlled";
  user_sample_diagnostics?: {
    reused_samples?: number;
    computed_samples?: number;
    cache_status?: string;
    successful_samples: number;
    failed_control_samples: number;
    excluded_frontier_samples: number;
    failures: { iteration: number; reason: string }[];
  };
  frontier: Portfolio[];
  user_portfolio?: Portfolio | null;
  user_sample_average?: {
    expected_return: number;
    volatility: number;
    successful_samples: number;
  } | null;
  risk_aversions: number[];
  requested_iterations: number;
  successful_iterations: number;
  failed_iterations: number;
  failure_reasons: Record<string, number>;
  conditional_bootstrap: boolean;
}
export interface BootstrapControlCache {
  version: 1;
  tax_methodology?: string;
  key: string;
  original: Record<string, unknown>;
  samples: {
    indices_sha256: string;
    expected_return: number | null;
    volatility: number | null;
    error: string | null;
  }[];
}
export type Result = (
  | RebalancingResult
  | FrontierResult
  | CVResult
  | BootstrapResult
  | ResampledResult
  | RollingEfficiencyResult
) & { asset_trend_sensitivity?: Record<string, AssetTrendSensitivityResult> };
export interface RollingEfficiencyResult {
  status: "complete" | "incomplete";
  methodology: string;
  window_months: number;
  step_months: number;
  covariance_method: Method;
  requested_cv_folds: number;
  effective_cv_folds: number | null;
  user_weights: Record<string, number>;
  return_basis: "nominal" | "real";
  risk_free_source: "historical_bil" | "fixed_annual";
  period: Period;
  assets: string[];
  currency: "USD";
  source_metadata: BaseResult["source_metadata"];
  reference_metadata?: Record<string, unknown>;
  covariance_parameters?: Record<string, unknown>;
  covariance_diagnostics?: Record<string, unknown>;
  differential_covariance_parameters?: Record<string, unknown>;
  differential_covariance_diagnostics?: Record<string, unknown>;
  warnings: string[];
  execution_seconds: number;
  windows: (EfficiencyDistance & {
    window_number: number;
    start_month: string;
    end_month: string;
    observations: number;
    effective_cv_folds: number | null;
    covariance_parameters: Record<string, unknown>;
    covariance_diagnostics: Record<string, unknown>;
  })[];
  summary: Omit<
    EfficiencyDistribution,
    "user_weights" | "results" | "evaluation"
  >;
  reproducibility: Provenance;
}
export interface Calculation {
  id: string;
  kind: Kind;
  request: ApiRequest;
  result: Result;
  origin: Mode;
  created_at: string;
}
export interface Job<T = Result> {
  job_id: string;
  kind:
    | Kind
    | "stability-samples"
    | "stability-analysis"
    | "factor-analysis"
    | "factor-samples"
    | "factor-bootstrap"
    | "factor-detail"
    | "asset-trend-sensitivity"
    | "bootstrap-trend-sensitivity"
    | "bootstrap-samples"
    | "bootstrap-calibration"
    | "bootstrap-calibration-holdout"
    | "pairwise-momentum"
    | "pairwise-momentum-random"
    | "pairwise-momentum-temporal"
    | "adaptive-markets"
    | "adaptive-momentum"
    | "adaptive-momentum-path"
    | "adaptive-momentum-real"
    | "bootstrap-downside-sensitivity"
    | "bootstrap-combined-sensitivity";
  bootstrap_trend_sensitivity_available?: boolean;
  bootstrap_downside_sensitivity_available?: boolean;
  bootstrap_combined_sensitivity_available?: boolean;
  status: "running" | "completed" | "failed" | "timed_out" | "cancelled";
  result_url: string;
  status_url: string;
  timeout_seconds: number;
  elapsed_seconds: number;
  progress?: {
    phase:
      | "starting"
      | "reference"
      | "scoring"
      | "summarizing"
      | "transferring"
      | "completed";
    completed_steps: number;
    total_steps?: number | null;
    fold_index?: number | null;
    total_folds?: number | null;
    block_length?: number | null;
  } | null;
  error: string | null;
  result?: T | null;
}
export interface Snapshot {
  schema: "qcross-portfolio-lab/v1";
  created_at: string;
  instruments: Instrument[];
  calculations: Calculation[];
  benchmark?: BenchmarkSelection;
}
export interface DemoBundle {
  catalog: Catalog;
  calculations: Calculation[];
}
export const METHODS: {
  value: Method;
  name: string;
  short: string;
  color: string;
}[] = [
  {
    value: "sample",
    name: "Sample Covariance",
    short: "Sample",
    color: "#256478",
  },
  {
    value: "ledoit_wolf",
    name: "Ledoit–Wolf Linear Shrinkage",
    short: "Ledoit–Wolf",
    color: "#b98943",
  },
  {
    value: "nonlinear",
    name: "Analytical Nonlinear Shrinkage",
    short: "Nonlinear",
    color: "#7b7099",
  },
  {
    value: "cv_linear",
    name: "Cross-Validated Linear Shrinkage",
    short: "CV Linear",
    color: "#579b7d",
  },
];
export const DEFAULT_REQUEST: ApiRequest = {
  rebalancing_interval_months: 12,
  transaction_fee_rate: 0,
  capital_gains_tax_rate: 0,
  return_basis: "nominal",
  risk_free_source: "historical_bil",
  instrument_ids: [1, 175, 243],
  currency: "USD",
  start_date: "1990-01-01",
  end_date: null,
  covariance_method: "nonlinear",
  shrinkage_target: "identity",
  risk_free_rate: 0.03,
  objective: "gmv",
  target_return: null,
  asset_constraints: {},
  group_constraints: {},
  frontier_points: 51,
  cv_folds: 4,
  bootstrap_iterations: 100,
  expected_block_length: 7,
  random_seed: 42,
  bootstrap_objectives: ["gmv", "max_sharpe"],
  risk_aversions: null,
  include_efficiency_robustness: true,
  rolling_window_months: 120,
  rolling_step_months: 12,
};

export interface PairedComparison {
  analysis_version?: string;
  user_portfolio_mode?: "passive" | "controlled";
  user_weights?: Record<string, number>;
  valid_count: number;
  failed_count: number;
  requested_comparisons: number;
  generated_datasets?: number;
  horizon_months?: number;
  differences: Record<
    string,
    {
      mean: number;
      median: number;
      standard_deviation?: number;
      p5: number;
      p95: number;
      minimum: number;
      maximum: number;
      valid_count: number;
    } | null
  >;
  win_frequencies: Record<
    string,
    { fraction: number | null; denominator: number }
  >;
  results: {
    status: string;
    pair?: number;
    validation_generation?: number;
    wealth_log_f32?: { user?: string; optimized?: string };
    fold?: number;
    training_direction?: string;
    training?: Period;
    validation?: Period;
    user?: Record<string, number | null>;
    optimized?: Record<string, number | null> | null;
    differences?: Record<string, number | null>;
    weights?: Record<string, number> | null;
    fold_weights?: (Record<string, number> | null)[];
    diagnostics?: Record<string, unknown>;
  }[];
  clouds?: {
    pair: number;
    assets: Record<string, RiskReturn>;
    user: RiskReturn;
    optimized: RiskReturn | null;
  }[];
  validation_frontier?: RiskReturn[];
}
export interface BootstrapPassiveComparison extends Pick<
  PairedComparison,
  | "user_weights"
  | "valid_count"
  | "failed_count"
  | "requested_comparisons"
  | "differences"
  | "win_frequencies"
> {
  comparison_mode: "active_vs_passive";
  generated_datasets: number;
  horizon_months: number;
  results: { differences?: Record<string, number> }[];
  clouds: { active: RiskReturn; passive: RiskReturn }[];
}
export type PortfolioComparison = PairedComparison | BootstrapPassiveComparison;
export interface RiskReturn {
  expected_return: number;
  volatility: number;
}

export interface SimulationStats {
  annualized_cagr: number | null;
  annualized_arithmetic_return: number;
  annualized_volatility: number;
  historical_sharpe_ratio: number | null;
  sortino_ratio: number | null;
  maximum_drawdown: number;
  terminal_wealth: number | null;
}
type SensitivityStats = Pick<
  SimulationStats,
  "maximum_drawdown" | "annualized_cagr"
> &
  Partial<
    Pick<
      SimulationStats,
      "annualized_volatility" | "historical_sharpe_ratio" | "sortino_ratio"
    >
  > & { calmar_ratio?: number | null };
export interface TrendSensitivityPoint {
  lookback_months: number;
  gross: SensitivityStats;
  net: SensitivityStats;
  trading_costs?: TradingCosts;
}
export interface AssetTrendSensitivitySeries {
  asset_id: string;
  indicator: "sma" | "momentum";
  points: TrendSensitivityPoint[];
}
export interface AssetTrendSensitivityResult extends AssetTrendSensitivitySeries {
  reproducibility: Provenance;
}
export interface RebalancingStrategy extends TradingCosts {
  initial_net_wealth?: number;
  tax_insolvent?: boolean;
  id: string;
  label: string;
  calendar_months: number | null;
  threshold_percent: number | null;
  annual_baseline: boolean;
  net: SimulationStats;
  gross: SimulationStats;
  net_wealth: (number | null)[];
  gross_wealth: (number | null)[];
  weight_history: number[][];
  pretrade_weight_history: number[][];
  positions: number[][];
  target_history: number[][];
  net_returns: number[];
  gross_returns: number[];
  total_commissions: number;
  total_capital_gains_tax?: number;
  trade_count: number;
  rebalancing_events: number;
  annualized_turnover: number;
  maximum_weight_deviation: number;
  events: {
    month_index: number;
    date: string;
    kind: string;
    boundary: string;
    triggering_assets: string[];
    trades: Record<string, number>;
    commissions: number;
    capital_gains_tax?: number;
    unpaid_capital_gains_tax?: number;
    pretrade_nav?: number;
    turnover: number;
  }[];
}
export interface RebalancingResult extends BaseResult {
  methodology: "historical_in_sample_rebalancing_comparison_v1";
  user_weights: Record<string, number>;
  months: string[];
  transaction_fee_rate: number;
  capital_gains_tax_rate?: number;
  strategies: RebalancingStrategy[];
}

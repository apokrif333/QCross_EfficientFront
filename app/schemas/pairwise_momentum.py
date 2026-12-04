from datetime import date
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator


class PairwiseMomentumRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    instrument_ids: list[Annotated[int, Field(gt=0)]] = Field(min_length=2, max_length=15)
    start_date: date | None = None
    end_date: date | None = None
    interval_years: int = Field(default=20, ge=1)
    plateau_tolerance: float = Field(default=0.005, ge=0)
    transaction_fee_rate: float = Field(default=0, ge=0, lt=1)
    capital_gains_tax_rate: float = Field(default=0, ge=0, le=1)
    risk_free_rate: float = Field(default=0.03, gt=-1, le=1)

    @model_validator(mode="after")
    def validate_period(self):
        if len(set(self.instrument_ids)) != len(self.instrument_ids):
            raise ValueError("Select distinct instrument IDs.")
        if self.start_date and self.end_date and self.start_date > self.end_date:
            raise ValueError("start_date must not exceed end_date.")
        return self


class RandomMarketRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    historical_job_id: str
    temporal_job_id: str | None = None
    interval_index: int | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def validate_interval(self):
        if (self.temporal_job_id is None) != (self.interval_index is None):
            raise ValueError("Specify both temporal_job_id and interval_index.")
        return self


class TemporalMomentumRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    historical_job_id: str
    horizon_years: Literal[5, 10, 20] = 10
    window_mode: Literal["disjoint", "rolling"] = "disjoint"
    lookback: int = Field(default=10, ge=1, le=36)


class BestMomentum(BaseModel):
    lookback: int
    plateau_share: float
    median_timing_premium: float


class TemporalInterval(BaseModel):
    start: str
    end: str
    plateau_share: list[float]
    median_timing_premium: list[float]
    best: BestMomentum
    selected_positive_share: float
    selected_p5: float
    selected_p95: float
    selected_median_net_cagr_delta: float | None


class TemporalMomentumResult(TemporalMomentumRequest):
    methodology: Literal["pairwise_temporal_stability_v1"]
    sample_sha256: str
    pair_count: int
    intervals: list[TemporalInterval]
    reproducibility: dict[str, Any]


class MomentumPair(BaseModel):
    left: str
    right: str
    left_id: int
    right_id: int
    points: list[dict[str, int | float | bool | None]]


class MomentumScope(BaseModel):
    start: str
    end: str
    months: int
    rows: list[MomentumPair]
    plateau_share: list[float]


class PairwiseMomentumResult(BaseModel):
    methodology: Literal["pairwise_relative_momentum_v1"]
    sample_sha256: str
    warmup_months: int
    scopes: list[MomentumScope]
    summary: list[dict[str, int | float | None]]
    best: dict[str, BestMomentum]
    fixed_timing_premiums: dict[str, list[float]]
    reproducibility: dict[str, Any]


class NullDistribution(BaseModel):
    historical: float
    mean: float
    median: float
    p5: float
    p95: float
    percentile: float
    p_value: float = Field(ge=0, le=1)
    samples: list[float]


class RandomMarketComparison(BaseModel):
    lookback: int
    plateau_share: NullDistribution
    median_timing_premium: NullDistribution


class RandomMarketFixedLookback(NullDistribution):
    lookback: int = Field(ge=1, le=36)
    sd: float = Field(ge=0)
    positive_share: float = Field(ge=0, le=1)
    plateau_share: float = Field(ge=0, le=1)


class TemporalRandomInterval(BaseModel):
    start: str
    end: str
    lookback: int


class RandomMarketResult(BaseModel):
    methodology: Literal["pairwise_relative_momentum_v1"]
    sample_sha256: str
    generations: int
    seed: int
    comparisons: dict[str, RandomMarketComparison]
    fixed_lookbacks: dict[str, list[RandomMarketFixedLookback]]
    temporal: TemporalRandomInterval | None = None
    reproducibility: dict[str, Any]

from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

MarketId = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]


class SyntheticMarketsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    paths: int = Field(default=10000, ge=20, le=20000)
    months: int = Field(default=360, ge=12, le=720)
    seed: int = Field(default=42, ge=0, le=2**32 - 1)
    innovations: Literal["normal", "student_t"] = "normal"
    cagr: tuple[Annotated[float, Field(ge=0, le=0.20)], Annotated[float, Field(ge=0, le=0.20)]] = (
        0,
        0.20,
    )
    base_vol: tuple[
        Annotated[float, Field(ge=0.05, le=0.40)], Annotated[float, Field(ge=0.05, le=0.40)]
    ] = (0.05, 0.40)
    crisis_slope: tuple[
        Annotated[float, Field(ge=-0.80, le=-0.05)], Annotated[float, Field(ge=-0.80, le=-0.05)]
    ] = (-0.80, -0.05)
    crisis_vol: tuple[
        Annotated[float, Field(ge=0.15, le=0.80)], Annotated[float, Field(ge=0.15, le=0.80)]
    ] = (0.15, 0.80)
    crisis_months: tuple[Annotated[int, Field(ge=1, le=36)], Annotated[int, Field(ge=1, le=36)]] = (
        1,
        36,
    )
    recovery_months: tuple[
        Annotated[int, Field(ge=1, le=36)], Annotated[int, Field(ge=1, le=36)]
    ] = (1, 36)

    @model_validator(mode="after")
    def ordered(self):
        for key in (
            "cagr",
            "base_vol",
            "crisis_slope",
            "crisis_vol",
            "crisis_months",
            "recovery_months",
        ):
            low, high = getattr(self, key)
            if low > high:
                raise ValueError(f"{key}: minimum must not exceed maximum.")
        return self


class AdaptiveAnalysisRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    market_id: MarketId
    hedge_return: float = Field(default=0.03, gt=-1, le=1)
    cagr_tolerance: float = Field(default=0.005, ge=0, le=1)
    transaction_fee_rate: float = Field(default=0, ge=0, lt=1)
    capital_gains_tax_rate: float = Field(default=0, ge=0, le=1)
    a_min: int = Field(default=1, ge=1, le=36)
    a_max: int = Field(default=36, ge=1, le=36)
    b_values: list[Literal[0, 0.5, 1, 1.5, 2]] = Field(
        default_factory=lambda: [0, 0.5, 1, 1.5, 2], min_length=1, max_length=5
    )
    c_values: list[Literal[0, 0.5, 1, 1.5, 2]] = Field(
        default_factory=lambda: [0, 0.5, 1, 1.5, 2], min_length=1, max_length=5
    )

    @model_validator(mode="after")
    def ordered(self):
        if self.a_min > self.a_max:
            raise ValueError("a_min must not exceed a_max.")
        return self


class AdaptiveJobResult(BaseModel):
    adaptive_lab: Literal[True]
    action: Literal["markets", "analysis", "path", "real"]
    data: dict[str, Any]
    reproducibility: dict[str, Any]


class AdaptiveExampleRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    analysis_job_id: str
    index: int = Field(default=0, ge=0)


class AdaptiveRealRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    analysis_job_id: str
    instrument_id: int = Field(gt=0)

"""Local MSCI Factor Portfolio Stability Lab."""

from datetime import date
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Path, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field, model_validator
from sqlalchemy.orm import Session

from app.analytics.factor_stability import FACTORS_ONLY, RULES, load_sources, rule_list
from app.analytics.jobs import JobCapacityError
from app.api.dependencies import get_session
from app.ingestion.msci.catalog import REGIONS
from app.schemas.frontier import JobRead

router = APIRouter(prefix="/api/v1/analytics")
DatabaseSession = Annotated[Session, Depends(get_session)]


class FactorSettings(BaseModel):
    regions: list[str] = Field(
        default_factory=lambda: ["USA", "EAFE", "EM"], min_length=1, max_length=6
    )
    factors: list[str] = Field(
        default_factory=lambda: list(FACTORS_ONLY), min_length=1, max_length=5
    )
    count: int = Field(0, ge=0, le=5)
    start_date: date | None = None
    end_date: date | None = None
    history_mode: Literal["common", "maximum"] = "common"
    joint_history: bool = False
    return_basis: Literal["nominal", "real"] = "nominal"
    risk_free_source: Literal["historical_bil", "fixed_annual"] = "historical_bil"
    risk_free_rate: float = Field(0.03, gt=-1, allow_inf_nan=False)
    transaction_fee_rate: float = Field(0, ge=0, lt=1)
    capital_gains_tax_rate: float = Field(0, ge=0, le=1)
    factor_expense: float = Field(0, ge=0, lt=1)
    benchmark_expense: float = Field(0, ge=0, lt=1)
    liquidate: bool = False
    rules: list[str] = Field(
        default_factory=lambda: ["calendar_None", "calendar_12"],
        min_length=1,
        max_length=len(RULES),
    )
    window_years: Literal[0, 3, 5, 10, 15, 20] = 5
    window_mode: Literal["blocks", "rolling_12", "rolling_1"] = "rolling_12"
    train_test: bool = False
    train_years: int = Field(10, ge=3, le=40)
    test_years: int = Field(5, ge=1, le=20)
    train_criterion: Literal["median_cagr", "mean_cagr", "median_sharpe", "p5_cagr", "win_cagr"] = (
        "median_cagr"
    )
    bootstrap_years: Literal[0, 5, 10, 15, 20] = 10
    bootstrap_iterations: int = Field(1000, ge=1, le=3000)
    block_length: float = Field(7, ge=1, le=24)
    random_seed: int = Field(42, ge=0, le=2**32 - 1)

    @model_validator(mode="after")
    def check_selection(self):
        for keys, allowed in (
            (self.regions, REGIONS),
            (self.factors, FACTORS_ONLY),
            (self.rules, RULES),
        ):
            if len(set(keys)) != len(keys) or set(keys) - set(allowed):
                raise ValueError("Selections must be unique and belong to the Factor Lab catalog.")
        if self.count > len(self.factors):
            raise ValueError("Number of factors exceeds the selection.")
        if self.start_date and self.end_date and self.start_date > self.end_date:
            raise ValueError("Start date must precede end date.")
        return self


class FactorBootstrap(FactorSettings):
    sample_ids: dict[str, str]


class FactorDetail(FactorSettings):
    region: str
    combo: list[int] = Field(min_length=1, max_length=5)
    rule: str

    @model_validator(mode="after")
    def check_detail(self):
        allowed = {i for i, key in enumerate(FACTORS_ONLY, 1) if key in self.factors}
        if (
            self.region not in self.regions
            or self.rule not in RULES
            or self.combo != sorted(set(self.combo))
            or not set(self.combo) <= allowed
        ):
            raise ValueError("Detail must identify a valid region, factor combination and rule.")
        return self


@router.get("/factor-catalog")
def catalog():
    return {"regions": REGIONS, "factors": FACTORS_ONLY, "rules": rule_list()}


def submit(request, session, body, kind, **options):
    settings = body.model_dump(mode="json", exclude={"sample_ids", "region", "combo", "rule"})
    try:
        source = load_sources(session, settings)
        if not source["regions"]:
            raise ValueError("; ".join(f"{k}: {v}" for k, v in source["unavailable"].items()))
        return request.app.state.analytics_jobs.submit(
            source,
            kind,
            {"settings": settings, "_api_request": body.model_dump(mode="json"), **options},
        )
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except JobCapacityError as exc:
        raise HTTPException(429, str(exc), headers={"Retry-After": "5"}) from exc


@router.post("/factor-analysis", status_code=202, response_model=JobRead)
def historical(body: FactorSettings, request: Request, session: DatabaseSession):
    return submit(
        request,
        session,
        body,
        "factor-analysis",
        _interval_directory=request.app.state.bootstrap_samples_dir / "factor-intervals",
    )


@router.get("/factor-intervals/{artifact}")
def factor_intervals(artifact: Annotated[str, Path(pattern=r"^[a-f0-9]{32}$")], request: Request):
    path = request.app.state.bootstrap_samples_dir / "factor-intervals" / f"{artifact}.json.gz"
    if not path.is_file():
        raise HTTPException(404, "Historical intervals are unavailable. Run the analysis again.")
    return FileResponse(path, media_type="application/json", headers={"Content-Encoding": "gzip"})


@router.post("/factor-samples", status_code=202, response_model=JobRead)
def samples(body: FactorSettings, request: Request, session: DatabaseSession):
    return submit(
        request,
        session,
        body,
        "factor-samples",
        directory=request.app.state.bootstrap_samples_dir / "factor-lab",
    )


@router.post("/factor-bootstrap", status_code=202, response_model=JobRead)
def bootstrap(body: FactorBootstrap, request: Request, session: DatabaseSession):
    return submit(
        request,
        session,
        body,
        "factor-bootstrap",
        directory=request.app.state.bootstrap_samples_dir / "factor-lab",
        sample_ids=body.sample_ids,
    )


@router.post("/factor-detail", status_code=202, response_model=JobRead)
def details(body: FactorDetail, request: Request, session: DatabaseSession):
    return submit(
        request,
        session,
        body,
        "factor-detail",
        region=body.region,
        combo=tuple(body.combo),
        rule=body.rule,
    )

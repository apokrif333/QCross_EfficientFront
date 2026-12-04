from datetime import UTC, datetime
from typing import Annotated

import numpy as np
import pandas as pd
from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.orm import Session

from app.analytics.adaptive_markets import WARMUP, market_metadata
from app.analytics.data_loader import load_validated_series
from app.analytics.jobs import JobCapacityError
from app.analytics.models import AnalyticsError
from app.api.dependencies import get_session
from app.schemas.adaptive_momentum import (
    AdaptiveAnalysisRequest,
    AdaptiveExampleRequest,
    AdaptiveRealRequest,
    SyntheticMarketsRequest,
)
from app.schemas.frontier import JobRead

router = APIRouter(prefix="/api/v1/analytics", tags=["adaptive momentum"])


def _submit(request, kind, panel=None, **options):
    try:
        return request.app.state.analytics_jobs.submit(panel, kind, options)
    except JobCapacityError as exc:
        raise HTTPException(429, str(exc), headers={"Retry-After": "5"}) from exc


def _analysis(request, job_id):
    job = request.app.state.analytics_jobs.get(job_id, include_result=True)
    if not job or job["kind"] != "adaptive-momentum":
        raise HTTPException(404, "The Adaptive Momentum analysis has expired or was not found.")
    if job["status"] != "completed":
        raise HTTPException(409, "Complete the synthetic analysis first.")
    data = job["result"]["data"]
    analysis = {
        key: data[key]
        for key in (
            "market_id",
            "settings",
            "formula",
            "best_fixed",
            "static_exposure",
            "test_paths",
        )
    }
    analysis["optimized_static"] = data.get("optimized_static")
    return analysis


@router.post("/adaptive-markets", response_model=JobRead, status_code=202)
def adaptive_markets(body: SyntheticMarketsRequest, request: Request):
    config = body.model_dump(mode="json")
    return _submit(
        request,
        "adaptive-markets",
        directory=request.app.state.adaptive_markets_dir,
        config=config,
        _api_request=config,
    )


@router.post("/adaptive-momentum", response_model=JobRead, status_code=202)
def adaptive_momentum(body: AdaptiveAnalysisRequest, request: Request):
    directory = request.app.state.adaptive_markets_dir
    if not market_metadata(directory, body.market_id):
        raise HTTPException(404, "Generate the synthetic markets first.")
    settings = body.model_dump(mode="json")
    return _submit(
        request, "adaptive-momentum", directory=directory, settings=settings, _api_request=settings
    )


@router.post("/adaptive-momentum-path", response_model=JobRead, status_code=202)
def adaptive_example(body: AdaptiveExampleRequest, request: Request):
    analysis = _analysis(request, body.analysis_job_id)
    if body.index >= analysis["test_paths"]:
        raise HTTPException(422, "Choose an existing Test trajectory.")
    return _submit(
        request,
        "adaptive-momentum-path",
        directory=request.app.state.adaptive_markets_dir,
        analysis=analysis,
        index=body.index,
        _api_request=body.model_dump(mode="json"),
    )


@router.post("/adaptive-momentum-real", response_model=JobRead, status_code=202)
def adaptive_check(
    body: AdaptiveRealRequest, request: Request, session: Annotated[Session, Depends(get_session)]
):
    analysis = _analysis(request, body.analysis_job_id)
    if analysis["formula"] is None:
        raise HTTPException(409, "No feasible formula was selected on the synthetic markets.")
    try:
        instrument, _, rows = load_validated_series(session, body.instrument_id)
        last = pd.Period(datetime.now(UTC), freq="M") - 1
        history = [(pd.Period(row.date, freq="M"), float(row.return_value)) for row in rows]
        history = [(month, value) for month, value in history if month <= last]
        months = pd.PeriodIndex([month for month, _ in history], freq="M")
        values = np.asarray([value for _, value in history])
        if len(months) <= WARMUP or not months.equals(
            pd.period_range(months[0], months[-1], freq="M")
        ):
            raise AnalyticsError("The historical check needs at least 37 consecutive months.")
        if not np.isfinite(values).all() or (values < -1).any():
            raise AnalyticsError("Invalid historical returns.")
        panel = (
            values,
            months[WARMUP:].astype(str).tolist(),
            months[WARMUP:].month.to_numpy(),
            instrument.ticker,
        )
    except AnalyticsError as exc:
        raise HTTPException(422, str(exc)) from exc
    return _submit(
        request,
        "adaptive-momentum-real",
        panel,
        analysis=analysis,
        analysis_job_id=body.analysis_job_id,
        _api_request=body.model_dump(mode="json"),
    )

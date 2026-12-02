from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.orm import Session

from app.analytics.jobs import JobCapacityError
from app.analytics.models import AnalyticsError
from app.analytics.pairwise_momentum import load_momentum_panel
from app.api.dependencies import get_session
from app.schemas.frontier import JobRead
from app.schemas.pairwise_momentum import (
    PairwiseMomentumRequest,
    RandomMarketRequest,
    TemporalMomentumRequest,
)

router = APIRouter(prefix="/api/v1/analytics", tags=["pairwise momentum"])


@router.post("/pairwise-momentum", response_model=JobRead, status_code=202)
def pairwise_momentum(
    body: PairwiseMomentumRequest,
    request: Request,
    session: Annotated[Session, Depends(get_session)],
):
    try:
        panel = load_momentum_panel(session, body.instrument_ids, body.start_date, body.end_date)
        return request.app.state.analytics_jobs.submit(
            panel,
            "pairwise-momentum",
            {
                "interval_months": body.interval_years * 12,
                "plateau_tolerance": body.plateau_tolerance,
                "transaction_fee_rate": body.transaction_fee_rate,
                "capital_gains_tax_rate": body.capital_gains_tax_rate,
                "risk_free_rate": body.risk_free_rate,
                "_api_request": body.model_dump(mode="json"),
            },
        )
    except AnalyticsError as exc:
        raise HTTPException(422, str(exc)) from exc
    except JobCapacityError as exc:
        raise HTTPException(429, str(exc), headers={"Retry-After": "5"}) from exc


@router.post("/pairwise-momentum-random", response_model=JobRead, status_code=202)
def random_market(body: RandomMarketRequest, request: Request):
    try:
        return request.app.state.analytics_jobs.submit_pairwise_random(
            body.historical_job_id, body.temporal_job_id, body.interval_index
        )
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    except JobCapacityError as exc:
        raise HTTPException(429, str(exc), headers={"Retry-After": "5"}) from exc


@router.post("/pairwise-momentum-temporal", response_model=JobRead, status_code=202)
def temporal_momentum(body: TemporalMomentumRequest, request: Request):
    try:
        return request.app.state.analytics_jobs.submit_pairwise_temporal(
            body.historical_job_id, body.model_dump(mode="json")
        )
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    except JobCapacityError as exc:
        raise HTTPException(429, str(exc), headers={"Retry-After": "5"}) from exc

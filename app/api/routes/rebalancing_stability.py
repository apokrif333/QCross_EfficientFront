from datetime import date
from types import SimpleNamespace
from typing import Annotated, Literal

import numpy as np
import pandas as pd
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import select

from app.analytics.data_loader import attach_references, instrument_groups, load_returns
from app.analytics.jobs import JobCapacityError
from app.analytics.models import AnalyticsError
from app.analytics.rebalancing_stability import candidate_sets, scenario_preview
from app.analytics.references import real_returns
from app.api.routes.frontier import DatabaseSession
from app.db.history import current_history, history_revision, history_usage, track_series
from app.db.models import Instrument, MonthlyReturn, ReturnSeries
from app.schemas.frontier import JobRead

router = APIRouter(prefix="/api/v1/analytics", tags=["rebalancing stability"])


class StabilitySource(BaseModel):
    weights: dict[int, float]
    currency: Literal["USD"] = "USD"
    return_basis: Literal["nominal", "real"] = "nominal"
    risk_free_source: Literal["fixed_annual", "historical_bil"] = "fixed_annual"
    risk_free_rate: float = Field(default=0.03, gt=-1, le=1)
    start_date: date | None = None
    end_date: date | None = None


class SubstitutionSettings(StabilitySource):
    volatility_tolerance: float = Field(default=0.2, ge=0, le=5)
    minimum_months: int = Field(default=240, ge=2, le=5000)


class HistoricalSettings(SubstitutionSettings):
    experiment: Literal["historical"]
    selection: Literal["full", "sample"] = "sample"
    samples: int = Field(default=100, ge=1, le=5000)
    random_seed: int = Field(default=42, ge=0, le=2**32 - 1)


class BootstrapSettings(StabilitySource):
    experiment: Literal["bootstrap"]
    method: Literal["standard", "matched"] = "matched"
    block_length: float = Field(default=7, ge=1, le=24)
    generations: int = Field(default=1000, ge=1, le=5000)
    months: int | None = Field(default=None, ge=2, le=5000)
    random_seed: int = Field(default=42, ge=0, le=2**32 - 1)


class StabilityAnalysis(BaseModel):
    sample_id: str = Field(pattern=r"^[a-f0-9]{32}$")
    transaction_fee_rate: float = Field(default=0, ge=0, lt=1)
    capital_gains_tax_rate: float = Field(default=0, ge=0, le=1)
    liquidate: bool = False
    rules: list[str] | None = Field(default=None, max_length=21)


def _weights(body):
    weights = dict(sorted(body.weights.items()))
    allocation = np.array(list(weights.values()), dtype=float)
    if not (
        2 <= len(weights) <= 15
        and np.isfinite(allocation).all()
        and np.all(allocation > 0)
        and abs(allocation.sum() - 1) <= 1e-8
    ):
        raise AnalyticsError("Укажите 2–15 инструментов с положительными весами и суммой 100%.")
    return weights


def _asset(instrument):
    groups = instrument_groups(instrument)
    broad = next(
        (group for group in ("Equity", "Fixed Income", "Commodities") if group in groups), None
    )
    return {"id": instrument.id, "ticker": instrument.ticker, "class": broad or instrument.category}


def _historical_source(session, body, weights):
    instruments = session.scalars(select(Instrument).order_by(Instrument.id))
    assets = {instrument.id: _asset(instrument) for instrument in instruments}
    if set(weights) - assets.keys():
        raise AnalyticsError("Один из инструментов исходного портфеля отсутствует в базе.")
    classes = {assets[i]["class"] for i in weights} - {None, ""}
    ids = [i for i, asset in assets.items() if i in weights or asset["class"] in classes]
    series_by_asset = {}
    for series in session.scalars(
        select(ReturnSeries).where(
            ReturnSeries.instrument_id.in_(ids),
            ReturnSeries.currency == body.currency,
            ReturnSeries.validation_status == "validated",
            ReturnSeries.frequency == "monthly",
            ReturnSeries.return_type == "nominal_total_return",
        )
    ):
        series_by_asset.setdefault(series.instrument_id, []).append(series)
    series = {i: supply[0] for i, supply in series_by_asset.items() if len(supply) == 1}
    for definition in series.values():
        track_series(definition)
    if set(weights) - series.keys():
        raise AnalyticsError("Исходному инструменту требуется один валидированный месячный ряд.")
    rows = {s.id: [] for s in series.values()}
    for series_id, day, value in session.execute(
        select(MonthlyReturn.series_id, MonthlyReturn.date, MonthlyReturn.return_value)
        .where(MonthlyReturn.series_id.in_(rows))
        .order_by(MonthlyReturn.date)
    ):
        rows[series_id].append((day, float(value)))
    panel = {}
    for i, definition in series.items():
        history = rows[definition.id]
        if (
            not history
            or len(history) != definition.observation_count
            or history[0][0] != definition.start_date
            or history[-1][0] != definition.end_date
        ):
            continue
        index = pd.PeriodIndex([day for day, _ in history], freq="M")
        values = np.array([value for _, value in history])
        if index.has_duplicates or not np.isfinite(values).all() or (values < -1).any():
            continue
        panel[i] = pd.Series(values, index=index)
    if set(weights) - panel.keys():
        raise AnalyticsError("Некорректная история одного из исходных инструментов.")
    months = pd.period_range(
        min(s.index[0] for s in panel.values()),
        max(s.index[-1] for s in panel.values()),
        freq="M",
    )
    ids = sorted(panel)
    return (
        np.column_stack([panel[i].reindex(months) for i in ids]),
        months,
        [assets[i] for i in ids],
        [ids.index(i) for i in weights],
    )


def _source(session, body, *, historical, preview=False):
    weights = _weights(body)
    if historical:
        values, months, assets, originals = _historical_source(session, body, weights)
    else:
        panel = load_returns(
            session,
            list(weights),
            currency=body.currency,
            start_date=body.start_date,
            end_date=body.end_date,
        )
        values, months = panel.values, panel.returns.index
        assets = [_asset(session.get(Instrument, i)) for i in weights]
        originals = list(range(len(weights)))
    if len(months) < 2:
        raise AnalyticsError("Для исследования нужны как минимум два месяца истории.")
    # A reference-only panel allows calendar alignment without intersecting the candidate histories.
    shell = SimpleNamespace(
        returns=pd.DataFrame(index=months),
        values=np.zeros((len(months), 1)),
        assets=["reference"],
        inflation_factors=None,
        warnings=[],
    )
    shell = attach_references(
        session,
        shell,
        return_basis=body.return_basis,
        risk_free_source="fixed_annual" if preview else body.risk_free_source,
        risk_free_rate=body.risk_free_rate,
        align_local_tail=True,
    )
    months = shell.returns.index
    if len(months) < 2:
        raise AnalyticsError("Для исследования нужны два месяца общей истории с BIL/инфляцией.")
    values = values[: len(months)]
    factors = shell.inflation_factors
    if factors is not None:
        present = np.isfinite(values)
        values = np.where(present, real_returns(np.where(present, values, 0), factors - 1), np.nan)
    risk_free = shell.risk_free_returns
    if risk_free is None:
        risk_free = np.full(len(months), np.expm1(np.log1p(body.risk_free_rate) / 12))
    return {
        "weights": list(weights.values()),
        "months": months.astype(str).tolist(),
        "assets": assets,
        "originals": originals,
        "values": values,
        "risk_free": risk_free,
        "inflation": factors if factors is not None else np.empty(0),
        "return_basis": body.return_basis,
    }


def _submit(request, panel, kind, body, session):
    settings = body.model_dump(mode="json")
    options = {
        "_directory": request.app.state.bootstrap_samples_dir / "rebalancing-stability",
        "_api_request": settings,
    }
    versions, _ = current_history(session)
    options["_history_revision"] = history_revision(versions)
    if kind == "stability-analysis":
        sample_id = settings.pop("sample_id")
        if not (options["_directory"] / f"{sample_id}.npz").is_file():
            raise HTTPException(404, "Сохранённая выборка недоступна. Создайте её заново.")
        options["sample_id"] = sample_id
        options["_current_history_versions"] = versions
        options["_api_request"] = {**settings, "sample_id": sample_id}
    else:
        options["_sample_history_versions"] = dict(history_usage.get() or {})
    try:
        return request.app.state.analytics_jobs.submit(
            panel, kind, {**options, "settings": settings}
        )
    except JobCapacityError as exc:
        raise HTTPException(429, str(exc), headers={"Retry-After": "5"}) from exc


@router.post("/stability-preview")
def preview(body: SubstitutionSettings, session: DatabaseSession):
    try:
        source = _source(session, body, historical=True, preview=True)
        return scenario_preview(
            source,
            candidate_sets(source, body.volatility_tolerance, body.minimum_months),
        )
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/stability-samples", status_code=202, response_model=JobRead)
def samples(
    body: Annotated[HistoricalSettings | BootstrapSettings, Field(discriminator="experiment")],
    request: Request,
    session: DatabaseSession,
):
    try:
        source = _source(session, body, historical=body.experiment == "historical")
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    return _submit(request, source, "stability-samples", body, session)


@router.post("/stability-analysis", status_code=202, response_model=JobRead)
def analysis(body: StabilityAnalysis, request: Request, session: DatabaseSession):
    return _submit(request, None, "stability-analysis", body, session)

from dataclasses import replace
from typing import Annotated

import numpy as np
import pandas as pd
from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.analytics.bootstrap_samples import history_sha256, read_sample_spec, sample_spec
from app.analytics.constraints import build_constraints, numbered_groups, user_allocation
from app.analytics.control_loader import load_control_panel, transform_control_panel
from app.analytics.data_loader import (
    attach_references,
    instrument_groups,
    load_inflation,
    load_returns,
    load_validated_series,
)
from app.analytics.jobs import JobCapacityError
from app.analytics.models import AnalyticsError, ReturnPanel
from app.analytics.portfolio_simulator import simulate_portfolio
from app.analytics.provenance import engine_identity, panel_provenance
from app.analytics.references import real_returns
from app.analytics.splitting import (
    MIN_COVARIANCE_TRAIN,
    MIN_COVARIANCE_VALIDATION,
    MIN_PORTFOLIO_TRAIN,
    MIN_PORTFOLIO_VALIDATION,
    bootstrap_folds,
    eligible_folds,
    validate_cv_configuration,
)
from app.api.dependencies import get_session
from app.db.models import Instrument, ReturnSeries
from app.schemas.frontier import (
    AnalyticsRequest,
    AssetTrendSensitivityRequest,
    BootstrapAnalysisRequest,
    BootstrapSamplesRequest,
    BootstrapTrendSensitivityRequest,
    FrontierBenchmarkRequest,
    FrontierBenchmarkResult,
    JobRead,
    JobResultRead,
    RebalancingOptimizationRequest,
    ResampledFrontierRequest,
    RollingEfficiencyRequest,
)

router = APIRouter(prefix="/api/v1/analytics", tags=["analytics"])
DatabaseSession = Annotated[Session, Depends(get_session)]


def _load_panel(body: AnalyticsRequest, session: Session, *, sample=None) -> ReturnPanel:
    panel = load_returns(
        session,
        body.instrument_ids,
        currency=body.currency,
        start_date=body.start_date,
        end_date=body.end_date,
    )
    if sample is not None:
        if history_sha256(panel) != sample["history_sha256"]:
            raise HTTPException(
                409, "Историческая панель изменилась. Создайте Bootstrap-выборки снова."
            )
        panel = replace(panel, returns=panel.returns.loc[sample["start"] : sample["end"]].copy())
    panel = load_control_panel(session, panel, body.portfolio_controls.model_dump())
    if sample is not None and len(panel.returns) != sample["observations"]:
        raise HTTPException(
            409, "Хедж сокращает сохранённый период. Создайте выборки для нового общего периода."
        )
    panel = attach_references(
        session,
        panel,
        return_basis=body.return_basis,
        risk_free_source=body.risk_free_source,
        risk_free_rate=body.risk_free_rate,
        align_local_tail=sample is None,
    )
    transform_control_panel(panel)
    return panel


def _submit(
    body: AnalyticsRequest, request: Request, session: Session, kind: str, *, sample=None
) -> dict:
    try:
        panel = _load_panel(body, session, sample=sample)
        options = body.estimator_options()
        panel = numbered_groups(panel, body.asset_groups)
        constraints = build_constraints(
            panel.assets, options["asset_constraints"], options["group_constraints"], panel.groups
        )
        if body.objective == "max_return_at_user_risk" or "max_return_at_user_risk" in (
            body.bootstrap_objectives or []
        ):
            allocation = user_allocation(panel.assets, body.user_weights)
            if allocation is None:
                raise AnalyticsError("My Portfolio requires explicit user_weights.")
            constraints.require_feasible(allocation)
        options["risk_free_rate"] = body.risk_free_rate
        if kind == "bootstrap":
            bootstrap_folds(len(panel.values), body.cv_folds, body.covariance_method)
        elif kind not in {"rolling-efficiency", "rebalancing-optimization"}:
            validate_cv_configuration(
                len(panel.values),
                body.cv_folds,
                portfolio=kind == "cross-validation",
                covariance_method=body.covariance_method,
            )
        if kind == "rebalancing-optimization":
            allocation = user_allocation(panel.assets, body.user_weights)
            if allocation is None:
                raise AnalyticsError("Rebalancing optimization requires explicit user_weights.")
            constraints.require_feasible(allocation)
            options["user_weights"] = body.user_weights
        elif kind == "frontier":
            options.update(
                frontier_points=body.frontier_points,
                objective=body.objective,
                target_return=body.target_return,
                user_weights=body.user_weights,
            )
        elif kind == "cross-validation":
            options.update(
                objective=body.objective,
                target_return=body.target_return,
                user_weights=body.user_weights,
                include_efficiency_robustness=body.include_efficiency_robustness,
                include_paired_comparison=body.include_paired_comparison,
            )
        elif kind == "rolling-efficiency":
            options.pop("transaction_fee_rate", None)
            options.pop("capital_gains_tax_rate", None)
            options.pop("rebalancing_interval_months", None)
            if user_allocation(panel.assets, body.user_weights) is None:
                raise AnalyticsError("Rolling efficiency requires explicit user_weights.")
            if len(panel.values) < body.rolling_window_months:
                raise AnalyticsError(
                    f"Rolling window requires {body.rolling_window_months} common months; "
                    f"only {len(panel.values)} are available."
                )
            options.update(
                user_weights=body.user_weights,
                window_months=body.rolling_window_months,
                step_months=body.rolling_step_months,
            )
        else:
            options.update(
                bootstrap_iterations=body.bootstrap_iterations,
                expected_block_length=body.expected_block_length,
                random_seed=body.random_seed,
            )
            if kind == "bootstrap":
                options["include_paired_comparison"] = (
                    sample is not None or body.include_paired_comparison
                )
                options["target_return"] = body.target_return
                options["user_weights"] = body.user_weights
                options["include_efficiency_robustness"] = body.include_efficiency_robustness
                options["objectives"] = body.bootstrap_objectives or (
                    [body.objective]
                    if "objective" in body.model_fields_set
                    else ["gmv", "max_sharpe"]
                )
            else:
                if body.frontier_points * body.bootstrap_iterations > 30000:
                    raise AnalyticsError(
                        "Resampled frontier is limited to 30,000 portfolio optimizations per job."
                    )
                options.update(
                    frontier_points=body.frontier_points,
                    risk_aversions=body.risk_aversions,
                    user_weights=body.user_weights,
                    bootstrap_control_cache=body.bootstrap_control_cache.model_dump()
                    if body.bootstrap_control_cache
                    else None,
                )
        options["_api_request"] = body.model_dump(mode="json")
        options["_api_request"].pop("bootstrap_control_cache", None)
        options["_api_request"].pop("sample_id", None)
        if kind == "bootstrap":
            # Preserve the effective default when this full request is replayed.
            options["_api_request"]["bootstrap_objectives"] = options["objectives"]
        if sample is not None:
            sample_id = sample["sample_id"]
            options["_bootstrap_sample_id"] = sample_id
            options["_bootstrap_indices_file"] = (
                request.app.state.bootstrap_samples_dir / sample_id / "indices.npy"
            )
            options["_api_request"]["include_paired_comparison"] = True
        return request.app.state.analytics_jobs.submit(panel, kind, options)
    except AnalyticsError as exc:
        raise HTTPException(422, str(exc)) from exc
    except JobCapacityError as exc:
        raise HTTPException(429, str(exc), headers={"Retry-After": "5"}) from exc


@router.get("/catalog")
def analytics_catalog(session: DatabaseSession) -> dict:
    rows = session.execute(
        select(Instrument, ReturnSeries)
        .join(ReturnSeries, ReturnSeries.instrument_id == Instrument.id)
        .where(
            ReturnSeries.currency == "USD",
            ReturnSeries.validation_status == "validated",
            ReturnSeries.frequency == "monthly",
            ReturnSeries.return_type == "nominal_total_return",
        )
        .order_by(Instrument.id)
    ).all()
    counts = {}
    for instrument, _series in rows:
        counts[instrument.id] = counts.get(instrument.id, 0) + 1
    return {
        "engine": engine_identity(),
        "instruments": [
            {
                "id": instrument.id,
                "ticker": instrument.ticker,
                "name": instrument.name,
                "category": instrument.category,
                "groups": instrument_groups(instrument),
                "currency": "USD",
                "series_id": series.id,
                "start_date": str(series.start_date),
                "end_date": str(series.end_date),
                "observation_count": series.observation_count,
                "last_updated_at": series.last_updated_at.isoformat(),
                "is_active": instrument.is_active,
            }
            for instrument, series in rows
            if counts[instrument.id] == 1
        ],
    }


@router.post("/data-preview")
def data_preview(body: AnalyticsRequest, session: DatabaseSession) -> dict:
    try:
        panel = _load_panel(body, session)
        return {
            "return_basis": panel.return_basis,
            "risk_free_source": panel.risk_free_source,
            "reference_metadata": panel.reference_metadata,
            "risk_free_mean_return": float(panel.risk_free_returns.mean() * 12)
            if panel.risk_free_returns is not None
            else body.risk_free_rate,
            "assets": panel.assets,
            "period": {
                "start": str(panel.returns.index[0]),
                "end": str(panel.returns.index[-1]),
                "observations": len(panel.values),
            },
            "groups": panel.groups,
            "source_metadata": panel.metadata,
            "warnings": panel.warnings,
            "eligible_portfolio_folds": eligible_folds(
                len(panel.values),
                min_train=MIN_PORTFOLIO_TRAIN,
                min_validation=MIN_PORTFOLIO_VALIDATION,
            ),
            "eligible_covariance_folds": eligible_folds(
                len(panel.values),
                min_train=MIN_COVARIANCE_TRAIN,
                min_validation=MIN_COVARIANCE_VALIDATION,
            ),
            "reproducibility": panel_provenance(panel),
        }
    except AnalyticsError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/frontier", response_model=JobRead, status_code=202)
def frontier(body: AnalyticsRequest, request: Request, session: DatabaseSession) -> dict:
    return _submit(body, request, session, "frontier")


@router.post("/frontier-benchmark", response_model=FrontierBenchmarkResult)
def frontier_benchmark(body: FrontierBenchmarkRequest, session: DatabaseSession) -> dict:
    try:
        start = pd.Period(body.start_month, freq="M")
        end = pd.Period(body.end_month, freq="M")
        if not 0 <= end.ordinal - start.ordinal < 10000:
            raise AnalyticsError("Benchmark requires an ordered period of up to 10,000 months.")
        instrument, series, rows = load_validated_series(session, body.instrument_id)
        labels = pd.PeriodIndex([row.date for row in rows], freq="M")
        if labels.has_duplicates:
            raise AnalyticsError("Benchmark series has duplicate monthly observations.")
        data = pd.Series([float(row.return_value) for row in rows], index=labels).loc[start:end]
        if data.empty:
            return {
                "request": body,
                "ticker": instrument.ticker,
                "series_id": series.id,
                "months": [],
                "gross": [],
                "net": [],
            }
        values = data.to_numpy()
        inflation = None
        if body.return_basis == "real":
            inflation, _, version = load_inflation(session, data.index)
            if body.inflation_version is not None and version != body.inflation_version:
                raise HTTPException(409, "Версия данных об инфляции в расчёте Frontier изменилась.")
            values = real_returns(values, inflation)
        path = simulate_portfolio(
            values[:, None],
            [1],
            record_history=False,
            rebalancing_interval_months=None,
            transaction_fee_rate=body.transaction_fee_rate,
            capital_gains_tax_rate=body.capital_gains_tax_rate,
            tax_months=np.asarray(data.index.month),
            inflation_factors=1 + inflation if inflation is not None else None,
        )
        months = pd.period_range(data.index[0], data.index[-1], freq="M")
        result = {
            "request": body,
            "ticker": instrument.ticker,
            "series_id": series.id,
            "months": list(map(str, months)),
        }
        for side in ("gross", "net"):
            by_month = dict(zip(data.index, path[f"{side}_returns"], strict=True))
            result[side] = [by_month.get(month) for month in months]
        return result
    except (ValueError, OverflowError) as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/rebalancing-optimization", response_model=JobRead, status_code=202)
def rebalancing_optimization(
    body: RebalancingOptimizationRequest, request: Request, session: DatabaseSession
) -> dict:
    return _submit(body, request, session, "rebalancing-optimization")


@router.post("/cross-validation", response_model=JobRead, status_code=202)
def cross_validation(body: AnalyticsRequest, request: Request, session: DatabaseSession) -> dict:
    return _submit(body, request, session, "cross-validation")


@router.post("/bootstrap", response_model=JobRead, status_code=202)
def bootstrap(body: AnalyticsRequest, request: Request, session: DatabaseSession) -> dict:
    return _submit(body, request, session, "bootstrap")


@router.post("/bootstrap-samples", response_model=JobRead, status_code=202)
def bootstrap_samples(body: BootstrapSamplesRequest, request: Request, session: DatabaseSession):
    try:
        panel = load_returns(
            session,
            body.instrument_ids,
            currency=body.currency,
            start_date=body.start_date,
            end_date=body.end_date,
        )
        history = history_sha256(panel)
        if body.hedge_ids:
            # Only hedge coverage determines the common period during index generation.
            panel = load_control_panel(
                session,
                panel,
                {
                    "mode": "trend",
                    "hedge_weights": dict.fromkeys(body.hedge_ids, 1.0),
                },
            )
        bootstrap_folds(len(panel.returns), body.cv_folds, "sample")
        spec = sample_spec(
            panel,
            history,
            bootstrap_iterations=body.bootstrap_iterations,
            cv_folds=body.cv_folds,
            expected_block_length=body.expected_block_length,
            seed=body.random_seed,
        )
        return request.app.state.analytics_jobs.submit(
            None,
            "bootstrap-samples",
            {
                "directory": request.app.state.bootstrap_samples_dir,
                "spec": spec,
            },
        )
    except AnalyticsError as exc:
        raise HTTPException(422, str(exc)) from exc
    except JobCapacityError as exc:
        raise HTTPException(429, str(exc), headers={"Retry-After": "5"}) from exc


@router.post("/bootstrap-analysis", response_model=JobRead, status_code=202)
def bootstrap_analysis(body: BootstrapAnalysisRequest, request: Request, session: DatabaseSession):
    sample = read_sample_spec(request.app.state.bootstrap_samples_dir, body.sample_id)
    if sample is None or any(
        sample[key] != getattr(body, key)
        for key in ("bootstrap_iterations", "cv_folds", "expected_block_length", "random_seed")
    ):
        raise HTTPException(409, "Для указанных параметров нужны сохранённые Bootstrap-выборки.")
    return _submit(body, request, session, "bootstrap", sample=sample)


@router.post("/resampled-frontier", response_model=JobRead, status_code=202)
def resampled_frontier(
    body: ResampledFrontierRequest, request: Request, session: DatabaseSession
) -> dict:
    return _submit(body, request, session, "resampled-frontier")


@router.post("/rolling-efficiency", response_model=JobRead, status_code=202)
def rolling_efficiency(
    body: RollingEfficiencyRequest, request: Request, session: DatabaseSession
) -> dict:
    return _submit(body, request, session, "rolling-efficiency")


@router.post("/asset-trend-sensitivity", response_model=JobRead, status_code=202)
def asset_trend_sensitivity(
    body: AssetTrendSensitivityRequest, request: Request, session: DatabaseSession
) -> dict:
    try:
        panel = _load_panel(body, session)
        if panel_provenance(panel)["reference_panel_sha256"] != body.reference_panel_sha256:
            raise HTTPException(
                409, "История или исходные данные изменились. Повторите общий расчёт портфеля."
            )
        return request.app.state.analytics_jobs.submit(
            panel,
            "asset-trend-sensitivity",
            {
                "user_weights": body.user_weights,
                "transaction_fee_rate": body.transaction_fee_rate,
                "capital_gains_tax_rate": body.capital_gains_tax_rate,
                "rebalancing_interval_months": body.rebalancing_interval_months,
                "_api_request": body.model_dump(mode="json"),
            },
        )
    except AnalyticsError as exc:
        raise HTTPException(422, str(exc)) from exc
    except JobCapacityError as exc:
        raise HTTPException(429, str(exc), headers={"Retry-After": "5"}) from exc


@router.post("/bootstrap-trend-sensitivity", response_model=JobRead, status_code=202)
def bootstrap_trend_sensitivity(body: BootstrapTrendSensitivityRequest, request: Request) -> dict:
    return _bootstrap_sensitivity(body, request, mode="trend")


@router.post("/bootstrap-downside-sensitivity", response_model=JobRead, status_code=202)
def bootstrap_downside_sensitivity(
    body: BootstrapTrendSensitivityRequest, request: Request
) -> dict:
    return _bootstrap_sensitivity(body, request, mode="downside_vol")


@router.post("/bootstrap-combined-sensitivity", response_model=JobRead, status_code=202)
def bootstrap_combined_sensitivity(
    body: BootstrapTrendSensitivityRequest, request: Request
) -> dict:
    return _bootstrap_sensitivity(body, request, mode="trend_tv")


def _bootstrap_sensitivity(body, request, *, mode):
    try:
        return request.app.state.analytics_jobs.submit_bootstrap_sensitivity(
            body.bootstrap_job_id, mode=mode
        )
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    except JobCapacityError as exc:
        raise HTTPException(429, str(exc), headers={"Retry-After": "5"}) from exc


@router.get("/jobs/{job_id}", response_model=JobRead)
def job_status(job_id: str, request: Request) -> dict:
    job = request.app.state.analytics_jobs.get(job_id)
    if job is None:
        raise HTTPException(404, "Analytics job not found or expired.")
    return job


@router.get("/jobs/{job_id}/result", response_model=JobResultRead)
def job_result(job_id: str, request: Request) -> dict:
    job = request.app.state.analytics_jobs.get(job_id, include_result=True)
    if job is None:
        raise HTTPException(404, "Analytics job not found or expired.")
    return job

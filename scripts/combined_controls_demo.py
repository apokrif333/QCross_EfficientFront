"""Refresh the local Trend Following + TV Demo from the existing stored USD history."""

import json
from calendar import monthrange
from pathlib import Path

from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from threadpoolctl import threadpool_limits

from app.analytics.bootstrap import analyze_bootstrap
from app.analytics.combined_controls import combined_sensitivity
from app.analytics.cross_validation import analyze_cross_validation
from app.analytics.frontier import analyze_frontier
from app.api.routes.frontier import _load_panel
from app.schemas.frontier import AnalyticsRequest

OUTPUT = Path("docs/analytics-demo")


def main():
    source = json.loads((OUTPUT / "frontier-sample.json").read_text(encoding="utf-8"))
    vti, tlt, gld = source["assets"]
    year, month = map(int, source["period"]["end"].split("-"))
    request = AnalyticsRequest(
        instrument_ids=list(map(int, source["assets"])),
        start_date=source["period"]["start"] + "-01",
        end_date=f"{year}-{month:02}-{monthrange(year, month)[1]}",
        risk_free_source="fixed_annual",
        transaction_fee_rate=0.002,
        capital_gains_tax_rate=0.10,
        frontier_points=15,
        bootstrap_iterations=12,
        bootstrap_objectives=["max_return_at_user_risk"],
        objective="max_return_at_user_risk",
        user_weights={vti: 0.65, gld: 0.35},
        portfolio_controls={"mode": "trend_tv", "hedge_weights": {tlt: 1}},
    )
    options = dict(
        **request.estimator_options(),
        user_weights=request.user_weights,
        risk_free_rate=request.risk_free_rate,
    )
    engine = create_engine("sqlite:///file:data/qcross.db?mode=ro&uri=true")
    with Session(engine) as session:
        panel = _load_panel(request, session)
    engine.dispose()
    indices = []
    with threadpool_limits(limits=1):
        frontier = analyze_frontier(
            panel, **options, objective=request.objective, frontier_points=request.frontier_points
        )
        cv = analyze_cross_validation(panel, **options, objective=request.objective)
        bootstrap = analyze_bootstrap(
            panel,
            **options,
            objectives=request.bootstrap_objectives,
            _sample_indices=indices,
            bootstrap_iterations=request.bootstrap_iterations,
        )
        bootstrap["combined_sensitivity"] = combined_sensitivity(
            panel, request.user_weights, sample_indices=indices
        )
    full_request = request.model_dump(mode="json")
    for kind, result in (
        ("frontier", frontier),
        ("cross-validation", cv),
        ("bootstrap", bootstrap),
    ):
        result["reproducibility"].update(
            api_request=full_request,
            random_seed=request.random_seed,
            optimization_parameters=full_request,
        )
        (OUTPUT / f"{kind}-trend-tv.json").write_text(
            json.dumps(result, ensure_ascii=False, separators=(",", ":"), allow_nan=False),
            encoding="utf-8",
        )


if __name__ == "__main__":
    main()

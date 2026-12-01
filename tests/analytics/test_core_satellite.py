from dataclasses import replace

import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.analytics.bootstrap import bootstrap_generation
from app.analytics.frontier import analyze_frontier
from app.analytics.portfolio_controls import (
    compare_controls,
    control_target,
    controlled_train_volatilities,
)
from app.analytics.portfolio_simulator import simulate_portfolio
from app.analytics.splitting import bootstrap_folds
from app.main import create_app
from app.schemas.portfolio_controls import PortfolioControls
from tests.analytics.test_api import wait_result
from tests.analytics.test_controlled_bootstrap import USER, controlled_panel
from tests.analytics.test_deterministic import seed_database


@pytest.mark.parametrize(
    ("share", "expected"),
    [(0, [0.7, 0.3, 0]), (0.5, [0.35, 0.3, 0.35]), (1, [0, 0.3, 0.7])],
)
def test_momentum_blends_one_target_and_one_trade(share, expected):
    base = np.array([0.7, 0.3, 0.0])
    hedge = np.array([0.0, 0.0, 1.0])
    values = np.array([[-0.07, 0.15, 0.01], [0.02, 0.04, 0.005], [0.03, 0.01, 0.005]])
    config = {
        "mode": "trend",
        "trend": {
            "destination": "hedge",
            "asset_rules": dict.fromkeys(
                ("SPY", "GLD"), {"indicator": "momentum", "lookback_months": 1}
            ),
        },
    }
    options = dict(
        transaction_fee_rate=0.002,
        capital_gains_tax_rate=0.1,
        rebalancing_interval_months=1,
        tax_months=np.array([12, 1, 2]),
    )
    assets = ["SPY", "GLD", "IEI"]
    provider = control_target({**config, "satellite_share": share}, base, hedge, assets, values)
    actual = simulate_portfolio(values, base, target_provider=provider, **options)
    np.testing.assert_allclose(actual["target_history"][0], expected)
    if share == 0:
        assert actual == simulate_portfolio(values, base, **options)
    elif share == 1:
        legacy = control_target(config, base, hedge, assets, values)
        assert actual == simulate_portfolio(values, base, target_provider=legacy, **options)
    else:
        manual = simulate_portfolio(
            values,
            base,
            target_schedule={1: np.array(expected), 2: base},
            **options,
        )
        assert sum(event["month_index"] == 0 for event in actual["events"]) == 1
        for key in (
            "net_wealth",
            "gross_wealth",
            "total_commissions",
            "total_capital_gains_tax",
            "annualized_turnover",
        ):
            assert actual[key] == pytest.approx(manual[key])
        assert actual["signal_history"][0]["hedge_allocation"] == pytest.approx(0.35)


@pytest.mark.parametrize("strategy", ["trend", "portfolio_tv", "per_asset_tv", "trend_tv"])
def test_aggregate_train_risk_matches_scalar_with_fees_and_taxes(panel, strategy):
    mode = "downside_vol" if strategy in {"portfolio_tv", "per_asset_tv"} else strategy
    p = controlled_panel(panel, mode=mode, basis="real")
    p.control_config["satellite_share"] = 0.5
    if strategy == "per_asset_tv":
        p.control_config["downside_vol"].update(tv_mode="per_asset", destination="remaining")
    p.simulation_options["capital_gains_tax_rate"] = 0.1
    folds = bootstrap_folds(len(p.returns), 4, "sample")
    train = np.stack([next(bootstrap_generation(folds, 7, 42, run))[0] for run in range(2)])
    start = int(folds[0][0][0])
    vector = controlled_train_volatilities(p, USER, train, calendar_start=start)
    scalar = [
        compare_controls(p, USER, row, record_history=False, synthetic=True, calendar_start=start)[
            "controlled"
        ]["net"]["annualized_volatility"]
        for row in train
    ]
    assert vector == pytest.approx(scalar, abs=1e-12)


def test_frontier_uses_whole_portfolio_volatility(panel):
    p = controlled_panel(panel, mode="trend")
    p.control_config["satellite_share"] = 0.5
    result = analyze_frontier(
        p,
        user_weights=USER,
        frontier_points=3,
        objective="max_return_at_user_risk",
        transaction_fee_rate=0.002,
        capital_gains_tax_rate=0.1,
    )
    controls = result["portfolio_controls"]
    risk = controls["controlled"]["net"]["annualized_volatility"]
    assert result["selected_portfolio"]["diagnostics"]["training_user_volatility"] == pytest.approx(
        risk
    )
    full = compare_controls(
        replace(p, control_config={**p.control_config, "satellite_share": 1}), USER
    )
    assert risk != pytest.approx(full["controlled"]["net"]["annualized_volatility"])
    configured = next(
        row for row in controls["sensitivity"]["points"] if row["lookback_months"] == 3
    )
    assert configured["net"]["annualized_volatility"] == risk


def test_zero_share_does_not_load_unused_hedge_and_matches_passive_api(
    panel, settings, session_factory
):
    seed_database(session_factory, panel)
    request = dict(
        instrument_ids=[1, 2],
        user_weights={"1": 0.7, "2": 0.3},
        frontier_points=3,
        risk_free_source="fixed_annual",
        transaction_fee_rate=0.002,
        capital_gains_tax_rate=0.1,
    )
    with TestClient(create_app(settings)) as client:
        outputs = []
        for control in (
            {"mode": "none"},
            {"mode": "trend", "satellite_share": 0, "hedge_weights": {"99999": 1}},
        ):
            submitted = client.post(
                "/api/v1/analytics/frontier", json={**request, "portfolio_controls": control}
            )
            assert submitted.status_code == 202, submitted.text
            finished = wait_result(client, submitted.json())
            assert finished["status"] == "completed", finished
            outputs.append(finished["result"])
        a, b = outputs
        for key in ("period", "user_portfolio"):
            assert a[key] == b[key]
        for key in ("status", "weights", "metrics"):
            assert a["selected_portfolio"][key] == b["selected_portfolio"][key]
        assert not b.get("portfolio_controls")
        assert (
            a["reproducibility"]["reference_panel_sha256"]
            == b["reproducibility"]["reference_panel_sha256"]
        )


@pytest.mark.parametrize("share", [-0.05, 0.52, 1.05])
def test_rejects_invalid_satellite_percentages(share):
    with pytest.raises(ValueError, match="satellite_share"):
        PortfolioControls(satellite_share=share)

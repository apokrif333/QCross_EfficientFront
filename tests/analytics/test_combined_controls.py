from dataclasses import replace

import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.analytics.bootstrap import analyze_bootstrap, bootstrap_generation
from app.analytics.combined_controls import (
    CombinedTarget,
    combined_sensitivity,
    combined_targets,
    combined_weights,
    gate_asset_exposure,
)
from app.analytics.portfolio_controls import compare_controls, controlled_train_volatilities
from app.analytics.portfolio_simulator import simulate_portfolio
from app.analytics.splitting import bootstrap_folds
from app.main import create_app
from app.schemas.portfolio_controls import PortfolioControls
from tests.analytics.test_api import wait_result
from tests.analytics.test_controlled_bootstrap import USER, controlled_panel
from tests.analytics.test_deterministic import seed_database

BASE = np.array([0.7, 0.3, 0])
HEDGE = np.array([0, 0, 1])


@pytest.mark.parametrize(
    ("trend", "vol", "hedge", "remaining"),
    [
        ([1, 1], [0.10, 0.15], [0.35, 0.10, 0.55], [0.35, 0.10, 0.55]),
        ([1, 0], [0.10, 0.04], [0.35, 0, 0.65], [0.35, 0, 0.65]),
        ([1, 0], [0.04, 0.15], [0.70, 0, 0.30], [1, 0, 0]),
        ([0, 0], [0.10, 0.04], [0, 0, 1], [0, 0, 1]),
        ([1, 1], [0.10, 0.04], [0.35, 0.30, 0.35], [0.35, 0.65, 0]),
        ([1, 1], [0.0, 0.05], [0.7, 0.3, 0], [0.7, 0.3, 0]),
    ],
)
def test_combined_examples(trend, vol, hedge, remaining):
    active = np.array([*trend, 1], dtype=bool)
    vol = np.array([*vol, 0])
    raw = np.divide(0.05, vol, out=np.ones_like(vol), where=vol > 0.05)
    for destination, expected in (("hedge", hedge), ("remaining", remaining)):
        weights, _ = combined_weights(BASE, HEDGE, active, raw, destination)
        assert weights == pytest.approx(expected)
        assert weights.sum() == pytest.approx(1)
        assert (weights >= 0).all()


def test_gate_carries_accepted_exposure_and_refreshes_on_reentry():
    raw = np.array([[0.96], [0.89], [0.84], [0.71], [0.76], [0.79], [0.84]])
    active = np.array([[1], [1], [1], [0], [0], [1], [1]], dtype=bool)
    alpha = gate_asset_exposure(raw, active, 0.10)
    assert alpha[:, 0] == pytest.approx([1, 0.89, 0.89, 0.71, 0.71, 0.79, 0.79])


def test_warmups_are_independent_and_exits_ignore_tv_gate():
    config = PortfolioControls.model_validate(
        {
            "mode": "trend_tv",
            "hedge_weights": {"IEI": 1},
            "downside_vol": {"lookback_months": 3, "target_annual": 0.05},
            "trend": {
                "asset_rules": {
                    "SPY": {"indicator": "disabled"},
                    "GLD": {"indicator": "momentum", "lookback_months": 1},
                }
            },
        }
    ).model_dump()
    values = np.array(
        [[-0.08, -0.01, 0], [-0.07, 0.01, 0], [-0.06, 0.01, 0], [-0.05, -0.02, 0], [0.02, 0.04, 0]]
    )
    provider = CombinedTarget(config, BASE, HEDGE, ["SPY", "GLD", "IEI"], values)
    p = provider.path
    assert p.weights[0] == pytest.approx([0.7, 0, 0.3])  # Trend ready, TV still warming.
    assert p.active[:, 0].all()
    assert p.applied[0] == pytest.approx([1, 1, 1])
    assert p.applied[2, 0] < 1
    assert p.weights[3, 1] == 0
    assert p.weights[4, 1] == pytest.approx(0.3 * p.raw[4, 1])
    extended = values.copy()
    extended[-1] = [-0.5, -0.7, 0.2]
    other = CombinedTarget(config, BASE, HEDGE, ["SPY", "GLD", "IEI"], extended)
    np.testing.assert_array_equal(p.weights[:-1], other.path.weights[:-1])
    # TV can also run before either trend rule has sufficient history.
    config["trend"]["asset_rules"] = {}
    tv_first = CombinedTarget(config, BASE, HEDGE, ["SPY", "GLD", "IEI"], values).path
    assert tv_first.active.all()
    assert tv_first.applied[2, 0] < 1


def test_tv_gate_does_not_force_monthly_trading():
    vol = np.array([0.051, 0.055, 0.054, 0.056, 0.057])
    values = np.column_stack((-vol / np.sqrt(12), np.full(len(vol), 0.02), np.zeros(len(vol))))
    cfg = {
        "mode": "trend_tv",
        "trend": {"destination": "hedge", "asset_rules": {}},
        "downside_vol": {"tv_mode": "per_asset", "target_annual": 0.05, "lookback_months": 1},
    }
    path = simulate_portfolio(
        values,
        BASE,
        np.zeros(len(vol)),
        rebalancing_interval_months=None,
        target_provider=CombinedTarget(cfg, BASE, HEDGE, ["SPY", "GLD", "IEI"], values),
    )
    assert [e["month_index"] for e in path["events"]] == [-1, 3]
    assert path["weight_history"][0][0] != path["weight_history"][1][0]


@pytest.mark.parametrize("destination", ["hedge", "remaining"])
def test_portfolio_tv_measures_the_normalized_active_sleeve(destination):
    vals = np.array([[-0.10 / np.sqrt(12), -0.6, 0.4]])
    active = np.array([[1, 0, 1]], dtype=bool)
    p = combined_targets(
        vals, BASE, HEDGE, active, {"target_annual": 0.05, "lookback_months": 1}, destination
    )
    assert p.downside[0] == pytest.approx(0.10)
    assert p.weights[0] == pytest.approx([0.35, 0, 0.65])


def combined_panel(panel, basis="nominal", tv_mode="per_asset"):
    p = controlled_panel(panel, basis=basis)
    p.control_config["mode"] = "trend_tv"
    p.control_config["downside_vol"].update(tv_mode=tv_mode, lookback_months=3)
    p.simulation_options.update(capital_gains_tax_rate=0.1, transaction_fee_rate=0.002)
    return p


@pytest.mark.parametrize("basis", ["nominal", "real"])
@pytest.mark.parametrize("tv_mode", ["per_asset", "portfolio"])
@pytest.mark.parametrize("satellite_share", [0.5, 1])
def test_combined_vector_metrics_and_unmodified_standalone_paths(
    panel, basis, tv_mode, satellite_share
):
    p = combined_panel(panel, basis, tv_mode)
    p.control_config["satellite_share"] = satellite_share
    p.control_config["trend"]["asset_rules"].update(
        {
            "1": {"indicator": "momentum", "lookback_months": 10},
            "2": {"indicator": "sma", "lookback_months": 10},
            "3": {"indicator": "disabled", "lookback_months": 10},
        }
    )
    scalar = compare_controls(p, USER)
    sensitivity = combined_sensitivity(p, USER)
    matched = next(
        x for x in sensitivity["points"] if x["parameter"] == "tv_lookback" and x["value"] == 3
    )
    for side in ("net", "gross"):
        assert matched[side] == pytest.approx(scalar["strategy_metrics"]["trend_tv"][side])
    for mode in ("downside_vol", "trend"):
        standalone = compare_controls(
            replace(p, control_config={**p.control_config, "mode": mode}), USER
        )
        row = scalar["strategy_metrics"][mode]["net"]
        assert row["cagr"] == pytest.approx(standalone["controlled"]["net"]["annualized_cagr"])
        assert row["annualized_turnover"] == pytest.approx(
            standalone["controlled"]["annualized_turnover"]
        )
    events = scalar["controlled"]["events"]
    assert len(events) == len({e["month_index"] for e in events})
    simultaneous = [e for e in events if e["kind"] == "combined_rebalance_and_tax_settlement"]
    assert simultaneous and scalar["controlled"]["total_capital_gains_tax"] > 0
    for event in simultaneous:
        assert event["commissions"] == pytest.approx(0.002 * np.abs(event["trades"]).sum())
        assert event["capital_gains_tax"] == pytest.approx(0.1 * event["taxable_capital_gain"])
    folds = bootstrap_folds(len(p.values), 4, "sample")
    draws = [list(bootstrap_generation(folds, 7, 42, g))[0][0] for g in range(3)]
    calendar_start = int(folds[0][0][0])
    batch = controlled_train_volatilities(p, USER, np.stack(draws), calendar_start=calendar_start)
    for vol, indices in zip(batch, draws, strict=True):
        path = compare_controls(
            p, USER, indices, synthetic=True, calendar_start=calendar_start, record_history=False
        )
        assert vol == pytest.approx(path["controlled"]["net"]["annualized_volatility"], abs=1e-12)


def test_bootstrap_continuous_and_matched(panel):
    p = combined_panel(panel)
    opts = dict(
        bootstrap_iterations=3,
        cv_folds=4,
        user_weights=USER,
        capital_gains_tax_rate=0.1,
        transaction_fee_rate=0.002,
        objectives=["max_return_at_user_risk"],
    )
    result = analyze_bootstrap(p, **opts)
    replay = analyze_bootstrap(p, **opts)
    assert "combined_comparison" not in result
    assert result["validation_sample_fingerprint"] == replay["validation_sample_fingerprint"]
    assert result["portfolio_control_samples"] == replay["portfolio_control_samples"]
    folds = bootstrap_folds(len(p.values), 4, "sample")
    draws = list(bootstrap_generation(folds, 7, 42, 0))
    joined = np.concatenate([valid for _, valid in draws])
    path = compare_controls(p, USER, joined, synthetic=True)
    boundary = len(draws[0][1])
    signal = path["controlled"]["signal_history"][boundary]
    assert not signal["warmup"] and not any(s["warmup"] for s in signal["signals"].values())
    first = result["portfolio_control_samples"][0]
    assert "strategy_metrics" not in first
    assert first["controlled"]["net"] == pytest.approx(path["controlled"]["net"])
    assert result["paired_comparison"]["valid_count"] == 3


def test_combined_api_endpoints_and_held_sample_sensitivity(panel, settings, session_factory):
    seed_database(session_factory, panel)
    body = dict(
        instrument_ids=[1, 2],
        user_weights={"1": 0.7, "2": 0.3},
        risk_free_source="fixed_annual",
        frontier_points=3,
        bootstrap_iterations=2,
        portfolio_controls={"mode": "trend_tv", "hedge_weights": {"3": 1}},
    )
    with TestClient(create_app(settings)) as client:

        def run(endpoint, request):
            queued = client.post(f"/api/v1/analytics/{endpoint}", json=request)
            assert queued.status_code == 202, queued.text
            done = wait_result(client, queued.json())
            assert done["status"] == "completed", done
            return done

        for kind in ("frontier", "cross-validation", "rebalancing-optimization"):
            result = run(kind, body)["result"]
            controls = result["portfolio_controls"]
            assert controls["config"]["downside_vol"]["target_annual"] == 0.10
            assert controls["config"]["trend"]["destination"] == "hedge"
            assert controls["combined_comparison"]["valid"] == 1
            assert len(controls["combined_sensitivity"]["points"]) == 66
        bootstrap = run("bootstrap", body)
        assert bootstrap["bootstrap_combined_sensitivity_available"]
        sensitivity = run(
            "bootstrap-combined-sensitivity", {"bootstrap_job_id": bootstrap["job_id"]}
        )
        data = sensitivity["result"]["combined_sensitivity"]
        assert (
            data["validation_sample_fingerprint"]
            == bootstrap["result"]["validation_sample_fingerprint"]
        )
        assert data["iterations"] == 2

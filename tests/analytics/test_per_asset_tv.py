from dataclasses import replace
from types import SimpleNamespace

import numpy as np
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.analytics.bootstrap import analyze_bootstrap, bootstrap_generation
from app.analytics.control_cache import control_cache_key
from app.analytics.portfolio_controls import (
    DownsideTarget,
    PerAssetDownsideTarget,
    compare_controls,
    downside_target_paths,
)
from app.analytics.portfolio_simulator import (
    TARGET_PATH_METRICS,
    simulate_portfolio,
    simulate_target_paths,
)
from app.analytics.splitting import bootstrap_folds
from app.main import create_app
from app.schemas.portfolio_controls import DownsideSettings
from tests.analytics.test_api import wait_result
from tests.analytics.test_controlled_bootstrap import USER, controlled_panel
from tests.analytics.test_deterministic import seed_database


@pytest.mark.parametrize(
    ("base", "volatility", "to_hedge", "to_remaining"),
    [
        ([0.7, 0.3], [0.10, 0.04], [0.35, 0.30, 0.35], [0.35, 0.65, 0]),
        ([0.7, 0.3], [0.10, 0.15], [0.35, 0.10, 0.55], [0.35, 0.10, 0.55]),
        ([0.5, 0.3, 0.2], [0.10, 0.03, 0.04], [0.25, 0.30, 0.20, 0.25], [0.25, 0.45, 0.30, 0]),
        ([0.7, 0.3], [0, 0.05], [0.7, 0.3, 0], [0.7, 0.3, 0]),
        ([0.7, 0.3], [0.10, 0.05], [0.35, 0.30, 0.35], [0.35, 0.65, 0]),
    ],
)
def test_allocation_examples_and_boundary(base, volatility, to_hedge, to_remaining):
    base = np.array([*base, 0])
    hedge = np.eye(len(base))[-1]
    assets = [str(i) for i in range(len(base))]
    positive = SimpleNamespace(asset_returns=np.full(len(base), 0.01))
    # One negative month out of two. The positive month contributes zero to the mean.
    negative = SimpleNamespace(asset_returns=-np.array([*volatility, 0]) / np.sqrt(6))
    for destination, expected in (("hedge", to_hedge), ("remaining", to_remaining)):
        target = PerAssetDownsideTarget(base, hedge, assets, 0.05, 2, destination)
        np.testing.assert_array_equal(target(positive), base)
        assert target.diagnostics["warmup"]
        for state in (negative, positive, negative):
            desired = target(state)
            np.testing.assert_allclose(desired, expected, atol=1e-15)
            assert np.all(desired >= 0)
            assert desired.sum() == pytest.approx(1)
        assert set(target.diagnostics["asset_signals"]) == set(assets[:-1])


@pytest.mark.parametrize("destination", ["hedge", "remaining"])
def test_standalone_tv_gate_uses_last_target_and_reduces_turnover(destination):
    base, hedge = np.array([0.7, 0.3, 0.0]), np.array([0.0, 0.0, 1.0])
    assets = ["SPY", "GLD", "BIL"]
    raw = np.array([0.95, 0.9, 0.85, 0.8, 0.85, 0.79, 0.85, 0.79, 0.9, 0.95, 1, 1])
    values = np.column_stack((-0.05 / (raw * np.sqrt(12)), np.zeros((len(raw), 2))))
    settings = dict(transaction_fee_rate=0.002, rebalancing_interval_months=None)
    gated = simulate_portfolio(
        values,
        base,
        np.zeros(len(raw)),
        target_provider=PerAssetDownsideTarget(base, hedge, assets, 0.05, 1, destination),
        **settings,
    )
    recipient = hedge if destination == "hedge" else np.array([0.0, 1.0, 0.0])

    def continuous(state):
        candidate = raw[state.elapsed_months - 1]
        return base * [candidate, 1, 1] + base[0] * (1 - candidate) * recipient

    reference = simulate_portfolio(
        values, base, np.zeros(len(raw)), target_provider=continuous, **settings
    )
    signals = [month["asset_signals"]["SPY"] for month in gated["signal_history"]]
    assert [s["raw_alpha"] for s in signals] == pytest.approx(raw)
    assert [s["alpha"] for s in signals] == pytest.approx(
        [1, 0.9, 0.9, 0.8, 0.8, 0.8, 0.8, 0.8, 0.9, 0.9, 1, 1]
    )
    assert [e["month_index"] for e in gated["events"]] == [-1, 1, 3, 8, 10]
    assert gated["trade_count"] < reference["trade_count"]
    assert gated["annualized_turnover"] < reference["annualized_turnover"]
    scheduled = downside_target_paths(values, base, hedge, [(f"per_asset_{destination}", 0.05, 1)])
    np.testing.assert_allclose(scheduled[:-1, 0], gated["target_history"][:-1], atol=1e-14)


@pytest.mark.parametrize("destination", ["hedge", "remaining"])
@pytest.mark.parametrize("real", [False, True])
def test_sequential_and_vectorized_execution_match(destination, real):
    rng = np.random.default_rng(42)
    nominal = rng.normal([0.015, 0.01, 0.005], [0.09, 0.03, 0.02], (48, 3))
    base, hedge = np.array([0.6, 0.4, 0]), np.array([0, 0.4, 0.6])
    assets = ["SPY", "GLD", "BIL"]
    inflation = 1.002 + rng.normal(0, 0.001, len(nominal))
    values = (1 + nominal) / inflation[:, None] - 1 if real else nominal
    settings = dict(
        transaction_fee_rate=0.003,
        capital_gains_tax_rate=0.20,
        tax_months=np.tile(np.arange(1, 13), 4),
        rebalancing_interval_months=12,
    )
    scalar = simulate_portfolio(
        values,
        base,
        np.zeros(len(values)),
        target_provider=PerAssetDownsideTarget(base, hedge, assets, 0.07, 3, destination),
        signal_returns=nominal,
        inflation_factors=inflation if real else None,
        **settings,
    )
    schedules = downside_target_paths(nominal, base, hedge, [(f"per_asset_{destination}", 0.07, 3)])
    stats = dict(
        zip(
            TARGET_PATH_METRICS,
            simulate_target_paths(
                values[:, None, :],
                base,
                schedules,
                inflation_factors=inflation[:, None, None] if real else None,
                **settings,
            ),
            strict=True,
        )
    )
    np.testing.assert_allclose(schedules[:-1, 0], scalar["target_history"][:-1], atol=1e-14)
    for side in ("net", "gross"):
        for name, key in (
            ("cagr", "annualized_cagr"),
            ("drawdown", "maximum_drawdown"),
            ("volatility", "annualized_volatility"),
        ):
            assert stats[f"{side}_{name}"][0] == pytest.approx(scalar[side][key])
    for key in TARGET_PATH_METRICS[6:]:
        assert stats[key][0] == pytest.approx(scalar[key])
    combined = [e for e in scalar["events"] if e["kind"] == "combined_rebalance_and_tax_settlement"]
    assert combined and scalar["total_capital_gains_tax"] > 0
    assert len({e["month_index"] for e in scalar["events"]}) == len(scalar["events"])
    for event in combined:
        assert event["commissions"] == pytest.approx(0.003 * np.abs(event["trades"]).sum())
        assert event["capital_gains_tax"] == pytest.approx(0.20 * event["taxable_capital_gain"])
        assert all(basis >= 0 for basis in event["cost_basis"])
    # Modifying the observations at index 12 and later leaves earlier holdings untouched.
    changed = nominal.copy()
    changed[12:] *= 2
    changed_schedule = downside_target_paths(
        changed, base, hedge, [(f"per_asset_{destination}", 0.07, 3)]
    )
    np.testing.assert_array_equal(schedules[:12], changed_schedule[:12])


def test_portfolio_defaults_and_cache_identity(panel):
    legacy = DownsideSettings(target_annual=0.09, lookback_months=12)
    assert (legacy.tv_mode, legacy.destination) == ("portfolio", "hedge")
    with pytest.raises(ValidationError, match="requires Per-Asset"):
        DownsideSettings(target_annual=0.09, lookback_months=12, destination="remaining")
    p = controlled_panel(panel)
    paths = compare_controls(p, USER)
    options = p.control_config["downside_vol"]
    assert (
        paths["controlled"]
        == compare_controls(
            replace(
                p,
                control_config={
                    **p.control_config,
                    "downside_vol": {**options, "tv_mode": "portfolio", "destination": "hedge"},
                },
            ),
            USER,
        )["controlled"]
    )
    nominal = p.control_returns.to_numpy()
    weights, hedge = np.array([0.6, 0.2, 0.2, 0]), np.array([0, 0, 0, 1])
    provider = DownsideTarget(weights, hedge, 0.06, 1)
    expected = np.array([provider(SimpleNamespace(asset_returns=row)) for row in nominal])
    schedule = downside_target_paths(nominal, weights, hedge, [("portfolio", 0.06, 1)])
    np.testing.assert_allclose(schedule[:, 0], expected)
    keys = {control_cache_key(p, USER, 12, 42)}
    for destination in ("hedge", "remaining"):
        controlled = replace(
            p,
            control_config={
                **p.control_config,
                "downside_vol": {
                    **options,
                    "tv_mode": "per_asset",
                    "destination": destination,
                },
            },
        )
        keys.add(control_cache_key(controlled, USER, 12, 42))
    assert len(keys) == 3


def test_bootstrap_crosses_fold_boundaries_and_train_risk_uses_own_history(panel):
    p = controlled_panel(panel)
    p.control_config["downside_vol"].update(
        tv_mode="per_asset", destination="remaining", lookback_months=12
    )
    options = dict(
        bootstrap_iterations=2,
        expected_block_length=9,
        user_weights=USER,
        objectives=["max_return_at_user_risk"],
        transaction_fee_rate=0.003,
        capital_gains_tax_rate=0.2,
    )
    first = analyze_bootstrap(p, **options)
    second = analyze_bootstrap(p, **options)
    assert first["sample_fingerprint"] == second["sample_fingerprint"]
    assert first["portfolio_control_samples"] == second["portfolio_control_samples"]
    splits = bootstrap_folds(len(panel.values), 4, "sample")
    for i, sample in enumerate(first["portfolio_control_samples"]):
        draws = list(bootstrap_generation(splits, 9, 42, i))
        valid = np.concatenate([validation for _, validation in draws])
        continuous = compare_controls(p, USER, valid, synthetic=True)["controlled"]
        assert sample["controlled"]["net"] == continuous["net"]
        assert continuous["signal_history"][0]["warmup"]
        assert not continuous["signal_history"][len(draws[0][1])]["warmup"]
        fold = first["objectives"]["max_return_at_user_risk"]["iterations"][i]["folds"][0]
        train = compare_controls(
            p, USER, draws[0][0], synthetic=True, calendar_start=int(splits[0][0][0])
        )["controlled"]
        assert fold["diagnostics"]["training_user_volatility"] == pytest.approx(
            train["net"]["annualized_volatility"], rel=0, abs=1e-12
        )


@pytest.mark.parametrize("satellite_share", [0.5, 1])
def test_per_asset_api_jobs_and_bootstrap_sensitivity(
    panel, settings, session_factory, satellite_share
):
    seed_database(session_factory, panel)
    body = dict(
        instrument_ids=[1, 2],
        user_weights={"1": 0.7, "2": 0.3},
        risk_free_source="fixed_annual",
        transaction_fee_rate=0.002,
        capital_gains_tax_rate=0.15,
        frontier_points=3,
        bootstrap_iterations=2,
        portfolio_controls={
            "mode": "downside_vol",
            "satellite_share": satellite_share,
            "hedge_weights": {"2": 0.5, "3": 0.5},
            "downside_vol": {
                "target_annual": 0.06,
                "lookback_months": 6,
                "tv_mode": "per_asset",
                "destination": "remaining",
            },
        },
    )
    with TestClient(create_app(settings)) as client:

        def run(kind, request):
            queued = client.post(f"/api/v1/analytics/{kind}", json=request)
            assert queued.status_code == 202, queued.text
            done = wait_result(client, queued.json())
            assert done["status"] == "completed", done
            return done

        frontier = run("frontier", body)["result"]
        sensitivity = frontier["portfolio_controls"]["downside_sensitivity"]
        assert (
            sensitivity["optimized"]["net"]["cagr"]
            == frontier["selected_portfolio"]["metrics"]["historical_cagr"]
        )
        assert sensitivity["passive"]["net"]["cagr"] == pytest.approx(
            frontier["portfolio_controls"]["baseline"]["net"]["annualized_cagr"]
        )
        rebalancing = run("rebalancing-optimization", body)["result"]
        assert rebalancing["assets"] == ["1", "2", "3"]
        assert len(rebalancing["strategies"]) == 21
        annual = next(s for s in rebalancing["strategies"] if s["annual_baseline"])
        assert annual["net_wealth"] == frontier["portfolio_controls"]["controlled"]["net_wealth"]
        cv = run("cross-validation", body)["result"]
        assert cv["paired_comparison"]["user_portfolio_mode"] == "controlled"
        assert cv["folds"][0]["portfolio_controls"]["controlled"]["signal_history"][0]["warmup"]
        boot = run("bootstrap", body)
        assert boot["bootstrap_downside_sensitivity_available"]
        sampled = run("bootstrap-downside-sensitivity", {"bootstrap_job_id": boot["job_id"]})
        result = sampled["result"]["downside_sensitivity"]
        assert (
            result["validation_sample_fingerprint"]
            == boot["result"]["validation_sample_fingerprint"]
        )
        assert result["iterations"] == 2
        assert {point["strategy"] for point in result["points"]} == {
            "portfolio",
            "per_asset_hedge",
            "per_asset_remaining",
        }
        point = next(
            p
            for p in result["points"]
            if p["strategy"] == "per_asset_remaining"
            and p["target_annual"] == 0.06
            and p["lookback_months"] == 6
        )
        assert point["net"]["cagr"] == pytest.approx(
            np.median(
                [
                    entry["controlled"]["net"]["annualized_cagr"]
                    for entry in boot["result"]["portfolio_control_samples"]
                ]
            )
        )

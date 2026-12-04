import numpy as np
import pandas as pd
import pytest
from fastapi.testclient import TestClient

from app.analytics import pairwise_momentum as momentum
from app.analytics.portfolio_simulator import simulate_portfolio
from app.main import create_app
from tests.analytics.test_api import wait_result
from tests.analytics.test_deterministic import seed_database

OPTIONS = dict(
    interval_months=12,
    plateau_tolerance=0.005,
    transaction_fee_rate=0.002,
    capital_gains_tax_rate=0.1,
    risk_free_rate=0.03,
)


def synthetic_panel(values):
    months = pd.period_range("2018-07", periods=len(values), freq="M")
    return momentum.MomentumPanel(values, months, ((1, "AAA"), (2, "BBB")), "synthetic")


def test_next_month_signal_keeps_current_asset_on_ties_and_ignores_future():
    values = np.zeros((41, 2))
    values[36] = [-0.15, 0.10]
    values[38] = [0.10, -0.15]
    held = momentum._lead_asset(momentum._momentum_scores(values), [0], [1])[:, 0, 0]
    assert held.tolist() == [True, False, False, True, True]
    revised = values.copy()
    revised[38] = [-0.1, 0.4]
    selected = momentum._lead_asset(momentum._momentum_scores(revised), [0], [1])[:, 0, 0]
    np.testing.assert_array_equal(selected[:3], held[:3])
    assert not selected[3]


@pytest.mark.parametrize("lookback", [1, 10, 36])
def test_full_and_interval_paths_agree_with_scalar_simulator(lookback):
    np_rng = np.random.default_rng(44)
    panel = synthetic_panel(np_rng.normal(0.007, 0.065, (63, 2)))
    result = momentum.analyze_pairwise_momentum(panel, **OPTIONS)
    assert [s["months"] for s in result["scopes"]] == [27, 12, 12]
    returns = panel.values
    chosen = []
    active = 0
    for t in range(36, len(returns)):
        performance = np.prod(1 + returns[t - lookback : t], axis=0)
        if not np.isclose(performance[0], performance[1], rtol=1e-12, atol=0):
            active = performance.argmax()
        chosen.append(active)
    targets = np.eye(2)[chosen]
    for scope, start, end in zip(result["scopes"], [0, 0, 12], [27, 12, 24], strict=True):
        strategy = targets[start:end]
        sample = returns[36 + start : 36 + end]
        rf = np.full(len(sample), np.expm1(np.log1p(0.03) / 12))
        simulated = simulate_portfolio(
            sample,
            strategy[0],
            rf,
            transaction_fee_rate=0.002,
            capital_gains_tax_rate=0.1,
            rebalancing_interval_months=None,
            tax_months=panel.months[36 + start : 36 + end].month,
            target_schedule={
                t: strategy[t]
                for t in range(1, len(strategy))
                if not np.array_equal(strategy[t], strategy[t - 1])
            },
        )
        benchmark = sample @ strategy.mean(0)
        premium = 12 * (np.mean(simulated["gross_returns"]) - benchmark.mean())
        point = scope["rows"][0]["points"][lookback - 1]
        assert point["timing_premium"] == pytest.approx(premium, abs=1e-12)
        assert point["net_cagr"] == pytest.approx(simulated["net"]["annualized_cagr"])
        assert point["net_volatility"] == pytest.approx(simulated["net"]["annualized_volatility"])
        assert point["net_drawdown"] == pytest.approx(simulated["net"]["maximum_drawdown"])
        assert point["net_sharpe"] == pytest.approx(simulated["net"]["historical_sharpe_ratio"])
        assert point["net_sortino"] == pytest.approx(simulated["net"]["sortino_ratio"])
        assert point["annualized_capital_gains_tax"] == pytest.approx(
            simulated["annualized_capital_gains_tax"]
        )
        assert point["annualized_commissions"] == pytest.approx(simulated["annualized_commissions"])
        assert point["turnover"] == pytest.approx(simulated["annualized_turnover"])
        assert point["time_left"] == pytest.approx(strategy[:, 0].mean())


def test_plateau_keeps_disjoint_members_and_retains_pairs_without_one():
    premiums = np.full((1, 36, 2), -0.001)
    premiums[0, :4, 0] = [0.02, 0.01, 0.015, 0.014]
    plateau = momentum._plateaus(premiums, 0.005)
    assert np.flatnonzero(plateau[0, :, 0]).tolist() == [0, 2]
    assert not plateau[0, :, 1].any()
    assert momentum._best(premiums[0], plateau[0])["plateau_share"] == 0.5


def test_zero_plateau_tolerance_keeps_only_positive_maxima_including_ties():
    premiums = np.zeros((1, 36, 2))
    premiums[0, :3, 0] = [0.02, 0.005, 0.02]
    plateau = momentum._plateaus(premiums, 0)
    assert np.flatnonzero(plateau[0, :, 0]).tolist() == [0, 2]
    assert not plateau[0, :, 1].any()


def test_random_market_permutes_whole_rows_and_reselects_lookback(monkeypatch):
    values = np.column_stack((np.arange(49) / 1000, np.arange(49) / 500))
    panel = synthetic_panel(values)
    draws = []

    def evaluate(shuffled, pairs, scopes):
        np.testing.assert_array_equal(np.sort(shuffled[:, 0]), values[:, 0])
        np.testing.assert_array_equal(shuffled[:, 0] * 2, shuffled[:, 1])
        draws.append(shuffled[0, 0])
        premium = np.full((len(scopes), 36, 1), -0.01)
        premium[:, 7, :] = 0.01
        premium[:, 20, :] = 0.02
        return premium, []

    monkeypatch.setattr(momentum, "_evaluate", evaluate)
    baseline = {"full": {"lookback": 8, "plateau_share": 1, "median_timing_premium": 0.019}}
    fixed = np.full(36, -0.01)
    fixed[7] = 0.01
    options = {**OPTIONS, "_historical": baseline, "_historical_fixed": {"full": fixed}}
    a = momentum.analyze_random_market(panel, **options)
    b = momentum.analyze_random_market(panel, **options)
    assert a == b
    assert len(draws) == 1000 and draws[:500] == draws[500:]
    comparison = a["comparisons"]["full"]
    assert comparison["median_timing_premium"]["median"] == 0.02
    assert comparison["median_timing_premium"]["percentile"] == 0
    assert comparison["plateau_share"]["mean"] == 1
    assert comparison["plateau_share"]["p_value"] == 1
    assert comparison["plateau_share"]["percentile"] == 1
    fixed_rows = a["fixed_lookbacks"]["full"]
    assert [row["lookback"] for row in fixed_rows] == list(range(1, 37))
    assert fixed_rows[7]["samples"] == [0.01] * 500
    assert fixed_rows[7]["p_value"] == 1
    assert fixed_rows[7]["plateau_share"] == 0
    assert fixed_rows[20]["plateau_share"] == 1
    assert fixed_rows[20]["p_value"] == 1


def test_random_market_uses_pair_medians_for_each_permutation(monkeypatch, panel):
    pair_panel = momentum.MomentumPanel(
        panel.values, panel.returns.index, ((1, "A"), (2, "B"), (3, "C")), "three-pairs"
    )
    iterations = iter(
        [
            ([0.10, 0.01, 0.02], [0.04, 0.03, -0.05]),
            ([0.05, 0.03, -0.01], [-0.03, -0.01, 0.02]),
        ]
    )

    def evaluate(_values, pairs, scopes):
        assert len(pairs) == 3
        premium = np.full((len(scopes), 36, 3), -0.10)
        premium[:, :2] = next(iterations)
        return premium, []

    monkeypatch.setattr(momentum, "_evaluate", evaluate)
    monkeypatch.setattr(momentum, "RANDOM_GENERATIONS", 2)
    result = momentum.analyze_random_market(
        pair_panel,
        **OPTIONS,
        _historical={"full": {"lookback": 1, "plateau_share": 1, "median_timing_premium": 0.02}},
        _historical_fixed={"full": [0.02, 0.03, *([0] * 34)]},
    )
    first, second, *_ = result["fixed_lookbacks"]["full"]
    assert first["samples"] == [0.02, 0.03]
    assert first["plateau_share"] == 0.5
    assert first["mean"] == pytest.approx(0.025)
    assert first["median"] == pytest.approx(0.025)
    assert first["sd"] == pytest.approx(0.005)
    assert first["percentile"] == 0.5
    assert first["p_value"] == 1
    assert second["samples"] == [0.03, -0.01]
    assert second["positive_share"] == 0.5
    assert second["p_value"] == pytest.approx(2 / 3)


def test_permutation_p_value_counts_all_equal_draws_in_upper_tail():
    samples = np.array([0.01, 0.02, 0.02, 0.03])
    summary = momentum._null_distribution(samples, 0.02)
    assert summary["p_value"] == 0.8
    assert summary["percentile"] == 0.75
    assert momentum._null_distribution(np.zeros(500), 0.01)["p_value"] == 1 / 501


def test_temporal_windows_use_a_common_full_sample_and_match_after_cost_cagr():
    rng = np.random.default_rng(49)
    values = rng.normal([0.012, 0.008, 0.003], [0.06, 0.03, 0.09], (161, 3))
    months = pd.period_range("2000-03", periods=len(values), freq="M")
    pairs = np.array([[0, 1], [0, 2], [1, 2]])
    panel = momentum.MomentumPanel(values, months, ((1, "AAA"), (2, "BBB"), (3, "CCC")), "fixed")
    settings = dict(
        historical_job_id="source",
        horizon_years=5,
        lookback=10,
        plateau_tolerance=0.005,
        transaction_fee_rate=0.002,
        capital_gains_tax_rate=0.10,
    )
    rolling = momentum.analyze_temporal_stability(panel, window_mode="rolling", **settings)
    starts = range(36, 102, 12)
    assert rolling["lookback"] == 10 and rolling["pair_count"] == 3
    assert [row["start"] for row in rolling["intervals"]] == [str(months[s]) for s in starts]
    assert [row["end"] for row in rolling["intervals"]] == [str(months[s + 59]) for s in starts]
    disjoint = momentum.analyze_temporal_stability(panel, window_mode="disjoint", **settings)
    assert disjoint["intervals"] == rolling["intervals"][::5]
    empty = momentum.analyze_temporal_stability(
        panel, window_mode="disjoint", **{**settings, "horizon_years": 20}
    )
    assert empty["intervals"] == []

    for start in (36, 96):
        row = rolling["intervals"][(start - 36) // 12]
        window = values[start - 36 : start + 60]
        premium = momentum._evaluate(window, pairs, [slice(None)])[0][0]
        plateau = momentum._plateaus(premium[None], settings["plateau_tolerance"])[0]
        np.testing.assert_allclose(row["plateau_share"], plateau.mean(axis=-1))
        np.testing.assert_allclose(row["median_timing_premium"], np.median(premium, axis=-1))
        assert row["selected_positive_share"] == np.mean(premium[9] > 1e-12)
        assert row["selected_p5"] == pytest.approx(np.percentile(premium[9], 5))
        assert row["selected_p95"] == pytest.approx(np.percentile(premium[9], 95))

        delta = []
        for left, right in pairs:
            monthly = window[:, [left, right]]
            score = np.lib.stride_tricks.sliding_window_view(monthly[:-1], 10, axis=0)
            held = (np.prod(1 + score, axis=-1).argmax(axis=1))[36 - 10 :]
            targets = np.eye(2)[held]
            options = dict(
                transaction_fee_rate=settings["transaction_fee_rate"],
                capital_gains_tax_rate=settings["capital_gains_tax_rate"],
                tax_months=months[start : start + 60].month,
            )
            path = simulate_portfolio(
                monthly[36:],
                targets[0],
                np.zeros(60),
                target_schedule={t: targets[t] for t in range(1, 60) if held[t] != held[t - 1]},
                rebalancing_interval_months=None,
                **options,
            )
            static = simulate_portfolio(
                monthly[36:],
                targets.mean(axis=0),
                np.zeros(60),
                rebalancing_interval_months=1,
                **options,
            )
            delta.append(path["net"]["annualized_cagr"] - static["net"]["annualized_cagr"])
        assert row["selected_median_net_cagr_delta"] == pytest.approx(np.median(delta), abs=1e-12)


def test_interval_null_only_permutes_its_rows_and_keeps_timing_mom_fixed(monkeypatch):
    panel = synthetic_panel(np.column_stack((np.arange(115) / 1000, np.arange(115) / 500)))
    start, stop = 48, 108
    interval = {
        "start": str(panel.months[start]),
        "end": str(panel.months[stop - 1]),
        "lookback": 10,
    }
    baseline = {"interval": {"lookback": 20, "plateau_share": 1, "median_timing_premium": -0.002}}

    def evaluate(shuffled, _pairs, scopes):
        np.testing.assert_array_equal(np.sort(shuffled[:, 0]), panel.values[start - 36 : stop, 0])
        np.testing.assert_array_equal(shuffled[:, 0] * 2, shuffled[:, 1])
        assert len(scopes) == 1
        premium = np.zeros((1, 36, 1))
        premium[0, 19, 0] = 0.05
        premium[0, 9, 0] = -0.01
        return premium, []

    monkeypatch.setattr(momentum, "_evaluate", evaluate)
    result = momentum.analyze_random_market(
        panel,
        **OPTIONS,
        _historical=baseline,
        _temporal=interval,
        _historical_fixed={"interval": [0] * 9 + [-0.002] + [0] * 26},
    )
    assert result["temporal"] == interval
    control = result["comparisons"]["interval"]
    assert control["lookback"] == 20
    assert control["plateau_share"]["samples"] == [1] * 500
    assert control["median_timing_premium"]["samples"] == [-0.01] * 500
    assert result["fixed_lookbacks"]["interval"][9]["samples"] == [-0.01] * 500


def test_jobs_share_panel_and_use_available_history_before_selected_period(
    panel, settings, session_factory
):
    seed_database(session_factory, panel)
    app = create_app(settings)
    with TestClient(app) as client:
        response = client.post(
            "/api/v1/analytics/pairwise-momentum",
            json={
                "instrument_ids": [3, 1, 2],
                "start_date": "2005-07-01",
                "end_date": "2009-12-31",
                "interval_years": 2,
            },
        )
        assert response.status_code == 202, response.text
        done = wait_result(client, response.json())
        assert done["status"] == "completed", done
        history = done["result"]
        assert [s["months"] for s in history["scopes"]] == [54, 24, 24]
        assert history["scopes"][0]["start"] == "2005-07"
        assert len(history["scopes"][0]["rows"]) == 3
        assert len(history["summary"]) == 36
        response = client.post(
            "/api/v1/analytics/pairwise-momentum-random", json={"historical_job_id": done["job_id"]}
        )
        assert response.status_code == 202, response.text
        random = wait_result(client, response.json())
        assert random["status"] == "completed", random
        control = random["result"]
        assert control["sample_sha256"] == history["sample_sha256"]
        assert control["generations"] == 500
        assert set(control["comparisons"]) == {"full", "intervals"}
        assert set(control["fixed_lookbacks"]) == {"full", "intervals"}
        for key, rows in control["fixed_lookbacks"].items():
            assert [row["lookback"] for row in rows] == list(range(1, 37))
            assert all(len(row["samples"]) == 500 for row in rows)
            assert [row["historical"] for row in rows] == history["fixed_timing_premiums"][key]
        pooled = [
            pair["points"][12]["timing_premium"]
            for scope in history["scopes"][1:]
            for pair in scope["rows"]
        ]
        assert control["fixed_lookbacks"]["intervals"][12]["historical"] == np.median(pooled)

        def run(route, body):
            response = client.post(f"/api/v1/analytics/{route}", json=body)
            assert response.status_code == 202, response.text
            result = wait_result(client, response.json())
            assert result["status"] == "completed", result
            return result

        no_interval = run(
            "pairwise-momentum-temporal", {"historical_job_id": done["job_id"], "horizon_years": 5}
        )
        assert no_interval["result"]["intervals"] == []

        source = run("pairwise-momentum", {"instrument_ids": [1, 2, 3]})
        temporal = run(
            "pairwise-momentum-temporal",
            {"historical_job_id": source["job_id"], "window_mode": "rolling", "lookback": 13},
        )
        time = temporal["result"]
        assert time["sample_sha256"] == source["result"]["sample_sha256"]
        assert time["horizon_years"] == 10 and time["lookback"] == 13
        selected = time["intervals"][1]
        body = {
            "historical_job_id": source["job_id"],
            "temporal_job_id": temporal["job_id"],
            "interval_index": 1,
        }
        null = run("pairwise-momentum-random", body)["result"]
        assert null["sample_sha256"] == time["sample_sha256"]
        assert null["temporal"] == {
            "start": selected["start"],
            "end": selected["end"],
            "lookback": 13,
        }
        metrics = null["comparisons"]["interval"]
        assert metrics["plateau_share"]["historical"] == selected["best"]["plateau_share"]
        assert (
            metrics["median_timing_premium"]["historical"] == selected["median_timing_premium"][12]
        )
        assert (
            null["fixed_lookbacks"]["interval"][12]["samples"]
            == (metrics["median_timing_premium"]["samples"])
        )
        bad = client.post(
            "/api/v1/analytics/pairwise-momentum-random",
            json={**body, "historical_job_id": done["job_id"]},
        )
        assert bad.status_code == 409

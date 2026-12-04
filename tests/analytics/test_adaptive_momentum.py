import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.analytics import adaptive_markets as markets
from app.analytics import adaptive_momentum as adaptive
from app.main import create_app
from app.schemas.adaptive_momentum import AdaptiveAnalysisRequest, SyntheticMarketsRequest
from tests.analytics.test_api import wait_result
from tests.analytics.test_deterministic import seed_database


@pytest.mark.parametrize("innovations", ["normal", "student_t"])
def test_synthetic_panel_is_reproducible_and_reserves_joint_parameter_region(innovations):
    config = SyntheticMarketsRequest(paths=40, months=24, innovations=innovations).model_dump(
        mode="json"
    )
    first = markets.generate_sample(config)
    second = markets.generate_sample(config)
    for a, b in zip(first[:4], second[:4], strict=True):
        np.testing.assert_array_equal(a, b)
    logs, types, split, held_out, axes = first
    assert logs.shape == (40, 24 + markets.WARMUP)
    assert len(set(types)) == 4
    assert np.bincount(split).tolist() == [24, 8, 8]
    assert held_out.sum() == 4 and np.all(split[held_out] == 2)
    assert axes == ["cagr", "base_vol"]
    for testing in (False, True):
        params, novel, _ = markets._parameters(np.random.default_rng(45), config, 1000, testing)
        np.testing.assert_array_equal((params[0] >= 0.10) & (params[1] >= 0.225), novel)
    assert not np.array_equal(logs, markets.generate_sample({**config, "seed": 43})[0])


def test_features_have_no_look_ahead_and_zero_slopes_are_fixed_momentum():
    original = np.random.default_rng(18).normal(0.003, 0.04, (5, 100))
    changed = original.copy()
    changed[:, markets.WARMUP + 9 :] += 0.2
    s, vr, bits = markets.market_features(original)
    for a, b in zip((s, vr, bits), markets.market_features(changed), strict=True):
        np.testing.assert_array_equal(a[:, :10], b[:, :10])
    assert s[0, 0] == pytest.approx(
        abs(4 * original[0, 33:36].sum()) / (original[0, 24:36].std(ddof=1) * np.sqrt(12))
    )
    assert vr[0, 0] == pytest.approx(
        original[0, 33:36].std(ddof=1) / original[0, 24:36].std(ddof=1)
    )
    for lookback in range(1, 37):
        encoded = adaptive._holds([(lookback, 0, 0)], s, vr, bits)[0]
        oracle = np.lib.stride_tricks.sliding_window_view(original, lookback, axis=1).sum(axis=-1)
        np.testing.assert_array_equal(encoded, oracle[:, markets.WARMUP - lookback : -1] >= 0)
    zero = np.zeros((1, 48))
    flat = markets.market_features(zero)
    assert np.isfinite(adaptive.adaptive_length(12, 2, 2, flat[0], flat[1])).all()


@pytest.mark.parametrize("fee", [0, 0.002])
def test_fast_cagr_and_drawdown_match_existing_simulator(fee):
    logs = np.random.default_rng(20).normal(0.005, 0.04, (4, 56))
    s, vr, bits = markets.market_features(logs)
    holds = adaptive._holds([(12, 0, 1), (6, 0, 0)], s, vr, bits)
    settings = dict(hedge_return=0.03, transaction_fee_rate=fee, capital_gains_tax_rate=0)
    returns = logs[:, markets.WARMUP :]
    reference = adaptive._batched_paths(returns, holds, settings, full=True)
    cagr, drawdown = adaptive._untaxed_objectives(
        returns, holds, adaptive._hedge_log(settings), fee
    )
    np.testing.assert_allclose(cagr, reference["net_cagr"], atol=2e-13)
    np.testing.assert_allclose(drawdown, reference["net_drawdown"], atol=2e-13)


def test_cached_analysis_never_uses_test_for_selection(tmp_path, monkeypatch):
    config = SyntheticMarketsRequest(paths=30, months=24).model_dump(mode="json")
    first = markets.create_markets(None, directory=tmp_path, config=config)["data"]
    last = markets.create_markets(None, directory=tmp_path, config=config)["data"]
    assert not first["reused"] and last["reused"] and first["market_id"] == last["market_id"]
    settings = AdaptiveAnalysisRequest(
        market_id=first["market_id"],
        a_min=4,
        a_max=6,
        b_values=[0],
        c_values=[0, 1],
        cagr_tolerance=0.005,
    ).model_dump(mode="json")
    data = markets.load_markets(tmp_path, first["market_id"])
    original = adaptive.analyze_adaptive(None, directory=tmp_path, settings=settings)["data"]
    test = data["split"] == 2
    data["logs"][test] = 0.2
    data["s"][test], data["vr"][test], data["bits"][test] = markets.market_features(
        data["logs"][test]
    )
    monkeypatch.setattr(adaptive, "load_markets", lambda *args: data)
    counterfactual = adaptive.analyze_adaptive(None, directory=tmp_path, settings=settings)["data"]
    assert original["optimized_static"]["risk_exposure"] > 0
    for key in ("formula", "best_fixed", "static_exposure", "optimized_static", "sensitivity"):
        assert original[key] == counterfactual[key]
    assert (
        original["test"]["all"]["strategies"]["optimized_static"]
        != (counterfactual["test"]["all"]["strategies"]["optimized_static"])
    )
    assert original["test"] != counterfactual["test"]


def test_optimized_static_requires_both_cagr_floors_and_minimizes_average_drawdown():
    train = np.zeros((101, 2))
    validation = np.zeros_like(train)
    train[21:25] = [[0.11, 0.10], [0.07, 0.10], [0.10, 0.23], [0.12, 0.18]]
    validation[21:25] = [[0.08, 0.10], [0.11, 0.10], [0.10, 0.19], [0.10, 0.20]]
    assert adaptive._select_static(train, validation, [0.10, 0.10]) == {
        "risk_exposure": 0.24,
        "train": {"cagr": 0.12, "drawdown": 0.18},
        "validation": {"cagr": 0.10, "drawdown": 0.20},
    }
    assert adaptive._select_static(train, validation, [0.13, 0.10]) is None


def test_batched_static_allocations_match_scalar_monthly_rebalancing():
    logs = np.random.default_rng(51).normal(0.005, 0.04, (3, 36))
    weights = np.asarray([0, 0.26, 0.57, 1])
    settings = {"hedge_return": 0.04, "transaction_fee_rate": 0.002, "capital_gains_tax_rate": 0.1}
    hedge = np.expm1(adaptive._hedge_log(settings))
    result = adaptive._static_paths(logs, weights, settings, full=True)
    for i, path in enumerate(logs):
        returns = np.column_stack((np.expm1(path), np.full(len(path), hedge)))
        for j, weight in enumerate(weights):
            reference = adaptive.simulate_portfolio(
                returns,
                [weight, 1 - weight],
                np.full(len(path), hedge),
                rebalancing_interval_months=1,
                **adaptive._execution_settings(settings, len(path)),
            )
            assert result["net_cagr"][i, j] == pytest.approx(reference["net"]["annualized_cagr"])
            assert result["net_drawdown"][i, j] == pytest.approx(
                reference["net"]["maximum_drawdown"]
            )
            assert result["annualized_capital_gains_tax"][i, j] == pytest.approx(
                reference["annualized_capital_gains_tax"]
            )


def test_validation_prefers_a_supported_neighborhood_and_reports_empty_feasible_set():
    grid = [(1, 0, 0), (2, 0, 0), (3, 0, 0), (4, 0, 0), (5, 0, 0)]
    scores = np.array([[0.1, 0.01], [0.02, 0.2], [0.02, 0.2], [0.1, 0.07], [0.1, 0.08]])
    winner, _, details = adaptive._choose(grid, scores, scores, [0.05, 0.05])
    assert winner in (3, 4) and details[winner]["feasible_neighbors"] == 1
    assert adaptive._choose(grid, scores, scores, [0.5, 0.5])[0] is None


def test_live_job_pipeline_with_fees_and_tax_freezes_formula_before_historical_check(
    panel, settings, session_factory, tmp_path
):
    seed_database(session_factory, panel)
    app = create_app(settings.model_copy(update={"adaptive_markets_dir": tmp_path}))
    with TestClient(app) as client:

        def run(route, body):
            response = client.post(f"/api/v1/analytics/{route}", json=body)
            assert response.status_code == 202, response.text
            job = wait_result(client, response.json())
            assert job["status"] == "completed", job
            return job["job_id"], job["result"]["data"]

        _, market = run("adaptive-markets", {"paths": 20, "months": 24})
        first_settings = {
            "market_id": market["market_id"],
            "a_min": 8,
            "a_max": 8,
            "b_values": [0],
            "c_values": [0],
            "cagr_tolerance": 0.9,
            "transaction_fee_rate": 0.002,
            "capital_gains_tax_rate": 0.1,
            "hedge_return": 0.03,
        }
        job, result = run("adaptive-momentum", first_settings)
        assert result["formula"] == [8, 0, 0]
        stats = result["test"]["all"]["strategies"]
        assert stats["mom_8"] == stats["adaptive"]
        assert set(result["test"]) == {
            "all",
            "iid",
            "clustered",
            "trending",
            "crash_recovery",
            "held_out",
        }
        _, sample = run("adaptive-momentum-path", {"analysis_job_id": job, "index": 0})
        assert sample["lengths"] == [8] * 24
        weight = result["optimized_static"]["risk_exposure"]
        for cohort in result["test"].values():
            assert cohort["strategies"]["optimized_static"]["risk_exposure"][
                "mean"
            ] == pytest.approx(weight)
        assert sample["paths"]["optimized_static"]["risk_exposure"] == pytest.approx(weight)

        second_job, second = run(
            "adaptive-momentum",
            {
                **first_settings,
                "a_min": 9,
                "a_max": 9,
                "hedge_return": -0.1,
                "cagr_tolerance": 0.3,
            },
        )
        assert job != second_job
        assert second["formula"] == [9, 0, 0]
        assert second["optimized_static"]["risk_exposure"] != weight
        for analysis_id, selected in ((job, result), (second_job, second)):
            _, history = run(
                "adaptive-momentum-real", {"analysis_job_id": analysis_id, "instrument_id": 1}
            )
            weight = selected["optimized_static"]["risk_exposure"]
            assert history["analysis_job_id"] == analysis_id
            assert history["parameters"] == {
                "formula": selected["formula"],
                "best_fixed": selected["best_fixed"],
                "static_exposure": selected["static_exposure"],
                "optimized_static_exposure": weight,
                "settings": selected["settings"],
            }
            assert history["paths"]["optimized_static"]["risk_exposure"] == pytest.approx(weight)
            assert history["paths"]["static"]["risk_exposure"] == pytest.approx(
                selected["static_exposure"]
            )
            assert history["lengths"] == [selected["formula"][0]] * (len(panel.returns) - 36)
            decade = history["temporal"]["10"]
            assert decade["summaries"]["rolling"]["optimized_static"]
            assert len(decade["windows"]) == 8
            assert history["temporal"]["20"]["windows"] == []
            for window in decade["windows"]:
                assert window["strategies"]["optimized_static"]["risk_exposure"] == pytest.approx(
                    weight
                )
                assert window["strategies"]["static"]["risk_exposure"] == pytest.approx(
                    selected["static_exposure"]
                )


def test_real_intervals_reuse_five_continuous_net_paths(panel, monkeypatch):
    months = panel.returns.index[36:]
    sample = (panel.values[:, 0], months.astype(str).tolist(), months.month.to_numpy(), "AAA")
    analysis = {
        "settings": {
            "hedge_return": 0.04,
            "transaction_fee_rate": 0.002,
            "capital_gains_tax_rate": 0.1,
        },
        "best_fixed": 6,
        "formula": [10, 0.5, 1],
        "static_exposure": 0.45,
        "optimized_static": {"risk_exposure": 0.62},
    }
    executed = []
    simulator = adaptive.simulate_portfolio

    def record(*args, **kwargs):
        assert kwargs["transaction_fee_rate"] == 0.002
        assert kwargs["capital_gains_tax_rate"] == 0.1
        assert args[0][:, 1] == pytest.approx(np.full(len(months), 1.04 ** (1 / 12) - 1))
        result = simulator(*args, **kwargs)
        executed.append((args, result))
        return result

    monkeypatch.setattr(adaptive, "simulate_portfolio", record)
    result = adaptive.adaptive_real(sample, analysis=analysis, analysis_job_id="analysis-1")["data"]
    assert len(executed) == 5
    assert all(len(path["net_returns"]) == len(months) for _, path in executed)
    assert any(path["total_capital_gains_tax"] > 0 for _, path in executed)
    decade = result["temporal"]["10"]
    assert len(decade["windows"]) == 8
    assert decade["summaries"]["disjoint"]["buy_hold"]["cagr_delta"]["count"] == 1
    row = decade["windows"][1]
    assert (row["start"], row["end"]) == (str(months[12]), str(months[131]))
    for (key, display), ((_, _, risk_free), path) in zip(
        result["paths"].items(), executed, strict=True
    ):
        wealth = np.array(display["wealth"][12:133])
        returns = np.asarray(path["net_returns"][12:132])
        excess = returns - risk_free[12:132]
        assert row["strategies"][key] == pytest.approx(
            {
                "cagr": (wealth[-1] / wealth[0]) ** 0.1 - 1,
                "volatility": np.sqrt(12) * returns.std(ddof=1),
                "drawdown": np.max(1 - wealth / np.maximum.accumulate(wealth)),
                "sharpe": np.sqrt(12) * excess.mean() / excess.std(ddof=1),
                "risk_exposure": row["strategies"][key]["risk_exposure"],
            }
        )
    assert row["strategies"]["static"]["risk_exposure"] == pytest.approx(0.45)
    assert row["strategies"]["optimized_static"]["risk_exposure"] == pytest.approx(0.62)
    assert row["strategies"]["buy_hold"]["risk_exposure"] == 1
    assert 0 <= row["strategies"]["adaptive"]["risk_exposure"] <= 1
    adaptive_row, static_row = row["strategies"]["adaptive"], row["strategies"]["static"]
    assert row["advantages"]["static"]["cagr_delta"] == pytest.approx(
        100 * (adaptive_row["cagr"] - static_row["cagr"])
    )
    assert row["advantages"]["static"]["volatility_reduction"] == pytest.approx(
        100 * (1 - adaptive_row["volatility"] / static_row["volatility"])
    )
    for key in ("cagr_delta", "sharpe_delta", "volatility_reduction", "drawdown_reduction"):
        values = np.array([window["advantages"]["static"][key] for window in decade["windows"]])
        stats = decade["summaries"]["rolling"]["static"][key]
        assert stats["mean"] == pytest.approx(np.mean(values))
        assert stats["win_share"] == pytest.approx(np.mean(values > 0))


def test_temporal_drawdown_uses_opening_capital_and_handles_zero_reference_risk():
    baseline = adaptive._window_metrics(
        np.zeros(4), np.array([2, 1, 1, 1, 1]), np.ones(4), np.zeros(4), slice(1, 4)
    )
    managed = adaptive._window_metrics(
        np.array([0.0, -0.2, 0.0, 0.1]),
        np.array([2.0, 1.0, 0.8, 0.8, 0.88]),
        np.ones(4),
        np.zeros(4),
        slice(1, 4),
    )
    assert managed["drawdown"] == pytest.approx(0.2)
    assert baseline["drawdown"] == 0
    advantage = adaptive._window_advantages(managed, baseline)
    assert advantage["volatility_reduction"] is None
    assert advantage["drawdown_reduction"] is None
    assert advantage["sharpe_delta"] is None

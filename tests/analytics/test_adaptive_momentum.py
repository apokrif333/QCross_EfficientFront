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
        cagr_tolerance=0.9,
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
    for key in ("formula", "best_fixed", "static_exposure", "sensitivity"):
        assert original[key] == counterfactual[key]
    assert original["test"] != counterfactual["test"]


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
        job, result = run(
            "adaptive-momentum",
            {
                "market_id": market["market_id"],
                "a_min": 8,
                "a_max": 8,
                "b_values": [0],
                "c_values": [0],
                "cagr_tolerance": 0.9,
                "transaction_fee_rate": 0.002,
                "capital_gains_tax_rate": 0.1,
            },
        )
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
        _, history = run("adaptive-momentum-real", {"analysis_job_id": job, "instrument_id": 1})
        assert history["lengths"] == [8] * (len(panel.returns) - 36)
        again = client.get(f"/api/v1/analytics/jobs/{job}/result").json()["result"]["data"]
        assert again["formula"] == result["formula"]

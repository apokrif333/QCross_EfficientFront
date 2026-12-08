import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.analytics import rebalancing_stability as stability
from app.analytics.bootstrap import stationary_indices
from app.analytics.models import AnalyticsError
from app.analytics.portfolio_simulator import CalendarPolicy, ThresholdPolicy, simulate_portfolio
from app.main import create_app
from tests.analytics.test_api import wait_result
from tests.analytics.test_deterministic import seed_database


def test_substitution_checks_class_and_overlap_and_deduplicates_equal_weights():
    cycle = np.tile([-0.05, 0.08], 15)
    values = np.column_stack((cycle, cycle, cycle, 2 * cycle, cycle))
    values[:4, 2] = np.nan
    source = {
        "values": values,
        "assets": [{"class": x} for x in ("Equity", "Equity", "Equity", "Equity", "Bonds")],
        "originals": [0, 1],
    }
    selected = stability.candidate_sets(source, 0.2, 20)
    assert selected == [[0, 1, 2], [0, 1, 2]]
    rows, complete = stability.historical_combinations(
        values, selected, [0.5, 0.5], 20, None, np.random.default_rng(42)
    )
    assert complete
    assert {frozenset(ids): (start, stop) for ids, start, stop in rows} == {
        frozenset((0, 1)): (0, 30),
        frozenset((0, 2)): (4, 30),
        frozenset((1, 2)): (4, 30),
    }
    distinct_weights, _ = stability.historical_combinations(
        values, selected, [0.7, 0.3], 20, None, np.random.default_rng(42)
    )
    assert len(distinct_weights) == 6
    values[:4, 0] *= 20
    assert 2 in stability.candidate_sets(source, 0.02, 20)[0]


def test_substitution_ignores_volatility_outside_longest_common_window():
    original = np.tile([-0.03, 0.04], 10)
    matching = original.copy()
    matching[12:16] = np.nan
    matching[16:] *= 20
    different = 2 * original
    different[12:16] = np.nan
    source = {
        "values": np.column_stack((original, matching, different)),
        "assets": [{"class": "Equity"}] * 3,
        "originals": [0],
    }
    assert stability.candidate_sets(source, 0.02, 12) == [[0, 1]]
    assert stability.candidate_sets(source, 0.02, 13) == [[0]]


def test_joint_bootstrap_and_matched_moments(panel):
    values = panel.values
    indices = np.array(
        [
            stationary_indices(len(values), 7, np.random.default_rng(seed), length=180)
            for seed in range(5)
        ]
    )
    sample = stability.bootstrap_paths(values, indices, "standard")
    np.testing.assert_array_equal(sample, values[indices])
    matched = stability.bootstrap_paths(values, indices, "matched")

    def transform_cagr(data):
        return np.expm1(np.log1p(data).mean(axis=-2) * 12)

    for path in matched:
        np.testing.assert_allclose(transform_cagr(path), transform_cagr(values), atol=1e-10)
        np.testing.assert_allclose(path.std(0, ddof=1), values.std(0, ddof=1), atol=1e-10)
    # Positive affine scales in log space preserve log-return correlations per draw.
    for a, b in zip(sample, matched, strict=True):
        np.testing.assert_allclose(
            np.corrcoef(np.log1p(a).T), np.corrcoef(np.log1p(b).T), atol=1e-10
        )


def test_every_rule_receives_identical_prepared_months(panel, tmp_path, monkeypatch, settings):
    weights = [0.35, 0.35, 0.30]
    source = {
        "values": panel.values,
        "weights": weights,
        "months": panel.returns.index.astype(str).tolist(),
        "return_basis": "nominal",
        "assets": [{"id": i, "ticker": a} for i, a in enumerate(panel.assets)],
        "risk_free": np.full(len(panel.values), 0.002),
        "inflation": np.empty(0),
    }
    pack = stability.generate_stability(
        source,
        _directory=tmp_path,
        _history_revision="old-history",
        settings={
            "experiment": "bootstrap",
            "months": 24,
            "generations": 3,
            "block_length": 7,
            "random_seed": 42,
            "method": "standard",
        },
    )
    assert pack["history_revision"] == "old-history"
    with pytest.raises(AnalyticsError, match="История доходностей обновилась"):
        stability.analyze_stability(
            None,
            _directory=tmp_path,
            sample_id=pack["sample_id"],
            settings={},
            _history_revision="updated-history",
        )
    with np.load(tmp_path / f"{pack['sample_id']}.npz") as saved:
        expected = panel.values[saved["indices"]]
    calls = []
    evaluate = stability.evaluate_rule
    batch_size = 2
    monkeypatch.setattr(stability, "BATCH", batch_size)

    def checked(values, allocated, rf, inflation, calendar, rule, settings):
        offset = len(calls) // len(stability.RULES) * batch_size
        np.testing.assert_array_equal(values, expected[offset : offset + batch_size])
        np.testing.assert_array_equal(allocated, weights)
        calls.append(rule)
        return evaluate(values, allocated, rf, inflation, calendar, rule, settings)

    monkeypatch.setattr(stability, "evaluate_rule", checked)
    app = create_app(settings)
    url = "/api/v1/analytics/jobs/stability-test"
    job = {
        "job_id": "stability-test",
        "kind": "stability-analysis",
        "status": "running",
        "submitted_at": "2026-12-03T00:00:00Z",
        "elapsed_seconds": 1,
        "timeout_seconds": 300,
        "status_url": url,
        "result_url": f"{url}/result",
    }
    monkeypatch.setattr(app.state.analytics_jobs, "get", lambda _job_id: job)
    updates = []
    with TestClient(app) as client:

        def poll_while_running(progress):
            job["progress"] = progress
            response = client.get(url)
            assert response.status_code == 200, response.text
            status = response.json()
            assert status["status"] == "running"
            updates.append(status["progress"])

        stability.analyze_stability(
            None,
            _directory=tmp_path,
            sample_id=pack["sample_id"],
            settings={
                "rules": None,
                "transaction_fee_rate": 0,
                "capital_gains_tax_rate": 0,
                "liquidate": False,
            },
            _report_progress=poll_while_running,
            _history_revision="old-history",
        )
    assert calls == list(stability.RULES) * 2
    assert [update["phase"] for update in updates] == ["scoring", "scoring"]
    assert [update["completed_steps"] for update in updates] == [2, 3]
    assert [update["total_steps"] for update in updates] == [3, 3]


@pytest.mark.parametrize(
    "rule,policy",
    [
        ("calendar_None", CalendarPolicy(None)),
        ("calendar_12", CalendarPolicy(12)),
        ("threshold_10", ThresholdPolicy(0.1)),
    ],
)
@pytest.mark.parametrize("real", [False, True])
def test_rule_matches_existing_scalar_simulator(panel, rule, policy, real):
    values = panel.values[:110]
    weights = np.array([0.6, 0.25, 0.15])
    risk_free = np.full(len(values), 0.002)
    months = (np.arange(len(values)) + 7) % 12 + 1
    factors = np.linspace(0.997, 1.004, len(values)) if real else None
    if factors is not None:
        values = (1 + values) / factors[:, None] - 1
        risk_free = (1 + risk_free) / factors - 1
    settings = {"transaction_fee_rate": 0.002, "capital_gains_tax_rate": 0.1, "liquidate": False}
    metrics, details = stability.evaluate_rule(
        values[None],
        weights,
        risk_free[None],
        None if factors is None else factors[:, None, None],
        months,
        rule,
        settings,
    )
    scalar = simulate_portfolio(
        values,
        weights,
        risk_free,
        policy=policy,
        tax_months=months,
        transaction_fee_rate=0.002,
        capital_gains_tax_rate=0.1,
        inflation_factors=factors,
    )
    expected = [
        scalar["net"][key]
        for key in (
            "annualized_cagr",
            "historical_sharpe_ratio",
            "sortino_ratio",
            "calmar_ratio",
            "annualized_volatility",
            "maximum_drawdown",
        )
    ] + [scalar[key] for key in stability.METRICS[-3:]]
    np.testing.assert_allclose(metrics[0], expected, atol=1e-12)
    assert details["counts"][0] == scalar["rebalancing_events"]
    np.testing.assert_allclose(
        details["average_weights"][0],
        np.vstack((weights, scalar["weight_history"][:-1])).mean(0),
    )


def test_terminal_liquidation_realizes_net_gain_and_charges_sale_commission():
    values = np.array([[[0.10, 0.0], [0.10, 0.0]]])
    fees = 0.002
    metrics, details = stability.evaluate_rule(
        values,
        [0.5, 0.5],
        np.zeros((1, 2)),
        None,
        [11, 12],
        "calendar_None",
        {"transaction_fee_rate": fees, "capital_gains_tax_rate": 0.1, "liquidate": True},
    )
    gross_nav = (0.5 * 1.1**2 + 0.5) / (1 + fees)
    proceeds = gross_nav * (1 - fees)
    tax = (proceeds - 1) * 0.1
    assert metrics[0, 0] == pytest.approx((proceeds - tax) ** 6 - 1)
    assert metrics[0, 6] == pytest.approx(tax / gross_nav * 6)
    assert metrics[0, 7] == pytest.approx((fees / (1 + fees) + fees) * 6)
    assert details["counts"][0] == 0


def test_api_reuses_identical_packs_under_changed_costs(panel, settings, session_factory, tmp_path):
    seed_database(session_factory, panel)
    app = create_app(settings.model_copy(update={"bootstrap_samples_dir": tmp_path}))
    with TestClient(app) as client:

        def run(kind, body):
            response = client.post(f"/api/v1/analytics/stability-{kind}", json=body)
            assert response.status_code == 202, response.text
            job = wait_result(client, response.json())
            assert job["status"] == "completed", job
            result = job["result"]
            versions = result["reproducibility"]["data_versions"]
            assert versions
            if kind == "samples":
                assert result["data"]["data_versions"] == versions
            return result["data"]

        request = {
            "weights": {"1": 0.6, "2": 0.4},
            "volatility_tolerance": 0.4,
            "minimum_months": 180,
        }
        preview = client.post("/api/v1/analytics/stability-preview", json=request)
        assert preview.status_code == 200, preview.text
        assert len(preview.json()["slots"]) == 2
        historical = run("samples", {**request, "experiment": "historical", "selection": "full"})
        history = run(
            "analysis", {"sample_id": historical["sample_id"], "rules": ["calendar_None"]}
        )
        assert history["weights"] == [0.6, 0.4]
        assert history["rows"][0]["months"] == len(panel.values)

        spec = {**request, "experiment": "bootstrap", "months": 24, "generations": 3}
        first = run("samples", spec)
        second = run("samples", spec)
        assert first["fingerprint"] == second["fingerprint"]
        assert first["diagnostics"]["assets"][0]["cagr"]["mae"] < 1e-9
        query = {"sample_id": first["sample_id"]}
        before = run("analysis", query)
        after = run(
            "analysis", {**query, "transaction_fee_rate": 0.002, "capital_gains_tax_rate": 0.1}
        )
        assert len(before["rules"]) == len(stability.RULES)
        assert before["weights"] == after["weights"] == [0.6, 0.4]
        for one, two in zip(before["rows"], after["rows"], strict=True):
            assert one["history"] == two["history"]
            assert one["counts"] == two["counts"]
            assert one["values"] != two["values"]

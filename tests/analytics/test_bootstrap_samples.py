from decimal import Decimal

import numpy as np
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.analytics import bootstrap
from app.analytics.bootstrap_metrics import fixed_portfolio_metrics
from app.analytics.bootstrap_samples import generate_bootstrap_samples, history_sha256, sample_spec
from app.analytics.splitting import bootstrap_folds
from app.db.models import MonthlyReturn, ReturnSeries
from app.main import create_app
from tests.analytics.test_api import wait_result
from tests.analytics.test_deterministic import seed_database


def test_saved_indices_match_existing_draws_and_analysis_does_not_redraw(
    panel, tmp_path, monkeypatch
):
    spec = sample_spec(
        panel,
        history_sha256(panel),
        bootstrap_iterations=2,
        cv_folds=4,
        expected_block_length=7.5,
        seed=17,
    )
    generated = generate_bootstrap_samples(None, directory=tmp_path, spec=spec)
    assert not generated["reused"]
    path = tmp_path / spec["sample_id"] / "indices.npy"
    indices = np.load(path, mmap_mode="r", allow_pickle=False)
    assert indices.dtype == np.uint16
    splits = bootstrap_folds(len(panel.values), 4, "sample")
    for iteration, row in enumerate(indices):
        trains, validations = zip(
            *bootstrap.bootstrap_generation(splits, 7.5, 17, iteration), strict=True
        )
        np.testing.assert_array_equal(row, np.concatenate([*trains, *validations]))
    train = indices[0, : len(splits[0][0])]
    weights = np.array([0.7, 0.2, 0.1])
    rf = 1.03 ** (1 / 12) - 1
    expected = fixed_portfolio_metrics(panel.values[train], weights, np.full(len(train), rf))

    def no_draws(*args, **kwargs):
        pytest.fail("An existing index pack must not draw any new indices")

    monkeypatch.setattr(bootstrap, "bootstrap_generation", no_draws)
    assert generate_bootstrap_samples(None, directory=tmp_path, spec=spec)["reused"]
    result = bootstrap.analyze_bootstrap(
        panel,
        cv_folds=4,
        bootstrap_iterations=2,
        expected_block_length=7.5,
        random_seed=17,
        objectives=["max_return_at_user_risk"],
        user_weights=dict(zip(panel.assets, weights, strict=True)),
        _bootstrap_indices_file=path,
        _bootstrap_sample_id=spec["sample_id"],
    )
    fold = result["objectives"]["max_return_at_user_risk"]["iterations"][0]["folds"][0]
    assert fold["diagnostics"]["risk_budget_source"] == "passive_training_path"
    assert fold["diagnostics"]["training_user_volatility"] == pytest.approx(
        expected["annualized_volatility"]
    )


def test_split_bootstrap_uses_same_samples_after_settings_change(
    panel, settings, session_factory, tmp_path
):
    seed_database(session_factory, panel)
    settings = settings.model_copy(update={"bootstrap_samples_dir": tmp_path})
    request = dict(instrument_ids=[1, 2], cv_folds=4, bootstrap_iterations=2, random_seed=77)
    with TestClient(create_app(settings)) as client:

        def run(kind, body):
            submitted = client.post(f"/api/v1/analytics/{kind}", json=body)
            assert submitted.status_code == 202, submitted.text
            finished = wait_result(client, submitted.json())
            assert finished["status"] == "completed", finished
            return finished

        sample = run("bootstrap-samples", {**request, "hedge_ids": ["3"]})["result"]["sample"]
        body = dict(
            **request,
            sample_id=sample["sample_id"],
            risk_free_source="fixed_annual",
            user_weights={"1": 0.7, "2": 0.3},
            objective="max_return_at_user_risk",
            include_paired_comparison=False,
            portfolio_controls={"mode": "trend_tv", "hedge_weights": {"3": 1}},
        )
        first = run("bootstrap-analysis", body)
        changed = {
            **body,
            "user_weights": {"1": 0.2, "2": 0.8},
            "transaction_fee_rate": 0.002,
            "capital_gains_tax_rate": 0.1,
            "covariance_method": "ledoit_wolf",
            "rebalancing_interval_months": 6,
            "portfolio_controls": {
                "mode": "trend_tv",
                "hedge_weights": {"1": 0.25, "3": 0.75},
                "trend": {"asset_rules": {"1": {"indicator": "sma", "lookback_months": 5}}},
            },
        }
        second = run("bootstrap-analysis", changed)
        a, b = first["result"], second["result"]
        for field in ("sample_fingerprint", "validation_sample_fingerprint", "bootstrap_sample_id"):
            assert a[field] == b[field]
        assert a["bootstrap_sample_id"] == sample["sample_id"]
        for result in (a, b):
            assert result["paired_comparison"]["generated_datasets"] == 2
            assert "combined_comparison" not in result
            assert len(result["portfolio_control_samples"]) == 2

        def train_risk(result):
            return result["objectives"]["max_return_at_user_risk"]["iterations"][0]["folds"][0][
                "diagnostics"
            ]["training_user_volatility"]

        assert train_risk(a) != pytest.approx(train_risk(b))
        resized = run(
            "bootstrap-analysis",
            {
                **changed,
                "portfolio_controls": {**changed["portfolio_controls"], "satellite_share": 0.5},
            },
        )
        c = resized["result"]
        for field in ("sample_fingerprint", "validation_sample_fingerprint", "bootstrap_sample_id"):
            assert c[field] == b[field]
        assert train_risk(c) != pytest.approx(train_risk(b))
        assert (
            c["portfolio_control_samples"][0]["baseline"]
            == b["portfolio_control_samples"][0]["baseline"]
        )
        sensitivity = run("bootstrap-combined-sensitivity", {"bootstrap_job_id": resized["job_id"]})
        assert (
            sensitivity["result"]["combined_sensitivity"]["validation_sample_fingerprint"]
            == b["validation_sample_fingerprint"]
        )
        for invalid in (
            dict(random_seed=78),
            dict(start_date="2000-02-01"),
            dict(sample_id="f" * 64),
        ):
            response = client.post("/api/v1/analytics/bootstrap-analysis", json={**body, **invalid})
            assert response.status_code == 409, response.text

    with TestClient(create_app(settings)) as client:
        rerun = client.post(
            "/api/v1/analytics/bootstrap-samples", json={**request, "instrument_ids": [2, 1]}
        )
        assert rerun.status_code == 202, rerun.text
        assert wait_result(client, rerun.json())["result"] == {"sample": sample, "reused": True}
        with session_factory() as session:
            revised = session.scalar(
                select(MonthlyReturn).join(ReturnSeries).where(ReturnSeries.instrument_id == 1)
            )
            revised.return_value += Decimal("0.001")
            session.commit()
        stale = client.post("/api/v1/analytics/bootstrap-analysis", json=body)
        assert stale.status_code == 409, stale.text

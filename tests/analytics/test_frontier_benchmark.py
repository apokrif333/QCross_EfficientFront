from datetime import date

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import delete

from app.analytics.data_loader import load_inflation
from app.db.models import MonthlyReturn, ReturnSeries
from app.ingestion.lazyportfolio.macro_service import refresh
from app.main import create_app
from tests.analytics.test_api import wait_result
from tests.analytics.test_deterministic import seed_database
from tests.analytics.test_macro_storage import seed_macro

URL = "/api/v1/analytics/frontier-benchmark"


def test_benchmark_uses_buy_and_hold_and_keeps_portfolio_history(panel, settings, session_factory):
    seed_database(session_factory, panel)
    with session_factory.begin() as session:
        session.execute(
            delete(MonthlyReturn).where(
                MonthlyReturn.series_id == 3,
                MonthlyReturn.date.in_([date(2000, 1, 31), date(2000, 3, 31)]),
            )
        )
        series = session.get(ReturnSeries, 3)
        series.observation_count -= 2
        series.start_date = date(2000, 2, 29)
    app = create_app(settings)
    with TestClient(app) as client:
        response = client.post(
            URL,
            json=dict(
                instrument_id=3,
                start_month="2000-01",
                end_month="2000-04",
                transaction_fee_rate=0.002,
                capital_gains_tax_rate=0.25,
            ),
        )
        assert response.status_code == 200, response.text
        path = response.json()
        assert path["months"] == ["2000-02", "2000-03", "2000-04"]
        feb, apr = panel.returns["3"].iloc[[1, 3]]
        assert path["gross"] == [pytest.approx(feb), None, pytest.approx(apr)]
        assert path["net"] == [pytest.approx((1 + feb) / 1.002 - 1), None, pytest.approx(apr)]
        assert not app.state.analytics_jobs.jobs
        empty = client.post(
            URL, json=dict(instrument_id=3, start_month="1990-01", end_month="1999-12")
        )
        assert empty.json()["months"] == []
        frontier = client.post(
            "/api/v1/analytics/frontier",
            json=dict(
                instrument_ids=[1, 2],
                frontier_points=3,
                risk_free_source="fixed_annual",
            ),
        )
        result = wait_result(client, frontier.json())["result"]
        assert result["period"]["start"] == "2000-01"
        assert result["period"]["observations"] == 240
        assert result["assets"] == ["1", "2"]


def test_real_benchmark_uses_the_same_inflation_reference(panel, settings, session_factory):
    rows, nominal, snapshot = seed_macro(session_factory, panel)
    with session_factory.begin() as session:
        refresh(session, rows, nominal, snapshot)
        rates, _, version = load_inflation(session, panel.returns.index[:2])
    payload = dict(
        instrument_id=3,
        start_month="2000-01",
        end_month="2000-02",
        return_basis="real",
        inflation_version=version,
        transaction_fee_rate=0.001,
    )
    with TestClient(create_app(settings)) as client:
        response = client.post(URL, json=payload)
        assert response.status_code == 200, response.text
        gross = (1 + panel.returns["3"].iloc[:2].to_numpy()) / (1 + rates) - 1
        assert response.json()["gross"] == pytest.approx(gross)
        assert response.json()["net"][0] == pytest.approx((1 + gross[0]) / 1.001 - 1)
        assert (
            client.post(URL, json={**payload, "inflation_version": "outdated"}).status_code == 409
        )

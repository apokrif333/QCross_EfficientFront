import asyncio
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from threading import Event
from time import monotonic, sleep

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.analytics import data_loader
from app.analytics.bootstrap_samples import history_sha256
from app.analytics.data_loader import load_returns
from app.db.models import MonthlyReturn
from app.db.session import make_engine, make_session_factory
from app.ingestion.lazyportfolio.client import FetchError
from app.ingestion.lazyportfolio.monthly_refresh import MonthlyRefresh, RefreshSnapshot
from app.ingestion.lazyportfolio.return_pairs import ReturnPairService
from app.ingestion.lazyportfolio.returns_parser import shift_month
from app.main import create_app
from app.schemas.monthly_refresh import RefreshPriority
from tests.ingestion.lazyportfolio.test_returns import instrument, synthetic

VALUE = Decimal("0.01")
HISTORY_MONTHS = 120


def history(symbol, currency, months, *, first=VALUE, last=VALUE, earlier=0):
    values = [VALUE] * (HISTORY_MONTHS + months + earlier)
    values[0] = first
    values[-1] = last
    data = synthetic(values, symbol=symbol, start=shift_month(date(2013, 1, 31), -earlier))
    data.currency = currency
    return data


@pytest.fixture
def refresh(settings, session_factory, monkeypatch):
    enabled = settings.model_copy(update={"returns_refresh_enabled": True})
    engine = session_factory.kw["bind"]
    service = MonthlyRefresh(
        enabled, engine, session_factory, now=lambda: datetime(2024, 1, 5, 12, tzinfo=UTC)
    )

    def unexpected_download(*args, **kwargs):
        pytest.fail("No provider request was expected")

    monkeypatch.setattr(ReturnPairService, "extract_existing", unexpected_download)
    return service


def seed(refresh, ticker, months, *, currency="USD", asset=None):
    asset = asset or instrument(refresh.factory, ticker)
    identifier = refresh.repository.synchronize(asset.id, history(ticker, currency, months))
    return asset, identifier["series_id"]


def stored(refresh, series_id):
    with refresh.factory() as session:
        return dict(
            session.execute(
                select(MonthlyReturn.date, MonthlyReturn.return_value)
                .where(MonthlyReturn.series_id == series_id)
                .order_by(MonthlyReturn.date)
            ).all()
        )


def test_before_fifth_updates_earlier_history_only_and_handles_december_rollover(
    refresh, monkeypatch
):
    _, series_id = seed(refresh, "ABC", 11)
    # January 5 UTC is still January 4 in the market calendar.
    refresh.now = lambda: datetime(2024, 1, 5, 4, tzinfo=UTC)
    monkeypatch.setattr(
        ReturnPairService, "extract_existing", lambda *args: history("ABC", "USD", 12, earlier=3)
    )
    result = refresh._run()
    assert result.state == "skipped"
    assert result.target_month == "2023-12"
    assert result.latest_month == "2023-11"
    assert result.missing_instruments == 1
    assert not result.last_successful_check
    assert result.last_successful_extension_check == refresh.now()
    assert result.extended_instruments == 1
    assert result.historical_observations_added == 3
    assert result.extensions[0].previous_start_date == date(2013, 1, 31)
    assert result.extensions[0].new_start_date == date(2012, 10, 31)
    assert len(stored(refresh, series_id)) == HISTORY_MONTHS + 11 + 3
    assert date(2023, 12, 31) not in stored(refresh, series_id)


def test_all_current_on_fifth(refresh):
    _, abc = seed(refresh, "ABC", 12)
    _, other = seed(refresh, "DEF", 12)
    refresh._save_status(
        RefreshSnapshot(left_checked_at={abc: refresh.now(), other: refresh.now()})
    )
    status = refresh._run()
    assert status.state == "current"
    assert status.latest_month == "2023-12"
    assert status.missing == []
    assert status.last_successful_check == refresh.now()


def test_priority_queue_reorders_while_running(refresh, monkeypatch):
    left, _ = seed(refresh, "CORE_LEFT", 12)
    other, _ = seed(refresh, "OTHER", 11)
    active, _ = seed(refresh, "CORE_RECENT", 11)
    shown, _ = seed(refresh, "SHOWN", 11)
    bil, _ = seed(refresh, "BIL", 12)
    seed(refresh, "UNLISTED", 11)
    refresh.set_priorities(
        RefreshPriority(portfolio_ids=[active.id, left.id], visible_ids=[shown.id])
    )
    calls = []

    def fetch(_service, asset, series, _urls):
        calls.append(asset.source_symbol)
        if asset.id == shown.id:
            refresh.set_priorities(RefreshPriority(portfolio_ids=[other.id]))
        return history(asset.source_symbol, series.currency, 12)

    def macro(service, asset, series, urls):
        return fetch(service, asset, series, urls), None

    monkeypatch.setattr(ReturnPairService, "extract_existing", fetch)
    monkeypatch.setattr(ReturnPairService, "extract_bil_with_inflation", macro)
    assert refresh._run().processed_pairs == 6
    assert calls == ["CORE_RECENT", "CORE_LEFT", "SHOWN", "OTHER", bil.ticker, "UNLISTED"]


def test_one_request_checks_both_boundaries_and_changes_history_key(refresh, monkeypatch):
    abc, usd = seed(refresh, "ABC", 9)
    _, cad = seed(refresh, "ABC", 12, currency="CAD", asset=abc)
    other, eur = seed(refresh, "DEF", 11, currency="EUR")
    _, other_usd = seed(refresh, "DEF", 11, asset=other)
    # Catalog-only denominations do not represent existing historical series.
    with refresh.factory.begin() as session:
        asset = session.get(type(abc), abc.id)
        asset.available_currencies = ["USD", "CAD", "JPY"]
    now = refresh.now()
    refresh._save_status(RefreshSnapshot(left_checked_at={cad: now, usd: now}))
    before = refresh._inventory(date(2023, 12, 31)).revision
    with refresh.factory() as session:
        old_key = history_sha256(load_returns(session, [abc.id, other.id]))
    calls = []

    def fetch(_service, asset, series, urls):
        calls.append((asset.source_symbol, series.currency))
        # The response also offers a month beyond the target and a revised existing value.
        data = history(asset.source_symbol, series.currency, 13, first=Decimal("0.02"))
        if asset.source_symbol == "ABC":
            data = history("ABC", "USD", 13, earlier=2)
        return data

    monkeypatch.setattr(ReturnPairService, "extract_existing", fetch)
    status = refresh._run()
    assert calls == [("ABC", "USD"), ("DEF", "EUR"), ("DEF", "USD")]
    assert status.total_pairs == status.processed_pairs == 3
    assert status.updated_instruments == 2
    assert status.extended_instruments == 1
    assert status.historical_observations_added == 2
    assert status.state == "current" and status.missing_instruments == 0
    assert status.history_revision != before
    assert list(stored(refresh, usd))[-3:] == [
        date(2023, 10, 31),
        date(2023, 11, 30),
        date(2023, 12, 31),
    ]
    assert len(stored(refresh, usd)) == HISTORY_MONTHS + 12 + 2
    assert stored(refresh, usd)[date(2013, 1, 31)] == VALUE
    assert stored(refresh, eur)[date(2013, 1, 31)] == VALUE
    assert (
        len(stored(refresh, cad))
        == len(stored(refresh, eur))
        == len(stored(refresh, other_usd))
        == HISTORY_MONTHS + 12
    )
    with refresh.factory() as session:
        panel = load_returns(session, [abc.id, other.id])
        assert str(panel.returns.index[-1]) == "2023-12"
        assert history_sha256(panel) != old_key
    assert refresh._run().history_revision == status.history_revision
    assert len(calls) == 3


def test_left_only_invalidation_and_no_duplicates_after_daily_recheck(refresh, monkeypatch):
    a, usd = seed(refresh, "ABC", 12)
    _, cad = seed(refresh, "ABC", 12, currency="CAD", asset=a)
    b, _ = seed(refresh, "DEF", 12)
    before = refresh._inventory(date(2023, 12, 31)).revision
    with refresh.factory() as session:
        old_panel = load_returns(session, [a.id, b.id])
    published = {usd: 2, cad: 3}
    calls = []
    start = refresh.now()

    def fetch(_service, asset, series, _urls):
        calls.append(series.id)
        # Extend both USD histories to change their common starting month.
        earlier = published.get(series.id, 2)
        return history(asset.source_symbol, series.currency, 12, earlier=earlier)

    monkeypatch.setattr(ReturnPairService, "extract_existing", fetch)
    updated = refresh._run()
    assert updated.extended_instruments == 2
    assert updated.historical_observations_added == 7
    assert len(updated.extensions) == 3
    assert updated.history_revision != before
    with refresh.factory() as session:
        panel = load_returns(session, [a.id, b.id])
        assert str(panel.returns.index[0]) == "2012-11"
        assert history_sha256(panel) != history_sha256(old_panel)
    first_calls = calls.copy()
    usd_rows = stored(refresh, usd)

    # A different service instance reads the persisted per-pair checks.
    refresh.now = lambda: start + timedelta(hours=23, minutes=59)
    same_db = MonthlyRefresh(refresh.settings, refresh.engine, refresh.factory, now=refresh.now)
    assert same_db._run().history_revision == updated.history_revision
    assert calls == first_calls

    same_db.now = lambda: start + timedelta(days=1)
    unchanged = same_db._run()
    assert unchanged.last_successful_extension_check == same_db.now()
    assert unchanged.history_revision == updated.history_revision
    assert unchanged.extensions == updated.extensions
    assert len(calls) == 2 * len(first_calls)
    assert stored(refresh, usd) == usd_rows


def test_disconnected_early_history_is_not_inserted(refresh, monkeypatch):
    _, series_id = seed(refresh, "ABC", 12)
    before = stored(refresh, series_id)
    monkeypatch.setattr(
        ReturnPairService,
        "extract_existing",
        lambda *args: synthetic([VALUE] * 2, symbol="ABC", start=date(2011, 1, 31)),
    )
    result = refresh._run()
    assert result.state == "failed" and result.next_retry_at is not None
    assert result.last_successful_extension_check is None
    assert stored(refresh, series_id) == before


def test_backfills_every_month_from_1850_to_1972(refresh, monkeypatch):
    asset = instrument(refresh.factory, "ABC")
    local_months = 51 * 12
    earlier_months = 123 * 12
    original = synthetic([VALUE] * local_months, symbol="ABC", start=date(1973, 1, 31))
    identifier = refresh.repository.synchronize(asset.id, original)["series_id"]
    published = synthetic(
        [Decimal("0.012"), Decimal("-0.01")] * (earlier_months // 2) + [VALUE] * local_months,
        symbol="ABC",
        start=date(1850, 1, 31),
    )
    monkeypatch.setattr(ReturnPairService, "extract_existing", lambda *args: published)

    status = refresh._run()
    rows = stored(refresh, identifier)
    assert status.historical_observations_added == earlier_months
    assert len(rows) == local_months + earlier_months
    assert list(rows)[:earlier_months] == [
        shift_month(date(1850, 1, 31), i) for i in range(earlier_months)
    ]
    assert rows[date(1972, 12, 31)] == Decimal("-0.01")
    assert rows[date(1973, 1, 31)] == VALUE


def test_unpublished_and_cooldown_then_retry(refresh, monkeypatch):
    _, series_id = seed(refresh, "ABC", 10)
    calls = []
    current_time = refresh.now()

    def fetch(_service, asset, series, urls):
        calls.append(asset.source_symbol)
        return history(asset.source_symbol, series.currency, 11 if len(calls) == 1 else 12)

    monkeypatch.setattr(ReturnPairService, "extract_existing", fetch)
    waiting = refresh._run()
    assert waiting.state == "waiting"
    assert waiting.missing[0].from_month == "2023-12"
    assert waiting.missing[0].reason == "unpublished"
    assert waiting.last_successful_check is not None and waiting.next_retry_at is not None
    assert len(stored(refresh, series_id)) == HISTORY_MONTHS + 11
    assert refresh._run().missing == waiting.missing
    assert calls == ["ABC"]
    refresh.now = lambda: current_time + timedelta(minutes=16)
    complete = refresh._run()
    assert complete.state == "current" and complete.missing == []
    assert len(stored(refresh, series_id)) == HISTORY_MONTHS + 12 and calls == ["ABC", "ABC"]


def test_concurrent_triggers_join_across_app_instances(refresh, monkeypatch):
    seed(refresh, "ABC", 11)
    started = Event()
    release = Event()
    calls = []
    other_engine = make_engine(refresh.settings.database_url)
    other = MonthlyRefresh(
        refresh.settings, other_engine, make_session_factory(other_engine), now=refresh.now
    )

    def fetch(_service, asset, series, urls):
        calls.append(asset.source_symbol)
        started.set()
        assert release.wait(10)
        return history(asset.source_symbol, series.currency, 12)

    monkeypatch.setattr(ReturnPairService, "extract_existing", fetch)

    async def run():
        task = refresh.trigger()
        assert task is refresh.trigger()
        assert await asyncio.to_thread(started.wait, 10)
        another_task = other.trigger()
        await asyncio.sleep(0.15)
        assert not another_task.done()
        assert (await other.status()).state == "updating"
        release.set()
        first, second = await asyncio.gather(refresh.wait(), other.wait())
        assert first.state == second.state == "current"
        assert first.history_revision == second.history_revision

    try:
        asyncio.run(run())
    finally:
        release.set()
        other_engine.dispose()
    assert calls == ["ABC"]


def test_interrupted_update_does_not_keep_clients_waiting(refresh, monkeypatch):
    seed(refresh, "ABC", 11)
    monkeypatch.setattr(
        ReturnPairService, "extract_existing", lambda *args: history("ABC", "USD", 11)
    )
    previous = refresh._run()
    previous.state = "updating"
    refresh._save_status(previous)
    assert refresh._run().state == "failed"
    assert refresh._load_status().state == "failed"


@pytest.mark.parametrize("upstream_error", [False, True])
def test_startup_download_does_not_hold_analytics(refresh, monkeypatch, upstream_error):
    asset, series_id = seed(refresh, "ABC", 11)
    started = Event()
    release = Event()

    def fetch(*args):
        started.set()
        if not release.wait(10):
            raise RuntimeError("Test did not release the provider")
        if upstream_error:
            raise FetchError("Transient HTTP 503")
        return history("ABC", "USD", 12, last=Decimal("0.07"))

    monkeypatch.setattr(ReturnPairService, "extract_existing", fetch)
    application = create_app(refresh.settings, engine=refresh.engine)
    application.state.monthly_refresh = refresh
    with TestClient(application) as client, ThreadPoolExecutor() as requests:
        body = {"instrument_id": asset.id, "start_month": "2023-01", "end_month": "2023-12"}
        route = "/api/v1/analytics/frontier-benchmark"
        try:
            assert started.wait(10)
            assert client.get("/api/v1/analytics/catalog").status_code == 200
            response = client.post("/api/v1/returns-refresh")
            assert response.status_code == 202 and response.json()["state"] == "updating"
            assert "left_checked_at" not in response.json()
            response = requests.submit(client.post, route, json=body).result(timeout=3)
            assert response.status_code == 200
            assert response.json()["months"][-1] == "2023-11"
        finally:
            release.set()
        await_refresh(client)
        response = client.post(route, json=body)
        assert response.status_code == 200
        if upstream_error:
            assert response.json()["months"][-1] == "2023-11"
            assert len(stored(refresh, series_id)) == HISTORY_MONTHS + 11
            assert client.get("/api/v1/returns-refresh").json()["state"] == "failed"
        else:
            assert response.json()["months"][-1] == "2023-12"
            assert response.json()["net"][-1] == pytest.approx(0.07)


def await_refresh(client):
    deadline = monotonic() + 5
    while monotonic() < deadline:
        status = client.get("/api/v1/returns-refresh").json()
        if status["state"] not in {"checking", "updating"}:
            return status
        sleep(0.02)
    pytest.fail("The refresh did not finish")


def test_analysis_reads_consistent_snapshot_across_refresh_commit(refresh, monkeypatch):
    a, _ = seed(refresh, "ABC", 11)
    b, _ = seed(refresh, "DEF", 11)
    with refresh.engine.connect() as connection:
        connection.exec_driver_sql("PRAGMA journal_mode=WAL")
    allow_refresh, first_asset_read, allow_second_read = Event(), Event(), Event()
    load_series = data_loader.load_validated_series

    def fetch(_service, asset, series, _urls):
        assert allow_refresh.wait(5)
        return history(asset.source_symbol, series.currency, 12)

    def delayed(session, instrument_id):
        series = load_series(session, instrument_id)
        if instrument_id == a.id:
            first_asset_read.set()
            assert allow_second_read.wait(5)
        return series

    monkeypatch.setattr(ReturnPairService, "extract_existing", fetch)
    monkeypatch.setattr(data_loader, "load_validated_series", delayed)
    application = create_app(refresh.settings, engine=refresh.engine)
    application.state.monthly_refresh = refresh
    body = {"instrument_ids": [a.id, b.id], "risk_free_source": "fixed_annual"}
    route = "/api/v1/analytics/data-preview"
    with TestClient(application) as client, ThreadPoolExecutor() as requests:
        analysis = requests.submit(client.post, route, json=body)
        try:
            assert first_asset_read.wait(5)
            allow_refresh.set()
            assert await_refresh(client)["state"] == "current"
        finally:
            allow_refresh.set()
            allow_second_read.set()
        old, new = analysis.result(timeout=5), client.post(route, json=body)
        assert old.status_code == new.status_code == 200
        assert [item["observation_count"] for item in old.json()["source_metadata"]] == [131, 131]
        assert [item["observation_count"] for item in new.json()["source_metadata"]] == [132, 132]

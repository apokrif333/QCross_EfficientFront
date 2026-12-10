from dataclasses import replace
from datetime import UTC, date, datetime
from decimal import Decimal
from io import BytesIO
from zipfile import ZipFile

import httpx
import pandas as pd
import pytest
from pydantic import SecretStr

from app.analytics.data_loader import load_returns
from app.config import MSCI_GRAPH_ENDPOINT, MSCI_LEGACY_ENDPOINT
from app.db.history import current_history
from app.db.models import Instrument, MonthlyReturn, ReturnSeries
from app.ingestion.lazyportfolio import monthly_refresh
from app.ingestion.msci.catalog import REGIONS, USER_APPROVED_ARCHIVES, aliases, name_key
from app.ingestion.msci.client import INDEX_SEARCH_URL, MsciAccessDenied, MsciClient, MsciFetchError
from app.ingestion.msci.history import Levels, compare, merge, monthly_levels
from app.ingestion.msci.parser import inventory, read_catalog, read_levels, select_approved_archive
from app.ingestion.msci.service import MsciService

LOOKUP = aliases()
END = date(2025, 3, 31)


def xlsx(columns):
    rows = []
    for i, row in enumerate(columns, 1):
        cells = "".join(
            f'<c r="{chr(65 + j)}{i}" t="inlineStr"><is><t>{value}</t></is></c>'
            for j, value in enumerate(row)
        )
        rows.append(f'<row r="{i}">{cells}</row>')
    content = BytesIO()
    with ZipFile(content, "w") as workbook:
        workbook.writestr(
            "[Content_Types].xml",
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" '
            'ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/xl/workbook.xml" '
            'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
            '<Override PartName="/xl/worksheets/sheet1.xml" '
            'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
            "</Types>",
        )
        workbook.writestr(
            "_rels/.rels",
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Target="xl/workbook.xml" '
            'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"/>'
            "</Relationships>",
        )
        workbook.writestr(
            "xl/workbook.xml",
            '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            '<sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>',
        )
        workbook.writestr(
            "xl/_rels/workbook.xml.rels",
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Target="worksheets/sheet1.xml" '
            'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet"/>'
            "</Relationships>",
        )
        workbook.writestr(
            "xl/worksheets/sheet1.xml",
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            f"<sheetData>{''.join(rows)}</sheetData></worksheet>",
        )
    return content.getvalue()


def test_workbook_one_or_many_indexes_and_mismatched_codes(tmp_path):
    catalog = tmp_path / "catalog.xlsx"
    catalog.write_bytes(xlsx([["index_name", "msci_index_code"], ["USA MOMENTUM", "703025"]]))
    lookup, names = read_catalog(catalog)
    assert names == {"703025": "USA MOMENTUM"}
    multi = [
        ["Currency", "USD"],
        ["Return type", "Gross Total Return"],
        ["Index Code", "984000", "703025"],
        ["Date", "MSCI USA Index", "USA MOMENTUM"],
        ["20250228", "100", "100"],
        ["20250331", "105", "110"],
    ]
    data = read_levels(xlsx(multi), "export.xls", END, lookup, requested={"984000", "703025"})
    assert [r.returns()[END] for r in data] == [Decimal(".05"), Decimal(".1")]
    with pytest.raises(ValueError, match="Unexpected index"):
        read_levels(xlsx(multi), "export.xls", END, lookup, requested={"984000"})
    multi[2][1] = "703025"
    with pytest.raises(ValueError, match="does not match name"):
        read_levels(xlsx(multi), "export.xls", END, lookup, requested={"984000", "703025"})
    single = [
        ["Index name", "USA MOMENTUM"],
        ["Currency", "USD"],
        ["Variant", "GRTR"],
        ["Date", "Index Level"],
        ["Feb 28, 2025", "100"],
        ["Mar 31, 2025", "108"],
    ]
    (data,) = read_levels(xlsx(single), "export.xlsx", END, lookup, requested={"703025"})
    assert data.name == "USA MOMENTUM"
    assert data.returns()[END] == Decimal(".08")


def test_archive_split_and_regional_files_preserve_unknown_variant(tmp_path):
    csv = "date,adjClose\n2025-02-28,100.000\n2025-03-31,105.000\n"
    (tmp_path / "MsciUSA_USA_Standard_(Large+Mid_Cap).csv").write_text(csv)
    (tmp_path / "MSCI_USA_NETR.csv").write_text(csv.replace("adjClose", "USA"))
    (tmp_path / "MsciUSA_unmapped.csv").write_text(csv)
    (tmp_path / "MSCI_USA_USD_GRTR.csv").write_text(csv.replace("adjClose", "USA MOMENTUM"))
    candidates, report = inventory(tmp_path, END, LOOKUP)
    assert {item.variant for item in candidates["984000"]} == {None, "NETR"}
    assert candidates["703025"][0].currency == "USD"
    assert report["unidentified"] == ["MsciUSA_unmapped.csv"]
    (min_vol,) = read_levels(
        csv.replace("adjClose", "USA MINIMUM VOLATILITY (USD)").encode(),
        "MSCI_USA_GRTR.csv",
        END,
        LOOKUP,
    )
    assert min_vol.currency is None and min_vol.optimization_currency == "USD"


def test_daily_month_end_gaps_current_month_and_bad_levels():
    rows = [
        (date(2025, 1, 5), Decimal("100")),
        (date(2025, 1, 31), Decimal("103")),
        (date(2025, 3, 28), Decimal("110")),
        (date(2025, 4, 1), Decimal("111")),
    ]
    values, frequency = monthly_levels(reversed(rows), END)
    assert frequency == "daily"
    assert values == {date(2025, 1, 31): Decimal("103"), END: Decimal("110")}
    assert Levels("984000", "USA", values, "test").returns() == {}
    with pytest.raises(ValueError, match="Duplicate level date"):
        monthly_levels(rows + rows, END)
    with pytest.raises(ValueError, match="Invalid index level"):
        monthly_levels([(END, Decimal("0"))], END)


def observations(code="984000", *, start="2012-01", periods=150):
    days = pd.period_range(start, periods=periods, freq="M")
    values = {}
    current = Decimal("100")
    for i, period in enumerate(days):
        current *= 1 + Decimal((i * 11) % 15 - 6) / 1000
        values[period.end_time.date()] = current.quantize(Decimal(".000000"))
    names = {"984000": "USA", "703025": "USA MOMENTUM"}
    return Levels(code, names[code], values, "fixture", "USD", "GRTR")


def test_overlap_rebase_and_net_rejection():
    original = observations()
    samples = list(original.values.items())
    fresh = replace(
        original,
        origin="official",
        values=dict(samples[45:]),
    )
    archive = replace(
        original,
        origin="archive",
        currency=None,
        variant=None,
        values={d: v * 3 for d, v in samples[:105]},
    )
    shorter = replace(archive, origin="shallower", values=dict(list(archive.values.items())[10:]))
    net = replace(archive, origin="NETR", variant="NETR")
    net_disguised = replace(
        archive,
        origin="unknown",
        values={d: v * Decimal(".9998") ** i for i, (d, v) in enumerate(archive.values.items())},
    )
    assert compare(archive, fresh)["status"] == "compatible"
    assert compare(net, fresh)["status"] == "wrong_return_variant"
    assert compare(net_disguised, fresh)["status"] == "returns_differ_beyond_rounding"
    assert compare(replace(archive, currency="EUR"), fresh)["status"] == "wrong_currency"
    joined = merge(fresh, [net, shorter, archive, net_disguised])
    assert joined.archive.origin == "archive"
    assert len(joined.archive_months) == 45
    assert next(iter(joined.normalized_levels.values())) == 100
    assert joined.returns == original.returns()
    anchor, next_day = samples[45][0], samples[46][0]
    assert float(
        joined.normalized_levels[next_day] / joined.normalized_levels[anchor] - 1
    ) == pytest.approx(float(fresh.returns()[next_day]))


def test_user_approved_archive_keeps_official_overlap_and_records_netr(session_factory):
    original = replace(observations(periods=180), code="655098", name="EAFE SMALL VALUE")
    samples = list(original.values.items())
    fresh = replace(original, origin="official", values=dict(samples[45:]))
    archive = replace(
        original,
        origin=USER_APPROVED_ARCHIVES[original.code],
        variant=None,
        values={day: level * Decimal(".9998") ** i for i, (day, level) in enumerate(samples[:105])},
    )
    labeled_net = replace(archive, variant="NETR", origin="MSCI_EAFE_NETR.csv")
    approved = select_approved_archive(original.code, [archive, labeled_net])
    assert approved.variant == "NETR"
    assert approved.variant_reference == labeled_net.origin
    assert not merge(fresh, [archive, labeled_net]).archive_months
    joined = merge(fresh, [archive, labeled_net], approved_archive=approved)
    assert joined.comparisons[0]["status"] == "wrong_return_variant"
    assert joined.comparisons[0]["selection"] == "user_approved_proxy"
    assert len(joined.archive_months) == 45
    assert all(joined.returns[day] == value for day, value in fresh.returns().items())
    broken = replace(
        approved,
        values={day: level for day, level in approved.values.items() if day != samples[45][0]},
    )
    with pytest.raises(ValueError, match="No continuous extension"):
        merge(fresh, [broken], approved_archive=broken)

    service = MsciService(session_factory)
    series_id = service.store(joined)["series_id"]
    other_id = service.store(merge(observations("703025", periods=180), []))["series_id"]
    with session_factory() as session:
        series = session.get(ReturnSeries, series_id)
        native = session.get(ReturnSeries, other_id)
        proxy = series.source_metadata["user_approved_archive"]
        assert proxy["variant"] == "NETR"
        assert proxy["variant_reference"] == labeled_net.origin
        ids = [series.instrument_id, native.instrument_id]
        panel = load_returns(session, ids)
        assert any("user-approved archival proxy (NETR)" in message for message in panel.warnings)
        official_only = load_returns(session, ids, start_date=next(iter(fresh.returns())))
        assert all(
            "user-approved archival proxy" not in message for message in official_only.warnings
        )


def test_inventory_reads_named_world_growth_as_an_explicit_proxy(tmp_path):
    path = tmp_path / USER_APPROVED_ARCHIVES["650248"]
    path.write_text("date,adjClose\n2025-02-28,100\n2025-03-31,103\n", encoding="utf-8")
    candidates, _ = inventory(tmp_path, END, LOOKUP)
    archive = select_approved_archive("650248", candidates["650248"])
    assert archive.origin == path.name
    assert archive.returns() == {END: Decimal(".03")}


def test_client_serializes_single_index_gets_and_reuses_cache(settings, tmp_path):
    settings.msci_remote_enabled = True
    settings.msci_endpoint = MSCI_GRAPH_ENDPOINT
    settings.msci_cache_dir = tmp_path
    settings.msci_bearer_token = SecretStr("test-token")
    calls, sleeps = [], []
    time = [0.0]

    def sleep(seconds):
        sleeps.append(seconds)
        time[0] += seconds

    def handle(request):
        calls.append(request)
        if str(request.url) == INDEX_SEARCH_URL:
            return httpx.Response(
                200, headers={"Set-Cookie": "index_session=opened; Path=/; Secure"}
            )
        code = request.url.params["index_codes"]
        name = {"984000": "USA", "703025": "USA Momentum"}[code]
        return httpx.Response(200, content=f"Date,{name}\n2025-02-28,100\n2025-03-31,105\n")

    with MsciClient(
        settings, transport=httpx.MockTransport(handle), sleep=sleep, clock=lambda: time[0]
    ) as client:
        codes = ("984000", "703025")
        for code in (*codes, *reversed(codes)):
            assert client.fetch(code, date(2025, 2, 28), END, LOOKUP).code == code
        assert client.requests == 3 and client.cache_hits == 2
        assert sleeps == [6, 6]
        search, *downloads = calls
        assert str(search.url) == INDEX_SEARCH_URL
        assert "Authorization" not in search.headers
        for request, code in zip(downloads, codes, strict=True):
            assert str(request.url.copy_with(query=None)) == MSCI_LEGACY_ENDPOINT
            assert request.headers["Cookie"] == "index_session=opened"
            assert request.headers["Authorization"] == "Bearer test-token"
            assert request.url.params["index_codes"] == code
            assert request.url.params["data_frequency"] == "END_OF_MONTH"
            assert request.url.params["index_variant"] == "GRTR"
    with MsciClient(settings, transport=httpx.MockTransport(handle)) as client:
        for code in codes:
            assert client.fetch(code, date(2025, 2, 28), END, LOOKUP).code == code
        assert client.requests == 0
    assert len(list((tmp_path / "raw").glob("*.bin"))) == 2


@pytest.mark.parametrize(
    "status,error", [(403, MsciAccessDenied), (429, MsciFetchError), (200, MsciAccessDenied)]
)
@pytest.mark.parametrize("during_search", [True, False])
def test_client_stops_on_access_challenge_or_rate_limit(
    settings, tmp_path, status, error, during_search
):
    settings.msci_remote_enabled = True
    settings.msci_endpoint = MSCI_LEGACY_ENDPOINT
    settings.msci_cache_dir = tmp_path

    def handle(request):
        if not during_search and str(request.url) == INDEX_SEARCH_URL:
            return httpx.Response(200)
        return httpx.Response(
            status,
            content=b"<html>captcha</html>" if status == 200 else b"",
            headers={"Retry-After": "45"},
        )

    with MsciClient(
        settings, transport=httpx.MockTransport(handle), sleep=lambda _: None
    ) as client:
        stage = "USA / index-data-search" if during_search else "USA 984000 / downloadLevelData"
        with pytest.raises(error, match=stage):
            client.fetch("984000", date(2025, 2, 28), END, LOOKUP)
        assert client.requests == (1 if during_search else 2)


def test_client_reports_stage_and_retry_after_on_http_503(settings, tmp_path):
    settings.msci_remote_enabled = True
    settings.msci_endpoint = MSCI_LEGACY_ENDPOINT
    settings.msci_cache_dir = tmp_path
    settings.http_max_retry_delay = 10

    def handle(request):
        if str(request.url) == INDEX_SEARCH_URL:
            return httpx.Response(200)
        return httpx.Response(503, headers={"Retry-After": "60"})

    with MsciClient(
        settings, transport=httpx.MockTransport(handle), sleep=lambda _: None
    ) as client:
        with pytest.raises(
            MsciFetchError, match="USA 984000 / downloadLevelData: HTTP 503.*Retry-After 60"
        ):
            client.fetch("984000", date(2025, 2, 28), END, LOOKUP)
        assert client.requests == 2


def test_client_reads_graph_with_verified_metadata(settings, tmp_path):
    settings.msci_remote_enabled = True
    settings.msci_endpoint = MSCI_GRAPH_ENDPOINT
    settings.msci_cache_dir = tmp_path
    metadata = {"official_name": "USA Standard (Large+Mid Cap)", "launch_date": "2000-01-10"}
    payload = {
        "msci_index_code": "984000",
        "ISO_currency_symbol": "USD",
        "index_variant_type": "GRTR",
        "indexes": {
            "INDEX_LEVELS": [
                {"calc_date": 20250227, "level_eod": 200},
                {"calc_date": 20250331, "level_eod": 210},
            ]
        },
    }

    def handle(request):
        assert str(request.url.copy_with(query=None)) == MSCI_GRAPH_ENDPOINT
        assert request.headers["Accept"] == "application/json"
        assert "baseValue" not in request.url.params
        return httpx.Response(200, json=payload)

    options = ("984000", date(2025, 2, 1), END, LOOKUP)
    with MsciClient(settings, transport=httpx.MockTransport(handle)) as client:
        series = client.fetch(*options, verified_index=metadata)
        assert series.name == metadata["official_name"]
        assert series.launch == date(2000, 1, 10)
        assert series.returns()[END] == Decimal(".05")
        assert client.fetch(*options, verified_index=metadata) == series
        assert client.requests == 1


@pytest.mark.parametrize(
    "payload,message",
    [
        (
            {
                "error_code": " 100",
                "error_message": " null Calculation date cannot be earlier than 19970101",
            },
            "MSCI API 100: Calculation date cannot be earlier than 19970101",
        ),
        ({"msci_index_code": "703025"}, "does not identify the requested index"),
        (
            {
                "msci_index_code": "984000",
                "ISO_currency_symbol": "USD",
                "index_variant_type": "NETR",
            },
            "is not USD GRTR",
        ),
    ],
)
def test_client_surfaces_graph_error_or_rejects_identity(settings, tmp_path, payload, message):
    settings.msci_remote_enabled = True
    settings.msci_endpoint = MSCI_GRAPH_ENDPOINT
    settings.msci_cache_dir = tmp_path
    transport = httpx.MockTransport(lambda _: httpx.Response(200, json=payload))
    with MsciClient(settings, transport=transport) as client:
        with pytest.raises(ValueError, match=message):
            client.fetch(
                "984000", date(2025, 2, 28), END, LOOKUP, verified_index={"official_name": "USA"}
            )
        assert not list((tmp_path / "validated").glob("*.json"))


def test_interrupted_import_resumes_only_missing_codes(settings, tmp_path):
    settings.msci_remote_enabled = True
    settings.msci_endpoint = "https://feed.example.test/downloadLevelData"
    settings.msci_cache_dir = tmp_path
    calls = []

    def handle(request):
        assert request.url.host == "feed.example.test"
        codes = request.url.params["index_codes"]
        calls.append(codes)
        if codes == "984000":
            return httpx.Response(200, content=b"Date,USA\n2025-02-28,100\n2025-03-31,101\n")
        return httpx.Response(200, content=b"Date,USA MOMENTUM\n2025-02-28,100\n2025-03-31,102\n")

    options = (date(2025, 2, 28), END, LOOKUP)
    transport = httpx.MockTransport(handle)
    with MsciClient(settings, transport=transport, sleep=lambda _: None) as client:
        assert client.fetch("984000", *options).code == "984000"
    with MsciClient(settings, transport=transport, sleep=lambda _: None) as client:
        for code in ("984000", "703025"):
            assert client.fetch(code, *options).code == code
    assert calls == ["984000", "703025"]


def test_mixed_source_analytics_and_incremental_refresh(settings, session_factory, monkeypatch):
    settings.msci_remote_enabled = True
    service = MsciService(session_factory)
    original = observations()
    right = max(original.values)
    start = min(original.values)
    result = service.store(merge(original, []))
    series_id = result["series_id"]
    assert service.store(merge(original, []))["updated"] == 0
    # The existing provider remains independently addressable.
    with session_factory.begin() as session:
        instrument = Instrument(
            source="lazyportfolioetf",
            source_symbol="QQQ",
            ticker="QQQ",
            raw_metadata={},
            currency="USD",
        )
        session.add(instrument)
        session.flush()
        series = ReturnSeries(
            source="lazyportfolioetf",
            instrument_id=instrument.id,
            currency="USD",
            start_date=list(original.values)[1],
            end_date=right,
            observation_count=149,
            last_updated_at=datetime(2025, 1, 1, tzinfo=UTC),
            source_metadata={},
        )
        session.add(series)
        session.flush()
        for d, value in original.returns().items():
            session.add(
                MonthlyReturn(
                    series_id=series.id,
                    date=d,
                    return_value=value,
                    quality_flag="verified",
                    source_metadata={},
                )
            )
        other_id, other_series = instrument.id, series.id
    with session_factory() as session:
        before, _ = current_history(session)
        msci_instrument = session.get(ReturnSeries, series_id).instrument_id
        panel_before = load_returns(session, [other_id, msci_instrument])
        assert panel_before.metadata[1]["source"] == "msci"
        assert len(panel_before.values) == 149

    next_period = pd.Period(right, freq="M") + 1
    target = next_period.end_time.date()
    now = datetime(target.year, target.month, 1, tzinfo=UTC) + pd.DateOffset(months=1, days=6)
    returned = replace(original, values={right: Decimal(100), target: Decimal(105)})
    calls = []

    class FakeClient:
        def __init__(self, _):
            pass

        def fetch(self, code, begin, end, _, *, required_from, verified_index):
            calls.append((code, begin, end))
            assert required_from == next_period.start_time.date()
            assert verified_index["official_name"] == original.name
            return returned

        def close(self):
            pass

    monkeypatch.setattr(monthly_refresh, "MsciClient", FakeClient)
    runner = monthly_refresh.MonthlyRefresh(
        settings, session_factory.kw["bind"], session_factory, now=lambda: now.to_pydatetime()
    )
    # Keep this test on the MSCI path without a LazyPortfolio network request.
    with session_factory.begin() as session:
        session.add(
            MonthlyReturn(
                series_id=other_series,
                date=target,
                return_value=Decimal(".01"),
                quality_flag="verified",
                source_metadata={},
            )
        )
        stored = session.get(ReturnSeries, other_series)
        stored.end_date, stored.observation_count = target, 150
    snapshot = runner._load_status()
    snapshot.left_checked_at[other_series] = now.to_pydatetime()
    runner._save_status(snapshot)
    runner.now = lambda: now.replace(day=2).to_pydatetime()
    before_publication = runner._run()
    assert before_publication.state == "skipped"
    assert [item.ticker for item in before_publication.missing] == ["MSCI-984000"]
    assert calls == []
    runner.now = lambda: now.to_pydatetime()
    assert runner._run().state == "current"
    assert runner._run().state == "current"
    assert calls == [("984000", right, target)]
    with session_factory() as session:
        after, _ = current_history(session)
        panel_after = load_returns(session, [other_id, msci_instrument])
        assert after[str(series_id)] != before[str(series_id)]
        assert panel_after.values[:-1, 0].tolist() == panel_before.values[:, 0].tolist()
        assert panel_after.values[-1, 1] == pytest.approx(0.05)
        full = session.get(ReturnSeries, series_id)
        assert full.start_date > start and full.observation_count == 150
        assert full.source_metadata["segments"][-1]["end"] == str(target)


def test_fixed_regions_contain_36_unique_codes():
    all_codes = [code for codes in REGIONS.values() for code in codes]
    assert len(set(all_codes)) == len(all_codes) == 36


def test_europe_minimum_volatility_resolves_to_eur_optimized_index():
    assert REGIONS["Europe"][4] == "700999"
    assert LOOKUP[name_key("MSCI Europe Minimum Volatility (EUR) Index")] == "700999"
    assert name_key("MSCI Europe Minimum Volatility (USD) Index") not in LOOKUP


def test_europe_min_vol_split_archive_keeps_optimization_currency_separate(tmp_path):
    filename = USER_APPROVED_ARCHIVES["700999"]
    levels = "2025-02-28,100\n2025-03-31,103\n"
    (tmp_path / filename).write_text("date,adjClose\n" + levels, encoding="utf-8")
    (tmp_path / "MSCI_EUROPE_NETR.csv").write_text(
        "date,EUROPE MINIMUM VOLATILITY (EUR) Standard (Large+Mid Cap)\n" + levels,
        encoding="utf-8",
    )
    candidates, _ = inventory(tmp_path, END, LOOKUP)
    selected = select_approved_archive("700999", candidates["700999"])
    assert selected.origin == filename
    assert selected.optimization_currency == "EUR"
    assert selected.currency is None
    assert selected.variant == "NETR"
    assert selected.variant_reference == "MSCI_EUROPE_NETR.csv"

import gzip
import json
from dataclasses import replace
from datetime import date
from decimal import Decimal
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from app.analytics.factor_stability import (
    FACTORS_ONLY,
    HOLD,
    Paths,
    analyze,
    analyze_bootstrap,
    correlations,
    detail,
    equal_weights,
    factor_combinations,
    generate_samples,
    load_sources,
    scope,
    train_test,
    windows,
)
from app.analytics.models import AnalyticsError
from app.api.routes.factor_stability import FactorSettings
from app.ingestion.msci.catalog import REGIONS
from app.ingestion.msci.history import Levels, merge
from app.ingestion.msci.service import MsciService


def config(**options):
    return FactorSettings(**options).model_dump(mode="json")


def source(values=None):
    months = pd.period_range("1994-07", periods=180, freq="M")
    if values is None:
        values = np.random.default_rng(13).normal(0.006, 0.034, (180, 6))
    return {
        "months": months.astype(str).tolist(),
        "nominal": values,
        "risk_free": np.zeros(180),
        "inflation": None,
        "provenance": [{} for _ in range(6)],
        "references": {},
        "warnings": [],
        "selected": list(range(1, 6)),
        "joint": None,
    }


def test_factor_combinations_are_unique_equal_weight_and_exclude_benchmark():
    combos = factor_combinations(FACTORS_ONLY)
    assert len(set(combos)) == len(combos) == 31
    assert [sum(len(x) == n for x in combos) for n in range(1, 6)] == [5, 10, 10, 5, 1]
    for combo in combos:
        assert 0 not in combo
        weights = equal_weights(len(combo))
        assert sum(weights) == pytest.approx(1)
        assert min(weights) == max(weights)


def test_common_maximum_alignment_and_gap():
    data = source()
    data["nominal"][:18, 2] = np.nan
    data["nominal"][5, 0] = np.nan
    assert scope(data, (1,), config()) == slice(18, 180)
    span = scope(data, (1,), config(history_mode="maximum"))
    assert span == slice(6, 180)
    assert windows(span, 5, "blocks") == [slice(6, 66), slice(66, 126)]
    assert windows(span, 0, "rolling_1") == [span]


def test_selection_uses_train_only_and_freezes_rule_for_test():
    s = config(
        train_test=True,
        train_years=10,
        test_years=5,
        window_years=3,
        factors=["Small Value", "Momentum"],
    )
    initial = source()
    initial["nominal"][:120, :3] = [0.002, 0.01, 0.003]
    alternate = source(initial["nominal"].copy())
    alternate["nominal"][120:, 1] = -0.3
    candidates = factor_combinations(s["factors"])
    (before,) = train_test(initial, candidates, s["rules"], s)
    (after,) = train_test(alternate, candidates, s["rules"], s)
    assert before["combination"] == after["combination"] == [1]
    assert before["rule"] == after["rule"] == HOLD
    assert before["train_score"] == after["train_score"]
    assert before["train"][-1] < before["test"][0]
    assert after["delta"]["cagr"] < before["delta"]["cagr"]


def test_shared_stationary_draws_survive_rule_and_cost_changes(tmp_path):
    s = config(
        regions=["USA", "Europe"],
        joint_history=True,
        bootstrap_years=5,
        bootstrap_iterations=4,
        factors=["Small Value", "Momentum"],
    )
    suite = {"regions": {"USA": source(), "Europe": source()}, "unavailable": {}}
    sample = generate_samples(suite, settings=s, directory=tmp_path)["samples"]
    ids = {k: item["id"] for k, item in sample.items()}
    assert ids["USA"] == ids["Europe"]
    draws = np.load(Path(tmp_path) / (ids["USA"] + ".npy"))
    assert draws.shape == (4, 60)
    raw = suite["regions"]["USA"]
    paths = Paths(raw, draws, 7, s)
    np.testing.assert_array_equal(paths.values, raw["nominal"][draws])
    manual_bench = np.prod(1 + raw["nominal"][draws, 0], axis=1) ** (12 / 60) - 1
    for rule in [HOLD, "calendar_12", "threshold_10"]:
        metrics, delta, _ = paths.compare((1, 2), rule)
        np.testing.assert_allclose(metrics["cagr"] - delta["cagr"], manual_bench)
    altered = {**s, "transaction_fee_rate": 0.002, "rules": ["calendar_12"]}
    checked = analyze_bootstrap(suite, settings=altered, directory=tmp_path, sample_ids=ids)
    assert len(list(tmp_path.glob("*.npy"))) == 1
    assert checked["regions"]["USA"]["sample_id"] == ids["USA"]
    suite["regions"]["USA"]["nominal"][0, 0] += 0.01
    with pytest.raises(AnalyticsError, match="history or settings changed"):
        analyze_bootstrap(suite, settings=s, directory=tmp_path, sample_ids=ids)


def test_costs_liquidation_decomposition_and_single_factor():
    data = source(np.tile([0.004, 0.012, 0.025, 0.014, 0.01, 0.03], (180, 1)))
    s = config(
        transaction_fee_rate=0.002, capital_gains_tax_rate=0.1, liquidate=True, factor_expense=0.005
    )
    paths = Paths(data, np.arange(24)[None, :], 1, s)
    for combo in ((1,), (1, 2)):
        metrics, _, premiums = paths.compare(combo, "calendar_1")
        assert (
            metrics["annualized_commissions"][0] > 0
            and metrics["annualized_capital_gains_tax"][0] > 0
        )
        for p in premiums.values():
            np.testing.assert_allclose(
                p["total_premium"], p["selection_premium"] + p["rebalancing_premium"]
            )
        if len(combo) == 1:
            assert metrics["rebalances"][0] == 0
            assert premiums["net"]["rebalancing_premium"][0] == 0
        else:
            assert metrics["rebalances"][0] > 0
    steady = Paths(source(np.zeros((180, 6))), np.arange(24)[None, :], 1, config())
    stats, _, _ = steady.compare((1,), HOLD)
    assert np.isnan(stats["sharpe"][0])
    assert np.isnan(stats["information_ratio"][0])
    assert np.isnan(stats["calmar"][0])


def test_700999_keeps_usd_levels_and_handles_missing_history(session_factory):
    start = pd.period_range("2000-01", periods=48, freq="M")
    levels = {p.end_time.date(): Decimal(100 + i) for i, p in enumerate(start)}
    idx = Levels(
        "700999",
        "Europe Minimum Volatility (EUR)",
        levels,
        "fixture",
        "USD",
        "GRTR",
        optimization_currency="EUR",
    )
    service = MsciService(session_factory)
    service.store(merge(idx, []))
    service.store(merge(replace(idx, code="990500", name="Europe", optimization_currency=None), []))
    s = config(
        regions=["Europe"], factors=["Min Vol"], risk_free_source="fixed_annual", window_years=3
    )
    with session_factory() as session:
        loaded = load_sources(session, s)
    region = loaded["regions"]["Europe"]
    assert REGIONS["Europe"][4] == "700999"
    assert region["provenance"][4]["optimization_currency"] == "EUR"
    np.testing.assert_allclose(region["nominal"][:, 4], list(map(float, idx.returns().values())))
    (row,) = analyze(loaded, settings=s)["regions"]["Europe"]["rows"]
    assert row["months"] == 47 and row["delta"]["cagr"] == 0
    chart = detail(loaded, settings=s, region="Europe", combo=(4,), rule=HOLD)
    assert len(chart["months"]) == 48
    assert date(2000, 1, 31).isoformat()[:7] == chart["months"][0]
    with pytest.raises(AnalyticsError, match="Insufficient history"):
        detail(loaded, settings=s, region="Europe", combo=(1,), rule=HOLD)


def test_interval_archive_preserves_data_and_surfaces_archive_variant(tmp_path):
    data = source()
    data["provenance"][1] = {
        "code": "655133",
        "user_approved_archive": {"start": "1994-07-31", "end": "2001-01-31", "variant": "NETR"},
    }
    s = config(regions=["USA"], factors=["Small Value", "Momentum"], window_years=3)
    suite = {"regions": {"USA": data}, "unavailable": {}}
    expected = analyze(suite, settings=s)["regions"]["USA"]
    archived = analyze(suite, settings=s, _interval_directory=tmp_path)["regions"]["USA"]
    assert archived["intervals"] == {}
    assert "655133" in archived["warnings"][0] and "NETR" in archived["warnings"][0]
    artifact = archived["interval_cache"]["calendar_12"]
    with gzip.open(tmp_path / f"{artifact}.json.gz", "rt", encoding="utf-8") as file:
        intervals = json.load(file)
    assert intervals == {
        key: value
        for key, value in expected["intervals"].items()
        if key in {"1/calendar_None", "2/calendar_None", "1+2/calendar_12"}
    }


def test_cross_regional_recomputes_all_combinations_on_one_calendar():
    usa, eafe = source(), source()
    for data in (usa, eafe):
        data["selected"] = [1, 2]
        data["nominal"][:, 0] = 0.004
    usa["nominal"][:24, 1] = 0.10
    usa["nominal"][24:, 1] = -0.01
    usa["nominal"][:12, 2] = np.nan
    eafe["nominal"][:24, 2] = np.nan
    s = config(
        regions=["USA", "EAFE"],
        factors=["Small Value", "Momentum"],
        history_mode="maximum",
        window_years=3,
    )
    outcome = analyze({"regions": {"USA": usa, "EAFE": eafe}, "unavailable": {}}, settings=s)
    comparison = outcome["cross_regional"]
    assert comparison["periods"]["full"] == [usa["months"][24], usa["months"][-1]]
    assert len(comparison["regions"]["USA"]) == len(comparison["regions"]["EAFE"]) == 4
    local = outcome["regions"]["USA"]["rows"][0]
    aligned = comparison["regions"]["USA"][0]
    assert local["history"][0] == usa["months"][0]
    assert local["delta"]["cagr"] > 0
    assert local["summary"]["cagr"]["win_rate"] > 0
    assert aligned["deltas"]["full"]["cagr"] == pytest.approx(0.99**12 - 1.004**12)
    assert aligned["win_rate"] == 0
    sensitivity = outcome["regions"]["USA"]["rebalancing"]
    assert sensitivity["periods"]["full"] == [usa["months"][12], usa["months"][-1]]
    assert sensitivity["rules"] == s["rules"]
    assert len(sensitivity["rows"]) == 4
    expected_cagr = (1.10**12 * 0.99**156) ** (12 / 168) - 1.004**12
    assert sensitivity["rows"][0]["deltas"]["full"]["cagr"] == pytest.approx(expected_cagr)
    assert sensitivity["rows"][0]["win_rate"] > aligned["win_rate"]


def test_annual_portfolio_correlations_use_paired_monthly_returns():
    data = source()
    data["selected"] = [1, 2, 3]
    span = slice(11, 72)
    monthly = data["nominal"][span]
    weights = np.full(2, 0.5)
    portfolio = []
    for i, returns in enumerate(monthly[:, [1, 2]], 1):
        change = weights @ returns
        portfolio.append(change)
        weights = np.full(2, 0.5) if i % 12 == 0 else weights * (1 + returns) / (1 + change)
    paired = np.column_stack([monthly[:, [1, 2, 3]], portfolio])
    result = correlations(
        data,
        span,
        [(1,), (1, 2)],
        config(transaction_fee_rate=0.01, capital_gains_tax_rate=0.2, liquidate=True),
    )
    (pair,) = result["portfolios"]
    assert pair["combination"] == (1, 2)
    assert result["history"] == [data["months"][11], data["months"][71]]
    np.testing.assert_allclose(pair["ordinary"], np.corrcoef(paired.T)[-1, :-1])
    np.testing.assert_allclose(pair["active"], np.corrcoef((paired - monthly[:, :1]).T)[-1, :-1])


def test_correlation_periods_share_dates_across_matrices_and_diversification():
    data = source()
    data["selected"] = [1, 2]
    for index, launch in enumerate(("1999-05-10", "2001-04-02", "2003-06-12")):
        data["provenance"][index]["launch_date"] = launch
    result = analyze(
        {"regions": {"USA": data}, "unavailable": {}},
        settings=config(regions=["USA"], factors=["Small Value", "Momentum"]),
    )["regions"]["USA"]
    periods = result["correlation_periods"]
    assert set(periods) == {"last_15", "last_10", "live"}
    for name, start in (("last_10", "1999-07"), ("live", "2003-07")):
        period = periods[name]
        assert period["history"] == [start, "2009-06"]
        monthly = data["nominal"][data["months"].index(start) :, :3]
        ordinary = np.corrcoef(monthly[:, 1:].T)
        active = np.corrcoef((monthly[:, 1:] - monthly[:, :1]).T)
        np.testing.assert_allclose(period["ordinary"], ordinary)
        np.testing.assert_allclose(period["active"], active)
        row = next(row for row in period["diversification"] if row["combination"] == [1, 2])
        assert row["correlations"]["mean"] == pytest.approx(ordinary[0, 1])
        assert row["correlations"]["mean_active"] == pytest.approx(active[0, 1])


def test_historical_windows_share_dates_and_pool_only_primary_regions():
    regions = {}
    for name, start, monthly_return in (
        ("USA", 0, 0.012),
        ("EAFE", 12, 0.004),
        ("EM", 24, 0.001),
        ("World", 36, 0.08),
        ("ACWI", 48, 0.06),
    ):
        panel = source()
        panel["selected"] = [1]
        panel["nominal"][:, 0] = 0.004
        panel["nominal"][:, 1] = monthly_return
        panel["nominal"][:start, 1] = np.nan
        regions[name] = panel
    regions["USA"]["nominal"][24:36, 1] = -0.12
    settings = config(regions=list(regions), factors=["Small Value"], window_years=5)
    result = analyze({"regions": regions, "unavailable": {}}, settings=settings)
    assert result["historical_period"] == ["1996-07", "2009-06"]
    key = f"1/{HOLD}"
    windows_by_region = {
        region: r["intervals"][key]["history"] for region, r in result["regions"].items()
    }
    assert windows_by_region["USA"] == windows_by_region["EAFE"] == windows_by_region["EM"]
    assert windows_by_region["USA"][0] == ["1996-07", "2001-06"]
    assert windows_by_region["World"][0] == ["1997-07", "2002-06"]
    assert windows_by_region["ACWI"][0] == ["1998-07", "2003-06"]
    assert len(windows_by_region["USA"]) == 9
    stats = result["historical_summary"][key]
    expected = [
        np.mean(result["regions"][name]["intervals"][key]["metrics"]["cagr"])
        for name in ("USA", "EAFE", "EM")
    ]
    assert stats["cagr"]["n"] == 27
    assert stats["cagr"]["mean"] == pytest.approx(np.mean(expected))
    assert stats["cagr"]["median"] == pytest.approx(0)
    assert stats["win_rate_cagr"]["mean"] == pytest.approx(8 / 27)
    assert result["cross_regional"]["periods"]["full"][0] == "1998-07"
    assert result["cross_regional"]["regions"]["USA"][0]["win_rate"] == 1
    assert result["regions"]["USA"]["rows"][0]["history"][0] == "1994-07"


def test_cross_regional_win_rate_uses_windows_within_each_selected_period():
    regions = {name: source() for name in ("USA", "EAFE")}
    for data in regions.values():
        data["selected"] = [1]
        data["nominal"][:, 0] = 0.004
        data["nominal"][:60, 1] = 0.03
        data["nominal"][60:, 1] = 0.001
    settings = config(regions=list(regions), factors=["Small Value"], window_years=5)
    result = analyze({"regions": regions, "unavailable": {}}, settings=settings)
    cross = result["cross_regional"]
    assert cross["periods"]["last_10"] == ["1999-07", "2009-06"]
    for rows in cross["regions"].values():
        (row,) = rows
        assert 0 < row["win_rate"] < 1
        assert row["win_rate_by_period"]["last_15"] == pytest.approx(row["win_rate"])
        assert row["win_rate_by_period"]["last_10"] == 0

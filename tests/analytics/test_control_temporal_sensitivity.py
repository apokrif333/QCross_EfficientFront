from copy import deepcopy
from dataclasses import replace

import numpy as np
import pandas as pd
import pytest

from app.analytics.portfolio_controls import (
    _temporal_sensitivity,
    attach_control_results,
    compare_controls,
)
from tests.analytics.test_controlled_bootstrap import USER, controlled_panel


def window_stats(path, side, rf, start, stop):
    wealth = np.asarray(path[f"{side}_wealth"][start : stop + 1])
    monthly = np.asarray(path[f"{side}_returns"][start:stop])
    excess = monthly - rf[start:stop]
    return {
        "cagr": (wealth[-1] / wealth[0]) ** (12 / (stop - start)) - 1,
        "vol": np.std(monthly, ddof=1) * np.sqrt(12),
        "dd": np.max(1 - wealth / np.maximum.accumulate(wealth)),
        "sharpe": np.sqrt(12) * np.mean(excess) / np.std(excess, ddof=1),
    }


@pytest.mark.parametrize(
    ("mode", "indicator", "tv_mode", "basis", "parameter", "value"),
    [
        ("trend", "momentum", "per_asset", "nominal", "trend_lookback", 36),
        ("trend", "sma", "per_asset", "real", "trend_lookback", 11),
        ("downside_vol", "momentum", "portfolio", "nominal", "tv_lookback", 8),
        ("downside_vol", "momentum", "per_asset", "real", "tv_target", 0.09),
        ("trend_tv", "momentum", "per_asset", "real", "tv_lookback", 8),
    ],
)
def test_temporal_sweep_matches_a_continuous_configured_path(
    panel, mode, indicator, tv_mode, basis, parameter, value
):
    p = controlled_panel(panel, mode, basis)
    p.control_config["satellite_share"] = 0.45
    p.control_config["trend"]["asset_rules"]["1"]["indicator"] = indicator
    p.control_config["downside_vol"].update(tv_mode=tv_mode, destination="remaining")
    p.simulation_options.update(capital_gains_tax_rate=0.10, rebalancing_interval_months=7)

    result = {}
    attach_control_results(p, result, USER)
    controls = result["portfolio_controls"]
    temporal = controls["temporal_sensitivity"]
    group = temporal["parameters"][parameter]
    if mode in ("trend", "trend_tv"):
        assert temporal["parameters"]["trend_lookback"]["values"] == list(range(1, 37))
    if mode != "trend":
        assert temporal["parameters"]["tv_lookback"]["values"] == list(range(1, 25))
        assert len(temporal["parameters"]["tv_target"]["values"]) == 6
    assert len(temporal["windows"]["5"]) == 16
    assert len(temporal["windows"]["10"]) == 11
    assert len(temporal["windows"]["20"]) == 1

    candidate = deepcopy(p.control_config)
    if parameter == "trend_lookback":
        candidate["trend"]["asset_rules"]["1"]["lookback_months"] = value
    else:
        name = "lookback_months" if parameter == "tv_lookback" else "target_annual"
        candidate["downside_vol"][name] = value
    varied = compare_controls(replace(p, control_config=candidate), USER)["controlled"]
    i = next(i for i, item in enumerate(group["values"]) if item == pytest.approx(value))
    for j, start in enumerate((0, 12, 24)):
        stop = start + 60
        assert temporal["windows"]["5"][j] == {
            "start": str(p.returns.index[start]),
            "end": str(p.returns.index[stop - 1]),
        }
        for side in ("net", "gross"):
            base = window_stats(controls["baseline"], side, p.risk_free_returns, start, stop)
            active = window_stats(varied, side, p.risk_free_returns, start, stop)
            actual = {k: v[i] for k, v in group["horizons"]["5"][j][side].items()}
            assert actual == pytest.approx(
                {
                    "cagr_delta": 100 * (active["cagr"] - base["cagr"]),
                    "volatility_reduction": 100 * (1 - active["vol"] / base["vol"]),
                    "drawdown_reduction": 100 * (1 - active["dd"] / base["dd"]),
                    "sharpe_delta": active["sharpe"] - base["sharpe"],
                },
                abs=1e-9,
            )


def test_drawdown_peak_resets_at_the_window_open_and_zero_risk_has_no_ratio():
    months = pd.period_range("2003-03", periods=85, freq="M")
    passive = np.full(len(months), 0.01)
    managed = passive.copy()
    passive[10:13] = [0.30, -0.20, -0.05]
    managed[10:13] = [0.30, -0.20, -0.025]
    baseline = {"net_returns": passive, "gross_returns": passive}
    paths = {"trend_lookback": ([10], np.broadcast_to(managed, (2, 1, len(months))))}
    result = _temporal_sensitivity(months, np.zeros(len(months)), baseline, paths)
    cells = result["parameters"]["trend_lookback"]["horizons"]["5"]
    assert cells[1]["net"]["drawdown_reduction"] == pytest.approx([50])
    assert cells[2]["net"] == {
        "cagr_delta": [0],
        "drawdown_reduction": [None],
        "volatility_reduction": [None],
        "sharpe_delta": [None],
    }
    assert result["windows"]["10"] == []

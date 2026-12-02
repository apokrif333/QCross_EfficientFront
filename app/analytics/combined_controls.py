"""Trend and downside targets on the same completed monthly observations."""

from dataclasses import dataclass

import numpy as np

from app.analytics.control_cache import indices_hash
from app.analytics.portfolio_controls import (
    TREND_LOOKBACKS,
    TV_TRADING_THRESHOLD,
    DownsideTarget,
    _log_prices,
    _trend_weights,
    blend_satellite_targets,
    capture_temporal_paths,
    control_inputs,
    downside_target_paths,
    gate_asset_exposure,
    trend_states,
)
from app.analytics.portfolio_simulator import (
    TARGET_PATH_METRICS,
    TARGET_PATH_RATIO_METRICS,
    simulate_target_paths,
)
from app.analytics.provenance import panel_provenance

DEFAULT_RULE = {"indicator": "momentum", "lookback_months": 10}
SIDES = ("net", "gross")
STRATEGIES = ("passive", "trend", "downside_vol", "trend_tv")
PERFORMANCE = {
    "cagr": "annualized_cagr",
    "volatility": "annualized_volatility",
    "drawdown": "maximum_drawdown",
    "sharpe": "historical_sharpe_ratio",
    "sortino": "sortino_ratio",
    "calmar": "calmar_ratio",
}
COSTS = ("annualized_commissions", "annualized_capital_gains_tax", "annualized_total_costs")


def combined_rules(config, base, assets):
    overrides = config["trend"]["asset_rules"]
    return {
        asset: overrides.get(asset, DEFAULT_RULE)
        for asset, weight in zip(assets, base, strict=True)
        if weight > 0
    }


def _rolling_asset_downside(values, period):
    downside = np.zeros_like(values, dtype=float)
    if period <= len(values):
        windows = np.lib.stride_tricks.sliding_window_view(
            np.minimum(values, 0) ** 2, period, axis=0
        )
        downside[period - 1 :] = np.sqrt(12 * windows.mean(-1))
    return downside


def _rolling_sleeve_downside(values, strategic_sleeve, period):
    downside = np.zeros(values.shape[:-1])
    if period <= len(values):
        mass = strategic_sleeve.sum(-1, keepdims=True)
        risky = np.divide(
            strategic_sleeve, mass, out=np.zeros_like(strategic_sleeve, dtype=float), where=mass > 0
        )
        windows = np.lib.stride_tricks.sliding_window_view(values, period, axis=0)
        sleeve_returns = np.einsum("...al,...a->...l", windows, risky[period - 1 :])
        downside[period - 1 :] = np.sqrt(12 * (np.minimum(sleeve_returns, 0) ** 2).mean(-1))
    return downside


def combined_weights(base, hedge, active, alpha, destination):
    desired = base * active * alpha
    released = (base - desired).sum(-1, keepdims=True)
    if destination == "remaining":
        eligible = base * active * (alpha == 1)
        mass = eligible.sum(-1, keepdims=True)
        shares = np.divide(eligible, mass, out=np.zeros_like(desired), where=mass > 0)
        to_hedge = released * (mass == 0)
        return desired + released * shares + to_hedge * hedge, to_hedge
    return desired + released * hedge, released


@dataclass
class CombinedSignals:
    weights: np.ndarray
    active: np.ndarray
    raw: np.ndarray
    applied: np.ndarray
    downside: np.ndarray
    hedge: np.ndarray


def _raw_exposure(values, base, active, target, period, per_asset, downside=None):
    if downside is None:
        downside = (
            _rolling_asset_downside(values, period)
            if per_asset
            else _rolling_sleeve_downside(values, base * active, period)
        )
    raw = np.divide(target, downside, out=np.ones_like(downside), where=downside > target)
    return (raw if per_asset else np.broadcast_to(raw[..., None], active.shape)), downside


def _applied_exposure(raw, active, per_asset, threshold):
    if per_asset:
        return gate_asset_exposure(raw, active, threshold)
    steps = DownsideTarget.EXPOSURE_STEPS
    return np.floor(raw * steps + 0.5 + 1e-12) / steps


def combined_targets(
    values, base, hedge, active, tv, destination, *, threshold=TV_TRADING_THRESHOLD
):
    per_asset = tv.get("tv_mode") == "per_asset"
    raw, downside = _raw_exposure(
        values, base, active, tv["target_annual"], tv["lookback_months"], per_asset
    )
    applied = _applied_exposure(raw, active, per_asset, threshold)
    weights, hedge_fraction = combined_weights(base, hedge, active, applied, destination)
    return CombinedSignals(weights, active, raw, applied, downside, hedge_fraction[..., 0])


class CombinedTarget:
    def __init__(self, config, base, hedge, assets, nominal):
        self.rules = combined_rules(config, base, assets)
        self.assets = [(i, a) for i, a in enumerate(assets) if a in self.rules]
        self.tv = config["downside_vol"]
        self.per_asset = self.tv.get("tv_mode") == "per_asset"
        active = trend_states(_log_prices(nominal), assets, self.rules)
        self.path = combined_targets(
            nominal,
            base,
            hedge,
            active,
            self.tv,
            config["trend"]["destination"],
            threshold=config.get("trading_threshold", TV_TRADING_THRESHOLD),
        )
        self.diagnostics = {}

    def __call__(self, state):
        m = state.elapsed_months - 1
        p = self.path
        warmup = state.elapsed_months < self.tv["lookback_months"]
        self.diagnostics = {
            "signals": {
                a: {
                    "active": bool(p.active[m, i]),
                    "warmup": self.rules[a]["indicator"] != "disabled"
                    and state.elapsed_months < self.rules[a]["lookback_months"],
                }
                for i, a in self.assets
            },
            "hedge_allocation": float(p.hedge[m]),
            "alpha": 1 - float(p.hedge[m]),
            "tv_alpha": None if self.per_asset else float(p.applied[m, 0]),
            "warmup": warmup,
            "target_downside_volatility": self.tv["target_annual"],
            "downside_volatility": None if self.per_asset or warmup else float(p.downside[m]),
            "asset_signals": {
                a: {
                    "alpha": float(p.applied[m, i]),
                    "raw_alpha": float(p.raw[m, i]),
                    "downside_volatility": (
                        float(p.downside[m, i]) if self.per_asset and not warmup else None
                    ),
                }
                for i, a in self.assets
            },
        }
        return p.weights[m]


def _simulate_paths(values, base, targets, rf, options, *, include_monthly=False):
    metrics = simulate_target_paths(
        values,
        base,
        targets,
        risk_free=rf,
        include_turnover=True,
        include_monthly=include_monthly,
        **options,
    )
    keys = (*TARGET_PATH_METRICS, *TARGET_PATH_RATIO_METRICS, "annualized_turnover")
    if include_monthly:
        keys += ("net_returns", "gross_returns")
    return dict(
        zip(
            keys,
            metrics,
            strict=True,
        )
    )


def _finite(value):
    return float(value) if value is not None and np.isfinite(value) else None


def _vector_metrics(metrics, index):
    result = {}
    for side in SIDES:
        values = {
            key: _finite(metrics[f"{side}_{key}"][index]) for key in PERFORMANCE if key != "calmar"
        }
        dd, cagr = values["drawdown"], values["cagr"]
        values["calmar"] = _finite(cagr / dd) if cagr is not None and dd else None
        values["annualized_turnover"] = _finite(metrics["annualized_turnover"][index])
        if side == "net":
            values.update({k: _finite(metrics[k][index]) for k in COSTS})
        result[side] = values
    return result


def _scalar_metrics(path):
    return {
        side: {
            **{k: _finite(path[side][v]) for k, v in PERFORMANCE.items()},
            "annualized_turnover": _finite(path["annualized_turnover"]),
            **({k: _finite(path[k]) for k in COSTS} if side == "net" else {}),
        }
        for side in SIDES
    }


def _standalone_tv(tv, destination):
    if tv.get("tv_mode") == "per_asset":
        return f"per_asset_{destination}", tv["target_annual"], tv["lookback_months"]
    return "portfolio", tv["target_annual"], tv["lookback_months"]


def comparison_row(config, values, nominal, base, hedge, rf, options, baseline, controlled, active):
    destination = config["trend"]["destination"]
    trend, _ = _trend_weights(base, hedge, active, destination)
    tv = downside_target_paths(
        nominal, base, hedge, [_standalone_tv(config["downside_vol"], destination)]
    )[:, 0]
    targets = blend_satellite_targets(
        base, np.stack((trend, tv), axis=1), config.get("satellite_share", 1)
    )
    metrics = _simulate_paths(values[:, None, :], base, targets, rf, options)
    return {
        "passive": _scalar_metrics(baseline),
        "trend": _vector_metrics(metrics, 0),
        "downside_vol": _vector_metrics(metrics, 1),
        "trend_tv": _scalar_metrics(controlled),
    }


def _distribution(values):
    values = np.asarray([x for x in values if x is not None and np.isfinite(x)], dtype=float)
    if not values.size:
        return {"mean": None, "median": None, "p5": None, "p95": None, "count": 0}
    p5, median, p95 = np.quantile(values, (0.05, 0.5, 0.95))
    return {
        "mean": float(values.mean()),
        "median": float(median),
        "p5": float(p5),
        "p95": float(p95),
        "count": len(values),
    }


def summarize_comparison(rows, *, requested, fingerprint=None):
    """Matched combined-minus-standalone differences and joint risk/return frequencies."""
    comparisons = {}
    for name in ("passive", "trend", "downside_vol"):
        pairs = [(r["trend_tv"]["net"], r[name]["net"]) for r in rows]
        deltas = {}
        for metric in (*PERFORMANCE, *COSTS, "annualized_turnover"):
            diff = [
                a[metric] - b[metric]
                for a, b in pairs
                if a[metric] is not None and b[metric] is not None
            ]
            wins = (
                sum(x < -1e-12 for x in diff)
                if metric in ("volatility", "drawdown", *COSTS, "annualized_turnover")
                else sum(x > 1e-12 for x in diff)
            )
            deltas[metric] = {**_distribution(diff), "wins": wins}
        joint = [
            (
                a["cagr"] - b["cagr"],
                a["volatility"] - b["volatility"],
                a["drawdown"] - b["drawdown"],
            )
            for a, b in pairs
            if all(x[k] is not None for x in (a, b) for k in ("cagr", "volatility", "drawdown"))
        ]
        comparisons[name] = {
            "differences": deltas,
            "joint_count": len(joint),
            "cagr_preserved_lower_volatility": sum(c >= -1e-12 and v < -1e-12 for c, v, _ in joint),
            "cagr_preserved_lower_drawdown": sum(c >= -1e-12 and d < -1e-12 for c, _, d in joint),
            "lower_volatility_and_drawdown": sum(v < -1e-12 and d < -1e-12 for _, v, d in joint),
            "cagr_loss_when_risk_falls": _distribution(
                [-c for c, v, d in joint if c < -1e-12 and (v < -1e-12 or d < -1e-12)]
            ),
        }
    return {
        "requested": requested,
        "valid": len(rows),
        "validation_sample_fingerprint": fingerprint,
        "strategies": {
            name: {
                side: {
                    key: _distribution([r[name][side][key] for r in rows])
                    for key in (
                        *PERFORMANCE,
                        "annualized_turnover",
                        *(COSTS if side == "net" else ()),
                    )
                }
                for side in SIDES
            }
            for name in STRATEGIES
        },
        "comparisons": comparisons,
    }


def _sensitivity_targets(signals, base, hedge, assets, rules, config, parameter_points):
    prices = _log_prices(signals)
    active = trend_states(prices, assets, rules)
    tv = config["downside_vol"]
    target, period = tv["target_annual"], tv["lookback_months"]
    per_asset = tv.get("tv_mode") == "per_asset"
    downside = _rolling_asset_downside(signals, period) if per_asset else None
    shape = (*signals.shape[:-1], len(parameter_points), len(base))
    raw = np.empty(shape)
    grid_active = np.empty(shape, dtype=bool)
    for i, (parameter, value) in enumerate(parameter_points):
        varied_active = active
        if parameter == "trend_lookback":
            varied_active = trend_states(
                prices, assets, {a: {**rule, "lookback_months": value} for a, rule in rules.items()}
            )
        grid_active[..., i, :] = varied_active
        raw[..., i, :], _ = _raw_exposure(
            signals,
            base,
            varied_active,
            value if parameter == "tv_target" else target,
            value if parameter == "tv_lookback" else period,
            per_asset,
            None if parameter == "tv_lookback" else downside,
        )
    applied = _applied_exposure(
        raw, grid_active, per_asset, config.get("trading_threshold", TV_TRADING_THRESHOLD)
    )
    return combined_weights(base, hedge, grid_active, applied, config["trend"]["destination"])[0]


def combined_sensitivity(panel, user_weights, *, sample_indices=None, temporal_paths=None):
    values, nominal, base, hedge, rf, assets = control_inputs(panel, user_weights)
    config = panel.control_config
    rules = combined_rules(config, base, assets)
    tv = config["downside_vol"]
    target = tv["target_annual"]
    levels = sorted({min(10.0, target * scale) for scale in (0.5, 0.75, 1, 1.25, 1.5, 2)} - {0.0})
    parameter_points = []
    if any(r["indicator"] != "disabled" for r in rules.values()):
        parameter_points.extend(("trend_lookback", n) for n in TREND_LOOKBACKS)
    parameter_points.extend(("tv_lookback", n) for n in range(1, 25))
    parameter_points.extend(("tv_target", level) for level in levels)
    synthetic = sample_indices is not None
    capture = not synthetic and temporal_paths is not None
    indices = np.asarray(sample_indices) if synthetic else np.arange(len(values))[None, :]
    samples = []
    batch_size = max(
        1, min(64, 1_000_000 // (indices.shape[1] * len(parameter_points) * len(base)))
    )
    for start in range(0, len(indices), batch_size):
        batch = indices[start : start + batch_size]
        path = values[batch].swapaxes(0, 1)
        signals = path if nominal is values else nominal[batch].swapaxes(0, 1)
        targets = _sensitivity_targets(
            signals, base, hedge, assets, rules, config, parameter_points
        )
        targets = blend_satellite_targets(base, targets, config.get("satellite_share", 1))
        settings = dict(
            panel.path_options(batch, synthetic=synthetic) if synthetic else panel.path_options()
        )
        if "inflation_factors" in settings:
            factors = settings["inflation_factors"]
            settings["inflation_factors"] = (
                factors.T[..., None, None] if synthetic else factors[:, None, None, None]
            )
        metrics = _simulate_paths(
            path[..., None, :],
            base,
            targets,
            rf[batch][:, None, :],
            settings,
            include_monthly=capture,
        )
        if capture:
            monthly = np.stack([metrics.pop(key) for key in ("net_returns", "gross_returns")])
            points = [(key, value, i) for i, (key, value) in enumerate(parameter_points)]
            capture_temporal_paths(temporal_paths, points, monthly[:, 0])
        samples.append(metrics)
    values_by_metric = {k: np.concatenate([s[k] for s in samples]) for k in samples[0]}
    median = {
        k: np.array([_distribution(v[:, i].tolist())["median"] for i in range(v.shape[1])])
        for k, v in values_by_metric.items()
    }
    # Calmar is formed per scenario before taking its median.
    points = []
    for i, (parameter, value) in enumerate(parameter_points):
        point = {"parameter": parameter, "value": value, **_vector_metrics(median, i)}
        for side in SIDES:
            cagr = values_by_metric[f"{side}_cagr"][:, i]
            dd = values_by_metric[f"{side}_drawdown"][:, i]
            ratios = np.divide(cagr, dd, out=np.full_like(cagr, np.nan), where=dd > 0)
            point[side]["calmar"] = _distribution([_finite(v) for v in ratios])["median"]
        points.append(point)
    return {
        "scope": "bootstrap_validation" if synthetic else "historical",
        "iterations": len(indices),
        "validation_sample_fingerprint": indices_hash(indices) if synthetic else None,
        "points": points,
    }


def analyze_bootstrap_combined_sensitivity(panel, *, user_weights, _sample_indices):
    return {
        "combined_sensitivity": combined_sensitivity(
            panel, user_weights, sample_indices=_sample_indices
        ),
        "reproducibility": panel_provenance(panel),
    }

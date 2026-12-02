"""Sequential user-sleeve controls, independent of optimizer moments."""

import hashlib
import math
from collections import deque

import numpy as np

from app.analytics.models import TAX_METHODOLOGY, AnalyticsError
from app.analytics.portfolio_simulator import (
    COST_METRICS,
    TARGET_PATH_METRICS,
    TARGET_PATH_RATIO_METRICS,
    TRADING_METRICS,
    _return_risk_statistics,
    _risk_adjusted_ratios,
    allocation,
    simulate_portfolio,
    simulate_target_paths,
)
from app.analytics.provenance import panel_provenance

TREND_LOOKBACKS = range(1, 37)
DOWNSIDE_STRATEGIES = ("portfolio", "per_asset_hedge", "per_asset_remaining")
TV_TRADING_THRESHOLD = 0.1


def _accept_asset_exposure(raw, accepted, threshold, *, entry=False):
    changed = np.abs(raw - accepted) >= threshold - 1e-12
    return np.where(entry | changed, raw, accepted)


def gate_asset_exposure(raw, active=None, threshold=TV_TRADING_THRESHOLD):
    """Carry the last accepted exposure along each path, restarting on a trend entry."""
    applied = np.empty_like(raw)
    accepted = np.ones(raw.shape[1:], dtype=raw.dtype)
    if active is None:
        for m, candidate in enumerate(raw):
            accepted = _accept_asset_exposure(candidate, accepted, threshold)
            applied[m] = accepted
    else:
        previous_active = np.ones(active.shape[1:], dtype=bool)
        for m, (candidate, trend) in enumerate(zip(raw, active, strict=True)):
            accepted = _accept_asset_exposure(
                candidate, accepted, threshold, entry=trend & ~previous_active
            )
            applied[m] = accepted
            previous_active = trend
    return applied


def _raw_asset_exposure(downside, target):
    return np.divide(target, downside, out=np.ones_like(downside), where=downside > target)


def _sma_active(window):
    peak = window.max(axis=-1)
    return np.exp(window[..., -1] - peak) >= np.exp(window - peak[..., None]).mean(axis=-1)


def _log_prices(values):
    with np.errstate(divide="ignore"):
        return np.concatenate((np.zeros_like(values[:1]), np.cumsum(np.log1p(values), axis=0)))


def trend_states(prices, assets, rules):
    """End-of-month trend states, using the same TRI and warm-up as TrendTarget."""
    active = np.ones(prices[1:].shape, dtype=bool)
    for i, asset in enumerate(assets):
        rule = rules.get(asset)
        if not rule or rule["indicator"] == "disabled":
            continue
        period = rule.get("lookback_months", 12)
        if period >= len(prices):
            continue
        price = prices[..., i]
        current = price[period:]
        if rule["indicator"] == "momentum":
            enabled = current >= price[:-period]
        else:
            windows = np.lib.stride_tricks.sliding_window_view(price[1:], period, axis=0)
            with np.errstate(invalid="ignore"):
                enabled = _sma_active(windows)
        active[period - 1 :, ..., i] = np.isfinite(current) & enabled
    return active


def _trend_weights(base, hedge, active, destination):
    kept = base * active
    mass = kept.sum(axis=-1, keepdims=True)
    if destination == "remaining":
        use_hedge = mass <= 0
        desired = np.divide(kept, mass, out=np.zeros_like(kept, dtype=float), where=~use_hedge)
        return desired + use_hedge * hedge, use_hedge
    hedge_fraction = np.maximum(0.0, 1 - mass)
    return kept + hedge_fraction * hedge, hedge_fraction


class DownsideTarget:
    EXPOSURE_STEPS = 10

    def __init__(self, base, hedge, target, lookback):
        self.base, self.hedge = base, hedge
        self.target, self.lookback = target, lookback
        self.history = []
        self.diagnostics = {}

    def __call__(self, state):
        self.history.append(float(self.base @ state.asset_returns))
        ready = len(self.history) >= self.lookback
        downside = (
            float(np.sqrt(12 * np.mean(np.minimum(self.history[-self.lookback :], 0) ** 2)))
            if ready
            else None
        )
        raw_alpha = min(1.0, self.target / downside) if downside else 1.0
        raw_step = raw_alpha * self.EXPOSURE_STEPS
        # Round halfway up, allowing for floating-point error in the volatility ratio.
        alpha = math.floor(raw_step + 0.5 + 1e-12) / self.EXPOSURE_STEPS
        self.diagnostics = {
            "alpha": alpha,
            "raw_alpha": raw_alpha,
            "downside_volatility": downside,
            "hedge_allocation": 1 - alpha,
            "warmup": not ready,
            "target_downside_volatility": self.target,
        }
        return alpha * self.base + (1 - alpha) * self.hedge


def _per_asset_weights(base, hedge, alpha, destination):
    desired = base * alpha
    released = (base * (1 - alpha)).sum(axis=-1, keepdims=True)
    if destination == "remaining":
        recipient_weights = base * (alpha == 1)
        recipient_total = recipient_weights.sum(axis=-1, keepdims=True)
        shares = np.divide(
            recipient_weights,
            recipient_total,
            out=np.zeros_like(desired),
            where=recipient_total > 0,
        )
        use_hedge = recipient_total == 0
        return desired + released * (shares + use_hedge * hedge), released * use_hedge
    return desired + released * hedge, released


class PerAssetDownsideTarget:
    def __init__(self, base, hedge, assets, target, lookback, destination):
        self.base = allocation(base, len(base))
        self.hedge = allocation(hedge, len(base))
        self.assets = [asset for asset, weight in zip(assets, base, strict=True) if weight > 0]
        self.included = self.base > 0
        self.target, self.destination = target, destination
        self.history = deque(maxlen=lookback)
        self.alpha = np.ones_like(self.base)
        self.diagnostics = {}

    def __call__(self, state):
        self.history.append(np.minimum(state.asset_returns, 0) ** 2)
        ready = len(self.history) == self.history.maxlen
        downside = (
            np.sqrt(12 * np.mean(self.history, axis=0)) if ready else np.zeros_like(self.base)
        )
        raw = _raw_asset_exposure(downside, self.target)
        self.alpha = _accept_asset_exposure(raw, self.alpha, TV_TRADING_THRESHOLD)
        desired, hedge = _per_asset_weights(self.base, self.hedge, self.alpha, self.destination)
        self.diagnostics = {
            "alpha": 1 - float(hedge[0]),
            "hedge_allocation": float(hedge[0]),
            "warmup": not ready,
            "target_downside_volatility": self.target,
            "asset_signals": {
                asset: {
                    "downside_volatility": float(dv) if ready else None,
                    "alpha": float(applied),
                    "raw_alpha": float(candidate),
                }
                for asset, dv, applied, candidate in zip(
                    self.assets,
                    downside[self.included],
                    self.alpha[self.included],
                    raw[self.included],
                    strict=True,
                )
            },
        }
        return desired


class TrendTarget:
    def __init__(self, base, hedge, assets, rules, destination):
        self.base, self.hedge, self.assets = base, hedge, assets
        self.rules, self.destination = rules, destination
        self.prices = [np.zeros(len(base))]  # log TRI, initial capital index included
        self.previous_active = np.ones(len(base), dtype=bool)
        self.diagnostics = {}

    def __call__(self, state):
        with np.errstate(divide="ignore"):
            self.prices.append(self.prices[-1] + np.log1p(state.asset_returns))
        active = np.ones(len(self.base), dtype=bool)
        signals = {}
        for i, asset in enumerate(self.assets):
            rule = self.rules.get(asset, {"indicator": "disabled"})
            indicator = rule["indicator"]
            lookback = rule.get("lookback_months", 12)
            ready = len(self.prices) - 1 >= lookback
            if indicator != "disabled" and ready:
                current = self.prices[-1][i]
                if not np.isfinite(current):
                    active[i] = False
                elif indicator == "momentum":
                    active[i] = current >= self.prices[-1 - lookback][i]
                else:
                    window = np.array(self.prices[-lookback:])[:, i]
                    # Scale the whole window; avoids overflow of long-run TRI.
                    active[i] = _sma_active(window)
            signals[asset] = {
                "active": bool(active[i]),
                "warmup": indicator != "disabled" and not ready,
            }
        desired, hedge_allocation = _trend_weights(self.base, self.hedge, active, self.destination)
        hedge_fraction = float(hedge_allocation[0])
        self.diagnostics = {
            "signals": signals,
            "active_assets": [
                a
                for a, i in zip(self.assets, range(len(active)), strict=True)
                if active[i] and self.base[i] > 0
            ],
            "alpha": 1 - hedge_fraction,
            "hedge_allocation": hedge_fraction,
            "entries": [
                a for i, a in enumerate(self.assets) if active[i] and not self.previous_active[i]
            ],
            "exits": [
                a for i, a in enumerate(self.assets) if not active[i] and self.previous_active[i]
            ],
        }
        self.previous_active = active.copy()
        return desired


def control_inputs(panel, user_weights, indices=None):
    if not user_weights or panel.control_returns is None:
        raise AnalyticsError("Portfolio controls require explicit weights and aligned hedge data.")
    frame = panel.control_returns
    signal_frame = panel.control_signal_returns if panel.return_basis == "real" else None
    if panel.return_basis == "real" and (
        signal_frame is None
        or not signal_frame.index.equals(frame.index)
        or not signal_frame.columns.equals(frame.columns)
    ):
        raise AnalyticsError("Real portfolio controls require aligned nominal signal returns.")
    values = frame.to_numpy()
    signal_values = values if signal_frame is None else signal_frame.to_numpy()
    base = np.array([user_weights.get(a, 0) for a in frame.columns])
    hedge = np.array([panel.control_config["hedge_weights"].get(a, 0) for a in frame.columns])
    rf = panel.risk_free_returns
    if rf is None:
        rate = panel.reference_metadata.get("fixed_annual_rate", 0.03)
        rf = np.full(len(frame), (1 + rate) ** (1 / 12) - 1)
    if indices is not None:
        rf = rf[indices]
        sampled = values[indices]
        signal_values = sampled if signal_values is values else signal_values[indices]
        values = sampled
    return values, signal_values, base, hedge, rf, list(frame.columns)


def blend_satellite_targets(base, managed, share):
    """Blend aggregate targets after signals and redistribution, before execution."""
    if share == 1:
        return managed
    if share == 0:
        return np.broadcast_to(base, managed.shape)
    return base + share * (managed - base)


class SatelliteTarget:
    def __init__(self, provider, base, share):
        self.provider, self.base, self.share = provider, base, share
        self.diagnostics = {}

    def __call__(self, state):
        managed = self.provider(state)
        self.diagnostics = self.provider.diagnostics.copy()
        hedge = self.diagnostics["hedge_allocation"] * self.share
        self.diagnostics.update(
            satellite_alpha=self.diagnostics["alpha"], hedge_allocation=hedge, alpha=1 - hedge
        )
        return blend_satellite_targets(self.base, managed, self.share)


def control_target(config, base, hedge, assets, nominal=None):
    share = config.get("satellite_share", 1)
    if share == 0:
        return None
    provider = _managed_target(config, base, hedge, assets, nominal)
    return provider if share == 1 else SatelliteTarget(provider, base, share)


def _managed_target(config, base, hedge, assets, nominal):
    if config["mode"] == "trend_tv":
        from app.analytics.combined_controls import CombinedTarget

        return CombinedTarget(config, base, hedge, assets, nominal)
    if config["mode"] == "downside_vol":
        params = config["downside_vol"]
        target, lookback = params["target_annual"], params["lookback_months"]
        if params.get("tv_mode", "portfolio") == "per_asset":
            return PerAssetDownsideTarget(
                base, hedge, assets, target, lookback, params.get("destination", "hedge")
            )
        return DownsideTarget(base, hedge, target, lookback)
    params = config["trend"]
    return TrendTarget(base, hedge, assets, params["asset_rules"], params["destination"])


def compare_controls(
    panel,
    user_weights,
    indices=None,
    *,
    record_history=True,
    policy=None,
    include_wealth=False,
    sampled_risk_free=None,
    synthetic=False,
    calendar_start=0,
):
    if not panel.controls_enabled:
        return None
    values, signal_values, base, hedge, rf, assets = control_inputs(panel, user_weights, indices)
    if sampled_risk_free is not None:
        rf = sampled_risk_free
    settings = {
        **panel.path_options(indices, synthetic=synthetic, calendar_start=calendar_start),
        "record_history": record_history,
        "policy": policy,
    }
    provider = control_target(panel.control_config, base, hedge, assets, signal_values)
    baseline = simulate_portfolio(values, base, rf, **settings)
    controlled = simulate_portfolio(
        values, base, rf, target_provider=provider, signal_returns=signal_values, **settings
    )
    comparison = {}
    if panel.control_config["mode"] == "trend_tv" and record_history:
        from app.analytics.combined_controls import comparison_row

        managed_provider = provider.provider if isinstance(provider, SatelliteTarget) else provider
        try:
            comparison["strategy_metrics"] = comparison_row(
                panel.control_config,
                values,
                signal_values,
                base,
                hedge,
                rf,
                panel.path_options(indices, synthetic=synthetic, calendar_start=calendar_start),
                baseline,
                controlled,
                managed_provider.path.active,
            )
        except AnalyticsError as exc:
            comparison["strategy_comparison_error"] = str(exc)
    if not record_history:
        keys = ("net", "gross", "tax_insolvent", *TRADING_METRICS)
        baseline = {k: baseline[k] for k in keys}
        controlled_keys = (*keys, "net_wealth") if include_wealth else keys
        controlled = {k: controlled[k] for k in controlled_keys}
    return {
        "assets": assets,
        "config": panel.control_config,
        "signal_basis": "nominal",
        "baseline": baseline,
        "controlled": controlled,
        "interpretation": "Exposure scaling is not a guaranteed realized risk cap.",
        **comparison,
    }


def _enabled_trend_rules(rules, user_weights):
    return {
        asset: rule
        for asset, rule in rules.items()
        if user_weights.get(asset, 0) > 0 and rule["indicator"] != "disabled"
    }


def _bootstrap_trend_signals(values, assets, rules):
    """End-of-month signals for every generation and lookback on the same paths."""
    months, draws, _ = values.shape
    signals = np.ones((months, draws, len(TREND_LOOKBACKS), len(assets)), dtype=bool)
    with np.errstate(divide="ignore", invalid="ignore"):
        prices = np.concatenate((np.zeros_like(values[:1]), np.cumsum(np.log1p(values), axis=0)))
        for i, asset in enumerate(assets):
            if asset not in rules:
                continue
            price = prices[..., i]
            for period in TREND_LOOKBACKS:
                if period > months:
                    break
                current = price[period:]
                if rules[asset]["indicator"] == "momentum":
                    active = current >= price[:-period]
                else:
                    window = np.lib.stride_tricks.sliding_window_view(price[1:], period, axis=0)
                    active = _sma_active(window)
                signals[period - 1 :, :, period - 1, i] = np.isfinite(current) & active
    return signals


def has_enabled_trend_rules(panel, user_weights):
    return (
        panel.controls_enabled
        and panel.control_config.get("mode") == "trend"
        and bool(user_weights)
        and bool(_enabled_trend_rules(panel.control_config["trend"]["asset_rules"], user_weights))
    )


def downside_target_paths(signal_paths, base, hedge, candidates):
    """Build month-end targets for all settings on the same nominal paths."""
    squared = np.minimum(signal_paths, 0) ** 2
    portfolio_squared = np.minimum(signal_paths @ base, 0) ** 2
    paths = np.broadcast_to(base, (*signal_paths.shape[:-1], len(candidates), len(base))).copy()
    asset_candidates = [
        (i, target, lookback, strategy.removeprefix("per_asset_"))
        for i, (strategy, target, lookback) in enumerate(candidates)
        if strategy.startswith("per_asset_")
    ]
    raw_assets = np.ones((*signal_paths.shape[:-1], len(asset_candidates), len(base)))
    for lookback in {lookback for _, _, lookback in candidates if lookback is not None}:
        if lookback > len(signal_paths):
            continue
        portfolio_downside = np.sqrt(
            12
            * np.lib.stride_tricks.sliding_window_view(portfolio_squared, lookback, axis=0).mean(-1)
        )
        for i, (strategy, target, period) in enumerate(candidates):
            if period == lookback and strategy == "portfolio":
                raw = np.divide(
                    target,
                    portfolio_downside,
                    out=np.ones_like(portfolio_downside),
                    where=portfolio_downside > target,
                )
                steps = DownsideTarget.EXPOSURE_STEPS
                alpha = (np.floor(raw * steps + 0.5 + 1e-12) / steps)[..., None]
                paths[lookback - 1 :, ..., i, :] = alpha * base + (1 - alpha) * hedge
        if any(period == lookback for _, _, period, _ in asset_candidates):
            asset_downside = np.sqrt(
                12 * np.lib.stride_tricks.sliding_window_view(squared, lookback, axis=0).mean(-1)
            )
            for j, (_, target, period, _) in enumerate(asset_candidates):
                if period == lookback:
                    raw_assets[lookback - 1 :, ..., j, :] = _raw_asset_exposure(
                        asset_downside, target
                    )
    if asset_candidates:
        applied = gate_asset_exposure(raw_assets)
        for j, (i, _, _, destination) in enumerate(asset_candidates):
            paths[..., i, :], _ = _per_asset_weights(base, hedge, applied[..., j, :], destination)
    return paths


def controlled_train_volatilities(panel, user_weights, indices, *, calendar_start):
    """Evaluate one Train fold across draws sharing its calendar, each with its own history."""
    values, signals, base, hedge, _, assets = control_inputs(panel, user_weights)
    config = panel.control_config
    sampled = values[indices].swapaxes(0, 1)
    nominal = sampled if signals is values else signals[indices].swapaxes(0, 1)
    if config["mode"] == "trend":
        trend = config["trend"]
        active = trend_states(_log_prices(nominal), assets, trend["asset_rules"])
        targets, _ = _trend_weights(base, hedge, active, trend["destination"])
    elif config["mode"] == "trend_tv":
        from app.analytics.combined_controls import combined_rules, combined_targets

        active = trend_states(_log_prices(nominal), assets, combined_rules(config, base, assets))
        targets = combined_targets(
            nominal,
            base,
            hedge,
            active,
            config["downside_vol"],
            config["trend"]["destination"],
            threshold=config.get("trading_threshold", TV_TRADING_THRESHOLD),
        ).weights
    else:
        params = config["downside_vol"]
        strategy = (
            f"per_asset_{params.get('destination', 'hedge')}"
            if params.get("tv_mode") == "per_asset"
            else "portfolio"
        )
        targets = downside_target_paths(
            nominal, base, hedge, [(strategy, params["target_annual"], params["lookback_months"])]
        )[..., 0, :]
    options = dict(panel.path_options(indices, synthetic=True, calendar_start=calendar_start))
    if "inflation_factors" in options:
        options["inflation_factors"] = options["inflation_factors"].T[..., None]
    targets = blend_satellite_targets(base, targets, config.get("satellite_share", 1))
    metrics = simulate_target_paths(sampled, base, targets, **options)
    return metrics[TARGET_PATH_METRICS.index("net_volatility")]


def downside_sensitivity(
    panel, user_weights, *, sample_indices=None, optimized=None, temporal_paths=None
):
    """Sweep shared controls, varying one parameter at a time around the request."""
    values, signal_values, base, hedge, _, _ = control_inputs(panel, user_weights)
    params = panel.control_config["downside_vol"]
    target, lookback = params["target_annual"], params["lookback_months"]
    levels = sorted({min(10.0, target * scale) for scale in (0.5, 0.75, 1, 1.25, 1.5, 2)})
    parameters = [(target, period) for period in range(1, 25)]
    parameters.extend((level, lookback) for level in levels if level > 0 and level != target)
    candidates = [("passive", None, None)] + [
        (strategy, level, period)
        for strategy in DOWNSIDE_STRATEGIES
        for level, period in parameters
    ]
    synthetic = sample_indices is not None
    capture = not synthetic and temporal_paths is not None
    indices = np.asarray(sample_indices) if synthetic else np.arange(len(values))[None, :]
    fingerprint = hashlib.sha256(indices.astype("<i8").tobytes()).hexdigest() if synthetic else None
    summaries = []
    batch_size = max(1, min(64, 1_000_000 // (indices.shape[1] * len(candidates) * len(base))))
    for start in range(0, len(indices), batch_size):
        batch = indices[start : start + batch_size]
        paths = values[batch].swapaxes(0, 1)
        signals = paths if signal_values is values else signal_values[batch].swapaxes(0, 1)
        targets = blend_satellite_targets(
            base,
            downside_target_paths(signals, base, hedge, candidates),
            panel.control_config.get("satellite_share", 1),
        )
        settings = dict(panel.path_options(batch if synthetic else None, synthetic=synthetic))
        if "inflation_factors" in settings:
            factors = settings["inflation_factors"]
            settings["inflation_factors"] = (
                factors.reshape(len(values), 1, 1, 1)
                if not synthetic
                else (factors.T[..., None, None])
            )
        metrics = simulate_target_paths(
            paths[..., None, :], base, targets, include_monthly=capture, **settings
        )
        if capture:
            strategy = (
                f"per_asset_{params.get('destination', 'hedge')}"
                if params.get("tv_mode") == "per_asset"
                else "portfolio"
            )
            points = []
            for i, (candidate, level, period) in enumerate(candidates):
                if candidate != strategy:
                    continue
                if level == target:
                    points.append(("tv_lookback", period, i))
                if period == lookback:
                    points.append(("tv_target", level, i))
            capture_temporal_paths(temporal_paths, points, np.stack(metrics[-2:])[:, 0])
            metrics = metrics[:-2]
        summaries.append(np.stack(metrics, axis=-1))
    samples = np.concatenate(summaries, axis=0)

    def stats(row):
        def median(key):
            series = row[:, TARGET_PATH_METRICS.index(key)]
            finite = series[np.isfinite(series)]
            return float(np.median(finite)) if len(finite) else None

        return {
            side: {
                "cagr": median(f"{side}_cagr"),
                "drawdown": median(f"{side}_drawdown"),
                "volatility": median(f"{side}_volatility"),
            }
            for side in ("net", "gross")
        }

    return {
        "scope": "bootstrap_validation" if synthetic else "historical",
        "iterations": len(indices),
        "validation_sample_fingerprint": fingerprint,
        "target_annual": target,
        "lookback_months": lookback,
        "passive": stats(samples[:, 0]),
        "optimized": optimized,
        "points": [
            {
                "strategy": strategy,
                "target_annual": target,
                "lookback_months": period,
                **stats(samples[:, i]),
            }
            for i, (strategy, target, period) in enumerate(candidates[1:], 1)
        ],
    }


def analyze_bootstrap_downside_sensitivity(panel, *, user_weights, _sample_indices, optimized):
    return {
        "downside_sensitivity": downside_sensitivity(
            panel, user_weights, sample_indices=_sample_indices, optimized=optimized
        ),
        "reproducibility": panel_provenance(panel),
    }


def downside_bootstrap_benchmark(result, objective):
    objectives = result["objectives"]
    objective = objective if objective in objectives else next(iter(objectives))
    benchmark = objectives[objective]
    keys = {
        "cagr": "annualized_cagr",
        "drawdown": "maximum_drawdown",
        "volatility": "annualized_volatility",
    }
    return {
        "objective": objective,
        **{
            side: {key: benchmark[field][metric]["median"] for key, metric in keys.items()}
            for side, field in (("net", "distributions"), ("gross", "gross_distributions"))
        },
    }


def _historical_downside_benchmark(result):
    portfolio = result.get("selected_portfolio") or result.get("original") or {}
    metrics = portfolio.get("metrics")
    if metrics is None:
        return None
    gross = metrics["gross_historical_metrics"]
    return {
        "net": {
            "cagr": metrics["historical_cagr"],
            "drawdown": metrics["historical_max_drawdown"],
            "volatility": metrics["historical_volatility"],
        },
        "gross": {
            "cagr": gross["annualized_cagr"],
            "drawdown": gross["maximum_drawdown"],
            "volatility": gross["annualized_volatility"],
        },
    }


def analyze_bootstrap_trend_sensitivity(panel, *, user_weights, _sample_indices):
    """Compare common lookbacks on the original Bootstrap draws."""
    if not has_enabled_trend_rules(panel, user_weights):
        raise AnalyticsError("No positive-weight assets with SMA or Momentum enabled.")
    sample_indices = _sample_indices
    fingerprint = hashlib.sha256()
    for indices in sample_indices:
        fingerprint.update(indices.astype("<i8").tobytes())
    trend = panel.control_config["trend"]
    rules = _enabled_trend_rules(trend["asset_rules"], user_weights)
    values, signal_values, base, hedge, rf, assets = control_inputs(panel, user_weights)
    asset_columns = {asset: assets.index(asset) for asset in rules}
    portfolios = {None: base}
    for asset, column in asset_columns.items():
        weights = np.zeros_like(base)
        weights[column] = 1
        portfolios[asset] = weights
    metric_order = TARGET_PATH_METRICS + TARGET_PATH_RATIO_METRICS
    results = {
        asset: np.empty((len(TREND_LOOKBACKS), len(sample_indices), len(metric_order)))
        for asset in portfolios
    }
    # Bound the temporary target arrays even for long histories.
    batch_size = max(1, min(64, 1_000_000 // (len(values) * len(TREND_LOOKBACKS) * len(assets))))
    for start in range(0, len(sample_indices), batch_size):
        stop = min(start + batch_size, len(sample_indices))
        indices = sample_indices[start:stop]
        paths = values[indices].transpose(1, 0, 2)
        signal_paths = (
            paths if signal_values is values else signal_values[indices].transpose(1, 0, 2)
        )
        signals = _bootstrap_trend_signals(signal_paths, assets, rules)
        settings = panel.path_options(indices, synthetic=True)
        if "inflation_factors" in settings:
            settings["inflation_factors"] = settings["inflation_factors"].T[..., None, None]
        for asset, weights in portfolios.items():
            included = (weights > 0) | (hedge > 0)
            active = signals[..., included]
            targets, _ = _trend_weights(
                weights[included], hedge[included], active, trend["destination"]
            )
            targets = blend_satellite_targets(
                weights[included], targets, panel.control_config.get("satellite_share", 1)
            )
            metrics = simulate_target_paths(
                paths[..., None, included],
                weights[included],
                targets,
                risk_free=rf[indices][:, None, :],
                **settings,
            )
            results[asset][:, start:stop] = np.stack(metrics, axis=-1).transpose(1, 0, 2)

    def export(samples):
        return np.where(np.isfinite(samples), samples, None).tolist()

    return {
        "trend_sensitivity": {
            "iterations": len(sample_indices),
            "validation_sample_fingerprint": fingerprint.hexdigest(),
            "commission_basis": "pretrade_nav",
            "tax_methodology": TAX_METHODOLOGY,
            "metric_order": metric_order,
            "portfolio": export(results[None]),
            "by_asset": {asset: export(results[asset]) for asset in rules},
        },
        "reproducibility": panel_provenance(panel),
    }


def _trend_sensitivity(panel, user_weights, configured_path, *, temporal_paths=None):
    values, signal_values, base, hedge, rf, assets = control_inputs(panel, user_weights)
    trend = panel.control_config["trend"]
    rules = trend["asset_rules"]
    enabled_rules = _enabled_trend_rules(rules, user_weights)
    if not enabled_rules:
        return []
    configured_periods = {rule["lookback_months"] for rule in enabled_rules.values()}
    points = []
    returns = []
    for lookback in TREND_LOOKBACKS:
        path = configured_path
        if configured_periods != {lookback}:
            varied_rules = {
                **rules,
                **{
                    asset: {**rule, "lookback_months": lookback}
                    for asset, rule in enabled_rules.items()
                },
            }
            config = {**panel.control_config, "trend": {**trend, "asset_rules": varied_rules}}
            provider = control_target(config, base, hedge, assets)
            path = simulate_portfolio(
                values,
                base,
                rf,
                target_provider=provider,
                signal_returns=signal_values,
                record_history=False,
                **panel.path_options(),
            )
        points.append(
            {
                "lookback_months": lookback,
                "gross": path["gross"],
                "net": path["net"],
                "trading_costs": {k: path[k] for k in COST_METRICS},
            }
        )
        if temporal_paths is not None:
            returns.append((path["net_returns"], path["gross_returns"]))
    if temporal_paths is not None:
        temporal_paths["trend_lookback"] = (
            list(TREND_LOOKBACKS),
            np.asarray(returns).swapaxes(0, 1),
        )
    return points


def analyze_asset_trend_sensitivity(
    panel,
    *,
    user_weights: dict[str, float],
    transaction_fee_rate: float,
    rebalancing_interval_months: int | None,
    capital_gains_tax_rate: float = 0.0,
) -> dict:
    """Run a separate 100% allocation sweep for each enabled original asset."""
    values, signal_values, _, hedge, rf, assets = control_inputs(panel, user_weights)
    trend = panel.control_config["trend"]
    rules = _enabled_trend_rules(trend["asset_rules"], user_weights)
    if not rules:
        raise AnalyticsError("No positive-weight assets with SMA or Momentum enabled.")
    panel.simulation_options = {
        "transaction_fee_rate": transaction_fee_rate,
        "capital_gains_tax_rate": capital_gains_tax_rate,
        "rebalancing_interval_months": rebalancing_interval_months,
    }
    settings = {**panel.path_options(), "record_history": False}
    return {
        "by_asset": {
            asset: {
                "asset_id": asset,
                "indicator": rules[asset]["indicator"],
                "points": _single_asset_sensitivity(
                    values,
                    signal_values,
                    hedge,
                    rf,
                    assets,
                    asset,
                    rules[asset]["indicator"],
                    panel.control_config,
                    settings,
                ),
            }
            for asset in assets
            if asset in rules
        },
        "reproducibility": panel_provenance(panel),
    }


def _single_asset_sensitivity(
    values, signal_values, hedge, rf, assets, asset_id, indicator, config, settings
):
    base = np.array([float(asset == asset_id) for asset in assets])
    included = (base > 0) | (hedge > 0)
    signal_values = signal_values[:, included]
    values, base, hedge = values[:, included], base[included], hedge[included]
    assets = [asset for asset, keep in zip(assets, included, strict=True) if keep]
    points = []
    for lookback in TREND_LOOKBACKS:
        trend = {
            **config["trend"],
            "asset_rules": {
                asset_id: {"indicator": indicator, "lookback_months": lookback},
            },
        }
        provider = control_target({**config, "trend": trend}, base, hedge, assets)
        path = simulate_portfolio(
            values,
            base,
            rf,
            target_provider=provider,
            signal_returns=signal_values,
            **settings,
        )
        points.append(
            {
                "lookback_months": lookback,
                "trading_costs": {k: path[k] for k in COST_METRICS},
                **{
                    side: {
                        metric: path[side][metric]
                        for metric in (
                            "annualized_cagr",
                            "annualized_volatility",
                            "maximum_drawdown",
                            "historical_sharpe_ratio",
                            "sortino_ratio",
                            "calmar_ratio",
                        )
                    }
                    for side in ("gross", "net")
                },
            }
        )
    return points


def capture_temporal_paths(output, parameter_points, monthly):
    for parameter in dict.fromkeys(point[0] for point in parameter_points):
        pairs = sorted((value, i) for key, value, i in parameter_points if key == parameter)
        values, indices = zip(*pairs, strict=True)
        output[parameter] = (list(values), monthly[:, indices])


def _temporal_window_stats(monthly, rf, span):
    returns = monthly[..., span]
    cagr, vol, dd, _ = _return_risk_statistics(returns, 1.0)
    sharpe, _ = _risk_adjusted_ratios(returns, rf[span])
    return cagr, vol, dd, sharpe


def _temporal_deltas(managed, passive, managed_alive, passive_alive):
    def risk_reduction(active, baseline):
        return 100 * (
            1
            - np.divide(active, baseline, out=np.full_like(active, np.nan), where=baseline > 1e-12)
        )

    def column(values, side):
        return [
            float(value) if valid and np.isfinite(value) else None
            for value, valid in zip(values[side], alive[side], strict=True)
        ]

    cagr, vol, dd, sharpe = managed
    base_cagr, base_vol, base_dd, base_sharpe = (metric[:, None] for metric in passive)
    deltas = {
        "cagr_delta": 100 * (cagr - base_cagr),
        "volatility_reduction": risk_reduction(vol, base_vol),
        "drawdown_reduction": risk_reduction(dd, base_dd),
        "sharpe_delta": sharpe - base_sharpe,
    }
    alive = managed_alive & passive_alive[:, None]
    return {
        side: {key: column(values, i) for key, values in deltas.items()}
        for i, side in enumerate(("net", "gross"))
    }


def _temporal_sensitivity(months, rf, baseline, paths):
    passive = np.asarray([baseline["net_returns"], baseline["gross_returns"]])

    # A portfolio that reached zero before a window has no starting capital.
    def opening_positive(monthly):
        live = ~np.logical_or.accumulate(monthly <= -1, axis=-1)
        return np.concatenate((np.ones_like(live[..., :1]), live[..., :-1]), axis=-1)

    passive_alive = opening_positive(passive)
    alive = {key: opening_positive(monthly) for key, (_, monthly) in paths.items()}
    windows = {}
    parameters = {key: {"values": values, "horizons": {}} for key, (values, _) in paths.items()}
    for years in (5, 10, 20):
        width = years * 12
        horizon = str(years)
        windows[horizon] = []
        for parameter in parameters.values():
            parameter["horizons"][horizon] = []
        for start in range(0, len(months) - width + 1, 12):
            stop = start + width
            span = slice(start, stop)
            windows[horizon].append({"start": str(months[start]), "end": str(months[stop - 1])})
            passive_stats = _temporal_window_stats(passive, rf, span)
            for key, (_, monthly) in paths.items():
                deltas = _temporal_deltas(
                    _temporal_window_stats(monthly, rf, span),
                    passive_stats,
                    alive[key][..., start],
                    passive_alive[..., start],
                )
                parameters[key]["horizons"][horizon].append(deltas)
    return {"windows": windows, "parameters": parameters}


def attach_control_results(panel, result, user_weights):
    if not panel.controls_enabled:
        return
    controls = result.get("portfolio_controls")
    if controls is None:
        controls = compare_controls(panel, user_weights)
        result["portfolio_controls"] = controls
    controls["months"] = [str(m) for m in panel.returns.index]
    controls["source_metadata"] = panel.control_metadata
    temporal_paths = {}
    if panel.control_config["mode"] == "downside_vol":
        controls["downside_sensitivity"] = downside_sensitivity(
            panel,
            user_weights,
            optimized=_historical_downside_benchmark(result),
            temporal_paths=temporal_paths,
        )
    if panel.control_config["mode"] == "trend_tv":
        from app.analytics.combined_controls import combined_sensitivity, summarize_comparison

        row = controls.pop("strategy_metrics", None)
        controls["combined_comparison"] = summarize_comparison([row] if row else [], requested=1)
        try:
            controls["combined_sensitivity"] = combined_sensitivity(
                panel, user_weights, temporal_paths=temporal_paths
            )
        except AnalyticsError as exc:
            controls["combined_sensitivity_error"] = str(exc)
    if (
        panel.control_config["mode"] == "trend"
        and result.get("methodology") != "stationary_bootstrap"
        and controls.get("sensitivity", {}).get("scope") != "common_lookback"
    ):
        points = _trend_sensitivity(
            panel, user_weights, controls["controlled"], temporal_paths=temporal_paths
        )
        if points:
            controls["sensitivity"] = {"scope": "common_lookback", "points": points}
    if temporal_paths:
        *_, rf, _assets = control_inputs(panel, user_weights)
        controls["temporal_sensitivity"] = _temporal_sensitivity(
            panel.returns.index, rf, controls["baseline"], temporal_paths
        )
    if "folds" in result:
        for fold in result["folds"]:
            period = fold["validation"]
            indices = np.flatnonzero(
                (panel.returns.index >= period["start"]) & (panel.returns.index <= period["end"])
            )
            if "portfolio_controls" not in fold:
                fold["portfolio_controls"] = compare_controls(panel, user_weights, indices)
        if panel.control_config["mode"] == "trend_tv":
            rows = [
                control["strategy_metrics"]
                for fold in result["folds"]
                if (control := fold.get("portfolio_controls")) and "strategy_metrics" in control
            ]
            result["combined_comparison"] = summarize_comparison(
                rows, requested=len(result["folds"])
            )

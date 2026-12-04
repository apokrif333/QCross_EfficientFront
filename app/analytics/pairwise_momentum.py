"""Relative Momentum on one dated panel, with a joint monthly permutation null."""

import hashlib
from dataclasses import dataclass
from datetime import UTC, datetime
from itertools import combinations

import numpy as np
import pandas as pd

from app.analytics.data_loader import load_validated_series
from app.analytics.models import AnalyticsError
from app.analytics.portfolio_simulator import (
    TARGET_PATH_METRICS,
    TARGET_PATH_RATIO_METRICS,
    simulate_target_paths,
)
from app.analytics.splitting import historical_windows

LOOKBACKS = np.arange(1, 37)
WARMUP = 36
RANDOM_GENERATIONS = 500
RANDOM_SEED = 42
METHODOLOGY = "pairwise_relative_momentum_v1"


@dataclass(frozen=True)
class MomentumPanel:
    values: np.ndarray
    months: pd.PeriodIndex
    assets: tuple[tuple[int, str], ...]
    fingerprint: str


def load_momentum_panel(session, instrument_ids, start_date, end_date):
    """Use the validated total-return records with up to 36 common warm-up months."""
    assets, columns = [], []
    for asset in sorted(instrument_ids):
        instrument, _, rows = load_validated_series(session, asset)
        months = pd.PeriodIndex([row.date for row in rows], freq="M")
        if months.has_duplicates:
            raise AnalyticsError(f"Duplicate monthly observations for {instrument.ticker}.")
        assets.append((asset, instrument.ticker))
        columns.append(pd.Series([float(row.return_value) for row in rows], index=months))
    available_from = max(series.index.min() for series in columns)
    start = max(available_from, pd.Period(start_date, freq="M")) if start_date else available_from
    end = min(*(s.index.max() for s in columns), pd.Period(datetime.now(UTC), freq="M") - 1)
    if end_date:
        end = min(end, pd.Period(end_date, freq="M"))
    first = max(available_from, start - WARMUP)
    if not WARMUP <= end.ordinal - first.ordinal < 10000:
        raise AnalyticsError("The common panel needs 37 to 10,000 months including warm-up.")
    months = pd.period_range(first, end, freq="M")
    values = np.column_stack([series.reindex(months) for series in columns])
    bad = np.argwhere(~np.isfinite(values) | (values < -1))
    if len(bad):
        month, asset = bad[0]
        raise AnalyticsError(
            f"Missing or invalid return for {assets[asset][1]} at {months[month]}."
        )
    digest = hashlib.sha256(str((assets, str(first), str(end))).encode())
    digest.update(values.astype("<f8").tobytes())
    return MomentumPanel(values, months, tuple(assets), digest.hexdigest())


def _momentum_scores(values):
    """A holding in month t uses returns through t-1 for every lookback."""
    with np.errstate(divide="ignore"):
        log_returns = np.log1p(values)
    zero = values == -1
    prefix = np.vstack(
        (np.zeros(values.shape[1]), np.cumsum(np.where(zero, 0, log_returns), axis=0))
    )
    ends = np.arange(WARMUP, len(values))[:, None]
    starts = ends - LOOKBACKS
    out = prefix[ends] - prefix[starts]
    if zero.any():
        counts = np.vstack((np.zeros(values.shape[1], dtype=int), np.cumsum(zero, axis=0)))
        out[counts[ends] != counts[starts]] = -np.inf
    return out


def _lead_asset(scores, left, right):
    a, b = scores[..., left], scores[..., right]
    held = a > b + 1e-12
    decisive = held | (b > a + 1e-12)
    if not decisive.all():
        held[0] |= ~decisive[0]
        months = np.arange(len(held), dtype=np.int32)[:, None, None]
        latest = np.maximum.accumulate(np.where(decisive, months, 0), axis=0)
        held = np.take_along_axis(held, latest, axis=0)
    return held


def _scopes(size, interval_months):
    return [slice(0, size), *historical_windows(size, interval_months, step=interval_months)]


def _evaluate(values, pairs, scopes, *, metrics_settings=None, scores=None):
    if scores is None:
        scores = _momentum_scores(values)
    realized = values[WARMUP:]
    result = []
    # Bound the arrays for large panels while comparing all lookbacks as one batch.
    batch_size = max(1, min(28, 1_500_000 // (len(realized) * len(LOOKBACKS))))
    premiums = np.empty((len(scopes), len(LOOKBACKS), len(pairs)))
    records = metrics_settings is not None
    if records:
        stats_per_scope = [[] for _ in scopes]
    for start in range(0, len(pairs), batch_size):
        batch = pairs[start : start + batch_size]
        left, right = batch.T
        first, second = realized[:, left], realized[:, right]
        held = _lead_asset(scores, left, right)
        for i, span in enumerate(scopes):
            a, b, active = first[span], second[span], held[span]
            share = active.mean(axis=0)
            spread = a - b
            # Both portfolios share asset B's return. The remaining term is
            # the return spread times the deviation from the static weight.
            excess = np.einsum("mlp,mp->lp", active, spread) / len(active) - share * spread.mean(
                axis=0
            )
            if np.any((a == -1) | (b == -1)):
                gross = np.where(active, a[:, None], b[:, None])
                dead = np.maximum.accumulate(gross == -1, axis=0)
                gross[1:] = np.where(dead[:-1], 0, gross[1:])
                excess = gross.mean(axis=0) - (share * a.mean(0) + (1 - share) * b.mean(0))
            premiums[i, :, start : start + len(batch)] = 12 * excess
            if records:
                settings = {
                    **metrics_settings,
                    "tax_months": metrics_settings["tax_months"][span],
                    "risk_free": metrics_settings["risk_free"][span],
                }
                metrics = _net_metrics(a, b, active, settings)
                stats_per_scope[i].append((share, metrics))
    if records:
        for batches in stats_per_scope:
            result.append(
                (
                    np.concatenate([share for share, _ in batches], axis=-1),
                    np.concatenate([metrics for _, metrics in batches], axis=-1),
                )
            )
    return premiums, result


_SIMULATION_METRICS = (*TARGET_PATH_METRICS, *TARGET_PATH_RATIO_METRICS, "turnover")


def _net_metrics(first, second, held, settings):
    # The simulator shares a starting allocation across each batch, so group by
    # first-month winner. Each column still has its own returns and target path.
    output = np.empty((len(_SIMULATION_METRICS), *held.shape[1:]))
    for initial_left in (True, False):
        lookbacks, pairs = np.nonzero(held[0] == initial_left)
        if not len(pairs):
            continue
        returns = np.stack((first[:, pairs], second[:, pairs]), axis=-1)
        active = held[:, lookbacks, pairs]
        next_active = np.concatenate((active[1:], active[-1:]))
        targets = np.stack((next_active, ~next_active), axis=-1).astype(float)
        output[:, lookbacks, pairs] = simulate_target_paths(
            returns,
            [float(initial_left), float(not initial_left)],
            targets,
            rebalancing_interval_months=None,
            include_turnover=True,
            **settings,
        )
    return output


def _plateaus(premium, tolerance):
    best = premium.max(axis=1, keepdims=True)
    return (premium > 1e-12) & (best - premium <= tolerance + 1e-12)


def _best(premium, plateaus):
    return _best_momentum(np.median(premium, axis=-1), plateaus.sum(axis=-1), premium.shape[-1])


def _best_momentum(median, hits, count):
    best = min(range(len(LOOKBACKS)), key=lambda i: (-hits[i], -round(median[i], 12), i))
    return {
        "lookback": best + 1,
        "plateau_share": float(hits[best] / count),
        "median_timing_premium": float(median[best]),
    }


def _pooled(values):
    return values[1:].transpose(1, 0, 2).reshape(len(LOOKBACKS), -1)


def _finite(value):
    return float(value) if np.isfinite(value) else None


def analyze_pairwise_momentum(
    panel,
    *,
    interval_months,
    plateau_tolerance,
    transaction_fee_rate,
    capital_gains_tax_rate,
    risk_free_rate,
    _report_progress=None,
):
    months = panel.months[WARMUP:]
    scopes = _scopes(len(months), interval_months)
    pairs = np.asarray(list(combinations(range(len(panel.assets)), 2)))
    options = dict(
        transaction_fee_rate=transaction_fee_rate,
        capital_gains_tax_rate=capital_gains_tax_rate,
        risk_free=np.full(len(months), np.expm1(np.log1p(risk_free_rate) / 12)),
        tax_months=np.asarray(months.month),
    )
    if _report_progress:
        _report_progress({"phase": "scoring", "completed_steps": 0, "total_steps": 1})
    premiums, metrics = _evaluate(panel.values, pairs, scopes, metrics_settings=options)
    included = _plateaus(premiums, plateau_tolerance)
    result_scopes = []
    for i, (span, (share, stats)) in enumerate(zip(scopes, metrics, strict=True)):
        metrics_by_name = dict(zip(_SIMULATION_METRICS, stats, strict=True))
        rows = []
        for j, (left, right) in enumerate(pairs):
            points = []
            for k, lookback in enumerate(LOOKBACKS):
                cell = {
                    metric: _finite(value[k, j])
                    for metric, value in metrics_by_name.items()
                    if metric.startswith("net_")
                    or metric.startswith("annualized_")
                    or metric in {"turnover", "total_commissions", "total_capital_gains_tax"}
                }
                cagr, drawdown = cell["net_cagr"], cell["net_drawdown"]
                points.append(
                    {
                        **cell,
                        "lookback": int(lookback),
                        "calmar": _finite(cagr / drawdown)
                        if cagr is not None and drawdown
                        else None,
                        "timing_premium": float(premiums[i, k, j]),
                        "plateau": bool(included[i, k, j]),
                        "time_left": float(share[k, j]),
                        "time_right": float(1 - share[k, j]),
                    }
                )
            rows.append(
                {
                    "left": panel.assets[left][1],
                    "right": panel.assets[right][1],
                    "left_id": panel.assets[left][0],
                    "right_id": panel.assets[right][0],
                    "points": points,
                }
            )
        result_scopes.append(
            {
                "start": str(months[span][0]),
                "end": str(months[span][-1]),
                "months": len(months[span]),
                "rows": rows,
                "plateau_share": included[i].mean(axis=-1).tolist(),
            }
        )
    full_cagr = metrics[0][1][_SIMULATION_METRICS.index("net_cagr")]
    interval_shares = (
        _pooled(included).mean(axis=-1) if len(scopes) > 1 else [None] * len(LOOKBACKS)
    )
    summary = [
        dict(
            lookback=int(lookback),
            full_plateau_share=float(included[0, i].mean()),
            interval_plateau_share=interval_shares[i],
            median_timing_premium=float(np.median(premiums[0, i])),
            median_net_cagr=_finite(np.median(full_cagr[i][np.isfinite(full_cagr[i])]))
            if np.isfinite(full_cagr[i]).any()
            else None,
        )
        for i, lookback in enumerate(LOOKBACKS)
    ]
    best = {"full": _best(premiums[0], included[0])}
    fixed_timing_premiums = {"full": [row["median_timing_premium"] for row in summary]}
    if len(scopes) > 1:
        pooled = _pooled(premiums)
        pooled_medians = np.median(pooled, axis=-1)
        best["intervals"] = _best_momentum(
            pooled_medians, _pooled(included).sum(axis=-1), pooled.shape[-1]
        )
        fixed_timing_premiums["intervals"] = pooled_medians.tolist()
    return {
        "methodology": METHODOLOGY,
        "sample_sha256": panel.fingerprint,
        "warmup_months": WARMUP,
        "scopes": result_scopes,
        "summary": summary,
        "best": best,
        "fixed_timing_premiums": fixed_timing_premiums,
        "reproducibility": {},
    }


def _null_distribution(values, historical):
    p5, p95 = np.percentile(values, [5, 95])
    return {
        "historical": historical,
        "mean": float(values.mean()),
        "median": float(np.median(values)),
        "p5": float(p5),
        "p95": float(p95),
        "percentile": float(np.mean(values <= historical + 1e-12)),
        "p_value": float((1 + np.count_nonzero(values >= historical)) / (len(values) + 1)),
        "samples": values.tolist(),
    }


def _fixed_lookback_results(values, historical, tolerance):
    # Each permutation has a curve of pair medians. Apply the same plateau rule
    # to that curve, separately from the legacy maximum pair-coverage statistic.
    in_plateau = _plateaus(values[:, :, None], tolerance)[:, :, 0].mean(axis=0)
    return [
        {
            "lookback": int(period),
            **_null_distribution(draws, observed),
            "sd": float(draws.std()),
            "positive_share": float(np.mean(draws > 0)),
            "plateau_share": float(in_plateau[i]),
        }
        for i, (period, draws, observed) in enumerate(
            zip(LOOKBACKS, values.T, historical, strict=True)
        )
    ]


def _temporal_cagr_gap(values, pairs, scores, lookback, **costs):
    selected = _lead_asset(scores[:, lookback - 1 : lookback], *pairs.T)[:, 0, :]
    first, second = values[:, pairs[:, 0]], values[:, pairs[:, 1]]
    returns = np.stack((first, second), axis=-1)
    share = selected.mean(axis=0)
    static = np.stack((share, 1 - share), axis=-1)
    active = np.stack((selected, ~selected), axis=-1).astype(float)
    next_active = np.concatenate((active[1:], active[-1:]))
    momentum_cagr = simulate_target_paths(
        returns, active[0], next_active, rebalancing_interval_months=None, **costs
    )[0]
    static_cagr = simulate_target_paths(
        returns,
        static,
        np.broadcast_to(static, returns.shape),
        rebalancing_interval_months=1,
        **costs,
    )[0]
    delta = momentum_cagr - static_cagr
    valid = delta[np.isfinite(delta)]
    return float(np.median(valid)) if len(valid) else None


def analyze_temporal_stability(
    panel,
    *,
    horizon_years,
    window_mode,
    lookback,
    plateau_tolerance,
    transaction_fee_rate,
    capital_gains_tax_rate,
    historical_job_id,
    _report_progress=None,
):
    months = horizon_years * 12
    step = 12 if window_mode == "rolling" else months
    windows = historical_windows(len(panel.values), months, step=step, start=WARMUP)
    pairs = np.asarray(list(combinations(range(len(panel.assets)), 2)))
    intervals = []
    for index, span in enumerate(windows):
        if _report_progress:
            _report_progress(
                {"phase": "scoring", "completed_steps": index, "total_steps": len(windows)}
            )
        start, stop = span.start, span.stop
        window = panel.values[start - WARMUP : stop]
        scores = _momentum_scores(window)
        premium = _evaluate(window, pairs, [slice(None)], scores=scores)[0][0]
        included = _plateaus(premium[None], plateau_tolerance)[0]
        selected = premium[lookback - 1]
        p5, p95 = np.percentile(selected, [5, 95])
        intervals.append(
            {
                "start": str(panel.months[start]),
                "end": str(panel.months[stop - 1]),
                "plateau_share": included.mean(axis=-1).tolist(),
                "median_timing_premium": np.median(premium, axis=-1).tolist(),
                "best": _best(premium, included),
                "selected_positive_share": float(np.mean(selected > 1e-12)),
                "selected_p5": float(p5),
                "selected_p95": float(p95),
                "selected_median_net_cagr_delta": _temporal_cagr_gap(
                    window[WARMUP:],
                    pairs,
                    scores,
                    lookback,
                    tax_months=np.asarray(panel.months[start:stop].month),
                    transaction_fee_rate=transaction_fee_rate,
                    capital_gains_tax_rate=capital_gains_tax_rate,
                ),
            }
        )
    if _report_progress and intervals:
        _report_progress(
            {"phase": "scoring", "completed_steps": len(intervals), "total_steps": len(windows)}
        )
    return {
        "methodology": "pairwise_temporal_stability_v1",
        "sample_sha256": panel.fingerprint,
        "historical_job_id": historical_job_id,
        "horizon_years": horizon_years,
        "window_mode": window_mode,
        "lookback": lookback,
        "pair_count": len(pairs),
        "intervals": intervals,
        "reproducibility": {},
    }


def analyze_random_market(
    panel,
    *,
    interval_months,
    plateau_tolerance,
    _historical,
    _historical_fixed,
    _report_progress=None,
    _temporal=None,
    **_options,
):
    if _temporal is None:
        values = panel.values
        scopes = _scopes(len(values) - WARMUP, interval_months)
    else:
        start = panel.months.get_loc(_temporal["start"])
        stop = panel.months.get_loc(_temporal["end"]) + 1
        values = panel.values[start - WARMUP : stop]
        scopes = [slice(None)]
    pairs = np.asarray(list(combinations(range(len(panel.assets)), 2)))
    rng = np.random.default_rng(RANDOM_SEED)
    samples = {key: np.empty((RANDOM_GENERATIONS, 2)) for key in _historical}
    fixed = {key: np.empty((RANDOM_GENERATIONS, len(LOOKBACKS))) for key in _historical}
    for i in range(RANDOM_GENERATIONS):
        if _report_progress and (i % 5 == 0):
            _report_progress(
                {"phase": "scoring", "completed_steps": i, "total_steps": RANDOM_GENERATIONS}
            )
        premium, _ = _evaluate(values[rng.permutation(len(values))], pairs, scopes)
        included = _plateaus(premium, plateau_tolerance)
        for key, counts in samples.items():
            timing = _pooled(premium) if key == "intervals" else premium[0]
            plateaus = _pooled(included) if key == "intervals" else included[0]
            medians = np.median(timing, axis=-1)
            fixed[key][i] = medians
            if _temporal is None:
                best = _best_momentum(medians, plateaus.sum(axis=-1), timing.shape[-1])
                counts[i] = best["plateau_share"], best["median_timing_premium"]
            else:
                counts[i] = plateaus.mean(axis=-1).max(), medians[_temporal["lookback"] - 1]
    return {
        "methodology": METHODOLOGY,
        "sample_sha256": panel.fingerprint,
        "generations": RANDOM_GENERATIONS,
        "seed": RANDOM_SEED,
        **({"temporal": _temporal} if _temporal is not None else {}),
        "comparisons": {
            key: {
                "lookback": _historical[key]["lookback"],
                **{
                    metric: _null_distribution(samples[key][:, i], _historical[key][metric])
                    for i, metric in enumerate(("plateau_share", "median_timing_premium"))
                },
            }
            for key in _historical
        },
        "fixed_lookbacks": {
            key: _fixed_lookback_results(fixed[key], historical, plateau_tolerance)
            for key, historical in _historical_fixed.items()
        },
        "reproducibility": {},
    }

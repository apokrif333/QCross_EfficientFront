"""Adaptive lookback selection on Train/Validation and evaluation on untouched paths."""

from itertools import product

import numpy as np

from app.analytics.adaptive_markets import (
    MARKET_TYPES,
    WARMUP,
    lab_result,
    load_markets,
    market_features,
)
from app.analytics.portfolio_simulator import (
    TARGET_PATH_METRICS,
    TARGET_PATH_RATIO_METRICS,
    path_statistics,
    simulate_portfolio,
    simulate_target_paths,
)
from app.analytics.splitting import historical_windows

REPORT_METRICS = (
    "cagr",
    "volatility",
    "drawdown",
    "sharpe",
    "sortino",
    "calmar",
    "commissions",
    "taxes",
    "turnover",
    "risk_exposure",
)
SIM_METRICS = (*TARGET_PATH_METRICS, *TARGET_PATH_RATIO_METRICS, "turnover")
FIXED = [(a, 0.0, 0.0) for a in range(1, 37)]
STATIC_WEIGHTS = np.arange(101) / 100


def adaptive_length(a, b, c, s, vr):
    denominator = np.maximum(vr, 1e-8) ** b * (1 + c * s)
    return np.rint(np.clip(a / np.maximum(denominator, 1e-20), 1, 36)).astype(np.uint8)


def _held(bits, lengths):
    return ((bits >> (lengths.astype(np.uint64) - 1)) & 1) != 0


def _holds(coefficients, s, vr, bits):
    a, b, c = np.asarray(coefficients).T[:, :, None, None]
    return _held(bits, adaptive_length(a, b, c, s, vr))


def _hedge_log(settings):
    return np.log1p(settings["hedge_return"]) / 12


def _execution_settings(settings, length, months=None):
    return {
        "transaction_fee_rate": settings["transaction_fee_rate"],
        "capital_gains_tax_rate": settings["capital_gains_tax_rate"],
        "tax_months": np.arange(length) % 12 + 1 if months is None else months,
    }


def _batched_paths(logs, holds, settings, *, full):
    """Group initial purchases by holding so the existing batch executor can reuse them."""
    strategies, trajectories, months = holds.shape
    keys = SIM_METRICS if full else TARGET_PATH_METRICS
    result = np.empty((len(keys), strategies, trajectories))
    hedge = np.expm1(_hedge_log(settings))
    calendar = _execution_settings(settings, months)
    for initial in (False, True):
        k, p = np.nonzero(holds[:, :, 0] == initial)
        if not len(p):
            continue
        risk = np.expm1(logs[p].T)
        returns = np.stack((risk, np.full_like(risk, hedge)), axis=-1)
        held = holds[k, p].T
        following = np.concatenate((held[1:], held[-1:]))
        targets = np.stack((following, ~following), axis=-1).astype(float)
        result[:, k, p] = simulate_target_paths(
            returns,
            [float(initial), float(not initial)],
            targets,
            risk_free=np.full(months, hedge) if full else None,
            rebalancing_interval_months=None,
            include_turnover=full,
            **calendar,
        )
    return dict(zip(keys, result, strict=True))


def _untaxed_objectives(logs, holds, hedge_log, fee):
    # A full rotation sells and buys, so its retained wealth is (1-f)/(1+f).
    # The executor charges this at the end of the month before the new holding.
    growth = np.where(holds, logs, hedge_log)
    if fee:
        growth[..., 0] -= np.log1p(fee)
        growth[..., :-1] += (holds[..., 1:] != holds[..., :-1]) * (np.log1p(-fee) - np.log1p(fee))
    np.cumsum(growth, axis=-1, out=growth)
    cagr = np.expm1(growth[..., -1] * (12 / logs.shape[-1]))
    peaks = np.maximum.accumulate(growth, axis=-1)
    np.maximum(peaks, 0, out=peaks)
    growth -= peaks
    drawdown = np.maximum(-np.expm1(growth.min(axis=-1)), fee / (1 + fee))
    return cagr, drawdown


def _sweep(data, rows, coefficients, settings, *, report=None):
    sums = np.zeros((len(coefficients) + 1, 3))
    hedge_log = _hedge_log(settings)
    with_tax = bool(settings["capital_gains_tax_rate"])
    logs = data["logs"][:, WARMUP:]
    # The working set is bounded independently of the requested market count.
    path_batch = max(32, min(384, 120000 // logs.shape[-1]))
    for start in range(0, len(rows), path_batch):
        take = rows[start : start + path_batch]
        s, vr, bits = (data[key][take] for key in ("s", "vr", "bits"))
        part = logs[take]
        for first in range(0, len(sums), 32):
            stop = min(first + 32, len(sums))
            included = coefficients[max(first - 1, 0) : stop - 1]
            holds = _holds(included, s, vr, bits)
            if first == 0:
                holds = np.concatenate((np.ones_like(bits, dtype=bool)[None], holds))
            if with_tax:
                metrics = _batched_paths(part, holds, settings, full=False)
                cagr, drawdown = metrics["net_cagr"], metrics["net_drawdown"]
            else:
                cagr, drawdown = _untaxed_objectives(
                    part, holds, hedge_log, settings["transaction_fee_rate"]
                )
            sums[first:stop, 0] += cagr.sum(axis=1)
            sums[first:stop, 1] += drawdown.sum(axis=1)
            sums[first:stop, 2] += holds.mean(axis=-1).sum(axis=1)
        if report:
            report(len(take))
    return sums[0] / len(rows), sums[1:] / len(rows)


def _choose(grid, train, validation, limits):
    """Regularize on Validation with every face neighbor, including failures."""
    both = (train[:, 0] >= limits[0] - 1e-12) & (validation[:, 0] >= limits[1] - 1e-12)
    axes = [sorted({cell[j] for cell in grid}) for j in range(3)]
    indices = {cell: i for i, cell in enumerate(grid)}
    candidates = []
    details = [None] * len(grid)
    for i in np.flatnonzero(both):
        cell = grid[i]
        neighbors = [i]
        for axis, values in enumerate(axes):
            index = values.index(cell[axis])
            for j in (index - 1, index + 1):
                if 0 <= j < len(values):
                    other = (*cell[:axis], values[j], *cell[axis + 1 :])
                    neighbors.append(indices[other])
        neighbors = np.asarray(neighbors)
        missing = np.maximum(0, limits[1] - validation[neighbors, 0])
        robust = float(np.mean(validation[neighbors, 1] + missing))
        support = int(both[neighbors].sum())
        details[i] = {
            "neighborhood_score": robust,
            "feasible_neighbors": support - 1,
            "neighbors": len(neighbors) - 1,
        }
        # Reward a center supported by at least one neighbor whenever the grid offers one.
        candidates.append((support == 1, max(robust, train[i, 1]), robust, train[i, 1], int(i)))
    return min(candidates)[-1] if candidates else None, both, details


def _full_metrics(series, exposure):
    cagr, drawdown = series["net_cagr"], series["net_drawdown"]
    return dict(
        zip(
            REPORT_METRICS,
            (
                cagr,
                series["net_volatility"],
                drawdown,
                series["net_sharpe"],
                series["net_sortino"],
                np.divide(cagr, drawdown, out=np.full_like(cagr, np.nan), where=drawdown > 1e-12),
                series["annualized_commissions"],
                series["annualized_capital_gains_tax"],
                series["turnover"],
                exposure,
            ),
            strict=True,
        )
    )


def _static_paths(logs, exposures, settings, *, full):
    risk = np.expm1(logs.T)
    hedge = np.expm1(_hedge_log(settings))
    returns = np.stack((risk, np.full_like(risk, hedge)), axis=-1)[:, :, None, :]
    weights = np.stack((exposures, 1 - exposures), axis=-1)
    weights = np.broadcast_to(weights, (len(logs), len(exposures), 2))
    targets = np.broadcast_to(weights, (len(returns), *weights.shape))
    series = simulate_target_paths(
        returns,
        weights,
        targets,
        risk_free=np.full(len(returns), hedge) if full else None,
        rebalancing_interval_months=1,
        include_turnover=full,
        **_execution_settings(settings, len(returns)),
    )
    keys = SIM_METRICS if full else TARGET_PATH_METRICS
    return dict(zip(keys, series, strict=True))


def _static_sweep(data, rows, settings, report):
    logs = data["logs"][:, WARMUP:]
    totals = np.zeros((len(STATIC_WEIGHTS), 2))
    batch_size = max(1, 2_500_000 // (len(STATIC_WEIGHTS) * logs.shape[1]))
    for start in range(0, len(rows), batch_size):
        selected = rows[start : start + batch_size]
        metrics = _static_paths(logs[selected], STATIC_WEIGHTS, settings, full=False)
        totals[:, 0] += metrics["net_cagr"].sum(axis=0)
        totals[:, 1] += metrics["net_drawdown"].sum(axis=0)
        report(len(selected))
    return totals / len(rows)


def _select_static(train, validation, limits):
    feasible = np.flatnonzero(
        (train[:, 0] >= limits[0] - 1e-12)
        & (validation[:, 0] >= limits[1] - 1e-12)
        & np.isfinite(train[:, 1] + validation[:, 1])
    )
    if not len(feasible):
        return None
    best = min(feasible, key=lambda i: (train[i, 1] + validation[i, 1], i))
    return {
        "risk_exposure": float(STATIC_WEIGHTS[best]),
        "train": {"cagr": float(train[best, 0]), "drawdown": float(train[best, 1])},
        "validation": {"cagr": float(validation[best, 0]), "drawdown": float(validation[best, 1])},
    }


def _distribution(x):
    x = x[np.isfinite(x)]
    if not len(x):
        return dict.fromkeys(("mean", "median", "sd", "p5", "p95", "min", "max"))
    p5, median, p95 = np.percentile(x, [5, 50, 95])
    return {
        "mean": float(x.mean()),
        "median": float(median),
        "sd": float(x.std()),
        "p5": float(p5),
        "p95": float(p95),
        "min": float(x.min()),
        "max": float(x.max()),
    }


def _length_heatmap(formula):
    if formula is None:
        return None
    strength = np.arange(33) / 8
    ratio = np.arange(1, 33) / 10
    return {
        "s": strength.tolist(),
        "vr": ratio.tolist(),
        "lengths": adaptive_length(*formula, strength[None, :], ratio[:, None]).tolist(),
    }


def _test_results(data, rows, formula, static_exposures, settings):
    names = ["buy_hold", *(f"mom_{a}" for a, _, _ in FIXED)]
    coefficients = [*FIXED]
    if formula:
        names.append("adaptive")
        coefficients.append(formula)
    names.extend(static_exposures)
    exposures = np.asarray(list(static_exposures.values()), dtype=float)
    collected = {key: [] for key in REPORT_METRICS}
    histogram = np.zeros(37, dtype=int)
    for start in range(0, len(rows), 128):
        take = rows[start : start + 128]
        logs = data["logs"][take, WARMUP:]
        s, vr, bits = (data[key][take] for key in ("s", "vr", "bits"))
        holds = np.concatenate(
            (np.ones_like(bits, dtype=bool)[None], _holds(coefficients, s, vr, bits))
        )
        result = _full_metrics(
            _batched_paths(logs, holds, settings, full=True), holds.mean(axis=-1)
        )
        if len(exposures):
            static = _full_metrics(
                _static_paths(logs, exposures, settings, full=True),
                np.broadcast_to(exposures, (len(logs), len(exposures))),
            )
            result = {key: np.concatenate((value, static[key].T)) for key, value in result.items()}
        if formula:
            lengths = adaptive_length(*formula, s, vr)
            histogram += np.bincount(lengths.ravel(), minlength=37)
        for key, value in result.items():
            collected[key].append(value)
    combined = {key: np.concatenate(value, axis=1) for key, value in collected.items()}
    types = data["types"][rows]
    groups = {
        "all": np.ones(len(rows), dtype=bool),
        **{key: types == i for i, key in enumerate(MARKET_TYPES)},
        "held_out": data["novel"][rows],
    }
    return {
        key: {
            "paths": int(mask.sum()),
            "strategies": {
                strategy: {
                    metric: _distribution(values[i, mask]) for metric, values in combined.items()
                }
                for i, strategy in enumerate(names)
            },
        }
        for key, mask in groups.items()
        if mask.any()
    }, histogram[1:].tolist()


def analyze_adaptive(_panel, *, directory, settings, _report_progress=None):
    data = load_markets(directory, settings["market_id"])
    grid = list(
        product(
            range(settings["a_min"], settings["a_max"] + 1),
            sorted(set(settings["b_values"])),
            sorted(set(settings["c_values"])),
        )
    )
    coefficients = list(dict.fromkeys([*grid, *FIXED]))
    indices = {cell: i for i, cell in enumerate(coefficients)}
    train, validation, test = [np.flatnonzero(data["split"] == split) for split in range(3)]
    completed = 0

    def report(count):
        nonlocal completed
        completed += count
        if _report_progress:
            _report_progress(
                {
                    "phase": "scoring",
                    "completed_steps": completed,
                    "total_steps": 2 * (len(train) + len(validation)) + 1,
                }
            )

    train_baseline, train_stats = _sweep(data, train, coefficients, settings, report=report)
    val_baseline, val_stats = _sweep(data, validation, coefficients, settings, report=report)
    limits = [
        train_baseline[0] - settings["cagr_tolerance"],
        val_baseline[0] - settings["cagr_tolerance"],
    ]
    cells = [indices[cell] for cell in grid]
    train_eligible = [i for i in cells if train_stats[i, 0] >= limits[0] - 1e-12]
    train_best = (
        min(train_eligible, key=lambda i: (train_stats[i, 1], i)) if train_eligible else None
    )
    chosen, feasible, neighborhood = _choose(grid, train_stats[cells], val_stats[cells], limits)
    formula = grid[chosen] if chosen is not None else None

    def fixed_rank(cell):
        i = indices[cell]
        shortfall = max(0, limits[0] - train_stats[i, 0], limits[1] - val_stats[i, 0])
        drawdown = train_stats[i, 1] + val_stats[i, 1]
        return (shortfall if shortfall > 1e-12 else 0, drawdown, cell[0])

    fixed = min(FIXED, key=fixed_rank)
    exposure = float(train_stats[indices[formula], 2]) if formula else None
    optimized_static = _select_static(
        _static_sweep(data, train, settings, report),
        _static_sweep(data, validation, settings, report),
        limits,
    )
    static_exposures = {}
    if exposure is not None:
        static_exposures["static"] = exposure
    if optimized_static is not None:
        static_exposures["optimized_static"] = optimized_static["risk_exposure"]
    results, histogram = _test_results(data, test, formula, static_exposures, settings)
    report(1)
    return lab_result(
        "analysis",
        {
            "market_id": settings["market_id"],
            "settings": settings,
            "formula": formula,
            "train_best_formula": coefficients[train_best] if train_best is not None else None,
            "best_fixed": fixed[0],
            "best_fixed_feasible": fixed_rank(fixed)[0] == 0,
            "static_exposure": exposure,
            "optimized_static": optimized_static,
            "test_paths": len(test),
            "test": results,
            "period_histogram": histogram,
            "length_heatmap": _length_heatmap(formula),
            "train_floor": float(limits[0]),
            "validation_floor": float(limits[1]),
            "sensitivity": [
                dict(
                    a=cell[0],
                    b=cell[1],
                    c=cell[2],
                    train_cagr=float(train_stats[i, 0]),
                    train_drawdown=float(train_stats[i, 1]),
                    validation_cagr=float(val_stats[i, 0]),
                    validation_drawdown=float(val_stats[i, 1]),
                    feasible=bool(feasible[j]),
                    **(neighborhood[j] or {}),
                )
                for j, (cell, i) in enumerate(zip(grid, cells, strict=True))
            ],
        },
    )


_WINDOW_METRICS = ("cagr", "volatility", "drawdown", "sharpe", "risk_exposure")
_ADVANTAGE_METRICS = ("cagr_delta", "sharpe_delta", "volatility_reduction", "drawdown_reduction")


def _window_metrics(net_returns, net_wealth, exposure, risk_free, span):
    wealth = net_wealth[span.start : span.stop + 1]
    if wealth[0] <= 0 or not np.isfinite(wealth).all():
        return dict.fromkeys(_WINDOW_METRICS)
    metrics = path_statistics(net_returns[span], wealth, risk_free[span])
    return {
        "cagr": metrics["annualized_cagr"],
        "volatility": metrics["annualized_volatility"],
        "drawdown": float(np.max(1 - wealth / np.maximum.accumulate(wealth))),
        "sharpe": metrics["historical_sharpe_ratio"],
        "risk_exposure": float(np.mean(exposure[span] * (wealth[:-1] > 0))),
    }


def _window_advantages(adaptive, baseline):
    def delta(key, scale=1):
        a, b = adaptive[key], baseline[key]
        return None if a is None or b is None else scale * (a - b)

    def reduction(key):
        a, b = adaptive[key], baseline[key]
        return None if a is None or b is None or b <= 1e-12 else 100 * (1 - a / b)

    return {
        "cagr_delta": delta("cagr", 100),
        "sharpe_delta": delta("sharpe"),
        "volatility_reduction": reduction("volatility"),
        "drawdown_reduction": reduction("drawdown"),
    }


def _advantage_summary(windows, rivals):
    summary = {}
    for rival in rivals:
        summary[rival] = {}
        for metric in _ADVANTAGE_METRICS:
            values = np.asarray([row["advantages"][rival][metric] for row in windows], dtype=float)
            valid = values[np.isfinite(values)]
            summary[rival][metric] = {
                **_distribution(valid),
                "count": len(valid),
                "win_share": float(np.mean(valid > 0)) if len(valid) else None,
            }
    return summary


def _real_temporal_stability(months, risk_free, paths):
    rivals = [key for key in paths if key != "adaptive"]
    horizons = {}
    for years in (5, 10, 20):
        rows = []
        for span in historical_windows(len(months), years * 12, step=12):
            strategies = {
                key: _window_metrics(*path, risk_free, span) for key, path in paths.items()
            }
            rows.append(
                {
                    "start": months[span.start],
                    "end": months[span.stop - 1],
                    "strategies": strategies,
                    "advantages": {
                        key: _window_advantages(strategies["adaptive"], strategies[key])
                        for key in rivals
                    },
                }
            )
        horizons[str(years)] = {
            "windows": rows,
            "summaries": {
                "rolling": _advantage_summary(rows, rivals),
                "disjoint": _advantage_summary(rows[::years], rivals),
            },
        }
    return horizons


def _example(logs, months, tax_months, analysis, features=None, *, include_temporal=False):
    settings = analysis["settings"]
    s, vr, bits = market_features(logs[None]) if features is None else features
    risk = np.expm1(logs[WARMUP:])
    hedge = np.expm1(_hedge_log(settings))
    values = np.column_stack((risk, np.full_like(risk, hedge)))
    risk_free = np.full(len(values), hedge)
    paths = {}
    temporal_paths = {}

    def simulate(key, start, exposure, targets=None, rebalancing=None):
        path = simulate_portfolio(
            values,
            start,
            risk_free,
            target_schedule=targets,
            rebalancing_interval_months=rebalancing,
            record_history=False,
            **_execution_settings(settings, len(values), tax_months),
        )
        paths[key] = {
            "wealth": path["net_wealth"],
            "metrics": path["net"],
            "commissions": path["annualized_commissions"],
            "taxes": path["annualized_capital_gains_tax"],
            "turnover": path["annualized_turnover"],
            "risk_exposure": float(np.mean(exposure)),
        }
        if include_temporal:
            temporal_paths[key] = (
                np.asarray(path["net_returns"]),
                np.asarray(path["net_wealth"], dtype=float),
                np.broadcast_to(exposure, len(values)),
            )

    simulate("buy_hold", [1.0, 0.0], 1.0)
    lengths = None
    rules = []
    fixed = analysis["best_fixed"]
    rules.append((f"mom_{fixed}", np.full_like(bits, fixed)))
    if analysis["formula"] is not None:
        chosen = adaptive_length(*analysis["formula"], s, vr)
        lengths = chosen[0].tolist()
        rules.append(("adaptive", chosen))
        exposure = analysis["static_exposure"]
        simulate("static", [exposure, 1 - exposure], exposure, rebalancing=1)
    for name, period in rules:
        held = _held(bits, period)[0]
        weights = np.column_stack((held, ~held)).astype(float)
        change = np.flatnonzero(held[1:] != held[:-1]) + 1
        simulate(name, weights[0], held, {int(t): weights[t] for t in change})
    if (optimized := analysis.get("optimized_static")) is not None:
        exposure = optimized["risk_exposure"]
        simulate("optimized_static", [exposure, 1 - exposure], exposure, rebalancing=1)
    result = {"months": months, "lengths": lengths, "paths": paths}
    if include_temporal:
        result["temporal"] = _real_temporal_stability(months, risk_free, temporal_paths)
    return result


def adaptive_path(_panel, *, directory, analysis, index):
    data = load_markets(directory, analysis["market_id"])
    row = np.flatnonzero(data["split"] == 2)[index]
    logs = data["logs"][row]
    features = tuple(data[key][row : row + 1] for key in ("s", "vr", "bits"))
    result = _example(logs, list(range(1, len(logs) - WARMUP + 1)), None, analysis, features)
    return lab_result(
        "path",
        {
            **result,
            "market_type": MARKET_TYPES[data["types"][row]],
            "held_out": bool(data["novel"][row]),
        },
    )


def adaptive_real(panel, *, analysis, analysis_job_id):
    returns, months, calendar, ticker = panel
    with np.errstate(divide="ignore"):
        logs = np.log1p(returns)
    logs = np.maximum(logs, np.log(np.finfo(float).tiny))
    year, month = map(int, months[0].split("-"))
    baseline = f"{year}-{month - 1:02d}" if month > 1 else f"{year - 1}-12"
    optimized = analysis.get("optimized_static")
    return lab_result(
        "real",
        {
            **_example(logs, months, calendar, analysis, include_temporal=True),
            "ticker": ticker,
            "baseline_month": baseline,
            "analysis_job_id": analysis_job_id,
            "parameters": {
                "formula": analysis["formula"],
                "best_fixed": analysis["best_fixed"],
                "static_exposure": analysis["static_exposure"],
                "optimized_static_exposure": optimized["risk_exposure"] if optimized else None,
                "settings": analysis["settings"],
            },
        },
    )

"""Scenario generation and paired evaluation for a fixed strategic allocation."""

import hashlib
import json
import math
import os
from collections import defaultdict
from pathlib import Path
from uuid import uuid4

import numpy as np

from app.analytics.bootstrap import stationary_indices
from app.analytics.models import AnalyticsError
from app.analytics.portfolio_simulator import (
    TARGET_PATH_METRICS,
    TARGET_PATH_RATIO_METRICS,
    ThresholdPolicy,
    simulate_target_paths,
)
from app.analytics.rebalancing import CALENDARS, THRESHOLDS

METRICS = (
    "cagr",
    "sharpe",
    "sortino",
    "calmar",
    "volatility",
    "drawdown",
    "annualized_capital_gains_tax",
    "annualized_commissions",
    "annualized_turnover",
)
RULES = {
    **{f"calendar_{n}": (label, n, None) for n, label in CALENDARS},
    **{f"threshold_{n}": (f"Порог {n}%", None, n / 100) for n in THRESHOLDS},
}
BATCH = 48


def longest_window(valid):
    boundaries = np.flatnonzero(np.diff(np.r_[False, valid, False]))
    windows = list(zip(boundaries[::2], boundaries[1::2], strict=True))
    start, stop = max(windows, key=lambda span: (span[1] - span[0], span[1]), default=(0, 0))
    return int(start), int(stop)


def candidate_sets(source, tolerance, minimum_months):
    values, assets, originals = source["values"], source["assets"], source["originals"]
    valid = np.isfinite(values)
    eligible = []
    for original in originals:
        choices = []
        for index, candidate in enumerate(assets):
            if index != original and (
                not candidate["class"] or candidate["class"] != assets[original]["class"]
            ):
                continue
            common = valid[:, original] & valid[:, index]
            start, stop = longest_window(common)
            if stop - start < minimum_months:
                continue
            # Compare both instruments on exactly the same observed months.
            vol = values[start:stop, [original, index]].std(axis=0, ddof=1) * np.sqrt(12)
            if abs(vol[1] - vol[0]) <= tolerance * vol[0] + 1e-12:
                choices.append(index)
        eligible.append(choices)
    return eligible


def scenario_preview(source, choices):
    return {
        "slots": [
            {
                **source["assets"][original],
                "weight": weight,
                "replacements": len(alternatives) - int(original in alternatives),
                "candidates": [
                    source["assets"][i]["ticker"] for i in alternatives if i != original
                ],
            }
            for original, weight, alternatives in zip(
                source["originals"], source["weights"], choices, strict=True
            )
        ],
        "potential": str(math.prod(map(len, choices))),
    }


def historical_combinations(values, choices, weights, minimum_months, sample_count, rng):
    if not all(choices):
        return [], True
    valid = np.isfinite(values)

    def canonical(indices):
        return tuple(sorted(zip(indices, weights, strict=True)))

    def pairs():
        def walk(ids, common):
            if len(ids) == len(choices):
                start, stop = longest_window(common)
                yield ids, start, stop
                return
            for asset in choices[len(ids)]:
                if asset not in ids:
                    overlap = common & valid[:, asset]
                    start, stop = longest_window(overlap)
                    if stop - start >= minimum_months:
                        yield from walk((*ids, asset), overlap)

        yield from walk((), np.ones(len(values), dtype=bool))

    found = {}
    if sample_count is None or math.prod(map(len, choices)) <= 200_000:
        for row in pairs():
            found.setdefault(canonical(row[0]), row)
        rows = list(found.values())
        if sample_count is not None and len(rows) > sample_count:
            rows = [rows[i] for i in rng.choice(len(rows), size=sample_count, replace=False)]
        return rows, True
    tried = set()
    for _ in range(max(25_000, 200 * sample_count)):
        ids = tuple(int(rng.choice(slot)) for slot in choices)
        if ids in tried or len(set(ids)) != len(ids):
            continue
        tried.add(ids)
        start, stop = longest_window(valid[:, ids].all(axis=1))
        if stop - start >= minimum_months:
            found.setdefault(canonical(ids), (ids, start, stop))
            if len(found) == sample_count:
                return list(found.values()), True
    return list(found.values()), False


def matched_returns(sample, original):
    """Match geometric growth and sample standard deviation of simple monthly returns."""
    if np.any(sample <= -1) or np.any(original <= -1):
        raise AnalyticsError("Matched Bootstrap requires monthly returns strictly above -100%.")
    logs = np.log1p(sample)
    centered = logs - logs.mean(axis=1, keepdims=True)
    mean = np.log1p(original).mean(axis=0)
    target = original.std(axis=0, ddof=1)
    if np.any((centered.std(axis=1) <= 1e-15) & (target > 1e-15)):
        raise AnalyticsError(
            "A bootstrap draw has no variation for an asset with positive volatility."
        )
    lower = np.zeros((len(sample), sample.shape[-1]))
    upper = np.ones_like(lower)

    def transform(scale):
        return np.expm1(np.clip(mean + centered * scale[:, None, :], -745, 100))

    for _ in range(60):
        too_low = transform(upper).std(axis=1, ddof=1) < target
        if not too_low.any():
            break
        upper[too_low] *= 2
    else:
        raise AnalyticsError("Could not bracket the Matched Bootstrap volatility.")
    for _ in range(46):
        middle = (lower + upper) / 2
        too_low = transform(middle).std(axis=1, ddof=1) < target
        lower = np.where(too_low, middle, lower)
        upper = np.where(too_low, upper, middle)
    result = transform(np.where(target == 0, 0, (lower + upper) / 2))
    if not np.allclose(result.std(axis=1, ddof=1), target, atol=2e-10, rtol=1e-8):
        raise AnalyticsError("Matched Bootstrap volatility failed numerical verification.")
    cagr = np.log1p(np.maximum(result, np.nextafter(-1.0, 0.0))).mean(axis=1)
    if not np.allclose(cagr, mean, atol=1e-10, rtol=1e-8):
        raise AnalyticsError("Matched Bootstrap CAGR failed numerical verification.")
    return result


def value_summary(values):
    values = np.asarray(values, dtype=float)
    values = values[np.isfinite(values)]
    if not values.size:
        return dict.fromkeys(("mean", "median", "sd", "p5", "p95", "min", "max", "mae"))
    return {
        "mean": float(values.mean()),
        "median": float(np.median(values)),
        "sd": float(values.std(ddof=1)) if values.size > 1 else None,
        "p5": float(np.quantile(values, 0.05)),
        "p95": float(np.quantile(values, 0.95)),
        "min": float(values.min()),
        "max": float(values.max()),
        "mae": float(np.abs(values).mean()),
    }


def correlations(values):
    centered = values - values.mean(axis=1, keepdims=True)
    norm = np.linalg.norm(centered, axis=1)
    denominator = norm[:, :, None] * norm[:, None, :]
    return np.divide(
        centered.transpose(0, 2, 1) @ centered,
        denominator,
        out=np.full_like(denominator, np.nan),
        where=denominator > 1e-15,
    )


def bootstrap_paths(values, indices, method):
    sample = values[indices]
    return matched_returns(sample, values) if method == "matched" else sample


def diagnostics(values, indices, method, assets):
    def cagr(v):
        with np.errstate(divide="ignore"):
            return np.expm1(np.log1p(v).mean(axis=1) * 12)

    previous_cagr = cagr(values[None])
    previous_vol = values.std(axis=0, ddof=1) * np.sqrt(12)
    previous_corr = correlations(values[None])
    growth, vol, correlation = [], [], []
    for start in range(0, len(indices), BATCH):
        sample = bootstrap_paths(values, indices[start : start + BATCH], method)
        growth.extend(cagr(sample) - previous_cagr)
        vol.extend(sample.std(axis=1, ddof=1) * np.sqrt(12) - previous_vol)
        correlation.extend(correlations(sample) - previous_corr)
    growth, vol, correlation = map(np.asarray, (growth, vol, correlation))
    return {
        "assets": [
            {
                "ticker": a["ticker"],
                "cagr": value_summary(growth[:, i]),
                "volatility": value_summary(vol[:, i]),
            }
            for i, a in enumerate(assets)
        ],
        "correlations": [
            {
                "pair": f"{a['ticker']} / {assets[j]['ticker']}",
                **value_summary(correlation[:, i, j]),
            }
            for i, a in enumerate(assets)
            for j in range(i + 1, len(assets))
        ],
    }


def generate_stability(
    source,
    *,
    _directory,
    settings,
    _report_progress=None,
    _history_revision=None,
    _sample_history_versions=None,
):
    weights = source["weights"]
    rng = np.random.default_rng(settings["random_seed"])
    values = source["values"]
    historical = settings["experiment"] == "historical"
    notes = []
    if historical:
        choices = candidate_sets(
            source, settings["volatility_tolerance"], settings["minimum_months"]
        )
        combos, complete = historical_combinations(
            values,
            choices,
            weights,
            settings["minimum_months"],
            None if settings["selection"] == "full" else settings["samples"],
            rng,
        )
        if not combos:
            raise AnalyticsError(
                "No eligible nonduplicated portfolios with sufficient shared history."
            )
        if settings["selection"] == "sample" and len(combos) < settings["samples"]:
            notes.append(
                "Доступно меньше комбинаций, чем запрошено."
                if complete
                else (
                    "Лимит попыток случайного отбора исчерпан. "
                    "Получено меньше комбинаций, чем запрошено."
                )
            )
        selections = np.asarray([ids for ids, _, _ in combos], dtype=np.int32)
        spans = np.asarray([(a, b) for _, a, b in combos], dtype=np.int32)
        indices = np.empty((0, 0), dtype=np.int32)
        check = None
    else:
        length = settings["months"] or len(values)
        matched = settings["method"] == "matched"
        if matched and np.any(values <= -1):
            raise AnalyticsError("Matched Bootstrap requires monthly returns strictly above -100%.")
        variable = np.ptp(values, axis=0) > 1e-15
        indices = np.empty((settings["generations"], length), dtype=np.int32)
        skipped = 0
        for i in range(len(indices)):
            for _ in range(128):
                draw = stationary_indices(len(values), settings["block_length"], rng, length=length)
                if not matched or np.all(np.ptp(values[draw][:, variable], axis=0) > 1e-15):
                    indices[i] = draw
                    break
                skipped += 1
            else:
                raise AnalyticsError(
                    "Matched Bootstrap could not draw a path with calibratable volatility."
                )
        if skipped:
            notes.append(
                f"Отброшено постоянных выборок: {skipped}. "
                "По постоянному ряду нельзя восстановить ненулевую волатильность."
            )
        selections = spans = np.empty((0, 0), dtype=np.int32)
        check = diagnostics(values, indices, settings["method"], source["assets"])
    meta = {
        **{key: source[key] for key in ("assets", "weights", "months", "return_basis")},
        "history_revision": _history_revision,
        "data_versions": _sample_history_versions,
        "settings": settings,
        "notes": notes,
        "diagnostics": check,
    }
    directory = Path(_directory)
    directory.mkdir(parents=True, exist_ok=True)
    sample_id = uuid4().hex
    temporary = directory / f"{sample_id}.tmp.npz"
    np.savez_compressed(
        temporary,
        meta=json.dumps(meta),
        values=values,
        indices=indices,
        selections=selections,
        spans=spans,
        risk_free=source["risk_free"],
        inflation=source["inflation"],
    )
    os.replace(temporary, directory / f"{sample_id}.npz")
    return {
        "sample_id": sample_id,
        "history_revision": _history_revision,
        "data_versions": _sample_history_versions,
        "count": len(selections) if historical else len(indices),
        "rules": [{"id": key, "label": rule[0]} for key, rule in RULES.items()],
        "period": [source["months"][0], source["months"][-1]],
        "diagnostics": check,
        "notes": notes,
        "fingerprint": hashlib.sha256(
            np.ascontiguousarray(values).tobytes()
            + source["risk_free"].tobytes()
            + source["inflation"].tobytes()
            + indices.tobytes()
            + selections.tobytes()
            + spans.tobytes()
            + json.dumps(settings, sort_keys=True).encode()
        ).hexdigest(),
        "reproducibility": {},
    }


def evaluate_rule(values, weights, risk_free, inflation, calendar, rule, settings):
    _, interval, threshold = RULES[rule]
    monthly = values.transpose(1, 0, 2)
    result = simulate_target_paths(
        monthly,
        weights,
        np.broadcast_to(weights, monthly.shape),
        risk_free=risk_free,
        inflation_factors=inflation,
        tax_months=calendar,
        rebalancing_interval_months=interval,
        threshold_policy=None if threshold is None else ThresholdPolicy(threshold),
        transaction_fee_rate=settings["transaction_fee_rate"],
        capital_gains_tax_rate=settings["capital_gains_tax_rate"],
        liquidate=settings["liquidate"],
        include_turnover=True,
        include_rebalancing_details=True,
    )
    stats = dict(
        zip(
            (*TARGET_PATH_METRICS, *TARGET_PATH_RATIO_METRICS, "annualized_turnover"),
            result[:-1],
            strict=True,
        )
    )
    calmar = np.divide(
        stats["net_cagr"],
        stats["net_drawdown"],
        out=np.full(len(values), np.nan),
        where=stats["net_drawdown"] > 0,
    )
    metrics = np.column_stack(
        (
            stats["net_cagr"],
            stats["net_sharpe"],
            stats["net_sortino"],
            calmar,
            stats["net_volatility"],
            stats["net_drawdown"],
            stats["annualized_capital_gains_tax"],
            stats["annualized_commissions"],
            stats["annualized_turnover"],
        )
    )
    return metrics, result[-1]


def json_numbers(values):
    return np.where(np.isfinite(values), values, None).tolist()


def analyze_stability(
    _panel,
    *,
    _directory,
    sample_id,
    settings,
    _report_progress=None,
    _history_revision=None,
    _current_history_versions=None,
):
    path = Path(_directory) / f"{sample_id}.npz"
    if not path.is_file():
        raise AnalyticsError("Сохранённая выборка недоступна. Создайте её заново.")
    with np.load(path, allow_pickle=False) as pack:
        meta = json.loads(pack["meta"].item())
        used = meta.get("data_versions")
        stale = (
            any(_current_history_versions.get(key) != version for key, version in used.items())
            if _current_history_versions is not None and used is not None
            else _history_revision is not None and meta.get("history_revision") != _history_revision
        )
        if stale:
            raise AnalyticsError("История доходностей обновилась. Сформируйте выборку заново.")
        values, rf, inflation = (pack[key] for key in ("values", "risk_free", "inflation"))
        indices, selections, spans = (pack[key] for key in ("indices", "selections", "spans"))
    rules = settings["rules"] or list(RULES)
    if set(rules) - RULES.keys():
        raise AnalyticsError("Unknown rebalancing rule.")
    rules = list(dict.fromkeys((*rules, "calendar_12", "calendar_None")))
    historical = meta["settings"]["experiment"] == "historical"
    scenario_count = len(selections) if historical else len(indices)
    groups = defaultdict(list)
    if historical:
        for i, span in enumerate(spans):
            groups[tuple(span)].append(i)
    else:
        groups[(0, len(values))] = list(range(scenario_count))
    output = [None] * scenario_count
    position = 0
    months = meta["months"]
    weights = np.asarray(meta["weights"])
    for (start, stop), members in groups.items():
        for offset in range(0, len(members), BATCH):
            selected = members[offset : offset + BATCH]
            if historical:
                chosen = selections[selected]
                scenarios = values[start:stop, chosen].transpose(1, 0, 2)
                sampled_rf = np.broadcast_to(rf[start:stop], scenarios.shape[:2])
                factors = inflation[start:stop] if len(inflation) else None
            else:
                chosen = np.broadcast_to(np.arange(len(weights)), (len(selected), len(weights)))
                draw = indices[selected]
                scenarios = bootstrap_paths(values, draw, meta["settings"]["method"])
                sampled_rf = rf[draw]
                factors = inflation[draw].T[..., None] if len(inflation) else None
            length = scenarios.shape[1]
            calendar_start = int(months[start][-2:]) - 1
            calendar = (np.arange(length) + calendar_start) % 12 + 1
            results = []
            for rule in rules:
                metrics, detail = evaluate_rule(
                    scenarios,
                    weights,
                    sampled_rf,
                    factors,
                    calendar,
                    rule,
                    settings,
                )
                results.append((json_numbers(metrics), detail))
            for i, number in enumerate(selected):
                output[number] = {
                    "history": [months[start], months[stop - 1]],
                    "months": length,
                    "tickers": [meta["assets"][asset]["ticker"] for asset in chosen[i]],
                    "asset_ids": [meta["assets"][asset]["id"] for asset in chosen[i]],
                    "values": [metrics[i] for metrics, _ in results],
                    "counts": [int(detail["counts"][i]) for _, detail in results],
                    "average_weights": [
                        detail["average_weights"][i].tolist() for _, detail in results
                    ],
                    "deviations": [
                        detail["maximum_deviations"][i].tolist() for _, detail in results
                    ],
                }
            position += len(selected)
            if _report_progress:
                _report_progress(
                    {
                        "phase": "scoring",
                        "completed_steps": position,
                        "total_steps": scenario_count,
                    }
                )
    return {
        "sample_id": sample_id,
        "rules": [{"id": key, "label": RULES[key][0]} for key in rules],
        "metrics": METRICS,
        "weights": weights.tolist(),
        "rows": output,
        "settings": settings,
        "return_basis": meta["return_basis"],
        "reproducibility": {"data_versions": used or {}},
    }

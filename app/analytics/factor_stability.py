"""Equal-weight MSCI portfolios evaluated with the shared path simulator."""

import gzip
import json
from hashlib import sha256
from itertools import combinations, groupby
from pathlib import Path
from tempfile import NamedTemporaryFile
from types import SimpleNamespace
from uuid import uuid4

import numpy as np
import pandas as pd
from sqlalchemy import select

from app.analytics.bootstrap import stationary_indices
from app.analytics.data_loader import attach_references, load_validated_series
from app.analytics.models import AnalyticsError
from app.analytics.portfolio_simulator import (
    TARGET_PATH_METRICS,
    TARGET_PATH_RATIO_METRICS,
    ThresholdPolicy,
    simulate_target_paths,
)
from app.analytics.rebalancing_stability import RULES, longest_window
from app.analytics.splitting import historical_windows
from app.db.models import Instrument
from app.ingestion.msci.catalog import FACTORS, REGIONS, SOURCE

HOLD = "calendar_None"
FACTORS_ONLY = FACTORS[1:]
RISK = {"volatility", "drawdown"}
DELTAS = ("cagr", "sharpe", "sortino", "calmar", "volatility", "drawdown")
FIXED = ((1, 2, 3, 4, 5), (1, 2), (1, 2, 3), (1, 5), ())
PRIMARY_REGIONS = ("USA", "EAFE", "EM")


def factor_combinations(factors):
    indexes = tuple(i for i, label in enumerate(FACTORS_ONLY, 1) if label in factors)
    return [group for size in range(1, len(indexes) + 1) for group in combinations(indexes, size)]


def equal_weights(size):
    return np.full(size, 1 / size)


def describe(source, span):
    months = source["months"]
    return [months[span.start], months[span.stop - 1]]


def contiguous(values, columns):
    start, stop = longest_window(np.isfinite(values[:, list(columns)]).all(axis=1))
    return slice(start, stop)


def shared_history(regions):
    if not regions:
        return {}
    first = max(data["months"][0] for data in regions.values())
    last = min(data["months"][-1] for data in regions.values())
    if first > last:
        return {}
    spans = {
        key: slice(data["months"].index(first), data["months"].index(last) + 1)
        for key, data in regions.items()
    }
    valid = np.logical_and.reduce(
        [
            np.isfinite(data["nominal"][spans[key], :][:, [0, *data["selected"]]]).all(axis=1)
            for key, data in regions.items()
        ]
    )
    start, stop = longest_window(valid)
    if stop - start < 2:
        return {}
    return {key: slice(span.start + start, span.start + stop) for key, span in spans.items()}


def scope(source, combo, settings):
    members = tuple(source["selected"]) if settings["history_mode"] == "common" else combo
    return (
        source["joint"]
        if source["joint"] is not None
        else contiguous(source["nominal"], (0, *members))
    )


def archive_warnings(provenance, first, last):
    warnings = []
    for item in provenance:
        archive = item.get("user_approved_archive")
        if archive and archive["start"][:7] <= last and archive["end"][:7] >= first:
            variant = archive.get("variant") or "тип доходности не подтверждён"
            warnings.append(
                f"MSCI {item['code']} · архивный прокси {variant}, "
                f"{archive['start'][:7]} — {archive['end'][:7]}. Официальный сегмент USD GRTR."
            )
    return warnings


def load_sources(session, settings):
    codes = {code for region in settings["regions"] for code in REGIONS[region]}
    instruments = dict(
        session.execute(
            select(Instrument.source_symbol, Instrument.id).where(
                Instrument.source == SOURCE, Instrument.source_symbol.in_(codes)
            )
        ).all()
    )
    selected = [i for i, label in enumerate(FACTORS_ONLY, 1) if label in settings["factors"]]
    regions, unavailable = {}, {}
    for region in settings["regions"]:
        columns, provenance = [], []
        try:
            for code in REGIONS[region]:
                if code not in instruments:
                    columns.append(pd.Series(dtype=float))
                    provenance.append({"code": code, "status": "missing"})
                    continue
                _, row, observations = load_validated_series(session, instruments[code])
                meta = row.source_metadata
                if row.source != SOURCE or row.currency != "USD" or meta.get("variant") != "GRTR":
                    raise AnalyticsError(f"{code}: expected MSCI USD GRTR official history.")
                returns = pd.Series(
                    [float(item.return_value) for item in observations],
                    index=pd.PeriodIndex([item.date for item in observations], freq="M"),
                )
                if returns.index.has_duplicates:
                    raise AnalyticsError(f"{code}: duplicate monthly observations.")
                for item in observations:
                    if item.source_metadata.get("segment") not in {"archive", "msci"}:
                        raise AnalyticsError(f"{code}: unknown source segment.")
                columns.append(returns)
                provenance.append(
                    {
                        "code": code,
                        "official_name": meta.get("official_name"),
                        "currency": row.currency,
                        "official_variant": meta["variant"],
                        "optimization_currency": meta.get("optimization_currency"),
                        "observations": len(returns),
                        "missing_months": (
                            returns.index[-1].ordinal - returns.index[0].ordinal + 1 - len(returns)
                        ),
                        "start": str(returns.index[0]),
                        "end": str(returns.index[-1]),
                        "launch_date": meta.get("launch_date"),
                        "backtested": meta.get("has_backtested_history"),
                        "segments": meta.get("segments", []),
                        "user_approved_archive": meta.get("user_approved_archive"),
                    }
                )
            frame = pd.concat(columns, axis=1)
            if frame.empty:
                raise AnalyticsError("No MSCI history in the local database.")
            start, end = frame.index.min(), frame.index.max()
            if settings["start_date"]:
                start = max(start, pd.Period(settings["start_date"], freq="M"))
            if settings["end_date"]:
                end = min(end, pd.Period(settings["end_date"], freq="M"))
            if start > end:
                raise AnalyticsError("No observations in the selected date range.")
            frame = frame.reindex(pd.period_range(start, end, freq="M"))
            refs = attach_references(
                session,
                SimpleNamespace(
                    returns=pd.DataFrame({"reference": 0.0}, index=frame.index),
                    assets=["reference"],
                    warnings=[],
                ),
                return_basis=settings["return_basis"],
                risk_free_source=settings["risk_free_source"],
                risk_free_rate=settings["risk_free_rate"],
                align_local_tail=True,
            )
            frame = frame.loc[refs.returns.index]
            rf = refs.risk_free_returns
            if rf is None:
                rf = np.full(len(frame), np.expm1(np.log1p(settings["risk_free_rate"]) / 12))
            regions[region] = {
                "months": frame.index.astype(str).tolist(),
                "nominal": frame.to_numpy(dtype=float),
                "risk_free": rf,
                "inflation": getattr(refs, "inflation_factors", None),
                "references": refs.reference_metadata,
                "warnings": refs.warnings,
                "provenance": provenance,
                "selected": selected,
                "joint": None,
            }
        except AnalyticsError as exc:
            unavailable[region] = str(exc)
    if settings["joint_history"] and regions:
        spans = shared_history(regions)
        if not spans:
            raise AnalyticsError("Selected regions have no common calendar history.")
        for key, source in regions.items():
            source["joint"] = spans[key]
    return {"regions": regions, "unavailable": unavailable}


def ratio(numer, denom):
    return np.divide(numer, denom, out=np.full_like(numer, np.nan), where=denom > 1e-12)


def simulate(values, rf, inflation, start_month, rule, settings):
    _, interval, threshold = RULES[rule]
    monthly = values.transpose(1, 0, 2)
    weights = equal_weights(values.shape[-1])
    stats = simulate_target_paths(
        monthly,
        weights,
        np.broadcast_to(weights, monthly.shape),
        risk_free=rf,
        inflation_factors=None if inflation is None else inflation.T[..., None],
        tax_months=(np.arange(monthly.shape[0]) + start_month - 1) % 12 + 1,
        rebalancing_interval_months=interval,
        threshold_policy=None if threshold is None else ThresholdPolicy(threshold),
        transaction_fee_rate=settings["transaction_fee_rate"],
        capital_gains_tax_rate=settings["capital_gains_tax_rate"],
        liquidate=settings["liquidate"],
        include_turnover=True,
        include_monthly=True,
        include_rebalancing_details=True,
    )
    net, gross, details = stats[-3:]
    values = dict(
        zip(
            (*TARGET_PATH_METRICS, *TARGET_PATH_RATIO_METRICS, "annualized_turnover"),
            stats[:-3],
            strict=True,
        )
    )
    values["rebalances"] = details["counts"]
    return values, net, gross


def raw_metrics(stats, monthly, basis):
    drawdown = stats[f"{basis}_drawdown"]
    cagr = stats[f"{basis}_cagr"]
    return {
        "cagr": cagr,
        "drawdown": drawdown,
        "volatility": stats[f"{basis}_volatility"],
        "sharpe": stats[f"{basis}_sharpe"],
        "sortino": stats[f"{basis}_sortino"],
        "calmar": ratio(cagr, drawdown),
        "arithmetic": monthly.mean(axis=1) * 12,
        "downside": np.sqrt(12 * (np.minimum(monthly, 0) ** 2).mean(axis=1)),
        "capital": np.prod(1 + monthly, axis=1),
    }


def clean(value):
    if isinstance(value, (np.ndarray, tuple, list)):
        return [clean(x) for x in value]
    if isinstance(value, dict):
        return {k: clean(v) for k, v in value.items()}
    if isinstance(value, (float, np.floating)):
        return float(value) if np.isfinite(value) else None
    if isinstance(value, np.integer):
        return int(value)
    if isinstance(value, np.bool_):
        return bool(value)
    return value


def summarize(values, *, smaller=False):
    values = np.asarray(values, dtype=float)
    values = values[np.isfinite(values)]
    keys = ("p5", "p25", "median", "p75", "p95")
    if not len(values):
        return dict.fromkeys((*keys, "mean", "sd", "min", "max", "win_rate")) | {"n": 0}
    return dict(zip(keys, np.quantile(values, [0.05, 0.25, 0.5, 0.75, 0.95]), strict=True)) | {
        "mean": values.mean(),
        "sd": values.std(ddof=0),
        "min": values.min(),
        "max": values.max(),
        "win_rate": ((values < 0) if smaller else (values > 0)).mean(),
        "n": len(values),
    }


class Paths:
    def __init__(self, source, indices, start_month, settings):
        self.settings = settings
        self.start_month = start_month
        inflation = source["inflation"]
        self.inflation = None if inflation is None else inflation[indices]
        self.values = source["nominal"][indices]
        if self.inflation is not None:
            self.values = (1 + self.values) / self.inflation[..., None] - 1
        self.rf = source["risk_free"][indices]
        self._runs = {}

    def run(self, columns, rule):
        if len(columns) == 1:
            rule = HOLD
        key = columns, rule
        if key not in self._runs:
            self._runs[key] = self._simulate(columns, rule)
        return self._runs[key]

    def _simulate(self, columns, rule):
        settings = self.settings
        values = self.values[..., list(columns)]
        expense = settings["benchmark_expense"] if columns == (0,) else settings["factor_expense"]
        invested = (1 + values) * (1 - expense) ** (1 / 12) - 1 if expense else values
        stats, net, gross = simulate(
            invested, self.rf, self.inflation, self.start_month, rule, settings
        )
        gross_stats = stats
        if expense or (
            rule.startswith("threshold")
            and settings["transaction_fee_rate"] + settings["capital_gains_tax_rate"]
        ):
            gross_stats, _, gross = simulate(
                values,
                self.rf,
                self.inflation,
                self.start_month,
                rule,
                {**settings, "transaction_fee_rate": 0, "capital_gains_tax_rate": 0},
            )
        metrics = raw_metrics(stats, net, "net")
        for name in (
            "annualized_commissions",
            "annualized_capital_gains_tax",
            "annualized_total_costs",
            "annualized_turnover",
            "rebalances",
        ):
            metrics[name] = stats[name]
        metrics["implementation_expense"] = np.full(len(net), expense)
        metrics["total_annual_costs"] = metrics["annualized_total_costs"] + expense
        return metrics, raw_metrics(gross_stats, gross, "gross"), net, gross

    def compare(self, combo, rule, *, detail=False):
        bench = self.run((0,), HOLD)
        hold = self.run(combo, HOLD) if combo else bench
        chosen = self.run(combo, rule) if combo else bench
        metrics = chosen[0].copy()
        active = chosen[2] - bench[2]
        tracking = (
            active.std(axis=1, ddof=1) * np.sqrt(12)
            if active.shape[1] > 1
            else np.zeros(len(active))
        )
        metrics.update(
            tracking_error=tracking, information_ratio=ratio(active.mean(axis=1) * 12, tracking)
        )
        premiums = {}
        for i, basis in enumerate(("net", "gross")):
            b, h, r = (x[i]["cagr"] for x in (bench, hold, chosen))
            total, selection, rebalance = r - b, h - b, r - h
            if not np.allclose(total, selection + rebalance, atol=1e-12):
                raise AnalyticsError("Factor premium decomposition does not reconcile.")
            premiums[basis] = {
                "total_premium": total,
                "selection_premium": selection,
                "rebalancing_premium": rebalance,
            }
        delta = {key: metrics[key] - bench[0][key] for key in DELTAS} | premiums["net"]
        delta["higher_cagr_no_more_volatility"] = (delta["cagr"] > 0) & (delta["volatility"] <= 0)
        delta["higher_cagr_no_more_drawdown"] = (delta["cagr"] > 0) & (delta["drawdown"] <= 0)
        if not detail:
            # Preserve the benchmark and the shared Buy & Hold path across rules.
            if rule != HOLD and len(combo) > 1:
                self._runs.pop((combo, rule), None)
            return metrics, delta, premiums
        with np.errstate(divide="ignore", invalid="ignore"):
            components = self.values[..., list(combo or (0,))]
            standalone = np.log1p(components).mean(axis=(1, 2)) * 12
            diversity = np.log1p(chosen[3]).mean(axis=1) * 12 - standalone
        paths = {}
        for label, result in zip(
            ("benchmark", "hold", "rebalanced"), (bench, hold, chosen), strict=True
        ):
            wealth = np.r_[1.0, np.cumprod(1 + result[2][0])]
            paths[label] = {
                "wealth": wealth,
                "drawdown": wealth / np.maximum.accumulate(wealth) - 1,
                "metrics": metrics if label == "rebalanced" else result[0],
                "gross_metrics": result[1],
            }
        return {
            "metrics": metrics,
            "delta": delta,
            "premiums": premiums,
            "paths": paths,
            "diversification_return": diversity,
        }


def window_paths(source, spans, settings):
    groups = {}
    for i, span in enumerate(spans):
        group = (
            span.stop - span.start,
            int(source["months"][span.start][-2:]) if settings["capital_gains_tax_rate"] else 1,
        )
        groups.setdefault(group, []).append((i, span))
    return [
        (
            ids,
            Paths(source, np.stack([np.arange(s.start, s.stop) for s in windows]), start, settings),
        )
        for (_, start), items in groups.items()
        for ids, windows in [list(zip(*items, strict=True))]
    ]


def window_results(groups, combo, rule, total):
    output = {}
    for ids, paths in groups:
        _, delta, _ = paths.compare(combo, rule)
        for key, values in delta.items():
            if key not in output:
                output[key] = np.full(total, np.nan)
            output[key][list(ids)] = values
    return output


def windows(span, years, mode):
    length = years * 12 if years else span.stop - span.start
    if length <= 0:
        return []
    step = {"blocks": length, "rolling_12": 12, "rolling_1": 1}[mode]
    return historical_windows(span.stop, length, start=span.start, step=step)


def corr(values):
    centered = values - values.mean(axis=0)
    risk = np.linalg.norm(centered, axis=0)
    return ratio(centered.T @ centered, np.outer(risk, risk))


def correlation_stats(source, combo, span):
    values = source["nominal"][span]
    selected = values[:, list(combo)]
    if source["inflation"] is not None:
        scale = source["inflation"][span, None]
        selected = (1 + selected) / scale - 1
        baseline = (1 + values[:, :1]) / scale - 1
    else:
        baseline = values[:, :1]
    tri = np.triu_indices(len(combo), 1)
    ordinary = corr(selected)[tri]
    active = corr(selected - baseline)[tri]
    ordinary, active = ordinary[np.isfinite(ordinary)], active[np.isfinite(active)]
    vol = selected.mean(axis=1).std(ddof=1) * np.sqrt(12)
    return {
        "mean": ordinary.mean() if len(ordinary) else None,
        "max": ordinary.max() if len(ordinary) else None,
        "mean_active": active.mean() if len(active) else None,
        "equal_weight_volatility": vol,
        "diversification_ratio": selected.std(axis=0, ddof=1).mean() * np.sqrt(12) / vol
        if vol > 1e-12
        else None,
    }


def correlations(source, span, candidates, settings):
    if span.stop - span.start < 2:
        return None
    values = source["nominal"][span]
    values = values[:, [0, *source["selected"]]]
    if source["inflation"] is not None:
        values = (1 + values) / source["inflation"][span, None] - 1
    factors = values[:, 1:]
    benchmark = values[:, :1]
    result = {
        "history": describe(source, span),
        "factors": [FACTORS[i] for i in source["selected"]],
        "ordinary": corr(factors),
        "active": corr(factors - benchmark),
        "diversification": [
            {"combination": combo, "correlations": correlation_stats(source, combo, span)}
            for combo in candidates
        ],
    }
    portfolios = [combo for combo in candidates if len(combo) > 1]
    if portfolios:
        gross_settings = {
            **settings,
            "transaction_fee_rate": 0,
            "capital_gains_tax_rate": 0,
            "factor_expense": 0,
            "benchmark_expense": 0,
            "liquidate": False,
        }
        paths = window_paths(source, [span], gross_settings)[0][1]
        combined = np.column_stack(
            [factors, *(paths.run(combo, "calendar_12")[3][0] for combo in portfolios)]
        )
        count = factors.shape[1]
        ordinary = corr(combined)[count:, :count]
        active = corr(combined - benchmark)[count:, :count]
        result["portfolios"] = [
            {"combination": combo, "ordinary": a, "active": b}
            for combo, a, b in zip(portfolios, ordinary, active, strict=True)
        ]
    return result


def followup_spans(source, combo, span):
    scopes = {
        f"last_{years}": slice(span.stop - years * 12, span.stop)
        for years in (20, 15, 10)
        if span.stop - span.start >= years * 12
    }
    launches = [source["provenance"][i].get("launch_date") for i in (0, *combo)]
    if all(launches):
        # The month containing the launch can include a partially backtested return.
        live = next(
            (i for i in range(span.start, span.stop) if source["months"][i] > max(launches)[:7]),
            span.stop,
        )
        if span.stop - live >= 2:
            scopes["live"] = slice(live, span.stop)
    return scopes


def followups(source, combo, span, settings):
    return {
        name: (describe(source, sub), window_paths(source, [sub], settings)[0][1])
        for name, sub in followup_spans(source, combo, span).items()
    }


def chosen_rules(combo, rules):
    return [HOLD] if len(combo) == 1 else rules


def single(values):
    return {k: v[0] for k, v in values.items()}


def train_test(source, candidates, rules, settings):
    span = source["joint"] or contiguous(source["nominal"], (0, *source["selected"]))
    train_length, test_length = settings["train_years"] * 12, settings["test_years"] * 12
    tests = historical_windows(
        span.stop, test_length, step=test_length, start=span.start + train_length
    )
    folds = []
    for test in tests:
        train = slice(span.start, test.start)
        train_windows = windows(train, settings["window_years"], settings["window_mode"])
        if not train_windows:
            continue
        groups = window_paths(source, train_windows, settings)
        best, selected, rule = (0.0, 0.0, 0), (), HOLD
        for combo in candidates:
            for candidate_rule in chosen_rules(combo, rules):
                outcomes, turnover = [], []
                for _, paths in groups:
                    metrics, delta, _ = paths.compare(combo, candidate_rule)
                    key = "sharpe" if settings["train_criterion"] == "median_sharpe" else "cagr"
                    outcomes.extend(delta[key])
                    turnover.extend(metrics["annualized_turnover"])
                summary = summarize(outcomes)
                criterion = settings["train_criterion"]
                score = summary[
                    {
                        "median_sharpe": "median",
                        "median_cagr": "median",
                        "mean_cagr": "mean",
                        "p5_cagr": "p5",
                        "win_cagr": "win_rate",
                    }[criterion]
                ]
                if score is not None:
                    rank = (round(float(score), 12), -np.mean(turnover), -len(combo))
                    if rank > best:
                        best, selected, rule = rank, combo, candidate_rule
            for _, paths in groups:
                paths._runs.pop((combo, HOLD), None)
        test_paths = window_paths(source, [test], settings)[0][1]
        test_metrics, test_delta, _ = test_paths.compare(selected, rule)
        fixed = {}
        for combo in FIXED:
            if set(combo) <= set(source["selected"]):
                _, outcome, _ = test_paths.compare(combo, "calendar_12")
                fixed["+".join(map(str, combo)) or "benchmark"] = single(outcome)
        folds.append(
            {
                "train": describe(source, train),
                "test": describe(source, test),
                "train_windows": len(train_windows),
                "combination": list(selected),
                "rule": rule,
                "train_score": best[0],
                "metrics": single(test_metrics),
                "delta": single(test_delta),
                "fixed": fixed,
            }
        )
    return folds


def cache_intervals(directory, intervals, rules):
    if directory is None or not intervals:
        return {}
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    cached = {}
    for rule in (HOLD, *rules):
        if rule in cached:
            continue
        items = {
            key: value
            for key, value in intervals.items()
            if key.endswith(f"/{rule}") or "+" not in key.split("/", 1)[0]
        }
        if items:
            artifact = uuid4().hex
            with gzip.open(directory / f"{artifact}.json.gz", "wt", encoding="utf-8") as file:
                json.dump(clean(items), file, allow_nan=False, separators=(",", ":"))
            cached[rule] = artifact
    return cached


def aligned_metrics(
    data,
    periods,
    original_rows,
    settings,
    *,
    include_win_rate=False,
    win_rates=None,
    include_recent_win_rates=False,
):
    """Evaluate rules on the requested common calendar and reuse matching results."""
    dates = {name: describe(data, span) for name, span in periods.items()}
    paths_by_period = {}
    groups = None
    window_indexes = {}
    recent_windows = {}
    if include_recent_win_rates:
        for name, span in periods.items():
            if name == "full":
                continue
            indexes = []
            for window in windows(span, settings["window_years"], settings["window_mode"]):
                key = window.start, window.stop
                recent_windows.setdefault(key, window)
                indexes.append(key)
            window_indexes[name] = indexes
    recent_groups = window_paths(data, list(recent_windows.values()), settings)
    positions = {key: i for i, key in enumerate(recent_windows)}
    rows = []
    for combo, combo_rows in groupby(original_rows, key=lambda row: tuple(row["combination"])):
        for row in combo_rows:
            rule = row["rule"]
            deltas = {}
            for name, span in periods.items():
                original = row if name == "full" else row["recent"].get(name)
                if original is not None and original["history"] == dates[name]:
                    deltas[name] = original["delta"]
                else:
                    if name not in paths_by_period:
                        paths_by_period[name] = window_paths(data, [span], settings)[0][1]
                    deltas[name] = single(paths_by_period[name].compare(combo, rule)[1])
            aligned_row = {"combination": list(combo), "rule": rule, "deltas": deltas}
            if include_win_rate:
                if win_rates is not None:
                    win_rate = win_rates.get(interval_key(combo, rule))
                elif row["history"] == dates["full"]:
                    win_rate = row["summary"].get("cagr", {}).get("win_rate")
                else:
                    if groups is None:
                        spans = windows(
                            periods["full"], settings["window_years"], settings["window_mode"]
                        )
                        groups = window_paths(data, spans, settings)
                        window_count = len(spans)
                    changes = window_results(groups, combo, rule, window_count)
                    win_rate = summarize(changes.get("cagr", []))["win_rate"]
                aligned_row["win_rate"] = win_rate
                if include_recent_win_rates:
                    cagr = window_results(recent_groups, combo, rule, len(recent_windows)).get(
                        "cagr", np.array([])
                    )
                    aligned_row["win_rate_by_period"] = {
                        name: summarize(cagr[[positions[key] for key in indexes]])["win_rate"]
                        for name, indexes in window_indexes.items()
                    }
            rows.append(aligned_row)
        for paths in paths_by_period.values():
            paths._runs.pop((combo, HOLD), None)
        for _, paths in groups or []:
            paths._runs.pop((combo, HOLD), None)
        for _, paths in recent_groups:
            paths._runs.pop((combo, HOLD), None)
    return {"periods": dates, "rows": rows}


def cross_regional(regions, results, settings, spans, win_rates):
    if len(regions) < 2 or not spans:
        return None
    periods = {
        key: {"full": spans[key], **followup_spans(data, data["selected"], spans[key])}
        for key, data in regions.items()
    }
    # Live index history must begin after every selected index has launched.
    if all("live" in period for period in periods.values()):
        live_length = min(period["live"].stop - period["live"].start for period in periods.values())
        for period in periods.values():
            stop = period["full"].stop
            period["live"] = slice(stop - live_length, stop)
    else:
        for period in periods.values():
            period.pop("live", None)

    aligned = {
        key: aligned_metrics(
            data,
            periods[key],
            results[key]["rows"],
            settings,
            include_win_rate=True,
            win_rates=win_rates.get(key),
            include_recent_win_rates=True,
        )
        for key, data in regions.items()
    }
    return {
        "periods": next(iter(aligned.values()))["periods"],
        "regions": {key: value["rows"] for key, value in aligned.items()},
    }


def interval_key(combo, rule):
    return f"{'+'.join(map(str, combo))}/{rule}"


def pooled_window_summary(intervals):
    result = {}
    for key, histories in intervals.items():
        if len(histories) != len(PRIMARY_REGIONS):
            continue
        values = {
            metric: np.concatenate([region[metric] for region in histories])
            for metric in histories[0]
        }
        cagr = values["cagr"]
        values["win_rate_cagr"] = cagr[np.isfinite(cagr)] > 0
        result[key] = {
            metric: summarize(scores, smaller=metric in RISK) for metric, scores in values.items()
        }
    return result


def analyze(source, *, settings, _interval_directory=None, _report_progress=None):
    candidates = [
        x
        for x in factor_combinations(settings["factors"])
        if not settings["count"] or len(x) == settings["count"]
    ]
    rules = settings["rules"]
    regions = source["regions"]
    shared = shared_history(regions)
    primary = {key: data for key, data in regions.items() if key in PRIMARY_REGIONS}
    primary_history = shared if len(primary) == len(regions) else shared_history(primary)
    first_region = next(iter(primary_history), None)
    historical_period = (
        describe(regions[first_region], primary_history[first_region]) if first_region else None
    )
    pool_primary = all(region in primary_history for region in PRIMARY_REGIONS)
    pooled = {}
    win_rates = {}
    result = {}
    total = len(regions) * len(candidates)
    done = 0
    for region, data in regions.items():
        rows, skipped, interval_data = [], [], {}
        base_scope = scope(data, tuple(data["selected"]), settings)
        groups_by_span = {}
        common_span = (
            primary_history.get(region)
            if region in PRIMARY_REGIONS
            else contiguous(data["nominal"], (0, *data["selected"]))
        )
        if common_span is not None and common_span.stop - common_span.start < 2:
            common_span = None
        common_windows = (
            windows(common_span, settings["window_years"], settings["window_mode"])
            if common_span is not None
            else []
        )
        common_dates = [describe(data, interval) for interval in common_windows]
        common_groups = None
        rates = {} if region in shared and common_span == shared[region] else None
        if rates is not None:
            win_rates[region] = rates
        for combo in candidates:
            span = scope(data, combo, settings)
            if span.stop - span.start < 2:
                skipped.append(list(combo))
            else:
                boundaries = span.start, span.stop
                if boundaries not in groups_by_span:
                    slices = windows(span, settings["window_years"], settings["window_mode"])
                    groups_by_span[boundaries] = (
                        window_paths(data, [span], settings)[0][1],
                        slices,
                        window_paths(data, slices, settings),
                    )
                paths, slices, groups = groups_by_span[boundaries]
                recent = followups(data, combo, span, settings)
                correlations_combo = correlation_stats(data, combo, span)
                for rule in chosen_rules(combo, rules):
                    metrics, delta, premiums = paths.compare(combo, rule)
                    changes = window_results(groups, combo, rule, len(slices))
                    rows.append(
                        {
                            "combination": list(combo),
                            "count": len(combo),
                            "rule": rule,
                            "weights": equal_weights(len(combo)),
                            "history": describe(data, span),
                            "months": span.stop - span.start,
                            "metrics": single(metrics),
                            "delta": single(delta),
                            "premiums": {k: single(v) for k, v in premiums.items()},
                            "correlations": correlations_combo,
                            "summary": {
                                k: summarize(v, smaller=k in RISK) for k, v in changes.items()
                            },
                            "recent": {
                                k: {"history": d, "delta": single(p.compare(combo, rule)[1])}
                                for k, (d, p) in recent.items()
                            },
                        }
                    )
                    if common_windows:
                        if slices == common_windows:
                            common_changes = changes
                        else:
                            if common_groups is None:
                                common_groups = window_paths(data, common_windows, settings)
                            common_changes = window_results(
                                common_groups, combo, rule, len(common_windows)
                            )
                        key = interval_key(combo, rule)
                        interval_data[key] = {"history": common_dates, "metrics": common_changes}
                        if rates is not None:
                            rates[key] = summarize(common_changes["cagr"])["win_rate"]
                        if pool_primary and region in PRIMARY_REGIONS:
                            pooled.setdefault(key, []).append(common_changes)
                paths._runs.pop((combo, HOLD), None)
                for _, g in groups:
                    g._runs.pop((combo, HOLD), None)
                for _, g in common_groups or []:
                    g._runs.pop((combo, HOLD), None)
            done += 1
            if _report_progress:
                _report_progress(
                    {"phase": "scoring", "completed_steps": done, "total_steps": total}
                )
        archive = cache_intervals(_interval_directory, interval_data, rules)
        warnings = list(data["warnings"])
        if rows:
            warnings.extend(
                archive_warnings(
                    data["provenance"],
                    min(row["history"][0] for row in rows),
                    max(row["history"][1] for row in rows),
                )
            )
        sensitivity = None
        correlation_periods = {}
        if base_scope.stop - base_scope.start >= 2:
            comparison_periods = {
                "full": base_scope,
                **followup_spans(data, data["selected"], base_scope),
            }
            if rows:
                sensitivity = aligned_metrics(
                    data, comparison_periods, rows, settings, include_win_rate=True
                )
                sensitivity["rules"] = rules
            correlation_periods = {
                name: correlations(data, span, candidates, settings)
                for name, span in comparison_periods.items()
            }
        result[region] = {
            "rows": rows,
            "skipped": skipped,
            "intervals": {} if archive else interval_data,
            "interval_cache": archive,
            "historical_period": describe(data, common_span) if common_span is not None else None,
            "rebalancing": sensitivity,
            "correlations": correlation_periods.pop("full", None),
            "correlation_periods": correlation_periods,
            "provenance": data["provenance"],
            "references": data["references"],
            "warnings": warnings,
            "train": train_test(data, candidates, rules, settings)
            if settings["train_test"]
            else [],
        }
    if _report_progress and len(source["regions"]) > 1:
        _report_progress({"phase": "summarizing", "completed_steps": done, "total_steps": total})
    return {
        "regions": clean(result),
        "cross_regional": clean(cross_regional(regions, result, settings, shared, win_rates)),
        "historical_period": historical_period,
        "historical_summary": clean(pooled_window_summary(pooled)) if pool_primary else None,
        "unavailable": source["unavailable"],
        "rules": rule_list(),
        "reproducibility": {},
    }


def rule_list():
    return [{"id": key, "label": info[0]} for key, info in RULES.items()]


def detail(source, *, settings, region, combo, rule):
    data = source["regions"].get(region)
    if data is None:
        raise AnalyticsError("Region is unavailable.")
    span = scope(data, combo, settings)
    if span.stop - span.start < 2 or not np.isfinite(data["nominal"][span, list(combo)]).all():
        raise AnalyticsError("Insufficient history for this combination.")
    paths = window_paths(data, [span], settings)[0][1]
    result = paths.compare(combo, rule, detail=True)
    wealth = result["paths"]["rebalanced"]["wealth"]
    benchmark = result["paths"]["benchmark"]["wealth"]
    result["relative"] = ratio(wealth, benchmark)
    rolling = np.full(len(wealth), np.nan)
    if len(wealth) > 36:
        rolling[36:] = ratio(wealth[36:], wealth[:-36]) ** (1 / 3) - ratio(
            benchmark[36:], benchmark[:-36]
        ) ** (1 / 3)
    result["rolling_cagr_difference"] = rolling
    prev = str(pd.Period(data["months"][span.start], freq="M") - 1)
    return {
        **clean(result),
        "region": region,
        "combination": list(combo),
        "rule": chosen_rules(combo, [rule])[0],
        "months": [prev, *data["months"][span]],
        "reproducibility": {},
    }


def joint_bootstrap_spans(sources, settings):
    spans = {key: contiguous(data["nominal"], (0, 1, 2, 3, 4, 5)) for key, data in sources.items()}
    if settings["joint_history"] and spans:
        calendar = set.intersection(*(set(sources[k]["months"][s]) for k, s in spans.items()))
        if not calendar:
            raise AnalyticsError(
                "Joint bootstrap requires all six indices in every selected region on common dates."
            )
        first, last = min(calendar), max(calendar)
        spans = {
            key: slice(data["months"].index(first), data["months"].index(last) + 1)
            for key, data in sources.items()
        }
    return spans


def sampling_specs(sources, settings):
    spans = joint_bootstrap_spans(sources, settings)
    joint_hash = None
    if settings["joint_history"] and spans:
        h = sha256()
        for key, span in spans.items():
            h.update(sources[key]["nominal"][span].tobytes())
        joint_hash = h.hexdigest()
    specs = {}
    for key, span in spans.items():
        count = span.stop - span.start
        if count < 2:
            continue
        length = settings["bootstrap_years"] * 12 or count
        months = sources[key]["months"][span]
        digest = joint_hash or sha256(sources[key]["nominal"][span].tobytes()).hexdigest()
        sample_id = sha256(
            repr(
                (
                    "factor-stationary-v1",
                    months,
                    digest,
                    length,
                    settings["bootstrap_iterations"],
                    settings["block_length"],
                    settings["random_seed"],
                )
            ).encode()
        ).hexdigest()
        specs[key] = (sample_id, span, length)
    return specs


def generate_samples(source, *, settings, directory):
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    results = {}
    for region, (sample_id, span, length) in sampling_specs(source["regions"], settings).items():
        path = directory / f"{sample_id}.npy"
        if not path.exists():
            rng = np.random.default_rng(settings["random_seed"])
            n = span.stop - span.start
            indices = np.stack(
                [
                    stationary_indices(n, settings["block_length"], rng, length=length)
                    for _ in range(settings["bootstrap_iterations"])
                ]
            )
            with NamedTemporaryFile(dir=directory, suffix=".npy", delete=False) as temp:
                np.save(temp, indices, allow_pickle=False)
                temporary = Path(temp.name)
            try:
                temporary.replace(path)
            finally:
                temporary.unlink(missing_ok=True)
        results[region] = {
            "id": sample_id,
            "history": describe(source["regions"][region], span),
            "months": length,
            "iterations": settings["bootstrap_iterations"],
        }
    return {"samples": results, "unavailable": source["unavailable"], "reproducibility": {}}


def analyze_bootstrap(source, *, settings, directory, sample_ids, _report_progress=None):
    specs = sampling_specs(source["regions"], settings)
    if {key: s[0] for key, s in specs.items()} != sample_ids:
        raise AnalyticsError(
            "Bootstrap source history or settings changed. Generate new trajectories."
        )
    results = {}
    candidates = [
        x
        for x in factor_combinations(settings["factors"])
        if not settings["count"] or len(x) == settings["count"]
    ]
    total = len(specs) * len(candidates)
    done = 0
    for key, (sample_id, span, length) in specs.items():
        data = source["regions"][key]
        path = Path(directory) / f"{sample_id}.npy"
        if not path.is_file():
            raise AnalyticsError("Bootstrap trajectories are unavailable. Generate a new sample.")
        indices = np.load(path, allow_pickle=False)
        if indices.shape != (settings["bootstrap_iterations"], length):
            raise AnalyticsError("Bootstrap index dimensions do not match the request.")
        paths = Paths(data, indices + span.start, int(data["months"][span.start][-2:]), settings)
        rows = []
        for combo in candidates:
            for rule in chosen_rules(combo, settings["rules"]):
                metrics, delta, premiums = paths.compare(combo, rule)
                rows.append(
                    {
                        "combination": list(combo),
                        "count": len(combo),
                        "rule": rule,
                        "summary": {k: summarize(v, smaller=k in RISK) for k, v in delta.items()},
                        "metrics": {k: summarize(v) for k, v in metrics.items()},
                        "premiums": {
                            k: {key: summarize(v) for key, v in item.items()}
                            for k, item in premiums.items()
                        },
                    }
                )
            paths._runs.pop((combo, HOLD), None)
            done += 1
            if _report_progress:
                _report_progress(
                    {"phase": "scoring", "completed_steps": done, "total_steps": total}
                )
        history = describe(data, span)
        results[key] = {
            "sample_id": sample_id,
            "history": history,
            "months": length,
            "rows": rows,
            "warnings": [*data["warnings"], *archive_warnings(data["provenance"], *history)],
        }
    return {
        "regions": clean(results),
        "unavailable": source["unavailable"],
        "rules": rule_list(),
        "reproducibility": {},
    }

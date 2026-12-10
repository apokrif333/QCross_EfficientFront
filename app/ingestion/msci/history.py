"""Validate index levels, compare overlapping returns and splice compatible histories."""

from calendar import monthrange
from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal
from math import sqrt
from statistics import fmean, median, pstdev

import numpy as np

from app.ingestion.msci.catalog import CURRENCY, VARIANT

MIN_OVERLAP = 36


def month_end(day: date) -> date:
    return day.replace(day=monthrange(day.year, day.month)[1])


def month_number(day: date) -> int:
    return day.year * 12 + day.month


def consecutive_days(days):
    runs = []
    for day in sorted(days):
        if not runs or month_number(day) != month_number(runs[-1][-1]) + 1:
            runs.append([])
        runs[-1].append(day)
    return runs


@dataclass(frozen=True)
class Levels:
    code: str
    name: str
    values: dict[date, Decimal]
    origin: str
    currency: str | None = None
    variant: str | None = None
    launch: date | None = None
    optimization_currency: str | None = None
    frequency: str = "monthly"
    variant_reference: str | None = None

    @property
    def quantum(self) -> float:
        return float(min(Decimal(1).scaleb(v.as_tuple().exponent) for v in self.values.values()))

    def returns(self) -> dict[date, Decimal]:
        return {
            day: self.values[day] / self.values[prev] - 1
            for run in consecutive_days(self.values)
            for prev, day in zip(run, run[1:], strict=False)
        }


def monthly_levels(rows, through: date, *, monthly: bool = False):
    values = {}
    observed = set()
    multiple = False
    for day, level in sorted(rows, key=lambda pair: pair[0]):
        if day in observed:
            raise ValueError(f"Duplicate level date: {day}")
        if not level.is_finite() or level <= 0:
            raise ValueError(f"Invalid index level: {day}")
        observed.add(day)
        month = month_end(day)
        if month > through:
            continue
        if month in values:
            if monthly:
                raise ValueError(f"Duplicate month in official data: {month}")
            multiple = True
        values[month] = level
    if not values:
        raise ValueError("No index levels in completed months")
    return values, "daily" if multiple else "monthly"


def compare(archive: Levels, fresh: Levels) -> dict:
    old, new = archive.returns(), fresh.returns()
    days = sorted(old.keys() & new.keys())
    report = {
        "overlap_months": len(days),
        "continuous_overlap_months": max(map(len, consecutive_days(days)), default=0),
        "mae": None,
        "rmse": None,
        "max_absolute_difference": None,
        "correlation": None,
        "mean_difference": None,
        "material_dates": [],
    }
    if days:
        left = [float(old[day]) for day in days]
        right = [float(new[day]) for day in days]
        differences = [a - b for a, b in zip(left, right, strict=True)]
        archive_q, fresh_q = archive.quantum, fresh.quantum
        bounds = []
        for day, a, b in zip(days, left, right, strict=True):
            previous = day.replace(day=1) - date.resolution
            # The return changes when either rounded level moves half a tick.
            bound = 1e-9
            for levels, quantum, ret in ((archive, archive_q, a), (fresh, fresh_q, b)):
                denominator = float(levels.values[previous]) - quantum / 2
                bound += quantum / 2 * (2 + ret) / denominator if denominator > 0 else np.inf
            bounds.append(bound)
        report.update(
            mae=fmean(map(abs, differences)),
            rmse=sqrt(fmean(d * d for d in differences)),
            max_absolute_difference=max(map(abs, differences)),
            correlation=float(np.corrcoef(left, right)[0, 1])
            if len(days) > 1 and pstdev(left) and pstdev(right)
            else None,
            mean_difference=fmean(differences),
            material_dates=[
                day.isoformat()
                for day, d, b in zip(days, differences, bounds, strict=True)
                if abs(d) > b
            ],
        )
    if archive.code != fresh.code:
        reason = "different_index"
    elif archive.variant not in (None, VARIANT):
        reason = "wrong_return_variant"
    elif archive.currency not in (None, CURRENCY):
        reason = "wrong_currency"
    elif report["continuous_overlap_months"] < MIN_OVERLAP:
        reason = "insufficient_continuous_overlap"
    elif max(bounds) > 0.0005:
        reason = "insufficient_level_precision"
    elif report["material_dates"]:
        reason = "returns_differ_beyond_rounding"
    elif abs(report["mean_difference"]) > max(1e-9, median(bounds) / sqrt(len(days))):
        reason = "systematic_return_difference"
    else:
        reason = "compatible"
    return dict(report, status=reason)


@dataclass
class History:
    official: Levels
    archive: Levels | None
    normalized_levels: dict[date, Decimal]
    returns: dict[date, Decimal]
    archive_months: set[date] = field(default_factory=set)
    comparisons: list[dict] = field(default_factory=list)
    user_approved_archive: bool = False


def merge(
    fresh: Levels, candidates: list[Levels], *, approved_archive: Levels | None = None
) -> History:
    baseline = min(fresh.values)
    prefix, selected, checks = [], None, []
    if approved_archive is not None:
        candidates = [
            approved_archive,
            *(x for x in candidates if x.origin != approved_archive.origin),
        ]
    for candidate in candidates:
        check = compare(candidate, fresh)
        check["archive"] = candidate.origin
        checks.append(check)
        approved = candidate is approved_archive
        if approved:
            check["selection"] = "user_approved_proxy"
            if candidate.code != fresh.code or candidate.currency not in (None, CURRENCY):
                raise ValueError(
                    f"Invalid identity or currency for approved archive {candidate.origin}"
                )
            if check["continuous_overlap_months"] < MIN_OVERLAP:
                raise ValueError(
                    f"Insufficient continuous overlap for approved archive {candidate.origin}"
                )
        elif approved_archive is not None or check["status"] != "compatible":
            continue
        runs = consecutive_days(day for day in candidate.values if day <= baseline)
        if not runs or runs[-1][-1] != baseline or len(runs[-1]) < 2:
            if approved:
                raise ValueError(
                    f"No continuous extension to the official anchor in {candidate.origin}"
                )
            checks[-1]["status"] = "no_contiguous_extension"
            continue
        if not prefix or runs[-1][0] < prefix[0]:
            prefix, selected = runs[-1], candidate
    if selected:
        archive_base = selected.values[prefix[0]]
        normalized = {day: selected.values[day] / archive_base * 100 for day in prefix}
        official_base = normalized[baseline]
        earlier = {
            day: selected.values[day] / selected.values[prev] - 1
            for prev, day in zip(prefix, prefix[1:], strict=False)
        }
    else:
        normalized, earlier, official_base = {}, {}, Decimal(100)
    normalized.update(
        {day: level / fresh.values[baseline] * official_base for day, level in fresh.values.items()}
    )
    return History(
        fresh,
        selected,
        normalized,
        earlier | fresh.returns(),
        set(earlier),
        checks,
        user_approved_archive=approved_archive is not None,
    )

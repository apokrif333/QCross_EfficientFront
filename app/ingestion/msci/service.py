"""MSCI storage through the same instrument/return tables as portfolio data."""

from dataclasses import dataclass
from datetime import UTC, date, datetime
from decimal import Decimal

from sqlalchemy import select

from app.db.models import Instrument, MonthlyReturn, ReturnSeries
from app.ingestion.msci.catalog import CURRENCY, FREQUENCY, SOURCE, SOURCE_PAGE, SPECS, VARIANT
from app.ingestion.msci.history import History, Levels, month_end
from app.ingestion.returns import ReturnObservation
from app.repositories.returns import ReturnRepository


def segments(observations):
    ordered = [(item.date, item.source_metadata["segment"]) for item in observations]
    runs = []
    for day, source in ordered:
        if (
            not runs
            or runs[-1]["source"] != source
            or runs[-1]["end"] != (day.replace(day=1) - date.resolution).isoformat()
        ):
            runs.append({"start": day.isoformat(), "end": day.isoformat(), "source": source})
        else:
            runs[-1]["end"] = day.isoformat()
    return runs


def descriptive_metadata(official: Levels) -> dict:
    spec = SPECS[official.code]
    return {
        "msci_index_code": official.code,
        "official_name": official.name,
        "region": spec.region,
        "factor": spec.factor,
        "currency": CURRENCY,
        "variant": VARIANT,
        "frequency": FREQUENCY,
        "base_value": 100,
        "estimated_etf_expenses_applied": False,
        "launch_date": official.launch.isoformat() if official.launch else None,
        "optimization_currency": official.optimization_currency,
        "analytics_groups": ["Equity"],
    }


@dataclass
class MsciReturnData:
    source_symbol: str
    observations: list[ReturnObservation]
    storage_metadata: dict
    extracted_at: datetime
    source: str = SOURCE
    currency: str = CURRENCY
    source_url: str = SOURCE_PAGE

    @property
    def start_date(self):
        return self.observations[0].date

    @property
    def end_date(self):
        return self.observations[-1].date

    @property
    def is_extended_history(self):
        return self.storage_metadata.get("archive_month_count", 0) > 0

    def require_valid(self):
        if self.source_symbol not in SPECS or not self.observations:
            raise ValueError("No valid MSCI monthly returns")
        if (self.storage_metadata.get("currency"), self.storage_metadata.get("variant")) != (
            CURRENCY,
            VARIANT,
        ):
            raise ValueError("MSCI storage requires USD GRTR")
        days = [observation.date for observation in self.observations]
        if days != sorted(set(days)) or any(day != month_end(day) for day in days):
            raise ValueError("MSCI dates must be unique, ordered month ends")
        if any(
            not item.return_value.is_finite()
            or item.return_value <= -1
            or item.source_metadata.get("segment") not in {"msci", "archive"}
            for item in self.observations
        ):
            raise ValueError("Invalid MSCI monthly return or provenance")


def observation(day, ret, level, source: Levels, *, archive=False, launch=None):
    segment = "archive" if archive else "msci"
    return ReturnObservation(
        date=day,
        return_value=ret.quantize(Decimal("0.000000000000000001")),
        quality_flag=f"msci_{segment}",
        source_metadata={
            "segment": segment,
            "reference": source.origin,
            "index_level": str(level),
            "backtested": day < launch if launch else None,
        },
    )


def data_for_history(history: History, extracted_at: datetime) -> MsciReturnData:
    official = history.official
    if (official.currency, official.variant) != (CURRENCY, VARIANT):
        raise ValueError("Fresh MSCI levels must be USD GRTR")
    rows = [
        observation(
            day,
            ret,
            history.normalized_levels[day],
            history.archive if day in history.archive_months else official,
            archive=day in history.archive_months,
            launch=official.launch,
        )
        for day, ret in sorted(history.returns.items())
    ]
    baseline = min(history.normalized_levels)
    meta = dict(
        descriptive_metadata(official),
        extraction_method="msci_index_levels",
        level_baseline=baseline.isoformat(),
        fresh_start=next(iter(official.returns()), None),
        archive_month_count=len(history.archive_months),
        merge_status="enriched" if history.archive else "official_only",
        merged_at=extracted_at.isoformat(),
        compatibility=history.comparisons,
        segments=segments(rows),
        has_backtested_history=(
            any(row.date < official.launch for row in rows) if official.launch else None
        ),
    )
    if meta["fresh_start"]:
        meta["fresh_start"] = meta["fresh_start"].isoformat()
    if history.user_approved_archive:
        archive = history.archive
        meta["user_approved_archive"] = {
            "file": archive.origin,
            "series_name": archive.name,
            "start": min(history.archive_months).isoformat(),
            "end": max(history.archive_months).isoformat(),
            "currency": archive.currency,
            "variant": archive.variant,
            "variant_reference": archive.variant_reference,
            "compatibility_status": history.comparisons[0]["status"],
        }
        meta["merge_status"] = "enriched_user_approved_proxy"
        for row in rows:
            if row.date in history.archive_months:
                row.source_metadata.update(
                    archive_validation="user_approved_proxy", archive_variant=archive.variant
                )
    return MsciReturnData(official.code, rows, meta, extracted_at)


class MsciService:
    def __init__(self, factory):
        self.factory = factory
        self.repository = ReturnRepository(factory, source=SOURCE)

    def verified_indexes(self) -> dict[str, dict]:
        with self.factory() as session:
            rows = session.execute(
                select(Instrument.source_symbol, Instrument.raw_metadata).where(
                    Instrument.source == SOURCE, Instrument.source_symbol.in_(SPECS)
                )
            )
            return {code: metadata for code, metadata in rows if metadata.get("official_name")}

    def store(self, history: History) -> dict:
        data = data_for_history(history, datetime.now(UTC))
        data.require_valid()
        spec = SPECS[data.source_symbol]
        with self.factory.begin() as session:
            instrument = session.scalar(
                select(Instrument).where(
                    Instrument.source == SOURCE,
                    Instrument.source_symbol == spec.code,
                )
            )
            if instrument is None:
                instrument = Instrument(
                    source=SOURCE,
                    source_symbol=spec.code,
                    ticker=f"MSCI-{spec.code}",
                    name=spec.label,
                    category="MSCI",
                    subcategory=spec.region,
                    currency=CURRENCY,
                    available_currencies=[CURRENCY],
                    asset_type="Index",
                    source_url=SOURCE_PAGE,
                    raw_metadata=descriptive_metadata(history.official),
                )
                session.add(instrument)
                session.flush()
            instrument_id = instrument.id
        existing = self.repository.series(instrument_id, CURRENCY)
        if existing is not None:
            with self.factory() as session:
                old = list(
                    session.scalars(
                        select(MonthlyReturn)
                        .where(
                            MonthlyReturn.series_id == existing.id,
                        )
                        .order_by(MonthlyReturn.date)
                    )
                )
            new = data.observations
            if {item.date for item in old} - {item.date for item in new}:
                raise ValueError("New import does not cover every existing MSCI month")
            previous_meta = {k: v for k, v in existing.source_metadata.items() if k != "merged_at"}
            new_meta = {k: v for k, v in data.storage_metadata.items() if k != "merged_at"}
            if (
                previous_meta == new_meta
                and len(old) == len(new)
                and all(
                    a.return_value == b.return_value
                    and a.quality_flag == b.quality_flag
                    and all(a.source_metadata.get(k) == v for k, v in b.source_metadata.items())
                    for a, b in zip(old, new, strict=True)
                )
            ):
                return {"accepted": True, "inserted": 0, "updated": 0, "series_id": existing.id}
        result = self.repository.synchronize(
            instrument_id, data, accept_revisions=True, refresh_observation_metadata=True
        )
        with self.factory.begin() as session:
            session.get(Instrument, instrument_id).raw_metadata = descriptive_metadata(
                history.official
            )
        return result

    def append(self, series_id: int, fresh: Levels, first_missing: date, through: date):
        if (fresh.currency, fresh.variant) != (CURRENCY, VARIANT):
            raise ValueError("MSCI refresh requires USD GRTR")
        anchor = first_missing.replace(day=1) - date.resolution
        if anchor not in fresh.values:
            raise ValueError("MSCI refresh lacks the preceding monthly level")
        with self.factory.begin() as session:
            series = session.get(ReturnSeries, series_id)
            instrument = session.get(Instrument, series.instrument_id)
            if (
                series.source != SOURCE
                or instrument.source != SOURCE
                or instrument.source_symbol != fresh.code
            ):
                raise ValueError("MSCI series identity changed")
            old_anchor = session.scalar(
                select(MonthlyReturn).where(
                    MonthlyReturn.series_id == series_id,
                    MonthlyReturn.date == anchor,
                )
            )
            if old_anchor is None:
                raise ValueError("MSCI local series lacks a normalization anchor")
            base = Decimal(old_anchor.source_metadata["index_level"])
            launch = instrument.raw_metadata.get("launch_date")
            launch = date.fromisoformat(launch) if launch else fresh.launch
            rows = [
                observation(
                    day,
                    value,
                    fresh.values[day] / fresh.values[anchor] * base,
                    fresh,
                    launch=launch,
                )
                for day, value in fresh.returns().items()
                if first_missing <= day <= through
            ]
            if not rows:
                return None
            data = MsciReturnData(fresh.code, rows, series.source_metadata, datetime.now(UTC))
            # extend_history opens an immediate transaction on SQLite. The preceding
            # reads use SQLite's legacy read transaction mode, as in other providers.
            result = self.repository.extend_history(
                session,
                series_id,
                data,
                recent_from=first_missing,
                recent_through=through,
            )
            if result.latest_added:
                observations = session.scalars(
                    select(MonthlyReturn)
                    .where(
                        MonthlyReturn.series_id == series_id,
                    )
                    .order_by(MonthlyReturn.date)
                ).all()
                metadata = dict(series.source_metadata, segments=segments(observations))
                if metadata.get("launch_date") is None and launch:
                    metadata["launch_date"] = launch.isoformat()
                    metadata["has_backtested_history"] = (
                        date.fromisoformat(metadata["level_baseline"]) < launch
                    )
                series.source_metadata = metadata
            return result.latest_added

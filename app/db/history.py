"""Versions of the observations a calculation reads from its database snapshot."""

import hashlib
import json
from contextvars import ContextVar
from datetime import UTC

from sqlalchemy import select

from app.db.models import ReturnSeries
from app.ingestion.lazyportfolio.macro_service import inflation_status

history_usage: ContextVar[dict[str, str] | None] = ContextVar("history_usage", default=None)


def series_version(count, updated):
    return f"{count}:{updated.replace(tzinfo=updated.tzinfo or UTC).astimezone(UTC).isoformat()}"


def track_series(series):
    used = history_usage.get()
    if used is not None:
        used[str(series.id)] = series_version(series.observation_count, series.last_updated_at)


def track_inflation(version):
    used = history_usage.get()
    if used is not None:
        used["inflation"] = version


def current_history(session):
    versions = {
        str(series_id): series_version(count, updated)
        for series_id, count, updated in session.execute(
            select(ReturnSeries.id, ReturnSeries.observation_count, ReturnSeries.last_updated_at)
        )
    }
    inflation_version, month = inflation_status(session)
    if inflation_version is not None:
        versions["inflation"] = inflation_version
    return versions, month


def history_revision(versions):
    return hashlib.sha256(json.dumps(versions, sort_keys=True).encode()).hexdigest()

from datetime import date, datetime
from typing import Literal

from pydantic import BaseModel, Field


class MissingHistory(BaseModel):
    ticker: str
    currency: str
    from_month: str
    reason: Literal["pending", "unpublished", "error"] = "pending"


class HistoryExtension(BaseModel):
    ticker: str
    currency: str
    previous_start_date: date
    new_start_date: date
    added_observations: int


class MonthlyRefreshStatus(BaseModel):
    state: Literal[
        "idle", "checking", "skipped", "current", "updating", "waiting", "failed", "disabled"
    ] = "idle"
    target_month: str | None = None
    latest_month: str | None = None
    latest_published_inflation_month: str | None = None
    missing_instruments: int = 0
    total_pairs: int = 0
    processed_pairs: int = 0
    updated_instruments: int = 0
    extended_instruments: int = 0
    historical_observations_added: int = 0
    extensions: list[HistoryExtension] = Field(default_factory=list)
    missing: list[MissingHistory] = Field(default_factory=list)
    last_successful_check: datetime | None = None
    last_successful_extension_check: datetime | None = None
    next_retry_at: datetime | None = None
    history_revision: str | None = None
    data_versions: dict[str, str] = Field(default_factory=dict)


class RefreshPriority(BaseModel):
    portfolio_ids: list[int] = Field(default_factory=list, max_length=30)
    visible_ids: list[int] = Field(default_factory=list, max_length=300)

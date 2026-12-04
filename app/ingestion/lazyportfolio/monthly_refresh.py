import asyncio
import hashlib
import logging
import os
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from threading import Event
from zoneinfo import ZoneInfo

from pydantic import Field
from sqlalchemy import Engine, func, select, text
from sqlalchemy.orm import Session, sessionmaker

from app.config import Settings
from app.db.models import Instrument, MonthlyRefreshState, MonthlyReturn, ReturnSeries
from app.ingestion.lazyportfolio.backtester import PairNotAvailable
from app.ingestion.lazyportfolio.client import FetchError
from app.ingestion.lazyportfolio.return_pairs import ReturnPairService
from app.ingestion.lazyportfolio.returns_models import ReturnExtractionError
from app.ingestion.lazyportfolio.service import SOURCE
from app.repositories.returns import ReturnRepository
from app.schemas.monthly_refresh import HistoryExtension, MissingHistory, MonthlyRefreshStatus

logger = logging.getLogger(__name__)
PUBLICATION_ZONE = ZoneInfo("America/New_York")
ADVISORY_LOCK_KEY = 5463181847567272013
HISTORY_CHECK_INTERVAL = timedelta(days=1)


@dataclass(frozen=True)
class StoredPair:
    series_id: int
    ticker: str
    currency: str
    recent_from: date | None

    def missing(self) -> MissingHistory | None:
        if self.recent_from is None:
            return None
        return MissingHistory(
            ticker=self.ticker,
            currency=self.currency,
            from_month=self.recent_from.strftime("%Y-%m"),
        )


@dataclass(frozen=True)
class Inventory:
    pairs: list[StoredPair]
    latest_month: str | None
    revision: str

    def missing(self) -> list[MissingHistory]:
        return [item for pair in self.pairs if (item := pair.missing()) is not None]


class RefreshSnapshot(MonthlyRefreshStatus):
    # Shared by all workers and kept private by the API response model.
    left_checked_at: dict[int, datetime] = Field(default_factory=dict)


@contextmanager
def refresh_lock(engine: Engine) -> Iterator[bool]:
    """A database-scoped lock that the OS or database releases when a worker exits."""
    if engine.dialect.name == "postgresql":
        with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as connection:
            params = {"key": ADVISORY_LOCK_KEY}
            acquired = bool(connection.scalar(text("SELECT pg_try_advisory_lock(:key)"), params))
            try:
                yield acquired
            finally:
                if acquired:
                    try:
                        connection.execute(text("SELECT pg_advisory_unlock(:key)"), params)
                    except Exception:
                        connection.invalidate()
                        raise
        return

    database = engine.url.database
    if not database or database == ":memory:":
        # An in-memory database belongs to this process and app.
        yield True
        return
    database_path = Path(database).resolve()
    lock_path = database_path.with_name(f"{database_path.name}.monthly-refresh.lock")
    with lock_path.open("ab+") as lock:
        lock.seek(0)
        if os.name == "nt":
            import msvcrt

            try:
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            except PermissionError:
                yield False
                return
        else:
            import fcntl

            try:
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                yield False
                return
        # Closing the unlocked or locked descriptor releases any lock held by it.
        yield True


def next_month(day: date) -> date:
    return (day.replace(day=28) + timedelta(days=4)).replace(day=1)


class MonthlyRefresh:
    def __init__(
        self,
        settings: Settings,
        engine: Engine,
        factory: sessionmaker[Session],
        *,
        now: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        self.settings = settings
        self.engine = engine
        self.factory = factory
        self.repository = ReturnRepository(factory, source=SOURCE)
        self.now = now
        self.task: asyncio.Task[MonthlyRefreshStatus] | None = None
        self.stopping = Event()

    def trigger(self) -> asyncio.Task[MonthlyRefreshStatus] | None:
        if not self.settings.returns_refresh_enabled or self.stopping.is_set():
            return None
        if self.task is None or self.task.done():
            self.task = asyncio.create_task(asyncio.to_thread(self._run))
        return self.task

    async def wait(self) -> MonthlyRefreshStatus:
        task = self.trigger()
        if task is None:
            return MonthlyRefreshStatus(state="disabled")
        return await asyncio.shield(task)

    async def close(self) -> None:
        self.stopping.set()
        if self.task is not None:
            await asyncio.shield(self.task)

    async def status(self) -> MonthlyRefreshStatus:
        if not self.settings.returns_refresh_enabled:
            return MonthlyRefreshStatus(state="disabled")
        try:
            status = await asyncio.to_thread(self._load_status)
        except Exception:
            return MonthlyRefreshStatus(state="failed")
        if self.task is not None and not self.task.done() and status.state != "updating":
            status.state = "checking"
        return status

    def _load_status(self) -> RefreshSnapshot:
        with self.factory() as session:
            row = session.get(MonthlyRefreshState, 1)
            return RefreshSnapshot.model_validate(row.status) if row else RefreshSnapshot()

    def _save_status(self, status: RefreshSnapshot, *, session: Session | None = None) -> None:
        if session is None:
            with self.factory.begin() as transaction:
                self._save_status(status, session=transaction)
            return
        row = session.get(MonthlyRefreshState, 1)
        if row is None:
            session.add(MonthlyRefreshState(id=1, status=status.model_dump(mode="json")))
        else:
            row.status = status.model_dump(mode="json")

    def _inventory(self, target: date) -> Inventory:
        latest_observation = (
            select(func.max(MonthlyReturn.date))
            .where(MonthlyReturn.series_id == ReturnSeries.id, MonthlyReturn.date <= target)
            .correlate(ReturnSeries)
            .scalar_subquery()
        )
        with self.factory() as session:
            rows = session.execute(
                select(
                    ReturnSeries.id,
                    Instrument.source_symbol,
                    ReturnSeries.currency,
                    ReturnSeries.start_date,
                    ReturnSeries.observation_count,
                    ReturnSeries.last_updated_at,
                    latest_observation,
                )
                .join(Instrument, ReturnSeries.instrument_id == Instrument.id)
                .where(
                    ReturnSeries.source == SOURCE,
                    ReturnSeries.frequency == "monthly",
                    ReturnSeries.return_type == "nominal_total_return",
                )
                .order_by(ReturnSeries.id)
            ).all()
        pairs = []
        versions = []
        latest = None
        month_key = target.strftime("%Y-%m")
        for series_id, ticker, currency, start, count, updated, last in rows:
            versions.append(f"{series_id}:{count}:{updated}")
            if last is not None and (latest is None or last > latest):
                latest = last
            recent_from = None
            if not last or last.strftime("%Y-%m") != month_key:
                recent_from = next_month(last) if last else min(start, target).replace(day=1)
            pairs.append(StoredPair(series_id, ticker, currency, recent_from))
        revision = hashlib.sha256("\n".join(versions).encode()).hexdigest()
        return Inventory(pairs, latest.strftime("%Y-%m") if latest else None, revision)

    def _run(self) -> MonthlyRefreshStatus:
        try:
            while not self.stopping.is_set():
                with refresh_lock(self.engine) as acquired:
                    if acquired:
                        return self._check()
                self.stopping.wait(0.5)
            return self._load_status()
        except Exception:
            logger.exception("Monthly history check failed")
            return MonthlyRefreshStatus(state="failed")

    def _check(self) -> MonthlyRefreshStatus:
        now = self.now()
        today = now.astimezone(PUBLICATION_ZONE).date()
        target = today.replace(day=1) - timedelta(days=1)
        month = target.strftime("%Y-%m")
        status = self._load_status()
        previous = status.model_copy(deep=True)
        if status.target_month != month:
            status.total_pairs = status.processed_pairs = status.updated_instruments = 0
        if status.state == "updating":
            # The previous lock owner stopped without recording a final result.
            status.state = "failed"
        inventory = self._inventory(target)
        status.latest_month, status.history_revision = inventory.latest_month, inventory.revision
        status.target_month = month
        previous_reasons = {(item.ticker, item.currency): item.reason for item in status.missing}
        status.missing = inventory.missing()
        status.missing_instruments = len({item.ticker for item in status.missing})
        recent_enabled = today.day >= 5
        oldest_check = now - HISTORY_CHECK_INTERVAL
        due = [
            pair
            for pair in inventory.pairs
            if (recent_enabled and pair.recent_from is not None)
            or status.left_checked_at.get(pair.series_id, datetime.min.replace(tzinfo=UTC))
            <= oldest_check
        ]
        if due and (status.next_retry_at is None or now >= status.next_retry_at):
            if recent_enabled:
                due.sort(key=lambda pair: pair.recent_from is None)
            return self._download(status, target, due, recent_enabled=recent_enabled)
        if due:
            for item in status.missing:
                item.reason = previous_reasons.get((item.ticker, item.currency), "pending")
        elif not recent_enabled:
            status.state = "skipped"
            status.next_retry_at = None
        else:
            status.state = "current"
            status.next_retry_at = None
            status.last_successful_check = now
        if status != previous:
            self._save_status(status)
        return status

    def _download(
        self, status: RefreshSnapshot, target: date, due: list[StoredPair], *, recent_enabled: bool
    ) -> MonthlyRefreshStatus:
        cooldown = timedelta(seconds=self.settings.returns_refresh_retry_seconds)
        status.state = "updating"
        status.total_pairs = len(due)
        status.processed_pairs = status.updated_instruments = 0
        status.next_retry_at = self.now() + cooldown
        self._save_status(status)

        updated = set()
        pending = {(item.ticker, item.currency): item for item in status.missing}
        extensions: list[HistoryExtension] = []
        checked = set()
        failed = False
        service = ReturnPairService(self.settings, self.repository)
        try:
            urls = service.individual.public_page_index()
            for pair in due:
                if self.stopping.is_set():
                    failed = True
                    break
                key = (pair.ticker, pair.currency)
                status.processed_pairs += 1
                try:
                    with self.factory() as session:
                        series, instrument = session.execute(
                            select(ReturnSeries, Instrument)
                            .join(Instrument, ReturnSeries.instrument_id == Instrument.id)
                            .where(ReturnSeries.id == pair.series_id)
                        ).one()
                    data = service.extract_existing(instrument, series, urls)
                    with self.factory.begin() as session:
                        result = self.repository.extend_history(
                            session,
                            pair.series_id,
                            data,
                            recent_from=pair.recent_from if recent_enabled else None,
                            recent_through=target,
                        )
                        checked_at = self.now()
                        status.last_successful_extension_check = checked_at
                        status.left_checked_at[pair.series_id] = checked_at
                        if result.prepended and result.previous_start and result.new_start:
                            extensions.append(
                                HistoryExtension(
                                    ticker=pair.ticker,
                                    currency=pair.currency,
                                    previous_start_date=result.previous_start,
                                    new_start_date=result.new_start,
                                    added_observations=result.prepended,
                                )
                            )
                            status.extensions = extensions
                            status.extended_instruments = len({item.ticker for item in extensions})
                            status.historical_observations_added = sum(
                                item.added_observations for item in extensions
                            )
                        if result.latest_added:
                            updated.add(key[0])
                            latest = result.latest_added.strftime("%Y-%m")
                            status.latest_month = max(status.latest_month or latest, latest)
                            if latest == status.target_month:
                                pending.pop(key, None)
                            elif key in pending:
                                pending[key].from_month = next_month(result.latest_added).strftime(
                                    "%Y-%m"
                                )
                        if recent_enabled and key in pending:
                            pending[key].reason = "unpublished"
                        self._record_progress(status, pending, updated, cooldown, session=session)
                    checked.add(pair.series_id)
                except PairNotAvailable:
                    if key in pending:
                        pending[key].reason = "unpublished"
                    self._record_progress(status, pending, updated, cooldown)
                except (ReturnExtractionError, ValueError) as exc:
                    if key in pending:
                        pending[key].reason = "error"
                    failed = True
                    logger.warning("Could not validate monthly history for %s %s: %s", *key, exc)
                    self._record_progress(status, pending, updated, cooldown)
                except FetchError as exc:
                    if key in pending:
                        pending[key].reason = "error"
                    failed = True
                    logger.warning("Paused monthly returns downloads: %s", exc)
                    break
        except Exception:
            logger.exception("Monthly history download stopped")
            failed = True
        finally:
            service.adapter.close()

        inventory = self._inventory(target)
        status.latest_month, status.history_revision = inventory.latest_month, inventory.revision
        status.missing = inventory.missing()
        for item in status.missing:
            previous = pending.get((item.ticker, item.currency))
            if previous is not None:
                item.reason = previous.reason
        missing_symbols = {item.ticker for item in status.missing}
        status.missing_instruments = len(missing_symbols)
        status.updated_instruments = len(updated - missing_symbols)
        needs_retry = len(checked) < len(due) or (recent_enabled and bool(status.missing))
        now = self.now()
        status.next_retry_at = now + cooldown if needs_retry else None
        if failed:
            status.state = "failed"
        elif needs_retry:
            status.state = "waiting"
        else:
            status.state = "current" if recent_enabled else "skipped"
        if not failed and recent_enabled:
            status.last_successful_check = now
        self._save_status(status)
        return status

    def _record_progress(
        self,
        status: RefreshSnapshot,
        pending: dict[tuple[str, str], MissingHistory],
        updated: set[str],
        cooldown: timedelta,
        *,
        session: Session | None = None,
    ) -> None:
        status.missing = list(pending.values())
        missing_symbols = {item.ticker for item in status.missing}
        status.missing_instruments = len(missing_symbols)
        status.updated_instruments = len(updated - missing_symbols)
        status.next_retry_at = self.now() + cooldown
        self._save_status(status, session=session)

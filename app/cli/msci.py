import argparse
import csv
import io
import json
from collections.abc import Sequence
from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from sqlalchemy import select

from app.config import MSCI_GRAPH_ENDPOINT, MSCI_LEGACY_ENDPOINT, get_settings
from app.db.models import Instrument, MonthlyReturn, ReturnSeries
from app.db.session import make_engine, make_session_factory
from app.ingestion.lazyportfolio.monthly_refresh import refresh_lock
from app.ingestion.msci.catalog import (
    FACTORS,
    FIRST_REQUEST_DATE,
    REGIONS,
    SOURCE,
    SPECS,
    USER_APPROVED_ARCHIVES,
)
from app.ingestion.msci.client import MsciClient, MsciFetchError, write_private
from app.ingestion.msci.history import consecutive_days, merge
from app.ingestion.msci.parser import (
    SUPPORTED,
    inventory,
    read_catalog,
    read_levels,
    select_approved_archive,
)
from app.ingestion.msci.service import MsciService


def _coverage(factory):
    with factory() as session:
        rows = session.execute(
            select(Instrument.source_symbol, ReturnSeries, MonthlyReturn.date)
            .join(ReturnSeries, ReturnSeries.instrument_id == Instrument.id)
            .join(MonthlyReturn, MonthlyReturn.series_id == ReturnSeries.id)
            .where(Instrument.source == SOURCE, ReturnSeries.source == SOURCE)
            .order_by(MonthlyReturn.date)
        ).all()
    dates, metadata = {}, {}
    for code, series, day in rows:
        dates.setdefault(code, set()).add(day)
        metadata[code] = series.source_metadata
    return dates, metadata


def report_for(factory, audit, catalog, official, statuses, requests, cache_hits, errors):
    dates, metadata = _coverage(factory)
    indexes = []
    for code, spec in SPECS.items():
        available = dates.get(code, set())
        meta = metadata.get(code, {})
        candidates = audit["candidates"].get(code, [])
        verified = official.get(code)
        first_fresh = next(iter(verified.returns()), None) if verified else meta.get("fresh_start")
        indexes.append(
            {
                "region": spec.region,
                "factor": spec.factor,
                "code": code,
                "official_name": verified.name if verified else meta.get("official_name"),
                "catalog_name": catalog.get(code),
                "archive_start_level": min((r["first_level"] for r in candidates), default=None),
                "archive_start": min(
                    (r["first_return"] for r in candidates if r["first_return"]), default=None
                ),
                "fresh_start": str(first_fresh) if first_fresh else None,
                "merged_start": str(min(available)) if available else None,
                "latest_month": str(max(available))[:7] if available else None,
                "monthly_returns": len(available),
                "archive_months_added": meta.get("archive_month_count", 0),
                "user_approved_archive": meta.get("user_approved_archive"),
                "compatibility": audit.get("compatibility", {}).get(code)
                or meta.get("compatibility")
                or (
                    "not_verified_without_official_overlap"
                    if candidates and not verified
                    else "no_archive_candidate"
                ),
                "status": statuses.get(code, "stored" if available else "awaiting_official_data"),
            }
        )
    regions = []
    for region, codes in REGIONS.items():
        groups = [dates.get(code, set()) for code in codes]
        common = max(
            consecutive_days(set.intersection(*groups)),
            key=lambda group: (len(group), group[-1]),
            default=[],
        )
        regions.append(
            {
                "region": region,
                **{
                    factor: str(min(group)) if group else None
                    for factor, group in zip(FACTORS, groups, strict=True)
                },
                "common_history": [str(common[0]), str(common[-1])] if common else None,
            }
        )
    return {
        "msci_get_requests": requests,
        "cache_hits": cache_hits,
        "official_indexes_loaded": len(official),
        "indexes_imported_or_stored": sum(bool(index["monthly_returns"]) for index in indexes),
        "indexes_enriched": sum(bool(index["archive_months_added"]) for index in indexes),
        "indexes_with_user_approved_archive": sum(
            bool(index["user_approved_archive"]) for index in indexes
        ),
        "indexes": indexes,
        "regions": regions,
        "archive_inventory": audit,
        "errors": errors,
    }


def write_table(path, rows):
    output = io.StringIO()
    writer = csv.DictWriter(output, fieldnames=tuple(rows[0]))
    writer.writeheader()
    for row in rows:
        writer.writerow(
            {
                key: json.dumps(value, ensure_ascii=False)
                if isinstance(value, (list, dict))
                else value
                for key, value in row.items()
            }
        )
    write_private(path, output.getvalue().encode("utf-8-sig"))


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Inventory and import the approved MSCI indexes")
    parser.add_argument("--archive", type=Path)
    parser.add_argument("--catalog", type=Path)
    parser.add_argument("--official-dir", type=Path, help="Local authorized MSCI USD GRTR exports")
    parser.add_argument("--download", action="store_true", help="Download from the authorized feed")
    parser.add_argument(
        "--start-date",
        type=date.fromisoformat,
        help=f"Start of the date range for --download (YYYY-MM-DD, default {FIRST_REQUEST_DATE})",
    )
    parser.add_argument("--report", type=Path)
    args = parser.parse_args(argv)
    if args.download and args.official_dir:
        parser.error("Choose either an authorized feed or an official export directory")
    if args.start_date is not None and not args.download:
        parser.error("--start-date requires --download")
    start = args.start_date or FIRST_REQUEST_DATE
    today = datetime.now(ZoneInfo("America/New_York")).date()
    through = today.replace(day=1) - date.resolution
    if start >= through:
        parser.error("--start-date must precede the last completed month end")
    settings = get_settings()
    if (
        args.download
        and settings.msci_endpoint in (MSCI_GRAPH_ENDPOINT, MSCI_LEGACY_ENDPOINT)
        and start < FIRST_REQUEST_DATE
    ):
        parser.error(f"MSCI does not accept --start-date earlier than {FIRST_REQUEST_DATE}")
    engine = make_engine(settings.database_url)
    factory = make_session_factory(engine)
    lookup, names = read_catalog(args.catalog)
    candidates, audit = inventory(args.archive, through, lookup)
    official, statuses, errors = {}, {}, []
    if audit.get("archive_error"):
        errors.append(audit["archive_error"])
    requests = cache_hits = 0

    def import_rows(rows):
        for fresh in rows:
            if fresh.code in official:
                errors.append(f"{fresh.code}: duplicate official export")
                continue
            official[fresh.code] = fresh
            try:
                choices = candidates.get(fresh.code, [])
                approved = select_approved_archive(fresh.code, choices)
                filename = USER_APPROVED_ARCHIVES.get(fresh.code)
                if (
                    approved is None
                    and filename
                    and args.archive
                    and (args.archive / filename).is_file()
                ):
                    raise ValueError(f"Could not read user-approved archive {filename}")
                histories = merge(fresh, choices, approved_archive=approved)
                audit.setdefault("compatibility", {})[fresh.code] = histories.comparisons
                service.store(histories)
                if histories.user_approved_archive:
                    statuses[fresh.code] = "imported_user_approved_archive"
                else:
                    statuses[fresh.code] = "imported_enriched" if histories.archive else "imported"
            except (ValueError, KeyError) as exc:
                statuses[fresh.code] = "import_failed"
                errors.append(f"{fresh.code}: {exc}")

    if args.official_dir is not None or args.download:
        service = MsciService(factory)
        with refresh_lock(engine) as acquired:
            if not acquired:
                errors.append("An update is already running for this database")
            elif args.official_dir is not None:
                if not args.official_dir.is_dir():
                    errors.append(
                        f"Official export directory is not accessible: {args.official_dir}"
                    )
                else:
                    for file in sorted(args.official_dir.iterdir()):
                        if file.is_file() and file.suffix.lower() in SUPPORTED:
                            try:
                                rows = read_levels(
                                    file.read_bytes(),
                                    file.name,
                                    through,
                                    lookup,
                                    requested=set(SPECS),
                                )
                                import_rows(rows)
                            except (ValueError, OSError, RuntimeError) as exc:
                                errors.append(f"{file.name}: {exc}")
            else:
                verified_indexes = service.verified_indexes()
                with MsciClient(settings) as client:
                    for code in SPECS:
                        try:
                            fresh = client.fetch(
                                code,
                                start,
                                through,
                                lookup,
                                verified_index=verified_indexes.get(code),
                            )
                            import_rows([fresh])
                        except (ValueError, OSError, RuntimeError) as exc:
                            statuses[code] = "download_failed"
                            errors.append(f"{code}: {exc}")
                            if isinstance(exc, MsciFetchError) and exc.stop_run:
                                break
                    requests, cache_hits = client.requests, client.cache_hits
    report = report_for(factory, audit, names, official, statuses, requests, cache_hits, errors)
    report["last_completed_month"] = through.strftime("%Y-%m")
    if args.download:
        report["requested_start_date"] = start.isoformat()
    path = args.report or settings.report_dir / "msci-import.json"
    write_private(path, (json.dumps(report, ensure_ascii=False, indent=2) + "\n").encode())
    write_table(path.with_name(f"{path.stem}-indexes.csv"), report["indexes"])
    write_table(path.with_name(f"{path.stem}-regions.csv"), report["regions"])
    print(f"Report: {path}")
    for key in (
        "msci_get_requests",
        "official_indexes_loaded",
        "indexes_imported_or_stored",
        "indexes_enriched",
        "indexes_with_user_approved_archive",
    ):
        print(f"{key}: {report[key]}")
    for error in errors:
        print(error)
    engine.dispose()
    return int(
        bool(errors)
        or (
            bool(args.download or args.official_dir)
            and (
                len(official) != len(SPECS)
                or any(status == "import_failed" for status in statuses.values())
            )
        )
    )

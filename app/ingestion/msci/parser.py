"""Read local CSV/XLS/XLSX and the historical MSCI index-level export layout."""

import csv
import io
import json
import re
from dataclasses import replace
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path

from app.ingestion.msci.catalog import (
    CURRENCY,
    SPECS,
    USER_APPROVED_ARCHIVES,
    VARIANT,
    aliases,
    name_key,
)
from app.ingestion.msci.history import Levels, monthly_levels

SUPPORTED = {".csv", ".xls", ".xlsx"}
DATE_HEADERS = {"DATE", "DATES", "INDEX DATE", "AS OF DATE"}
LEVEL_HEADERS = {"ADJCLOSE", "CLOSE", "LEVEL", "LEVELS", "VALUE"}


def sheets(data: bytes):
    if data.startswith((b"PK\x03\x04", b"\xd0\xcf\x11\xe0")):
        from python_calamine import CalamineError, CalamineWorkbook

        try:
            with CalamineWorkbook.from_filelike(io.BytesIO(data)) as workbook:
                for name in workbook.sheet_names:
                    yield name, workbook.get_sheet_by_name(name).to_python(skip_empty_area=True)
        except CalamineError as exc:
            raise ValueError(f"Unreadable Excel workbook: {exc}") from exc
        return
    try:
        decoded = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        decoded = data.decode("cp1252")
    if decoded.lstrip().startswith("<"):
        raise ValueError("Expected a spreadsheet or CSV, received a document")
    try:
        dialect = csv.Sniffer().sniff(decoded[:4096], delimiters=",;\t")
    except csv.Error:
        dialect = csv.excel
    yield "", list(csv.reader(io.StringIO(decoded), dialect))


def read_catalog(path: Path | None) -> tuple[dict[str, str], dict[str, str]]:
    lookup, names = aliases(), {}
    if path is None:
        return lookup, names
    for _, rows in sheets(path.read_bytes()):
        for index, row in enumerate(rows):
            keys = [name_key(str(value)) for value in row]
            if "NAME" not in keys or "CODE" not in keys:
                continue
            name_col, code_col = keys.index("NAME"), keys.index("CODE")
            for record in rows[index + 1 :]:
                if len(record) <= max(name_col, code_col):
                    continue
                code = str(record[code_col]).strip().removesuffix(".0")
                if code in SPECS:
                    title = str(record[name_col]).strip()
                    key = name_key(title)
                    if not key or (key in lookup and lookup[key] != code):
                        raise ValueError(f"Conflicting MSCI catalog name for {code}")
                    if code in names and names[code] != title:
                        raise ValueError(f"Conflicting MSCI catalog entries for {code}")
                    names[code] = title
                    lookup[key] = code
            return lookup, names
    raise ValueError("MSCI reference workbook must contain index_name and msci_index_code")


def parse_date(value) -> date:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    raw = str(value).strip().removesuffix(".0")
    try:
        return date.fromisoformat(raw)
    except ValueError:
        for pattern in (
            "%Y%m%d",
            "%Y/%m/%d",
            "%m/%d/%Y",
            "%b %d, %Y",
            "%B %d, %Y",
            "%d-%b-%Y",
            "%Y-%m-%d %H:%M:%S",
        ):
            try:
                return datetime.strptime(raw, pattern).date()
            except ValueError:
                continue
    raise ValueError(f"Unsupported index date {raw!r}")


def declarations(text: str) -> tuple[str | None, str | None]:
    # A parenthesized currency in a Minimum Volatility index name belongs
    # to the methodology, not to the currency of the downloaded levels.
    clean = re.sub(r"(VOLATILITY\s*)\([A-Z]{3}\)", r"\1", text.upper().replace("_", " "))
    variants = set()
    for variant, pattern in (
        ("GRTR", r"\bGRTR\b|\bGROSS(?: TOTAL)? RETURN\b"),
        ("NETR", r"\bNETR\b|\bNET(?: TOTAL)? RETURN\b"),
        ("PRTR", r"\bPRTR\b|\bPRICE RETURN\b"),
    ):
        if re.search(pattern, clean):
            variants.add(variant)
    currencies = set(re.findall(r"\b(?:USD|EUR|GBP|JPY|CAD|AUD|CHF|CNY|INR|LOCAL)\b", clean))
    if len(variants) > 1 or len(currencies) > 1:
        return "ambiguous" if len(currencies) > 1 else next(
            iter(currencies), None
        ), "ambiguous" if len(variants) > 1 else next(iter(variants), None)
    return next(iter(currencies), None), next(iter(variants), None)


def _possible_keys(text: str):
    raw = str(text).strip().removesuffix(".0")
    # Currency and variant suffixes are allowed on archive file names.
    stripped = re.sub(
        r"(?:[ _-]+(?:USD|EUR|GBP|JPY|CAD|AUD|CHF|CNY|LOCAL|GRTR|NETR|PRTR))+$",
        "",
        raw,
        flags=re.I,
    )
    return (name_key(raw), name_key(stripped))


def identify(text: str, lookup: dict[str, str]) -> str | None:
    for key in _possible_keys(text):
        if key in SPECS:
            return key
        if key in lookup:
            return lookup[key]
    return None


def read_levels(
    payload: bytes,
    origin: str,
    through: date,
    lookup: dict[str, str],
    *,
    requested: set[str] | None = None,
    trust_request: bool = False,
) -> list[Levels]:
    found = {}
    stem = Path(origin).stem
    for sheet, rows in sheets(payload):
        for index, row in enumerate(rows[:40]):
            keys = [name_key(str(value)) for value in row]
            date_col = next((i for i, key in enumerate(keys) if key in DATE_HEADERS), None)
            if date_col is not None:
                preamble = rows[:index]
                break
        else:
            continue
        meta = " ".join(
            str(value)
            for line in preamble
            if line
            and re.search(
                r"variant|return type|index level|currency|gross|netr|grtr", str(line[0]), re.I
            )
            for value in line
        )
        file_currency, file_variant = declarations(f"{stem} {meta}")
        code_row = next(
            (line for line in preamble if line and name_key(str(line[0])) in {"CODE", "CODES"}),
            [],
        )
        launch_row = next(
            (
                line
                for line in preamble
                if line and name_key(str(line[0])) in {"LAUNCH DATE", "INDEX LAUNCH DATE"}
            ),
            [],
        )
        for col, header in enumerate(row):
            if col == date_col or not str(header).strip():
                continue
            title = str(header).strip()
            code = identify(title, lookup)
            titled = any(key in lookup for key in _possible_keys(title))
            if requested is not None and not titled and (name_key(title) in LEVEL_HEADERS or code):
                known = [
                    str(value).strip()
                    for line in preamble
                    for value in (line if len(row) == 2 else line[col : col + 1])
                    if name_key(str(value)) in lookup
                ]
                if len({lookup[name_key(value)] for value in known}) == 1:
                    title = known[-1]
                    inferred = lookup[name_key(title)]
                    if code is not None and code != inferred:
                        raise ValueError(f"Index code {code} does not match official index name")
                    code = inferred
                    titled = True
            elif requested is None and name_key(title) in LEVEL_HEADERS:
                code = identify(stem, lookup) or identify(sheet, lookup)
                title = stem
            if code is None:
                if requested is not None:
                    raise ValueError(f"Unrecognized index in official export: {title}")
                continue
            if requested is not None and code not in requested:
                raise ValueError(f"Unexpected index in official export: {code}")
            if requested is not None and not titled:
                raise ValueError(f"Official index name missing for {code}")
            if col < len(code_row) and str(code_row[col]).strip():
                declared = str(code_row[col]).strip().removesuffix(".0")
                if declared != code:
                    raise ValueError(f"Index code {declared} does not match name for {code}")
            if code in found:
                raise ValueError(f"Duplicate index series: {code}")
            currency, variant = declarations(title)
            if file_currency and currency and file_currency != currency:
                raise ValueError(f"Conflicting currency for {code}")
            if file_variant and variant and file_variant != variant:
                raise ValueError(f"Conflicting return type for {code}")
            currency = currency or file_currency
            variant = variant or file_variant
            if requested is not None:
                if trust_request:
                    currency, variant = currency or CURRENCY, variant or VARIANT
                if (currency, variant) != (CURRENCY, VARIANT):
                    raise ValueError(f"Official export for {code} is not explicitly USD GRTR")
            pairs = []
            for record in rows[index + 1 :]:
                if len(record) <= max(col, date_col):
                    continue
                value = str(record[col]).strip()
                if not value or value in {"-", "--", "N/A", "NA", "—"}:
                    continue
                try:
                    day = parse_date(record[date_col])
                    if "," in value and not re.fullmatch(
                        r"[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?", value
                    ):
                        raise ValueError("Malformed level grouping")
                    level = Decimal(value.replace(",", ""))
                except (ValueError, InvalidOperation):
                    if pairs and str(record[date_col]).strip().lower().startswith(
                        ("source", "note", "copyright", "disclaimer")
                    ):
                        break
                    raise ValueError(
                        f"Invalid date or level in {code}: {record[date_col]}"
                    ) from None
                pairs.append((day, level))
            if not pairs:
                continue
            values, frequency = monthly_levels(pairs, through, monthly=requested is not None)
            optimization = re.search(
                r"VOLATILITY\s*\(([A-Z]{3})\)", title.replace("_", " "), flags=re.I
            )
            launch = (
                parse_date(launch_row[col]) if col < len(launch_row) and launch_row[col] else None
            )
            found[code] = Levels(
                code,
                title,
                values,
                f"{origin}:{sheet}" if sheet else origin,
                currency,
                variant,
                launch,
                optimization.group(1).upper() if optimization else None,
                frequency,
            )
    if requested is not None and not found:
        raise ValueError("Official export contains no recognized index levels")
    return list(found.values())


def read_graph_levels(
    payload: bytes, origin: str, code: str, through: date, verified_index: dict
) -> Levels:
    data = json.loads(payload, parse_float=Decimal)
    if not isinstance(data, dict):
        raise ValueError("Unexpected MSCI JSON response")
    if data.get("error_message"):
        message = " ".join(str(data["error_message"]).split()).removeprefix("null ")
        error_code = str(data.get("error_code", "")).strip()
        raise ValueError(f"MSCI API {error_code}: {message[:400]}")
    if str(data.get("msci_index_code")) != code:
        raise ValueError(f"MSCI JSON does not identify the requested index {code}")
    if (data.get("ISO_currency_symbol"), data.get("index_variant_type")) != (CURRENCY, VARIANT):
        raise ValueError(f"MSCI JSON for {code} is not USD GRTR")
    indexes = data.get("indexes")
    rows = indexes.get("INDEX_LEVELS") if isinstance(indexes, dict) else None
    if not isinstance(rows, list) or not rows:
        raise ValueError(f"MSCI JSON contains no index levels for {code}")
    try:
        pairs = [(parse_date(row["calc_date"]), Decimal(str(row["level_eod"]))) for row in rows]
    except (TypeError, KeyError, InvalidOperation) as exc:
        raise ValueError(f"Invalid MSCI JSON level row for {code}") from exc
    values, frequency = monthly_levels(pairs, through, monthly=True)
    launch = verified_index.get("launch_date")
    return Levels(
        code,
        verified_index["official_name"],
        values,
        origin,
        CURRENCY,
        VARIANT,
        parse_date(launch) if launch else None,
        verified_index.get("optimization_currency"),
        frequency,
    )


def inventory(directory: Path | None, through: date, lookup: dict[str, str]):
    result = {"files": {}, "unidentified": [], "unreadable": [], "candidates": {}}
    candidates = {}
    if directory is None:
        return candidates, result
    if not directory.is_dir():
        result["archive_error"] = f"Archive is not accessible: {directory}"
        return candidates, result
    approved_codes = {name.casefold(): code for code, name in USER_APPROVED_ARCHIVES.items()}
    for path in sorted(directory.rglob("*")):
        ext = path.suffix.lower()
        if ext not in SUPPORTED or not path.is_file():
            continue
        name = path.relative_to(directory).as_posix()
        result["files"][ext] = result["files"].get(ext, 0) + 1
        approved_code = approved_codes.get(name.casefold())
        looks_related = (
            approved_code is not None
            or "msci" in path.stem.lower()
            or identify(path.stem, lookup) is not None
        )
        try:
            if not looks_related and ext == ".csv":
                with path.open("rb") as file:
                    header = file.readline(8192)
                if b"msci" not in header.lower() and not any(
                    code.encode() in header for code in SPECS
                ):
                    continue
            file_lookup = (
                {**lookup, name_key(path.stem): approved_code} if approved_code else lookup
            )
            rows = read_levels(path.read_bytes(), name, through, file_lookup)
        except (ValueError, OSError, RuntimeError) as exc:
            result["unreadable"].append({"file": name, "reason": str(exc)})
            continue
        if not rows and looks_related:
            result["unidentified"].append(name)
        for series in rows:
            candidates.setdefault(series.code, []).append(series)
            result["candidates"].setdefault(series.code, []).append(
                {
                    "file": series.origin,
                    "first_level": str(min(series.values)),
                    "first_return": str(first)
                    if (first := next(iter(series.returns()), None))
                    else None,
                    "last_level": str(max(series.values)),
                    "currency": series.currency,
                    "variant": series.variant,
                    "frequency": series.frequency,
                    "validation_status": (
                        "wrong_return_variant"
                        if series.variant not in (None, VARIANT)
                        else "wrong_currency"
                        if series.currency not in (None, CURRENCY)
                        else "requires_official_overlap"
                    ),
                }
            )
    return candidates, result


def select_approved_archive(code: str, candidates: list[Levels]) -> Levels | None:
    filename = USER_APPROVED_ARCHIVES.get(code)
    if filename is None:
        return None
    chosen = next(
        (item for item in candidates if item.origin.casefold() == filename.casefold()), None
    )
    if chosen is None or chosen.variant is not None:
        return chosen
    # The split files can omit the return variant. Exact equality with a
    # labeled archive gives a provenance link without guessing from correlation.
    for item in candidates:
        if item.variant and item.values == chosen.values:
            return replace(chosen, variant=item.variant, variant_reference=item.origin)
    return chosen

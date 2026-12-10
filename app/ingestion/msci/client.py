"""Sequential MSCI transport for an authorized index-level feed."""

import hashlib
import json
import time
from datetime import UTC, date, datetime
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

import httpx

from app.config import MSCI_GRAPH_ENDPOINT, MSCI_LEGACY_ENDPOINT, Settings
from app.ingestion.msci.catalog import CURRENCY, FREQUENCY, SOURCE_PAGE, SPECS, VARIANT
from app.ingestion.msci.history import Levels, month_number
from app.ingestion.msci.parser import read_graph_levels, read_levels

INDEX_SEARCH_URL = "https://app2.msci.com/products/index-data-search/"


class MsciFetchError(ValueError):
    def __init__(self, message, *, retry_after=0, stop_run=True):
        super().__init__(message)
        self.retry_after = retry_after
        self.stop_run = stop_run


class MsciAccessDenied(MsciFetchError):
    pass


def retry_delay(value: str | None) -> float:
    if not value:
        return 0
    try:
        return max(0, int(value))
    except ValueError:
        try:
            return max(0, (parsedate_to_datetime(value) - datetime.now(UTC)).total_seconds())
        except (TypeError, ValueError):
            return 0


def write_private(path: Path, payload: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f".{path.name}.{uuid4().hex}.tmp")
    try:
        temp.write_bytes(payload)
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


class MsciClient:
    def __init__(
        self, settings: Settings, *, transport=None, sleep=time.sleep, clock=time.monotonic
    ):
        self.settings = settings
        endpoint = urlsplit(settings.msci_endpoint)
        if endpoint.scheme != "https" or endpoint.username or endpoint.password or endpoint.query:
            raise ValueError("MSCI endpoint must be HTTPS without embedded credentials or query")
        self.sleep, self.clock = sleep, clock
        self.last_request = None
        self.requests = 0
        self.cache_hits = 0
        self.legacy_session_started = False
        endpoint_hash = hashlib.sha256(settings.msci_endpoint.encode()).hexdigest()
        self.cooldown_file = settings.msci_cache_dir / f"cooldown-{endpoint_hash}.txt"
        self.download_headers = {}
        if settings.msci_bearer_token is not None:
            self.download_headers["Authorization"] = (
                f"Bearer {settings.msci_bearer_token.get_secret_value()}"
            )
        self.session = httpx.Client(
            headers={"User-Agent": "QCross_EfficientFront MSCI data import"},
            timeout=httpx.Timeout(
                settings.http_read_timeout, connect=settings.http_connect_timeout
            ),
            follow_redirects=False,
            transport=transport,
        )

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def close(self):
        self.session.close()

    def fetch(
        self,
        code: str,
        start: date,
        end: date,
        lookup: dict[str, str],
        *,
        required_from: date | None = None,
        verified_index: dict | None = None,
    ) -> Levels:
        if not self.settings.msci_remote_enabled:
            raise MsciAccessDenied("MSCI automated access is disabled")
        if code not in SPECS:
            raise ValueError("MSCI request must contain one approved index code")
        if start > end:
            raise ValueError("MSCI request has an invalid time range")
        region = SPECS[code].region
        endpoint = self.settings.msci_endpoint
        if endpoint == MSCI_GRAPH_ENDPOINT and not (verified_index or {}).get("official_name"):
            endpoint = MSCI_LEGACY_ENDPOINT
        graph = endpoint == MSCI_GRAPH_ENDPOINT
        headers = self.download_headers
        params = {
            "currency_symbol": CURRENCY,
            "index_variant": VARIANT,
            "start_date": start.strftime("%Y%m%d"),
            "end_date": end.strftime("%Y%m%d"),
            "data_frequency": FREQUENCY,
            "index_codes": code,
        }
        if graph:
            headers = {**headers, "Accept": "application/json", "Referer": SOURCE_PAGE}
        else:
            params.update(output="INDEX_LEVELS", baseValue="true")
        root = self.settings.msci_cache_dir
        key = json.dumps([endpoint, params, str(required_from)], sort_keys=True)
        digest = hashlib.sha256(key.encode()).hexdigest()
        checkpoint = root / "validated" / f"{code}-{digest}.json"
        if checkpoint.is_file():
            pointer = json.loads(checkpoint.read_bytes())
            name = pointer["artifact"]
            if Path(name).name != name or pointer["code"] != code:
                raise ValueError("Invalid MSCI cache checkpoint")
            raw = root / "raw" / name
            series = self._parse_download(
                raw.read_bytes(), raw.name, code, end, lookup, verified_index if graph else None
            )
            self.cache_hits += 1
            return series
        if endpoint == MSCI_LEGACY_ENDPOINT and not self.legacy_session_started:
            self._get(INDEX_SEARCH_URL, stage=f"{region} / index-data-search")
            self.legacy_session_started = True
        body = self._get(
            endpoint,
            params,
            stage=f"{region} {code} / {endpoint.rsplit('/', 1)[-1]}",
            headers=headers,
        )
        digest = hashlib.sha256(body).hexdigest()
        raw = root / "raw" / f"{code}-{digest}.bin"
        if not raw.exists():
            write_private(raw, body)
        series = self._parse_download(
            body, raw.name, code, end, lookup, verified_index if graph else None
        )
        if min(series.values) < start:
            raise ValueError("MSCI returned dates outside the requested period")
        available = series.returns()
        if end in available and (
            required_from is None
            or sum(day >= required_from for day in available)
            == month_number(end) - month_number(required_from) + 1
        ):
            pointer = json.dumps({"artifact": raw.name, "code": code}).encode()
            write_private(checkpoint, pointer)
        return series

    @staticmethod
    def _parse_download(body, origin, code, end, lookup, verified_index):
        if verified_index is not None:
            return read_graph_levels(body, origin, code, end, verified_index)
        (series,) = read_levels(body, origin, end, lookup, requested={code}, trust_request=True)
        return series

    def _get(
        self,
        url: str,
        params: dict[str, str] | None = None,
        *,
        stage: str,
        headers: dict[str, str] | None = None,
    ):
        if self.cooldown_file.is_file():
            wait = float(self.cooldown_file.read_text()) - time.time()
            if wait > 0:
                raise MsciFetchError(f"MSCI {stage}: retry in {wait:.0f} s", retry_after=wait)
        attempts = min(3, self.settings.http_max_attempts)
        for attempt in range(attempts):
            if self.last_request is not None:
                interval = 6 - (self.clock() - self.last_request)
                if interval > 0:
                    self.sleep(interval)
            self.last_request = self.clock()
            self.requests += 1
            pause = 0.0
            try:
                response = self.session.get(url, params=params, headers=headers)
            except httpx.TransportError as exc:
                reason = type(exc).__name__
            else:
                status = response.status_code
                body = response.content
                preview = body[:8192].lower()
                challenge = preview.lstrip(b"\xef\xbb\xbf \r\n\t").startswith(b"<") and any(
                    marker in preview
                    for marker in (
                        b"captcha",
                        b"challenge validation",
                        b"access denied",
                        b"bot detection",
                        b"verify you are human",
                    )
                )
                if status in {401, 403, 407, 451} or response.is_redirect or challenge:
                    write_private(self.cooldown_file, str(time.time() + 86400).encode())
                    raise MsciAccessDenied(
                        f"MSCI {stage}: access denied or challenge (HTTP {status})",
                        retry_after=86400,
                    )
                if status == 200:
                    return body
                if status not in {408, 429, 500, 502, 503, 504}:
                    raise MsciFetchError(f"MSCI {stage}: unexpected HTTP {status}")
                reason = f"HTTP {status}"
                pause = retry_delay(response.headers.get("Retry-After"))
                if status == 429:
                    write_private(self.cooldown_file, str(time.time() + (pause or 900)).encode())
                    raise MsciFetchError(
                        f"MSCI {stage}: HTTP 429, retry in {pause or 900:.0f} s",
                        retry_after=pause or 900,
                    )
            if attempt + 1 == attempts or pause > self.settings.http_max_retry_delay:
                detail = f"{reason} after {attempt + 1} attempt(s)"
                if pause:
                    write_private(self.cooldown_file, str(time.time() + pause).encode())
                    detail += f", Retry-After {pause:.0f} s"
                raise MsciFetchError(
                    f"MSCI {stage}: {detail}",
                    retry_after=pause,
                    stop_run=url == INDEX_SEARCH_URL or reason != "HTTP 500" or bool(pause),
                )
            self.sleep(max(pause, self.settings.http_backoff_seconds * (2**attempt)))
        raise AssertionError("MSCI attempts must be positive")

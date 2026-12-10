"""Compare MSCI with an archive or a LazyPortfolioETF series."""

import argparse
import json
import os
import re
import webbrowser
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from html import escape
from pathlib import Path
from zoneinfo import ZoneInfo

import pandas as pd
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.analytics.data_loader import load_validated_series
from app.config import get_settings
from app.db.models import Instrument, MonthlyReturn, ReturnSeries
from app.db.session import begin_read_snapshot, make_engine, make_session_factory
from app.ingestion.lazyportfolio.service import SOURCE as LAZYPORT_SOURCE
from app.ingestion.msci.catalog import CURRENCY, SOURCE, SPECS, name_key
from app.ingestion.msci.history import monthly_levels
from app.ingestion.msci.parser import DATE_HEADERS, parse_date, sheets

# Эти параметры можно менять и запускать файл из PyCharm без аргументов.
MSCI_CODE = "892400"
LAZYPORT_TICKER = 'VT'  # Например, "VGK". При None используется архивный файл.
ARCHIVE_DIR = Path(r"H:\Биржа\Stocks. BigData\Цены\Дейли\sintetic")
ARCHIVE_FILE = Path("MSCI Europe Growth.csv")
ARCHIVE_COLUMN = None  # Например, "ACWI Standard (Large+Mid Cap)" в MSCI_ACWI_GRTR.csv.

PROJECT = Path(__file__).resolve().parent
PLOTLY = PROJECT / "ui/node_modules/plotly.js-cartesian-dist-min/plotly-cartesian.min.js"


def project_levels(
    session: Session, code: str, *, official_only: bool = False
) -> tuple[str, dict[date, Decimal]]:
    query = (
        select(
            Instrument.name,
            MonthlyReturn.date,
            MonthlyReturn.return_value,
            MonthlyReturn.source_metadata,
        )
        .join(ReturnSeries, ReturnSeries.instrument_id == Instrument.id)
        .join(MonthlyReturn, MonthlyReturn.series_id == ReturnSeries.id)
        .where(
            Instrument.source == SOURCE,
            Instrument.source_symbol == code,
            ReturnSeries.source == SOURCE,
            ReturnSeries.currency == CURRENCY,
            ReturnSeries.frequency == "monthly",
            ReturnSeries.return_type == "nominal_total_return",
        )
        .order_by(MonthlyReturn.date)
    )
    if official_only:
        query = query.where(MonthlyReturn.source_metadata["segment"].as_string() == "msci")
    rows = session.execute(query).all()
    if not rows:
        raise ValueError(f"Ряд MSCI {code} отсутствует в локальной базе.")

    title, first_month, first_return, _ = rows[0]
    values = {day: Decimal(meta["index_level"]) for _, day, _, meta in rows}
    # The first stored return also fixes the preceding level on the same scale.
    anchor = first_month.replace(day=1) - date.resolution
    values[anchor] = values[first_month] / (1 + first_return)
    if any(not value.is_finite() or value <= 0 for value in values.values()):
        raise ValueError(f"Некорректные уровни в ряду MSCI {code}.")
    return title, values


def lazyport_levels(session: Session, ticker: str) -> dict[date, Decimal]:
    instrument_id = session.execute(
        select(Instrument.id).where(
            Instrument.source == LAZYPORT_SOURCE, Instrument.ticker == ticker
        )
    ).scalar_one_or_none()
    if instrument_id is None:
        raise ValueError(f"Тикер {ticker} отсутствует в локальной базе LazyPortfolioETF.")
    _, _, observations = load_validated_series(session, instrument_id)
    previous = observations[0].date.replace(day=1) - date.resolution
    values = {previous: Decimal(100)}
    for observation in observations:
        if observation.date.replace(day=1) - date.resolution != previous:
            raise ValueError(f"В истории {ticker} есть пропуск перед {observation.date:%Y-%m}.")
        level = values[previous] * (1 + observation.return_value)
        if not level.is_finite() or level <= 0:
            raise ValueError(
                f"Некорректный уровень в истории {ticker} за {observation.date:%Y-%m}."
            )
        values[observation.date] = level
        previous = observation.date
    return values


def archive_levels(path: Path, column: str | None) -> tuple[str, dict[date, Decimal]]:
    available = set()
    matches = []
    for sheet_name, rows in sheets(path.read_bytes()):
        for row_num, row in enumerate(rows[:40]):
            headers = [str(value).strip() for value in row]
            date_col = next(
                (i for i, header in enumerate(headers) if name_key(header) in DATE_HEADERS),
                None,
            )
            if date_col is None:
                continue
            data_columns = {i: h for i, h in enumerate(headers) if h and i != date_col}
            available.update(data_columns.values())
            if column is None and len(data_columns) == 1:
                (value_col,) = data_columns
                matches.append(
                    (sheet_name, value_col, date_col, headers[value_col], rows[row_num + 1 :])
                )
            elif column is not None:
                for value_col, title in data_columns.items():
                    if title.casefold() == column.strip().casefold():
                        matches.append(
                            (sheet_name, value_col, date_col, title, rows[row_num + 1 :])
                        )
            break
    if not matches:
        choices = ", ".join(sorted(available)) or "отсутствуют"
        raise ValueError(f"Не удалось выбрать колонку из {path.name}. Доступные колонки: {choices}")
    if len(matches) > 1:
        raise ValueError(
            f"Колонка встречается несколько раз в {path.name}. Укажите однозначный файл."
        )

    _, value_col, date_col, title, rows = matches[0]
    pairs = []
    for record in rows:
        if len(record) <= max(value_col, date_col):
            continue
        value = str(record[value_col]).strip()
        if value.casefold() in {"", "-", "--", "—", "n/a", "na", "nan"}:
            continue
        try:
            raw_date = record[date_col]
            try:
                day = parse_date(raw_date)
            except ValueError:
                day = datetime.strptime(str(raw_date).strip(), "%m/%Y").date()
            pairs.append((day, Decimal(value.replace(",", ""))))
        except (ValueError, InvalidOperation) as exc:
            raise ValueError(f"{path.name}, колонка {title}: неверная дата или уровень.") from exc
    today = datetime.now(ZoneInfo("America/New_York")).date()
    through = today.replace(day=1) - date.resolution
    values, _ = monthly_levels(pairs, through)
    return title, values


def chart_data(official, archive, *, full_history: bool) -> tuple[list, str]:
    shared = sorted(official[1].keys() & archive[1].keys())
    if len(shared) < 2:
        raise ValueError("Для сравнения нужны хотя бы два общих месяца.")
    anchor, last_common = shared[0], shared[-1]
    first = min(min(official[1]), min(archive[1])) if full_history else anchor
    last = max(max(official[1]), max(archive[1])) if full_history else last_common
    dates = pd.date_range(first, last, freq="ME")
    x = dates.strftime("%Y-%m-%d").tolist()
    traces = []
    for group, ((title, values), color) in enumerate(
        zip((official, archive), ("#186783", "#ad601c"), strict=True)
    ):
        levels = pd.Series(values, dtype=float)
        levels.index = pd.DatetimeIndex(levels.index)
        levels = levels.reindex(dates) / float(values[anchor]) * 100
        drawdown = levels / levels.cummax() - 1
        for lower, series in enumerate((levels, drawdown)):
            traces.append(
                {
                    "type": "scatter",
                    "mode": "lines",
                    "x": x,
                    "y": series.astype(object).where(series.notna(), None).tolist(),
                    "name": title,
                    "legendgroup": str(group),
                    "showlegend": not lower,
                    "xaxis": "x2" if lower else "x",
                    "yaxis": "y2" if lower else "y",
                    "line": {"color": color, "width": 2},
                    "connectgaps": False,
                    "hovertemplate": ("%{y:.2%}" if lower else "%{y:,.2f}") + "<extra></extra>",
                }
            )
    return traces, anchor.strftime("%Y-%m")


def write_chart(path: Path, chart_title: str, traces: list, anchor: str) -> None:
    if not PLOTLY.is_file():
        raise ValueError(
            "Отсутствует локальный Plotly. Установите зависимости командой npm ci --prefix ui."
        )
    layout = {
        "title": {"text": chart_title, "x": 0},
        "font": {"family": "system-ui, sans-serif", "color": "#193943"},
        "margin": {"t": 116, "l": 68, "r": 24, "b": 50},
        "paper_bgcolor": "#ffffff",
        "plot_bgcolor": "#f6fafb",
        "hovermode": "x unified",
        "legend": {"orientation": "h", "x": 0, "y": 1.08},
        "xaxis": {"type": "date", "matches": "x2", "showticklabels": False},
        "xaxis2": {"type": "date", "anchor": "y2", "tickformat": "%Y", "hoverformat": "%Y-%m"},
        "yaxis": {"domain": [0.34, 1], "title": {"text": f"Уровень · 100 в {anchor}"}},
        "yaxis2": {"domain": [0, 0.25], "title": {"text": "Просадка"}, "tickformat": ".0%"},
        "updatemenus": [
            {
                "type": "buttons",
                "direction": "right",
                "x": 1,
                "xanchor": "right",
                "y": 1.18,
                "buttons": [
                    {
                        "label": label,
                        "method": "relayout",
                        "args": [{"yaxis.type": scale, "yaxis.autorange": True}],
                    }
                    for label, scale in (("Линейная", "linear"), ("Логарифмическая", "log"))
                ],
            }
        ],
    }
    script = PLOTLY.read_text(encoding="utf-8").replace("</script", r"<\/script")
    data = json.dumps([traces, layout], ensure_ascii=False, allow_nan=False).replace("<", r"\u003c")
    document = f"""<!doctype html>
<html lang="ru">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{escape(chart_title)}</title>
<style>
body {{ margin: 0; padding: 12px; background: #edf4f5; }}
#chart {{ max-width: 1440px; height: clamp(630px, 92vh, 1020px); margin: auto;
          background: white; border: 1px solid #d5e4e8; border-radius: 8px; overflow: hidden; }}
</style>
<div id="chart"></div>
<script>{script}</script>
<script>
const [data, layout] = {data};
Plotly.newPlot("chart", data, layout, {{responsive: true, displaylogo: false}});
</script>
</html>
"""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(document, encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser(description="Сравнение MSCI с архивом или LazyPortfolioETF.")
    parser.add_argument("--code", choices=SPECS, default=MSCI_CODE, help="Код индекса MSCI")
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--archive", type=Path, help="Файл CSV, XLS или XLSX")
    source.add_argument("--lazyport", help="Тикер в локальной базе LazyPortfolioETF")
    parser.add_argument("--column", help="Название колонки уровня индекса")
    parser.add_argument("--output", type=Path, help="Путь к HTML-графику")
    parser.add_argument(
        "--official-only", action="store_true", help="Сравнить только с официальным сегментом MSCI"
    )
    parser.add_argument(
        "--full-history", action="store_true", help="Показать историю за пределами пересечения"
    )
    parser.add_argument("--no-open", action="store_true", help="Только сохранить HTML")
    args = parser.parse_args()
    if args.lazyport is not None and args.column is not None:
        parser.error("Параметр --column применяется к архивному файлу.")
    ticker = args.lazyport
    if ticker is None and args.archive is None and args.column is None:
        ticker = LAZYPORT_TICKER
    if ticker is not None:
        ticker = ticker.strip().upper()
        if not ticker:
            parser.error("Укажите тикер LazyPortfolioETF.")
    if not ticker:
        archive_path = (args.archive or ARCHIVE_FILE).expanduser()
        if not archive_path.is_absolute() and not archive_path.is_file():
            archive_path = ARCHIVE_DIR / archive_path
        archive_path = archive_path.resolve()
    suffix = "-" + re.sub(r"[^A-Z0-9._-]", "_", ticker) if ticker else ""
    output = (
        args.output or PROJECT / "data" / "reports" / f"msci-comparison-{args.code}{suffix}.html"
    )
    output = output.expanduser().resolve()
    if output.suffix.lower() != ".html":
        parser.error("Выходной файл должен иметь расширение .html.")
    os.chdir(PROJECT)
    try:
        engine = make_engine(get_settings().database_url)
        try:
            with make_session_factory(engine)() as session:
                begin_read_snapshot(session)
                title, levels = project_levels(session, args.code, official_only=args.official_only)
                if ticker:
                    comparison = (
                        f"{ticker} · LazyPortfolioETF USD",
                        lazyport_levels(session, ticker),
                    )
        finally:
            engine.dispose()
        if not ticker:
            column, archive = archive_levels(archive_path, args.column or ARCHIVE_COLUMN)
            comparison = (f"{column} · {archive_path.name}", archive)
        label = "Официальный MSCI USD GRTR" if args.official_only else "База проекта"
        traces, anchor = chart_data(
            (f"{title} · {label}", levels),
            comparison,
            full_history=args.full_history,
        )
        write_chart(output, f"MSCI {args.code} и {ticker or 'архив'}", traces, anchor)
    except (OSError, ValueError, InvalidOperation) as exc:
        parser.error(str(exc))
    print(f"График сохранён: {output}")
    if not args.no_open:
        webbrowser.open(output.as_uri())


if __name__ == "__main__":
    main()

import { useId, useMemo, useState } from "react";
import type { Data, Layout } from "plotly.js";
import type { BenchmarkHistory, FrontierResult } from "../types";
import { number, percent, escapeHtml } from "../lib/display";
import {
  calendarReturns,
  matchedBenchmark,
  type WealthPath,
} from "../lib/benchmark";
import {
  rollingReturnDifferences,
  rollingReturns,
} from "../lib/rollingReturns";
import { linearQuantile } from "../lib/statistics";
import Plot from "./Plot";
import ConditionalReturns from "./ConditionalReturns";
import { useTableSort } from "./useTableSort";
import TableGroups from "./TableGroups";

type RollingPath = WealthPath & {
  id: string;
  name: string;
  managedWealth?: WealthPath["wealth"];
};

function availablePaths(result: FrontierResult): RollingPath[] {
  const control = result.portfolio_controls;
  const passive = control?.baseline?.net_wealth;
  const managed = control?.controlled?.net_wealth;
  const user = result.user_portfolio?.metrics?.wealth_history;
  const optimized = result.selected_portfolio.metrics?.wealth_history;
  const equal = result.equal_weight.metrics?.wealth_history;
  const candidates = [
    {
      id: "managed",
      name: "Ваш портфель под управлением",
      months: control?.months,
      wealth: managed,
    },
    {
      id: "passive",
      name: "Ваш пассивный портфель",
      months: passive ? control?.months : user?.months,
      wealth: passive ?? user?.net,
    },
    ...(Array.isArray(passive) &&
    Array.isArray(managed) &&
    passive.length === managed.length
      ? [
          {
            id: "passive-vs-managed",
            name: "Пассивный − управляемый",
            months: control?.months,
            wealth: passive,
            managedWealth: managed,
          },
        ]
      : []),
    {
      id: "optimized",
      name: "Портфель по выбранной цели",
      months: optimized?.months,
      wealth: optimized?.net,
    },
    {
      id: "equal",
      name: "Равновзвешенный портфель",
      months: equal?.months,
      wealth: equal?.net,
    },
  ];
  return candidates.flatMap(({ months, wealth, ...path }) =>
    Array.isArray(months) &&
    Array.isArray(wealth) &&
    wealth.length === months.length + 1 &&
    months.length >= 12
      ? [{ ...path, months, wealth }]
      : [],
  );
}

const colors = {
  positive: "#267f81",
  negative: "#ad504d",
  flat: "#85979f",
};
const valueColor = (value: number) =>
  value > 0 ? colors.positive : value < 0 ? colors.negative : colors.flat;
const layout: Partial<Layout> = {
  xaxis: { type: "date", title: { text: "Конец окна" } },
  yaxis: {
    title: { text: "Годовая доходность" },
    tickformat: ".0%",
    zeroline: true,
    zerolinecolor: "#899ea7",
  },
  dragmode: "zoom",
  bargap: 0.08,
};
const comparisonLayout: Partial<Layout> = {
  ...layout,
  yaxis: {
    ...layout.yaxis,
    title: { text: "Разница доходности, п. п." },
    tickformat: ".3~g",
  },
};
const dateRange = ({ start, end }: { start: string; end: string }) =>
  `${start} — ${end}`;

function CalendarReturnsTable({
  rows: annualRows,
  benchmarkSelected,
  benchmarkTicker,
  portfolioType,
  basis,
  gross,
}: {
  rows: ReturnType<typeof calendarReturns>;
  benchmarkSelected: boolean;
  benchmarkTicker?: string;
  portfolioType: string;
  basis: string | undefined;
  gross: boolean;
}) {
  const titleId = useId();
  const title = "Доходность по календарным годам";
  const { rows, header } = useTableSort(
    annualRows,
    (row, key: "year" | "reference" | "user" | "difference") => row[key],
    { column: "year", direction: "descending" },
  );
  const benchmarkLabel =
    "Доходность Benchmark" + (benchmarkTicker ? ` · ${benchmarkTicker}` : "");
  const portfolioLabel = `Доходность ${portfolioType} портфеля`;

  return (
    <section aria-labelledby={titleId} className="calendar-returns">
      <header className="calendar-returns-heading">
        <h3 id={titleId}>{title}</h3>
        <span className="hint">
          {basis === "real" ? "Real" : "Nominal"} · {gross ? "Gross" : "Net"}
        </span>
      </header>
      <TableGroups
        rows={rows}
        label={title}
        minWidth={benchmarkSelected ? 268 : 152}
      >
        {(group, label) => (
          <table aria-label={label}>
            <thead>
              <tr>
                {header("year", "Год")}
                {benchmarkSelected &&
                  header("reference", benchmarkTicker ?? "Benchmark", {
                    "aria-label": benchmarkLabel,
                  })}
                {header("user", "Портфель", { "aria-label": portfolioLabel })}
                {benchmarkSelected &&
                  header("difference", "Δ, п. п.", {
                    "aria-label": "Портфель − Benchmark, п. п.",
                  })}
              </tr>
            </thead>
            <tbody>
              {group.map(
                ({
                  year,
                  first,
                  last,
                  annotation,
                  reference,
                  user,
                  difference,
                }) => (
                  <tr key={year}>
                    <th scope="row" title={`${first} — ${last}`}>
                      {year}
                      {annotation && <small> · {annotation}</small>}
                    </th>
                    {benchmarkSelected && (
                      <td
                        className={
                          (reference ?? 0) < 0 ? "negative-return" : undefined
                        }
                      >
                        {percent(reference, 2)}
                      </td>
                    )}
                    <td
                      className={
                        (user ?? 0) < 0 ? "negative-return" : undefined
                      }
                    >
                      {percent(user, 2)}
                    </td>
                    {benchmarkSelected && (
                      <td
                        className={
                          difference == null || difference === 0
                            ? undefined
                            : difference > 0
                              ? "positive-return"
                              : "negative-return"
                        }
                      >
                        {difference == null
                          ? "—"
                          : `${difference > 0 ? "+" : ""}${number(difference * 100, 2)}`}
                      </td>
                    )}
                  </tr>
                ),
              )}
            </tbody>
          </table>
        )}
      </TableGroups>
    </section>
  );
}

export default function FrontierRollingReturns({
  result,
  benchmark,
  benchmarkSelected = !!benchmark,
  gross = false,
}: {
  result: FrontierResult;
  benchmark?: BenchmarkHistory;
  benchmarkSelected?: boolean;
  gross?: boolean;
}) {
  const paths = useMemo(() => availablePaths(result), [result]);
  const side = gross ? "gross" : "net";
  const control = result.portfolio_controls;
  const history = (result.user_portfolio ?? result.selected_portfolio).metrics
    ?.wealth_history;
  const research = useMemo(() => {
    const wealth = control
      ? control.controlled[`${side}_wealth`]
      : history?.[side];
    const months = control?.months ?? history?.months;
    return wealth && months && wealth.length === months.length + 1
      ? { months, wealth }
      : undefined;
  }, [control, history, side]);
  const paired = useMemo(
    () =>
      research && benchmark ? matchedBenchmark(research, benchmark, side) : [],
    [research, benchmark, side],
  );
  const annualRows = useMemo(
    () => (research ? calendarReturns(research, benchmark, side) : []),
    [research, benchmark, side],
  );
  const basis =
    result.return_basis ?? result.reproducibility.api_request?.return_basis;
  const researchLabel = control ? "Управляемый" : "Пассивный";
  const benchmarkPath =
    research && benchmark
      ? {
          id: "benchmark-difference",
          name: `Benchmark − ${control ? "управляемый" : "пассивный"} портфель`,
          ...research,
        }
      : undefined;
  const choices: RollingPath[] = benchmarkPath
    ? [...paths, benchmarkPath]
    : paths;
  const yearsByPath = (id: string, months: string[]) =>
    Math.floor(
      (id === "benchmark-difference"
        ? Math.max(0, ...paired.map((segment) => segment.months.length))
        : months.length) / 12,
    );
  const [pathId, setPathId] = useState(paths[0]?.id);
  const [futureYears, setFutureYears] = useState(1);
  const path = choices.find(({ id }) => id === pathId) ?? paths[0];
  const managedWealth = path?.managedWealth;
  const comparingBenchmark = path?.id === "benchmark-difference";
  const comparing = managedWealth !== undefined || comparingBenchmark;
  const leftLabel = comparingBenchmark ? "Benchmark" : "Пассивный";
  const rightLabel = comparingBenchmark ? researchLabel : "Управляемый";
  const maxYears = path ? yearsByPath(path.id, path.months) : 0;
  const [yearsInput, setYearsInput] = useState(String(Math.min(5, maxYears)));
  const [lowInput, setLowInput] = useState("15");
  const [highInput, setHighInput] = useState("85");
  const years = Number(yearsInput);
  const validYears = Number.isInteger(years) && years >= 1 && years <= maxYears;
  const { points, customdata } = useMemo(() => {
    if (!path) return { points: [], customdata: [] };
    if (managedWealth || comparingBenchmark) {
      const points = comparingBenchmark
        ? paired.flatMap(({ start, months, benchmarkWealth }) =>
            rollingReturnDifferences(
              months,
              benchmarkWealth,
              path.wealth.slice(start, start + months.length + 1),
              years,
            ),
          )
        : rollingReturnDifferences(
            path.months,
            path.wealth,
            managedWealth!,
            years,
          );
      return {
        points,
        customdata: points.map((point) => [
          dateRange(point),
          point.passive,
          point.managed,
        ]),
      };
    }
    const points = rollingReturns(path.months, path.wealth, years);
    return { points, customdata: points.map(dateRange) };
  }, [
    path?.months,
    path?.wealth,
    managedWealth,
    comparingBenchmark,
    paired,
    years,
  ]);
  const bars = useMemo<Data[]>(
    () => [
      {
        type: "bar",
        x: points.map(({ end }) => end),
        y: points.map(({ value }) => (comparing ? value * 100 : value)),
        customdata,
        marker: {
          color: points.map(({ value }) => valueColor(value)),
        },
        hovertemplate: comparing
          ? `%{customdata[0]}<br>${leftLabel}: %{customdata[1]:.2%}<br>${rightLabel}: %{customdata[2]:.2%}<br>Разница: %{y:+.2f} п. п.<extra></extra>`
          : "%{customdata}<br>Годовая доходность: %{y:.2%}<extra></extra>",
      },
    ],
    [points, customdata, comparing, leftLabel, rightLabel],
  );
  const sorted = useMemo(
    () => [...points].sort((a, b) => a.value - b.value),
    [points],
  );
  const values = sorted.map((point) => point.value);
  const positive = values.filter((value) => value > 0).length;
  const negative = values.filter((value) => value < 0).length;
  const flat = values.length - positive - negative;
  const low = Number(lowInput);
  const high = Number(highInput);
  const validPercentiles =
    lowInput !== "" &&
    highInput !== "" &&
    Number.isInteger(low) &&
    Number.isInteger(high) &&
    low >= 0 &&
    low <= high &&
    high <= 100;
  const formatValue = (value: number) => (
    <b style={comparing ? { color: valueColor(value) } : undefined}>
      {comparing
        ? `${value > 0 ? "+" : ""}${number(value * 100, 2)} п. п.`
        : percent(value)}
    </b>
  );
  const tail = (p: number) => {
    const threshold = linearQuantile(values, p / 100)!;
    const atOrAbove = values.filter((value) => value >= threshold).length;
    return (
      <>
        {formatValue(threshold)}
        <small>Не ниже порога: {percent(atOrAbove / values.length)}</small>
      </>
    );
  };

  return (
    <section
      className="subsection rolling-returns"
      aria-label="Скользящая доходность"
    >
      <h3>Скользящая доходность</h3>
      {path ? (
        <>
          <div className="rolling-controls">
            {choices.length > 1 && (
              <label>
                Портфель
                <select
                  value={path.id}
                  onChange={(event) => {
                    const next = choices.find(
                      ({ id }) => id === event.target.value,
                    )!;
                    setPathId(next.id);
                    const limit = yearsByPath(next.id, next.months);
                    if (limit > 0 && years > limit)
                      setYearsInput(String(limit));
                  }}
                >
                  {choices.map(({ id, name }) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              Горизонт, лет
              <input
                type="number"
                min={1}
                max={maxYears}
                step={1}
                value={yearsInput}
                onChange={(event) => setYearsInput(event.target.value)}
                aria-invalid={!validYears}
              />
            </label>
          </div>
          <p className="hint">
            {comparingBenchmark
              ? `Сравнение ${gross ? "Gross" : "Net"} за одинаковые календарные окна. Положительная разница означает преимущество Benchmark.`
              : comparing
                ? "Разница годовых доходностей после издержек за одинаковые окна. Значения выше нуля означают преимущество пассивного портфеля."
                : "Годовая доходность после комиссий. Начало каждого следующего окна сдвигается на один месяц."}
          </p>
          {comparingBenchmark && maxYears < 1 ? (
            <p role="status">
              Для сравнения нужен хотя бы один общий непрерывный год.
            </p>
          ) : !validYears ? (
            <p role="status">Введите целое число лет от 1 до {maxYears}.</p>
          ) : points.length === 0 ? (
            <p role="status">
              {comparing
                ? "Нет окон с доступной доходностью обоих портфелей за этот горизонт."
                : "Нет окон с доступной доходностью за этот горизонт."}
            </p>
          ) : (
            <>
              <Plot
                title={
                  comparing
                    ? "Разница скользящей доходности"
                    : "Годовая скользящая доходность"
                }
                data={bars}
                layout={comparing ? comparisonLayout : layout}
              />
              <div className="rolling-summary">
                <div className="rolling-controls">
                  <label>
                    Нижний персентиль
                    <input
                      type="number"
                      min={0}
                      max={100}
                      step={1}
                      value={lowInput}
                      onChange={(event) => setLowInput(event.target.value)}
                      aria-invalid={!validPercentiles}
                    />
                  </label>
                  <label>
                    Верхний персентиль
                    <input
                      type="number"
                      min={0}
                      max={100}
                      step={1}
                      value={highInput}
                      onChange={(event) => setHighInput(event.target.value)}
                      aria-invalid={!validPercentiles}
                    />
                  </label>
                </div>
                {!validPercentiles && (
                  <p role="status">
                    Введите перцентили от 0 до 100 по возрастанию.
                  </p>
                )}
                <dl className="rolling-stats">
                  <div>
                    <dt>Худшее окно</dt>
                    <dd>
                      {formatValue(sorted[0].value)}
                      <small>{dateRange(sorted[0])}</small>
                    </dd>
                  </div>
                  <div>
                    <dt>
                      {validPercentiles ? `P${low}` : "Нижний персентиль"}
                    </dt>
                    <dd>{validPercentiles ? tail(low) : "—"}</dd>
                  </div>
                  <div>
                    <dt>Медиана</dt>
                    <dd>{tail(50)}</dd>
                  </div>
                  <div>
                    <dt>
                      {validPercentiles ? `P${high}` : "Верхний персентиль"}
                    </dt>
                    <dd>{validPercentiles ? tail(high) : "—"}</dd>
                  </div>
                  <div>
                    <dt>Лучшее окно</dt>
                    <dd>
                      {formatValue(sorted.at(-1)!.value)}
                      <small>{dateRange(sorted.at(-1)!)}</small>
                    </dd>
                  </div>
                  <div>
                    <dt>Всего окон: {values.length}</dt>
                    <dd>
                      <div className="rolling-occurrences" aria-hidden="true">
                        <span
                          style={{
                            flexGrow: positive,
                            background: colors.positive,
                          }}
                        />
                        <span
                          style={{ flexGrow: flat, background: colors.flat }}
                        />
                        <span
                          style={{
                            flexGrow: negative,
                            background: colors.negative,
                          }}
                        />
                      </div>
                      <small>
                        {comparing ? `${leftLabel} выше` : "Положительные"}:{" "}
                        {positive} ({percent(positive / values.length)})
                      </small>
                      <small>
                        {comparing ? `${rightLabel} выше` : "Отрицательные"}:{" "}
                        {negative} ({percent(negative / values.length)})
                      </small>
                      {flat > 0 && (
                        <small>
                          {comparing ? "Одинаково" : "Нулевые"}: {flat} (
                          {percent(flat / values.length)})
                        </small>
                      )}
                    </dd>
                  </div>
                </dl>
              </div>
            </>
          )}
          <h3>Скользящая будущая доходность после комиссий и налогов</h3>
          <label className="settings-field">
            Период будущей доходности, лет
            <select
              value={futureYears}
              onChange={(event) => setFutureYears(Number(event.target.value))}
            >
              {Array.from({ length: 30 }, (_, i) => i + 1).map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <p className="hint">
            Каждая точка показывает среднегодовую доходность за следующие
            выбранные годы. Показаны только полные периоды доступной истории.
          </p>
          <Plot
            title="Скользящая будущая доходность после комиссий и налогов"
            data={paths
              .filter((p) => p.id !== "passive-vs-managed")
              .sort((a, b) =>
                a.name.localeCompare(b.name, "ru", { numeric: true }),
              )
              .map((p): Data => {
                const window = futureYears * 12;
                const passive = p.id === "passive";
                const y = p.months.map((_, i) => {
                  const start = p.wealth[i];
                  const end = p.wealth[i + window];
                  if (
                    start == null ||
                    start <= 0 ||
                    end == null ||
                    end < 0 ||
                    p.wealth
                      .slice(i, i + window + 1)
                      .some((v) => v == null || !Number.isFinite(v) || v < 0)
                  )
                    return null;
                  return Math.pow(end / start, 1 / futureYears) - 1;
                });
                return {
                  type: "scatter",
                  mode: y.some((value, i) => value !== null && y[i + 1] != null)
                    ? "lines"
                    : "markers",
                  name: p.name,
                  x: p.months.map((month) => `${month}-01`),
                  y,
                  // Keep coinciding returns visible for both portfolios.
                  ...(passive && {
                    zorder: 1,
                    line: { dash: "dash" },
                    marker: { symbol: "circle-open", size: 12 },
                  }),
                  hovertemplate: `${escapeHtml(p.name)}<br>%{x}<br>Среднегодовая доходность: %{y:.2%}<extra></extra>`,
                };
              })}
            layout={{
              xaxis: { title: { text: "Начало периода" }, type: "date" },
              yaxis: {
                title: { text: "Среднегодовая доходность" },
                type: "linear",
                tickformat: ".0%",
              },
            }}
          />
          <ConditionalReturns
            paths={paths.filter((p) => p.id !== "passive-vs-managed")}
          />
        </>
      ) : (
        <p className="hint">
          Для графика нужен расчёт Frontier с сохранённой историей капитала.
        </p>
      )}
      {research && (
        <CalendarReturnsTable
          rows={annualRows}
          benchmarkSelected={benchmarkSelected}
          benchmarkTicker={benchmark?.ticker}
          portfolioType={control ? "управляемого" : "пассивного"}
          basis={basis}
          gross={gross}
        />
      )}
    </section>
  );
}

import { useEffect, useRef, useState } from "react";
import type { Data } from "plotly.js";
import type { ApiRequest, Instrument, Job, Mode } from "../types";
import { runAdaptiveLab } from "../lib/api";
import { number, percent } from "../lib/display";
import {
  DEFAULT_MARKETS,
  MARKET_RANGES,
  adaptiveStrategyName as name,
  type AdaptiveResult,
  type AnalysisSettings,
  type ExampleResult,
  type MarketConfig,
  type MarketsResult,
  type RealResult,
} from "../lib/adaptiveMomentum";
import Plot from "./Plot";
import AdaptiveTemporalStability from "./AdaptiveTemporalStability";
import { drawdowns } from "./PortfolioPathCharts";
import { useTableSort } from "./useTableSort";
import { historyChanged, StaleHistoryNotice } from "./MonthlyHistoryStatus";

const MARKET_NAMES: Record<string, string> = {
  all: "Все рынки",
  iid: "IID",
  clustered: "Кластеры волатильности",
  trending: "Длительные тренды",
  crash_recovery: "Обвалы и восстановления",
  held_out: "Новые комбинации генератора",
};
const METRICS = [
  ["cagr", "CAGR"],
  ["volatility", "Годовая волатильность"],
  ["drawdown", "Максимальная просадка"],
  ["sharpe", "Sharpe"],
  ["sortino", "Sortino"],
  ["calmar", "Calmar"],
  ["commissions", "Комиссии в год"],
  ["taxes", "Налог в год"],
  ["turnover", "Оборот в год"],
  ["risk_exposure", "Доля времени в рисковом активе"],
] as const;
const STATS = ["mean", "median", "sd", "p5", "p95", "min", "max"] as const;
const COEFFICIENTS = [0, 0.5, 1, 1.5, 2];
function TestDistributions({ result }: { result: AdaptiveResult }) {
  const [group, setGroup] = useState("all");
  const [metric, setMetric] = useState("cagr");
  const [allFixed, setAllFixed] = useState(false);
  const cohort = result.test[group] ?? result.test.all;
  const format = ["sharpe", "sortino", "calmar"].includes(metric)
    ? number
    : percent;
  const highlighted = `mom_${result.best_fixed}`;
  const visible = Object.keys(cohort.strategies).filter(
    (key) => !key.startsWith("mom_") || allFixed || key === highlighted,
  );
  const table = useTableSort(
    visible,
    (key, column: "strategy" | (typeof STATS)[number]) =>
      column === "strategy"
        ? name(key)
        : cohort.strategies[key][metric]?.[column],
  );
  const hold = cohort.strategies.buy_hold.cagr.mean;
  const adaptive = cohort.strategies.adaptive?.cagr.mean;
  return (
    <section className="subsection">
      <h3>Результаты на Test</h3>
      <div className="rolling-controls">
        <label>
          Тип рынка
          <select value={group} onChange={(e) => setGroup(e.target.value)}>
            {Object.keys(result.test).map((key) => (
              <option key={key} value={key}>
                {MARKET_NAMES[key]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Метрика Test
          <select value={metric} onChange={(e) => setMetric(e.target.value)}>
            {METRICS.map(([key, text]) => (
              <option key={key} value={key}>
                {text}
              </option>
            ))}
          </select>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={allFixed}
            onChange={(e) => setAllFixed(e.target.checked)}
          />
          Показать MOM 1–36
        </label>
      </div>
      <p className="hint">
        Net · {cohort.paths} траекторий.
        {hold != null &&
          adaptive != null &&
          ` Разница средних CAGR Adaptive и Buy & Hold составляет ${number((adaptive - hold) * 100, 2)} п. п.`}
      </p>
      <div className="table-scroll">
        <table aria-label="Результаты Adaptive Momentum на Test">
          <thead>
            <tr>
              {table.header("strategy", "Стратегия", {
                firstDirection: "ascending",
              })}
              {["Mean", "Median", "SD", "P5", "P95", "Min", "Max"].map(
                (text, index) => table.header(STATS[index], text),
              )}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((key) => (
              <tr key={key}>
                <th scope="row">
                  {name(key)}
                  {key === highlighted ? " · выбранный" : ""}
                </th>
                {STATS.map((stat) => (
                  <td key={stat}>
                    {format(cohort.strategies[key][metric][stat], 2)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function AdaptiveFigures({ result }: { result: AdaptiveResult }) {
  const [axis, setAxis] = useState<"a" | "b" | "c">("a");
  const formula = result.formula;
  const best = formula ?? [
    result.sensitivity[0].a,
    result.sensitivity[0].b,
    result.sensitivity[0].c,
  ];
  const slice = result.sensitivity.filter((cell) =>
    (["a", "b", "c"] as const).every(
      (key, i) => key === axis || cell[key] === best[i],
    ),
  );
  const heatmap = result.length_heatmap;
  const center =
    formula &&
    slice.find(
      (cell) =>
        cell.a === formula[0] && cell.b === formula[1] && cell.c === formula[2],
    );
  return (
    <section className="subsection">
      <h3>Чувствительность коэффициентов</h3>
      <label>
        Меняемый коэффициент
        <select
          value={axis}
          onChange={(e) => setAxis(e.target.value as typeof axis)}
        >
          {(["a", "b", "c"] as const).map((key) => (
            <option key={key}>{key}</option>
          ))}
        </select>
      </label>
      <p className="hint">
        Срез сетки при остальных коэффициентах a = {best[0]}, b = {best[1]}, c ={" "}
        {best[2]}. Кольцо отмечает соблюдение ограничения CAGR на обеих
        выборках.
      </p>
      {!!center?.neighbors && center.feasible_neighbors === 0 && (
        <p className="hint">Допустимая точка изолирована в сетке.</p>
      )}
      <Plot
        title="Чувствительность Adaptive MOM"
        data={[
          {
            type: "scatter",
            mode: "lines+markers",
            x: slice.map((x) => x[axis]),
            y: slice.map((x) => x.train_drawdown),
            name: "Train · средняя просадка",
          },
          {
            type: "scatter",
            mode: "lines+markers",
            x: slice.map((x) => x[axis]),
            y: slice.map((x) => x.validation_drawdown),
            name: "Validation · средняя просадка",
            customdata: slice.map((x) => x.validation_cagr),
            hovertemplate:
              "%{x}<br>Просадка %{y:.2%}<br>Средняя CAGR %{customdata:.2%}<extra></extra>",
          },
          {
            type: "scatter",
            mode: "markers",
            x: slice.filter((x) => x.feasible).map((x) => x[axis]),
            y: slice
              .filter((x) => x.feasible)
              .map((x) => x.validation_drawdown),
            name: "Ограничение соблюдено",
            marker: { symbol: "circle-open", size: 10 },
          },
        ]}
        layout={{
          xaxis: { title: { text: axis } },
          yaxis: { tickformat: ".1%" },
        }}
      />
      {heatmap && (
        <>
          <Plot
            title="Длина Momentum по S и VR"
            data={[
              {
                type: "heatmap",
                x: heatmap.s,
                y: heatmap.vr,
                z: heatmap.lengths,
                zmin: 1,
                zmax: 36,
                colorscale: "Viridis",
                colorbar: { title: { text: "L, мес." } },
                hovertemplate:
                  "S %{x}<br>VR %{y}<br>L %{z} мес.<extra></extra>",
              },
            ]}
            layout={{
              xaxis: { title: { text: "S" } },
              yaxis: { title: { text: "VR" } },
            }}
          />
          <Plot
            title="Длины Momentum на Test"
            data={[
              {
                type: "bar",
                x: result.period_histogram.map((_, i) => i + 1),
                y: result.period_histogram,
                name: "Месячные решения",
              },
            ]}
            layout={{
              xaxis: { title: { text: "L, месяцев" } },
              yaxis: { title: { text: "Число решений" } },
            }}
          />
        </>
      )}
    </section>
  );
}

function ExampleCharts({ result }: { result: ExampleResult }) {
  const dates = [result.baseline_month ?? 0, ...result.months];
  const label =
    result.ticker ?? MARKET_NAMES[result.market_type ?? ""] ?? "траектория";
  const metrics = [
    ["CAGR", "annualized_cagr", percent],
    ["Волатильность", "annualized_volatility", percent],
    ["Макс. просадка", "maximum_drawdown", percent],
    ["Sharpe", "historical_sharpe_ratio", number],
    ["Sortino", "sortino_ratio", number],
    ["Calmar", "calmar_ratio", number],
  ] as const;
  const table = useTableSort(
    Object.entries(result.paths),
    (
      [key, path],
      column:
        | "strategy"
        | "commissions"
        | "taxes"
        | "turnover"
        | "risk_exposure"
        | (typeof metrics)[number][1],
    ) => {
      if (column === "strategy") return name(key);
      return column === "commissions" ||
        column === "taxes" ||
        column === "turnover" ||
        column === "risk_exposure"
        ? path[column]
        : path.metrics[column];
    },
  );
  const data = Object.entries(result.paths).map(([key, path]): Data => ({
    type: "scatter",
    mode: "lines",
    name: name(key),
    x: dates,
    y: path.wealth,
  }));
  return (
    <>
      <div className="table-scroll">
        <table aria-label={`Показатели Net · ${label}`}>
          <thead>
            <tr>
              {table.header("strategy", "Стратегия · Net", {
                firstDirection: "ascending",
              })}
              {metrics.map(([title, key]) => table.header(key, title))}
              {table.header("commissions", "Комиссии в год")}
              {table.header("taxes", "Налог в год")}
              {table.header("turnover", "Оборот в год")}
              {table.header("risk_exposure", "Рыночная экспозиция")}
            </tr>
          </thead>
          <tbody>
            {table.rows.map(([key, path]) => (
              <tr key={key}>
                <th scope="row">{name(key)}</th>
                {metrics.map(([title, metric, format]) => (
                  <td key={title}>{format(path.metrics[metric], 2)}</td>
                ))}
                <td>{percent(path.commissions, 2)}</td>
                <td>{percent(path.taxes, 2)}</td>
                <td>{percent(path.turnover, 2)}</td>
                <td>{percent(path.risk_exposure, 2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Plot title={`Капитал · ${label}`} data={data} />
      <Plot
        title={`Просадки · ${label}`}
        data={Object.entries(result.paths).map(([key, path]): Data => ({
          type: "scatter",
          mode: "lines",
          name: name(key),
          x: dates,
          y: drawdowns(path.wealth),
        }))}
        layout={{ yaxis: { tickformat: ".0%" } }}
      />
      {result.lengths && (
        <Plot
          title={`Длина Momentum · ${label}`}
          data={[
            {
              type: "scatter",
              mode: "lines",
              x: result.months,
              y: result.lengths,
              name: "L",
              line: { shape: "hv" },
            },
          ]}
          layout={{ yaxis: { range: [0, 37], title: { text: "Месяцев" } } }}
        />
      )}
    </>
  );
}

function RealCheckParameters({ result }: { result: RealResult }) {
  const {
    best_fixed,
    formula,
    static_exposure,
    optimized_static_exposure,
    settings,
  } = result.parameters;
  const [a, b, c] = formula;
  return (
    <section aria-label="Параметры исторической проверки">
      <p className="hint">
        Оптимизация <code>{result.analysis_job_id}</code> · Adaptive MOM{" "}
        {`(a = ${a}, b = ${b}, c = ${c})`} · Fixed MOM {best_fixed} мес. · Доля
        рискового актива в Static {percent(static_exposure)}, в Optimized Static{" "}
        {percent(optimized_static_exposure)}.
      </p>
      <p className="hint">
        Комиссия за сделку {percent(settings.transaction_fee_rate)} · Налог на
        прирост капитала {percent(settings.capital_gains_tax_rate)} · Доходность
        защиты {percent(settings.hedge_return)} годовых · Допустимая потеря CAGR
        при подборе {number(100 * settings.cagr_tolerance, 2)} п. п.
      </p>
    </section>
  );
}

export default function AdaptiveMomentumLab({
  mode,
  instruments,
  request,
  historyVersions,
}: {
  mode: Mode;
  instruments: Instrument[];
  request: ApiRequest;
  historyVersions?: Record<string, string>;
}) {
  const [config, setConfig] = useState(DEFAULT_MARKETS);
  const [settings, setSettings] = useState<AnalysisSettings>({
    hedge_return: 0.03,
    cagr_tolerance: 0.005,
    a_min: 1,
    a_max: 36,
    b_values: COEFFICIENTS,
    c_values: COEFFICIENTS,
    transaction_fee_rate: request.transaction_fee_rate ?? 0,
    capital_gains_tax_rate: request.capital_gains_tax_rate ?? 0,
  });
  const [packs, setPacks] = useState<Record<string, MarketsResult>>({});
  const [analysis, setAnalysis] = useState<{
    id: string;
    data: AdaptiveResult;
  }>();
  const [index, setIndex] = useState(1);
  const [instrument, setInstrument] = useState("");
  const [path, setPath] = useState<ExampleResult>();
  const [real, setReal] = useState<RealResult>();
  const [realVersions, setRealVersions] = useState<Record<string, string>>();
  const [work, setWork] = useState("");
  const [job, setJob] = useState<Job<unknown>>();
  const [error, setError] = useState("");
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const key = JSON.stringify(config);
  const market = packs[key];
  const go = async <T,>(
    kind: Parameters<typeof runAdaptiveLab<T>>[0],
    body: object,
    onResult: (data: T, id: string, versions?: Record<string, string>) => void,
  ) => {
    if (controller.current || mode !== "live") return;
    setWork(kind);
    setError("");
    setJob(undefined);
    const abort = new AbortController();
    controller.current = abort;
    let id = "";
    try {
      const result = await runAdaptiveLab<T>(
        kind,
        body,
        (status) => {
          id = status.job_id;
          setJob(status);
        },
        abort.signal,
      );
      if (!abort.signal.aborted)
        onResult(result.data, id, result.reproducibility?.data_versions);
    } catch (reason) {
      if (!abort.signal.aborted) setError((reason as Error).message);
    } finally {
      controller.current = null;
      setWork("");
    }
  };
  const locked = !!work || mode !== "live";
  const result = analysis?.data;
  const stale =
    result &&
    (market?.market_id !== result.market_id ||
      Object.entries(settings).some(
        ([field, value]) =>
          JSON.stringify(value) !==
          JSON.stringify(result.settings[field as keyof AnalysisSettings]),
      ));
  const currentReal =
    !stale && real?.analysis_job_id === analysis?.id ? real : undefined;
  return (
    <section className="card settings-panel">
      <h2 className="settings-panel-title">Adaptive Momentum Lab</h2>
      {mode !== "live" && (
        <p className="hint">Запуск генератора и расчётов доступен в Live.</p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void go<MarketsResult>("adaptive-markets", config, (data) =>
            setPacks((old) => ({ ...old, [key]: data })),
          );
        }}
      >
        <fieldset disabled={locked}>
          <h3 className="settings-subheading">Синтетические рынки</h3>
          <div className="settings-grid adaptive-market-controls">
            {(
              [
                ["paths", "Траектории", 20, 20000],
                ["months", "Месяцы оценки", 12, 720],
                ["seed", "Random Seed", 0, 4294967295],
              ] as const
            ).map(([field, title, min, max]) => (
              <label key={field}>
                {title}
                <input
                  required
                  type="number"
                  min={min}
                  max={max}
                  step={1}
                  value={config[field]}
                  onChange={(e) =>
                    setConfig({ ...config, [field]: +e.target.value })
                  }
                />
              </label>
            ))}
            <label>
              Инновации
              <select
                value={config.innovations}
                onChange={(e) =>
                  setConfig({
                    ...config,
                    innovations: e.target.value as MarketConfig["innovations"],
                  })
                }
              >
                <option value="normal">Normal</option>
                <option value="student_t">Student-t (5)</option>
              </select>
            </label>
          </div>
          <div className="table-scroll adaptive-market-ranges">
            <table aria-label="Диапазоны генератора">
              <thead>
                <tr>
                  <th>Параметр</th>
                  <th>Минимум</th>
                  <th>Максимум</th>
                </tr>
              </thead>
              <tbody>
                {MARKET_RANGES.map(([field, title, min, max, factor]) => (
                  <tr key={field}>
                    <th scope="row">{title}</th>
                    {([0, 1] as const).map((side) => (
                      <td key={side}>
                        <input
                          aria-label={`${title} ${side ? "максимум" : "минимум"}`}
                          required
                          type="number"
                          min={min}
                          max={max}
                          step={factor === 1 ? 1 : "any"}
                          value={Number(
                            (config[field][side] * factor).toFixed(6),
                          )}
                          onChange={(e) => {
                            const bounds: [number, number] = [...config[field]];
                            bounds[side] = +e.target.value / factor;
                            setConfig({ ...config, [field]: bounds });
                          }}
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button className="primary">Сгенерировать рынки</button>
        </fieldset>
      </form>
      {market && (
        <p className="hint">
          Готово · Train {market.split_sizes[0]} · Validation{" "}
          {market.split_sizes[1]} · Test {market.split_sizes[2]} · новые
          комбинации {market.held_out_paths} · разминка {market.warmup} мес.
        </p>
      )}
      <form
        className="subsection"
        onSubmit={(e) => {
          e.preventDefault();
          if (market)
            void go<AdaptiveResult>(
              "adaptive-momentum",
              { ...settings, market_id: market.market_id },
              (data, id) => {
                setAnalysis({ data, id });
                setPath(undefined);
                setReal(undefined);
                setIndex(1);
              },
            );
        }}
      >
        <fieldset disabled={locked}>
          <h3 className="settings-subheading">Выбор формулы</h3>
          <div className="settings-grid adaptive-formula-controls">
            {(
              [
                ["hedge_return", "Доходность защиты, % годовых", -99.99, 100],
                ["cagr_tolerance", "Допустимая потеря CAGR, п. п.", 0, 100],
                ["transaction_fee_rate", "Комиссия за сделку, %", 0, 99.99],
                [
                  "capital_gains_tax_rate",
                  "Налог на прирост капитала, %",
                  0,
                  100,
                ],
              ] as const
            ).map(([field, title, min, max]) => (
              <label key={field}>
                {title}
                <input
                  type="number"
                  required
                  min={min}
                  max={max}
                  step="any"
                  value={Number((settings[field] * 100).toFixed(6))}
                  onChange={(e) =>
                    setSettings({ ...settings, [field]: +e.target.value / 100 })
                  }
                />
              </label>
            ))}
            {(
              [
                ["a_min", "a минимум"],
                ["a_max", "a максимум"],
              ] as const
            ).map(([field, title]) => (
              <label key={field}>
                {title}
                <input
                  type="number"
                  required
                  min={1}
                  max={36}
                  step={1}
                  value={settings[field]}
                  onChange={(e) =>
                    setSettings({ ...settings, [field]: +e.target.value })
                  }
                />
              </label>
            ))}
          </div>
          {(
            [
              ["b_values", "b"],
              ["c_values", "c"],
            ] as const
          ).map(([field, title]) => (
            <div
              key={field}
              className="rolling-controls"
              role="group"
              aria-label={`Значения ${title}`}
            >
              <span>{title}</span>
              {COEFFICIENTS.map((value) => (
                <label className="check" key={value}>
                  <input
                    type="checkbox"
                    checked={settings[field].includes(value)}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        [field]: e.target.checked
                          ? [...settings[field], value].sort((a, b) => a - b)
                          : settings[field].filter((v) => v !== value),
                      })
                    }
                  />
                  {value}
                </label>
              ))}
            </div>
          ))}
          <button
            className="primary"
            disabled={
              !market || !settings.b_values.length || !settings.c_values.length
            }
          >
            Подобрать формулу
          </button>
        </fieldset>
      </form>
      {work && (
        <p role="status">
          Расчёт выполняется
          {job?.progress?.total_steps &&
            ` · ${job.progress.completed_steps} / ${job.progress.total_steps}`}
          {job && ` · ${number(job.elapsed_seconds, 1)} с`}
        </p>
      )}
      {error && (
        <p role="alert" className="warning">
          {error}
        </p>
      )}
      {result && analysis && (
        <>
          <section className="subsection">
            <h3>Формула, зафиксированная до Test</h3>
            {stale && (
              <p className="warning">
                Показан предыдущий расчёт. Настройки изменились.
              </p>
            )}
            {result.formula ? (
              <p>
                L = round(clip({result.formula[0]} / (VR^{result.formula[1]} ×
                (1 + {result.formula[2]} × S)), 1, 36)).
              </p>
            ) : (
              <p className="warning">
                В сетке нет формулы, удовлетворяющей ограничению CAGR на Train и
                Validation.
              </p>
            )}
            <p>
              Лучший фиксированный MOM {result.best_fixed} мес.
              {!result.best_fixed_feasible && " · вне ограничения CAGR"}
              {result.static_exposure != null &&
                ` · статическая экспозиция из Train ${percent(result.static_exposure)}`}
              .
            </p>
            {result.optimized_static === null && (
              <p className="warning">
                Для Optimized Static нет аллокации, удовлетворяющей порогу CAGR
                на Train и Validation.
              </p>
            )}
            {result.optimized_static && (
              <>
                <p>
                  <strong>Optimized Static</strong> ·{" "}
                  {percent(result.optimized_static.risk_exposure, 0)} в рисковом
                  активе ·{" "}
                  {percent(1 - result.optimized_static.risk_exposure, 0)} в
                  защитном активе.
                </p>
                <div className="table-scroll">
                  <table aria-label="Optimized Static на Train и Validation">
                    <thead>
                      <tr>
                        <th scope="col">Выборка</th>
                        <th scope="col">Средняя CAGR Net</th>
                        <th scope="col">Средняя максимальная просадка Net</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(
                        [
                          ["Train", result.optimized_static.train],
                          ["Validation", result.optimized_static.validation],
                        ] as const
                      ).map(([label, summary]) => (
                        <tr key={label}>
                          <th scope="row">{label}</th>
                          <td>{percent(summary.cagr, 2)}</td>
                          <td>{percent(summary.drawdown, 2)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
            <p className="hint">
              {result.train_best_formula &&
                `Коэффициенты минимума просадки на Train (${result.train_best_formula.join(", ")}). `}
              Порог средней CAGR {percent(result.train_floor)} на Train и{" "}
              {percent(result.validation_floor)} на Validation. Безрисковая
              ставка равна доходности защиты.
            </p>
          </section>
          <TestDistributions result={result} />
          <AdaptiveFigures result={result} />
          <form
            className="subsection"
            onSubmit={(e) => {
              e.preventDefault();
              void go<ExampleResult>(
                "adaptive-momentum-path",
                { analysis_job_id: analysis.id, index: index - 1 },
                setPath,
              );
            }}
          >
            <h3 className="settings-subheading">Синтетическая траектория</h3>
            <fieldset disabled={locked}>
              <div className="rolling-controls">
                <label>
                  Номер траектории Test
                  <input
                    type="number"
                    required
                    min={1}
                    max={result.test_paths}
                    step={1}
                    value={index}
                    onChange={(e) => setIndex(+e.target.value)}
                  />
                </label>
                <button>Показать траекторию</button>
              </div>
            </fieldset>
          </form>
          {path && (
            <>
              {path.held_out && (
                <p className="hint">
                  Траектория из отложенной области генератора.
                </p>
              )}
              <ExampleCharts result={path} />
            </>
          )}
          {result.formula && (
            <form
              className="subsection"
              onSubmit={(e) => {
                e.preventDefault();
                if (locked || stale || !instrument) return;
                const analysisId = analysis.id;
                void go<RealResult>(
                  "adaptive-momentum-real",
                  {
                    analysis_job_id: analysisId,
                    instrument_id: Number(instrument),
                  },
                  (data, _id, versions) => {
                    if (data.analysis_job_id !== analysisId)
                      throw new Error(
                        "Историческая проверка вернула данные другой оптимизации. Запустите проверку снова.",
                      );
                    setReal(data);
                    setRealVersions(versions);
                  },
                );
              }}
            >
              <h3 className="settings-subheading">
                Проверка на реальных данных
              </h3>
              <fieldset disabled={locked}>
                <div className="rolling-controls">
                  <label>
                    Инструмент исторической проверки
                    <select
                      value={instrument}
                      onChange={(e) => setInstrument(e.target.value)}
                    >
                      <option value="">Выберите актив</option>
                      {instruments.map((asset) => (
                        <option key={asset.id} value={asset.id}>
                          {asset.ticker}
                          {asset.name && ` · ${asset.name}`}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button disabled={!instrument || stale}>
                    Проверить формулу
                  </button>
                </div>
              </fieldset>
              {stale && (
                <p className="hint">
                  Подберите формулу с текущими настройками, чтобы проверить её
                  на реальных данных.
                </p>
              )}
            </form>
          )}
          {currentReal && (
            <>
              <p className="hint">
                {currentReal.ticker} · {currentReal.months[0]} —{" "}
                {currentReal.months.at(-1)}.
              </p>
              <RealCheckParameters result={currentReal} />
              {historyChanged(realVersions, historyVersions) && (
                <StaleHistoryNotice />
              )}
              <ExampleCharts result={currentReal} />
              {currentReal.temporal && (
                <AdaptiveTemporalStability results={currentReal.temporal} />
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}

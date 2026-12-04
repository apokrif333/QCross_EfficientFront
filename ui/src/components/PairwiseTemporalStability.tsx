import { useEffect, useRef, useState } from "react";
import type { Data, Layout } from "plotly.js";
import type { Job } from "../types";
import { runRandomMarket, runTemporalMomentum } from "../lib/api";
import { percent } from "../lib/display";
import {
  fmtPoints,
  lookbacks,
  range,
  type MomentumResult,
  type RandomMarketResult,
  type TemporalMomentumResult,
  type TemporalSettings,
} from "../lib/pairwiseMomentum";
import Plot from "./Plot";
import RandomMarketResults from "./PairwiseRandomMarketResults";
import { useTableSort } from "./useTableSort";

const DEFAULT: TemporalSettings = {
  horizon_years: 10,
  window_mode: "disjoint",
  lookback: 10,
};

function TemporalFigures({ result }: { result: TemporalMomentumResult }) {
  const { intervals, lookback } = result;
  const labels = intervals.map(range);
  const selected = lookback - 1;
  const table = useTableSort(
    intervals,
    (
      row,
      key:
        | "start"
        | "lookback"
        | "max"
        | "coverage"
        | "positive"
        | "median"
        | "delta",
    ) =>
      ({
        start: row.start,
        lookback: row.best.lookback,
        max: row.best.plateau_share,
        coverage: row.plateau_share[selected],
        positive: row.selected_positive_share,
        median: row.median_timing_premium[selected],
        delta: row.selected_median_net_cagr_delta,
      })[key],
    { column: "start", direction: "ascending" },
  );
  const coverage = intervals.map((row) => row.plateau_share);
  const medians = intervals.map((row) =>
    row.median_timing_premium.map((value) => value * 100),
  );
  const max = Math.max(1e-9, ...medians.flat().map(Math.abs));
  const heatLayout: Partial<Layout> = {
    margin: { l: 58, r: 24, t: 30, b: 94 },
    yaxis: {
      type: "category",
      categoryorder: "array",
      categoryarray: labels,
      autorange: "reversed",
      automargin: true,
    },
    shapes: [
      {
        type: "rect",
        x0: lookback - 0.5,
        x1: lookback + 0.5,
        yref: "paper",
        y0: 0,
        y1: 1,
        line: { color: "#183c50", width: 1.5 },
      },
    ],
  };
  const heatmapLayout = (
    values: number[][],
    scale: number,
    digits: number,
    summary: string,
  ): Partial<Layout> => ({
    ...heatLayout,
    xaxis: {
      title: { text: `MOM, месяцев<br>${summary}` },
      tickmode: "array",
      tickvals: lookbacks,
      tickfont: { size: 10 },
      ticktext: lookbacks.map((period, i) => {
        const mean =
          values.reduce((sum, row) => sum + row[i], 0) / values.length;
        return `${period}<br>${(mean * scale).toFixed(digits)}`;
      }),
    },
  });
  const height = Math.max(280, Math.min(1000, 110 + intervals.length * 24));
  const trend = (
    name: string,
    y: number[],
    color: string,
    axis: "y" | "y2",
    dash: "solid" | "dot" = "solid",
  ): Data => ({
    type: "scatter",
    mode: "lines+markers",
    x: labels,
    y,
    name,
    yaxis: axis,
    line: { color, dash },
    hovertemplate: axis === "y" ? "%{x}<br>%{y:.1%}" : "%{x}<br>%{y:.2f} п. п.",
  });
  return (
    <>
      <div
        className="temporal-heatmap-scroll"
        tabIndex={0}
        role="region"
        aria-label="Покрытие плато и средние по интервалам"
      >
        <Plot
          title="Покрытие плато во времени"
          height={height}
          layout={heatmapLayout(
            coverage,
            100,
            1,
            "Среднее покрытие плато по интервалам, %",
          )}
          data={[
            {
              type: "heatmap",
              x: lookbacks,
              y: labels,
              z: coverage,
              zmin: 0,
              zmax: 1,
              colorscale: [
                [0, "#f5f9fa"],
                [1, "#21576e"],
              ],
              colorbar: { tickformat: ".0%" },
              hovertemplate:
                "%{y}<br>MOM %{x} мес.<br>Пары в плато %{z:.1%}<extra></extra>",
            },
          ]}
        />
      </div>
      <div
        className="temporal-heatmap-scroll"
        tabIndex={0}
        role="region"
        aria-label="Медианная Timing Premium и средние по интервалам"
      >
        <Plot
          title="Медианная Timing Premium во времени"
          height={height}
          layout={heatmapLayout(
            medians,
            1,
            2,
            "Среднее медиан Timing Premium по интервалам, п. п.",
          )}
          data={[
            {
              type: "heatmap",
              x: lookbacks,
              y: labels,
              z: medians,
              zmin: -max,
              zmax: max,
              colorscale: [
                [0, "#a5454b"],
                [0.5, "#f4f8f8"],
                [1, "#23656b"],
              ],
              colorbar: { title: { text: "п. п." } },
              hovertemplate:
                "%{y}<br>MOM %{x} мес.<br>Медиана %{z:.2f} п. п.<extra></extra>",
            },
          ]}
        />
      </div>
      <Plot
        title={`Устойчивость MOM ${lookback}`}
        data={[
          trend(
            "Пары в плато",
            intervals.map((r) => r.plateau_share[selected]),
            "#21576e",
            "y",
          ),
          trend(
            "Положительная Timing Premium",
            intervals.map((r) => r.selected_positive_share),
            "#599391",
            "y",
          ),
          trend(
            "Медианная Timing Premium",
            medians.map((row) => row[selected]),
            "#602c47",
            "y2",
          ),
          trend(
            "P5 Timing Premium",
            intervals.map((r) => r.selected_p5 * 100),
            "#a5454b",
            "y2",
            "dot",
          ),
          trend(
            "P95 Timing Premium",
            intervals.map((r) => r.selected_p95 * 100),
            "#845977",
            "y2",
            "dot",
          ),
        ]}
        layout={{
          xaxis: { type: "category", tickangle: -30, automargin: true },
          yaxis: {
            title: { text: "Доля пар" },
            tickformat: ".0%",
            range: [0, 1.02],
          },
          yaxis2: {
            title: { text: "Timing Premium, п. п." },
            overlaying: "y",
            side: "right",
            automargin: true,
          },
          margin: { l: 70, r: 86, t: 30, b: 120 },
        }}
      />
      <div className="table-scroll">
        <table aria-label="Устойчивость по историческим интервалам">
          <thead>
            <tr>
              {table.header("start", "Исторический интервал", {
                firstDirection: "ascending",
              })}
              {table.header("lookback", "Лучший MOM, мес.", {
                firstDirection: "ascending",
              })}
              {table.header("max", "Макс. покрытие плато")}
              {table.header("coverage", `Покрытие MOM ${lookback}`)}
              {table.header("positive", "Положительная Timing Premium")}
              {table.header("median", "Медианная Timing Premium")}
              {table.header(
                "delta",
                "Медианная Δ CAGR Net к статическому эталону",
              )}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row) => (
              <tr key={row.start}>
                <th scope="row">{range(row)}</th>
                <td>{row.best.lookback}</td>
                <td>{percent(row.best.plateau_share)}</td>
                <td>{percent(row.plateau_share[selected])}</td>
                <td>{percent(row.selected_positive_share)}</td>
                <td>{fmtPoints(row.median_timing_premium[selected])}</td>
                <td>{fmtPoints(row.selected_median_net_cagr_delta)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="hint">
        Δ CAGR Net считается по каждой паре как CAGR Momentum минус CAGR
        статического эталона. Эталон ежемесячно восстанавливает веса по долям
        времени Momentum в активах. Обе стратегии учитывают комиссию и налог.
      </p>
    </>
  );
}

export default function PairwiseTemporalStability({
  historical,
  disabled,
}: {
  historical?: { jobId: string; result: MomentumResult };
  disabled: boolean;
}) {
  const [settings, setSettings] = useState(DEFAULT);
  const [analysis, setAnalysis] = useState<{
    id: string;
    result: TemporalMomentumResult;
  }>();
  const [interval, setInterval] = useState(0);
  const [random, setRandom] = useState<Record<number, RandomMarketResult>>({});
  const [work, setWork] = useState<"temporal" | "random">();
  const [job, setJob] = useState<Job<unknown>>();
  const [error, setError] = useState("");
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const locked = disabled || !!work || !historical;
  const result = analysis?.result;
  const stale =
    result &&
    (result.horizon_years !== settings.horizon_years ||
      result.window_mode !== settings.window_mode ||
      result.lookback !== settings.lookback);
  const calculate = async (kind: "temporal" | "random") => {
    if (locked || !historical) return;
    const abort = new AbortController();
    controller.current = abort;
    setWork(kind);
    setJob(undefined);
    setError("");
    try {
      if (kind === "temporal") {
        let id = "";
        const calculated = await runTemporalMomentum(
          historical.jobId,
          settings,
          (status) => {
            id = status.job_id;
            setJob(status);
          },
          abort.signal,
        );
        if (calculated.sample_sha256 !== historical.result.sample_sha256)
          throw new Error(
            "Анализ по интервалам использует другую историческую панель.",
          );
        setAnalysis({ id, result: calculated });
        setInterval(0);
        setRandom({});
      } else if (analysis && !stale) {
        const expected = analysis.result.intervals[interval];
        const calculated = await runRandomMarket(
          historical.jobId,
          setJob,
          abort.signal,
          { temporal_job_id: analysis.id, interval_index: interval },
        );
        if (
          calculated.sample_sha256 !== historical.result.sample_sha256 ||
          calculated.temporal?.start !== expected.start ||
          calculated.temporal?.end !== expected.end ||
          calculated.temporal?.lookback !== analysis.result.lookback
        )
          throw new Error(
            "Random Market использует другой интервал или период MOM.",
          );
        setRandom((old) => ({ ...old, [interval]: calculated }));
      }
    } catch (reason) {
      if (!abort.signal.aborted) setError((reason as Error).message);
    } finally {
      setWork(undefined);
      controller.current = null;
    }
  };
  return (
    <section className="subsection">
      <h3 className="settings-subheading">Устойчивость во времени</h3>
      {!historical && (
        <p className="hint">
          Сначала рассчитайте устойчивость парного Momentum.
        </p>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void calculate("temporal");
        }}
      >
        <fieldset disabled={locked} className="rolling-controls">
          <label>
            Горизонт оценки
            <select
              value={settings.horizon_years}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  horizon_years: Number(
                    e.target.value,
                  ) as TemporalSettings["horizon_years"],
                })
              }
            >
              <option value={5}>5 лет</option>
              <option value={10}>10 лет</option>
              <option value={20}>20 лет</option>
            </select>
          </label>
          <label>
            Режим интервалов
            <select
              value={settings.window_mode}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  window_mode: e.target
                    .value as TemporalSettings["window_mode"],
                })
              }
            >
              <option value="disjoint">Непересекающиеся</option>
              <option value="rolling">Скользящие, шаг 12 месяцев</option>
            </select>
          </label>
          <label>
            MOM для анализа во времени, месяцев
            <select
              value={settings.lookback}
              onChange={(e) =>
                setSettings({ ...settings, lookback: +e.target.value })
              }
            >
              {lookbacks.map((value) => (
                <option key={value}>{value}</option>
              ))}
            </select>
          </label>
          <button className="primary">
            Рассчитать устойчивость во времени
          </button>
        </fieldset>
      </form>
      {work && (
        <p role="status">
          {work === "random"
            ? "Выполняется Random Market"
            : "Рассчитываются интервалы"}
          {job?.progress?.total_steps
            ? ` · ${job.progress.completed_steps} / ${job.progress.total_steps}`
            : ""}
        </p>
      )}
      {error && (
        <p className="warning" role="alert">
          {error}
        </p>
      )}
      {stale && (
        <p className="hint">
          Настройки изменились. Запустите расчёт для новых настроек.
        </p>
      )}
      {result &&
        !stale &&
        (result.intervals.length === 0 ? (
          <p role="status">
            После 36 месяцев разминки истории недостаточно для полного
            интервала.
          </p>
        ) : (
          <>
            <p className="hint">
              {result.intervals.length} интервалов · {result.horizon_years} лет
              · {result.pair_count} пар. Разминка использует 36 месяцев перед
              каждым интервалом.
            </p>
            <TemporalFigures result={result} />
            <h4>Random Market Test по интервалу</h4>
            <fieldset className="rolling-controls" disabled={locked}>
              <label>
                Интервал для Random Market
                <select
                  value={interval}
                  onChange={(e) => setInterval(+e.target.value)}
                >
                  {result.intervals.map((row, i) => (
                    <option key={row.start} value={i}>
                      {range(row)}
                    </option>
                  ))}
                </select>
              </label>
              <button type="button" onClick={() => void calculate("random")}>
                Запустить Random Market для интервала
              </button>
            </fieldset>
            <p className="hint">
              Пересекающиеся интервалы и пары с общими активами зависимы.
            </p>
            {random[interval] && (
              <RandomMarketResults result={random[interval]} />
            )}
          </>
        ))}
    </section>
  );
}

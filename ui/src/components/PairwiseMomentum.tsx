import { useEffect, useRef, useState } from "react";
import type { Data } from "plotly.js";
import type { ApiRequest, Instrument, Job, Mode } from "../types";
import { runPairwiseMomentum, runRandomMarket } from "../lib/api";
import { commonHistory, number, percent } from "../lib/display";
import {
  fmtPoints,
  lookbacks,
  range,
  type MomentumRequest,
  type MomentumPoint,
  type MomentumResult,
  type MomentumScope,
  type RandomMarketResult,
} from "../lib/pairwiseMomentum";
import Plot from "./Plot";
import RandomMarketResults from "./PairwiseRandomMarketResults";
import PairwiseTemporalStability from "./PairwiseTemporalStability";
import { useTableSort } from "./useTableSort";
import TableGroups from "./TableGroups";
import { historyChanged, StaleHistoryNotice } from "./MonthlyHistoryStatus";

const PAIR_COLUMNS = [
  ["timing_premium", "Timing Premium"],
  ["plateau", "Плато"],
  ["net_cagr", "CAGR Net"],
  ["net_volatility", "Волатильность"],
  ["net_drawdown", "Просадка"],
  ["net_sharpe", "Sharpe"],
  ["net_sortino", "Sortino"],
  ["calmar", "Calmar"],
  ["turnover", "Оборот в год"],
  ["annualized_commissions", "Комиссии в год"],
  ["annualized_capital_gains_tax", "Налог в год"],
  ["time_left", "Время в первом"],
  ["time_right", "Время во втором"],
] as const;

function MomentumFigures({
  scope,
  pooled,
}: {
  scope: MomentumScope;
  pooled?: (number | null)[];
}) {
  const names = scope.rows.map(({ left, right }) => `${left} / ${right}`);
  const pairs = scope.rows.map(({ left_id, right_id }, i) =>
    names.indexOf(names[i]) === names.lastIndexOf(names[i])
      ? names[i]
      : `${names[i]} (${left_id}, ${right_id})`,
  );
  const values = scope.rows.map(({ points }) =>
    points.map((p) => p.timing_premium * 100),
  );
  const max = Math.max(1e-9, ...values.flat().map(Math.abs));
  const plateau = scope.rows.flatMap(({ points }, i) =>
    points
      .filter((p) => p.plateau)
      .map((p) => ({ x: p.lookback, y: pairs[i] })),
  );
  const positiveShares = lookbacks.map(
    (lookback) =>
      scope.rows.filter(
        ({ points }) => points[lookback - 1].timing_premium > 1e-12,
      ).length / scope.rows.length,
  );
  return (
    <>
      <Plot
        title="Timing Premium по парам и MOM"
        height={Math.min(1600, Math.max(350, 100 + scope.rows.length * 18))}
        data={[
          {
            type: "heatmap",
            x: lookbacks,
            y: pairs,
            z: values,
            zmin: -max,
            zmax: max,
            colorscale: [
              [0, "#a5454b"],
              [0.5, "#f4f8f8"],
              [1, "#23656b"],
            ],
            colorbar: { title: { text: "п. п." } },
            hovertemplate:
              "%{y}<br>MOM %{x} мес.<br>Timing Premium %{z:.2f} п. п.<extra></extra>",
          },
          {
            type: "scatter",
            mode: "markers",
            name: "Плато",
            x: plateau.map((p) => p.x),
            y: plateau.map((p) => p.y),
            marker: {
              symbol: "circle-open",
              size: 9,
              color: "#15232e",
              line: { width: 1.4 },
            },
            hoverinfo: "skip",
          },
        ]}
        layout={{
          xaxis: { title: { text: "MOM, месяцев" }, dtick: 3 },
          yaxis: { autorange: "reversed", automargin: true },
        }}
      />
      <p className="hint">
        Цвет клетки показывает Timing Premium. Кольцо отмечает попадание в
        плато.
      </p>
      <Plot
        title="Доля попаданий в плато"
        data={[
          {
            type: "scatter",
            mode: "lines+markers",
            x: lookbacks,
            y: scope.plateau_share,
            name: "Пары в плато",
          },
          {
            type: "scatter",
            mode: "lines",
            x: lookbacks,
            y: positiveShares,
            name: "Пары с положительной Timing Premium",
            line: { dash: "dot" },
          },
          ...(pooled?.some((v) => v !== null)
            ? [
                {
                  type: "scatter",
                  mode: "lines",
                  x: lookbacks,
                  y: pooled,
                  name: "Пара × интервал",
                  line: { dash: "dash" },
                } as Data,
              ]
            : []),
        ]}
        layout={{
          xaxis: { title: { text: "MOM, месяцев" }, dtick: 3 },
          yaxis: { range: [0, 1.02], tickformat: ".0%" },
        }}
      />
    </>
  );
}

export default function PairwiseMomentum({
  request,
  instruments,
  mode,
  historyVersions,
}: {
  request: ApiRequest;
  instruments: Instrument[];
  mode: Mode;
  historyVersions?: Record<string, string>;
}) {
  const [settings, setSettings] = useState<MomentumRequest>(() => ({
    instrument_ids: request.instrument_ids,
    start_date: null,
    end_date: null,
    interval_years: 20,
    plateau_tolerance: 0.005,
    transaction_fee_rate: request.transaction_fee_rate ?? 0,
    capital_gains_tax_rate: request.capital_gains_tax_rate ?? 0,
    risk_free_rate: request.risk_free_rate,
  }));
  const [candidate, setCandidate] = useState("");
  const [historical, setHistorical] = useState<{
    result: MomentumResult;
    jobId: string;
    settingsKey: string;
  }>();
  const [random, setRandom] = useState<RandomMarketResult>();
  const [scopeIndex, setScopeIndex] = useState(0);
  const [lookback, setLookback] = useState(1);
  const [work, setWork] = useState<"history" | "random">();
  const [job, setJob] = useState<Job<unknown>>();
  const [error, setError] = useState("");
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const settingsKey = JSON.stringify(settings);
  const stale = historical && historical.settingsKey !== settingsKey;
  const byId = new Map(instruments.map((asset) => [asset.id, asset]));
  const selected = settings.instrument_ids.flatMap((id) => {
    const asset = byId.get(id);
    return asset ? [asset] : [];
  });
  const haveHistory =
    selected.length >= 2 && selected.length === settings.instrument_ids.length;
  const history = haveHistory ? commonHistory(selected) : null;
  const latest = selected.filter(
    (asset) => asset.start_date.slice(0, 7) === history?.start,
  );
  const earliestEnd = selected.filter(
    (asset) => asset.end_date.slice(0, 7) === history?.end,
  );
  const set = <K extends keyof MomentumRequest>(
    key: K,
    value: MomentumRequest[K],
  ) => setSettings((s) => ({ ...s, [key]: value }));
  const result = historical?.result;
  const scope = result?.scopes[scopeIndex];
  const pairTable = useTableSort(
    scope?.rows ?? [],
    ({ left, right, points }, key: "pair" | keyof MomentumPoint) => {
      if (key === "pair") return `${left} / ${right}`;
      const value = points[lookback - 1]?.[key];
      return typeof value === "boolean" ? Number(value) : value;
    },
  );
  const summaryTable = useTableSort(
    result?.summary ?? [],
    (row, key: keyof MomentumResult["summary"][number]) => row[key],
    { column: "lookback", direction: "ascending" },
  );
  const submit = async (kind: "history" | "random") => {
    if (kind === "random" && (!historical || stale)) return;
    const abort = new AbortController();
    controller.current = abort;
    setWork(kind);
    setJob(undefined);
    setError("");
    try {
      if (kind === "history") {
        let jobId = "";
        const calculated = await runPairwiseMomentum(
          settings,
          (status) => {
            jobId = status.job_id;
            setJob(status);
          },
          abort.signal,
        );
        setHistorical({ result: calculated, jobId, settingsKey });
        setScopeIndex(0);
        setLookback(calculated.best.full.lookback);
        setRandom(undefined);
      } else if (historical) {
        const comparison = await runRandomMarket(
          historical.jobId,
          setJob,
          abort.signal,
        );
        if (comparison.sample_sha256 !== historical.result.sample_sha256)
          throw new Error(
            "Исторический анализ и Random Market используют разные панели.",
          );
        setRandom(comparison);
      }
    } catch (reason) {
      if (!abort.signal.aborted) setError((reason as Error).message);
    } finally {
      setWork(undefined);
      controller.current = null;
    }
  };

  return (
    <section className="card settings-panel">
      <h2 className="settings-panel-title">Устойчивость парного Momentum</h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit("history");
        }}
      >
        <fieldset disabled={!!work || mode !== "live"}>
          <div className="rolling-controls">
            <label>
              Инструмент
              <select
                value={candidate}
                onChange={(e) => setCandidate(e.target.value)}
              >
                <option value="">Выберите инструмент</option>
                {instruments
                  .filter(
                    (asset) => !settings.instrument_ids.includes(asset.id),
                  )
                  .map((asset) => (
                    <option key={asset.id} value={asset.id}>
                      {asset.ticker}
                      {` · с ${asset.start_date.slice(0, 7)}`}
                      {asset.name && ` · ${asset.name}`}
                    </option>
                  ))}
              </select>
            </label>
            <button
              type="button"
              className="secondary"
              disabled={!candidate || settings.instrument_ids.length >= 15}
              onClick={() => {
                set("instrument_ids", [
                  ...settings.instrument_ids,
                  Number(candidate),
                ]);
                setCandidate("");
              }}
            >
              Добавить
            </button>
          </div>
          <div className="settings-chips" aria-label="Выбранные инструменты">
            {settings.instrument_ids.map((id) => {
              const asset = byId.get(id);
              const ticker = asset?.ticker ?? String(id);
              const start = asset?.start_date.slice(0, 7);
              return (
                <button
                  key={id}
                  type="button"
                  aria-label={`Удалить ${ticker}${start ? `, история с ${start}` : ""}`}
                  title={
                    asset &&
                    `${asset.start_date.slice(0, 7)} — ${asset.end_date.slice(0, 7)}`
                  }
                  onClick={() =>
                    set(
                      "instrument_ids",
                      settings.instrument_ids.filter((asset) => asset !== id),
                    )
                  }
                >
                  {ticker}
                  {start && ` · с ${start}`} ×
                </button>
              );
            })}
          </div>
          {haveHistory && (
            <p className="hint" aria-live="polite">
              {history ? (
                <>
                  Общая история по базе{" "}
                  <strong>
                    {history.start} — {history.end}
                  </strong>
                  .{" "}
                  {latest.length === selected.length ? (
                    "Начало истории одинаковое у всех выбранных инструментов."
                  ) : (
                    <>
                      Начало {latest.length === 1 ? "задаёт" : "задают"}{" "}
                      <strong>
                        {latest.map((asset) => asset.ticker).join(", ")}
                      </strong>
                      .
                    </>
                  )}
                  {earliestEnd.length < selected.length && (
                    <>
                      {" "}
                      Конец {earliestEnd.length === 1
                        ? "задаёт"
                        : "задают"}{" "}
                      <strong>
                        {earliestEnd.map((asset) => asset.ticker).join(", ")}
                      </strong>
                      .
                    </>
                  )}
                </>
              ) : (
                "Истории выбранных инструментов не пересекаются."
              )}
            </p>
          )}
          <div className="rolling-controls">
            <label>
              Начало истории
              <input
                type="date"
                value={settings.start_date ?? ""}
                onChange={(e) => set("start_date", e.target.value || null)}
              />
            </label>
            <label>
              Конец истории
              <input
                type="date"
                value={settings.end_date ?? ""}
                onChange={(e) => set("end_date", e.target.value || null)}
              />
            </label>
            <label>
              Длина интервала, лет
              <input
                required
                type="number"
                min={1}
                step={1}
                value={settings.interval_years}
                onChange={(e) => set("interval_years", +e.target.value)}
              />
            </label>
            <label>
              Допуск плато к максимуму, п. п.
              <input
                required
                type="number"
                min={0}
                step="any"
                aria-describedby="momentum-plateau-tolerance"
                value={settings.plateau_tolerance * 100}
                onChange={(e) =>
                  set("plateau_tolerance", +e.target.value / 100)
                }
              />
            </label>
            <label>
              Комиссия за сделку, %
              <input
                required
                type="number"
                min={0}
                max={99.99}
                step="any"
                value={settings.transaction_fee_rate * 100}
                onChange={(e) =>
                  set("transaction_fee_rate", +e.target.value / 100)
                }
              />
            </label>
            <label>
              Налог на прирост капитала, %
              <input
                required
                type="number"
                min={0}
                max={100}
                step="any"
                value={settings.capital_gains_tax_rate * 100}
                onChange={(e) =>
                  set("capital_gains_tax_rate", +e.target.value / 100)
                }
              />
            </label>
          </div>
          <p className="hint" id="momentum-plateau-tolerance">
            Допуск измеряет отставание от лучшего MOM для каждой пары за
            выбранный период. При 0 п. п. в плато входят только положительные
            максимумы.
          </p>
          <p className="hint">
            Пустые даты используют общую историю из базы. При указанном начале
            модуль по возможности берёт 36 месяцев разминки из предшествующей
            истории.
          </p>
          <p className="hint">
            MOM 1–36 мес. · общая разминка 36 мес. · Nominal USD · фиксированная
            безрисковая ставка {percent(settings.risk_free_rate)} в год.
          </p>
          <button
            className="primary"
            disabled={settings.instrument_ids.length < 2}
          >
            Рассчитать устойчивость
          </button>
        </fieldset>
      </form>
      {mode !== "live" && (
        <p className="hint">
          Переключитесь в Live для выбора инструментов базы и запуска расчёта.
        </p>
      )}
      {work && (
        <p role="status">
          {work === "random" ? "Random Market Test" : "Расчёт истории"}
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
      {stale && (
        <p className="warning">
          Показан предыдущий расчёт. Запустите анализ с текущими настройками.
        </p>
      )}
      {result && scope && (
        <>
          {historyChanged(
            result.reproducibility?.data_versions,
            historyVersions,
          ) && <StaleHistoryNotice />}
          <div className="subsection">
            <div className="rolling-controls">
              <label>
                Исторический интервал
                <select
                  value={scopeIndex}
                  onChange={(e) => setScopeIndex(+e.target.value)}
                >
                  {result.scopes.map((period, i) => (
                    <option key={i} value={i}>
                      {i === 0 ? "Весь период оценки · " : ""}
                      {range(period)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <MomentumFigures
              scope={scope}
              pooled={
                scopeIndex === 0
                  ? result.summary.map((row) => row.interval_plateau_share)
                  : undefined
              }
            />
            <label>
              MOM для просмотра метрик, месяцев
              <select
                value={lookback}
                onChange={(e) => setLookback(+e.target.value)}
              >
                {lookbacks.map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
            </label>
            <div className="table-scroll">
              <table aria-label="Метрики парного Momentum">
                <thead>
                  <tr>
                    {pairTable.header("pair", "Пара", {
                      firstDirection: "ascending",
                    })}
                    {PAIR_COLUMNS.map(([key, label]) =>
                      pairTable.header(key, label),
                    )}
                  </tr>
                </thead>
                <tbody>
                  {pairTable.rows.map(
                    ({ left, right, left_id, right_id, points }) => {
                      const item = points[lookback - 1];
                      return (
                        <tr key={`${left_id}-${right_id}`}>
                          <th scope="row">
                            {left} / {right}
                          </th>
                          <td>{fmtPoints(item.timing_premium)}</td>
                          <td>{item.plateau ? "Да" : "—"}</td>
                          <td>{percent(item.net_cagr)}</td>
                          <td>{percent(item.net_volatility)}</td>
                          <td>{percent(item.net_drawdown)}</td>
                          <td>{number(item.net_sharpe)}</td>
                          <td>{number(item.net_sortino)}</td>
                          <td>{number(item.calmar)}</td>
                          <td>{percent(item.turnover)}</td>
                          <td>{percent(item.annualized_commissions)}</td>
                          <td>{percent(item.annualized_capital_gains_tax)}</td>
                          <td>{percent(item.time_left)}</td>
                          <td>{percent(item.time_right)}</td>
                        </tr>
                      );
                    },
                  )}
                </tbody>
              </table>
            </div>
          </div>
          <section className="subsection" aria-label="Сводка по MOM">
            <h3>Сводка по MOM</h3>
            <TableGroups
              rows={summaryTable.rows}
              label="Сводка по MOM"
              minWidth={420}
            >
              {(rows, label) => (
                <table aria-label={label}>
                  <thead>
                    <tr>
                      {summaryTable.header("lookback", "MOM, мес.", {
                        firstDirection: "ascending",
                      })}
                      {summaryTable.header(
                        "full_plateau_share",
                        "Доля пар в плато",
                      )}
                      {summaryTable.header(
                        "interval_plateau_share",
                        "Доля пара × интервал",
                      )}
                      {summaryTable.header(
                        "median_timing_premium",
                        "Медианная Timing Premium",
                      )}
                      {summaryTable.header(
                        "median_net_cagr",
                        "Медианная CAGR Net",
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => (
                      <tr key={row.lookback}>
                        <th scope="row">{row.lookback}</th>
                        <td>{percent(row.full_plateau_share)}</td>
                        <td>{percent(row.interval_plateau_share)}</td>
                        <td>{fmtPoints(row.median_timing_premium)}</td>
                        <td>{percent(row.median_net_cagr)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </TableGroups>
            <p className="hint">
              Медианы рассчитаны по парам на полной истории. Пары без плато
              входят в знаменатель. Эталон Timing Premium использует
              ретроспективные доли времени в активах.
            </p>
            {result.scopes.length === 1 && (
              <p className="hint">
                Истории после разминки мало для одного полного интервала
                заданной длины.
              </p>
            )}
          </section>
          <div className="subsection">
            <h3>Random Market Test</h3>
            <button
              type="button"
              disabled={!!work || !!stale || mode !== "live"}
              onClick={() => void submit("random")}
            >
              Запустить Random Market Test
            </button>
            {random && <RandomMarketResults result={random} />}
          </div>
        </>
      )}
      <PairwiseTemporalStability
        key={historical?.jobId}
        historical={historical}
        disabled={!!work || !!stale || mode !== "live"}
      />
    </section>
  );
}

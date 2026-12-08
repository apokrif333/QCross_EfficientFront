import { useEffect, useRef, useState } from "react";
import { requestJson, runRebalancingStability } from "../lib/api";
import { percent } from "../lib/display";
import type {
  StabilityPreview,
  StabilityResult,
  StabilitySample,
} from "../lib/rebalancingStability";
import type { ApiRequest, Instrument, Job } from "../types";
import { historyChanged, StaleHistoryNotice } from "./MonthlyHistoryStatus";
import RebalancingStabilityResults, {
  StabilityDiagnostics,
} from "./RebalancingStabilityResults";

type Experiment = "historical" | "bootstrap";
const requiredRules = ["calendar_12", "calendar_None"];

function StabilityExperiment({
  kind,
  request,
  locked,
  historyMonths,
  historyRevision,
  historyVersions,
}: {
  kind: Experiment;
  request: ApiRequest;
  locked: boolean;
  historyMonths: number | null;
  historyRevision?: string | null;
  historyVersions?: Record<string, string>;
}) {
  const historical = kind === "historical";
  const [minimumYears, setMinimumYears] = useState(20);
  const [tolerance, setTolerance] = useState(20);
  const [selection, setSelection] = useState("sample");
  const [samples, setSamples] = useState(100);
  const [method, setMethod] = useState("matched");
  const [blockLength, setBlockLength] = useState(7);
  const [generations, setGenerations] = useState(1000);
  const [months, setMonths] = useState<number | null>(null);
  const [seed, setSeed] = useState(42);
  const [liquidate, setLiquidate] = useState(false);
  const [excluded, setExcluded] = useState<string[]>([]);
  const [work, setWork] = useState("");
  const [progress, setProgress] = useState<Job<unknown>["progress"]>();
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<{
    key: string;
    data: StabilityPreview;
  }>();
  const [pack, setPack] = useState<{ key: string; data: StabilitySample }>();
  const [analysis, setAnalysis] = useState<{
    key: string;
    data: StabilityResult;
  }>();
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  const weights = Object.fromEntries(
    request.instrument_ids.flatMap((id) => {
      const weight = request.user_weights?.[String(id)] ?? 0;
      return weight > 0 ? [[id, weight]] : [];
    }),
  );
  const valid =
    Object.keys(weights).length >= 2 &&
    Math.abs(Object.values(weights).reduce((sum, w) => sum + w, 0) - 1) <= 1e-8;
  const source = {
    weights,
    currency: request.currency,
    return_basis: request.return_basis ?? "nominal",
    risk_free_source: request.risk_free_source ?? "fixed_annual",
    risk_free_rate: request.risk_free_rate,
    ...(historical
      ? {}
      : { start_date: request.start_date, end_date: request.end_date }),
  };
  const previewSettings = {
    ...source,
    minimum_months: Math.round(minimumYears * 12),
    volatility_tolerance: tolerance / 100,
  };
  const previewKey = JSON.stringify([previewSettings, historyRevision]);
  const availability = preview?.key === previewKey ? preview.data : undefined;
  const generation = historical
    ? {
        ...previewSettings,
        experiment: kind,
        selection,
        samples,
        random_seed: seed,
      }
    : {
        ...source,
        experiment: kind,
        method,
        block_length: blockLength,
        generations,
        months,
        random_seed: seed,
      };
  const generationKey = JSON.stringify(generation);
  const matchingPack = pack?.key === generationKey ? pack.data : undefined;
  const sample = matchingPack;
  const stalePack =
    !!sample &&
    (sample.data_versions
      ? historyChanged(sample.data_versions, historyVersions)
      : !!historyRevision &&
        !!sample.history_revision &&
        sample.history_revision !== historyRevision);
  const analysisSettings = {
    sample_id: sample?.sample_id,
    transaction_fee_rate: request.transaction_fee_rate ?? 0,
    capital_gains_tax_rate: request.capital_gains_tax_rate ?? 0,
    liquidate,
    rules: sample?.rules
      .filter(({ id }) => !excluded.includes(id))
      .map(({ id }) => id),
  };
  const analysisKey = JSON.stringify(analysisSettings);
  const result = analysis?.key === analysisKey ? analysis.data : undefined;
  const disabled = locked || !!work || !valid;

  async function run(
    task: string,
    action: (signal: AbortSignal) => Promise<void>,
  ) {
    if (locked || active.current || !valid) return;
    const controller = new AbortController();
    active.current = controller;
    setWork(task);
    setProgress(undefined);
    setError("");
    try {
      await action(controller.signal);
    } catch (err) {
      if (!controller.signal.aborted) setError((err as Error).message);
    } finally {
      active.current = null;
      setWork("");
    }
  }

  return (
    <>
      {!valid && (
        <p className="hint">
          Для запуска задайте веса минимум двух активов Core с суммой 100%.
        </p>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const intent = (
            event.nativeEvent as SubmitEvent
          ).submitter?.getAttribute("value");
          if (historical && (intent === "preview" || !availability)) {
            void run("Проверка замен", async (signal) => {
              const data = await requestJson<StabilityPreview>(
                "/api/v1/analytics/stability-preview",
                {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify(previewSettings),
                },
                signal,
              );
              setPreview({ key: previewKey, data });
            });
            return;
          }
          void run("Генерация выборки", async (signal) => {
            const { data } = await runRebalancingStability<StabilitySample>(
              "stability-samples",
              generation,
              (job) => setProgress(job.progress),
              signal,
            );
            setPack({ key: generationKey, data });
            setExcluded([]);
            setAnalysis(undefined);
          });
        }}
      >
        <fieldset disabled={disabled}>
          <div className="settings-grid">
            {historical ? (
              <>
                <label>
                  Допуск волатильности, ±%
                  <input
                    type="number"
                    min={0}
                    max={500}
                    step="any"
                    required
                    value={tolerance}
                    onChange={(e) => setTolerance(+e.target.value)}
                  />
                </label>
                <label>
                  Минимальная история, лет
                  <input
                    type="number"
                    min={1}
                    max={416}
                    step={1}
                    required
                    value={minimumYears}
                    onChange={(e) => setMinimumYears(+e.target.value)}
                  />
                </label>
                <label>
                  Отбор портфелей
                  <select
                    value={selection}
                    onChange={(e) => setSelection(e.target.value)}
                  >
                    <option value="sample">Случайная выборка</option>
                    <option value="full">Полный перебор</option>
                  </select>
                </label>
                {selection === "sample" && (
                  <label>
                    Количество портфелей
                    <input
                      type="number"
                      min={1}
                      max={5000}
                      required
                      value={samples}
                      onChange={(e) => setSamples(+e.target.value)}
                    />
                  </label>
                )}
              </>
            ) : (
              <>
                <label>
                  Режим Bootstrap
                  <select
                    value={method}
                    onChange={(e) => setMethod(e.target.value)}
                  >
                    <option value="matched">Matched Bootstrap</option>
                    <option value="standard">Standard Bootstrap</option>
                  </select>
                </label>
                <label>
                  Средняя длина блока, мес.
                  <input
                    type="number"
                    min={1}
                    max={24}
                    step="any"
                    required
                    value={blockLength}
                    onChange={(e) => setBlockLength(+e.target.value)}
                  />
                </label>
                <label>
                  Количество генераций
                  <input
                    type="number"
                    min={1}
                    max={5000}
                    required
                    value={generations}
                    onChange={(e) => setGenerations(+e.target.value)}
                  />
                </label>
                <label>
                  Длина траектории, мес.
                  <input
                    type="number"
                    min={2}
                    max={5000}
                    placeholder={
                      historyMonths ? String(historyMonths) : "Общая история"
                    }
                    value={months ?? ""}
                    onChange={(e) =>
                      setMonths(e.target.value ? +e.target.value : null)
                    }
                  />
                </label>
              </>
            )}
            <label>
              Random Seed
              <input
                type="number"
                min={0}
                max={4294967295}
                required
                value={seed}
                onChange={(e) => setSeed(+e.target.value)}
              />
            </label>
          </div>
          <div className="calibration-actions">
            {historical && (
              <button type="submit" value="preview" className="secondary">
                Проверить доступные замены
              </button>
            )}
            <button
              type="submit"
              value="generate"
              className="primary"
              disabled={
                historical && (!availability || availability.potential === "0")
              }
            >
              {historical
                ? "Сформировать портфели"
                : "Сгенерировать траектории"}
            </button>
          </div>
        </fieldset>
      </form>
      {availability && (
        <>
          <p className="hint">
            Потенциальных назначений: {availability.potential}. В оценку входят
            исходные активы. Повторы, эквивалентные назначения и портфели с
            короткой общей историей исключаются при генерации.
          </p>
          <div className="table-scroll">
            <table aria-label="Доступные замены">
              <thead>
                <tr>
                  <th>Исходный актив</th>
                  <th>Класс</th>
                  <th>Вес</th>
                  <th>Замен</th>
                  <th>Кандидаты</th>
                </tr>
              </thead>
              <tbody>
                {availability.slots.map((row) => (
                  <tr key={row.id}>
                    <th scope="row">{row.ticker}</th>
                    <td>{row.class ?? "—"}</td>
                    <td>{percent(row.weight)}</td>
                    <td>{row.replacements}</td>
                    <td>{row.candidates.join(", ") || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {stalePack && (
        <p className="hint">
          История доходностей обновилась. Сформируйте выборку заново.
        </p>
      )}
      {sample && (
        <>
          <p className="hint">
            Готово · {sample.count} {historical ? "портфелей" : "траекторий"} ·
            Источник {sample.period.join(" — ")} · Выборка{" "}
            <code title={sample.fingerprint}>
              {sample.sample_id.slice(0, 8)}
            </code>
          </p>
          {sample.notes.map((note) => (
            <p className="hint" key={note}>
              {note}
            </p>
          ))}
          <StabilityDiagnostics sample={sample} />
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (stalePack) return;
              void run("Анализ правил", async (signal) => {
                const { data } = await runRebalancingStability<StabilityResult>(
                  "stability-analysis",
                  analysisSettings,
                  (job) => setProgress(job.progress),
                  signal,
                );
                setAnalysis({ key: analysisKey, data });
              });
            }}
          >
            <fieldset disabled={disabled || stalePack}>
              <details className="settings-disclosure">
                <summary>Сравниваемые правила</summary>
                <div className="calibration-checks">
                  {sample.rules.map(({ label, id }) => (
                    <label key={id}>
                      <input
                        type="checkbox"
                        checked={!excluded.includes(id)}
                        disabled={requiredRules.includes(id)}
                        onChange={(e) =>
                          setExcluded((previous) =>
                            e.target.checked
                              ? previous.filter((key) => key !== id)
                              : [...previous, id],
                          )
                        }
                      />{" "}
                      {label}
                    </label>
                  ))}
                </div>
              </details>
              <div className="calibration-actions">
                <label className="calibration-inline">
                  <input
                    type="checkbox"
                    checked={liquidate}
                    onChange={(e) => setLiquidate(e.target.checked)}
                  />{" "}
                  Ликвидировать портфель в финале
                </label>
                <button type="submit" className="primary">
                  Проанализировать выборку
                </button>
              </div>
            </fieldset>
          </form>
          <p className="hint">
            Комиссия {percent(analysisSettings.transaction_fee_rate)} · налог{" "}
            {percent(analysisSettings.capital_gains_tax_rate)}. Изменение
            комиссии, налога, правила или ликвидации требует повторного анализа
            той же выборки.
          </p>
        </>
      )}
      {work && (
        <p role="status">
          {work}
          {progress?.total_steps != null &&
            ` · ${progress.completed_steps} / ${progress.total_steps}`}
        </p>
      )}
      {error && (
        <p className="warning" role="alert">
          {error}
        </p>
      )}
      {result && (
        <>
          {stalePack && <StaleHistoryNotice />}
          <RebalancingStabilityResults
            result={result}
            historical={historical}
          />
        </>
      )}
    </>
  );
}

export default function RebalancingStabilityLab({
  request,
  instruments,
  locked,
  historyRevision,
  historyVersions,
}: {
  request: ApiRequest;
  instruments: Instrument[];
  locked: boolean;
  historyRevision?: string | null;
  historyVersions?: Record<string, string>;
}) {
  const [experiment, setExperiment] = useState<Experiment>("historical");
  const selected = instruments.filter(
    (asset) =>
      request.instrument_ids.includes(asset.id) &&
      (request.user_weights?.[String(asset.id)] ?? 0) > 0,
  );
  const starts = selected.map((asset) => asset.start_date.slice(0, 7));
  const ends = selected.map((asset) => asset.end_date.slice(0, 7));
  if (request.start_date) starts.push(request.start_date.slice(0, 7));
  if (request.end_date) ends.push(request.end_date.slice(0, 7));
  const start = starts.sort().at(-1);
  const end = ends.sort()[0];
  const ordinal = (month: string) =>
    +month.slice(0, 4) * 12 + +month.slice(5, 7);
  const historyMonths =
    start && end && end >= start ? ordinal(end) - ordinal(start) + 1 : null;
  return (
    <section className="card settings-panel" aria-labelledby="stability-lab">
      <h2 className="settings-panel-title" id="stability-lab">
        Rebalancing Stability Lab
      </h2>
      <p className="hint">
        Исходные веса Core задают портфель для сравнения правил. Сигналы
        Satellite в этих тестах не применяются.
      </p>
      <div
        className="segmented"
        role="group"
        aria-label="Тест устойчивости ребалансировки"
      >
        {(["historical", "bootstrap"] as const).map((kind) => (
          <button
            type="button"
            key={kind}
            className={experiment === kind ? "active" : undefined}
            aria-pressed={kind === experiment}
            onClick={() => setExperiment(kind)}
          >
            {kind === "historical"
              ? "Historical Portfolio Substitution"
              : "Matched Stationary Bootstrap"}
          </button>
        ))}
      </div>
      {(["historical", "bootstrap"] as const).map((kind) => (
        <div key={kind} className="subsection" hidden={experiment !== kind}>
          <StabilityExperiment
            kind={kind}
            request={request}
            locked={locked}
            historyMonths={historyMonths}
            historyRevision={historyRevision}
            historyVersions={historyVersions}
          />
        </div>
      ))}
    </section>
  );
}

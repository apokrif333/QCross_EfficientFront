import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import type {
  ApiRequest,
  BenchmarkHistory,
  BootstrapResult,
  BootstrapSamplesResult,
  Calculation,
  Catalog,
  CVResult,
  DemoBundle,
  FrontierResult,
  Job,
  Kind,
  Mode,
  ResampledResult,
  RebalancingResult,
} from "./types";
import { DEFAULT_REQUEST, METHODS } from "./types";
import {
  ApiError,
  bootstrapSampleSettings,
  fetchBenchmark,
  fetchCatalog,
  generateBootstrapSamples,
  requestJson,
  runAssetTrendSensitivity,
  runBootstrapCombinedSensitivity,
  runBootstrapDownsideSensitivity,
  runBootstrapTrendSensitivity,
  runJob,
} from "./lib/api";
import { reusableControlCache } from "./lib/controlCache";
import { benchmarkKey, benchmarkRequest } from "./lib/benchmark";
import {
  ANNUAL_TAX_METHODOLOGY,
  compareCalculations,
  compatible,
  effectiveRequest,
  createSnapshot,
  downloadJson,
  needsRiskRecalculation,
  parseSnapshot,
  stable,
  type Comparison,
} from "./lib/snapshot";
import RebalancingView from "./components/RebalancingView";
import RebalancingStabilityLab from "./components/RebalancingStabilityLab";
import Settings from "./components/Settings";
import MonthlyHistoryStatus, {
  historyChanged,
  StaleHistoryNotice,
  useMonthlyHistory,
} from "./components/MonthlyHistoryStatus";
import AssetBuilder from "./components/AssetBuilder";
import PortfolioControls from "./components/PortfolioControls";
import ControlResults from "./components/ControlResults";
import FrontierRollingReturns from "./components/FrontierRollingReturns";
import {
  allocationError,
  requestFromRows,
  rowsFromRequest,
  type AssetRow,
} from "./lib/allocations";
import {
  BootstrapView,
  CVView,
  FrontierView,
  ResampledView,
} from "./components/Results";
import { number } from "./lib/display";
import { cvHistoryError } from "./lib/cv";

const BootstrapCalibration = lazy(
  () => import("./components/BootstrapCalibration"),
);
const PairwiseMomentum = lazy(() => import("./components/PairwiseMomentum"));
const AdaptiveMomentumLab = lazy(
  () => import("./components/AdaptiveMomentumLab"),
);
const MOMENTUM_TAB = "Устойчивость парного Momentum";
const ADAPTIVE_TAB = "Adaptive Momentum Lab";
const FACTOR_TAB = "Factor Portfolio Stability Lab";
const FactorPortfolioStabilityLab = lazy(() => import("./components/FactorPortfolioStabilityLab"));

const TABS = [
  "Frontier",
  "Cross-validation",
  "Bootstrap",
  "Bootstrap Calibration",
  MOMENTUM_TAB,
  ADAPTIVE_TAB,
  FACTOR_TAB,
  "Rebalancing Optimization",
  "Compare",
  "Snapshot",
] as const;
type Tab = (typeof TABS)[number];
async function loadDemo(): Promise<DemoBundle> {
  const manifest = await requestJson<{
    catalog: Catalog;
    records: (Omit<Calculation, "result" | "created_at"> & { file: string })[];
  }>("/demo/manifest.json");
  const calculations = await Promise.all(
    manifest.records.map(async (record) => ({
      ...record,
      result: await requestJson<Calculation["result"]>(`/demo/${record.file}`),
      created_at: "saved-demo",
    })),
  );
  return { catalog: manifest.catalog, calculations };
}
function defaultDemoRequest(bundle: DemoBundle): ApiRequest {
  return (
    bundle.calculations.find(
      (c) =>
        c.kind === "frontier" &&
        c.request.covariance_method === DEFAULT_REQUEST.covariance_method,
    ) ?? bundle.calculations[0]
  ).request;
}
function demoCalculations(bundle: DemoBundle, combined = false) {
  return bundle.calculations.filter(
    (c) => (c.request.portfolio_controls?.mode === "trend_tv") === combined,
  );
}
export default function App() {
  const [mode, setMode] = useState<Mode>("demo"),
    [tab, setTab] = useState<Tab>("Frontier");
  const [catalog, setCatalog] = useState<Catalog | null>(null),
    [demo, setDemo] = useState<DemoBundle | null>(null);
  const [request, setRequest] = useState<ApiRequest>(DEFAULT_REQUEST),
    [calculations, setCalculations] = useState<Calculation[]>([]);
  const [error, setError] = useState(""),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(""),
    [progress, setProgress] = useState<Job<unknown> | null>(null);
  const [baseline, setBaseline] = useState<Calculation[]>([]),
    [comparisons, setComparisons] = useState<
      { label: string; comparison: Comparison }[]
    >([]);
  const [absTol, setAbsTol] = useState(1e-7),
    [relTol, setRelTol] = useState(1e-6),
    [loaded, setLoaded] = useState(false);
  const [periodInfo, setPeriodInfo] = useState("");
  const [controlGross, setControlGross] = useState(false);
  const [benchmarkId, setBenchmarkId] = useState<number>();
  const [benchmarkCache, setBenchmarkCache] = useState<
    Record<string, BenchmarkHistory>
  >({});
  const [benchmarkNotice, setBenchmarkNotice] = useState("");
  const [visibleAssetIds, setVisibleAssetIds] = useState<number[]>([]);
  const portfolioIds = [
    ...new Set([
      ...request.instrument_ids,
      ...Object.keys(request.portfolio_controls?.hedge_weights ?? {})
        .map(Number)
        .filter(Boolean),
    ]),
  ];
  const monthlyHistory = useMonthlyHistory(
    tab,
    mode === "live"
      ? {
          portfolio_ids: portfolioIds,
          visible_ids: visibleAssetIds,
        }
      : undefined,
  );
  const historyRevision = monthlyHistory?.history_revision;
  const historyVersions = monthlyHistory?.data_versions;
  const currentHistoryRevision = useRef<string | null | undefined>(undefined);
  const previousHistoryVersions = useRef<Record<string, string> | undefined>(
    undefined,
  );
  useEffect(() => {
    if (
      mode !== "live" ||
      !historyRevision ||
      currentHistoryRevision.current === historyRevision
    )
      return;
    currentHistoryRevision.current = historyRevision;
    const previous = previousHistoryVersions.current;
    previousHistoryVersions.current = historyVersions;
    if (previous && historyVersions) {
      setBenchmarkCache((cached) =>
        Object.fromEntries(
          Object.entries(cached).filter(
            ([, item]) =>
              previous[item.series_id] === historyVersions[item.series_id] &&
              (item.request.return_basis !== "real" ||
                previous.inflation === historyVersions.inflation),
          ),
        ),
      );
    }
    const abort = new AbortController();
    void fetchCatalog(abort.signal)
      .then((latest) => {
        if (!abort.signal.aborted) setCatalog(latest);
      })
      .catch(() => {});
    return () => abort.abort();
  }, [mode, historyRevision]);
  const [commonObservations, setCommonObservations] = useState<
    number | undefined
  >();
  const [assetRows, setAssetRows] = useState<AssetRow[]>(() =>
    rowsFromRequest(DEFAULT_REQUEST),
  );
  const formError = allocationError(assetRows);
  const [bootstrapSamples, setBootstrapSamples] = useState<
    Record<string, BootstrapSamplesResult["sample"]>
  >({});
  const sampleKey = JSON.stringify(bootstrapSampleSettings(request));
  const bootstrapSample = bootstrapSamples[sampleKey];
  const adoptRequest = (next: ApiRequest) => {
    setRequest({
      ...next,
      return_basis: next.return_basis ?? "nominal",
      risk_free_source: next.risk_free_source ?? "fixed_annual",
    });
    setAssetRows(rowsFromRequest(next));
  };
  const updateRows = (rows: AssetRow[]) => {
    setAssetRows(rows);
    setRequest((previous) => requestFromRows(rows, previous));
  };
  const controller = useRef<AbortController | null>(null),
    file = useRef<HTMLInputElement>(null);
  const bootstrapSources = useRef<
    Partial<
      Record<
        ApiRequest["covariance_method"],
        { calculationId: string; jobId: string }
      >
    >
  >({});
  const instruments = catalog?.instruments ?? [];
  const [calibrationOpened, setCalibrationOpened] = useState(false);
  const [momentumOpened, setMomentumOpened] = useState(false);
  const [adaptiveOpened, setAdaptiveOpened] = useState(false);
  const [factorOpened, setFactorOpened] = useState(false);
  const demoCalibrationLength = useRef<number | null>(null);
  const periodKey = JSON.stringify({
    instrument_ids: request.instrument_ids,
    currency: "USD",
    start_date: request.start_date,
    end_date: request.end_date,
    return_basis: request.return_basis ?? "nominal",
    risk_free_source: request.risk_free_source ?? "fixed_annual",
    risk_free_rate: request.risk_free_rate,
    ...(tab === "Bootstrap" &&
    !formError &&
    request.user_weights &&
    request.portfolio_controls &&
    request.portfolio_controls.mode !== "none" &&
    request.portfolio_controls.satellite_share !== 0
      ? {
          user_weights: request.user_weights,
          portfolio_controls: request.portfolio_controls,
        }
      : {}),
  });
  const momentumTabOpen = tab === MOMENTUM_TAB || tab === ADAPTIVE_TAB || tab === FACTOR_TAB;
  useEffect(() => {
    setPeriodInfo("");
    setCommonObservations(undefined);
    if (mode !== "live" || momentumTabOpen || request.instrument_ids.length < 2)
      return;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      void requestJson<FrontierResult>(
        "/api/v1/analytics/data-preview",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: periodKey,
        },
        abort.signal,
      )
        .then((p) => {
          setCommonObservations(p.period.observations);
          setPeriodInfo(
            `Выборка: ${p.period.start} — ${p.period.end} · ${p.period.observations} месяцев`,
          );
        })
        .catch((e) => {
          if (!abort.signal.aborted)
            setPeriodInfo(`Выборка не подтверждена: ${e.message}`);
        });
    }, 600);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
    // Other estimation settings do not alter the aligned observations.
  }, [mode, periodKey, momentumTabOpen, historyRevision]);
  useEffect(() => {
    let active = true;
    loadDemo()
      .then((bundle) => {
        if (!active) return;
        setDemo(bundle);
        setCatalog(bundle.catalog);
        setCalculations(demoCalculations(bundle));
        adoptRequest(defaultDemoRequest(bundle));
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
      controller.current?.abort();
    };
  }, []);
  const records = calculations.filter(
    (c) => c.request.covariance_method === request.covariance_method,
  );
  const frontier = records.find((c) => c.kind === "frontier"),
    cv = records.find((c) => c.kind === "cross-validation"),
    bootstrap = records.find((c) => c.kind === "bootstrap"),
    rebalancing = records.find((c) => c.kind === "rebalancing-optimization"),
    resampled = records.find((c) => c.kind === "resampled-frontier");
  const frontierResult = frontier?.result as FrontierResult | undefined;
  const benchmarkOptions = useMemo(
    () =>
      frontierResult && benchmarkId
        ? benchmarkRequest(frontierResult, benchmarkId)
        : undefined,
    [frontierResult, benchmarkId],
  );
  const cachedBenchmark =
    benchmarkOptions && benchmarkCache[benchmarkKey(benchmarkOptions)];
  useEffect(() => {
    setBenchmarkNotice("");
    if (
      mode !== "live" ||
      tab !== "Frontier" ||
      !benchmarkOptions ||
      cachedBenchmark
    )
      return;
    const abort = new AbortController();
    setBenchmarkNotice("Загрузка истории Benchmark…");
    void fetchBenchmark(benchmarkOptions, abort.signal)
      .then((history) => {
        if (!abort.signal.aborted) {
          setBenchmarkCache((previous) => ({
            ...previous,
            [benchmarkKey(benchmarkOptions)]: history,
          }));
          setBenchmarkNotice("");
        }
      })
      .catch((reason: Error) => {
        if (!abort.signal.aborted)
          setBenchmarkNotice(`Benchmark: ${reason.message}`);
      });
    return () => abort.abort();
  }, [mode, tab, benchmarkOptions, cachedBenchmark, historyRevision]);
  const bootstrapSource = bootstrapSources.current[request.covariance_method];
  const bootstrapJobId =
    mode === "live" &&
    bootstrapSource &&
    bootstrapSource.calculationId === bootstrap?.id
      ? bootstrapSource.jobId
      : undefined;
  const rebalancingBlocked =
    tab === "Rebalancing Optimization" &&
    request.portfolio_controls?.mode === "trend" &&
    request.portfolio_controls.satellite_share !== 0;
  function selectDemoPreset(combined: boolean) {
    if (!demo) return;
    const selected = demoCalculations(demo, combined);
    if (!selected.length) return;
    setCalculations(selected);
    adoptRequest(defaultDemoRequest({ ...demo, calculations: selected }));
    setTab("Frontier");
  }
  const visible =
    tab === "Bootstrap Calibration" || momentumTabOpen
      ? undefined
      : tab === "Rebalancing Optimization"
        ? rebalancingBlocked
          ? undefined
          : rebalancing
        : tab === "Cross-validation"
          ? cv
          : tab === "Bootstrap"
            ? (bootstrap ?? resampled)
            : frontier;
  async function changeMode(next: Mode) {
    setError("");
    setMessage("");
    setBusy("Загрузка каталога");
    try {
      if (next === "demo") {
        if (!demo) throw new Error("Demo ещё не загружен.");
        bootstrapSources.current = {};
        setCatalog(demo.catalog);
        setCalculations(demoCalculations(demo));
        adoptRequest(defaultDemoRequest(demo));
        demoCalibrationLength.current = null;
        setLoaded(false);
        setBaseline([]);
        setBenchmarkId(undefined);
        setComparisons([]);
      } else {
        const c = await fetchCatalog();
        setCatalog(c);
        if (!loaded && mode === "demo") {
          const next = {
            ...request,
            return_basis: "nominal" as const,
            risk_free_source: "historical_bil" as const,
            asset_constraints: {},
            group_constraints: {},
            asset_groups: {},
            user_weights: null,
            include_paired_comparison: true,
            rebalancing_interval_months: 12,
            transaction_fee_rate: 0,
            capital_gains_tax_rate: 0,
            start_date: null,
            end_date: null,
            bootstrap_iterations: DEFAULT_REQUEST.bootstrap_iterations,
            expected_block_length:
              demoCalibrationLength.current ??
              DEFAULT_REQUEST.expected_block_length,
            cv_folds: DEFAULT_REQUEST.cv_folds,
            random_seed: DEFAULT_REQUEST.random_seed,
            bootstrap_objectives: [
              "gmv",
              "max_sharpe",
            ] as ApiRequest["bootstrap_objectives"],
          };
          adoptRequest(requestFromRows(rowsFromRequest(next), next));
        }
        if (mode !== "live" && !loaded) setCalculations([]);
      }
      setMode(next);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }
  function changeRequest(next: ApiRequest) {
    if (mode === "demo") {
      const found = calculations.find(
        (c) => c.request.covariance_method === next.covariance_method,
      );
      if (found) adoptRequest(found.request);
    } else setRequest(next);
  }
  async function preview() {
    setError("");
    setBusy("Проверка общей выборки");
    try {
      const p = await requestJson<FrontierResult>(
        "/api/v1/analytics/data-preview",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: periodKey,
        },
      );
      setMessage(
        `Период ${p.period.start} — ${p.period.end}, ${p.period.observations} месяцев. ${p.warnings.join(" ")}`,
      );
      setCommonObservations(p.period.observations);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }
  async function execute(
    kind: Kind,
    body: ApiRequest,
    signal: AbortSignal,
    sampleId?: string,
  ): Promise<Calculation> {
    body = {
      ...body,
      return_basis: body.return_basis ?? "nominal",
      risk_free_source: body.risk_free_source ?? "fixed_annual",
    };
    const observations = sampleId
      ? bootstrapSample?.sample_id === sampleId
        ? bootstrapSample.observations
        : undefined
      : commonObservations;
    const cvError = cvHistoryError(body, kind, observations);
    if (cvError) throw new Error(cvError);
    let sourceJobId: string | undefined;
    const result = await runJob(
      kind,
      body,
      (job) => {
        if (
          job.bootstrap_trend_sensitivity_available ||
          job.bootstrap_downside_sensitivity_available ||
          job.bootstrap_combined_sensitivity_available
        )
          sourceJobId = job.job_id;
        setProgress(job);
      },
      signal,
      kind === "resampled-frontier"
        ? reusableControlCache(body, calculations)
        : undefined,
      sampleId,
    );
    const calculation: Calculation = {
      id: crypto.randomUUID(),
      kind,
      request: structuredClone(result.reproducibility.api_request ?? body),
      result,
      origin: "live",
      created_at: new Date().toISOString(),
    };
    if (kind === "bootstrap") {
      bootstrapSources.current[body.covariance_method] = sourceJobId
        ? { calculationId: calculation.id, jobId: sourceJobId }
        : undefined;
    }
    setCalculations((prev) => [
      calculation,
      ...prev.filter(
        (c) =>
          !(
            c.kind === kind &&
            c.request.covariance_method === body.covariance_method
          ),
      ),
    ]);
    return calculation;
  }
  async function addTrendSensitivity(
    calculation: Calculation,
    signal: AbortSignal,
  ): Promise<Calculation> {
    const referenceHash =
      calculation.result.reproducibility.reference_panel_sha256;
    if (!referenceHash)
      throw new Error(
        "Повторите общий расчёт портфеля, чтобы рассчитать чувствительность активов.",
      );
    const body = effectiveRequest(calculation.request);
    const sensitivity = await runAssetTrendSensitivity(
      {
        ...body,
        return_basis: body.return_basis ?? "nominal",
        risk_free_source: body.risk_free_source ?? "fixed_annual",
      },
      referenceHash,
      setProgress,
      signal,
    );
    const next = {
      ...calculation,
      result: {
        ...calculation.result,
        asset_trend_sensitivity: Object.fromEntries(
          Object.entries(sensitivity.by_asset).map(([id, series]) => [
            id,
            { ...series, reproducibility: sensitivity.reproducibility },
          ]),
        ),
      },
    };
    setCalculations((current) =>
      current.map((record) => (record.id === next.id ? next : record)),
    );
    return next;
  }
  async function addBootstrapTvSensitivity(
    calculation: Calculation,
    jobId: string,
    signal: AbortSignal,
  ): Promise<Calculation> {
    const combined =
      calculation.request.portfolio_controls?.mode === "trend_tv";
    const payload = combined
      ? await runBootstrapCombinedSensitivity(jobId, setProgress, signal)
      : await runBootstrapDownsideSensitivity(jobId, setProgress, signal);
    const { reproducibility, ...statistics } = payload;
    const sensitivity =
      "combined_sensitivity" in payload
        ? payload.combined_sensitivity
        : payload.downside_sensitivity;
    const result = calculation.result as BootstrapResult;
    if (
      result.validation_sample_fingerprint !==
        sensitivity.validation_sample_fingerprint ||
      result.reproducibility.reference_panel_sha256 !==
        reproducibility.reference_panel_sha256 ||
      result.reproducibility.tax_methodology !== reproducibility.tax_methodology
    )
      throw new Error(
        "Исходные данные Bootstrap и анализа чувствительности TV различаются.",
      );
    const next = {
      ...calculation,
      result: { ...result, ...statistics },
    };
    setCalculations((records) =>
      records.map((record) => (record.id === next.id ? next : record)),
    );
    return next;
  }
  async function calculateControlSensitivity(
    calculation: Calculation,
    bootstrapJobId?: string,
  ) {
    if (busy) return;
    setError("");
    setProgress(null);
    const abort = new AbortController();
    controller.current = abort;
    const control = calculation.request.portfolio_controls?.mode;
    const tv = control === "downside_vol" || control === "trend_tv";
    setBusy(
      bootstrapJobId
        ? `Чувствительность ${control === "trend_tv" ? "Trend Following + TV" : tv ? "Target Volatility" : "SMA/Momentum"} · Bootstrap`
        : "Чувствительность SMA/Momentum по активам",
    );
    try {
      if (bootstrapJobId && tv) {
        await addBootstrapTvSensitivity(
          calculation,
          bootstrapJobId,
          abort.signal,
        );
      } else if (bootstrapJobId) {
        const { trend_sensitivity } = await runBootstrapTrendSensitivity(
          bootstrapJobId,
          setProgress,
          abort.signal,
        );
        const fingerprint = (calculation.result as BootstrapResult)
          .validation_sample_fingerprint;
        if (
          fingerprint &&
          fingerprint !== trend_sensitivity.validation_sample_fingerprint
        )
          throw new Error(
            "Сценарии Validation в Bootstrap и анализе чувствительности различаются.",
          );
        if (
          trend_sensitivity.tax_methodology !==
          calculation.result.reproducibility.tax_methodology
        )
          throw new Error(
            "Методологии налога в Bootstrap и анализе чувствительности различаются. Повторите Bootstrap.",
          );
        setCalculations((current) =>
          current.map((record) =>
            record.id === calculation.id
              ? { ...record, result: { ...record.result, trend_sensitivity } }
              : record,
          ),
        );
      } else {
        await addTrendSensitivity(calculation, abort.signal);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
      setProgress(null);
      controller.current = null;
    }
  }
  async function generateSamples() {
    setError("");
    setMessage("");
    setProgress(null);
    const abort = new AbortController();
    controller.current = abort;
    setBusy("Генерация выборок Bootstrap");
    try {
      const result = await generateBootstrapSamples(
        request,
        setProgress,
        abort.signal,
      );
      setBootstrapSamples((previous) => ({
        ...previous,
        [sampleKey]: result.sample,
      }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
      setProgress(null);
      controller.current = null;
    }
  }

  async function calculate(kinds: Kind[], compare = false, sampleId?: string) {
    if (formError) {
      setError(formError);
      return;
    }
    setError("");
    setMessage("");
    setLoaded(false);
    setProgress(null);
    const abort = new AbortController();
    controller.current = abort;
    setBusy(compare ? "Сравнение четырёх методов" : "Расчёт");
    try {
      const bodies = compare
        ? METHODS.map((m) => ({ ...request, covariance_method: m.value }))
        : [structuredClone(request)];
      for (const body of bodies)
        for (const kind of kinds) {
          setBusy(
            `${kind} · ${METHODS.find((m) => m.value === body.covariance_method)!.short}`,
          );
          const c = await execute(kind, body, abort.signal, sampleId);
          if (c.result.status !== "complete")
            setMessage(
              "Получен неполный результат. Смотрите статусы, причины ошибок и численные диагностики.",
            );
        }
    } catch (e) {
      if (sampleId && e instanceof ApiError && e.status === 409)
        setBootstrapSamples((previous) =>
          Object.fromEntries(
            Object.entries(previous).filter(([key]) => key !== sampleKey),
          ),
        );
      setError(
        abort.signal.aborted
          ? "Ожидание отменено. Задание на сервере может продолжать выполняться."
          : (e as Error).message,
      );
    } finally {
      setBusy("");
      setProgress(null);
      controller.current = null;
    }
  }
  async function restore(f: File) {
    setError("");
    try {
      if (f.size > 80 * 1024 * 1024)
        throw new Error("Максимальный размер снимка — 80 MB.");
      const s = parseSnapshot(await f.text());
      setBenchmarkId(s.benchmark?.instrument_id);
      setBenchmarkCache(
        Object.fromEntries(
          (s.benchmark?.histories ?? []).map((history) => [
            benchmarkKey(history.request),
            history,
          ]),
        ),
      );
      bootstrapSources.current = {};
      setCalculations(s.calculations);
      setBaseline(s.calculations);
      setCatalog({
        engine: s.calculations[0].result.reproducibility.engine,
        instruments: s.instruments,
      });
      adoptRequest(s.calculations[0].request);
      setLoaded(true);
      setComparisons([]);
      setTab("Snapshot");
      setMessage(
        "Снимок загружен локально. Для повторения будут отправлены сохранённые запросы в Live API.",
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      if (file.current) file.current.value = "";
    }
  }
  async function repeat() {
    const originals = baseline.length ? baseline : calculations;
    const abort = new AbortController();
    controller.current = abort;
    setBusy("Повторение снимка");
    setError("");
    setComparisons([]);
    try {
      if (
        !Number.isFinite(absTol) ||
        absTol < 0 ||
        !Number.isFinite(relTol) ||
        relTol < 0
      )
        throw new Error(
          "Допуски должны быть конечными неотрицательными числами.",
        );
      const c = await fetchCatalog(abort.signal);
      setCatalog(c);
      setMode("live");
      setBaseline(originals);
      for (const original of originals) {
        setBusy(
          `Повторение ${original.kind} · ${original.request.covariance_method}`,
        );
        let next = await execute(
          original.kind,
          {
            ...original.request,
            include_paired_comparison:
              original.request.include_paired_comparison ?? false,
            transaction_fee_rate: original.request.transaction_fee_rate ?? 0,
            capital_gains_tax_rate:
              original.request.capital_gains_tax_rate ?? 0,
            rebalancing_interval_months:
              original.request.rebalancing_interval_months === undefined
                ? 1
                : original.request.rebalancing_interval_months,
          },
          abort.signal,
          original.kind === "bootstrap"
            ? ((original.result as BootstrapResult).bootstrap_sample_id ??
                undefined)
            : undefined,
        );
        if (Object.keys(original.result.asset_trend_sensitivity ?? {}).length)
          next = await addTrendSensitivity(next, abort.signal);
        if (
          original.kind === "bootstrap" &&
          ((original.result as BootstrapResult).downside_sensitivity ||
            (original.result as BootstrapResult).combined_sensitivity)
        ) {
          const source =
            bootstrapSources.current[next.request.covariance_method];
          if (!source || source.calculationId !== next.id)
            throw new Error(
              "Повторный расчёт Bootstrap не сохранил выборки для чувствительности TV.",
            );
          next = await addBootstrapTvSensitivity(
            next,
            source.jobId,
            abort.signal,
          );
        }
        const comparison = compareCalculations(original, next, absTol, relTol);
        setComparisons((prev) => [
          ...prev,
          {
            label: `${original.kind} / ${original.request.covariance_method}`,
            comparison,
          },
        ]);
      }
      setLoaded(false);
    } catch (e) {
      setError(
        abort.signal.aborted
          ? "Повторение прервано; незавершённые результаты не подтверждены."
          : (e as Error).message,
      );
    } finally {
      setBusy("");
      setProgress(null);
      controller.current = null;
    }
  }
  const stale =
    visible &&
    mode === "live" &&
    stable(effectiveRequest(visible.request)) !==
      stable(
        effectiveRequest(
          visible.kind === "bootstrap" &&
            (visible.result as BootstrapResult).bootstrap_sample_id
            ? { ...request, include_paired_comparison: true }
            : request,
        ),
      );
  const resultControls = visible?.request.portfolio_controls;
  const currentControls = request.portfolio_controls;
  const resultSatellite =
    resultControls && resultControls.mode !== "none"
      ? (resultControls.satellite_share ?? 1)
      : 0;
  const currentSatellite =
    currentControls && currentControls.mode !== "none"
      ? (currentControls.satellite_share ?? 1)
      : 0;
  const resultLabel = loaded
    ? "JSON Snapshot"
    : mode === "demo"
      ? "DEMO · сохранённые данные"
      : "LIVE · FastAPI";
  return (
    <>
      {busy && (
        <div className="notice working" role="status">
          <span className="spinner" />
          {busy}
          {progress && (
            <span>
              {progress.status} · {progress.elapsed_seconds.toFixed(1)} с ·
              лимит {progress.timeout_seconds} с
            </span>
          )}
          {controller.current && (
            <button
              className="text-button"
              onClick={() => controller.current?.abort()}
            >
              Отменить ожидание
            </button>
          )}
        </div>
      )}
      <header className="topbar">
        <a className="brand" href="#">
          <span className="brand-symbol">Q</span>
          <span>
            QCROSS<small>PORTFOLIO LAB</small>
          </span>
        </a>
        <div className="top-actions">
          <span className="badge">USD ONLY</span>
          <button
            className="secondary"
            disabled={!!busy || !calculations.length}
            onClick={() =>
              downloadJson(
                "qcross-portfolio-snapshot.json",
                createSnapshot(
                  calculations,
                  instruments,
                  benchmarkId
                    ? {
                        instrument_id: benchmarkId,
                        histories: Object.values(benchmarkCache).filter(
                          (history) =>
                            history.request.instrument_id === benchmarkId,
                        ),
                      }
                    : undefined,
                ),
              )
            }
          >
            Сохранить JSON
          </button>
          <button
            className="secondary"
            disabled={!!busy}
            onClick={() => file.current?.click()}
          >
            Загрузить JSON
          </button>
          <input
            ref={file}
            type="file"
            accept=".json,application/json"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void restore(f);
            }}
          />
        </div>
      </header>
      <MonthlyHistoryStatus status={monthlyHistory} />
      <div className="intro">
        <div>
          <div className="eyebrow">RESEARCH WORKSPACE</div>
          <h1>Portfolio Lab</h1>
          <p>
            Оптимизация портфеля, проверка устойчивости и воспроизводимые
            результаты.
          </p>
        </div>
        <div className="mode-control">
          <div className="segmented">
            <button
              className={mode === "demo" ? "active" : ""}
              disabled={!!busy}
              onClick={() => void changeMode("demo")}
            >
              Demo
            </button>
            <button
              className={mode === "live" ? "active" : ""}
              disabled={!!busy}
              onClick={() => void changeMode("live")}
            >
              Live
            </button>
          </div>
          {mode === "demo" &&
            !loaded &&
            demo &&
            demoCalculations(demo, true).length > 0 && (
              <label className="settings-field">
                Пример Demo
                <select
                  value={
                    request.portfolio_controls?.mode === "trend_tv"
                      ? "combined"
                      : "standard"
                  }
                  onChange={(e) =>
                    selectDemoPreset(e.target.value === "combined")
                  }
                >
                  <option value="standard">Efficient Frontier</option>
                  <option value="combined">Trend Following + TV</option>
                </select>
              </label>
            )}
          <small>
            Engine {catalog?.engine.version ?? "…"} · {resultLabel}
          </small>
        </div>
      </div>
      {error && (
        <div className="notice error" role="alert">
          <b>Расчёт не подтверждён.</b> {error}
        </div>
      )}
      {message && (
        <div className="notice" role="status">
          {message}
        </div>
      )}
      {!momentumTabOpen && (
        <AssetBuilder
          rows={assetRows}
          instruments={instruments}
          locked={!!busy || mode === "demo"}
          onChange={updateRows}
          onVisibleInstruments={setVisibleAssetIds}
        />
      )}
      {tab !== "Bootstrap Calibration" && !momentumTabOpen && (
        <PortfolioControls
          request={request}
          instruments={instruments}
          onChange={changeRequest}
          locked={!!busy || mode === "demo"}
        />
      )}
      <div
        className={
          tab === "Bootstrap Calibration" || momentumTabOpen
            ? "workspace calibration-workspace"
            : "workspace"
        }
      >
        <aside hidden={tab === "Bootstrap Calibration" || momentumTabOpen}>
          <details className="settings-shell" open>
            <summary className="settings-panel-title">
              Настройки расчёта
            </summary>
            {mode === "demo" && !loaded && (
              <p className="demo-note">
                Demo показывает реальные сохранённые расчёты VTI / TLT / GLD.
                Новые параметры и активы доступны в Live.
              </p>
            )}
            {periodInfo && (
              <p className="demo-note" role="status">
                {periodInfo}
              </p>
            )}
            <Settings
              value={request}
              instruments={instruments}
              locked={!!busy || mode === "demo"}
              onChange={changeRequest}
              onPreview={() => void preview()}
              observations={
                mode === "demo"
                  ? visible?.result.period.observations
                  : ((tab === "Bootstrap"
                      ? bootstrapSample?.observations
                      : undefined) ?? commonObservations)
              }
              portfolioCV={tab === "Cross-validation"}
              bootstrap={tab === "Bootstrap"}
              benchmarkId={benchmarkId}
              onBenchmarkChange={setBenchmarkId}
              benchmarkLocked={mode !== "live"}
            />
            {mode === "demo" && (
              <label className="demo-method">
                {loaded ? "Метод в снимке" : "Метод в Demo"}
                <select
                  disabled={!demo || !!busy}
                  value={request.covariance_method}
                  onChange={(e) =>
                    changeRequest({
                      ...request,
                      covariance_method: e.target
                        .value as ApiRequest["covariance_method"],
                    })
                  }
                >
                  {METHODS.map((m) => (
                    <option key={m.value} value={m.value}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </details>
        </aside>
        <main>
          <nav className="tabs" aria-label="Разделы анализа">
            {TABS.map((t) => (
              <button
                key={t}
                aria-current={tab === t ? "page" : undefined}
                onClick={() => {
                  if (t === "Bootstrap Calibration") setCalibrationOpened(true);
                  if (t === MOMENTUM_TAB) setMomentumOpened(true);
                  if (t === ADAPTIVE_TAB) setAdaptiveOpened(true);
                  if (t === FACTOR_TAB) setFactorOpened(true);
                  setTab(t);
                }}
              >
                {t}
              </button>
            ))}
          </nav>
          {calibrationOpened && (
            <div hidden={tab !== "Bootstrap Calibration"}>
              <Suspense
                fallback={<p role="status">Загружаем вкладку Calibration.</p>}
              >
                <BootstrapCalibration
                  request={request}
                  mode={mode}
                  instruments={instruments}
                  historyVersions={historyVersions}
                  onUseLength={(length) => {
                    if (mode === "demo") demoCalibrationLength.current = length;
                    setRequest((previous) => ({
                      ...previous,
                      expected_block_length: length,
                    }));
                    setTab("Bootstrap");
                  }}
                />
              </Suspense>
            </div>
          )}
          {momentumOpened && (
            <div hidden={tab !== MOMENTUM_TAB}>
              <Suspense
                fallback={<p role="status">Загружаем модуль Momentum.</p>}
              >
                <PairwiseMomentum
                  request={request}
                  mode={mode}
                  instruments={instruments}
                  historyVersions={historyVersions}
                />
              </Suspense>
            </div>
          )}
          {adaptiveOpened && (
            <div hidden={tab !== ADAPTIVE_TAB}>
              <Suspense
                fallback={<p role="status">Загружаем Adaptive Momentum Lab.</p>}
              >
                <AdaptiveMomentumLab
                  request={request}
                  mode={mode}
                  instruments={instruments}
                  historyVersions={historyVersions}
                />
              </Suspense>
            </div>
          )}
          {factorOpened && (
            <div hidden={tab !== FACTOR_TAB}>
              <Suspense fallback={<p role="status">Загружаем Factor Portfolio Stability Lab.</p>}>
                <FactorPortfolioStabilityLab mode={mode} historyVersions={historyVersions} />
              </Suspense>
            </div>
          )}
          <section
            className="card"
            hidden={tab === "Bootstrap Calibration" || momentumTabOpen}
          >
            <div className="section-heading">
              <div>
                <h2>
                  {tab === "Frontier"
                    ? "Efficient Frontier"
                    : tab === "Cross-validation"
                      ? "Bidirectional One-Sided Block Cross-Validation"
                      : tab === "Bootstrap"
                        ? "Stationary Bootstrap"
                        : tab === "Compare"
                          ? "Сравнение методов"
                          : tab === "Rebalancing Optimization"
                            ? "Оптимизация ребалансировки"
                            : "Воспроизводимость"}
                </h2>
                <p>
                  {visible
                    ? `${visible.request.return_basis === "real" ? "Real" : "Nominal"} USD · ${visible.request.risk_free_source === "historical_bil" ? "Historical BIL" : "Fixed annual"} · ${visible.result.period.start} — ${visible.result.period.end} · ${visible.result.period.observations} месяцев · ${visible.request.covariance_method}`
                    : "Выберите активы и запустите расчёт"}
                </p>
              </div>
              {mode === "live" && tab === "Bootstrap" && (
                <div className="bootstrap-actions">
                  <button
                    type="button"
                    disabled={!!busy || request.instrument_ids.length < 2}
                    onClick={() => void generateSamples()}
                  >
                    Generate Bootstrap Samples
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={
                      !!busy ||
                      !!formError ||
                      !request.user_weights ||
                      !bootstrapSample
                    }
                    onClick={() => {
                      if (bootstrapSample)
                        void calculate(
                          ["bootstrap"],
                          false,
                          bootstrapSample.sample_id,
                        );
                    }}
                  >
                    Run Bootstrap Analysis
                  </button>
                </div>
              )}
              {mode === "live" && tab !== "Snapshot" && tab !== "Bootstrap" && (
                <button
                  className="primary"
                  disabled={
                    !!busy ||
                    !!formError ||
                    request.instrument_ids.length < 2 ||
                    rebalancingBlocked
                  }
                  onClick={() =>
                    void calculate(
                      [
                        tab === "Cross-validation"
                          ? "cross-validation"
                          : tab === "Rebalancing Optimization"
                            ? "rebalancing-optimization"
                            : "frontier",
                      ],
                      tab === "Compare",
                    )
                  }
                >
                  {tab === "Compare" ? "Сравнить 4 метода" : "Рассчитать"}
                </button>
              )}
            </div>
            {mode === "live" && tab === "Bootstrap" && (
              <p role="status">
                {bootstrapSample
                  ? `Выборки готовы · ${bootstrapSample.bootstrap_iterations} сценариев · ${bootstrapSample.cv_folds} Fold · ${bootstrapSample.start} — ${bootstrapSample.end}`
                  : "Сгенерируйте выборки для текущих настроек Bootstrap."}
                {!request.user_weights && " Для анализа задайте веса портфеля."}
              </p>
            )}
            {stale && (
              <p className="warning">
                {resultSatellite !== currentSatellite
                  ? `На экране расчёт с Satellite ${Math.round(resultSatellite * 100)}%. Сейчас выбрано ${Math.round(currentSatellite * 100)}%. Запустите новый расчёт, чтобы обновить результат.`
                  : "Показан ранее полученный результат. Текущие настройки отличаются. Запустите новый расчёт."}
              </p>
            )}
            {tab === "Frontier" &&
              benchmarkId &&
              (benchmarkNotice || cachedBenchmark?.months.length === 0) && (
                <p role="status" className="hint">
                  {benchmarkNotice ||
                    "У Benchmark и портфеля нет общего периода."}
                </p>
              )}
            {visible?.result.status === "incomplete" && (
              <p className="warning">
                INCOMPLETE: расчёт завершён частично. Такой результат не принят
                как полный.
              </p>
            )}
            {visible &&
              historyChanged(
                visible.result.reproducibility.data_versions,
                historyVersions,
              ) && <StaleHistoryNotice />}
            {visible && needsRiskRecalculation(visible) && (
              <p className="warning">
                Сохранённый результат получен на прежней версии расчёта
                ковариации и Sharpe. Для актуальных показателей нужен новый
                расчёт.
              </p>
            )}
            {visible &&
              visible.kind !== "rolling-efficiency" &&
              visible.result.reproducibility.tax_methodology !==
                ANNUAL_TAX_METHODOLOGY && (
                <p className="warning">
                  Сохранённый расчёт использует прежнюю методологию
                  налогообложения. Новые показатели издержек в этом результате
                  недоступны.
                </p>
              )}
            {!!visible?.request.capital_gains_tax_rate && (
              <p className="hint">
                Налог на прирост капитала —{" "}
                {visible.request.capital_gains_tax_rate * 100}%. Показатели Net
                учитывают комиссии и налог, Gross показывает результат до обоих
                списаний.
              </p>
            )}
            {tab === "Frontier" && frontier && (
              <FrontierView
                key={frontier.id}
                calculation={frontier}
                related={calculations}
                instruments={instruments}
                controlGross={controlGross}
                onGrossChange={setControlGross}
                benchmark={cachedBenchmark}
              />
            )}
            {tab === "Compare" && frontier && (
              <FrontierView
                key={`${frontier.id}-compare`}
                calculation={frontier}
                related={calculations}
                instruments={instruments}
                compare
              />
            )}
            {tab === "Cross-validation" && (
              <>
                {cv && (
                  <CVView
                    result={cv.result as CVResult}
                    instruments={instruments}
                  />
                )}
              </>
            )}
            {tab === "Bootstrap" && (
              <>
                {bootstrap && (
                  <BootstrapView
                    result={bootstrap.result as BootstrapResult}
                    resampled={
                      resampled && compatible(bootstrap, resampled)
                        ? (resampled.result as ResampledResult)
                        : undefined
                    }
                    instruments={instruments}
                    sensitivityBusy={!!busy}
                    onCalculateSensitivity={
                      bootstrapJobId
                        ? () =>
                            void calculateControlSensitivity(
                              bootstrap,
                              bootstrapJobId,
                            )
                        : undefined
                    }
                  />
                )}
                {!bootstrap && resampled && (
                  <ResampledView
                    result={resampled.result as ResampledResult}
                    instruments={instruments}
                  />
                )}
                <div className="subsection">
                  <h3>Optional Resampled Frontier</h3>
                  <p className="hint">
                    Общие risk-aversion параметры для всех выборок. Это
                    отдельная кривая, не точная классическая граница. Число
                    повторений берётся из настроек (максимум 500).
                  </p>
                  {mode === "live" && (
                    <button
                      className="secondary"
                      disabled={
                        !!busy ||
                        !!formError ||
                        request.instrument_ids.length < 2
                      }
                      onClick={() => void calculate(["resampled-frontier"])}
                    >
                      Рассчитать Resampled Frontier
                    </button>
                  )}
                </div>
              </>
            )}
            {tab === "Rebalancing Optimization" && (
              <p className="hint">
                Оптимизация ребалансировки доступна для пассивного портфеля,
                Target Volatility и Trend Following + TV.
                {rebalancingBlocked &&
                  " Для расчёта выберите режим «Без управления», Target Volatility или Trend Following + TV."}
              </p>
            )}
            {tab === "Rebalancing Optimization" &&
              rebalancing &&
              !rebalancingBlocked && (
                <RebalancingView
                  result={rebalancing.result as RebalancingResult}
                  instruments={instruments}
                />
              )}
            {tab === "Rebalancing Optimization" && (
              <RebalancingStabilityLab
                request={request}
                instruments={instruments}
                locked={mode !== "live" || !!busy}
                historyRevision={historyRevision}
                historyVersions={historyVersions}
              />
            )}
            {tab !== "Snapshot" && !visible && !rebalancingBlocked && (
              <div className="empty">
                <span>↗</span>
                <h3>Расчёт ещё не выполнен</h3>
                <p>
                  Результаты появятся здесь после ответа API. В Demo доступны
                  сохранённые сценарии.
                </p>
              </div>
            )}
            {tab === "Snapshot" && (
              <>
                <p className="hint">
                  JSON содержит полные запросы, ответы, версии движка и рядов,
                  SHA-256 матрицы, seed и параметры оптимизации. Загрузка файла
                  не выполняет расчёт.
                </p>
                <div className="two tolerances">
                  <label>
                    Абсолютный допуск
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={absTol}
                      onChange={(e) => setAbsTol(+e.target.value)}
                    />
                  </label>
                  <label>
                    Относительный допуск
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={relTol}
                      onChange={(e) => setRelTol(+e.target.value)}
                    />
                  </label>
                </div>
                <p className="hint">
                  Проверка: |new − saved| ≤ abs + rel × |saved|. Время
                  выполнения и счётчики итераций solver исключены;
                  bootstrap-итерации проверяются. Повторение всех сохранённых
                  заданий может занять несколько минут.
                </p>
                <button
                  className="primary"
                  disabled={!!busy || !calculations.length}
                  onClick={() => void repeat()}
                >
                  Повторить снимок через Live
                </button>
                {comparisons.map(({ label, comparison: c }) => (
                  <div className="subsection" key={label}>
                    <h3>{label}</h3>
                    <p className={c.differences.length ? "warning" : "success"}>
                      {c.differences.length
                        ? `${c.differences.length} различий за пределами допусков`
                        : "Численные результаты совпадают в пределах допусков"}{" "}
                      · проверено {c.numericFields} полей · max Δ{" "}
                      {c.maxAbsoluteDifference.toExponential(3)}
                    </p>
                    {c.warnings.map((w) => (
                      <p className="warning" key={w}>
                        {w}
                      </p>
                    ))}
                    {c.differences.length > 0 && (
                      <>
                        <div className="table-scroll">
                          <table>
                            <thead>
                              <tr>
                                <th>Поле</th>
                                <th>Saved</th>
                                <th>New</th>
                                <th>Δ / допуск</th>
                              </tr>
                            </thead>
                            <tbody>
                              {c.differences.slice(0, 100).map((d) => (
                                <tr key={d.path}>
                                  <td>{d.path}</td>
                                  <td>{JSON.stringify(d.before)}</td>
                                  <td>{JSON.stringify(d.after)}</td>
                                  <td>
                                    {d.difference} / {d.tolerance}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                        <button
                          className="text-button"
                          onClick={() =>
                            downloadJson("qcross-differences.json", c)
                          }
                        >
                          Скачать все различия JSON
                        </button>
                      </>
                    )}
                  </div>
                ))}
                <h3>Сохранённые расчёты ({calculations.length})</h3>
                {calculations.map((c) => (
                  <details className="provenance" key={c.id}>
                    <summary>
                      {c.kind} · {c.request.covariance_method} ·{" "}
                      {c.result.status} · seed {c.request.random_seed}
                    </summary>
                    <p>
                      Engine {c.result.reproducibility.engine.version} · source{" "}
                      {c.result.reproducibility.engine.source_sha256}
                    </p>
                    <p>
                      Matrix SHA-256:{" "}
                      <code>
                        {c.result.reproducibility.returns_matrix_sha256}
                      </code>
                    </p>
                    <pre>
                      {JSON.stringify(
                        {
                          request: c.request,
                          provenance: c.result.reproducibility,
                        },
                        null,
                        2,
                      )}
                    </pre>
                  </details>
                ))}
              </>
            )}
          </section>
          {visible && tab !== "Snapshot" && (
            <section className="card diagnostics">
              <h3>Диагностика и источники</h3>
              <p>
                Время численного расчёта:{" "}
                {number(visible.result.execution_seconds)} с ·{" "}
                {visible.origin.toUpperCase()} · {visible.result.status}
              </p>
              {tab === "Frontier" && frontier && (
                <FrontierRollingReturns
                  key={`rolling-returns-${frontier.id}`}
                  result={frontier.result as FrontierResult}
                  benchmark={cachedBenchmark}
                  benchmarkSelected={benchmarkId !== undefined}
                  gross={controlGross}
                />
              )}
              <ControlResults
                key={visible.id}
                result={visible.result}
                instruments={instruments}
                gross={controlGross}
                onGrossChange={setControlGross}
                benchmark={tab === "Frontier" ? cachedBenchmark : undefined}
                userWeights={visible.request.user_weights}
                sensitivityBusy={!!busy}
                onCalculateSensitivity={
                  mode === "live" && visible.kind !== "bootstrap"
                    ? () => void calculateControlSensitivity(visible)
                    : undefined
                }
              />
              {visible.result.warnings.map((w, i) => (
                <p className="warning" key={i}>
                  {w}
                </p>
              ))}
              <details>
                <summary>
                  Covariance parameters / numerical diagnostics / SHA-256
                </summary>
                <pre>
                  {JSON.stringify(
                    {
                      parameters: visible.result.covariance_parameters,
                      diagnostics: visible.result.covariance_diagnostics,
                      differential_parameters:
                        visible.result.differential_covariance_parameters,
                      differential_diagnostics:
                        visible.result.differential_covariance_diagnostics,
                      references: visible.result.reference_metadata,
                      provenance: visible.result.reproducibility,
                    },
                    null,
                    2,
                  )}
                </pre>
              </details>
            </section>
          )}
          <footer>
            QCross Portfolio Lab · monthly total returns · USD · long-only ·
            path-dependent rebalancing
          </footer>
        </main>
      </div>
    </>
  );
}

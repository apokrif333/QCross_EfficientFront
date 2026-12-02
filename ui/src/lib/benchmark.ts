import type {
  BenchmarkHistory,
  BenchmarkRequest,
  FrontierResult,
} from "../types";

export type WealthPath = { months: string[]; wealth: (number | null)[] };
const ordinal = (month: string) =>
  Number(month.slice(0, 4)) * 12 + Number(month.slice(5));

export function benchmarkRequest(
  result: FrontierResult,
  id: number,
): BenchmarkRequest {
  const version = result.reference_metadata?.inflation_data_version;
  return {
    instrument_id: id,
    currency: result.currency,
    start_month: result.period.start,
    end_month: result.period.end,
    return_basis:
      result.return_basis ??
      result.reproducibility.api_request?.return_basis ??
      "nominal",
    transaction_fee_rate:
      result.simulation_settings?.transaction_fee_rate ??
      result.reproducibility.api_request?.transaction_fee_rate ??
      0,
    capital_gains_tax_rate:
      result.simulation_settings?.capital_gains_tax_rate ??
      result.reproducibility.api_request?.capital_gains_tax_rate ??
      0,
    inflation_version: typeof version === "string" ? version : null,
  };
}

export function benchmarkKey(r: BenchmarkRequest) {
  return JSON.stringify([
    r.instrument_id,
    r.currency,
    r.start_month,
    r.end_month,
    r.return_basis,
    r.transaction_fee_rate,
    r.capital_gains_tax_rate,
    r.inflation_version,
  ]);
}

export function matchedBenchmark(
  path: WealthPath,
  benchmark: BenchmarkHistory,
  side: "gross" | "net",
) {
  const returns = new Map(
    benchmark.months.map((month, i) => [month, benchmark[side][i]]),
  );
  const segments: {
    start: number;
    months: string[];
    benchmarkWealth: number[];
  }[] = [];
  let active: (typeof segments)[number] | undefined;
  for (const [i, month] of path.months.entries()) {
    const value = returns.get(month);
    const first = path.wealth[i],
      last = path.wealth[i + 1];
    if (
      value == null ||
      first == null ||
      last == null ||
      !Number.isFinite(first) ||
      !Number.isFinite(last) ||
      first <= 0 ||
      last < 0
    ) {
      active = undefined;
      continue;
    }
    if (!active || ordinal(month) !== ordinal(active.months.at(-1)!) + 1) {
      active = { start: i, months: [], benchmarkWealth: [1] };
      segments.push(active);
    }
    active.months.push(month);
    active.benchmarkWealth.push(active.benchmarkWealth.at(-1)! * (1 + value));
  }
  return segments;
}

export function calendarReturns(
  path: WealthPath,
  benchmark: BenchmarkHistory | undefined,
  side: "gross" | "net",
  currentYear = String(new Date().getUTCFullYear()),
) {
  const benchmarkByMonth = new Map(
    benchmark?.months.map((month, i) => [month, benchmark[side][i]]),
  );
  const years = new Map<
    string,
    {
      months: string[];
      user: (number | null)[];
      benchmark: (number | null | undefined)[];
    }
  >();
  for (const [i, month] of path.months.entries()) {
    const year = month.slice(0, 4);
    if (!years.has(year))
      years.set(year, { months: [], user: [], benchmark: [] });
    const values = years.get(year)!;
    const before = path.wealth[i],
      after = path.wealth[i + 1];
    values.months.push(month);
    values.user.push(
      before != null && after != null && before > 0
        ? after / before - 1
        : before === 0 && after === 0
          ? 0
          : null,
    );
    values.benchmark.push(benchmarkByMonth.get(month));
  }
  const compound = (values: (number | null | undefined)[]) =>
    values.every((r) => r != null && Number.isFinite(r))
      ? values.reduce<number>((total, r) => total * (1 + r!), 1) - 1
      : null;
  return [...years.entries()].reverse().map(([year, values]) => {
    const first = values.months[0],
      last = values.months.at(-1)!;
    const completeInterval =
      ordinal(last) - ordinal(first) + 1 === values.months.length;
    const user = completeInterval ? compound(values.user) : null;
    const reference = completeInterval ? compound(values.benchmark) : null;
    const difference =
      user != null && reference != null ? user - reference : null;
    const annotation =
      first.endsWith("-01") && values.months.length === 12
        ? ""
        : year === currentYear
          ? first.endsWith("-01")
            ? "YTD"
            : "YTD · неполный"
          : "неполный";
    return {
      year,
      first,
      last,
      annotation,
      user,
      reference,
      difference:
        difference != null && Math.abs(difference) < 1e-12 ? 0 : difference,
    };
  });
}

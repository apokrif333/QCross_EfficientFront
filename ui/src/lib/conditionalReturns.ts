import { linearQuantile } from "./statistics";

type Observation = { date: string; past: number; future: number };
const valid = (v: number | null | undefined): v is number =>
  v != null && Number.isFinite(v) && v >= 0;

export function cagr(
  wealth: (number | null)[],
  start: number,
  end: number,
): number | null {
  if (start < 0 || end >= wealth.length || end <= start) return null;
  const period = wealth.slice(start, end + 1);
  if (!period.every(valid) || !valid(period[0]) || period[0] <= 0) return null;
  const value =
    Math.pow(period[period.length - 1]! / period[0], 12 / (end - start)) - 1;
  return Number.isFinite(value) ? value : null;
}

function summary(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: values.length,
    mean: values.reduce((a, b) => a + b, 0) / values.length,
    median: linearQuantile(sorted, 0.5)!,
    p5: linearQuantile(sorted, 0.05)!,
    p95: linearQuantile(sorted, 0.95)!,
  };
}

export function drawdownGroups(
  wealth: (number | null)[],
  futureMonths: number,
) {
  const groups: number[][] = Array.from({ length: 20 }, () => []);
  let peak = 0;
  let missing = false;
  for (let t = 0; t < wealth.length; t++) {
    const value = wealth[t];
    if (!valid(value)) {
      missing = true;
      continue;
    }
    if (missing) continue;
    peak = Math.max(peak, value);
    if (peak <= 0 || t === 0) continue;
    const future = cagr(wealth, t, t + futureMonths);
    if (future == null) continue;
    const depth = Math.min(1, Math.max(0, 1 - value / peak));
    groups[Math.min(19, Math.floor(depth * 20 + 1e-10))].push(future);
  }
  const total = groups.reduce((n, group) => n + group.length, 0);
  return groups.flatMap((group, index) =>
    group.length
      ? [{ index, share: group.length / total, ...summary(group) }]
      : [],
  );
}

export function pastReturnGroups(
  months: string[],
  wealth: (number | null)[],
  pastMonths: number,
  futureMonths: number,
) {
  const observations: Observation[] = [];
  for (let t = pastMonths; t + futureMonths < wealth.length; t++) {
    const past = cagr(wealth, t - pastMonths, t);
    const future = cagr(wealth, t, t + futureMonths);
    if (past != null && future != null)
      observations.push({ date: months[t - 1], past, future });
  }
  observations.sort((a, b) => a.past - b.past || a.date.localeCompare(b.date));
  const count = observations.length,
    base = Math.floor(count / 20),
    remainder = count % 20;
  let offset = 0;
  return Array.from({ length: 20 }, (_, index) => {
    const size = base + (index < remainder ? 1 : 0);
    const group = observations.slice(offset, offset + size);
    offset += size;
    return group.length
      ? {
          index,
          min: group[0].past,
          max: group[group.length - 1].past,
          observations: group,
          ...summary(group.map((o) => o.future)),
        }
      : null;
  }).filter((group) => group != null);
}

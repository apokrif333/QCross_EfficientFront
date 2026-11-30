import { expect, it } from "vitest";
import {
  cagr,
  drawdownGroups,
  pastReturnGroups,
} from "../lib/conditionalReturns";

it("uses complete, disjoint past and forward windows and annualizes each", () => {
  const wealth = Array(37).fill(1);
  wealth[0] = 1;
  wealth[12] = 2;
  wealth[24] = 3;
  const months = Array.from(
    { length: 36 },
    (_, i) =>
      `${2000 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`,
  );
  expect(cagr(wealth, 0, 12)).toBeCloseTo(1);
  expect(cagr(wealth, 12, 24)).toBeCloseTo(0.5);
  const group = pastReturnGroups(months, wealth, 12, 12)
    .flatMap((g) => g.observations)
    .find((o) => o.date === "2000-12")!;
  expect(group.past).toBeCloseTo(1);
  expect(group.future).toBeCloseTo(0.5);
  expect(cagr(wealth, 30, 42)).toBeNull();
  wealth[18] = null;
  expect(cagr(wealth, 12, 24)).toBeNull();
  expect(
    pastReturnGroups(months, wealth, 12, 12)
      .flatMap((g) => g.observations)
      .some((o) => o.date === "2000-12"),
  ).toBe(false);
});

it("assigns drawdown boundaries once and calculates shares and forward summaries", () => {
  const groups = drawdownGroups([100, 100, 95, 90, 0, 50], 1);
  expect(groups.map((g) => g.index)).toEqual([0, 1, 2]);
  expect(groups.map((g) => g.count)).toEqual([1, 1, 1]);
  expect(groups.reduce((sum, g) => sum + g.share, 0)).toBeCloseTo(1);
  expect(groups[0].mean).toBeCloseTo(Math.pow(0.95, 12) - 1);
  expect(groups[2].mean).toBe(-1);
});

it("balances twenty groups, sorts ties by date and excludes incomplete windows", () => {
  const months = Array.from(
    { length: 66 },
    (_, i) =>
      `${2000 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`,
  );
  const wealth = Array(67).fill(1);
  const groups = pastReturnGroups(months, wealth, 12, 12);
  expect(groups).toHaveLength(20);
  expect(groups.map((g) => g.count)).toEqual([
    ...Array(3).fill(3),
    ...Array(17).fill(2),
  ]);
  expect(groups.flatMap((g) => g.observations).map((o) => o.date)).toEqual(
    months.slice(11, 54),
  );
  expect(groups.every((g) => g.min === 0 && g.max === 0 && g.mean === 0)).toBe(
    true,
  );
});

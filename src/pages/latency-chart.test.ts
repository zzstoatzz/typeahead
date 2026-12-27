import { describe, expect, test } from "bun:test";
import { LATENCY_MATH } from "./latency-chart";

type Row = [start: number, searches: number, hits: number, searchMs: number, cacheMs: number];
// SAFETY: LATENCY_MATH declares these functions; each test below calls one with these argument types.
const { latencyRows, latencySpan, usualLatency, latencyTone, latencyCeiling, fmtMs } = new Function(
  LATENCY_MATH + "return { latencyRows, latencySpan, usualLatency, latencyTone, latencyCeiling, fmtMs };",
)() as {
  latencyRows: (rows: Row[], kind: "cold" | "cached", stepSec: number, interval: [number, number] | null, span?: number) => [number, number][];
  usualLatency: (rows: Row[], kind: "cold" | "cached", now: number) => [number, number] | null;
  latencyTone: (ms: number, count: number, usual: [number, number] | null) => "good" | "bad" | "flat";
  latencyCeiling: (values: (number | null)[]) => number;
  latencySpan: (stepSec: number, buckets: number) => number;
  fmtMs: (ms: number) => string;
};

describe("latency rows", () => {
  const rows: Row[] = [[3900, 1, 0, 500, 0], [3600, 3, 2, 300, 10], [7200, 0, 4, 0, 24]];

  test("a bucket is weighted by its searches, not by its rows", () => {
    expect(latencyRows(rows, "cold", 3600, null)).toEqual([[1, 200]]);
  });
  test("a bucket without such searches has no average", () => {
    expect(latencyRows(rows, "cached", 3600, null)).toEqual([[1, 5], [2, 6]]);
  });
  test("a custom range ends before its last second", () => {
    expect(latencyRows(rows, "cold", 300, [3600, 3900])).toEqual([[12, 100]]);
  });
  test("a wide average weighs each bucket by its searches", () => {
    const days: Row[] = [[0, 9, 0, 900, 0], [86400, 1, 0, 3000, 0], [3 * 86400, 10, 0, 1000, 0]];
    expect(latencyRows(days, "cold", 86400, null, 2)).toEqual([[0, 100], [1, 390], [3, 100]]);
  });
  test("only long windows get one", () => {
    expect([[300, 12], [300, 288], [3600, 168], [3600, 720], [86400, Infinity]].map(([step, n]) => latencySpan(step!, n!)))
      .toEqual([1, 12, 6, 24, 7]);
  });
});

describe("usual latency", () => {
  const now = 100 * 86400;
  const hour = (ago: number, ms: number): Row => [now - ago * 3600, 10, 0, ms * 10, 0];

  test("slow hours do not widen the range, and older ones do not count", () => {
    const rows = [...Array.from({ length: 21 }, (_, i) => hour(i + 1, i < 6 ? 700 : 180)), ...Array.from({ length: 50 }, (_, i) => hour(31 * 24 + i, 900))];
    expect(usualLatency(rows, "cold", now)).toEqual([120, 270]);
    expect(usualLatency(rows, "cached", now)).toBeNull();
  });
  test("only a value outside the range is coloured, whatever the hour before was", () => {
    expect(latencyTone(160, 420, [120, 270])).toBe("flat");
    expect(latencyTone(271, 420, [120, 270])).toBe("bad");
    expect(latencyTone(119, 420, [120, 270])).toBe("good");
  });
  test("a handful of searches is never unusual", () => {
    expect(latencyTone(14.9, 21, [4.5, 10])).toBe("flat");
    expect(latencyTone(14.9, 50, [4.5, 10])).toBe("bad");
    expect(latencyTone(160, 420, null)).toBe("flat");
  });
});

describe("latency axis", () => {
  test("ends on a round number above the data", () => {
    expect(latencyCeiling([120, null, 934])).toBe(1000);
    expect(latencyCeiling([120, 151])).toBe(200);
    expect(latencyCeiling([5.2, 7.4])).toBe(8);
    expect(latencyCeiling([null])).toBe(1);
  });
  test("a few extreme values run off the top", () => {
    const values: (number | null)[] = Array.from({ length: 285 }, () => 180);
    values[7] = 2583; values[8] = 2072; values[67] = 3069; values[100] = null;
    expect(latencyCeiling(values)).toBe(200);
  });
  test("reads in ms, then in seconds", () => {
    expect([7.42, 155.4, 1000, 2583].map(fmtMs)).toEqual(["7.4 ms", "155 ms", "1 s", "2.6 s"]);
  });
});

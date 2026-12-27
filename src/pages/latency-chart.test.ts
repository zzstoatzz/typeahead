import { describe, expect, test } from "bun:test";
import { LATENCY_MATH } from "./latency-chart";

type Row = [start: number, searches: number, hits: number, searchMs: number, cacheMs: number];
// SAFETY: LATENCY_MATH declares these four functions; each test below calls one with these argument types.
const { latencyRows, latencyCeiling, latencyPeaks, fmtMs } = new Function(
  LATENCY_MATH + "return { latencyRows, latencyCeiling, latencyPeaks, fmtMs };",
)() as {
  latencyRows: (rows: Row[], kind: "cold" | "cached", stepSec: number, interval: [number, number] | null) => [number, number][];
  latencyCeiling: (values: (number | null)[]) => number;
  latencyPeaks: (values: (number | null)[], max: number) => { value: number; at: number }[];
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
});

describe("latency axis", () => {
  test("ends on a round number above the data", () => {
    expect(latencyCeiling([120, null, 934])).toBe(1000);
    expect(latencyCeiling([120, 151])).toBe(200);
    expect(latencyCeiling([5.2, 7.4])).toBe(8);
    expect(latencyCeiling([null])).toBe(1);
  });
  test("a few extreme buckets run off the top and are labelled once each", () => {
    const values: (number | null)[] = Array.from({ length: 285 }, () => 180);
    values[7] = 2583; values[8] = 2072; values[67] = 3069; values[100] = null;
    const max = latencyCeiling(values);
    expect(max).toBe(200);
    expect(latencyPeaks(values, max)).toEqual([{ value: 3069, at: 67 }, { value: 2583, at: 7 }]);
  });
  test("reads in ms, then in seconds", () => {
    expect([7.42, 155.4, 1000, 2583].map(fmtMs)).toEqual(["7.4 ms", "155 ms", "1 s", "2.6 s"]);
  });
});

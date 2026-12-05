import { expect, test } from "bun:test";
import { activityHistory, RANGE_PARTS } from "./activity-window";

test("custom metrics retain counts and latency sums at each history resolution", () => {
  const day = 86400;
  const now = 100 * day;
  const times = [day, day + 600, 80 * day, 80 * day + 300, now - 600, now - 300];
  const rows = times.map(time => ({ hour: time / 300, searches: 3, cache_hits: 2, total_ms: 150, cache_ms: 8 }));
  expect(activityHistory(rows, now)).toEqual({ first: day, rows: [
    [day, 6, 4, 300, 16], [80 * day, 6, 4, 300, 16],
    [now - 600, 3, 2, 150, 8], [now - 300, 3, 2, 150, 8],
  ] });
  expect(activityHistory([], now)).toEqual({ first: null, rows: [] });
});

test("a five-minute endpoint remains selectable after an hourly start", () => {
  const sec = (date: string) => Date.parse(date) / 1000;
  const start = sec("2026-11-30T12:00Z");
  const end = sec("2026-12-04T01:10Z");
  const hour = sec("2026-12-04T01:00Z");
  const resolution = (t: number) => ({ stepSec: t >= sec("2026-12-03T21:00Z") ? 300 : 3600 });
  const split = new Function("start", "end", "resolution", RANGE_PARTS + "return rangeParts(start, end, resolution)");
  expect(split(start, end, resolution)).toEqual({ parts: [
    { start, end: hour, step: 3600 },
    { start: hour, end, step: 300 },
  ], step: 0 });
  expect(split(start, end + 60, resolution).step).toBe(300);
  expect(split(start, start + 600, resolution).step).toBe(3600);
});

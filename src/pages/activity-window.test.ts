import { expect, test } from "bun:test";
import { activityHistory } from "./activity-window";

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

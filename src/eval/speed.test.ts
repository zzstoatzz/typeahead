import { expect, test } from "bun:test";
import { PROVIDERS, type SpeedSample } from "./model";
import { score } from "./score";
import { observation } from "./fixture";
import { SPEED_QUERIES, speedQueries, speedSummary } from "./speed";

const sample = (fields: Partial<SpeedSample>): SpeedSample => ({ provider: "typeahead", q: "maria go", ask: 1, network: "n", startedAt: 0, finishedAt: 1,
  cooldownUntil: 0, outcome: "ok", measurement: "m", probe: "p", status: 200, headers: {}, error: null, ms: 100, connectMs: 30, ...fields });
const all = (fields: Partial<SpeedSample>) => PROVIDERS.map(provider => sample({ provider, ...fields }));

test("no query comes back within two years of daily runs", () => {
  const asked = Array.from({ length: 730 }, (_, day) => speedQueries(day)).flat();
  expect(new Set(asked).size).toBe(730 * SPEED_QUERIES);
});

test("a question counts for everyone or for no one", () => {
  const dropped = all({ q: "b" }).map(s => s.provider === "tern" ? { ...s, outcome: "excluded" as const, ms: null } : s);
  const fallback = all({ q: "c" }).map(s => s.provider === "typeahead" ? { ...s, headers: { "x-typeahead-engine": "bluesky" } } : s);
  const s = speedSummary([...all({}), ...dropped, ...fallback, ...all({ q: "d" }).slice(1)], PROVIDERS);
  expect(s).toMatchObject({ questions: 1, excluded: 3 });
  expect(s.providers.every(p => p.asks[0].asked === 1)).toBe(true);
});

test("first and repeat asks weigh the same, failures score zero, and one alone is unscored", () => {
  const rows = [...all({ ms: 1000 }), ...all({ q: "b", ms: 1000 }), ...all({ ask: 2, ms: 50 })];
  expect(speedSummary(rows, PROVIDERS).providers.map(p => p.points)).toEqual([50, 50, 50]);
  const failed = rows.map(s => s.provider === "bluesky" && s.ask === 2 ? { ...s, outcome: "failed" as const, status: 503, ms: 3 } : s);
  expect(speedSummary(failed, PROVIDERS).providers.map(p => p.points)).toEqual([50, 0, 50]);
  expect(speedSummary(all({}), PROVIDERS).providers[0].points).toBeNull();
});

test("the score takes speed from home connections and ignores the collector's own times", () => {
  const answers = PROVIDERS.map(provider => observation({ provider, ms: provider === "typeahead" ? 1 : 900 }));
  const home = speedSummary([...all({}), ...all({ ask: 2 })], PROVIDERS);
  expect(score(answers, undefined, [...PROVIDERS], home).providers.map(p => p.total)).toEqual([100, 100, 100]);
  expect(score(answers, undefined, [...PROVIDERS], speedSummary([], PROVIDERS)).providers.map(p => p.total)).toEqual([null, null, null]);
});

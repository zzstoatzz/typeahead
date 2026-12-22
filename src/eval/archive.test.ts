import { expect, test } from "bun:test";
import { INDEX_KEY, publishReports, readSnapshot, readSpeedWeek, reportKey } from "./archive";
import { reportSchema, type Report } from "./model";
import { RELEVANCE_VERSION } from "./relevance";
import { observation } from "./fixture";

const report: Report = { version: 1, run: "r", corpus: "v1", location: "local", startedAt: 1, updatedAt: 2, expected: 2, observations: [] };
function memory() {
  const values = new Map<string, string>();
  const writes: string[] = [];
  return { values, writes, get: async (key: string) => values.get(key) ?? null, put: async (key: string, value: string) => { writes.push(key); values.set(key, value); } };
}

test("import is idempotent, preserves old runs, and selects the requested immutable snapshot", async () => {
  const store = memory();
  await publishReports(store, [report]);
  expect((await readSnapshot(store, null)).report).toEqual(report);
  expect(store.writes.at(-1)).toBe(INDEX_KEY);
  const count = store.writes.length;
  await publishReports(store, [report]);
  expect(store.writes.length).toBe(count);
  await publishReports(store, [{ ...report, run: "new", startedAt: 3 }]);
  expect((await readSnapshot(store, null)).report?.run).toBe("new");
  expect((await readSnapshot(store, "r")).report?.run).toBe("r");
  expect((await readSnapshot(store, "missing")).report).toBeNull();
  expect(publishReports(store, [{ ...report, location: "changed" }])).rejects.toThrow("immutable");
});

test("snapshot failure leaves the published index untouched; corrupted reads fail", async () => {
  const store = memory();
  await publishReports(store, [report]);
  const index = store.values.get(INDEX_KEY);
  await expect(publishReports({ ...store, put: async () => { throw new Error("offline"); } }, [{ ...report, run: "new" }])).rejects.toThrow("offline");
  expect(store.values.get(INDEX_KEY)).toBe(index);
  const key = store.writes[0];
  store.values.set(key, "{}");
  await expect(readSnapshot(store, "r")).rejects.toThrow("checksum");
});

test("publishing fills in the relevance of runs saved before it was measured, and an unreadable one holds nothing back", async () => {
  const store = memory();
  const answered = (run: string, startedAt: number): Report => ({ ...report, run, startedAt, corpus: "v1",
    observations: (["typeahead", "bluesky"] as const).map(provider => observation({ id: provider, run, provider, q: "nate" })) });
  await publishReports(store, [answered("old", 1), answered("lost", 2)]);
  const index = JSON.parse(store.values.get(INDEX_KEY) ?? "");
  for (const entry of index.runs) delete entry.relevance;
  store.values.set(INDEX_KEY, JSON.stringify(index));
  store.values.delete(`evaluation:run:${index.runs[0].hash}`);

  await publishReports(store, [answered("new", 3)]);
  const { runs } = await readSnapshot(store, null);
  expect(runs.map(r => r.run)).toEqual(["new", "lost", "old"]);
  expect(runs[1].relevance).toBeUndefined();
  expect(runs[2].relevance).toMatchObject({ version: RELEVANCE_VERSION, bluesky: { overlap: 100, first: 100, queries: 1 }, tern: null });
});

test("import validation rejects duplicate observations and mismatched run provenance", () => {
  const o = { id: "a", run: "different", corpus: "v1", provider: "typeahead", q: "a", category: "prefix", round: 0, startedAt: 1, finishedAt: 2, ms: 1, outcome: "ok", status: 200, actors: [], headers: {}, error: null, cooldownUntil: 0 };
  expect(reportSchema.safeParse({ ...report, observations: [o] }).success).toBe(false);
  expect(reportSchema.safeParse({ ...report, observations: [{ ...o, run: "r" }, { ...o, run: "r" }] }).success).toBe(false);
});

test("the speed week is this run and the ones up to seven days before it, and one unreadable run does not hide the rest", async () => {
  const day = 86_400_000;
  const run = (startedAt: number): Report => ({ ...report, run: `day ${startedAt / day}`, startedAt, speed: { sequence: 0, samples: [{
    provider: "typeahead", q: `day ${startedAt / day}`, ask: 1, network: "n", startedAt, finishedAt: startedAt, cooldownUntil: 0, outcome: "ok",
    measurement: "m", probe: "p", status: 200, headers: {}, error: null, ms: 1, connectMs: 1 }] } });
  const records = new Map<string, string>();
  const store = { async get(key: string) { return records.get(key) ?? null; }, async put(key: string, value: string) { records.set(key, value); } };
  const reports = [1, 2, 3, 8, 9].map(d => run(d * day));
  const runs = await publishReports(store, reports);
  const asked = async () => (await readSpeedWeek(store, reports[3], runs)).map(s => s.q);
  expect(await asked()).toEqual(["day 8", "day 3", "day 2"]);
  records.delete(reportKey(runs.find(r => r.run === "day 3")!.hash));
  expect(await asked()).toEqual(["day 8", "day 2"]);
  expect(await readSpeedWeek(store, report, runs)).toEqual([]);
});

import { afterEach, beforeEach, expect, setDefaultTimeout, setSystemTime, spyOn, test } from "bun:test";
import { writeSnapshot } from "./enrichment";
import { collectingCtx, statsRows, statsStores } from "./stats-d1-fixture";
import { recordStats, statsDb, writeStats } from "./stats-store";
import { StatsTally } from "./stats-tally";

// each test fills a workerd-backed D1, which a loaded machine makes slow
setDefaultTimeout(60_000);

// Every statistics writer goes through recordStats (after the response) or
// writeStats (the cron), and both write the D1 statistics database.

let stores: Awaited<ReturnType<typeof statsStores>>;
let logged: string[];
let log: ReturnType<typeof spyOn>;

beforeEach(async () => {
  stores = await statsStores();
  logged = [];
  log = spyOn(console, "log").mockImplementation((line: string) => { logged.push(line); });
});

afterEach(async () => {
  setSystemTime();
  log.mockRestore();
  await stores.dispose();
});

const rowsOf = async (table: string) => (await statsRows(stores.db)).find((entry) => entry.table === table)?.rows;

/** the binding, keeping the size of each batch that reaches the database */
function countingD1() {
  const calls: number[] = [];
  const counted: Pick<D1Database, "prepare" | "batch"> = {
    prepare: (sql) => stores.d1.prepare(sql),
    batch: (statements) => { calls.push(statements.length); return stores.d1.batch(statements); },
  };
  // SAFETY: the store reaches the binding only through prepare and batch.
  return { d1: counted as D1Database, calls };
}

test("a window of requests is one call to the database and the exact totals", async () => {
  const { d1, calls } = countingD1();
  const env = { STATS_DB: d1, STATS_WINDOW_MS: "0" };
  const { ctx, tasks } = collectingCtx();
  const NOW = Date.UTC(2026, 11, 14, 8, 2);
  const bucket = NOW / 300_000 - 0.4;
  setSystemTime(new Date(NOW));
  for (let i = 0; i < 300; i++) {
    const app = `app-${i % 100}.example`;
    recordStats(ctx, env, (tally, now) => tally.search(app, 0.5, i % 3 === 0 ? "cache" : "engine", now));
    recordStats(ctx, env, (tally, now) => tally.request(app, "search", i % 100 === 7 ? 503 : 200, now));
  }
  expect(tasks).toHaveLength(1);
  await Promise.all(tasks);
  expect(calls).toEqual([4]);
  expect(await rowsOf("metrics")).toEqual([{ hour: bucket, searches: 200, total_ms: 100, cache_hits: 100, cache_ms: 50 }]);
  for (const table of ["traffic_sources", "traffic_buckets", "request_buckets"]) {
    const rows = await rowsOf(table);
    expect(rows).toHaveLength(100);
    expect(rows!.every((row) => row.hits === 3)).toBe(true);
  }
  expect((await rowsOf("request_buckets"))!.filter((row) => row.status === 503)).toEqual([{ bucket, domain: "app-7.example", endpoint: "search", status: 503, hits: 3 }]);

  // the next window adds to what the store holds
  recordStats(ctx, env, (tally, now) => tally.search("app-7.example", 2, "engine", now));
  expect(tasks).toHaveLength(2);
  await Promise.all(tasks);
  expect(calls).toEqual([4, 3]);
  expect(await rowsOf("metrics")).toEqual([{ hour: bucket, searches: 201, total_ms: 102, cache_hits: 100, cache_ms: 50 }]);
  expect((await rowsOf("traffic_sources"))!.find((row) => row.domain === "app-7.example")).toEqual({ domain: "app-7.example", hits: 4 });
  expect(logged).toEqual([]);
});

test("a count is filed under the bucket it happened in, not the one it was written in", async () => {
  const env = { STATS_DB: stores.d1, STATS_WINDOW_MS: "0" };
  const { ctx, tasks } = collectingCtx();
  const edge = Date.UTC(2026, 11, 14, 8, 5);
  for (const at of [edge - 1, edge]) {
    setSystemTime(new Date(at));
    recordStats(ctx, env, (tally, now) => tally.search("plyr.fm", 1, "engine", now));
    recordStats(ctx, env, (tally, now) => tally.request("plyr.fm", "search", 200, now));
  }
  setSystemTime(new Date(edge + 400_000));
  await Promise.all(tasks);
  const bucket = edge / 300_000;
  expect(await rowsOf("metrics")).toMatchObject([{ hour: bucket - 1, searches: 1 }, { hour: bucket, searches: 1 }]);
  expect(await rowsOf("traffic_buckets")).toMatchObject([{ bucket: bucket - 1, hits: 1 }, { bucket, hits: 1 }]);
  expect(await rowsOf("request_buckets")).toMatchObject([{ bucket: bucket - 1, hits: 1 }, { bucket, hits: 1 }]);
  expect(await rowsOf("traffic_sources")).toEqual([{ domain: "plyr.fm", hits: 2 }]);
});

test("when the request holding the write dies, a later one writes its counts", async () => {
  const { d1, calls } = countingD1();
  const env = { STATS_DB: d1, STATS_WINDOW_MS: "0" };
  const count = (tally: StatsTally, now: number) => tally.request("plyr.fm", "search", 200, now);
  const start = Date.UTC(2026, 11, 14, 8, 2);
  setSystemTime(new Date(start));

  const dead = collectingCtx();
  // SAFETY: the flush ignores what setTimeout returns; this timer never fires.
  const timer = spyOn(globalThis, "setTimeout").mockImplementationOnce((() => 0) as never);
  recordStats(dead.ctx, env, count);
  timer.mockRestore();
  expect(dead.tasks).toHaveLength(1);

  const { ctx, tasks } = collectingCtx();
  setSystemTime(new Date(start + 4_999));
  recordStats(ctx, env, count);
  expect(tasks).toHaveLength(0);
  setSystemTime(new Date(start + 5_000));
  recordStats(ctx, env, count);
  expect(tasks).toHaveLength(1);
  await Promise.all(tasks);
  expect(calls).toEqual([1]);
  expect(await rowsOf("request_buckets")).toMatchObject([{ domain: "plyr.fm", hits: 3 }]);
});

test("in production the write lands well inside the 30 seconds a Worker has after its response", async () => {
  const { d1, calls } = countingD1();
  const { ctx, tasks } = collectingCtx();
  const timer = spyOn(globalThis, "setTimeout");
  recordStats(ctx, { STATS_DB: d1 }, (tally, now) => tally.request("plyr.fm", "search", 200, now));
  const waits = timer.mock.calls.map(([, ms]) => ms);
  timer.mockRestore();
  expect(waits).toEqual([10_000]);
  await Promise.all(tasks);
  expect(calls).toEqual([1]);
});

test("a flood of made-up app names does not lose the window", async () => {
  const tally = new StatsTally();
  const now = Date.UTC(2026, 11, 14, 8, 2);
  const names = 30_000;
  for (let i = 0; i < names; i++) {
    const app = String(i).padStart(64, "x");
    tally.search(app, 1, "engine", now);
    tally.request(app, "search", 429, now);
  }
  await tally.write(stores.db);
  const count = async (table: string) => (await stores.db.prepare(`SELECT count(*) AS n, sum(hits) AS hits FROM ${table}`).first<{ n: number; hits: number }>());
  for (const table of ["traffic_sources", "traffic_buckets", "request_buckets"]) expect(await count(table)).toEqual({ n: names, hits: names });
});

test("an empty tally writes nothing", async () => {
  const { d1, calls } = countingD1();
  await new StatsTally().write(statsDb({ STATS_DB: d1 }));
  expect(calls).toEqual([]);
});

test("a failed write is all or nothing, logged with what it lost, and does not reject the response's tasks", async () => {
  await stores.d1.prepare("DROP TABLE request_buckets").run();
  const { ctx, tasks } = collectingCtx();
  const env = { STATS_DB: stores.d1, STATS_WINDOW_MS: "0" };
  for (let i = 0; i < 2; i++) recordStats(ctx, env, (tally, now) => tally.request("plyr.fm", "search", 200, now));
  recordStats(ctx, env, (tally, now) => tally.search("plyr.fm", 1, "engine", now));
  expect(await Promise.all(tasks)).toEqual([undefined]);
  expect(logged.map((line) => JSON.parse(line))).toEqual([
    { event: "stats_write_failed", store: "d1", lost: { answers: 2, searches: 1 }, error: expect.stringContaining("request_buckets") },
  ]);
  expect(await stores.db.prepare("SELECT count(*) AS n FROM metrics").first<{ n: number }>()).toEqual({ n: 0 });

  // the lost counts are gone, and the next ones are written
  recordStats(ctx, env, (tally, now) => tally.search("plyr.fm", 1, "engine", now));
  await Promise.all(tasks);
  expect(await stores.db.prepare("SELECT searches FROM metrics").first<{ searches: number }>()).toEqual({ searches: 1 });
});

test("inline, a write happens once and a failure reaches the caller", async () => {
  const env = { STATS_DB: stores.d1 };
  const before = Date.now();
  await writeStats(env, async (store, now) => {
    expect(now).toBeGreaterThanOrEqual(before);
    await writeSnapshot(store, { hour: 5, total: 90, with_handles: 80, with_avatars: 70, hidden: 10 });
  });
  expect(await rowsOf("snapshots")).toEqual([{ hour: 5, total: 90, with_handles: 80, with_avatars: 70, hidden: 10 }]);
  await expect(writeStats(env, async () => { throw new Error("d1 down"); })).rejects.toThrow("d1 down");
  expect(logged).toEqual([]);
});

test("a missing binding is not silent", async () => {
  expect(() => statsDb({})).toThrow("this Worker has no STATS_DB binding");
  await expect(writeStats({}, async () => {})).rejects.toThrow("this Worker has no STATS_DB binding");

  const { ctx, tasks } = collectingCtx();
  recordStats(ctx, { STATS_WINDOW_MS: "0" }, (tally, now) => tally.request("plyr.fm", "search", 200, now));
  expect(await Promise.all(tasks)).toEqual([undefined]);
  expect(logged.map((line) => JSON.parse(line))).toEqual([
    { event: "stats_write_failed", store: "d1", lost: { answers: 1, searches: 0 }, error: "this Worker has no STATS_DB binding" },
  ]);
});

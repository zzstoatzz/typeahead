import { afterEach, expect, setSystemTime, test } from "bun:test";
import { publishReports, readSnapshot, type SnapshotStore } from "./archive";
import { GAP_MS } from "./model";
import { EvalRunner } from "./runner";
import { newRun, reservation } from "./sampling";

afterEach(() => setSystemTime());

type Asked = { target: string; locations: unknown; q: string | null; at: number };
const finished = (firstByte: number, statusCode = 200) => ({ status: "finished", results: [{
  probe: { city: "Chicago", state: "IL", network: "Comcast" },
  result: { status: "finished", statusCode, headers: { "cdn-cache": "MISS" }, timings: { dns: 5, tcp: 10, tls: 15, firstByte, download: 1 } },
}] });

function fixture(manualRequest?: string, token?: string) {
  const entries = new Map<string, unknown>();
  const records = new Map<string, string>();
  let alarm: number | null = null;
  let writesInterrupted = false;
  const state = {
    async get<T>(key: string) {
      // SAFETY: the runner is the only writer and reads each key with its own stored type.
      return structuredClone(entries.get(key)) as T | undefined;
    },
    async put<T>(key: string, value: T) {
      if (writesInterrupted) throw new Error("storage interrupted after fetch");
      entries.set(key, structuredClone(value));
    },
    async list<T>({ prefix }: { prefix: string }) {
      // SAFETY: the only listed prefix contains the runner's stored observations.
      return new Map([...entries.entries()].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b))) as Map<string, T>;
    },
    async delete(keys: string[]) { return keys.filter(key => entries.delete(key)).length; },
    async setAlarm(at: number) { alarm = at; },
    async getAlarm() { return alarm; },
  };
  const snapshots: SnapshotStore = {
    async get(key) { return records.get(key) ?? null; },
    async put(key, value) { records.set(key, value); },
  };
  let failure: Response | undefined;
  let verifyStale = false;
  let interruptAfterFetch = false;
  const samples: { host: string; at: number }[] = [];
  const asked: Asked[] = [];
  let probe: (asked: Asked) => Response = () => Response.json(finished(80));
  const request = async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === "api.globalping.io") {
      if (init?.method !== "POST") return probe(asked[Number(url.pathname.split("/").at(-1))]);
      const body = JSON.parse(String(init.body));
      asked.push({ target: body.target, locations: body.locations, q: new URLSearchParams(body.measurementOptions.request.query).get("q"), at: Date.now() });
      writesInterrupted = interruptAfterFetch;
      return Response.json({ id: String(asked.length - 1) }, { status: 202 });
    }
    const { report } = await readSnapshot(snapshots, null);
    if (url.pathname === "/eval/data.json") return Response.json(verifyStale ? null : report);
    if (url.pathname === "/eval") return new Response("/eval/data.json?run=" + encodeURIComponent(report?.run ?? ""));
    samples.push({ host: url.hostname, at: Date.now() });
    writesInterrupted = interruptAfterFetch;
    return failure ?? Response.json({ actors: [] });
  };
  let runner = new EvalRunner(state, snapshots, request, Date.now, manualRequest, token);
  return {
    snapshots, samples, asked,
    probe: (answer: (asked: Asked) => Response) => { probe = answer; },
    async finish() { for (let i = 0; alarm !== null && i < 500; i++) await this.runAlarm(); },
    fail: (response: Response) => { failure = response; },
    interrupt: (enabled: boolean) => { interruptAfterFetch = enabled; writesInterrupted = false; },
    stale: (stale: boolean) => { verifyStale = stale; },
    async bootstrap(at: number) { setSystemTime(at); await runner.wake(); },
    async runAlarm() {
      if (alarm === null) throw new Error("no alarm");
      setSystemTime(alarm);
      alarm = null;
      runner = new EvalRunner(state, snapshots, request, Date.now, manualRequest, token);
      await runner.tick();
    },
    alarm: () => alarm,
  };
}

test("the seed gates collection and a daily run survives eviction, follows the request gap, and verifies the published page", async () => {
  const f = fixture();
  const seed = newRun(Date.UTC(2026, 10, 16), "seed");
  await publishReports(f.snapshots, [seed]);
  const due = seed.startedAt + 86_400_000;
  await f.bootstrap(due - 1);
  await f.runAlarm();
  expect(f.samples).toHaveLength(0);

  await f.bootstrap(due);
  for (let i = 0; i < 61; i++) await f.runAlarm();
  expect(f.samples).toHaveLength(60);
  expect(f.samples.filter(s => s.host === "public.api.bsky.app")).toHaveLength(20);
  expect(f.samples.filter(s => s.host === "typeahead.cove.town")).toHaveLength(20);
  expect(f.samples.slice(1).every((s, i) => s.at - f.samples[i].at >= GAP_MS)).toBe(true);
  const { report, runs } = await readSnapshot(f.snapshots, null);
  expect(runs).toHaveLength(2);
  expect(report?.observations.every(o => o.outcome === "ok")).toBe(true);

  f.stale(true);
  await expect(f.runAlarm()).rejects.toThrow("latest public eval snapshot does not match");
  f.stale(false);
  await f.bootstrap(due + 20 * 60_000);
  await f.runAlarm();
  expect(f.alarm()).toBeNull();
  expect(f.samples).toHaveLength(60);
});

test("a Bluesky 429 archives the partial run and does not retry collection", async () => {
  const f = fixture();
  const seed = newRun(Date.UTC(2026, 10, 16), "seed");
  await publishReports(f.snapshots, [seed]);
  const due = seed.startedAt + 86_400_000;
  await f.bootstrap(due);
  await f.runAlarm();
  f.fail(new Response(null, { status: 429, headers: { "Retry-After": "7200" } }));
  await f.runAlarm();
  await f.runAlarm();
  await f.runAlarm();
  await f.bootstrap(due + 15 * 60_000);
  await f.runAlarm();
  expect(f.samples.map(s => s.host)).toEqual(["typeahead.waow.tech", "public.api.bsky.app"]);
  const { report } = await readSnapshot(f.snapshots, null);
  expect(report?.observations.map(o => o.status)).toEqual([200, 429]);
  expect(report?.observations.at(-1)?.cooldownUntil).toBe(due + GAP_MS + 7_200_000);
});

test("a crash after reserving an attempt never causes the query to be sent twice", async () => {
  const f = fixture();
  const seed = newRun(Date.UTC(2026, 10, 16), "seed");
  await publishReports(f.snapshots, [seed]);
  const due = seed.startedAt + 86_400_000;
  await f.bootstrap(due);
  f.interrupt(true);
  await expect(f.runAlarm()).rejects.toThrow("storage interrupted after fetch");

  f.interrupt(false);
  await f.bootstrap(due + 15 * 60_000);
  await f.runAlarm();
  await f.runAlarm();
  expect(f.samples).toHaveLength(1);
  const { report } = await readSnapshot(f.snapshots, null);
  expect(report?.observations.map(o => o.outcome)).toEqual(["pending"]);
});

test("an explicit manual request runs once before the daily gate and survives object eviction", async () => {
  const f = fixture("requested-run");
  const seed = newRun(Date.UTC(2026, 10, 16), "seed");
  for (let i = 0; i < seed.expected; i++) {
    const attempt = reservation(seed, seed.startedAt);
    if (!attempt) throw new Error("missing seed reservation");
    seed.observations.push({ ...attempt, finishedAt: seed.startedAt, ms: 1, outcome: "ok", status: 200 });
  }
  await publishReports(f.snapshots, [seed]);
  const now = seed.startedAt + 60_000;
  await f.bootstrap(now);
  for (let i = 0; i < 62; i++) await f.runAlarm();
  expect(f.samples).toHaveLength(60);
  expect((await readSnapshot(f.snapshots, null)).report?.location).toContain("Cloudflare Workers");
  await f.bootstrap(now + 3_600_000);
  await f.runAlarm();
  expect(f.samples).toHaveLength(60);
  expect(f.alarm()).toBeNull();
});

async function timedRun(f: ReturnType<typeof fixture>) {
  const seed = newRun(Date.UTC(2026, 10, 16), "seed");
  await publishReports(f.snapshots, [seed]);
  await f.bootstrap(seed.startedAt + 86_400_000);
  return seed.startedAt + 86_400_000;
}

test("home timings follow the answers: one probe per query, both asks together, the shared gap, new queries each run", async () => {
  const f = fixture(undefined, "token");
  const due = await timedRun(f);
  await f.finish();
  const { report } = await readSnapshot(f.snapshots, null);
  expect(f.asked).toHaveLength(60);
  expect(report?.speed?.samples.every(s => s.outcome === "ok" && s.ms === 81 && s.connectMs === 30)).toBe(true);
  for (let query = 0; query < 10; query++) {
    const rows = f.asked.slice(query * 6, query * 6 + 6);
    expect(new Set(rows.map(r => r.q)).size).toBe(1);
    expect(rows.slice(1).every(r => r.locations === String(query * 6))).toBe(true);
    expect([rows[0].target, rows[2].target, rows[4].target]).toEqual([rows[1].target, rows[3].target, rows[5].target]);
    expect(new Set(rows.map(r => r.target)).size).toBe(3);
  }
  expect(f.asked[0].at - f.samples[59].at).toBeGreaterThanOrEqual(GAP_MS);
  expect(f.asked.slice(1).every((s, i) => s.at - f.asked[i].at >= GAP_MS)).toBe(true);
  await f.bootstrap(due + 86_400_000);
  await f.finish();
  expect(new Set(f.asked.map(a => a.q)).size).toBe(20);
});

test("a service's 429 ends the timings, and Globalping refusing us ends them after one query", async () => {
  const limited = fixture(undefined, "token");
  await timedRun(limited);
  limited.probe(() => Response.json(finished(80, 429)));
  await limited.finish();
  expect(limited.asked).toHaveLength(1);
  expect((await readSnapshot(limited.snapshots, null)).report?.speed?.samples[0]).toMatchObject({ outcome: "failed", status: 429 });

  const down = fixture(undefined, "token");
  await timedRun(down);
  down.probe(() => new Response(null, { status: 401 }));
  await down.finish();
  expect(down.asked).toHaveLength(6);
  expect((await readSnapshot(down.snapshots, null)).report?.speed?.samples.every(s => s.outcome === "excluded")).toBe(true);
});

test("a timing interrupted before its id was saved is not asked again", async () => {
  const f = fixture(undefined, "token");
  await timedRun(f);
  for (let i = 0; i < 60; i++) await f.runAlarm();
  f.interrupt(true);
  await expect(f.runAlarm()).rejects.toThrow("storage interrupted after fetch");
  f.interrupt(false);
  await f.bootstrap(Date.now() + 15 * 60_000);
  await f.finish();
  expect(f.asked).toHaveLength(60);
  expect((await readSnapshot(f.snapshots, null)).report?.speed?.samples[0]).toMatchObject({ outcome: "excluded", ask: 1 });
});

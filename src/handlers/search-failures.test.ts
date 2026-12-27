import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { statsStores } from "../stats/stats-d1-fixture";
import type { Env } from "../types";
import { checkSearchFailures, handleSearchHealth, levelAt, type Counted } from "./search-failures";

const stores = await statsStores();
afterAll(() => stores.dispose());

const realFetch = globalThis.fetch;
const sent: { url: string; body: string }[] = [];
let claudeStatus = 200;
beforeEach(async () => {
  sent.length = 0;
  claudeStatus = 200;
  await stores.db.batch([stores.db.prepare("DELETE FROM request_buckets"), stores.db.prepare("DELETE FROM counters")]);
  const fake = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    sent.push({ url, body: String(init?.body) });
    return new Response("{}", { status: url.includes("claude") ? claudeStatus : 200 });
  };
  globalThis.fetch = Object.assign(fake, { preconnect: realFetch.preconnect });
});
afterEach(() => { globalThis.fetch = realFetch; });

// SAFETY: the check reads only these fields.
const webhookOnly = { STATS_DB: stores.d1, ALERT_WEBHOOK_URL: "https://hook.test/x" } as Env;
const withClaude: Env = { ...webhookOnly, ALERT_CLAUDE_URL: "https://claude.test/fire", ALERT_CLAUDE_TOKEN: "t" };

const START = 5_994_400;
const at = (bucket: number) => bucket * 300_000 + 60_000;
const count = (bucket: number, status: number, hits: number, endpoint = "search") =>
  stores.db.prepare("INSERT INTO request_buckets (bucket, domain, endpoint, status, hits) VALUES (?1, 'a.example', ?2, ?3, ?4)")
    .bind(bucket, endpoint, status, hits).run();

// 2026-12-27 00:35 to 02:20 UTC, when slot B's disk was slow: 5-minute buckets, answered and failed
const NIGHT: Counted[] = [[42, 0], [62, 1], [68, 1], [33, 0], [69, 0], [64, 0], [34, 0], [20, 0], [26, 0], [42, 0], [26, 0],
  [36, 0], [29, 0], [31, 4], [104, 0], [75, 0], [65, 1], [55, 0], [49, 4], [38, 0], [35, 0], [48, 6]].map(([answered, failed], i) =>
  ({ bucket: START + i, answered: answered!, failed: failed! }));

test("the night of 2026-12-26 opens at the burst, not at the single failures before it", () => {
  const levels = NIGHT.map((row) => levelAt(NIGHT, row.bucket));
  expect(levels.indexOf(1)).toBe(21);
  expect(levels.at(-1)).toBe(1);
});

test("a few failures among many searches say nothing, most searches failing is the worst level", () => {
  expect(levelAt([{ bucket: START, answered: 700, failed: 7 }], START)).toBe(0);
  expect(levelAt([{ bucket: START, answered: 3, failed: 3 }], START)).toBe(0);
  expect(levelAt([{ bucket: START, answered: 60, failed: 40 }], START)).toBe(2);
});

test("it posts once when failures start, once when they get much worse, and once when they stopped for an hour", async () => {
  await count(START, 200, 60);
  await checkSearchFailures(webhookOnly, at(START));
  expect(sent).toEqual([]);

  await count(START, 503, 6);
  for (let i = 0; i < 3; i++) await checkSearchFailures(webhookOnly, at(START) + i * 60_000);
  expect(sent.length).toBe(1);
  expect(sent[0]!.body).toContain("6 of 66 searches failed in the last 10 minutes");

  await count(START + 1, 503, 50);
  for (let i = 0; i < 3; i++) await checkSearchFailures(webhookOnly, at(START + 1) + i * 60_000);
  expect(sent.length).toBe(2);
  expect(sent[1]!.body).toContain("search is down");

  for (let b = START + 2; b < START + 40; b++) await checkSearchFailures(webhookOnly, at(b));
  expect(sent.length).toBe(3);
  expect(sent[2]!.body).toContain("work again");
});

test("rate limited searches and other endpoints do not count", async () => {
  await count(START, 429, 500);
  await count(START, 503, 50, "getProfiles");
  await checkSearchFailures(webhookOnly, at(START));
  expect(sent).toEqual([]);
});

test("an alert Claude did not take is sent again a minute later, and the all-clear goes to the webhook alone", async () => {
  await count(START, 200, 60);
  await count(START, 503, 6);
  claudeStatus = 429;
  await checkSearchFailures(withClaude, at(START));
  claudeStatus = 200;
  await checkSearchFailures(withClaude, at(START) + 60_000);
  await checkSearchFailures(withClaude, at(START) + 120_000);
  expect(sent.filter(({ url }) => url.includes("claude")).length).toBe(2);
  await checkSearchFailures(withClaude, at(START + 40));
  expect(sent.filter(({ url }) => url.includes("claude")).length).toBe(2);
  expect(sent.at(-1)!.body).toContain("work again");
});

test("the health page names the incident, and says so while an alert is still unsent", async () => {
  const healthy = await handleSearchHealth(webhookOnly);
  expect(healthy.status).toBe(200);
  expect(await healthy.json<unknown>()).toMatchObject({ state: "ok", since: null });

  const bucket = Math.floor(Date.now() / 300_000);
  await count(bucket, 503, 30);
  const down = await handleSearchHealth(webhookOnly);
  expect(down.status).toBe(503);
  const { state, since, last_10_minutes } = await down.json<{ state: string; since: number; last_10_minutes: unknown }>();
  expect([state, last_10_minutes]).toEqual(["down", { answered: 30, failed: 30 }]);
  expect(since % 300).toBe(0);
  expect((await (await handleSearchHealth(webhookOnly)).json<{ since: number }>()).since).toBe(since);
  // the page opened the incident; the next check still posts it
  expect(sent).toEqual([]);
  await checkSearchFailures(webhookOnly);
  expect(sent.length).toBe(1);
});

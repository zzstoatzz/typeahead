import { expect, test } from "bun:test";
import worker from "./index";
import type { Env } from "./types";

const V4 = "203.0.113.9";
const V6 = "2001:db8::9";
const OTHER = "198.51.100.7";

/** every limiter refuses, so no request goes past the limit under test */
async function limitedBy(path: string, headers: Record<string, string>, allowlist?: string): Promise<string[]> {
  const asked: string[] = [];
  const limiter = (name: string): RateLimit => ({ limit: async ({ key }) => { asked.push(`${name} ${key}`); return { success: false }; } });
  // SAFETY: a refused request reads only the limiters and the allowlist.
  const env = { STATS_WINDOW_MS: "0", RATE_LIMIT_ALLOWLIST: allowlist, RATE_LIMITER: limiter("everyone"), RATE_LIMITER_ALLOWED: limiter("allowed") } as Env;
  const tasks: Promise<unknown>[] = [];
  // SAFETY: the worker's fetch handler uses the context only via waitUntil here.
  const ctx = { waitUntil: (p: Promise<unknown>) => { tasks.push(p); }, passThroughOnException() {} } as ExecutionContext;
  const response = await worker.fetch(new Request(`https://typeahead.waow.tech${path}`, { headers }), env, ctx);
  expect(response.status).toBe(429);
  // The statistics tally is shared by every test file in the process: an
  // unfinished write here would swallow the counts of the files after this one.
  await Promise.all(tasks);
  return asked;
}

const SEARCH = "/xrpc/app.bsky.actor.searchActorsTypeahead?q=nate";

test.each([
  SEARCH,
  "/xrpc/tech.waow.typeahead.searchActors?q=nate",
  "/xrpc/app.bsky.actor.getProfile?actor=zzstoatzz.io",
  "/xrpc/app.bsky.actor.getProfiles?actors=zzstoatzz.io",
])("a listed address gets the higher limit: %s", async (path) => {
  for (const ip of [V4, V6]) {
    expect(await limitedBy(path, { "CF-Connecting-IP": ip }, `${V4}, ${V6}`)).toEqual([`allowed ${ip}`]);
  }
  expect(await limitedBy(path, { "CF-Connecting-IP": OTHER }, `${V4}, ${V6}`)).toEqual([`everyone ${OTHER}`]);
});

test("a header the caller sets cannot claim a listed address", async () => {
  const claims = { "X-Forwarded-For": V4, "X-Real-IP": V4, "True-Client-IP": V4, "X-Client": "stream.place" };
  expect(await limitedBy(SEARCH, { ...claims, "CF-Connecting-IP": OTHER }, V4)).toEqual([`everyone ${OTHER}`]);
});

test("part of a listed address, and an unset or empty list, get the normal limit", async () => {
  expect(await limitedBy(SEARCH, { "CF-Connecting-IP": "203.0.113.90" }, V4)).toEqual(["everyone 203.0.113.90"]);
  for (const list of [undefined, "", ","]) {
    expect(await limitedBy(SEARCH, { "CF-Connecting-IP": V4 }, list)).toEqual([`everyone ${V4}`]);
  }
});

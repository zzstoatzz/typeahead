import { afterEach, expect, setSystemTime, test } from "bun:test";
import { HINT_LIFETIME_MS, readRoute, routeHintRecord, speculativeRoute } from "./search-route";
import { readSharedHint } from "./shared-route-hint";

const current = { engine: "tantivy", origin: "https://typeahead-slot-a.fly.dev", build_id: "b1792908655-hint", format: "tantivy-0.27-f32-did-expiry-v4", admission_sha256: "a".repeat(64), binary_sha256: "c".repeat(64), retrieval_strategy: "global-merge" } as const;
const start = 2_300_000_000_000;
afterEach(() => setSystemTime());

test("a location idle for an hour can still start its next search early, but not trust the old route", async () => {
  setSystemTime(new Date(start));
  let reads = 0;
  const bucket = { async get() {
    reads++;
    const object = Response.json({ version: 1, current });
    return { size: 500, json: object.json.bind(object) };
  } };
  await readRoute(bucket, true);
  const stored = JSON.stringify(routeHintRecord());
  const cache = { match: async () => new Response(stored) };

  setSystemTime(new Date(start + 60 * 60_000));
  expect(speculativeRoute()).toEqual(current);
  expect(await readSharedHint(cache)).toEqual(current);
  expect(reads).toBe(1);
  await readRoute(bucket, true);
  expect(reads).toBe(2);

  setSystemTime(new Date(start + 60 * 60_000 + HINT_LIFETIME_MS));
  expect(speculativeRoute()).toBeUndefined();
  expect(await readSharedHint(cache)).toBeUndefined();

  // the route is module state the other transport tests share
  setSystemTime();
  await readRoute(bucket, false);
});

import { afterEach, expect, setSystemTime, test } from "bun:test";
import { currentRoute, readServingSlot } from "./search-serving-slot";
import { readRoute, type RouteBucket } from "./search-route";
import type { SearchTransportEnv } from "./search-transport-env";

const slot = { engine: "tantivy", origin: "https://typeahead-slot-b.fly.dev", build_id: "b1792908655-fixture", format: "tantivy-0.27-f32-did-expiry-v4", admission_sha256: "a".repeat(64), binary_sha256: "c".repeat(64), retrieval_strategy: "global-merge" };
const identity = { "X-Typeahead-Engine": "tantivy", "X-Typeahead-Build": slot.build_id, "X-Typeahead-Format": slot.format, "X-Typeahead-Binary-Sha256": slot.binary_sha256, "X-Typeahead-Retrieval-Strategy": slot.retrieval_strategy };
type Get = RouteBucket["get"];
// SAFETY: the caller parses the record itself.
const record = async () => ({ size: 10, json: async <T>() => JSON.parse(JSON.stringify({ version: 1, current: slot })) as T });
const env = (get: Get): SearchTransportEnv => ({ SEARCH_CONTROL: { get } });
const text = JSON.stringify;
const fresh = env(record);
const never = () => new Promise<never>(() => {});
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const answering = (answer: (url: string, init?: RequestInit) => Promise<Response>) => {
  globalThis.fetch = Object.assign((url: RequestInfo | URL, init?: RequestInit) => answer(String(url), init), { preconnect: realFetch.preconnect });
};

test("a read gives up at its deadline while the route cannot be read, and says so when it is missing", async () => {
  // Test files share the module and some run under a future clock, so it may still remember a route. Replace it with a lapsed one.
  setSystemTime(Date.now() - 5000);
  await readRoute(fresh.SEARCH_CONTROL, false);
  setSystemTime();
  const started = Date.now();
  await expect(readServingSlot("/actors?actor=a", env(never), AbortSignal.timeout(100))).rejects.toThrow();
  expect(Date.now() - started).toBeLessThan(1000);
  const missing = env(async () => null);
  expect((await readServingSlot("/actors?actor=a", missing)).status).toBe(503);
  expect((await currentRoute(missing)).status).toBe(503);
  expect(await (await currentRoute(fresh)).text()).toBe(text(slot));
});

test("a read reaches the routed slot and refuses another build", async () => {
  const asked: { url: string; health: string | null }[] = [];
  answering(async (url, init) => { asked.push({ url, health: new Headers(init?.headers).get("X-Typeahead-Routed-Health") }); return Response.json({ actors: [] }, { headers: identity }); });
  expect((await readServingSlot("/actors?actor=a&actor=b%20c", fresh)).status).toBe(200);
  expect((await readServingSlot("/health", fresh)).status).toBe(200);
  expect(asked).toEqual([{ url: `${slot.origin}/actors?actor=a&actor=b%20c`, health: null }, { url: `${slot.origin}/health`, health: "1" }]);
  answering(async () => Response.json({}, { headers: { ...identity, "X-Typeahead-Build": "b1792908600-older" } }));
  expect(await (await readServingSlot("/corpus", fresh)).text()).toBe(text({ error: "SearchBackendIdentityMismatch" }));
  answering(async () => { throw new Error("refused"); });
  expect(await (await readServingSlot("/corpus", fresh)).text()).toBe(text({ error: "SearchBackendUnavailable" }));
  answering(async () => Response.json({ error: "not ready" }, { status: 503 }));
  expect(await (await readServingSlot("/corpus", fresh)).text()).toBe(text({ error: "not ready" }));
});

import { expect, test } from "bun:test";
import { Miniflare } from "miniflare";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { TRANSPORT_ORIGIN } from "./search-serving-slot";

const slot = { engine: "tantivy", origin: "https://typeahead-slot-a.fly.dev", build_id: "b1792908655-fixture", format: "tantivy-0.27-f32-did-expiry-v4", admission_sha256: "a".repeat(64), binary_sha256: "c".repeat(64), retrieval_strategy: "global-merge" };

test("the public Worker finds the slot itself, stops a stalled ask and answers in time when the route cannot be read", async () => {
  const directory = await mkdtemp(join(tmpdir(), "typeahead-serving-slot-"));
  const entry = join(directory, "worker.ts");
  await writeFile(entry, `import {handleSearch} from ${JSON.stringify(new URL("../handlers/search.ts", import.meta.url).pathname)};
let hung=false;const never=()=>new Promise(()=>{});
export default {async fetch(r,env,ctx){if(new URL(r.url).pathname==='/__fixture/hang'){hung=true;return new Response('ok')}
const source={current:async()=>hung?never():{route:${JSON.stringify(slot)},validatedAt:Date.now()}};
return handleSearch(r,{...env,SEARCH_CONTROL:{get:never},ROUTE_AUTHORITY:{idFromName:n=>n,get:()=>source},
SEARCH_TRANSPORT:{fetch(){throw new Error('no second Worker')}}},ctx)}}`);
  const built = await Bun.build({ entrypoints: [entry], target: "browser" });
  if (!built.success) throw new Error(built.logs.join("\n"));
  const asks: { q: string | null; id: string | undefined; closed: boolean }[] = [];
  const backend = createServer((request, response) => {
    const q = new URL(request.url ?? "/", slot.origin).searchParams.get("q");
    const ask = { q, id: request.headers["x-typeahead-request-id"]?.toString(), closed: false };
    asks.push(ask);
    response.on("close", () => { ask.closed = !response.writableEnded; });
    if (q === "stall" && asks.filter(other => other.q === q).length === 1) return;
    if (q === "refused") { response.statusCode = 503; response.end(JSON.stringify({ error: "SearchBusy" })); return; }
    for (const [name, value] of [["Engine", "tantivy"], ["Build", q === "other-build" ? "b1792908600-older" : slot.build_id], ["Format", slot.format], ["Binary-Sha256", slot.binary_sha256], ["Retrieval-Strategy", slot.retrieval_strategy]]) response.setHeader(`X-Typeahead-${name}`, value);
    response.setHeader("Content-Type", "application/json");
    response.setHeader("Server-Timing", "search;dur=2");
    response.end(JSON.stringify({ actors: [{ did: "did:plc:fixture", handle: "fixture.test" }] }));
  });
  await new Promise<void>(resolve => backend.listen(0, "127.0.0.1", resolve));
  const { port } = z.object({ port: z.number() }).parse(backend.address());
  const mf = new Miniflare({ modules: true, script: await built.outputs[0].text(), compatibilityDate: "2024-12-01", compatibilityFlags: ["nodejs_compat"], d1Databases: ["STATS_DB"],
    bindings: { SEARCH_BACKEND_URL: TRANSPORT_ORIGIN, STATS_WINDOW_MS: "0" },
    outboundService: { external: { address: `127.0.0.1:${port}`, http: {} } } });
  try {
    const request = async (q: string) => {
      const started = Date.now();
      const response = await mf.dispatchFetch(`https://public.test/xrpc/tech.waow.typeahead.searchActors?q=${q}`, { headers: { "X-Typeahead-Request-Id": "caller" } });
      return { status: response.status, timing: response.headers.get("Server-Timing"), body: await response.json(), ms: Date.now() - started, asks: asks.filter(ask => ask.q === q) };
    };
    const plain = await request("plain");
    expect(plain).toMatchObject({ status: 200, body: { actors: [{ did: "did:plc:fixture" }] }, asks: [{ id: undefined }] });
    for (const part of ["transport_route;dur=", "transport_origin_headers;dur=", "engine;dur=2"]) expect(plain.timing).toContain(part);
    const stall = await request("stall");
    expect(stall.status).toBe(200);
    expect(stall.ms).toBeLessThan(2900);
    expect(stall.asks).toHaveLength(2);
    for (let attempt = 0; attempt < 50 && !stall.asks[0].closed; attempt++) await Bun.sleep(20);
    expect(stall.asks[0].closed).toBe(true);
    // after the stall: a refusal spends the second asks
    expect(await request("other-build")).toMatchObject({ status: 503, body: { cause: "SearchBackendIdentityMismatch" } });
    expect(await request("refused")).toMatchObject({ status: 503, body: { cause: "SearchBusy" } });
    await (await mf.dispatchFetch("https://public.test/__fixture/hang")).text();
    await Bun.sleep(1100);
    const hung = await request("route-hung");
    expect(hung).toMatchObject({ status: 503, body: { cause: "SearchTimeout" } });
    expect(hung.ms).toBeGreaterThan(2500);
    expect(hung.ms).toBeLessThan(3800);
  } finally { await mf.dispose(); backend.closeAllConnections(); backend.close(); await rm(directory, { recursive: true, force: true }); }
}, 30000);

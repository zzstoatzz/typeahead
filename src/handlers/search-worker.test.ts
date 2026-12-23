import { expect, test } from "bun:test";
import { Miniflare } from "miniflare";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { z } from "zod";

const Refusal = z.object({
  event: z.literal("search_response_timing"), status: z.literal(503), error: z.string(), scoped: z.boolean(),
  ingress_colo: z.string(), search_ms: z.number(), attempts: z.number(),
  tries: z.array(z.object({ ms: z.number(), status: z.number().nullable(), error: z.string().nullable(), fly_request_id: z.string().nullable() })),
}).passthrough();

test("workerd search forwards acknowledged scopes, separates edge cache and answers its own failures", async () => {
  const directory = await mkdtemp(join(tmpdir(), "typeahead-search-contract-"));
  const entry = join(directory, "worker.ts");
  const owner = new URL("./search.ts", import.meta.url).pathname;
  await writeFile(entry, `import {handleSearch} from ${JSON.stringify(owner)}; export default {fetch(r,env,ctx){return handleSearch(r,env,ctx)}}`);
  const built = await Bun.build({ entrypoints: [entry], target: "browser" });
  if (!built.success) throw new Error(built.logs.join("\n"));
  const lines: string[] = [];
  const mf = new Miniflare({ handleRuntimeStdio(stdout: Readable, stderr: Readable) {
    createInterface(stdout).on("line", line => lines.push(line));
    createInterface(stderr).on("line", line => lines.push(line));
  }, workers: [
    { name: "public", modules: true, script: await built.outputs[0].text(), compatibilityDate: "2026-10-29", d1Databases: ["STATS_DB"], bindings: { SEARCH_BACKEND_URL: "https://backend.test", STATS_WINDOW_MS: "0" }, serviceBindings: { SEARCH_TRANSPORT: "engine" }, outboundService: "bluesky" },
    { name: "engine", modules: true, script: `let calls=0,flaky=0;export default {async fetch(r){calls++;const p=new URL(r.url).searchParams;const q=p.get('q');if(q==='slow')await new Promise(resolve=>setTimeout(resolve,10000));if(q==='flaky'&&flaky++===0)return Response.json({error:'down'},{status:503});if(q==='bad')return Response.json({error:'internal details not public'},{status:400});if(q==='leaky')return Response.json({error:'panicked at src/engine.rs:12 /data/secret'},{status:500});if(q==='down')return Response.json({error:'SearchBudgetExceeded'},{status:503,headers:{'fly-request-id':'FLY'+calls+'-ewr'}});if(q==='empty')return Response.json({actors:[]});if(q==='identity')return Response.json({actors:[{did:'did:plc:invalid',handle:'handle.invalid'},{did:'did:plc:visible',handle:'visible.test'}]});if(q==='broken')return new Response('badjson');if(q==='missing')return Response.json({error:'not-an-actors-envelope'});if(q==='duplicate')return Response.json({actors:[{did:'did:plc:duplicate',handle:'a.test'},{did:'did:plc:duplicate',handle:'b.test'}]});const h=new Headers({'Content-Type':'application/json','Server-Timing':'engine;dur=1.25, transport_total;dur=4, transport_route;dur=2, secret;dur=9'});if(q!=='legacy'){if(p.has('pds'))h.set('X-Typeahead-Pds',p.get('pds'));if(p.has('prefer_pds')){h.set('X-Typeahead-Prefer-Pds',p.get('prefer_pds'));h.set('X-Typeahead-Preference',p.get('preference'));if(p.has('boost')){const b=new DataView(new ArrayBuffer(4));b.setFloat32(0,Number(p.get('boost')));h.set('X-Typeahead-Boost',q==='badack'?'00000000':b.getUint32(0).toString(16).padStart(8,'0'));}}}return new Response(JSON.stringify({actors:[{did:'did:plc:fixture',handle:'fixture.test',displayName:JSON.stringify({q,limit:p.get('limit'),pds:p.get('pds'),preferred:p.get('prefer_pds'),mode:p.get('preference'),boost:p.get('boost'),calls})}]}),{headers:h});}}` },
    { name: "bluesky", modules: true, script: `export default {fetch(r){return Response.json({actors:[{did:'did:plc:fallback',handle:'fallback.test'}]});}}` },
  ] });
  try {
    const db = await mf.getD1Database("STATS_DB");
    await db.exec("CREATE TABLE latency_bands(hour INTEGER, band INTEGER, hits INTEGER DEFAULT 0, PRIMARY KEY(hour,band)); CREATE TABLE metrics(hour INTEGER PRIMARY KEY, searches INTEGER DEFAULT 0,total_ms REAL DEFAULT 0,cache_hits INTEGER DEFAULT 0,cache_ms REAL DEFAULT 0); CREATE TABLE traffic_sources(domain TEXT PRIMARY KEY,hits INTEGER); CREATE TABLE traffic_buckets(bucket INTEGER,domain TEXT,hits INTEGER,PRIMARY KEY(bucket,domain));");
    const request = (query: string) => mf.dispatchFetch(`https://public.test/xrpc/tech.waow.typeahead.searchActors?${query}`);
    for (const query of ["q=x&limit=0", "q=x&limit=101", "q=x&limit=10x", "q=x&boost=10", "q=x&prefer_pds=acme.test&preference=oops", "q=x&prefer_pds=acme.test&boost=-1"]) expect((await request(query)).status).toBe(400);
    for (const query of ["q=legacy&pds=acme.test", "q=legacy&prefer_pds=acme.test", "q=badack&prefer_pds=acme.test&boost=100"]) {
      const response = await request(query); expect(response.status).toBe(503); expect(await response.json()).toMatchObject({ error: "PdsScopeUnavailable" });
    }
    const fixtureEnvelope = z.object({ actors: z.array(z.object({ did: z.string(), handle: z.string(), displayName: z.string() })) });
    const failures = { down: "SearchBudgetExceeded", leaky: "SearchBackendError", broken: "InvalidBackendResponse", missing: "InvalidBackendResponse", duplicate: "InvalidBackendResponse", slow: "SearchTimeout" };
    for (const [q, cause] of Object.entries(failures)) {
      const started = Date.now();
      const response = await request(`q=${q}`); expect(response.status).toBe(503);
      expect(Date.now() - started).toBeLessThan(4000);
      expect(response.headers.get("X-Typeahead-Engine")).toBeNull();
      expect(response.headers.get("X-Typeahead-Failover")).toBeNull();
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({ error: "SearchUnavailable", message: "Search is unavailable", cause });
    }
    const refusals = () => lines.flatMap(line => {
      try { const parsed = Refusal.safeParse(JSON.parse(line)); return parsed.success ? [parsed.data] : []; }
      catch { return []; }
    });
    const expected = 3 + Object.keys(failures).length;
    for (let attempt = 0; attempt < 100 && refusals().length < expected; attempt++) await Bun.sleep(20);
    expect(refusals()).toHaveLength(expected);
    const recorded = (error: string) => refusals().find(refusal => refusal.error === error)!;
    expect(refusals().slice(0, 3).map(refusal => [refusal.error, refusal.scoped, refusal.tries.length])).toEqual(Array(3).fill(["PdsScopeNotAcknowledged", true, 1]));
    expect(recorded("SearchBudgetExceeded").attempts).toBe(3);
    for (const tried of recorded("SearchBudgetExceeded").tries) expect(tried).toMatchObject({ status: 503, error: "SearchBudgetExceeded", fly_request_id: expect.stringMatching(/^FLY\d+-ewr$/) });
    expect(recorded("SearchTimeout").tries).toMatchObject([{ status: null, error: "SearchTimeout", fly_request_id: null }]);
    expect(recorded("SearchTimeout").tries[0].ms).toBeGreaterThan(2900);
    expect(recorded("InvalidBackendResponse").tries).toMatchObject([{ status: 200, error: null }]);
    // the queries are in none of them
    for (const refusal of refusals()) expect(JSON.stringify(refusal)).not.toMatch(/leaky|badack|legacy|acme|panicked/);
    const scopedFailure = await request("q=down&pds=acme.test");
    expect(scopedFailure.status).toBe(503);
    expect(await scopedFailure.json()).toMatchObject({ error: "PdsScopeUnavailable" });
    const retried = await request("q=flaky");
    expect(retried.status).toBe(200);
    expect(retried.headers.get("X-Typeahead-Failover")).toBeNull();
    expect(JSON.parse(fixtureEnvelope.parse(await retried.json()).actors[0].displayName)).toMatchObject({ q: "flaky" });
    const recovered = await request("q=recovered");
    expect(recovered.status).toBe(200);
    expect(recovered.headers.get("X-Typeahead-Failover")).toBeNull();
    expect(await recovered.json()).toMatchObject({ actors: [{ handle: "fixture.test" }] });
    const empty = await request("q=empty"); expect(empty.status).toBe(200); expect(await empty.json()).toEqual({ actors: [] });
    const identity = await request("q=identity"); expect(identity.status).toBe(200); expect(await identity.json()).toEqual({ actors: [{ did: "did:plc:visible", handle: "visible.test" }] });
    const bad = await request("q=bad"); expect(bad.status).toBe(400); expect(await bad.text()).not.toContain("internal details");
    const queries = ["q=cache", "q=cache&pds=acme.test", "q=cache&prefer_pds=acme.test", "q=cache&prefer_pds=acme.test&boost=100", "q=cache&prefer_pds=acme.test&boost=200", "q=cache&limit=25"];
    const answers = [];
    for (const query of queries) {
      const response = await request(query); expect(response.status).toBe(200);
      expect(response.headers.get("Server-Timing")).toContain("engine;dur=1.25");
      expect(response.headers.get("Server-Timing")).toContain("transport_total;dur=4");
      expect(response.headers.get("Server-Timing")).not.toContain("secret");
      const answer = fixtureEnvelope.parse(await response.json()); answers.push(answer);
    }
    expect(new Set(answers.map(answer => answer.actors[0].displayName)).size).toBe(queries.length);
    const boost = JSON.parse(answers[3].actors[0].displayName);
    expect(boost).toMatchObject({ preferred: "acme.test", mode: "boost", boost: "100", limit: "10" });
    let cached;
    for (let attempt = 0; attempt < 10; attempt++) {
      const response = await request("q=cache&prefer_pds=HTTP%3A%2F%2FACME.TEST.%2F&preference=boost&boost=1e2");
      cached = await response.json();
      if (response.headers.get("Server-Timing")?.includes('desc="hit"')) { expect(response.headers.get("Server-Timing")).not.toContain('engine;'); break; }
      await Bun.sleep(10);
    }
    expect(cached).toEqual(answers[3]);
    const alias = await mf.dispatchFetch("https://public.test/xrpc/app.bsky.actor.searchActorsTypeahead?q=cache&prefer_pds=acme.test&boost=100");
    expect(await alias.json()).toEqual(answers[3]);
    // every search the counter takes is also counted for the app that sent it
    expect(await (await request("q=__")).json()).toEqual({ actors: [] });
    const counted = async () => {
      const searches = await db.prepare("SELECT coalesce(sum(searches), 0) + coalesce(sum(cache_hits), 0) AS n, coalesce(sum(cache_hits), 0) AS hits FROM metrics").first<{ n: number; hits: number }>();
      const attributed = await db.prepare("SELECT coalesce(sum(hits), 0) AS n FROM traffic_sources").first<{ n: number }>();
      return { searches: searches!.n, cacheHits: searches!.hits, attributed: attributed!.n };
    };
    let totals = await counted();
    for (let attempt = 0; attempt < 50 && totals.searches !== totals.attributed; attempt++) { await Bun.sleep(20); totals = await counted(); }
    expect(totals.cacheHits).toBeGreaterThan(0);
    // the search that ran out its 3 s budget is in the time spent
    expect((await db.prepare("SELECT sum(total_ms) AS ms FROM metrics").first<{ ms: number }>())!.ms).toBeGreaterThan(2500);
    expect(totals.attributed).toBe(totals.searches);
  } finally { await mf.dispose(); await rm(directory, { recursive: true, force: true }); }
}, 30000);

test("a stalled connection is left for another one inside the budget", async () => {
  const directory = await mkdtemp(join(tmpdir(), "typeahead-search-stall-"));
  const entry = join(directory, "worker.ts");
  const owner = new URL("./search.ts", import.meta.url).pathname;
  await writeFile(entry, `import {handleSearch} from ${JSON.stringify(owner)}; export default {fetch(r,env,ctx){return handleSearch(r,env,ctx)}}`);
  const built = await Bun.build({ entrypoints: [entry], target: "browser" });
  if (!built.success) throw new Error(built.logs.join("\n"));
  const asks: { q: string | null; port: number | undefined; closed: boolean }[] = [];
  let stalled: number | undefined;
  const backend = createServer((request, response) => {
    const q = new URL(request.url ?? "/", "http://backend.test").searchParams.get("q");
    const ask = { q, port: request.socket.remotePort, closed: false };
    asks.push(ask);
    response.on("close", () => { ask.closed = !response.writableEnded; });
    if (q === "stall") stalled ??= ask.port;
    if (ask.port === stalled) return;
    setTimeout(() => {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ actors: [{ did: "did:plc:fixture", handle: "fixture.test" }] }));
    }, q === "slow" ? 2300 : 0);
  });
  await new Promise<void>(resolve => backend.listen(0, "127.0.0.1", resolve));
  const address = z.object({ port: z.number() }).parse(backend.address());
  const mf = new Miniflare({ modules: true, script: await built.outputs[0].text(), compatibilityDate: "2026-10-29", d1Databases: ["STATS_DB"], bindings: { SEARCH_BACKEND_URL: `http://127.0.0.1:${address.port}`, STATS_WINDOW_MS: "0" } });
  try {
    const request = async (q: string) => {
      const started = Date.now();
      const response = await mf.dispatchFetch(`https://public.test/xrpc/tech.waow.typeahead.searchActors?q=${q}`);
      await response.text();
      return { status: response.status, ms: Date.now() - started, asks: asks.filter(ask => ask.q === q) };
    };
    const warm = await request("warm");
    expect(warm).toMatchObject({ status: 200, asks: [{ q: "warm" }] });
    const stall = await request("stall");
    expect(stall.status).toBe(200);
    expect(stall.ms).toBeLessThan(2900);
    expect(stall.asks.map(ask => ask.port === stalled)).toEqual([true, false]);
    // the first ask went out on the connection kept open from the search before
    expect(stalled).toBe(warm.asks[0].port);
    for (let attempt = 0; attempt < 50 && !stall.asks[0].closed; attempt++) await Bun.sleep(20);
    expect(stall.asks[0].closed).toBe(true);
    const slow = await request("slow");
    expect(slow.status).toBe(200);
    expect(slow.ms).toBeLessThan(2900);
    expect(slow.asks).toHaveLength(2);
  } finally { await mf.dispose(); backend.closeAllConnections(); backend.close(); await rm(directory, { recursive: true, force: true }); }
}, 30000);

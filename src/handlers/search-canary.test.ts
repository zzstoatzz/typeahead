import { expect, test } from "bun:test";
import { Miniflare } from "miniflare";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selected } from "./search-canary";

test("only five percent selected", () => {
  expect(Array.from({length: 1000}, (_, i) => selected(i / 1000)).filter(Boolean)).toHaveLength(50);
});

test("origin canary isolates the cache, enforces policy and falls back to the routed slot", async () => {
  const dir = await mkdtemp(join(tmpdir(), "canary-"));
  const entry = join(dir, "worker.ts");
  const slot = { engine: "tantivy", origin: "https://typeahead-slot-a.fly.dev", build_id: "b1792908655-fixture", format: "tantivy-0.27-f32-did-expiry-v4", admission_sha256: "a".repeat(64), binary_sha256: "c".repeat(64), retrieval_strategy: "global-merge" };
  await writeFile(entry, `import {handleSearch} from ${JSON.stringify(new URL("./search.ts", import.meta.url).pathname)};
  const source={current:async()=>({route:${JSON.stringify(slot)},validatedAt:Date.now()})};
  export default {fetch(r,env,ctx){
    Math.random=()=>r.headers.has('control')?0.9:0.01;
    const results=[{name:'generation',value:4720771491211528},{name:'policy_revision',value:r.headers.has('drift')?189:188}];
    return handleSearch(r,{...env,SEARCH_CANARY:'hel-1',KV:{get:async key=>key==='search-probe-v1'?'3138bb9bc78df27c473ecfd1410f7bd45ebac1f59cf3ff9cfe4db77aab7aedd3':r.headers.has('off')?null:'hel-1'},
      CONTROL_DB:{prepare:()=>({all:async()=>({results})})},SEARCH_CONTROL:{},ROUTE_AUTHORITY:{idFromName:n=>n,get:()=>source}},ctx)
  }}`);
  const build = await Bun.build({ entrypoints: [entry], target: "browser" });
  if (!build.success) throw Error(build.logs.join("\n"));
  const mf = new Miniflare({workers: [
    {name:"app", modules:true, script:await build.outputs[0].text(),compatibilityDate:"2026-10-29",outboundService:"origins",d1Databases:["STATS_DB"]},
    {name:"origins",modules:true,script:`export default {async fetch(r){
      const u=new URL(r.url),q=u.searchParams.get('q'),hel=u.hostname==='new-typeahead.waow.tech';
      if (hel && (r.headers.has('authorization') || r.headers.has('cookie') || u.searchParams.has('followersOf')))return new Response(null,{status:403});
      if(hel&&q==='delay')await new Promise(resolve=>setTimeout(resolve,1100));
      if(hel&&q==='busy')return new Response(null,{status:503});
      if(hel&&q==='bad')return Response.json({actors:[{}]});
      const headers=hel?(q==='stale'?{}:{'X-Typeahead-Canary':'hel-1'}):{
        'X-Typeahead-Engine':'tantivy','X-Typeahead-Build':'${slot.build_id}','X-Typeahead-Format':'${slot.format}',
        'X-Typeahead-Binary-Sha256':'${slot.binary_sha256}','X-Typeahead-Retrieval-Strategy':'global-merge'};
      if(!hel&&u.searchParams.has('pds'))headers['X-Typeahead-Pds']=u.searchParams.get('pds');
      return Response.json({actors:[{did:'did:plc:fixture',handle:hel?'hel.test':'fly.test'}]},{headers})
    }}`},
  ]});
  try {
    const check = async (q: string, expected: string, headers: Record<string,string> = {}) => {
      const r = await mf.dispatchFetch("https://public.test/xrpc/tech.waow.typeahead.searchActors?q="+q, {headers:{authorization:"fixture",cookie:"fixture",...headers}});
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({actors:[{did:"did:plc:fixture",handle:expected+".test"}]});
    };
    const probe = { control: "1", off: "1", "X-Client": "typeahead-ops", Authorization: "TypeaheadProbe " + "1".repeat(64) };
    await check("unauthorized", "fly", { ...probe, Authorization: "TypeaheadProbe " + "2".repeat(64) });
    await check("normal", "fly", { ...probe, "X-Client": "ordinary" });
    const trial = await mf.dispatchFetch("https://public.test/xrpc/tech.waow.typeahead.searchActors?q=trial", { headers: probe });
    expect(trial.headers.get("Server-Timing")).toContain('probe;desc="ok"');
    expect(trial.headers.get("Server-Timing")).toContain('probe_d1;dur=');
    expect(trial.headers.get("Server-Timing")).toContain('probe_headers;dur=');
    expect(await trial.json()).toEqual({actors:[{did:"did:plc:fixture",handle:"hel.test"}]});
    await check("trial", "fly", {off:"1"});
    const refusal = await mf.dispatchFetch("https://public.test/xrpc/tech.waow.typeahead.searchActors?q=busy", {headers:probe});
    expect(refusal.headers.get("Server-Timing")).toContain('probe;desc="http_503"');
    expect(await refusal.json()).toEqual({actors:[{did:"did:plc:fixture",handle:"fly.test"}]});
    await check("hello&followersOf=ignored", "hel");
    await check("hello", "fly", {control:"1"});
    await check("disabled", "fly", {off:"1"});
    await check("changed", "fly", {drift:"1"});
    for (const q of ["busy","stale","bad","delay","scope&pds=example.test"]) await check(q,"fly");
  } finally {
    await mf.dispose();
    await rm(dir,{recursive:true});
  }
});

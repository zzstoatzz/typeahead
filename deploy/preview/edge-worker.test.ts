import { expect, test } from "bun:test";
import { Miniflare } from "miniflare";
import { paths } from "./edge";

test("workerd enforces the two quotas before dispatching the four XRPC reads", async () => {
  // Miniflare resets all keys at the wall-clock minute boundary.
  const left = 60000 - (Date.now() % 60000);
  if (left < 5000) await Bun.sleep(left + 20);
  const built = await Bun.build({
    entrypoints: [import.meta.dir + "/edge-worker.ts"],
    target: "browser",
    external: ["cloudflare:workers"],
  });
  if (!built.success) throw Error(built.logs.join("\n"));
  const secret = "ab".repeat(32);
  const mf = new Miniflare({
    workers: [
      {
        name: "edge",
        modules: true,
        script: await built.outputs[0].text(),
        compatibilityDate: "2024-12-01",
        compatibilityFlags: ["nodejs_compat"],
        bindings: {
          RATE_LIMIT_ALLOWLIST: " 2001:db8::1 ",
          API_INGRESS_SECRET: secret,
          API_INGRESS_ORIGIN: "https://private.invalid",
          SERVICE_DID: "did:plc:fixture",
        },
        ratelimits: {
          RATE_LIMITER: { simple: { limit: 60, period: 60 } },
          RATE_LIMITER_ALLOWED: { simple: { limit: 1200, period: 60 } },
        },
        outboundService: "origin",
      },
      {
        name: "origin",
        modules: true,
        script: `let n=0;
      export default { async fetch(r) {
        const u=new URL(r.url);
        if(u.origin!=="https://private.invalid" ||
          r.headers.get("authorization")!=="Bearer ${secret}" ||
          r.headers.has("cookie")) return new Response(null,{status:403});
        if(u.pathname==="/.well-known/atproto-did") return new Response("did:plc:helsinki");
        if(u.pathname==="/first") return new Response(null,{status:302,headers:{location:"/first/a"}});
        if(u.pathname==="/request-indexing") return Response.json([r.method,u.search,await r.text()]);
        if(u.searchParams.has("redirect")) return Response.redirect("https://example.invalid");
        return Response.json([++n,u.pathname,u.search,r.headers.get("x-typeahead-client-ip")]);
      }}`,
      },
    ],
  });
  try {
    const get = (path: string, ip: string, method = "GET") =>
      mf.dispatchFetch("https://public.invalid" + path, {
        method,
        headers: {
          "cf-connecting-ip": ip,
          "x-typeahead-client-ip": "2001:db8::1",
          authorization: "Bearer fake",
          cookie: "test=1",
        },
      });
    const normal = "192.0.2.1";
    const options = await get(paths[0], normal, "OPTIONS");
    expect(options.status).toBe(204);
    expect(options.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await (await get("/.well-known/atproto-did", normal)).text()).toBe(
      "did:plc:helsinki",
    );
    expect((await get("/admin/domain-block", normal, "POST")).status).toBe(404);
    const write = await mf.dispatchFetch(
      "https://public.invalid/request-indexing?handle=example.test",
      {
        method: "POST",
        headers: { "cf-connecting-ip": normal, authorization: "Bearer fake" },
        body: "discard",
      },
    );
    expect(await write.json()).toEqual(["POST", "?handle=example.test", ""]);
    const first = await mf.dispatchFetch("https://public.invalid/first?q=a", {
      redirect: "manual",
      headers: { "cf-connecting-ip": normal },
    });
    expect(first.status).toBe(302);
    expect(first.headers.get("location")).toBe("/first/a");
    let total = 0;
    for (const [ip, limit] of [
      [normal, 60],
      ["2001:db8::1", 1200],
    ] as const) {
      for (let i = 0; i < limit; i++) {
        const path = paths[i % paths.length];
        const query =
          i % 4 < 2 ? "?q=as&followersOf=example.test" : "?actor=example.test";
        const r = await get(path + query, ip);
        expect(r.status).toBe(200);
        expect(await r.json()).toEqual([++total, path, query, ip]);
      }
      const denied = await get(paths[0], ip);
      expect(denied.status).toBe(429);
      expect(denied.headers.get("retry-after")).toBe("60");
      await denied.text();
    }
    const redirect = await get(paths[1] + "?redirect=1", "192.0.2.2");
    expect(redirect.status).toBe(503);
    expect(redirect.headers.has("location")).toBe(false);
    await redirect.text();
  } finally {
    await mf.dispose();
  }
}, 20000);

import { cursorResponse, hourlyDue } from "./cursor";
import { reference } from "./reference";
import { operatorRoute, publicPath, paths, searchPaths, validSecret } from "./edge";
import { admittedRead } from "./ingress";
import { sourceIcon } from "./icon";
import { limiter, apiLimits, reserveScope, scopeSlots } from "./limits";
import { rateLimited } from "../../src/utils";
import { localSlot } from "./local-slot";
import { serviceDid } from "./identity";
import { followCheck, serveMembership } from "./membership";
import { assess, PolicyGate } from "./admission";
import renderer from "../../src/image-renderer/image-renderer";
import worker from "../../src/index";
import { slotProfiles } from "../../src/handlers/profiles";
import { controlDb, policySnapshot } from "../../src/control/control-store";
import {
  handleSlotPolicy,
  handleSlotIndexRequests,
} from "../../src/handlers/slot-control";
import { recordSnapshot, recordExclusions } from "../../src/stats/corpus";
import { endpointLabel, trafficDomain } from "../../src/stats/metrics";
import { recordStats, statsDb } from "../../src/stats/stats-store";
import { materializeStats } from "../../src/stats/enrichment";
import { operations } from "./operations";
import { checkState } from "./state";
import { database } from "./db";
import site from "./site.json";
import {
  unlinkSync,
  chmodSync,
  existsSync,
  renameSync,
  readdirSync,
} from "node:fs";
const dir = process.env.STATE || "/var/lib/ta66web",
  base = "http://127.0.0.1:18880",
  graph = "http://127.0.0.1:17300";
const host = new URL(site.origin).hostname;
const html = await Bun.file(import.meta.dir + "/index.html").text();
checkState(dir);
for (const file of readdirSync(dir + "/scope"))
  if (/^[0-9a-f]{32}$/.test(file)) unlinkSync(dir + "/scope/" + file);
const stats = database(dir, "stats"),
  control = database(dir, "control");
if (!process.env.ADMIN_SECRET || !process.env.SLOT_CONTROL_SECRET)
  throw Error("missing credentials");
if (!(await control.KV.get("seeded"))) {
  const [meta, overrides, domains] = await Bun.file(
    dir + "/initial.json",
  ).json();
  const revision = meta.find((m) => m.name === "policy_revision").value;
  control.db.transaction(() => {
    for (const o of overrides)
      control.db.run(
        "INSERT INTO mod_overrides(did,action,updated_at) VALUES(?,?,?)",
        o.did,
        o.action,
        o.updated_at,
      );
    for (const o of domains)
      control.db.run(
        "INSERT INTO blocked_domains(domain,updated_at) VALUES(?,?)",
        o.domain,
        o.updated_at,
      );
    control.db.run(
      "UPDATE control_meta SET value=? WHERE name='policy_revision'",
      revision,
    );
    control.db.run("INSERT INTO kv VALUES('seeded','1')");
  })();
}
// A restart must never re-import the original policy after local edits.
if (existsSync(dir + "/initial.json"))
  renameSync(dir + "/initial.json", dir + "/initial.used");
const ctx = {
  waitUntil(p: Promise<unknown>) {
    p.catch((e) => console.error("background", e.message));
  },
};
globalThis.caches = {
  default: { match: async () => undefined, put: async () => {} },
};
const env: any = {
  SERVICE_DID: serviceDid(site.origin, site.identity),
  STATS_DB: stats,
  CONTROL_DB: control,
  KV: stats.KV,
  STATS_WINDOW_MS: "500",
  GATEWAY_COUNTS_REQUESTS: true,
  ADMIN_SECRET: process.env.ADMIN_SECRET,
  SLOT_CONTROL_SECRET: process.env.SLOT_CONTROL_SECRET,
  SEARCH_BACKEND_URL: base,
  SEARCH_BACKEND: localSlot(base, () => ready()),
  ...apiLimits(process.env.RATE_LIMIT_ALLOWLIST),
  PDS_UI_ENABLED: "1",
};
env.IMAGE_RENDERER = { fetch: (r: Request) => renderer.fetch(r, env) };
const gate = new PolicyGate();
const admin = dir + "/admin.sock";
try {
  unlinkSync(admin);
} catch (e) {
  if (e.code !== "ENOENT") throw e;
}
function moderate(r: Request, privateSocket: boolean) {
  if (!operatorRoute(r.method, new URL(r.url).pathname))
    return fail("NotFound", 404);
  // Do not invalidate live reads for a rejected credential.
  if (r.headers.get("authorization") !== "Bearer " + env.ADMIN_SECRET)
    return fail("unauthorized", 401);
  if (new URL(r.url).pathname === "/admin/cursor")
    return cursorResponse(
      () => json("http://127.0.0.1:18882/health"),
      () => stats.KV.get("cron_last_attempt"),
    );
  const invoke = () => worker.fetch(
    r,
    privateSocket ? { ...env, GATEWAY_COUNTS_REQUESTS: undefined } : env,
    ctx,
  );
  return r.method === "GET" ? invoke() : gate.write(invoke);
}
Bun.serve({
  unix: admin,
  maxRequestBodySize: 16384,
  fetch: (r) => moderate(r, true),
});
chmodSync(admin, 0o600);
const socket = dir + "/control/slot.sock";
try {
  unlinkSync(socket);
} catch (e) {
  if (e.code !== "ENOENT") throw e;
}
Bun.serve({
  unix: socket,
  fetch(r) {
    const path = new URL(r.url).pathname;
    if (path === "/slot/control/policy") return handleSlotPolicy(r, env);
    if (path === "/slot/control/index-requests")
      return handleSlotIndexRequests(r, env);
    return new Response("", { status: 404 });
  },
});
chmodSync(socket, 0o660);
async function assertGraph(signal: AbortSignal) {
  const metrics = await (
    await fetch("http://127.0.0.1:17302/metrics", { signal })
  ).text();
  if (
    !/^marco_ready 1$/m.test(metrics) ||
    !/^marco_ingest_connected\{source="jetstreamv2:stream\.waow\.tech"\} 1$/m.test(
      metrics,
    )
  )
    throw Error("not ready");
  const lag = metrics.match(
    /^marco_ingest_behind_microseconds\{[^}]*\} (\S+)$/m,
  );
  if (!lag || !(Number(lag[1]) < 120000000)) throw Error("stale");
}
async function scopeFor(did: string, inbound: boolean, signal: AbortSignal) {
  const ids = new Set<string>();
  let cursor;
  for (let i = 0; i < 400; i++) {
    const args = inbound ? { subject: did } : { actor: did, distinct: true };
    const res = await fetch(
      graph + "/marco.v1.Graph/List" + (inbound ? "In" : "Out"),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...args, rel: "follow", limit: 1000, cursor }),
        signal,
      },
    );
    if (!res.ok) throw Error("graph");
    const data = await res.json();
    for (const id of inbound
      ? (data.actors ?? [])
      : (data.edges ?? []).map((e) => e.subject)) {
      if (typeof id !== "string" || !/^did:[^\s]{1,2048}$/.test(id))
        throw Error("id");
      ids.add(id);
    }
    if (!data.cursor) return [...ids];
    if (cursor === data.cursor) throw Error("cursor");
    cursor = data.cursor;
  }
  throw Error("too large");
}
const fail = (error: string, status = 503) =>
  Response.json({ error }, { status });
const json = async (url: string) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
  if (!r.ok) throw Error("health");
  return r.json();
};
let details: any = {};
async function poll() {
  const [s, index, policy, meta, graphLag] = await Promise.all([
    json("http://127.0.0.1:18882/health"),
    json(base + "/health"),
    policySnapshot(controlDb(env)),
    json(base + "/index/status"),
    fetch("http://127.0.0.1:17302/metrics", {
      signal: AbortSignal.timeout(1500),
    })
      .then((r) => r.text())
      .then((m) => {
        if (
          !/^marco_ready 1$/m.test(m) ||
          !/^marco_ingest_connected\{source="jetstreamv2:stream\.waow\.tech"\} 1$/m.test(
            m,
          )
        )
          return null;
        const lag =
          Number(
            m.match(/^marco_ingest_behind_microseconds\{[^}]*\} (\S+)$/m)?.[1],
          ) / 1e6;
        return Number.isFinite(lag) ? lag : null;
      })
      .catch(() => null),
  ]);
  const now = Math.floor(Date.now() / 1000);
  return {
    health: assess(s, index, policy, meta, graphLag, now),
    // Matched against production control at revision 188. A restore or
    // policy edit requires another comparison before accepting traffic.
    candidate: policy.generation === 128944024908812 && policy.revision === 190 &&
      meta.binary_sha256 === "142c6fd4b13f608078c2af8be4fe49168883b124048e409661e4d4ec406214ef",
  };
}
let polling = false;
let candidate = false;
async function tick() {
  if (polling) return;
  polling = true;
  const epoch = gate.snapshot();
  try {
    const observed = await poll();
    if (gate.observe(epoch, observed.health.ok)) {
      details = observed.health;
      candidate = observed.candidate;
    }
  } catch {
    gate.observe(epoch, false);
  } finally {
    polling = false;
  }
}
await tick();
setInterval(tick, 5000);
const ready = () => gate.ready();
async function refresh() {
  if (!ready()) return;
  await recordSnapshot(env);
  await recordExclusions(env.KV, env);
  await materializeStats(statsDb(env), env);
}
let lastRefresh = 0;
let maintaining = false;
async function maintain() {
  if (maintaining || !ready()) return;
  maintaining = true;
  try {
    const now = Date.now();
    if (hourlyDue(await stats.KV.get("cron_last_attempt"), now)) {
      await worker.scheduled({ cron: "0 * * * *" }, env, ctx);
    } else if (now - lastRefresh >= 300000) {
      await refresh();
    } else return;
    lastRefresh = now;
  } catch (e) {
    console.error("maintenance", e.message);
  } finally {
    maintaining = false;
  }
}
setTimeout(maintain, 1000);
setInterval(maintain, 15000);
const edgeSecret = process.env.API_INGRESS_SECRET;
if (edgeSecret !== undefined && (!validSecret(edgeSecret) ||
    edgeSecret === env.ADMIN_SECRET || edgeSecret === env.SLOT_CONTROL_SECRET))
  throw Error("invalid or reused API ingress secret");
const moderationSecret = process.env.MODERATION_INGRESS_SECRET;
if (moderationSecret !== undefined && (!edgeSecret || !validSecret(moderationSecret) ||
    [edgeSecret, env.ADMIN_SECRET, env.SLOT_CONTROL_SECRET].includes(moderationSecret)))
  throw Error("invalid or reused moderation ingress secret");
const pricey = limiter(20),
  limiterWrite = limiter(5),
  all = limiter(300);
let active = 0;
const scoped = scopeSlots();
function needsPolicy(path: string) {
  return paths.includes(path) || path.startsWith("/first") ||
    path === "/request-indexing" || path === "/debug/reputation" ||
    path === "/og-image/first";
}
async function run(r: Request) {
  const u = new URL(r.url),
    path = u.pathname,
    p = u.searchParams;
  if (r.headers.get("host") !== host) return fail("NotFound", 404);
  if (r.headers.get("x-forwarded-proto") === "http")
    return new Response(null, {
      status: 308,
      headers: { Location: site.origin + path + u.search },
    });
  if (moderationSecret && operatorRoute(r.method, path)) {
    const verified = admittedRead(r, moderationSecret);
    if (!verified) return fail("Forbidden", 403);
    const request = verified.request;
    request.headers.set("authorization", "Bearer " + env.ADMIN_SECRET);
    return moderate(request, false);
  }
  if (!publicPath(path))
    return fail("NotFound", 404);
  if (u.search.length > 4096 || p.has("shadow_scope"))
    return fail("InvalidRequest", 400);
  if (r.method === "OPTIONS") return new Response(null, { status: 204 });
  if (
    !["HEAD", "GET"].includes(r.method) &&
    !(path === "/request-indexing" && r.method === "POST")
  )
    return fail("MethodNotAllowed", 405);
  let admission: ReturnType<typeof admittedRead> = null;
  // The local monitor uses loopback without tunnel headers.
  const localProbe = ["/health/freshness","/health/control","/health/search"].includes(path) && r.method === "GET" &&
    !r.headers.has("cf-connecting-ip") && !r.headers.has("authorization");
  if (edgeSecret && !localProbe) {
    const verified = admittedRead(r, edgeSecret);
    if (!verified) return fail("Forbidden", 403);
    r = verified.request;
    // Only XRPC GETs were debited at the edge. Indexing retains its
    // own gateway quota, and no caller can forward an admin credential.
    if (r.method === "GET" && paths.includes(path)) admission = verified;
  }
  const ip = r.headers.get("cf-connecting-ip") || "local";
  if (active > 60 || (!(r.method === "GET" && paths.includes(path)) &&
      !(await all.limit({ key: ip })).success)) return rateLimited();
  if (
    (path.startsWith("/og-image") ||
      path === "/first" ||
      path === "/stats" ||
      path.includes("icon")) &&
    !(await pricey.limit({ key: ip })).success
  )
    return fail("RateLimitExceeded", 429);
  if (
    r.method === "POST" &&
    (!(await limiterWrite.limit({ key: ip })).success ||
      (r.headers.get("origin") && r.headers.get("origin") !== site.origin))
  )
    return fail("RateLimitExceeded", 429);
  if (path === "/health/operations" && r.method === "GET") {
    const status = await Bun.file("/run/ta66-monitor/status.json").json().catch(() => null);
    const ok = ready() && details.graph_ready === true && operations(status,Date.now());
    return Response.json({ok, checked_at: status?.checked_at ?? null}, {status:ok ? 200 : 503});
  }
  if (path === "/health/freshness") {
    if (!ready())
      return Response.json(
        { ...details, ok: false, stale: true },
        { status: 503, headers: { "X-Freshness": "stale" } },
      );
    const res = await worker.fetch(r, env, ctx);
    const f = await res.json();
    const good = ready() && f.ok && !f.stale && f.probe_ok === true && details.graph_ready;
    return Response.json(
      { ...details, ...f, ok: good, stale: !good },
      {
        status: good ? 200 : 503,
        headers: { "X-Freshness": good ? "fresh" : "stale" },
      },
    );
  }
  if (!ready() && needsPolicy(path)) return fail("StaleSlot");
  const keys = ["followersOf", "followingOf"];
  const scopes = keys.flatMap((k) => p.getAll(k));
  active++;
  try {
    if (path === "/source-icon" && r.method === "GET") {
      const source = p.get("d") ?? "";
      if (source === "homepage") {
        const response = await env.IMAGE_RENDERER.fetch(new Request(site.origin + "/apple-touch-icon.png"));
        return new Response(response.body, { status: response.status, headers: response.headers });
      }
      return sourceIcon(source, statsDb(env));
    }
    if (scopes.length && path !== "/") {
      if (!details.graph_ready) return fail("StaleGraph");
      if (
        !searchPaths.includes(path) ||
        scopes.length !== 1 ||
        !scopes[0] ||
        scopes[0].length > 512
      )
        return fail("InvalidScope", 400);
      if (r.method !== "GET") return fail("MethodNotAllowed", 405);
      const permit = admission?.permit ?? await reserveScope(r, env);
      if (!permit) return rateLimited();
      const key = crypto.randomUUID().replaceAll("-", ""),
        file = dir + "/scope/" + key;
      let close: (() => void) | undefined;
      if (!(await scoped.acquire())) return fail("GraphBusy");
      try {
        if (!ready() || !details.graph_ready) return fail("StaleSlot");
        const [target] = await slotProfiles(env, [scopes[0].replace(/^@/, "")]);
        if (!target) return fail("ScopeActorNotFound", 404);
        const inbound = p.has("followersOf");
        const signal = AbortSignal.timeout(4500);
        await assertGraph(signal);
        const { count, check } = await followCheck(graph, target.did, inbound, signal);
        if (count >= 20000) {
          close = await serveMembership(file, check);
        } else {
          const ids = await scopeFor(target.did, inbound, signal);
          await Bun.write(file, ids.join("\n"), { mode: 0o640 });
        }
        if (!ready() || !details.graph_ready) return fail("StaleSlot");
        const backend = {
          fetch: (url: string, init: RequestInit) =>
            fetch(url + "&shadow_scope=" + key, init),
        };
        const response = await worker.fetch(
          r,
          { ...env, ...permit, SEARCH_BACKEND: backend },
          ctx,
        );
        if (response.ok) {
          const data = await response.clone().json();
          const allowed = await check(data.actors.map((a) => a.did));
          await assertGraph(signal);
          if (!ready() || !details.graph_ready) return fail("StaleSlot");
          if (data.actors.some((a) => !allowed.has(a.did)))
            return fail("ScopeMismatch");
        }
        return response;
      } finally {
        scoped.release();
        close?.();
        try {
          unlinkSync(file);
        } catch {}
      }
    }
    const page = r.method === "GET" ? reference.get(path) : undefined;
    if (page) {
      const type = path === "/llms.txt" ? "text/plain" : "text/html";
      return new Response(page.replaceAll("https://typeahead.waow.tech", site.origin), {
        headers: { "content-type": type + ";charset=UTF-8" },
      });
    }
    const response = await worker.fetch(r, admission ? { ...env, ...admission.permit } : env, ctx);
    if (path === "/" && r.method === "GET")
      return new Response(html, {
        headers: { "content-type": "text/html;charset=UTF-8" },
      });
    if (
      response.ok &&
      /^(?:text\/(?:html|plain)|application\/(?:xml|manifest\+json))\b/i.test(
        response.headers.get("content-type") ?? "",
      )
    ) {
      let text = (await response.text()).replaceAll(
        "https://typeahead.waow.tech",
        site.origin,
      );
      if (path === "/stats")
        text = text.replace(
          " stats</h1>",
          " stats</h1><p>This instance · local traffic only</p>",
        );
      return new Response(text, {
        headers: { "content-type": response.headers.get("content-type")! },
      });
    }
    return response;
  } finally {
    active--;
  }
}
const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, X-Client, Atproto-Proxy",
  "Access-Control-Expose-Headers": "Server-Timing",
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "same-origin",
  ...(env.SERVICE_DID ? {} : { "X-Robots-Tag": "noindex, nofollow" }),
  "X-Content-Type-Options": "nosniff",
  "Strict-Transport-Security": "max-age=3600",
  "Content-Security-Policy":
    "default-src 'none'; img-src https: data:; connect-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PUBLIC_PORT || 18690),
  maxRequestBodySize: 16384,
  idleTimeout: 30,
  async fetch(r) {
    const received = Date.now();
    const start = performance.now();
    const epoch = gate.snapshot();
    let result = await run(r).catch((e) => {
      console.error("handler", e.message);
      return fail("Unavailable");
    });
    if (result.ok && r.method === "GET" && needsPolicy(new URL(r.url).pathname) && !gate.ready(epoch)) {
      void result.body?.cancel().catch(() => {});
      result = fail("StaleSlot");
    }
    if (candidate && gate.ready(epoch) && result.status === 200 &&
        r.method === "GET" && searchPaths.includes(new URL(r.url).pathname)) {
      result.headers.set("X-Typeahead-Canary", "hel-1");
    }
    // Include early refusals and the final graph verification outcome.
    if (r.method !== "OPTIONS") {
      const endpoint = endpointLabel(new URL(r.url).pathname);
      const domain = trafficDomain(r);
      recordStats(ctx, env, (tally, now) => tally.request(domain, endpoint, result.status, now));
    }
    for (const [k, v] of Object.entries(headers)) result.headers.set(k, v);
    if (new URL(r.url).pathname === "/source-icon") {
      result.headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    }
    // Worker time excludes graph traversal and membership checks.
    result.headers.append(
      "Server-Timing",
      `gateway;dur=${(performance.now() - start).toFixed(2)};desc="${received}"`,
    );
    return result;
  },
});

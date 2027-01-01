import type { Env } from "./types";
import { CORS_HEADERS, FAVICON_SVG } from "./types";
import { apiLimiter, clientIP, json, html, rateLimited } from "./utils";
import { materializeStats } from "./stats/enrichment";
import { recordExclusions, recordSnapshot } from "./stats/corpus";
import { recordProfile } from "./stats/stats-profile";
import { endpointLabel, trafficDomain } from "./stats/metrics";
import { recordStats, statsDb } from "./stats/stats-store";
import { controlDb, pruneIndexRequests } from "./control/control-store";
import { controlHealth, handleControlHealth } from "./control/control-health";
import { handleSearch } from "./handlers/search";
import { handleCursor, handleRequestIndexing, handleModOverrideSet, handleModOverrideDelete, handleModOverrideList, handleDomainBlockSet, handleDomainBlockDelete, handleDomainBlockList } from "./handlers/admin";
import { handleGetProfiles, handleGetProfile } from "./handlers/profiles";
import { handleStats } from "./handlers/stats";
import { handleWebManifest } from "./handlers/web-manifest";
import { handleSourceIcon } from "./handlers/source-icon";
import { postWebhook, postAlert } from "./handlers/alerts";
import { handleFreshness, measureFreshness, notifyFreshnessChange } from "./handlers/freshness";
import { SEARCH_FAILURE_CRON, checkSearchFailures, handleSearchHealth } from "./handlers/search-failures";
import { handleReputation } from "./handlers/reputation";
import { currentRoute } from "./transport/search-serving-slot";
import { handleSlotIndexRequests, handleSlotPolicy } from "./handlers/slot-control";
import { indexPage } from "./pages/home";
import { architecturePage } from "./pages/architecture";
import { docsPage } from "./pages/docs";
import { llmsTxt } from "./pages/llms";
import { reputationPage } from "./pages/reputation";
import { WRAPPED_OG_PATH, wrappedOgPng, wrappedPage } from "./pages/wrapped";
import { RequestTiming } from "./request-timing";
import { trace } from "./worker-tracing";
import { handleEval } from "./handlers/eval";
import { handleFirst, handleFirstImage } from "./handlers/first";
import { robotsTxt, sitemapXml } from "./pages/sitemap";

/** Cloudflare kills a scheduled invocation at 15 minutes of wall time, with
 *  no exception and no log. A step is only started while this much of the
 *  run is left, so every run ends with a `cron_done` line — or a
 *  `cron_budget_exhausted` one naming what was skipped. */
const CRON_BUDGET_MS = 12 * 60 * 1000;

/** What the old ingester, the bulk scripts and operators called to write the
 *  retired actor tables. A caller that is still running is told so, in the
 *  words it was told before. */
const RETIRED_ENDPOINTS = new Set([
  "/admin/ingest", "/admin/delete", "/admin/enrich-profiles",
  "/admin/identity/lease", "/admin/identity/complete", "/admin/identity/plc", "/admin/identity/status",
  "/admin/labels", "/admin/labels/reconcile", "/admin/labels/cursor",
]);

export default {
  async scheduled(event: ScheduledEvent, env: Env, _ctx: ExecutionContext): Promise<void> {
    if (event.cron === SEARCH_FAILURE_CRON) return checkSearchFailures(env);
    // Record the ATTEMPT before any work. Without this a missing snapshot row is
    // ambiguous: it could mean the cron never fired (Cloudflare schedules are
    // best-effort) or that recordSnapshot itself failed. Those need different
    // fixes, and there was no way to tell them apart after the fact.
    await env.KV.put("cron_last_attempt", String(Date.now())).catch(() => {});
    // isolate each step: a slow/failing one (e.g. recordSnapshot when the table
    // grew past a cheap COUNT) must never take down the rest — that cascade is
    // what froze the /stats page from 2026-05-18.
    const steps: [string, () => Promise<void>][] = [
      // FIRST, deliberately.
      //
      // This is three HTTP calls, and it is the check that exists to catch the
      // system failing silently. Last in the chain it took ~7 minutes to run
      // (measured 2026-07-31: cron at 18:00:51, freshness at 18:07:51) and any
      // hang in the enrichment step that used to follow (up to 5000 DIDs
      // through getProfiles) meant it never ran at all. A watchdog positioned
      // behind the thing most likely to wedge is not a watchdog.
      //
      // It also measures a more honest number here: the steady state left by
      // the previous hour, rather than the replica moments after this cron
      // wrote a batch into it.
      //
      // It never fixes anything — the repair (restart the search service) is
      // not the worker's to make. It reports, and something else acts.
      ["freshness", async () => {
        const f = await measureFreshness(env);
        console.log(JSON.stringify({ event: f.stale ? "freshness_stale" : "freshness_ok", ...f }));
        // notify BEFORE storing: the notifier compares against the previous run
        await notifyFreshnessChange(env, f);
        await env.KV.put("freshness", JSON.stringify({ ...f, at: Date.now() })).catch(() => {});
      }],
      ["recordSnapshot", () => recordSnapshot(env)],
      ["recordExclusions", async () => {
        const counted = await recordExclusions(env.KV, env);
        if (counted) console.log(JSON.stringify({ event: "exclusions_recorded", ...counted }));
      }],
      ["materializeStats", () => materializeStats(statsDb(env), env)],
      ["recordProfile", async () => { await recordProfile(statsDb(env), env.KV); }],
      // the control database is what store slots take moderation policy
      // from; /request-indexing keeps answering when it is down, so nothing
      // else would say so
      ["controlHealth", async () => {
        const health = await controlHealth(env);
        if (health.ok) return;
        console.log(JSON.stringify({ event: "control_unhealthy", error: health.error }));
        await postWebhook(env, `**typeahead: the control database is not answering** — ${health.error}. Admin policy changes fail and indexing requests are not reaching store slots. See docs/operating.md.`);
      }],
      ["pruneIndexRequests", async () => {
        const pruned = await pruneIndexRequests(controlDb(env), Math.floor(Date.now() / 1000));
        if (pruned) console.log(JSON.stringify({ event: "index_requests_pruned", pruned }));
      }],
      // no enrichment here: discovering, resolving and refreshing accounts
      // is the store process's work on each slot.
    ];
    const t_run = Date.now();
    const phases: Record<string, number> = {};
    for (const [name, fn] of steps) {
      const elapsed = Date.now() - t_run;
      if (elapsed > CRON_BUDGET_MS) {
        // say so, loudly: skipping is the honest alternative to being killed
        console.log(JSON.stringify({ event: "cron_budget_exhausted", skipped: name, elapsed_ms: elapsed, phases }));
        break;
      }
      const t0 = Date.now();
      try {
        await fn();
      } catch (e: any) {
        console.log(JSON.stringify({ event: "cron_step_failed", step: name, error: e?.message }));
      }
      phases[name] = Date.now() - t0;
    }
    console.log(JSON.stringify({ event: "cron_done", elapsed_ms: Date.now() - t_run, phases }));
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return trace(ctx.tracing, "worker.handle", async span => {
      console.log(JSON.stringify({ event: "worker_request_start", cf_ray: request.headers.get("CF-Ray"),
        ingress_colo: request.cf?.colo ?? "unknown", clock_ms: Date.now() }));
      const timing = new RequestTiming(ctx.tracing);
      span?.setAttribute("http.route", endpointLabel(new URL(request.url).pathname));
      // Count every answer, including the ones that are not a Response at all:
      // an uncaught throw is what Cloudflare turns into a 1101/500 at the edge,
      // and it was invisible to anything we own for at least a day (2026-08-23).
      // Rethrown unchanged — this hook observes, it does not handle.
      let status = 500;
      try {
        const response = request.method === "OPTIONS"
          ? new Response(null, { status: 204, headers: CORS_HEADERS })
          : isStaticHead(request)
            ? headOf(await route(new Request(request.url, { headers: request.headers }), env, ctx, timing))
            : await route(request, env, ctx, timing);
        status = response.status;
        return timing.response(response);
      } finally {
        const endpoint = endpointLabel(new URL(request.url).pathname);
        span?.setAttribute("http.response.status_code", status);
        console.log(JSON.stringify({ event: "worker_request_timing", endpoint, method: request.method,
          status, ingress_colo: request.cf?.colo ?? "unknown", cf_ray: request.headers.get("CF-Ray"),
          worker_ms: timing.elapsedMs(), rate_limit_ms: timing.rateLimitMs }));
        if (request.method !== "OPTIONS" && env.GATEWAY_COUNTS_REQUESTS !== true) {
          const domain = trafficDomain(request);
          recordStats(ctx, env, (tally, now) => tally.request(domain, endpoint, status, now));
        }
      }
    });
  },
};

const HEAD_AS_GET = new Set([
  "/", "/docs", "/architecture", "/llms.txt", "/robots.txt", "/sitemap.xml", "/eval", "/reputation", "/wrapped", "/wrapped/", WRAPPED_OG_PATH,
  "/favicon.ico", "/favicon.svg", "/apple-touch-icon.png", "/site.webmanifest",
]);

function isStaticHead(request: Request): boolean {
  return request.method === "HEAD" && HEAD_AS_GET.has(new URL(request.url).pathname);
}

function headOf(response: Response): Response {
  void response.body?.cancel();
  return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers });
}

async function route(request: Request, env: Env, ctx: ExecutionContext, timing: RequestTiming): Promise<Response> {
  const { pathname } = new URL(request.url);

  if (pathname === "/" && request.method === "GET") {
    return html(indexPage(env.PDS_UI_ENABLED === "1" && env.PDS_SEARCH_DISABLED !== "1"));
  }
  // atproto handle verification for the service's own account
  // (SERVICE_DID is a Worker binding; set once the account exists)
  if (pathname === "/.well-known/atproto-did" && request.method === "GET") {
    if (!env.SERVICE_DID) return new Response("not found", { status: 404 });
    return new Response(env.SERVICE_DID, {
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=300" },
    });
  }
  if (pathname === "/sitemap.xml" && request.method === "GET") {
    return new Response(sitemapXml(), { headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=86400" } });
  }
  if (pathname === "/robots.txt" && request.method === "GET") {
    return new Response(robotsTxt(), { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=86400" } });
  }
  if (pathname === "/llms.txt" && request.method === "GET") {
    return new Response(llmsTxt(), {
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600", ...CORS_HEADERS },
    });
  }
  // Exercise the alert path on demand and report exactly what the webhook
  // said. Without this, a failed notification is invisible until the next
  // real incident — which is the thing the alerting exists to prevent.
  if (pathname === "/admin/test-alert" && request.method === "POST") {
    if (request.headers.get("Authorization") !== `Bearer ${env.ADMIN_SECRET}`) {
      return json({ error: "unauthorized" }, 401);
    }
    const r = await postAlert(env, "**typeahead: alert path test**. Nothing is wrong: this checks that alerts arrive.");
    return json(r, r.delivered ? 200 : 500);
  }
  if (pathname === "/health/freshness" && request.method === "GET") {
    return handleFreshness(env);
  }
  if (pathname === "/health/search" && request.method === "GET") {
    return handleSearchHealth(env);
  }
  if (pathname === "/health/control" && request.method === "GET") {
    return handleControlHealth(env);
  }
  if (pathname === "/og-image/first" && request.method === "GET") {
    return handleFirstImage(request, env, ctx);
  }
  if (pathname === "/og-image" && request.method === "GET") {
    return env.IMAGE_RENDERER.fetch(request);
  }
  if (pathname === "/favicon.svg" && request.method === "GET") {
    return new Response(FAVICON_SVG, {
      headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" },
    });
  }
  if (pathname === "/apple-touch-icon.png" && request.method === "GET") {
    return env.IMAGE_RENDERER.fetch(request);
  }
  if (pathname === "/favicon.ico" && request.method === "GET") {
    return env.IMAGE_RENDERER.fetch(new Request(new URL("/apple-touch-icon.png", request.url), request));
  }
  if (pathname === "/site.webmanifest" && request.method === "GET") {
    return handleWebManifest();
  }
  if (pathname === "/docs" && request.method === "GET") {
    return html(docsPage());
  }
  if (pathname === "/architecture" && request.method === "GET") {
    return html(architecturePage());
  }
  if ((pathname === "/eval" || pathname === "/eval/data.json") && request.method === "GET") {
    return handleEval(request, env);
  }
  if ((pathname === "/first" || pathname.startsWith("/first/")) && request.method === "GET") {
    const { success } = await timing.limit(env.RATE_LIMITER, clientIP(request));
    if (!success) return rateLimited();
    return handleFirst(request, env, ctx);
  }
  if ((pathname === "/wrapped" || pathname === "/wrapped/") && request.method === "GET") {
    return html(wrappedPage());
  }
  if (pathname === WRAPPED_OG_PATH && request.method === "GET") {
    return new Response(wrappedOgPng(), {
      headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" },
    });
  }
  if (pathname === "/reputation" && request.method === "GET") {
    return html(reputationPage());
  }
  if (pathname === "/admin/cursor" && request.method === "GET") {
    return handleCursor(request, env);
  }
  if (pathname === "/request-indexing" && request.method === "GET") {
    return new Response(null, { status: 302, headers: { Location: "/" } });
  }
  if (pathname === "/slot/control/policy" && request.method === "GET") {
    return handleSlotPolicy(request, env);
  }
  // which slot serves: public, read by our scripts
  if (pathname === "/slot/route" && request.method === "GET" && env.SEARCH_CONTROL) {
    return currentRoute({ SEARCH_CONTROL: env.SEARCH_CONTROL });
  }
  if (pathname === "/slot/control/index-requests" && request.method === "GET") {
    return handleSlotIndexRequests(request, env);
  }

  if (RETIRED_ENDPOINTS.has(pathname)) {
    return json({ error: "Gone", message: "this endpoint wrote the Turso actor tables, which are retired; store slots follow the network themselves" }, 410);
  }

  if (pathname === "/stats" && request.method === "GET") {
    return handleStats(request, statsDb(env), env, ctx);
  }

  if (pathname === "/debug/reputation" && request.method === "GET") {
    return handleReputation(request, env);
  }

  if (pathname === "/request-indexing" && request.method === "POST") {
    const isAdmin = request.headers.get("Authorization") === `Bearer ${env.ADMIN_SECRET}`;
    if (!isAdmin) {
      const ip = clientIP(request);
      const { success } = await timing.limit(env.RATE_LIMITER, `index:${ip}`);
      if (!success) {
        console.log(JSON.stringify({ event: "rate_limited", endpoint: "/request-indexing", ip }));
        return rateLimited();
      }
    }
    return handleRequestIndexing(request, env, ctx);
  }

  if (
    (pathname === "/xrpc/tech.waow.typeahead.searchActors" ||
      pathname === "/xrpc/app.bsky.actor.searchActorsTypeahead") &&
    request.method === "GET"
  ) {
    const ip = clientIP(request);
    const { success } = await timing.limit(apiLimiter(env, ip), ip);
    if (!success) {
      console.log(JSON.stringify({ event: "rate_limited", endpoint: "/search", ip }));
      return rateLimited();
    }
    return handleSearch(request, env, ctx);
  }

  if (
    pathname === "/xrpc/app.bsky.actor.getProfiles" &&
    request.method === "GET"
  ) {
    const ip = clientIP(request);
    const { success } = await timing.limit(apiLimiter(env, ip), ip);
    if (!success) {
      return rateLimited();
    }
    return handleGetProfiles(request, env, ctx);
  }

  if (
    pathname === "/xrpc/app.bsky.actor.getProfile" &&
    request.method === "GET"
  ) {
    const ip = clientIP(request);
    const { success } = await timing.limit(apiLimiter(env, ip), ip);
    if (!success) {
      return rateLimited();
    }
    return handleGetProfile(request, env, ctx);
  }

  if (pathname === "/source-icon" && request.method === "GET") {
    return handleSourceIcon(request, statsDb(env), ctx);
  }

  if (pathname === "/admin/mod-override" && request.method === "POST") {
    return handleModOverrideSet(request, env);
  }
  if (pathname === "/admin/mod-override" && request.method === "DELETE") {
    return handleModOverrideDelete(request, env);
  }
  if (pathname === "/admin/mod-overrides" && request.method === "GET") {
    return handleModOverrideList(request, env);
  }

  if (pathname === "/admin/domain-block" && request.method === "POST") {
    return handleDomainBlockSet(request, env);
  }
  if (pathname === "/admin/domain-block" && request.method === "DELETE") {
    return handleDomainBlockDelete(request, env);
  }
  if (pathname === "/admin/domain-blocks" && request.method === "GET") {
    return handleDomainBlockList(request, env);
  }

  return json({ error: "not found" }, 404);
}

import { filterIdentityBody, filterIdentityResponse } from "../identity-policy";
import { parseSearchScope, scopeAcknowledged, scopeParams, searchCacheGeneration, searchCacheUrl, validateBackendBody, type SearchScope } from "./search-contract";
export { normalizePds } from "../pds";
import type { Env } from "../types";
import { CORS_HEADERS, BSKY_TYPEAHEAD_URL } from "../types";
import { json, sanitize } from "../utils";
import { recordMetric, recordCacheHit, recordTrafficSource } from "../stats/metrics";
import { recordStats } from "../stats/stats-store";
import { retainedBackendTiming } from "../server-timing";
import { trace } from "../worker-tracing";
import { z } from "zod";

const SEARCH_BUDGET_MS = 3000;
const MAX_ATTEMPTS = 3;
const RETRY_PAUSE_MS = 60;
const RETRY_FLOOR_MS = 400;

const EngineError = z.object({ error: z.string().regex(/^[A-Za-z][\w .:-]{0,79}$/) });

function engineError(body: string): string {
  try { return EngineError.parse(JSON.parse(body)).error; }
  catch { return "SearchBackendError"; }
}

// Only the operator's EMERGENCY_PROXY_BSKY switch sends search to Bluesky.
async function blueskyFallback(term: string, limit: number): Promise<Response> {
  const mode = "manual";
  const headers = { ...CORS_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store",
    "X-Typeahead-Engine": "bluesky", "X-Typeahead-Failover": mode,
    "Access-Control-Expose-Headers": "X-Typeahead-Engine, X-Typeahead-Failover" };
  let status = 503;
  try {
    const upstream = await fetch(`${BSKY_TYPEAHEAD_URL}?q=${encodeURIComponent(term)}&limit=${limit}`,
      { signal: AbortSignal.timeout(5000), redirect: "manual" });
    if (!upstream.ok) {
      await upstream.body?.cancel();
      throw new Error("Bluesky unavailable");
    }
    const reader = upstream.body?.getReader();
    if (!reader) throw new Error("Missing Bluesky response");
    const decoder = new TextDecoder();
    let body = "";
    let bytes = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > 1024 * 1024) throw new Error("Bluesky response exceeds limit");
        body += decoder.decode(chunk.value, { stream: true });
      }
      body += decoder.decode();
    } finally { await reader.cancel().catch(() => {}); }
    validateBackendBody(body, limit);
    status = 200;
    return new Response(filterIdentityBody(body, "actors"), { headers });
  } catch (error) {
    console.log(JSON.stringify({event: "search_failover_error", error: error instanceof Error ? error.name : "unknown"}));
    return new Response(JSON.stringify({ error: "SearchUnavailable", message: "Search and emergency fallback are unavailable" }), { status, headers });
  } finally {
    console.log(JSON.stringify({ event: "search_failover", mode, provider: "bluesky", status }));
  }
}

export async function handleSearch(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  return trace(ctx.tracing, "search.handle", span => search(request, env, ctx, span));
}

async function search(request: Request, env: Env, ctx: ExecutionContext, span?: Span): Promise<Response> {
  const requestId = request.headers.get("CF-Ray") ?? crypto.randomUUID();
  span?.setAttribute("typeahead.request_id", requestId);
  span?.setAttribute("typeahead.tracing_available", !!ctx.tracing);
  const url = new URL(request.url);
  const q = url.searchParams.get("q") || url.searchParams.get("term") || "";
  const limitRaw = url.searchParams.get("limit");
  const limitParam = limitRaw !== null && /^\d+$/.test(limitRaw) ? Number(limitRaw) : limitRaw === null ? 10 : NaN;

  if (!q.trim()) {
    return json({ error: "InvalidRequest", message: "Error: Params must have the property \"q\"" }, 400);
  }
  if (isNaN(limitParam) || limitParam < 1 || limitParam > 100) {
    return json({ error: "InvalidRequest", message: "Error: limit must be between 1 and 100" }, 400);
  }

  let scope: SearchScope;
  try { scope = parseSearchScope(url.searchParams); }
  catch (error) { return json({ error: "InvalidRequest", message: error instanceof Error ? error.message : "Invalid PDS parameters" }, 400); }
  const { pds, preference } = scope;
  const scoped = Boolean(pds || preference);
  const unavailable = () => json({ error: "PdsScopeUnavailable", message: "PDS-scoped search is unavailable" }, 503);
  if (scoped && (env.PDS_SEARCH_DISABLED === "1" || env.EMERGENCY_PROXY_BSKY || !env.SEARCH_BACKEND_URL)) return unavailable();

  const limit = limitParam;
  const t0 = Date.now();
  const term = sanitize(q);
  // One search, counted once and for the app that sent it, however it is
  // answered. The all-time total on /stats and the per-app totals are the
  // same searches only while every path records both.
  const counted = (record: typeof recordMetric) => {
    recordStats(ctx, env, (store, now) => record(store, now - t0, now));
    recordStats(ctx, env, (store, now) => recordTrafficSource(store, request, now));
  };
  if (!term) {
    counted(recordMetric);
    return json({ actors: [] });
  }

  if (env.EMERGENCY_PROXY_BSKY) {
    counted(recordMetric);
    return trace(ctx.tracing, "search.bluesky-fallback", () => blueskyFallback(term, limit));
  }
  if (!env.SEARCH_BACKEND_URL) {
    counted(recordMetric);
    return json({ error: "SearchUnavailable", message: "Search is unavailable", cause: "SearchBackendUnconfigured" }, 503, { "Cache-Control": "no-store" });
  }

  const ingressColo = request.cf?.colo ?? "unknown";

  // cache API — edge cache for hot queries
  // hostname must belong to this zone so the CF zone-purge API can target it
  const host = new URL(request.url).host;
  let cacheGeneration: string;
  try { cacheGeneration = searchCacheGeneration(env.SEARCH_CACHE_GENERATION); }
  catch { return json({ error: "SearchConfigurationUnavailable" }, 503); }
  const cacheKey = new Request(
    searchCacheUrl(host, term, limit, scope, cacheGeneration),
    request
  );
  const cache = caches.default;
  const cached = await trace(ctx.tracing, "search.cache.lookup", () => cache.match(cacheKey));
  span?.setAttribute("typeahead.cache", cached ? "hit" : "miss");
  if (cached) {
    counted(recordCacheHit);
    const response = await trace(ctx.tracing, "search.cache.response", () => filterIdentityResponse(cached, "actors"));
    response.headers.set("Server-Timing", `cache;desc="hit";dur=${Date.now() - t0}`);
    return response;
  }

  const cacheMs = Date.now() - t0;

  let backendStrategy: "retained" | "proof" | "unknown" = "unknown";
  let backendRouteClass: "routed" | "direct" | "other" = "other";
  let attempts = 0;
  const failed = (status: number | null, error: string) => trace(ctx.tracing, "search.unavailable", failure => {
    for (const s of [span, failure]) {
      s?.setAttribute("typeahead.search_failure", error);
      s?.setAttribute("typeahead.backend_status", status ?? 0);
      s?.setAttribute("typeahead.backend_attempts", attempts);
    }
    console.log(JSON.stringify({ event: "search_response_timing", outcome: "backend_error", status: 503,
      backend_status: status, error, attempts, backend_strategy: backendStrategy, backend_route_class: backendRouteClass,
      ingress_colo: ingressColo, search_ms: Date.now() - t0, cache_ms: cacheMs }));
    if (scoped) return unavailable();
    return json({ error: "SearchUnavailable", message: "Search is unavailable", cause: error }, 503, { "Cache-Control": "no-store" });
  });

  try {
    const extra = scopeParams(scope).toString();
    const backendUrl = `${env.SEARCH_BACKEND_URL}/search?q=${encodeURIComponent(term)}&limit=${limit}${extra ? `&${extra}` : ""}`;
    const parsedBackend = new URL(backendUrl);
    backendRouteClass = parsedBackend.origin === "https://typeahead-search-transport.n8-3e9.workers.dev" ? "routed"
      : parsedBackend.hostname.endsWith(".fly.dev") ? "direct" : "other";
    const backendStart = Date.now();
    const deadline = backendStart + SEARCH_BUDGET_MS;
    let backendRes: Response;
    while (true) {
      attempts++;
      let status: number | null = null;
      let error: string;
      try {
        const init = { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())), headers: { "X-Typeahead-Request-Id": requestId } };
        const res = await trace(ctx.tracing, "search.transport.headers", () => env.SEARCH_TRANSPORT
          ? env.SEARCH_TRANSPORT.fetch(backendUrl, init)
          : fetch(backendUrl, init));
        if (res.ok || res.status === 400) { backendRes = res; break; }
        status = res.status;
        error = engineError(await res.text().catch(() => ""));
      } catch (e: unknown) {
        error = e instanceof Error && e.name === "TimeoutError" ? "SearchTimeout" : "SearchBackendUnreachable";
      }
      const pause = RETRY_PAUSE_MS * attempts * (0.5 + Math.random());
      if (attempts >= MAX_ATTEMPTS || deadline - Date.now() - pause < RETRY_FLOOR_MS) return failed(status, error);
      await new Promise(resolve => setTimeout(resolve, pause));
    }
    span?.setAttribute("typeahead.backend_attempts", attempts);
    backendStrategy = backendRes.headers.get("X-Typeahead-Route-Strategy") === "proof" ? "proof" : "retained";
    if (backendRes.status === 400) {
      await backendRes.body?.cancel().catch(() => {});
      return json({ error: "InvalidRequest", message: "Search engine rejected the query or parameters" }, 400);
    }
    if (scoped && !scopeAcknowledged(scope, backendRes.headers)) {
      await backendRes.body?.cancel().catch(() => {});
      return unavailable();
    }
    const headersMs = Date.now() - backendStart;
    let body: string;
    try {
      const upstreamBody = await trace(ctx.tracing, "search.transport.body", () => backendRes.text());
      body = trace(ctx.tracing, "search.response.process", () => {
        validateBackendBody(upstreamBody, limit);
        return filterIdentityBody(upstreamBody, "actors");
      });
    } catch {
      return failed(backendRes.status, "InvalidBackendResponse");
    }
    const backendMs = Date.now() - backendStart;

    let empty = false;
    try {
      empty = (JSON.parse(body).actors ?? []).length === 0;
    } catch {
      empty = false;   // unparseable is the backend's problem, not a miss
    }

    const elapsedMs = Date.now() - t0;
    const timing = backendRes.headers.get("Server-Timing") ?? "";
    const routeMs = /transport_route;dur=([0-9.]+)/.exec(timing);
    const originMs = /transport_origin_headers;dur=([0-9.]+)/.exec(timing);
    console.log(JSON.stringify({ event: "search_response_timing", outcome: "ok", status: 200, attempts,
      backend_strategy: backendStrategy, backend_route_class: backendRouteClass, ingress_colo: ingressColo,
      search_ms: elapsedMs, cache_ms: cacheMs, backend_headers_ms: headersMs, backend_ms: backendMs,
      transport_route_ms: routeMs ? Number(routeMs[1]) : null,
      transport_origin_ms: originMs ? Number(originMs[1]) : null, empty }));

    const response = new Response(body, {
      headers: { "Content-Type": "application/json", ...CORS_HEADERS,
        "Server-Timing": `cache;desc="miss";dur=${cacheMs}, origin_headers;dur=${headersMs};desc="${backendRes.headers.get("fly-request-id") || "unknown"}", origin;dur=${backendMs}, search;dur=${Date.now() - t0}` },
    });
    const backendTiming = retainedBackendTiming(timing);
    if (backendTiming) response.headers.append("Server-Timing", backendTiming);
    response.headers.set("X-Typeahead-Cache-Generation", cacheGeneration);
    for (const header of ["X-Typeahead-Engine", "X-Typeahead-Format", "X-Typeahead-Build", "X-Typeahead-Binary-Sha256", "X-Typeahead-Retrieval-Strategy", "X-Typeahead-Machine-Id", "X-Typeahead-Machine-Version"]) {
      const value = backendRes.headers.get(header);
      if (value !== null) response.headers.set(header, value);
    }

    const cacheable = new Response(response.clone().body, response);
    cacheable.headers.set("Cache-Control", "public, max-age=60");
    ctx.waitUntil(cache.put(cacheKey, cacheable));

    return response;
  } finally {
    counted(recordMetric);
  }
}

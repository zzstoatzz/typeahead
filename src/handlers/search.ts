import { probeCredential, probeTiming, selected, tryHelsinki, type Trial } from "./search-canary";
import { filterIdentityBody, filterIdentityResponse } from "../identity-policy";
import { parseSearchScope, scopeAcknowledged, scopeParams, searchCacheGeneration, searchCacheUrl, validateBackendBody, type SearchScope } from "./search-contract";
export { normalizePds } from "../pds";
import type { Env } from "../types";
import { CORS_HEADERS, BSKY_TYPEAHEAD_URL } from "../types";
import { json, sanitize } from "../utils";
import { trafficDomain } from "../stats/metrics";
import { recordStats } from "../stats/stats-store";
import { retainedBackendTiming } from "../server-timing";
import { trace } from "../worker-tracing";
import { searchInProcess } from "../transport/search-serving-slot";
import { slotConfigured } from "../slot-read";
import { askTwice, SecondAsks, type Answer, type Try } from "./ask-twice";
import { z } from "zod";

// In a replay of 14,514 searches of 2026-12-21, when a slot was overloaded, second asks after 1,350 ms
// without a limit would have added 11% more; after 2,000 ms and with this limit, 2.4 to 3.1%.
const secondAsks = new SecondAsks(20, 3);
const LIMITS = { budgetMs: 3000, secondAskMs: 2000, maxTries: 3, retryPauseMs: 60, retryFloorMs: 400 };

type BackendRefusal = { outcome?: "backend_error"; backend_status?: number | null; backend_strategy?: string; backend_route_class?: string; cache_ms?: number };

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
  const ingressColo = request.cf?.colo ?? "unknown";
  const t0 = Date.now();
  // Every 503 leaves this line: the logs keep all requests, the traces one in twenty.
  const tries: Try[] = [];
  const logUnavailable = (error: string, backend: BackendRefusal = {}) =>
    console.log(JSON.stringify({ event: "search_response_timing", outcome: "refused", status: 503, error, scoped, ingress_colo: ingressColo,
      search_ms: Date.now() - t0, attempts: tries.length, tries, ...backend }));
  if (scoped && (env.PDS_SEARCH_DISABLED === "1" || env.EMERGENCY_PROXY_BSKY || !slotConfigured(env))) {
    logUnavailable("PdsScopeDisabled");
    return unavailable();
  }

  const limit = limitParam;
  const term = sanitize(q);
  // counted once, however the search is answered
  const counted = (answeredBy: "engine" | "cache") =>
    recordStats(ctx, env, (tally, now) => tally.search(trafficDomain(request), now - t0, answeredBy, now));
  if (!term) {
    counted("engine");
    return json({ actors: [] });
  }

  if (env.EMERGENCY_PROXY_BSKY) {
    counted("engine");
    return trace(ctx.tracing, "search.bluesky-fallback", () => blueskyFallback(term, limit));
  }
  if (!slotConfigured(env)) {
    counted("engine");
    logUnavailable("SearchBackendUnconfigured");
    return json({ error: "SearchUnavailable", message: "Search is unavailable", cause: "SearchBackendUnconfigured" }, 503, { "Cache-Control": "no-store" });
  }

  // cache API — edge cache for hot queries
  // hostname must belong to this zone so the CF zone-purge API can target it
  const host = new URL(request.url).host;
  let cacheGeneration: string;
  try { cacheGeneration = searchCacheGeneration(env.SEARCH_CACHE_GENERATION); }
  catch {
    logUnavailable("SearchConfigurationUnavailable");
    return json({ error: "SearchConfigurationUnavailable" }, 503);
  }
  const probe = probeCredential(request);
  const cacheKey = new Request(
    searchCacheUrl(host, term, limit, scope, cacheGeneration),
    probe ? { method: "GET" } : request
  );
  const cache = caches.default;
  const cached = await trace(ctx.tracing, "search.cache.lookup", () => cache.match(cacheKey));
  span?.setAttribute("typeahead.cache", cached ? "hit" : "miss");
  if (cached) {
    counted("cache");
    const response = await trace(ctx.tracing, "search.cache.response", () => filterIdentityResponse(cached, "actors"));
    response.headers.set("Server-Timing", `cache;desc="hit";dur=${Date.now() - t0}`);
    return response;
  }

  const cacheMs = Date.now() - t0;

  let backendStrategy: "retained" | "proof" | "unknown" = "unknown";
  let backendRouteClass: "routed" | "direct" = "routed";
  const failed = (status: number | null, error: string) => trace(ctx.tracing, "search.unavailable", failure => {
    for (const s of [span, failure]) {
      s?.setAttribute("typeahead.search_failure", error);
      s?.setAttribute("typeahead.backend_status", status ?? 0);
      s?.setAttribute("typeahead.backend_attempts", tries.length);
    }
    logUnavailable(error, { outcome: "backend_error", backend_status: status, backend_strategy: backendStrategy, backend_route_class: backendRouteClass, cache_ms: cacheMs });
    if (scoped) return unavailable();
    return json({ error: "SearchUnavailable", message: "Search is unavailable", cause: error }, 503, { "Cache-Control": "no-store" });
  });

  let trial: Trial | undefined;
  let finalStatus = 503;
  const experiment = env.SEARCH_CANARY === "hel-1" && !!env.SEARCH_CONTROL && !!env.ROUTE_AUTHORITY;
  try {
    const extra = scopeParams(scope).toString();
    const path = `/search?q=${encodeURIComponent(term)}&limit=${limit}${extra ? `&${extra}` : ""}`;
    if (experiment && (probe || selected(Math.random()))) {
      trial = await tryHelsinki(env, path, limit, scope, probe);
      if (trial.body !== undefined) {
        finalStatus = 200;
        const ms = Date.now() - t0;
        console.log(JSON.stringify({ event: "search_response_timing", outcome: "ok", status: 200, attempts: 1,
          backend_route_class: "helsinki", ingress_colo: ingressColo, search_ms: ms, cache_ms: cacheMs, backend_ms: trial.ms }));
        return new Response(trial.body, { headers: { ...CORS_HEADERS, "Content-Type": "application/json",
          "Cache-Control": "no-store", "X-Typeahead-Cache-Generation": cacheGeneration,
          "Server-Timing": `cache;desc="miss";dur=${cacheMs}, origin;dur=${trial.ms}, search;dur=${ms}${probe ? ", " + probeTiming(trial) : ""}` } });
      }
    }
    const { SEARCH_CONTROL, ROUTE_AUTHORITY, SEARCH_BACKEND, SEARCH_BACKEND_URL } = env;
    const routed = SEARCH_CONTROL && ROUTE_AUTHORITY;
    backendRouteClass = routed ? "routed" : "direct";
    const ask = routed
      ? (init: { signal: AbortSignal; headers: Record<string, string> }) => searchInProcess(path, init, { SEARCH_CONTROL, ROUTE_AUTHORITY }, ctx)
      : (init: RequestInit) => SEARCH_BACKEND ? SEARCH_BACKEND.fetch(SEARCH_BACKEND_URL + path, init) : fetch(SEARCH_BACKEND_URL + path, init);
    const backendStart = Date.now();
    const answer = await askTwice(async (signal): Promise<Answer> => {
      const tried: Try = { ms: 0, status: null, error: null, fly_request_id: null };
      const tryStart = Date.now();
      tries.push(tried);
      try {
        const init = { signal, headers: { "X-Typeahead-Request-Id": requestId } };
        const res = await trace(ctx.tracing, "search.transport.headers", () => ask(init));
        tried.status = res.status;
        tried.fly_request_id = res.headers.get("fly-request-id");
        if (res.ok || res.status === 400) return { response: res };
        tried.error = engineError(await res.text().catch(() => ""));
      } catch (e: unknown) {
        const name = e instanceof Error ? e.name : "";
        tried.error = name === "TimeoutError" ? "SearchTimeout" : name === "AbortError" ? "AnotherAnswered" : "SearchBackendUnreachable";
      } finally {
        tried.ms = Date.now() - tryStart;
      }
      return { status: tried.status, error: tried.error };
    }, LIMITS, secondAsks);
    if (!("response" in answer)) return failed(answer.status, answer.error);
    const backendRes = answer.response;
    span?.setAttribute("typeahead.backend_attempts", tries.length);
    backendStrategy = backendRes.headers.get("X-Typeahead-Route-Strategy") === "proof" ? "proof" : "retained";
    if (backendRes.status === 400) {
      finalStatus = 400;
      await backendRes.body?.cancel().catch(() => {});
      return json({ error: "InvalidRequest", message: "Search engine rejected the query or parameters" }, 400);
    }
    if (scoped && !scopeAcknowledged(scope, backendRes.headers)) {
      await backendRes.body?.cancel().catch(() => {});
      logUnavailable("PdsScopeNotAcknowledged", { backend_status: backendRes.status });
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
    console.log(JSON.stringify({ event: "search_response_timing", outcome: "ok", status: 200, attempts: tries.length,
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

    if (probe && trial) response.headers.append("Server-Timing", probeTiming(trial));
    finalStatus = 200;
    return response;
  } finally {
    if (experiment) console.log(JSON.stringify({
      event: probe ? "search_probe_v1" : "search_canary_v1", arm: trial && trial.reason !== "off" ? "hel" : "fly",
      result: trial?.reason ?? "control", status: finalStatus, colo: ingressColo,
      region: request.cf?.continent ?? "unknown", length_group: term.length <= 2 ? "short" : "long",
      scoped, search_ms: Date.now() - t0, attempt_ms: trial?.ms,
    }));
    counted("engine");
  }
}

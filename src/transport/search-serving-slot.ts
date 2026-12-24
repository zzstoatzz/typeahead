import type { SearchTransportEnv } from "./search-transport-env";
import { readRoute, responseMatchesRoute, routeHintRecord, sharedHintsAllowed, speculativeRoute } from "./search-route";
import { HINT_CACHE, readSharedHint, rememberSharedHint, forgetSharedHint } from "./shared-route-hint";
import { validatedSearch } from "./validated-search";
import { trace } from "../worker-tracing";

function routeSource(env: SearchTransportEnv) {
  const authority = env.ROUTE_AUTHORITY;
  // An object stays where it was first created. "route" was created with the
  // enam hint and landed in MIA, ~35 ms from the transport's IAD placement;
  // created without a hint, an object is placed near its first caller.
  return authority?.get(authority.idFromName("route-2"));
}

/** Sends one `/search` to the slot the route record names. The public Worker
 *  runs this for searches, the transport Worker for callers of its own URL. `signal`, when given, also stops the slot request. */
export function searchServingSlot(request: Request, env: SearchTransportEnv, ctx: ExecutionContext, span?: Span, signal?: AbortSignal): Promise<Response> {
  const url = new URL(request.url);
  const current = trace(ctx.tracing, "transport.route.validate", () => readRoute(env.SEARCH_CONTROL, true, routeSource(env), ctx));
  const memoryHint = speculativeRoute();
  const cache = Promise.resolve().then(() => caches.open(HINT_CACHE)).catch(() => undefined);
  const hint = trace(ctx.tracing, "transport.hint", () => memoryHint ?? (sharedHintsAllowed() ? cache.then(value => value ? readSharedHint(value) : undefined) : undefined));
  span?.setAttribute("typeahead.hint_source", memoryHint ? "memory" : "shared");
  ctx.waitUntil(Promise.allSettled([
    Promise.resolve(hint),
    current.then(() => cache.then(value => value ? rememberSharedHint(value, routeHintRecord()) : undefined),
      () => cache.then(value => value ? forgetSharedHint(value) : undefined)),
  ]).then(() => undefined));
  return validatedSearch(current, hint, (route, limit) => {
    const forwarded = new Request(new URL(url.pathname + url.search, route.origin), request);
    forwarded.headers.delete("Host");
    forwarded.headers.delete("X-Typeahead-Routed-Health");
    forwarded.headers.delete("X-Typeahead-Request-Id");
    return trace(ctx.tracing, "transport.fly.headers", flySpan => {
      flySpan?.setAttribute("server.address", new URL(route.origin).hostname);
      flySpan?.setAttribute("typeahead.build_id", route.build_id);
      return fetch(forwarded, { signal: signal ? AbortSignal.any([limit, signal]) : limit, redirect: "manual" });
    });
  }, memoryHint ? "memory" : "shared");
}

/** Settles as `answer` does, or rejects with the signal's reason once it
 *  aborts, as a fetch would, even while the route is still being read. */
async function untilAborted(answer: Promise<Response>, signal: AbortSignal): Promise<Response> {
  let stop = () => {};
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([answer, stopped]);
  } catch (error) {
    void answer.then(late => late.body?.cancel()).catch(() => {});
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

type Ask = { signal: AbortSignal; headers: Record<string, string> };

/** One search from the public Worker. `path` is `/search` and its query. */
export function searchInProcess(path: string, { signal, headers }: Ask, env: SearchTransportEnv, ctx: ExecutionContext): Promise<Response> {
  return trace(ctx.tracing, "transport.handle", async span => {
    span?.setAttribute("typeahead.request_id", headers["X-Typeahead-Request-Id"] ?? "unknown");
    return untilAborted(searchServingSlot(new Request(new URL(path, "https://slot.invalid"), { headers }), env, ctx, span, signal), signal);
  });
}

const READ_TIMEOUT_MS = 3000;

async function readFrom(path: string, env: SearchTransportEnv, signal: AbortSignal): Promise<Response> {
  let route;
  try {
    route = await readRoute(env.SEARCH_CONTROL, true, routeSource(env));
  } catch {
    return Response.json({ error: "SearchRouteUnavailable" }, { status: 503 });
  }
  try {
    const target = new URL(path, route.origin);
    const headers: Record<string, string> = target.pathname === "/health" ? { "X-Typeahead-Routed-Health": "1" } : {};
    const response = await fetch(target, { signal, headers, redirect: "manual" });
    if (responseMatchesRoute(route, response)) return response;
    await response.body?.cancel().catch(() => {});
    return Response.json({ error: "SearchBackendIdentityMismatch" }, { status: 503 });
  } catch {
    return Response.json({ error: "SearchBackendUnavailable" }, { status: 503 });
  }
}

/** Reads one path of the serving slot, such as `/actors?actor=…`. */
export function readServingSlot(path: string, env: SearchTransportEnv, signal?: AbortSignal): Promise<Response> {
  const limit = AbortSignal.timeout(READ_TIMEOUT_MS);
  const either = signal ? AbortSignal.any([limit, signal]) : limit;
  return untilAborted(readFrom(path, env, either), either);
}

/** The route record's current slot, read from R2 every time. */
export async function currentRoute(env: Pick<SearchTransportEnv, "SEARCH_CONTROL">): Promise<Response> {
  try {
    return Response.json(await readRoute(env.SEARCH_CONTROL, false), { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ error: "SearchRouteUnavailable" }, { status: 503 });
  }
}

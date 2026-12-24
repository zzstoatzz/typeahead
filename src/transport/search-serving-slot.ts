import type { SearchTransportEnv } from "./search-transport-env";
import { readRoute, routeHintRecord, sharedHintsAllowed, speculativeRoute } from "./search-route";
import { HINT_CACHE, readSharedHint, rememberSharedHint, forgetSharedHint } from "./shared-route-hint";
import { validatedSearch } from "./validated-search";
import { trace } from "../worker-tracing";

export const TRANSPORT_ORIGIN = "https://typeahead-search-transport.n8-3e9.workers.dev";

// without the binding (isolated harnesses) each isolate reads R2 itself, as before
function routeSource(env: SearchTransportEnv) {
  const authority: SearchTransportEnv["ROUTE_AUTHORITY"] | undefined = env.ROUTE_AUTHORITY;
  // An object stays where it was first created. "route" was created with the
  // enam hint and landed in MIA, ~35 ms from the transport's IAD placement;
  // created without a hint, an object is placed near its first caller.
  return authority?.get(authority.idFromName("route-2"));
}

/** Sends one `/search` to the slot the route record names. The public Worker
 *  runs this itself for searches; the transport Worker runs it for callers of
 *  its own URL. `signal`, when given, also stops the slot request. */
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

type Ask = { signal: AbortSignal; headers: Record<string, string> };

/** The same search as a call to the transport Worker, in this Worker. Like a
 *  fetch, it rejects with the signal's reason once the signal aborts, even
 *  while the route is still being read. */
export function searchInProcess(url: string, { signal, headers }: Ask, env: SearchTransportEnv, ctx: ExecutionContext): Promise<Response> {
  return trace(ctx.tracing, "transport.handle", async span => {
    span?.setAttribute("typeahead.request_id", headers["X-Typeahead-Request-Id"] ?? "unknown");
    signal.throwIfAborted();
    const answer = searchServingSlot(new Request(url, { headers }), env, ctx, span, signal);
    let stop = () => {};
    const stopped = new Promise<never>((_, reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener("abort", stop, { once: true });
    });
    try {
      return await Promise.race([answer, stopped]);
    } catch (error) {
      void answer.then(late => late.body?.cancel()).catch(() => {});
      throw error;
    } finally {
      signal.removeEventListener("abort", stop);
    }
  });
}

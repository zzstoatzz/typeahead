import type { SearchTransportEnv } from "./search-transport-env";
import { allowedRoute, readRoute, responseMatchesRoute } from "./search-route";
import { searchServingSlot, TRANSPORT_ORIGIN } from "./search-serving-slot";
import { trace } from "../worker-tracing";

export { RouteAuthority } from "./route-authority";

export default {
  async fetch(request: Request, env: SearchTransportEnv, ctx: ExecutionContext): Promise<Response> {
    return trace(ctx.tracing, "transport.handle", async span => {
      span?.setAttribute("typeahead.request_id", request.headers.get("X-Typeahead-Request-Id") ?? request.headers.get("CF-Ray") ?? "unknown");
      span?.setAttribute("typeahead.tracing_available", !!ctx.tracing);
      const url = new URL(request.url);
      if (url.origin !== TRANSPORT_ORIGIN || !allowedRoute(request)) {
        return new Response("Not found", { status: 404 });
      }
      if (request.method === "GET" && url.pathname === "/search") {
        return searchServingSlot(request, env, ctx, span);
      }
      let route;
      try {
        route = await readRoute(env.SEARCH_CONTROL, request.method === "GET" && url.pathname !== "/route");
      } catch {
        return Response.json({ error: "SearchRouteUnavailable" }, { status: 503 });
      }
      if (url.pathname === "/route") return Response.json(route, { headers: { "Cache-Control": "no-store" } });
      const target = new URL(url.pathname + url.search, route.origin);
      const forwarded = new Request(target, request);
      forwarded.headers.delete("Host");
      forwarded.headers.delete("X-Typeahead-Routed-Health");
      if (url.pathname === "/health") forwarded.headers.set("X-Typeahead-Routed-Health", "1");
      try {
        const response = await fetch(forwarded, { signal: AbortSignal.timeout(3000), redirect: "manual" });
        if (!responseMatchesRoute(route, response)) {
          await response.body?.cancel().catch(() => {});
          return Response.json({ error: "SearchBackendIdentityMismatch" }, { status: 503 });
        }
        return response;
      } catch {
        return Response.json({ error: "SearchBackendUnavailable" }, { status: 503 });
      }
    });
  },
};

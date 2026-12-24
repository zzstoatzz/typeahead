import type { SearchTransportEnv } from "./search-transport-env";
import { allowedRoute } from "./search-route";
import { currentRoute, readServingSlot, searchServingSlot } from "./search-serving-slot";
import { trace } from "../worker-tracing";

export { RouteAuthority } from "./route-authority";

/** Hosts RouteAuthority. Its URL still leads to the serving slot, but nothing
 *  of ours asks it any more: the public Worker finds the slot itself. */
export default {
  async fetch(request: Request, env: SearchTransportEnv, ctx: ExecutionContext): Promise<Response> {
    return trace(ctx.tracing, "transport.handle", async span => {
      const url = new URL(request.url);
      if (url.origin !== "https://typeahead-search-transport.n8-3e9.workers.dev" || !allowedRoute(request)) {
        return new Response("Not found", { status: 404 });
      }
      if (url.pathname === "/search") return searchServingSlot(request, env, ctx, span);
      if (url.pathname === "/route") return currentRoute(env);
      return readServingSlot(url.pathname + url.search, env).catch(() => Response.json({ error: "SearchBackendUnavailable" }, { status: 503 }));
    });
  },
};

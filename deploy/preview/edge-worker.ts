// Alternate entry point for an isolated site rehearsal. No route changes.
import { handleEval } from "../../src/handlers/eval";
import { watch } from "./watch";
import original from "../../src/worker";
import type { Env } from "../../src/types";
import { json } from "../../src/utils";
import { edgeRead, moderationRoute, type Edge } from "./edge";

export { RouteAuthority } from "../../src/worker";

export default {
  async scheduled(event: ScheduledEvent, env: Env & Edge) {
    if (event.cron === "* * * * *") await watch(env);
    else await env.KV.put("cron_last_attempt", String(Date.now()));
  },
  async fetch(request: Request, env: Env & Edge, ctx: ExecutionContext) {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/admin/") && !env.ADMIN_SECRET)
      return json({ error: "ServiceUnavailable" }, 503);
    // The legacy admin handlers would silently change the wrong database.
    if (
      path.startsWith("/admin/") &&
      request.method !== "OPTIONS" &&
      path !== "/admin/cursor" &&
      path !== "/admin/test-alert" &&
      !moderationRoute(request.method, path)
    )
      return json({ error: "NotFound" }, 404);
    try {
      // Both the collector and the Helsinki importer read this Worker.
      // Forwarding to the mirror here would make it import its own history.
      if (
        request.method === "GET" &&
        (path === "/eval" || path === "/eval/data.json")
      )
        return await handleEval(request, env);
      const response = await edgeRead(request, env);
      if (response) {
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location") ?? "";
          if (
            response.status === 302 &&
            request.method === "GET" &&
            ((path === "/request-indexing" && location === "/") ||
              ((path === "/first" || path.startsWith("/first/")) &&
                /^\/first(?:\/[a-zA-Z0-9%_.~!*()'-]+)?$/.test(location)))
          )
            return response;
          await response.body?.cancel();
          throw Error("unexpected ingress redirect");
        }
        return response;
      }
    } catch {
      // A retry against the original slot would lose scope and charge twice.
      return json({ error: "ServiceUnavailable" }, 503, {
        "Cache-Control": "no-store",
      });
    }
    return original.fetch(request, env, ctx);
  },
};

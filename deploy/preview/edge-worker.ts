// Alternate entry point for an isolated site rehearsal. No route changes.
import original from "../../src/worker";
import type { Env } from "../../src/types";
import { json } from "../../src/utils";
import { edgeRead, type Edge } from "./edge";

export { RouteAuthority } from "../../src/worker";

export default {
  ...original,
  async fetch(request: Request, env: Env & Edge, ctx: ExecutionContext) {
    const path = new URL(request.url).pathname;
    // The legacy admin handlers would silently change the wrong database.
    if (path.startsWith("/admin/")) return json({ error: "NotFound" }, 404);
    try {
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

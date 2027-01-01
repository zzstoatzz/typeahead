// Alternate entry point for an isolated API rehearsal. No route changes.
import original from "../../src/worker";
import type { Env } from "../../src/types";
import { json } from "../../src/utils";
import { edgeRead, type Edge } from "./edge";

export { RouteAuthority } from "../../src/worker";

export default {
  ...original,
  async fetch(request: Request, env: Env & Edge, ctx: ExecutionContext) {
    try {
      const response = await edgeRead(request, env);
      if (response) {
        if (response.status >= 300 && response.status < 400) {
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

import { controlDb, controlMeta } from "../control/control-store";
import { filterIdentityBody } from "../identity-policy";
import type { Env } from "../types";
import { scopeAcknowledged, validateBackendBody, type SearchScope } from "./search-contract";

// Both search aliases use the same sampling point after cache lookup.
// A key can turn this off, never raise the fraction.
export function selected(draw: number): boolean {
  return draw < 0.05;
}

export type Trial = { body?: string; reason: string; ms: number };

export async function tryHelsinki(env: Env, path: string, limit: number, scope: SearchScope): Promise<Trial> {
  const start = Date.now();
  const controller = new AbortController();
  const signal = controller.signal;
  let phase = "switch";
  const failed = (reason: string): Trial => ({ reason, ms: Date.now() - start });
  async function attempt(): Promise<Trial> {
    if (await env.KV.get("search-canary-v1", { cacheTtl: 30 }) !== "hel-1" || signal.aborted)
      return failed("off");
    phase = "upstream";
    const url = "https://new-typeahead.waow.tech/xrpc/tech.waow.typeahead.searchActors" + path.slice("/search".length);
    // Only the validated search parameters travel to preview. No caller
    // credentials, graph parameters or forwarding headers.
    const [response, policy] = await Promise.all([
      fetch(url, { signal, redirect: "manual", headers: { "X-Client": "typeahead-canary" } }),
      controlMeta(controlDb(env)),
    ]);
    // The paired preview generation and revision are checked by its gateway.
    // Editing moderation on either side invalidates this comparison.
    if (policy.generation !== 4720771491211528 || policy.revision !== 188)
      return failed("policy");
    if (response.status !== 200) return failed("http_" + response.status);
    if (response.headers.get("X-Typeahead-Canary") !== "hel-1") return failed("unverified");
    if (!scopeAcknowledged(scope, response.headers)) return failed("scope");
    phase = "body";
    const raw = await response.text();
    validateBackendBody(raw, limit);
    return { body: filterIdentityBody(raw, "actors"), reason: "ok", ms: Date.now() - start };
  }
  // Bound KV and D1 as well as the fetch. Fly keeps its normal retry budget.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<Trial>((resolve) => {
      timer = setTimeout(() => resolve(failed("timeout")), 500);
    });
    return await Promise.race([timeout, attempt()]);
  } catch {
    return failed(phase);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

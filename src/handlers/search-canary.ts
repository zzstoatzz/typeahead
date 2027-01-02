import { controlDb, controlMeta } from "../control/control-store";
import { filterIdentityBody } from "../identity-policy";
import type { Env } from "../types";
import { scopeAcknowledged, validateBackendBody, type SearchScope } from "./search-contract";

// Both search aliases use the same sampling point after cache lookup.
// A key can turn this off, never raise the fraction.
export function selected(draw: number): boolean {
  return draw < 0.05;
}

type Stages = { kv?: number; d1?: number; headers?: number; gateway?: number; body?: number };
export type Trial = { body?: string; reason: string; ms: number; stages: Stages };

export function probeCredential(request: Request): string | undefined {
  if (request.headers.get("X-Client") !== "typeahead-ops") return;
  return /^TypeaheadProbe ([a-f0-9]{64})$/.exec(request.headers.get("Authorization") ?? "")?.[1];
}

export function probeTiming(result: Trial) {
  return [`probe;desc="${result.reason}";dur=${result.ms}`,
    ...Object.entries(result.stages).map(([key, ms]) => `probe_${key};dur=${ms}`)].join(", ");
}

// A separate expiring KV value replaces the public switch only for probes.
// No secret is stored in KV, sent to either origin or used as a cache key.
async function authorized(env: Env, credential?: string) {
  if (!credential) return await env.KV.get("search-canary-v1", { cacheTtl: 30 }) === "hel-1";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(credential));
  const expected = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
  return await env.KV.get("search-probe-v1", { cacheTtl: 30 }) === expected;
}

export async function tryHelsinki(env: Env, path: string, limit: number, scope: SearchScope, credential?: string): Promise<Trial> {
  const stages: Stages = {};
  const start = Date.now();
  const controller = new AbortController();
  const signal = controller.signal;
  let phase = "switch";
  const failed = (reason: string): Trial => ({ reason, stages, ms: Date.now() - start });
  async function attempt(): Promise<Trial> {
    const allowed = await authorized(env, credential);
    const sent = Date.now();
    stages.kv = sent - start;
    if (!allowed || signal.aborted)
      return failed("off");
    phase = "upstream";
    const url = "https://new-typeahead.waow.tech/xrpc/tech.waow.typeahead.searchActors" + path.slice("/search".length);
    // Only the validated search parameters travel to preview. No caller
    // credentials, graph parameters or forwarding headers.
    const [response, policy] = await Promise.all([
      fetch(url, { signal, redirect: "manual", headers: { "X-Client": "typeahead-canary" } }).then(r => {
        stages.headers = Date.now() - sent;
        const gateway = /gateway;dur=([0-9.]+)/.exec(r.headers.get("Server-Timing") ?? "");
        if (gateway) stages.gateway = Number(gateway[1]);
        return r;
      }),
      controlMeta(controlDb(env)).then(meta => {
        stages.d1 = Date.now() - sent;
        return meta;
      }),
    ]);
    // The paired preview generation and revision are checked by its gateway.
    // Editing moderation on either side invalidates this comparison.
    if (policy.generation !== 4720771491211528 || policy.revision !== 188)
      return failed("policy");
    if (response.status !== 200) return failed("http_" + response.status);
    if (response.headers.get("X-Typeahead-Canary") !== "hel-1") return failed("unverified");
    if (!scopeAcknowledged(scope, response.headers)) return failed("scope");
    phase = "body";
    const read = Date.now();
    const raw = await response.text();
    stages.body = Date.now() - read;
    validateBackendBody(raw, limit);
    return { stages, body: filterIdentityBody(raw, "actors"), reason: "ok", ms: Date.now() - start };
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

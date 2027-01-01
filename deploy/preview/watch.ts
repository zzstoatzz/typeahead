import type { Env } from "../../src/types";
import { postAlert, postWebhook } from "../../src/handlers/alerts";
import { edgeRead, type Edge } from "./edge";
import { operations } from "./operations";
import site from "./site.json";

type Watch = Edge &
  Pick<
    Env,
    "KV" | "ALERT_WEBHOOK_URL" | "ALERT_CLAUDE_TOKEN" | "ALERT_CLAUDE_URL"
  >;
const key = "helsinki:operations:incident:v1";

export async function healthy(env: Edge, send: typeof fetch = fetch) {
  try {
    const request = new Request(site.origin + "/health/operations", {
      headers: { "cf-connecting-ip": "192.0.2.1", "x-client": "typeahead-ops" },
      signal: AbortSignal.timeout(5000),
    });
    const r = await edgeRead(request, env, send);
    if (!r || r.status !== 200) {
      await r?.body?.cancel();
      return false;
    }
    return operations(await r.json(), Date.now());
  } catch {
    return false;
  }
}

export async function watch(env: Watch) {
  const ok = await healthy(env);
  const before = await env.KV.get(key);
  console.log(JSON.stringify({ event: "helsinki_operations", ok }));
  if (ok && !before) return;
  if (!ok && !before) {
    await env.KV.put(key, "pending");
    return;
  }
  if (!ok && before === "down") return;
  if (!ok) {
    const alert = await postAlert(
      env,
      "Typeahead Helsinki failed two operations checks. Check the tunnel, /health/freshness, /health/search, /health/control and ta66-monitor.service.",
    );
    if (!alert.delivered) throw Error("Helsinki notification failed");
    await env.KV.put(key, "down");
    return;
  }
  if (
    before === "down" &&
    env.ALERT_WEBHOOK_URL &&
    !(await postWebhook(env, "Typeahead Helsinki operations checks recovered."))
      .ok
  )
    throw Error("Helsinki recovery notification failed");
  await env.KV.delete(key);
}

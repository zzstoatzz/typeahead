import type { Env } from "../types";

/** Returns what actually happened, so a failure is observable rather than
 *  swallowed. Discord answers 204 on success and puts the reason in the body
 *  on rejection — both worth surfacing. */
export async function postWebhook(env: Pick<Env, "ALERT_WEBHOOK_URL">, content: string): Promise<{ ok: boolean; status: number | null; body: string }> {
  if (!env.ALERT_WEBHOOK_URL) return { ok: false, status: null, body: "ALERT_WEBHOOK_URL not set" };
  // a secret pasted with a trailing newline produces an opaque fetch failure
  const url = env.ALERT_WEBHOOK_URL.trim();
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
      signal: AbortSignal.timeout(5000),
    });
    const body = await r.text().catch(() => "");
    const out = { ok: r.ok, status: r.status, body: body.slice(0, 300) };
    console.log(JSON.stringify({ event: "freshness_notify", ...out }));
    return out;
  } catch (e: any) {
    const out = { ok: false, status: null, body: String(e?.message ?? e).slice(0, 300) };
    console.log(JSON.stringify({ event: "freshness_notify_failed", ...out }));
    return out;
  }
}

type AlertEnv = Pick<Env, "ALERT_WEBHOOK_URL" | "ALERT_CLAUDE_URL" | "ALERT_CLAUDE_TOKEN">;

/** Tell a person that something is broken: the webhook, and the Claude
 *  scheduled task that looks into it and notifies the operator's phone. `delivered`
 *  once it got to where a person looks, which is the task when there is one. */
export async function postAlert(env: AlertEnv, text: string) {
  const [webhook, claude] = await Promise.all([postWebhook(env, text), startClaude(env, text)]);
  return { delivered: claude ?? webhook.ok, webhook, claude };
}

/** null without a task to start. Every successful call starts a new run. */
async function startClaude(env: AlertEnv, text: string): Promise<boolean | null> {
  if (!env.ALERT_CLAUDE_URL || !env.ALERT_CLAUDE_TOKEN) return null;
  try {
    const r = await fetch(env.ALERT_CLAUDE_URL.trim(), {
      method: "POST",
      headers: { Authorization: `Bearer ${env.ALERT_CLAUDE_TOKEN.trim()}`, "anthropic-version": "2026-10-21", "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = await r.text().catch(() => "");
    console.log(JSON.stringify({ event: "alert_claude", ok: r.ok, status: r.status, body: r.ok ? "" : body.slice(0, 300) }));
    return r.ok;
  } catch (e) {
    console.log(JSON.stringify({ event: "alert_claude", ok: false, status: null, body: String(e).slice(0, 300) }));
    return false;
  }
}

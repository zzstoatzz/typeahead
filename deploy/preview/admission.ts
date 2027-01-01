import artifact from "../../src/moderation-regexes.json";
import { createHash } from "node:crypto";
import type { PolicySnapshot } from "../../src/control/control-store";

// Match Tantivy engine.rs policy_hash: sorted JSON object keys, in-order
// SQLite rows, no operator notes, revision or observation timestamp.
export function policyDigest(policy: PolicySnapshot) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        blocked_domains: policy.blocked_domains,
        complete: true,
        overrides: policy.overrides.map(({ action, did }) => ({ action, did })),
        schema_version: 1,
      }),
    )
    .digest("hex");
}

// Changes invalidate both old observations and reads started before a write.
// A poll started during a write cannot reopen admission after it finishes.
export class PolicyGate {
  private epoch = 0;
  private writers = 0;
  private checked = 0;

  snapshot() {
    return this.epoch;
  }

  async write<T>(apply: () => Promise<T>): Promise<T> {
    this.epoch++;
    this.writers++;
    this.checked = 0;
    try {
      return await apply();
    } finally {
      this.writers--;
      this.epoch++;
    }
  }

  observe(epoch: number, ok: boolean) {
    if (this.writers || epoch !== this.epoch) return false;
    if (!ok) this.epoch++;
    this.checked = ok ? Date.now() : 0;
    return true;
  }

  ready(epoch = this.epoch) {
    const age = Date.now() - this.checked;
    return (
      epoch === this.epoch &&
      !this.writers &&
      this.checked > 0 &&
      age >= 0 &&
      age < 15000
    );
  }
}

// A healthy index can be following a stale store. Require fresh sources too.
export function assess(
  s: any,
  index: any,
  policy: PolicySnapshot,
  meta: any,
  graphLag: number | null,
  now: number,
) {
  const relay = now - s.relay.source_event_at,
    plc = Math.floor(now - Date.parse(s.cursors.plc) / 1000);
  const label = now - s.labels.newest_cts;
  const recent = (age: number, limit: number) =>
    Number.isFinite(age) && age >= -60 && age < limit;
  const policy_match =
    meta.moderation?.canonical_rules_source_sha256 ===
      artifact.canonical_source_sha256 &&
    meta.moderation.sha256 === policyDigest(policy);
  const ok =
    policy_match &&
    meta.moderation?.complete === true &&
    meta.moderation.fresh === true &&
    meta.moderation.enabled === true &&
    meta.full_source === true &&
    recent(relay, 120) &&
    recent(plc, 1800) &&
    recent(label, 1800) &&
    s.control?.generation === policy.generation &&
    s.control?.policy?.revision === policy.revision &&
    recent(now - s.control.policy.checked_at, 60) &&
    index.ready === true &&
    recent(index.sync_lag_s, 120) &&
    s.bridge.last_push_at >= s.control.policy.applied_at;
  return {
    ok,
    graph_lag_s: graphLag,
    graph_ready: graphLag !== null && recent(graphLag, 120),
    actor_count: index.actors,
    relay_lag_s: relay,
    plc_lag_s: plc,
    label_lag_s: label,
    index_lag_s: index.sync_lag_s,
    policy_match,
    policy_revision: s.control?.policy?.revision,
    checked_at: now,
  };
}

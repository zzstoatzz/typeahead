// A healthy index can be following a stale store. Require fresh sources too.
export function assess(
  s: any,
  index: any,
  policy: { generation: number; revision: number },
  meta: any,
  graphLag: number | null,
  now: number,
) {
  const relay = now - s.relay.source_event_at,
    plc = Math.floor(now - Date.parse(s.cursors.plc) / 1000);
  const label = now - s.labels.newest_cts;
  const recent = (age: number, limit: number) =>
    Number.isFinite(age) && age >= -60 && age < limit;
  const ok =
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
    policy_revision: s.control?.policy?.revision,
    checked_at: now,
  };
}

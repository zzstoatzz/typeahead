import artifact from "../../src/moderation-regexes.json";
import { localSlot } from "./local-slot";
import { slotActors } from "../../src/slot-read";
import { serviceDid } from "./identity";
import { followCheck } from "./membership";
import { test, expect } from "bun:test";
import { assess, PolicyGate, policyDigest } from "./admission";
import { render } from "./home";
import site from "./site.json";
const now = 1798785600;
const s = {
  relay: { source_event_at: now },
  labels: { newest_cts: now },
  cursors: { plc: new Date(now * 1000).toISOString() },
  control: {
    generation: 2,
    policy: { revision: 3, checked_at: now, applied_at: now },
  },
  bridge: { last_push_at: now },
};
const index = { ready: true, sync_lag_s: 2 };
const policy = { generation: 2, revision: 3, blocked_domains: ["a.invalid"], overrides: [] };
const meta = {
  full_source: true,
  moderation: {
    canonical_rules_source_sha256: artifact.canonical_source_sha256,
    sha256: policyDigest(policy), complete: true, fresh: true, enabled: true,
  },
};
test("freshness depends on all upstreams and policy publication", () => {
  expect(assess(s, index, policy, meta, 0, now).ok).toBe(true);
  for (const patch of [
    { relay: { source_event_at: now - 121 } },
    { labels: {} },
    { cursors: { plc: "bad" } },
    { control: { ...s.control, generation: 8 } },
    { bridge: { last_push_at: now - 1 } },
  ])
    expect(assess({ ...s, ...patch }, index, policy, meta, 0, now).ok).toBe(
      false,
    );
  expect(assess(s, index, { ...policy, revision: 4 }, meta, 0, now).ok).toBe(
    false,
  );
  expect(
    assess(
      s,
      index,
      policy,
      { ...meta, moderation: { ...meta.moderation, fresh: false } },
      0,
      now,
    ).ok,
  ).toBe(false);
  expect(
    assess(s, { ...index, sync_lag_s: null }, policy, meta, 0, now).ok,
  ).toBe(false);
});
test("graph outages do not disable global search", () => {
  expect(assess(s, index, policy, meta, null, now)).toMatchObject({
    ok: true,
    graph_ready: false,
  });
});
test("homepage is independent", () => {
  const page = render({ ...site, name: "<lab>" });
  expect(page).toContain('href="/stats"');
  expect(page).toContain("&lt;lab&gt;");
  expect(page).toContain("fetch('/request-indexing?");
  expect(page).not.toContain("https://typeahead.waow.tech");
  expect(page).not.toContain("Dec 30");
  for (const m of page.matchAll(/<script>([\s\S]*?)<\/script>/g))
    new Function(m[1]);
});
test("account selection uses global suggestions and preserves an existing search", () => {
  const page = render();
  for (const key of ["followingOf", "followersOf"])
    expect(page).toContain('data-mode="' + key + '"');
  expect(page).not.toContain(">Apply</button>");
  expect(page).toContain("if (!picking) includeScope(params)");
  expect(page).toContain("search(direction && !picking ? 150 : 55)");
  expect(page).toContain("switchScope(picking,actor.handle)");
  expect(page).toContain("if (picking) q.value = savedQuery");
});

test("membership keeps only active follows and observes removals", async () => {
  let present = true;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.url.endsWith("/Counts"))
        return Response.json({
          counts: [{ actor: "target", rels: [{ rel: "follow", inActors: "30000", outSubjects: "1" }] }],
        });
      const { drop } = await request.json();
      return Response.json({
        actors: present ? [] : ["member"],
        dropped: [
          { actor: "hidden", rel: "status" },
          ...(present ? [{ actor: "member", rel: "follow", dir: drop[0].memberOf.dir }] : []),
        ],
      });
    },
  });
  try {
    const connect = (inbound: boolean) =>
      followCheck(server.url.origin, "target", inbound, AbortSignal.timeout(2000));
    const { count, check } = await connect(true);
    expect(count).toBe(30000);
    expect((await connect(false)).count).toBe(1);
    expect([...await check(["member", "hidden"])]).toEqual(["member"]);
    present = false;
    expect((await check(["member", "hidden"])).size).toBe(0);
    await expect(check(["member", "hidden", "missing"])).rejects.toThrow("incomplete");
  } finally {
    server.stop(true);
  }
});

test("service identity is bound to the configured canonical host only", () => {
  const { identity } = site;
  expect(serviceDid("https://" + identity.host, identity)).toBe(identity.did);
  expect(serviceDid("https://preview." + identity.host, identity)).toBeUndefined();
  expect(serviceDid("https://" + identity.host + ".example", identity)).toBeUndefined();
});

test("profile reads retry a busy slot once, and only while fresh", async () => {
  let count = 0, healthy = true, recover = true;
  let reason = "search admission exhausted";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() {
      if (++count === 2 && recover) return Response.json({ actors: [] });
      return Response.json({ error: reason }, { status: 503 });
    },
  });
  try {
    const origin = server.url.origin;
    const backend = localSlot(origin, () => healthy);
    const read = () => slotActors({ SEARCH_BACKEND_URL: origin, SEARCH_BACKEND: backend as any }, ["test.invalid"]);
    expect(await read()).toEqual([]);
    expect(count).toBe(2);
    count = 0;
    recover = false;
    await expect(read()).rejects.toThrow("503");
    expect(count).toBe(2);
    count = 0;
    healthy = false;
    await expect(read()).rejects.toThrow("503");
    expect(count).toBe(1);
    healthy = true;
    count = 0;
    const search = await backend.fetch(origin + "/search?q=a", { signal: AbortSignal.timeout(500) });
    expect(search.status).toBe(503);
    expect(count).toBe(1);
    for (reason of ["not ready", "SearchDeadlineExceeded", "SearchBudgetExceeded"]) {
      count = 0;
      await expect(read()).rejects.toThrow("503");
      expect(count).toBe(1);
    }
  } finally {
    server.stop(true);
  }
});

test("only one profile retry can be in flight, bounded by the caller's timeout", async () => {
  let entered!: () => void;
  const blocked = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let count = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch() {
      if (++count === 2) {
        entered();
        await held;
      }
      return Response.json({ error: "search admission exhausted" }, { status: 503 });
    },
  });
  try {
    const origin = server.url.origin;
    const backend = localSlot(origin, () => true);
    const controller = new AbortController();
    const a = backend.fetch(origin + "/actors?actor=a", { signal: controller.signal });
    await blocked;
    const b = await backend.fetch(origin + "/actors?actor=b", { signal: AbortSignal.timeout(1000) });
    expect(b.status).toBe(503);
    expect(count).toBe(3);
    controller.abort();
    await expect(a).rejects.toThrow();
  } finally {
    release();
    server.stop(true);
  }
});

test("equal counts and timestamps cannot mask stale moderation after a restart", () => {
  const old = { ...meta, moderation: { ...meta.moderation, canonical_rules_source_sha256: "old" } };
  expect(assess(s, index, policy, old, 0, now).ok).toBe(false);
  const stale = { ...policy, blocked_domains: ["b.invalid"] };
  const restarted = { ...s, control: { ...s.control, policy: { ...s.control.policy, applied_at: 0 } } };
  expect(assess(restarted, index, stale, meta, 0, now)).toMatchObject({ ok: false, policy_match: false });
  expect(assess(restarted, index, policy, meta, 0, now)).toMatchObject({ ok: true, policy_match: true });
});

test("overlapping edits invalidate old polls and in-flight reads, even on error", async () => {
  const gate = new PolicyGate();
  const before = gate.snapshot();
  expect(gate.ready()).toBe(false);
  gate.observe(before, true);
  expect(gate.ready()).toBe(true);
  let during = 0;
  await gate.write(async () => {
    expect(gate.ready()).toBe(false);
    expect(gate.observe(before, true)).toBe(false);
    await expect(gate.write(async () => { throw Error("aborted"); })).rejects.toThrow("aborted");
    during = gate.snapshot();
    expect(gate.observe(during, true)).toBe(false);
  });
  expect(gate.observe(during, true)).toBe(false);
  expect(gate.ready()).toBe(false);
  expect(gate.observe(gate.snapshot(), true)).toBe(true);
  expect(gate.ready(before)).toBe(false);
  expect(gate.ready()).toBe(true);
  const current = gate.snapshot();
  gate.observe(current, false);
  expect(gate.ready()).toBe(false);
  gate.observe(gate.snapshot(), true);
  expect(gate.ready(current)).toBe(false);
});

import { serviceDid } from "./identity";
import { followCheck } from "./membership";
import { test, expect } from "bun:test";
import { assess } from "./admission";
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
const policy = { generation: 2, revision: 3 };
const meta = {
  full_source: true,
  moderation: { complete: true, fresh: true, enabled: true },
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

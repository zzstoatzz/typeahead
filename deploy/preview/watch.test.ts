import { expect, test } from "bun:test";
import { Miniflare, Response as Fixture } from "miniflare";
import { operations } from "./operations";

test("host heartbeat fails closed on stale or missing evidence", () => {
  expect(operations({ ok: true, checked_at: 1000 }, 1149999)).toBe(true);
  for (const data of [
    null,
    {},
    { ok: false, checked_at: 1150 },
    { ok: true, checked_at: 1000 },
    { ok: true, checked_at: 1156 },
    { ok: true, checked_at: "1149" },
  ])
    expect(operations(data, 1150000)).toBe(false);
});

test("scheduled Worker detects a failed host and recovery without Fly or a live webhook", async () => {
  const built = await Bun.build({
    entrypoints: [import.meta.dir + "/edge-worker.ts"],
    target: "browser",
    external: ["cloudflare:workers"],
  });
  if (!built.success) throw Error(built.logs.join("\n"));
  let state = "ok";
  const sent: string[] = [],
    requests: string[] = [];
  const mf = new Miniflare({
    modules: true,
    script: await built.outputs[0].text(),
    compatibilityDate: "2024-12-01",
    compatibilityFlags: ["nodejs_compat"],
    kvNamespaces: ["KV"],
    bindings: {
      API_INGRESS_ORIGIN: "https://ingress.invalid",
      API_INGRESS_SECRET: "ab".repeat(32),
      ALERT_WEBHOOK_URL: "https://fixture.invalid/alert",
    },
    outboundService: async (r: import("miniflare").Request) => {
      requests.push(r.url);
      if (r.url === "https://fixture.invalid/alert") {
        sent.push(await r.text());
        return new Fixture(null, { status: 204 });
      }
      if (
        r.url !== "https://ingress.invalid/health/operations" ||
        r.headers.get("authorization") !== "Bearer " + "ab".repeat(32)
      )
        return new Fixture(null, { status: 403 });
      if (state === "offline") return new Fixture(null, { status: 502 });
      return Fixture.json({
        ok: true,
        checked_at:
          Math.floor(Date.now() / 1000) - (state === "stale" ? 300 : 0),
      });
    },
  });
  try {
    const worker = await mf.getWorker();
    const tick = async (next: string) => {
      state = next;
      expect((await worker.scheduled({ cron: "* * * * *" })).outcome).toBe(
        "ok",
      );
    };
    await tick("ok");
    await tick("offline");
    await tick("ok");
    expect(sent).toHaveLength(0);
    await tick("offline");
    await tick("stale");
    await tick("offline");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("failed two");
    await tick("ok");
    await tick("ok");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("recovered");
    expect(
      requests.filter((u) => u === "https://ingress.invalid/health/operations"),
    ).toHaveLength(8);
    expect(requests).toHaveLength(10);
  } finally {
    await mf.dispose();
  }
});

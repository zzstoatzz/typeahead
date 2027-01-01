import worker from "../../src/index";
import { statsDb } from "../../src/stats/stats-store";
import { recordSnapshot, recordExclusions } from "../../src/stats/corpus";
import { materializeStats } from "../../src/stats/enrichment";
import { database } from "./db";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
const dir = mkdtempSync("/tmp/test-66-");
const stats = database(dir, "stats"),
  control = database(dir, "control");
const tasks = [];
const ctx = {
  waitUntil(p) {
    tasks.push(p);
  },
};
globalThis.caches = {
  default: { match: async () => undefined, put: async () => {} },
};
const env = {
  KV: stats.KV,
  CONTROL_DB: control,
  STATS_DB: stats,
  SEARCH_BACKEND_URL: "http://127.0.0.1:18880",
  STATS_WINDOW_MS: "1",
  ADMIN_SECRET: crypto.randomUUID(),
  RATE_LIMITER: { limit: async () => ({ success: true }) },
};
try {
  const db = statsDb(env);
  await recordSnapshot(env);
  await recordExclusions(env.KV, env);
  const ask = async (path, status = 200, init = {}) => {
    const res = await worker.fetch(
      new Request("https://new-typeahead.waow.tech" + path, init),
      env,
      ctx,
    );
    console.log("CHECK", path, res.status);
    assert.equal(res.status, status);
    return res;
  };
  const a = await (
    await ask("/xrpc/tech.waow.typeahead.searchActors?q=alex&limit=5")
  ).json();
  const b = await (
    await ask("/xrpc/app.bsky.actor.searchActorsTypeahead?term=alex&limit=5")
  ).json();
  assert.equal(a.actors.length, 5);
  assert.deepEqual(a, b);
  await ask("/xrpc/app.bsky.actor.getProfile?actor=zzstoatzz.io");
  await ask("/first/a");
  await ask("/health/control");
  await ask("/admin/mod-overrides", 401);
  await ask("/admin/mod-overrides", 200, {
    headers: { Authorization: "Bearer " + env.ADMIN_SECRET },
  });
  await Promise.all(tasks);
  await materializeStats(db, env);
  const page = await (await ask("/stats")).text();
  const number = stats.db.query("select sum(searches) n from metrics").get().n;
  console.log(
    "CHECK",
    number,
    stats.db.query("select total from snapshots").get(),
    page.length,
  );
  assert.equal(number, 3);
  assert(page.length > 5000);
  await Promise.all(tasks);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

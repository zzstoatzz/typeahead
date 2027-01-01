import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { database } from "./db";
import {
  controlDb,
  recordIndexRequest,
  policySnapshot,
  blockDomain,
  unblockDomain,
} from "../../src/control/control-store";
import { statsDb } from "../../src/stats/stats-store";
import { materializeStats } from "../../src/stats/enrichment";
import { StatsTally } from "../../src/stats/stats-tally";
test("SQLite persists production queries across restart and rolls back partial writes", async () => {
  const dir = mkdtempSync("/tmp/ta-live-db-");
  try {
    const open = () =>
      database(dir, "control", import.meta.dir + "/../../migrations");
    const c = open();
    const db = controlDb({ CONTROL_DB: c as any });
    await recordIndexRequest(db, "did:plc:example", 1798785600);
    await blockDomain(db, "example.org", "test", 1798785600);
    const policy = await policySnapshot(db);
    expect(policy.blocked_domains).toEqual(["example.org"]);
    expect(policy.revision).toBe(2);
    await expect(
      db.batch([
        db.prepare("DELETE FROM blocked_domains"),
        db.prepare("INSERT INTO nonexistent VALUES('fail')"),
      ]),
    ).rejects.toThrow();
    c.db.close();
    const restored = open();
    const second = controlDb({ CONTROL_DB: restored as any });
    expect(await policySnapshot(second)).toEqual(policy);
    await unblockDomain(second, "example.org");
    restored.db.close();
    const stats = database(dir, "stats", import.meta.dir + "/../../migrations");
    const sd = statsDb({ STATS_DB: stats as any });
    const t = new StatsTally();
    t.search("test.example", 12, "engine", Date.now());
    await t.write(sd);
    await materializeStats(sd, stats);
    expect((await stats.KV.get("stats_data", "json")).metrics[0].searches).toBe(
      1,
    );
    stats.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

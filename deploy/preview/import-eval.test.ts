import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { importRuns, publishedRuns } from "./import-eval";
import { readSnapshot } from "../../src/eval/archive";
import report from "../../data/eval/runs/2026-11-16T07-25-35.153Z.json";

const page = '<select aria-label="run"><option value="' + report.run + '" selected>run</option></select><select><option value="other"></option></select>';

test("only collect complete run selectors", () => {
  expect(publishedRuns(page)).toEqual([report.run]);
  expect(() => publishedRuns(page.replace(report.run, "bad"))).toThrow();
  expect(() => publishedRuns("")).toThrow();
});

test("verified evaluation history survives a repeat import and rejects mismatched reports", async () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE kv(k TEXT PRIMARY KEY,v TEXT); INSERT INTO kv VALUES('other','untouched')");
    const load = async (path: string) => path ? JSON.stringify(report) : page;
    await expect(importRuns(db, async p => p ? load(p) : page.replace("2026-", "2025-"))).rejects.toThrow("Mismatched");
    expect(db.query("SELECT count(*) AS n FROM kv").get()).toEqual({ n: 1 });
    expect(await importRuns(db, load)).toEqual({ imported: 1, verified: 1 });
    expect(await importRuns(db, load)).toEqual({ imported: 0, verified: 1 });
    const kv = { async get(k:string) { return db.query<{v:string},[string]>("SELECT v FROM kv WHERE k=?").get(k)?.v ?? null; } };
    expect((await readSnapshot(kv, null)).report?.run).toBe(report.run);
    expect(await kv.get("other")).toBe("untouched");
  } finally { db.close(); }
});

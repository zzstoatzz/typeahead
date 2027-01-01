import { test, expect } from "bun:test";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { checkState } from "./state";

test("only the first seed may create databases", () => {
  const dir = mkdtempSync(tmpdir() + "/preview-state-");
  try {
    expect(() => checkState(dir)).toThrow("missing initial");
    writeFileSync(dir + "/initial.json", "[]");
    checkState(dir);
    renameSync(dir + "/initial.json", dir + "/initial.used");
    expect(() => checkState(dir)).toThrow("stats.db");
    writeFileSync(dir + "/stats.db", "data");
    expect(() => checkState(dir)).toThrow("control.db");
    writeFileSync(dir + "/control.db", "");
    expect(() => checkState(dir)).toThrow("control.db");
    writeFileSync(dir + "/control.db", "data");
    checkState(dir);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

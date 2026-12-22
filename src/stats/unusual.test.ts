import { describe, expect, test } from "bun:test";
import { FIRST_CLIENT } from "../first";
import { OWN_SOURCES } from "./metrics";
import { findUnusual, recentHours, type HourlySeries } from "./unusual";

// 2026-12-18 04:10 UTC: the last complete hour is 03:00–04:00
const NOW = Date.UTC(2026, 11, 18, 4, 10) / 1000;
const LAST = Math.floor(NOW / 3600) - 1;

/** `hours` hourly rows ending at the last complete hour, value from `at(hoursAgo)` */
function hourly(at: (ago: number) => number, hours = 200): [number, number][] {
  const rows: [number, number][] = [];
  for (let ago = hours - 1; ago >= 0; ago--) rows.push([LAST - ago, at(ago)]);
  return rows;
}

const steady = (base: number) => (ago: number) => base + ((ago * 7) % 5);

describe("findUnusual", () => {
  test("flags a 4,110 hour from an app that usually sends about 17", () => {
    const series: HourlySeries = {
      unknown: hourly((ago) => (ago === 0 ? 4110 : 15 + (ago % 5))),
      "bsky.app": hourly(steady(400)),
    };
    const { flags, checked } = findUnusual(series, NOW);
    expect(checked).toBe(2);
    expect(flags).toHaveLength(1);
    const [f] = flags;
    expect(f!.domain).toBe("unknown");
    expect(f!.hour).toBe(LAST);
    expect(f!.hits).toBe(4110);
    expect(f!.p50).toBe(17);
    expect(f!.tier).toBe("big");
    expect(Math.round(f!.ratio)).toBe(242);
    expect(f!.recurring).toBe(0);
  });

  test("ignores a small app going from 0 to 3", () => {
    const series: HourlySeries = {
      "dev.localhost": hourly((ago) => (ago === 2 ? 3 : 0)),
      "bsky.app": hourly(steady(400)),
    };
    expect(findUnusual(series, NOW).flags).toEqual([]);
  });

  test("ranks by searches above the usual, big before small", () => {
    const series: HourlySeries = {
      "bsky.app": hourly(steady(1000)),
      small: hourly((ago) => (ago === 3 ? 90 : 2)),
      medium: hourly((ago) => (ago === 5 ? 700 : 20)),
      large: hourly((ago) => (ago === 1 ? 900 : 10)),
    };
    const { flags } = findUnusual(series, NOW);
    expect(flags.map((f) => [f.domain, f.tier])).toEqual([
      ["large", "big"],
      ["medium", "big"],
      ["small", "small"],
    ]);
  });

  test("keeps only an app's biggest hour", () => {
    const series: HourlySeries = { app: hourly((ago) => (ago === 1 ? 300 : ago === 4 ? 900 : 10)) };
    const { flags } = findUnusual(series, NOW);
    expect(flags).toHaveLength(1);
    expect(flags[0]!.hits).toBe(900);
  });

  test("counts the days the same hour spiked before", () => {
    const series: HourlySeries = {
      cron: hourly((ago) => (ago % 24 === 0 ? 4000 : 17)),
      "bsky.app": hourly(steady(400)),
    };
    const [f] = findUnusual(series, NOW).flags;
    expect(f!.domain).toBe("cron");
    expect(f!.hour).toBe(LAST);
    expect(f!.recurring).toBe(7);
  });

  test("looks only at the last 24 complete hours", () => {
    const series: HourlySeries = { old: hourly((ago) => (ago === 30 ? 5000 : 10)) };
    expect(findUnusual(series, NOW).flags).toEqual([]);
  });

  test("caps the list", () => {
    const series: HourlySeries = {};
    for (let i = 0; i < 8; i++) series["app" + i] = hourly((ago) => (ago === i ? 500 + i : 5));
    expect(findUnusual(series, NOW).flags).toHaveLength(5);
  });

  test("never flags our own callers, and keeps them in the hour's total", () => {
    const series: HourlySeries = {
      [FIRST_CLIENT]: hourly((ago) => (ago === 1 ? 400 : 0)),
      "typeahead-ops": hourly((ago) => (ago === 1 ? 400 : 0)),
      "bsky.app": hourly(() => 400),
    };
    expect(findUnusual(series, NOW)).toEqual({ flags: [], checked: 1 });
    const { flags, checked } = findUnusual({ ...series, app: hourly((ago) => (ago === 1 ? 900 : 10)) }, NOW);
    expect(checked).toBe(2);
    expect(flags.map((f) => [f.domain, f.hourTotal])).toEqual([["app", 2100]]);
  });

  test("still flags smoke-testing, which other people's tests send too", () => {
    const series: HourlySeries = {
      "smoke-testing": hourly((ago) => (ago === 1 ? 400 : 0)),
      "bsky.app": hourly(steady(400)),
    };
    expect(findUnusual(series, NOW).flags.map((f) => f.domain)).toEqual(["smoke-testing"]);
  });

  test("knows /first's client name as our own", () => {
    expect(OWN_SOURCES.has(FIRST_CLIENT)).toBe(true);
  });

  test("empty data", () => {
    expect(findUnusual({}, NOW)).toEqual({ flags: [], checked: 0 });
    expect(findUnusual({ quiet: [] }, NOW)).toEqual({ flags: [], checked: 0 });
  });
});

describe("recentHours", () => {
  test("fills missing hours with zero, oldest first, ending at the last complete hour", () => {
    const out = recentHours({ a: [[LAST, 9], [LAST - 47, 2], [LAST + 1, 99]] }, "a", NOW);
    expect(out).toHaveLength(48);
    expect(out[0]).toBe(2);
    expect(out[47]).toBe(9);
    expect(out.slice(1, 47).every((v) => v === 0)).toBe(true);
    expect(recentHours({}, "missing", NOW, 4)).toEqual([0, 0, 0, 0]);
  });
});

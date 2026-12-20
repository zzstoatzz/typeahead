import { expect, test } from "bun:test";
import { computeAuthorityScore, computeAuthorityScoreBreakdown, pdsOrigin } from "./utils";

const NOW = Date.parse("2026-06-25T00:00:00.000Z");

test("computeAuthorityScoreBreakdown matches the legacy total", () => {
  const input = {
    followersCount: 308_569,
    followsCount: 629,
    postsCount: 37_792,
    createdAt: "2023-05-01T00:00:00.000Z",
  };
  const b = computeAuthorityScoreBreakdown(input, NOW);
  expect(b.score).toBe(computeAuthorityScore(input));
  expect(b.followersInfluence).toBeGreaterThan(500);
  expect(b.matureAccountBonus).toBe(60);
});

test("following almost nobody does not raise the score", () => {
  const score = (followersCount: number, followsCount: number) =>
    computeAuthorityScoreBreakdown({ followersCount, followsCount, postsCount: 0, createdAt: "2024-10-17T00:00:00.000Z" }, NOW).score;
  expect(score(764, 2)).toBe(score(764, 700));
  expect(score(764, 2)).toBeLessThan(score(3096, 608));
});

test("an account that follows about as many as follow it loses points", () => {
  const penalty = (followersCount: number, followsCount: number) =>
    computeAuthorityScoreBreakdown({ followersCount, followsCount, postsCount: 0 }, NOW).followBackPenalty;
  expect(penalty(40_000, 100_000)).toBe(-50);
  expect(penalty(40_000, 32_000)).toBe(-50);
  expect(penalty(40_000, 31_999)).toBe(0);
  expect(penalty(900, 1_000)).toBe(0);
  expect(penalty(100, 5_000)).toBe(0);
});

test("computeAuthorityScoreBreakdown penalizes very fresh accounts", () => {
  const b = computeAuthorityScoreBreakdown({
    followersCount: 1000,
    followsCount: 0,
    postsCount: 100,
    createdAt: "2026-06-24T12:00:00.000Z",
  }, NOW);
  expect(b.freshness.bucket).toBe("<24h");
  expect(b.freshness.penalty).toBe(-100);
  expect(b.score).toBe(200.04);
});

test("computeAuthorityScoreBreakdown floors fresh-account penalties at zero", () => {
  const b = computeAuthorityScoreBreakdown({
    followersCount: 0,
    followsCount: 0,
    postsCount: 0,
    createdAt: "2026-06-24T12:00:00.000Z",
  }, NOW);
  expect(b.score).toBe(0);
  expect(b.freshness.penalty).toBe(-100);
});

// pdsOrigin: the pds column is actor-controlled (their own identity doc) —
// anything we fetch from or hand to clients must be a plain https origin.
test("pdsOrigin accepts a plain https origin", () => {
  expect(pdsOrigin("https://pds.zat.dev")).toBe("https://pds.zat.dev");
  expect(pdsOrigin("https://pds.zat.dev/")).toBe("https://pds.zat.dev");
  expect(pdsOrigin("https://pds.example.com:8443")).toBe("https://pds.example.com:8443");
});

test("pdsOrigin rejects non-https, credentials, paths, and single-label hosts", () => {
  expect(pdsOrigin("http://pds.zat.dev")).toBeNull();
  expect(pdsOrigin("ftp://pds.zat.dev")).toBeNull();
  expect(pdsOrigin("https://user:pw@pds.zat.dev")).toBeNull();
  expect(pdsOrigin("https://pds.zat.dev/xrpc/evil?x=1")).toBeNull();
  expect(pdsOrigin("https://pds.zat.dev/?q=1")).toBeNull();
  expect(pdsOrigin("https://pds.zat.dev/#f")).toBeNull();
  expect(pdsOrigin("https://localhost")).toBeNull();
  expect(pdsOrigin("not a url")).toBeNull();
  expect(pdsOrigin("")).toBeNull();
});

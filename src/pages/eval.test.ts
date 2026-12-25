import { expect, test } from "bun:test";
import { evalPage } from "./eval";
import { historicalRelevance } from "../eval/relevance";
import { CORPUS_VERSION, HISTORY_QUERIES, PROVIDERS, reportSchema, type Observation, type Report } from "../eval/model";

const row: Observation = { id: "a", run: "r", corpus: "v1", provider: "typeahead", q: "alice.test", category: "exact handle", round: 0,
  startedAt: 1000, finishedAt: 1100, ms: 100, outcome: "ok", status: 200,
  actors: [{ did: "did:plc:alice", handle: "alice.test", displayName: '<script>alert("x")</script>' }], headers: {}, error: null, cooldownUntil: 0 };
const report: Report = { version: 1, run: "r", corpus: "v1", location: "local", startedAt: 1000, updatedAt: 1100, expected: 4,
  observations: [row, { ...row, id: "b", provider: "bluesky", ms: 200 }] };

test("page renders measured values and safely escapes upstream profile text", () => {
  const page = evalPage(reportSchema.parse(report));
  expect(page).toContain("A typical search takes 100 ms on typeahead and 200 ms on Bluesky");
  expect(page).toContain("typeahead answers searches fastest");
  expect(page).toContain("2 / 4 requests");
  expect(page).toContain("&lt;script&gt;");
  expect(page).not.toContain('<script>alert("x")');
  expect(page).not.toContain("fetch(");
  expect(page).not.toContain("<img");
  expect(page).not.toContain("NaN");
  // the collector looks for this address to confirm a run is on the page
  expect(page).toContain(`/eval/data.json?run=${encodeURIComponent(report.run)}`);
});

test("the headline follows the timings, ties included", () => {
  const slower = (ms: number) => evalPage({ ...report, observations: [{ ...row, ms }, report.observations[1]] });
  expect(slower(300)).toContain("Bluesky answers searches fastest, with typeahead second");
  expect(slower(200)).toContain("typeahead and Bluesky answer searches equally fast");
  expect(evalPage({ ...report, observations: [row] })).toContain("Not enough timings to compare speed");
});

test("each search compares first results and marks accounts typeahead did not return", () => {
  const other = { did: "did:plc:bob", handle: "bob.test" };
  const page = evalPage({ ...report, observations: [row, { ...report.observations[1], actors: [other, row.actors[0]] }] });
  expect(page).toContain('<span class="top other">bob.test</span><span class="verdict">first result differs</span>');
  expect(page.match(/<li class="absent">/g)).toHaveLength(1);
  expect(page).toContain('<li class="absent"><a href="https://aturi.to/did:plc:bob"');
  expect(evalPage(report)).toContain("same first result");
});

test("a planned search that was never collected is listed as such", () => {
  const page = evalPage({ ...report, queries: [{ q: row.q, category: row.category }, { q: "bob", category: "common prefix" }] });
  expect(page).toContain("<b>bob</b> <small>common prefix, not collected</small>");
});

test("empty and fallback states don't imply native comparison evidence", () => {
  expect(evalPage(null)).toContain("No sample collected yet");
  const page = evalPage({ ...report, observations: [{ ...row, headers: { "x-typeahead-engine": "bluesky" } }, report.observations[1]] });
  expect(page).toContain("1 typeahead answers came from Bluesky fallback");
  expect(page).toContain("over 0 matched cases");
  expect(page).toContain("no answer of ours");
});

test("weights change the score without new data, and forms pin the run", () => {
  expect(evalPage(report)).toContain("typeahead benchmark score 100");
  expect(evalPage(report)).toContain("Bluesky benchmark score 88");
  const page = evalPage(report, new URLSearchParams({ speed: "0", view: "metrics" }));
  expect(page).toContain("Bluesky benchmark score 100");
  expect(page).toContain("All of them score the same");
  expect(page).toContain('name="run" value="r"');
  expect(page).toContain('<details open><summary>All the numbers');
  expect(evalPage(report)).toContain('<details><summary>All the numbers');
});

test("the timing breakdown preserves provenance and marks missing attribution", () => {
  const page = evalPage(report);
  expect(page).toContain("Unattributed");
  expect(page).toContain("not captured");
  expect(page).toContain("no complete breakdown");
  const selected = evalPage(report, new URLSearchParams({ view: "timing", sample: "a" }));
  expect(selected).toContain('value="a" selected');
  expect(selected).toContain('name="run" value="r"');
  expect(selected).toContain("don’t add them up");
  expect(selected).toContain("Saved header: not captured");
});

test("three-provider runs show field coverage while old snapshots mark discarded fields unknown", () => {
  expect(evalPage(report)).toContain('<th scope="row">Verification</th><td>not captured</td>');
  const page = evalPage({ ...report, providers: ["typeahead", "bluesky", "tern"], actorFieldsVersion: 1, expected: 3,
    observations: [...report.observations, { ...row, id: "tern", provider: "tern",
      actors: [{ did: "did:plc:alice", handle: "alice.test", labels: [],
        verification: { verifiedStatus: "none", trustedVerifierStatus: "none" } }] }] });
  expect(page).toContain("Tern benchmark score");
  expect(page).toContain("Moderation labels");
  expect(page).not.toContain("not captured</td>");
});

test("method describes the selected manifest, and the bars the normalized weights", () => {
  const page = evalPage({ ...report, queries: [{ q: row.q, category: row.category }] }, new URLSearchParams({ speed: "10", availability: "20", exact: "10" }));
  expect(page).toContain("1 query × 2 passes × 2 services");
  expect(page).toContain('<span style="flex:25 1 0">speed');
  expect(page).toContain('<span style="flex:50 1 0">answers');
  expect(page).toContain("Missing verification means unknown, not unverified");
  expect(page).toContain("Page views only read saved data");
});

test("relevance shows this run and the trend over complete runs", () => {
  const observations = HISTORY_QUERIES.flatMap(({ q }) => PROVIDERS.map(provider => ({ ...row, id: provider + q, q, provider })));
  const entry = (run: string, day: number, rows: Observation[]) => ({ run, corpus: "v1", location: "local", startedAt: day * 86_400_000,
    completed: rows.length, expected: 60, hash: "0".repeat(64), relevance: historicalRelevance(rows) });
  const runs = [entry("c", 3, observations), entry("partial", 2, observations.slice(0, 9)), entry("a", 1, observations)];
  const full = { ...report, providers: [...PROVIDERS], expected: 60, observations };
  const page = evalPage(full, new URLSearchParams({ view: "relevance" }), runs);
  expect(page).toContain("agree with the other two 100 out of 100");
  expect(page).toContain('<details open><summary>Every run<');
  expect(page).toContain("across 2 runs");
  expect(page).not.toContain("run=partial&amp;view=relevance");
  expect(evalPage(full)).not.toContain("Agreement over");
  expect(evalPage(report)).toContain("needs answers from both");
});

test("home connections carry the speed, and a run without them says so instead of scoring the collector's times", () => {
  const providers = [...PROVIDERS];
  const v3: Report = { ...report, corpus: CORPUS_VERSION, providers, expected: 3, observations: providers.map(provider => ({ ...row, id: provider, corpus: CORPUS_VERSION, provider, ms: 7 })) };
  const samples = providers.flatMap((provider, i) => [1, 2].map(ask => ({ provider, q: "maria go", ask, network: "n", startedAt: 0, finishedAt: 1, cooldownUntil: 0,
    outcome: "ok" as const, measurement: "abc", probe: "Chicago, IL, Comcast", status: 200, headers: {}, error: null, ms: 111 * (i + 1), connectMs: 1 })));
  const page = evalPage({ ...v3, speed: { sequence: 0, samples } });
  expect(page).toContain('<th scope="row">New search, typical</th><td>111 ms</td><td>222 ms</td><td>333 ms</td>');
  expect(page).toContain('href="https://globalping.io/?measurement=abc"');
  expect(page).toContain("Chicago, IL, Comcast");
  expect(page).toContain("21 requests per service daily");
  expect(page.match(/data-tip="/g)).toHaveLength(6);
  expect(page).toContain("typeahead answers new searches fastest");
  const without = evalPage(v3);
  expect(without).toContain("speed is unscored");
  expect(without).toContain("benchmark score —");
});

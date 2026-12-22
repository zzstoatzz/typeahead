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
  expect(page).toContain("100 ms");
  expect(page).toContain("200 ms");
  expect(page).toContain("2 / 4 requests");
  expect(page).toContain("&lt;script&gt;");
  expect(page).not.toContain('<script>alert("x")');
  expect(page).not.toContain("fetch(");
  expect(page).not.toContain("<img");
});

test("filters apply to chart, summary and query details together", () => {
  const page = evalPage(report, new URLSearchParams({ pass: "2", metric: "results" }));
  expect(page).toContain("no observations match these filters");
  expect(page).not.toContain('<strong>alice.test</strong>');
  expect(page).toContain("results per query");
});

test("empty and fallback states don't imply native comparison evidence", () => {
  expect(evalPage(null)).toContain("no sample collected yet");
  const page = evalPage({ ...report, observations: [{ ...row, headers: { "x-typeahead-engine": "bluesky" } }, report.observations[1]] });
  expect(page).toContain("1 typeahead answers came from Bluesky fallback");
  expect(page).toContain("0 matched cases");
});

test("aggregate stays on the whole run while queries are inspected; forms pin that run", () => {
  const page = evalPage(report, new URLSearchParams({ category: "unmatched", view: "test-set" }));
  expect(page).toContain("no observations match these filters");
  expect(page).toContain("benchmark score 100");
  expect(page).toContain('name="run" value="r"');
  expect(page).toContain('id="test-set" open');
  expect(page).not.toContain('id="dimensions" open');
  expect(evalPage(report)).toContain('id="test-set"><summary>');
});

test("timing drill-down stays collapsed, preserves provenance and marks missing attribution", () => {
  const page = evalPage(report);
  expect(page).toContain('id="timing"><summary>where time goes');
  expect(page).toContain("unattributed");
  expect(page).toContain("not captured");
  expect(page).not.toContain("0% in the backend round trip");
  const selected = evalPage(report, new URLSearchParams({ view: "timing", sample: "a" }));
  expect(selected).toContain('id="timing" open');
  expect(selected).toContain('value="a" selected');
  expect(selected).toContain('name="run" value="r"');
  expect(selected).toContain("Do not add the bars");
  expect(page).not.toContain("NaN");
});

test("three-provider runs show field coverage while old snapshots mark discarded fields unknown", () => {
  expect(evalPage(report)).toContain("not captured");
  const page = evalPage({ ...report, providers: ["typeahead", "bluesky", "tern"], actorFieldsVersion: 1, expected: 3,
    observations: [...report.observations, { ...row, id: "tern", provider: "tern",
      actors: [{ did: "did:plc:alice", handle: "alice.test", labels: [],
        verification: { verifiedStatus: "none", trustedVerifierStatus: "none" } }] }] });
  expect(page).toContain("Tern benchmark score");
  expect(page).toContain("labels coverage");
  expect(page).toContain("verification coverage");
  expect(page).toContain("tern-text");
  expect(page).not.toContain("not captured</td>");
});

test("method describes the selected manifest and normalized weights", () => {
  const page = evalPage({ ...report, queries: [{ q: row.q, category: row.category }] }, new URLSearchParams({ speed: "10", availability: "20", exact: "10" }));
  expect(page).toContain("1 query × 2 passes × 2 services");
  expect(page).toContain("25% response speed · 50% successful answers · 25% exact-handle rank");
  expect(page).toContain("Field coverage is not scored");
  expect(page).toContain("Missing verification means unknown, not unverified");
  expect(page).toContain("Page views only read saved data");
  expect(page).not.toContain("20 queries · 2 passes");
});

test("relevance shows this run and the trend over complete runs", () => {
  const observations = HISTORY_QUERIES.flatMap(({ q }) => PROVIDERS.map(provider => ({ ...row, id: provider + q, q, provider })));
  const entry = (run: string, day: number, rows: Observation[]) => ({ run, corpus: "v1", location: "local", startedAt: day * 86_400_000,
    completed: rows.length, expected: 60, hash: "0".repeat(64), relevance: historicalRelevance(rows) });
  const runs = [entry("c", 3, observations), entry("partial", 2, observations.slice(0, 9)), entry("a", 1, observations)];
  const full = { ...report, providers: [...PROVIDERS], expected: 60, observations };
  const page = evalPage(full, new URLSearchParams({ view: "relevance" }), runs);
  expect(page).toContain("100 / 100 agreement with Bluesky and Tern");
  expect(page).toContain('id="relevance" open');
  expect(page).toContain("across 2 runs");
  expect(page).not.toContain("run=partial&amp;view=relevance");
  expect(page).not.toContain('name="pass"');
  expect(evalPage(full)).not.toContain("across runs");
  expect(evalPage(report)).toContain("needs answers from both services");
});

test("home connections carry the speed, and a run without them says so instead of scoring the collector's times", () => {
  const providers = [...PROVIDERS];
  const v3: Report = { ...report, corpus: CORPUS_VERSION, providers, expected: 3, observations: providers.map(provider => ({ ...row, id: provider, corpus: CORPUS_VERSION, provider, ms: 7 })) };
  const samples = providers.flatMap((provider, i) => [1, 2].map(ask => ({ provider, q: "maria go", ask, network: "n", startedAt: 0, finishedAt: 1, cooldownUntil: 0,
    outcome: "ok" as const, measurement: "abc", probe: "Chicago, IL, Comcast", status: 200, headers: {}, error: null, ms: 111 * (i + 1), connectMs: 1 })));
  const page = evalPage({ ...v3, speed: { sequence: 0, samples } });
  expect(page).toContain("<th>first ask, median</th><td>111 ms</td><td>222 ms</td><td>333 ms</td>");
  expect(page).toContain('href="https://globalping.io/?measurement=abc"');
  expect(page).toContain("Chicago, IL, Comcast");
  expect(page).toContain("21 requests per service daily");
  const without = evalPage(v3);
  expect(without).toContain("speed is unscored");
  expect(without).toContain("benchmark score —");
});

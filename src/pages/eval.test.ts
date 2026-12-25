import { expect, test } from "bun:test";
import { evalPage } from "./eval";
import { historicalRelevance } from "../eval/relevance";
import { CORPUS_VERSION, HISTORY_QUERIES, PROVIDERS, reportSchema, type Observation, type Report } from "../eval/model";

const row: Observation = { id: "a", run: "r", corpus: "v1", provider: "typeahead", q: "alice.test", category: "exact handle", round: 0,
  startedAt: 1000, finishedAt: 1100, ms: 100, outcome: "ok", status: 200,
  actors: [{ did: "did:plc:alice", handle: "alice.test", displayName: '<script>alert("x")</script>' }], headers: {}, error: null, cooldownUntil: 0 };
const report: Report = { version: 1, run: "r", corpus: "v1", location: "local", startedAt: 1000, updatedAt: 1100, expected: 4,
  observations: [row, { ...row, id: "b", provider: "bluesky", ms: 200 }] };

test("page renders measured values, escapes upstream text and keeps the collector's readback address", () => {
  const page = evalPage(reportSchema.parse({ ...report, observations: [{ ...row, actors: [{ did: "did:plc:alice", handle: '<script>alert("x")</script>' }] }, report.observations[1]] }));
  expect(page).toContain("100<small> ms</small>");
  expect(page).toContain("200<small> ms</small>");
  expect(page).toContain("&lt;script&gt;");
  expect(page).not.toContain('<script>alert("x")');
  expect(page).not.toContain("fetch(");
  expect(page).not.toContain("<img");
  expect(page).not.toContain("NaN");
  // the collector looks for this address to confirm a run is on the page
  expect(page).toContain(`/eval/data.json?run=${encodeURIComponent(report.run)}`);
});

test("everything but the score and speed starts folded, and ?view opens one part", () => {
  const page = evalPage(report);
  expect(page.match(/<details class="fold/g)).toHaveLength(6);
  expect(page).not.toMatch(/<details[^>]* open>/);
  expect(evalPage(report, new URLSearchParams({ view: "timing" })).match(/<details[^>]* open>/g)).toEqual(['<details class="fold " id="timing" open>']);
});

test("an answer lists every account once with its place at each service", () => {
  const bob = { did: "did:plc:bob", handle: "bob.test" };
  const page = evalPage({ ...report, observations: [row, { ...report.observations[1], actors: [bob, row.actors[0]] }] });
  expect(page).toContain("alice.test</a></th><td>1</td><td>2</td>");
  expect(page).toContain("bob.test</a></th><td>—</td><td>1</td>");
  expect(page.match(/<tr class="absent">/g)).toHaveLength(1);
  expect(page).toContain("1 of 1 differ");
  expect(evalPage(report)).toContain("1 with the same first answer");
});

test("a planned search that was never collected, and one that failed, say so", () => {
  const page = evalPage({ ...report, queries: [{ q: row.q, category: row.category }, { q: "bob", category: "common prefix" }],
    observations: [row, { ...report.observations[1], outcome: "http-error", actors: [], error: "HTTP 503" }] });
  expect(page).toContain("bob<span>not collected</span>");
  expect(page).toContain("Bluesky: HTTP 503");
  expect(page).toContain("1 failed");
});

test("empty and fallback states don't imply native comparison evidence", () => {
  expect(evalPage(null)).toContain("no sample collected yet");
  const page = evalPage({ ...report, observations: [{ ...row, headers: { "x-typeahead-engine": "bluesky" } }, report.observations[1]] });
  expect(page).toContain("1 of our answers came from Bluesky fallback");
  expect(page).toContain("typeahead benchmark score —");
});

test("weights change the score without new data, and forms pin the run", () => {
  expect(evalPage(report)).toContain("typeahead benchmark score 100");
  expect(evalPage(report)).toContain("Bluesky benchmark score 88");
  const page = evalPage(report, new URLSearchParams({ speed: "0" }));
  expect(page).toContain("Bluesky benchmark score 100");
  expect(page).toContain("0 / 40 / 20");
  expect(page).toContain('name="run" value="r"');
});

test("the timing breakdown preserves provenance and marks missing attribution", () => {
  const page = evalPage(report);
  expect(page).toContain("unattributed");
  expect(page).toContain("not captured");
  const selected = evalPage(report, new URLSearchParams({ view: "timing", sample: "a" }));
  expect(selected).toContain('value="a" selected');
  expect(selected).toContain("inside the slot request, overlapping");
  expect(selected).toContain("no saved header");
});

test("three-provider runs show field coverage while old snapshots mark discarded fields unknown", () => {
  expect(evalPage(report)).toContain('<th scope="row">verification field</th><td>not captured</td>');
  const page = evalPage({ ...report, providers: ["typeahead", "bluesky", "tern"], actorFieldsVersion: 1, expected: 3,
    observations: [...report.observations, { ...row, id: "tern", provider: "tern",
      actors: [{ did: "did:plc:alice", handle: "alice.test", labels: [],
        verification: { verifiedStatus: "none", trustedVerifierStatus: "none" } }] }] });
  expect(page).toContain("Tern benchmark score");
  expect(page).toContain('<th scope="row">verification field</th><td>0%</td><td>0%</td><td>100%</td>');
});

test("agreement shows this run and the trend over complete runs", () => {
  const observations = HISTORY_QUERIES.flatMap(({ q }) => PROVIDERS.map(provider => ({ ...row, id: provider + q, q, provider })));
  const entry = (run: string, at: number, rows: Observation[]) => ({ run, corpus: "v1", location: "local", startedAt: at * 86_400_000,
    completed: rows.length, expected: 60, hash: "0".repeat(64), relevance: historicalRelevance(rows) });
  const runs = [entry("c", 3, observations), entry("partial", 2, observations.slice(0, 9)), entry("a", 1, observations)];
  const full = { ...report, providers: [...PROVIDERS], expected: 60, observations };
  const page = evalPage(full, new URLSearchParams(), runs);
  expect(page).toContain("agreement<span>100 / 100</span>");
  expect(page).toContain("over 2 runs");
  expect(page).not.toContain("run=partial&amp;view=relevance");
  expect(evalPage(full)).not.toContain("over 2 runs");
  expect(evalPage(report)).toContain("agreement<span>—</span>");
});

test("home connections carry the speed, and a run without them says so instead of scoring the collector's times", () => {
  const providers = [...PROVIDERS];
  const v3: Report = { ...report, corpus: CORPUS_VERSION, providers, expected: 3, observations: providers.map(provider => ({ ...row, id: provider, corpus: CORPUS_VERSION, provider, ms: 7 })) };
  const samples = providers.flatMap((provider, i) => [1, 2].map(ask => ({ provider, q: "maria go", ask, network: "n", startedAt: 0, finishedAt: 1, cooldownUntil: 0,
    outcome: "ok" as const, measurement: "abc", probe: "Chicago, IL, Comcast", status: 200, headers: {}, error: null, ms: 111 * (i + 1), connectMs: 1 })));
  const page = evalPage({ ...v3, speed: { sequence: 0, samples } });
  const ms = (n: number) => `<td>${n}<small> ms</small></td>`;
  expect(page).toContain(`<th scope="row">new search, median</th>${ms(111)}${ms(222)}${ms(333)}`);
  expect(page).toContain('href="https://globalping.io/?measurement=abc"');
  expect(page).toContain("Chicago, IL, Comcast");
  expect(page.match(/data-readout="/g)).toHaveLength(6);
  const without = evalPage(v3);
  expect(without).toContain("no home timings in this run, so no score");
  expect(without).toContain("benchmark score —");
});

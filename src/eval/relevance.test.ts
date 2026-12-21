import { expect, test } from "bun:test";
import { observation } from "./fixture";
import { type Observation, type Provider } from "./model";
import { agreement, historicalRelevance, relevance, relevancePoints } from "./relevance";

const answer = (provider: Provider, names: string, fields: Partial<Observation> = {}) =>
  observation({ provider, q: "nate", actors: [...names].map(name => ({ did: `did:plc:${name}`, handle: `${name}.test` })), ...fields });

test("agreement counts their accounts in our answer and their first in our top three", () => {
  const rows = [answer("typeahead", "abcde"), answer("bluesky", "dax"), answer("tern", "cb")];
  const r = relevance(rows);
  expect(r.bluesky?.overlap).toBeCloseTo(200 / 3);
  expect(r).toMatchObject({ bluesky: { first: 0, queries: 1 }, tern: { overlap: 100, first: 100 }, between: { overlap: 0, first: 0 } });
  expect(relevancePoints(r)).toBeCloseTo((100 / 3 + 100) / 2);
});

test("a query counts once, our empty answer counts against us, and theirs says nothing", () => {
  const rows = [
    answer("typeahead", "a"), answer("bluesky", "a"),
    answer("typeahead", "a", { round: 1 }), answer("bluesky", "a", { round: 1 }),
    answer("typeahead", "", { q: "fig" }), answer("bluesky", "a", { q: "fig" }),
    answer("typeahead", "a", { q: "bob" }), answer("bluesky", "", { q: "bob" }),
  ];
  expect(agreement(rows, "typeahead", "bluesky")).toEqual({ overlap: 50, first: 50, queries: 2 });
});

test("failed and fallback answers are left out, and one service alone gives no points", () => {
  const theirs = answer("bluesky", "a");
  expect(agreement([answer("typeahead", "", { outcome: "http-error" }), theirs], "typeahead", "bluesky")).toBeNull();
  expect(agreement([answer("typeahead", "a", { headers: { "x-typeahead-engine": "bluesky" } }), theirs], "typeahead", "bluesky")).toBeNull();
  expect(relevancePoints(relevance([answer("typeahead", "a"), theirs]))).toBeNull();
});

test("runs are compared on the queries they all asked", () => {
  const rows = [answer("typeahead", "a"), answer("bluesky", "a"), answer("typeahead", "a", { q: "zzs" }), answer("bluesky", "b", { q: "zzs" })];
  expect(relevance(rows).bluesky?.queries).toBe(2);
  expect(historicalRelevance(rows).bluesky).toEqual({ overlap: 100, first: 100, queries: 1 });
});

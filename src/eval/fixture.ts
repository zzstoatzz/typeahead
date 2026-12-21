import type { Observation } from "./model";

export function observation(fields: Partial<Observation> = {}): Observation {
  return { id: "test", run: "run", corpus: "v1", provider: "typeahead", q: "alice.test", category: "exact handle", round: 0,
    startedAt: 100, finishedAt: 200, ms: 100, outcome: "ok", status: 200,
    actors: [{ did: "did:plc:alice", handle: "alice.test", displayName: "Alice" }], headers: {}, error: null, cooldownUntil: 0, ...fields };
}

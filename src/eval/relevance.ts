import { z } from "zod";
import { HISTORY_QUERIES, fallback, mean, type Observation, type Provider } from "./model";

export const RELEVANCE_VERSION = "relevance-v1";
const agreementSchema = z.object({
  /** Percent of the reference's accounts that are also in the answer. */
  overlap: z.number(),
  /** Percent of queries whose first account at the reference is in the answer's first three. */
  first: z.number(),
  queries: z.number().int().positive(),
});
export type Agreement = z.infer<typeof agreementSchema>;
export const relevanceSchema = z.object({
  version: z.string(), bluesky: agreementSchema.nullable(), tern: agreementSchema.nullable(),
  /** Tern against Bluesky: how far two other services agree with each other. */
  between: agreementSchema.nullable(),
});
export type Relevance = z.infer<typeof relevanceSchema>;

/** How much of `reference`'s answers `provider` gives. A query counts once, however often it was asked; one the reference answers with nobody says nothing. */
export function agreement(observations: readonly Observation[], provider: Provider, reference: Provider): Agreement | null {
  const key = (o: Observation) => JSON.stringify([o.q, o.round]);
  const usable = observations.filter(o => o.outcome === "ok" && !fallback(o));
  const theirs = new Map(usable.filter(o => o.provider === reference && o.actors.length).map(o => [key(o), o.actors.map(a => a.did)]));
  const byQuery = new Map<string, { overlap: number; first: number }[]>();
  for (const o of usable) {
    const expected = o.provider === provider ? theirs.get(key(o)) : undefined;
    if (!expected) continue;
    const ours = o.actors.map(a => a.did);
    const row = { overlap: 100 * expected.filter(did => ours.includes(did)).length / expected.length, first: ours.slice(0, 3).includes(expected[0]) ? 100 : 0 };
    byQuery.set(o.q, [...(byQuery.get(o.q) ?? []), row]);
  }
  const average = (pick: (row: { overlap: number; first: number }) => number) =>
    mean([...byQuery.values()].map(rows => mean(rows.map(pick)) ?? 0));
  const overlap = average(row => row.overlap), first = average(row => row.first);
  return overlap === null || first === null ? null : { overlap, first, queries: byQuery.size };
}

export function relevance(observations: readonly Observation[]): Relevance {
  return { version: RELEVANCE_VERSION, bluesky: agreement(observations, "typeahead", "bluesky"),
    tern: agreement(observations, "typeahead", "tern"), between: agreement(observations, "tern", "bluesky") };
}

/** Over the queries every saved run asked, so runs can be compared when the test set grows. */
export function historicalRelevance(observations: readonly Observation[]): Relevance {
  const asked = new Set<string>(HISTORY_QUERIES.map(query => query.q));
  return relevance(observations.filter(o => asked.has(o.q)));
}

export const agreementPoints = (a: Agreement | null) => a && (a.overlap + a.first) / 2;

/** 0 to 100: the mean of both measures against both services. Null without both. */
export function relevancePoints(r: Relevance): number | null {
  const bluesky = agreementPoints(r.bluesky), tern = agreementPoints(r.tern);
  return bluesky === null || tern === null ? null : (bluesky + tern) / 2;
}

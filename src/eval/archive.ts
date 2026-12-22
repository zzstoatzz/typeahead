import { z } from "zod";
import { reportSchema, type Report, type SpeedSample } from "./model";
import { SPEED_WEEK_MS } from "./speed";
import { RELEVANCE_VERSION, historicalRelevance, relevanceSchema } from "./relevance";

export const INDEX_KEY = "evaluation:index:v1";
export const HISTORY_LIMIT = 365;
export const entrySchema = z.object({
  run: z.string(), corpus: z.string(), location: z.string(), startedAt: z.number(),
  completed: z.number().int().nonnegative(), expected: z.number().int().positive(),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  relevance: relevanceSchema.optional(),
});
export type RunEntry = z.infer<typeof entrySchema>;
export const indexSchema = z.object({ version: z.literal(1), runs: z.array(entrySchema).max(HISTORY_LIMIT) })
  .refine(index => new Set(index.runs.map(r => r.run)).size === index.runs.length, "duplicate run");
export const reportKey = (hash: string) => `evaluation:run:${hash}`;

export async function digest(body: string): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)))].map(b => b.toString(16).padStart(2, "0")).join("");
}

export async function entryFor(report: Report): Promise<RunEntry> {
  return { run: report.run, corpus: report.corpus, location: report.location, startedAt: report.startedAt,
    completed: report.observations.filter(o => o.outcome !== "pending").length, expected: report.expected,
    hash: await digest(JSON.stringify(report)), relevance: historicalRelevance(report.observations) };
}

export interface SnapshotStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

async function savedReport(store: Pick<SnapshotStore, "get">, entry: RunEntry): Promise<Report> {
  const body = await store.get(reportKey(entry.hash));
  if (body === null || await digest(body) !== entry.hash) throw new Error("evaluation snapshot unavailable or checksum mismatch");
  const report = reportSchema.parse(JSON.parse(body));
  if (report.run !== entry.run) throw new Error("evaluation run mismatch");
  return report;
}

export async function publishReports(store: SnapshotStore, reports: Report[]): Promise<RunEntry[]> {
  const raw = await store.get(INDEX_KEY);
  const existing = raw === null ? [] : indexSchema.parse(JSON.parse(raw)).runs;
  const entries = new Map(existing.map(e => [e.run, e]));
  for (const input of reports) {
    const report = reportSchema.parse(input);
    const entry = await entryFor(report);
    const previous = entries.get(entry.run);
    if (previous && previous.hash !== entry.hash) throw new Error(`refusing to replace immutable run ${entry.run}`);
    if (!previous) {
      const key = reportKey(entry.hash);
      const body = JSON.stringify(report);
      await store.put(key, body);
      if (await store.get(key) !== body) throw new Error(`snapshot readback failed: ${entry.run}; index not updated`);
      entries.set(entry.run, entry);
    }
  }
  const runs = [...entries.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, HISTORY_LIMIT);
  for (const entry of runs) {
    if (entry.relevance?.version === RELEVANCE_VERSION) continue;
    try {
      entry.relevance = historicalRelevance((await savedReport(store, entry)).observations);
    } catch (error) {
      // an old run that cannot be read must not hold back a new one
      console.error({ event: "eval_relevance_unavailable", run: entry.run, error: String(error) });
    }
  }
  const body = JSON.stringify({ version: 1, runs });
  if (body !== raw) {
    await store.put(INDEX_KEY, body);
    if (await store.get(INDEX_KEY) !== body) throw new Error("index readback failed");
  }
  return runs;
}

export async function readSnapshot(store: Pick<SnapshotStore, "get">, run: string | null) {
  const raw = await store.get(INDEX_KEY);
  const runs = raw === null ? [] : indexSchema.parse(JSON.parse(raw)).runs;
  const selected = run === null ? runs[0] : runs.find(r => r.run === run);
  if (!selected) return { report: null, runs };
  return { report: await savedReport(store, selected), runs };
}

/** Home-connection timings from the week that ends with `report`. One run asks too few queries to stand alone. */
export async function readSpeedWeek(store: Pick<SnapshotStore, "get">, report: Report | null, runs: RunEntry[]): Promise<SpeedSample[]> {
  if (!report?.speed) return [];
  const earlier = runs.filter(r => r.corpus === report.corpus && r.startedAt < report.startedAt && r.startedAt > report.startedAt - SPEED_WEEK_MS);
  const samples = await Promise.all(earlier.map(async entry => {
    try {
      return (await savedReport(store, entry)).speed?.samples ?? [];
    } catch (error) {
      console.error({ event: "eval_speed_unavailable", run: entry.run, error: String(error) });
      return [];
    }
  }));
  return [...report.speed.samples, ...samples.flat()];
}

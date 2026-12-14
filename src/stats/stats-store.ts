import { d1Db, type SqlDb } from "../db";
import type { Env } from "../types";
import { StatsTally } from "./stats-tally";

export type StatsEnv = Pick<Env, "STATS_DB" | "STATS_WINDOW_MS">;

/** one statistics write, handed the store and the clock reading to file it under */
export type StatsWrite = (store: SqlDb, now: number) => Promise<void>;

/** The statistics store, the `typeahead-stats` D1 database. Every statistics
 *  write goes to it and every statistics read comes from it: the cron's KV
 *  materialization, rollup and profile, the /stats tail and source list, and
 *  the /source-icon known-source check.
 *
 *  It throws without the binding: a /stats that fails stops a deploy at its
 *  smoke test, where a page of nothing would look right and be wrong. */
export function statsDb(env: StatsEnv): SqlDb {
  if (!env.STATS_DB) throw new Error("this Worker has no STATS_DB binding");
  return d1Db(env.STATS_DB);
}

const WINDOW_MS = 10_000;
/** how far past its window a flush may run before another request takes over */
const FLUSH_GRACE_MS = 5_000;

let tally = new StatsTally();
/** until when the flush already scheduled is trusted to happen */
let flushDue = 0;

/** Count one thing after the response. Counts are held in this isolate's
 *  memory and written together: the first request of a window schedules the
 *  write in its own `waitUntil`, and the rest only add to the tally. The
 *  database is single-threaded, so what it sees has to follow the number of
 *  isolates, not the number of requests.
 *
 *  A count carries the clock reading of its own request, whenever it is
 *  written. A request that dies before its write leaves the tally where it
 *  is, and a later request takes the write over. The write neither delays nor
 *  fails a response; a failure is logged with what it lost, and is not
 *  retried, because a write that failed here may have landed. */
export function recordStats(ctx: Pick<ExecutionContext, "waitUntil">, env: StatsEnv, count: (tally: StatsTally, now: number) => void): void {
  const now = Date.now();
  count(tally, now);
  if (now < flushDue) return;
  const windowMs = env.STATS_WINDOW_MS === undefined ? WINDOW_MS : Number(env.STATS_WINDOW_MS);
  flushDue = now + windowMs + FLUSH_GRACE_MS;
  ctx.waitUntil(flush(env, windowMs));
}

async function flush(env: StatsEnv, windowMs: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, windowMs));
  const full = tally;
  tally = new StatsTally();
  flushDue = 0;
  try {
    await full.write(statsDb(env));
  } catch (error) {
    console.log(JSON.stringify({ event: "stats_write_failed", store: "d1", lost: full.size, error: error instanceof Error ? error.message : String(error) }));
  }
}

/** Write once, now, for a caller that has no request to outlive (the cron):
 *  a failure reaches the caller. */
export async function writeStats(env: StatsEnv, write: StatsWrite): Promise<void> {
  await write(statsDb(env), Date.now());
}

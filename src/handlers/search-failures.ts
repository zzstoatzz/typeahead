import { statsDb, type StatsEnv } from "../stats/stats-store";
import type { SqlDb } from "../db";
import type { Env } from "../types";
import { json } from "../utils";
import { postAlert, postWebhook } from "./alerts";

/** The schedule that runs the check, beside the hourly one. */
export const SEARCH_FAILURE_CRON = "* * * * *";

const BUCKET_MS = 300_000;
const TEN_MINUTES = 2, HOUR = 12;

export type Counted = { bucket: number; answered: number; failed: number };
/** 0 is fine, 1 is failing, 2 is failing badly */
export type Level = 0 | 1 | 2;

/** Sums over the last `buckets` 5-minute buckets, the unfinished one included. */
function sum(rows: readonly Counted[], last: number, buckets: number) {
  let answered = 0, failed = 0;
  for (const row of rows) {
    if (row.bucket <= last - buckets || row.bucket > last) continue;
    answered += row.answered;
    failed += row.failed;
  }
  return { answered, failed, rate: answered ? failed / answered : 0 };
}

/** How bad the failures are at one bucket. Replayed over 2026-11-20 to
 *  2026-12-27 the first level opened 21 times, each time on a real burst of
 *  503s; single failures, which happen on most days, never open it. */
export function levelAt(rows: readonly Counted[], bucket: number): Level {
  const recent = sum(rows, bucket, TEN_MINUTES), hour = sum(rows, bucket, HOUR);
  if (recent.failed >= 20 && recent.rate >= 0.25) return 2;
  if (recent.failed >= 5 && recent.rate >= 0.05) return 1;
  if (hour.failed >= 8 && hour.rate >= 0.03) return 1;
  return 0;
}

/** The worst level of the last hour: an incident ends after an hour without failures over the line. */
function levelOverHour(rows: readonly Counted[], bucket: number): Level {
  let worst: Level = 0;
  for (let at = bucket - HOUR + 1; at <= bucket; at++) {
    const level = levelAt(rows, at);
    if (level > worst) worst = level;
  }
  return worst;
}

const LEVEL = "search_failure_level", SINCE = "search_failure_since", TOLD = "search_failure_told";
const NAMES = ["ok", "failing", "down"] as const;

/** Read the counts and move the level: up at once, down after an hour under
 *  the line. The state is beside the counts and not in KV, where a read can
 *  be a minute old. `since` names the incident: it changes only when a new one opens. */
async function currentState(env: StatsEnv, now: number) {
  const db = statsDb(env);
  const bucket = Math.floor(now / BUCKET_MS);
  const [{ results: rows }, { results: saved }] = await Promise.all([
    // a rate limited search never reached the engine
    db.prepare(`SELECT bucket, SUM(hits) AS answered, SUM(CASE WHEN status >= 500 THEN hits ELSE 0 END) AS failed
      FROM request_buckets WHERE bucket > ?1 AND endpoint = 'search' AND status != 429 GROUP BY bucket`)
      .bind(bucket - 2 * HOUR).all<Counted>(),
    db.prepare("SELECT name, value FROM counters WHERE name IN (?1, ?2, ?3)").bind(LEVEL, SINCE, TOLD).all<{ name: string; value: number }>(),
  ]);
  const value = (name: string) => saved.find((row) => row.name === name)?.value ?? 0;
  const before = value(LEVEL), seen = levelAt(rows, bucket);
  const level = seen > before ? seen : before > 0 && levelOverHour(rows, bucket) === 0 ? 0 : before;
  const since = before > 0 ? value(SINCE) : bucket * (BUCKET_MS / 1000);
  if (level !== before) {
    await db.batch([setCounter(db, LEVEL, level), setCounter(db, SINCE, since)]);
    console.log(JSON.stringify({ event: "search_failure_level", before, level, since }));
  }
  const { rate: _r, ...recent } = sum(rows, bucket, TEN_MINUTES), { rate: _h, ...hour } = sum(rows, bucket, HOUR);
  return { db, level, since, told: value(TOLD), recent, hour };
}

const setCounter = (db: SqlDb, name: string, value: number) =>
  db.prepare("INSERT INTO counters (name, value) VALUES (?1, ?2) ON CONFLICT(name) DO UPDATE SET value = excluded.value").bind(name, value);

/** Runs every minute. Every answer the Worker gives is counted in
 *  request_buckets within about ten seconds, so this sees all failed searches
 *  and not the one in twenty the traces keep. It posts when failures open an
 *  incident, once more if they become much worse, and when they have stopped
 *  for an hour. */
export async function checkSearchFailures(env: Env, now = Date.now()): Promise<void> {
  const { db, level, told, recent, hour } = await currentState(env, now);
  if (level === told) return;
  const delivered = level === 0
    ? (await postWebhook(env, "**typeahead: searches work again** (an hour without a burst of failures)")).ok
    : (await postAlert(env, [
        level === 2 ? "**typeahead: search is down for many people**" : "**typeahead: searches are failing**",
        `${recent.failed} of ${recent.answered} searches failed in the last 10 minutes, ${hour.failed} of ${hour.answered} in the last hour. What to do: docs/operating.md, "When search is down".`,
        "https://typeahead.waow.tech/health/search",
      ].join("\n"))).delivered;
  // unsaid, it is tried again in a minute
  if (delivered) await setCounter(db, TOLD, level).run();
}

/** What phi polls to message the operator: public, 503 while searches fail.
 *  Reading it also moves the level, so it does not depend on the schedule. */
export async function handleSearchHealth(env: Env): Promise<Response> {
  const { level, since, recent, hour } = await currentState(env, Date.now());
  return json({ state: NAMES[level], since: level ? since : null, last_10_minutes: recent, last_hour: hour },
    level ? 503 : 200, { "Cache-Control": "no-store" });
}

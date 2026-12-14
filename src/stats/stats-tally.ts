import type { SqlDb, Stmt } from "../db";

type Metrics = { bucket: number; searches: number; totalMs: number; cacheHits: number; cacheMs: number };
type Traffic = { bucket: number; domain: string; hits: number };
type Requests = Traffic & { endpoint: string; status: number };

const bucketOf = (now: number) => Math.floor(now / 300_000);

// A statement takes its rows as one JSON array, so a write is a handful of
// statements however many apps the tally holds. `WHERE true` is how SQLite
// tells an upsert's ON CONFLICT from a join's ON.
const METRICS_SQL = `INSERT INTO metrics (hour, searches, total_ms, cache_hits, cache_ms)
  SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'), json_extract(value, '$[4]')
    FROM json_each(?1) WHERE true
  ON CONFLICT(hour) DO UPDATE SET
    searches = searches + excluded.searches, total_ms = total_ms + excluded.total_ms,
    cache_hits = cache_hits + excluded.cache_hits, cache_ms = cache_ms + excluded.cache_ms`;
const SOURCES_SQL = `INSERT INTO traffic_sources (domain, hits)
  SELECT json_extract(value, '$[1]'), SUM(json_extract(value, '$[2]'))
    FROM json_each(?1) WHERE true GROUP BY 1
  ON CONFLICT(domain) DO UPDATE SET hits = hits + excluded.hits`;
const TRAFFIC_SQL = `INSERT INTO traffic_buckets (bucket, domain, hits)
  SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]')
    FROM json_each(?1) WHERE true
  ON CONFLICT(bucket, domain) DO UPDATE SET hits = hits + excluded.hits`;
const REQUESTS_SQL = `INSERT INTO request_buckets (bucket, domain, endpoint, status, hits)
  SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'), json_extract(value, '$[4]')
    FROM json_each(?1) WHERE true
  ON CONFLICT(bucket, domain, endpoint, status) DO UPDATE SET hits = hits + excluded.hits`;

/** Rows one statement carries. X-Client is chosen by the caller, so a window
 *  can hold any number of apps, and D1 refuses a string over 2 MB: a row is
 *  under 150 bytes of JSON. */
const STATEMENT_ROWS = 5_000;

function statements(db: SqlDb, sql: string, rows: (string | number)[][]): Stmt[] {
  const out: Stmt[] = [];
  for (let at = 0; at < rows.length; at += STATEMENT_ROWS) {
    out.push(db.prepare(sql).bind(JSON.stringify(rows.slice(at, at + STATEMENT_ROWS))));
  }
  return out;
}

/** Counts held in memory until one write adds them to the statistics store.
 *  It holds numbers and strings only, so one request may write what others
 *  counted. */
export class StatsTally {
  readonly #metrics = new Map<number, Metrics>();
  readonly #traffic = new Map<string, Traffic>();
  readonly #requests = new Map<string, Requests>();

  /** One search, counted once and for the app that sent it. The all-time
   *  total on /stats and the per-app totals are the same searches only
   *  because nothing can count one without the other. */
  search(domain: string, ms: number, answeredBy: "engine" | "cache", now: number): void {
    const bucket = bucketOf(now);
    const metrics = this.#metrics.get(bucket) ?? { bucket, searches: 0, totalMs: 0, cacheHits: 0, cacheMs: 0 };
    if (answeredBy === "cache") {
      metrics.cacheHits += 1;
      metrics.cacheMs += ms;
    } else {
      metrics.searches += 1;
      metrics.totalMs += ms;
    }
    this.#metrics.set(bucket, metrics);
    const key = `${bucket} ${domain}`;
    const traffic = this.#traffic.get(key) ?? { bucket, domain, hits: 0 };
    traffic.hits += 1;
    this.#traffic.set(key, traffic);
  }

  /** One answer of any kind, under its app, endpoint and status. This is the
   *  only place non-2xx responses are counted anywhere we own. */
  request(domain: string, endpoint: string, status: number, now: number): void {
    const bucket = bucketOf(now);
    const key = `${bucket} ${domain} ${endpoint} ${status}`;
    const requests = this.#requests.get(key) ?? { bucket, domain, endpoint, status, hits: 0 };
    requests.hits += 1;
    this.#requests.set(key, requests);
  }

  /** what a failed write loses */
  get size() {
    const sum = (rows: Iterable<{ hits: number }>) => [...rows].reduce((total, row) => total + row.hits, 0);
    return { answers: sum(this.#requests.values()), searches: sum(this.#traffic.values()) };
  }

  /** Add every count to the store in one transaction: all of them or none. */
  async write(db: SqlDb): Promise<void> {
    const metrics = [...this.#metrics.values()].map((row) => [row.bucket, row.searches, row.totalMs, row.cacheHits, row.cacheMs]);
    const traffic = [...this.#traffic.values()].map((row) => [row.bucket, row.domain, row.hits]);
    const requests = [...this.#requests.values()].map((row) => [row.bucket, row.domain, row.endpoint, row.status, row.hits]);
    const batch = [
      ...statements(db, METRICS_SQL, metrics),
      ...statements(db, SOURCES_SQL, traffic),
      ...statements(db, TRAFFIC_SQL, traffic),
      ...statements(db, REQUESTS_SQL, requests),
    ];
    if (batch.length > 0) await db.batch(batch);
  }
}

import { z } from "zod";
import { ASKS, ENDPOINTS, LIMIT, PROVIDERS, cooldown, mean, percentile, type AttemptTiming, type Provider, type Speed, type SpeedSample } from "./model";

/** Ten queries, each asked twice: 20 requests per service, beside the 20 for answers. */
export const SPEED_QUERIES = 10;
export const SPEED_WEEK_MS = 7 * 86_400_000;
export const RESULT_TIMEOUT_MS = 30_000;
const API = "https://api.globalping.io/v1/measurements";
/** Consumer networks, taken in turn. A run starts one further along than the last. */
const NETWORKS = ["Comcast Cable Communications", "AT&T Enterprises", "Charter Communications", "Verizon"] as const;
const HEADERS = ["server-timing", "cdn-cache", "retry-after", "ratelimit-remaining", "ratelimit-reset", "x-typeahead-engine", "x-typeahead-failover"];

const GIVEN = "aaron abby adam adrian aisha alan alice amanda amber amy ana andrea angela anna anthony april ashley austin beatriz ben beth brandon brian caleb camila carla carlos carol catherine chloe chris claire connor daniel david deborah derek diana diego dominic elena eli elizabeth ella emma eric erin ethan eva felix fiona frank gabriel george grace greg hannah harry heather helen henry holly ian isaac isabel ivan jack jacob james jamie jason jennifer jeremy jesse jessica joel john jordan jose joseph josh julia julian karen kate katie keith kelly kenji kevin kim kyle laura lauren leah leo liam lily linda lisa logan louis lucas lucy luis luke madison marcus maria mark martin mary matt max megan melissa michael miguel miles monica natalie nathan nicole nina noah nora oliver olivia oscar owen pablo patrick paula peter philip priya rachel raj rebecca ricardo richard robert rosa ruth ryan sam sandra sara scott sean simon sofia sophie stefan stephanie steve susan tara taylor theo thomas tim tina tom tyler vanessa victor victoria vincent wendy will yuki zach zoe".split(" ");
const SURNAME = "ad al an ar ba be bl br ca ch cl co cr da de di do ed ev fe fi fl fo fr ga gi go gr ha he hi ho hu ja je jo ka ke ki kl ko la le li lo ma mc mi mo mu na ne no ol or pa pe ph po ra re ri ro ru sa sc sh si sm so st su ta th to tr va ve wa we wh wi wo ya yo za".split(" ");
/** Distinct from every other query of the same kind until the whole pool has been asked. */
const POOL = GIVEN.length * SURNAME.length;
const STRIDE = 7919;

/** Queries no earlier run has asked: half typed as names ("maria go"), half as handles ("mariago"). */
export function speedQueries(sequence: number): string[] {
  return Array.from({ length: SPEED_QUERIES }, (_, i) => {
    const at = ((sequence * SPEED_QUERIES + i) * STRIDE) % POOL;
    return GIVEN[Math.floor(at / SURNAME.length)] + (i % 2 ? "" : " ") + SURNAME[at % SURNAME.length];
  });
}

/** One query at a time: each service is asked twice in a row, from the probe that asks the others. */
export function speedReservation(speed: Speed, startedAt: number): SpeedSample | undefined {
  const index = speed.samples.length;
  const perQuery = PROVIDERS.length * ASKS;
  if (index >= SPEED_QUERIES * perQuery) return;
  const query = Math.floor(index / perQuery), step = index % perQuery;
  return { provider: PROVIDERS[(speed.sequence + query + Math.floor(step / ASKS)) % PROVIDERS.length],
    q: speedQueries(speed.sequence)[query], ask: step % ASKS + 1, network: NETWORKS[(speed.sequence + query) % NETWORKS.length],
    startedAt, finishedAt: null, cooldownUntil: 0, outcome: "pending", measurement: null, probe: null,
    status: null, headers: {}, error: null, ms: null, connectMs: null };
}

const resultSchema = z.object({
  status: z.string(),
  results: z.array(z.object({
    probe: z.object({ city: z.string(), state: z.string().nullable(), network: z.string() }),
    result: z.object({
      status: z.string(), failureSource: z.string().optional(), statusCode: z.number().int().optional(),
      headers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
      timings: z.object({ dns: z.number().nullable(), tcp: z.number(), tls: z.number().nullable(), firstByte: z.number(), download: z.number() }).optional(),
    }),
  })),
});

export type SpeedFetch = (url: string, init: RequestInit) => Promise<Response>;

export class Globalping {
  constructor(private readonly token: string, private readonly request: SpeedFetch, private readonly clock = Date.now) {}

  /** Starts one timing. `sameProbe` is an earlier measurement of the query, whose probe is used again. */
  async start(sample: SpeedSample, sameProbe: string | null): Promise<SpeedSample> {
    const url = new URL(ENDPOINTS[sample.provider]);
    try {
      const response = await this.request(API, {
        method: "POST", signal: AbortSignal.timeout(10_000), headers: { ...this.headers(), "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "http", target: url.hostname,
          locations: sameProbe ?? [{ country: "US", network: sample.network, tags: ["eyeball-network"], limit: 1 }],
          measurementOptions: { protocol: "HTTPS", request: { method: "GET", path: url.pathname,
            query: new URLSearchParams({ q: sample.q, limit: String(LIMIT) }).toString(), headers: { "X-Client": "bench" } } },
        }),
      });
      if (!response.ok) return this.excluded(sample, `Globalping answered ${response.status}`);
      return { ...sample, measurement: z.object({ id: z.string() }).parse(await response.json()).id };
    } catch (error) {
      return this.excluded(sample, error instanceof Error ? error.message : String(error));
    }
  }

  /** The finished sample, or null while the probe is still working. */
  async read(sample: SpeedSample): Promise<SpeedSample | null> {
    try {
      const response = await this.request(`${API}/${sample.measurement}`, { signal: AbortSignal.timeout(10_000), headers: this.headers() });
      if (!response.ok) throw new Error(`Globalping answered ${response.status}`);
      const measurement = resultSchema.parse(await response.json());
      if (measurement.status === "in-progress") return this.late(sample, "the probe did not finish in time");
      const [only] = measurement.results;
      if (!only) return this.excluded(sample, "no probe answered");
      return this.finished({ ...sample, probe: [only.probe.city, only.probe.state, only.probe.network].filter(Boolean).join(", ") }, only.result);
    } catch (error) {
      return this.late(sample, error instanceof Error ? error.message : String(error));
    }
  }

  private finished(sample: SpeedSample, result: z.infer<typeof resultSchema>["results"][number]["result"]): SpeedSample {
    const { statusCode: status, timings } = result;
    if (status === undefined || !timings) {
      const outcome = result.failureSource === "target" ? "failed" as const : "excluded" as const;
      return { ...this.excluded(sample, `probe result: ${result.status}`), outcome };
    }
    const now = this.clock();
    const all = new Headers();
    for (const [key, value] of Object.entries(result.headers ?? {})) all.set(key, String(value));
    const headers = Object.fromEntries(HEADERS.flatMap(key => { const value = all.get(key); return value === null ? [] : [[key, value]]; }));
    const ok = status >= 200 && status < 300;
    return { ...sample, finishedAt: now, status, headers, outcome: ok ? "ok" : "failed", error: ok ? null : `HTTP ${status}`,
      cooldownUntil: cooldown(status, all, now), ms: timings.firstByte + timings.download,
      connectMs: (timings.dns ?? 0) + timings.tcp + (timings.tls ?? 0) };
  }

  private late(sample: SpeedSample, error: string) {
    return this.clock() - sample.startedAt < RESULT_TIMEOUT_MS ? null : this.excluded(sample, error);
  }

  excluded(sample: SpeedSample, error: string): SpeedSample {
    return { ...sample, finishedAt: this.clock(), outcome: "excluded", error };
  }

  private headers() {
    return { Authorization: `Bearer ${this.token}`, "User-Agent": "typeahead-eval/1 (+https://typeahead.waow.tech)" };
  }
}

export const speedAttempts = (speed: Speed | undefined): AttemptTiming[] =>
  (speed?.samples ?? []).map(({ provider, startedAt, finishedAt, cooldownUntil }) => ({ provider, startedAt, finishedAt, cooldownUntil }));

/** 100 at 100 ms or less, 0 at a second or more, logarithmic between. */
export const speedPoints = (ms: number) => Math.min(100, Math.max(0, 100 * Math.log10(1000 / Math.max(ms, .001))));

/**
 * Only questions all three services were asked from the same probe count, so a probe
 * that dropped out, or an answer of ours that came from Bluesky, removes the question for everyone.
 */
export function speedSummary(samples: readonly SpeedSample[], providers: readonly Provider[]) {
  const grouped = new Map<string, SpeedSample[]>();
  for (const s of samples) {
    const key = JSON.stringify([s.q, s.ask]);
    grouped.set(key, [...(grouped.get(key) ?? []), s]);
  }
  const usable = (s: SpeedSample) => (s.outcome === "ok" || s.outcome === "failed")
    && !(s.provider === "typeahead" && (s.headers["x-typeahead-engine"] === "bluesky" || !!s.headers["x-typeahead-failover"]));
  const matched = [...grouped.values()].filter(rows => rows.length === providers.length && rows.every(usable));
  return {
    questions: matched.length, excluded: grouped.size - matched.length,
    /** The timings behind the figures, so a chart shows exactly what was counted. */
    samples: matched.flat(),
    providers: providers.map(provider => {
      const rows = matched.flatMap(group => group.filter(s => s.provider === provider));
      const asks = Array.from({ length: ASKS }, (_, i) => {
        const asked = rows.filter(s => s.ask === i + 1);
        const times = asked.flatMap(s => s.outcome === "ok" && s.ms !== null ? [s.ms] : []);
        return { medianMs: percentile(times, .5), p90Ms: percentile(times, .9), failures: asked.length - times.length, asked: asked.length, points: mean(asked.map(s => s.outcome !== "ok" || s.ms === null ? 0 : speedPoints(s.ms))) };
      });
      const points = asks.flatMap(a => a.points === null ? [] : [a.points]);
      return { provider, asks, points: points.length === ASKS ? mean(points) : null };
    }),
  };
}

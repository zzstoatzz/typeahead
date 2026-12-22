import { publishReports, readSnapshot, type SnapshotStore } from "./archive";
import { ASKS, GAP_MS, PROVIDERS, nextAllowed, reportSchema, type AttemptTiming, type Observation, type Report, type SpeedSample } from "./model";
import { newRun, nextRunAt, reservation, sample } from "./sampling";
import { Globalping, speedAttempts, speedReservation } from "./speed";

type ActiveRun = {
  report: Report;
  previous: AttemptTiming[];
  phase: "collect" | "speed" | "publish" | "verify";
  speedSequence?: number;
  manualRequest?: string;
};
interface Journal extends Pick<DurableObjectStorage, "setAlarm" | "getAlarm"> {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  list<T>(options: { prefix: string }): Promise<Map<string, T>>;
  delete(keys: string[]): Promise<number>;
}
const SITE = "https://typeahead.waow.tech";
const ATTEMPTS = "attempt:";
const TIMINGS = "timing:";
const POLL_MS = 2_000;
const QUERY_TIMINGS = PROVIDERS.length * ASKS;
const numbered = (prefix: string, i: number) => prefix + String(i).padStart(3, "0");

export class EvalRunner {
  private busy = false;

  constructor(
    private readonly state: Journal,
    private readonly snapshots: SnapshotStore,
    private readonly request: (url: string, init: RequestInit) => Promise<Response>,
    private readonly clock = Date.now,
    private readonly manualRequest?: string,
    private readonly globalpingToken?: string,
  ) {}

  async wake() {
    if (!this.busy && await this.state.getAlarm() === null && !this.busy) {
      await this.state.setAlarm(this.clock());
    }
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const active = await this.state.get<ActiveRun>("active") ?? await this.begin();
      if (!active) return;
      const attempts = await this.state.list<Observation>({ prefix: ATTEMPTS });
      const observations = [...attempts.values()];
      const latest = observations.at(-1);
      const timings = await this.state.list<SpeedSample>({ prefix: TIMINGS });
      const samples = [...timings.values()];
      const last = samples.at(-1) ?? latest;
      const report: Report = { ...active.report, observations, updatedAt: last?.finishedAt ?? last?.startedAt ?? active.report.updatedAt };
      if (active.speedSequence !== undefined && samples.length) report.speed = { sequence: active.speedSequence, samples };
      if (active.phase === "collect") {
        const next = reservation(report, this.clock());
        if (next && latest?.outcome !== "pending" && (!latest || latest.cooldownUntil === 0)) {
          const now = this.clock();
          const due = nextAllowed([...active.previous, ...observations], next.provider, now, active.manualRequest ? 80 : undefined);
          if (due <= now) {
            const key = numbered(ATTEMPTS, observations.length);
            await this.state.put(key, next);
            const result = await sample(next, this.request);
            await this.state.put(key, result);
            await this.state.setAlarm(this.clock() + (result.cooldownUntil > 0 ? 0 : GAP_MS));
            return;
          }
          if (!latest || due - now <= 30_000) {
            await this.state.setAlarm(due);
            return;
          }
        }
        active.phase = active.speedSequence === undefined ? "publish" : "speed";
        await this.state.put("active", active);
      }
      if (active.phase === "speed") {
        if (await this.time(active, observations, samples)) return;
        active.phase = "publish";
        await this.state.put("active", active);
      }
      if (active.phase === "publish") {
        await publishReports(this.snapshots, [report]);
        active.phase = "verify";
        await this.state.put("active", active);
        console.log({ event: "eval_published", run: report.run, observations: observations.length, expected: report.expected });
        await this.state.setAlarm(this.clock() + 65_000);
        return;
      }
      await this.verify(report);
      await this.state.put("lastStart", report.startedAt);
      if (active.manualRequest) await this.state.put("lastManualRequest", active.manualRequest);
      await this.state.delete([...attempts.keys(), ...timings.keys(), "active"]);
    } finally {
      this.busy = false;
    }
  }

  /** Moves the home-connection timings one step on. False when there is nothing left to ask. */
  private async time(active: ActiveRun, observations: Observation[], samples: SpeedSample[]): Promise<boolean> {
    if (!this.globalpingToken || active.speedSequence === undefined) return false;
    const globalping = new Globalping(this.globalpingToken, this.request, this.clock);
    const speed = { sequence: active.speedSequence, samples };
    const latest = samples.at(-1);
    if (latest?.outcome === "pending") {
      // without an id the request may or may not have gone out, so it is never sent again
      const result = latest.measurement ? await globalping.read(latest) : globalping.excluded(latest, "interrupted before the probe was asked");
      if (result) await this.state.put(numbered(TIMINGS, samples.length - 1), result);
      await this.state.setAlarm(this.clock() + (!result ? POLL_MS : result.cooldownUntil > 0 ? 0 : GAP_MS));
      return true;
    }
    if (latest && latest.cooldownUntil > 0) return false;
    // a whole query without one timing: Globalping is refusing us or down
    if (samples.length >= QUERY_TIMINGS && samples.slice(-QUERY_TIMINGS).every(s => s.outcome === "excluded")) return false;
    const now = this.clock();
    const next = speedReservation(speed, now);
    if (!next) return false;
    const due = nextAllowed([...active.previous, ...observations, ...speedAttempts(speed)], next.provider, now, active.manualRequest ? 80 : undefined);
    if (due > now) {
      if (due - now > 30_000) return false;
      await this.state.setAlarm(due);
      return true;
    }
    const key = numbered(TIMINGS, samples.length);
    await this.state.put(key, next);
    const probe = samples.find(s => s.q === next.q && s.outcome !== "excluded" && s.measurement);
    await this.state.put(key, await globalping.start(next, probe?.measurement ?? null));
    await this.state.setAlarm(now + POLL_MS);
    return true;
  }

  private async begin(): Promise<ActiveRun | undefined> {
    const lastStart = await this.state.get<number>("lastStart") ?? null;
    const manualRequest = this.manualRequest && this.manualRequest !== await this.state.get<string>("lastManualRequest")
      ? this.manualRequest : undefined;
    if (!manualRequest && this.clock() < nextRunAt(lastStart)) return;
    const { report: previous } = await readSnapshot(this.snapshots, null);
    if (!previous) throw new Error("seed evaluation must be present before scheduling");
    const due = nextRunAt(previous.startedAt);
    if (!manualRequest && this.clock() < due) {
      await this.verify(previous);
      await this.state.put("lastStart", previous.startedAt);
      console.log({ event: "eval_not_due", eligibleAt: new Date(due).toISOString() });
      return;
    }
    const report = newRun(this.clock(), "Cloudflare Workers");
    const active: ActiveRun = {
      report,
      previous: [...previous.observations.map(({ provider, startedAt, finishedAt, cooldownUntil }) =>
        ({ provider, startedAt, finishedAt, cooldownUntil })), ...speedAttempts(previous.speed)],
      phase: "collect",
      manualRequest,
    };
    if (this.globalpingToken) {
      // counted up before anything is asked, so an abandoned run's queries never come back as new ones
      active.speedSequence = await this.state.get<number>("nextSpeedSequence") ?? 0;
      await this.state.put("nextSpeedSequence", active.speedSequence + 1);
    } else {
      console.error({ event: "eval_speed_skipped", reason: "GLOBALPING_TOKEN is not set" });
    }
    await this.state.put("active", active);
    return active;
  }

  private async verify(report: Report) {
    const raw = await this.request(SITE + "/eval/data.json", { signal: AbortSignal.timeout(10_000) });
    if (!raw.ok) throw new Error(`eval data readback returned ${raw.status}`);
    const snapshot = reportSchema.safeParse(await raw.json());
    if (!snapshot.success || JSON.stringify(snapshot.data) !== JSON.stringify(reportSchema.parse(report))) {
      throw new Error(`latest public eval snapshot does not match ${report.run}`);
    }
    const page = await this.request(SITE + "/eval", { signal: AbortSignal.timeout(10_000) });
    if (!page.ok || !(await page.text()).includes(`/eval/data.json?run=${encodeURIComponent(report.run)}`)) {
      throw new Error(`latest public eval page does not show ${report.run}`);
    }
    console.log({ event: "eval_visible", run: report.run, observations: report.observations.length });
  }
}

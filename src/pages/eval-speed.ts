import { escHtml as esc } from "../utils";
import { percentile, type Observation, type Provider, type Report, type SpeedSample } from "../eval/model";
import type { speedSummary } from "../eval/speed";
import { NAMES, day, lineChart, millis, providerHeads, strips, tableRows, type Strip } from "./eval-charts";

type Home = ReturnType<typeof speedSummary>;
const ASKS = [
  { label: "New search", note: "never asked before" },
  { label: "Same search again", note: "seconds later, when it may be saved" },
];

/** A run's timings are minutes apart and runs are a day apart, so a long pause starts a new day. */
function byRun(samples: readonly SpeedSample[]): SpeedSample[][] {
  const runs: SpeedSample[][] = [];
  let last = -Infinity;
  for (const s of [...samples].sort((a, b) => a.startedAt - b.startedAt)) {
    if (s.startedAt - last > 6 * 3_600_000) runs.push([]);
    runs[runs.length - 1].push(s);
    last = s.startedAt;
  }
  return runs;
}

function daily(home: Home, providers: readonly Provider[]): string {
  const runs = byRun(home.samples.filter(s => s.ask === 1));
  if (runs.length < 2) return "";
  const lines = providers.map(provider => ({ name: NAMES[provider], className: provider,
    values: runs.map(rows => percentile(rows.flatMap(s => s.provider === provider && s.outcome === "ok" && s.ms !== null ? [s.ms] : []), .5)) }));
  const at = runs.map(rows => rows[0].startedAt);
  return `<h3>New searches, run by run <span>typical ms</span></h3>${lineChart({ at, lines,
    label: `Typical new search by run. ${lines.map(l => `${l.name}: ${l.values.map((v, i) => `${day(at[i])} ${millis(v)}`).join(", ")}`).join(". ")}` })}
    <p class="note">Each run is about ten searches per service, so one good or bad run is a hint, not proof. Dates are UTC.</p>`;
}

function everyTiming(report: Report, home: Home, providers: readonly Provider[], open: boolean): string {
  const own = report.speed?.samples ?? [];
  const cell = (s: SpeedSample | undefined) => {
    if (!s) return "—";
    const text = s.outcome === "ok" ? millis(s.ms) : s.outcome === "failed" ? "failed" : "—";
    return s.measurement ? `<a href="https://globalping.io/?measurement=${esc(encodeURIComponent(s.measurement))}">${text}</a>` : text;
  };
  const summary = ASKS.flatMap(({ label }, i) => [
    [`${label}, typical`, ...home.providers.map(p => millis(p.asks[i].medianMs))],
    [`${label}, slowest 1 in 10`, ...home.providers.map(p => millis(p.asks[i].p90Ms))],
    [`${label}, failed`, ...home.providers.map(p => `${p.asks[i].failures} / ${p.asks[i].asked}`)],
  ]);
  const questions = [...new Set(own.map(s => s.q))].flatMap(q => ASKS.map((_, i) => {
    const asked = own.filter(s => s.q === q && s.ask === i + 1);
    const probe = asked.find(s => s.probe)?.probe;
    return [i ? `<span class="again">again</span>` : `${esc(q)}${probe ? `<small>${esc(probe)}</small>` : ""}`, ...providers.map(p => cell(asked.find(s => s.provider === p)))];
  }));
  const head = (first: string) => `<thead><tr><th scope="col">${first}</th>${providerHeads(providers)}</tr></thead>`;
  return `<details${open ? " open" : ""}><summary>Every timing in this run</summary><div class="scroll"><table>${head("Past seven days")}<tbody>${tableRows(summary)}</tbody></table>
    ${questions.length ? `<table>${head("This run")}<tbody>${tableRows(questions)}</tbody></table>` : ""}</div></details>`;
}

export function evalSpeed(report: Report, week: SpeedSample[], home: Home, providers: readonly Provider[], open: boolean): string {
  const places = new Set(week.flatMap(s => s.probe ? [s.probe] : [])).size;
  const groups: Strip[] = ASKS.map(({ label, note }, i) => ({ title: label, note, lanes: home.providers.map(({ provider, asks }) => ({
    provider, median: asks[i].medianMs, note: asks[i].failures ? `${asks[i].failures} failed` : "",
    dots: home.samples.flatMap(s => s.provider === provider && s.ask === i + 1 && s.outcome === "ok" && s.ms !== null
      ? [{ ms: s.ms, faint: s.startedAt < report.startedAt, tip: `${NAMES[provider]}  ${millis(s.ms)}\n“${s.q}”\n${s.probe ? `${s.probe}\n` : ""}${day(s.startedAt)}` }] : []),
  })) }));
  return `<section id="speed"><div class="lead"><h2>Speed from people’s homes</h2>
    <p>Each dot is one search, timed from a US home connection. The bar marks the typical one. Bright dots are from this run, faded ones from earlier in the week.</p>
    <p class="note">${home.providers[0].asks[0].asked} searches, each asked twice, from ${places} connections. The same connection asks every service.${home.excluded ? ` Another ${home.excluded} asks are left out for everyone because a connection dropped or an answer was a fallback.` : ""}</p></div>
    <div>${strips(groups)}${daily(home, providers)}${everyTiming(report, home, providers, open)}</div></section>`;
}

/** Runs before v3 have only the collector's own times. */
export function collectorSpeed(report: Report, providers: readonly Provider[]): string {
  const rounds = [...new Set(report.observations.map(o => o.round))].sort((a, b) => a - b);
  const timed = (provider: Provider, round: number): Observation[] => report.observations.filter(o => o.provider === provider && o.round === round);
  return `<section id="speed"><div class="lead"><h2>Speed from one place</h2>
    <p>Each dot is one search, timed from ${esc(report.location)}. The bar marks the typical one.</p>
    <p class="note">This run is from before Dec 22, when timing moved to home connections, so its speeds and score don’t compare with later runs.</p></div>
    <div>${strips(rounds.map(round => ({ title: rounds.length > 1 ? `Pass ${round + 1}` : "Every search", note: "", lanes: providers.map(provider => {
      const rows = timed(provider, round);
      const ok = rows.flatMap(o => o.outcome === "ok" && o.ms !== null ? [{ q: o.q, ms: o.ms }] : []);
      const failed = rows.filter(o => o.outcome !== "pending").length - ok.length;
      return { provider, median: percentile(ok.map(o => o.ms), .5), note: failed ? `${failed} failed` : "",
        dots: ok.map(o => ({ ms: o.ms, faint: false, tip: `${NAMES[provider]}  ${millis(o.ms)}\n“${o.q}”` })) };
    }) })))}</div></section>`;
}

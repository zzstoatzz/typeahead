import { escHtml as esc } from "../utils";
import { percentile, type Provider, type Report, type SpeedSample } from "../eval/model";
import type { speedSummary } from "../eval/speed";
import { NAMES, amount, day, lines, millis, strip, table, type Lane } from "./eval-charts";

type Home = ReturnType<typeof speedSummary>;
const ASKS = ["new search", "same again"];
const plain = (ms: number) => `${amount(ms)} ms`;

/** A run's timings are minutes apart and runs a day apart, so a long pause starts a new run. */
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

function card(source: string, views: { id: string; label: string; body: string }[]): string {
  const buttons = views.length < 2 ? "" : `<span class="range-btns">${views.map((v, i) => `<button type="button" data-view="${v.id}" aria-pressed="${i === 0}"${i ? "" : ' class="active"'}>${v.label}</button>`).join("")}</span>`;
  return `<section class="card" id="speed"><div class="card-head"><h2>speed <span>${source}</span></h2>${buttons}</div>${views.map((v, i) => `<div id="${v.id}"${i ? " hidden" : ""}>${v.body}</div>`).join("")}</section>`;
}
const longest = (views: Lane[][]) => Math.max(1, ...views.flat().flatMap(lane => lane.dots.map(d => d.ms)));

export function homeSpeed(report: Report, home: Home): string {
  const asks = ASKS.map((_, i): Lane[] => home.providers.map(({ provider, asks: summary }) => ({
    provider, median: summary[i].medianMs, failed: summary[i].failures,
    dots: home.samples.flatMap(s => s.provider === provider && s.ask === i + 1 && s.outcome === "ok" && s.ms !== null
      ? [{ ms: s.ms, faint: s.startedAt < report.startedAt, tip: [`${NAMES[provider]} ${plain(s.ms)}`, s.q, s.probe, day(s.startedAt)].filter(Boolean).join("\n") }] : []),
  })));
  const views = ASKS.map((label, i) => ({ id: `speed-${i + 1}`, label, body: strip(asks[i], longest(asks)) }));
  const runs = byRun(home.samples.filter(s => s.ask === 1));
  if (runs.length > 1) {
    const series = home.providers.map(({ provider }) => ({ name: NAMES[provider], className: provider,
      values: runs.map(rows => percentile(rows.flatMap(s => s.provider === provider && s.outcome === "ok" && s.ms !== null ? [s.ms] : []), .5)) }));
    views.push({ id: "speed-days", label: "by day", body: lines(runs.map(rows => rows[0].startedAt), series, 0, `median new search in milliseconds over ${runs.length} runs`) });
  }
  return card("US homes, 7 days", views);
}

/** Runs before v3 have only the collector's own times. */
export function collectorSpeed(report: Report, providers: readonly Provider[]): string {
  const rounds = [...new Set(report.observations.map(o => o.round))].sort((a, b) => a - b);
  const passes = rounds.map(round => providers.map((provider): Lane => {
    const rows = report.observations.filter(o => o.provider === provider && o.round === round && o.outcome !== "pending");
    const ok = rows.flatMap(o => o.outcome === "ok" && o.ms !== null ? [{ ms: o.ms, faint: false, tip: `${NAMES[provider]} ${plain(o.ms)}\n${o.q}` }] : []);
    return { provider, median: percentile(ok.map(o => o.ms), .5), failed: rows.length - ok.length, dots: ok };
  }));
  return card(esc(report.location), passes.map((lanes, i) => ({ id: `speed-${i + 1}`, label: `pass ${i + 1}`, body: strip(lanes, longest(passes)) })));
}

export function everyTiming(report: Report, home: Home, providers: readonly Provider[]): string {
  const own = report.speed?.samples ?? [];
  const cell = (s: SpeedSample | undefined) => {
    if (!s) return "—";
    const text = s.outcome === "ok" ? millis(s.ms) : s.outcome === "failed" ? "failed" : "—";
    return s.measurement ? `<a href="https://globalping.io/?measurement=${esc(encodeURIComponent(s.measurement))}">${text}</a>` : text;
  };
  const summary = ASKS.flatMap((label, i) => [
    [`${label}, median`, ...home.providers.map(p => millis(p.asks[i].medianMs))],
    [`${label}, p90`, ...home.providers.map(p => millis(p.asks[i].p90Ms))],
  ]);
  const questions = [...new Set(own.map(s => s.q))].flatMap(q => ASKS.map((_, i) => {
    const asked = own.filter(s => s.q === q && s.ask === i + 1);
    return [i ? `<span class="dim">again</span>` : esc(q), ...providers.map(p => cell(asked.find(s => s.provider === p)))];
  }));
  return table("speed, 7 days", providers, summary) + (questions.length ? `<details class="more"><summary>every timing in this run</summary>${table("search", providers, questions)}</details>` : "");
}

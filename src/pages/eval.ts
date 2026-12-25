import { FAVICON } from "../types";
import { escHtml as esc } from "../utils";
import { THEME_CSS, THEME_HEAD, THEME_SCRIPT } from "./theme";
import { CORPUS_VERSION, reportProviders, fallback, mean, pairs, summarize, type Provider, type Report, type SpeedSample } from "../eval/model";
import { score, weightsFrom } from "../eval/score";
import type { RunEntry } from "../eval/archive";
import { speedSummary } from "../eval/speed";
import { CHART_SCRIPT, EVAL_CHART_CSS, NAMES, amount, millis, providerHeads, tableRows } from "./eval-charts";
import { evalAnswers, evalFields } from "./eval-answers";
import { evalMethod } from "./eval-method";
import { evalRelevance } from "./eval-relevance";
import { evalScore, scoreFigures, scoreGap } from "./eval-score";
import { collectorSpeed, evalSpeed } from "./eval-speed";
import { evalTiming } from "./eval-timing";
import { EVAL_CSS } from "./eval-style";

const PLACES = ["first", "second", "third"];
const list = (parts: string[]) => parts.length < 3 ? parts.join(" and ") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;

const WHEN = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" });

type Typical = { provider: Provider; ms: number | null }[];

/** The page's headline: who answers fastest, and where typeahead comes. */
function headline(typical: Typical, search: string): string {
  const timed = typical.flatMap(({ provider, ms }) => ms === null ? [] : [{ provider, ms: Math.round(ms) }]).sort((a, b) => a.ms - b.ms);
  const ours = timed.find(t => t.provider === "typeahead");
  if (!ours || timed.length < 2) return "Not enough timings to compare speed";
  if (ours.ms > timed[0].ms) return `${NAMES[timed[0].provider]} answers ${search} fastest, with typeahead ${PLACES[timed.filter(t => t.ms < ours.ms).length]}`;
  const tied = timed.filter(t => t.ms === ours.ms && t !== ours);
  return tied.length ? `typeahead and ${list(tied.map(t => NAMES[t.provider]))} answer ${search} equally fast` : `typeahead answers ${search} fastest`;
}

export function evalPage(saved: Report | null, params = new URLSearchParams(), runs: RunEntry[] = [], week: SpeedSample[] = saved?.speed?.samples ?? []): string {
  const place = (location: string) => location === "Cloudflare Workers (ENAM placement hint)" ? "Cloudflare Workers" : location;
  const report = saved && { ...saved, location: place(saved.location) };
  const page = (picker: string, body: string, footer: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>eval · actor search</title><meta name="robots" content="noindex">${FAVICON}${THEME_HEAD}<style>${THEME_CSS}${EVAL_CSS}${EVAL_CHART_CSS}</style></head><body><main>
  <header><a class="wordmark" href="/">typeahead</a><nav><a href="/stats">stats</a><a href="/docs">docs</a><button class="theme-btn" id="theme-toggle">theme: auto</button></nav></header>
  ${picker}${body}<footer>${footer}</footer></main><script>${THEME_SCRIPT}${CHART_SCRIPT}</script></body></html>`;
  if (!report) return page("", `<h1>No sample collected yet</h1><p class="dek">The first run hasn’t been saved.</p>`, "<span>0 saved runs</span>");

  const state = new URLSearchParams(params);
  state.set("run", report.run);
  const view = params.get("view");
  const hidden = (except: string[]) => [...state].filter(([key]) => !except.includes(key)).map(([key, v]) => `<input type="hidden" name="${esc(key)}" value="${esc(v)}">`).join("");
  const { observations } = report;
  const providers = reportProviders(report);
  // runs before v3 were timed only by the collector; their pages keep that score
  const home = report.corpus === CORPUS_VERSION || report.speed ? speedSummary(week, providers) : undefined;
  const weights = weightsFrom(params);
  const result = score(observations, weights, providers, home);
  const summaries = providers.map(p => summarize(observations.filter(o => o.provider === p)));
  const typical: Typical = home ? home.providers.map(p => ({ provider: p.provider, ms: p.asks[0].medianMs })) : providers.map((provider, i) => ({ provider, ms: summaries[i].medianMs }));
  const timed = typical.filter(t => t.ms !== null);
  const failed = summaries.reduce((n, s) => n + s.failures, 0);
  const dek = [
    timed.length ? `A typical ${home ? "new " : ""}search takes ${list(timed.map(t => `${millis(t.ms)} on ${NAMES[t.provider]}`))}, ${home ? "timed from US home connections over the past week" : `timed from one place: ${esc(report.location)}`}.` : "",
    failed ? `${failed} test ${failed === 1 ? "search" : "searches"} failed.` : "",
    scoreGap(result),
  ].filter(Boolean).join(" ");
  const notices = [
    home && !report.speed ? "This run has no home-connection timings, so speed is unscored." : "",
    result.excluded ? `${result.excluded} incomplete or fallback cases are left out of the score.` : "",
    observations.some(fallback) ? `${observations.filter(fallback).length} typeahead answers came from Bluesky fallback.` : "",
  ].filter(Boolean);
  const options = runs.length ? runs : [{ run: report.run, startedAt: report.startedAt, location: report.location }];
  const picker = `<form class="run" action="/eval" method="get">${hidden(["run", "view", "sample"])}<label for="run">Run</label><select id="run" name="run">${options.map(r => `<option value="${esc(r.run)}"${r.run === report.run ? " selected" : ""}>${WHEN.format(r.startedAt)} UTC${place(r.location) === "Cloudflare Workers" ? "" : ` · ${esc(r.location)}`}</option>`).join("")}</select><button>View</button></form>`;

  const matched = pairs(observations);
  const both = matched.filter(p => p.a.actors.length && p.b.actors.length);
  const metrics = [
    ["Collector median", ...summaries.map(s => millis(s.medianMs))],
    ["Collector mean", ...summaries.map(s => millis(s.averageMs))],
    ["Collector p90", ...summaries.map(s => millis(s.p90Ms))],
    ["Successful / completed", ...summaries.map(s => `${s.ok} / ${s.completed}`)],
    ["Failed / pending", ...summaries.map(s => `${s.failures} / ${s.pending}`)],
    ["Exact handle first", ...summaries.map(s => `${amount(s.exactPct, "%")} of ${s.exactCount}`)],
    ["Empty answers", ...summaries.map(s => amount(s.emptyPct, "%"))],
    ["Mean results", ...summaries.map(s => amount(s.results))],
    ["Accounts with a label", ...summaries.map(s => report.actorFieldsVersion ? amount(s.labeledPct, "%") : "not captured")],
    ["Verified accounts", ...summaries.map(s => report.actorFieldsVersion ? amount(s.verifiedPct, "%") : "not captured")],
    ["Cache hit / miss / unknown", ...summaries.map(s => `${s.hits} / ${s.misses} / ${s.unknownCache}`)],
  ];
  return page(picker, `<h1>${headline(typical, home ? "new searches" : "searches")}</h1><p class="dek">${dek}</p>
  ${scoreFigures(result)}${notices.map(n => `<p class="notice">${n}</p>`).join("")}
  ${home ? home.questions ? evalSpeed(report, week, home, providers, view === "speed") : "" : collectorSpeed(report, providers)}
  ${evalRelevance(report, runs, view === "relevance")}
  ${evalAnswers(report, providers)}
  ${evalFields(report, providers, summaries)}
  ${evalTiming(report, state)}
  ${evalScore(result, weights, providers, hidden(["speed", "availability", "exact", "view"]), `/eval?${new URLSearchParams({ run: report.run, view: "dimensions" }).toString()}#dimensions`)}
  ${evalMethod(report, !!home)}
  <section id="metrics"><div class="lead"><h2>Everything else</h2><p>The rest of what this run recorded.</p></div>
    <details${view === "metrics" ? " open" : ""}><summary>All the numbers</summary><div class="scroll"><table><thead><tr><th scope="col">From the collector</th>${providerHeads(providers)}</tr></thead><tbody>${tableRows(metrics)}</tbody></table></div>
    <p class="note">Against Bluesky: ${amount(mean(matched.flatMap(p => p.overlap === null ? [] : [p.overlap])), "%")} of all accounts shared, same first result on ${both.filter(p => p.sameFirst).length} of ${both.length}, over ${matched.length} matched cases.</p></details></section>`,
    `<span>${options.length} saved ${options.length === 1 ? "run" : "runs"}</span><a href="/eval/data.json?run=${encodeURIComponent(report.run)}">Download this run</a>`);
}

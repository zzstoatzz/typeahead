import { FAVICON } from "../types";
import { escHtml as esc } from "../utils";
import { THEME_CSS, THEME_HEAD, THEME_SCRIPT } from "./theme";
import { CORPUS_VERSION, reportProviders, fallback, summarize, type Report, type SpeedSample } from "../eval/model";
import { DIMENSIONS, score, weightsFrom } from "../eval/score";
import type { RunEntry } from "../eval/archive";
import { relevance, relevancePoints } from "../eval/relevance";
import { speedSummary } from "../eval/speed";
import { CHEVRON, EVAL_SCRIPT, NAMES, amount, dot, millis, picker, table } from "./eval-charts";
import { evalAnswers } from "./eval-answers";
import { evalRelevance } from "./eval-relevance";
import { collectorSpeed, everyTiming, homeSpeed } from "./eval-speed";
import { EVAL_CSS } from "./eval-style";
import { evalTiming } from "./eval-timing";

const WHEN = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" });
const PARTS = { speed: "speed", availability: "answered", exact: "exact handle first" };
const place = (location: string) => location === "Cloudflare Workers (ENAM placement hint)" ? "Cloudflare Workers" : location;

export function evalPage(saved: Report | null, params = new URLSearchParams(), runs: RunEntry[] = [], week: SpeedSample[] = saved?.speed?.samples ?? []): string {
  const page = (menu: string, body: string, links = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>eval · actor search</title><meta name="robots" content="noindex">${FAVICON}${THEME_HEAD}<style>${THEME_CSS}${EVAL_CSS}</style></head><body><main class="container">
  <div class="header"><h1><a href="/" class="wordmark">typeahead</a> eval</h1>${menu}</div><p class="subtitle">actor search, side by side</p>
  ${body}<footer><a href="/">&larr; home</a> · <a href="/stats">stats</a>${links}<button class="theme-btn" id="theme-toggle" type="button">theme: auto</button></footer>
  </main><script>${THEME_SCRIPT}${EVAL_SCRIPT}</script></body></html>`;
  if (!saved) return page("", `<section class="card"><p class="dim">no sample collected yet</p></section>`);

  const report = { ...saved, location: place(saved.location) };
  const state = new URLSearchParams(params);
  state.set("run", report.run);
  const hidden = (except: string[]) => [...state].filter(([key]) => !except.includes(key)).map(([key, v]) => `<input type="hidden" name="${esc(key)}" value="${esc(v)}">`).join("");
  const { observations } = report;
  const providers = reportProviders(report);
  // runs before v3 were timed only by the collector; their pages keep that score
  const home = report.corpus === CORPUS_VERSION || report.speed ? speedSummary(week, providers) : undefined;
  const weights = weightsFrom(params);
  const result = score(observations, weights, providers, home);
  const summaries = providers.map(p => summarize(observations.filter(o => o.provider === p)));
  const agreement = relevance(observations);
  const timing = evalTiming(report, state);
  const fields = report.actorFieldsVersion !== undefined;
  const notices = [
    home && !report.speed ? "no home timings in this run, so no score" : "",
    result.excluded ? `${result.excluded} incomplete or fallback cases left out` : "",
    observations.some(fallback) ? `${observations.filter(fallback).length} of our answers came from Bluesky fallback` : "",
  ].filter(Boolean);

  const label = (r: { startedAt: number; location: string }) => `${WHEN.format(r.startedAt)} UTC${place(r.location) === "Cloudflare Workers" ? "" : ` · ${esc(r.location)}`}`;
  const options = runs.length ? runs : [report];
  const menu = picker("run", "run", `${WHEN.format(report.startedAt)}<em>UTC</em>`, options.map(r => `<option value="${esc(r.run)}"${r.run === report.run ? " selected" : ""}>${label(r)}</option>`).join(""), hidden(["run", "view", "sample"]));

  const fold = (id: string, title: string, value: string, body: string, className = "") =>
    `<details class="fold ${className}" id="${id}"${params.get("view") === id ? " open" : ""}><summary>${title}<span>${value}</span>${CHEVRON}</summary><div>${body}</div></details>`;
  const known = (value: number | null) => fields ? amount(value, "%") : "not captured";
  const answers = evalAnswers(report, providers);
  const searches = `${answers.total} ${answers.total === 1 ? "search" : "searches"}`;

  return page(menu, `<section class="card" id="score"><div class="card-head"><h2>score</h2><span class="dim">out of 100</span></div>
    ${result.providers.map(p => `<div class="score ${p.provider}" aria-label="${NAMES[p.provider]} benchmark score ${amount(p.total, "", 1)}"><span>${dot(p.provider)}${NAMES[p.provider]}</span><span class="bar"><i style="width:${p.total ?? 0}%"></i></span><b>${amount(p.total, "", 1)}</b></div>`).join("")}${notices.map(n => `<p class="notice">${n}</p>`).join("")}</section>
  ${home ? home.questions ? homeSpeed(report, home) : "" : collectorSpeed(report, providers)}
  <section class="card folds">
  ${fold("dimensions", "what’s in the score", DIMENSIONS.map(d => weights[d.id]).join(" / "), `<form class="weights" action="/eval#dimensions" method="get">${hidden(["speed", "availability", "exact", "view"])}<input type="hidden" name="view" value="dimensions">
    <table><thead><tr><th scope="col">part</th>${providers.map(p => `<th scope="col" aria-label="${NAMES[p]}">${dot(p)}</th>`).join("")}<th scope="col">weight</th></tr></thead><tbody>${DIMENSIONS.map((d, i) => `<tr><th scope="row"><label for="weight-${d.id}">${PARTS[d.id]}</label></th>${result.providers.map(p => `<td>${amount(p.dimensions[i].points)}</td>`).join("")}<td><input id="weight-${d.id}" name="${d.id}" type="number" min="0" max="100" step="1" value="${weights[d.id]}"></td></tr>`).join("")}</tbody></table>
    <div class="actions"><a href="/eval?${esc(new URLSearchParams({ run: report.run, view: "dimensions" }).toString())}#dimensions">reset</a><button>apply</button></div></form>`)}
  ${fold("relevance", "agreement", relevancePoints(agreement) === null ? "—" : `${amount(relevancePoints(agreement))} / 100`, evalRelevance(agreement, runs))}
  ${fold("test-set", "answers", answers.differ ? `${answers.differ} of ${answers.total} differ` : searches, answers.body)}
  ${fold("timing", "where our time goes", timing.total, timing.body)}
  ${fold("metrics", "all the numbers", "", (home?.questions ? everyTiming(report, home, providers) : "") + table("answers", providers, [
    ["answered", ...summaries.map(s => `${s.ok} / ${s.completed}`)],
    ["exact handle first", ...summaries.map(s => amount(s.exactPct, "%"))],
    ["collector median", ...summaries.map(s => millis(s.medianMs))],
    ["collector p90", ...summaries.map(s => millis(s.p90Ms))],
    ["empty answers", ...summaries.map(s => amount(s.emptyPct, "%"))],
    ["results each", ...summaries.map(s => amount(s.results, "", 1))],
    ["cache hits", ...summaries.map(s => s.unknownCache === s.completed ? "—" : `${s.hits}`)],
  ]) + table("accounts with", providers, [
    ["display name", ...summaries.map(s => amount(s.displayPct, "%"))],
    ["avatar", ...summaries.map(s => amount(s.avatarPct, "%"))],
    ["labels field", ...summaries.map(s => known(s.labelsPct))],
    ["created date", ...summaries.map(s => known(s.createdAtPct))],
    ["verification field", ...summaries.map(s => known(s.verificationPct))],
  ]))}
  ${fold("method", "method", "", `
    ${home ? "<p><b>speed</b> 10 new searches a day, each asked twice, from US home connections</p>" : `<p><b>speed</b> timed from ${esc(report.location)}</p>`}
    <p><b>answers</b> ${searches} from ${esc(report.location)}</p>
    <p><b>score</b> 100 ms or less is full speed marks, failures get 0</p>
    <p><a href="https://github.com/zzstoatzz/typeahead/blob/main/docs/evaluation.md">full method</a> · <a href="/eval/data.json?run=${encodeURIComponent(report.run)}">download run</a></p>`, "method")}
  </section>`, ` · <a href="/docs">docs</a>`);
}

import { escHtml as esc } from "../utils";
import type { Provider } from "../eval/model";
import { DIMENSIONS, type Weights, type score } from "../eval/score";
import { NAMES, amount, providerHeads, swatch } from "./eval-charts";

type Score = ReturnType<typeof score>;
const SHORT = { speed: "speed", availability: "answers", exact: "exact" };

export function scoreFigures(result: Score): string {
  return `<div class="scores">${result.providers.map(p => `<div class="score ${p.provider}"><h2>${swatch(p.provider)}${NAMES[p.provider]}</h2>
    <p class="figure" aria-label="${NAMES[p.provider]} benchmark score ${amount(p.total)}"><b>${amount(p.total)}</b><span>/ 100</span></p>
    <div class="score-bar" aria-hidden="true">${p.dimensions.filter(d => d.share > 0).map(d => `<i style="flex:${d.share} 1 0"><i style="width:${d.points ?? 0}%"></i></i>`).join("")}</div>
    <p class="score-parts">${p.dimensions.filter(d => d.share > 0).map(d => `<span style="flex:${d.share} 1 0">${SHORT[d.id]} <b>${amount(d.points, "", 0)}</b></span>`).join("")}</p></div>`).join("")}</div>`;
}

/** What separates the services, when only one part of the score does. */
export function scoreGap(result: Score): string {
  if (result.providers.some(p => p.total === null)) return "";
  const parts = DIMENSIONS.filter((_, i) => new Set(result.providers.map(p => (p.dimensions[i].contribution ?? 0).toFixed(1))).size > 1);
  if (!parts.length) return "All of them score the same.";
  return parts.length === 1 ? `Only ${parts[0].label} separates the scores.` : "";
}

export function evalScore(result: Score, weights: Weights, providers: readonly Provider[], hidden: string, reset: string): string {
  return `<section id="dimensions"><div class="lead"><h2>How the score adds up</h2>
    <p>Three parts, each out of 100. Change the weights to see what matters to you.</p>
    <p class="note">Queries count equally and failures score zero. Unfinished and fallback cases are left out for everyone. If a part with weight has no data, there is no score.</p></div>
    <form action="/eval#dimensions" method="get">${hidden}<input type="hidden" name="view" value="dimensions">
    <div class="scroll"><table class="weights"><thead><tr><th scope="col">Part</th>${providerHeads(providers)}<th scope="col">Weight</th></tr></thead><tbody>${DIMENSIONS.map((d, i) => `<tr><th scope="row"><label for="weight-${d.id}">${d.label}</label><small>${d.rule}</small></th>${result.providers.map(p => `<td>${amount(p.dimensions[i].points)}</td>`).join("")}<td><input id="weight-${d.id}" name="${d.id}" type="number" min="0" max="100" step="1" value="${weights[d.id]}"></td></tr>`).join("")}
    <tr class="sum"><th scope="row">Score</th>${result.providers.map(p => `<td>${amount(p.total)}</td>`).join("")}<td></td></tr></tbody></table></div>
    <p class="actions"><button>Apply weights</button><a href="${esc(reset)}">Reset</a><span class="note">Any numbers work, they’re scaled to 100%.</span></p></form></section>`;
}

import { escHtml as esc } from "../utils";
import { cacheState, fallback, type Observation, type Provider, type Report, type summarize } from "../eval/model";
import { NAMES, amount, providerHeads, millis, swatch, tableRows } from "./eval-charts";

const firstAnswer = (rows: Observation[], provider: Provider) => rows.find(o => o.provider === provider && o.outcome === "ok");

/** How the first results compare, in words: the only comparison a phone has room for. */
function verdict(rows: Observation[], providers: readonly Provider[]): string {
  const ours = firstAnswer(rows, "typeahead");
  if (!ours || fallback(ours)) return "no answer of ours";
  const differ = providers.filter(p => p !== "typeahead" && firstAnswer(rows, p)?.actors[0]?.did !== ours.actors[0]?.did);
  if (!differ.length) return "same first result";
  return differ.length === providers.length - 1 ? "first result differs" : `${differ.map(p => NAMES[p]).join(" and ")} differs`;
}

function answer(o: Observation, ours: ReadonlySet<string> | null, passes: number): string {
  const about = [passes > 1 ? `pass ${o.round + 1}` : "", millis(o.ms), o.outcome === "ok" ? "" : esc(o.outcome), o.status === null || o.status === 200 ? "" : `HTTP ${o.status}`,
    cacheState(o) === "unknown" ? "" : `cache ${cacheState(o)}`, fallback(o) ? "Bluesky fallback" : ""].filter(Boolean).join(" · ");
  const list = o.actors.map(actor => `<li${ours && !ours.has(actor.did) ? ' class="absent"' : ""}><a href="https://aturi.to/${esc(encodeURIComponent(actor.did).replaceAll("%3A", ":"))}" target="_blank" rel="noopener noreferrer">${esc(actor.handle)}</a>${actor.displayName ? `<small>${esc(actor.displayName)}</small>` : ""}</li>`).join("");
  return `<p class="note">${about}</p>${o.outcome === "ok" ? list ? `<ol>${list}</ol>` : "<p>No results.</p>" : `<p>${esc(o.error ?? "The request was reserved and never finished.")}</p>`}`;
}

export function evalAnswers(report: Report, providers: readonly Provider[]): string {
  const queries = report.queries ?? [...new Map(report.observations.map(o => [o.q, { q: o.q, category: o.category }])).values()];
  const completed = report.observations.filter(o => o.outcome !== "pending").length;
  const passes = new Set(report.observations.map(o => o.round)).size;
  return `<section id="test-set"><div class="lead"><h2>What each service answered</h2>
    <p>The first account each one returned. Open a search to compare the full lists.</p>
    <p class="note">${completed} / ${report.expected} requests finished. In a list, <span class="absent-key">a hollow marker</span> is an account typeahead didn’t return.</p></div>
    <div class="answers"><div class="answer-head" aria-hidden="true"><span>Search</span>${providers.map(p => `<span>${swatch(p)}${NAMES[p]}</span>`).join("")}</div>${queries.map(({ q, category }) => {
      const rows = report.observations.filter(o => o.q === q);
      if (!rows.length) return `<p class="uncollected"><b>${esc(q)}</b> <small>${esc(category)}, not collected</small></p>`;
      const first = firstAnswer(rows, "typeahead")?.actors[0]?.did;
      return `<details><summary><span class="q"><b>${esc(q)}</b><small>${esc(category)}</small></span>${providers.map(p => {
        const top = firstAnswer(rows, p)?.actors[0];
        return `<span class="top${p === "typeahead" || top?.did === first ? "" : " other"}">${top ? esc(top.handle) : "—"}</span>`;
      }).join("")}<span class="verdict">${verdict(rows, providers)}</span></summary>
      <div class="lists">${providers.map(p => `<div><h3>${swatch(p)}${NAMES[p]}</h3>${rows.filter(o => o.provider === p).map(o => {
        const ours = p === "typeahead" ? undefined : rows.find(r => r.provider === "typeahead" && r.round === o.round && r.outcome === "ok");
        return answer(o, ours ? new Set(ours.actors.map(a => a.did)) : null, passes);
      }).join("") || `<p class="note">not asked</p>`}</div>`).join("")}</div></details>`;
    }).join("")}</div></section>`;
}

export function evalFields(report: Report, providers: readonly Provider[], summaries: ReturnType<typeof summarize>[]): string {
  const saved = report.actorFieldsVersion !== undefined;
  const cell = (value: number | null, known = true) => known ? `<span class="share"><b>${amount(value, "%", 0)}</b><i><i style="width:${value ?? 0}%"></i></i></span>` : "not captured";
  const rows = [
    ["Display name", ...summaries.map(s => cell(s.displayPct))],
    ["Avatar", ...summaries.map(s => cell(s.avatarPct))],
    ["Moderation labels", ...summaries.map(s => cell(s.labelsPct, saved))],
    ["Account creation date", ...summaries.map(s => cell(s.createdAtPct, saved))],
    ["Verification", ...summaries.map(s => cell(s.verificationPct, saved))],
  ];
  return `<section id="fields"><div class="lead"><h2>What comes with each account</h2>
    <p>The share of returned accounts that carry each detail. It isn’t in the score.</p>
    <p class="note">An empty label list counts as present. Missing verification means unknown, not unverified.</p></div>
    <div class="scroll"><table class="shares"><thead><tr><th scope="col">Detail</th>${providerHeads(providers)}</tr></thead><tbody>${tableRows(rows)}</tbody></table></div></section>`;
}

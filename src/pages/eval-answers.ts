import { escHtml as esc } from "../utils";
import { fallback, type Observation, type Provider, type Report } from "../eval/model";
import { NAMES, dot } from "./eval-charts";

/** Every account any service returned, with its place in each answer. */
function places(rows: (Observation | undefined)[], providers: readonly Provider[]): string {
  const accounts = new Map<string, { handle: string; at: (number | null)[] }>();
  rows.forEach((o, column) => o?.actors.forEach((actor, i) => {
    const account = accounts.get(actor.did) ?? { handle: actor.handle, at: providers.map(() => null) };
    account.at[column] = i + 1;
    accounts.set(actor.did, account);
  }));
  const last = rows.length * 10;
  const ordered = [...accounts].sort(([, a], [, b]) => { const i = a.at.findIndex((v, k) => v !== b.at[k]); return i < 0 ? 0 : (a.at[i] ?? last) - (b.at[i] ?? last); });
  return `<table class="places"><thead><tr><th scope="col">place</th>${providers.map(p => `<th scope="col" aria-label="${NAMES[p]}">${dot(p)}</th>`).join("")}</tr></thead><tbody>${ordered.map(([did, account]) =>
    `<tr${account.at[0] === null ? ' class="absent"' : ""}><th scope="row"><a href="https://aturi.to/${esc(encodeURIComponent(did).replaceAll("%3A", ":"))}" target="_blank" rel="noopener noreferrer">${esc(account.handle)}</a></th>${account.at.map(v => `<td>${v ?? "—"}</td>`).join("")}</tr>`).join("")}</tbody></table>${ordered.some(([, account]) => account.at[0] === null) ? '<p class="dim absent-key">amber: not in our answer</p>' : ""}`;
}

/** Searches where a service puts someone else first are listed; the rest fold behind one line. */
export function evalAnswers(report: Report, providers: readonly Provider[]) {
  const queries = report.queries ?? [...new Map(report.observations.map(o => [o.q, { q: o.q, category: o.category }])).values()];
  const problems: string[] = [], differing: string[] = [], same: string[] = [];
  for (const { q } of queries) {
    // the first pass; later ones repeat it and are in the download
    const rows = providers.map(provider => report.observations.find(o => o.q === q && o.provider === provider));
    if (rows.every(o => o === undefined)) { problems.push(`<p class="query">${esc(q)}<span>not collected</span></p>`); continue; }
    const first = rows[0]?.actors[0]?.did;
    const differ = providers.filter((_, i) => i > 0 && rows[i]?.actors[0]?.did !== first);
    const failed = rows.flatMap((o, i) => o?.outcome === "ok" ? fallback(o) ? ["Bluesky fallback"] : [] : [`${NAMES[providers[i]]}: ${esc(o?.error ?? "no answer")}`]);
    const note = failed.length ? "incomplete" : differ.map(p => `<i>${dot(p)}${NAMES[p]}</i>`).join("");
    (failed.length ? problems : differ.length ? differing : same).push(`<details class="query"><summary>${esc(q)}<span>${note}</span></summary>${failed.map(text => `<p class="notice">${text}</p>`).join("")}${places(rows, providers)}</details>`);
  }
  const body = `${problems.join("")}${differing.length ? `<p class="list-head">search<span>different first answer</span></p>${differing.join("")}` : ""}${same.length ? `<details class="more"><summary>${same.length} with the same first answer</summary>${same.join("")}</details>` : ""}`;
  return { total: queries.length, differ: differing.length, body };
}

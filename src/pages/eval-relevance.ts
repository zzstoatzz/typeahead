import type { RunEntry } from "../eval/archive";
import { HISTORY_QUERIES, type Report } from "../eval/model";
import { RELEVANCE_VERSION, agreementPoints, relevance, relevancePoints, type Agreement } from "../eval/relevance";

const whole = (value: number | null | undefined, suffix = "") => value === null || value === undefined ? "—" : `${Math.round(value)}${suffix}`;
const LINES = [
  { key: "bluesky", name: "vs Bluesky", className: "bluesky" },
  { key: "tern", name: "vs Tern", className: "tern" },
  { key: "between", name: "Tern vs Bluesky", className: "between" },
] as const;

export const EVAL_RELEVANCE_CSS = `
  #relevance h2{margin-top:20px}.relevance-plot{display:grid;grid-template-columns:auto 1fr;gap:6px 10px;margin:16px 0 8px;font-size:.7rem;color:var(--muted)}.relevance-plot svg{width:100%;height:160px;overflow:visible}.relevance-scale{display:flex;flex-direction:column;justify-content:space-between;text-align:right;margin:-.6em 0}.relevance-days{grid-column:2;display:flex;justify-content:space-between}.relevance-grid{stroke:var(--line);vector-effect:non-scaling-stroke}
  .relevance-line{vector-effect:non-scaling-stroke;fill:none;stroke-width:2;stroke-linejoin:round}.relevance-line.bluesky{stroke:var(--blue)}.relevance-line.tern{stroke:var(--tern-color)}.relevance-line.between{stroke:var(--muted);stroke-dasharray:4 4}
  .relevance-key{display:flex;gap:8px 20px;flex-wrap:wrap;font-size:.75rem;margin-top:16px}.relevance-key .between-text{color:var(--muted)}.relevance-key i{display:inline-block;width:18px;border-top:2px solid currentColor;margin-right:6px;vertical-align:middle}.relevance-key .between-text i{border-top-style:dashed}
  .relevance-runs summary{min-height:44px;padding:12px 0;font-size:.75rem;color:var(--muted)}
  @media(max-width:600px){#relevance .table-scroll table{min-width:0}#relevance th,#relevance td{padding:8px 4px}}
`;

/** Runs that answered every query of the first test set, oldest first. */
function comparable(runs: RunEntry[]) {
  return runs.flatMap(({ run, startedAt, relevance: saved }) =>
    saved?.version === RELEVANCE_VERSION && saved.bluesky?.queries === HISTORY_QUERIES.length ? [{ run, startedAt, saved }] : [])
    .sort((a, b) => a.startedAt - b.startedAt);
}

function history(runs: RunEntry[]): string {
  const rows = comparable(runs);
  if (rows.length < 2) return "";
  const first = rows[0].startedAt, span = Math.max(1, rows[rows.length - 1].startedAt - first);
  const day = (at: number) => new Date(at).toISOString().slice(0, 10);
  const lines = LINES.map(line => ({ ...line, points: rows.flatMap(row => {
    const points = agreementPoints(row.saved[line.key]);
    return points === null ? [] : [{ at: row.startedAt, points }];
  }) }));
  const values = lines.flatMap(l => l.points.map(p => p.points));
  const low = Math.max(0, Math.floor(Math.min(...values) / 10) * 10 - 10), high = Math.min(100, low + Math.max(20, Math.ceil((Math.max(...values) - low) / 20) * 20));
  const x = (at: number) => 100 * (at - first) / span;
  const y = (points: number) => 100 * (high - points) / (high - low);
  return `<h2>across runs</h2><div class="relevance-key">${LINES.map(l => `<span class="${l.className}-text"><i aria-hidden="true"></i>${l.name}</span>`).join("")}</div>
  <div class="relevance-plot"><div class="relevance-scale" aria-hidden="true"><span>${high}</span><span>${(high + low) / 2}</span><span>${low}</span></div>
  <svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label="agreement points across ${rows.length} runs, from ${day(first)} to ${day(first + span)}; the table below has every value">
    ${[0, 50, 100].map(v => `<line class="relevance-grid" x1="0" x2="100" y1="${v}" y2="${v}"/>`).join("")}
    ${lines.map(l => `<polyline class="relevance-line ${l.className}" points="${l.points.map(p => `${x(p.at).toFixed(2)},${y(p.points).toFixed(2)}`).join(" ")}"/>`).join("")}
  </svg><div class="relevance-days" aria-hidden="true"><span>${day(first)}</span><span>${day(first + span)}</span></div></div>
  <details class="relevance-runs"><summary>every run · the ${HISTORY_QUERIES.length} queries they all asked</summary><div class="table-scroll"><table><thead><tr><th>run</th><th>relevance</th>${LINES.map(l => `<th>${l.name}</th>`).join("")}</tr></thead><tbody>${[...rows].reverse().map(row => `<tr><th scope="row"><a href="/eval?run=${encodeURIComponent(row.run)}&amp;view=relevance#relevance">${day(row.startedAt)}</a></th><td>${whole(relevancePoints(row.saved))}</td>${LINES.map(l => `<td>${whole(agreementPoints(row.saved[l.key]))}</td>`).join("")}</tr>`).join("")}</tbody></table></div></details>`;
}

export function evalRelevance(report: Report, runs: RunEntry[], open: boolean): string {
  const current = relevance(report.observations);
  const points = relevancePoints(current);
  const columns: (Agreement | null)[] = [current.bluesky, current.tern, current.between];
  const asked = Math.max(0, ...columns.map(c => c?.queries ?? 0));
  return `<details class="drill" id="relevance"${open ? " open" : ""}><summary>relevance <span class="hint">${points === null ? "needs answers from both services" : `${whole(points)} / 100 agreement with Bluesky and Tern`}</span></summary><div class="drill-content">
  <div class="table-scroll"><table><thead><tr><th>${asked} ${asked === 1 ? "query" : "queries"}</th>${LINES.map(l => `<th class="${l.className}-text">${l.name}</th>`).join("")}</tr></thead><tbody>
  <tr><th scope="row">their accounts in the answer</th>${columns.map(c => `<td>${whole(c?.overlap, "%")}</td>`).join("")}</tr>
  <tr><th scope="row">their first in the top 3</th>${columns.map(c => `<td>${whole(c?.first, "%")}</td>`).join("")}</tr>
  <tr><th scope="row">points, the mean of both</th>${columns.map(c => `<td>${whole(agreementPoints(c))}</td>`).join("")}</tr></tbody></table></div>
  <div class="rules"><p>Relevance is the mean of the first two columns and is not part of the score. The last column is how far the two agree with each other.</p></div>
  ${history(runs)}</div></details>`;
}

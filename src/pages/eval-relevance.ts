import type { RunEntry } from "../eval/archive";
import { HISTORY_QUERIES } from "../eval/model";
import { RELEVANCE_VERSION, agreementPoints, relevancePoints, type Relevance } from "../eval/relevance";
import { amount, day, dot, lines } from "./eval-charts";

const LINES = [
  { key: "bluesky", name: "us + Bluesky", className: "bluesky" },
  { key: "tern", name: "us + Tern", className: "tern" },
  { key: "between", name: "Tern + Bluesky", className: "between" },
] as const;

/** Runs that answered every query of the first test set, oldest first. */
function comparable(runs: RunEntry[]) {
  return runs.flatMap(({ run, startedAt, relevance: saved }) =>
    saved?.version === RELEVANCE_VERSION && saved.bluesky?.queries === HISTORY_QUERIES.length ? [{ run, startedAt, saved }] : [])
    .sort((a, b) => a.startedAt - b.startedAt);
}

export function evalRelevance(current: Relevance, runs: RunEntry[]): string {
  const rows = comparable(runs);
  const series = LINES.map(line => ({ name: line.name, className: line.className, values: rows.map(row => agreementPoints(row.saved[line.key])) }));
  const low = Math.max(0, Math.floor(Math.min(...series.flatMap(l => l.values.flatMap(v => v === null ? [] : [v]))) / 10) * 10 - 10);
  return `<table><thead><tr><th scope="col">not scored</th><th scope="col">same accounts</th><th scope="col">first in top 3</th></tr></thead><tbody>${LINES.map(l => `<tr><th scope="row">${dot(l.className)}${l.name}</th><td>${amount(current[l.key]?.overlap, "%")}</td><td>${amount(current[l.key]?.first, "%")}</td></tr>`).join("")}</tbody></table>
  ${rows.length < 2 ? "" : `<h3>over ${rows.length} runs</h3>${lines(rows.map(row => row.startedAt), series, low, `agreement points across ${rows.length} runs; the table below has every value`)}
  <details class="more"><summary>every run</summary><table><thead><tr><th scope="col">run</th><th scope="col">all</th>${LINES.map(l => `<th scope="col">${l.name}</th>`).join("")}</tr></thead><tbody>${[...rows].reverse().map(row => `<tr><th scope="row"><a href="/eval?run=${encodeURIComponent(row.run)}&amp;view=relevance#relevance">${day(row.startedAt)}</a></th><td>${amount(relevancePoints(row.saved))}</td>${LINES.map(l => `<td>${amount(agreementPoints(row.saved[l.key]))}</td>`).join("")}</tr>`).join("")}</tbody></table></details>`}`;
}

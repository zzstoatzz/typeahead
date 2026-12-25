import type { RunEntry } from "../eval/archive";
import { HISTORY_QUERIES, type Report } from "../eval/model";
import { RELEVANCE_VERSION, agreementPoints, relevance, relevancePoints } from "../eval/relevance";
import { amount, day, lineChart, swatch } from "./eval-charts";

const whole = (value: number | null | undefined, suffix = "") => amount(value, suffix, 0);
const LINES = [
  { key: "bluesky", name: "with Bluesky", className: "bluesky" },
  { key: "tern", name: "with Tern", className: "tern" },
  { key: "between", name: "each other", className: "between" },
] as const;
const HEADS = {
  bluesky: `${swatch("bluesky")}us and Bluesky`, tern: `${swatch("tern")}us and Tern`, between: `${swatch("between")}Tern and Bluesky`,
};

/** Runs that answered every query of the first test set, oldest first. */
function comparable(runs: RunEntry[]) {
  return runs.flatMap(({ run, startedAt, relevance: saved }) =>
    saved?.version === RELEVANCE_VERSION && saved.bluesky?.queries === HISTORY_QUERIES.length ? [{ run, startedAt, saved }] : [])
    .sort((a, b) => a.startedAt - b.startedAt);
}

function history(runs: RunEntry[], open: boolean): string {
  const rows = comparable(runs);
  if (rows.length < 2) return "";
  const at = rows.map(row => row.startedAt);
  const lines = LINES.map(line => ({ name: line.name, className: line.className, values: rows.map(row => agreementPoints(row.saved[line.key])) }));
  const low = Math.max(0, Math.floor(Math.min(...lines.flatMap(l => l.values.flatMap(v => v === null ? [] : [v]))) / 10) * 10 - 10);
  return `<h3>Agreement over ${rows.length} runs <span>out of 100${low ? `, scale starts at ${low}` : ""}</span></h3>
  ${lineChart({ at, lines, low, label: `Agreement points across ${rows.length} runs, ${day(at[0])} to ${day(at[at.length - 1])}. The table below has every value.` })}
  <details${open ? " open" : ""}><summary>Every run</summary><div class="scroll"><table><thead><tr><th scope="col">Run</th><th scope="col">Overall</th>${LINES.map(l => `<th scope="col">${HEADS[l.key]}</th>`).join("")}</tr></thead><tbody>${[...rows].reverse().map(row => `<tr><th scope="row"><a href="/eval?run=${encodeURIComponent(row.run)}&amp;view=relevance#relevance">${day(row.startedAt)}</a></th><td>${whole(relevancePoints(row.saved))}</td>${LINES.map(l => `<td>${whole(agreementPoints(row.saved[l.key]))}</td>`).join("")}</tr>`).join("")}</tbody></table></div></details>`;
}

export function evalRelevance(report: Report, runs: RunEntry[], open: boolean): string {
  const current = relevance(report.observations);
  const points = relevancePoints(current);
  const columns = LINES.flatMap(l => { const value = current[l.key]; return value ? [{ ...l, value }] : []; });
  const measures = [
    { label: "Accounts in common", pick: "overlap" },
    { label: "Their first is in the top 3", pick: "first" },
  ] as const;
  return `<section id="relevance"><div class="lead"><h2>Finding the same people</h2>
    <p>${points === null ? "An overall figure needs answers from both Bluesky and Tern." : `typeahead’s answers agree with the other two ${whole(points)} out of 100.`} This is agreement, not who is right, and it isn’t in the score.</p>
    ${current.between ? `<p class="note">Bluesky and Tern agree with each other ${whole(agreementPoints(current.between))} out of 100, so 100 isn’t the target.</p>` : ""}</div>
    <div><div class="pairs">${measures.map(m => `<div><h3>${m.label}</h3>${columns.map(c => `<div class="meter"><span>${HEADS[c.key]}</span><b>${whole(c.value[m.pick], "%")}</b><i class="${c.className}"><i style="width:${c.value[m.pick]}%"></i></i></div>`).join("")}</div>`).join("")}</div>
    ${history(runs, open)}</div></section>`;
}

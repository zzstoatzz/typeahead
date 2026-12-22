import { escHtml as esc } from "../utils";
import { reportProviders, type Report, type SpeedSample } from "../eval/model";
import { speedSummary } from "../eval/speed";

const ms = (value: number | null) => value === null ? "—" : `${Math.round(value)} ms`;
const names = { typeahead: "typeahead", bluesky: "Bluesky", tern: "Tern" };
const ASK = ["first ask", "repeat ask"];

export const EVAL_SPEED_CSS = `
  #speed h2{margin-top:20px}@media(max-width:600px){#speed .table-scroll table{min-width:0}#speed th,#speed td{padding:8px 4px}}
`;

export const speedRows = (home: ReturnType<typeof speedSummary>) =>
  ASK.map((label, i) => [`${label}, median`, ...home.providers.map(p => ms(p.asks[i].medianMs))]);

export function evalSpeed(report: Report, week: SpeedSample[], home: ReturnType<typeof speedSummary>, open: boolean): string {
  const providers = reportProviders(report);
  const head = (first: string) => `<thead><tr><th>${first}</th>${providers.map(p => `<th class="${p}-text">${names[p]}</th>`).join("")}</tr></thead>`;
  const rows = ASK.flatMap((label, i) => [
    [`${label}, median`, ...home.providers.map(p => ms(p.asks[i].medianMs))],
    [`${label}, p90`, ...home.providers.map(p => ms(p.asks[i].p90Ms))],
    [`${label}, failed`, ...home.providers.map(p => `${p.asks[i].failures} / ${p.asks[i].asked}`)],
  ]);
  const own = report.speed?.samples ?? [];
  const cell = (s: SpeedSample | undefined) => {
    if (!s) return "<td>—</td>";
    const text = s.outcome === "ok" ? ms(s.ms) : s.outcome === "failed" ? "failed" : "—";
    return `<td>${s.measurement ? `<a href="https://globalping.io/?measurement=${esc(encodeURIComponent(s.measurement))}">${text}</a>` : text}</td>`;
  };
  const questions = [...new Set(own.map(s => s.q))].flatMap(q => ASK.map((label, i) => {
    const asked = own.filter(s => s.q === q && s.ask === i + 1);
    const probe = own.find(s => s.q === q && s.probe)?.probe;
    return `<tr><th scope="row">${esc(q)} · ${label}${i === 0 && probe ? `<br><span class="muted">${esc(probe)}</span>` : ""}</th>${providers.map(p => cell(asked.find(s => s.provider === p))).join("")}</tr>`;
  }));
  const places = new Set(week.flatMap(s => s.probe ? [s.probe] : [])).size;
  return `<details class="drill" id="speed"${open ? " open" : ""}><summary>speed <span class="hint">${home.questions} matched questions from ${places} home connections</span></summary><div class="drill-content">
  <div class="table-scroll"><table>${head("past seven days")}<tbody>${rows.map(r => `<tr><th scope="row">${r[0]}</th>${r.slice(1).map(v => `<td>${v}</td>`).join("")}</tr>`).join("")}</tbody></table></div>
  <div class="rules"><p>Timed by <a href="https://globalping.io">Globalping</a>, whose volunteers run probes on US consumer networks. For each question the same probe asks all three services.</p>
  <p><b>First ask</b> is a query this eval has never sent before, so a CDN is unlikely to have it. <b>Repeat ask</b> is the same query seconds later, when it may. They count equally in the score.</p>
  <p>Times run from an open connection to the end of the answer. Questions where a probe dropped out are left out for all three${home.excluded ? `: ${home.excluded} this week` : ""}.</p></div>
  ${questions.length ? `<h2>this run</h2><div class="table-scroll"><table>${head("question")}<tbody>${questions.join("")}</tbody></table></div>` : ""}</div></details>`;
}

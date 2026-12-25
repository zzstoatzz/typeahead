import { escHtml as esc } from "../utils";
import { cacheState, type Report } from "../eval/model";
import { timingSummary } from "../eval/timing";
import { amount, picker } from "./eval-charts";

const ms = (n: number | null) => n === null ? "not captured" : amount(n, " ms", n < 10 ? 1 : 0);
const LABELS = { outside: "outside Worker", cache: "cache lookup", backend: "search slot", workerOther: "rest of Worker", unknown: "unattributed" };
const INSIDE = new Map([ ["transport_route", "route check"], ["transport_origin_headers", "slot request"], ["engine", "engine"], ["transport_total", "total"]]);

export function evalTiming(report: Report, params: URLSearchParams) {
  const whole = timingSummary(report.observations);
  const chosen = whole.samples.find(s => s.observation.id === params.get("sample"));
  const current = chosen ? timingSummary([chosen.observation]) : whole;
  const parts = current.components.filter(c => c.ms !== null && c.ms > 0);
  const hidden = [...params].filter(([key]) => !["view", "sample"].includes(key)).map(([key, value]) => `<input type="hidden" name="${esc(key)}" value="${esc(value)}">`).join("");
  const average = `average of ${whole.samples.length} searches`;
  const row = (label: string, value: number | null, className = "") => `<tr><th scope="row">${className ? `<i class="ldot ${className}" aria-hidden="true"></i>` : ""}${label}</th><td>${ms(value)}</td></tr>`;
  const body = current.total === null ? `<p class="dim">no answers of our own in this run</p>` : `
    ${picker("sample", "search", chosen ? `${esc(chosen.observation.q)} · ${ms(chosen.total)}` : average, `<option value="mean">${average}</option>${whole.samples.map(s => `<option value="${esc(s.observation.id)}"${chosen?.observation.id === s.observation.id ? " selected" : ""}>${esc(s.observation.q)}${s.observation.round ? `, pass ${s.observation.round + 1}` : ""} · ${ms(s.total)}</option>`).join("")}`, `${hidden}<input type="hidden" name="view" value="timing">`, "#timing")}
    <div class="stack" aria-hidden="true">${parts.map(c => `<i class="part-${c.key}" style="flex:${c.ms} 1 0"></i>`).join("")}</div>
    <table><tbody>${parts.map(c => row(LABELS[c.key], c.ms, `part-${c.key}`)).join("")}</tbody></table>
    <h3>inside the slot request, overlapping</h3>
    <table><tbody>${current.inside.map(c => row(INSIDE.get(c.key) ?? c.label, c.ms)).join("")}</tbody></table>
    ${chosen ? `<p class="raw">cache ${cacheState(chosen.observation)} · ${esc(chosen.observation.headers["server-timing"] ?? "no saved header")}</p>` : ""}
    <p class="dim">from ${esc(report.location)}, not scored · <a href="https://github.com/zzstoatzz/typeahead/blob/main/docs/evaluation.md#where-time-goes">how</a></p>`;
  return { total: whole.total === null ? "—" : ms(whole.total), body };
}

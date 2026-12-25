import { escHtml as esc } from "../utils";
import { cacheState, type Report } from "../eval/model";
import { timingSummary } from "../eval/timing";
import { amount } from "./eval-charts";

const ms = (n: number | null) => n === null ? "not captured" : amount(n, " ms", n < 10 ? 1 : 0);
const LABELS = { outside: "Outside our Worker", cache: "Cache lookup", backend: "Waiting on the search slot", workerOther: "Rest of the Worker", unknown: "Unattributed" };

export function evalTiming(report: Report, params: URLSearchParams): string {
  const whole = timingSummary(report.observations);
  const chosen = whole.samples.find(s => s.observation.id === params.get("sample"));
  const current = chosen ? timingSummary([chosen.observation]) : whole;
  const total = current.total;
  const hasBackend = current.samples.some(s => s.unknown === 0 && (s.values.has("origin") || cacheState(s.observation) === "hit"));
  const backend = hasBackend ? current.components.find(c => c.key === "backend")?.ms ?? null : null;
  const insideMax = Math.max(backend ?? 0, ...current.inside.map(c => c.ms ?? 0), 1);
  const share = total && backend !== null ? Math.round(backend / total * 100) : null;
  const logged = current.samples.filter(s => s.logged).length;
  const hidden = [...params].filter(([key]) => !["view", "sample"].includes(key)).map(([key, value]) => `<input type="hidden" name="${esc(key)}" value="${esc(value)}">`).join("");
  const parts = current.components.filter(c => c.ms !== null && c.ms > 0);
  return `<section id="timing"><div class="lead"><h2>Where typeahead’s time goes</h2>
    <p>${share === null ? "This selection has no complete breakdown." : `${share}% of ${chosen ? "this search" : "the average search"} is spent waiting on the slot that holds the index.`}</p>
    <p class="note">${report.speed ? "Timed by our collector on Cloudflare, not from a home connection, so these are lower than the speeds above and not in the score." : `Timed from ${esc(report.location)}.`}${chosen ? "" : " Averages, not medians."}</p></div>
  <div><form class="pick" action="/eval#timing" method="get">${hidden}<input type="hidden" name="view" value="timing"><label for="timing-sample">Search</label><select id="timing-sample" name="sample"><option value="mean">average of ${whole.samples.length}</option>${whole.samples.map(s => `<option value="${esc(s.observation.id)}"${chosen?.observation.id === s.observation.id ? " selected" : ""}>${esc(s.observation.q)}${s.observation.round ? `, pass ${s.observation.round + 1}` : ""} · ${ms(s.total)}</option>`).join("")}</select><button>Show</button></form>
  ${total === null ? "<p>No successful typeahead searches of our own in this run.</p>" : `<p class="total"><b>${ms(total)}</b> in all${chosen ? `, cache ${cacheState(chosen.observation)}` : ""}</p>
  <div class="stack" aria-hidden="true">${parts.map(c => `<i class="part-${c.key}" style="flex:${c.ms} 1 0"></i>`).join("")}</div>
  <dl class="parts">${parts.map(c => `<div><dt><i class="swatch part-${c.key}" aria-hidden="true"></i>${LABELS[c.key]}</dt><dd>${ms(c.ms)}</dd></div>`).join("")}</dl>
  <details${chosen ? " open" : ""}><summary>Inside the wait on the slot</summary>
    ${current.inside.map(c => `<div class="meter wide"><span>${c.label}${c.n && c.n < current.samples.length ? `<small>${c.n} of ${current.samples.length} searches</small>` : ""}</span><b>${ms(c.ms)}</b><i class="typeahead"><i style="width:${100 * (c.ms ?? 0) / insideMax}%"></i></i></div>`).join("")}
    <p class="note">These overlap, so don’t add them up. Checking the route can run alongside the request to Fly, and the engine’s time is inside it. A missing timing is unknown, not zero.</p>
    <p class="note">Times cover the full answer. The stages come from saved Server-Timing headers. <a href="https://github.com/zzstoatzz/typeahead/blob/main/docs/evaluation.md#where-time-goes">How this is worked out</a>${logged ? ` · <a href="https://github.com/zzstoatzz/typeahead/blob/main/data/eval/timing-evidence/2026-11-16T07-25-35.153Z.json">matched logs (${logged})</a>` : ""}</p>
    ${chosen ? `<p class="note raw">Saved header: ${esc(chosen.observation.headers["server-timing"] ?? "not captured")}</p>` : ""}</details>`}
  </div></section>`;
}

import { escHtml as esc } from "../utils";
import { recentHours, type HourlySeries, type UnusualHour, type UnusualReport } from "../stats/unusual";

// a recurring hour is a schedule, not a surprise: say so once it held on most days
const RECURRING_DAYS_SHOWN = 3;
const SPARK_HOURS = 48;
const SPARK_W = 96, SPARK_H = 24;

const UP = '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M5 8.5V1.8M2 4.6 5 1.6l3 3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const CHEVRON = '<svg class="unusual-chevron" viewBox="0 0 10 10" aria-hidden="true"><path d="M2 3.5 5 6.5l3-3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const OPEN_KEY = "ta.unusualOpen.v1";
// runs right after the element is parsed, so a remembered open list is open in the first paint
const RESTORE = `<script>(() => {
  const el = document.getElementById('unusual');
  try { el.open = localStorage.getItem('${OPEN_KEY}') === '1'; } catch (_) {}
  el.addEventListener('toggle', () => { try { localStorage.setItem('${OPEN_KEY}', el.open ? '1' : '0'); } catch (_) {} });
})();</script>`;

const clock = (hour: number) => String(((hour % 24) + 24) % 24).padStart(2, "0") + ":00";

export function ratioText(ratio: number): string {
  return (ratio >= 10 ? Math.round(ratio).toLocaleString("en-US") : ratio.toFixed(1)) + "×";
}

function spark(values: number[], mark: number): string {
  const max = Math.max(1, ...values);
  const x = (i: number) => (values.length > 1 ? (i / (values.length - 1)) * SPARK_W : 0).toFixed(1);
  const y = (v: number) => (SPARK_H - 1 - (v / max) * (SPARK_H - 2)).toFixed(1);
  const points = values.map((v, i) => x(i) + "," + y(v)).join(" ");
  const dot = mark >= 0 && mark < values.length
    ? `<circle cx="${x(mark)}" cy="${y(values[mark]!)}" r="2" />` : "";
  return `<svg class="unusual-spark" viewBox="-2 -2 ${SPARK_W + 4} ${SPARK_H + 4}" preserveAspectRatio="none" aria-hidden="true"><polyline points="${points}" />${dot}</svg>`;
}

function row(flag: UnusualHour, series: HourlySeries, nowSec: number): string {
  const name = esc(flag.domain);
  // the window spans two UTC days, so a bare 04:00 could be either
  const day = Math.floor(flag.hour / 24) < Math.floor((Math.floor(nowSec / 3600) - 1) / 24) ? "yesterday " : "";
  const detail = `${flag.hits.toLocaleString("en-US")} searches ${day}${clock(flag.hour)}–${clock(flag.hour + 1)} UTC · usual ${flag.p50 < 1 ? "under 1" : "~" + Math.round(flag.p50).toLocaleString("en-US")}/h`;
  const note = flag.recurring >= RECURRING_DAYS_SHOWN
    ? `repeats daily at ${clock(flag.hour)} · ${flag.recurring} of the last 7 days`
    : flag.tier === "small" && flag.hourTotal > 0
      ? `small app, under ${Math.max(1, Math.ceil((flag.hits / flag.hourTotal) * 100))}% of that hour`
      : "";
  const firstHour = Math.floor(nowSec / 3600) - SPARK_HOURS;
  const ratio = ratioText(flag.ratio);
  return `<button type="button" class="unusual-row ${flag.tier}" data-domain="${name}" aria-pressed="false" aria-label="${name}, up ${ratio} usual: ${esc(detail)}. Show it on the chart.">`
    + `<span class="unusual-text"><span class="unusual-head"><span class="unusual-name">${name}</span>`
    + `<span class="unusual-ratio">${UP}${ratio} usual</span></span>`
    + `<span class="unusual-detail">${esc(detail)}</span>`
    + (note ? `<span class="unusual-note">${esc(note)}</span>` : "")
    + `</span>${spark(recentHours(series, flag.domain, nowSec, SPARK_HOURS), flag.hour - firstHour)}</button>`;
}

function summaryFacts(flags: UnusualHour[]): string {
  const sep = '<span class="unusual-sep">·</span>';
  const top = flags[0];
  if (!top) return `${sep}<span class="unusual-none">nothing unusual</span>`;
  return `${sep}<span class="unusual-count">${flags.length}</span>${sep}`
    + `<span class="unusual-lead ${top.tier}"><span class="unusual-lead-name">${esc(top.domain)}</span>${UP}${ratioText(top.ratio)}</span>`;
}

/** The "unusual in the last 24h" strip for the activity card: one line until opened. */
export function unusualStrip(report: UnusualReport, series: HourlySeries, nowSec: number): string {
  const rows = report.flags.length
    ? report.flags.map((f) => row(f, series, nowSec)).join("")
    : `<div class="unusual-empty">${report.checked.toLocaleString("en-US")} sources checked</div>`;
  return `<details class="unusual" id="unusual"><summary title="Each app's complete hours in the last 24 hours (UTC), compared with that app's own previous 7 days. It does not follow the range selector.">`
    + `<h3>unusual in the last 24h</h3>${summaryFacts(report.flags)}${CHEVRON}</summary>`
    + `<div class="unusual-body"><div class="unusual-basis">each source vs its own last 7 days</div>${rows}</div></details>${RESTORE}`;
}

/** The small "↑ N×" mark on a flagged app's pill. */
export function unusualBadge(flag: UnusualHour | undefined): string {
  if (!flag) return "";
  return `<span class="unusual-badge ${flag.tier}" title="${ratioText(flag.ratio)} its usual hour in the last 24h">${UP}${ratioText(flag.ratio)}</span>`;
}

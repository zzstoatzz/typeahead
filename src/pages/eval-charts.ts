// Charts for /eval: positioned HTML and SVG lines, complete without scripts.
import { escHtml as esc } from "../utils";
import type { Provider } from "../eval/model";

export const NAMES = { typeahead: "typeahead", bluesky: "Bluesky", tern: "Tern" } satisfies Record<Provider, string>;

// built once: toLocaleString makes a new formatter for each of the page's hundreds of numbers
const NUMBERS = [0, 1].map(digits => new Intl.NumberFormat("en-US", { maximumFractionDigits: digits }));
const DAY = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
export const amount = (value: number | null | undefined, suffix = "", digits: 0 | 1 = 0) =>
  value === null || value === undefined ? "—" : `${NUMBERS[digits].format(value)}${suffix}`;
export const millis = (value: number | null | undefined) => value === null || value === undefined ? "—" : `${amount(value)}<small> ms</small>`;
export const CHEVRON = '<svg viewBox="0 0 10 10" width="10" aria-hidden="true"><path d="M2 3.5 5 6.5l3-3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
export const day = (at: number) => DAY.format(at);
export const dot = (className: string) => `<i class="ldot ${className}" aria-hidden="true"></i>`;

export const table = (first: string, providers: readonly Provider[], rows: readonly (readonly string[])[]) =>
  `<table class="by-service"><thead><tr><th scope="col">${first}</th>${providers.map(p => `<th scope="col">${dot(p)}${NAMES[p]}</th>`).join("")}</tr></thead>
  <tbody>${rows.map(([head, ...cells]) => `<tr><th scope="row">${head}</th>${cells.map(cell => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table>`;

/** A menu that opens what was picked. `hidden` carries the rest of the page's state. */
export const picker = (name: string, label: string, chosen: string, options: string, hidden: string, hash = "") =>
  `<form class="picker" action="/eval${hash}" method="get">${hidden}<span>${chosen}${CHEVRON}</span><select name="${name}" aria-label="${label}">${options}</select></form>`;

/** A round top for the axis, and the step between its marks. */
function axis(max: number) {
  const power = 10 ** Math.floor(Math.log10(Math.max(max, 1)));
  const step = [.2, .25, .5, 1, 2, 2.5].map(f => f * power).find(s => max / s <= 5) ?? power * 5;
  const top = Math.max(step, Math.ceil(max / step) * step);
  return { top, marks: Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step) };
}

export interface Dot { ms: number; tip: string; faint: boolean }
export interface Lane { provider: Provider; dots: Dot[]; median: number | null; failed: number }

/** Rows for dots that would cover each other; the first is the middle of the lane. */
const ROWS = [0, -1, 1, -2, 2];
function stacked(dots: Dot[], top: number) {
  const ends = new Map<number, number>();
  return [...dots].sort((a, b) => a.ms - b.ms).map(d => {
    const x = 100 * d.ms / top;
    const row = ROWS.find(r => x - (ends.get(r) ?? -9) >= 1.6) ?? 0;
    ends.set(row, x);
    return { ...d, x, row };
  });
}

/** Every timing as a dot, one lane per service. `max` keeps switched views on one scale and the
 *  axis ends just past it, so the dots get the full width. */
export function strip(lanes: Lane[], max: number): string {
  const top = max * 1.03, marks = axis(max).marks.filter(v => v <= top);
  const at = (v: number) => `left:${(100 * v / top).toFixed(2)}%`;
  return `<div class="strip">${lanes.map(lane => `<div class="lane"><span class="lane-name">${dot(lane.provider)}${NAMES[lane.provider]}</span>
    <span class="lane-plot" aria-hidden="true">${marks.map(v => `<i class="tick" style="${at(v)}"></i>`).join("")}${stacked(lane.dots, top).map(d => `<i class="mark ${lane.provider}${d.faint ? " faint" : ""}" style="${at(d.ms)};--row:${d.row}" data-readout="${esc(d.tip)}"></i>`).join("")}${lane.median === null ? "" : `<i class="median" style="${at(lane.median)}"></i>`}</span>
    <span class="lane-value">${millis(lane.median)}${lane.failed ? `<em>${lane.failed} failed</em>` : ""}</span></div>`).join("")}
    <div class="lane axis" aria-hidden="true"><span class="lane-plot">${marks.map(v => `<span${v / top > .95 ? ' class="end"' : ""} style="${at(v)}">${amount(v)}</span>`).join("")}</span></div>
    <div class="legend key"><span><i class="median-key"></i>median</span>${lanes.some(l => l.dots.some(d => d.faint)) ? '<span><i class="ldot"></i>this run</span><span><i class="ldot faint"></i>earlier days</span>' : ""}</div></div>`;
}

export interface Line { name: string; className: string; values: (number | null)[] }

/** Lines over time, `at` placing the points. */
export function lines(at: number[], series: Line[], low: number, label: string): string {
  const first = at[0], span = Math.max(1, at[at.length - 1] - first);
  const x = (i: number) => 100 * (at[i] - first) / span;
  const { top, marks } = axis(Math.max(1, ...series.flatMap(l => l.values.flatMap(v => v === null ? [] : [v]))) - low);
  const y = (v: number) => 100 * (1 - (v - low) / top);
  const bands = at.map((time, i) => {
    const left = i ? (x(i - 1) + x(i)) / 2 : 0, right = i < at.length - 1 ? (x(i) + x(i + 1)) / 2 : 100;
    const tip = [day(time), ...series.map(l => `${l.name} ${amount(l.values[i])}`)].join("\n");
    return `<i class="band" style="left:${left.toFixed(2)}%;width:${(right - left).toFixed(2)}%;--at:${right > left ? (100 * (x(i) - left) / (right - left)).toFixed(1) : 0}%" data-readout="${esc(tip)}"></i>`;
  }).join("");
  return `<div class="plot" role="img" aria-label="${esc(label)}">${marks.map(v => `<i class="rule" style="bottom:${100 * v / top}%"><span>${amount(low + v)}</span></i>`).join("")}
    <div class="plot-area"><svg viewBox="0 0 100 100" preserveAspectRatio="none">${series.map(l => `<polyline class="${l.className}" points="${l.values.flatMap((v, i) => v === null ? [] : [`${x(i).toFixed(2)},${y(v).toFixed(2)}`]).join(" ")}"/>`).join("")}</svg>${bands}</div></div>
    <div class="plot-days"><span>${day(first)}</span><span>${day(at[at.length - 1])}</span></div>
    <div class="legend">${series.map(l => `<span>${dot(l.className)}${l.name} ${amount(l.values.filter(v => v !== null).at(-1))}</span>`).join("")}</div>`;
}

/** The switch in a card's corner, and the readout under a pointer. */
export const EVAL_SCRIPT = `
  (function() {
    document.querySelectorAll('.range-btns button').forEach(function(b, _, all) {
      b.addEventListener('click', function() {
        all.forEach(function(o) {
          var on = o === b;
          o.classList.toggle('active', on); o.setAttribute('aria-pressed', on);
          document.getElementById(o.dataset.view).hidden = !on;
        });
      });
    });
    document.querySelectorAll('.picker select').forEach(function(s) { s.addEventListener('change', function() { s.form.submit(); }); });
    var tip = document.createElement('div'); tip.className = 'readout'; tip.hidden = true; document.body.append(tip);
    function show(e) {
      var on = e.target instanceof Element && e.target.closest('[data-readout]');
      tip.hidden = !on;
      if (!on) return;
      tip.textContent = on.dataset.readout;
      var w = tip.offsetWidth, h = tip.offsetHeight;
      tip.style.left = Math.max(8, Math.min(innerWidth - w - 8, e.clientX - w / 2)) + 'px';
      tip.style.top = (e.clientY - h - 14 < 8 ? e.clientY + 18 : e.clientY - h - 14) + 'px';
    }
    addEventListener('pointermove', show); addEventListener('pointerdown', show);
    addEventListener('scroll', function() { tip.hidden = true; }, { passive: true });
  })();
`;

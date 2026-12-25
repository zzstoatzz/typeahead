// Charts for /eval. Drawn as positioned HTML, so text keeps its size on a phone,
// and complete without scripts: CHART_SCRIPT only adds the readout under a pointer.
import { escHtml as esc } from "../utils";
import type { Provider } from "../eval/model";

export const NAMES = { typeahead: "typeahead", bluesky: "Bluesky", tern: "Tern" } satisfies Record<Provider, string>;

// built once: toLocaleString makes a new formatter for each of the page's hundreds of numbers
const NUMBERS = [0, 1].map(digits => new Intl.NumberFormat("en-US", { maximumFractionDigits: digits }));
const DAY = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

export const amount = (value: number | null | undefined, suffix = "", digits: 0 | 1 = 1) =>
  value === null || value === undefined ? "—" : `${NUMBERS[digits].format(value)}${suffix}`;
export const millis = (value: number | null | undefined) => amount(value, " ms", 0);
export const day = (at: number) => DAY.format(at);
export const swatch = (className: string) => `<i class="swatch ${className}" aria-hidden="true"></i>`;
export const providerHeads = (providers: readonly Provider[]) => providers.map(p => `<th scope="col">${swatch(p)}${NAMES[p]}</th>`).join("");
export const tableRows = (rows: readonly (readonly string[])[]) =>
  rows.map(([head, ...cells]) => `<tr><th scope="row">${head}</th>${cells.map(cell => `<td>${cell}</td>`).join("")}</tr>`).join("");

/** A round top for the axis, and the step between its marks. */
export function axis(max: number) {
  const power = 10 ** Math.floor(Math.log10(Math.max(max, 1)));
  const step = [.1, .2, .25, .5, 1, 2, 2.5].map(f => f * power).find(s => max / s <= 5) ?? power * 5;
  return { top: Math.max(step, Math.ceil(max / step) * step), step };
}
const marks = ({ top, step }: ReturnType<typeof axis>) => Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);

export interface Dot { ms: number; tip: string; faint: boolean }
export interface Lane { provider: Provider; dots: Dot[]; median: number | null; note: string }
export interface Strip { title: string; note: string; lanes: Lane[] }

/** Rows for dots that would cover each other; the first row is the middle of the lane. */
const ROWS = [0, -1, 1, -2, 2];
function stacked(dots: Dot[], top: number) {
  const ends = new Map<number, number>();
  return [...dots].sort((a, b) => a.ms - b.ms).map(dot => {
    const x = 100 * dot.ms / top;
    const row = ROWS.find(r => x - (ends.get(r) ?? -9) >= 1.3) ?? 0;
    ends.set(row, x);
    return { ...dot, x, row };
  });
}

/** Every timing as a dot, one lane per service, all strips on one scale. */
export function strips(groups: Strip[]): string {
  const scale = axis(Math.max(1, ...groups.flatMap(g => g.lanes.flatMap(l => l.dots.map(d => d.ms)))));
  const grid = marks(scale).map(v => `<i class="tick" style="left:${100 * v / scale.top}%"></i>`).join("");
  return groups.map(g => `<div class="strip"><h3>${g.title} <span>${g.note}</span></h3>${g.lanes.map(lane => `<div class="lane">
    <span class="lane-name">${swatch(lane.provider)}${NAMES[lane.provider]}</span>
    <span class="lane-plot" aria-hidden="true">${grid}${stacked(lane.dots, scale.top).map(d => `<i class="dot ${lane.provider}${d.faint ? " faint" : ""}" style="left:${d.x.toFixed(2)}%;--row:${d.row}" data-tip="${esc(d.tip)}"></i>`).join("")}${lane.median === null ? "" : `<i class="median" style="left:${(100 * lane.median / scale.top).toFixed(2)}%"></i>`}</span>
    <span class="lane-value"><b>${millis(lane.median)}</b>${lane.note ? `<small>${lane.note}</small>` : ""}</span></div>`).join("")}</div>`).join("")
    + `<div class="lane strip-axis" aria-hidden="true"><span></span><span class="lane-plot">${marks(scale).map(v => `<span style="left:${100 * v / scale.top}%">${amount(v)}</span>`).join("")}</span><span>ms</span></div>`;
}

export interface Line { name: string; className: string; values: (number | null)[] }

/** Lines over time. `at` places the points; `low` is where the scale starts. */
export function lineChart({ at, lines, low = 0, suffix = "", label }: { at: number[]; lines: Line[]; low?: number; suffix?: string; label: string }): string {
  const HEIGHT = 220, GAP = 19;
  const first = at[0], span = Math.max(1, at[at.length - 1] - first);
  const x = (i: number) => 100 * (at[i] - first) / span;
  const { top, step } = axis(Math.max(1, ...lines.flatMap(l => l.values.flatMap(v => v === null ? [] : [v]))) - low);
  const y = (v: number) => 100 * (1 - (v - low) / top);
  // names sit at the line ends, pushed apart where the lines finish close together
  const ends = lines.flatMap(l => { const v = l.values.filter(value => value !== null).at(-1); return v === undefined ? [] : [{ ...l, v, px: y(v) * HEIGHT / 100 }]; }).sort((a, b) => a.px - b.px);
  ends.forEach((end, i) => { if (i) end.px = Math.max(end.px, ends[i - 1].px + GAP); });
  for (let i = ends.length - 1; i >= 0; i--) ends[i].px = Math.min(ends[i].px, i === ends.length - 1 ? HEIGHT : ends[i + 1].px - GAP);
  const bands = at.map((time, i) => {
    const left = i ? (x(i - 1) + x(i)) / 2 : 0, right = i < at.length - 1 ? (x(i) + x(i + 1)) / 2 : 100;
    const tip = [day(time), ...lines.map(l => `${l.name}  ${amount(l.values[i], suffix, 0)}`)].join("\n");
    return `<i class="band" style="left:${left.toFixed(2)}%;width:${(right - left).toFixed(2)}%;--at:${right > left ? (100 * (x(i) - left) / (right - left)).toFixed(1) : 0}%" data-tip="${esc(tip)}"></i>`;
  }).join("");
  const dates = at.length < 9 ? at.map((_, i) => i) : [0, at.length - 1];
  return `<div class="plot" role="img" aria-label="${esc(label)}" style="height:${HEIGHT}px">
    <div class="plot-scale" aria-hidden="true">${marks({ top, step }).map(v => `<span style="bottom:${100 * v / top}%">${amount(low + v)}</span>`).join("")}</div>
    <div class="plot-area" aria-hidden="true">${marks({ top, step }).map(v => `<i class="rule" style="bottom:${100 * v / top}%"></i>`).join("")}
      <svg viewBox="0 0 100 100" preserveAspectRatio="none">${lines.map(l => `<polyline class="${l.className}" points="${l.values.flatMap((v, i) => v === null ? [] : [`${x(i).toFixed(2)},${y(v).toFixed(2)}`]).join(" ")}"/>`).join("")}</svg>
      ${at.length < 9 ? lines.map(l => l.values.map((v, i) => v === null ? "" : `<i class="point ${l.className}" style="left:${x(i).toFixed(2)}%;top:${y(v).toFixed(2)}%"></i>`).join("")).join("") : ""}
      ${bands}${dates.map(i => `<span class="date${i === 0 ? " first" : i === at.length - 1 ? " last" : ""}" style="left:${x(i).toFixed(2)}%">${day(at[i])}</span>`).join("")}</div>
    <div class="plot-ends" aria-hidden="true">${ends.map(e => `<span style="top:${e.px.toFixed(1)}px"><b>${amount(e.v, suffix, 0)}</b> ${e.name}</span>`).join("")}</div></div>`;
}

export const EVAL_CHART_CSS = `
  .swatch{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:8px;background:var(--c)}
  .typeahead{--c:var(--accent)}.bluesky{--c:var(--blue)}.tern{--c:var(--tern)}.between{--c:var(--muted)}
  .strip{margin-bottom:28px}.strip h3{margin-bottom:8px}.strip-axis+h3{margin-top:36px}.strip h3 span{font-weight:400;color:var(--muted)}
  .lane{display:grid;grid-template-columns:104px minmax(0,1fr) 84px;gap:14px;align-items:center;height:48px}
  .lane-name{white-space:nowrap}.lane-plot{position:relative;height:100%;border-bottom:1px solid var(--line)}
  .lane-value{text-align:right;line-height:1.15;font-variant-numeric:tabular-nums}.lane-value b{color:var(--bright);font-size:19px;font-weight:650;white-space:nowrap}.lane-value small{display:block;color:var(--red);font-size:12px}
  .tick{position:absolute;top:0;bottom:0;border-left:1px solid var(--line)}
  .dot{position:absolute;top:calc(50% + var(--row)*7px);width:10px;height:10px;margin:-5px 0 0 -5px;border-radius:50%;background:var(--c);box-shadow:0 0 0 1px var(--bg)}
  .lane-plot{isolation:isolate}.dot::after{content:"";position:absolute;inset:-5px;z-index:-1}.dot.faint{background:color-mix(in srgb,var(--c) 42%,var(--bg))}.dot:hover{box-shadow:0 0 0 2px var(--bright);z-index:2}
  .median{position:absolute;top:3px;bottom:3px;width:3px;margin-left:-1.5px;border-radius:2px;background:var(--bright);box-shadow:0 0 0 1.5px var(--bg);pointer-events:none}
  .strip-axis{height:18px;margin-top:-24px;color:var(--muted);font-size:12px}.strip-axis .lane-plot{border:0}.strip-axis .lane-plot span{position:absolute;transform:translateX(-50%)}.strip-axis>span:last-child{display:none}
  .plot{display:grid;grid-template-columns:44px minmax(0,1fr) 132px;margin:22px 0 40px;font-size:13px;color:var(--muted);font-variant-numeric:tabular-nums}
  .plot-scale,.plot-area,.plot-ends{position:relative}.plot-scale span{position:absolute;right:10px;transform:translateY(50%)}
  .plot-area svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible}.plot-area polyline{fill:none;stroke:var(--c);stroke-width:2.5;stroke-linejoin:round;stroke-linecap:round;vector-effect:non-scaling-stroke}.plot-area polyline.between{stroke-dasharray:2 6}
  .rule{position:absolute;left:0;right:0;border-top:1px solid var(--line)}.point{position:absolute;width:10px;height:10px;margin:-5px 0 0 -5px;border-radius:50%;background:var(--c);box-shadow:0 0 0 2px var(--bg)}
  .band{position:absolute;top:0;bottom:0}.band:hover::before{content:"";position:absolute;top:0;bottom:0;left:var(--at);border-left:1px solid var(--muted)}
  .date{position:absolute;top:calc(100% + 8px);transform:translateX(-50%);white-space:nowrap}.date.first{transform:none}.date.last{transform:translateX(-100%)}
  .plot-ends span{position:absolute;left:14px;transform:translateY(-50%);white-space:nowrap}.plot-ends b{color:var(--bright);font-weight:650}
  .key{display:flex;flex-wrap:wrap;gap:4px 20px;font-size:14px;color:var(--muted)}
  #tip{position:fixed;z-index:20;pointer-events:none;white-space:pre-line;max-width:min(300px,90vw);padding:8px 11px;background:var(--tip-bg);color:var(--text);border:1px solid var(--line-2);border-radius:8px;font-size:13px;line-height:1.45;box-shadow:0 8px 24px #0004}
  @media(max-width:600px){.lane{grid-template-columns:minmax(0,1fr) auto;grid-template-rows:24px 40px;height:auto;gap:0;margin-bottom:8px}.lane-plot{grid-area:2/1/3/3;margin:0 5px}.lane-value b{font-size:17px}.lane-value small{display:inline;margin-left:8px}
    .strip-axis{grid-template-rows:18px;margin-top:-32px;height:18px}.strip-axis .lane-plot{grid-area:1/1/2/3}.strip-axis>span:first-child{display:none}.strip-axis .lane-plot span:last-child{transform:translateX(-85%)}
    .plot{grid-template-columns:42px minmax(0,1fr) 102px}.plot-ends span{left:10px;font-size:12px}.date:not(.first,.last){display:none}}
`;

export const CHART_SCRIPT = `
  (function() {
    var tip = document.createElement('div'); tip.id = 'tip'; tip.hidden = true; document.body.append(tip);
    function show(e) {
      var on = e.target instanceof Element && e.target.closest('[data-tip]');
      tip.hidden = !on;
      if (!on) return;
      tip.textContent = on.dataset.tip;
      var w = tip.offsetWidth, h = tip.offsetHeight;
      tip.style.left = Math.max(8, Math.min(innerWidth - w - 8, e.clientX - w / 2)) + 'px';
      tip.style.top = (e.clientY - h - 16 < 8 ? e.clientY + 20 : e.clientY - h - 16) + 'px';
    }
    addEventListener('pointermove', show); addEventListener('pointerdown', show);
    addEventListener('scroll', function() { tip.hidden = true; }, { passive: true });
  })();
`;

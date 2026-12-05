import type { StatsData } from "./stats";

export function activityHistory(rows: StatsData["rows"], now: number) {
  const fine = Math.floor((now - 2 * 86400) / 3600) * 3600;
  const hourly = Math.floor((now - 30 * 86400) / 86400) * 86400;
  const sums = new Map<number, number[]>();
  let first = Infinity;
  for (const row of rows) {
    const time = row.hour * 300;
    const step = time >= fine ? 300 : time >= hourly ? 3600 : 86400;
    const start = Math.floor(time / step) * step;
    first = Math.min(first, time);
    const values = sums.get(start) ?? [start, 0, 0, 0, 0];
    values[1]! += row.searches;
    values[2]! += row.cache_hits ?? 0;
    values[3]! += row.total_ms;
    values[4]! += row.cache_ms ?? 0;
    sums.set(start, values);
  }
  return { first: Number.isFinite(first) ? first : null, rows: [...sums.values()] };
}

export const RANGE_PARTS = `
    function rangeParts(start, end, resolution) {
      const parts = [];
      let cursor = start;
      while (cursor < end) {
        const step = resolution(cursor).stepSec;
        const boundary = Math.floor(end / step) * step;
        if (cursor % step || boundary <= cursor) return { parts, step };
        parts.push({ start: cursor, end: boundary, step });
        cursor = boundary;
      }
      return { parts, step: 0 };
    }
`;

export const WINDOW_EDITOR = String.raw`
    const plot = tseriesEl.parentElement;
    const editor = document.getElementById('range-editor');
    const customButton = document.getElementById('custom-range');
    const band = document.getElementById('range-band');
    const fields = ['range-from', 'range-until'].map(id => document.getElementById(id));
    const message = document.getElementById('range-message');
    ${RANGE_PARTS}
    const apply = document.getElementById('range-apply');
    const iso = t => new Date(t * 1000).toISOString().slice(0, 16);
    const last = Math.floor(PAGE_TIME / 300) * 300 + 300;
    const oldest = Math.min(...[trafficSeriesDaily, requestSeries.daily.endpoint].flatMap(map =>
      Object.values(map).flatMap(rows => rows.length ? [rows[0][0] * 86400] : [])), HISTORY.first ?? last);
    let fixed = null, editorFrame = null, draft = null, anchor = null, gesture = null, suggestion = null;
    function resolution(start) {
      if (start >= last - 2 * 86400) return TS_RANGES['24h'];
      if (start >= Math.ceil((last - 30 * 86400) / 3600) * 3600) return TS_RANGES['30d'];
      return TS_RANGES.all;
    }
    function selectedConfig() {
      const range = editorFrame || fixed;
      return range ? resolution(range[0]) : TS_RANGES[tsRange];
    }
    function frame() {
      if (editorFrame || fixed) return editorFrame || fixed;
      if (tsView) return [tsView.t0Sec, tsView.t0Sec + tsView.stepSec * tsView.series[0].counts.length];
      return fixed || [Math.max(oldest, last - (TS_RANGES[tsRange].secs ?? last)), last];
    }
    function activeButton(value) {
      for (const b of document.querySelectorAll('#activity-range button')) {
        const on = (b.dataset.range ?? 'custom') === value;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', String(on));
      }
    }
    function validate(range) {
      const [a, b] = range;
      if (!Number.isFinite(a) || !Number.isFinite(b)) return 'Enter both dates and times.';
      if (a >= b) return 'Until must be later than From.';
      if (a < oldest || b > Math.ceil(last / 86400) * 86400) return 'Choose a range within the recorded history.';
      const step = resolution(a).stepSec;
      if (b > Math.ceil(last / step) * step) return 'Until is beyond the latest bucket.';
      if (rangeParts(a, b, resolution).step) return 'Time falls between recorded buckets.';
      return '';
    }
    function displayDraft(writeFields = true) {
      const [a, b] = draft;
      let [lo, hi] = frame();
      if (!gesture && !validate(draft) && (a < lo || b > hi)) {
        const step = resolution(Math.min(a, lo)).stepSec;
        editorFrame = [Math.floor(Math.min(a, lo) / step) * step, Math.ceil(Math.max(b, hi) / step) * step];
        showSeries();
        [lo, hi] = frame();
      }
      if (writeFields) fields.forEach((f, i) => { f.value = iso(draft[i]); });
      const issue = validate(draft);
      suggestion = null;
      if (issue && Number.isFinite(a) && a >= oldest && b > a && b <= last) {
        const startStep = resolution(a).stepSec;
        const start = Math.floor(a / startStep) * startStep;
        const endStep = rangeParts(start, b, resolution).step || 1;
        const enclosing = [start, Math.ceil(b / endStep) * endStep];
        if (!validate(enclosing)) suggestion = enclosing;
      }
      message.textContent = suggestion ? 'Applies ' + fmtSec(suggestion[0], true) + ' – ' + fmtSec(suggestion[1], true) + ' UTC.'
        : issue || (anchor !== null ? 'Tap the other endpoint.' : '');
      message.hidden = !message.textContent;
      apply.disabled = (Boolean(issue) && !suggestion) || anchor !== null;
      const x = t => Math.max(0, Math.min(100, 100 * (t - lo) / Math.max(1, hi - lo)));
      band.hidden = !(b >= lo && a <= hi && b >= a);
      band.style.left = x(a) + '%';
      band.style.width = Math.max(0, x(b) - x(a)) + '%';
      const minutes = (b - a) / 60;
      document.getElementById('range-duration').textContent = minutes > 0
        ? 'UTC · ' + [Math.floor(minutes / 1440) + 'd', Math.floor(minutes % 1440 / 60) + 'h', minutes % 60 + 'm'].filter(v => !v.startsWith('0')).join(' ') : '';
    }
    function openEditor() {
      draft = frame(); anchor = null; editor.hidden = false;
      customButton.setAttribute('aria-expanded', 'true');
      const period = document.getElementById('activity-period');
      period.textContent = fixed ? 'currently applied' : 'currently applied · ' + RANGE_LABEL[tsRange];
      tseriesTraceEnd();
      activeButton('custom'); displayDraft();
    }
    function closeEditor() {
      const expanded = editorFrame !== null;
      editorFrame = null;
      draft = null; anchor = null; gesture = null; editor.hidden = band.hidden = true;
      customButton.setAttribute('aria-expanded', 'false');
      activeButton(fixed ? 'custom' : tsRange);
      document.getElementById('activity-period').textContent = fixed ? '' : RANGE_LABEL[tsRange];
      if (expanded) showSeries();
    }
    customButton.addEventListener('click', () => {
      if (!draft) openEditor();
      if (matchMedia('(pointer:fine)').matches) fields[0].focus();
      else plot.scrollIntoView({block:'start'});
    });
    for (const field of fields) {
      field.addEventListener('input', () => {
        draft = fields.map(f => Date.parse(f.value + 'Z') / 1000);
        anchor = null; displayDraft(false);
      });
      field.addEventListener('paste', e => {
        const text = e.clipboardData.getData('text').trim();
        if (!/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)?$/i.test(text)) return;
        const ms = Date.parse(text.replace(' ', 'T') + (/Z$|[+-]\d\d:\d\d$/i.test(text) ? '' : 'Z'));
        if (!Number.isFinite(ms)) return;
        e.preventDefault(); field.value = new Date(ms).toISOString().slice(0, -1);
        field.dispatchEvent(new Event('input'));
      });
    }
    editor.addEventListener('submit', e => {
      e.preventDefault();
      if (!draft || apply.disabled) return;
      const selected = suggestion || draft;
      if (validate(selected)) return;
      fixed = selected.slice(); closeEditor();
      applyActivityRange('custom'); showSeries(); syncUrl(); customButton.focus({preventScroll:true});
    });
    function cancelEditor() { closeEditor(); customButton.focus({preventScroll:true}); }
    document.getElementById('range-cancel').addEventListener('click', cancelEditor);
    document.addEventListener('keydown', e => { if (draft && e.key === 'Escape') cancelEditor(); });
    function at(x) {
      const rect = plot.getBoundingClientRect(), [lo, hi] = frame();
      const t = lo + Math.min(1, Math.max(0, (x - rect.left) / rect.width)) * (hi - lo);
      const step = resolution(t).stepSec;
      return Math.max(lo, Math.min(hi, Math.round(t / step) * step));
    }
    plot.addEventListener('pointerdown', e => {
      if (!e.isPrimary || e.button !== 0 || (!draft && e.pointerType === 'touch') || !tsView) return;
      const [lo, hi] = frame(), a = at(e.clientX);
      const dist = draft ? draft.map(t => Math.abs(a - t) * plot.clientWidth / (hi - lo)) : [];
      gesture = {id:e.pointerId, a, x:e.clientX, y:e.clientY, initial:draft?.slice(), moved:false,
        edge:Math.min(...dist) < 18 ? dist.indexOf(Math.min(...dist)) : -1};
    });
    plot.addEventListener('pointermove', e => {
      if (gesture?.id !== e.pointerId) return;
      const g = gesture, dx = Math.abs(e.clientX - g.x);
      if (!g.moved && (dx < 6 || dx < Math.abs(e.clientY - g.y))) return;
      if (!draft) openEditor();
      plot.setPointerCapture(e.pointerId);
      g.moved = true; anchor = null;
      const b = at(e.clientX), other = g.edge < 0 ? g.a : g.initial[1 - g.edge];
      draft = [Math.min(other,b), Math.max(other,b)]; displayDraft();
    });
    plot.addEventListener('pointerup', e => {
      if (gesture?.id !== e.pointerId) return;
      const g = gesture; gesture = null;
      if (!draft || g.moved) return;
      if (anchor === null) { anchor = g.a; draft = [anchor, anchor]; }
      else { draft = [Math.min(anchor,g.a), Math.max(anchor,g.a)]; anchor = null; }
      displayDraft();
      if (anchor !== null) { message.hidden = false; message.textContent = 'Tap the other endpoint.'; }
    });
    plot.addEventListener('pointercancel', () => {
      if (gesture?.moved) {
        if (gesture.initial) { draft = gesture.initial; displayDraft(); } else closeEditor();
      }
      gesture = null;
    });
    plot.addEventListener('click', e => { if (draft) e.stopPropagation(); }, true);
`;

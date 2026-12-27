// The latency side of the /stats activity chart, shared with its tests as text
// because it runs in the page. It draws the averages the page already carries.
export const LATENCY_MATH = String.raw`
    // HISTORY row: [start, searches, cache hits, search ms, cache ms]
    function latencyRows(rows, kind, stepSec, interval) {
      const [n, ms] = kind === 'cached' ? [2, 4] : [1, 3];
      const sums = new Map();
      for (const row of rows) {
        if (!row[n] || (interval && (row[0] < interval[0] || row[0] >= interval[1]))) continue;
        const unit = Math.floor(row[0] / stepSec);
        const sum = sums.get(unit) || [0, 0];
        sums.set(unit, [sum[0] + row[n], sum[1] + row[ms]]);
      }
      return [...sums].map(([unit, [count, total]]) => [unit, total / count]).sort((a, b) => a[0] - b[0]);
    }
    // The usual range is within 1.5x of the median hour of the last 30 days. A
    // median, because a slow day would stretch a percentile band until the next
    // slow day looked usual.
    function usualLatency(rows, kind, now) {
      const hours = latencyRows(rows, kind, 3600, [now - 30 * 86400, now]).map(([, ms]) => ms).sort((a, b) => a - b);
      if (!hours.length) return null;
      const median = hours[Math.floor(hours.length / 2)];
      return [median / 1.5, median * 1.5];
    }
    // the average of a few searches says little, so it is never called unusual
    function latencyTone(ms, count, usual) {
      if (!usual || count < 50) return 'flat';
      return ms > usual[1] ? 'bad' : ms < usual[0] ? 'good' : 'flat';
    }
    // The top of the axis. A few extreme buckets would flatten everything else,
    // so past 1.5x the 98th percentile they run off the top and are labelled.
    function latencyCeiling(values) {
      const sorted = values.filter(v => v != null).sort((a, b) => a - b);
      if (!sorted.length) return 1;
      const max = sorted[sorted.length - 1], usual = sorted[Math.ceil(sorted.length * 0.98) - 1];
      const target = Math.max(1, max > usual * 1.5 ? usual : max);
      const unit = 10 ** Math.floor(Math.log10(target));
      return [1, 2, 3, 4, 6, 8, 10].find(m => m * unit >= target) * unit;
    }
    // the highest off-the-top buckets, at most three and never close together
    function latencyPeaks(values, max) {
      const picked = [];
      const over = values.flatMap((value, at) => value != null && value > max ? [{ value, at }] : []).sort((a, b) => b.value - a.value);
      for (const peak of over) {
        if (picked.length < 3 && picked.every(p => Math.abs(p.at - peak.at) > values.length / 6)) picked.push(peak);
      }
      return picked;
    }
    function fmtMs(ms) {
      if (ms >= 1000) return +(ms / 1000).toFixed(1) + ' s';
      return (ms < 10 ? +ms.toFixed(1) : Math.round(ms)) + ' ms';
    }
`;

export const LATENCY_CHART = LATENCY_MATH + String.raw`
    const tseriesMode = document.getElementById('tseries-mode');
    const tseriesScale = document.getElementById('tseries-scale');
    const LATENCY_COLORS = { cold: 'var(--accent)', cached: 'var(--blue)' };
    let latencyKind = 'cold';
    let trafficView = null;    // what the traffic side showed, restored on the way back
    function drawLatencyScale(values, max, step, toY) {
      const label = (text, y, x) => {
        const span = document.createElement('span');
        span.textContent = text;
        span.style.top = (y / TS_H * 100) + '%';
        if (x != null) { span.className = 'peak'; span.style.left = Math.max(6, Math.min(94, x / TS_W * 100)) + '%'; }
        tseriesScale.append(span);
      };
      for (const value of [max / 2, max]) {
        const line = document.createElementNS(SVGNS, 'line');
        line.setAttribute('class', 'grid');
        line.setAttribute('x2', TS_W);
        line.setAttribute('y1', toY(value)); line.setAttribute('y2', toY(value));
        tseriesLines.append(line);
        label(fmtMs(value), toY(value));
      }
      for (const peak of latencyPeaks(values, max)) label('↑' + fmtMs(peak.value), 0, peak.at * step);
    }
    function renderLatencyChips(existing) {
      for (const kind of ['cold', 'cached']) {
        const key = 'latency:' + kind;
        let button = existing.get(key);
        if (!button) {
          button = document.createElement('button');
          button.type = 'button'; button.dataset.key = key;
          const dot = document.createElement('span'); dot.className = 'ldot';
          dot.style.background = LATENCY_COLORS[kind];
          button.append(dot, kind);
          button.addEventListener('click', () => { latencyKind = kind; showSeries(); syncUrl(); });
          tseriesChips.append(button);
        }
        existing.delete(key);
        button.className = 'ts-chip' + (kind === latencyKind ? ' selected' : '');
        button.setAttribute('aria-pressed', String(kind === latencyKind));
      }
      for (const button of existing.values()) button.remove();
    }
`;

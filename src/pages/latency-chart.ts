// The latency side of the /stats activity chart, shared with its tests as text
// because it runs in the page. It draws the averages the page already carries.
export const LATENCY_MATH = String.raw`
    // HISTORY row: [start, searches, cache hits, search ms, cache ms]
    // With span > 1 each point covers that many buckets up to and including its
    // own, weighted by searches, so a quiet slow bucket can't swing it.
    function latencyRows(rows, kind, stepSec, interval, span = 1) {
      const [n, ms] = kind === 'cached' ? [2, 4] : [1, 3];
      const sums = new Map();
      for (const row of rows) {
        if (!row[n] || (interval && (row[0] < interval[0] || row[0] >= interval[1]))) continue;
        const unit = Math.floor(row[0] / stepSec);
        const sum = sums.get(unit) || [0, 0];
        sums.set(unit, [sum[0] + row[n], sum[1] + row[ms]]);
      }
      return [...sums.keys()].sort((a, b) => a - b).map(unit => {
        let count = 0, total = 0;
        for (let k = 0; k < span; k++) {
          const sum = sums.get(unit - k);
          if (sum) { count += sum[0]; total += sum[1]; }
        }
        return [unit, total / count];
      });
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
    // how many buckets the main line covers, for a window of this many
    function latencySpan(stepSec, buckets) {
      if (stepSec === 86400) return buckets > 28 ? 7 : 1;
      if (stepSec === 3600) return buckets > 240 ? 24 : buckets > 48 ? 6 : 1;
      return buckets > 48 ? 12 : 1;
    }
    // The top of the axis. A few extreme values would flatten everything else,
    // so past 1.5x the 98th percentile they run off the top.
    function latencyCeiling(values) {
      const sorted = values.filter(v => v != null).sort((a, b) => a - b);
      if (!sorted.length) return 1;
      const max = sorted[sorted.length - 1], usual = sorted[Math.ceil(sorted.length * 0.98) - 1];
      const target = Math.max(1, max > usual * 1.5 ? usual : max);
      const unit = 10 ** Math.floor(Math.log10(target));
      return [1, 2, 3, 4, 6, 8, 10].find(m => m * unit >= target) * unit;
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
    // the single buckets, faint, behind an average wide enough to read
    function latencySpecs(cfg, interval) {
      const window = interval ? interval[1] - interval[0] : cfg.secs ?? Infinity;
      const span = latencySpan(cfg.stepSec, window / cfg.stepSec);
      const spec = { domain: latencyKind, color: LATENCY_COLORS[latencyKind] };
      const single = { 300: '5 min', 3600: 'hourly', 86400: 'daily' }[cfg.stepSec];
      if (span === 1) return [{ ...spec, name: single, span }];
      const wide = { 300: '1-hour', 3600: span + '-hour', 86400: '7-day' }[cfg.stepSec];
      return [{ ...spec, name: single, span: 1, faint: true }, { ...spec, name: wide, span }];
    }
    function latencyLabel(specs) {
      return 'average response time, ' + specs.at(-1).name + (specs.length > 1 ? ' (faint: ' + specs[0].name + ')' : '');
    }
    function drawLatencyScale(max, toY) {
      for (const value of [max / 2, max]) {
        const line = document.createElementNS(SVGNS, 'line');
        line.setAttribute('class', 'grid');
        line.setAttribute('x2', TS_W);
        line.setAttribute('y1', toY(value)); line.setAttribute('y2', toY(value));
        tseriesLines.append(line);
        const label = document.createElement('span');
        label.textContent = fmtMs(value);
        label.style.top = (toY(value) / TS_H * 100) + '%';
        tseriesScale.append(label);
      }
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

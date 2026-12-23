import { activityHistory, WINDOW_EDITOR } from "./activity-window";
import { FAVICON } from "../types";
import { THEME_HEAD, THEME_CSS, THEME_SCRIPT, CARD_VERSION } from "./theme";
import { escHtml as esc } from "../utils";
import type { SearchExclusions } from "../stats/exclusions";
import type { StatsProfile } from "../stats/stats-profile";
import { SOURCE_BRANDS } from "./source-brands";
import { SOURCE_COLOR_SCRIPT } from "./source-colors";
import { findUnusual } from "../stats/unusual";
import { ratioText, unusualBadge, unusualStrip } from "./unusual-strip";

export interface SnapshotPoint {
  ts: number;  // millisecond timestamp
  total: number;
  with_handles: number;
  with_avatars: number;
}

export interface StatsData {
  total: number;
  exclusions: SearchExclusions | null;
  /** typical range per UTC hour, from the cron; null until its first run */
  profile: StatsProfile | null;
  rows: { hour: number; searches: number; total_ms: number; cache_hits: number; cache_ms: number }[];
  totalSearches: number;
  avgLatency: number;
  avgCacheLatency: number;
  handlePct: string;
  avatarPct: string;
  snapshots: SnapshotPoint[];
  trafficSources: { domain: string; hits: number }[];
  /** the whole traffic_sources table, so the pie can draw what the ranked rows leave out */
  trafficAll: { domains: number; hits: number };
  trafficSeries: { hour: number; domain: string; hits: number }[];
  trafficSeries5m: { bucket: number; domain: string; hits: number }[];
  trafficDaily: { day: number; domain: string; hits: number }[];
  requestSeries: { hour: number; domain: string; endpoint: string; status: number; hits: number }[];
  requestSeries5m: { bucket: number; domain: string; endpoint: string; status: number; hits: number }[];
  requestDaily: { day: number; domain: string; endpoint: string; status: number; hits: number }[];
  /** view restored from the query string — drives the link preview */
  view?: { apps: string[]; range: string; origin: string };
}

/** Link-preview metadata that describes THIS view, not the page in general.
 *
 *  A shared comparison is only worth sharing if the unfurl says what is being
 *  compared, so the title and description are built from the same numbers the
 *  chart draws, and the card image is handed the same params.
 */
function ogTags(d: StatsData): string {
  const view = d.view ?? { apps: [], range: '7d', origin: 'https://typeahead.waow.tech' };
  const RANGE_SECS = { '1h': 3600, '24h': 86400, '7d': 604800, '30d': 2592000, 'all': 2592000 } as const;
  const RANGE_WORDS = { '1h': 'last hour', '24h': 'last 24 hours', '7d': 'last 7 days', '30d': 'last 30 days', 'all': 'last 30 days' } as const;
  type Range = keyof typeof RANGE_SECS;
  const isRange = (r: string): r is Range => Object.hasOwn(RANGE_SECS, r);
  const range: Range = isRange(view.range) ? view.range : '7d';
  const secs = RANGE_SECS[range];
  const cutoff = Math.floor(Date.now() / 1000 / 3600) - secs / 3600;

  const by = new Map<string, number>();
  let all = 0;
  for (const r of d.trafficSeries) {
    if (r.hour < cutoff) continue;
    by.set(r.domain, (by.get(r.domain) ?? 0) + r.hits);
    all += r.hits;
  }
  const apps = view.apps.filter(a => by.has(a));

  const q = new URLSearchParams();
  if (apps.length) q.set('apps', apps.join(','));
  if (view.range !== '7d') q.set('range', view.range);
  const qs = q.toString();
  const pageUrl = view.origin + '/stats' + (qs ? '?' + qs : '');
  q.set('v', String(CARD_VERSION));
  const imgUrl = view.origin + '/og-image?' + q.toString();

  let title: string, desc: string;
  if (apps.length) {
    const rows = apps.map(a => ({ a, hits: by.get(a) ?? 0 })).sort((x, y) => y.hits - x.hits);
    title = rows.map(r => r.a).join(' vs ') + ' · typeahead traffic';
    const parts = rows.map(r =>
      `${r.a} ${r.hits.toLocaleString('en-US')}` + (all > 0 ? ` (${((r.hits / all) * 100).toFixed(1)}%)` : ''));
    const lead = rows.length >= 2 && rows[1]!.hits > 0
      ? ` — ${rows[0]!.a} ${(rows[0]!.hits / rows[1]!.hits < 10
          ? (rows[0]!.hits / rows[1]!.hits).toFixed(2) : Math.round(rows[0]!.hits / rows[1]!.hits))}× ${rows[1]!.a} by request volume`
      : '';
    desc = `search traffic over the ${RANGE_WORDS[range]}: ${parts.join(' · ')}${lead}`;
  } else {
    title = 'typeahead — stats';
    desc = `${d.total.toLocaleString('en-US')} actors indexed, ${d.handlePct}% with a resolved handle. Live traffic, latency and coverage for community actor search on atproto.`;
  }

  const m = (p: string, c: string) => `<meta property="${p}" content="${esc(c)}">`;
  const nm = (p: string, c: string) => `<meta name="${p}" content="${esc(c)}">`;
  return [
    nm('description', desc),
    m('og:type', 'website'),
    m('og:site_name', 'typeahead'),
    m('og:title', title),
    m('og:description', desc),
    m('og:url', pageUrl),
    m('og:image', imgUrl),
    m('og:image:width', '1200'),
    m('og:image:height', '630'),
    m('og:image:alt', title),
    nm('twitter:card', 'summary_large_image'),
    nm('twitter:title', title),
    nm('twitter:description', desc),
    nm('twitter:image', imgUrl),
    `<link rel="canonical" href="${esc(pageUrl)}">`,
    `<title>${esc(title)}</title>`,
  ].join('\n  ');
}

export function statsPage(d: StatsData): string {
  const ex = d.exclusions;
  const asOf = ex ? `Counted daily, last on ${esc(ex.as_of.slice(0, 10))}.` : "Counted daily; the first count has not run yet.";
  const sorted = [...d.rows].reverse(); // oldest first
  // Window by TIME, not bucket count: metric buckets are 5-min (hour*300 = unix
  // seconds) and SPARSE (only buckets with a search exist, ~64/day not 288), so
  // "last N buckets" ≠ "last N days".
  const nowSec = Math.floor(Date.now() / 1000);
  // SSR renders the 7d view so the page is correct without JS and the value
  // agrees with the active button on load.
  // Aggregate the metric buckets HERE, not in the browser.
  //
  // The client only ever reduced this array to four numbers per range — it is
  // never plotted. Shipping every 5-minute bucket to do that made the buckets
  // 72% of a 1 MB page (762 KB, ~19k rows) and put the page's weight on a curve
  // that grows with the site's age: the query is LIMIT 100000, so left alone it
  // heads for several MB. Sixteen numbers instead.
  const ACTIVITY_SECS = { '1h': 3600, '24h': 86400, '7d': 604800, '30d': 2592000, 'all': null } as const;
  type Totals = { searches: number; cacheHits: number; totalMs: number; cacheMs: number };
  const sumWindow = (from: number, to: number): Totals => {
    const a = { searches: 0, cacheHits: 0, totalMs: 0, cacheMs: 0 };
    for (const r of sorted) {
      // buckets are 5-min (hour * 300 = unix seconds) and SPARSE — only buckets
      // with a search exist — so windows are by TIME, never by bucket count
      const t = r.hour * 300;
      if (t < from || t >= to) continue;
      a.searches += r.searches;
      a.cacheHits += r.cache_hits ?? 0;
      a.totalMs += r.total_ms ?? 0;
      a.cacheMs += r.cache_ms ?? 0;
    }
    return a;
  };
  // change badges compare whole buckets: the window ending at the last
  // complete one against the same length just before it, so the bucket still
  // filling never makes "now" look quieter than it is
  const lastFull = Math.floor(nowSec / 300) * 300;
  const activity: Record<string, Totals & { prev: Totals | null; recent: Totals | null }> = {};
  for (const [range, secs] of Object.entries(ACTIVITY_SECS)) {
    activity[range] = {
      ...sumWindow(secs === null ? -Infinity : nowSec - secs, Infinity),
      recent: secs === null ? null : sumWindow(lastFull - secs, lastFull),
      prev: secs === null ? null : sumWindow(lastFull - 2 * secs, lastFull - secs),
    };
  }
  // Inlining JSON into a <script> is not the same as serialising it. JSON.stringify
  // does NOT escape "</script>", so a single "<" in attacker-controlled data closes
  // the element and everything after it is parsed as HTML. Domains reach this page
  // straight from the X-Client / Origin request headers, which made this a stored
  // XSS: one request with X-Client: </script><script>... and the payload ran for
  // every visitor to /stats. Escaping "<" is enough and keeps the value valid JSON.
  const jsonScript = <T extends object>(v: T) => JSON.stringify(v).replace(/</g, "\\u003c");

  const activityJson = jsonScript(activity);
  // SSR renders the 7d view so the page is correct without JS and the value
  // agrees with the active button on load.
  const initialTotal = activity['7d']!.searches + activity['7d']!.cacheHits;

  // The trend chart plots these, so unlike the metrics they cannot collapse to
  // a scalar — but 5000 hourly points render into ~620px, so most were being
  // thrown away at draw time anyway. Keep every hour for the last 30 days (the
  // two windowed views), then every 24th sample beyond it for "all". Real
  // samples, never averages, so a hover still reports a value that existed.
  const HOURLY_KEEP_MS = 30 * 86400_000;
  const cutoff = Date.now() - HOURLY_KEEP_MS;
  const lastIdx = d.snapshots.length - 1;
  const thinned = d.snapshots.filter((s, i) =>
    s.ts >= cutoff || i % 24 === 0 || i === lastIdx);
  const snapshotJson = jsonScript(thinned);

  const PIE_COLORS = [
    // Ordered so adjacent slices never sit next to a neighbour on the wheel —
    // the old set had two violets and two ambers that read as the same colour on
    // a 90px line. Mid-tone rather than pastel or deep, since the page renders
    // on both a light and a dark background.
    '#14b8a6', '#3b82f6', '#a855f7', '#f59e0b', '#f43f5e', '#06b6d4', '#65a30d', '#f97316', '#ec4899',
  ];
  const SPECIAL_DOMAINS = { unknown: '#94a3b8', homepage: '#64748b' } satisfies Record<string, string>;
  const PIE_TOP_N = 12;
  // Every percentage on the page divides by the WHOLE table, and the ring
  // draws the whole table too: the top N as named slices plus one neutral
  // "everything else" slice for the rest. Before 2026-09-04 the ring held
  // only the top 12 and the legend divided by the 50 rows fetched, so the
  // largest slice read as 50.7% of the ring, was labelled 44.5%, and was
  // 43.6% of all traffic. The rest slice is selectable like any source: its
  // history is the sum of every source outside the named twelve, computed
  // on the client from the same per-domain series (see seriesFor).
  //
  // The whole is every search answered, the number the activity panel shows
  // for all time. Until 2026-11-14 a cache hit or an empty query was counted
  // as a search but not for the app that sent it, and searches from our own
  // probes are counted but are not apps, so the apps sum to less than the
  // whole. The ring draws the difference as one slice that names no app.
  const trafficListed = d.trafficSources.reduce((s, r) => s + r.hits, 0);
  const trafficAttributed = Math.max(d.trafficAll.hits, trafficListed);
  const trafficGrandTotal = Math.max(d.totalSearches, trafficAttributed);
  const pieSlice = d.trafficSources.slice(0, PIE_TOP_N);
  const pieShown = pieSlice.reduce((s, r) => s + r.hits, 0);
  const restHits = trafficAttributed - pieShown;
  const restDomains = Math.max(d.trafficAll.domains, d.trafficSources.length) - pieSlice.length;
  const rest = restHits > 0 && restDomains > 0 ? { hits: restHits, domains: restDomains } : null;
  const REST_LABEL = 'everything else';
  const trafficJson = jsonScript(rest
    ? [...pieSlice, { domain: REST_LABEL, hits: rest.hits, rest: true }]
    : pieSlice);
  // per-domain hourly series for every recorded domain (bounded: ~50 domains ×
  // ≤720 hourly rows), compact form: domain -> [[hour, hits], ...]
  const seriesByDomain: Record<string, [number, number][]> = {};
  for (const r of d.trafficSeries) {
    (seriesByDomain[r.domain] ??= []).push([r.hour, r.hits]);
  }
  const trafficSeriesJson = jsonScript(seriesByDomain);
  const unusual = findUnusual(seriesByDomain, nowSec);
  const unusualByDomain = new Map(unusual.flags.map((f) => [f.domain, f]));
  // the last full hour alone, so the now-fact can name an app that explains it
  const unusualNow = {
    hour: Math.floor(nowSec / 3600) - 1,
    flags: findUnusual(seriesByDomain, nowSec, 1).flags.map((f) => ({ domain: f.domain, hits: f.hits, p50: f.p50 })),
  };
  // raw 5-min buckets (last 48h) for the 24h view
  const seriesByDomain5m: Record<string, [number, number][]> = {};
  for (const r of d.trafficSeries5m) {
    (seriesByDomain5m[r.domain] ??= []).push([r.bucket, r.hits]);
  }
  const trafficSeries5mJson = jsonScript(seriesByDomain5m);
  // daily grain, full history — this is why "all" has no cap: resolution
  // decays with age (5-min → hourly → daily) but no app's history is dropped
  const seriesByDomainDaily: Record<string, [number, number][]> = {};
  for (const r of d.trafficDaily) {
    (seriesByDomainDaily[r.domain] ??= []).push([r.day, r.hits]);
  }
  const trafficSeriesDailyJson = jsonScript(seriesByDomainDaily);

  // request_buckets, summed down to the two other ways of slicing the same
  // volume: by endpoint (all apps, all statuses) and by status class (all
  // apps, all endpoints). Same compact shape as the traffic maps, one per
  // grain, so the chart reads them through the same code path.
  const statusClass = (code: number) => `${Math.floor(code / 100)}xx`;
  type Grain = Record<string, [number, number][]>;
  type RequestGrains = { endpoint: Grain; status: Grain };
  const sliceRequests = <R extends { domain: string; endpoint: string; status: number; hits: number }>(
    rows: R[], t: (r: R) => number,
  ): RequestGrains => {
    const out: RequestGrains = { endpoint: {}, status: {} };
    const acc = { endpoint: new Map<string, Map<number, number>>(), status: new Map<string, Map<number, number>>() };
    for (const r of rows) {
      for (const [dim, key] of [["endpoint", r.endpoint], ["status", statusClass(r.status)]] as const) {
        const m = acc[dim].get(key) ?? new Map<number, number>();
        m.set(t(r), (m.get(t(r)) ?? 0) + r.hits);
        acc[dim].set(key, m);
      }
    }
    for (const dim of ["endpoint", "status"] as const) {
      for (const [key, m] of acc[dim]) out[dim][key] = [...m.entries()].sort((a, b) => a[0] - b[0]);
    }
    return out;
  };
  const requestSeriesJson = jsonScript({
    hourly: sliceRequests(d.requestSeries, (r) => r.hour),
    m5: sliceRequests(d.requestSeries5m, (r) => r.bucket),
    daily: sliceRequests(d.requestDaily, (r) => r.day),
  });

  const sourcePills = d.trafficSources.map((row, i) => {
    const pct = trafficGrandTotal ? (row.hits / trafficGrandTotal * 100).toFixed(1) : '0';
    const flag = unusualByDomain.get(row.domain);
    const flagLabel = flag ? `, up ${ratioText(flag.ratio)} its usual hour in the last 24h` : '';
    return `<button type="button" data-domain="${esc(row.domain)}" data-hits="${row.hits}" data-share="${pct}" title="${esc(row.domain)} · ${row.hits.toLocaleString()} searches · ${pct}% of searches" aria-label="${esc(row.domain)}, ${row.hits.toLocaleString()} requests, ${pct}% of traffic${flagLabel}" aria-pressed="false"${i >= 12 ? ' hidden' : ''}><span class="source-name">${esc(row.domain)}</span>${unusualBadge(flag)}<span class="source-value">${pct}%</span></button>`;
  }).join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  ${ogTags(d)}
  ${FAVICON}
  ${THEME_HEAD}
  <style>${THEME_CSS}
    :root, :root[data-theme] { --dim: var(--muted); }
    body { display: flex; justify-content: center;
           padding: calc(1.5rem + env(safe-area-inset-top)) 1rem calc(2rem + env(safe-area-inset-bottom)); }
    .container { max-width: 620px; width: 100%; }
    .header { display: flex; align-items: baseline; justify-content: space-between; gap: 0.4rem; margin-bottom: 0.4rem; }
    h1 { font-size: 1.1rem; font-weight: 400; color: var(--muted); }
    .subtitle { font-size: 0.8rem; color: var(--dim); margin-bottom: 1.5rem; }

    .chart-wrap, .activity-wrap, .pie-wrap {
      background: var(--panel); border: 1px solid var(--line); border-radius: 10px;
      padding: 1rem; margin-bottom: 1.25rem; position: relative; }
    .chart-wrap h2, .activity-wrap h2, .pie-wrap h2 {
      font-size: 0.75rem; font-weight: 400; color: var(--muted); margin-bottom: 0.6rem; }
    .ranged-header { display: flex; justify-content: space-between; align-items: center;
                     flex-wrap: wrap; gap: 0.4rem; margin-bottom: 0.6rem; }
    .ranged-header h2 { margin-bottom: 0; }
    .range-btns { display: inline-flex; gap: 0.2rem; }
    .range-btns button { background: transparent; border: 1px solid var(--line); color: var(--dim);
                         padding: 0.35rem 0.65rem; font-size: 0.72rem; cursor: pointer;
                         border-radius: 6px; font-family: inherit; min-height: 34px; }
    .range-btns button:hover { color: var(--muted); border-color: var(--line-2); }
    .range-btns button.active { background: var(--panel-2); color: var(--text); border-color: var(--line-2); }
    #trend { width: 100%; height: 200px; display: block; touch-action: none; }
    .legend { display: flex; gap: 1.2rem; margin-top: 0.6rem; font-size: 0.7rem; color: var(--muted); }
    .legend span { display: flex; align-items: center; gap: 0.35rem; }
    .ldot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
    .chart-tip, .pie-tip, .series-tip {
      display: none; position: fixed; background: var(--tip-bg);
      border: 1px solid var(--line-2); border-radius: 8px; padding: 0.5rem 0.7rem;
      font-size: 0.72rem; color: var(--text); pointer-events: none; z-index: 50;
      line-height: 1.6; white-space: nowrap; box-shadow: 0 4px 12px rgba(0,0,0,0.35); }
    .ct-time { color: var(--dim); font-size: 0.65rem; }
    .ct-row { display: flex; align-items: center; gap: 0.35rem; }
    .ct-dot { width: 6px; height: 6px; border-radius: 50%; display: inline-block; flex-shrink: 0; }

    svg { width: 100%; height: auto; }
    polyline { fill: none; stroke: var(--accent); stroke-width: 1.5; }

    .summary { display: grid; gap: 0.8rem; margin-bottom: 1.25rem; }
    /* metrics nested in the activity card: the card already provides the
       border and padding, so don't draw a second frame inside it. */
    .activity-wrap .summary { margin-bottom: 0; }
    .activity-wrap .metric { border: none; padding: 0; background: none; }
    .summary-2 { grid-template-columns: repeat(2, 1fr); }
    .summary-3 { grid-template-columns: repeat(3, 1fr); }
    .summary-4 { grid-template-columns: repeat(4, 1fr); }
    .metric { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 0.8rem 0.9rem; }
    .metric .metric-head { display: flex; justify-content: space-between; align-items: center;
                           flex-wrap: wrap; gap: 0.4rem 0.5rem; margin-bottom: 0.2rem; }
    .metric .metric-head .label { margin-bottom: 0; }
    .metric .label { font-size: 0.7rem; color: var(--muted); margin-bottom: 0.2rem; }
    /* latency renders as atomic number+tag pairs so a tag can never orphan onto
       its own line the way "cold" did. */
    .value.latency { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.4rem; font-size: 1.3rem; }
    .lat-pair { display: inline-flex; align-items: baseline; gap: 0.28rem; white-space: nowrap; }
    .lat-t { opacity: 0.4; font-size: 0.85rem; }
    .lat-sep { opacity: 0.3; }
    .metric .label[data-tip] { cursor: default; position: relative; border-bottom: 1px dotted var(--faint); display: inline-block; }
    .metric .label[data-tip]:hover::after, .metric .label[data-tip]:focus::after {
      content: attr(data-tip); position: absolute; left: 0; top: 1.6em; width: 180px;
      padding: 0.4rem 0.5rem; background: var(--panel-2); border: 1px solid var(--line-2); border-radius: 6px;
      font-size: 0.95em; color: var(--muted); line-height: 1.4; z-index: 20; white-space: normal;
    }
    .summary-4 .metric:nth-child(even) .label[data-tip]::after,
    .activity-metrics .metric:last-child .label[data-tip]::after { left: auto; right: 0; }
    .metric .value { font-size: 1.15rem; color: var(--text); }

    /* cursor:pointer is not decoration here — iOS Safari only synthesises a
       click on a non-interactive element that looks clickable. The legend and
       the table rows both carry it, which is exactly why they worked on a phone
       and the donut did not. */
    #pie { display: block; margin: 0 auto; width: 280px; height: 280px;
           touch-action: pan-y; cursor: pointer; }
    .pie-position { display: flex; align-items: center; justify-content: center; height: 36px; color: var(--muted); font-size: 0.65rem; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .pie-help { display: flex; justify-content: space-between; gap: 0.5rem; color: var(--muted); font-size: 0.6rem; margin-top: 0.6rem; }
    .pie-stage { position: relative; }
    .source-detail { position: absolute; inset: 26%; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 5px; text-align: center; pointer-events: none; }
    .source-detail .detail-name { width: 100%; color: var(--text); font-size: clamp(12px, 3.3vw, 18px); line-height: 1.3; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
    .source-detail .detail-logo { width: clamp(24px, 7vw, 36px); height: clamp(24px, 7vw, 36px); object-fit: contain; border-radius: 6px; margin-bottom: 2px; }
    .source-detail .detail-total { font-size: clamp(24px, 6vw, 36px); }
    .source-detail .detail-count { font-size: clamp(10px, 2.5vw, 12px); line-height: 1.5; color: var(--muted); font-variant-numeric: tabular-nums; }
    .source-detail a { pointer-events: auto; display: inline-flex; align-items: center; min-height: 32px; color: var(--accent); font-size: 11px; }
    .source-heading { display: flex; align-items: baseline; justify-content: space-between; gap: 1rem; margin-bottom: 1rem; }
    .source-heading a { font-size: 0.65rem; color: var(--muted); white-space: nowrap; }
    #pie .pie-segment { cursor: pointer; outline: none; }
    #pie .pie-face { stroke: var(--panel); stroke-width: 0.6; transition: opacity 100ms ease; }
    #pie .pie-segment:hover .pie-face, #pie .pie-segment:focus-visible .pie-face { filter: brightness(1.12); }
    #pie .pie-segment:focus-visible .pie-face { stroke: var(--text); stroke-width: 1.5; }
    #pie-smaller, #pie-larger { min-height: 44px; border: 1px solid var(--line-2); border-radius: 8px; padding: 0.4rem 0.6rem; background: var(--panel-2); color: var(--text); font: inherit; cursor: pointer; }
    #pie-smaller[hidden], #pie-larger[hidden], #pie-hint[hidden] { display: none; }
    .pie-help { align-items: center; justify-content: center; }
    .pie-help:has(#pie-larger:not([hidden])) { justify-content: space-between; }
    #pie .pie-segment[aria-pressed="true"] .pie-face { stroke: var(--text); stroke-width: 1.5; }
    #source-list button[aria-pressed="true"]::after { content: "✓"; color: var(--text); }
    #pie text, #pie image, #pie .pie-logo { pointer-events: none; }
    #pie .pie-tail-count { fill: var(--text); font-family: inherit; font-weight: 600; }
    #pie .pie-segment.unattributed .pie-face { stroke: var(--line-2); stroke-dasharray: 3 3; }
    #pie .pie-segment.tail:hover .pie-face, #pie .pie-segment.tail:focus-visible .pie-face { fill: var(--dim); }
    @media (prefers-reduced-motion: reduce) { #pie .pie-face { transition: none; } }
    .traffic-series { margin-top: 0.85rem; padding-top: 0.75rem; border-top: 1px solid var(--line); }
    .traffic-series h2 { font-size: 0.72rem; font-weight: 400; color: var(--muted); margin-bottom: 0; }
    .traffic-series .ranged-header { margin-bottom: 0.5rem; }
    /* The plot RESERVES its height so swapping the chart for the empty state
       cannot move the page. Previously the empty state was content-sized while
       the svg was responsive (viewBox 600x90, height:auto), so hovering a domain
       with no traffic in the window made everything below lurch up. */
    .tseries-plot { position: relative; height: 112px; margin-top: 0.6rem; }
    .tseries-plot > svg, .tseries-plot > #tseries-empty {
      position: absolute; inset: 0; width: 100%; height: 100%;
    }
    #tseries-empty { display: flex; align-items: center; justify-content: center;
                     color: var(--faint); font-size: 0.75rem; text-align: center; }
    #tseries { cursor: crosshair; touch-action: pan-y; }
    #tseries polyline { vector-effect: non-scaling-stroke; fill: none; stroke-width: 1.5; }
    /* the fat transparent twin under each line is the click/tap target — a
       1.5px stroke is unhittable, especially with a finger */
    #tseries polyline.hit { stroke-width: 12; stroke: transparent; cursor: pointer; }
    /* average search time under the traffic it belongs to: same window, same x */
    .latency-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 0.1rem 0.75rem; margin-top: 0.9rem; font-size: 0.62rem; color: var(--dim); }
    .activity-wrap .latency-head h2 { margin: 0; }
    .latency-head a { color: inherit; }
    .latency-plot { position: relative; height: 72px; margin-top: 0.7rem; }
    .latency-plot svg { position: absolute; inset: 0; width: 100%; height: 100%; cursor: crosshair; touch-action: pan-y pinch-zoom; }
    #latency-line { fill: none; stroke: var(--violet); stroke-width: 1.5; vector-effect: non-scaling-stroke; }
    #latency-grid line { stroke: var(--line); stroke-width: 1; vector-effect: non-scaling-stroke; }
    #latency-guide { stroke: var(--line-2); stroke-width: 1; vector-effect: non-scaling-stroke; }
    #latency-ticks span { position: absolute; left: 0; transform: translateY(-100%); font-size: 0.55rem; line-height: 1.2; color: var(--muted); text-shadow: 0 0 3px var(--panel), 0 0 3px var(--panel), 0 0 3px var(--panel), 0 0 3px var(--panel); pointer-events: none; font-variant-numeric: tabular-nums; }
    #range-band { position:absolute; inset-block:0; pointer-events:none; border-inline:2px solid var(--accent); background:color-mix(in srgb,var(--accent) 16%,transparent); min-width:2px; }
    #range-band::before, #range-band::after { content:''; position:absolute; top:42%; height:22px; width:5px; border-radius:4px; background:var(--accent); }
    #range-band::before { left:-3px; } #range-band::after { right:-3px; }
    .tseries-plot, #tseries { touch-action:pan-y pinch-zoom; user-select:none; }
    #range-editor { margin:.5rem 0; padding:.5rem 0; border-block:1px solid var(--line); font-size:.7rem; }
    .range-fields { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:.75rem; }
    .range-fields label { display:grid; gap:.2rem; min-width:0; color:var(--muted); }
    .range-fields input { appearance:none; box-sizing:border-box; width:100%; max-width:100%; min-width:0; height:32px; border:0; border-bottom:1px solid var(--line-2); border-radius:0; padding:0; background:transparent; color:var(--text); font:inherit; font-size:16px; text-align:start; }
    .range-fields input::-webkit-date-and-time-value { text-align:start; margin:0; }
    .range-actions { display:flex; align-items:center; justify-content:flex-end; gap:.5rem; margin-top:.4rem; }
    .range-actions button { border:0; border-radius:4px; padding:0 .6rem; height:32px; flex:none; white-space:nowrap; background:transparent; color:var(--muted); font:inherit; cursor:pointer; }
    #range-duration { margin-right:auto; white-space:nowrap; color:var(--muted); }
    #range-message { margin:.4rem 0 0; color:var(--muted); }
    #range-apply { background:var(--accent); color:var(--bg); } #range-apply:disabled { opacity:.45; }
    #fixed-period { font-size:.72rem; color:var(--text); }
    @media(max-width:520px) {
      .range-fields { grid-template-columns:minmax(0,1fr); gap:.15rem; }
      .range-actions { gap:.3rem; }
      .range-actions button { padding-inline:.35rem; }
      #range-duration { min-width:0; white-space:normal; }
      .range-fields label { grid-template-columns:3.1rem minmax(0,1fr); align-items:center; }
      .activity-wrap > .ranged-header:has(#custom-range) { flex-wrap:wrap; }
      #activity-range { flex:1 1 100%; }
    }
    #tseries polyline.baseline { stroke-dasharray: 3 3; stroke-width: 1; opacity: 0.75; }
    #tseries-guide { stroke: var(--line-2); stroke-width: 1; vector-effect: non-scaling-stroke; }
    #tseries-dots circle { fill: var(--bg); stroke-width: 1.5; vector-effect: non-scaling-stroke; }
    .activity-metrics { display: grid; grid-template-columns: 1.25fr 1fr 1fr; gap: 0.75rem; margin: 1rem 0; }
    .activity-metrics .value { white-space: nowrap; font-variant-numeric: tabular-nums; font-size: 1.15rem; }
    .activity-metrics small { font-size: 0.65rem; color: var(--muted); }
    #activity-period { color: var(--dim); font-size: 0.65rem; margin-left: 0.35rem; }
    .activity-wrap > .ranged-header { display: flex; flex-wrap: nowrap; gap: 0.5rem; }
    #activity-range { display: grid; grid-template-columns: repeat(5, 1fr) auto; }
    #activity-range button, #tseries-dim button { min-height: 34px; padding: 0.25rem 0.45rem; font-size: 0.65rem; border-color: transparent; }
    #activity-range, #tseries-dim { gap: 0; border: 1px solid var(--line); border-radius: 7px; padding: 2px; }
    #activity-range button { min-height:44px; }
    #activity-range #custom-range.active { color:var(--accent); border-color:var(--accent); }
    #activity-range button.active, #tseries-dim button.active { border-color: var(--line-2); }
    .traffic-series > .ranged-header { display: flex; flex-wrap: nowrap; gap: 0.5rem; }
    #tseries-dim { display: inline-flex; }
    #tseries-chips { display: flex; gap: 0.35rem; height: 40px; align-items: center; overflow-x: auto; scrollbar-width: none; }
    .ts-chip { display: flex; align-items: center; gap: 0.4rem; flex-shrink: 0; height: 30px; padding: 0 0.55rem; border: 1px solid var(--line); border-radius: 999px; background: transparent; color: var(--muted); font: inherit; font-size: 0.65rem; cursor: pointer; }
    .ts-chip.selected { background: var(--panel-2); border-color: var(--line-2); color: var(--text); }
    .ts-chip:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .series-name { display: flex; align-items: center; gap: 0.35rem; white-space: nowrap; }
    .series-check { color: var(--muted); }
    .source-logo { display: inline-block; position: relative; width: 14px; height: 14px; flex-shrink: 0; vertical-align: middle; }
    .source-logo img { position: absolute; inset: 0; width: 14px; height: 14px; object-fit: contain; border-radius: 3px; visibility: hidden; }
    .source-logo::before { content: ""; position: absolute; width: 6px; height: 6px; inset: 4px; border-radius: 50%; background: var(--logo-color, var(--muted)); }
    .source-logo.loaded::before { visibility: hidden; }
    .pie-selection { display: flex; align-items: center; gap: 0.5rem; height: 36px; font-size: 0.65rem; color: var(--muted); }
    #pie-selection-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .pie-selection a { margin-left: auto; white-space: nowrap; color: var(--accent); }
    #traffic-chart { scroll-margin-top: 16px; }
    #clear-series { background: transparent; border: 0; color: var(--muted); font: inherit; font-size: 0.7rem; cursor: pointer; min-height: 36px; padding: 0 0.5rem; }
    #clear-series:disabled { visibility: hidden; }
    .dim-btns button { padding: 0.25rem 0.5rem; font-size: 0.66rem; min-height: 28px; }
    #tseries-dim { margin-left: auto; }
    .empty-card { color: var(--dim); font-size: 0.8rem; padding: 2rem 0; text-align: center; }
    .pie-cta { margin: 0.25rem 0 -0.5rem; font-size: 0.7rem; color: var(--dim); text-align: center; }
    .pie-cta a { display: inline-flex; align-items: center; min-height: 44px; white-space: nowrap; color: var(--blue); text-decoration: none; }
    /* change badges. The arrow gives the direction. Only latency is judged:
       good is a solid green pill, bad a solid vermillion one (Okabe-Ito hues,
       white text, different lightness, so they part without relying on hue).
       Volume and changes under 5% stay an outlined grey pill. */
    .delta-slot { height: 1.15rem; margin-top: 0.25rem; }
    .delta { display: inline-flex; align-items: center; gap: 0.2rem; padding: 0 0.4rem 0 0.3rem; height: 1.15rem;
             border-radius: 999px; font-size: 0.62rem; font-variant-numeric: tabular-nums; cursor: default;
             color: var(--muted); border: 1px solid var(--line-2); }
    .delta svg { width: 9px; height: 9px; flex-shrink: 0; }
    .delta.good { color: #fff; background: #007a5a; border-color: #007a5a; }
    .delta.bad { color: #fff; background: #b54708; border-color: #b54708; }
    /* the usual range behind the total line; a dark panel needs more ink */
    :root { --band-outer: 13%; --band-inner: 24%; }
    @media (prefers-color-scheme: light) { :root:not([data-theme="dark"]) { --band-outer: 10%; --band-inner: 19%; } }
    :root[data-theme="light"] { --band-outer: 10%; --band-inner: 19%; }
    #tseries .band-outer { fill: color-mix(in srgb, var(--accent) var(--band-outer), transparent); stroke: none; }
    #tseries .band-inner { fill: color-mix(in srgb, var(--accent) var(--band-inner), transparent); stroke: none; }
    #tseries polyline.band-median { stroke: var(--dim); stroke-width: 1; stroke-dasharray: 3 3; opacity: 0.8; }
    /* the last full hour judged against its usual range: it never follows the
       selector, so it says which hour it means */
    .now-fact { display: flex; flex-wrap: wrap; align-items: center; gap: 0.15rem 0.6rem; margin: -0.35rem 0 0.9rem;
                font-size: 0.64rem; color: var(--muted); font-variant-numeric: tabular-nums; line-height: 1.5; }
    .now-fact[hidden] { display: none; }
    .now-fact svg { width: 10px; height: 10px; flex-shrink: 0; }
    .now-label { display: inline-flex; align-items: center; gap: 0.3rem; color: var(--dim); }
    .now-reading { color: var(--text); }
    .now-verdict { display: inline-flex; align-items: center; gap: 0.25rem; color: var(--text); }
    .now-usual { color: var(--dim); }
    .now-mostly { color: var(--amber); }
    /* each app against its own last week: which one moved, not just that the total did */
    .unusual { margin-top: 1rem; border-top: 1px solid var(--line); }
    .unusual summary { display: flex; align-items: center; gap: 0.35rem; min-height: 44px; margin: 0.25rem 0 -0.5rem; cursor: pointer; list-style: none; font-size: 0.68rem; color: var(--muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
    .unusual summary::-webkit-details-marker { display: none; }
    .unusual summary:hover h2, .unusual summary:hover .unusual-chevron { color: var(--text); }
    .unusual summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 4px; }
    .activity-wrap .unusual h2 { margin: 0; }
    .unusual-sep { color: var(--dim); }
    .unusual-lead { display: inline-flex; align-items: center; gap: 0.2rem; min-width: 0; }
    .unusual-lead-name, .unusual-none { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    @media (max-width: 360px) { .unusual-count, .unusual-count + .unusual-sep { display: none; } }
    .unusual-lead.big { color: var(--amber); }
    .unusual-lead svg { width: 9px; height: 9px; flex-shrink: 0; }
    .unusual-chevron { width: 10px; height: 10px; flex-shrink: 0; margin-left: auto; color: var(--dim); transition: transform 0.15s; }
    .unusual[open] .unusual-chevron { transform: rotate(180deg); }
    @media (prefers-reduced-motion: reduce) { .unusual-chevron { transition: none; } }
    .unusual-body { padding-top: 0.4rem; }
    .unusual-basis { margin-bottom: 0.2rem; font-size: 0.62rem; color: var(--dim); }
    .unusual-row { display: flex; align-items: center; gap: 0.6rem; width: 100%; padding: 0.4rem 0.35rem; margin: 0 -0.35rem; box-sizing: content-box;
                   background: transparent; border: 0; border-radius: 6px; border-radius: 0; color: inherit; font: inherit; text-align: left; cursor: pointer; }
    .unusual-row:hover, .unusual-row[aria-pressed="true"] { background: var(--panel-2); }
    .unusual-row:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
    .unusual-text { display: flex; flex-direction: column; gap: 0.05rem; min-width: 0; flex: 1; font-variant-numeric: tabular-nums; }
    .unusual-head { display: flex; flex-wrap: wrap; align-items: center; gap: 0 0.5rem; }
    .unusual-name { font-size: 0.72rem; color: var(--bright); overflow-wrap: anywhere; }
    .unusual-ratio { display: inline-flex; align-items: center; gap: 0.2rem; font-size: 0.66rem; color: var(--muted); }
    .unusual-row.big .unusual-ratio { color: var(--amber); }
    .unusual-ratio svg, .unusual-badge svg { width: 9px; height: 9px; flex-shrink: 0; }
    .unusual-detail { font-size: 0.62rem; color: var(--muted); }
    .unusual-note { font-size: 0.62rem; color: var(--dim); }
    .unusual-spark { width: 96px; height: 26px; flex-shrink: 0; overflow: visible; }
    .unusual-spark polyline { fill: none; stroke: var(--dim); stroke-width: 1.2; vector-effect: non-scaling-stroke; }
    .unusual-spark circle { fill: var(--muted); }
    .unusual-row.big .unusual-spark polyline { stroke: var(--amber); }
    .unusual-row.big .unusual-spark circle { fill: var(--amber); }
    .unusual-empty { padding: 0.15rem 0 0.2rem; font-size: 0.62rem; color: var(--dim); }
    @media (max-width: 420px) { .unusual-spark { width: 64px; } }
    .unusual-badge { display: inline-flex; align-items: center; gap: 0.1rem; padding: 0 0.3rem; border-radius: 8px; font-size: 0.58rem; line-height: 1.5;
                     border: 1px solid var(--amber); color: var(--amber); font-variant-numeric: tabular-nums; }
    .unusual-badge.big { background: var(--amber); color: var(--bg); }
    .ct-row.usual { color: var(--dim); }
    .tseries-axis { display: flex; justify-content: space-between; font-size: 0.65rem;
                    color: var(--dim); margin-top: 0.25rem; font-variant-numeric: tabular-nums; }
    .tseries-foot { display: flex; align-items: center; justify-content: space-between;
                    gap: 0.5rem; margin-top: 0.5rem; }
    .tseries-hint { font-size: 0.65rem; color: var(--muted); white-space: nowrap; min-width: 0; }
    .ts-foot-btns { display: flex; align-items: center; gap: 0.3rem; flex-shrink: 0; }
    .ts-menu-wrap { position: relative; flex-shrink: 0; }
    #tseries-menu-btn { background: transparent; border: 1px solid var(--line); color: var(--dim);
                        padding: 0.2rem 0.5rem 0.35rem; font-size: 0.65rem; line-height: 1; cursor: pointer;
                        border-radius: 6px; font-family: inherit; min-height: 34px; min-width: 34px; }
    #tseries-menu-btn:hover, #tseries-menu-btn[aria-expanded="true"] { color: var(--text); border-color: var(--line-2); }
    .ts-menu { position: absolute; right: 0; bottom: calc(100% + 0.3rem); z-index: 40;
               background: var(--tip-bg); border: 1px solid var(--line-2); border-radius: 8px;
               padding: 0.25rem; display: flex; flex-direction: column; min-width: 140px;
               box-shadow: 0 4px 12px rgba(0,0,0,0.35); }
    .ts-menu[hidden] { display: none; }
    .ts-menu button { background: transparent; border: 0; color: var(--muted); text-align: left;
                      padding: 0.5rem 0.6rem; font-size: 0.7rem; font-family: inherit;
                      cursor: pointer; border-radius: 5px; white-space: nowrap; }
    .ts-menu button:hover { background: var(--hover); color: var(--text); }
    /* shares the foot row with the hint: totals once lines are compared, the hint before that */
    .tseries-totals { display: flex; align-items: center; gap: 1rem; flex: 1; min-width: 0; height: 20px; padding-right: 1rem; overflow-x: auto; scrollbar-width: none; white-space: nowrap; color: var(--muted); font-size: 0.65rem; line-height: 1.5; mask-image: linear-gradient(to right, black calc(100% - 20px), transparent); }
    .tseries-totals[hidden] { display: none; }
    .series-total { display: inline-flex; align-items: center; gap: 0.3rem; flex-shrink: 0; font-variant-numeric: tabular-nums; }

    footer { padding-top: 1.5rem; border-top: 1px solid var(--line); font-size: 0.7rem;
             color: var(--faint); display: flex; align-items: center; justify-content: center;
             flex-wrap: wrap; gap: 0.4rem 0.6rem; }
    footer a { color: var(--dim); text-decoration: none; padding: 0.35rem 0.15rem; }
    footer a:hover { color: var(--muted); }

    @media (max-width: 640px) {
      /* narrow: the heading alone nearly fills the line, so the chips get their
         own row rather than fighting it for space */
      body { padding-left: 0.75rem; padding-right: 0.75rem; }
      #trend { height: 170px; }
      .legend { gap: 0.8rem; font-size: 0.65rem; flex-wrap: wrap; }
      .summary-2, .summary-3, .summary-4 { grid-template-columns: 1fr 1fr; }
      .summary-3 > :last-child { grid-column: 1 / -1; display: flex; align-items: baseline; justify-content: space-between; gap: 1rem; }
      #pie { width: 200px; height: 200px; }
      .tseries-plot { aspect-ratio: auto; height: 72px; }
    }
    @media (max-width: 360px) {
      #activity-period { display: block; margin: 0.2rem 0 0; }
      #tseries-dim button { padding-inline: 0.3rem; font-size: 0.6rem; }
      .traffic-series h2 { font-size: 0.65rem; }
    }
    #pie { width: 100%; height: auto; aspect-ratio: 1; margin: 0; overflow: visible; touch-action: pan-y; }
    @media (max-width: 360px) { .pie-help { font-size: 0.55rem; } }
    /* the ring beside the apps it is made of; stacked on a phone, where the ring
       stays small enough that the apps start on the first screen */
    .source-columns { display: grid; grid-template-columns: 250px minmax(0, 1fr); gap: 1.25rem; align-items: start; }
    .source-columns #pie { display: block; }
    .source-columns .source-detail .detail-total { font-size: 24px; }
    .source-columns .source-detail .detail-name { font-size: 13px; }
    @media (max-width: 640px) { .source-columns { grid-template-columns: minmax(0, 1fr); gap: 0; } .pie-stage { width: 250px; max-width: 100%; margin: 0 auto; } }
    .source-tools { display: flex; gap: 0.6rem; align-items: center; }
    #source-search { width: 100%; min-width: 0; border: 0; border-bottom: 1px solid var(--line); background: transparent; color: var(--text); padding: 0.5rem 0; font: inherit; font-size: 16px; border-radius: 0; }
    #source-toggle { flex-shrink: 0; min-height: 44px; padding: 0.4rem 0.6rem; border: 1px solid var(--line-2); border-radius: 8px; background: transparent; color: var(--text); font: inherit; font-size: 0.65rem; cursor: pointer; }
    #source-toggle[hidden] { display: none; }
    #source-list { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-top: 0.65rem; }
    #source-list button { display: inline-flex; align-items: center; gap: 0.35rem; max-width: 100%; padding: 0.3rem 0.55rem; min-height: 32px; border: 1px solid var(--line); border-radius: 16px; color: var(--muted); background: transparent; font: inherit; font-size: 0.65rem; cursor: pointer; }
    #source-list button[aria-pressed="true"] { background: var(--panel-2); border-color: var(--line-2); color: var(--text); }
    #source-list button[hidden], .source-actions button[hidden] { display: none; }
    .source-name { min-width: 0; overflow-wrap: anywhere; text-align: left; }
    .source-value { flex-shrink: 0; font-variant-numeric: tabular-nums; color: var(--muted); }
    .source-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 0.5rem; margin-top: 0.5rem; font-size: 0.6rem; color: var(--muted); }
    #source-count { margin-right: auto; }
    .source-actions button { padding: 0.25rem; min-height: 32px; background: transparent; border: 0; color: var(--text); font: inherit; cursor: pointer; }
    #source-empty { font-size: 0.7rem; color: var(--muted); }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1><a href="/" class="wordmark">typeahead</a> stats</h1>
    </div>
    <p class="subtitle">who searches, how fast, and what is indexed</p>

    <!-- first, because it is the way in: picking an app here draws it on the
         activity chart right below -->
    <div class="pie-wrap">
      <div class="source-heading"><h2>traffic sources</h2><a href="#traffic-chart">View activity ↓</a></div>
      ${d.trafficSources.length > 0
        ? `<div class="source-columns"><div class="source-pie"><div class="pie-stage"><svg id="pie" viewBox="0 0 400 400" role="group" aria-label="Traffic sources. Select a source to compare, or step through smaller sources with the arrow keys."></svg><div class="source-detail" id="source-detail" aria-live="polite"></div></div>
           <div id="pie-position" class="pie-position" aria-live="polite"></div>
           <div class="pie-help"><button type="button" id="pie-larger" hidden>← larger</button><button type="button" id="pie-smaller" hidden></button></div></div>
           <div class="source-apps"><div class="source-tools"><input type="search" id="source-search" placeholder="Find an app" aria-label="Find an app" autocomplete="off"><button type="button" id="source-toggle" aria-controls="source-list" aria-expanded="false"${d.trafficSources.length <= 12 ? ' hidden' : ''}>Show all</button></div>
           <div id="source-list" aria-label="All apps">${sourcePills}</div>
           <p id="source-empty" hidden>No matching apps</p>
           <div class="source-actions"><span id="source-count">${Math.min(12, d.trafficSources.length)} of ${d.trafficSources.length} apps</span><button type="button" id="source-more"${d.trafficSources.length <= 12 ? ' hidden' : ''}>show 50 more</button><button type="button" id="source-all"${d.trafficSources.length <= 12 ? ' hidden' : ''}>show all</button><button type="button" id="source-less" hidden>less</button></div></div></div>`
        : `<div class="empty-card">collecting data — check back soon</div>`}
      <div class="pie-cta">
        <a href="/docs">Add your app &rarr;</a>
      </div>
    </div>
    <!-- ONE window control for the whole activity section. There used to be
         three independent ones (searches sparkline, latency, traffic series)
         plus a duplicate line chart: "searches / 5 min" and "traffic over time"
         both plotted volume over time, and the donut's total was computed over
         a different window than the searches count sitting next to it. -->
    <div class="activity-wrap">
      <div class="ranged-header">
        <h2>activity <span id="activity-period">7 days</span></h2>
        <span class="range-btns" id="activity-range">
          <button data-range="1h">1h</button>
          <button data-range="24h">24h</button>
          <button data-range="7d" class="active">7d</button>
          <button data-range="30d">30d</button>
          <button data-range="all">all</button>
          <button id="custom-range" aria-controls="range-editor" aria-expanded="false">custom</button>
        </span>
      </div>
      <div id="fixed-period" hidden></div>
      <div class="activity-metrics">
        <div class="metric"><div class="label" id="searches-label" tabindex="0" data-tip="Searches answered in the selected range, including cache hits.">searches</div><div class="value" id="searches-value">${initialTotal.toLocaleString()}</div><div class="delta-slot" id="searches-delta"></div></div>
        <div class="metric"><div class="label" tabindex="0" data-tip="Mean response time of searches answered from the edge cache in the selected range.">avg cached</div><div class="value" id="cached-latency">${d.avgCacheLatency.toFixed(1)} <small>ms</small></div><div class="delta-slot" id="cached-delta"></div></div>
        <div class="metric"><div class="label" tabindex="0" data-tip="Mean response time of searches that missed the edge cache in the selected range.">avg uncached</div><div class="value" id="cold-latency">${d.avgLatency.toFixed(0)} <small>ms</small></div><div class="delta-slot" id="cold-delta"></div></div>
      </div>
      <div class="now-fact" id="now-fact" hidden></div>
      <!-- the series lives INSIDE this card, directly under the control that
           drives it. It used to sit below the donut, several hundred pixels from
           a selector that silently governed it. -->
      <div class="traffic-series" id="traffic-chart">
        <div class="ranged-header">
          <h2 id="tseries-label">traffic over time — all sources</h2>
          <span class="range-btns dim-btns" id="tseries-dim" aria-label="slice by">
            <button data-dim="source" class="active">source</button>
            <button data-dim="endpoint">endpoint</button>
            <button data-dim="status">status</button>
          </span>
        </div>
        <div id="tseries-chips" role="group" aria-label="Chart series"></div>
        <div class="tseries-plot">
          <svg viewBox="0 0 600 135" preserveAspectRatio="none" id="tseries">
            <g id="tseries-lines"></g>
            <line id="tseries-guide" y1="0" y2="135" style="display:none" />
            <g id="tseries-dots"></g>
          </svg>
          <div id="range-band" hidden></div>
          <div id="tseries-empty" style="display:none">no traffic in this window</div>
        </div>
        <div id="latency">
          <div class="latency-head"><h2>average response, uncached</h2><span>time inside our Worker · <a href="/eval">/eval</a> times the whole trip</span></div>
          <div class="latency-plot">
            <svg viewBox="0 0 600 72" preserveAspectRatio="none" id="latency-chart" role="img" aria-label="Average response time of searches that missed the cache, over the same window as the traffic above">
              <g id="latency-grid"></g>
              <path id="latency-line" />
              <line id="latency-guide" y1="0" y2="72" style="display:none" />
            </svg>
            <div id="latency-ticks" aria-hidden="true"></div>
          </div>
        </div>
        <div class="tseries-axis"><span id="tseries-t0"></span><span id="tseries-t1"></span></div>
        <form id="range-editor" hidden novalidate>
          <div class="range-fields">
            <label>From<input aria-label="From (UTC)" type="datetime-local" step="any" id="range-from" aria-describedby="range-message"></label>
            <label>Until<input aria-label="Until (UTC)" type="datetime-local" step="any" id="range-until" aria-describedby="range-message"></label>
          </div>
          <p id="range-message" aria-live="polite" hidden></p>
          <div class="range-actions"><span id="range-duration"></span><button type="button" id="range-cancel">Cancel</button><button type="submit" id="range-apply">Apply range</button></div>
        </form>
        <div class="tseries-foot">
          <span class="tseries-hint" id="tseries-hint">Pick an app above to compare</span>
          <div class="tseries-totals" id="tseries-totals" aria-live="polite" hidden></div>
          <div class="ts-foot-btns"><button id="clear-series" type="button">clear</button>
          <div class="ts-menu-wrap">
            <button id="tseries-menu-btn" aria-haspopup="menu" aria-expanded="false" title="chart actions">export</button>
            <div class="ts-menu" id="tseries-menu" role="menu" hidden>
              <button role="menuitem" data-act="link">copy link to this view</button>
              <button role="menuitem" data-act="copy">copy image</button>
              <button role="menuitem" data-act="png">download png</button>
              <button role="menuitem" data-act="csv">download csv</button>
            </div>
          </div>
          </div>
        </div>
      </div>
      ${unusualStrip(unusual, seriesByDomain, nowSec)}
    </div>

    <div class="chart-wrap">
      <div class="ranged-header">
        <h2>actors indexed</h2>
        <span class="range-btns" id="trend-range">
          <button data-range="7d">7d</button>
          <button data-range="30d">30d</button>
          <button data-range="all" class="active">all</button>
        </span>
      </div>
      ${d.snapshots.length > 1
        ? `<canvas id="trend" role="img" aria-label="actors indexed over time"></canvas>`
        : `<div class="empty-card">collecting data — check back soon</div>`}
      <div class="legend">
        ${[
          { color: 'var(--accent)', label: `total (${d.total.toLocaleString()})`, value: d.total },
          { color: 'var(--violet)', label: 'with avatars', value: d.snapshots[d.snapshots.length - 1]?.with_avatars ?? 0 },
          { color: 'var(--blue)', label: 'with handles', value: d.snapshots[d.snapshots.length - 1]?.with_handles ?? 0 },
        ].sort((a, b) => b.value - a.value)
         .map(r => `<span><span class="ldot" style="background:${r.color}"></span> ${r.label}</span>`)
         .join('\n        ')}
      </div>
    </div>
    <div class="chart-tip" id="chart-tip"></div>

    <div class="summary summary-4">
      <div class="metric">
        <div class="label" tabindex="0" data-tip="Share of indexed actors with a handle, not only a DID.">handle coverage</div>
        <div class="value">${d.handlePct}%</div>
      </div>
      <div class="metric">
        <div class="label" tabindex="0" data-tip="Share of indexed actors with a profile picture.">avatar coverage</div>
        <div class="value">${d.avatarPct}%</div>
      </div>
      <div class="metric">
        <div class="label" tabindex="0" data-tip="Actors left out of search by moderation labels, slurs in handles, blocked domains or manual overrides. ${asOf}">hidden by policy</div>
        <div class="value">${ex ? ex.policy_hidden.toLocaleString() : "pending"}</div>
      </div>
      <div class="metric">
        <div class="label" tabindex="0" data-tip="Actors left out of search because their handle failed verification or is quarantined. ${asOf}">invalid identity</div>
        <div class="value">${ex ? (ex.handle_invalid + ex.quarantined).toLocaleString() : "pending"}</div>
      </div>
    </div>

    <div class="pie-tip" id="pie-tip"></div>

    <footer>
      <a href="/">&larr; home</a>
      · <a href="/docs">docs</a>
      <button class="theme-btn" id="theme-toggle" type="button">theme: auto</button>
    </footer>
  </div>
  <div class="series-tip" id="series-tip"></div>
  <script>
    /* Canvas cannot take a CSS variable, so theme tokens are resolved here and
       re-read on every draw. Everything below used to be literal hex — which is
       why the axis labels and the donut's centre text were near-invisible in
       light mode, and why the trend series drifted out of step with the palette. */
    function cssColor(v) {
      const m = /^var\\((--[\\w-]+)\\)$/.exec(v);
      return m ? tok(m[1], v) : v;
    }
    function tok(name, fallback) {
      const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      return v || fallback;
    }
    const COLORS = { total: 'var(--accent)', handles: 'var(--blue)', avatars: 'var(--violet)' };

    function fmtNum(n) {
      if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
      if (n >= 1e3) return (n / 1e3).toFixed(0) + 'k';
      return n.toLocaleString();
    }

    /* --- actors indexed trend chart --- */
    const allSnaps = ${snapshotJson};
    let snaps = allSnaps; // the currently-shown window; chart + hover read this
    let trendFitY = false;
    const canvas = document.getElementById('trend');
    const chartTip = document.getElementById('chart-tip');
    const TREND_MS = { '7d': 604800000, '30d': 2592000000 }; // missing key (all) = everything

    function applyTrendRange(range) {
      document.querySelectorAll('#trend-range button').forEach(b => b.classList.toggle('active', b.dataset.range === range));
      const ms = TREND_MS[range];
      const sliced = ms == null ? allSnaps : allSnaps.filter(s => s.ts >= Date.now() - ms);
      snaps = sliced.length >= 2 ? sliced : allSnaps;
      trendFitY = ms != null; // windowed views fit the y-axis so growth is visible
      drawChart(null);
    }

    document.getElementById('trend-range')?.addEventListener('click', e => {
      const btn = e.target.closest('button[data-range]');
      if (btn) applyTrendRange(btn.dataset.range);
    });

    function drawChart(hoverIdx) {
      if (!canvas || snaps.length < 2) return;
      const ctx = canvas.getContext('2d');
      const dpr = window.devicePixelRatio || 1;
      const W = canvas.clientWidth, H = canvas.clientHeight;
      canvas.width = W * dpr; canvas.height = H * dpr;
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, W, H);

      const pad = { t: 16, r: 12, b: 24, l: 12 };
      const cw = W - pad.l - pad.r, ch = H - pad.t - pad.b;
      const n = snaps.length;

      let yMax = 0, yMin = Infinity;
      for (const s of snaps) {
        if (s.total > yMax) yMax = s.total;
        if (s.with_avatars < yMin) yMin = s.with_avatars;
      }
      if (!trendFitY || !isFinite(yMin)) yMin = 0;
      const ySpan = (yMax - yMin) || 1;
      yMax = yMax + ySpan * 0.08;
      yMin = trendFitY ? Math.max(0, yMin - ySpan * 0.08) : 0;

      // x is mapped by ACTUAL TIME, not array index — snapshots are not evenly
      // spaced (irregular hourly gaps + outage gaps), and the date axis below is
      // time-based, so index-based points would desync from the labels/hover.
      const t0ms = snaps[0].ts;
      const tNms = snaps[n - 1].ts;
      const span = (tNms - t0ms) || 1;
      const toX = ts => pad.l + ((ts - t0ms) / span) * cw;
      const toY = v => pad.t + ch - ((v - yMin) / (yMax - yMin)) * ch;

      const series = [
        { key: 'with_avatars', color: COLORS.avatars },
        { key: 'with_handles', color: COLORS.handles },
        { key: 'total', color: COLORS.total },
      ];

      for (const s of series) {
        const pts = snaps.map((d) => [toX(d.ts), toY(d[s.key])]);
        const trace = () => {
          ctx.beginPath();
          ctx.moveTo(pts[0][0], pts[0][1]);
          for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
        };

        // glow
        ctx.save(); trace();
        ctx.shadowColor = cssColor(s.color); ctx.shadowBlur = 18;
        ctx.strokeStyle = cssColor(s.color); ctx.lineWidth = 2; ctx.globalAlpha = 0.07;
        ctx.stroke(); ctx.restore();

        // medium glow
        ctx.save(); trace();
        ctx.shadowColor = cssColor(s.color); ctx.shadowBlur = 6;
        ctx.strokeStyle = cssColor(s.color); ctx.lineWidth = 1; ctx.globalAlpha = 0.15;
        ctx.stroke(); ctx.restore();

        // core line
        trace();
        ctx.strokeStyle = cssColor(s.color);
        ctx.lineWidth = 1.2; ctx.globalAlpha = 0.55;
        ctx.stroke(); ctx.globalAlpha = 1;
      }

      // x-axis
      {
        const axisY = H - pad.b;
        ctx.beginPath(); ctx.moveTo(pad.l, axisY); ctx.lineTo(W - pad.r, axisY);
        ctx.strokeStyle = tok('--line'); ctx.lineWidth = 1;
        ctx.stroke();

        ctx.font = '10px system-ui, sans-serif';
        ctx.fillStyle = tok('--dim'); ctx.textAlign = 'center';
        const spanDays = span / 86400000;

        // walk midnights
        const d = new Date(t0ms);
        d.setUTCMinutes(0, 0, 0);
        d.setUTCHours(0);
        d.setUTCDate(d.getUTCDate() + 1);
        const minGap = W < 500 ? 65 : 50;
        let prevX = -Infinity;

        while (d.getTime() <= tNms) {
          const frac = (d.getTime() - t0ms) / (tNms - t0ms);
          const x = pad.l + frac * cw;
          if (x >= pad.l && x <= W - pad.r && x - prevX >= minGap) {
            ctx.beginPath(); ctx.moveTo(x, axisY); ctx.lineTo(x, axisY + 4);
            ctx.strokeStyle = tok('--line-2'); ctx.lineWidth = 1; ctx.stroke();
            const label = spanDays > 14
              ? d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })
              : d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
            ctx.globalAlpha = 0.4;
            ctx.fillText(label, x, axisY + 15);
            ctx.globalAlpha = 1;
            prevX = x;
          }
          d.setUTCDate(d.getUTCDate() + 1);
        }
      }

      // hover crosshair + dots
      if (hoverIdx != null && hoverIdx >= 0 && hoverIdx < n) {
        const x = toX(snaps[hoverIdx].ts);
        ctx.beginPath(); ctx.moveTo(x, pad.t); ctx.lineTo(x, H - pad.b);
        ctx.strokeStyle = tok('--line-2');
        ctx.lineWidth = 1; ctx.setLineDash([3, 3]); ctx.stroke(); ctx.setLineDash([]);

        const snap = snaps[hoverIdx];
        for (const s of series) {
          const y = toY(snap[s.key]);
          ctx.beginPath(); ctx.arc(x, y, 3, 0, Math.PI * 2);
          ctx.fillStyle = tok('--panel'); ctx.globalAlpha = 0.9; ctx.fill();
          ctx.beginPath(); ctx.arc(x, y, 3, 0, Math.PI * 2);
          ctx.strokeStyle = cssColor(s.color); ctx.lineWidth = 1.5; ctx.globalAlpha = 0.8;
          ctx.stroke(); ctx.globalAlpha = 1;
        }
      }
    }

    function chartHover(clientX, clientY) {
      if (!canvas || snaps.length < 2) return;
      const rect = canvas.getBoundingClientRect();
      const mx = clientX - rect.left;
      const pad = { l: 12, r: 12 };
      const cw = rect.width - pad.l - pad.r;
      const frac = Math.max(0, Math.min(1, (mx - pad.l) / cw));
      // map cursor → time, then pick the snapshot nearest in time (x is
      // time-based, so nearest-by-index would not match the cursor position)
      const t0ms = snaps[0].ts;
      const span = (snaps[snaps.length - 1].ts - t0ms) || 1;
      const targetTs = t0ms + frac * span;
      let idx = 0, best = Infinity;
      for (let i = 0; i < snaps.length; i++) {
        const dd = Math.abs(snaps[i].ts - targetTs);
        if (dd < best) { best = dd; idx = i; }
      }
      drawChart(idx);

      const snap = snaps[idx];
      const t = new Date(snap.ts);
      const time = t.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
      chartTip.innerHTML =
        '<div class="ct-time">' + time + '</div>'
      const tipRows = [
        { color: COLORS.total, value: snap.total, label: 'actors' },
        { color: COLORS.avatars, value: snap.with_avatars, label: 'with avatars' },
        { color: COLORS.handles, value: snap.with_handles, label: 'with handles' },
      ].sort((a, b) => b.value - a.value);
      chartTip.innerHTML = '<div class="ct-time">' + time + '</div>'
        + tipRows.map(r => '<div class="ct-row"><span class="ct-dot" style="background:' + r.color + '"></span> ' + fmtNum(r.value) + ' ' + r.label + '</div>').join('');
      chartTip.style.display = 'block';
      const tx = clientX + 14, ty = clientY - 10;
      chartTip.style.left = (tx + chartTip.offsetWidth > window.innerWidth ? clientX - chartTip.offsetWidth - 10 : tx) + 'px';
      chartTip.style.top = ty + 'px';
    }

    if (canvas) {
      drawChart(null);
      window.addEventListener('resize', () => drawChart(null));

      canvas.addEventListener('mousemove', e => chartHover(e.clientX, e.clientY));
      canvas.addEventListener('mouseleave', () => {
        chartTip.style.display = 'none';
        drawChart(null);
      });
      canvas.addEventListener('touchmove', e => {
        e.preventDefault();
        const t = e.touches[0];
        chartHover(t.clientX, t.clientY);
      });
      canvas.addEventListener('touchend', () => {
        chartTip.style.display = 'none';
        drawChart(null);
      });
    }

    /* --- traffic sources pie chart --- */
    const PIE_COLORS = ${jsonScript(PIE_COLORS)};
    const traffic = ${trafficJson};
    const trafficGrandTotal = ${trafficGrandTotal};
    const trafficAttributed = ${trafficAttributed};
    const pieCanvas = document.getElementById('pie');
    const pieTip = document.getElementById('pie-tip');
    let refreshPie = () => {};

    /* --- per-app traffic history: click pins a domain, hover the line for detail --- */
    const trafficSeries = ${trafficSeriesJson};     // hourly, 30d: domain -> [[hour, hits], ...]
    const trafficSeries5m = ${trafficSeries5mJson}; // 5-min, 48h: domain -> [[bucket, hits], ...]
    const trafficSeriesDaily = ${trafficSeriesDailyJson}; // daily, full history: domain -> [[day, hits], ...]
    // the same volume sliced two other ways (every request the worker answered,
    // not just search cache misses): {hourly,m5,daily} -> {endpoint,status} -> key -> [[t, hits], ...]
    const requestSeries = ${requestSeriesJson};
    const tseriesDim = document.getElementById('tseries-dim');
    const tseriesLines = document.getElementById('tseries-lines');
    const tseriesDots = document.getElementById('tseries-dots');
    const tseriesGuide = document.getElementById('tseries-guide');
    const latencyGuide = document.getElementById('latency-guide');
    const tseriesChips = document.getElementById('tseries-chips');
    const tseriesLabel = document.getElementById('tseries-label');
    const tseriesEl = document.getElementById('tseries');
    const tseriesEmpty = document.getElementById('tseries-empty');
    // never declared before, so every trace threw ReferenceError and the tooltip
    // never appeared — an id with a hyphen gets no implicit global
    const seriesTip = document.getElementById('series-tip');
    const tseriesTotals = document.getElementById('tseries-totals');
    const menuBtn = document.getElementById('tseries-menu-btn');
    const tseriesHint = document.getElementById('tseries-hint');
    const tsMenu = document.getElementById('tseries-menu');
    const tseriesT0 = document.getElementById('tseries-t0');
    const tseriesT1 = document.getElementById('tseries-t1');
    const TS_W = 600, TS_H = 135, TS_PAD = 6;
    const SVGNS = 'http://www.w3.org/2000/svg';
    let inspectedSource = null;
    let pinned = [];           // click-selected domains, in selection order
    let hovered = null;        // pie-hover preview; only active while nothing is pinned
    let showBaseline = true;   // the dotted all-sources line, for relative scale
    let tsView = null;         // {t0Sec, stepSec, step, toY, series[]} — the trace reads this
    // which way the volume is sliced. 'source' is the original per-app chart
    // (searches, from traffic_buckets; cache misses only before 2026-11-14);
    // the other two read
    // request_buckets, which counts every answer the worker gave — so their
    // total is larger and includes the ingester's own admin traffic.
    let tsDim = 'source';
    const DIMS = {
      source:   { all: 'all sources',  title: 'traffic over time',  hint: 'Pick an app above to compare' },
      endpoint: { all: 'all requests', title: 'requests by endpoint', hint: 'Tap to toggle' },
      status:   { all: 'all requests', title: 'requests by status',   hint: 'Tap to toggle' },
    };
    const ENDPOINT_ORDER = ['search', 'getProfiles', 'request-indexing', 'page', 'admin/ingest', 'admin/delete', 'admin', 'health', 'debug', 'other'];
    // Okabe–Ito: distinguishable under deuteranopia/protanopia/tritanopia and
    // on both backgrounds. Hue is still not the only cue — status lines also
    // carry a dash pattern (below), and every tooltip row and total is named.
    const ENDPOINT_COLORS = { search: '#009E73', getProfiles: '#0072B2', 'request-indexing': '#CC79A7', page: '#56B4E9',
                              'admin/ingest': '#E69F00', 'admin/delete': '#D55E00', admin: '#8c8c8c', health: '#F0E442',
                              debug: '#b0b0b0', other: '#666666' };
    const STATUS_ORDER = ['2xx', '3xx', '4xx', '5xx'];
    const STATUS_COLORS = { '2xx': '#009E73', '3xx': '#56B4E9', '4xx': '#E69F00', '5xx': '#D55E00' };
    // solid / dotted / dashed / dash-dot: tells 4xx from 5xx without colour
    const STATUS_DASH = { '2xx': '', '3xx': '1.5 3', '4xx': '6 3', '5xx': '8 3 2 3' };
    function dimMap(stepSec) {
      const g = stepSec === 300 ? requestSeries.m5 : stepSec === 86400 ? requestSeries.daily : requestSeries.hourly;
      return (g && g[tsDim]) || {};
    }
    // every key this dim can plot, in a fixed order — the chip row is built from this
    function dimKeys() {
      const present = new Set();
      for (const g of ['hourly', 'm5', 'daily']) for (const k in ((requestSeries[g] || {})[tsDim] || {})) present.add(k);
      const order = tsDim === 'status' ? STATUS_ORDER : ENDPOINT_ORDER;
      return [...order.filter(k => present.has(k)), ...[...present].filter(k => !order.includes(k)).sort()];
    }
    function keyColor(key) {
      if (tsDim === 'source') return domainColor(key);
      if (key == null) return tok('--accent');
      const table = tsDim === 'status' ? STATUS_COLORS : ENDPOINT_COLORS;
      return table[key] || '#94a3b8';
    }

    const SPECIAL_SERIES = ${jsonScript(SPECIAL_DOMAINS)};
    const REST_KEY = ${JSON.stringify(REST_LABEL)};
    // the named sources are the pie's real slices; everything outside them is REST_KEY
    const NAMED = new Set(traffic.filter(r => !r.rest).map(r => r.domain));
    const allTraffic = ${jsonScript(d.trafficSources)};
    const sourceDomains = allTraffic.map(r => r.domain);
    // accents read from each app's icon (see source-colors.ts), remembered per browser
    const COLOR_KEY = 'ta.sourceColors.v1';
    const derivedColors = new Map();
    try { for (const [k, v] of Object.entries(JSON.parse(localStorage.getItem(COLOR_KEY) || '{}'))) if (/^#[0-9a-f]{6}$/.test(v)) derivedColors.set(k, v); } catch (_) {}
    function domainColor(domain) {
      if (domain == null) return tok('--accent');
      if (domain === REST_KEY) return tok('--dim', '#8a938c');
      if (SPECIAL_SERIES[domain]) return SPECIAL_SERIES[domain];
      if (derivedColors.has(domain)) return derivedColors.get(domain);
      const idx = sourceDomains.indexOf(domain);
      return idx >= 0 ? PIE_COLORS[idx % PIE_COLORS.length] : tok('--accent');
    }
    // typical range per UTC hour (see stats/stats-profile.ts); before the first showSeries()
    const PROFILE = ${jsonScript(d.profile ?? { none: true })};
    let tsRange = '7d';
    // range picks both the window and the finest data that stays readable
    const TS_RANGES = { '1h':  { secs: 3600, stepSec: 300, grain: '5 min' },
                        '24h': { secs: 86400, stepSec: 300, grain: '5 min' },
                        '7d':  { secs: 604800, stepSec: 3600, grain: 'hourly' },
                        '30d': { secs: 2592000, stepSec: 3600, grain: 'hourly' },
                        // no window and no cap: daily rollups are kept forever
                        // (resolution decays with age, history never drops)
                        'all': { secs: null, stepSec: 86400, grain: 'daily' } };
    // KV materializes hourly; until the first run ships traffic_daily, "all"
    // falls back to the hourly series so the chart is never empty
    if (Object.keys(trafficSeriesDaily).length === 0) {
      TS_RANGES['all'] = { secs: 2592000, stepSec: 3600, grain: 'hourly' };
    }
    function seriesFor(domain, stepSec) {
      const source = tsDim !== 'source' ? dimMap(stepSec)
                   : stepSec === 300 ? trafficSeries5m
                   : stepSec === 86400 ? trafficSeriesDaily : trafficSeries;
      if (domain != null && domain !== REST_KEY) return source[domain] || [];
      // null sums every source; REST_KEY sums every source the pie does not name
      const sums = new Map();
      for (const dom in source) {
        if (domain === REST_KEY && NAMED.has(dom)) continue;
        for (const [t, hits] of source[dom]) sums.set(t, (sums.get(t) || 0) + hits);
      }
      // Searches were counted from 2026-03-17, per app only from 2026-07-24. The
      // total alone starts at the first; beside an app's line it would show
      // months when that app was simply not recorded as zero.
      if (domain == null && tsDim === 'source' && stepSec === 86400 && !pinned.length && !hovered && sums.size) {
        const recorded = Math.min(...sums.keys());
        sums.delete(recorded); // its first day is only part of one
        for (const [t, searches, cached] of HISTORY.rows) {
          const day = Math.floor(t / 86400);
          if (day <= recorded) sums.set(day, (sums.get(day) || 0) + searches + cached);
        }
      }
      return [...sums.entries()].sort((a, b) => a[0] - b[0]);
    }
    const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    function fmtSec(sec, withTime) {
      const t = new Date(sec * 1000);
      const day = MON[t.getUTCMonth()] + ' ' + t.getUTCDate();
      if (!withTime) return day;
      const hh = String(t.getUTCHours()).padStart(2, '0');
      const mm = String(t.getUTCMinutes()).padStart(2, '0');
      return day + ' ' + hh + ':' + mm;
    }
    // What gets drawn, in draw order. With nothing pinned that's just the total.
    // With apps pinned the total becomes a dashed reference line, because an app
    // series read alone has no sense of scale — 40 hits/hr looks identical
    // whether it's most of the traffic or a rounding error. It is dismissable
    // (click the line or its chip) since it also compresses everything under it.
    function activeSpecs() {
      const all = DIMS[tsDim].all;
      if (pinned.length === 0) {
        return hovered != null && tsDim === 'source'
          ? [{ domain: hovered, name: hovered, color: domainColor(hovered) }]
          : [{ domain: null, name: all, color: keyColor(null) }];
      }
      const specs = pinned.map(d => ({ domain: d, name: d, color: keyColor(d) }));
      if (showBaseline) specs.unshift({ domain: null, name: all, color: 'var(--dim)', baseline: true });
      return specs;
    }
    /* --- the usual range: what this hour of day typically looks like, from the
       cron's 28-day profile. Drawn only behind the total line on its own: a
       pinned app has no profile of its own, and the band would mislead. */
    const ICONS = {
      up: '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M5 8.5V1.8M2 4.6 5 1.6l3 3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
      down: '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M5 1.5v6.7M2 5.4l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
      flat: '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M1.8 5h6.4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
      ok: '<svg viewBox="0 0 10 10" aria-hidden="true"><circle cx="5" cy="5" r="3" fill="currentColor" opacity="0.55"/></svg>',
      clock: '<svg viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="4.6" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M6 3.4V6l1.8 1.1" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    };
    function bandsFor(specs, cfg, t0, nPts) {
      if (PROFILE.none || specs.length !== 1 || specs[0].domain != null || specs[0].baseline) return null;
      if (cfg.stepSec !== 300 && cfg.stepSec !== 3600) return null;
      const table = (tsDim === 'source' ? PROFILE.source : PROFILE.requests)[cfg.stepSec === 300 ? 'm5' : 'h'];
      const out = [];
      for (let k = 0; k < nPts; k++) {
        const hours = (t0 + k) * cfg.stepSec / 3600;
        if (cfg.stepSec === 3600) { out.push(table[Math.floor(hours) % 24]); continue; }
        // 5-minute points ease between neighbouring hours' bands (anchored at
        // each hour's middle) instead of stepping on the hour
        const at = hours - 0.5, h0 = Math.floor(at), f = at - h0;
        const a = table[((h0 % 24) + 24) % 24], b = table[(h0 + 1) % 24];
        out.push({ p10: a.p10 + (b.p10 - a.p10) * f, p25: a.p25 + (b.p25 - a.p25) * f, p50: a.p50 + (b.p50 - a.p50) * f,
                   p75: a.p75 + (b.p75 - a.p75) * f, p90: a.p90 + (b.p90 - a.p90) * f });
      }
      return out;
    }
    function drawBands(bands, step, toY) {
      const xs = bands.map((_, i) => (i * step).toFixed(1));
      const area = (lo, hi) => 'M' + bands.map((b, i) => xs[i] + ',' + toY(b[hi]).toFixed(1)).join(' L')
        + ' L' + bands.map((b, i) => xs[i] + ',' + toY(b[lo]).toFixed(1)).reverse().join(' L') + ' Z';
      for (const [cls, lo, hi] of [['band-outer', 'p10', 'p90'], ['band-inner', 'p25', 'p75']]) {
        const path = document.createElementNS(SVGNS, 'path');
        path.setAttribute('d', area(lo, hi)); path.setAttribute('class', cls);
        tseriesLines.appendChild(path);
      }
      const median = document.createElementNS(SVGNS, 'polyline');
      median.setAttribute('points', bands.map((b, i) => xs[i] + ',' + toY(b.p50).toFixed(1)).join(' '));
      median.setAttribute('class', 'band-median');
      tseriesLines.appendChild(median);
    }
    const fmtUsual = (b) => Math.round(b.p10).toLocaleString() + '–' + Math.round(b.p90).toLocaleString();
    /* The "last full hour" fact: one independent reading of search traffic,
       the same whatever range or slice the chart shows. It judges the last
       complete clock hour against that hour's usual range, because a single
       5-minute bucket is too noisy to call unusual and the hour still filling
       always looks low. */
    function renderNowFact() {
      const fact = document.getElementById('now-fact');
      if (!fact || PROFILE.none) return;
      const hour = Math.floor(Date.now() / 3_600_000) - 1;
      let value = 0;
      for (const dom in trafficSeries5m) for (const [t, hits] of trafficSeries5m[dom]) if (Math.floor(t / 12) === hour) value += hits;
      const band = PROFILE.source.h[hour % 24];
      const hh = h => String(h % 24).padStart(2, '0') + ':00';
      const state = value > band.p90 ? 'above' : value < band.p10 ? 'below' : 'usual';
      const verdict = state === 'usual' ? 'usual' : state === 'above'
        ? (band.p50 > 0 ? (value / band.p50).toFixed(1) + '× typical' : 'above usual')
        : (band.p50 > 0 ? Math.round((1 - value / band.p50) * 100) + '% under typical' : 'below usual');
      fact.replaceChildren();
      const label = document.createElement('span'); label.className = 'now-label';
      label.innerHTML = ICONS.clock;
      label.append('last full hour');
      const when = document.createElement('span'); when.className = 'now-when'; when.textContent = hh(hour) + '–' + hh(hour + 1) + ' UTC';
      const reading = document.createElement('span'); reading.className = 'now-reading';
      reading.textContent = value.toLocaleString() + ' searches';
      const judged = document.createElement('span'); judged.className = 'now-verdict ' + state;
      judged.innerHTML = ICONS[state === 'above' ? 'up' : state === 'below' ? 'down' : 'ok'];
      judged.append(verdict);
      const usual = document.createElement('span'); usual.className = 'now-usual'; usual.textContent = (state === 'usual' ? '' : 'usual ') + fmtUsual(band);
      fact.append(label, when, reading, judged, usual);
      const excess = value - band.p50;
      const cause = state === 'above' && UNUSUAL_NOW.hour === hour
        ? UNUSUAL_NOW.flags.find(f => f.hits - f.p50 >= 0.5 * excess) : null;
      if (cause) {
        const mostly = document.createElement('span'); mostly.className = 'now-mostly';
        mostly.textContent = 'mostly ' + cause.domain + ' (+' + Math.round(cause.hits - cause.p50).toLocaleString() + ')';
        fact.append(mostly);
      }
      fact.title = 'Searches in the last complete hour, compared with the middle 80% of the same UTC hour over the last '
        + PROFILE.days + ' days. It does not follow the range selector.';
      fact.hidden = false;
    }
    const PAGE_TIME = ${nowSec};
    const UNUSUAL_NOW = ${jsonScript(unusualNow)};
    const HISTORY = ${jsonScript(activityHistory(d.rows, nowSec))};
    ${WINDOW_EDITOR}
    function plottedRows(domain, cfg) {
      const interval = editorFrame || fixed;
      if (!interval) return seriesFor(domain, cfg.stepSec);
      const sums = new Map();
      for (const part of rangeParts(interval[0], interval[1], resolution).parts) {
        for (const [unit, count] of seriesFor(domain, part.step)) {
          const time = unit * part.step;
          if (time < part.start || time >= part.end) continue;
          const bucket = Math.floor(time / cfg.stepSec);
          sums.set(bucket, (sums.get(bucket) || 0) + count);
        }
      }
      return [...sums.entries()].sort((a,b) => a[0] - b[0]);
    }
    /* Average response per plotted point, from the same rows as the "avg
       uncached" tile. The scale is logarithmic: an outage day is 20 times a normal one and
       would flatten everything else. A point with no searches breaks the line,
       because no searches is not a fast answer. */
    const LAT_H = 72;
    function latencyPoints(t0Sec, stepSec, nPts) {
      const sums = Array.from({ length: nPts }, () => [0, 0]);
      for (const [t, searches, , ms] of HISTORY.rows) {
        const k = Math.floor((t - t0Sec) / stepSec);
        if (k < 0 || k >= nPts) continue;
        sums[k][0] += searches; sums[k][1] += ms;
      }
      return sums.map(([n, ms]) => n > 0 ? ms / n : null);
    }
    function drawLatency() {
      const box = document.getElementById('latency');
      if (!box) return;
      const points = tsView ? latencyPoints(tsView.t0Sec, tsView.stepSec, tsView.series[0].counts.length) : [];
      const known = points.filter(v => v != null);
      box.hidden = known.length === 0;
      if (box.hidden) return;
      tsView.latency = points;
      const lo = Math.log(Math.max(1, Math.min(50, ...known))), hi = Math.log(Math.max(400, ...known) * 1.1);
      const y = v => LAT_H - 1 - (Math.log(Math.max(1, v)) - lo) / (hi - lo) * (LAT_H - 2);
      let path = '';
      points.forEach((v, i) => {
        if (v == null) return;
        const at = (i * tsView.step).toFixed(1) + ',' + y(v).toFixed(1);
        path += (i > 0 && points[i - 1] != null ? 'L' : 'M') + at;
        // a point with no neighbours still has to show
        if ((i === 0 || points[i - 1] == null) && points[i + 1] == null) path += 'h2';
      });
      document.getElementById('latency-line').setAttribute('d', path);
      const grid = document.getElementById('latency-grid'), ticks = document.getElementById('latency-ticks');
      grid.replaceChildren(); ticks.replaceChildren();
      for (const v of [100, 300, 1000, 3000, 10000]) {
        if (Math.log(v) > hi) break;
        const line = document.createElementNS(SVGNS, 'line');
        line.setAttribute('x1', '0'); line.setAttribute('x2', String(TS_W));
        line.setAttribute('y1', y(v).toFixed(1)); line.setAttribute('y2', y(v).toFixed(1));
        grid.append(line);
        const label = document.createElement('span');
        label.textContent = v < 1000 ? v + ' ms' : v / 1000 + ' s';
        label.style.top = (y(v) / LAT_H * 100).toFixed(1) + '%';
        ticks.append(label);
      }
    }
    function showSeries() {
      refreshPie();
      if (!tseriesLines) return;
      const cfg = selectedConfig();
      const nowUnit = Math.floor(Date.now() / 1000 / cfg.stepSec);
      const interval = editorFrame || fixed;
      const zoom = interval && [interval[0] / cfg.stepSec, Math.ceil(interval[1] / cfg.stepSec) - 1];
      const minUnit = zoom ? zoom[0] : cfg.secs == null ? -Infinity : nowUnit - cfg.secs / cfg.stepSec;
      const specs = activeSpecs();
      const raws = specs.map(s => plottedRows(s.domain, cfg).filter(([t]) => t >= minUnit && (!zoom || t <= zoom[1])));
      // Deliberately short: what is plotted is named by the chips, and the true
      // span is printed on the axis below. This used to append the domain, "all
      // sources", and "· last 30d" — enough text to overflow the header on a
      // phone to say what two other elements already said.
      if (tseriesLabel) tseriesLabel.textContent = cfg.grain + ' traffic';
      if (tseriesHint) tseriesHint.textContent = pinned.length ? '× removes a line' : DIMS[tsDim].hint;
      const nonEmpty = raws.filter(r => r.length > 0);
      const empty = !zoom && (nonEmpty.length === 0 || Math.max(...raws.map(r => r.length)) < 2);
      if (tseriesEl) tseriesEl.style.display = empty ? 'none' : 'block';
      if (tseriesEmpty) tseriesEmpty.style.display = empty ? 'flex' : 'none';
      tseriesLines.replaceChildren();
      if (empty) { tsView = null; drawLatency(); renderTotals(); if (tseriesT0) tseriesT0.textContent = ''; if (tseriesT1) tseriesT1.textContent = ''; return; }
      // ONE grid for every line — a shared t0/tN and a shared max. Per-series
      // extents would put two lines on silently different axes, which is worse
      // than not drawing the comparison at all.
      const t0 = zoom ? zoom[0] : Math.min(...nonEmpty.map(r => r[0][0]));
      const tN = zoom ? zoom[1] : Math.max(...nonEmpty.map(r => r[r.length - 1][0]));
      const nPts = zoom ? tN - t0 + 1 : Math.min(tN - t0 + 1, 800);
      const series = specs.map((s, i) => {
        const byUnit = new Map(raws[i]);
        const counts = [];
        // fill gaps with 0 so quiet periods read as quiet, not skipped
        for (let k = 0; k < nPts; k++) counts.push(byUnit.get(t0 + k) || 0);
        return { ...s, counts };
      });
      const bands = interval && interval[1] % cfg.stepSec ? null : bandsFor(specs, cfg, t0, nPts);
      const max = Math.max(1, ...series.map(s => Math.max(...s.counts)), ...(bands ? bands.map(b => b.p90) : []));
      const step = nPts > 1 ? TS_W / (nPts - 1) : 0;
      const toY = c => TS_PAD + (1 - c / max) * (TS_H - 2 * TS_PAD);
      if (bands) drawBands(bands, step, toY);
      for (const s of series) {
        const pts = s.counts.map((c, i) => (i * step).toFixed(1) + ',' + toY(c).toFixed(1)).join(' ');
        if (s.baseline) {
          const hit = document.createElementNS(SVGNS, 'polyline');
          hit.setAttribute('points', pts);
          hit.setAttribute('class', 'hit');
          hit.addEventListener('click', e => { e.stopPropagation(); showBaseline = false; showSeries(); syncUrl(); });
          tseriesLines.appendChild(hit);
        }
        const line = document.createElementNS(SVGNS, 'polyline');
        line.setAttribute('points', nPts === 1 ? pts + ' ' + TS_W + ',' + toY(s.counts[0]) : pts);
        if (s.baseline) line.setAttribute('class', 'baseline');
        else if (tsDim === 'status' && STATUS_DASH[s.domain]) line.setAttribute('stroke-dasharray', STATUS_DASH[s.domain]);
        line.style.stroke = s.color;
        line.style.pointerEvents = 'none';
        tseriesLines.appendChild(line);
      }
      const showClock = cfg.stepSec < 86400 && (zoom || cfg.secs <= 604800);
      if (tseriesT0) tseriesT0.textContent = fmtSec(t0 * cfg.stepSec, showClock);
      if (tseriesT1) tseriesT1.textContent = fmtSec(interval?.[1] ?? (tN + 1) * cfg.stepSec, showClock || Boolean(interval?.[1] % 86400));
      tsView = { t0Sec: t0 * cfg.stepSec, stepSec: cfg.stepSec, step, toY, series, bands };
      drawLatency();
      renderTotals();
    }
    const SOURCE_BRANDS = ${jsonScript(SOURCE_BRANDS)};
    const failedLogos = new Set();
    function sourceHost(domain) {
      if (!domain || !/^[a-z0-9-]+(?:\\.[a-z0-9-]+)+$/i.test(domain)) return null;
      if (/\\.(?:localhost|local|internal|test|invalid|ts\\.net)$/i.test(domain) || /^[0-9.]+$/.test(domain)) return null;
      return domain;
    }
    // same-origin, so its pixels can be read; the route tries the brand icon, then favicon.ico
    function sourceIconUrl(domain) {
      return Object.hasOwn(SOURCE_BRANDS, domain) || sourceHost(domain) ? '/source-icon?d=' + encodeURIComponent(domain) : null;
    }
    ${SOURCE_COLOR_SCRIPT}
    const colorRequests = new Set();
    let repaintSources = () => {};
    let repaintQueued = false;
    // per icon: the mark without its flat plate (null keeps the icon whole) and its luminance
    const iconInfo = new Map();
    function queueRepaint() {
      if (repaintQueued) return;
      repaintQueued = true;
      requestAnimationFrame(() => { repaintQueued = false; repaintSources(); });
    }
    function learnIcon(domain) {
      if (colorRequests.has(domain)) return;
      const url = sourceIconUrl(domain);
      if (!url) return;
      colorRequests.add(domain);
      const img = new Image();
      img.addEventListener('load', () => {
        if (!derivedColors.has(domain) && !SPECIAL_SERIES[domain]) {
          const color = deriveSourceColor(img);
          if (color) {
            derivedColors.set(domain, color);
            try { localStorage.setItem(COLOR_KEY, JSON.stringify(Object.fromEntries(derivedColors))); } catch (_) {}
          }
        }
        if (SOURCE_BRANDS[domain]?.preserveArtwork) { queueRepaint(); return; }
        const cut = knockoutIcon(img);
        if (!cut) { iconInfo.set(domain, { cut: null, lum: iconLuminance(img) }); queueRepaint(); return; }
        const mark = new Image();
        mark.addEventListener('load', () => { iconInfo.set(domain, { cut, lum: iconLuminance(mark) }); queueRepaint(); }, { once: true });
        mark.src = cut;
      }, { once: true });
      img.src = url;
    }
    function sourceSite(domain) {
      const brand = Object.hasOwn(SOURCE_BRANDS, domain) ? SOURCE_BRANDS[domain] : null;
      if (brand?.site) return brand.site;
      const host = sourceHost(domain);
      return host ? 'https://' + host : null;
    }
    function sourceLogo(domain) {
      const url = sourceIconUrl(domain);
      if (!url) return null;
      const slot = document.createElement('span');
      slot.className = 'source-logo';
      slot.style.setProperty('--logo-color', domainColor(domain));
      const img = document.createElement('img');
      img.alt = ''; img.width = 14; img.height = 14;
      slot.append(img);
      if (failedLogos.has(domain)) return slot;
      img.loading = 'lazy'; img.referrerPolicy = 'no-referrer';
      img.src = url;
      img.addEventListener('load', () => { img.style.visibility = 'visible'; slot.classList.add('loaded'); learnIcon(domain); }, { once: true });
      img.addEventListener('error', () => failedLogos.add(domain), { once: true });
      return slot;
    }
    const sourceButtons = [...document.querySelectorAll('#source-list button[data-domain]')];
    let sourceLimit = 12;
    for (const button of sourceButtons) {
      const logo = sourceLogo(button.dataset.domain);
      if (logo) button.prepend(logo);
      else { const dot = document.createElement('span'); dot.className = 'ldot'; dot.style.background = domainColor(button.dataset.domain); button.prepend(dot); }
      button.addEventListener('click', () => { if (tsDim !== 'source') setDim('source'); applySelection(button.dataset.domain); });
    }
    const unusualRows = [...document.querySelectorAll('.unusual-row[data-domain]')];
    for (const button of unusualRows) {
      button.addEventListener('click', () => {
        if (tsDim !== 'source') setDim('source');
        applySelection(button.dataset.domain);
        // the chart sits above the list, off screen on a phone
        tseriesEl.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      });
    }
    function renderSources() {
      for (const button of unusualRows) button.setAttribute('aria-pressed', String(tsDim === 'source' && pinned.includes(button.dataset.domain)));
      if (!sourceButtons.length) return;
      const query = document.getElementById('source-search').value.trim().toLowerCase();
      let shown = 0;
      for (const [i, button] of sourceButtons.entries()) {
        button.hidden = query ? !button.dataset.domain.toLowerCase().includes(query) : i >= sourceLimit;
        if (!button.hidden) shown++;
        button.setAttribute('aria-pressed', String(tsDim === 'source' && pinned.includes(button.dataset.domain)));
      }
      document.getElementById('source-count').textContent = query ? shown + ' matches' : shown + ' of ' + sourceButtons.length + ' apps';
      const toggle = document.getElementById('source-toggle');
      toggle.hidden = !!query || sourceButtons.length <= 12;
      toggle.textContent = sourceLimit > 12 ? 'Show fewer' : 'Show all';
      toggle.setAttribute('aria-expanded', String(sourceLimit > 12));
      document.getElementById('source-empty').hidden = shown > 0;
      document.getElementById('source-more').hidden = !!query || shown === sourceButtons.length;
      document.getElementById('source-more').textContent = 'show ' + Math.min(50, sourceButtons.length - shown) + ' more';
      document.getElementById('source-all').hidden = !!query || shown === sourceButtons.length;
      document.getElementById('source-less').hidden = !!query || sourceLimit <= 12;
    }
    document.getElementById('source-search')?.addEventListener('input', renderSources);
    document.getElementById('source-toggle')?.addEventListener('click', () => { sourceLimit = sourceLimit > 12 ? 12 : sourceButtons.length; renderSources(); });
    document.getElementById('source-more')?.addEventListener('click', () => { sourceLimit += 50; renderSources(); });
    document.getElementById('source-all')?.addEventListener('click', () => { sourceLimit = sourceButtons.length; renderSources(); });
    document.getElementById('source-less')?.addEventListener('click', () => { sourceLimit = 12; renderSources(); });
    function renderTotals() {
      renderSources();
      if (!tseriesChips || !tseriesTotals) return;
      const scrollLeft = tseriesChips.scrollLeft;
      const existing = new Map([...tseriesChips.children].map(el => [el.dataset.key, el]));
      const cfg = selectedConfig();
      const since = cfg.secs == null ? -Infinity : Math.floor(Date.now() / 1000 / cfg.stepSec) - cfg.secs / cfg.stepSec;
      const sumFor = domain => plottedRows(domain, cfg)
        .filter(([t]) => tsView ? t >= tsView.t0Sec / tsView.stepSec && t < tsView.t0Sec / tsView.stepSec + tsView.series[0].counts.length : t >= since)
        .reduce((sum, [, hits]) => sum + hits, 0);
      const all = sumFor(null);
      const keys = tsDim === 'source' ? [...new Set([...pinned, ...(hovered ? [hovered] : [])])] : dimKeys();
      const rows = [{ domain: null, name: DIMS[tsDim].all }, ...keys.map(domain => ({ domain, name: domain }))];
      for (const row of rows) {
        const active = row.domain == null ? (pinned.length === 0 ? !hovered : showBaseline) : pinned.includes(row.domain) || hovered === row.domain;
        const key = tsDim + ':' + (row.domain == null ? '__total' : row.domain);
        let button = existing.get(key);
        if (!button) {
          button = document.createElement('button');
          button.type = 'button'; button.dataset.key = key;
          const name = document.createElement('span'); name.className = 'series-name';
          const dot = document.createElement('span'); dot.className = 'ldot';
          dot.style.background = keyColor(row.domain);
          name.append(dot);
          if (tsDim === 'source') { const logo = sourceLogo(row.domain); if (logo) { name.append(logo); dot.style.display = 'none'; } }
          const label = document.createElement('span'); label.textContent = row.domain == null ? 'total' : row.name; name.append(label);
          const check = document.createElement('span'); check.className = 'series-check';
          button.append(name, check);
          button.addEventListener('click', () => {
            hovered = null;
            if (row.domain == null) {
              if (!pinned.length) return;
              showBaseline = !showBaseline; showSeries(); syncUrl();
            } else applySelection(row.domain);
          });
          tseriesChips.appendChild(button);
        }
        existing.delete(key);
        button.className = 'ts-chip' + (active ? ' selected' : '');
        button.setAttribute('aria-pressed', String(active));
        button.setAttribute('aria-label', (row.domain == null && !pinned.length ? '' : active ? 'Hide ' : 'Show ') + row.name);
        const sum = sumFor(row.domain);
        const share = all > 0 ? (sum / all * 100).toFixed(1) + '%' : '—';
        button.title = row.name + ': ' + sum.toLocaleString() + ' requests (' + share + ')';
        button.querySelector('.series-check').textContent = active && (row.domain != null || pinned.length) ? '×' : active ? '' : '+';
        const dot = button.querySelector('.ldot');
        dot.style.background = row.domain == null && pinned.length ? 'transparent' : keyColor(row.domain);
        dot.style.border = row.domain == null && pinned.length ? '1px dashed var(--muted)' : '';
      }
      for (const button of existing.values()) button.remove();
      tseriesChips.scrollLeft = scrollLeft;
      const ranked = keys.filter(k => pinned.includes(k)).map(name => ({ name, sum: sumFor(name) })).sort((a, b) => b.sum - a.sum);
      tseriesTotals.replaceChildren();
      for (const row of [...activeSpecs()].sort((a, b) => Number(a.domain == null) - Number(b.domain == null))) {
        const sum = sumFor(row.domain);
        const share = all > 0 ? (sum / all * 100).toFixed(1) : '0';
        const item = document.createElement('span'); item.className = 'series-total'; item.tabIndex = 0;
        item.title = row.name + ': ' + sum.toLocaleString() + ' requests (' + share + '%)';
        item.setAttribute('aria-label', item.title);
        const dot = document.createElement('span'); dot.className = 'ldot'; dot.style.background = keyColor(row.domain);
        if (row.domain == null && pinned.length) { dot.style.background = 'transparent'; dot.style.border = '1px dashed var(--muted)'; }
        item.append(dot, sum.toLocaleString() + ' (' + share + '%)');
        tseriesTotals.append(item);
      }
      if (ranked.length >= 2 && ranked[1].sum > 0) {
        const ratio = ranked[0].sum / ranked[1].sum;
        const comparison = document.createElement('span'); comparison.className = 'series-total';
        comparison.textContent = ranked[0].name + ' ' + (ratio < 10 ? ratio.toFixed(2) : Math.round(ratio)) + '× ' + ranked[1].name;
        tseriesTotals.append(comparison);
      }
      tseriesTotals.title = (tsDim === 'source' ? 'Searches' : 'All answered requests') + ' in the plotted window, counted as requests.';
      // one line's total is already the searches tile
      tseriesTotals.hidden = tsDim === 'source' && !pinned.length && !hovered;
      if (tseriesHint) tseriesHint.hidden = !tseriesTotals.hidden;
      const clear = document.getElementById('clear-series');
      clear.disabled = tsDim === 'source' && pinned.length === 0;
      clear.textContent = tsDim !== 'source' && pinned.length === 0 ? 'select all' : 'clear';
    }
    document.getElementById('clear-series').addEventListener('click', () => {
      hovered = null;
      if (tsDim !== 'source' && pinned.length === 0) { pinned = dimKeys(); showBaseline = true; showSeries(); syncUrl(); }
      else applySelection(null);
    });

    function cssColor(v) {
      const m = /^var\\((--[\\w-]+)\\)$/.exec(v);
      return m ? getComputedStyle(document.documentElement).getPropertyValue(m[1]).trim() : v;
    }
    // Drawn from tsView rather than rasterising the live SVG: the SVG takes its
    // dash pattern, widths and colours from page CSS, none of which survives
    // serialisation, and a shared image wants a title and legend anyway.
    function renderCard() {
      if (!tsView) return null;
      const css = getComputedStyle(document.documentElement);
      const v = n => css.getPropertyValue(n).trim();
      const font = getComputedStyle(document.body).fontFamily;
      const apps = tsView.series;
      const W = 680, PAD = 24, PLOT_T = 82, PLOT_H = 150;
      const rank = apps.filter(a => !a.baseline)
        .map(a => ({ name: a.name, sum: a.counts.reduce((x, c) => x + c, 0) }))
        .sort((a, b) => b.sum - a.sum);
      const leadLine = rank.length >= 2 && rank[0].sum > 0 && rank[1].sum > 0
        ? rank[0].name + ' ' + (r => r < 10 ? r.toFixed(2) : Math.round(r))(rank[0].sum / rank[1].sum)
          + '× ' + rank[1].name + ' by request volume'
        : null;
      const H = PLOT_T + PLOT_H + 34 + apps.length * 20 + (leadLine ? 22 : 0) + 16;
      const s = 2;
      const cv = document.createElement('canvas');
      cv.width = W * s; cv.height = H * s;
      const g = cv.getContext('2d');
      g.scale(s, s);
      g.fillStyle = v('--panel') || v('--bg');
      g.fillRect(0, 0, W, H);
      g.font = '15px ' + font;
      g.fillStyle = v('--text');
      g.fillText('typeahead · ' + DIMS[tsDim].title, PAD, 36);
      g.font = '11px ' + font;
      g.fillStyle = v('--dim');
      g.fillText(tseriesLabel.textContent.replace(DIMS[tsDim].title + ' · ', '')
        + ' · ' + tseriesT0.textContent + ' → ' + tseriesT1.textContent + ' UTC', PAD, 56);
      const n = apps[0].counts.length;
      const max = Math.max(1, ...apps.map(a => Math.max(...a.counts)));
      const plotW = W - PAD * 2, step = n > 1 ? plotW / (n - 1) : 0;
      const y = c => PLOT_T + (1 - c / max) * PLOT_H;
      g.strokeStyle = v('--line');
      g.lineWidth = 1;
      g.beginPath(); g.moveTo(PAD, y(0)); g.lineTo(W - PAD, y(0)); g.stroke();
      for (const a of apps) {
        g.beginPath();
        a.counts.forEach((c, i) => i ? g.lineTo(PAD + i * step, y(c)) : g.moveTo(PAD, y(c)));
        g.strokeStyle = cssColor(a.color);
        g.lineWidth = a.baseline ? 1 : 1.5;
        g.setLineDash(a.baseline ? [3, 3] : []);
        g.stroke();
      }
      g.setLineDash([]);
      let ly = PLOT_T + PLOT_H + 30;
      g.font = '11px ' + font;
      for (const a of apps) {
        const sum = a.counts.reduce((x, c) => x + c, 0);
        g.beginPath(); g.arc(PAD + 4, ly - 4, 4, 0, Math.PI * 2);
        if (a.baseline) {           // hollow + dashed, same as the line it labels
          g.strokeStyle = cssColor(a.color); g.lineWidth = 1.5; g.setLineDash([2, 2]); g.stroke(); g.setLineDash([]);
        } else { g.fillStyle = cssColor(a.color); g.fill(); }
        g.fillStyle = v('--muted');
        g.fillText(a.name, PAD + 16, ly);
        g.fillStyle = v('--text');
        g.fillText(sum.toLocaleString() + ' hits', PAD + 220, ly);
        ly += 20;
      }
      if (leadLine) {
        g.fillStyle = v('--dim');
        g.fillText('∫ ' + leadLine, PAD, ly + 6);
      }
      return cv;
    }
    function cardBlob() {
      const cv = renderCard();
      return cv && new Promise(res => cv.toBlob(res, 'image/png'));
    }
    function download(blob, name) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = name; a.click();
      // revoking in the same tick has historically raced the download start
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    }
    function fileName(ext) { return 'typeahead-traffic-' + tsRange + '.' + ext; }
    async function copyImage() {
      const blob = await cardBlob();
      if (!blob) return;
      // clipboard image write needs a secure context and isn't in every browser;
      // fall back to a download rather than failing silently
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        flashMenu('copied');
      } catch { download(blob, fileName('png')); }
    }
    function flashMenu(msg) {
      if (!menuBtn) return;
      const prev = menuBtn.textContent;
      menuBtn.textContent = msg;
      setTimeout(() => { menuBtn.textContent = prev; }, 1200);
    }
    // Exports exactly what is plotted — same window, same grain, same series,
    // including the dashed total when it's shown. A CSV that quietly differed
    // from the chart above it would be worse than no export at all.
    function exportCsv() {
      if (!tsView) return;
      const q = v => /[",\\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
      const lines = [['time_utc', ...tsView.series.map(s => q(s.name))].join(',')];
      for (let i = 0; i < tsView.series[0].counts.length; i++) {
        const t = new Date((tsView.t0Sec + i * tsView.stepSec) * 1000).toISOString().replace('.000Z', 'Z');
        lines.push([t, ...tsView.series.map(s => s.counts[i])].join(','));
      }
      download(new Blob([lines.join('\\n') + '\\n'], { type: 'text/csv' }), fileName('csv'));
    }
    const ACTIONS = {
      link: async () => {
        try { await navigator.clipboard.writeText(location.href); flashMenu('copied'); }
        catch { flashMenu('copy failed'); }
      },
      copy: copyImage,
      png: async () => { const b = await cardBlob(); if (b) download(b, fileName('png')); },
      csv: exportCsv,
    };
    function setMenu(open) {
      if (!tsMenu) return;
      tsMenu.hidden = !open;
      menuBtn.setAttribute('aria-expanded', String(open));
    }
    menuBtn?.addEventListener('click', e => { e.stopPropagation(); setMenu(tsMenu.hidden); });
    tsMenu?.addEventListener('click', e => {
      const act = e.target.dataset?.act;
      if (!act) return;
      setMenu(false);
      ACTIONS[act]();
    });
    document.addEventListener('click', () => setMenu(false));
    document.addEventListener('keydown', e => { if (e.key === 'Escape') setMenu(false); });
    /* --- the view is addressable: ?apps=a,b&range=7d&total=0 ---
       Query params, not path segments: this is a filter over one page, not a
       different resource, and /stats/:app would have to invent an encoding for
       "two apps, 30 days, no baseline". replaceState rather than pushState so a
       shared link is always the current view without burying the previous page
       under one history entry per click. */
    // Snapshot the incoming query BEFORE anything writes to it: initialising the
    // range calls syncUrl(), which with nothing pinned yet would delete ?apps=
    // out of the URL a moment before restore tried to read it.
    const BOOT = new URLSearchParams(location.search);
    window.__boot = BOOT;
    function syncUrl() {
      const p = new URLSearchParams(location.search);
      if (tsDim === 'source') p.delete('view'); else p.set('view', tsDim);
      // pinned keys live under 'apps' for sources (shared links predate the other
      // views) and 'sel' otherwise, so a link never restores an endpoint as an app
      p.delete('apps'); p.delete('sel');
      if (tsDim === 'source') {
        if (pinned.length) p.set('apps', pinned.join(','));
      } else {
        // default (everything on) is the bare URL; '-' is the one state that
        // needs a marker: nothing pinned, just the total
        const keys = dimKeys();
        const allOn = pinned.length === keys.length && keys.every(k => pinned.includes(k));
        if (pinned.length === 0) p.set('sel', '-');
        else if (!allOn) p.set('sel', pinned.join(','));
      }
      p.delete('window');
      if (fixed) { p.set('from', fixed[0]); p.set('until', fixed[1]); }
      else { p.delete('from'); p.delete('until'); }
      if (tsRange === '7d') p.delete('range'); else p.set('range', tsRange);
      if (pinned.length && !showBaseline) p.set('total', '0'); else p.delete('total');
      const q = p.toString();
      history.replaceState(null, '', location.pathname + (q ? '?' + q : '') + location.hash);
    }
    // Only domains we actually hold a series for. A link naming a domain that
    // has since aged out of traffic_buckets would otherwise render a chip
    // pointing at an empty line.
    const KNOWN = new Set([...Object.keys(trafficSeries), ...Object.keys(trafficSeries5m), ...Object.keys(trafficSeriesDaily), REST_KEY]);
    window.__restoreView = () => {
      const p = BOOT;
      const match = /^(\\d{1,10})-(\\d{1,10})$/.exec(p.get('window') || '');
      const step = TS_RANGES[tsRange].stepSec;
      const requested = p.has('from') && p.has('until') ? [Number(p.get('from')), Number(p.get('until'))]
        : match ? [Number(match[1]) * step, (Number(match[2]) + 1) * step] : null;
      if (requested && !validate(requested)) { fixed = requested; applyActivityRange('custom'); }
      else if (requested && requested.every(t => Number.isFinite(t) && t >= oldest && t <= last)) {
        openEditor(); draft = requested; displayDraft();
      }
      const view = p.get('view');
      if (DIMS[view] && view !== 'source') {
        tsDim = view;
        setActiveDimBtn();
        const keys = dimKeys();
        const sel = p.get('sel');
        pinned = sel == null ? keys.slice()
               : sel === '-' ? []
               : [...new Set(sel.split(',').map(s => s.trim()).filter(s => keys.includes(s)))];
        showBaseline = p.get('total') !== '0';
        showSeries();
        syncUrl();
        return;
      }
      const apps = (p.get('apps') || '').split(',').map(s => s.trim()).filter(s => KNOWN.has(s));
      if (!apps.length) { if (fixed) showSeries(); syncUrl(); return; }
      pinned = [...new Set(apps)];
      for (const app of pinned) sourceLimit = Math.max(sourceLimit, sourceButtons.findIndex(b => b.dataset.domain === app) + 1);
      showBaseline = p.get('total') !== '0';

      showSeries();
      syncUrl();
    };
    // driven by the shared #activity-range, not a selector of its own
    window.__setTsRange = (range) => {
      if (!TS_RANGES[range]) return;
      fixed = null; tsRange = range; closeEditor();
      showSeries();
      syncUrl();
    };
    /* Every tap TOGGLES. No modes, no modifier keys.
       This was "plain click replaces, shift-click adds", with a "compare" button
       standing in for shift on touch. It failed for the reason modes usually
       fail: the indicator sat in the chart header while the thing you tap is a
       screen-length below it, so you could not see which mode you were in — and
       re-tapping a selected source silently removed it. Toggling always is what
       a chart legend does everywhere else, it needs nothing held or discovered,
       and every accumulation is visible in the chips and one tap to undo. */
    const tseriesWrap = document.querySelector('.traffic-series');
    function setActiveDimBtn() {
      if (tseriesWrap) tseriesWrap.dataset.dim = tsDim;
      if (!tseriesDim) return;
      tseriesDim.querySelectorAll('button[data-dim]').forEach(b => b.classList.toggle('active', b.dataset.dim === tsDim));
    }
    function setDim(dim) {
      if (!DIMS[dim] || dim === tsDim) return;
      tsDim = dim;
      // the picker views start with every line ON — the first thing you see is
      // the whole breakdown, and 'clear' is one tap if you want to pick instead
      inspectedSource = null;
      pinned = dim === 'source' ? [] : dimKeys(); hovered = null; showBaseline = true;
      setActiveDimBtn();
      showSeries();
      syncUrl();
    }
    if (tseriesDim) tseriesDim.addEventListener('click', e => {
      const b = e.target.closest('button[data-dim]');
      if (b) setDim(b.dataset.dim);
    });
    function applySelection(domain) {
      if (domain == null) { pinned = []; inspectedSource = null; }
      else if (pinned.includes(domain)) {
        pinned = pinned.filter(d => d !== domain);
        if (inspectedSource === domain) inspectedSource = null;
      } else { pinned = [...pinned, domain]; inspectedSource = domain; }
      if (pinned.length === 0) showBaseline = true;  // fresh start next time
      showSeries();
      syncUrl();
    }
    function showSourceDetail(row, total, count, scoped) {
      const detail = document.getElementById('source-detail'); detail.replaceChildren();
      const iconUrl = row && !row.unattributed && !failedLogos.has(row.domain) ? sourceIconUrl(row.domain) : null;
      if (iconUrl) {
        const logo = document.createElement('img');
        logo.className = 'detail-logo'; logo.alt = ''; logo.width = 32; logo.height = 32; logo.src = iconInfo.get(row.domain)?.cut ?? iconUrl;
        logo.addEventListener('error', () => logo.remove(), { once: true });
        detail.append(logo);
      }
      const name = document.createElement('span');
      name.className = row ? 'detail-name' : 'detail-total';
      name.textContent = row ? row.domain : fmtNum(total);
      if (row) name.title = row.domain;
      detail.append(name);
      const counts = document.createElement('span'); counts.className = 'detail-count';
      counts.textContent = row ? row.hits.toLocaleString() + ' searches' : count + ' apps';
      if (row || scoped) detail.append(counts);
      const share = document.createElement('span'); share.className = 'detail-count';
      const percent = row ? row.hits / trafficGrandTotal * 100 : 0;
      share.textContent = row ? (percent > 0 && percent < 0.1 ? '<0.1' : percent.toFixed(1)) + '% of all searches' : scoped ? (total / trafficGrandTotal * 100).toFixed(2) + '% of all searches' : 'all-time searches'; detail.append(share);
      const site = row && !row.unattributed ? sourceSite(row.domain) : null;
      if (site) {
        const link = document.createElement('a'); link.href = site;
        link.target = '_blank'; link.rel = 'noopener'; link.textContent = 'Visit website ↗'; detail.append(link);
      }
    }

    // trace the line: crosshair dot + timestamp/value tooltip (mouse or finger)
    function tseriesTrace(clientX, clientY) {
      if (!tsView || draft) return;
      const rect = tseriesEl.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const nPts = tsView.series[0].counts.length;
      const idx = Math.round(frac * (nPts - 1));
      // one dot per line, one row per line — reading a value off the wrong
      // series is the obvious way a multi-line chart misleads
      tseriesDots.replaceChildren();
      const rows = [];
      for (const s of tsView.series) {
        const c = s.counts[idx];
        const dot = document.createElementNS(SVGNS, 'circle');
        dot.setAttribute('r', '2.5');
        dot.setAttribute('cx', (idx * tsView.step).toFixed(1));
        dot.setAttribute('cy', tsView.toY(c).toFixed(1));
        dot.style.stroke = s.color;
        tseriesDots.appendChild(dot);
        rows.push({ name: s.name, color: s.color, c, baseline: s.baseline });
      }
      if (tseriesGuide) {
        tseriesGuide.setAttribute('x1', (idx * tsView.step).toFixed(1));
        tseriesGuide.setAttribute('x2', (idx * tsView.step).toFixed(1));
        tseriesGuide.style.display = 'block';
      }
      seriesTip.replaceChildren();
      const when = document.createElement('div');
      when.className = 'ct-time';
      when.textContent = fmtSec(tsView.t0Sec + idx * tsView.stepSec, true) + ' UTC';
      seriesTip.appendChild(when);
      for (const r of rows) {
        const row = document.createElement('div');
        row.className = 'ct-row';
        const dot = document.createElement('span');
        dot.className = 'ct-dot';
        dot.style.background = r.color;
        if (r.baseline) { dot.style.background = 'none'; dot.style.border = '1.5px dashed var(--dim)'; }
        const txt = document.createElement('span');
        // always named: a lone dot beside a number says nothing about WHICH line
        // it is, and the user reading this may not see the dot's colour at all
        txt.textContent = r.name + ' — ' + r.c + (r.c === 1 ? ' hit' : ' hits');
        row.append(dot, txt);
        seriesTip.appendChild(row);
      }
      const b = tsView.bands?.[idx];
      if (b) {
        const usual = document.createElement('div');
        usual.className = 'ct-row usual';
        usual.textContent = 'usual ' + fmtUsual(b) + ' · typical ' + Math.round(b.p50).toLocaleString();
        seriesTip.appendChild(usual);
      }
      const latency = tsView.latency?.[idx];
      if (latency != null) {
        const row = document.createElement('div');
        row.className = 'ct-row';
        const dot = document.createElement('span');
        dot.className = 'ct-dot';
        dot.style.background = 'var(--violet)';
        const txt = document.createElement('span');
        txt.textContent = 'average response — ' + Math.round(latency).toLocaleString() + ' ms';
        row.append(dot, txt);
        seriesTip.appendChild(row);
      }
      if (latencyGuide) {
        latencyGuide.setAttribute('x1', (idx * tsView.step).toFixed(1));
        latencyGuide.setAttribute('x2', (idx * tsView.step).toFixed(1));
        latencyGuide.style.display = 'block';
      }
      seriesTip.style.display = 'block';
      // keep the tip above the finger/cursor and inside the viewport
      const tx = Math.min(clientX + 12, window.innerWidth - seriesTip.offsetWidth - 8);
      seriesTip.style.left = Math.max(8, tx) + 'px';
      seriesTip.style.top = (clientY - 40) + 'px';
    }
    function tseriesTraceEnd() {
      seriesTip.style.display = 'none';
      if (tseriesDots) tseriesDots.replaceChildren();
      if (tseriesGuide) tseriesGuide.style.display = 'none';
      if (latencyGuide) latencyGuide.style.display = 'none';
    }
    // the two charts share one x axis, so either one traces both
    for (const el of [tseriesEl, document.getElementById('latency-chart')]) {
      if (!el) continue;
      el.addEventListener('mousemove', e => tseriesTrace(e.clientX, e.clientY));
      el.addEventListener('mouseleave', tseriesTraceEnd);
      el.addEventListener('touchstart', e => { const t = e.touches[0]; tseriesTrace(t.clientX, t.clientY); }, { passive: true });
      el.addEventListener('touchmove', e => { const t = e.touches[0]; tseriesTrace(t.clientX, t.clientY); }, { passive: true });
      el.addEventListener('touchend', tseriesTraceEnd);
    }
    showSeries();

    if (pieCanvas && allTraffic.length > 0) {
      const rootRows = allTraffic.filter(row => row.hits > 0);
      const rootSum = rootRows.reduce((sum, row) => sum + row.hits, 0);
      if (trafficAttributed > rootSum) rootRows.push({domain: 'unattributed remainder', hits: trafficAttributed - rootSum});
      const UNATTRIBUTED = {domain: 'not attributed', hits: trafficGrandTotal - trafficAttributed, rest: false, unattributed: true};
      let unattributedShown = false;
      // The ring shows one window of the ranked sources at a time, drawn
      // across the full ring. A window takes sources while each stays at least
      // MIN_SHARE of it. Only the first window adds a slice for everything
      // smaller; later windows never put a tail slice beside the sources being
      // inspected. A slice too thin to hold a legible icon shows its colour alone.
      const PAGE = 12, MIN_SHARE = 0.008;
      const offsets = [0];
      let offset = 0, nextOffset = 0;
      let view = [];
      function svgNode(name, attrs = {}, text) {
        const el = document.createElementNS(SVGNS, name);
        for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
        if (text != null) el.textContent = text;
        return el;
      }
      function activateOnTap(el, action) {
        let down = null;
        el.addEventListener('pointerdown', e => { if (e.isPrimary && e.button === 0) down = {id: e.pointerId, x: e.clientX, y: e.clientY}; });
        el.addEventListener('pointercancel', () => { down = null; });
        el.addEventListener('pointerup', e => {
          const start = down; down = null;
          if (start && start.id === e.pointerId && Math.hypot(e.clientX - start.x, e.clientY - start.y) <= 10) action();
        });
        el.addEventListener('click', e => { if (e.detail === 0) action(); });
        el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); action(); } });
      }
      const point = (r, a) => [200 + Math.cos(a) * r, 200 + Math.sin(a) * r];
      function arcPath(r, a, b, reverse = false) {
        const first = point(r, reverse ? b : a), last = point(r, reverse ? a : b);
        return 'M ' + first.join(' ') + ' A ' + r + ' ' + r + ' 0 ' + (b - a > Math.PI ? 1 : 0) + ' ' + (reverse ? 0 : 1) + ' ' + last.join(' ');
      }
      let renderedWidth = 0;
      const MAX_ICON_PX = 32, MIN_ICON_PX = 16;
      function addIcon(group, row, start, end, outer, inner, scale) {
        const url = sourceIconUrl(row.domain);
        if (!url || failedLogos.has(row.domain)) return;
        learnIcon(row.domain);
        const radius = (outer + inner) / 2;
        // the icon is a square centred on the band: its half-diagonal must clear
        // both band edges and the slice's own sides, whatever the slice's angle
        const clearance = Math.min((outer - inner) / 2, radius * Math.sin(Math.min((end - start) / 2, Math.PI / 2)));
        const size = Math.min(MAX_ICON_PX / scale, (clearance - 0.5 / scale) * Math.SQRT2);
        if (size * scale < MIN_ICON_PX) return;
        const [x, y] = point(radius, (start + end) / 2);
        const icon = svgNode('g', {class: 'pie-logo', 'aria-hidden': 'true', opacity: 0});
        const info = iconInfo.get(row.domain);
        if (info) icon.setAttribute('filter', 'url(#pie-halo-' + (info.lum > 0.55 ? 'dark' : 'light') + ')');
        const img = svgNode('image', {href: info?.cut ?? url, x: x - size / 2, y: y - size / 2, width: size, height: size, preserveAspectRatio: 'xMidYMid meet'});
        if (SOURCE_BRANDS[row.domain]?.preserveArtwork) {
          const clip = svgNode('clipPath', {id: 'pie-original-' + rootRows.indexOf(row), clipPathUnits: 'objectBoundingBox'});
          clip.append(svgNode('rect', {width: 1, height: 1, rx: 0.2}));
          group.append(clip);
          img.setAttribute('clip-path', 'url(#' + clip.id + ')');
        }
        img.addEventListener('load', () => icon.setAttribute('opacity', '1'));
        img.addEventListener('error', () => { failedLogos.add(row.domain); icon.remove(); });
        icon.append(img); group.append(icon);
      }
      // the tail slice says what it holds and that it opens, instead of a blank wedge
      function addTailLabel(group, row, start, end, outer, inner, scale) {
        const radius = (outer + inner) / 2;
        const chord = 2 * radius * Math.sin(Math.min((end - start) / 2, Math.PI / 2));
        if (chord * scale < 36) return;
        const [x, y] = point(radius, (start + end) / 2);
        const px = 12 / scale;
        group.append(svgNode('text', {class: 'pie-tail-count', x, y, 'font-size': px * 1.1, 'text-anchor': 'middle', 'dominant-baseline': 'central', 'aria-hidden': 'true'}, '+' + row.count + ' →'));
      }
      function windowEnd(at) {
        let end = at + 1, sum = rootRows[at]?.hits ?? 0;
        while (end < rootRows.length && end - at < PAGE) {
          const hits = rootRows[end].hits;
          if (hits / (sum + hits) < MIN_SHARE) break;
          sum += hits; end++;
        }
        return end;
      }
      function windowAt(at) {
        const end = windowEnd(at);
        const rows = rootRows.slice(at, end).map(row => ({...row, rest: false}));
        const tail = rootRows.slice(end);
        if (at === 0 && tail.length) rows.push({domain: 'Smaller sources', hits: tail.reduce((sum, row) => sum + row.hits, 0), rest: true, count: tail.length});
        if (at === 0 && UNATTRIBUTED.hits > 0) rows.push(UNATTRIBUTED);
        return {rows, end};
      }
      function step(direction) {
        if (direction > 0 && nextOffset < rootRows.length) { offsets.push(nextOffset); }
        else if (direction < 0 && offsets.length > 1) { offsets.pop(); }
        else return;
        offset = offsets[offsets.length - 1]; renderPie();
      }
      function renderPie() {
        renderedWidth = pieCanvas.getBoundingClientRect().width;
        const win = windowAt(offset);
        view = win.rows; nextOffset = win.end;
        const total = view.reduce((sum, row) => sum + row.hits, 0);
        pieCanvas.dataset.total = total;
        pieCanvas.dataset.offset = offset;
        pieCanvas.replaceChildren();
        const scale = renderedWidth / 400;
        // a hairline outline that follows each mark's own shape, plus a faint glow,
        // light for dark marks and dark for light ones; sized in screen pixels
        const defs = svgNode('defs');
        for (const [name, ink] of [['light', '#ffffff'], ['dark', '#101312']]) {
          const filter = svgNode('filter', {id: 'pie-halo-' + name, x: '-30%', y: '-30%', width: '160%', height: '160%'});
          filter.append(
            svgNode('feMorphology', {in: 'SourceAlpha', operator: 'dilate', radius: 0.6 / scale, result: 'grow'}),
            svgNode('feFlood', {'flood-color': ink, 'flood-opacity': 0.85, result: 'ink'}),
            svgNode('feComposite', {in: 'ink', in2: 'grow', operator: 'in', result: 'outline'}),
            svgNode('feGaussianBlur', {in: 'grow', stdDeviation: 1.4 / scale, result: 'soft'}),
            svgNode('feFlood', {'flood-color': ink, 'flood-opacity': 0.3, result: 'glowInk'}),
            svgNode('feComposite', {in: 'glowInk', in2: 'soft', operator: 'in', result: 'glow'}));
          const merge = svgNode('feMerge');
          for (const input of ['glow', 'outline', 'SourceGraphic']) merge.append(svgNode('feMergeNode', {in: input}));
          filter.append(merge);
          defs.append(filter);
        }
        pieCanvas.append(defs);
        const outer = 190, inner = 133;
        let angle = -Math.PI / 2;
        view.forEach(row => {
          const start = angle;
          const end = angle + row.hits / total * Math.PI * 2 - 0.00001;
          angle = end + 0.00001;
          const plain = row.rest || row.unattributed;
          const group = svgNode('g', {class: 'pie-segment' + (row.rest ? ' tail' : row.unattributed ? ' unattributed' : ''), tabindex: 0, role: 'button', 'data-domain': row.domain, 'data-hits': row.hits, 'data-rest': plain, 'data-angle': (start + end) / 2,
            'aria-label': row.rest ? 'Show the ' + row.count + ' smaller sources, ' + row.hits.toLocaleString() + ' searches'
              : row.unattributed ? 'Not attributed to an app, ' + row.hits.toLocaleString() + ' searches, ' + (row.hits / total * 100).toFixed(1) + '% of all searches: cache hits and empty queries before 2026-11-14, and our own probes'
              : row.domain + ', ' + row.hits.toLocaleString() + ' searches, ' + (row.hits / total * 100).toFixed(1) + '% of this view',
            ...(plain ? {} : {'aria-pressed': String(tsDim === 'source' && pinned.includes(row.domain))})});
          const path = arcPath(outer, start, end) + ' L ' + point(inner, end).join(' ') + ' A ' + inner + ' ' + inner + ' 0 ' + (end - start > Math.PI ? 1 : 0) + ' 0 ' + point(inner, start).join(' ') + ' Z';
          group.append(svgNode('path', {d: path, class: 'pie-face', fill: row.rest ? 'var(--line-2)' : row.unattributed ? 'var(--panel-2)' : domainColor(row.domain), opacity: tsDim === 'source' && pinned.length && !pinned.includes(row.domain) && !plain ? 0.72 : 1}));
          group.append(svgNode('title', {}, group.getAttribute('aria-label')));
          if (row.rest) addTailLabel(group, row, start, end, outer, inner, scale);
          else if (!row.unattributed) addIcon(group, row, start, end, outer, inner, scale);
          activateOnTap(group, () => {
            if (row.rest) step(1);
            else if (row.unattributed) { unattributedShown = !unattributedShown; refreshPie(); }
            else { if (tsDim !== 'source') setDim('source'); applySelection(row.domain); }
          });
          pieCanvas.append(group);
        });
        const larger = document.getElementById('pie-larger');
        larger.hidden = offset === 0;
        larger.onclick = () => step(-1);
        const smaller = document.getElementById('pie-smaller');
        // the top view's tail slice is its own way in; buttons appear once inside
        smaller.hidden = offset === 0 || nextOffset >= rootRows.length;
        smaller.textContent = 'smaller →';
        smaller.setAttribute('aria-label', 'Show smaller sources, from rank ' + (nextOffset + 1));
        smaller.onclick = () => step(1);
        const position = document.getElementById('pie-position');
        const share = view.filter(r => !r.rest && !r.unattributed).reduce((sum, r) => sum + r.hits, 0) / trafficGrandTotal * 100;
        position.textContent = (offset === 0 ? 'top ' + nextOffset : 'ranks ' + (offset + 1) + '–' + nextOffset) + ' of ' + rootRows.length + ' apps · '
          + (share < 0.01 ? '<0.01' : share.toFixed(offset === 0 ? 1 : 2)) + '% of searches';
        refreshPie();
      }
      // a horizontal swipe on the ring steps between windows; vertical scroll stays native
      let swipe = null;
      pieCanvas.addEventListener('pointerdown', e => { if (e.isPrimary) swipe = {x: e.clientX, y: e.clientY}; });
      pieCanvas.addEventListener('pointerup', e => {
        const start = swipe; swipe = null;
        if (!start) return;
        const dx = e.clientX - start.x, dy = e.clientY - start.y;
        if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx < 0 ? 1 : -1);
      });
      pieCanvas.addEventListener('keydown', e => {
        if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
        if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
      });
      refreshPie = () => {
        const inspected = tsDim === 'source' ? rootRows.find(r => r.domain === inspectedSource) ?? null : null;
        if (inspected || offset > 0) unattributedShown = false;
        const row = inspected ?? (unattributedShown ? UNATTRIBUTED : null);
        showSourceDetail(row, offset === 0 ? trafficGrandTotal : view.reduce((sum, r) => sum + r.hits, 0), offset === 0 ? rootRows.length : view.length, offset > 0);
        pieCanvas.querySelectorAll('.pie-segment[data-rest="false"]').forEach(group => {
          const selected = tsDim === 'source' && pinned.includes(group.dataset.domain);
          group.setAttribute('aria-pressed', String(selected));
          group.querySelector('.pie-face').setAttribute('opacity', tsDim === 'source' && pinned.length && !selected ? '0.72' : '1');
        });
      };
      repaintSources = () => {
        renderPie();
        for (const button of sourceButtons) {
          const color = domainColor(button.dataset.domain);
          button.querySelector('.source-logo')?.style.setProperty('--logo-color', color);
          const dot = button.querySelector('.ldot'); if (dot) dot.style.background = color;
        }
        showSeries();
      };
      renderPie();
      new ResizeObserver(() => { if (Math.abs(pieCanvas.getBoundingClientRect().width - renderedWidth) > 1) renderPie(); }).observe(pieCanvas);
    }

    /* --- activity: one range selector drives searches, latency, and the series --- */
    const ACTIVITY = ${activityJson}; // per-range totals, aggregated server-side
    // window by TIME (bucket is 5-min; hour*300 = unix seconds), not bucket
    // count — buckets are sparse so count-based slicing made 30d == all.
    const RANGE_LABEL = { '1h': '1 hour', '24h': '24 hours', '7d': '7 days', '30d': '30 days', 'all': 'all time' };
    // long windows aggregate 5-min buckets so the line stays readable
    const AGG_SECS = { '30d': 3600, 'all': 21600 };
    const AGG_LABEL = { 300: '5 min', 3600: 'hour', 21600: '6 h' };

    const searchesValue = document.getElementById('searches-value');
    const cachedLatency = document.getElementById('cached-latency');
    const coldLatency = document.getElementById('cold-latency');

    /* ONE handler for the whole activity section. Previously total searches,
       avg latency, and the traffic chart each had their own selector, so the
       page could show 24h latency next to a 7d search count next to a 30d
       chart — three windows, no indication they differed. */
    const RANGE_SPAN = { '1h': 'hour', '24h': '24h', '7d': '7d', '30d': '30d' };
    // percent change against the same-length window just before; under 5% is flat
    function renderDelta(id, cur, prev, span, { higherIsBetter, fmt }) {
      const slot = document.getElementById(id);
      if (!slot) return;
      slot.replaceChildren();
      if (!span || cur == null || prev == null || prev <= 0) return;
      const pct = (cur / prev - 1) * 100;
      const flat = Math.abs(pct) < 5;
      const up = pct > 0;
      const badge = document.createElement('span');
      // volume is neither good nor bad, so only latency gets a judgement colour
      badge.className = 'delta ' + (flat || higherIsBetter == null ? 'flat' : up === higherIsBetter ? 'good' : 'bad');
      const shown = Math.abs(pct) >= 1000 ? '>999%' : Math.abs(pct).toFixed(Math.abs(pct) < 10 ? 1 : 0) + '%';
      badge.innerHTML = ICONS[flat ? 'flat' : up ? 'up' : 'down'];
      badge.append(shown);
      const words = (flat ? 'about level' : (up ? 'up ' : 'down ') + shown) + ' from ' + fmt(prev) + ' the previous ' + (span === 'hour' ? 'hour' : span);
      badge.title = words; badge.setAttribute('aria-label', words);
      slot.append(badge);
    }
    function applyActivityRange(range) {
      activeButton(range);
      const custom = range === 'custom' && fixed;
      const label = custom ? '' : RANGE_LABEL[range] || range;
      const period = document.getElementById('fixed-period');
      period.hidden = !custom;
      if (custom) period.textContent = iso(fixed[0]).replace('T',' ') + ' – ' + iso(fixed[1]).replace('T',' ') + ' UTC';
      let totals = ACTIVITY[range] || ACTIVITY.all;
      if (custom) {
        totals = { searches:0, cacheHits:0, totalMs:0, cacheMs:0 };
        for (const [t, n, hits, ms, cachedMs] of HISTORY.rows) if (t >= fixed[0] && t < fixed[1]) {
          totals.searches += n; totals.cacheHits += hits; totals.totalMs += ms; totals.cacheMs += cachedMs;
        }
      }
      const covered = !custom || (HISTORY.first != null && fixed[0] >= Math.floor(HISTORY.first / 300) * 300);
      const { searches, cacheHits, totalMs, cacheMs } = totals;
      if (searchesValue) searchesValue.title = covered ? '' : 'Activity metrics are unavailable for part of this interval.';
      if (searchesValue) searchesValue.textContent = covered ? (searches + cacheHits).toLocaleString() : '—';
      document.getElementById('activity-period').textContent = label;
      const cold = searches > 0 ? totalMs / searches : 0;
      const cached = cacheHits > 0 ? cacheMs / cacheHits : 0;
      cachedLatency.innerHTML = (covered && cacheHits > 0 ? cached.toFixed(1) : '—') + ' <small>ms</small>';
      coldLatency.innerHTML = (covered && searches > 0 ? cold.toFixed(0) : '—') + ' <small>ms</small>';
      const { recent, prev } = ACTIVITY[range] || {};
      const span = RANGE_SPAN[range];
      const count = t => t.searches + t.cacheHits;
      const avg = (ms, n) => n > 0 ? ms / n : null;
      renderDelta('searches-delta', recent && count(recent), prev && count(prev), span, { higherIsBetter: null, fmt: n => n.toLocaleString() + ' searches' });
      renderDelta('cached-delta', recent && avg(recent.cacheMs, recent.cacheHits), prev && avg(prev.cacheMs, prev.cacheHits), span, { higherIsBetter: false, fmt: n => n.toFixed(1) + ' ms' });
      renderDelta('cold-delta', recent && avg(recent.totalMs, recent.searches), prev && avg(prev.totalMs, prev.searches), span, { higherIsBetter: false, fmt: n => Math.round(n) + ' ms' });

      if (!custom) window.__setTsRange?.(range);
    }

    document.getElementById('activity-range')?.addEventListener('click', e => {
      const btn = e.target.closest('button[data-range]');
      if (btn) applyActivityRange(btn.dataset.range);
    });

    // default 7d: SSR renders the 7d view; this makes the JS slice the single
    // source of truth so server and client always agree. ?range= overrides it —
    // validated against the buttons that exist, so a hand-edited link falls back
    // to the default instead of rendering an undefined window.
    const wantRange = window.__boot?.get('range');
    const hasRange = !!document.querySelector('#activity-range button[data-range="' + CSS.escape(wantRange || '') + '"]');
    applyActivityRange(hasRange ? wantRange : '7d');
    renderNowFact();
    // after the range, so restoring apps plots against the right window
    window.__restoreView?.();
    ${THEME_SCRIPT}
  </script>
</body>
</html>`;
}

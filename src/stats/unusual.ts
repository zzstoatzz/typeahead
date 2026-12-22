/* Which apps sent far more searches than they usually do in one hour of the
 * last day. Each app is judged against its own last week, not against the
 * whole service, so a small app tripling shows as plainly as a big one would
 * and a big app's ordinary noise does not. Our own callers (OWN_SOURCES) are
 * never flagged or counted as checked, but stay in the per-hour totals.
 */

import { OWN_SOURCES } from "./metrics";

/** domain -> [[unix hour, hits], ...], the hourly traffic series the page embeds */
export type HourlySeries = Record<string, [number, number][]>;

export interface UnusualHour {
  domain: string;
  /** unix hour (seconds / 3600) of the flagged complete hour */
  hour: number;
  hits: number;
  /** median and 90th percentile of the app's hours in the week before */
  p50: number;
  p90: number;
  ratio: number;
  /** hits above the app's 90th percentile: what the list is ranked by */
  excess: number;
  /** how many of the 7 days before had a big hour at the same clock hour */
  recurring: number;
  /** all apps' searches in that hour */
  hourTotal: number;
  tier: "big" | "small";
}

export interface UnusualReport {
  flags: UnusualHour[];
  /** apps, not counting our own callers, that sent anything in the scanned
   *  hours or the week before them */
  checked: number;
}

// One week covers every clock hour of every weekday once, so a daily job or a
// weekday-only peak is in its own baseline instead of looking new.
export const BASELINE_HOURS = 168;
// The last 24 complete hours are scanned; the one still filling always looks low.
export const SCAN_HOURS = 24;
// Below this an hour is a handful of searches whatever its ratio: a dev app
// going from 0 to 3 is not news.
export const MIN_HITS = 50;
// "Up 4×" against the median: smaller jumps happen to busy apps every day.
export const MIN_RATIO = 4;
// It must also clear the app's own 90th percentile by this many searches, so
// an app that is often busy at some hours does not flag on an ordinary one.
export const MIN_EXCESS = 40;
// "Big" means the jump is at least half of a typical hour for the whole
// service: enough to move the total line on the chart.
export const BIG_SHARE_OF_TYPICAL_HOUR = 0.5;
// A day "repeats" when that day's same hour was clearly a spike too.
export const REPEAT_RATIO = 5;
export const REPEAT_P90_RATIO = 2;
export const REPEAT_DAYS = 7;
export const MAX_ROWS = 5;

/** Linear-interpolated quantile of an ascending array. */
function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const at = (sorted.length - 1) * q;
  const lo = Math.floor(at), hi = Math.ceil(at);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (at - lo);
}

export function findUnusual(series: HourlySeries, nowSec: number, scanHours = SCAN_HOURS): UnusualReport {
  const nowHour = Math.floor(nowSec / 3600);
  const first = nowHour - scanHours - BASELINE_HOURS;
  const span = BASELINE_HOURS + scanHours;
  const totals = Array.from({ length: span }, () => 0);
  const perDomain = new Map<string, number[]>();
  for (const [domain, rows] of Object.entries(series)) {
    let values: number[] | null = null;
    for (const [hour, hits] of rows) {
      const i = hour - first;
      if (i < 0 || i >= span || !hits) continue;
      values ??= Array.from({ length: span }, () => 0);
      values[i]! += hits;
      totals[i]! += hits;
    }
    if (values && !OWN_SOURCES.has(domain)) perDomain.set(domain, values);
  }

  const typicalAt = (i: number) => quantile(totals.slice(i - BASELINE_HOURS, i).sort((a, b) => a - b), 0.5);
  const flags: UnusualHour[] = [];
  for (const [domain, values] of perDomain) {
    let best: UnusualHour | null = null;
    for (let i = BASELINE_HOURS; i < span; i++) {
      const hits = values[i]!;
      if (hits < MIN_HITS) continue;
      const window = values.slice(i - BASELINE_HOURS, i);
      const sorted = [...window].sort((a, b) => a - b);
      const p50 = quantile(sorted, 0.5), p90 = quantile(sorted, 0.9);
      const floor = Math.max(p50, 1);
      const excess = hits - p90;
      if (hits < MIN_RATIO * floor || excess < MIN_EXCESS) continue;
      if (best && excess <= best.excess) continue;
      const bar = Math.max(REPEAT_RATIO * p50, REPEAT_P90_RATIO * p90, MIN_HITS);
      let recurring = 0;
      for (let d = 1; d <= REPEAT_DAYS; d++) if (window[BASELINE_HOURS - 24 * d]! > bar) recurring++;
      best = {
        domain, hour: first + i, hits, p50, p90, ratio: hits / floor, excess, recurring,
        hourTotal: totals[i]!,
        tier: excess >= BIG_SHARE_OF_TYPICAL_HOUR * typicalAt(i) ? "big" : "small",
      };
    }
    if (best) flags.push(best);
  }
  flags.sort((a, b) => (a.tier === b.tier ? 0 : a.tier === "big" ? -1 : 1) || b.excess - a.excess);
  return { flags: flags.slice(0, MAX_ROWS), checked: perDomain.size };
}

/** The app's last `hours` complete hours, oldest first, for a sparkline. */
export function recentHours(series: HourlySeries, domain: string, nowSec: number, hours = 48): number[] {
  const end = Math.floor(nowSec / 3600);
  const out = Array.from({ length: hours }, () => 0);
  for (const [hour, hits] of series[domain] ?? []) {
    const i = hour - (end - hours);
    if (i >= 0 && i < hours) out[i]! += hits;
  }
  return out;
}

import { describe, expect, test } from "bun:test";
import { statsPage, type StatsData } from "./stats";
import { SOURCE_BRANDS } from "./source-brands";
import { unusualStrip } from "./unusual-strip";

function page(domains: string[], trafficAll?: StatsData["trafficAll"], totalSearches = 0): string {
  const trafficSources = domains.map((domain, i) => ({ domain, hits: 100 - i }));
  const d: StatsData = {
    total: 100, exclusions: null, profile: null, rows: [], totalSearches,
    avgLatency: 0, avgCacheLatency: 0, handlePct: "0", avatarPct: "0",
    snapshots: [],
    trafficSources,
    trafficAll: trafficAll ?? { domains: trafficSources.length, hits: trafficSources.reduce((s, r) => s + r.hits, 0) },
    trafficSeries: [], trafficSeries5m: [], trafficDaily: [],
    requestSeries: [], requestSeries5m: [], requestDaily: [],
  };
  return statsPage(d);
}

describe("traffic source chart", () => {
  test("the source section has one chart and one app list, without a table", () => {
    const html = page(["plyr.fm", "unknown"]);
    expect(html).toContain('<svg id="pie"');
    expect(html).toContain('id="pie-position"');
    expect(html).toContain('id="pie-smaller"');
    expect(html).toContain('id="source-list"');
    expect(html).not.toContain('<div class="pie-legend">');
    expect(html).not.toContain('<table class="ts-table"');
  });
});

test("the pie leads the page, above the activity it drives and the index chart", () => {
  const html = page(["plyr.fm"]);
  const at = ['<svg id="pie"', 'id="traffic-chart"', 'id="latency-chart"', 'id="unusual"', 'id="trend-range"'].map((part) => html.indexOf(part));
  expect(at).toEqual([...at].sort((a, b) => a - b));
  expect(at[0]).toBeGreaterThan(0);
});

describe("source brands", () => {
  test("every brand icon and site is https", () => {
    for (const [name, brand] of Object.entries(SOURCE_BRANDS)) {
      expect(brand.icon, name).toStartWith("https://");
      if ("site" in brand) expect(brand.site, name).toStartWith("https://");
    }
  });
  test("SkyTrace keeps the gradient behind its cloud", () => {
    expect(SOURCE_BRANDS.skytrace.preserveArtwork).toBe(true);
  });
  test("the page carries the brand list for client names", () => {
    expect(page(["skytrace"])).toContain("https://skytrace.aly.town/icons/apple-touch-icon.png");
  });
});

describe("domain escaping", () => {
  // Regression (stored XSS): domains arrive verbatim from the X-Client / Origin
  // request headers. The HTML paths escaped them, but the same values are also
  // inlined into a <script> as JSON — and JSON.stringify does not escape
  // "</script>", so one request with a crafted X-Client closed the element and
  // ran for every visitor to /stats.
  const hostile = 'a"></script><script>alert(1)</script>';
  const html = page([hostile]);

  test("no raw script tag survives into the document", () => {
    expect(html).not.toContain("<script>alert(1)</script>");
  });

  test("the JSON payload cannot close the script element", () => {
    expect(html).not.toContain("</script><script>alert");
    expect(html).toContain("\\u003c/script>");
  });

  test("the quote cannot break out of the data-domain attribute", () => {
    expect(html).not.toContain('data-domain="a"');
  });
});

describe("link previews", () => {
  const series = [
    { hour: Math.floor(Date.now() / 3_600_000), domain: "alpha.app", hits: 900 },
    { hour: Math.floor(Date.now() / 3_600_000), domain: "beta.app", hits: 300 },
  ];
  const withView = (apps: string[]) => {
    const d: StatsData = {
      total: 10, exclusions: null, profile: null, rows: [], totalSearches: 0, avgLatency: 0, avgCacheLatency: 0,
      handlePct: "99.9", avatarPct: "0", snapshots: [], trafficSources: [], trafficAll: { domains: 0, hits: 0 },
      trafficSeries: series, trafficSeries5m: [], trafficDaily: [],
      requestSeries: [], requestSeries5m: [], requestDaily: [],
      view: { apps, range: "7d", origin: "https://typeahead.waow.tech" },
    };
    return statsPage(d);
  };

  test("a shared comparison names what is being compared", () => {
    const html = withView(["alpha.app", "beta.app"]);
    expect(html).toContain('<meta property="og:title" content="alpha.app vs beta.app · typeahead traffic">');
    expect(html).toContain("alpha.app 900 (75.0%)");
    // a ratio, not a ranking — request volume isn't proportional to adoption.
    // Scoped to the meta tag: the word appears in a source comment explaining
    // exactly this change, and asserting on the whole document catches that.
    const desc = html.match(/<meta property="og:description" content="([^"]*)"/)?.[1] ?? "";
    expect(desc).toContain("alpha.app 3.00× beta.app by request volume");
    expect(desc).not.toContain("leads");
  });

  test("the card image is handed the same params as the page", () => {
    expect(withView(["alpha.app", "beta.app"]))
      .toContain('content="https://typeahead.waow.tech/og-image?apps=alpha.app%2Cbeta.app&amp;v=4"');
  });

  test("apps with no traffic in the window are dropped, not previewed as zero", () => {
    const html = withView(["alpha.app", "ghost.app"]);
    expect(html).not.toContain("ghost.app");
    expect(html).toContain('content="alpha.app · typeahead traffic">');
  });

  test("unfiltered falls back to describing the service", () => {
    const html = withView([]);
    expect(html).toContain('<meta property="og:title" content="typeahead — stats">');
    expect(html).toContain("99.9% with a resolved handle");
  });
});

describe("request slices", () => {
  const h = Math.floor(Date.now() / 3_600_000);
  const html = statsPage({
    total: 10, exclusions: null, profile: null, rows: [], totalSearches: 0, avgLatency: 0, avgCacheLatency: 0,
    handlePct: "0", avatarPct: "0", snapshots: [], trafficSources: [], trafficAll: { domains: 0, hits: 0 },
    trafficSeries: [], trafficSeries5m: [], trafficDaily: [],
    requestSeries: [
      { hour: h, domain: "northsky.app", endpoint: "search", status: 200, hits: 10 },
      { hour: h, domain: "plyr.fm", endpoint: "search", status: 429, hits: 2 },
      { hour: h, domain: "unknown", endpoint: "admin/ingest", status: 500, hits: 7 },
    ],
    requestSeries5m: [], requestDaily: [],
  });
  const script = html.slice(html.indexOf("const requestSeries = ") + "const requestSeries = ".length);
  const data = JSON.parse(script.slice(0, script.indexOf(";\n")));

  test("the same volume is summed down to endpoint and status-class maps", () => {
    // endpoint view: apps and statuses collapse
    expect(data.hourly.endpoint.search).toEqual([[h, 12]]);
    expect(data.hourly.endpoint["admin/ingest"]).toEqual([[h, 7]]);
    // status view: endpoints and apps collapse, codes roll up to their class
    expect(data.hourly.status["2xx"]).toEqual([[h, 10]]);
    expect(data.hourly.status["4xx"]).toEqual([[h, 2]]);
    expect(data.hourly.status["5xx"]).toEqual([[h, 7]]);
    expect(data.m5).toEqual({ endpoint: {}, status: {} });
  });

  test("the view switch is rendered with the source view active", () => {
    expect(html).toContain('id="tseries-dim"');
    expect(html).toContain('<button data-dim="source" class="active">source</button>');
    expect(html).toContain('<button data-dim="endpoint">endpoint</button>');
    expect(html).toContain('<button data-dim="status">status</button>');
  });
});

// A half-deleted rule left `display: inline-block; …; }` with no selector in
// the stylesheet; the parser ate it AND the next rule (.traffic-series), which
// silently lost its margin and separator for weeks. Every chunk between closing
// braces must open exactly one block.
test("stylesheet has no orphaned declarations", () => {
  const html = page(["a.app"]);
  const css = html.slice(html.indexOf("<style>") + 7, html.indexOf("</style>"))
    .replace(/\/\*[\s\S]*?\*\//g, "");
  let depth = 0, chunk = "";
  const bad: string[] = [];
  for (const ch of css) {
    if (ch === "{") depth++;
    if (ch === "}") {
      depth--;
      if (depth === 0) {
        const opens = (chunk.match(/\{/g) ?? []).length;
        if (opens === 0) bad.push(chunk.trim().slice(0, 80));
        chunk = "";
        continue;
      }
    }
    chunk += ch;
  }
  expect(bad).toEqual([]);
  expect(depth).toBe(0);
});

describe("everything else", () => {
  // The ring and every percentage divide by the WHOLE traffic_sources table.
  // Sources beyond the top 12 are one neutral slice, listed in the legend
  // and selectable like any source: its history is the sum of every source
  // the pie does not name, computed on the client.
  const twelve = Array.from({ length: 12 }, (_, i) => `app${i}.test`);

  test("the tail beyond the top 12 is drawn as one slice and named in the legend", () => {
    // twelve listed sources sum to 100+99+...+89 = 1134; the table holds 40 more
    // sources and 2000 hits in total, so 866 hits are "everything else"
    const html = page(twelve, { domains: 52, hits: 2000 });
    expect(html).toContain('"domain":"everything else","hits":866,"rest":true');
    expect(html).toContain('"domain":"app0.test","hits":100');

  });

  test("percentages divide by the whole table, not the rows fetched", () => {
    const html = page(twelve, { domains: 52, hits: 2000 });
    // app0.test has 100 hits: 5.0% of 2000, which would be 8.8% of the 1134 listed
    expect(html).toContain("const trafficGrandTotal = 2000;");
  });

  test("the whole is every search, and the apps' shortfall is kept apart from them", () => {
    const html = page(twelve, { domains: 52, hits: 2000 }, 2300);
    expect(html).toContain("const trafficGrandTotal = 2300;");
    expect(html).toContain("const trafficAttributed = 2000;");
    // app0.test has 100 hits: 4.3% of every search, not 5.0% of the attributed ones
    expect(html).toContain('data-share="4.3"');
    expect(html).not.toContain("source-context");
  });

  test("no rest slice when the ring already holds everything", () => {
    const html = page(["plyr.fm", "unknown"]);
    expect(html).not.toContain('data-domain="everything else"');
    expect(html).not.toContain('"rest":true');
    expect(html).not.toContain("ts-summary\">");
  });
});

describe("the long tail", () => {
  test("every source and exact count is available to recursive navigation", () => {
    const many = Array.from({ length: 130 }, (_, i) => `app${i}.test`);
    const html = page(many);
    const sources = JSON.parse(html.match(/const allTraffic = (.*?);/)![1]!);
    expect(sources).toHaveLength(130);
    for (let i = 0; i < many.length; i++) expect(sources[i]).toEqual({domain: many[i], hits: 100 - i});
    for (const domain of many) expect(html).toContain('data-domain="' + domain + '"');
  });
});

describe("search exclusion tiles", () => {
  const base: StatsData = {
    total: 10, exclusions: null, profile: null, rows: [], totalSearches: 0, avgLatency: 0, avgCacheLatency: 0,
    handlePct: "0", avatarPct: "0", snapshots: [], trafficSources: [], trafficAll: { domains: 0, hits: 0 },
    trafficSeries: [], trafficSeries5m: [], trafficDaily: [], requestSeries: [], requestSeries5m: [], requestDaily: [],
  };

  test("policy and identity exclusions are separate figures", () => {
    const html = statsPage({
      ...base,
      exclusions: {
        version: 2, as_of: "2026-11-01T09:00:00.000Z", policy_hidden: 2650,
        stale_hidden_flags: 461, handle_invalid: 22549, quarantined: 1755782,
      },
    });
    expect(html).toContain("hidden by policy</div>\n        <div class=\"value\">2,650</div>");
    expect(html).toContain("invalid identity</div>\n        <div class=\"value\">1,778,331</div>");
    expect(html).toContain("Counted daily, last on 2026-11-01.");
    expect(html).not.toContain("excluded from search");
  });

  test("every metric label explains itself the same way", () => {
    const html = statsPage({
      ...base,
      exclusions: {
        version: 2, as_of: "2026-11-01T09:00:00.000Z", policy_hidden: 2650,
        stale_hidden_flags: 461, handle_invalid: 22549, quarantined: 1755782,
      },
    });
    const labels = [...html.matchAll(/<div class="label"([^>]*)>([^<]+)<\/div>/g)];
    expect(labels.length).toBe(7);
    for (const [, attrs, name] of labels) {
      expect(attrs, name).toContain('tabindex="0"');
      expect(attrs, name).not.toContain("title=");
      const tip = /data-tip="([^"]+)"/.exec(attrs)?.[1] ?? "";
      expect(tip, name).toMatch(/^[A-Z].*\.$/);
      expect(tip, name).not.toMatch(/\d,\d{3}/);
    }
  });

  test("before the first daily count both tiles say pending", () => {
    const html = statsPage(base);
    expect(html).toContain("hidden by policy</div>\n        <div class=\"value\">pending</div>");
    expect(html).toContain("invalid identity</div>\n        <div class=\"value\">pending</div>");
    expect(html).toContain("Counted daily; the first count has not run yet.");
  });
});

describe("expected range", () => {
  const band = { p10: 1, p25: 2, p50: 3, p75: 4, p90: 5 };
  const grains = { m5: Array(24).fill(band), h: Array(24).fill(band) };
  const base = (profile: StatsData["profile"], rows: StatsData["rows"] = []): StatsData => ({
    total: 10, exclusions: null, profile, rows, totalSearches: 0, avgLatency: 0, avgCacheLatency: 0,
    handlePct: "0", avatarPct: "0", snapshots: [], trafficSources: [], trafficAll: { domains: 0, hits: 0 },
    trafficSeries: [], trafficSeries5m: [], trafficDaily: [], requestSeries: [], requestSeries5m: [], requestDaily: [],
  });

  test("SkyTrace keeps the gradient behind its cloud", () => {
    expect(SOURCE_BRANDS.skytrace.preserveArtwork).toBe(true);
  });
  test("the page carries the profile, or marks it missing", () => {
    expect(statsPage(base({ version: 1, as_of: "2026-11-01T00:00:00.000Z", days: 28, source: grains, requests: grains }))).toContain('"days":28');
    expect(statsPage(base(null))).toContain('const PROFILE = {"none":true}');
    expect(statsPage(base(null))).toContain('id="now-fact"');
  });

  test("each range's activity carries the window before it for the change badges", () => {
    const hour = Math.floor(Date.now() / 300_000) - 1;
    const html = statsPage(base(null, [{ hour, searches: 4, total_ms: 400, cache_hits: 1, cache_ms: 5 }]));
    const activity = JSON.parse(html.match(/const ACTIVITY = (\{.*?\}); \/\/ per-range/)![1]!);
    expect(activity["1h"].recent.searches).toBe(4);
    expect(activity["1h"].prev.searches).toBe(0);
    expect(activity.all.prev).toBeNull();
  });
});

describe("unusual in the last 24h", () => {
  const unusualPage = (spike: number) => {
    const last = Math.floor(Date.now() / 3_600_000) - 1;
    const trafficSeries: StatsData["trafficSeries"] = [];
    for (let ago = 0; ago < 200; ago++) {
      trafficSeries.push({ hour: last - ago, domain: "bsky.app", hits: 400 });
      trafficSeries.push({ hour: last - ago, domain: "unknown", hits: ago === 0 ? spike : 17 });
    }
    const trafficSources = [{ domain: "bsky.app", hits: 80_000 }, { domain: "unknown", hits: 7_000 }];
    return statsPage({
      total: 100, exclusions: null, profile: null, rows: [], totalSearches: 0,
      avgLatency: 0, avgCacheLatency: 0, handlePct: "0", avatarPct: "0", snapshots: [],
      trafficSources, trafficAll: { domains: 2, hits: 87_000 },
      trafficSeries, trafficSeries5m: [], trafficDaily: [],
      requestSeries: [], requestSeries5m: [], requestDaily: [],
    });
  };

  test("names the app that spiked, with a button that pins it and a badge on its pill", () => {
    const html = unusualPage(4110);
    expect(html).toMatch(/<button type="button" class="unusual-row big" data-domain="unknown"/);
    expect(html).toContain("242× usual");
    expect(html).toContain("4,110 searches");
    expect(html).toContain("usual ~17/h");
    expect(html).toMatch(/data-domain="unknown"[^>]*up 242× its usual hour[^>]*>.*?<span class="unusual-badge big"/);
    expect(html).not.toMatch(/data-domain="bsky\.app"[^>]*>(?:(?!<\/button>).)*unusual-badge/);
    expect(html).toContain("does not follow the range selector");
  });

  const summaryText = (html: string) =>
    html.match(/<details class="unusual"[^>]*><summary[^>]*>(.*?)<\/summary>/s)![1]!
      .replace(/<svg.*?<\/svg>/gs, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

  test("collapses to one line naming the count and the top app", () => {
    const html = unusualPage(4110);
    expect(html).toContain('<details class="unusual" id="unusual"><summary');
    expect(summaryText(html)).toBe("unusual in the last 24h · 1 · unknown 242×");
    expect(html).toContain('<span class="unusual-lead big">');
    expect(html.indexOf("each app vs its own last 7 days")).toBeGreaterThan(html.indexOf("</summary>"));
  });

  test("says under 1/h for an app that is usually silent", () => {
    const now = Date.UTC(2026, 11, 18, 4, 10) / 1000;
    const flag = { domain: "marque.at", hour: now / 3600 - 2, hits: 67, p50: 0.9, p90: 12, ratio: 67, excess: 55, recurring: 0, hourTotal: 700, tier: "small" as const };
    const at = (p50: number) => unusualStrip({ flags: [{ ...flag, hour: Math.floor(flag.hour), p50 }], checked: 1 }, {}, now);
    expect(at(0)).toContain("usual under 1/h");
    expect(at(0.9)).toContain("usual under 1/h");
    expect(at(1)).toContain("usual ~1/h");
  });

  test("marks an hour from the previous UTC day", () => {
    const now = Date.UTC(2026, 11, 18, 4, 10) / 1000;
    const flag = { domain: "marque.at", hour: Date.UTC(2026, 11, 17, 4) / 3_600_000, hits: 67, p50: 0, p90: 12, ratio: 67, excess: 55, recurring: 0, hourTotal: 700, tier: "small" as const };
    const html = unusualStrip({ flags: [flag], checked: 1 }, {}, now);
    expect(html).toContain("67 searches yesterday 04:00–05:00 UTC");
    expect(html).toContain("small app, under 10% of that hour");
    const today = unusualStrip({ flags: [{ ...flag, hour: flag.hour + 23 }], checked: 1 }, {}, now);
    expect(today).toContain("67 searches 03:00–04:00 UTC");
  });

  test("says how many sources it checked when nothing stands out", () => {
    const html = unusualPage(17);
    expect(summaryText(html)).toBe("unusual in the last 24h · nothing unusual");
    expect(html).toContain("2 sources checked");
    expect(html).not.toContain('class="unusual-row');
    expect(html).not.toContain('<span class="unusual-badge');
  });
});

describe("response time under the traffic chart", () => {
  const html = page(["plyr.fm"]);
  const source = /function latencyPoints[\s\S]*?\n    }\n/.exec(html)?.[0] ?? "";
  const points = (rows: number[][], t0: number, step: number, n: number) =>
    JSON.stringify(new Function("HISTORY", `${source}; return latencyPoints(${t0}, ${step}, ${n});`)({ rows }));

  test("a point averages by searches, not by bucket", () => {
    expect(points([[3600, 1, 0, 1000, 0], [3900, 9, 4, 900, 20]], 3600, 3600, 1)).toBe("[190]");
  });
  test("a point without searches is a gap, and rows outside the window are left out", () => {
    expect(points([[0, 5, 0, 5000, 0], [3600, 2, 0, 200, 0], [7200, 0, 3, 0, 9], [14400, 1, 0, 9, 0]], 3600, 3600, 3))
      .toBe("[100,null,null]");
  });
  test("it says how it differs from /eval", () => {
    expect(html).toContain('time inside our Worker · <a href="/eval">/eval</a> times the whole trip');
  });
});

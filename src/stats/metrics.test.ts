import { test, expect } from "bun:test";
import { endpointLabel, TRAFFIC_SOURCE_WHERE, trafficDomain } from "./metrics";

// request_buckets is keyed by (bucket, domain, endpoint, status). Its row count
// is bounded only because endpoint is a FIXED label set: every path that is not
// a known route must collapse to "other", or a scanner probing /wp-admin,
// /.env, /phpinfo.php mints a row per guess.
test("endpointLabel: known routes get stable labels, everything else is 'other'", () => {
  expect(endpointLabel("/xrpc/tech.waow.typeahead.searchActors")).toBe("search");
  expect(endpointLabel("/xrpc/app.bsky.actor.searchActorsTypeahead")).toBe("search");
  expect(endpointLabel("/xrpc/app.bsky.actor.getProfiles")).toBe("getProfiles");
  expect(endpointLabel("/request-indexing")).toBe("request-indexing");
  expect(endpointLabel("/admin/ingest")).toBe("admin/ingest");
  expect(endpointLabel("/admin/delete")).toBe("admin/delete");
  expect(endpointLabel("/admin/mod-override")).toBe("admin");
  expect(endpointLabel("/health/freshness")).toBe("health");
  expect(endpointLabel("/slot/control/policy")).toBe("slot-control");
  expect(endpointLabel("/slot/control/index-requests")).toBe("slot-control");
  expect(endpointLabel("/slot/route")).toBe("slot-control");
  expect(endpointLabel("/")).toBe("page");
  expect(endpointLabel("/stats")).toBe("page");
  expect(endpointLabel("/favicon.svg")).toBe("page");
  expect(endpointLabel("/apple-touch-icon.png")).toBe("page");
  expect(endpointLabel("/site.webmanifest")).toBe("page");
  expect(endpointLabel("/wrapped")).toBe("page");
  expect(endpointLabel("/architecture")).toBe("page");
  expect(endpointLabel("/wrapped/og.png")).toBe("page");
  expect(endpointLabel("/favicon.ico")).toBe("other");
  for (const probe of ["/wp-admin", "/.env", "/xrpc/com.atproto.nope", "/admin", "/search"]) {
    expect(endpointLabel(probe)).toBe("other");
  }
});

test("trafficDomain: X-Client > Origin > Referer(self→homepage) > unknown; non-hostnames rejected", () => {
  const at = (h: Record<string, string>) => trafficDomain(new Request("https://typeahead.waow.tech/x", { headers: h }));
  expect(at({ "X-Client": "northsky.app", Origin: "https://other.example" })).toBe("northsky.app");
  expect(at({ Origin: "https://northsky.app" })).toBe("northsky.app");
  expect(at({ Referer: "https://typeahead.waow.tech/" })).toBe("homepage");
  expect(at({ Referer: "https://plyr.fm/track/1" })).toBe("plyr.fm");
  expect(at({})).toBe("unknown");
  expect(at({ Origin: "http://localhost:3000" })).toBe("unknown");
  expect(at({ "X-Client": "<script>alert(1)</script>" })).toBe("unknown");
  expect(at({ "X-Client": "a".repeat(65) })).toBe("unknown");
  expect(at({ Origin: "not a url" })).toBe("unknown");
});

test("smoke testing remains recorded but does not count as an app", async () => {
  const { statsStores } = await import("./stats-d1-fixture");
  const { StatsTally } = await import("./stats-tally");
  const { db, dispose } = await statsStores();
  try {
    const tally = new StatsTally();
    for (const domain of ["smoke-testing", "community-smoke-test", "typeahead-ops", "real-app.example"]) {
      const request = new Request("https://typeahead.waow.tech/xrpc/tech.waow.typeahead.searchActors?q=nate", { headers: { "X-Client": domain } });
      expect(trafficDomain(request)).toBe(domain);
      tally.search(trafficDomain(request), 1, "engine", Date.now());
      tally.request(domain, "search", 200, Date.now());
      tally.request(domain, "search", 503, Date.now());
    }
    await tally.write(db);
    const visible = await db.prepare(`SELECT domain FROM traffic_sources ${TRAFFIC_SOURCE_WHERE}`).all<{ domain: string }>();
    expect(visible.results.map((row) => row.domain)).toEqual(["real-app.example"]);
    expect(await db.prepare("SELECT sum(hits) AS hits FROM request_buckets").first<{ hits: number }>()).toEqual({ hits: 8 });
    const errors = await db.prepare("SELECT domain, hits FROM request_buckets WHERE status = 503 ORDER BY domain").all<{ domain: string; hits: number }>();
    expect(errors.results.map((row) => row.domain)).toEqual(["community-smoke-test", "real-app.example", "smoke-testing", "typeahead-ops"]);
    expect(errors.results.every((row) => row.hits === 1)).toBe(true);
  } finally {
    await dispose();
  }
});

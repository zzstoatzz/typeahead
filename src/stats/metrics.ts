/** which app a request came from: X-Client > Origin > Referer (self → homepage) > unknown.
 *  X-Client is a raw request header — arbitrary bytes, any length, chosen by
 *  the caller. It gets stored, then rendered on /stats. The renderer escapes
 *  it, but this is the layer that decides what may enter the corpus at all:
 *  anything that is not hostname-shaped is not a traffic source. */
export function trafficDomain(request: Request): string {
  const client = request.headers.get("X-Client");
  const origin = request.headers.get("Origin");
  const referer = request.headers.get("Referer");
  const selfHost = new URL(request.url).hostname;

  let domain: string;
  if (client) {
    domain = client;
  } else if (origin) {
    try { domain = new URL(origin).hostname; } catch { domain = "unknown"; }
  } else if (referer) {
    try {
      const refHost = new URL(referer).hostname;
      domain = refHost === selfHost ? "homepage" : refHost;
    } catch { domain = "unknown"; }
  } else {
    domain = "unknown";
  }

  // normalize local/dev traffic
  if (domain === "localhost" || domain.startsWith("127.") || domain === "[::1]") {
    domain = "unknown";
  }
  if (!/^[a-zA-Z0-9._:[\]-]{1,64}$/.test(domain)) {
    domain = "unknown";
  }
  return domain;
}

/** the label a request is counted under in request_buckets. Coarse on purpose:
 *  the set must stay small and fixed so bucket × domain × endpoint × status is
 *  bounded by configuration, not by what callers send. Unknown paths all land
 *  in "other" — a 404 probe must never mint a new endpoint. */
export function endpointLabel(pathname: string): string {
  if (pathname === "/xrpc/tech.waow.typeahead.searchActors" ||
      pathname === "/xrpc/app.bsky.actor.searchActorsTypeahead") return "search";
  if (pathname === "/xrpc/app.bsky.actor.getProfiles" ||
      pathname === "/xrpc/app.bsky.actor.getProfile") return "getProfiles";
  if (pathname === "/request-indexing") return "request-indexing";
  if (pathname === "/source-icon") return "source-icon";
  if (pathname === "/admin/ingest") return "admin/ingest";
  if (pathname === "/admin/delete") return "admin/delete";
  if (pathname.startsWith("/admin/identity/")) return "admin/identity";
  if (pathname === "/admin/labels" || pathname.startsWith("/admin/labels/")) return "admin/labels";
  if (pathname.startsWith("/admin/")) return "admin";
  if (pathname.startsWith("/slot/")) return "slot-control";
  if (pathname.startsWith("/health/")) return "health";
  if (pathname.startsWith("/debug/")) return "debug";
  if (pathname === "/" || pathname === "/stats" || pathname === "/docs" || pathname === "/architecture" ||
      pathname === "/reputation" || pathname === "/llms.txt" || pathname === "/eval" || pathname === "/eval/data.json" ||
      pathname === "/og-image" || pathname === "/og-image/first" || pathname === "/.well-known/atproto-did" ||
      pathname === "/favicon.svg" || pathname === "/apple-touch-icon.png" ||
      pathname === "/site.webmanifest" || pathname === "/first" || pathname.startsWith("/first/") ||
      pathname === "/sitemap.xml" || pathname === "/robots.txt" ||
      pathname === "/wrapped" || pathname === "/wrapped/" || pathname === "/wrapped/og.png") return "page";
  return "other";
}

/** traffic_sources rows that are apps, not us: excludes internal probes
 *  (bench, typeahead-ops, cf-migration-*, migration-*), dev tunnels, and rfc1918 / loopback
 *  IPs. Shared by the /stats list and the hourly materialized count so the
 *  page and the link-preview card can never disagree about what an app is. */
export const TRAFFIC_SOURCE_WHERE = `WHERE domain != 'bench'
       AND domain NOT IN ('smoke-testing', 'community-smoke-test', 'typeahead-ops',
                          'cf-migration-verify', 'cf-migration-baseline',
                          'migration-check', 'migration-debug')
       AND domain NOT LIKE '%.trycloudflare.com'
       AND domain NOT LIKE '%.ngrok.app'
       AND domain NOT LIKE '%.ngrok.io'
       AND domain NOT LIKE '%.ngrok-free.app'
       AND domain NOT LIKE '192.168.%'
       AND domain NOT LIKE '10.%.%.%'
       AND domain NOT LIKE '127.%'`;

/** X-Client names only our own code sends when it calls our own search. The
 *  "unusual" list on /stats never flags them; the page's totals still count
 *  them. "typeahead-first" is FIRST_CLIENT in src/first.ts; "typeahead-ops" is
 *  what our own scripts and checks against production send.
 *  "smoke-testing" and its earlier name "community-smoke-test" are not here: the
 *  public docs ask everyone to send it for tests, so a spike under it can be
 *  somebody else's. */
export const OWN_SOURCES: ReadonlySet<string> = new Set([
  "bench", "cf-migration-verify", "cf-migration-baseline",
  "migration-check", "migration-debug", "typeahead-first", "typeahead-ops",
]);

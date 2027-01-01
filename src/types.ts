import type { RouteAuthority } from "./transport/route-authority";

export interface Env {
  IMAGE_RENDERER: Fetcher;
  CONTROL_DB: D1Database;
  STATS_DB?: D1Database;
  /// How long an isolate gathers statistics before it writes them, at most
  /// 20000: a write must finish within the 30 s a Worker keeps running after
  /// its response. Unset in production (10 s); tests set 0.
  STATS_WINDOW_MS?: string;
  /** Set only by an outer gateway that counts the final HTTP response. */
  GATEWAY_COUNTS_REQUESTS?: true;
  CF_VERSION_METADATA?: WorkerVersionMetadata;
  KV: KVNamespace;
  ADMIN_SECRET: string;
  /// Bearer secret the store slots present to `/slot/control/*`, and nothing
  /// else: it reads the control record and can change nothing. Never the
  /// admin secret; while unset those endpoints answer 503.
  SLOT_CONTROL_SECRET?: string;
  RATE_LIMITER: RateLimit;
  RATE_LIMITER_STRICT: RateLimit;
  /// The higher limit for the addresses in RATE_LIMIT_ALLOWLIST.
  RATE_LIMITER_ALLOWED: RateLimit;
  /// Comma-separated IPs of servers that call for many people. See docs/operating.md.
  RATE_LIMIT_ALLOWLIST?: string;
  /// The route record's bucket and the object that keeps a fresh copy of it:
  /// how this Worker finds the serving slot.
  SEARCH_CONTROL?: R2Bucket;
  ROUTE_AUTHORITY?: DurableObjectNamespace<RouteAuthority>;
  /// A search engine to ask when there is no route record, for local runs and
  /// tests, and what to reach it with instead of fetch.
  SEARCH_BACKEND_URL?: string;
  SEARCH_BACKEND?: Fetcher;
  SEARCH_CACHE_GENERATION?: string;
  PDS_SEARCH_DISABLED?: string;
  PDS_UI_ENABLED?: string;
  /// DID of the service's own atproto account (@typeahead.waow.tech).
  /// served at /.well-known/atproto-did for handle verification; the
  /// _lexicon DNS record points here so the service owns its lexicons.
  SERVICE_DID?: string;
  /// Emergency kill switch: when set (any non-empty value), the search
  /// handler bypasses the engine and the cache and proxies directly to
  /// Bluesky's public typeahead API. See docs/operating.md.
  EMERGENCY_PROXY_BSKY?: string;
  /// Discord-compatible webhook. When set, the hourly cron posts here on a
  /// freshness STATE CHANGE (ok -> stale, stale -> ok).
  /// Independent of Logfire on purpose: the 48h wedge on 2026-07-28 went
  /// unnoticed partly because the search service exported no telemetry at all.
  ALERT_WEBHOOK_URL?: string;
  /// The fire URL and token of the Claude scheduled task that looks into an
  /// alert and notifies the operator. The token can start that task and
  /// nothing else. Without both, alerts go to the webhook alone.
  ALERT_CLAUDE_URL?: string;
  ALERT_CLAUDE_TOKEN?: string;
}

/** KV `stats_data`, written hourly by materializeStats */
export interface StatsKvData {
  metrics: { hour: number; searches: number; total_ms: number; cache_hits: number; cache_ms: number }[];
  /** The stored total excludes hidden actors. Handle and avatar counts include them. */
  snapshots: { hour: number; total: number; with_handles: number; with_avatars: number; hidden: number }[];
  deltas: { bucket: number; actors_delta: number; handles_delta: number; avatars_delta: number }[];
  traffic_series?: { hour: number; domain: string; hits: number }[];
  traffic_series_5m?: { bucket: number; domain: string; hits: number }[];
  traffic_daily?: { day: number; domain: string; hits: number }[];
  /** apps that have ever sent a search: traffic_sources rows minus probes,
   *  tunnels, private IPs, and the unknown/homepage attribution buckets */
  traffic_sources_total?: number;
  /** the instant this copy describes */
  materialized_at: number;
  /** when every row was last read from the store rather than carried from the copy before */
  rebuilt_at?: number;
}

/** KV `request_data`, written hourly by materializeRequests */
export interface RequestKvData {
  series?: { hour: number; domain: string; endpoint: string; status: number; hits: number }[];
  series_5m?: { bucket: number; domain: string; endpoint: string; status: number; hits: number }[];
  daily?: { day: number; domain: string; endpoint: string; status: number; hits: number }[];
  materialized_at: number;
  rebuilt_at?: number;
}

export const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client",
  "Access-Control-Max-Age": "86400",
};

/** microcosm.blue etiquette: identify the project + contact on api requests */
export const MICROCOSM_UA = "typeahead (zzstoatzz.io)";

export const SLINGSHOT_URL =
  "https://slingshot.microcosm.blue/xrpc/blue.microcosm.identity.resolveMiniDoc";

export const BSKY_TYPEAHEAD_URL =
  "https://public.api.bsky.app/xrpc/app.bsky.actor.searchActorsTypeahead";

/** The mark: a lowercase t on the dark panel, with the accent block cursor
 *  the wordmark carries on every page. Served at /favicon.svg and rasterized
 *  for /apple-touch-icon.png; crawlers and home-screen installs cannot read a
 *  data: URI, which is why it is a route and not an inline href. */
export const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#101211"/><path d="M9 6h4v6h6v4h-6v7h6v4h-7q-3 0-3-3v-8H5v-4h4z" fill="#e8ece8"/><path d="M23 11h5v16h-5z" fill="#44aa99"/></svg>`;

export const FAVICON = `<link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
  <link rel="manifest" href="/site.webmanifest">`;

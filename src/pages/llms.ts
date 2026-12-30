// plain-text service description for LLM agents and curl users, served at /llms.txt
export function llmsTxt(): string {
  return `# typeahead

community-run actor search for atproto (https://atproto.com). unauthenticated, CORS-enabled.

## canonical endpoint

GET https://typeahead.waow.tech/xrpc/tech.waow.typeahead.searchActors?q=<prefix>&limit=10

- q: required. search prefix, matched against handles and display names.
- limit: 1-100, default 10.
- pds: optional exact hosting hostname, e.g. acme.com. Filters before ranking and caps;
  custom-domain handles are included, subdomains are separate. Case-insensitive;
  HTTP(S) origin and trailing slash/dot accepted; ports, paths and empty values rejected (400).
  Every recorded PDS hostname is supported, with no per-host account-count cutoff.
  Unknown PDS returns { "actors": [] }; accounts with unknown hosting metadata cannot match.
  Unavailable scope support returns 503 PdsScopeUnavailable, never unscoped fallback results.
  Results reflect indexed PDS identity.
  This is a typeahead extension supported on both endpoint names, not a Bluesky API parameter.
- response: { "actors": [ { did, handle, displayName?, avatar?, associated?, labels?, createdAt? } ] }
  (the shape of app.bsky.actor.defs#profileViewBasic minus the authenticated "viewer" field)
- When our search engine fails, search returns 503 {"error":"SearchUnavailable","message":..., "cause":<engine error>} and is not cached; retry shortly. It never falls back to Bluesky on its own. PDS-scoped requests return 503 PdsScopeUnavailable. Only a manual operator failover answers from Bluesky, marked X-Typeahead-Engine: bluesky, X-Typeahead-Failover: manual.
- lexicon: https://tangled.org/zzstoatzz.io/typeahead/blob/main/lexicons/tech.waow.typeahead.searchActors.json

## PDS preference

prefer_pds=<hostname> ranks accounts on that PDS higher without filtering others out.
It is independent of the hard pds filter.
With no other preference parameters, same-PDS actors rank first within each exact/ordinary
category. preference=pds_first makes this explicit. For a finite nonnegative score boost,
use preference=boost&boost=<decimal>; boost alone also selects boost mode. Exact eligible
handles retain priority. A boost is rounded to f32; supplying pds_first with boost is invalid.
Preference/boost parameters without prefer_pds, unknown modes, malformed limits and invalid boosts return 400.
The preference is part of the edge cache key. If the engine cannot apply it, the request
returns 503 PdsScopeUnavailable, never silently unpreferred results.
Unknown source PDS cannot match either a hard filter or a preference.
Backend query rejection is 400; unavailable, stale or invalid backend responses are 503,
not successful empty results. Canonical and compatibility endpoint bodies remain equal.

## sign-in handle picker

call search as the person types (wait ~150 ms after the last keystroke), show the matches,
and start OAuth with the handle they pick. still accept free text: a brand-new account or
handle can take a moment to appear. the OAuth client resolves the PDS from the handle.

## bluesky-compatible alias

GET https://typeahead.waow.tech/xrpc/app.bsky.actor.searchActorsTypeahead?q=<prefix>&limit=10

identical behavior and response. exists so switching from bluesky's appview is a base-URL swap;
kept indefinitely. new integrations should prefer the canonical endpoint.

## architecture

Two slots each follow the network themselves: the relay's firehose, the PLC directory and
the moderation labeler. Each keeps every account in a store on its own disk and feeds a
Tantivy index on the same machine. One slot serves search and the other stands by, ready
to take over. The public Worker handles caching and API responses, and reads profiles from
the serving slot.

## etiquette

- smoke tests should set X-Client: smoke-testing. They remain in operational totals
  but are excluded from public app/adoption counts.
- scripts should send a descriptive User-Agent (e.g. typeahead-community-smoke/1.0).
  Cloudflare can reject default library user agents with 403/error 1010 before the API.
- rate limit: 60 req/min per IP; over it, 429 {"error":"RateLimitExceeded"} with a
  Retry-After header in seconds. responses are edge-cached for 60s.
- server-side callers: set an X-Client header (ideally your domain, e.g. "my-app.example.com")
  so your app is attributed on https://typeahead.waow.tech/stats. browsers are attributed by
  Origin; leave X-Client out there, since a custom header adds a CORS preflight request.

## profiles

GET https://typeahead.waow.tech/xrpc/app.bsky.actor.getProfiles?actors=<did-or-handle>&actors=...   (max 25)
GET https://typeahead.waow.tech/xrpc/app.bsky.actor.getProfile?actor=<did-or-handle>

a profile-card subset of app.bsky.actor.defs#profileViewDetailed: did, handle, displayName,
description, avatar, banner, followersCount, followsCount, postsCount, associated, labels,
createdAt, indexedAt. counts are sourced from the bluesky appview by the enrichment path and
are omitted (not zero) until that path has seen the actor. no viewer state, verification, or
status — those need the caller's graph, which typeahead does not hold. edge-cached 5 minutes.

both endpoints also return an optional pds field with the HTTPS origin from the last
indexed identity, including Bluesky hosts and accounts without avatars. it can lag a
migration. a missing or invalid origin is omitted and tells you nothing about the host.

## other endpoints

- POST https://typeahead.waow.tech/request-indexing?handle=<handle-or-did> — surface an account
  that predates the index. rate limited. Requires authority DID-document and reverse
  handle verification; unverified claims return 422.
- https://typeahead.waow.tech/docs — API quickstart and reference (html)
- https://typeahead.waow.tech/stats — index health, latency, traffic (html)

source: https://tangled.org/zzstoatzz.io/typeahead
contact: @zzstoatzz.io on bluesky
`;
}

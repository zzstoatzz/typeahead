# Unverified handles carried in from the bootstrap (2026-12-06)

Status: investigation. Nothing has been changed in production.

## What was reported

A typeahead for `christian.bsky.so` showed `christian.bsky.social` twice and
`illo.christian.bsky.social`, which resolves to nothing.

## What the bad rows are

PLC spam. Each DID was made by one PLC operation (June 2026) whose
`alsoKnownAs` claims a short `*.bsky.social` handle, either someone else's
(`christian.bsky.social`) or a lorem-ipsum label under it
(`illo.christian.bsky.social`), followed by junk strings. They point at
`morel.us-east.host.bsky.network`; the appview does not know them
(`getProfiles` returns nothing).

| DID | stored handle | the handle resolves to |
| --- | --- | --- |
| did:plc:qqtec4m24agio7lgr23szqwk | christian.bsky.social | itself (the real account) |
| did:plc:ujkz6p5u75sj4squgldqzm55 | christian.bsky.social | did:plc:qqtec… |
| did:plc:6cj76ds2ungow5k5qgrgnjfo | illo.christian.bsky.social | nothing |

In the index every bad row has no display name, avatar, PDS or `created_at`, and
`updated_at` 1794471943 (2026-11-12 08:25 UTC, the slots' bootstrap).

## Why they got in

The slot's own write path is correct: `identity.zig` verifies the handle both
ways and `handle_policy.admitted` drops anything unverified. These rows never
went through it. The stores were loaded from the old system's bundle, whose
handles came from PLC `alsoKnownAs` without verification. The one-time
handle repair (2026-11-10/11) re-resolved only holders of `handle.invalid`, and
the history doc says it did not cover a wrong but valid-looking handle. A DID
that never acts again produces no `#identity` or PLC event, so it is never
re-resolved.

## Scale

Measured against prod on 2026-12-06 with
`public.api.bsky.app/…/resolveHandle` as the check (top 10 per query):

| queries | results | handle does not resolve to the DID |
| --- | --- | --- |
| 30 bare first names (`christian`, `john`, …) | 300 | 0 |
| 10 `<name>.bsky.so` | 29 | 23 |

Bare names were clean, likely because accounts with no profile rank below real
ones. Typing a handle is
not: for `mike`, `sarah`, `emma`, `david` and `anna`, a spam DID was rank 0 for
`<name>.bsky.so`, above the real owner. The absolute count is unknown. It is
bounded by live actors with `identity_resolved_at == 0`, which only a walk of the
store can count.

## Fix

1. **Identity sweep (fixes existing rows).** A one-time owner pass, shaped like
   the dormant sweep: walk the actors, queue identity resolution for every live
   actor whose `identity_resolved_at` is 0, and count first. Unverified handles
   become `handle.invalid` after the retry stages and drop out of search.
   Throttle it on the due identity queue the way the handle repair was. Run it on
   the standby, then flip. Its cost is one DID resolution plus one handle check
   for each matched actor, so the counting pass decides how fast it can run.
2. **Serve only resolved handles (prevention).** Have the index exclude a
   handle whose `identity_resolved_at` is 0, as it excludes `handle.invalid`.
   That changes the index format, so it needs its own plan. After step 1 it
   should only hide accounts that are waiting for their first resolution.
3. **Optional: remove the spam.** The dormant sweep's criteria (no profile, no
   counts) match these rows. A window that covers the bootstrap stamp removes
   them outright, but it would also remove every empty real account from
   before the rewrite.

Regression test: an actor loaded with a handle and `identity_resolved_at = 0`
is queued by the sweep, and is not served while it waits (once step 2 lands).

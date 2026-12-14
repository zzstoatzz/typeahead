# What breaks first as typeahead grows (2026-12-14)

The question: traffic and network volume each grow tenfold a week. What fails
at each step, and what is ready for it. Eight such weeks is a factor of 10^8,
more than the network has accounts, so this stops at the step where the design
itself has to change.

Readings are from 2026-12-14, 08:00 to 08:36 UTC. "Estimate" marks arithmetic
from them.

## Where it stands

| | now | source |
| --- | --- | --- |
| searches | 12,000 to 30,000 a day, peak 5.6 a second | `typeahead-stats` |
| answered from the Worker's cache | about 7% | `typeahead-stats` |
| relay events | about 280 a second | `/health` on both slots |
| accounts | 14.2M | engine `/health` |
| slot disk | 17.1 GB (A), 19.7 GB (B) of 40 GB | `df` |
| slot CPU | 0.25 of a core sustained, with a balance for bursts | Fly metrics |

## What a search costs

Standby B, its own origin, 08:27:43 to 08:35:51 UTC. 1,000 sampled production
queries, repeated, so everything after the first 200 s ran warm.

| load | searches | refused | engine p50 / p95 / p99 ms | client p99 ms | engine CPU per search |
| --- | --- | --- | --- | --- | --- |
| 5 a second, 400 s | 2,000 | 0 | 3.7 / 26.0 / 83.8 | 156 | 3.7 ms |
| 1 client, 20 s | 450 (22.5/s) | 0 | 2.1 / 6.1 / 22.5 | 85 | 3.1 ms |
| 2 clients, 20 s | 825 (41.2/s) | 0 | 2.1 / 5.6 / 11.8 | 116 | 2.9 ms |
| 4 clients, 20 s | 1,775 (88.4/s) | 0 | 2.2 / 6.4 / 11.7 | 80 | 2.8 ms |
| 8 clients, 20 s | 3,369 (168.1/s) | 0 | 2.5 / 8.0 / 14.2 | 82 | 2.8 ms |

8 clients did not find the limit. Engine CPU is the tokio threads' ticks over
the load; the 5-a-second row has the idle rate subtracted.

## What the network costs

The store used 11 to 12% of a core on each slot over 60 s:

| part | share of a core | grows with |
| --- | --- | --- |
| identity lookups | about 7% | account changes; Bluesky's key rewrite is nearly all of it now |
| relay reader and store writer | about 4% | relay events |
| the rest | about 1% | |

The thread roles are inferred from their number and their even load, not read.

Each account change was looked up twice: all 63 held accounts among 289 fresh
PLC operations were resolved within 3 s of the operation and again about 20 s
later.

## The steps

| growth | what fails first | why |
| --- | --- | --- |
| search x10 | nothing | peak 56 a second is a third of what 8 clients drew, and the average is 1 to 4 |
| relay volume x4 to x5 | slot CPU | estimate: 4% of a core grows to about 17%, which with lookups spends the 25%. Assumes cost per event stays flat |
| accounts x2 | slot disk | estimate: 40 GB holds about twice today's accounts |
| search x100 | slot CPU, at the average as well as the peak | estimate: about 40 searches a second is sustainable beside the store; x100 averages 14 to 35 and peaks at 560 |
| search x100 | log spend | see below |
| search x1000 | one slot serving everything | no shared-CPU machine answers thousands of searches a second; several slots must serve at once |

Relay volume is the nearest limit, not search. Passing it does not stop
search at once: the slot spends its balance, is throttled, the index falls
behind, and past 120 s of lag `/ready` refuses.

The cache does not save the later steps. Repeats are rare enough that a model
fitted to today's queries still sends about 80% of them to the engine at
x1000.

## Logs and traces

In 24 hours Logfire received about 52,000 typeahead records, at 5% of traces.
About 17,000 of those are the route refresh alarm and do not grow with
searches.

Console logs are kept for every request, and they hold the errors that a
sampled trace can miss. From 23 requests read with `wrangler tail` an
invocation is about 2.5 KB. Estimate, at 10 KB a search with its traces:

| searches | Cloudflare ingestion a month | cost above the allowance |
| --- | --- | --- |
| today | 4 to 9 GB | none |
| x10 | 36 to 90 GB | $0 to $11 |
| x100 | 360 to 900 GB | $85 to $232 |

The rates are [Cloudflare's](https://developers.cloudflare.com/observability/pricing/)
from 2026-12-01: 50 GB included, then $0.25 a GB, plus storage at $0.10 per
GB-month over 10. The allowance is shared by the whole account, and the size of
a stored event was not read from a bill.

No sampling change is worth making now. Head sampling drops errors with
everything else, so at x10 the change is to log one in N successful searches
in the Worker and every one that fails, and to turn the invocation logs off.

## What is ready

| step | action | state |
| --- | --- | --- |
| any | statistics writes are one batch per isolate per 10 s, not three per search | live since 08:19 UTC, `19dfacb` |
| relay x4 | skip the second lookup of each change | on branch `standby/plc-already-read`, not deployed |
| relay x4 | measure CPU per event during a standby's catch-up after a restart, which is a real run at several times the live rate | to do at the next standby deploy |
| relay x10 | a machine with more sustained CPU, or less work per event | adds spend or needs a design choice |
| accounts x2 | `fly volumes extend` | [procedure](../operating.md#resize), works on a running machine, adds $0.15 a GB |
| search x10 | log a sample of successes and every failure | not written |
| search x100 | both slots serve, then more of them | a change to the route record and its admission |

## When to act

- Relay events stay above 600 a second for an hour, or a slot's CPU balance
  falls for a day: start the relay x10 row.
- A slot's volume passes 28 GB: extend both.
- Searches pass 10 a second averaged over an hour: start both x10 and x100
  rows for search.

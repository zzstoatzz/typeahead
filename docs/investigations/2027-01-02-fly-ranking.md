# Fly reader comparison, 2027-01-02

Keep the change on the experiment branch for now. It improves capacity,
but the browser test found little difference at the current index size.

## Design

The candidate is commit 048b2a4. The baseline is commit 629a563 compiled with the same toolchain as the
candidate. The candidate adapts the [reader](../../services/tantivy/README.md#experimental-segment-rank-merge)
to live segment replacement. The large synthetic prototype derived a single
ordinal order across a fixed index. Here the heap compares the original
rank strings and reuses them by immutable segment and document ID. This
avoids rebuilding a global ordering on each commit. The comparison also
includes sparse prefix execution, static exclusions and profile reuse.
Individual contributions have not been isolated.

We restored a standby volume snapshot in an isolated Fly app in IAD.
Both readers ran on the same four shared CPUs and 2 GiB of RAM, with
independent metadata over identical immutable files. The index contained
15,121,023 actors (15,020,204 searchable) across five segments. The readers
used global merge and the slot's segment warming settings. Wall time was
frozen at the snapshot watermark for consistent policy and expiry checks.
Monotonic time ran normally. There was no live store or write load.

## Direct reader

We generated searches from profiles in the snapshot using the observed
query length, dot and limit distribution. Each pair ran in randomized
order on loopback. Times include the full HTTP response. Both arms share
the OS page cache. The driver paced pairs without queuing when a request
took longer than the interval.

| Searches at up to 20 pairs/s | Pairs | Stock median / p95 (ms) | Candidate median / p95 (ms) |
| --- | ---: | ---: | ---: |
| All | 1,500 | 9.38 / 13.42 | 1.40 / 6.00 |
| Up to three characters | 220 | 2.28 / 6.75 | 2.00 / 6.29 |
| Longer | 1,280 | 9.63 / 13.88 | 1.26 / 5.82 |

Every ordered public actor array matched. No HTTP failures. Overall p99
fell from 31.32 to 20.92 ms, but the maximum rose from 64.58 to 221.33 ms.
The first run did not capture per-request disk reads.

A second sample used 240 pairs at four pairs/s and a different seed.
Every ordered result matched with zero failures. Stock and candidate used
8.83 and 2.75 CPU ms/search respectively (process user and system ticks
over the measured interval). Median / p95 fell from 10.55 / 15.62 to
2.00 / 13.03 ms. Sample p99 rose from 23.26 to 45.51 ms. All four calls
over 40 ms, including three on the candidate, recorded 0.72–1.71 MB of
process disk reads. This cannot explain the earlier 221 ms outlier with
certainty.

A final run alternated the first reader for 1,000 pairs at up to 12 pairs/s.
All matched without failures. All seven calls over 40 ms ran first and
had disk reads. The first arm differed by query, so the first-reader
percentiles compare two subsets. CPU fell from 8.10 to 2.09 ms/search.

| Order | Pairs | Stock median / p95 / p99 (ms) | Candidate median / p95 / p99 (ms) |
| --- | ---: | ---: | ---: |
| Stock first | 500 | 10.09 / 15.79 / 32.11 | 1.10 / 2.79 / 4.10 |
| Candidate first | 500 | 8.48 / 11.11 / 13.27 | 2.10 / 10.05 / 31.91 |
| Combined | 1,000 | 9.42 / 13.43 / 24.35 | 1.56 / 6.08 / 20.40 |

The candidate saved CPU and median time even when it ran first. The
first-reader p99 was essentially tied. The candidate maximum was 139 ms
versus 59 ms for stock. This leaves cold reads as a source of variance.
The full test-tantivy suite passed, as did bench-ranking and a quick
bench-search on both isolated readers.

## Browser

Chromium at 390 × 844 loaded the production homepage HTML. A private Fly
tunnel forwarded each search to the selected reader. This measures the
page's own input timer, network, reader and rendering through the first
animation frame with results. It excludes avatars, the Cloudflare Worker,
its cache, and production traffic. The tunnel itself contributes latency.
We alternated which arm went first across 36 typed queries at 100 or
225 ms between characters and compared visible names and handles.

During startup, both readers warmed the same files concurrently. Stock
returned two 503s and the other 34 pairs matched. Both arms had requests
over one second. Whichever reader ran first could pay the disk cost.
This trial cannot attribute a cold-start difference to either reader.

After warmup all 36 pairs matched without errors. Stock median / p95 was
332 / 400 ms and candidate was 338.5 / 385 ms. The median of the paired
savings was 1.5 ms (20 wins). The two medians describe different queries.
The small sample does not establish a perceptible improvement.

## Separate input timer test

Both arms used the candidate. The only page change in the second arm was
replacing the input event's 200 ms wait with 120 ms. We typed the same
36 queries in pairs with 90, 150 or 240 ms between characters, alternating
arm order. The median paired saving was 81 ms, with 34 wins and all final
results matching. Median / p95 went from 321 / 419 to 255 / 321 ms.

| Inter-key delay | Requests at 200 ms | Requests at 120 ms |
| --- | ---: | ---: |
| 90 ms | 12 | 12 |
| 150 ms | 12 | 68 |
| 240 ms | 61 | 61 |
| Total | 85 | 141 |

This counts browser requests, including ones later cancelled. The extra 56
came entirely from the middle cadence. Actual traffic depends on typing
speed and cache hits. This is a homepage experiment. Other API clients
control their own input timers. Neither the timer nor production routing
changed.

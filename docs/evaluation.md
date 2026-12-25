# Actor-search evaluation

`/eval` compares typeahead, Bluesky and Tern. The website reads saved snapshots;
it never starts collection.

The page is one column of open sections, in the order a reader asks. The headline
and the line under it are written from the selected run's own figures: who answers
fastest, where typeahead comes, and which part of the score separates the services.
Then come the scores, every timing as a dot on one scale, agreement with the other
two, the first account each service returned for every test query, the profile
details that come with an account, typeahead's own time, the editable weights and the
method. Long tables sit behind a disclosure, and `?view=` opens one of them. The
charts are server-rendered HTML and need no script; the script adds the readout
under a pointer, and the tables hold the same values. Typeahead is teal, Bluesky blue
and Tern amber throughout.

Initially deployed unlisted on 2026-11-16 at [typeahead.waow.tech/eval](https://typeahead.waow.tech/eval)
from commit `2e41970`, Worker version `aaf2ce60-05f9-4e56-97b6-9397d0f6d89c`.
The initial run is imported. The live [run download](https://typeahead.waow.tech/eval/data.json?run=2026-11-16T07%3A25%3A35.153Z)
was verified equal to the retained seed, with all 80 observations. API and image
smoke checks passed; optional admin CRUD checks were not run without an admin
secret. Navigation is unchanged and the page has `noindex`. No slot, transport,
route or collection schedule was changed.

The timing disclosure and header preservation were deployed on 2026-11-16
from `7ae5d20`: public Worker `87c195f6-5664-4052-9952-f618135ee333`,
transport `53744bc8-4569-4f7b-9f32-c59e272e40ab`.
The [rollout evidence](investigations/2026-11-16-seek/timing-rollout.json)
records the live headers, unchanged 80-observation archive and verification.
Public API and image smoke checks passed; optional admin checks remained
unavailable without a secret. Phone and desktop views were checked in both
themes, and live cache hits were verified to omit historical engine timers.
No slot, route, placement or collection schedule changed.

## Retained history

The initial 2026-11-16 run is in
[`data/eval/runs/2026-11-16T07-25-35.153Z.json`](../data/eval/runs/2026-11-16T07-25-35.153Z.json):
80 measured responses, 40 per provider. Its observations are unchanged from the
original local report. The location label is generalized to `local laptop`, and
the query manifest is included. It is measured data, not a generated fixture.
The seed is deliberately outside the ignored `.eval/` directory so rollout can
import it into an empty store.

The portable runner retains new runs as immutable JSON files under `.eval/runs/`. Set
`EVAL_DATA_DIR` to a persistent volume on another host. `EVAL_LOCATION` labels
that runner's network location; use a distinct label when moving it. The preview
combines the seed and retained runs. The selector keeps locations and runs
separate; it does not blend laptop and cloud latency.

```sh
just eval-serve                      # http://127.0.0.1:18790/eval
just eval-import /path/to/run.json    # validate and retain an existing run
just eval-publish                    # prepare and verify local snapshots
just eval-upload-local               # exercise the importer against local Worker KV
```

Imports are idempotent. A different report with the same run ID is rejected.
Completed and stopped partial runs are archived. If the collector is killed,
its latest checkpoint is recovered into the archive on the next invocation.
The JSONL request ledger remains the source for reserved attempts and backoff.
Keep the entire data directory, including the ledger, when moving a runner.

## Speed from home connections

Corpus v3 takes the scored response times from home connections, not from the
collector. The collector runs on Cloudflare, as our public Worker does, so its
own times favor us. On 2026-11-16 the same twenty queries, asked 32 minutes
apart, had these medians:

| runner | Typeahead | Bluesky |
| --- | ---: | ---: |
| laptop, 18:09 UTC | 148 ms | 80 ms |
| Cloudflare Worker, 18:41 UTC | 84 ms | 114 ms |

[Globalping](https://globalping.io) runs the timings on probes that volunteers
host. We ask for US probes on Comcast, AT&T, Charter and Verizon in turn.
Bluesky's public API and Tern are both behind bunny.net, and we are behind
Cloudflare. Pings on 2026-12-22 from 16 consumer and hosting networks reached
all three edges within a few milliseconds of each other, except in São Paulo,
where Bluesky's took 115 ms.

A run takes ten queries that no earlier run has asked (`speedQueries` in
`src/eval/speed.ts`). One probe asks each service twice in a row, then the next.
The first ask is one a CDN is unlikely to have saved; the repeat is one it may
have. In the run of 2026-12-21 23:32 UTC, Tern took a median 13 ms on the 18
answers its CDN had and 215 ms on the 22 it did not, so a fixed test set asked
every day measures mostly what our own previous run left in the cache.

- **Time.** First byte plus download, on a connection that is already open. DNS,
  TCP and TLS setup are saved as `connectMs` and not scored.
- **Week.** The page and the score use the timings of the seven days that end
  with the selected run. Each run stores only its own.
- **Matching.** A question counts only when all three services answered or
  failed it from the same probe. A probe that drops out removes the question for
  all three, and so does an answer of ours that came from Bluesky.
- **Limits.** Globalping sets the `User-Agent`, so these requests identify
  themselves by `X-Client: bench` alone. It cuts bodies at 10,000 characters, so
  they are timed and not read. A service that blocks Globalping would count as
  failing; check `status` in the run before believing a sudden drop.

The collector needs a Globalping token, free with an account, as the secret
`GLOBALPING_TOKEN`:

```sh
bunx wrangler secret put GLOBALPING_TOKEN --name typeahead-eval-collector
```

Without it a run logs `eval_speed_skipped`, collects answers, and its page
leaves speed and the total unscored. The portable Bun runner collects answers
only.

## Scheduled production runner

`typeahead-eval-collector` runs as a separate Cloudflare Worker with no HTTP
route. Its cron checks every 15 minutes. A single Durable Object keeps the
active run and request reservations in SQLite, and schedules one alarm per
request. It uses the same sampling, corpus, quotas, backoff and snapshot
format as the Bun runner. The public Worker only reads the published snapshots
from KV.

Cloud runs display `Cloudflare Workers` as their runner label. The original
cloud snapshot's `ENAM placement hint` suffix is normalized for display because
it describes a placement preference rather than a measured execution location.

An operator-requested full run can set a new `EVAL_MANUAL_RUN` identifier on
the collector deployment. Each identifier is consumed once in durable state.
It bypasses daily eligibility and permits up to 80 attempts per provider in
the rolling window for this run, including the preceding run. Request spacing
and upstream cooldowns still apply. Ordinary scheduled runs retain the 48-attempt
budget. Remove the variable after the requested run has completed and verified.

The requested cloud run on 2026-11-16 started at 18:41:19 UTC and published
80 successful observations, 40 per provider, with a minimum observed gap of
5,000 ms. Collector version `2ace934a-e247-4b46-9b16-87da8761ad62` logged
`eval_published` and `eval_visible`. Public readback confirmed that the default
page selected the Cloudflare run and retained both laptop runs. Its report hash
is `e07080188f0c1a0f8896167f2b074d52bdf070e894bd4c92742cb3c4cd557871`.
Median elapsed times were 84 ms for Typeahead and 114 ms for Bluesky from this
runner. These locations have separate observations. The one-time request is
removed and the normal 15-minute trigger restored after completion.

The latest archived run sets the initial 24-hour gate. A reservation is written
before each request. If the runner restarts with an unresolved reservation,
it archives the partial run and leaves that attempt pending. Retrying publication
or public verification does not send more search requests. The publisher logs
`eval_published` after KV readback and `eval_visible` after both the public JSON
and the default page show the run. A failed readback leaves the checkpoint
available for an alarm retry or the next cron.

On 2026-11-16, commit `05168f8` was deployed as collector version
`6d2daa2b-85dc-49d5-9af0-472a104a1001`. Cloudflare readback confirmed the
15-minute trigger and disabled public and preview subdomains. The live page
and JSON still agreed with the 80-observation seed. The first eligible cron
tick was scheduled for 07:32 UTC on 2026-11-17. A local workerd check verified
Durable Object alarm execution, 429 backoff and KV publication against a
fixture. The production run remained pending at rollout.

Deploy the collector independently after publishing the code:

```sh
just deploy-eval-collector
```

To pause collection, set `triggers.crons` to `[]` in the collector configuration
and deploy. Allow any active run to finish through its already scheduled alarms.

For self-hosting, use the same portable Bun entry points:

```sh
just eval-collect       # a finite manual run, subject to the persistent budget
just eval-tick          # one scheduled tick, with local snapshots
just eval-tick-remote   # one scheduled tick, with publication to Cloudflare KV
```

Run one publisher per KV namespace. If moving production collection to a host,
pause and drain the Cloudflare collector first and import the retained reports
before starting the host's schedule. Use one persistent data directory for both
manual and scheduled collection. After an interruption, verify the recorded
lock owner exited before removing a local lock. Keep its request ledger.

## Rollout import

After the code is published, seed production before deploying the page:

```sh
just eval-upload-remote
just deploy-worker
```

The uploader uses the same KV namespace as [cloudflare.config.ts](../cloudflare.config.ts)
and the installed `cf` KV commands.
It writes each content-addressed `evaluation:run:<sha256>` snapshot, reads it
back, then updates `evaluation:index:v1`. It merges existing run entries rather
than replacing history with just the local files. Re-importing identical runs
makes no writes. A snapshot upload failure leaves the old index intact.

The read path loads the bounded index and one selected snapshot, validates its
checksum and schema, and renders it. Unknown run IDs return 404; corrupt or
missing indexed snapshots fail visibly. The selector lists the latest 365 runs;
older raw files and KV snapshots remain retained. Back up the data directory;
there is no automatic raw-data deletion. KV propagation can delay visibility
across locations, so check `/eval` and download the initial run after rollout.
The initial production import was verified on 2026-11-16; subsequent imports
use the same idempotent path.

## Where time goes

`/eval#timing` shows a duration breakdown. Select an individual
request or the whole-run arithmetic mean. The outer stack partitions elapsed
time into outside-Worker, cache lookup, backend round trip, remaining Worker
time and unattributed time. Nested
transport and engine intervals overlap and are shown separately, with their
own coverage counts. Missing measurements are unknown, not zero. This view
does not change scores or the immutable observations.

This is a duration chart, not a chronological waterfall: the initial archive
does not contain all interval start times. CPU flame graphs would answer a
different question; these intervals include network and asynchronous waiting.
The collector measures through the full response body. The transport's
`transport_total` covers validation and fetch through accepted response headers,
and `transport_origin_headers` covers the selected Fly fetch through headers.
`engine` preserves the engine's own `search` timer. `transport_hint_wait` and
`transport_origin_start` retain offsets for deeper analysis. Public cache hits
replace these timings with current hit timings rather than replaying the
cached request's engine cost. Future runs already archive the complete header.

For the initial run, a separate
[log-evidence file](../data/eval/timing-evidence/2026-11-16T07-25-35.153Z.json)
recovers route and Fly-fetch durations for all 40 typeahead requests from
existing `search_response_timing` events. Each event was uniquely matched by
Cloudflare request ID and verified against query, timestamp and backend
duration. Runtime joins also require the original run, observation ID and
elapsed time. No benchmark was repeated and no engine timings from separate
probes were substituted. The page links the evidence and unchanged raw run.

## Score definition

`service-v2` defaults to the weights below. It differs from `service-v1`, which
still applies to runs before corpus v3, in where speed comes from: the mean of
first-ask and repeat-ask points from home connections, not the collector's times.

| dimension | weight | points |
| --- | ---: | --- |
| response speed | 40 | 100 at ≤100 ms, 0 at ≥1,000 ms; `100 × log10(1000 / ms)` between |
| successful answers | 40 | 100 for a valid answer, including empty results; 0 for failure |
| exact-handle rank | 20 | 100 if the requested exact handle is first; 0 otherwise |

Weights normalize to 100%; they are editable and preserved in the URL. Each
query has equal weight within its dimension, after averaging its passes.
Only completed provider pairs participate. Failed responses score zero for
speed and successful answers, and zero for an applicable exact-handle check.
Unmatched, pending and Bluesky-fallback pairs are excluded and counted visibly.
If a weighted dimension has no evidence, the aggregate is unscored instead of
silently redistributing weight. All-zero weights also produce no score.

This is an explicitly weighted service benchmark, not a relevance score.
Agreement with the other services is measured separately, below; extra returned
accounts and profile decoration do not earn points. Score definitions are versioned independently from raw reports; changing
weights requires no recollection.

## Relevance

`relevance-v1` compares our answers with Bluesky's and with Tern's, by DID:

- the share of their accounts (at most ten) that are also in our answer
- how often their first account is in our first three

Each query counts once, after averaging its passes. Failed and fallback answers
are left out, and so is a query the other service answers with nobody; an empty
answer of ours counts as zero. The relevance figure is the mean of both measures
against both services, from 0 to 100. It does not change the score.

It measures agreement, not which answer is better. The page shows Tern against
Bluesky beside it: those two disagree as well, so 100 is not the target.

The trend uses only the first twenty queries, which every run has asked, so the
larger test set does not move it. It skips runs that did not complete them.
Each run's figure is kept in the index. Publishing a run computes it for entries
that lack it or hold another version, from the saved snapshots, so
changing the definition needs no new requests. The trend therefore appears
after the first publication by a collector that has this code.

Over the 33 complete three-provider runs saved from 2026-11-16 to 2026-12-19
it went from 68 to 72, while Tern against Bluesky went from 71 to 73.

## Sampling and limits

The versioned corpus in `src/eval/model.ts` is `actor-search-v3`: the twenty
queries of v1 (the eleven canonical ones from `scripts/bench.py`, plus exact
handles, multiword names, Unicode and short prefixes), asked once with `limit=10`
for their answers. The other 20 requests per provider go to the speed questions
above, so a run still sends 40 per provider, 120 total. Every report snapshots its
query manifest. Provider order rotates. v1 asked the twenty queries twice, and v2
(2026-12-20 and 21) asked them once with twenty more; response times of the three
versions are not comparable.
The endpoints are:

- `https://typeahead.waow.tech/xrpc/tech.waow.typeahead.searchActors`
- `https://public.api.bsky.app/xrpc/app.bsky.actor.searchActorsTypeahead`
- `https://typeahead.cove.town/xrpc/town.cove.actor.searchActorsTypeahead`

There is at least a five-second global gap after each response. The persistent
budget is 48 attempts per provider per rolling 24 hours, including failed and
unfinished attempts. A 429 or exhausted quota imposes at least one hour of
backoff, extended by `Retry-After` or `ratelimit-reset`; server and network errors
impose at least five minutes. The run stops on those signals, without retries
or catch-up bursts. Requests have a ten-second timeout and a one-MiB body limit.

The collector's own requests identify this project and send `X-Client: bench`: they count in our
operational requests but not app-adoption statistics. The public cached Bluesky
host follows its [public-client guidance](https://bsky.network/docs/rate-limits/).
Our budget is a conservative local policy, not a published upstream quota.

Timing measures fetch start through the full body, excluding JSON validation.
It includes the runner's network and connection costs and CDN behavior. A second
pass is not guaranteed warm. Cache state is reported from headers; unknown is
not a miss. Median, mean and nearest-rank p90 summaries use successful responses.
The curated sample cannot establish a latency SLO, throughput or global latency.

Agreement is DID intersection / union; two empty lists have no score. First-result
agreement uses nonempty pairs. Profile-field percentages count actor appearances,
including repeats; avatar URLs are not fetched. These endpoints do not establish
comparable corpus totals, traffic volume, moderation coverage or identity freshness.

The [November 16 latency and Seek investigation](investigations/2026-11-16-seek.md)
decomposes the initial saved run and compares the serving and index designs.
Its additional diagnostic reads are separate from the scored eval dataset.
The [cloud-run tail investigation](investigations/2026-11-16-tail.md) matches a
slow request to Worker spans and correlates the backend stalls with historical
Fly I/O metrics and the serving slot's corpus scan. It also records the prefix
ranking feedback from the aka.dad thread.

## Actor-field coverage

New reports preserve labels, verification state and account creation date, in
addition to display names and avatar URLs. Reports carry `actorFieldsVersion`
so older snapshots show “not captured” for fields the old collector discarded.
Coverage counts returned actor appearances. A present empty labels array is
distinct from a missing field. A returned unverified state is distinct from
missing verification data. These are response-coverage metrics, with separate
nonempty-label and verified-account counts. They do not establish metadata
accuracy or freshness and do not change the service-v1 score.

New reports list their provider manifest. Historical two-provider snapshots
retain their original score. Three-provider scores use completed matched cases
across all three providers, including failures as zero. Tern uses the same
query set, request spacing and backoff policy as the other providers.

The first three-provider cloud run on 2026-11-16 started at 19:30:17 UTC
([saved report](https://typeahead.waow.tech/eval/data.json?run=2026-11-16T19%3A30%3A17.911Z)).
Collector version `cae59bfc-5454-4e07-ab5d-9f383042c6f8` collected 120 successful
responses, 40 per provider, with a minimum 5,000 ms gap. Public JSON and the
default page both selected that run. The
[readback](investigations/2026-11-16-tern-eval.json) retains its hash and summaries.
Labels were present on every returned actor appearance. Verification objects
were present on 0% of Typeahead appearances, 37.4% of Bluesky appearances and
2.4% of Tern appearances. Creation dates were present on 98%, 98.6% and 99.4%,
respectively. Providers returned different accounts; these percentages compare
response coverage, not completeness for an identical set of accounts.
Median elapsed times were 68 ms, 116 ms and 145 ms, respectively; Typeahead's
557 ms p90 was worse than Bluesky's 156 ms and Tern's 234 ms. The faster median
does not resolve the tail. The temporary operator request is removed and the
15-minute trigger restored after public verification.

Final rollout from `60f3542` deployed public Worker
`4700bc4f-cc8b-4d07-8232-2b75f25155ae` and collector
`fac59077-3ffa-497b-82c4-f7d716a53a47`. Cloudflare readback confirmed
`2,17,32,47 * * * *`, no operator-request variable, and disabled public and
preview subdomains. The trigger checks eligibility; normal collection is one
40-request run per provider per day, within the 48-attempt rolling budget.
The collector logged `eval_published` and `eval_visible` for all 120 observations.
All 245 Worker tests, 77 Python tests and four deployment dry runs passed;
public API and image smoke checks passed after deployment. Live desktop and
390-pixel phone views showed all three providers and metadata coverage.
README review confirmed its evaluation overview matches the final behavior;
no additional README change was needed.

The compact method disclosure and amber Tern palette shipped on 2026-11-16
from `f409569`, public Worker `d2d721b0-2e29-463b-8ded-e6dd8dd83fc0`.
All 246 Worker tests and 77 Python tests passed, along with type checking,
lint and deployment smoke checks. Phone and desktop previews were checked
in both themes, and the deployed disclosure was opened and checked. The
collector, schedule, saved observations and backend were unchanged. README's
existing evaluation overview remains accurate and needed no further change.

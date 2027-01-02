# Operating typeahead

Procedures for the running system. [How it works](how-it-works.md) explains the
parts; read it first.

## Search canary

For an operator-only comparison while the public switch is off, use a
short-lived random 32-byte token encoded in lowercase hex. Write only
the SHA-256 hex digest of its ASCII encoding to the separate KV key
`search-probe-v1` with an expiration. Send `X-Client: typeahead-ops` and
`Authorization: TypeaheadProbe <token>` only to the canonical search API.
Use a private pipe for the header. Never log it. Delete the key after the
run and allow for propagation. A stale or absent credential cannot opt in.
The trial still requires the normal quota, cache miss, policy match, origin
acknowledgements and deadline. Its event is `search_probe_v1`.
The response's Server-Timing gives the KV lookup, concurrent D1 and
origin header waits, gateway work and body read in milliseconds. The gateway
duration is part of the header wait. Missing stages at timeout are incomplete,
not zero. Compare total client time including Fly fallback.

The public Worker samples each origin search independently after cache lookup.
Both aliases qualify. Only the value `hel-1` at KV key `search-canary-v1`
enables the trial. The fraction is fixed at 5%. To stop, put `off` at that
key in the public KV namespace. Allow for KV propagation and verify that
`search_canary_v1` logs show only Fly. No scheduled promotion.
For an immediate origin veto, restore the previous preview gateway without
the canary response header. Keep both Fly slots serving their usual roles.

Only validated query parameters are sent to the Helsinki preview. A
500 ms deadline covers the switch, D1 check and preview request. On
failure the original Fly path still runs. The preview cannot fill the
shared cache. Writes, profiles and administrative routes stay unchanged.
A policy edit or database restore on either side invalidates the pinned
comparison. Compare policy rows and slot adoption again before updating
the paired generation and revision pins. Never advance a pin on faith.

Compare `search_canary_v1` by arm, region, length_group and scoped within
the same interval. Use search_ms including fallback, attempt_ms for the
first try, result for the reason and status for the user-visible outcome.
Exclude result=off when comparing. A Helsinki failure followed by a Fly
success stays in the Helsinki arm. These times start at the Worker.
No queries, account identifiers or client IPs are in this event.

## What runs

| part | where | name |
| --- | --- | --- |
| public Worker | Cloudflare | `typeahead`, at `typeahead.waow.tech`; hosts the `RouteAuthority` object, the fresh copy of the route record |
| image renderer | Cloudflare | `typeahead-image-renderer`, no public route |
| route record | R2 | `control/search-routing.json` in the `typeahead-index` bucket |
| control database | D1 | `typeahead-control` |
| statistics | D1 and KV | `typeahead-stats`, and the `stats_data` and `request_data` keys |
| two slots | Fly, A in `iad` and B in `ewr` | `typeahead-slot-a` and `typeahead-slot-b` |

Each slot is one machine with four shared CPUs, 2 GB of memory and a 40 GB
volume at `/data`. One slot serves and the other stands by; the route record
says which. Nothing fails over by itself: every route change is a person
running a command.

Fly is [closing `ewr`](https://fly.io/changelog/2027-region-consolidation/) and
moves what runs there to `iad` from 2027-02-01. It already refuses new volumes
in `ewr`, so slot B's machine and volume cannot be replaced there: rebuild it
in `iad`, beside the old one, and destroy the old one last.

## Look first

All of these only read.

```sh
curl -sS https://typeahead.waow.tech/health/freshness
curl -sS https://typeahead.waow.tech/health/control
curl -sS https://typeahead.waow.tech/slot/route
./scripts/route/slot_route.py standby
just index-status
```

- `/health/freshness` asks the serving slot whether it is ready, how far its
  index is behind its store (`index_lag_s`), and whether a search for a known
  handle finds it (`probe_ok`). `ok: true` and `stale: false` is healthy.
- `/health/control` says whether the control database answers, and its policy
  revision.
- `/route` names the serving slot's origin, build and binary.
- `standby` runs the whole admission on the slot that is not serving. It exits
  0 and prints `"fit": true` when a flip to it would be allowed right now.

Per slot, with `<app>` as `typeahead-slot-a` or `typeahead-slot-b`:

```sh
curl -sS https://<app>.fly.dev/ready
curl -sS https://<app>.fly.dev/index/status
fly checks list -a <app>
fly logs -a <app> --no-tail
fly ssh console -a <app> -C "curl -s localhost:8082/health"
```

The search engine listens on 8080, which is the slot's public port. The store
process listens on 8082 and has no public service, so its `/health` is read
from the machine. [Store health](#store-health) lists what it reports.

To see which slot answered a public search, read the response headers. Change
`limit` if `server-timing` says the answer came from the cache.

```sh
curl -sS -D - -o /dev/null "https://typeahead.waow.tech/xrpc/tech.waow.typeahead.searchActors?q=zzstoatzz.io&limit=7" | grep -i -E '^(x-typeahead|server-timing)'
```

## Upgrade the slots

Both slots run one image, built from a commit on main. To change it: push main,
deploy to the standby, check it, flip the route, then deploy the same commit to
the slot that was serving. The upgrade is not done until `standby` prints
`"same_commit": true`.

`just deploy-slot` picks the commit and records it in the image. While the slots
run different commits it deploys the one the serving slot runs, even when main
has moved on; once they match, the tip of main. It refuses the serving slot, a
standby that is already ahead and waiting for its flip, and a serving slot that
reports no commit or one that is not on main. `--override-commit <commit of main>` deploys another and prints
what it overrode; `--plan` prints the choice and stops. A flip refuses a slot
whose image has no commit, or one that is not on main. A failover does not ask.

1. Find the standby.

   ```sh
   ./scripts/route/slot_route.py standby
   ```

2. Deploy to it, from the repository root.

   ```sh
   just deploy-slot <standby app>
   ```

   The deploy restarts the machine. See [restarts](#restarts-and-warm-up).

3. Read the search engine's hash from the file on the machine. The slot also
   reports a hash about itself; this is the second source.

   ```sh
   fly ssh console -a <standby app> -C "sha256sum /app/typeahead-tantivy"
   ```

4. Wait until the standby is fit with that hash.

   ```sh
   ./scripts/route/slot_route.py standby --binary-sha256 <hash>
   ```

5. Run a [latency round](#restarts-and-warm-up) against the standby's own
   origin and wait for a clean one. Fit is not fast.
6. [Flip the route](#flip-the-route) to it.
7. The same day, bring the other slot, now the standby, to the same commit.

   ```sh
   just deploy-slot <other app>
   ./scripts/route/slot_route.py standby
   ```

   The release is not finished until `standby` prints `"same_commit": true` and
   `"fit": true`. Until then a failover or a rollback goes back to the old code.
   If the new slot has to be given up, flip back and bring the standby to the
   serving slot's commit with `--override-commit`. The images of December 2026
   and before report no commit and cannot be matched: give one of those slots a
   newer commit of main instead. (`same_binary` compares the search engine
   alone, so it says nothing about the store.)

An image that changes `src/moderation.ts` reports a new moderation rules hash.
On its first start the index process reads every document once to count label
coverage under the new rules, about five minutes during which it answers 503
and takes no writes. The new hash can never equal the serving slot's, so name
it in every route command for that upgrade, and the candidate must report
exactly it:

```sh
jq -r .canonical_source_sha256 src/moderation-regexes.json
./scripts/route/slot_route.py standby --binary-sha256 <hash> --rules-sha256 <rules hash>
./scripts/route/slot_route.py cutover --origin https://<app>.fly.dev --binary-sha256 <hash> --rules-sha256 <rules hash> --write
```

Once the other slot runs the same image the two agree again and the flag is
dropped.

An image that changes the normalizer version or the index format cannot be
admitted against a serving slot on the old one. The admission compares both,
and there is no procedure for that case yet.

An image that changes the plan version needs the standby's index rewritten
under the new plan. A slot whose index is on another plan answers not ready,
so deploy the image to the standby, then rewrite its index while it is
stopped. The rewrite reads every stored document, writes it again with the
new keys into a new index beside the old one, merges that to one segment and
puts it in place, keeping the old index as `index.<old plan version>`. It holds
the old index's writer lock throughout and needs room for both indexes on the
volume. `start` stops the standby's processes and launches the rewrite on the
machine; `finish` reports progress until it has ended, then restores the
supervisor:

```sh
uv run --no-project scripts/route/rekey_index.py start --app <standby app> --machine <id>
uv run --no-project scripts/route/rekey_index.py start --app <standby app> --machine <id> --write
uv run --no-project scripts/route/rekey_index.py finish --app <standby app> --machine <id>
```

The bridge's cursor is in the index, so the store catches the index up from
where the rewrite read it. Name the new plan in every route command until both
slots run it:

```sh
./scripts/route/slot_route.py standby --binary-sha256 <hash> --plan-version <plan version>
```

Once the other slot has been rewritten too, delete each slot's
`/data/tantivy/index.<old plan version>`.

An image that changes what an index document holds needs every document
rewritten once. Pass `-e INDEX_RESYNC_AFTER=$(date +%s)` with the deploy to the
standby. The store then walks every account into the index in one round, and
the admission refuses the slot until the round completes.

A round is throttled at the slot's normal size: about 578 documents a second
on four shared CPUs, against 1,650 to 2,000 on four performance CPUs, so
several hours against 87 minutes (measured 2026-11-13). Give the standby
performance CPUs for the pass and put it back afterwards:

```sh
fly machine update <machine id> -a <standby app> --vm-cpu-kind performance --vm-cpus 4 --vm-memory 8192
fly machine update <machine id> -a <standby app> --vm-cpu-kind shared --vm-cpus 4 --vm-memory 2048
```

`fly deploy` sets a machine back to the size in `fly.toml`.
`fly machine update --image … --env …` changes the image or environment and
keeps the size.

After a round the search engine merges the rewritten segments for hours. At
the shared size slot A stayed 50 to 70% CPU-throttled, with a p90 of 165 to
343 ms, for more than an hour after its pass, and was clean the next day (2%
throttled, p90 42 to 45 ms). Do not flip to a freshly resynced slot at the
shared size until a [latency round](#restarts-and-warm-up) against it is
clean.

An image that changes the quality score's formula raises
`authority_score.version` in `services/src/store_process/authority_score.zig`.
On its first start a slot then recomputes every stored score from the counts
each account already holds, with no AppView calls, and the changed scores
reach its index through the bridge like any other edit. The pass waits while
the bridge is more than 200,000 changes behind, so it runs at the speed the
index takes them: give the standby performance CPUs for it, as for a resync.
`rescore` in the store's `/health` reports `score_version`, `target_version`,
`running`, `examined` and `changed`. Flip only once `running` is false,
`score_version` equals `target_version`, the bridge's `lag` is near zero and
a latency round is clean. A restart resumes the pass where it stopped.

An image that writes a newer actor record format rewrites every older record
once on its first start, in place, while the slot goes on indexing. The
accounts do not change, so the index gets no work from it. `reencode` in
`/health` reports `format`, `target_format`, `running`, `examined`,
`rewritten` and `unreadable`, the records that did not decode and were left
alone. Flip only once `format` equals `target_format`, `unreadable` is 0 and a
latency round is clean. The store grows during the pass and shrinks as merges
reach the old copies, so its size does not say whether the pass is done. A
restart walks again from the start, past the records already written. A slot can then only go back
to an image that reads the newer format: name the last such commit with
`--override-commit`. Format 2 is read from "store: read a smaller actor record,
and grouped tables" on. A slot that went back writes the older format again,
and the pass does not repeat when it comes forward: those records are read as
before and change format when their actors do.

## Flip the route

A flip is one conditional write to the route record. No Worker is deployed and
no machine is touched.

The write needs R2 credentials in the environment: `INDEX_R2_ENDPOINT`,
`INDEX_R2_BUCKET`, `INDEX_R2_ACCESS_KEY_ID` and `INDEX_R2_SECRET_ACCESS_KEY`.

```sh
./scripts/route/slot_route.py cutover --origin https://<app>.fly.dev --binary-sha256 <hash>
./scripts/route/slot_route.py cutover --origin https://<app>.fly.dev --binary-sha256 <hash> --write
```

The first command prints the plan and writes nothing. Read `route.current`
(the slot that would serve), `route.previous` (the slot serving now) and
`admission.gates`. The second writes.

The slot is admitted when all of these hold:

- `/ready`, `/health` and `/index/status` answer 200 and agree on engine,
  build, format, binary and retrieval strategy.
- The binary hash equals the one passed in.
- Format, normalizer version, plan version and PDS scope equal the serving
  slot's.
- Moderation policy is complete, at most 300 s old, and equal to the serving
  slot's.
- The index is at most 120 s behind its store.
- A full round of the store into the index has completed and none is running.
- The account count is within 2% of the serving slot's. After accounts were
  removed or added on purpose on one slot, name the count the candidate
  should hold with `--actor-count <n>`; it must then be within 2% of that
  instead, and the stored admission records
  `actor_count_compared_with_serving: false`.
- The serving slot is ready, and the candidate is not the serving slot.

With `--write` the tool stores the admission at
`control/store-slot-admissions/<sha256>.json`, checks that `/slot/route` names
the current slot, writes the record only if it has not changed since it was
read, then asks the public Worker until it names
the new slot and a search acknowledges it. If it has not followed within
60 s, or the tool is interrupted, it puts the old record back and exits 1. A
refusal with `written` null means R2 did not say whether the last write
landed: `curl` `/slot/route` for the slot that serves before doing anything
else.

The public Worker re-reads the record within a second. It caches each
answer for 60 seconds, so a query asked in the last minute keeps its old
answer until then.

Afterwards run the checks under [look first](#look-first) and `just smoke`.

## Roll back

```sh
./scripts/route/slot_route.py rollback
./scripts/route/slot_route.py rollback --write
```

The first prints the record it would restore. Read it before writing: a
rollback returns to the record's `previous`, which is the slot that was serving
when the last flip was written.

A rollback restores the whole record the last flip replaced, from that flip's
stored admission. It checks only that the slot it returns to is ready and
still has the build and binary the record names. It does not compare the two
slots, so it works when the serving slot is broken. It warns, and does not
stop, when that slot's image is not from a commit on main or its engine still
has the leak that filled the slots in December. When there is time, a
[flip](#flip-the-route) to the other slot checks everything.

A rollback is refused, with the record unchanged, when `previous` names a slot
that no longer answers as the record describes it. That is the case when
`previous` is one of the stopped `typeahead-tantivy-*` slots, or a slot that
has been redeployed since. Use a flip, or a [failover](#fail-over), then.

## Fail over

When the serving slot answers 503 or does not answer, and the other slot is
healthy.

1. Confirm the serving slot is the problem.

   ```sh
   curl -sS -o /dev/null -w '%{http_code}\n' https://<serving app>.fly.dev/ready
   ./scripts/route/slot_route.py standby
   ```

   `standby` should print `"serving_healthy": false` and, for the other slot,
   `"fit": true` with `"cutover_needs_serving_slot_unhealthy": true`. If the
   other slot is not fit, do not fail over to it. Repair the serving slot.

2. Read the standby's hash from its machine, as in the upgrade.
3. Flip with the override.

   ```sh
   ./scripts/route/slot_route.py cutover --origin https://<standby app>.fly.dev --binary-sha256 <hash> --serving-slot-unhealthy
   ./scripts/route/slot_route.py cutover --origin https://<standby app>.fly.dev --binary-sha256 <hash> --serving-slot-unhealthy --write
   ```

The override is refused when the serving slot is in fact ready. Every check on
the standby itself still applies. The comparisons with the serving slot are
skipped when that slot cannot answer them, and the stored admission records
`compared_with_serving: false`. The defence is a `standby` report that was
green before the failure and a standby whose image has not changed since.

Nothing is copied between slots. Each has followed the network itself.

Until someone flips, unscoped searches are answered by Bluesky's public API
and searches with a `pds` filter answer 503. See
[when search is down](#when-search-is-down).

There is no need to fail back. Either slot can serve.

## Restarts and warm-up

`fly machine restart <machine id> -a <app>` restarts a slot. So does every
deploy and every secret set without `--stage`.

Restart the standby freely. Restart the serving slot only after flipping away
from it:

- The search engine is down until its new process is ready.
- A slot reports ready long before it answers at normal speed. At 2 GB it
  takes about 10 minutes to read its index files back into memory. Measured
  2026-11-13 on slot B: 4 minutes after a restart a round of 741 queries had
  66 failures and a p99 of 2.2 s; at 12 minutes it had none, with p50 34 ms,
  p90 41 ms and p99 59 ms.
- The index stops answering when it has heard nothing from the store for 120
  seconds. After a machine start the store took 22 to 42 s to reach its first
  push, and the index's lag peaked at 35 to 60 s.

`standby` printing `"fit": true` does not measure latency. Before flipping to
a slot that has restarted, run a latency round against its own origin and
require a clean one: no failures, and percentiles like the serving slot's.

```sh
just bench-search --url https://<app>.fly.dev
```

To compare two images on one slot, replay the same queries before and after
the deploy. `replay.py` sends them at a fixed rate, refuses the serving slot,
and reports the engine's own time beside the time seen from the caller, so a
slow network does not read as a slow slot. Run it once and discard it before
each measured run: the first pass after an idle period is slower.

```sh
./scripts/replay.py run --url https://<standby app>.fly.dev --rates 5 20 40 --out before.json
./scripts/replay.py run --url https://<standby app>.fly.dev --rates 5 20 40 --out after.json
./scripts/replay.py compare before.json after.json
```

The supervisor inside a slot restarts either process by itself and leaves the
other running. The machine does not restart when a process exits.

| what failed | search on that slot | what shows it |
| --- | --- | --- |
| the store exits once | unaffected | `[supervisor] store exited` in `fly logs`, then `started store` |
| the store cannot stay up | answers 503 once 120 s pass without a push | `store_health` failing in `fly checks list`; `sync_lag_s` rising in `/index/status` |
| the search engine exits | down until the new process is ready | `[supervisor] index exited`; `index_ready` failing |
| the search engine cannot stay up | down | the same, repeating at most every 30 s |

In the last three cases, [fail over](#fail-over) if the slot is serving.

## Resize

Machine size is the `[[vm]]` block in `deploy/slot/fly.toml`, and
every `fly deploy` applies it. To resize without a deploy:

```sh
fly machine update <machine id> -a <app> --vm-cpu-kind shared --vm-cpus 4 --vm-memory 2048
```

Change `fly.toml` to match, or the next deploy undoes it. A resize restarts
the machine, so resize the standby, [check its latency](#restarts-and-warm-up),
flip, then resize the other.

A volume can grow while the machine runs and cannot shrink:

```sh
fly volumes list -a <app>
fly volumes extend <volume id> -s <GB> -a <app>
```


## Replace a lost volume

Fly snapshots slot B's volume daily and keeps two days of them. Slot A's
volume has no scheduled snapshots since 2026-11-19. A slot whose volume is
lost or damaged is rebuilt from a snapshot, slot B's or one taken by hand from
the surviving slot (`fly volumes snapshots create <volume id>`): both slots
hold the same accounts and index. Both were built this way on 2026-11-14, from
one snapshot. Snapshots are the only way a slot is rebuilt, so one volume must
always have its schedule on; a destroyed volume's snapshots stay usable by
volume id until they expire.

```sh
fly volumes snapshots list <volume id>
fly volumes create slot_data --snapshot-id <snapshot id> -s 40 -r iad -a <app>
```

A slot whose machine still runs keeps it until the new one is fit. Save the
old machine's config, change `mounts[0].volume`, the image, the guest and any
environment that differs, and create the new machine from it:

```sh
fly machine status <old machine> -a <app> --display-config
fly machine create <image> --machine-config <file> -r iad -a <app>
fly machine start <new machine> -a <app>
```

Destroy the old machine once the new one has caught up, and only then
[deploy](#upgrade-the-slots) to the app: a deploy updates every machine the
app has. Until then the app's origin can answer from either machine, so ask the
new one over `fly ssh console --machine <new machine>`. If the old machine is
already gone, a deploy creates one on an unattached volume.

A volume restored from the other slot's snapshot carries that slot's index
cursor. `INDEX_SOURCE_ID` in `fly.toml` gives both slots one name for it, so the
store goes on from the cursor as after a restart; the new machine's environment
must have it. Under another name `INDEX_ADOPT_CURSOR=1` makes the store take the
index over with one full resync round, hours on shared CPUs. The store resumes
from the cursors in the snapshot, so a snapshot older than the relay keeps
events for leaves a gap. The PLC directory closes it for handles. A profile
change lost in it stays lost until the account does something once its profile
is 30 days old, so prefer the newest snapshot. Wait for `standby` to report the
slot fit and for a clean latency round before flipping to it.

## Moderation

An account is hidden from search by a moderation label, a blocked handle
domain or an operator override. Overrides and blocked domains are the two an
operator sets. Both are rows in the control database, and every slot pulls the
whole policy from the Worker every 30 seconds. A change is in force in search
within about a minute. The public cache holds an answer for 60 seconds more.

The labels are Bluesky's `!hide`, `!takedown`, `!suspend` and `spam`. A
`!takedown` or `!suspend` does not hide an account whose PDS is not
Bluesky's while Blacksky's appview serves it. The store decides this from its
own record: the profile came from Blacksky (`profile_source` is `blacksky`)
and was checked a day or more after the label was created. It asks when the
label is a day old and, for as long as the answer is yes, every seven days.
After a no it asks again only with the account's next ordinary refresh. If
Blacksky does not answer, the account stays as it is and is asked about again
an hour later; only an answer that names an error counts as a no. The index is not sent a label that does
not hide, so search results leave it out; the store's `/actor` shows it.

The admin endpoints take the Worker's admin secret, which `.env` holds as
`ADMIN_SECRET`. Load it into the shell first:

```sh
set -a; . ./.env; set +a
```

`just smoke` reads the same secret from `TYPEAHEAD_SECRET`, so run it as
`TYPEAHEAD_SECRET="$ADMIN_SECRET" just smoke`. Without it the smoke suite
skips its admin checks.

```sh
# list
curl -sS -H "Authorization: Bearer $ADMIN_SECRET" https://typeahead.waow.tech/admin/mod-overrides
curl -sS -H "Authorization: Bearer $ADMIN_SECRET" https://typeahead.waow.tech/admin/domain-blocks

# hide or show one account, whatever its labels say
curl -sS -X POST -H "Authorization: Bearer $ADMIN_SECRET" -H 'Content-Type: application/json' \
  -d '{"did":"did:plc:…","action":"hide","reason":"…"}' https://typeahead.waow.tech/admin/mod-override
curl -sS -X DELETE -H "Authorization: Bearer $ADMIN_SECRET" 'https://typeahead.waow.tech/admin/mod-override?did=did:plc:…'

# hide every handle under a domain
curl -sS -X POST -H "Authorization: Bearer $ADMIN_SECRET" -H 'Content-Type: application/json' \
  -d '{"domain":"example.com","reason":"…"}' https://typeahead.waow.tech/admin/domain-block
curl -sS -X DELETE -H "Authorization: Bearer $ADMIN_SECRET" 'https://typeahead.waow.tech/admin/domain-block?domain=example.com'
```

`action` is `hide` or `show`. To confirm a change reached a slot, ask the
slot's own origin, which has no cache:

```sh
curl -sS 'https://<app>.fly.dev/search?q=<handle>&limit=5'
```

Write rules through these endpoints. They check that a slot can hold the rule
and raise the policy revision in the same transaction. A slot refuses a whole
policy over one rule it cannot hold, and slots that already have the current
revision do not ask again. A row changed by hand in D1 skips both.

One override is permanent: a `show` that keeps a taken-down account visible.
`just smoke` fails if it is missing and never writes it.

When the control database is down, the admin endpoints answer 503 and change
nothing, and each slot keeps the policy it has.

## Index requests

`POST /request-indexing` is the homepage's "index this account" button. The
Worker resolves and verifies the identity, then appends the DID to the control
database. Each slot takes new requests on its next poll: it creates the
account if it is new, resolves its handle and hosting server itself, and
fetches its profile. This is the only way to add an account that has done
nothing on the relay; an identity event alone does not create one.

- A repeat for the same account within five minutes adds nothing.
- A slot takes at most 20 requests a poll, and none while 100 identity
  lookups are already waiting. Requests it does not take stay at the Worker,
  in order.
- The hourly cron removes requests older than seven days.
- A request does not bring back an account the relay reported deactivated,
  deleted or taken down. The Worker still answers 200 for it.
- When the control database is down the Worker still answers, but the request
  reaches no slot and nothing replays it.

## Rate limit allowlist

Search and profile requests are limited to 60 a minute per IP. A server that
calls for many people from one address can have 1,200: add its address to the
Worker secret `RATE_LIMIT_ALLOWLIST`, a comma-separated list of IPv4 and IPv6
addresses. Setting it replaces the whole list. An entry must equal
`CF-Connecting-IP` exactly: no ranges, and IPv6 in its short lowercase form.

```sh
bunx cf workers secrets update RATE_LIMIT_ALLOWLIST --worker typeahead --type secret_text --text '192.0.2.10,2001:db8::10'
```

## The control database

`typeahead-control` holds four tables: `mod_overrides`, `blocked_domains`,
`index_requests` and `control_meta`. `control_meta` has the policy revision,
which rises with every policy change, and a generation, a random number that
identifies this database. Slots read it through `GET /slot/control/policy` and
`GET /slot/control/index-requests` with `SLOT_CONTROL_SECRET`, a secret that
can read these two and change nothing.

A slot's revision and request position are positions in one database. If the
database is recreated, its migration seeds a new generation and slots start
over by themselves. If it is restored to an earlier time with D1 Time Travel,
it comes back with its old generation, so give it a new one straight away:

```sh
CONTROL_DB_ID=$(bun -e 'import { CONTROL_DB_ID } from "./cloudflare.config"; console.log(CONTROL_DB_ID)')
bunx cf d1 query "$CONTROL_DB_ID" --sql \
  "UPDATE control_meta SET value = abs(random() % 9007199254740991) + 1 WHERE name = 'generation'"
```

Until that runs, slots refuse the restored policy as older than theirs and
miss requests logged under positions they have passed.

Migrations are in `migrations/control-d1`:
`bunx cf d1 migrations apply "$CONTROL_DB_ID" --dir migrations/control-d1`.

## Release

A release tag is `YYYY.MMDD.HHMMSS` in UTC. It names a commit of `origin/main`
whose Worker artifacts are deployed and have passed the applicable smoke gates.
Its annotation records a Build Output digest for every Worker. To deploy, sign
in with `bunx cf auth login` or use an existing `CLOUDFLARE_API_TOKEN`.

A push to `main` that changes a Worker input releases from tangled CI
(`.tangled/workflows/deploy.yml`): after the build and tests pass, it runs
`just release --all --yes` on a fresh checkout of that commit and pushes the
tag over SSH with the `RELEASE_SSH_KEY` secret. CI deploys every Worker on
every run because it keeps no record of a failed attempt between runs. A run
whose commit is no longer the tip of `main` exits without deploying, since the
newer run releases it. Running it by hand, below, is for reruns and recovery.

```sh
just release --plan   # build locally and show what would deploy
just release          # the plan, a prompt, the deploys, the tag
just changelog        # commits since the last release
```

`just release` refuses anything but a clean checkout of `origin/main`. It
builds all three Worker modes from that commit and the frozen lockfile in a
temporary project. It compares each complete Build Output with the latest
release tag's digest, then deploys only the changed artifacts using
`cf deploy --prebuilt`. The order is renderer, eval collector,
public Worker. The first release from a tag without digests deploys all three
to establish the baseline. `--all` forces all three through the same gates.

The tag is pushed after all selected deploys and their gates pass. If a
deploy or smoke gate fails, production may have changed and no new tag is
pushed. Rerun the release from the same checkout after fixing the failure.
A local record of attempted Workers also puts them back in the plan if
their source was reverted in the meantime. Use `just release --all` when
recovering from a partial release on a different machine.

Slots are never deployed from here. When files in the slot image's build
context changed, the plan lists them and the release still tags the commit;
[upgrade the slots](#upgrade-the-slots) from that tag if the image differs.
Changes that leave every Worker artifact and the slot inputs identical need no release.

## Deploy the Workers

A release runs these. A direct deploy can build and deploy one Worker without
a release tag. Use `just release --all` to reconcile the tagged baseline after
out-of-band production changes.

```sh
just deploy-worker            # public Worker, then the API and image smoke suites
just deploy-image-renderer    # renderer, then the image smoke suite
just deploy-eval-collector    # eval collector; it has no HTTP surface to smoke
```

Every Worker deploy recipe runs `just published` first, which refuses anything but a
clean checkout of `origin/main`, then lints and type-checks. Each labels the
Worker Version with the commit it was built from. Inspect it with
`bunx cf workers versions list --worker <worker-name>`.
`just deploy-worker-only` skips the smoke suites.

`just deploy-worker` and `just deploy-worker-only` run `just control-ready`
first. It refuses to deploy while `CONTROL_DB_ID` is a placeholder or
`cf d1 raw` cannot confirm the control database schema. Without it every admin
policy change fails and no indexing request is logged.

Deploy the renderer before a public Worker that changes how it calls it. The
public Worker accepts only the slot origins listed in `src/transport/search-route.ts`; a
new slot's origin has to be deployed there before a record can name it.

The public Worker hosts the `RouteAuthority` object, which keeps the fresh copy
of the route record. It moved here from the transport Worker with a Cloudflare
transfer, so the public Worker can't be rolled back to a version from before
that: undo a change with a new commit that keeps the class and its `exports`
entry. Each release restarts the object, and searches read the record from R2
until it answers again.

The public Worker's settings are in `cloudflare.config.ts`. Profiles, the
reputation page and the account counts on `/stats` are read from the serving
slot, found the way a search finds it. Policy and index requests are in the
`typeahead-control` D1 database and statistics in `typeahead-stats`. The
retired `/admin` write endpoints answer 410.

## Statistics

The unlisted `/eval` page has a separate snapshot publisher and daily runner;
it does not extend the app's statistics cron. The initial history was imported
and the page deployed on 2026-11-16; recurring collection is not active.
[Evaluation](evaluation.md#rollout-import) describes subsequent imports,
the single-writer requirement and optional external scheduling.

`/stats` shows searches, apps, answers by endpoint and status, and account
counts. `/stats?view=status` is the first place to look when something seems
wrong.

The activity chart's `latency` side (`/stats?view=latency`) draws the average
time inside the Worker over the same ranges, from `metrics`: `cold` is searches
that missed the cache, `cached` those that hit it (`&sel=cached`). From 24 hours
up, the main line averages the last 1 hour, 6 hours, 24 hours or 7 days of
searches at each point; the single buckets are faint behind it.

The badges under `avg cached` and `avg cold` compare with the window before, but
their colour does not: orange means the average is more than 1.5 times the median
hour of the last 30 days, green that it is below that median divided by 1.5. Under
50 searches a badge stays grey.

The activity card's "unusual in the last 24h" list names the apps whose
searches in a complete hour jumped well past their own previous 7 days
(`src/stats/unusual.ts` has the thresholds); a button pins that app on the
chart, and its pill carries the same "N×" badge. It leaves out the names only
our own code sends (`OWN_SOURCES` in `src/stats/metrics.ts`), such as `/first`
and the benchmarks; the totals still count them. `smoke-testing` can be flagged,
because the public docs ask everyone to use it for tests.

`metrics` holds the total time of searches that missed the cache, so an average
goes back to 2026-03-17; failed searches are included. An average can't give a
median or p95 back, so the same searches are also counted by how long they took,
hourly, in `latency_bands` (from migration 0003, 2026-12-23; the page doesn't draw
it). Band `b` holds 2^(b/4) up to 2^((b+1)/4) ms. This reads each day's median to
within a band:

```sql
SELECT date(day * 86400, 'unixepoch') AS day_utc, round(pow(2, (min(band) + 0.5) / 4)) AS median_ms
FROM (SELECT hour / 24 AS day, band, sum(sum(hits)) OVER (PARTITION BY hour / 24 ORDER BY band) AS below,
             sum(sum(hits)) OVER (PARTITION BY hour / 24) AS total
      FROM latency_bands GROUP BY hour / 24, band)
WHERE below >= total * 0.5 GROUP BY day ORDER BY day;
```

- Every answer the Worker gives is counted by app, endpoint and status, in
  5-minute buckets. Searches that miss the cache are also counted by app.
- The hourly cron writes the page's series to KV, records the account counts
  it reads from the serving slot, and once a day records how many accounts
  moderation hides. Each run logs `cron_done` with the time each step took.
- A run keeps the series it wrote the hour before and reads only the buckets
  since then. Once a day, and whenever the KV copy is missing or malformed,
  it reads all 90 days. `rebuilt_at` in the `stats_data` and `request_data`
  keys says when that last happened.
- Statistics are written to and read from the `typeahead-stats` D1 database.
  Each Worker isolate gathers its counts in memory and writes them together
  about 10 seconds after the first one, so the database sees one call per
  active isolate per window and `/stats` runs about 10 seconds behind.
  Counts keep the time they happened. A failed write does not fail a request:
  it is logged as `stats_write_failed`, with the answers and searches it left
  uncounted in `lost`. An isolate evicted before its write, or a write that
  hangs past the 30 seconds a Worker has after its response, loses its counts
  without that line.
- Traffic sent with `X-Client: smoke-testing` or `typeahead-ops` stays in the
  totals and is left out of the app list. Our own scripts and checks against
  production send `typeahead-ops`; `smoke-testing` is for everyone else's tests.

```sh
STATS_DB_ID=$(bun -e 'import { STATS_DB_ID } from "./cloudflare.config"; console.log(STATS_DB_ID)')
bunx cf d1 query "$STATS_DB_ID" --sql "SELECT datetime(bucket * 300, 'unixepoch') AS bucket_utc, sum(hits) AS answers FROM request_buckets GROUP BY bucket ORDER BY bucket DESC LIMIT 6"
```

Migrations are in `migrations/stats-d1`; apply a new one with
`bunx cf d1 migrations apply "$STATS_DB_ID" --dir migrations/stats-d1` before deploying
the Worker that reads it. Worker logs are in Cloudflare's
Workers Logs for `typeahead`: `worker_request_timing` per request,
`cron_done` and `cron_step_failed` per cron run. Logs keep every request, while
traces keep one in twenty.

Each search the Worker answers with a 503 logs `search_response_timing` with
`status` 503: the reason in `error`, the Cloudflare location in `ingress_colo`,
and in `tries` the time, status, reason and `fly_request_id` of each attempt. An
attempt without a `status` had no answer. The end of a `fly_request_id` is the
Fly edge that took it. To list the last hour's:

```sh
bunx cf o11y telemetry query --query-id tmp --view events --limit 100 \
  --timeframe-from $(( ($(date +%s) - 3600) * 1000 )) --timeframe-to $(( $(date +%s) * 1000 )) \
  --parameters-filters '[{"key":"event","operation":"eq","type":"string","value":"search_response_timing"},{"key":"status","operation":"eq","type":"number","value":503}]' \
  | jq -c '.events.events[].source | {error, ingress_colo, search_ms, tries}'
```

Every response carries `Server-Timing` with `worker`, and for searches
`search`, `cache` and `origin`. Compare a client's time after TLS with
`worker`, then `worker` with `search`, to find where a slow request spent its
time.

### First by letter

`/first` shows who comes up first for each letter, and `/first/<query>` the
top five for any query. Both are rendered from live searches through the
Worker's own search, counted on `/stats` under the app `typeahead-first`, and
cached at the edge for 10 minutes and in browsers for one; a page is not
cached when any of its searches failed, and each deploy starts a fresh cache.

Each UTC day the first three places of every letter are kept in the
`first_daily` table, once, by the first page render of the day that shows the
letter. Nothing runs on a schedule: a day nobody visits is not kept, shows as
a gap in the 30-day strip and ends every streak. An answer from the Bluesky
fallback is not kept, since it is not this service's ranking; the next render
tries again. Only letters are kept, so a visitor's queries cannot grow the
table.

```sh
STATS_DB_ID=$(bun -e 'import { STATS_DB_ID } from "./cloudflare.config"; console.log(STATS_DB_ID)')
bunx cf d1 query "$STATS_DB_ID" --sql "SELECT date(day * 86400, 'unixepoch') AS day, query, handle FROM first_daily WHERE rank = 1 ORDER BY day DESC, query LIMIT 26"
```

### Statistics isolation

Corpus counts describe indexed live actors and are maintained in the same
Tantivy commit as actor changes. Legacy store snapshots also included live
actors without handles (about 850 at cutover); history is retained.
Hourly snapshots store the visible total and the hidden count separately.
The `/stats` chart and link preview add them for the indexed total and use
that same population for handle and avatar coverage.
`/corpus` reads only that metadata; it never queries postings or scans documents.
Missing or malformed counters are unknown, and the Worker retains published history.
The `scanned_at` compatibility field now means the index commit timestamp.
Health queue totals, tombstone totals and filesystem totals are unavailable; stored
cursors, bounded ingestion backlog checks and maintained engine metadata remain.
No store scanner or reporter is started or imported by the serving role.
`CORPUS_SCAN_SECONDS` accepts only `0`; any enabling value is rejected.
Admission requires `statistics_version: 1` from the index binary.

Existing indexes need one explicit offline initialization, on the standby only:

```sh
uv run --no-project scripts/route/initialize_statistics.py --app <standby app> --machine <id>
uv run --no-project scripts/route/initialize_statistics.py --app <standby app> --machine <id> --write
```

The helper checks the live route and serving health, temporarily replaces the
standby's command with sleep, runs the initializer, and restores and verifies
its effective machine configuration even after initialization failure. Fly merges
`init` overrides, so restoration explicitly sets `/app/supervise` rather than
writing an empty object; all other settings must match. The
initializer requires an explicit acknowledgement and an exclusive index writer
lock; it never runs from startup, cron, health or a request. Its commit disables
merging. No index rewrite or format change is needed. Wait for fresh admission
and a clean latency round afterwards. An interrupted operator process requires
checking/restoring the standby's command before proceeding; never route to it
while offline. Prefer separate cloud copies for future audits.

The [assessment and rollout evidence](investigations/2026-11-16-statistics-isolation.md)
records verification and distinguishes local changes from deployed behavior.

Successful backend search responses also retain `engine`, `transport_route`,
`transport_origin_headers`, `transport_total`, `transport_hint_wait` and
`transport_origin_start` when present. The code that asks the slot renames the engine's
`search` duration to `engine` before the public Worker adds its own timers.
Only bounded numeric durations from this allowlist cross the public boundary.
Cache hits report current hit timing, without historical backend intervals.
Route validation and Fly fetch can overlap; never add their durations.
The [eval timing disclosure](evaluation.md#where-time-goes) documents the
timer boundaries and displays saved measurements without running probes.

The public Worker exports native Cloudflare traces to Logfire's
`waow/apps` project (shared, filter on `service_name`; `waow/typeahead` before
2026-11-22) through `logfire-typeahead-traces`. Custom spans cover
handler execution, cache, transport headers/body, route validation and Fly
requests. Use the explicit handler spans to exclude background `waitUntil`
work, and follow parent spans rather than adding overlapping durations.
The `transport.*` and `route.*` spans, the `search_transport_timing` log and
the object's own calls and alarms belong to service `typeahead`. The alarms,
about 116,000 a day, are most of its log lines. Before 2026-12-24 they were in
`typeahead-search-transport`, a second Worker that found the slot; it is
deleted.
[Worker serving traces](investigations/2026-11-16-worker-tracing.md) lists the
boundaries, export configuration and runtime limitations.

## Alerts

Alerts come from three places.

[phi](https://tangled.org/zzstoatzz.io/bot) reads `/health/search` every
minute. She is woken when searches start failing or get much worse, or when the
page stops answering, and decides whether to message the operator on Bluesky.
phi runs on heavypad and may choose to stay quiet, so the Worker also says it
itself.

The Worker posts when a state changes, not on every check: to the alert
webhook (`ALERT_WEBHOOK_URL`, a Discord channel), and, when something breaks,
to a Claude scheduled task that looks into it and tells the operator.
`ALERT_CLAUDE_URL` and `ALERT_CLAUDE_TOKEN` are that task's fire URL and token,
from its API trigger at claude.ai/code/routines; the token can start that task and
nothing else. Without both, alerts go to the webhook alone.
`POST /admin/test-alert` sends a test through both and says what each answered.
Searches are checked every minute, the rest hourly:

| message | meaning | do |
| --- | --- | --- |
| searches are failing | counted from every answer in `request_buckets`, not from sampled traces: 5 or more failed searches and at least 5% in 10 minutes, or 8 and 3% in an hour. `/health/search` has the numbers | read `/health/freshness`; [fail over](#fail-over) if the standby is fit |
| search is down for many people | 20 or more failed searches and at least 25% in 10 minutes. It is sent even if the message above already was | [fail over](#fail-over) now |
| searches work again | an hour passed without failures over either line | nothing |
| serving is stale | the serving slot's index is more than 30 minutes behind its store; the slot stopped answering searches at 2 minutes | check the slot's store; [fail over](#fail-over) if the standby is fit |
| serving is fresh again | the above has cleared | nothing |
| the control database is not answering | `typeahead-control` failed the hourly probe | policy changes fail and index requests reach no slot until it answers; search is unaffected |

`/health/freshness` also turns `ok: false` when the serving slot is
unreachable, not ready, or does not find the probe handle. Those do not post
by themselves, so read the endpoint when in doubt.

Logfire's alerts are in the shared project `apps`, where telemetry moved from
project `typeahead` on 2026-11-22. They read spans that already exist: the
store's one `store.heartbeat` a minute and the Worker's sampled search spans.
Each posts once when it starts matching and once when it stops.

| alert | meaning | do |
| --- | --- | --- |
| store slot heartbeat missing or relay stalled (one per slot) | no `store.heartbeat` from that slot for 15 minutes, or its newest relay event is over 15 minutes old | read `fly logs` and the store's `/health`; if the slot is serving and does not recover, [fail over](#fail-over) |
| index behind its store for 15 min (one per slot) | every heartbeat in 15 minutes reported `bridge_lag` over 100 changes: the engine is not taking the store's changes. Expected on a standby during a resync or a bulk removal | check the slot's memory and `fly logs`; if it is serving, [fail over](#fail-over) |
| slot low on memory (one per slot) | every heartbeat in 30 minutes reported `mem_available_kb` under 400,000, against 1.1 to 1.2 GB on a healthy slot. `mem_available_kb` is the machine's `MemAvailable`: store, engine and page cache | find the process holding it: `rss_anon_kb` in the heartbeat for the store, `memory` in `/index/status` for the engine; if the slot is serving, flip to a fit standby before restarting it |
| search unavailable | 3 or more sampled `search.unavailable` spans in 30 minutes. One search in twenty is sampled, so this comes late; it backs up the Worker's own check, which needs the statistics database. `typeahead.search_failure` names the engine's error | read `/health/freshness`; [fail over](#fail-over) if the standby is fit |
| cold search slow | the median sampled `search.transport.headers` is over 180 ms across 4 hours, against 90 to 120 ms normally. Checked hourly; it is the early warning, not the outage | check memory and engine uptime on the serving slot; flip to a fit standby if it is faster |
| telemetry volume exceeds 50,000 records in 15 minutes | something is logging in a loop | find the source and stop it |

Evergreen's fleet-health sweep (repository `evergreen`,
`site/services.json`) reads `/health/freshness` every 15 minutes and posts to
the Prefect alerts channel when it fails. Treat it as the freshness alert
above.

The store process sends one `store.heartbeat` span a minute. Its attributes
include `control_age_seconds`, the time since the slot last reached the
Worker for policy. Above 300, a policy change made now is not in force on that
slot; search is unaffected.

Its `service_version` is the slot's image. `just deploy-slot` labels an image
with its commit (`registry.fly.io/<app>:<commit>`), so the span says which
commit each slot runs; an image deployed another way is `deployment-…`.

The same span says what the store process holds in memory, for telling a leak
from memory that was freed and kept:

| attribute | holds |
| --- | --- |
| `rss_anon_kb` | resident memory no file backs; `rss_kb` also counts mapped files |
| `heap_requested_bytes` | allocated and not freed, as asked for |
| `malloc_in_use_bytes`, `malloc_free_bytes`, `malloc_mapped_bytes` | what glibc's malloc holds in use, freed and kept in its arenas, and mapped for single large allocations |
| `memtable_bytes`, `unflushed_segments` | writes not yet in a table |
| `resident_metadata_bytes`, `bridge_metadata_bytes` | the table metadata each of the two store handles uses: the writer and the index bridge. A table both have open is in memory once, so the two do not add up |

If `heap_requested_bytes` climbs with `rss_anon_kb`, something holds the
memory. If it stays level, compare `rss_anon_kb` with `malloc_in_use_bytes`:
the rest is freed memory malloc has not handed back, thread stacks and what is
mapped outside malloc, such as telemetry's pages. The store caps malloc at
four arenas, maps any allocation of 128 KiB or more by itself
(`services/src/memory.zig`), and once a minute asks malloc to hand back the
free pages in its arenas, which took `malloc_trim_us` the last time.
`malloc_free_bytes` still counts the pages handed back.

The engine prints a `memory` line to `fly logs` once a minute and repeats the
last one as `memory` in `/index/status`. `malloc_in_use_bytes` climbing is
memory the engine holds. `malloc_free_bytes` is memory it freed and malloc
kept, in `malloc_free_chunks` pieces. `sample_us` is what the count cost, which
grows with the number of pieces; malloc's locks are held for part of it.

`mapped_files`, on the same line and beside `memory` in `/index/status`, is how
many index files the engine had open when it last applied a batch, once it had
dropped its records of closed ones: `search` is up to seven for each segment,
more while a search still reads replaced segments, and `writer` is what running
merges read, often 0. A `search` that keeps climbing while `segments` stays
level means something holds on to replaced segments. Tantivy never drops the
record of a closed file by itself, about 3.5 KB a commit, so
`malloc_in_use_bytes` and `malloc_mapped_bytes` climbing for days while
`mapped_files` stays level means some path that installs a new generation of the
index no longer drops them.

## When search is down

When the serving slot fails or answers badly, the Worker asks it up to three
times within a 3 second budget. A first ask with no answer after 2 seconds is
left running beside a second one, on another connection, and the first answer
is used. Each Worker instance makes at most one such second ask per 20 searches
(3 to begin with), and none right after the slot refused a search. If no answer
comes the Worker answers 503
`SearchUnavailable` with the engine's error as `cause` (`PdsScopeUnavailable`
for searches with a `pds` filter). Those answers are not cached. Search never
asks Bluesky by itself: each `search.unavailable` span is an outage to fix.

The manual switch below sends every unscoped search to Bluesky. It hides the
outage from users and from this alert, so use it only while a failover is
impossible:

```sh
bunx cf workers secrets update EMERGENCY_PROXY_BSKY --worker typeahead --type secret_text --text 1
bunx cf workers secrets delete EMERGENCY_PROXY_BSKY --worker typeahead
```

Restore search first, with a [failover](#fail-over), and diagnose afterwards.

## Remove accounts that never did anything

Until 2026-12-03 a slot created an account from an `#identity` event alone.
When Bluesky rewrote every DID document it hosts, starting 2026-11-30, that
added about 50,000 dormant accounts an hour. The dormant sweep removes them.
It walks every actor once and matches a live account with no operator
override that has no display name, description, avatar or banner, no posts,
follows or followers, was last stamped active inside a window, and has had its
profile fetched since. An account that was never fetched looks just as empty, so
it is kept: the sweeps of 2026-12-04 did not check this and removed accounts
that had profiles, follows and posts. A removed
account is forgotten, not tombstoned: the next thing it does creates it again.

The window is unix seconds. For the 2026 rewrite it is 1795975200
(2026-11-29 18:00 UTC; the PLC directory shows the rewrite beginning between
18:06 and 22:00 that evening) to 1796332800 (2026-12-03 21:20 UTC, after both
slots took the fix). It also matches older accounts that are empty and were stamped
by the rewrite; they return the same way. A window may not end later than
this one: from then on a stamp means the account itself did something, and the
store refuses to start.

Run it on the standby, counting first:

```sh
just deploy-slot <standby app> -e DORMANT_SWEEP_FROM=1795975200 -e DORMANT_SWEEP_TO=1796332800
fly logs -a <standby app> --no-tail | grep 'dormant sweep'
fly ssh console -a <standby app> -C "curl -s localhost:8082/health"
```

`dormant` in `/health` reports `state` (`off`, `running`, `done`),
`examined`, `matched` and `removed`. A counting sweep removes nothing. If
`matched` is what you expect, deploy again with `-e DORMANT_SWEEP_APPLY=1`
added. If the first deploy put the standby ahead of the serving slot, name the
commit it runs with `--override-commit`, here and to turn the sweep off. A removing sweep waits whenever the index bridge is 200,000 changes
behind, so it runs at the speed the index takes the removals. When it reports
`done` and the index has caught up, check the standby as in
[upgrade the slots](#upgrade-the-slots) and flip. The swept slot holds far
fewer accounts than the serving one, so pass `--actor-count` with the count
its `/index/status` reports to `standby` and `cutover`. Then run the sweep on
the other slot.

The sweep keeps no position. A restart while it runs starts the walk again,
past what is already gone. A deploy without the variables turns it off, so
finish with one on each slot.

## Reverify sweep

The stores were loaded with the old system's handles, which were never
verified, and an account that never acts is never resolved again. Spam DIDs
that claim someone else's handle in PLC kept it
([investigation](investigations/2026-12-06-unverified-bootstrap-handles.md)).
The reverify sweep walks every actor once and matches a live account with a
handle other than `handle.invalid`, no profile field, no identity entry and no
identity resolution since `REVERIFY_SWEEP_BEFORE` (unix seconds). Applied, it
queues each match for identity resolution, which writes the handle again when
it verifies and `handle.invalid` when it does not. `REVERIFY_SWEEP_ALL=1` also
matches accounts that hold a profile. A queueing sweep waits while 1,000
identity entries are due, so the resolver sets its pace.

Run it on the standby, counting first:

```sh
just deploy-slot <standby app> -e REVERIFY_SWEEP_BEFORE=<time>
fly ssh console -a <standby app> -C "curl -s localhost:8082/health"
```

`reverify` in `/health` reports `state`, `examined`, `matched`, `no_profile`
and `queued`. If `matched` is what you expect, deploy again with
`-e REVERIFY_SWEEP_APPLY=1` (and `--override-commit`, as above), wait for the identity queue to drain, then check
the standby and flip as for the dormant sweep. Like that sweep it keeps no
position, and a deploy without the variables turns it off.

## Refetch sweeps

Two sweeps queue accounts for a profile refresh. A start runs one of them.

### Name sweep

Bluesky's app writes a new account's handle as its display name and blanks it
when signup finishes. Until 2026-11-20 a slot kept the handle, and an account
that never acts again is never fetched again. The name sweep walks every actor
once and matches a live account whose display name is its handle, whose
profile was last checked before `NAME_SWEEP_BEFORE` (unix seconds) and which
is not already queued. Applied, it queues each match for a profile refresh,
which clears the name when Bluesky's is blank and keeps it when it is not. A
queueing sweep waits while 200 refreshes are due, so the refresh loop sets its
pace and an active account waits minutes at most.

Run it on the standby, counting first. 1795305600 is 2026-11-22 00:00 UTC,
after the fix:

```sh
just deploy-slot <standby app> -e NAME_SWEEP_BEFORE=1795305600
fly ssh console -a <standby app> -C "curl -s localhost:8082/health"
```

`refetch` in `/health` reports `rule`, `state`, `examined`, `matched` and `queued`. If
`matched` is what you expect, deploy again with both variables, naming the
commit the standby runs:

```sh
just deploy-slot <standby app> -e NAME_SWEEP_BEFORE=1795305600 -e NAME_SWEEP_APPLY=1 --override-commit <commit>
```

The refresh loop makes at most 0.5 requests a
second for up to 25 accounts each, shared with normal activity, so a million
matches take two to three days. When `state` is `done` and
`refresh_due_since` is current, check the standby as in
[upgrade the slots](#upgrade-the-slots) and flip. It removes no accounts, so
the flip needs no `--actor-count`. The other slot has its own copy of every
profile and needs the same run. The sweep keeps no position, but a restart
passes over what was already fetched. A deploy without the variables turns it
off, so finish with one on each slot.

### Off-Bluesky sweep

A slot has followed the label stream since 2026-11-01, and until the
off-Bluesky rule above shipped it dropped a label for an account it did not
hold yet. So it can be missing older takedowns. The refresh of an account that
Bluesky no longer returns asks the labeler for its current labels, then
Blacksky. This sweep queues every live account hosted off Bluesky whose
profile was last checked before `OFFSITE_SWEEP_BEFORE`:

```sh
just deploy-slot <standby app> -e OFFSITE_SWEEP_BEFORE=<now, unix seconds>
just deploy-slot <standby app> -e OFFSITE_SWEEP_BEFORE=<the same time> -e OFFSITE_SWEEP_APPLY=1 -e ENRICH_REQUESTS_PER_SECOND=5 --override-commit <commit>
```

On 2026-12-25 there were about 474,000 such accounts, 30,000 of them taken
down. That is about 19,000 requests for profiles, up to as many to the labeler and
one to three for each account taken down: two to three days at the default 0.5
a second, four to seven hours at 5. Nothing in the route tool knows a sweep is
running. Flip only when `state` is `done`, `refresh_due_since` is current and
`unanswered` has not risen for over an hour. Finish with a deploy without the variables. `enrichment` in `/health`
counts `labels_asked` and `unanswered`; the second is accounts put off because
the labeler or Blacksky did not answer.

## Edge configuration

`/xrpc/` requests have to work for API clients that are not browsers. Keep the
Cloudflare Browser Integrity Check exception for `/xrpc/`, and keep the zone's
cache TTL on Respect Existing Headers so the Worker's 60-second lifetime
holds.

## Store health

`/health` on port 8082 answers `"role":"store"` with these blocks. The numbers
under `store` and `queues` are refreshed once a minute.

| block | holds |
| --- | --- |
| `store` | maintained table bytes and storage metadata; last commit |
| `memory` | what the process holds now, under the names the heartbeat uses |
| `queues` | in-memory writes waiting; the profile refresh queue's oldest due time, for accounts with no score, which go first (`refresh_unscored_since`), and for the rest (`refresh_due_since`), and how many accounts entered and left it since the store opened; identity/refresh/tombstone totals unavailable |
| `enrichment` | the profile refresh loop: pacing, completed, retried, not found, rate-limited, and any pause in force |
| `control` | the policy revision held, when the Worker last confirmed it, the last index request taken, failures by kind, and `age_seconds` |
| `corpus` | retired; counts come from committed index metadata at `/corpus` |

`/store/*` reads through the writer's handle, between commits, and answers 503
only while that handle is being reopened. `/store/handle` answers the first 100
holders of a handle and sets `truncated` when there are more. Unknown health totals stay absent; they do not become zero or trigger a scan.

A `control` block whose `state` is `misconfigured` means the slot has no
usable `SLOT_CONTROL_SECRET`. The slot serves with the policy it has.
Settings are listed in `services/src/store_process/config.zig` and
`deploy/slot/README.md`.

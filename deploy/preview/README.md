# Independent typeahead preview

The preview has no access to production routing or the production control and statistics databases. Use its own hostname for API requests, profiles, indexing, stats and health. The `site.json` settings apply to the home page and canonical origin. Other pages still carry typeahead branding.

```
preview tunnel -> Bun on loopback -> local Tantivy <- Zig/ZKV <- relay, PLC, labels
                    |      |                               |
                    |      +-> local Marco <- Stream       |
                    +-> stats.db   control.db <- local control reads
```

On the homepage choose Following or Followers, then type a name, handle or DID. Account suggestions search everyone. Selecting one restores the search query and immediately narrows it. Switch tabs to keep the account, choose its handle to change it, or choose Everyone to clear it. The hosting server filter remains independent.

Global requests use the existing Worker handlers directly. Add exactly one of
`followingOf` and `followersOf` to either search endpoint with a handle or DID.
The gateway resolves the subject locally, reads a bounded set of follows, then
checks membership during ranking. For up to 1,024 members the query intersects
DID postings. Larger groups use a request-local hash set to check each rank
key's DID before reading the stored profile. Both paths retain the deadline,
moderation checks and final ranking. Sparse matches can still exhaust the
deadline. A file with a random key is shared
read-only with the index for the duration of that search. A second check
rejects an answer containing a DID outside the set. The lab rejects oversized
groups (400 pages), slow graph reads and concurrent scoped requests above three.
Scope pagination can overlap changes in the graph. This is the live
implementation, separate from synthetic scale tests.

## Isolated install

1. On a clean checkout with dependencies installed, run `bash deploy/preview/package.sh`. Copy the contents of `dist` and a Linux Bun executable to `/opt/ta66-live`. Use Bun 1.4.0. Check `git apply --check deploy/preview/scope.patch` in a disposable checkout and apply it there before building the slot binaries. Keep those binaries off production. The container needs bash 5.2, sed, nice, CA certificates and the slot's system libraries.
2. On a private host with systemd and Docker, restore a matched store and index under `/root/live66slot/data/{store,tantivy}`. Match the persisted index source ID to the environment in `provision.sh`. Put the built binaries and the slot supervisor in `/root/live66slot/app`. Verify the source cursor is still available. Run Marco with its own persistent graph and live ingest on loopback ports 17300 and 17302.
3. Seed `/root/live66slot/initial.json` once with a JSON array of three arrays. Supply control metadata including the policy_revision row, override rows (did, action, updated_at) and domain rows (domain, updated_at). No operator notes, tokens or request history are needed. The new control database creates a distinct generation. Subsequent edits are local. Reconcile policy before a migration.
4. Run `bash /opt/ta66-live/provision.sh` once as root on this separate host. Set SLOT_IMAGE to the local image and run `bash /opt/ta66-live/slot.sh`. The store pulls policy via its private loopback proxy. Only the gateway holds the local admin credential. Admin CRUD for overrides and blocked domains requires a bearer token on `/var/lib/ta66web/admin.sock`. Never expose this socket or the store and index ports through a tunnel.
5. Verify `/health/freshness` with the configured Host header on 127.0.0.1 port 18690. Run `bun integration.js` from the install directory against the isolated index. It creates temporary databases. After verifying catch-up, configure PUBLIC_PORT for the preview tunnel in gateway.env and restart ta66-live.service. Roll back by removing the preview ingress and restoring the prior preview service. No production route operation is involved.

## Operation and recovery

The slot supervisor restarts either child. Docker restarts the slot on boot. The gateway and its hourly backup timer are enabled in systemd. The gateway requires current relay, PLC, labels, moderation and index observations before serving actors. A graph failure disables scoped search independently. Freshness includes a known-handle probe and graph readiness. Check `/health/control` and `/stats` separately. The gateway records counters in local SQLite and refreshes the aggregate view every five minutes with hourly maintenance. Local stats include checks and internal searches such as /first. Traffic history begins with the instance. There is no shared edge result cache.

Keep at least 15 GiB free for merges and growth on this test host. Inspect free space before restoring, keep the original backfill and sealed graph, and retire temporary seed copies only after validation. Seven hourly SQLite backups are checked locally. To restore, stop ingress and the gateway, retain all current database files including WALs, restore the selected copies with the service account as owner and rotate the control generation after a rollback. Check slot adoption and replay before readmission. These copies do not protect against loss of the disk.

This preview is a single failure domain. It still needs an independent restore rehearsal, sustained traffic and regional latency comparisons, policy reconciliation and a costed redundancy plan before production routing. The evaluation collector and separate production service identity are not provisioned here.

## Qualification on 2027-01-01 UTC

Helsinki restored a standby snapshot taken at 06:32 UTC. After consuming
1,032,355 relay events the slot reported zero seconds of source lag. A
container restart returned 503 during downtime and resumed from the stored
cursor. A temporary hide rule changed the index override count from one to two
and back with the original policy hash. The local control generation is
independent. The host uses the directory name `fresh` for the active data mount.

Run `uv run --no-project python deploy/preview/smoke.py` for read-only public
checks. The repository smoke suite also submits an indexing request. On the
preview that request reached the local queue. The standard public smoke checks
passed. Across two sets of 20 paired GETs, ordered actor IDs matched. The
median from request start to first byte excluding connection setup was 111 ms
for production and 184 ms for the preview from the development machine. From
Helsinki those medians were 170 and 88 ms. This small sample does not establish
regional tail latency or justify a cutover. Production routing is unchanged.

The loopback search engine on the restored corpus sustained 36 requests per
second during ingestion for one minute. All 2,160 generated requests completed
successfully. Median was 16.6 ms, p95 23.1 ms and p99 27.7 ms. The distribution
used measured term lengths and limits. It excludes TLS, the gateway and scoped
queries.

### Follow search and US latency, 2027-01-01 UTC

Run `python3 scope-test.py` in the install directory as the gateway user on
the isolated host. It puts the 41st global hit for `alex` in groups on both
sides of the threshold and verifies the first scoped hit. It also checks
empty groups and subsequent global results. Run outside a ranking refresh.

A fixed 14.99M-profile restore tested four queries across eight scopes
(including global). The prior engine completed 25 of 32. The new one matched
all 25 ordered responses, completed 31 under concurrent testing and 32 on
repeat. A 2,000-member search timed out once. A 104,349-member follower search
for `as` fell from a deadline error to 53 ms inside the restored index. The live
preview still spent roughly 420 ms resolving and loading the group. Graph
membership and results are rebuilt on each request.

The gateway adds a Server-Timing entry with total handler duration in ms
and receipt time in Unix milliseconds as the description. Compare changes
in transit time from the same client. Clock offset prevents accurate one-way
measurements. The preview input waits 55 ms after typing for global searches
and account suggestions and 150 ms for graph searches.

A North American replay used sampled production alias-route traces from
December 18–24 UTC to rank plain alphanumeric query and limit pairs (8, 10
or 35). In December 25–31, 116 of 2,277 sampled requests were hits. Assuming
the top 1,000 pairs were always fresh everywhere would cover 158 additional
misses, or 12.0% total coverage. The sample omits most requests. This is a
projection for that strategy only. Keeping 1,000 entries current every minute
would require 16.7 refreshes/s even with one shared producer. Graph filters
must never reuse a global response. The preview has no edge result cache.

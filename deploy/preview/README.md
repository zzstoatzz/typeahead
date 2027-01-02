# Independent typeahead preview

The preview is offline and the production canary is disabled. See the
[Helsinki trial](../../docs/investigations/2027-01-02-helsinki.md) for the results.
Treat the setup below as a reproduction guide. Keep a restored host isolated
until ingestion, deletion handling and policy freshness have been verified.

The production Worker supported a 5% search canary. Only
successful searches from the approved reader and control generation at
the compared policy revision get the hel-1 response marker. Keep scope
acknowledgements intact. A new reader, policy change or restore requires
another comparison with production before updating the pins.

The preview has no access to production routing or the production control and statistics databases. Use its own hostname for API requests, profiles, indexing, stats and health. The `site.json` settings apply to the home page and canonical origin. Other pages still carry typeahead branding.

```
preview tunnel -> Bun on loopback -> local Tantivy <- Zig/ZKV <- relay, PLC, labels
                    |      |                               |
                    |      +-> local Marco <- Stream       |
                    +-> stats.db   control.db <- local control reads
```

The preview's `/architecture` map follows a search, a follower lookup or
live changes through this single host. The preview `/docs` and `/llms.txt`
describe the optional query parameters `followingOf` and `followersOf`
on both search methods. These pages are built into the gateway. They
share the site's layout and do not change the production route output.

The preview reader in `scope.patch` reuses prefix scans, collects sparse
matches per segment and falls back to the dense path above 4,096 hits.
It loads profiles on the search thread and caches up to 32,768 raw
profiles of at most 1 KiB each, keyed by immutable segment ID and document
ID. Each search still checks exclusions and graph membership.

On the homepage choose Following or Followers, then type a name, handle or DID. Account suggestions search everyone. Selecting one restores the search query and immediately narrows it. Switch tabs to keep the account, choose its handle to change it, or choose Everyone to clear it. The hosting server filter remains independent.

Global requests use the existing Worker handlers directly. Add exactly one of
`followingOf` and `followersOf` to either search endpoint with a handle or DID.
The gateway resolves the account locally and checks Marco readiness and
counts. Below 20,000 follows it reads up to 400 pages into a request-local
file. During global merge the index uses a 256 KiB bitmap per query to skip
documents whose DID cannot match. Each segment supplies a four-byte fingerprint
per document, built from its rank column and shared across generations until
the segment changes. A positive bit always requires an exact DID comparison
before hydration. No stored index format changes. For 20,000 and up, the
gateway creates a request-local Unix socket in the same directory. The index
asks it about up to 512 ranked candidates at a time before loading profiles.
Only Marco Filter drops matching the requested follow direction qualify.
Ranking continues until the pass fills its limit or exhausts the candidates.
This path needs global merge. The 20,000 cutoff is provisional.

Resolving a handle and reading profiles share the index admission queue
with searches. If an actor read reports `search admission exhausted`, the
gateway permits one retry within the original timeout while the slot is
healthy. At most one such retry can be in flight across the process.
Other errors propagate. Search keeps its own retry policy.

Both paths recheck returned DIDs against the live graph and check freshness
before responding. No membership persists across searches. Graph reads can
span multiple revisions. The gateway admits three simultaneous scoped searches.
One additional request can wait up to 100 ms for a slot. Further requests
and expired waits receive a 503 GraphBusy response.
Sparse matches can still exhaust the deadline. Deploy the patched index before
the gateway and restart both when upgrading from the file-only version.

## Cutover assessment · 2027-01-01 10:49 UTC

**Hold production on Fly.** The serving tests passed on the Helsinki
builder. The affordable target is unavailable and has not run this stack.
The builder alone costs $70.09/month. Project prices put a CX43 with IPv4
at $19.09 and a 120 GB volume at $9.20. Allowing $5 for the edge gives
$33.29/month before overages. Fly compute and provisioned disks were
estimated at $47.56/month excluding edge costs. The volume and CX43
have not been ordered.

### Paired public API reads

Two clients queried production and preview at the same time using HTTP/2
with compression, limit 8, on the tech.waow search route. Each sent the
first one through four characters of 20 names in order, 36 requests per
minute per hostname. All 160 pairs had identical ordered DIDs. Excluding
the first request per connection leaves 79 warm pairs per client.
Durations cover the complete response, including body transfer. The
p95 is the nearest rank. The sample covers short global searches only.

| Client and Cloudflare location | Fly median / p95 | Preview median / p95 | Preview faster |
| --- | ---: | ---: | ---: |
| Chicago via ORD | 67 / 94 ms | 158 / 224 ms | 0 of 79 |
| Helsinki via WAW | 154 / 329 ms | 70 / 91 ms | 69 of 79 |

The Chicago preview gateway p95 across all 80 reads was 6.6 ms.
The US API regression survives connection reuse. A separate Chicago
browser sample of 24 inputs saw a faster median result frame (237 vs
282 ms) but a slower p95 (477 vs 350 ms). Shorter input delay helps
the site and does nothing for third-party API clients. The Helsinki
client shares the origin's location and only samples one European path.

### Capacity and remaining checks

On the builder the local gateway completed 21,600 requests at 36/s
during live updates, with global p95/p99 of 22/29 ms and scoped
p95/p99 of 95/108 ms. Current service data occupied about 59 GB.
A separate synthetic import of 200M profiles built 20 partitions,
198,661,713 searchable profiles and 64.22 GB of indexes including
prefix files. That trial excluded a matching full store and growing
graph. The 160 GB target has no demonstrated capacity at that scale.

Before switching, restore a full independent backup to the intended
host, verify upstream replay, repeat load during updates on that host
and exercise the real edge ingress and monitoring. The alternate
Worker ran in isolation. Real notifications and remote restore remain
untested. Repeat control reconciliation at the write boundary, including
private reasons and late requests. The January 1 rollback rehearsal
identified one newer preview request to account for on a reverse move.
Do not replace the original route or retire the builder during rehearsal.

## Isolated install

1. On a clean checkout with dependencies installed, run `bash deploy/preview/package.sh`. Copy the contents of `dist` and a Linux Bun executable to `/opt/ta66-live`. Use Bun 1.4.0. Check `git apply --check deploy/preview/scope.patch` in a disposable checkout and apply it there before building the slot binaries. Keep those binaries off production. The container needs bash 5.2, sed, nice, CA certificates and the slot's system libraries.
2. On a private host with systemd and Docker, restore a matched store and index under `/root/live66slot/data/{store,tantivy}`. Match the persisted index source ID to the environment in `provision.sh`. Put the built binaries and the slot supervisor in `/root/live66slot/app`. Verify the source cursor is still available. Run Marco with its own persistent graph and live ingest on loopback ports 17300 and 17302.
3. For a new seed only, populate `/root/live66slot/initial.json` once with a JSON array of three arrays. Supply control metadata including the policy_revision row, override rows (did, action, updated_at) and domain rows (domain, updated_at). No operator notes, tokens or request history are needed. The new control database creates a distinct generation. Subsequent edits are local. Reconcile policy before a migration.
4. For a new seed run `bash /opt/ta66-live/provision.sh` once as root on this separate host. To recover an existing service instead, use the restore command below. Set SLOT_IMAGE to the local image and run `bash /opt/ta66-live/slot.sh`. The store pulls policy via its private loopback proxy. Only the gateway holds the local admin credential. Admin CRUD for overrides and blocked domains requires a bearer token on `/var/lib/ta66web/admin.sock`. Never expose this socket or the store and index ports through a tunnel.
5. Verify `/health/freshness` with the configured Host header on 127.0.0.1 port 18688. Run `bun integration.js` from the install directory against the isolated index. It creates temporary databases. Keep the gateway and monitor on the same loopback port. Connect the preview tunnel only after verifying catch-up. Roll back by removing the preview ingress and restoring the prior preview service. No production route operation is involved.

### Provision from a portable backup

On a clean replacement follow steps 1 and 2 first. Skip the initial JSON
seed. Run the following from the trusted receiver using a previously
verified encrypted archive. Keep the decryption key on the receiver.
Use a pinned destination with no running instance or ingress. Do not
run this against an existing deployment.

```bash
set -euo pipefail
age -d -i "$BACKUP_IDENTITY" "$ARCHIVE" |
  ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes "$REPLACEMENT" \
    'bash /opt/ta66-live/provision.sh --restore'
```

The installer refuses an existing state directory. It restores the two
SQLite databases, rotates the control generation and creates fresh
credentials. A partial install requires inspection before retrying.
Resume step 4 at slot startup. Verify the actual data mount before
recreating any container. The default is `/root/live66slot/data`.
The existing lab host uses `SLOT_DIRECTORY=fresh` instead. Never run
two writers on the same data.

A January 1, 2027 network-isolated container booted the gateway and
control proxy from a decrypted off-host backup. The gateway served stats
and evaluation history and returned 503 for searches with no slot.
The proxy replayed four requests for a stale generation and none for
the new generation at the end of the queue. The backup retained policy
revision 190 and 50,987 searches. Docker and systemd provisioning calls
were stubbed and slot files were placeholders. This covered the gateway
and control state only. Restore the actor store, index and graph separately.

## Operation and recovery

The slot supervisor restarts either child. Docker restarts the slot on boot. The gateway and its hourly backup timer are enabled in systemd. The gateway requires current relay, PLC, labels, moderation and index observations before serving actors. A graph failure disables scoped search independently. Freshness includes a known-handle probe and graph readiness. Check `/health/control` and `/stats` separately. The gateway records counters in local SQLite and refreshes the aggregate view every five minutes with hourly maintenance. Local stats include checks and internal searches such as /first. Traffic history begins with the instance. There is no shared edge result cache.

Keep at least 15 GiB free for merges and growth on this test host. Inspect free space before restoring, keep the original backfill and sealed graph, and retire temporary seed copies only after validation. Seven hourly SQLite backups are checked locally. To restore, stop ingress and the gateway, retain all current database files including WALs, restore the selected copies with the service account as owner and rotate the control generation after a rollback. Check slot adoption and replay before readmission. These copies do not protect against loss of the disk.

This preview is a single failure domain. Before any switch, confirm the
recovery and operating costs, reconcile policy and queued writes again,
and account for the separate evaluation publisher. The qualification
results below describe individual rehearsals.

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
the isolated host. It puts the 41st global hit for `alex` in groups at several
sizes and verifies the first scoped hit. It also checks
empty groups, sparse misses and subsequent global results. Run outside a ranking refresh.

A fixed 14.99M-profile restore tested four queries across eight scopes
(including global). The prior engine completed 25 of 32. The new one matched
all 25 ordered responses, completed 31 under concurrent testing and 32 on
repeat. A 2,000-member search timed out once. A 104,349-member follower search
for `as` fell from a deadline error to 53 ms inside the restored index. The live
preview still spent roughly 420 ms resolving and loading the group. These measurements predate the socket path.

With the socket path on January 1, 11 follower searches on the same restore
returned the same ordered DIDs as the file path. The same `as` request now
checked 1,024 candidates across two batches. Seven public probes returned eight
matches each with a median 92 ms gateway time and 258 ms client time. A
separate 913-member following test timed out for `as` on both implementations.
The socket also timed out for `alex` in this small set where the file path
succeeded. The preview uses files for that size.

After adding the segment fingerprints, the same 913-member case returned
seven results on all five public `as` probes. In an isolated 14.99M-profile
restore, 12 queries across nine group sizes (0 to 19,999, padded with
synthetic nonmembers above 913) completed 108/108 compared with 100/108
before. The 100 shared results matched in DID order. Median index time for
the 913-member group fell from 97 to 10 ms. The new trial started with the
copied index's page cache evicted. Readiness took 25 seconds on two CPUs.
Allow time and memory for rebuilding the table on restart and segment merges.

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

### Compare production controls before a rehearsal

The gateway checks the engine’s compiled moderation rules against the
bundled rules artifact. It also compares Tantivy’s policy digest with the
ordered overrides and blocked domains from one SQLite transaction. Check
`policy_match` on `/health/freshness`. A mismatch stops actor reads even if
both sides report the same revision. An admin write invalidates pending
polls and actor reads. Admission resumes after a new successful poll.

The preview keeps its own authority. From the repository root on a trusted
operator workstation with read access to production D1, pipe a single
snapshot to a verified preview SSH host. Keep the payload out of logs.
The export includes private indexing requests and excludes operator notes.

```sh
set -o pipefail
uv run --no-project python deploy/preview/reconcile.py --export |
  ssh -o StrictHostKeyChecking=yes "$PREVIEW_HOST" \
    'runuser -u ta66web -- python3 /opt/ta66-live/reconcile.py'
```

The receiver compares actual overrides and domains. Each database has
independent revision and sequence numbers. Preserve the original
`initial.used` with the control database to identify the source generation.
A generation mismatch, older source revision than the seed, snapshot older
than a minute, differing rules or more than 500 retained requests stops the
import. Resolve policy differences with the preview's local admin interface.
Never install a production secret on the preview host.

Exit 2 means the preview lacks a recent enough indexing request. Append
`--apply` to the **receiver** command to queue the latest outstanding
refresh per DID in one local transaction. It preserves existing rows and
uses local sequence numbers. Repeat the read-only check after a poll.
Exit 3 means the store has yet to acknowledge the checked local position
or its observations are stale. The cursor proves queue consumption, not
successful remote profile fetches. Check freshness and profile behavior
separately.

On January 1, 2027 UTC, one override and three blocked domains matched.
Thirteen requests in the seven-day window covered four identities. One
already had a newer preview request. The preview consumed the remaining
three, and a repeat check found zero pending. This is a point-in-time
check. Any future switch must account for writes during the transition
and repeat the check at the boundary.

### Private operator reasons

Routine comparisons and drills exclude the operator's private notes.
The actor policy digest therefore cannot establish admin list parity.
For an approved migration to a trusted destination, freeze policy edits,
reconcile policy first, and use a separate private pipe. Keep stdout off
terminals, logs and files. The destination and its backups will contain
the private notes once applied.

```sh
set -o pipefail
uv run --no-project python deploy/preview/reasons.py --export-private |
  ssh -o StrictHostKeyChecking=yes "$PREVIEW_HOST" \
    'runuser -u ta66web -- python3 /opt/ta66-live/reasons.py --check'
```

Exit 2 means missing notes. To fill them during migration repeat with
`--fill-empty` instead of `--check` on the receiver only. Repeat the
check and confirm local policy adoption before reopening traffic. The
transaction requires matching rules and edit times. It refuses to
overwrite differing nonempty reasons, preserves timestamps, and advances
the local policy revision for each updated row. Resolve conflicts with
the policy editor. A rollback after new policy edits requires comparing
the private metadata again in addition to the enforcement rules.

On January 1 the source had a reason on one override and three domains.
A read-only source query substituted synthetic text for all four fields.
A memory copy of the Helsinki database detected four missing reasons,
filled all four and then reported zero missing. Neither live database
was modified and no real reasons were exported.

## Recovery checks

Keep a restored instance off the public route. The index watermark says
when the bridge pushed, even if the store has no upstream connections.
A green index and a zero bridge lag alone are insufficient.

1. Restore the store and Tantivy into an empty directory. Verify file
   sizes and hashes before opening either database. Use a disposable
   copy for tests because opening it can advance durable state.
2. Start the matching binaries with networking disabled, a disposable
   bridge credential and the original index source ID. Set
   `STORE_OFFLINE=1`. Check the store's `/health` after the index starts.
   Wait for a successful push after any startup errors and verify the
   bridge position, index position and next change converge without a
   full resync. An offline restore must fail the gateway admission check.
3. Recover Marco from the manifest, directory, referenced shards and
   every subsequent committed change segment in order. Check the replay
   cursor before allowing ingestion to resume. Verify current graph
   membership and ingestion lag after reconnecting.
4. Restore the matching control and stats databases and original
   `initial.used`. Reconcile the control state before serving traffic.
   Start the store with upstreams enabled on an isolated route. Require
   the gateway's `/health/freshness` to pass and verify a new update
   reaches search. Check moderation, both follow directions and stats.

The January 1, 2027 local rehearsal verified 1,596 files (16.84 GB)
against SHA-256 digests recorded during a 76-second live copy.
At the snapshot clock the index served an exact handle, a prefix and
a Unicode query. On the real clock the stale index initially returned
503. The bridge replayed two changes and converged at 63,042,375.
On restart internal search returned 200 while disconnected. The
gateway admission function correctly rejected that store.

In a separate test a network-isolated Marco process opened the live
graph directory read-only in 98 seconds with two CPUs and a 5 GiB
store budget. Readiness passed after 102 seconds with 39,395,406 DIDs.
This demonstrates startup from existing files. The test did not verify
the final replay cursor or reconnect the copy to Stream.

This rehearsal did not recover from host loss. Keep an independently
restorable copy outside the host and repeat the checks on a clean
machine before relying on this procedure.

### Verify the saved relay cursor

Before reconnecting the restored copy, read `relay.cursor` from the
offline store's `/health` on port 8082. Use the committed position,
never the handed cursor, the index position or the graph sequence.
Run from a trusted operator machine with uv.

```sh
uv run deploy/preview/replay_check.py "$SAVED_RELAY_CURSOR"
```

The probe requests one event from the same bsky.network relay as the
store and requires the exact inclusive sequence. A different sequence,
timeout or unexpected frame requires investigation. Recheck against
a newer copy if needed. Never advance the cursor to skip a gap. This
check cannot establish continuity for PLC, labels or the graph.

On January 1, 2027 an approximately 33-hour-old position replayed
exactly. Requests for sequences 36961659024 and 36836659024 both
returned a commit at 36967392516, about 72 hours old. The relay did
not return an explicit error in either first frame. Retention can
change. An expired snapshot can miss profile updates even if later
health probes show the store caught up.

### Copy a running actor slot

From an approved empty replacement in Helsinki, confirm the source
container's actual `/data` mount. The lab uses `/root/live66slot/fresh`.
For a clean host the default mount source is `/root/live66slot/data`.
Use a pinned SSH host and the same package on both ends, including
`graph_copy.py`. The receiver needs the parent directory and enough space
for the slot plus 15 GiB reserve. Never pipe this private stream through
a workstation or save it unencrypted.

```bash
set -euo pipefail
umask 077
ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes "$SOURCE" \
  'python3 /opt/ta66-live/slot_copy.py --capture /root/live66slot/fresh' |
  python3 /opt/ta66-live/slot_copy.py --restore /root/live66slot/data
```

The sender opens the store manifest, log, SST files, Tantivy metadata
and segment files, then checks names and file identities again. It holds
the descriptors until the transfer finishes. A merge can temporarily
increase source disk usage. A changed file, unstable listing or low
space aborts the stream. Retry from scratch after resolving the cause.
The receiver accepts only known paths, checks the stream's SHA-256
digests, syncs files and validates the source ID and segment references
before publishing the directory. Both endpoints must be trusted.
The two engines commit independently. Only a successful boot and
bridge convergence prove this particular pair can replay. Run the
recovery checks above and verify upstream cursor availability before
using it. The slot copy excludes binaries, credentials, gateway state
and Marco. A running source is required for this transfer.

On January 1, 2027 the packaged stream restored 1,669 files
(16,848,492,655 bytes) on the same Helsinki host in 153 seconds
during live ingestion. A network-isolated container opened all
15,135,137 actors and served an exact handle, prefix and Unicode query
at the snapshot clock. On the real clock the bridge advanced from
63,090,689 to 63,090,765 without a resync. Index lag reached zero,
the policy hash matched the copied policy, and the gateway admission
check rejected the disconnected store. This did not test a remote disk
or reconnection to external feeds.

### Copy a running Marco graph

Run on a clean, approved replacement host in Helsinki with a pinned
SSH host key for the existing builder. Keep the public route disabled.
Install the preview package and pinned Marco image first. Use a private
/data with room for the graph plus at least 15 GiB free after restore.
There must be no existing /data/snap or competing writer. Do not route
the graph through a workstation.

```bash
set -euo pipefail
umask 077
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes "$SOURCE" \
  'python3 /opt/ta66-live/graph_copy.py --capture /data/snap' |
  python3 /opt/ta66-live/graph_copy.py --restore /data/snap
chown -R 10001:10001 /data/snap
bash /opt/ta66-live/graph.sh
```

Capture pins the manifest, directory, base shards, patches and a
contiguous prefix of committed replay segments. It targets 120 MiB/s.
Retry if a checkpoint races the initial pin. Budget one file descriptor
per pinned file on both hosts. Watch free space on the source because
retired files remain allocated until capture finishes.

Restore checks filenames, sizes against available space, SHA-256 digests
and the replay chain before renaming the staging directory. The stream
contains private data and its own checksums. Use authenticated transport
between trusted endpoints. For a read-only rehearsal, replace
`--restore /data/snap` with `--verify` and skip chown and startup.
That checks the stream without exercising storage or startup.

The new graph resumes from the saved cursor. Confirm Stream can replay
from there, wait for catch-up and verify membership in both directions.
Restore the actor store, index, controls and stats separately and run
the recovery checks above. A live copy requires a working source host.

On January 1, 2027 the on-host capture and verification pipeline
checked 9,476 files (41,516,011,768 bytes through segment 9,410)
in 334 seconds during a 36 requests/s gateway test. Separately,
a restored 103-file graph with 123,040 DIDs and 37 replay segments
reached readiness in a network-isolated container. The full-size
stream was verified without writing a second copy or crossing a
network. Its transfer time to another host remains unmeasured.

### Optional encrypted backup volume

This job is packaged but disabled. It requires a dedicated mounted
filesystem on independent storage, with enough free space for the
previous full set, the incoming full set, 24 small hourly copies,
filesystem overhead and 2 GiB reserve. It will not create, format,
attach or mount a device. Never use a production archive volume.
Do not store the age identity on the builder.

1. On an approved host with Linux, Python 3.11+, age, zstd and findmnt,
   mount the dedicated volume at `/mnt/ta66-backup` with a root-owned
   mode 0700 top directory. Configure persistent mounting by UUID.
   Write the public age recipient alone to `recipient.txt` at its root.
   Check it against the public key derived from the offline identity.
2. Create a root-only `/etc/ta66-vault.env` with `BACKUP_UUID` set to
   the filesystem UUID, `BACKUP_RECIPIENT` set to that public recipient,
   and `SLOT_DIRECTORY` set to `data` or the verified lab mount `fresh`.
   Confirm that the app data, graph and volume paths are correct.
3. Install `vault.service` and `vault.timer` as `ta66-vault.service`
   and `ta66-vault.timer` under `/etc/systemd/system`. Reload systemd.
   Run the service once and verify a full restore on a private machine
   before enabling the timer. The first full run can take many minutes.
4. Inspect `journalctl -u ta66-vault.service`. The monitor checks
   `/run/ta66-vault/status.json` when the environment file exists. It
   flags missing status, gateway backups aged two hours and full sets
   aged 26 hours. After reboot run the service before expecting green.
   Inspect abandoned `.writing-*` directories after an interrupted run.

The hourly job archives the gateway first. Once a day it also captures
the runtime, graph, actor slot and another gateway snapshot in sequence. These
are distinct checkpoints. The receiver verifies ciphertext checksums
by reading each file back, then renames the staged set before expiring
older sets. It keeps the latest full set and 24 hourly sets. A readback
does not prove decryption or application recovery. A mounted volume
can survive compute loss but is still writable by root on that host.
It does not protect against a compromised operator or a region outage.

On January 1 the Helsinki builder streamed the full actor slot in 190 s
and the graph in 444 s. Compression and age encryption produced
9,904,668,583 and 33,455,419,817 bytes respectively. Both streams
decrypted and decompressed to matching SHA-256 digests. Two generations
need about 86.72 GB plus gateway copies and filesystem overhead.
This measured the pipeline in memory without a backup volume.

During graph capture, the local gateway served 10,800 of 10,800
synthetic requests at 36/s with live ingestion. Global p95/p99 were
22/26 ms and scoped p95/p99 were 98/110 ms. Maximum sampled index
lag was 5 s. This excludes network latency and volume I/O.

Runtime capture includes only Bun, the supervisor, the baseline and
accelerated Zig stores and the scoped Tantivy binary. Before a slot
upgrade, review and update the SHA-256 pins in `runtime_copy.py` from
the release artifacts. Keep the matching git revision with each backup.
An unrecognized binary stops the backup before rotation. Use the
trusted checkout of that revision for restore, including the gateway
package, control proxy, launch scripts and verification code. Never
execute code supplied by the backup without checking those pins.
No environment files, tunnel credentials or private keys are included.

In a January 1 network-isolated drill, the runtime stream used
54,331,528 encrypted bytes. All five executables matched their pins.
The pinned Bun base below ran the restored index (15,136,331 actors)
without the builder's image. At the snapshot clock exact, prefix and
Unicode searches returned 200. At wall time the supervisor and control
proxy started, the bridge advanced from 63,101,544 to 63,101,584 with
zero resyncs and policy matched. Admission rejected the disconnected
store. A separate replay probe received the exact saved sequence
37,066,826,284. This used scratch disk on the same host.

On a private recovery host with a trusted temporary identity, mount the
volume read-only. Choose the full directory and the latest verified
gateway directory. Run the following only with empty destination paths
and no writers. Keep the decryption key off long-lived hosts. For a
clean replacement using the installer, pipe the gateway stream into
`bash /opt/ta66-live/provision.sh --restore` instead of the final
standalone restore command.

```bash
set -euo pipefail
umask 077
cd /opt/ta66-live
python3 vault.py --verify "$FULL"
python3 vault.py --verify "$GATEWAY"
mkdir -p /root/live66slot /data
age -d -i "$IDENTITY" "$FULL/runtime.zst.age" | zstd -dc |
  python3 runtime_copy.py --restore /root/live66slot/app
install -m755 /root/live66slot/app/bun /opt/ta66-live/bun
export SLOT_IMAGE=oven/bun@sha256:5ff609364c049b54eb0ff560ec96319729a972078ef2c755d758f0c6ef89c2d6
docker pull --platform linux/amd64 "$SLOT_IMAGE"
age -d -i "$IDENTITY" "$FULL/graph.zst.age" | zstd -dc |
  python3 graph_copy.py --restore /data/snap
age -d -i "$IDENTITY" "$FULL/slot.zst.age" | zstd -dc |
  python3 slot_copy.py --restore /root/live66slot/data
age -d -i "$IDENTITY" "$GATEWAY/gateway.zst.age" | zstd -dc |
  python3 recovery.py --restore /path/to/new-directory
```

Check pipeline exit codes before starting services. Set ownership for
Marco as described above, verify replay coverage and follow the recovery
checks. Reconcile moderation and any indexing writes after the backup.

### Portable control and statistics backup

Run from the repo root with a pinned SSH host and a trusted age recipient.
Keep the identity key off the server. The stream includes private requests
and moderation records. Never send it to a terminal or logs.

```bash
export BACKUP_IDENTITY="$HOME/.config/age/preview.key"
export BACKUP_DIR="$HOME/.local/share/typeahead-preview"
deploy/preview/pull-backup.sh ssh -o BatchMode=yes -o StrictHostKeyChecking=yes "$PREVIEW_HOST"
```

The receiver derives the public recipient from the local age key file.
Each pull tests a complete restore in private scratch before publishing
the encrypted file. A failed transfer exits nonzero and leaves previous
copies intact. Run on an independent receiver and monitor the last
successful pull. The script does not schedule transfers or prune archives.

For recovery, use a trusted copy on a private filesystem.

```bash
set -euo pipefail
umask 077
age -d -i "$BACKUP_IDENTITY" "$ARCHIVE" |
  uv run --no-project python deploy/preview/recovery.py --restore /path/to/new-directory
```

The new directory must
not exist. The output contains both databases and the original seed. Restore rotates
the local control generation before publishing the directory. A store
that has seen a later sequence will then replay retained requests and
refresh policy. Verification alone leaves the archive unchanged. Never
copy an old control database directly over a running one. The
two SQLite backups are individually consistent and taken sequentially.
Compare the restored policy and queued requests with the current authority
before switching. This manual copy is separate from the local hourly timer.
It excludes secrets, the store, the index and the graph.

### Public identity

Set `site.json` before building. The gateway serves the configured service
DID only when the origin exactly matches the HTTPS identity host. Keep
the preview on its own hostname with no identity claim and no indexing.
The sitemap, manifest and Wrapped links use the configured origin. The
public hostname is checked independently of the incoming Host header.

### Evaluation reports

The collector and public Worker share a Cloudflare KV namespace.
The alternate Worker serves GET requests to `/eval` and
`/eval/data.json` directly from that namespace on both hostnames.
This lets the collector verify publication immediately and keeps the
Helsinki importer from fetching its own mirror after a route change.
These requests do not hit the Helsinki stats database. Keep the KV
binding when replacing the Fly slots. No Fly slot is needed to read
the reports.
The hourly `ta66-eval.timer` reads the published snapshots through the
Worker's own public hostname configured as `evaluationOrigin` in
`site.json`. Keep that reader and the collector deployed when moving the
custom domain. No Cloudflare credentials are installed here. For a first
import or manual retry, run from the gateway installation directory.

```sh
runuser -u ta66web -- ./bun import-eval.js
```

This reads the upstream public run selector and downloads
only missing reports, serially. The repository archive code checks the
report schema and verifies the stored hashes. The command reads every
listed run back from local SQLite. Use a single importer at a time. Rerun
it before changing the hostname. No collection or third-party searches
are triggered. The gateway serves its local history during a reader outage.
The monitor flags three hours without a successful import check.
Separately it reads the local index and flags an absent, future or
30-hour-old latest run. This allows six hours beyond the daily cadence
for collection, publication and the hourly import. Check the collector
and both public readbacks before retrying an import.
Before retiring the original Worker, replace its evaluation reader and
verify `evaluationOrigin` against the same archive.

### Mixed traffic and follow changes

On January 1 the preview gateway handled 10,800 requests in five minutes
on loopback during 2,631 index change positions. Generated global requests
used production term length, dot and limit distributions. The 1,028
scoped requests were a synthetic addition using two accounts. Global p95
was 23.3 ms and scoped p95 was 96.5 ms. An earlier run stopped after a
burst of busy refusals and one failed actor lookup. The successful repeat
preceded the retry change. The isolated gateway then passed an injected
busy response, a stale response and repeated overload.

A separate read-only check compared recent sealed Marco events and live
membership with both public search methods through the preview gateway.
Ten active pairs and ten removed pairs matched in both directions for
80 checks. Each actor had to be globally searchable by its full handle.
Three other pairs lacked two visible profiles and were excluded. This
sample checked state after ingestion. It did not measure transition delay.

### Follow replay and interruption drill

A second Marco process opened the sealed 39.36M-DID base read-only,
with a private manifest, writable change directory and loopback-only
Jetstream v2 fixture. The fixture used a separate source cursor and
reconstructed events from local follow records with fresh timestamps.
An isolated gateway used the fixture source name and ports, its own
control and stats copies and the running actor index for reads.

- For four recorded pairs, compare absence, creation and deletion through
  both API names in both directions. All 48 searches returned the expected
  membership. The two graph directions converged within 13–14 ms of
  enqueuing the event, including a 10 ms polling interval. The four
  sequential API checks finished within 80–128 ms of each event. These
  times exclude upstream delivery.
- A 48,110-follower group also passed 16 checks, including a second
  record key for the same pair. Removing the first key kept membership.
  Removing the last key cleared it.
- After forcibly restarting the disposable process, it requested cursor
  80 with the fixture at 84. It recovered one retained follow and applied
  a deletion queued during the interruption. Eight API checks passed.
  The warm restart was already serving when first probed. Separately
  pausing the process for 5.5 seconds produced global 200 and scoped 503.
  Scoped search returned 200 with the deletion still applied on resume.

This tests replay on the same host. It does not measure end-to-end
delivery from the public network or recovery from losing the host.

### Local monitoring

The enabled `ta66-monitor.timer` runs every minute, including after a
reboot. Inspect `journalctl -u ta66-monitor.service` and the last service
result. The probe reads the gateway on loopback, checks the configured host,
the last successful poll and graph readiness, and checks Marco for bad
pages and failed segment writes or checkpoints. Cumulative error counts
stay visible until Marco restarts. Investigate the original error and
whether counters are increasing. A probe exception fails the service.

The probe also checks that the committed directory, shard bases and patches
exist and are nonempty, and that the remaining numbered replay segments
have no gaps. It reports a checkpoint older than 25 hours (24-hour trigger
plus one hour to finish) or no new durable segment for two minutes on the
busy live feed. Check ingestion and disk progress before restarting. These
checks do not validate payloads or detect loss of the newest segment alone.

The disk warning is at 15 GiB available on either the graph or web state
filesystem. This is an early warning for the current layout. Recheck space
separately before merges, imports or copies. A matching nonempty pair of
local backups must be younger than 90 minutes. This checks file age only.
Rehearse a restore separately. The probe checks the local control
database and search incident state too. It writes only a boolean and
timestamp to `/run/ta66-monitor/status.json` using atomic replacement.
Install the monitor unit together with the Python script so systemd
creates and preserves the runtime directory. The host sends no messages.

`GET /health/operations` exposes that summary. It responds 503 if the
last check failed, is missing, is 150 seconds old, or if the gateway
or graph is currently unready. Probe it from outside the machine.
Inspect the local journal for the specific cause. A 503 here does not
itself stop the gateway from serving otherwise healthy searches.

The alternate edge entry point uses the existing minute trigger to
read the summary through the dedicated ingress with a five-second
timeout. Two failed observations open an incident. Delivery uses the
existing alert bindings. Failed deliveries retry, and a webhook reports
recovery. The marker in KV is best effort across locations. Propagation
delay can duplicate or delay notifications. The gateway checks its local SQLite timestamp
on startup and every 15 seconds once ready. It attempts maintenance
once per UTC hour, including after a restart in an unserved hour.
The five-minute stats refresh and hourly job cannot overlap.
The timestamp records an attempt. Inspect cron_step_failed and
cron_budget_exhausted in the gateway journal for incomplete work.
The old Fly checks do not run in this alternate entry point.

On January 1, 2027 the public preview returned 200 before and after
a simulated transport outage in local workerd. Three consecutive
failures produced one incident and a successful read produced one
recovery at a local test receiver. The scheduled Worker and real
notifications have not been deployed for this preview.

### Search and profile quotas

The four XRPC methods share a local limit of 60 requests per minute per
client IP. A server configured in the gateway's private
`RATE_LIMIT_ALLOWLIST` gets 1,200 instead. The Worker and gateway use the
same exact, comma-separated IP matching. Keep the listener on loopback
behind the trusted tunnel because it supplies `CF-Connecting-IP`. Never
trust a direct client to supply that header. The gateway uses fixed
one-minute windows per process, so counts reset on restart and differ
from distributed edge counters.

The scoped path reserves its request before looking up a profile or
reading the graph. The nested search handler uses that same permit. Test
both quotas with synthetic addresses on an isolated listener. Before any
switch verify the approved exception list or arrange for the existing
edge check to stay authoritative without charging requests twice.

#### Optional edge routing for the entire public site

This path is disabled on the public preview. It allows the existing
Worker to keep both rate limit bindings and its private list. Only dedicated
ingress credentials are shared. The gateway still does search,
moderation, stats and scope checks.

- For an isolated rehearsal, use a separate gateway on loopback and
  a new random 32-byte secret encoded as 64 lowercase hex characters
  in `API_INGRESS_SECRET` on each side. Never use the admin or slot key.
  Do not put credentials in source, logs or browser code.
- Build `deploy/preview/edge-worker.ts` as the alternate entry point
  using the public Worker's compatibility settings and both rate limit
  bindings. Keep production configuration unchanged during rehearsals.
  The Worker and gateway share the public path list in `edge.ts`.
  The wrapper forwards site reads except evaluation reports and sends
  indexing POSTs to Helsinki.
  Indexing accepts the query string only. The Worker drops public request
  bodies, cookies and inbound authorization. It permits the local 302s for
  `/first` and `/request-indexing` and returns 503 for other redirects
  or transport failures. It never retries a failed search or write.
- The original handlers still serve preflight, legacy slot reads
  and the alert test. The alternate schedule checks Helsinki
  as described under local monitoring. Moderation uses the private socket
  by default. Reconcile changes before switching or rolling
  back. Restore the original entry point to roll back. Removing credentials
  alone will make reads fail.
- `API_INGRESS_ORIGIN` must be a dedicated HTTPS origin with no path or
  trailing slash. Bind it to the isolated gateway through a trusted tunnel,
  restrict it to the public paths, disable caching, and set the tunnel's
  HTTP Host to the configured site hostname. Keep the API origin outside
  the Worker route. Never redirect or log the authorization header.
- With the secret configured the gateway requires proof for site and
  API requests except OPTIONS and the headerless loopback freshness
  probe. Only the four XRPC GETs consume a permit from the edge.
  Page and indexing limits remain local. The Worker
  discards inbound credentials and derives the client IP from Cloudflare.
  Edge 429s stay at the edge and are absent from local gateway stats.
- Test both quotas, aliases, scoped reads, direct rejection and latency
  before considering a switch. Revert routing to the prior Worker before
  disabling the gateway credential. No route or binding is provisioned
  by the preview package.

`bun test deploy/preview/edge.test.ts deploy/preview/edge-worker.test.ts`
checks single-use permits and runs the alternate entry point in workerd
with Miniflare rate limit bindings, a synthetic allowlist and a fixture
origin. It verifies that requests 61 and 1,201 receive 429 across the
four methods, plus preflight, service identity and redirect handling.

On January 1, 2027 an isolated workerd run used SSH to reach a disposable
Helsinki gateway with separate databases. Both test tiers returned 200
for all four reads, with identical ordered DIDs on the two scoped aliases.
The canonical host build returned the service DID, homepage, docs,
architecture, stats, eval and freshness. The two local redirects passed.
The disposable databases gained four searches and one indexing request
using a synthetic identity and mocked identity services. A direct
unauthenticated search returned 403. This does not exercise
distributed Cloudflare counters, deployed secrets or public tunnel timing.

#### Optional moderation handoff

The public preview does not accept moderation requests. To rehearse
the existing operator API, configure a second independent random 32-byte
hex secret as `MODERATION_INGRESS_SECRET` on both isolated processes.
Keep the Worker admin credential at the edge and the gateway admin
credential in Helsinki. The gateway rejects reuse of the local slot,
admin or API ingress secret. Allow only the additional operator
routes on the private link. Never expose either Unix socket.

The Worker authenticates the operator, replaces the incoming bearer
with the dedicated moderation credential and forwards only GET
/admin/cursor, the two list GETs and POST/DELETE for overrides and
domain blocks. The gateway
verifies that credential before using the same handler and policy checks
as the private socket. Missing handoff configuration leaves the routes
disabled. No request falls back to writing the old control database.
GET /admin/cursor reads the committed relay position from the local
store and cron_last_attempt from the gateway stats database. It returns
503 on an unavailable store or invalid position. Before the first
hourly attempt the timestamp is null. No edge KV cursor is consulted.
After any change wait for slot adoption before relying on search. If a
write times out, list the rules before retrying.

On January 1, 2027 the local Worker runtime and a disposable Helsinki
control database exercised show, hide, clear, domain block and unblock.
The gateway rejected the public API credential on the moderation path.
Search returned 200 before a synthetic override and 503 without actors
while the copied policy differed from the live index. No production
credentials or live policy changes were involved.

### Rehearse writes during switch and rollback

Use the same pinned host as the read-only policy comparison. Only the
current control projection travels over SSH. The preview database opens
read-only and all rehearsal writes go to disposable in-memory copies.

```sh
set -o pipefail
uv run --no-project python deploy/preview/reconcile.py --export |
  ssh -o StrictHostKeyChecking=yes "$PREVIEW_HOST" \
    'runuser -u ta66web -- python3 /opt/ta66-live/rehearse.py'
```

The rehearsal checks the seed and policy, simulates a late write on
either side of each transition and repeats the replay until both queues
agree. It deliberately changes a blocked domain on one copy and requires
the comparison to stop. The reported forward and reverse counts exclude
the four synthetic requests. A nonzero reverse count is work to replay
if returning to the original authority.

For a real switch, keep one policy editor and pause policy edits during
the handoff. Repeat the read-only comparison after in-flight writes have
drained. A local generation, policy or request change during the adoption
check invalidates that check. Reconcile any late arrivals and recheck.
Before rollback, account for writes that landed on the preview and
confirm that the destination has consumed them. The rehearsal cannot
write production D1 or change routing. It does not prove that a live
traffic switch has drained writes or that profile updates succeeded.

### Response statistics and source icons

The public gateway accounts for each non-OPTIONS request after the final
graph check. This includes rejections before the Worker handles the request.
The nested Worker still records search performance. Standalone Workers and
the local administration socket count their own responses.

The homepage icon uses the instance's local renderer. For other icons the
gateway checks the brand list or the local traffic source table. A helper
uses Python 3 with a public IPv4 address pinned for each HTTPS connection
and rechecks redirects. No client cookies, authorization or gateway
credentials are passed to the helper. It accepts images up to 256 KiB and
has a 4.5 second process timeout. IPv6-only sources and unavailable icons
use the stats page fallback. Responses are sandboxed. The process cache
holds at most 128 entries and allows four concurrent external fetches.

### January 1, 2027, 23:44 UTC · 8 GiB preview

Two five-minute loopback runs used 36 searches/s through the live gateway
with ingestion enabled, including 1,028 scoped requests per run. During
a 51.4 s Marco checkpoint (278 MB of patches), one fourth concurrent
scope received GraphBusy. Four simultaneous requests reproduced that
failure and all four succeeded after adding the bounded wait.

The second run peaked at three concurrent requests and returned 10,800
valid responses. Its checkpoint was smaller (12 MB in 7.3 s). Global
p95/p99 was 8/19 ms and scoped p95/p99 was 44/67 ms. Ten-second samples
showed at most 5 s of index lag and 7 ms of graph lag. Public warm
median times over 39 requests per service were 100 ms on Fly and 172 ms
on preview via ORD, 159 ms and 69 ms via WAW. All 80 pairs including
cold requests had identical actor DID order.

An isolated workerd instance loaded the original, alternate and original
entry points in sequence. Both search aliases reached the serving Fly
slot, the public preview via a read-only adapter, then Fly again. Local
D1 search totals were 2, 2 and 4. This did not deploy a Cloudflare route
or test live credential provisioning. A separate in-memory rehearsal
with current control snapshots replayed one preview-only request and
four simulated writes with none pending, and refused policy drift.
Repeat reconciliation at the actual switch with policy edits paused.

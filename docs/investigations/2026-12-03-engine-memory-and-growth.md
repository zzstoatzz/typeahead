# Engine memory and the account growth behind the Dec 3 outage (2026-12-03)

Status: the growth is stopped, the accounts it added are removed, and the
engine's delete cost is fixed; see "what was done". The arena explanation
under "engine memory" was the first reading and was wrong about the cause.

## What happened

- 17:38 UTC: slot A (serving) stopped accepting pushes from its own store
  (`bridge.last_error: IndexUnavailable`). The machine had 24 MB
  `MemAvailable`, 25 MB of page cache, no swap, 7.07M major faults and no OOM
  kill: the engine was thrashing, not crashing. Engine RSS 1,210 MB, store
  577 MB, on 2 GB.
- 17:52 UTC: the index passed its 120 s lag limit and `/ready` answered 503.
  Unscoped search fell back to Bluesky; `pds` searches answered 503.
- ~18:31 UTC: route flipped to slot B with `--serving-slot-unhealthy`.
  `just smoke` passed.
- 18:33 UTC: slot A restarted. 18:40 UTC: slot A resized to 4 GB with
  `fly machine update`. `deploy/slot/fly.toml` still says 2 GB, so the next
  slot deploy puts it back. Slot B is unchanged at 2 GB.

Nothing flips the route by itself. The automatic behaviour is the Bluesky
fallback only.

## The growth

Hourly `snapshots` in `typeahead-stats`, total accounts:

| when (UTC) | total | per hour over the prior 6 h | with avatars, per hour |
| --- | --- | --- | --- |
| Nov 24–28 | 13.47M → 13.57M | about 1,100 | about 950 |
| Nov 28 18:00 | 13,606,162 | 2,841 | 1,214 |
| Nov 30 00:00 | 13,697,738 | 8,769 | 1,100 |
| Nov 30 12:00 | 14,280,949 | 59,809 | 4,485 |
| Dec 1 12:00 | 15,340,427 | 46,075 | 3,712 |
| Dec 2 12:00 | 16,599,451 | 58,850 | 4,226 |
| Dec 3 12:00 | 17,795,004 | 57,292 | 4,822 |

About 50,000 new accounts an hour since Nov 30, against 1,100 before. Fewer
than one in ten arrives with an avatar. Hidden accounts went from 11,414 to
58,110 over the same days.

### Cause, checked against PLC

Three samples of 1,000 consecutive operations from `plc.directory/export`:

| sample start (UTC) | ops/s | on `*.host.bsky.network` | carrying `atproto_kem` | genesis ops | median position in DID range |
| --- | --- | --- | --- | --- | --- |
| Nov 28 12:00 | 5.3 | 50 | 188 | 773 | n/a |
| Nov 30 12:00 | 19.4 | 997 | 997 | 16 | 2.2% |
| Dec 3 18:00 | 21.4 | 933 | 930 | 78 | 13.2% |

- Bluesky is updating every account it hosts to add an `atproto_kem`
  verification method. 87 PDS hosts appear in each sample, and within a host
  the operations run in DID order (ASCII order of the identifier) on 79 or
  80 of the 87.
- Each update reaches the relay as `#identity`, and the store creates any
  account it does not hold. The firehose had never shown these accounts
  because they have not posted since discovery began.
- The key was already on new accounts from other PDSes on Nov 28, so it comes
  from PDS software and this is a backfill of old accounts.

Projection, not measurement: 11.0 points of the range in 78 hours is 3.4% a
day, which reaches the end around Dec 29. At the yield so far (3.92M new
accounts over those 11 points) the rest adds about 31M, for a corpus near
49M. The yield can change across the range and the rewrite can stop.

Aside: 722 of the 1,000 operations in the Nov 28 sample were new accounts on
`pds.trump.com`, which is the smaller bump on Nov 28–29.

## Engine memory

The engine is linked against glibc and sets no allocator
(`services/tantivy/Cargo.toml`, `ldd /app/typeahead-tantivy`). `/proc/<pid>/smaps`
from both slots at about 20:10 UTC:

| | slot A | slot B |
| --- | --- | --- |
| engine up | 93 minutes, after indexing an hour of backlog | 39 hours |
| machine memory | 4 GB | 2 GB |
| anonymous | 623 MB | 516 MB |
| in 64 MB-aligned glibc arena heaps | 336 MB in 15 heaps | 489 MB in 17 heaps |
| main heap | 26 MB | 1 MB |
| other anonymous maps | 254 MB (two maps, 140 and 114 MB) | 20 MB |
| index files resident | 777 MB (`.term` 419, `.idx` 207) | 157 MB (`.term` 71, `.idx` 14) |
| threads | 10 | 12 |

Engine anonymous memory against uptime, same binary (the first and third rows
are from the Dec 1 note):

| slot | engine up | anonymous |
| --- | --- | --- |
| B | 2.5 hours | 132 MB |
| B | 39 hours | 516 MB |
| A | 9 days | 932 MB |

What this shows:

- On slot B, 95% of the engine's anonymous memory is in glibc's per-thread
  malloc arenas, and there are more arenas (17) than threads (12).
- The growth slows: about 400 MB in the first 39 hours, about 400 MB more
  over the next seven and a half days. A leak in the engine's own structures
  would not slow down.
- The code path fits. Every search and every write runs on
  `tokio::task::spawn_blocking` (`services/tantivy/src/server.rs`), whose
  threads are created and retired with load. glibc gives each new thread an
  arena, up to eight per CPU (32 here), and an arena only returns memory from
  its top. Buffers allocated on one thread and freed on another leave each
  arena holding its own peak.
- What the engine is known to hold is small beside this: one writer thread
  with its memory budget and one rank column per segment, shared between
  generations (`Generation::new` in `services/tantivy/src/engine.rs`).

What it does not show: smaps cannot tell free-but-retained memory from live
allocations inside an arena. That the arenas are mostly free memory is the
likely reading, not a measured one.

The second effect is visible on slot B: with the arenas holding 489 MB, only
157 MB of a 3.4 GB warmed index set is resident, so queries read from disk.

## What was done

- **Creation stopped** (5c83151, both slots by Dec 3 ~22:00 UTC). A bare
  `#identity` event only re-verifies an account the store already holds. New
  accounts went from about 52,000 an hour back to about 1,500.
- **The added accounts removed** (4eafa1d, d5b84be). A sweep forgot every
  account first seen between Nov 29 18:00 and Dec 3 21:20 UTC with no
  profile, posts, follows or followers: 4.42M on slot B, 4.39M on slot A.
  `snapshots` went from 18,276,715 (Dec 4 02:00) to 13,952,066 (03:00) and
  hidden accounts from 62,638 to 16,458.
  [Operating](../operating.md#remove-accounts-that-never-did-anything) has the
  procedure.
- **The engine's deletes made cheap** (f190ddc). See below.

Both slots are on 2 GB. Slot A's 4 GB lasted from the outage until its next
deploy.

## What held the engine's memory

Tantivy keeps every delete until the merges that were running when it was
made have ended. The engine replaced a document with `delete_term`, which
builds a term weight holding a 256-entry scoring table it never uses: about
1.2 KB for each replaced document (`Bm25Weight::new` in tantivy 0.27.0).

Slot A during its removal sweep on Dec 4, old engine, 2 GB:

| UTC | removed so far | engine heap | engine anonymous |
| --- | --- | --- | --- |
| 03:50 | 2.25M | 321 MB | 359 MB |
| 05:06 | 3.78M | 327 MB | 460 MB |
| 05:32 | 4.15M | 555 MB | 892 MB |
| 05:51 | 4.31M | 868 MB | 1,299 MB |

The heap was flat for 3.7M removals, then grew about 1.5 KB for each change
pushed once a merge of the largest segment began, until the machine had
49 MB available. The same thing at the normal write rate is the slow growth
in the table above: a merge of the 13M-document segment runs for an hour or
more at niceness 19, every replaced account in that time is pinned, and glibc
does not hand the freed heap back.

A batch now issues one `TermSetQuery` delete for all of its DIDs. With that
engine slot A's heap was 64 MB during the 81,458 removals of its last pass,
and its anonymous memory was 133 MB once the merge of 4.2M deleted documents
that followed had finished. Both slots have run it since Dec 4 09:45 UTC.

Still true and not changed: a merge of the largest segment needs 350 to
570 MB of its own while it runs (the "other anonymous maps" above), and the
store holds 350 to 420 MB.

## Not known

- How the new engine's memory behaves over days at the normal write rate;
  the old one took 39 hours to reach 516 MB. On Dec 4 at 18:25 UTC slot A's
  engine held 168 MB after 11.5 hours (133 MB at 2 hours) and slot B's 91 MB
  after 8.8 hours (63 MB at half an hour): about 3.5 MB an hour, against
  10.5 for the old engine between its 2.5 and 39 hour samples.
- Whether `MALLOC_ARENA_MAX=2`, set on both slots during the sweeps, did
  anything. It is not in `fly.toml` and neither slot has it now.
- What `atproto_kem` is for; no announcement was read.

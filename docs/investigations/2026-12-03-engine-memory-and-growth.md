# Engine memory and the account growth behind the Dec 3 outage (2026-12-03)

Status: investigation. The only production changes were the failover and the
slot A restart and resize listed under "what happened". Nothing here is a
shipped fix.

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

## Next

1. **Test the arena explanation on the standby.** Set `MALLOC_ARENA_MAX=2`
   for the engine on the standby slot and compare its anonymous memory with
   the other slot at the same uptime. It needs no new binary, so the route
   admission is unaffected. If anonymous memory stays near the fresh figure,
   the cause is confirmed and the fix is that variable or an allocator that
   returns memory (jemalloc or mimalloc; that is a new binary and goes
   through the upgrade procedure).
2. **Decide what to do with accounts known only from `#identity`.** The arena
   fix returns several hundred MB. It does not make a corpus of 49M fit: the
   warmed index set is 3.4 GB at 18M accounts. Options are more memory, or
   holding identity-only accounts in the store without indexing them until
   they have a profile or activity. That is a coverage decision.
3. **Slot B is serving on 2 GB** with an engine that is 39 hours old and on
   the path slot A took. Until 1 lands, restarting the standby and flipping
   every few days resets it.

## Not known

- Whether memory inside the arenas is free or live.
- How much of the engine's memory scales with the corpus rather than uptime.
- What the two large anonymous maps on slot A are (probably the writer's
  budget and an in-progress merge; not checked).
- What `atproto_kem` is for; no announcement was read.

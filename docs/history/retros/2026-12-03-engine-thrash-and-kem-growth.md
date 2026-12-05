# Serving slot thrashed out of memory; search was slow for four days first

Status: both slots run the fixed engine on 2 GB since Dec 4 09:34; slot B
serves since Dec 5 20:13. Times are UTC. The measurements are in the
[investigation note](../../investigations/2026-12-03-engine-memory-and-growth.md).

## What happened

The serving slot ran out of memory on Dec 3 and stopped indexing. For about
40 minutes unscoped search was answered by Bluesky, and 114 `getProfiles`
requests got 503 between 17:15 and 18:55. `pds` searches answer 503 in that
state; none were recorded.
The outage was the end of a four-day decline that nothing reported: cold
searches took two to three times as long from Nov 30, and a note written
38 hours before the outage had already measured the cause and changed nothing.

## Timeline

| time | event |
| --- | --- |
| Nov 25 → | free memory on both slots falls about 100 MB a day. |
| Nov 30 ~03:30 | Bluesky starts adding an `atproto_kem` key to every account it hosts. Each update arrives as `#identity` and the store creates the account: about 50,000 an hour against 1,100. |
| Nov 30 ~05:00 | slot B's store is OOM-killed. Slot A's free memory reaches 72 MB. |
| Nov 30 → Dec 3 | cold search averages 369, 288, 362 and 499 ms on the four days (10:00–18:00), against 126 to 168 ms on the nine days before. |
| Dec 2 03:20 | a capacity note measures 419 MB free on slot A and an engine holding 800 MB more than a fresh one. It is a proposal: resize to 4 GB, keep creating the accounts. Nothing is changed. |
| Dec 3 17:38 | slot A's engine thrashes (24 MB available, no OOM kill) and stops accepting writes. |
| Dec 3 17:52 | index lag passes 120 s and `/ready` answers 503. Unscoped search falls back to Bluesky. |
| Dec 3 ~18:31 | route flipped to slot B by hand. Smoke passes. |
| Dec 3 18:40 | slot A resized to 4 GB. |
| Dec 3 ~22:00 | both slots stop creating accounts from a bare `#identity` (5c83151). Growth returns to about 1,500 an hour. |
| Dec 4 02:00–03:00 | sweep removes 4.42M dormant accounts on slot B, the serving slot. |
| Dec 4 03:50–05:51 | the same sweep on slot A drives the old engine to 1.3 GB and the machine to 49 MB available. Restarted at 06:03. |
| Dec 4 06:54 | slot A gets the engine that issues one delete per batch (f190ddc). Its merge of 4.2M deleted documents finishes by 08:42 with the engine at 133 MB. |
| Dec 4 09:32–09:34 | latency matches slot B, route flipped to slot A, slot B deployed with the same image. Both back on 2 GB. |

## Root causes

1. **The engine pinned 1.2 KB for every replaced document while a merge
   ran.** `delete_term` builds a scoring table it never uses, and Tantivy
   keeps each delete until the merges running at the time have ended. A merge
   of the largest segment runs for an hour or more, so memory grew with
   uptime and glibc kept it. This was true before the rewrite: free memory
   was falling from Nov 25.
2. **A bare `#identity` event created an account.** That turned a key
   rotation at one host into 4.6M accounts that had never posted, each one a
   write that the engine then pinned.
3. **Nothing reports a slot running out of memory or search getting
   slower.** Readiness failed only once the index was 120 s behind. The
   Worker records cold latency every five minutes and nothing reads it.
4. **The route does not move by itself.** A fit standby was running the whole
   time. The outage lasted until someone flipped it.

## What went wrong in the response

- **The warning was filed as a proposal.** The Dec 2 note had the number that
  mattered (an engine 800 MB over a fresh one, on a 2 GB machine with 419 MB
  free) and its first plan item was to find that growth. It stayed a
  proposal while the slot ran out.
- **The first move was to buy memory.** Slot A went to 4 GB within ten
  minutes of the flip, which is also what the Dec 2 note proposed. It fixed
  nothing and had to be undone.
- **The first diagnosis was wrong.** The memory was read as glibc arena
  retention from one smaps sample, and `MALLOC_ARENA_MAX=2` was set on both
  slots on that reading. The heap was live: pinned deletes. The cause was
  found only by watching the heap grow during the sweep.
- **The sweep nearly repeated the outage on the standby.** It ran on slot A
  with the old engine and no memory limit to stop at, to 49 MB available.
- **The fix took three deploys and a restart on slot A, and each one started
  the long merge again**, because a merge does not resume. That added hours
  before the standby was fast enough to take the route.
- **Questions were asked that the criteria already answered**, including
  when the route tool refused a flip, and status came as long messages or as
  one sample. Slot B stayed on the old engine while the reason was being
  explained instead of being fixed.

## Action items

- [x] A bare `#identity` event only re-verifies an account the store holds
  (5c83151).
- [x] Dormant accounts from the rewrite removed on both slots
  (4eafa1d, d5b84be); the route admits a slot whose count was changed on
  purpose (f038b13).
- [x] One delete per batch (f190ddc), on both slots.
- [x] Both slots back on 2 GB.
- [x] Confirm the fix against the old engine's 516 MB at 39 hours of uptime.
  Slot A's engine heap was 168 MB at 11.5 hours, 186 MB at 25.4 and 213 MB at
  37.2 (Dec 5 20:06), about 2 MB an hour. It was measured two hours short of
  39 because slot A was then restarted for the image below.
- [ ] Cold search averaged 186 ms on Dec 4 after the flip (10:00–18:00),
  above the 126 to 168 ms of the days before the rewrite. Partly explained,
  from slot A at 18:30–18:50 on Dec 4:
  - The time is disk wait. Search threads took about 15 major faults for
    each cold search. The files a query reads are 3.2 GB (`.term` 1.38,
    `.idx` 1.44, `.fast` 0.29, `.fieldnorm` 0.08) against 1.1 GB of page
    cache, and the engine read 818 MB from disk in five minutes.
  - The Worker and the route lookup are unchanged: `transport.route.validate`
    is 83 ms against 72 to 88 before. The extra time is in
    `transport.fly.headers` (p50 116 ms against 88 to 105).
  - The rewrite is still running, and the store works harder than before it:
    11.5 commits a second against 3.1, 3.5 times the compactions, 1.6 times
    the disk writes and 2.7 times the niced CPU (Nov 27 against Dec 4,
    12:00–16:00). Writes to the index are back to normal, 18,500 an hour
    against 20,500.
  - The index keeps a tombstone for each of the 4.69M removed accounts, so
    it holds 18.7M documents for 14.0M accounts.
  - Not separated: how much each of the last two costs, and how much is one
    day's noise 12 hours after an engine restart. Compare the same hours on
    Dec 5 before changing anything.
- [x] Report slow cold search, an index that stops taking writes and search
  falling back to Bluesky: four Logfire alerts on existing spans, added
  Dec 5 ([operating](../../operating.md#alerts)). Replayed over Nov 22 to
  Dec 5 they match only on the incident: cold search from Nov 30, the index
  on slot A from 17:00 on Dec 3, the fallback from 17:48.
- [x] Report low memory on a slot. The heartbeat carries the machine's
  available memory (534756b) and each slot has an alert for under 400 MB
  across 30 minutes. Slot B has the image since 08:02 on Dec 5 and slot A
  since 20:15, after the route moved to slot B.
- [ ] Decide whether the route should move to a fit standby without a person.
- [ ] A merge starts over after a restart and runs at niceness 19. A deploy
  to the standby during a large merge costs hours.
- [ ] The Dec 1 capacity note is untracked and its plan is superseded.
  Commit it marked as such, or delete it.
- [ ] Process: a measurement that predicts an outage is acted on inside the
  standing criteria the day it is taken. Diagnose from a series, not one
  sample, before changing a setting.

# Read amplification on a cold search (2026-12-09)

Measured on standby slot A (shared-4x, 2 GB, binary 5a8d0281, plan
short-prefix-groups-v1), read-only, against `/debug/search` and the engine's
`/proc/<pid>/io`. The question: why one client saturates the volume, and how a
search could read less without a bigger machine.

## What the index holds

| file kind | bytes |
|---|---|
| doc store (`.store`, lz4, 16 KiB blocks) | 3.24 GB |
| term dictionaries (`.term`) | 0.72 GB |
| postings (`.idx`) | 0.38 GB |
| fast fields (`.fast`, the rank column) | 0.30 GB |
| field norms | 0.08 GB |
| total | 4.72 GB |

19,377,450 documents in 4 segments, 533,294 deleted. The machine has about
1.2 GB free for page cache, so most of the index is never resident.

## What a search reads

Every candidate is hydrated while a moderation policy is loaded: the whole
stored actor JSON is read and parsed. `hydrated_candidates` counts about 2 per
returned actor, but the second read is a prefetch-map hit (passes `Handle` and
`Any` walk the same heads), so disk reads are about one stored document per
returned actor.

A stored actor, from 1,000 actors that searches returned: mean 777 B of JSON,
p95 1,099 B. What the response needs (`did`, `handle`, `displayName`,
`avatar` CID, `labels`, `associated`, `createdAt`, PDS host) is mean 414 B as
JSON, and about 156 B (p95 366 B) in a compact binary form. `description`
(131 B mean), `banner_url`, the counts and `quality_score` are read on every
hydration and never returned by search.

## Where cold time goes

60 queries (30 random 3–5 letter prefixes, 30 sampled real queries), each run
cold then again; RTT subtracted.

| set | wall p50 / p95 ms | hydration p50 / p95 ms | hydration share |
|---|---|---|---|
| cold prefix, limit 100, first | 178 / 2,041 | 100 / 1,677 | 70% |
| cold prefix, limit 100, again | 17 / 187 | 5 / 152 | 55% |
| real query, limit 100, first | 29 / 1,952 | 9 / 1,284 | 53% |
| limit 10 (after the limit 100 run) | 2–4 / 9–13 | 1 / 1–2 | 24–29% |

3 of 60 first-run limit 100 searches hit the 2.5 s deadline.

## Bytes off the disk

30 cold limit 100 searches: the engine read 771 MB in 30 s (about 25 MB/s,
which is the volume's limit; idle background is about 3 MB/s). That is
14,369 disk reads averaging 72 KB, about 1 MB and 18 disk reads per returned
actor. A 40-search run read 1.5 GB for 813 returned actors (1.9 MB each).
Limit 10 cold searches read about 5 MB each.

A stored document is a 16 KiB lz4 block, a few KB compressed. The disk reads are
72 KB each and there are 18 per returned actor, which points at readahead:
the index is mmapped with no `madvise`, and `/data` (vdc) has
`read_ahead_kb = 512`, so each cold page fault reads around the faulted page.
Not yet proven by changing it.

## Recommended design, in order

1. Open the search reader with `MmapDirectory::open_with_madvice(path,
   Advice::Random)` (tantivy 0.27 has it), keeping the writer and merges on
   the default so merges still read sequentially. One change, no format
   change. Check on standby A with the same measurement: MB read per cold
   search, disk reads per returned actor, and limit 100 p95. Expected bound
   if readahead is the cause: a few pages per actor instead of ~1 MB.
2. If hydration still dominates after that, a response sidecar per segment:
   fixed 8-byte offsets keyed by doc id (155 MB for 19.4 M docs, small enough
   to stay hot) into uncompressed compact records (~156 B mean, so about
   2.3–3.0 GB on disk, not resident). One page read per actor instead of a
   16 KiB block read and decompress, and moderation reads `did`, `handle` and
   `labels` from it without parsing the full JSON. Written at segment build
   and merge, so it is a format change with a rekey.
3. Not worth it on its own: dropping `description`/`banner_url` from the
   stored JSON. It halves bytes per document but a random read still costs a
   block.

## Random advice on standby A (5256bc0), before and after

Same machine, same method for both builds: fresh boot, 11 min warm-up, then
two sets of 100 unseen random 3–5 letter prefixes at limit 100, the 154
sampled real queries at limit 100 (a first pass, then a warm pass), and one
client for 60 s on real queries. Old build: binary 5a8d0281, 14:42Z boot.
New build: binary 39ce5ca5, 15:06Z boot. Slot B served throughout and was
not touched.

| | old | new |
|---|---|---|
| cold failures (deadline) | 5/100, 10/100 | 0/100, 0/100 |
| real queries failing on the first pass | 6/154, 7/154 | 0/154, 0/154 |
| cold p50 / p95 / p99 ms | 254 / 2,400 / 2,522; 323 / 2,270 / 2,379 | 17 / 131 / 564; 23 / 130 / 519 |
| hydration p50 / p95 ms | 59 / 1,543; 162 / 1,574 | 5 / 75; 11 / 95 |
| disk read per 100 cold searches | 2,713 MB / 32,546 reads; 3,479 MB / 42,000 | 103 MB / 21,825; 112 MB / 20,825 |
| average disk read | 81 KB | 4.6–5.3 KB |
| engine read per returned actor | 860, 846 KB | 25.5, 24.4 KB |
| warm pass p50 / p95 ms | 139 / 1,712; 107 / 2,022 | 36 / 228; 34 / 59 |
| one client, 60 s | 6.3/s, 4 deadline failures, p99 1,987 ms, IO full 69% | 22.5/s, 0 failures, p99 91 ms, IO full 0.5% |

A 1→64 client ramp on the new build: 0 errors through 4 clients (88.8/s,
p99 89 ms, IO full ≤1%). From 8 clients searches are refused by the 4-permit
admission (86 at 8, 7,371 at 64) with 7 deadline failures over the 8 and 16
steps; IO full stays under 4%, so the limit there is admission and CPU, not
the disk.

Results: on the same data, the old and new builds returned byte-identical
bodies for 500 distinct real queries (from the last week of Worker spans,
with their own limits). Against slot B, 478/500 were identical; each of the
22 others involves actors that the two slots store differently (counts,
quality score, labels refreshed at different times).

Memory, every minute (`/proc/meminfo`, engine VmRSS): old build
MemAvailable 1,159–1,753 MB, engine RSS up to 615 MB; new build over 34 min
MemAvailable 1,178–1,256 MB, engine RSS up to 429 MB, page cache
1,087–1,270 MB.

Sync: 30 min of the new build, 230 bridge pushes, 10,752 applied,
0 errors, 0 conflicts, bridge lag at most 1 (old build's prior 30 min:
227, 10,902, 0, 0, 97). Over the second new-build window, 32 distinct
commits, sync lag at most 15 s, segments 5–8 as merges ran and finished.
`standby` reports A fit with its own binary named.

Every index file the engine has mapped carries the random flag (`rr` in
`/proc/<pid>/smaps`): 8 segments × 7 file kinds. The writer is opened on
the default directory in code; no merge was caught in progress, so its
mappings were not observed.

Not tested: merge duration and memory (the engine does not record a merge;
segment counts show they ran and finished), a merge's own mappings, a large
merge (the full-merge path), traffic through the Worker, and B on this build.

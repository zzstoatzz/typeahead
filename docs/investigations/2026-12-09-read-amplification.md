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

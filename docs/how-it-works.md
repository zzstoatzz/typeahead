# How typeahead works

Typeahead answers account search for AT Protocol apps: someone types a few
letters and gets matching accounts back. This page explains the running system
in five pictures. Procedures are in [operating](operating.md). The site has an
[interactive map](https://typeahead.waow.tech/architecture) of the same system,
written in [`src/pages/architecture.ts`](../src/pages/architecture.ts): change
both together.

## A search request

The diagram shows the default Fly path. When the [canary](operating.md#search-canary)
is enabled, the Worker first tries Helsinki for a random 5% of cache misses.
Only Fly answers can populate the shared cache. Both paths use the same
search limits and identity checks.

<img src="diagrams/search.svg" alt="An app sends a search to the public Worker, which answers from its cache when it can. On a miss it reads the route record and sends the query to the serving slot's search engine." width="600" />

The public Worker checks the parameters and the rate limit, then looks in its
cache, which keeps each answer for 60 seconds. On a miss it reads the route
record to learn which slot is serving, from a copy at most one second old, and
sends the query there. The slot's search engine matches handles and display
names by prefix, ranks them with an exact handle first, then by quality score
with a bonus for a handle that starts with the query, and returns the stored
profiles. A query of several words returns the accounts that match all of them
in the display name first; when those do not fill the answer, accounts with
any of the words in the display name or at the start of the handle follow. The
part of a handle after a dot matches only a query that has a dot
([handle-prefix ranking](investigations/2026-11-22-handle-prefix-ranking.md)).
Answers are public and the same for every caller.

## Inside one slot


Search is answered by a slot: one machine that keeps its own copy of every
account and its own search index. Two slots run; one serves and the other
stands by.

<img src="diagrams/slot.svg" alt="A slot runs a store process and a search engine. The store follows the relay, the PLC directory and the labeler, asks Bluesky for profiles and the Worker for policy, and keeps one record per account. An index bridge sends each changed account to the search engine, which answers the Worker." width="600" />

A slot runs two programs.

**The store process** is where accounts live. It follows the relay for account
events, the PLC directory for identity changes and the labeler for moderation
labels. It asks Bluesky's AppView for profiles and follower counts, and asks
the Worker every 30 seconds for moderation policy and indexing requests. It
keeps one record per account on disk and writes down every change it makes.
Nothing writes into a slot from outside: the store asks or follows.

**The search engine** holds one document per account, carrying what a search
result or a profile shows, and does prefix matching and ranking. Its port is
the only way into a slot.

**The index bridge**, part of the store process, reads the store's log of
changes and sends each changed account to the search engine on the same
machine. The engine stops answering when it has heard nothing from the store
for two minutes, so a slot whose store has stalled does not serve stale
results.

A supervisor starts both programs and restarts either one without stopping
the other.

## How an account gets in

<img src="diagrams/accounts.svg" alt="A relay event, a PLC identity change or an index request starts the work. The store records the account, verifies its handle, fetches its profile, applies policy, and the bridge sends it to the search engine." width="600" />

Three things bring an account to a slot's attention: an event from the
account on the relay, an identity change in the PLC directory, or a request
made with the "index this account" button, which the Worker records and every
slot picks up within 30 seconds. From there the store does the same work each
time. It creates or updates the record, verifies the handle against the
account's DID, asks Bluesky's AppView for the profile, and applies moderation
policy: labels, domain blocks and operator overrides decide whether the
account is shown. The index bridge then sends the account to the search
engine.

Bluesky's labels hide an account wherever it is hosted, with one exception. An
account hosted off Bluesky that Bluesky took down or suspended is shown while
Blacksky's app still serves it. Blacksky copies Bluesky's takedowns within
hours and leaves out the ones it disagrees with, so the store asks it a day
after the takedown, and every week for as long as the answer is yes.

A new account is created from something the account does: it signs up or is
reactivated, writes a record the store follows, or is asked for with the
button. An identity change alone, on the relay or in the PLC directory, only
re-verifies an account the store already holds. A PDS that rewrites every DID
document it hosts announces each as an identity change, and creating accounts
from those would index every dormant account on the network. The relay and the
PLC directory usually report the same operation seconds apart. The directory
names the operation each document was made by, so the store looks the account
up for the first report and passes over the second when the document it read
was made by that same operation.

A stored profile is asked for again when its account does something, or is
followed, and the last answer is more than 30 days old, or more than a day old
if Bluesky counted no followers then. An account with no
ranking score yet goes ahead of every other, since no search can rank it until
it has one, and so does one that was just followed and is stored with no
followers. Nothing goes through the stored accounts on a schedule, because
there are far more of them than a slot can ask about. An account that does
nothing and gains no follower keeps the profile it has.

A profile is replaced, not merged. When an account removes its display name,
description, avatar or banner, the next profile record on the relay or the
next answer from Bluesky's AppView clears it in the store and in search. Two
things are kept on purpose: a field the source could not be read for, and
follower, follow and post counts the AppView reports as zero, since an AppView
that has lost its counts also answers zero and ranking depends on them.

## Two slots and the route

<img src="diagrams/route.svg" alt="The public Worker follows a route record that names the serving slot. Two slots each follow the same sources on their own. A flip is one write to the route record." width="600" />

Two slots run the same build. Each follows the sources on its own and keeps
its own accounts and index, and they never talk to each other. The route
record names the one that serves; the other is the standby.

Changing which slot serves is one write to the route record. No machine is
restarted and nothing is deployed. The write is allowed only when the standby
reports the same build and moderation policy as the serving slot, data less
than two minutes behind, and an account count within 2%. The record keeps the
previous slot, so going back is the same kind of write.

This is how a slot is upgraded: deploy to the standby, check it, flip, then
deploy to the other.

## What runs where

<img src="diagrams/outside.svg" alt="Cloudflare holds the public Worker, the route record and its fresh copy, the control database, statistics and the image renderer. Fly holds the two slots. The relay, the PLC directory, the labeler and the Bluesky AppView are run by others." width="600" />

The accounts and the search index live only on the slots. Cloudflare holds
everything around them: the Workers, the route record, the control database
that carries moderation policy and index requests to the slots, and the
request statistics behind `/stats`. The slots read the relay, the PLC
directory, the labeler and Bluesky's AppView, and write to none of them.

Procedures: [operating](operating.md).

The unlisted [evaluation page](evaluation.md) reads saved benchmark snapshots.
Its standalone collector and publisher are separate from the search and
statistics paths. The collector runs daily with shared request quotas and publishes
saved reports to KV. Corpus statistics read fixed-size index metadata, maintained
with actor commits; missing counters remain unknown. Health reporting does not
enumerate queues or files. See [statistics isolation](operating.md#statistics-isolation).

## Changing the pictures

The five pictures are written by one script,
[`diagrams/build.py`](https://tangled.org/zzstoatzz.io/typeahead/blob/main/docs/diagrams/build.py).
Every part names an icon slot, and the script holds a default icon for each, so
a part looks the same wherever it appears. Edit the script and run it; do not
edit the SVG files.

Replacing a default icon with a Doodl drawing is not built. The model to follow
is how ZDS does it:
[slots with bundled defaults, and a config that pins a drawing to a slot](https://tangled.org/zat.dev/zds/blob/56918b12276a425b66c3b78f1822b70600f25b1c/docs/iconography-proposal.md).
That link is pinned to a commit so it keeps working if the file moves. A
drawing would have to be inlined into the SVG when the script runs, because
these files are shown as images and an image cannot load another file.

## Account verification

The reputation page reads the selected DID's verification backlinks from
Constellation and its badge decision from Bluesky's public AppView. Either
source can contribute issuer records. Expanding the section fetches issuer
profiles and reads the records through Slingshot in batches. A record matches
when its subject DID, handle and display name agree with the current Bluesky
profile. Each date opens the underlying record. The directory pages through
the Bluesky relay's repositories for `app.bsky.graph.verification`, including
accounts that may since have removed their records. Missing evidence and
unavailable services are shown separately. Verification is informational and
has no effect on search rank.

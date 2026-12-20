<a href="https://typeahead.waow.tech"><img src="docs/typeahead.svg" width="72" height="72" alt="typeahead" /></a>

# [typeahead](https://typeahead.waow.tech)

find people across [AT Protocol](https://atproto.com). search by handle or display
name, or look up a public profile—no sign-in required. use it on the web or add
account search to your app.

[try a search ↗](https://typeahead.waow.tech/) · [API docs](https://typeahead.waow.tech/docs) · [who’s using it?](https://typeahead.waow.tech/stats) · [who comes up first?](https://typeahead.waow.tech/first)

## use

```sh
curl 'https://typeahead.waow.tech/xrpc/tech.waow.typeahead.searchActors?q=nate&limit=10'
```

get matching accounts and their public profile details. you can also narrow a
search to an account hosting server ([PDS](https://atproto.com/specs/account))
with the `pds` parameter, including accounts with custom-domain handles.

The [account report](https://typeahead.waow.tech/reputation) shows ranking,
moderation, and verification. Expand verification to inspect individual issuers,
compare the names they recorded, or browse the verifier directory.

On the [stats page](https://typeahead.waow.tech/stats), choose a preset or open
**custom** to enter or paste UTC timestamps. Drag across the traffic plot on a
desktop, or tap both endpoints with **custom** open on a phone. **Apply range**
updates the chart, activity totals, and shareable link together. If an endpoint
falls between recorded buckets, the editor shows the interval that Apply will use.

building an app? the [API docs](https://typeahead.waow.tech/docs) cover search,
profile lookups and the Bluesky-compatible search endpoint.
[llms.txt](https://typeahead.waow.tech/llms.txt) has a text version.

## develop

install [Bun](https://bun.sh/), [Node.js](https://nodejs.org/) 22.18 or newer,
and [just](https://just.systems/), then:

```sh
bun install          # install dependencies
bun run dev          # start the local API and website with cf
just check           # check types, lint, tests and deployment builds
```

see [development](docs/development.md) for the Zig and Rust services, their
tests and the deploy commands. local services need runtime configuration and
credentials.

The [evaluation](docs/evaluation.md) compares saved runs against Bluesky and Tern, with
adjustable scoring, agreement with both over time, serving-time breakdowns,
retained history and an isolated runner scheduled independently of the public
app.
Statistics read counters maintained with index commits; they never start a
corpus scan. See [statistics isolation](docs/operating.md#statistics-isolation).
Worker serving traces use the existing Logfire project; see
[timing boundaries](docs/investigations/2026-11-16-worker-tracing.md).

## docs

[docs/](docs/README.md) has [how it works](docs/how-it-works.md) in five
pictures and how to operate it. repository workflows are in
[AGENTS.md](AGENTS.md).

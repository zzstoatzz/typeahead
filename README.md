<a href="https://typeahead.waow.tech"><img src="docs/typeahead.svg" width="72" height="72" alt="typeahead" /></a>

# [typeahead](https://typeahead.waow.tech)

actor search for [atproto](https://atproto.com): find accounts by handle or
display name from your app, with no key or sign-in. it reads the relay's
firehose itself and answers from its own index, and it also serves Bluesky's
`app.bsky.actor.searchActorsTypeahead` as a drop-in alias.

**live:** [typeahead.waow.tech](https://typeahead.waow.tech) · [stats](https://typeahead.waow.tech/stats)

## use

```sh
curl 'https://typeahead.waow.tech/xrpc/tech.waow.typeahead.searchActors?q=nate&limit=5'
```

the response has the shape of Bluesky's typeahead without viewer state, so
switching is a change of host. send `X-Client: your-domain` from a server to be
credited on the stats page; browsers are credited by `Origin`. the
[API docs](https://typeahead.waow.tech/docs) cover limits, errors, the `pds`
filter, profile lookups and a [sign-in handle picker](https://typeahead.waow.tech/docs#sign-in),
and [llms.txt](https://typeahead.waow.tech/llms.txt) has the same as plain text.

`getProfile` and `getProfiles` include the last indexed PDS origin in `pds`
when available. it can lag a migration. a missing field means the host is unknown.

## develop

needs [Bun](https://bun.sh/), [Node.js](https://nodejs.org/) 22.18 or newer and
[just](https://just.systems/).

```sh
bun install          # install dependencies
bun run dev          # start the local API and website with cf
just check           # check types, lint, tests and deployment builds
```

## docs

[docs/](docs/) explains how the system works and how to operate it.

The [single-host preview](deploy/preview/) is offline. The [Helsinki trial](docs/investigations/2027-01-02-helsinki.md) explains why production search remains on Fly.

## license

[MIT](LICENSE)

import { docsPage } from "../../src/pages/docs";
import { llmsTxt } from "../../src/pages/llms";
import { diagram } from "./diagram";

const example = "/xrpc/tech.waow.typeahead.searchActors?q=alex&followingOf=zzstoatzz.io";
const directions =
  "followingOf searches accounts the named account follows. followersOf searches accounts that follow it.";
const usage =
  "Supply one handle or DID in exactly one of these parameters. Both search endpoints apply the filter before the result limit.";
const errors =
  "A missing target returns 404. A stale or unavailable graph returns 503. Retry later with the same filter.";
const section = `<section id="follows">
<h2>Search a follow list <a class="anchor" href="#follows" aria-label="Link to follow filters">#</a></h2>
<pre><code>GET ${example.replaceAll("&", "&amp;")}</code></pre>
<p>${directions.replace(/follow\w+Of/g, "<code>$&</code>")} ${usage}</p>
<p>${errors}</p>
</section>`;
const docs = docsPage()
  .replace('    <section id="pds">', section + '\n    <section id="pds">')
  .replace(
    "<dt><code>pds</code>",
    '<dt><code>followingOf</code></dt><dd>Optional. <a href="#follows">Accounts this person follows.</a></dd><dt><code>followersOf</code></dt><dd>Optional. <a href="#follows">Followers of this person.</a></dd><dt><code>pds</code>',
  )
  .replace("Profile responses are cached for five minutes.", "Profile responses are uncached.")
  .replace(
    "Search responses are edge-cached for 60 seconds; changes may take longer to arrive through ingestion.",
    "Search responses are uncached. Changes appear after ingestion and indexing.",
  );
const agents = llmsTxt()
  .replace(
    "## PDS preference",
    `## follow filters

GET https://typeahead.waow.tech${example}

${directions}
${usage}
${errors}

## PDS preference`,
  )
  .replace("The preference is part of the edge cache key. ", "")
  .replace(
    /## architecture[\s\S]*?## etiquette/,
    `## architecture

A single Helsinki host runs a Bun gateway, a Zig actor store backed by ZKV,
a Tantivy search index and a Marco follow graph. Stream supplies graph changes.
The gateway keeps local statistics and moderation rules in SQLite.

## etiquette`,
  )
  .replace("responses are edge-cached for 60s.", "search and profile responses are uncached.")
  .replace(
    "status — those need the caller's graph, which typeahead does not hold. edge-cached 5 minutes.",
    "status. Follow filters use the public graph.",
  )
  .replace(/ Only a manual operator failover[^\n]+/, "");
export const reference = new Map([
  ["/docs", docs],
  ["/llms.txt", agents],
  ["/architecture", diagram],
]);

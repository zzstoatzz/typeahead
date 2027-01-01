import { node, renderDiagram, type Part, type Step } from "../../src/pages/architecture";

function singleHostMap(parts: Part[], wires: string[], background: string, label: string): string {
  return `<svg class="map" id="map" viewBox="-1 0 346 424" role="group" aria-label="${label}">
    ${background}
    ${wires.map((d) => `<path class="wire" d="${d}"/>`).join("")}
    <g id="flows"></g>
    ${parts.map(node).join("\n    ")}
  </svg>`;
}

// Coordinates run from source to destination so the map shows data flow.
const request = "M160 25H180",
  tunnel = "M253 46V57H154V91",
  rules = "M180 113H160",
  query = "M87 135V173",
  scope = "M127 135V154H253V173",
  index = "M87 255V217",
  policy = "M180 124H170V237H130V255",
  follow = "M253 357V217",
  identity = "M130 357V299";
const wires = [request, tunnel, rules, query, scope, index, policy, follow, identity];
const parts: Part[] = [];
function add(
  id: string,
  group: Part["group"],
  art: Part["art"],
  x: number,
  y: number,
  name: string,
  sub: string,
  href: string,
  facts: Part["facts"],
  near: string[],
  paths: string[],
) {
  parts.push({ id, group, art, at: [x, y, 146, 44], name, sub, tech: sub, href, facts, near, paths });
}
add(
  "app",
  "app",
  { icon: "app" },
  14,
  2,
  "your app",
  "search box",
  "/docs",
  [
    ["input", "A prefix and optionally an account to search within."],
    ["result", "Ranked profiles with handles and DIDs."],
  ],
  ["edge"],
  [request],
);
add(
  "edge",
  "cf",
  { logo: "cloudflare" },
  180,
  2,
  "Cloudflare",
  "tunnel",
  "/docs#behavior",
  [
    ["route", "HTTPS requests reach one host in Helsinki."],
    ["cache", "Search and profile responses are private and uncached."],
  ],
  ["app", "api"],
  [request, tunnel],
);
add(
  "api",
  "app",
  { icon: "control" },
  14,
  91,
  "gateway",
  "Bun",
  "/docs",
  [
    ["checks", "Rate limits, index freshness and moderation."],
    ["scope", "Checks graph freshness and verifies membership before returning matches."],
  ],
  ["edge", "state", "engine", "graph"],
  [tunnel, rules, query, scope],
);
add(
  "state",
  "fly",
  { icon: "route" },
  180,
  91,
  "local state",
  "SQLite",
  "/stats",
  [
    ["control", "Stores moderation rules and indexing requests."],
    ["stats", "Counts traffic to this instance."],
  ],
  ["api", "store"],
  [rules, policy],
);
add(
  "engine",
  "fly",
  { logo: "tantivy" },
  14,
  173,
  "search",
  "Tantivy",
  "/reputation",
  [
    ["ranking", "Finds matching handles and display names."],
    ["filters", "Applies group membership during search, before limiting results."],
  ],
  ["api", "store"],
  [query, index],
);
add(
  "graph",
  "fly",
  { icon: "relay" },
  180,
  173,
  "follow graph",
  "Marco",
  "/docs#follows",
  [
    ["direction", "Looks up who an account follows or who follows it."],
    ["size", "For large groups the gateway checks batches of candidates."],
  ],
  ["api", "stream"],
  [scope, follow],
);
add(
  "store",
  "fly",
  { logo: "zig" },
  14,
  255,
  "actor store",
  "Zig + ZKV",
  "https://tangled.org/zzstoatzz.io/zkv",
  [
    ["updates", "Merges profile, identity and moderation changes on local disk."],
    ["output", "Sends changes to the search index."],
  ],
  ["feeds", "state", "engine"],
  [identity, policy, index],
);
add(
  "feeds",
  "net",
  { logo: "atproto" },
  14,
  357,
  "network",
  "AT Protocol",
  "/docs",
  [
    ["live", "The relay carries account and profile events."],
    [
      "also",
      "PLC supplies identity data, Bluesky enriches profiles and a labeler supplies moderation labels.",
    ],
  ],
  ["store"],
  [identity],
);
add(
  "stream",
  "net",
  { icon: "clock" },
  180,
  357,
  "Stream",
  "archive + live",
  "https://stream.waow.tech",
  [
    ["history", "The archive supplied the initial graph."],
    ["live", "New follows and unfollows update Marco continuously."],
  ],
  ["graph"],
  [follow],
);

const stories: { name: string; steps: Step[] }[] = [
  {
    name: "a search",
    steps: [
      {
        words: "Your app sends <b>alex</b> through Cloudflare to Helsinki.",
        lit: ["app", "edge", "api"],
        paths: [request, tunnel],
      },
      {
        words: "The gateway checks freshness and applies local moderation rules.",
        lit: ["state", "api"],
        paths: [rules],
      },
      {
        words: "<b>Tantivy</b> ranks matches. The gateway returns profiles to your app.",
        lit: ["api", "engine"],
        paths: [query],
      },
    ],
  },
  {
    name: "followers",
    steps: [
      {
        words: "Choose <b>followers of</b> an account. The gateway resolves its handle to a DID.",
        lit: ["app", "api", "engine"],
        paths: [request, tunnel, query],
      },
      {
        words: "<b>Marco</b> supplies membership. For large groups it checks batches of candidates.",
        lit: ["api", "graph"],
        paths: [scope],
      },
      {
        words:
          "Search filters <b>before</b> taking the top matches. The gateway rechecks membership before replying.",
        lit: ["api", "graph", "engine"],
        paths: [query, scope],
      },
    ],
  },
  {
    name: "live updates",
    steps: [
      {
        words: "Account events and local policy changes reach the <b>actor store</b>.",
        lit: ["feeds", "store", "state"],
        paths: [identity, policy],
      },
      {
        words: "The store updates the <b>search index</b> on the same machine.",
        lit: ["store", "engine"],
        paths: [index],
      },
      {
        words: "Independently, <b>Stream</b> sends follows and unfollows to the graph.",
        lit: ["stream", "graph"],
        paths: [follow],
      },
      {
        words:
          "If the graph falls behind, scoped searches return <b>503</b>. Global search can keep serving from a fresh index.",
        lit: ["api", "graph", "engine"],
        paths: [scope, query],
      },
    ],
  },
];
const background =
  '<g class="fly"><rect class="zone" x="5" y="65" width="330" height="248" rx="12"/><text class="where" x="15" y="82">Helsinki · one host</text></g><g class="net"><rect class="zone" x="5" y="331" width="330" height="82" rx="12"/><text class="where" x="15" y="348">data sources</text></g>';
const description = "Follow a search, a follower filter or a live update through typeahead in Helsinki.";
export const diagram = renderDiagram(
  parts,
  stories,
  singleHostMap(parts, wires, background, description),
  description,
);

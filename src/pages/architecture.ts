import { FAVICON } from "../types";
import { LOGOS } from "./architecture-logos";
import { THEME_HEAD, THEME_CSS, THEME_SCRIPT, ogTags } from "./theme";

/** The interactive map of the running system. The facts are the ones in
 *  docs/how-it-works.md: change both together. */

/** The same drawings as docs/diagrams/build.py, on a 24 by 24 grid. */
const ICONS = {
  app: '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18h2"/>',
  control: '<path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="2.5"/><circle cx="8" cy="17" r="2.5"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3.5 2"/>',
  route: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M9 13h6M9 17h4"/>',
  relay: '<circle cx="12" cy="12" r="1.8"/><path d="M8.1 8.1a5.5 5.5 0 0 0 0 7.8M15.9 8.1a5.5 5.5 0 0 1 0 7.8M5.3 5.3a9.5 9.5 0 0 0 0 13.4M18.7 5.3a9.5 9.5 0 0 1 0 13.4"/>',
  plc: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><circle cx="8.5" cy="10.5" r="2"/><path d="M5.5 16c.5-1.5 1.6-2.2 3-2.2s2.5.7 3 2.2M14.5 10h4M14.5 14h4"/>',
  labeler: '<path d="M3.5 11.5v-8h8l9 9-8 8z"/><circle cx="7.8" cy="7.8" r="1.3"/>',
};

type Art = { logo: keyof typeof LOGOS } | { icon: keyof typeof ICONS };
export type Part = {
  id: string;
  /** which platform's color it takes */
  group: "app" | "cf" | "fly" | "net";
  art: Art;
  /** x, y, width, height on the map */
  at: [number, number, number, number];
  name: string;
  sub?: string;
  slot?: "A" | "B";
  /** what it is built with, and where to read more about that */
  tech: string;
  href: string;
  facts: [string, string][];
  /** what lights up with it, and the wires between them */
  near: string[];
  paths: string[];
};
type Slot = "A" | "B";
export type Step = { words: string; lit: string[]; paths: string[]; serving?: Slot; standby?: string };

const SOURCES = { relay: 47, plc: 129, bluesky: 211, labeler: 293 };
const FEEDS = Object.keys(SOURCES);
const intoStore = (x: number, slot: Slot) => `M${x} 398V380H${slot === "A" ? 88 : 252}V348`;
const toStores = (x: number) => [intoStore(x, "A"), intoStore(x, "B")];
const RULES_A = "M326 94H341V380H88V348", RULES_B = "M326 94H341V380H252V348";
const TO_WORKER = "M112 36V74", TO_CACHE = "M62 114V130", TO_RULES = "M210 94H222", TO_ROUTE = "M198 114V130";
const INDEX_A = "M88 308V290", INDEX_B = "M252 308V290";
/** The Worker to the search engine of the slot that serves. */
const ASK = { A: "M170 114V194H148V250", B: "M170 114V194H192V250" };

const engine = (slot: Slot): Part => ({
  id: `engine${slot}`, slot, group: "fly", art: { logo: "tantivy" }, at: [slot === "A" ? 18 : 182, 250, 140, 40], name: "search engine", sub: "Tantivy",
  tech: "Tantivy 0.27, in Rust", href: "https://github.com/quickwit-oss/tantivy",
  facts: [["finds", "handles and names by prefix"], ["ranks", "exact handle, then quality score"], ["safety", "stops if 2 minutes out of date"]],
  near: [`store${slot}`], paths: [slot === "A" ? INDEX_A : INDEX_B],
});
const store = (slot: Slot): Part => ({
  id: `store${slot}`, slot, group: "fly", art: { logo: "zig" }, at: [slot === "A" ? 18 : 182, 308, 140, 40], name: "store", sub: "zkv",
  tech: "zkv, our key-value store in Zig", href: "https://tangled.org/zzstoatzz.io/zkv",
  facts: [["holds", "one record per account"], ["where", "this machine’s own disk"], ["then", "feeds the search engine"]],
  near: [`engine${slot}`, ...FEEDS, "rules"],
  paths: [slot === "A" ? INDEX_A : INDEX_B, ...Object.values(SOURCES).map((x) => intoStore(x, slot)), slot === "A" ? RULES_A : RULES_B],
});

const PARTS: Part[] = [
  { id: "app", group: "app", art: { icon: "app" }, at: [14, 2, 196, 34], name: "your app",
    tech: "anything with a handle box", href: "/docs",
    facts: [["calls", "searchActors, as someone types"], ["needs", "no key and no sign-in"], ["gets", "handles, names and avatars"]], near: ["worker"], paths: [TO_WORKER] },
  { id: "worker", group: "cf", art: { logo: "workers" }, at: [14, 74, 196, 40], name: "Worker", sub: "the front door",
    tech: "Cloudflare Workers, TypeScript", href: "https://developers.cloudflare.com/workers/",
    facts: [["does", "the API and the website"], ["limit", "60 searches a minute per IP"], ["holds", "no accounts"]], near: ["app", "cache", "rules", "route"], paths: ["M112 74V36", TO_CACHE, TO_RULES, TO_ROUTE] },
  { id: "rules", group: "cf", art: { icon: "control" }, at: [222, 74, 104, 40], name: "rules", sub: "D1",
    tech: "Cloudflare D1, a SQL database", href: "https://developers.cloudflare.com/d1/",
    facts: [["holds", "hidden accounts, blocked domains"], ["also", "requests to index someone"], ["read by", "both stores, every 30 seconds"]], near: ["worker", "storeA", "storeB"], paths: [TO_RULES, RULES_A, RULES_B] },
  { id: "cache", group: "cf", art: { icon: "clock" }, at: [14, 130, 140, 40], name: "cache", sub: "60 seconds",
    tech: "Cloudflare’s edge cache", href: "https://developers.cloudflare.com/workers/runtime-apis/cache/",
    facts: [["keeps", "each answer for 60 seconds"], ["saves", "repeat trips to the search engine"], ["bans", "show once the old answer expires"]], near: ["worker"], paths: [TO_CACHE] },
  { id: "route", group: "cf", art: { icon: "route" }, at: [186, 130, 140, 40], name: "route record", sub: "R2, says slot A",
    tech: "one small file in Cloudflare R2", href: "https://developers.cloudflare.com/r2/",
    facts: [["says", "which slot is serving"], ["fresh", "never more than 1 second old"], ["change", "one write moves every search"]], near: ["worker"], paths: [TO_ROUTE] },
  engine("A"), store("A"), engine("B"), store("B"),
  { id: "relay", group: "net", art: { icon: "relay" }, at: [10, 398, 74, 46], name: "relay",
    tech: "bsky.network, run by Bluesky", href: "https://github.com/bluesky-social/indigo/tree/main/cmd/relay",
    facts: [["sends", "every public change, live"], ["tells us", "who joined and who changed"]], near: ["storeA", "storeB"], paths: toStores(SOURCES.relay) },
  { id: "plc", group: "net", art: { icon: "plc" }, at: [92, 398, 74, 46], name: "PLC",
    tech: "plc.directory, account registry", href: "https://github.com/did-method-plc/did-method-plc",
    facts: [["knows", "each account’s handle and server"], ["tells us", "when a handle changes"]], near: ["storeA", "storeB"], paths: toStores(SOURCES.plc) },
  { id: "bluesky", group: "net", art: { logo: "bluesky" }, at: [174, 398, 74, 46], name: "Bluesky",
    tech: "Bluesky’s public API", href: "https://github.com/bluesky-social/atproto",
    facts: [["gives", "names, avatars, follower counts"], ["asked", "if active or newly followed"], ["never", "used to answer a normal search"]], near: ["storeA", "storeB"], paths: toStores(SOURCES.bluesky) },
  { id: "labeler", group: "net", art: { icon: "labeler" }, at: [256, 398, 74, 46], name: "labeler",
    tech: "mod.bsky.app, run by Bluesky", href: "https://github.com/bluesky-social/ozone",
    facts: [["sends", "moderation labels, live"], ["hides", "spam, suspended, taken down"], ["takes", "seconds, plus up to 60 in the cache"]], near: ["storeA", "storeB"], paths: toStores(SOURCES.labeler) },
];

const WIRES = [
  TO_WORKER, TO_CACHE, TO_RULES, TO_ROUTE, ASK.A, "M170 194H192V250", INDEX_A, INDEX_B,
  "M47 398V380H341V94H326M129 398V380M211 398V380M293 398V380M88 380V348M252 380V348",
];

/** Paths run the way things move: the beads follow them. */
const STORIES: { name: string; steps: Step[] }[] = [
  { name: "a search", steps: [
    { words: "Someone types <b>nat</b>. The app asks the <b>Worker</b>.", lit: ["app", "worker"], paths: [TO_WORKER] },
    { words: "Asked in the last minute? The answer comes straight from the <b>cache</b>.", lit: ["worker", "cache"], paths: [TO_CACHE] },
    { words: "If not, the <b>route record</b> says which slot is serving.", lit: ["worker", "route"], paths: [TO_ROUTE] },
    { words: "That slot’s <b>search engine</b> finds the matches and ranks them.", lit: ["worker", "engineA"], paths: [ASK.A] },
    { words: "The answer goes back to the app, and into the cache for the next person.", lit: ["app", "worker", "cache", "engineA"], paths: ["M148 250V194H170V114", "M112 74V36", TO_CACHE] },
  ] },
  { name: "a new account", steps: [
    { words: "Someone joins. Both slots hear it from the <b>relay</b>, each on its own.", lit: ["relay", "storeA", "storeB"], paths: toStores(SOURCES.relay) },
    { words: "Each store looks the account up in <b>PLC</b> and checks that its handle is really its own.", lit: ["plc", "storeA", "storeB"], paths: toStores(SOURCES.plc) },
    { words: "It asks <b>Bluesky</b> for the name, avatar and follower count.", lit: ["bluesky", "storeA", "storeB"], paths: toStores(SOURCES.bluesky) },
    { words: "The <b>labeler</b> and our <b>rules</b> decide whether the account is shown.", lit: ["labeler", "rules", "storeA", "storeB"], paths: [...toStores(SOURCES.labeler), RULES_A, RULES_B] },
    { words: "The store hands it to the <b>search engine</b>. Now it can be found.", lit: ["storeA", "storeB", "engineA", "engineB"], paths: [INDEX_A, INDEX_B] },
  ] },
  { name: "an upgrade", steps: [
    { words: "Slot A answers every search. Slot B keeps up and <b>waits</b>.", lit: ["worker", "engineA"], paths: [ASK.A] },
    { words: "The new version goes on <b>slot B</b>. Searches don’t notice.", lit: ["engineB", "storeB"], paths: [ASK.A], standby: "new version" },
    { words: "B has to catch up, hold about as many accounts and answer fast before it can serve.", lit: ["engineB", "storeB"], paths: ["M252 380V348", INDEX_B], standby: "checking" },
    { words: "One write to the <b>route record</b>, and new searches go to B within a second. Going back is one write too.", lit: ["route", "worker", "engineB"], paths: [TO_ROUTE, ASK.B], serving: "B" },
    { words: "Slot A gets the same version and becomes the one that waits.", lit: ["engineA", "storeA"], paths: [ASK.B], serving: "B", standby: "new version" },
  ] },
];

const glyph = (icon: keyof typeof ICONS) => `<g class="icon">${ICONS[icon]}</g>`;

export function node({ id, group, art, at: [x, y, w, h], name, sub, slot }: Part): string {
  const tile = w < 90, size = tile ? 20 : 22, middle = y + h / 2;
  const [left, top] = tile ? [x + w / 2 - 10, y + 6] : [x + 9, middle - size / 2];
  const picture = "logo" in art
    ? `<rect class="chip" x="${left - 2}" y="${top - 2}" width="${size + 4}" height="${size + 4}" rx="5"/><image href="${LOGOS[art.logo]}" x="${left}" y="${top}" width="${size}" height="${size}"/>`
    : `<g transform="translate(${left} ${top}) scale(${size / 24})">${glyph(art.icon)}</g>`;
  const title = tile ? `<text x="${x + w / 2}" y="${y + 39}" text-anchor="middle">${name}</text>` : `<text x="${x + 39}" y="${sub ? middle - 2 : middle + 4}">${name}</text>`;
  const under = sub ? `<text class="sub" x="${x + 39}" y="${middle + 12}">${sub}</text>` : "";
  return `<g class="node ${group}" data-id="${id}" tabindex="0" role="button" aria-label="${name}${slot ? `, slot ${slot}` : ""}"><rect class="body" x="${x}" y="${y}" width="${w}" height="${h}" rx="8"/>${picture}${title}${under}</g>`;
}

const zone = (group: Part["group"], y: number, height: number, logo: keyof typeof LOGOS, label: string, at: number) =>
  `<g class="${group}"><rect class="zone" x="5" y="${y}" width="330" height="${height}" rx="12"/><image href="${LOGOS[logo]}" x="14" y="${at - 11}" width="14" height="14"/><text class="where" x="33" y="${at}">${label}</text></g>`;

const slotRect = (x: number) => `<rect class="slot" x="${x}" y="229" width="156" height="129" rx="10"/>`;

const MAP = `<svg class="map" id="map" viewBox="-1 0 346 470" role="group" aria-label="Map of the system: your app, the Worker on Cloudflare, two slots on Fly, and the network services they follow">
    ${zone("cf", 48, 130, "cloudflare", "Cloudflare", 65)}${zone("fly", 204, 160, "fly", "Fly", 221)}${zone("net", 390, 78, "atproto", "the network, run by others", 460)}
    <g class="fly">${slotRect(10)}${slotRect(174)}</g>
    ${WIRES.map((d) => `<path class="wire" d="${d}"/>`).join("")}
    <g id="flows"></g>
    <text class="slot-name serving" id="slotA" x="20" y="244">slot A: serving</text><text class="slot-name" id="slotB" x="320" y="244" text-anchor="end">slot B: standby</text>
    ${PARTS.map(node).join("\n    ")}
  </svg>`;

function card({ art, name, slot, tech, href, facts }: Part): string {
  const badge = "logo" in art ? `<img${art.logo === "tantivy" ? ' class="full"' : ""} src="${LOGOS[art.logo]}" alt="">` : `<svg viewBox="0 0 24 24" aria-hidden="true">${glyph(art.icon)}</svg>`;
  const link = href.startsWith("/") ? `<a href="${href}">${tech}</a>` : `<a href="${href}" target="_blank" rel="noopener">${tech} ↗</a>`;
  return `<div class="head"><span class="badge">${badge}</span><div><h2>${name}${slot ? ` <small>slot ${slot}</small>` : ""}</h2><p>${link}</p></div><button type="button" class="shut" data-do="shut" aria-label="Close">×</button></div>`
    + `<dl>${facts.map(([term, text]) => `<dt>${term}</dt><dd>${text}</dd>`).join("")}</dl>`;
}

const OVERVIEW = "Tap any part to see what it is, or follow a search from start to finish.";

function stepPanel(steps: Step[], at: number): string {
  const bar = steps.map((_, index) => `<i${index <= at ? ' class="done"' : ""}></i>`).join("");
  return `<div class="bar" role="img" aria-label="Step ${at + 1} of ${steps.length}">${bar}</div><p class="say">${steps[at]?.words}</p>`
    + `<div class="steps"><button type="button" data-do="back">back</button><button type="button" class="go" data-do="next">${at === steps.length - 1 ? "done" : "next"}</button></div>`;
}

const START = `<p class="say">${OVERVIEW}</p><div class="steps"><button type="button" class="go" data-do="next">follow a search</button></div>`;

/** Everything the script shows is rendered here; it only picks what to show. */
export function renderDiagram(parts: Part[], stories: typeof STORIES, map: string, description: string, slots = false): string {
  const DATA = JSON.stringify({
    ask: ASK,
    start: START,
    parts: Object.fromEntries(parts.map((part) => [part.id, { group: part.group, near: part.near, paths: part.paths, html: card(part) }])),
    stories: stories.map(({ steps }) => steps.map(({ lit, paths, serving = "A", standby = "standby" }, at) => ({ lit, paths, serving, standby, html: stepPanel(steps, at) }))),
  }).replace(/</g, "\\u003c");

  const linkSlot = `          // the Worker talks to the search engine of the serving slot only
          var live = 'engine' + now.serving, link = picked === 'worker' ? live : picked === live ? 'worker' : null;
          if (link) { lit = lit.concat(link); paths = paths.concat(DATA.ask[now.serving]); }
`;
  const labelSlots = `        ['A', 'B'].forEach(function(slot) {
          var label = document.getElementById('slot' + slot), serves = slot === now.serving;
          label.textContent = 'slot ' + slot + ': ' + (serves ? 'serving' : now.standby);
          label.classList.toggle('serving', serves);
        });
        map.querySelector('[data-id="route"] .sub').textContent = 'R2, says slot ' + now.serving;
`;
  const SCRIPT = `
    (function() {
      var DATA = ${DATA};
      var map = document.getElementById('map'), box = document.getElementById('box'), flows = document.getElementById('flows');
      var nodes = Array.from(map.querySelectorAll('.node')), tabs = Array.from(document.querySelectorAll('[data-story]'));
      var story = null, step = 0, picked = null;
      function show() {
        var now = story === null ? { lit: [], paths: [], serving: 'A', standby: 'standby', html: DATA.start } : DATA.stories[story][step];
        var part = picked && DATA.parts[picked], lit = now.lit, paths = now.paths;
        if (part) {
          lit = [picked].concat(part.near); paths = part.paths;
${slots ? linkSlot : ""}        }
        tabs.forEach(function(tab) { tab.setAttribute('aria-pressed', String(Number(tab.dataset.story) === story && story !== null)); });
        map.classList.toggle('quiet', lit.length > 0);
        nodes.forEach(function(node) {
          node.classList.toggle('on', lit.includes(node.dataset.id));
          node.classList.toggle('picked', node.dataset.id === picked);
        });
        flows.setAttribute('class', part ? part.group : '');
        flows.style.setProperty('--f', part ? 'var(--c)' : 'var(--accent)');
        flows.innerHTML = paths.map(function(d) { return '<path class="flow" d="' + d + '"/><path class="beads" d="' + d + '"/>'; }).join('');
${slots ? labelSlots : ""}        box.className = part ? 'box part ' + part.group : 'box';
        box.innerHTML = part ? part.html : now.html;
        reveal(picked ? [picked] : lit);
      }
      // the panel covers the foot of the map on a short screen: bring what is lit above it
      function reveal(ids) {
        var edge = box.parentElement.getBoundingClientRect().top;
        var spots = nodes.filter(function(node) { return ids.includes(node.dataset.id); }).map(function(node) { return node.getBoundingClientRect(); });
        var under = Math.max.apply(null, [0].concat(spots.map(function(at) { return at.bottom + 8 - edge; })));
        var over = Math.min.apply(null, [0].concat(spots.map(function(at) { return at.top - 8; })));
        if (under || over) scrollBy({ top: under || over, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      }
      function next() {
        if (story === null) { story = 0; step = 0; }
        else if (step < DATA.stories[story].length - 1) step++;
        else story = null;
      }
      function back() { if (step > 0) step--; else story = null; }
      function pick(event) {
        var node = event.target.closest('.node'), id = node && node.dataset.id;
        picked = id && id !== picked ? id : null;
        show();
      }
      tabs.forEach(function(tab) { tab.addEventListener('click', function() { story = Number(tab.dataset.story); step = 0; picked = null; show(); }); });
      box.addEventListener('click', function(event) {
        var act = event.target.dataset.do;
        if (!act) return;
        if (act === 'shut') picked = null; else if (act === 'next') next(); else back();
        show();
        var go = box.querySelector('.go');
        if (go) go.focus({ preventScroll: true });
      });
      map.addEventListener('click', pick);
      map.addEventListener('keydown', function(event) { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); pick(event); } });
    })();`;


  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  ${ogTags({ title: "typeahead — architecture", description, path: "/architecture" })}
  ${FAVICON}
  ${THEME_HEAD}
  <style>${THEME_CSS}
    :root, :root[data-theme] { --dim: var(--muted); }
    .cf { --c: var(--amber); } .fly { --c: var(--violet); } .net { --c: var(--blue); } .app { --c: var(--accent); }
    body { display: flex; justify-content: center; padding: calc(1rem + env(safe-area-inset-top)) 0.75rem 0; }
    .container { max-width: 480px; width: 100%; min-width: 0; }
    header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 0.4rem; }
    h1 { font-size: 1.1rem; font-weight: 400; color: var(--muted); }
    header .theme-btn { min-width: 44px; min-height: 44px; margin-right: -0.5rem; padding: 0; border: 0; font-size: 1.15rem; color: var(--muted); }
    .range-btns { display: flex; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 2px; }
    .range-btns button { flex: 1; background: transparent; border: 1px solid transparent; color: var(--muted); font: inherit; font-size: 0.75rem; cursor: pointer; border-radius: 6px; min-height: 44px; }
    .range-btns button[aria-pressed="true"] { background: var(--accent); color: var(--bg); font-weight: 700; }

    svg.map { display: block; width: 100%; height: auto; margin: 0.6rem 0; font-family: inherit; }
    .zone { fill: color-mix(in srgb, var(--c) 7%, var(--bg)); stroke: color-mix(in srgb, var(--c) 32%, var(--bg)); }
    .where { fill: color-mix(in srgb, var(--c) 75%, var(--bright)); font-size: 11.5px; font-weight: 700; }
    .slot { fill: color-mix(in srgb, var(--c) 17%, var(--bg)); }
    .slot-name { fill: var(--muted); font-size: 11px; } .slot-name.serving { fill: var(--accent); font-weight: 700; }
    .wire { fill: none; stroke: var(--faint); stroke-width: 1.5; stroke-linejoin: round; }
    .flow { fill: none; stroke: var(--f); stroke-width: 2; stroke-linejoin: round; }
    .beads { fill: none; stroke: var(--f); stroke-width: 7; stroke-linecap: round; stroke-linejoin: round; stroke-dasharray: 0 28; animation: run 1s linear infinite; }
    @keyframes run { from { stroke-dashoffset: 28; } to { stroke-dashoffset: 0; } }
    #flows { --f: var(--accent); }
    .node { cursor: pointer; outline: none; transition: opacity 0.2s; }
    .node > .body { fill: color-mix(in srgb, var(--c) 9%, var(--panel)); stroke: color-mix(in srgb, var(--c) 38%, var(--panel)); transition: fill 0.2s, stroke 0.2s; }
    .node text { fill: var(--bright); font-size: 12px; font-weight: 700; } .node .sub { fill: var(--muted); font-size: 10.5px; font-weight: 400; }
    .icon { fill: none; stroke: var(--c); stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
    .quiet .node:not(.on) { opacity: 0.5; }
    .node.on > .body { stroke: var(--c); stroke-width: 1.5; fill: color-mix(in srgb, var(--c) 22%, var(--panel)); } .node.on .sub { fill: var(--text); }
    .node.picked > .body { fill: var(--c); stroke: var(--c); } .node.picked text, .node.picked .sub { fill: var(--bg); } .node.picked .icon { stroke: var(--bg); }
    .node:focus-visible > .body { stroke: var(--bright); stroke-width: 2.5; }
    .chip { fill: none; } .picked .chip { fill: var(--panel); }

    /* stays in sight while the map scrolls under it */
    .panel { position: sticky; bottom: 0; background: var(--bg); padding-bottom: calc(0.75rem + env(safe-area-inset-bottom)); }
    .box { display: flex; flex-direction: column;  background: var(--panel); border: 1px solid var(--line-2); border-radius: 12px; padding: 0.75rem 0.85rem; }
    .bar + .say { min-height: 4.5em; }
    .box.part { border-color: var(--c); background: color-mix(in srgb, var(--c) 8%, var(--panel)); }
    .say { font-size: 0.85rem; line-height: 1.5; color: var(--text); flex: 1; } .say b { color: var(--bright); }
    .bar { display: flex; gap: 4px; margin-bottom: 0.7rem; } .bar i { flex: 1; height: 4px; border-radius: 2px; background: var(--line-2); } .bar .done { background: var(--accent); }
    .steps { display: flex; gap: 0.5rem; margin-top: 0.6rem; }
    .steps button { flex: 1; font: inherit; font-size: 0.8rem; min-height: 44px; color: var(--text); background: var(--panel-2); border: 1px solid var(--line-2); border-radius: 8px; cursor: pointer; }
    .steps .go { flex: 2; background: var(--accent); border-color: var(--accent); color: var(--bg); font-weight: 700; }
    .head { display: flex; align-items: center; gap: 0.7rem; }
    .badge { flex: none; width: 40px; height: 40px; border-radius: 9px; display: grid; place-items: center; background: color-mix(in srgb, var(--c) 18%, var(--panel)); overflow: hidden; }
    .badge img { width: 26px; height: 26px; object-fit: contain; } .badge img.full { width: 40px; height: 40px; } .badge svg { width: 24px; height: 24px; }
    .head div { flex: 1; min-width: 0; line-height: 1.35; } .head h2 { font-size: 0.95rem; color: var(--bright); } .head p { font-size: 0.75rem; color: color-mix(in srgb, var(--c) 75%, var(--bright)); }
    .shut { flex: none; width: 44px; height: 44px; margin: -0.4rem -0.5rem -0.4rem 0; border: 0; background: none; color: var(--muted); font: inherit; font-size: 1.3rem; cursor: pointer; }
    .head a { color: inherit; text-underline-offset: 3px; text-decoration-color: color-mix(in srgb, var(--c) 45%, var(--panel)); }
    dl { display: grid; grid-template-columns: 4.6rem minmax(0, 1fr); font-size: 0.78rem; line-height: 1.45; margin-top: 0.6rem; }
    dt, dd { padding: 0.28rem 0; border-top: 1px solid color-mix(in srgb, var(--c) 22%, var(--panel)); } dt { color: var(--muted); }
    button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    footer { display: flex; justify-content: center; gap: 0.6rem; font-size: 0.7rem; padding-bottom: calc(1rem + env(safe-area-inset-bottom)); } footer a { color: var(--muted); text-decoration: none; padding: 0.35rem 0.15rem; }
    @media (prefers-reduced-motion: reduce) { .beads { animation: none; } }
  </style>
</head>
<body>
  <main class="container">
    <header>
      <h1><a href="/" class="wordmark">typeahead</a> / architecture</h1>
      <button class="theme-btn" id="theme-toggle" data-compact type="button" aria-label="Theme: system. Switch to dark.">◐</button>
    </header>
    <div class="range-btns" role="group" aria-label="Follow">${stories.map(({ name }, index) => `<button type="button" data-story="${index}" aria-pressed="false">${name}</button>`).join("")}</div>
    ${map}
    <div class="panel"><div class="box" id="box" aria-live="polite">${START}</div></div>
    <footer><a href="/">home</a><a href="/stats">stats</a><a href="/docs">docs</a><a href="https://tangled.org/zzstoatzz.io/typeahead">source</a></footer>
  </main>
  <script>${THEME_SCRIPT}${SCRIPT}
  </script>
</body>
</html>`;
}


const page = renderDiagram(PARTS, STORIES, MAP, "An interactive map of how typeahead works: follow a search, a new account or an upgrade, or tap any part.", true);

export function architecturePage(): string {
  return page;
}

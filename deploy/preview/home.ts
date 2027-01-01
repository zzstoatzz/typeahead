// Reuse the Worker renderer. All changes here are confined to the lab.
import { indexPage } from "../../src/pages/home";
import site from "./site.json";

function https(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password)
    throw Error("Expected a public HTTPS URL");
  return url.href;
}
const escape = Bun.escapeHTML;
export function render(config = site) {
  const brand = escape(config.name);
  const origin = new URL(https(config.origin)).origin;
  const resources = origin;
  let html = indexPage(true);
  // Fail the build if an upstream edit would silently detach a preview control.
  function change(anchor: string, replacement: string) {
    if (html.split(anchor).length !== 2)
      throw Error("Expected a single homepage anchor " + anchor);
    html = html.replace(anchor, () => replacement);
  }
  change('class="wordmark">typeahead<', 'class="wordmark">' + brand + "<");
  change(
    'property="og:site_name" content="typeahead"',
    'property="og:site_name" content="' + brand + '"',
  );
  html = html.replaceAll(
    "typeahead — community actor search",
    () => brand + " — community actor search",
  );
  change(
    'property="og:url" content="https://typeahead.waow.tech/"',
    'property="og:url" content="' + origin + '/"',
  );
  change(
    'href="https://waow.tech/">waow.tech</a>',
    'href="' +
      escape(https(config.operatorURL)) +
      '">' +
      escape(config.operator) +
      "</a>",
  );
  change(
    'href="https://tangled.org/zzstoatzz.io/typeahead"',
    'href="' + escape(https(config.source)) + '"',
  );
  html = html.replaceAll(
    "https://typeahead.waow.tech/og-image",
    resources + "/og-image",
  );
  change(
    "</style>",
    `
    .modes, .circle { display:flex; align-items:center; gap:clamp(.65rem,4vw,1.3rem); }
    .modes { border-bottom:1px solid var(--line); margin-bottom:.65rem; }
    .modes button, .circle button { font:inherit; font-size:clamp(.72rem,3.5vw,.85rem); cursor:pointer;
      min-height:44px; border:0; background:none; color:var(--muted); }
    .modes button { border-bottom:2px solid transparent; }
    .modes button[aria-pressed=true] { color:var(--accent); border-color:currentColor; }
    .circle { gap:.35rem; margin:-.45rem 0 .25rem; color:var(--muted); font-size:.8rem; }
    .circle[hidden] { display:none; }
    .circle #account { color:var(--accent); text-overflow:ellipsis; white-space:nowrap; overflow:hidden; min-width:0; }
    .circle #cancel { margin-left:auto; width:44px; font-size:1.2rem; flex-shrink:0; }
    .modes button[aria-pressed=false]:hover, .circle button:hover { color:var(--bright); }
    .result .handle { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .api { text-decoration:none; }
    .api:hover .path { color:var(--text); }
  </style>`,
  );
  change(
    '<label for="q">try it</label>',
    `
      <div class="modes" role="group" aria-label="Search within">
        <button type="button" data-mode="">Everyone</button>
        <button type="button" data-mode="followingOf">Following</button>
        <button type="button" data-mode="followersOf">Followers</button>
      </div>
      <div class="circle" hidden>
        <span id="scope-label"></span><button type="button" id="account" title="Change account"></button>
        <button type="button" id="cancel" aria-label="Clear account filter">×</button>
      </div>`,
  );
  change('<button type="submit">Apply</button>', "");
  change(
    "Search people hosted on this server, including custom handles. This is not a handle suffix.",
    "Press Enter or leave this field to filter by hosting server.",
  );
  change(
    '<div class="api">',
    '<a class="api" title="Open JSON" target="_blank" rel="noopener">',
  );
  change(
    "</span>\n    </div>\n\n    <footer>",
    "</span>\n    </a>\n\n    <footer>",
  );
  change(
    "let appliedPds = '';",
    `let appliedPds = '';
    const api = document.querySelector('.api');
    const scopeKeys = ['followingOf','followersOf'];
    const circle = document.querySelector('.circle');
    const edit = document.getElementById('account');
    const cancel = document.getElementById('cancel');
    const tabs = document.querySelectorAll('[data-mode]');
    let direction = '', account = '', picking = '', savedQuery = '';
    function paintScope() {
      const key = picking || direction;
      tabs.forEach(t => t.setAttribute('aria-pressed', String(t.dataset.mode === key)));
      circle.hidden = !key;
      filterToggle.hidden = !!picking;
      edit.hidden = !!picking;
      edit.textContent = account.startsWith('did:') ? account : '@' + account;
      const label = picking ? 'Choose an account' : key === 'followersOf' ? 'Followers of' : 'Followed by';
      document.getElementById('scope-label').textContent = label;
      cancel.setAttribute('aria-label',picking ? 'Cancel account selection' : 'Clear account filter');
      q.placeholder = picking ? 'name, handle or DID…' : key ? 'search this list…' : 'search handles...';
      q.setAttribute('aria-label', picking ? label : key ? label + ' ' + account : 'Search handles');
      results.setAttribute('aria-label',picking ? 'Account suggestions' : 'Search results');
    }
    function startPicker(key) {
      if (!picking) { savedQuery = q.value; q.value = ''; }
      picking = key; picked.hidden = true;
      closeFilter(); paintScope(); q.focus(); search();
    }
    function switchScope(key,target) {
      if (picking) q.value = savedQuery;
      picking = ''; direction = key; account = target; picked.hidden = true;
      paintScope(); saveUrl(true); q.focus(); search();
    }
    tabs.forEach(t => t.onclick = () => {
      const key = t.dataset.mode;
      if (!key) switchScope('', '');
      else if (!account || picking) startPicker(key);
      else switchScope(key,account);
    });
    edit.onclick = () => startPicker(direction);
    cancel.onclick = () => picking ? switchScope(direction,account) : switchScope('', '');
    function includeScope(params) {
      for (const key of scopeKeys) params.delete(key);
      if (direction) params.set(direction,account);
    }
    function updateApi() {
      const params = new URLSearchParams({q:q.value.trim() || 'alex', limit:'8'});
      if (appliedPds) params.set('pds',appliedPds);
      includeScope(params);
      api.href = '/xrpc/tech.waow.typeahead.searchActors?' + params;
      api.querySelector('.path').textContent = q.value.trim() || direction || appliedPds
        ? api.pathname + api.search : '/xrpc/tech.waow.typeahead.searchActors?q=...&pds=acme.com';
    }`,
  );
  change(
    "function choose(actor) {",
    "function choose(actor) { if (picking) { switchScope(picking,actor.handle); return; }",
  );
  change(
    "const value = q.value.trim();",
    "const value = picking ? q.value.trim().replace(/^@/, '') : q.value.trim();",
  );
  change(
    "if (appliedPds && !normalizePds",
    "if (!picking && appliedPds && !normalizePds",
  );
  change(
    "saveUrl(false); search(200);",
    "if (!picking) saveUrl(false); search(direction && !picking ? 150 : 55);",
  );
  change(
    "if (!results.classList.contains('show')",
    `if (picking && !event.isComposing) {
        if (event.key === 'Escape') { event.preventDefault(); cancel.click(); return; }
        if (event.key === 'Enter' && active < 0 && shown.length) { event.preventDefault(); choose(shown[0]); return; }
      }
      if (!results.classList.contains('show')`,
  );
  change(
    "if (appliedPds) params.set('pds', appliedPds);",
    "if (!picking && appliedPds) params.set('pds', appliedPds);",
  );
  change("message(appliedPds ?", "message(!picking && appliedPds ?");
  change(
    "if (!event.target.closest('.search-wrap'))",
    "if (!event.target.closest('.search-wrap, .modes, .circle, .result'))",
  );
  change(
    "if (url.href !== location.href)",
    "includeScope(url.searchParams); updateApi();\n      if (url.href !== location.href)",
  );
  change(
    "const response = await fetch('/xrpc/tech.waow.typeahead.searchActors?' + params, {signal: request.signal});",
    `if (!picking) includeScope(params);
          const did = picking && value.startsWith('did:');
          const response = await fetch(did ? '/xrpc/app.bsky.actor.getProfiles?actors=' + encodeURIComponent(value) : '/xrpc/tech.waow.typeahead.searchActors?' + params, {signal: request.signal});`,
  );
  change(
    "const data = await response.json();",
    "const data = await response.json(); if (did) data.actors = data.profiles;",
  );
  change(
    "const raw = params.get('pds');",
    `direction = scopeKeys.find(key => params.has(key)) || '';
      account = direction ? params.get(direction) : '';
      const raw = params.get('pds');`,
  );
  change(
    "updateFilter(); closeFilter(); search();",
    "picking = ''; paintScope(); updateFilter(); updateApi(); closeFilter(); search();",
  );
  change(
    "applyPds(normalized);",
    "picked.hidden = true; applyPds(normalized); q.focus();",
  );
  change(
    "document.getElementById('pds-clear').addEventListener",
    `pdsInput.addEventListener('change', () => {
      if (!filterPanel.hidden && pdsInput.value.trim() !== appliedPds) filterPanel.requestSubmit();
    });
    document.getElementById('pds-clear').addEventListener`,
  );
  change(
    "if (!response.ok) {",
    `if (!response.ok) {
            if (response.status === 429) { message('Rate limited. Try again later.'); return; }
            if (!picking && direction && response.status === 404) { message('Filter account not found.'); return; }`,
  );
  return html;
}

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
    .note { color: var(--dim); }
    .index-form :disabled { opacity: .58; cursor: not-allowed; }
    #relation { margin-bottom: .6rem; font: inherit; font-size: .85rem; border-radius: 8px;
      padding: .6rem; min-height:44px; width:100%; color:var(--text); background:var(--panel-2); border:1px solid var(--line-2); }
    .filter-panel { max-height: min(66dvh, 420px); overflow:auto; }
    .api { text-decoration:none; }
    .api:hover .path { color:var(--text); }
  </style>`,
  );
  change('aria-label="Hosting server filter"', 'aria-label="Search filters"');
  change(
    '<label for="pds">',
    `<label for="relation">Search within</label>
          <select id="relation">
            <option value="">Everyone</option>
            <option value="followingOf">People this account follows</option>
            <option value="followersOf">Followers of this account</option>
          </select>
          <div id="subject-box" hidden>
            <label for="subject">Account</label>
            <input id="subject" placeholder="handle or DID" maxlength="512" autocomplete="off" autocapitalize="none" spellcheck="false">
            <p>Uses the live follow graph.</p>
          </div>
          <label for="pds">`,
  );
  change(">All servers</button>", ">Clear filters</button>");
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
    const relation = document.getElementById('relation');
    const subject = document.getElementById('subject');
    const box = document.getElementById('subject-box');
    const api = document.querySelector('.api');
    const scopeKeys = ['followingOf','followersOf'];
    let direction = '', account = '';
    function fields() {
      box.hidden = !relation.value;
      subject.required = !!relation.value;
      subject.setCustomValidity('');
    }
    relation.onchange = () => { fields(); if (relation.value) subject.focus(); };
    subject.oninput = () => subject.setCustomValidity('');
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
    "String(Boolean(appliedPds))",
    "String(Boolean(appliedPds || direction))",
  );
  change(
    "filterToggle.title = appliedPds || 'Filter by hosting server';",
    `const summary = [appliedPds, direction && ((direction === 'followersOf' ? 'Followers of ' : 'Followed by ') + account)].filter(Boolean).join(' · ');
      filterToggle.title = summary || 'Filter by follow graph or hosting server';
      filterToggle.setAttribute('aria-label', filterToggle.title);`,
  );
  change(
    "if (url.href !== location.href)",
    "includeScope(url.searchParams); updateApi();\n      if (url.href !== location.href)",
  );
  change(
    "const response = await fetch('/xrpc/",
    "includeScope(params);\n          const response = await fetch('/xrpc/",
  );
  change(
    "const raw = params.get('pds');",
    `direction = scopeKeys.find(key => params.has(key)) || '';
      account = direction ? params.get(direction) : '';
      const raw = params.get('pds');`,
  );
  change(
    "updateFilter(); closeFilter(); search();",
    "updateFilter(); updateApi(); closeFilter(); search();",
  );
  change(
    "pdsInput.value = appliedPds;",
    "relation.value = direction; subject.value = account; fields(); pdsInput.value = appliedPds;",
  );
  change(
    "setOpen(false); pdsInput.focus();",
    "setOpen(false); (direction ? subject : relation).focus();",
  );
  change(
    "applyPds(normalized);",
    `const target = subject.value.trim().replace(/^@/, '');
      if (relation.value && !target) {
        subject.setCustomValidity('Enter a handle or DID.'); subject.reportValidity(); return;
      }
      direction = relation.value;
      account = direction ? target : '';
      picked.hidden = true;
      applyPds(normalized);`,
  );
  change(
    "() => applyPds('')",
    "() => { direction = account = ''; picked.hidden = true; applyPds(''); }",
  );
  change(
    "if (!response.ok) {",
    `if (!response.ok) {
            if (response.status === 429) { message('Rate limited. Try again later.'); return; }
            if (direction && response.status === 404) { message('Filter account not found.'); return; }`,
  );
  return html;
}

// Browser script for the account report. Each instance owns the section for one DID.
export const VERIFICATION_SCRIPT = `
function attachVerification(section, actor, signal) {
  const app = 'https://public.api.bsky.app';
  const collection = 'app.bsky.graph.verification';
  const body = section.querySelector('.sec-body');
  const summary = section.querySelector('.sec-line');
  const badge = section.querySelector('.sec-end .state');
  const records = new Map();
  const byIssuer = new Map();
  let ready = false, expanded = false, complete = false, profile;
  function element(tag, text, cls) {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    if (cls) el.className = cls;
    return el;
  }
  function anchor(text, url) {
    const a = element('a', text);
    a.href = url;
    return a;
  }
  async function request(host, method, params) {
    const url = new URL('/xrpc/' + method, host);
    for (const [key, value] of Object.entries(params)) {
      for (const item of [].concat(value ?? [])) url.searchParams.append(key, item);
    }
    const res = await fetch(url, {signal: AbortSignal.any([signal, AbortSignal.timeout(12000)])});
    if (!res.ok) throw new Error(method);
    return res.json();
  }
  async function names(dids) {
    if (!dids.length) return new Map();
    const data = await request(app, 'app.bsky.actor.getProfiles', {actors: dids});
    return new Map(data.profiles.map(p => [p.did, p]));
  }
  function button(label, action) {
    const btn = element('button', label, 'vf-button');
    btn.type = 'button';
    btn.onclick = action;
    return btn;
  }
  function issuerRow(did, p) {
    const row = element('div', null, 'vf-row');
    const who = element('div', null, 'vf-who');
    who.append(anchor(p?.displayName || p?.handle || did, 'https://aturi.to/' + encodeURI(did)));
    if (p?.handle) who.append(element('small', '@' + p.handle));
    row.append(who);
    return row;
  }
  function compare(value) {
    if (!value || value.subject !== actor.did || typeof value.handle !== 'string' || typeof value.displayName !== 'string') return ['na', 'Record unavailable'];
    if (!profile) return ['na', 'Profile unavailable'];
    const handle = value.handle === profile.handle;
    const name = value.displayName === (profile.displayName || '');
    if (handle && name) return ['good', 'Profile matches'];
    return ['warn', handle ? 'Name changed' : name ? 'Handle changed' : 'Name and handle changed'];
  }
  async function recordView(ref) {
    let value;
    try {
      const record = await request('https://slingshot.microcosm.blue', 'blue.microcosm.repo.getRecordByUri', {at_uri: ref.uri});
      if (record.uri === ref.uri) value = record.value;
    } catch {}
    const [tone, label] = compare(value);
    const item = element('div', null, 'vf-record');
    const state = element('span', label, 'state ' + tone);
    state.prepend(element('span', null, 'dot'));
    item.append(state);
    const proof = anchor(value?.createdAt ? dateShort(value.createdAt) + ' ↗' : 'View record ↗', 'https://pds.ls/at/' + ref.uri.slice(5));
    proof.setAttribute('aria-label', 'Open verification record' + (value?.createdAt ? ' from ' + dateShort(value.createdAt) : ''));
    item.append(proof);
    if (tone === 'warn') item.append(element('small', 'Issued to ' + value.displayName + ' · @' + value.handle));
    if (ref.decision) item.append(element('small', ref.decision.isValid ? 'Recognized by Bluesky' : 'Marked invalid by Bluesky'));
    return item;
  }
  function directory() {
    const details = element('details', null, 'vf-directory');
    details.append(element('summary', 'Browse verifier directory'));
    const list = element('div');
    let cursor, started = false;
    const more = button('More issuers', async () => {
      more.disabled = true;
      more.textContent = 'Loading issuers…';
      try {
        const page = await request('https://bsky.network', 'com.atproto.sync.listReposByCollection', {collection, limit: 25, cursor});
        const dids = page.repos.map(r => r.did);
        const people = await names(dids).catch(() => new Map());
        for (const did of dids) {
          const row = issuerRow(did, people.get(did));
          row.append(element('span', byIssuer.has(did) ? 'Issued a record' : complete ? 'No record found' : 'Unknown', byIssuer.has(did) ? 'good' : 'na'));
          list.append(row);
        }
        cursor = page.cursor;
        more.hidden = !cursor;
        more.textContent = 'More issuers';
      } catch { more.textContent = 'Retry directory'; }
      more.disabled = false;
    });
    details.append(element('p', 'Repositories seen by the Bluesky relay. Status is for @' + actor.handle + '.', 'vf-note'), list, more);
    details.ontoggle = () => {
      if (details.open && !started) { started = true; more.click(); }
    };
    return details;
  }
  async function expand() {
    if (!section.open || !ready || expanded) return;
    expanded = true;
    body.replaceChildren();
    if (!complete) body.append(element('p', 'The verification index is unavailable. Issuers may be missing.', 'warn'));
    if (!profile) body.append(element('p', 'Bluesky’s profile is unavailable. Name matches and badge status are unknown.', 'warn'));
    if (!byIssuer.size && complete) body.append(element('p', 'No indexed issuer has a verification record for this account.', 'vf-note'));
    const list = element('div');
    const dids = [...byIssuer.keys()];
    let offset = 0;
    const more = button('Show more issuers', async () => {
      more.disabled = true;
      more.textContent = 'Reading records…';
      const batch = dids.slice(offset, offset + 8);
      const people = await names(batch).catch(() => new Map());
      const rows = await Promise.all(batch.map(async did => {
        const row = issuerRow(did, people.get(did));
        const evidence = element('div', null, 'vf-evidence');
        for (const ref of byIssuer.get(did)) {
          if (signal.aborted) break;
          evidence.append(await recordView(ref));
        }
        row.append(evidence);
        return row;
      }));
      if (signal.aborted) return;
      list.append(...rows);
      offset += batch.length;
      more.hidden = offset >= dids.length;
      more.disabled = false;
      more.textContent = 'Show more issuers';
    });
    if (dids.length) {
      const headings = element('div', null, 'vf-row vf-headings');
      headings.append(element('span', 'Issuer'), element('span', 'Profile match'), element('span', 'Record'));
      body.append(headings);
    }
    body.append(list, more);
    if (dids.length) body.append(element('p', 'A match means the recorded handle and display name still agree with the current profile.', 'vf-note vf-key'));
    body.append(directory());
    more.hidden = !dids.length;
    if (dids.length) more.click();
  }
  section.ontoggle = expand;
  async function index() {
    let cursor;
    do {
      const page = await request('https://constellation.microcosm.blue', 'blue.microcosm.links.getBacklinks', {subject: actor.did, source: collection + ':subject', limit: 100, cursor});
      for (const r of page.records) {
        const uri = 'at://' + r.did + '/' + collection + '/' + r.rkey;
        records.set(uri, {did: r.did, uri});
      }
      cursor = page.cursor;
    } while (cursor);
    complete = true;
  }
  async function loadEvidence() {
    const [p] = await Promise.allSettled([request(app, 'app.bsky.actor.getProfile', {actor: actor.did}), index()]);
    if (signal.aborted) return;
    profile = p.value;
    for (const decision of profile?.verification?.verifications || []) {
      records.set(decision.uri, {did: decision.issuer, uri: decision.uri, decision});
    }
    for (const ref of [...records.values()].sort((a,b) => Number(!!b.decision) - Number(!!a.decision))) {
      if (!byIssuer.has(ref.did)) byIssuer.set(ref.did, []);
      byIssuer.get(ref.did).push(ref);
    }
    summary.textContent = byIssuer.size + (byIssuer.size === 1 ? ' issuer' : ' issuers') + (complete ? '' : ' · partial results');
    const status = profile?.verification?.verifiedStatus;
    const tone = !profile ? 'warn' : status === 'valid' ? 'vf-blue' : status === 'invalid' ? 'warn' : 'na';
    badge.className = 'state ' + tone;
    badge.textContent = !profile ? 'Badge unknown' : status === 'valid' ? 'Bluesky verified' : status === 'invalid' ? 'Invalid badge' : 'No Bluesky badge';
    badge.prepend(element('span', null, 'dot'));
    ready = true;
    expand();
  }
  loadEvidence();
}
`;

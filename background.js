/* True Dark – service worker: the keyboard shortcut, and the early hint that
 * lets pages go dark before their first paint. */
function hostFromUrl(url) {
  try {
    const u = new URL(url);
    return (u.hostname || u.protocol.replace(':', '')).replace(/^www\./, '');
  } catch { return ''; }
}

chrome.commands.onCommand.addListener(async command => {
  if (command !== 'toggle-site') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.id == null) return;

  let status = null;
  try { status = await chrome.tabs.sendMessage(tab.id, { type: 'getStatus' }, { frameId: 0 }); } catch { /* no content script here */ }
  if (status && status.viewer) status = null;   // Chrome's image/PDF viewer: nothing applied there, use the saved mode
  const host = (status && status.host) || hostFromUrl(tab.url);
  if (!host) return;

  const { enabled = true, sites = {} } = await chrome.storage.sync.get(['enabled', 'sites']);
  if (!enabled) { await chrome.storage.sync.set({ enabled: true }); return; }

  // Cycle: inverted -> off -> auto; a page left alone because it was dark -> invert.
  // With no content script to ask, cycle the saved mode instead: auto -> invert -> off -> auto.
  const saved = sites[host] === 'on' ? 'invert' : sites[host];
  if (status ? status.inverted : saved === 'invert') sites[host] = 'off';
  else if (status ? status.mode === 'off' : saved === 'off') delete sites[host];
  else sites[host] = 'invert';
  try { await chrome.storage.sync.set({ sites }); }
  catch (e) { console.warn('True Dark: could not save the site mode:', e); }
});

/* Early hint: a dynamically registered content script tells content.js, with no
 * async wait, that this site will most likely be darkened. It is registered for
 * every site except those set to Off or cached as already dark, and not at all
 * while the extension is switched off. Kept in sync with settings here. */
const EARLY_ID = 'true-dark-early';
const CACHE_TTL = 14 * 24 * 60 * 60 * 1000;
const HOST_RE = /^[a-z0-9_-]+(\.[a-z0-9_-]+)*\.?$/i;
const IPV6_RE = /^\[[0-9a-f:.]+\]$/i;
const IPV4_RE = /^\d+(\.\d+){3}$/;

async function syncEarly() {
  const [{ enabled = true, sites = {} }, { detect = {} }] = await Promise.all([
    chrome.storage.sync.get(['enabled', 'sites']),
    chrome.storage.local.get('detect')
  ]);
  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [EARLY_ID] });
  if (!enabled) {
    if (existing.length) await chrome.scripting.unregisterContentScripts({ ids: [EARLY_ID] });
    return;
  }
  const skip = new Set();
  for (const [h, m] of Object.entries(sites)) if (m === 'off') skip.add(h);
  const now = Date.now();
  for (const [k, v] of Object.entries(detect)) {
    if (k.startsWith('frame:') || !v || v.d !== 'dark' || now - v.t > CACHE_TTL) continue;
    if (sites[k] === 'on' || sites[k] === 'invert') continue;
    skip.add(k);
  }
  const safe = [], unusual = [];   // unusual: underscores or a trailing dot, which Chrome may refuse
  for (const h of skip) {
    if (h === 'file') { safe.push('file:///*'); continue; }               // content.js keys every local file as "file"
    if (IPV6_RE.test(h)) { safe.push(`*://${h}/*`); continue; }           // no www. form for an address
    if (!HOST_RE.test(h)) continue;
    const list = /_|\.$/.test(h) ? unusual : safe;
    list.push(`*://${h}/*`);
    if (!IPV4_RE.test(h)) list.push(`*://www.${h}/*`);   // www.<ip> is rejected as an invalid host
  }
  const excludeMatches = [...safe, ...unusual].sort();
  const cur = existing[0];
  if (cur && JSON.stringify([...(cur.excludeMatches || [])].sort()) === JSON.stringify(excludeMatches)) return;   // unchanged
  const script = {
    id: EARLY_ID, js: ['early.js'], matches: ['<all_urls>'], excludeMatches,
    runAt: 'document_start', allFrames: false, persistAcrossSessions: true
  };
  const put = s => existing.length ? chrome.scripting.updateContentScripts([s]) : chrome.scripting.registerContentScripts([s]);
  try {
    await put(script);
  } catch (e) {
    // One unusual host must not cost every site the hint: retry without those. Their pages still end up
    // right once settings load; they just don't get the early start.
    try {
      if (!unusual.length) throw e;
      await put({ ...script, excludeMatches: safe.sort() });
    } catch (e2) {
      // A pattern Chrome refuses must never leave a stale hint inverting Off sites: drop the hint.
      if (existing.length) await chrome.scripting.unregisterContentScripts({ ids: [EARLY_ID] }).catch(() => {});
      throw e2;
    }
  }
}

let earlyChain = Promise.resolve(), earlyTimer = 0;
function queueEarly(delay = 300) {
  clearTimeout(earlyTimer);
  earlyTimer = setTimeout(() => { earlyChain = earlyChain.then(syncEarly).catch(e => console.warn('True Dark early hint:', e)); }, delay);
}

chrome.runtime.onInstalled.addListener(() => queueEarly(0));
chrome.runtime.onStartup.addListener(() => queueEarly(0));
chrome.storage.onChanged.addListener((changes, area) => {
  // A site set to Off, or the switch turned off, must drop the hint right away; cache writes can wait.
  if (area === 'sync' && ('enabled' in changes || 'sites' in changes)) queueEarly(0);
  else if (area === 'local' && 'detect' in changes) queueEarly();
});

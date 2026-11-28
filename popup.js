const DEFAULTS = {
  enabled: true, brightness: 100, contrast: 100, sepia: 0, grayscale: 0,
  invertImages: false, restoreCanvas: false, sites: {}
};
const SLIDERS = ['brightness', 'contrast', 'sepia', 'grayscale'];
const CHECKS = ['invertImages', 'restoreCanvas'];
const MODES = ['auto', 'invert', 'off'];
const $ = id => document.getElementById(id);

let settings = { ...DEFAULTS };
let tab = null;
let host = '';
let status = null;          // the tab's answer, null if no content script answered, 'busy' if it didn't answer in time
let statusPending = true;
let saveError = '';

function hostFromUrl(url) {
  try {
    const u = new URL(url);
    return (u.hostname || u.protocol.replace(':', '')).replace(/^www\./, '');
  } catch { return ''; }
}

function modeOf(h) {
  const m = h && settings.sites[h];
  if (m === 'on' || m === 'invert') return 'invert';
  if (m === 'off') return 'off';
  return 'auto';
}

async function refreshStatus() {
  let next = null;
  if (tab && tab.id != null) {
    // A busy or paused tab may never answer; don't let that freeze the popup.
    const ask = chrome.tabs.sendMessage(tab.id, { type: 'getStatus' }, { frameId: 0 }).catch(() => null);
    next = await Promise.race([ask, new Promise(r => setTimeout(() => r('busy'), 800))]);
  }
  status = next;
  statusPending = false;
  host = (status && status.host) || hostFromUrl(tab && tab.url);
}

function previewToTab() {
  if (tab && tab.id != null) chrome.tabs.sendMessage(tab.id, { type: 'preview', settings }).catch(() => {});
}

// Only keeps the change if Chrome stored it, so the popup never shows a setting that wasn't saved.
async function save(partial) {
  try {
    await chrome.storage.sync.set(partial);
    Object.assign(settings, partial);
    saveError = '';
    return true;
  } catch (e) {
    saveError = 'Could not save: ' + (e && e.message || e);
    return false;
  }
}

function showStatus(text, cls, extra) {
  const el = $('status');
  el.className = 'status' + (cls ? ' ' + cls : '');
  el.textContent = text;
  if (extra) el.appendChild(extra);
}

function unreachableReason() {
  const url = (tab && tab.url) || '';
  if (/^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/.test(url)) return 'Chrome does not allow extensions on this page';
  if (/^file:/.test(url)) return 'Allow access to file URLs on the extension’s details page to use it here';
  if (/^(https?|ftp):/.test(url)) return 'Reload the page to activate';
  return 'Cannot run on this page';
}

function renderStatus() {
  if (saveError) { showStatus(saveError, 'bad'); return; }
  if (statusPending) { showStatus('Checking this page…'); return; }
  if (status === 'busy') { showStatus('This page is busy, status unknown'); return; }
  if (!status) { showStatus(unreachableReason()); return; }
  if (status.viewer) { showStatus('Chrome’s own viewer, left as is'); return; }
  if (status.applied === false) { showStatus('This page is fighting the dark style, retrying', 'bad'); return; }
  switch (status.reason) {
    case 'auto': case 'provisional': showStatus('Darkening this page', 'on'); break;
    case 'invert': showStatus('Inverting this page', 'on'); break;
    case 'invert-dark': showStatus('Inverting, although the page looked dark already', 'warn'); break;
    case 'site-off': showStatus('Off for this site'); break;
    case 'disabled': showStatus('True Dark is switched off'); break;
    case 'already-dark': {
      const b = document.createElement('button');
      b.className = 'link'; b.textContent = 'Invert anyway';
      b.addEventListener('click', () => setMode('invert'));
      showStatus('Already dark, left as is. ', 'skip', b);
      break;
    }
    default: showStatus(status.inverted ? 'Darkening this page' : 'Left as is');
  }
}

function renderAll() {
  $('enabled').checked = !!settings.enabled;
  document.body.classList.toggle('disabled', !settings.enabled);
  for (const s of document.querySelectorAll('section.controls')) s.inert = !settings.enabled;
  $('host').textContent = host || 'This page';
  const mode = modeOf(host);
  for (const b of $('siteMode').querySelectorAll('button')) {
    const on = b.dataset.v === mode;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', String(on));
    b.tabIndex = on ? 0 : -1;
  }
  for (const k of SLIDERS) {
    $(k).value = settings[k];
    $(k + 'Out').textContent = settings[k] + '%';
  }
  for (const k of CHECKS) $(k).checked = !!settings[k];
  renderStatus();
}

async function refreshSoon() {
  setTimeout(async () => { await refreshStatus(); renderAll(); }, 150);
}

async function setMode(v) {
  if (!host) return;
  const sites = { ...settings.sites };
  if (v === 'auto') delete sites[host]; else sites[host] = v;
  await save({ sites });
  renderAll();
  refreshSoon();
}

// Sliders preview live and are stored on 'change'. Keyboard steps fire 'change' each time, and sync
// storage allows about 120 writes a minute, so writes for one slider are spaced at least 500 ms apart.
const sliderTimers = {}, sliderSaved = {};
function saveSlider(k) {
  clearTimeout(sliderTimers[k]);
  sliderTimers[k] = 0;
  const since = performance.now() - (sliderSaved[k] || -1e9);
  if (since < 500) { sliderTimers[k] = setTimeout(() => saveSlider(k), 500 - since); return; }
  sliderSaved[k] = performance.now();
  save({ [k]: settings[k] }).then(ok => { if (!ok) renderStatus(); });
}
// The popup can close before a spaced-out write is due: send whatever is still pending.
addEventListener('pagehide', () => {
  for (const k of SLIDERS) if (sliderTimers[k]) chrome.storage.sync.set({ [k]: settings[k] }).catch(() => {});
});

function bind() {
  $('enabled').addEventListener('change', async e => {
    await save({ enabled: e.target.checked });
    renderAll();
    refreshSoon();
  });

  const seg = $('siteMode');
  seg.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (b) setMode(b.dataset.v);
  });
  // Radio group keyboard behaviour: arrows move the selection.
  seg.addEventListener('keydown', e => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    if (e.repeat) return;   // one change per key press, not a storage write per auto-repeat
    const next = MODES[(MODES.indexOf(modeOf(host)) + step + MODES.length) % MODES.length];
    setMode(next).then(() => { const b = seg.querySelector(`[data-v="${next}"]`); if (b) b.focus(); });
  });

  for (const k of SLIDERS) {
    $(k).addEventListener('input', e => {
      settings[k] = +e.target.value;
      $(k + 'Out').textContent = settings[k] + '%';
      previewToTab();
    });
    $(k).addEventListener('change', () => saveSlider(k));
  }

  for (const k of CHECKS) {
    $(k).addEventListener('change', async e => {
      await save({ [k]: e.target.checked });
      renderAll();
      refreshSoon();
    });
  }

  $('reset').addEventListener('click', async () => {
    const partial = {};
    for (const k of SLIDERS) { partial[k] = DEFAULTS[k]; clearTimeout(sliderTimers[k]); sliderTimers[k] = 0; }
    await save(partial);
    previewToTab();
    renderAll();
  });
}

async function init() {
  bind();
  try { settings = { ...DEFAULTS, ...(await chrome.storage.sync.get(DEFAULTS)) }; } catch { /* keep defaults */ }
  try { [tab] = await chrome.tabs.query({ active: true, currentWindow: true }); } catch { tab = null; }
  host = hostFromUrl(tab && tab.url);
  renderAll();
  await refreshStatus();
  renderAll();
  try {
    const cmd = (await chrome.commands.getAll()).find(c => c.name === 'toggle-site');
    const el = $('shortcut');
    el.textContent = '';
    if (cmd && cmd.shortcut) {
      const kbd = document.createElement('kbd');
      kbd.textContent = cmd.shortcut;
      el.append(kbd, ' cycles this site');
    } else el.textContent = 'Set a shortcut at chrome://extensions/shortcuts';
  } catch { /* ignore */ }
}

init();

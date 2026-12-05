/* True Dark – content script (isolated world, every frame, document_start).
 *
 * One GPU-composited `filter: invert(1) hue-rotate(180deg)` on <html> darkens
 * every pixel the page renders. Images and video are re-inverted so they look
 * normal. Top-layer elements (<dialog> modals, popovers, fullscreen) sit
 * outside the root filter, so they get it directly.
 *
 * Robustness rules learned the hard way:
 *  - The root filter goes on the html element's inline style with !important:
 *    nothing in a stylesheet (layers, specificity, order) can beat that.
 *  - Everything else lives in a constructed stylesheet adopted by the document
 *    and every shadow root (open or closed), with a <style> element as backup.
 *  - Chrome applies the root filter to an author background on <html> but not
 *    to the browser's default white canvas, so we always set the page's own
 *    light background on <html> explicitly and let the filter darken it.
 *  - We never trust ourselves: after every change we verify the computed filter
 *    and re-apply, and we re-detect the page's own colours as it changes.
 *  - Each frame decides for itself (its own lightness + whether its parent is
 *    inverted), so a light iframe inside a dark page, or a dark embed inside an
 *    inverted page, both end up dark.
 */
(() => {
  'use strict';

  const XHTML = 'http://www.w3.org/1999/xhtml';
  const doc = document;
  if (!doc.documentElement || doc.documentElement.namespaceURI !== XHTML) return;
  if (window.__trueDark) return;
  window.__trueDark = true;

  const IS_TOP = (() => { try { return window.top === window; } catch { return false; } })();
  // Chrome's own image, media and PDF viewers. Opened directly they are already dark: leave them alone,
  // and never judge them, or the whole site would be cached as dark. Inside a frame they just follow
  // the parent, so the picture is restored when the page around it is inverted.
  const VIEWER = /^(image|video|audio)\/|^application\/pdf$/i.test(doc.contentType || '');
  if (VIEWER && IS_TOP) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg && msg.type === 'getStatus') sendResponse({ viewer: true, top: true, reason: 'viewer', inverted: false });
    });
    return;
  }
  // about:blank / srcdoc frames have no host of their own: they follow the site that created them.
  const INHERITED_HOST = !location.hostname && location.protocol !== 'file:'
    ? (() => { try { return new URL(location.ancestorOrigins[0]).hostname; } catch { return ''; } })() : '';
  const HOST = (location.hostname || INHERITED_HOST || location.protocol.replace(':', '')).replace(/^www\./, '');
  const CACHE_KEY = (IS_TOP ? '' : 'frame:') + HOST;
  // Verdicts are only remembered for real sites, and never from incognito.
  const CACHEABLE = !VIEWER && !!(location.hostname || location.protocol === 'file:') && !(chrome.extension && chrome.extension.inIncognitoContext);
  const STYLE_ID = 'true-dark-style';
  const PHOTO_ATTR = 'data-true-dark-photo';
  const INVERT = 'invert(1) hue-rotate(180deg)';
  const CACHE_TTL = 14 * 24 * 60 * 60 * 1000;
  const DEFAULTS = {
    enabled: true, brightness: 100, contrast: 100, sepia: 0, grayscale: 0,
    invertImages: false, restoreCanvas: false, sites: {}
  };

  let settings = { ...DEFAULTS };
  let ready = false;              // settings loaded
  let detected = null;            // live verdict for this document: 'dark' | 'light' | null
  let cached = null;              // cached verdict for this host
  let pageBg = null;              // the page's own background [r,g,b], null = unknown/transparent
  let parentInverted = false;     // is the parent frame's output inverted where we sit
  let parentKnown = false;        // did the parent frame answer us yet
  let parentOff = false;          // the parent frame's site is set to Off: leave this frame alone too
  let reported = false;
  const state = { own: false, effective: false, reason: 'init', applied: true };

  /* ---------- utils ---------- */

  const limiter = (max, windowMs) => {
    const t = [];
    return () => {
      const now = performance.now();
      while (t.length && now - t[0] > windowMs) t.shift();
      if (t.length >= max) return false;
      t.push(now);
      return true;
    };
  };
  const canReinsert = limiter(8, 2000);
  const canReassert = limiter(20, 2000);
  const canRepair = limiter(8, 2000);

  let parseCtx = null;
  function parseColor(str) {
    if (!str) return null;
    const m = str.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)$/);
    if (m) {
      let a = m[4] === undefined ? 1 : parseFloat(m[4]);
      if (m[4] && m[4].endsWith('%')) a /= 100;
      return { rgb: [+m[1], +m[2], +m[3]], a };
    }
    if (str === 'transparent') return { rgb: [0, 0, 0], a: 0 };
    try {
      if (!parseCtx) parseCtx = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
      parseCtx.clearRect(0, 0, 1, 1);
      parseCtx.fillStyle = str;
      parseCtx.fillRect(0, 0, 1, 1);
      const d = parseCtx.getImageData(0, 0, 1, 1).data;
      return { rgb: [d[0], d[1], d[2]], a: d[3] / 255 };
    } catch { return null; }
  }
  const opaque = c => (c && c.a >= 0.5 ? c.rgb : null);
  function luminance([r, g, b]) {
    const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  }

  function siteMode() {
    const m = settings.sites && settings.sites[HOST];
    if (m === 'on' || m === 'invert') return 'invert';
    if (m === 'off') return 'off';
    return 'auto';
  }

  /* ---------- CSS ---------- */

  function pageFilter() {
    const p = [INVERT];
    if (settings.brightness !== 100) p.push(`brightness(${settings.brightness / 100})`);
    if (settings.contrast !== 100) p.push(`contrast(${settings.contrast / 100})`);
    if (settings.sepia) p.push(`sepia(${settings.sepia / 100})`);
    if (settings.grayscale) p.push(`grayscale(${settings.grayscale / 100})`);
    return p.join(' ');
  }

  function mediaSelectors() {
    const sel = ['video', 'svg image', 'object', 'embed:not(object embed)'];
    if (!settings.invertImages) {
      sel.unshift('img');
      sel.push(
        '[style*="background-image: url"]:empty', '[style*="background-image:url"]:empty',
        '[style*="background: url"]:empty', '[style*="background:url"]:empty'
      );
    }
    if (settings.restoreCanvas) sel.push('canvas');
    return sel.join(', ');
  }

  // The canvas colour lives in its own small sheet: it is the only rule detection has to lift,
  // and lifting a whole sheet makes Chrome redo the page's style and layout.
  function buildBgCSS() {
    if (!state.own) return '';
    // The root filter darkens this; if the page's own base is already dark (mixed page, or forced
    // Invert on a dark page) use its inverse so the canvas still ends up dark. A frame whose filter
    // only cancels an inverted parent shows its own colour as is.
    let bg = pageBg || [255, 255, 255];
    if (state.effective && luminance(bg) < 0.5) bg = bg.map(v => 255 - v);
    return `@media screen { html { background-color: rgb(${bg.join(', ')}) !important; } }`;
  }

  // Same text is used for the document and for every shadow root, so selectors stay simple.
  function buildSheetCSS() {
    const own = state.own, media = state.effective;
    if (!own && !media) return '';
    const L = ['@media screen {'];
    if (own && IS_TOP) L.push(':root { scrollbar-color: #707070 #1c1c1c; }', 'body { scrollbar-color: #8f8f8f #e3e3e3; }');
    if (media) {
      L.push(`${mediaSelectors()} { filter: ${INVERT} !important; }`);
      if (!settings.invertImages) {
        // A box painted with a background photo is restored as a whole, text and all, so white text
        // on the photo stays white. Pictures inside it are already restored with it: don't flip them back.
        L.push(`[${PHOTO_ATTR}] { filter: ${INVERT} !important; }`);
        L.push(`[${PHOTO_ATTR}] :is(${mediaSelectors()}) { filter: none !important; }`);
      }
    }
    if (own) {
      L.push(`:fullscreen:not(img, video, canvas, embed, object), :modal, :popover-open { filter: ${pageFilter()} !important; }`);
      L.push(':is(img, video, canvas, embed, object):fullscreen { filter: none !important; }');
    }
    L.push('}');
    return L.join('\n');
  }

  /* ---------- the root filter: inline, !important ---------- */

  let inlineOn = false, inlinePrev = null, printing = false;
  function applyInline() {
    const html = doc.documentElement;
    if (!html) return;
    const st = html.style;
    if (state.own && !printing) {
      const f = pageFilter();
      if (!inlineOn) { inlineOn = true; inlinePrev = st.getPropertyValue('filter') || null; }
      if (st.getPropertyValue('filter') !== f || st.getPropertyPriority('filter') !== 'important') st.setProperty('filter', f, 'important');
    } else if (inlineOn) {
      inlineOn = false;
      if (inlinePrev) st.setProperty('filter', inlinePrev); else st.removeProperty('filter');
      inlinePrev = null;
    }
  }

  /* ---------- stylesheets: constructed, with a <style> fallback ----------
   * The constructed sheets are adopted by the document and every shadow root and
   * never show up in the DOM. A <style> element is only used if adoption fails:
   * an extra element under <html> breaks whole-document hydration (React 18). */

  let sheet = null, bgSheet = null, sheetText = null, bgText = null, styleEl = null, inDetect = false, adoptFailed = false;
  try { sheet = new CSSStyleSheet(); bgSheet = new CSSStyleSheet(); } catch { sheet = bgSheet = null; }
  const useStyleEl = () => !sheet || adoptFailed;
  const fallbackText = () => [bgText, sheetText].filter(Boolean).join('\n');

  function ensureAdopted() {
    if (!sheet || adoptFailed) return;
    try {
      const cur = doc.adoptedStyleSheets;
      if (!cur.includes(sheet) || !cur.includes(bgSheet)) doc.adoptedStyleSheets = [...cur.filter(s => s !== sheet && s !== bgSheet), bgSheet, sheet];
    } catch { adoptFailed = true; }
  }

  let styleBlocked = false;
  function ensureStyleEl() {
    const html = doc.documentElement;
    if (!html || !useStyleEl() || !(sheetText || bgText) || styleBlocked) return;
    if (styleEl && styleEl.isConnected && styleEl.parentNode !== html && !styleEl.sheet) {
      // The page moved our element from its own world and the page CSP refused the re-parsed sheet.
      // Don't keep generating console errors.
      styleBlocked = true;
      styleEl.remove();
      return;
    }
    if (!styleEl) {
      styleEl = doc.createElement('style');
      styleEl.id = STYLE_ID;
      styleEl.textContent = fallbackText();
      new MutationObserver(() => {
        if (!styleEl || inDetect) return;
        if (styleEl.textContent !== fallbackText() || styleEl.media) {
          if (canRepair()) { styleEl.textContent = fallbackText(); styleEl.removeAttribute('media'); }
        }
      }).observe(styleEl, { childList: true, characterData: true, subtree: true, attributes: true });
    }
    if (!styleEl.isConnected && canReinsert()) html.appendChild(styleEl);
    if (!inDetect && styleEl.disabled) styleEl.disabled = false;
  }

  function applySheets() {
    const css = buildSheetCSS(), bgCss = buildBgCSS();
    if (bgCss !== bgText) {
      bgText = bgCss;
      if (bgSheet) { try { bgSheet.replaceSync(bgCss); } catch { /* ignore */ } }
    }
    if (css !== sheetText) {
      sheetText = css;
      if (sheet) { try { sheet.replaceSync(css); } catch { /* ignore */ } }
      for (const ref of shadowRefs) {
        const sr = ref.deref();
        if (!sr) shadowRefs.delete(ref); else adoptInto(sr);
      }
    }
    if (styleEl && styleEl.textContent !== fallbackText()) styleEl.textContent = fallbackText();
    ensureAdopted();
    ensureStyleEl();
    if (css || bgCss) startScanning();
  }

  /* ---------- shadow DOM (open or closed) ---------- */

  let scanning = false, treeObs = null, addTimer = 0;
  const pendingAdds = [];
  const shadowSeen = new WeakSet();
  const shadowRefs = new Set();
  const SHADOW_HOSTS = new Set(['article', 'aside', 'blockquote', 'body', 'div', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'header', 'main', 'nav', 'p', 'section', 'span']);   // the tags attachShadow() accepts, besides custom elements

  function getShadow(el) {
    if (!(el instanceof HTMLElement)) return null;
    if (el.shadowRoot) return el.shadowRoot;
    // Only those tags can host a shadow root at all; asking Chrome about every element of a big page is slow.
    if (!el.localName.includes('-') && !SHADOW_HOSTS.has(el.localName)) return null;
    try { if (chrome.dom && chrome.dom.openOrClosedShadowRoot) return chrome.dom.openOrClosedShadowRoot(el); } catch { /* ignore */ }
    return null;
  }
  function adoptInto(sr) {
    if (sheet) {
      try {
        if (!sr.adoptedStyleSheets.includes(sheet)) sr.adoptedStyleSheets = [...sr.adoptedStyleSheets, sheet];
        return;
      } catch { /* fall back to a style element */ }
    }
    let st = sr.querySelector('style[data-true-dark]');
    if (!st) { st = doc.createElement('style'); st.setAttribute('data-true-dark', ''); sr.appendChild(st); }
    if (st.textContent !== (sheetText || '')) st.textContent = sheetText || '';
  }
  function checkHost(el) {
    const sr = getShadow(el);
    if (!sr || shadowSeen.has(sr)) return;
    shadowSeen.add(sr);
    shadowRefs.add(new WeakRef(sr));
    adoptInto(sr);
    observeTree(sr);
    scanTree(sr);
  }
  function scanTree(root) {
    if (root.nodeType === 1) checkHost(root);
    const all = root.querySelectorAll('*');
    for (let i = 0; i < all.length; i++) checkHost(all[i]);
  }
  function observeTree(node) {
    if (!treeObs) treeObs = new MutationObserver(onTreeMutations);
    try { treeObs.observe(node, { childList: true, subtree: true }); } catch { /* ignore */ }
  }
  function onTreeMutations(records) {
    let added = 0;
    for (const r of records) {
      for (const n of r.addedNodes) if (n.nodeType === 1) { pendingAdds.push(n); added++; }
    }
    if (sheetText || bgText) { ensureAdopted(); if (styleEl && !styleEl.isConnected) ensureStyleEl(); }
    if (pendingAdds.length && !addTimer) addTimer = setTimeout(flushAdds, 50);
    if (added && domReady) scheduleDetect(500, true, true);   // while parsing, DOMContentLoaded does the first check
  }
  function flushAdds() {
    addTimer = 0;
    const list = pendingAdds.splice(0);
    if (!scanning) return;
    const done = new WeakSet();
    for (const el of list) {
      if (!el.isConnected || done.has(el)) continue;
      scanTree(el);
      scanPhotos(el);
      const all = el.querySelectorAll('*');
      for (let i = 0; i < all.length; i++) done.add(all[i]);
    }
  }
  function startScanning() {
    if (scanning) return;
    scanning = true;
    const html = doc.documentElement;
    if (html) { observeTree(html); scanTree(html); }
  }

  /* ---------- background photos ----------
   * A photo painted with CSS (background-image on a box or its ::before/::after) is not an <img>, so the
   * media rule misses it and it shows as a negative. Boxes that are clearly a photo get PHOTO_ATTR, which
   * restores the box as a whole: re-inverting only the picture would leave white text on it inverted
   * to black, unreadable on the restored photo. A filter also makes the box a stacking context and the
   * containing block of fixed children, so a box is skipped if it holds fixed/sticky children or would
   * cover something that sat on top of it (an overlay header), checked by hit-testing once visible.
   * Skipped as well: tiling patterns, icons and sprites (small), SVG art, page-sized wrappers, and boxes
   * that already carry a filter of their own. */

  const PHOTO_SKIP = new Set(['html', 'head', 'body', 'img', 'video', 'canvas', 'svg', 'iframe', 'frame', 'embed', 'object',
    'picture', 'audio', 'script', 'style', 'link', 'meta', 'noscript', 'template', 'input', 'select', 'textarea', 'option']);
  const PHOTO_MIN_W = 100, PHOTO_MIN_H = 60, PHOTO_MIN_IMG = 64, PHOTO_MAX_DESC = 600;
  const photoKey = new WeakMap();          // element -> background it was judged on
  const photoImgs = new Map();             // url -> Promise<{w,h}|null>
  const photoCovers = new WeakSet();       // restoring it would cover an overlay: leave it alone
  const photoQueue = new Set();
  let photoTimer = 0, photoObs = null, photoAttrObs = null, photoIO = null;
  let photosWere = false;
  const photosWanted = () => state.effective && !settings.invertImages && !VIEWER;

  function bgUrls(bgImage) {
    if (!bgImage || bgImage === 'none' || !bgImage.includes('url(')) return [];
    const out = [];
    for (const m of bgImage.matchAll(/url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)]*?))\s*\)/g)) {
      const u = (m[1] ?? m[2] ?? m[3] ?? '').replace(/\\(.)/g, '$1').trim();
      if (!u || /^data:image\/svg/i.test(u) || /\.svgz?(?:[?#]|$)/i.test(u)) continue;
      out.push(u);
    }
    return out;
  }
  function imgSize(url) {
    if (photoImgs.has(url)) return photoImgs.get(url);
    if (photoImgs.size > 400) photoImgs.clear();
    const p = new Promise(resolve => {
      const im = new Image();
      const t = setTimeout(() => resolve(null), 8000);
      im.onload = () => { clearTimeout(t); resolve({ w: im.naturalWidth, h: im.naturalHeight }); };
      im.onerror = () => { clearTimeout(t); resolve(null); };
      im.src = url;
    });
    photoImgs.set(url, p);
    return p;
  }
  // The backgrounds that could be a photo: the box's own, then its ::before/::after.
  function photoLayers(el) {
    const layers = [];
    for (const pseudo of [null, '::before', '::after']) {
      const cs = getComputedStyle(el, pseudo);
      if (pseudo && (cs.content === 'none' || cs.content === 'normal' || cs.display === 'none')) continue;
      const urls = bgUrls(cs.backgroundImage);
      if (urls.length) layers.push({ urls, repeat: cs.backgroundRepeat, size: cs.backgroundSize });
    }
    return layers;
  }
  function unmarkPhoto(el) {
    if (!el.hasAttribute(PHOTO_ATTR)) return;
    el.removeAttribute(PHOTO_ATTR);
    // Photos inside it were skipped because of it: give them their own chance.
    for (const d of el.querySelectorAll('*')) { photoKey.delete(d); queuePhoto(d); }
  }
  const photoAncestor = el => { const p = el.parentElement; return p && p.closest(`[${PHOTO_ATTR}]`); };

  async function judgePhoto(el) {
    if (!el.isConnected || !(el instanceof HTMLElement) || PHOTO_SKIP.has(el.localName) || photoCovers.has(el)) return;
    const marked = el.hasAttribute(PHOTO_ATTR);
    const layers = photoLayers(el);
    if (!layers.length) { photoKey.delete(el); if (marked) unmarkPhoto(el); return; }
    const r = el.getBoundingClientRect();
    // Judged once per background and rough size (a box measured before layout gets another look).
    const key = JSON.stringify(layers) + `|${Math.round(r.width / 40)}x${Math.round(r.height / 40)}`;
    if (photoKey.get(el) === key) return;
    photoKey.set(el, key);
    const cs = getComputedStyle(el);
    const reject = () => { if (marked) unmarkPhoto(el); };
    if (!marked && cs.filter !== 'none') return reject();                         // the page's own filter would be lost
    if (r.width < PHOTO_MIN_W || r.height < PHOTO_MIN_H) return reject();        // icon, sprite, bullet
    if (r.height > innerHeight * 1.5 + 1) return reject();                       // page wrapper or texture, not a picture
    if (photoAncestor(el)) return reject();                                      // already restored with its parent
    const desc = el.getElementsByTagName('*');
    if (desc.length > PHOTO_MAX_DESC) return reject();
    for (let i = 0; i < desc.length; i++) {
      const pos = getComputedStyle(desc[i]).position;
      if (pos === 'fixed' || pos === 'sticky') return reject();
    }
    let photo = false;
    for (const L of layers) {
      const tiles = !/no-repeat/.test(L.repeat) && !/cover|contain/.test(L.size);
      for (const u of L.urls) {
        const sz = await imgSize(u);
        if (!sz || sz.w < PHOTO_MIN_IMG || sz.h < PHOTO_MIN_IMG) continue;
        if (tiles && (sz.w < r.width * 0.5 || sz.h < r.height * 0.5)) continue;  // a small tile repeated: a pattern
        photo = true; break;
      }
      if (photo) break;
    }
    if (!el.isConnected || photoKey.get(el) !== key) return;                     // changed while the image loaded
    if (!photo) return reject();
    if (marked || photoAncestor(el)) return;
    el.setAttribute(PHOTO_ATTR, '');
    for (const d of el.querySelectorAll(`[${PHOTO_ATTR}]`)) d.removeAttribute(PHOTO_ATTR);   // one restore is enough
    if (!photoIO) photoIO = new IntersectionObserver(onPhotoVisible);
    photoIO.observe(el);
  }

  // Once a restored box is on screen, make sure its new stacking context didn't put it above something
  // that used to be drawn on top of it. If it did, give that photo up: a negative beats a hidden header.
  function onPhotoVisible(entries) {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const el = e.target;
      photoIO.unobserve(el);
      if (!el.hasAttribute(PHOTO_ATTR) || !photosWanted()) continue;
      const r = el.getBoundingClientRect();
      const x0 = Math.max(r.left, 0), x1 = Math.min(r.right, innerWidth), y0 = Math.max(r.top, 0), y1 = Math.min(r.bottom, innerHeight);
      if (x1 - x0 < 2 || y1 - y0 < 2) continue;
      const pts = [];
      for (let i = 0; i < 5; i++) for (let j = 0; j < 4; j++) pts.push([x0 + (i + 0.5) / 5 * (x1 - x0), y0 + (j + 0.5) / 4 * (y1 - y0)]);
      el.removeAttribute(PHOTO_ATTR);
      const before = pts.map(([x, y]) => doc.elementFromPoint(x, y));
      el.setAttribute(PHOTO_ATTR, '');
      const covers = pts.some(([x, y], k) => {
        const b = before[k];
        if (!b || b === el || el.contains(b) || b.contains(el)) return false;
        const a = doc.elementFromPoint(x, y);
        return a !== b && (a === el || el.contains(a));
      });
      if (covers) { el.removeAttribute(PHOTO_ATTR); photoCovers.add(el); }
    }
  }

  function queuePhoto(el) {
    if (el.nodeType !== 1) return;
    photoQueue.add(el);
    if (!photoTimer) photoTimer = setTimeout(flushPhotos, 150);
  }
  function flushPhotos() {
    photoTimer = 0;
    if (!photosWanted()) { photoQueue.clear(); return; }
    const t0 = performance.now();
    for (const el of photoQueue) {
      photoQueue.delete(el);
      try { judgePhoto(el).catch(() => {}); } catch { /* ignore */ }
      if (performance.now() - t0 > 12) { photoTimer = setTimeout(flushPhotos, 30); return; }   // stay off the main thread's back
    }
  }
  function scanPhotos(root) {
    if (!photosWanted() || !root) return;
    const all = root.querySelectorAll('*');
    for (let i = 0; i < all.length; i++) queuePhoto(all[i]);
    if (root.nodeType === 1) queuePhoto(root);
  }
  function scanAllPhotos() {
    if (!photosWanted() || !doc.documentElement) return;
    scanPhotos(doc.documentElement);
    for (const ref of shadowRefs) { const sr = ref.deref(); if (sr) scanPhotos(sr); }
    if (!photoAttrObs) {
      // Carousels and lazy loaders swap backgrounds by class or inline style: look at just those boxes again.
      photoAttrObs = new MutationObserver(recs => { for (const r of recs) queuePhoto(r.target); });
      photoAttrObs.observe(doc, { attributes: true, subtree: true, attributeFilter: ['class', 'style', 'data-bg', 'data-src', 'data-background'] });
    }
  }

  /* ---------- decide + render ---------- */

  function decide() {
    if (!settings.enabled) return { own: false, reason: 'disabled' };
    const mode = siteMode();
    if (mode === 'off' || (parentOff && mode === 'auto')) return { own: parentInverted, reason: 'site-off' };   // undo an inverted parent for this frame
    const d = detected || cached;
    if (mode === 'invert') return { own: !parentInverted, reason: d === 'dark' ? 'invert-dark' : 'invert' };
    if (d === 'dark') return { own: parentInverted, reason: parentInverted ? 'dark-kept' : 'already-dark' };
    if (d === 'light') return { own: !parentInverted, reason: 'auto' };
    if (IS_TOP) return { own: true, reason: 'auto' };                                // unknown yet: assume light
    return { own: false, reason: 'unknown' };                                        // transparent / unmeasured frame
  }

  function render() {
    if (!ready) return;
    const d = decide();
    const effective = d.own !== parentInverted;
    const changed = effective !== state.effective || (d.reason === 'site-off') !== (state.reason === 'site-off');
    state.own = d.own; state.reason = d.reason; state.effective = effective;
    applyInline();
    applySheets();
    scheduleVerify(60);
    const wanted = photosWanted();
    if (wanted && !photosWere && domReady) scanAllPhotos();
    photosWere = wanted;
    if (changed || !reported) { reported = true; report(); }
  }

  /* ---------- provisional dark before settings load ----------
   * chrome.storage is async, and a page coming from cache (Back button, reload)
   * can paint before it answers: that was the white flash. The service worker
   * registers early.js (top frame only) on every site that will most likely be
   * darkened: extension on, site not Off, not cached as already dark. Its job is
   * to call this synchronously at document_start; render() corrects it as soon
   * as the real settings arrive. Content scripts share one isolated world, so
   * whichever of the two scripts runs second does the call. */

  let provisional = false;
  function applyProvisional() {
    if (provisional || ready || !IS_TOP) return;
    provisional = true;
    state.own = true; state.effective = true; state.reason = 'provisional';
    applyInline();
    applySheets();
  }
  window.__trueDarkProvisional = applyProvisional;
  if (window.__trueDarkEarly) applyProvisional();

  /* ---------- parent <-> child frame channel (no permissions needed) ----------
   * A child frame hands its parent one end of a MessageChannel; the parent's
   * content script answers with its effective inversion and keeps the port to
   * push every later change. Only our own content scripts speak this protocol;
   * a page can at most learn whether its parent frame is inverted. */

  const HELLO = 'true-dark:hello';
  const childPorts = new Set();
  let parentPort = null, started = false;

  function isChildWindow(w) {
    try {
      if (!w || w.parent !== window) return false;
      for (let i = 0; i < window.frames.length; i++) if (window.frames[i] === w) return true;
    } catch { /* cross-origin edge */ }
    return false;
  }

  window.addEventListener('message', e => {
    if (e.data !== HELLO || !e.ports || !e.ports[0] || !isChildWindow(e.source)) return;
    const port = e.ports[0];
    if (childPorts.size >= 300) childPorts.delete(childPorts.values().next().value);
    childPorts.add(port);
    port.onmessage = ev => { if (ev.data === 'bye') { childPorts.delete(port); port.close(); } };
    try { port.postMessage(frameState()); } catch { childPorts.delete(port); }
  });

  function frameState() { return { inverted: state.effective, off: state.reason === 'site-off' }; }
  function report() {
    const msg = frameState();
    for (const p of childPorts) {
      try { p.postMessage(msg); } catch { childPorts.delete(p); }
    }
  }

  function start() {
    if (started || !ready) return;
    started = true;
    render();
    firstDetect();
  }

  function hello() {
    if (IS_TOP) return;
    try {
      const ch = new MessageChannel();
      ch.port1.onmessage = ev => {
        const inv = !!(ev.data && ev.data.inverted), off = !!(ev.data && ev.data.off);
        parentKnown = true;
        if (!started) { parentInverted = inv; parentOff = off; start(); }
        else if (inv !== parentInverted || off !== parentOff) { parentInverted = inv; parentOff = off; render(); }
      };
      window.parent.postMessage(HELLO, '*', [ch.port2]);
      parentPort = ch.port1;
    } catch { /* no parent reachable */ }
  }
  if (!IS_TOP) {
    hello();
    window.addEventListener('pagehide', () => { try { parentPort && parentPort.postMessage('bye'); } catch { /* ignore */ } });
    // 'bye' closed the channel; a frame restored from the back/forward cache has to ask again.
    window.addEventListener('pageshow', e => { if (e.persisted) hello(); });
  }

  /* ---------- verify that it actually took ---------- */

  let verifyTimer = 0, verifyFails = 0;
  function scheduleVerify(delay) { clearTimeout(verifyTimer); verifyTimer = setTimeout(verify, delay); }
  function verify() {
    const html = doc.documentElement;
    if (!html) return;
    ensureAdopted();
    ensureStyleEl();
    if (!inDetect) {
      if (sheet && sheet.disabled) sheet.disabled = false;
      if (bgSheet && bgSheet.disabled) bgSheet.disabled = false;
      if (styleEl && styleEl.disabled) styleEl.disabled = false;
    }
    let ok = true;
    if (state.own && !printing) {
      ok = getComputedStyle(html).filter.includes('invert(');
      if (!ok) {
        applyInline();
        verifyFails++;
        if (verifyFails < 6) scheduleVerify(250 * verifyFails);
      } else verifyFails = 0;
    }
    state.applied = ok;
  }

  /* ---------- is this document already dark? ---------- */

  function uaCanvasIsDark(htmlCS) {
    let cs = htmlCS.colorScheme || '';
    if (!cs || cs === 'normal') {
      const meta = doc.querySelector('meta[name="color-scheme" i]');
      cs = (meta && meta.content) || '';
    }
    if (!/\bdark\b/.test(cs)) return false;
    if (!/\blight\b/.test(cs)) return true;
    try { return matchMedia('(prefers-color-scheme: dark)').matches; } catch { return false; }
  }

  function detect() {
    const html = doc.documentElement, body = doc.body;
    if (!html || !body) return null;
    const W = innerWidth, H = innerHeight;
    if (!W || !H) return null;
    // Only our canvas colour hides the page's own; leave every other rule in place.
    inDetect = true;
    const bgWas = bgSheet ? bgSheet.disabled : false, styleWas = styleEl ? styleEl.disabled : false;
    if (bgSheet) bgSheet.disabled = true;
    if (styleEl) styleEl.disabled = true;
    try {
      const htmlCS = getComputedStyle(html), bodyCS = getComputedStyle(body);
      let base = opaque(parseColor(htmlCS.backgroundColor)) || opaque(parseColor(bodyCS.backgroundColor));
      if (!base && IS_TOP) base = uaCanvasIsDark(htmlCS) ? [18, 18, 18] : [255, 255, 255];
      const N = 5, minArea = W * H * 0.02, lums = [];
      for (let i = 0; i < N; i++) {
        for (let j = 0; j < N; j++) {
          const x = (i + 0.5) / N * W, y = (j + 0.5) / N * H;
          let lum = null;
          for (const el of doc.elementsFromPoint(x, y)) {
            if (el === html || el === body) break;
            const r = el.getBoundingClientRect();
            if (r.width * r.height < minArea) continue;
            const c = opaque(parseColor(getComputedStyle(el).backgroundColor));
            if (c) { lum = luminance(c); break; }
          }
          if (lum === null && base) lum = luminance(base);
          if (lum !== null) lums.push(lum);
        }
      }
      if (!lums.length) return { result: null, bg: null };
      const mean = lums.reduce((a, b) => a + b, 0) / lums.length;
      return { result: mean < 0.35 ? 'dark' : 'light', bg: base };
    } catch {
      return null;
    } finally {
      inDetect = false;
      if (bgSheet) bgSheet.disabled = bgWas;
      if (styleEl) styleEl.disabled = styleWas;
    }
  }

  function writeCache() {
    if (!CACHEABLE || !chrome.runtime || !chrome.runtime.id) return;   // no id: orphaned by an extension update
    chrome.storage.local.get('detect').then(({ detect: d = {} }) => {
      const now = Date.now();
      d[CACHE_KEY] = { d: detected, t: now };
      const keys = Object.keys(d);
      for (const k of keys) if (!d[k] || now - d[k].t > CACHE_TTL) delete d[k];
      const left = Object.keys(d);
      if (left.length > 800) left.sort((a, b) => d[a].t - d[b].t).slice(0, left.length - 600).forEach(k => delete d[k]);
      return chrome.storage.local.set({ detect: d });
    }).catch(() => {});
  }

  let detectTimer = 0, detectStable = false;
  const canDetect = limiter(6, 4000);
  function runDetect(stable) {
    ensureAdopted();   // cheap; puts our sheets back if the page replaced document.adoptedStyleSheets
    if (!ready || VIEWER) return;
    const r = detect();
    if (!r) return;
    const bgChanged = String(r.bg) !== String(pageBg);
    pageBg = r.bg;
    const changed = r.result !== detected;
    detected = r.result;
    if (changed || bgChanged) render();
    if (stable && detected && cached !== detected) { cached = detected; writeCache(); }
  }
  // A pending run is never pushed back (pages that keep adding nodes would starve it), only brought forward.
  // Theme signals (root attributes, load, tab return) run at the earliest requested time. Added nodes
  // (`trailing`) wait until the page has been quiet for `delay`, but never more than 4 s, so a page
  // that never stops changing is re-checked every few seconds instead of constantly or never.
  let detectDue = 0, detectFirst = 0, detectTrailing = false;
  function scheduleDetect(delay, stable, trailing = false) {
    if (stable) detectStable = true;
    const now = performance.now();
    let due = now + delay;
    if (detectTimer) {
      if (!trailing) { if (due >= detectDue) return; }                     // keep the earliest theme-signal run
      else if (!detectTrailing) return;                                     // an earlier run is already coming
      else { due = Math.min(due, detectFirst + 4000); if (due <= detectDue) return; }
    } else detectFirst = now;
    detectTrailing = trailing;
    clearTimeout(detectTimer);
    detectDue = due;
    detectTimer = setTimeout(() => {
      detectTimer = 0;
      const s = detectStable; detectStable = false;
      if (canDetect()) runDetect(s); else scheduleDetect(1500, s);
    }, Math.max(0, due - now));
  }


  /* ---------- observers: root attributes, root replacement ---------- */

  let attrObs = null, observedRoot = null, observedBody = null;
  function onAttrMutations(records) {
    let rootStyle = false;
    for (const r of records) if (r.target === doc.documentElement && r.attributeName === 'style') rootStyle = true;
    if (rootStyle && state.own && canReassert()) applyInline();
    if (domReady) scheduleDetect(300, true);   // before DOMContentLoaded the page is only half there
  }
  function observeRootAttrs() {
    const html = doc.documentElement;
    if (!html) return;
    if (!attrObs) attrObs = new MutationObserver(onAttrMutations);
    if (observedRoot !== html) {
      attrObs.disconnect();
      observedRoot = html; observedBody = null;
      attrObs.observe(html, { attributes: true, attributeFilter: ['style', 'class', 'data-theme', 'data-color-mode', 'data-bs-theme', 'data-mode', 'theme'] });
    }
    if (doc.body && observedBody !== doc.body) {
      observedBody = doc.body;
      attrObs.observe(doc.body, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
    }
  }

  let domReady = false;
  function onReady() {
    const html = doc.documentElement;
    if (!html) return;
    domReady = true;
    observeRootAttrs();
    if (styleEl && styleEl.isConnected && html.lastElementChild !== styleEl && canReinsert()) html.appendChild(styleEl);
    firstDetect();
    if (scanning) scanTree(html);
    scanAllPhotos();
    const afterLoad = () => {
      scheduleDetect(1200, true);
      if (!IS_TOP && !parentKnown) hello();
      scanAllPhotos();   // sizes and lazy backgrounds settle around load
      for (const t of [1000, 2500, 5000, 15000]) setTimeout(() => {
        ensureAdopted();
        if (scanning && doc.documentElement) scanTree(doc.documentElement);
      }, t);
    };
    if (doc.readyState === 'complete') afterLoad(); else window.addEventListener('load', afterLoad, { once: true });
  }
  // Runs as soon as BOTH the DOM and the settings are available, whichever comes last.
  function firstDetect() {
    if (!ready || !domReady) return;
    runDetect(false);
    if (!IS_TOP && !parentKnown) hello();
  }

  // The page replaced <html> (document.open/write, replaceChild): start over on the new root.
  new MutationObserver(() => {
    const html = doc.documentElement;
    if (!html || html === observedRoot || html.namespaceURI !== XHTML) return;
    observeRootAttrs();
    if (scanning) { observeTree(html); scanTree(html); }
    if (styleEl && !styleEl.isConnected && sheetText && canReinsert()) html.appendChild(styleEl);
    render();
    if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', onReady, { once: true });
    else scheduleDetect(300, false);
    scheduleDetect(1500, true);
  }).observe(doc, { childList: true });

  window.addEventListener('pageshow', e => { if (e.persisted) { applyInline(); applySheets(); scheduleVerify(50); scheduleDetect(400, true); } });
  doc.addEventListener('visibilitychange', () => { if (!doc.hidden) { scheduleVerify(50); scheduleDetect(400, true); } });

  // The stylesheet is @media screen, but the inline root filter is not: lift it while printing.
  window.addEventListener('beforeprint', () => { printing = true; applyInline(); });
  window.addEventListener('afterprint', () => { printing = false; applyInline(); scheduleVerify(50); });

  /* ---------- messaging ---------- */

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return;
    if (msg.type === 'getStatus') {
      sendResponse({
        host: HOST, top: IS_TOP, inverted: state.effective, own: state.own, reason: state.reason,
        applied: state.applied, detected, cached, mode: siteMode(), parentInverted
      });
    } else if (msg.type === 'preview') {
      Object.assign(settings, msg.settings || {});
      render();
    }
  });

  // Settings only (sync). Listening to every area would wake every frame of every tab on each cache write.
  chrome.storage.sync.onChanged.addListener(changes => {
    let touched = false;
    for (const k in changes) {
      if (k in DEFAULTS) { settings[k] = changes[k].newValue ?? DEFAULTS[k]; touched = true; }
    }
    if (touched) render();
  });

  /* ---------- start ---------- */

  Promise.all([chrome.storage.sync.get(DEFAULTS), CACHEABLE ? chrome.storage.local.get('detect') : {}]).then(([s, l]) => {
    settings = { ...DEFAULTS, ...s };
    const c = l.detect && l.detect[CACHE_KEY];
    if (c && Date.now() - c.t < CACHE_TTL) cached = c.d;
    ready = true;
    if (IS_TOP) { render(); firstDetect(); return; }
    if (parentKnown) start(); else setTimeout(start, 300);   // parent normally answers within a few ms
  }).catch(() => { ready = true; start(); if (IS_TOP) { render(); firstDetect(); } });

  // Watch the root's style from the start: a page rewriting it while still loading must not drop the filter.
  observeRootAttrs();
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', onReady, { once: true });
  else onReady();
})();

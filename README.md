# True Dark

Whole-page dark mode for Chrome (Manifest V3). One GPU-composited filter on the
root element darkens **every pixel the page renders**, so nothing is left
half-light: shadow DOM, cross-origin iframes, CSS-in-JS, canvases,
pseudo-elements, modal dialogs, popovers and fullscreen elements all go dark.
Images and video are restored to their real colours. Pages that are already
dark are detected and left alone, and every frame decides for itself, so a
light iframe inside a dark page (or a dark embed inside a light page) ends up
dark too.

## Install

Get it from the [Chrome Web Store](https://chromewebstore.google.com/detail/fodogpipjgifbnpgjkegkoebeeihgffp).

## Install from source (unpacked)

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked** and pick the folder that contains `manifest.json`
4. Pin the icon. Already-open tabs need one reload.

Works in Chrome, Edge, Brave, Arc and other Chromium browsers (version 121+).

## Using it

| Control | What it does |
|---|---|
| Header switch | Master on/off everywhere |
| **Auto** | Darkens light pages, leaves pages that are already dark alone (default) |
| **Invert** | Flips the colours no matter what. Use it when Auto wrongly thinks a page is dark. On a genuinely dark page this makes it light, and the status line says so. |
| **Off** | Never touch this site |
| Brightness / Contrast / Warmth / Grayscale | Tune the look. Changes apply live while you drag. |
| Darken images too | Photos get inverted as well (useful for very bright sites, odd for photos) |
| Keep canvas / charts in original colours | Canvases are darkened by default, which usually suits charts and maps |
| `Alt+Shift+D` | Cycle the current site. Change it at `chrome://extensions/shortcuts`. |

The status line under the site name tells you what actually happened:
"Darkening this page", "Already dark, left as is" (with an *Invert anyway*
link), "Inverting, although the page looked dark already", "Off for this
site", or "This page is fighting the dark style" if a site manages to
neutralise it.

## How it works

- **Root filter, inline.** `content.js` runs in every frame at
  `document_start` and puts `filter: invert(1) hue-rotate(180deg)` on the
  `<html>` element's inline style with `!important`. Nothing in a stylesheet
  can outrank that: not `@layer`, not `:root { filter: none !important }`,
  not adopted stylesheets. After every change it reads the computed style back
  to confirm it took, and re-asserts (rate-limited) if the page rewrites the
  attribute.
- **Constructed stylesheets** hold everything else: the page's own light
  background set explicitly on `<html>` (Chrome's root filter darkens an
  explicit root background but not the browser's default white canvas; this
  rule has a small sheet of its own so detection can lift just it), the
  re-invert rule for `img`, `video`, `object`, `embed`, SVG `<image>` and
  empty elements with an inline background image, and the filter for top-layer elements
  (`:modal`, `:popover-open`, `:fullscreen`) that sit outside the root's
  filter. The sheets are adopted by the document and by every shadow root,
  open or closed (closed roots of custom elements are found through
  `chrome.dom.openOrClosedShadowRoot`). They never appear in the DOM; a
  `<style>` element is only used if adoption fails.
- **Background photos.** A photo drawn with CSS (`background-image` on a box
  or its `::before`/`::after`) gets a `data-true-dark-photo` mark that
  restores the whole box, text included, so white text on a hero photo stays
  white. Tiling patterns, icons, SVG art, page-sized wrappers, boxes with their
  own filter and boxes holding fixed or sticky children are left inverted, and
  a box whose restore would cover an overlay (such as a header drawn on top of
  it) is given up once it is on screen.
- **Per-frame logic.** Each frame measures its own lightness and asks its
  parent frame, over a private message channel between the two content
  scripts, whether the parent's output is inverted. It applies its own
  inversion exactly when that makes the final result dark, and restores media
  exactly when the final output around it is inverted. The parent pushes every
  later change down the same channel, so this needs no extra permissions and
  works for cross-origin frames at any depth. A frame inside a site set to Off
  is left alone too.
- **No white flash.** `chrome.storage` answers asynchronously, so a page
  coming from cache could paint white first. The service worker registers a
  tiny `early.js` (needs the `scripting` permission) on every site that will
  most likely be darkened, which lets `content.js` go dark synchronously at
  `document_start`; it is kept in sync with Off sites, the dark-site cache
  and the master switch. The service worker also handles the keyboard
  shortcut.
- **Already-dark detection** samples the real background at 25 viewport
  points (ignoring small elements), averages luminance, understands
  `color-scheme: dark` pages that rely on the browser's dark canvas,
  re-checks as the page changes (SPA panels mounting, theme toggles,
  `document.write`, `<html>` replacement) and caches the verdict per host for
  two weeks so repeat visits never flash (not from incognito, and not from
  Chrome's own image and PDF viewers, which are left alone when opened
  directly).
- **Honest status.** The popup shows what the content script verified on the
  live document, not what it intended.

## Known limits

- The CSS `hue-rotate` matrix is an approximation, so very saturated blues in
  photos come out a little darker after the double inversion.
- Monochrome icon images (`<img src="icon.svg">` drawn in black) are restored
  like any image, so they can be dark on a dark background. Inline `<svg>`
  icons are fine.
- A background photo is restored together with everything on it, so a light
  card sitting on a photo keeps its light colours. Photos inside boxes with
  fixed or sticky children, or under an overlay that the restore would cover,
  stay inverted (a negative beats a hidden header). Background photos that are
  SVG files, or small tiles repeated as a pattern, are treated as art and stay
  inverted.
- With custom sliders, the very first frame of a page can show the default
  look for a moment before your settings load.
- A dark page with a *small* light panel is left alone (majority rule); a
  light area covering more than about half the viewport flips the verdict.
- Chrome does not let extensions run on `chrome://` pages, the Web Store or the
  new tab page.

## Privacy

True Dark collects no data. See [PRIVACY.md](PRIVACY.md).

## License

MIT. See [LICENSE](LICENSE).

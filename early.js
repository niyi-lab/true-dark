/* True Dark – early hint. Registered by the service worker on sites that will
 * most likely be darkened, so content.js can go dark before settings load. */
window.__trueDarkEarly = true;
if (typeof window.__trueDarkProvisional === 'function') window.__trueDarkProvisional();

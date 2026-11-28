// ═══════════════════════════════════
//  Cecilia Bakery — visit counting (PostHog, the "Cecilia Bakery" project)
//  Rivo's Site analytics plan, Phase 2 (customer pages) and Phase 3 (the staff apps); toisko.com's
//  src/lib/posthog.ts is the model.
// ═══════════════════════════════════
//
// What the privacy page promises, and how this file keeps it:
// - Only ceciliabakery.com and www count. A copy on this Mac, a preview or a headless check sends nothing;
//   there the events are only listed in window.__bakeryEvents, for the checks.
// - "Do Not Track" or "Global Privacy Control" from the browser, or the privacy page's "Don't count my visits"
//   switch: PostHog isn't even loaded.
// - Recordings never show what anyone types, and blocks marked ph-no-capture (names, emails, phones,
//   addresses) are hidden in them and never counted as clicks. Pages in PRIVATE get no recordings at all and
//   all their text masked (the wholesale portal: a business's own details and money).
// - The IP address isn't kept (the project's "discard client IP data" setting); ?id= and similar parts of an
//   address are masked before anything leaves the phone.
//
// The staff apps (the admin dashboard, the staff screen, the driver app; Phase 3) show customers' names, phones and
// amounts, so there: no recordings, all text and every element attribute masked, every address cut to its page, and
// no one identified. What is counted is which app, the role (admin, staff, driver), the screen, the buttons tapped
// (named only from names the developers wrote) and how long things take. Clerk's token and the driver's pass are never
// read here. Not on the Woosim quick-sale page or the receipt page (an old printer browser; a driver's code in the address).
//
// PostHog is about 110 KB compressed, so it loads after the page has shown; events from before then wait here.
// Events go to /ingest on our own server, which passes them to PostHog (Rivo's pipeline/ingest_proxy.py).

// The project key is public by design: it can only send events, never read them.
const KEY = 'phc_w3bXfrepJ8vAosYGsyinmjd6tFVwEk2fqzRQKCNAHwe8';
const HOSTS = ['ceciliabakery.com', 'www.ceciliabakery.com'];
const PRIVATE = ['/wholesale-portal'];
const NO_COUNT = 'cb-no-count';

const page = window.location.pathname.replace(/\.html$/, '') || '/';
// The staff apps, by their page; /admin-dashboard/<a scanned ticket> is the admin dashboard too
const STAFF_APPS = { '/admin-dashboard': 'admin-dashboard', '/staff': 'staff', '/driver-order': 'driver' };
const app = STAFF_APPS['/' + page.split('/')[1]] || null;
// Rivo's checks say they're automated (navigator.webdriver); Lighthouse and bare headless Chrome say so in their name
const checked = navigator.webdriver === true || /HeadlessChrome|Chrome-Lighthouse/.test(navigator.userAgent);
const realSite = HOSTS.includes(window.location.hostname) && !checked;

// The browser's own "no": the same signals PostHog's respect_dnt reads
const said = (v) => v === true || v === 1 || v === '1' || v === 'yes';
const browserSaysNo = () =>
  [navigator.doNotTrack, navigator.msDoNotTrack, window.doNotTrack, navigator.globalPrivacyControl].some(said);

function switchedOff() {
  try { return localStorage.getItem(NO_COUNT) === '1'; } catch (e) { return false; }
}

const counted = () => realSite && !browserSaysNo() && !switchedOff();

let client = null;
let loading = false;
const waiting = [];

// ── track(event, properties): the funnel's steps and taps, from the pages' own scripts ──
function track(event, properties, options) {
  if (app) properties = { ...staffProps(), ...properties };
  if (!realSite) {
    (window.__bakeryEvents ??= []).push([event, properties || {}]);
  } else if (client) {
    client.capture(event, properties, options);
  } else if (counted()) {
    waiting.push([event, properties, options]);
  }
}
window.bakeryTrack = track;

// ── Calls, WhatsApp, directions and DoorDash: every such link on any page, wherever it sits ──
const TAPS = [
  ['tap_call', (href) => href.startsWith('tel:')],
  ['tap_whatsapp', (href) => /(^|\/\/)(wa\.me|api\.whatsapp\.com|wa\.link)\//.test(href)],
  ['tap_directions', (href) => /maps\.google\.|google\.[a-z.]+\/maps|maps\.app\.goo\.gl|maps\.apple\.com/.test(href)],
  ['tap_doordash', (href) => /(^|\.|\/\/)doordash\.com\//.test(href)],
];
document.addEventListener('click', (e) => {
  const link = e.target.closest?.('a[href]');
  if (!link || link.closest('.ph-no-capture')) return;
  const href = link.getAttribute('href') || '';
  const tap = TAPS.find(([, matches]) => matches(href));
  if (!tap) return;
  const where = app ? null : link.closest('footer, nav, [id]');
  track(tap[0], app ? {} : { where: where ? (where.id || where.tagName.toLowerCase()) : 'page' }, { send_instantly: true });
}, true);

// ── The privacy page's "Don't count my visits" switch ──
function setSwitch(off) {
  try {
    if (off) localStorage.setItem(NO_COUNT, '1');
    else localStorage.removeItem(NO_COUNT);
  } catch (e) {}
  if (client) {
    if (off) client.opt_out_capturing();
    else client.opt_in_capturing({ captureEventName: false });
  } else if (!off && counted()) {
    start();
  }
  showSwitch();
}

// One switch per language on the privacy page; all of them show the same state
function showSwitch() {
  const signal = browserSaysNo();
  const off = signal || switchedOff();
  document.querySelectorAll('[data-count-switch]').forEach((input) => {
    input.checked = off;
    input.disabled = signal;
  });
  document.querySelectorAll('[data-count-state]').forEach((el) => {
    el.hidden = el.dataset.countState !== (signal ? 'signal' : off ? 'off' : 'on');
  });
}

document.querySelectorAll('[data-count-switch]').forEach((input) => {
  input.addEventListener('change', () => setSwitch(input.checked));
});
showSwitch();

// ═══ The staff apps (Phase 3) ═══

// A name the developers wrote: letters and dashes only, so an order number, an id (Clerk's, a driver's, an order's), a
// code or anything typed can't be one. Function names may also start with _ or $.
const NAME = /^[a-z][a-z-]{0,39}$/i;
const FUNCTION = /^[a-z_$][a-z_$]{0,39}$/i;
const named = (s) => (typeof s === 'string' && NAME.test(s) ? s : null);
const rendered = (el) => el.getClientRects().length > 0;

// The screen on show, from the apps' own element ids: screen-login, state-signin, section-new-order, tool-pane-sales
function screenNow() {
  const top = document.querySelector('.screen.active, .state-panel.active');
  const outer = top ? named(top.id.replace(/^(screen|state)-/, '')) : null;
  if (outer && outer !== 'dashboard') return outer;
  const section = [...document.querySelectorAll('.dash-section, .staff-section')].find(rendered);
  let name = section ? named(section.id.replace(/^section-/, '')) : null;
  const pane = section ? [...section.querySelectorAll('.tool-pane')].find(rendered) : null;
  const tool = pane ? named(pane.id.replace(/^tool-pane-/, '')) : null;
  if (name && tool) name += '/' + tool;
  return name || outer || 'unknown';
}

// Who: the admin dashboard lets in admins only, the driver app drivers; the staff screen says which of admin or staff
// signed in (window.bakeryRole, set where it learns it). Nobody yet on a sign-in screen.
function roleNow(screen) {
  if (['login', 'signin', 'denied'].includes(screen)) return 'signed out';
  if (app === 'admin-dashboard') return 'admin';
  if (app === 'driver') return 'driver';
  return ['admin', 'staff'].includes(window.bakeryRole) ? window.bakeryRole : 'not known';
}

// The screen on show now and since when; the last one counted and since when
let current = null;
let currentAt = Date.now();
let lastScreen = null;
let lastScreenAt = 0;
const secondsSince = (t) => Math.min(Math.round((Date.now() - t) / 1000), 8 * 3600);
function staffProps() {
  const screen = screenNow();
  return { app, role: roleNow(screen), screen };
}

// screen_viewed once a new screen has stayed on show for a second (the admin dashboard's sign-in screen flashes while
// Clerk loads), with the screen counted before it and the seconds from that one to this
const SETTLE = 1000;
function watchScreens() {
  let queued = false;
  let settling = null;
  const look = () => {
    queued = false;
    const now = screenNow();
    if (now !== current) { current = now; currentAt = Date.now(); }
    if (current === lastScreen || current === 'unknown') return;
    const waited = Date.now() - currentAt;
    if (waited < SETTLE) {
      clearTimeout(settling);
      settling = setTimeout(look, SETTLE - waited + 50);
      return;
    }
    const before = lastScreen;
    const seconds = Math.min(Math.round((currentAt - lastScreenAt) / 1000), 8 * 3600);
    lastScreen = current;
    lastScreenAt = currentAt;
    track('screen_viewed', { screen: current, role: roleNow(current), ...(before ? { from: before, seconds_before: seconds } : {}) });
  };
  new MutationObserver(() => {
    if (!queued) { queued = true; setTimeout(look, 250); }
  }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style'] });
  look();
}

// staff_tap for every named button: its name, the screen, and the seconds since the screen opened (so the time from
// opening the new-order screen to tapping its send button is how long an order takes). Never its words or values.
const CONTROLS = 'button, a[href], [role="button"], [onclick], [data-section], [data-tab], [data-tool], select, input, label, summary';
function controlName(el) {
  if (el.closest('.ph-no-capture')) return null;
  for (const key of ['section', 'group', 'tab', 'tool']) if (named(el.dataset[key])) return `${key}:${el.dataset[key]}`;
  if (named(el.id)) return `#${el.id}`;
  const call = /^\s*(?:window\.)?([A-Za-z_$][\w$]*)\s*\(/.exec(el.getAttribute('onclick') || '');
  if (call && FUNCTION.test(call[1])) return `${call[1]}()`;
  return null;
}
function watchTaps() {
  document.addEventListener('click', (e) => {
    const el = e.target.closest?.(CONTROLS);
    const control = el && controlName(el);
    if (control) track('staff_tap', { control, seconds_on_screen: secondsSince(currentAt) });
  }, true);
}

// scan_timed: how long a ticket scan's answer took, from the browser's own timing (the request itself isn't touched)
function watchScans() {
  try {
    new PerformanceObserver((list) => {
      for (const r of list.getEntries()) {
        if (new URL(r.name, window.location.href).pathname !== '/api/scan-ticket') continue;
        track('scan_timed', { seconds: Math.round(r.duration / 100) / 10, ...(r.responseStatus ? { status: r.responseStatus } : {}) });
      }
    }).observe({ type: 'resource' });
  } catch (e) {}
}

// Every address in what's sent, cut to its page: ours to the first part of the path (no ?…, no #…, no scanned ticket),
// anyone else's to the site alone. Heatmaps are keyed by address, so keys too.
const URLISH = /^https?:\/\//i;
function bare(u) {
  try {
    const x = new URL(u);
    return x.host === window.location.host ? `${x.origin}/${x.pathname.split('/')[1] || ''}` : x.origin;
  } catch (e) {
    return String(u).split(/[?#]/)[0];
  }
}
function scrub(v, key = '', depth = 0) {
  if (typeof v === 'string') {
    if (URLISH.test(v)) return bare(v);
    if (/pathname$/i.test(key)) return '/' + (v.split(/[?#]/)[0].split('/')[1] || '');
    return v;
  }
  if (!v || typeof v !== 'object') return v;
  if (depth > 8) return null;  // deeper than anything PostHog sends: dropped, never passed on unread
  if (Array.isArray(v)) return v.map((x) => scrub(x, key, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) out[URLISH.test(k) ? bare(k) : k] = scrub(x, k, depth + 1);
  return out;
}
function staffBeforeSend(event) {
  if (!event) return event;
  for (const part of ['properties', '$set', '$set_once']) if (event[part]) event[part] = scrub(event[part]);
  if (event.properties) {
    delete event.properties.$el_text;
    const now = staffProps();
    for (const k of ['app', 'role', 'screen']) if (event.properties[k] === undefined) event.properties[k] = now[k];
  }
  return event;
}

if (app && (!realSite || counted())) {
  watchScreens();
  watchTaps();
  watchScans();
}

// ── Loading PostHog, after the page has shown ──
async function load() {
  const { default: ph } = await import('posthog-js');
  // The wholesale portal and the staff apps: never recorded, all text masked
  const hidden = PRIVATE.includes(page) || !!app;
  ph.init(KEY, {
    api_host: `${window.location.origin}/ingest`,
    ui_host: 'https://us.posthog.com',
    defaults: '2026-05-30',
    // Belt and braces: nothing loads when the browser says no, and PostHog checks again
    respect_dnt: true,
    person_profiles: 'identified_only',
    session_recording: { maskAllInputs: true },
    disable_session_recording: hidden,
    mask_all_text: hidden,
    mask_all_element_attributes: hidden,
    mask_personal_data_properties: true,
    custom_personal_data_properties: ['id', 'code', 'driver', 'email', 'phone', 'name'],
    capture_heatmaps: true,
    capture_dead_clicks: true,
    capture_performance: { web_vitals: true },
    // Page errors go to Toisko's portal, one place (Rivo's Error tracking plan, decision 1)
    capture_exceptions: false,
    // No surveys on this site: don't fetch PostHog's survey add-on (seen loading on Nivar's, 2026-11-19)
    disable_surveys: true,
    // The staff apps: addresses cut to the page and the app, role and screen on every event
    ...(app ? { before_send: staffBeforeSend } : {}),
  });
  // Turned back on in another visit: PostHog still remembers its own "no" from then
  if (ph.has_opted_out_capturing()) ph.opt_in_capturing({ captureEventName: false });
  const ref = new URLSearchParams(window.location.search).get('ref');
  let lang = 'en';
  try { lang = localStorage.getItem('lang') || 'en'; } catch (e) {}
  ph.register({ lang });
  if (ref) ph.register_for_session({ ref: ref.slice(0, 60) });
  client = ph;
  for (const [event, properties, options] of waiting.splice(0)) ph.capture(event, properties, options);
}

function start() {
  if (loading) return;
  loading = true;
  const idle = window.requestIdleCallback ?? ((fn) => setTimeout(fn, 1));
  idle(() => load().catch(() => { loading = false; }));
}

if (counted()) {
  if (document.readyState === 'complete') start();
  else window.addEventListener('load', start, { once: true });
}

// ═══════════════════════════════════
//  Cecilia Bakery — visit counting (PostHog, the "Cecilia Bakery" project)
//  Rivo's Site analytics plan, Phase 2; toisko.com's src/lib/posthog.ts is the model.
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
// PostHog is about 110 KB compressed, so it loads after the page has shown; events from before then wait here.
// Events go to /ingest on our own server, which passes them to PostHog (Rivo's pipeline/ingest_proxy.py).

// The project key is public by design: it can only send events, never read them.
const KEY = 'phc_w3bXfrepJ8vAosYGsyinmjd6tFVwEk2fqzRQKCNAHwe8';
const HOSTS = ['ceciliabakery.com', 'www.ceciliabakery.com'];
const PRIVATE = ['/wholesale-portal'];
const NO_COUNT = 'cb-no-count';

const page = window.location.pathname.replace(/\.html$/, '') || '/';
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
  const where = link.closest('footer, nav, [id]');
  track(tap[0], { where: where ? (where.id || where.tagName.toLowerCase()) : 'page' }, { send_instantly: true });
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

// ── Loading PostHog, after the page has shown ──
async function load() {
  const { default: ph } = await import('posthog-js');
  const hidden = PRIVATE.includes(page);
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

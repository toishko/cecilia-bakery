/* ═══════════════════════════════════════════════════════════════════════════
   PREP LIST — what to make for the drivers tomorrow (Rivo, "Bakery weekly
   minimums" plan, Phase 1, decisions D1-D7, 2026-12-05).

   The bakery bakes the day before pickup, but almost every driver order is
   typed the same day as pickup, so the list is a forecast from history:
   "Make" adds up each expected driver's usual order for that weekday, and any
   order already placed for the day replaces that driver's forecast.

   Counting rules (the same as numbers.md and numbers-by-day.md):
   - every driver order that isn't archived (picked up and pending);
   - the admin's adjusted quantity when there is one, else what was ordered;
   - "No Ticket" lines (`…_nt`) are added to their product;
   - products added in the admin (`b2b_…`) that are the same cake as a
     catalog product ("TL Hershey" = Tres Leche Hershey) are added to it;
     the rest go last, under "Other";
   - a weekday's history is the last N of that weekday before the day shown
     and before today (today's pickups are still coming in);
   - the bakery is closed on Sundays (Phase 3, D12): the card never shows a
     closed day, and an order dated a closed day counts as the next open
     day's (drivers type Sunday evening for Monday). Closed days are one list,
     CLOSED_WEEKDAYS, below;
   - the week view is Monday-Saturday by pickup day (Sunday's orders in the
     Monday after), the running week left out.

   The counting functions are pure (no page, no database), so the same code is
   checked on this Mac against the numbers files (evals in Rivo's plan folder).
   ═══════════════════════════════════════════════════════════════════════════ */

import {
  DAY_MS, parseDay, fmtDay, addDays, weekdayOf, mondayOf, localToday,
  CLOSED_WEEKDAYS, isClosed, openDayOf, stepOpenDay, closedBetween,
} from './pickup-days.js';
import { DRIVER_DAYS } from './prep-driver-days.js';
// The date helpers and closed days live in pickup-days.js (shared with the driver form); kept exported from here
// for the checks that import this file.
export { parseDay, fmtDay, addDays, weekdayOf, mondayOf, localToday, CLOSED_WEEKDAYS, isClosed, openDayOf, stepOpenDay, closedBetween };

/* The middle value; with an even count, the average of the two middle values. */
export function median(vals) {
  if (!vals.length) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
export function mean(vals) { return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0; }
/* "Make" is whole cakes: a driver's usual order that lands on a half rounds up (one spare beats one short). */
export function wholeUp(x) { return Math.ceil(x - 1e-9); }
/* Lowest / Typical / Highest are a description, not an order: a half goes to the even number, as numbers.md and
   numbers-by-day.md were counted (Python's round), so the card and the files agree. */
export function roundHalfEven(x) {
  const f = Math.floor(x);
  if (Math.abs(x - f - 0.5) > 1e-9) return Math.round(x);
  return f % 2 === 0 ? f : f + 1;
}

/* Regular = came on 8 or more of the last 12 (two thirds), scaled for 4 and 26 weeks. */
export function regularThreshold(n) { return Math.ceil((2 * n) / 3); }

/* ── Catalog: the order form's sections, in its order, then products added in the admin ── */
const SECTION_NAMES = {
  'Redondo': { en: 'Round', es: 'Redondo' },
  'Plain': { en: 'Plain', es: 'Plain' },
  'Tres Leche': { en: 'Tres Leche', es: 'Tres Leche' },
  'Pieces': { en: 'Pieces', es: 'Piezas' },
  'Frosted Pieces': { en: 'Frosted Pieces', es: 'Piezas Frostin' },
  'HB Big': { en: 'Happy Birthday BIG', es: 'Feliz Cumpleaños GRANDE' },
  'HB Small': { en: 'Happy Birthday SMALL', es: 'Feliz Cumpleaños PEQUEÑO' },
  'Square': { en: 'Square', es: 'Cuadrao' },
  'Cups': { en: 'Cups', es: 'Basos' },
  'Family Size': { en: 'Family Size', es: 'Familiar' },
};
// b2b_products.tag_en → the catalog section it belongs to (as the order form maps it)
const TAG_TO_SECTION = {
  'Round': 'Redondo', 'Redondo': 'Redondo', 'Plain': 'Plain', 'Tres Leche': 'Tres Leche',
  'Pieces': 'Pieces', 'Piezas': 'Pieces', 'Frosted Pieces': 'Frosted Pieces', 'Piezas Frostin': 'Frosted Pieces',
  'HB Big': 'HB Big', 'HB Grande': 'HB Big', 'Happy Birthday — BIG': 'HB Big',
  'HB Small': 'HB Small', 'HB Pequeño': 'HB Small', 'Happy Birthday — SMALL': 'HB Small',
  'Square': 'Square', 'Cuadrao': 'Square', 'Cups': 'Cups', 'Basos': 'Cups',
  'Family Size': 'Family Size', 'Familiar': 'Family Size',
};
export const OTHER_SECTION = 'Other';

export function baseKey(key) { return String(key || '').replace(/_nt$/, ''); }
function sameCake(name) {
  return String(name || '').toLowerCase().replace(/\s*\((nt|st|no ticket)\)\s*$/i, '')
    .replace(/^tl\s+/, 'tres leche ').replace(/\s+/g, ' ').trim();
}

/**
 * adminProducts: the admin's ADMIN_PRODUCTS (sections of {key,en,es}).
 * b2bRows: b2b_products rows {product_key, name_en, name_es, tag_en}.
 * Returns { sections: [{id,en,es,items:[{key,en,es}]}], canon(key, label) → product key }.
 */
export function buildCatalog(adminProducts, b2bRows = []) {
  const sections = [];
  const byKey = new Map();
  for (const sec of adminProducts) {
    const names = SECTION_NAMES[sec.section] || { en: sec.section, es: sec.sectionEs || sec.section };
    const out = { id: sec.section, en: names.en, es: names.es, items: [] };
    for (const it of sec.items) {
      if (/_nt$/.test(it.key)) continue; // "No Ticket" is the same cake: added to its product
      const item = { key: it.key, en: it.en, es: it.es || it.en, section: out.id };
      out.items.push(item);
      byKey.set(it.key, item);
    }
    sections.push(out);
  }
  const other = { id: OTHER_SECTION, en: 'Other (added in the admin)', es: 'Otros (agregados en el admin)', items: [] };
  const alias = new Map();
  const addOther = (key, en, es) => {
    if (byKey.has(key)) return;
    const item = { key, en: en || key, es: es || en || key, section: OTHER_SECTION };
    other.items.push(item);
    byKey.set(key, item);
  };
  for (const row of b2bRows) {
    const key = row.product_key;
    if (!key || byKey.has(key) || alias.has(key)) continue;
    const secId = TAG_TO_SECTION[row.tag_en];
    const sec = secId && sections.find(s => s.id === secId);
    const match = sec && sec.items.find(it => sameCake(it.en) === sameCake(row.name_en));
    if (match) alias.set(key, match.key);
    else addOther(key, row.name_en, row.name_es);
  }
  sections.push(other);

  function canon(key, label) {
    const k = baseKey(key);
    if (byKey.has(k)) return k;
    if (alias.has(k)) return alias.get(k);
    addOther(k, String(label || k).replace(/\s*\((NT|ST|No Ticket)\)\s*$/i, '')); // a key the catalog doesn't know yet
    return k;
  }
  return { sections, canon, item: k => byKey.get(k) };
}

/* ── The day an order is really for (Phase 5, D18) ──
   Before the driver form asked for the day (D17), it filled in today, so most old orders carry the day they were
   typed. With the owner's list of each driver's pickup days (prep-driver-days.js), such an order moves to the
   driver's next pickup day after it. Kept as dated: orders dated ahead, orders created once the form was fixed,
   drivers not on the list or marked 'same-day', and every order while the list is empty. */
const WD_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
function weekdayNum(x) {
  if (typeof x === 'number') return x;
  return WD_KEYS.indexOf(String(x).trim().toLowerCase().slice(0, 3));
}
export function realDayOf(o, driverDays = DRIVER_DAYS) {
  const dated = String(o.pickup_date).slice(0, 10);
  const rule = driverDays && driverDays.drivers ? driverDays.drivers[o.driver_id] : null;
  if (!Array.isArray(rule) || !rule.length || !o.created_at) return dated;
  const created = new Date(o.created_at);
  if (driverDays.formFixedAt && created >= new Date(driverDays.formFixedAt)) return dated; // the new form: a real day
  if (localToday(created) !== dated) return dated; // dated ahead (or by the office): the driver's own day
  const days = rule.map(weekdayNum).filter(n => n >= 0 && n <= 6);
  for (let i = 1; i <= 7; i++) {
    const d = addDays(dated, i);
    if (days.includes(weekdayOf(d)) && !isClosed(d)) return d;
  }
  return dated;
}
/* Whether any order can move (a driver on the list): the card then reads a week further back, since an old order
   can move up to 7 days forward into the first day it counts. */
export function driverDaysActive(driverDays = DRIVER_DAYS) {
  return !!(driverDays && driverDays.drivers && Object.values(driverDays.drivers).some(r => Array.isArray(r) && r.length));
}

/* ── Orders → per pickup day, per driver, per product ── */
/**
 * orders: [{driver_id, pickup_date, status, driver_order_items:[{product_key, product_label, quantity, adjusted_quantity}]}]
 * Returns Map(date → Map(driverId → Map(productKey → qty))), by the day the order is picked up: an order dated a
 * closed day sits on the next open day, so a driver with a Sunday and a Monday order is one driver that Monday,
 * with both orders' lines added. No closed day is ever a key.
 */
export function indexOrders(orders, catalog, driverDays = DRIVER_DAYS) {
  const byDate = new Map();
  for (const o of orders) {
    if (!o || o.status === 'archived' || !o.pickup_date) continue;
    const day = openDayOf(realDayOf(o, driverDays));
    if (!byDate.has(day)) byDate.set(day, new Map());
    const drivers = byDate.get(day);
    if (!drivers.has(o.driver_id)) drivers.set(o.driver_id, new Map());
    const q = drivers.get(o.driver_id);
    for (const it of o.driver_order_items || []) {
      const n = Number(it.adjusted_quantity ?? it.quantity) || 0;
      const k = catalog.canon(it.product_key, it.product_label);
      q.set(k, (q.get(k) || 0) + n);
    }
  }
  return byDate;
}

function dayTotals(byDate, day) {
  const tot = new Map();
  for (const q of (byDate.get(day) || new Map()).values()) for (const [k, n] of q) tot.set(k, (tot.get(k) || 0) + n);
  return tot;
}

/* The last n days of the same weekday before `target` and before `today`, newest first. */
export function historyDays(target, today, n) {
  const out = [];
  let d = addDays(target, -7);
  while (d >= today) d = addDays(d, -7);
  for (let i = 0; i < n; i++) { out.push(d); d = addDays(d, -7); }
  return out;
}

/**
 * One pickup day's prep list.
 * opts: { target, today, weeks, ticks: Map(driverId → bool) for the office's changes, activeDriver(id) → bool }
 */
export function computeDay(byDate, catalog, opts) {
  const { target, today, weeks } = opts;
  const days = historyDays(target, today, weeks);
  const placedDay = byDate.get(target) || new Map();

  // Drivers seen on those days, or with an order already in for the day
  const ids = new Set(placedDay.keys());
  for (const d of days) for (const id of (byDate.get(d) || new Map()).keys()) ids.add(id);

  const threshold = opts.threshold || regularThreshold(weeks);
  const drivers = [];
  for (const id of ids) {
    const came = days.filter(d => (byDate.get(d) || new Map()).has(id));
    const keys = new Set();
    for (const d of came) for (const k of byDate.get(d).get(id).keys()) keys.add(k);
    const usual = new Map(); // exact; "Make" rounds once, per product
    const how = opts.usual === 'median' ? median : mean;
    for (const k of keys) {
      const u = how(came.map(d => byDate.get(d).get(id).get(k) || 0));
      if (u > 0) usual.set(k, u);
    }
    const regular = came.length >= threshold;
    const active = opts.activeDriver ? opts.activeDriver(id) !== false : true;
    const placed = placedDay.get(id) || null;
    const ticked = placed ? true : (opts.ticks && opts.ticks.has(id) ? !!opts.ticks.get(id) : (regular && active));
    drivers.push({ id, came: came.length, regular, active, placed, usual, ticked, lastCame: came[0] || null });
  }
  drivers.sort((a, b) => (!!b.placed - !!a.placed) || (b.came - a.came) || String(b.lastCame).localeCompare(String(a.lastCame)));

  // Per product: Make (expected drivers' usual + orders in), and the weekday's lowest / typical / highest
  const totals = days.map(d => dayTotals(byDate, d));
  const placedTot = dayTotals(byDate, target);
  const make = new Map();
  for (const dr of drivers) {
    const src = dr.placed || (dr.ticked ? dr.usual : null);
    if (!src) continue;
    for (const [k, n] of src) make.set(k, (make.get(k) || 0) + n);
  }
  const sections = catalog.sections.map(sec => ({
    id: sec.id, en: sec.en, es: sec.es,
    items: sec.items.map(it => {
      const vals = totals.map(t => t.get(it.key) || 0);
      return {
        key: it.key, en: it.en, es: it.es,
        make: wholeUp(make.get(it.key) || 0),
        placed: placedTot.get(it.key) || 0,
        lowest: vals.length ? Math.min(...vals) : 0,
        typical: roundHalfEven(median(vals)),
        typicalExact: median(vals),
        highest: vals.length ? Math.max(...vals) : 0,
        last: vals[0] || 0,
      };
    }).filter(r => r.highest > 0 || r.make > 0 || r.placed > 0),
  })).filter(s => s.items.length);

  const orderCounts = days.map(d => (byDate.get(d) || new Map()).size);
  return {
    target, days, weeks, threshold, drivers, sections,
    placedDrivers: drivers.filter(d => d.placed).length,
    expectedDrivers: drivers.filter(d => d.ticked).length,
    driversPerDay: { lowest: Math.min(...orderCounts), typical: median(orderCounts), highest: Math.max(...orderCounts) },
  };
}

/* The weekly view: Monday-Saturday by pickup day (a closed Sunday's orders are in the Monday after), the last n
   full weeks before the running one. The running week is the next open day's: on a closed Sunday the week that
   ended Saturday is complete, and today's orders already count for the Monday ahead. */
export function computeWeek(byDate, catalog, { today, weeks }) {
  const thisMonday = mondayOf(openDayOf(today));
  const starts = [];
  for (let i = 1; i <= weeks; i++) starts.push(addDays(thisMonday, -7 * i));
  const totals = starts.map(mon => {
    const t = new Map();
    for (let i = 0; i < 7; i++) for (const [k, n] of dayTotals(byDate, addDays(mon, i))) t.set(k, (t.get(k) || 0) + n);
    return t;
  });
  const sections = catalog.sections.map(sec => ({
    id: sec.id, en: sec.en, es: sec.es,
    items: sec.items.map(it => {
      const vals = totals.map(t => t.get(it.key) || 0);
      return {
        key: it.key, en: it.en, es: it.es,
        lowest: Math.min(...vals), typical: roundHalfEven(median(vals)), typicalExact: median(vals),
        highest: Math.max(...vals), last: vals[0] || 0,
      };
    }).filter(r => r.highest > 0),
  })).filter(s => s.items.length);
  let to = addDays(starts[0], 6);
  while (isClosed(to) && to > starts[0]) to = addDays(to, -1); // the week's last open day (Saturday)
  return { weeks, from: openDayOf(starts[starts.length - 1]), to, sections };
}

/* The earliest pickup day any view needs: 26 weeks of history before this week, plus a margin. */
/* One more day so the Sunday before the earliest Monday is read too (it counts as that Monday's). */
export function earliestNeeded(today, maxWeeks = 26) { return addDays(mondayOf(today), -7 * (maxWeeks + 1) - 1); }

/* ═══════════════════════════════════════════════════════════════════════════
   The card on screen (Insights, top). Reads only what the admin already reads
   with the signed-in staff session: driver_orders with their lines, and
   b2b_products for the names of products added in the admin (D5).
   ═══════════════════════════════════════════════════════════════════════════ */

const T = {
  en: {
    title: 'Prep list', sub: "What to make for the drivers' pickups, from their usual orders",
    day: 'Day', week: 'Week', wk: 'wk', print: 'Print', prev: 'Previous day', next: 'Next day',
    today: 'Today', tomorrow: 'Tomorrow', yesterday: 'Yesterday', prepToday: 'prep today',
    stillComing: 'orders still coming in', pastDay: 'past day: "ordered" is what was taken',
    product: 'Product', make: 'Make', low: 'Lowest', typ: 'Typical', high: 'Highest', lastWeek: 'Last week',
    inShort: 'ordered', basisDay: (n, wd, a, b) => `From the last ${n} ${wd} (${a} – ${b})`,
    basisWeek: (n, first, last, a, b) => `The last ${n} full weeks, ${first}–${last} by pickup day (${a} – ${b}). Lowest is the least taken in any of those weeks.`,
    closed: days => `Closed ${days}`, foldedIn: (closed, open) => `${closed} orders count as ${open}'s`,
    and: ' and ',
    expected: n => `${n} driver${n === 1 ? '' : 's'} counted`, placed: n => `${n} with an order in`,
    who: "Who's coming", whoSub: 'Make adds up the ticked drivers\' usual order for this weekday. Untick a driver who isn\'t coming, tick one who is.',
    came: (c, n) => `came ${c} of ${n}`, regular: 'regular', orderIn: 'order in', inactive: 'inactive', unknown: 'Driver not found',
    none: 'No driver orders on this weekday in these weeks.', reset: 'Back to the usual drivers',
    loading: 'Counting the drivers\' orders…', failed: "Couldn't read the orders. Check the connection and try again.",
    stale: "Couldn't refresh; showing the orders read at", retry: 'Try again',
    printLeftOff: 'Products with nothing to make are left off this page.',
    printedAt: 'Printed', counted: 'Drivers counted', makeNote: 'Make = each counted driver\'s usual order for this weekday, added up; orders already in replace the forecast.',
  },
  es: {
    title: 'Lista de preparación', sub: 'Qué preparar para los choferes, según sus pedidos de siempre',
    day: 'Día', week: 'Semana', wk: 'sem', print: 'Imprimir', prev: 'Día anterior', next: 'Día siguiente',
    today: 'Hoy', tomorrow: 'Mañana', yesterday: 'Ayer', prepToday: 'se prepara hoy',
    stillComing: 'todavía entran pedidos', pastDay: 'día pasado: "pedidos" es lo que se llevaron',
    product: 'Producto', make: 'Hacer', low: 'Mínimo', typ: 'Normal', high: 'Máximo', lastWeek: 'Última sem.',
    inShort: 'pedidos', basisDay: (n, wd, a, b) => `Según los últimos ${n} ${wd} (${a} – ${b})`,
    basisWeek: (n, first, last, a, b) => `Las últimas ${n} semanas completas, ${first} a ${last} por día de recogida (${a} – ${b}). Mínimo es lo menos que se llevaron en una de esas semanas.`,
    closed: days => `${days[0].toUpperCase()}${days.slice(1)} cerrado`, foldedIn: (closed, open) => `los pedidos del ${closed} cuentan para el ${open}`,
    and: ' y ',
    expected: n => `${n} chofer${n === 1 ? '' : 'es'} contado${n === 1 ? '' : 's'}`, placed: n => `${n} con pedido hecho`,
    who: 'Quién viene', whoSub: 'Hacer suma el pedido de siempre de los choferes marcados para este día. Desmarca al que no viene y marca al que sí.',
    came: (c, n) => `vino ${c} de ${n}`, regular: 'fijo', orderIn: 'pedido hecho', inactive: 'inactivo', unknown: 'Chofer no encontrado',
    none: 'No hubo pedidos de choferes este día de la semana en estas semanas.', reset: 'Volver a los choferes de siempre',
    loading: 'Contando los pedidos de los choferes…', failed: 'No se pudieron leer los pedidos. Revisa la conexión e inténtalo otra vez.',
    stale: 'No se pudo actualizar; mostrando los pedidos leídos a las', retry: 'Reintentar',
    printLeftOff: 'Los productos sin nada que hacer no salen en esta hoja.',
    printedAt: 'Impreso', counted: 'Choferes contados', makeNote: 'Hacer = el pedido de siempre de cada chofer contado para este día, sumado; los pedidos ya hechos reemplazan el cálculo.',
  },
};
const WD_PLURAL = {
  en: ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'],
  es: ['domingos', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábados'],
};
const WD_ONE = {
  en: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
  es: ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'],
};
const cap = s => (s ? s[0].toUpperCase() + s.slice(1) : s);
const esc = s =>String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nf = n => Number(n || 0).toLocaleString('en-US');
const TICKS_KEY = 'cecilia_prep_ticks';
const FRESH_MS = 5 * 60 * 1000;

export function createPrepList({ sb, root, getLang, getDrivers, ensureDrivers, adminProducts, now = () => new Date() }) {
  const state = {
    mode: 'day', weeks: 4, target: null, data: null, readAt: 0, loading: null, error: null,
    ticks: loadTicks(),
  };
  const L = () => (getLang() === 'es' ? 'es' : 'en');
  const t = () => T[L()];
  const today = () => localToday(now());
  const fmtDate = (s, o = { month: 'short', day: 'numeric' }) =>
    new Date(parseDay(s)).toLocaleDateString(L() === 'es' ? 'es-US' : 'en-US', { ...o, timeZone: 'UTC' });

  function loadTicks() {
    try {
      const raw = JSON.parse(localStorage.getItem(TICKS_KEY) || '{}');
      const keep = addDays(localToday(), -14);
      const out = new Map();
      for (const [day, m] of Object.entries(raw)) if (day >= keep) out.set(day, new Map(Object.entries(m)));
      return out;
    } catch (_) { return new Map(); }
  }
  function saveTicks() {
    try {
      const o = {};
      for (const [day, m] of state.ticks) if (m.size) o[day] = Object.fromEntries(m);
      localStorage.setItem(TICKS_KEY, JSON.stringify(o));
    } catch (_) { /* private mode: ticks last until the page closes */ }
  }

  async function fetchOnce() {
    const since = driverDaysActive() ? addDays(earliestNeeded(today()), -7) : earliestNeeded(today());
    const PAGE = 500;
    const orders = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await sb.from('driver_orders')
        .select('id, driver_id, pickup_date, status, created_at, driver_order_items(product_key, product_label, quantity, adjusted_quantity)')
        .gte('pickup_date', since).neq('status', 'archived')
        .order('pickup_date', { ascending: true }).order('id', { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) throw error;
      orders.push(...(data || []));
      if (!data || data.length < PAGE) break;
    }
    // The bakery has driver orders every week: none in half a year is a failed read, not news (incident check 1)
    if (!orders.length) throw new Error('no driver orders returned');
    const { data: b2b, error: bErr } = await sb.from('b2b_products')
      .select('product_key, name_en, name_es, tag_en').not('product_key', 'is', null).order('sort_order', { ascending: true });
    if (bErr) throw bErr;
    return { orders, b2b: b2b || [] };
  }

  async function load(force) {
    if (state.loading) return state.loading;
    if (!force && state.data && Date.now() - state.readAt < FRESH_MS) return;
    state.loading = (async () => {
      let lastErr = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const got = await fetchOnce();
          if (ensureDrivers) await ensureDrivers(got.orders); // a driver the list doesn't know → read the list again
          const catalog = buildCatalog(adminProducts, got.b2b);
          state.data = { catalog, byDate: indexOrders(got.orders, catalog) };
          state.readAt = Date.now();
          state.error = null;
          return;
        } catch (e) {
          lastErr = e;
          console.error(`Prep list read failed (try ${attempt} of 3):`, e);
          if (attempt < 3) await new Promise(r => setTimeout(r, attempt * 1000));
        }
      }
      state.error = lastErr; // a good list already on screen stays; the card says it couldn't refresh
    })();
    try { await state.loading; } finally { state.loading = null; }
  }

  async function refresh(force = false) {
    if (!state.target) state.target = stepOpenDay(today(), 1); // tomorrow, or Monday on a Saturday (D12)
    if (!state.data) render();
    await load(force);
    render();
  }

  function dayTicks(day) {
    if (!state.ticks.has(day)) state.ticks.set(day, new Map());
    return state.ticks.get(day);
  }

  function driverName(id) {
    const d = (getDrivers() || []).find(x => x.id === id);
    return d ? d.name : null;
  }
  function driverActive(id) {
    const d = (getDrivers() || []).find(x => x.id === id);
    return d ? d.is_active !== false : true;
  }

  const dayNames = days => days.map(s => WD_ONE[L()][weekdayOf(s)]).join(t().and);

  function relLabel(day) {
    const now = today();
    const d = (parseDay(day) - parseDay(now)) / DAY_MS;
    const tx = t();
    if (d === 0) return `${tx.today} · ${tx.stillComing}`;
    if (d === -1) return `${tx.yesterday} · ${tx.pastDay}`;
    if (d < 0) return tx.pastDay;
    if (day === stepOpenDay(now, 1)) {
      // The next open day: prepped today, unless today is itself closed (on Sunday, Monday was prepped Saturday)
      const first = d === 1 ? tx.tomorrow : tx.closed(dayNames(closedBetween(now, day)));
      return isClosed(now) ? first : `${first} · ${tx.prepToday}`;
    }
    return '';
  }

  function computeView() {
    const { catalog, byDate } = state.data;
    if (state.mode === 'week') return computeWeek(byDate, catalog, { today: today(), weeks: state.weeks });
    const ticks = dayTicks(state.target);
    return computeDay(byDate, catalog, {
      target: state.target, today: today(), weeks: state.weeks, ticks, activeDriver: driverActive,
    });
  }

  function headHtml() {
    const tx = t();
    const pill = (attr, val, on, label) =>
      `<button type="button" class="insights-pill${on ? ' active' : ''}" ${attr}="${val}" aria-pressed="${on}">${label}</button>`;
    return `
      <div class="prep-head">
        <div class="prep-head-text">
          <h3 class="insights-card-title">${tx.title}</h3>
          <p class="insights-card-subtitle">${tx.sub}</p>
        </div>
        <button type="button" class="prep-print-btn" data-prep="print" aria-label="${tx.print}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9V2h12v7"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
          <span>${tx.print}</span>
        </button>
      </div>
      <div class="prep-controls">
        <div class="insights-pills prep-pills" role="group" aria-label="${tx.day} / ${tx.week}">
          ${pill('data-prep-mode', 'day', state.mode === 'day', tx.day)}${pill('data-prep-mode', 'week', state.mode === 'week', tx.week)}
        </div>
        <div class="insights-pills prep-pills" role="group" aria-label="${tx.week}s">
          ${[4, 12, 26].map(n => pill('data-prep-weeks', n, state.weeks === n, `${n} ${tx.wk}`)).join('')}
        </div>
      </div>`;
  }

  function dayNavHtml() {
    const tx = t();
    const long = fmtDate(state.target, { weekday: 'long', month: 'short', day: 'numeric' });
    const rel = relLabel(state.target);
    return `
      <div class="prep-daynav">
        <button type="button" class="prep-arrow" data-prep-step="-1" aria-label="${tx.prev}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>
        </button>
        <div class="prep-daylabel"><strong>${esc(long)}</strong>${rel ? `<span>${esc(rel)}</span>` : ''}</div>
        <button type="button" class="prep-arrow" data-prep-step="1" aria-label="${tx.next}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>
        </button>
      </div>`;
  }

  function tableHtml(view) {
    const tx = t(), lg = L(), day = state.mode === 'day';
    const cols = day
      ? `<th scope="col" class="prep-num prep-make-h">${tx.make}</th><th scope="col" class="prep-num">${tx.low}</th><th scope="col" class="prep-num">${tx.typ}</th><th scope="col" class="prep-num">${tx.high}</th>`
      : `<th scope="col" class="prep-num prep-make-h">${tx.low}</th><th scope="col" class="prep-num">${tx.typ}</th><th scope="col" class="prep-num">${tx.high}</th><th scope="col" class="prep-num">${tx.lastWeek}</th>`;
    const body = view.sections.map(sec => {
      const rows = sec.items.map(r => day
        ? `<tr${r.make ? '' : ' class="prep-zero"'}><th scope="row">${esc(r[lg])}</th>
             <td class="prep-num prep-make"><b>${nf(r.make)}</b>${r.placed ? `<small>${nf(r.placed)} <span>${tx.inShort}</span></small>` : ''}</td>
             <td class="prep-num">${nf(r.lowest)}</td><td class="prep-num">${nf(r.typical)}</td><td class="prep-num">${nf(r.highest)}</td></tr>`
        : `<tr><th scope="row">${esc(r[lg])}</th>
             <td class="prep-num prep-make"><b>${nf(r.lowest)}</b></td>
             <td class="prep-num">${nf(r.typical)}</td><td class="prep-num">${nf(r.highest)}</td><td class="prep-num">${nf(r.last)}</td></tr>`).join('');
      return `<tbody><tr class="prep-sec"><th colspan="5" scope="colgroup">${esc(sec[lg])}</th></tr>${rows}</tbody>`;
    }).join('');
    return `<div class="prep-table-wrap"><table class="prep-table">
      <thead><tr><th scope="col">${tx.product}</th>${cols}</tr></thead>${body}</table></div>`;
  }

  function driversHtml(view) {
    const tx = t(), n = view.weeks;
    const items = view.drivers.map(d => {
      const name = driverName(d.id);
      const tags = [
        d.placed ? `<span class="prep-tag prep-tag-in">${tx.orderIn}</span>` : '',
        d.regular ? `<span class="prep-tag">${tx.regular}</span>` : '',
        !d.active ? `<span class="prep-tag prep-tag-off">${tx.inactive}</span>` : '',
      ].join('');
      return `<li><label class="prep-driver${d.ticked ? ' on' : ''}">
        <input type="checkbox" data-prep-driver="${esc(d.id)}" ${d.ticked ? 'checked' : ''} ${d.placed ? 'disabled' : ''}>
        <span class="prep-driver-name">${name ? esc(name) : `<em>${tx.unknown}</em>`}</span>
        <span class="prep-driver-meta">${tx.came(d.came, n)}${tags}</span>
      </label></li>`;
    }).join('');
    const changed = dayTicks(state.target).size > 0;
    return `<div class="prep-drivers">
      <div class="prep-drivers-head"><h4>${tx.who}</h4>${changed ? `<button type="button" class="prep-link" data-prep="reset">${tx.reset}</button>` : ''}</div>
      <p class="prep-note">${tx.whoSub}</p>
      <ul>${items}</ul></div>`;
  }

  function basisHtml(view) {
    const tx = t();
    const closedNote = days => (days.length ? tx.foldedIn(dayNames(days), WD_ONE[L()][weekdayOf(openDayOf(days[0]))]) : '');
    if (state.mode === 'week') {
      const wdName = s => WD_ONE[L()][weekdayOf(s)];
      const text = tx.basisWeek(view.weeks, wdName(view.from), wdName(view.to), fmtDate(view.from), fmtDate(view.to));
      const closed = closedBetween(view.to, stepOpenDay(view.to, 1)); // the closed days after the week's last open day
      return `<p class="prep-basis">${esc(text + (closed.length ? ' ' + cap(closedNote(closed)) + '.' : ''))}</p>`;
    }
    const wd = WD_PLURAL[L()][weekdayOf(state.target)];
    const a = view.days[view.days.length - 1], b = view.days[0];
    const bits = [tx.basisDay(view.weeks, wd, fmtDate(a), fmtDate(b))];
    const folded = closedBetween(stepOpenDay(state.target, -1), state.target); // Monday: Sunday's orders are in it
    if (folded.length) bits.push(closedNote(folded));
    bits.push(tx.expected(view.expectedDrivers));
    if (view.placedDrivers) bits.push(tx.placed(view.placedDrivers));
    return `<p class="prep-basis">${esc(bits.join(' · '))}</p>`;
  }

  function statusHtml() {
    const tx = t();
    if (state.error && state.data) {
      const at = new Date(state.readAt).toLocaleTimeString(L() === 'es' ? 'es-US' : 'en-US', { hour: 'numeric', minute: '2-digit' });
      return `<div class="prep-alert" role="status">${tx.stale} ${esc(at)}. <button type="button" class="prep-link" data-prep="retry">${tx.retry}</button></div>`;
    }
    return '';
  }

  function render() {
    if (!root) return;
    const tx = t();
    if (!state.data) {
      root.innerHTML = headHtml() + (state.error
        ? `<div class="prep-alert prep-alert-big" role="alert">${tx.failed} <button type="button" class="prep-link" data-prep="retry">${tx.retry}</button></div>`
        : `<div class="prep-loading" role="status"><span class="prep-spinner" aria-hidden="true"></span>${tx.loading}</div>`);
      return;
    }
    const view = computeView();
    const empty = !view.sections.length;
    root.innerHTML = headHtml() + statusHtml()
      + (state.mode === 'day' ? dayNavHtml() : '')
      + basisHtml(view)
      + `<div class="prep-body${state.mode === 'day' && view.drivers.length ? ' prep-body-split' : ''}">`
      + (empty ? `<p class="prep-empty">${tx.none}</p>` : tableHtml(view))
      + (state.mode === 'day' && view.drivers.length ? driversHtml(view) : '')
      + `</div>`;
    state.lastView = view;
  }

  function printList() {
    const view = state.lastView;
    if (!view) return;
    const tx = t(), lg = L();
    let box = document.getElementById('prep-print-root');
    if (!box) { box = document.createElement('div'); box.id = 'prep-print-root'; document.body.appendChild(box); }
    const title = state.mode === 'day'
      ? `${tx.title} · ${fmtDate(state.target, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}`
      : `${tx.title} · ${tx.week}`;
    const counted = state.mode === 'day'
      ? view.drivers.filter(d => d.ticked).map(d => driverName(d.id) || tx.unknown).join(', ')
      : '';
    box.innerHTML = `<h1>${esc(title)}</h1>
      <p>${basisHtml(view).replace(/<\/?p[^>]*>/g, '')}</p>
      ${state.mode === 'day' ? `<p>${esc(tx.makeNote)}</p><p><b>${tx.counted}:</b> ${esc(counted)}</p>` : ''}
      ${tableHtml(state.mode === 'day' ? { ...view, sections: view.sections.map(sec => ({ ...sec, items: sec.items.filter(r => r.make > 0) })).filter(sec => sec.items.length) } : view)}
      ${state.mode === 'day' ? `<p class="prep-print-foot">${esc(tx.printLeftOff)}</p>` : ''}
      <p class="prep-print-foot">${tx.printedAt} ${esc(new Date().toLocaleString(lg === 'es' ? 'es-US' : 'en-US'))}</p>`;
    document.body.classList.add('printing-prep');
    const done = () => { document.body.classList.remove('printing-prep'); window.removeEventListener('afterprint', done); };
    window.addEventListener('afterprint', done);
    window.print();
    setTimeout(done, 1000);
  }

  root?.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b || !root.contains(b)) return;
    if (b.dataset.prepMode) { state.mode = b.dataset.prepMode; render(); }
    else if (b.dataset.prepWeeks) { state.weeks = Number(b.dataset.prepWeeks); render(); }
    else if (b.dataset.prepStep) { state.target = stepOpenDay(state.target, Number(b.dataset.prepStep)); render(); } // skips closed days
    else if (b.dataset.prep === 'print') printList();
    else if (b.dataset.prep === 'retry') refresh(true);
    else if (b.dataset.prep === 'reset') { state.ticks.delete(state.target); saveTicks(); render(); }
  });
  root?.addEventListener('change', e => {
    const box = e.target.closest('input[data-prep-driver]');
    if (!box) return;
    dayTicks(state.target).set(box.dataset.prepDriver, box.checked);
    saveTicks();
    render();
  });

  return { refresh, render, state };
}

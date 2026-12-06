/* ═══════════════════════════════════════════════════════════════════════════
   PICKUP DAYS — the bakery's days, shared by the admin's prep list and the
   driver order form (Rivo, "Bakery weekly minimums" plan, Phase 3 D12 and
   Phase 5 D17). Closed days are one list, CLOSED_WEEKDAYS: to close another
   day, add it here and both screens follow.
   ═══════════════════════════════════════════════════════════════════════════ */

export const DAY_MS = 86400000;

/* ── Dates as 'YYYY-MM-DD' strings, counted in UTC so clock changes never shift a day ── */
export function parseDay(s) { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); }
export function fmtDay(t) { return new Date(t).toISOString().slice(0, 10); }
export function addDays(s, n) { return fmtDay(parseDay(s) + n * DAY_MS); }
export function weekdayOf(s) { return new Date(parseDay(s)).getUTCDay(); } // 0 = Sunday
export function mondayOf(s) { return addDays(s, -((weekdayOf(s) + 6) % 7)); }
export function localToday(now = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/* ── Closed days (D12, the user, 2026-12-05: "we dont work sunday so everything done on saturday is for monday").
   The one list of weekdays the bakery is closed (0 = Sunday … 6 = Saturday); to close another day, add it here. ── */
export const CLOSED_WEEKDAYS = Object.freeze([0]);
export function isClosed(s) { return CLOSED_WEEKDAYS.includes(weekdayOf(s)); }
/* The day an order dated `s` is picked up: `s`, or the next open day when `s` is closed (Sunday → Monday). */
export function openDayOf(s) {
  let d = s;
  for (let i = 0; i < 7 && isClosed(d); i++) d = addDays(d, 1);
  return d;
}
/* The next open day after `s` (step 1) or before it (step -1), skipping closed days. */
export function stepOpenDay(s, step) {
  let d = addDays(s, step);
  for (let i = 0; i < 7 && isClosed(d); i++) d = addDays(d, step);
  return d;
}
/* The closed days between two days, in order (Saturday → Monday: [Sunday]). */
export function closedBetween(a, b) {
  const out = [];
  for (let d = addDays(a, 1); d < b; d = addDays(d, 1)) if (isClosed(d)) out.push(d);
  return out;
}

/* The next `n` open days after `s` (tomorrow first, closed days skipped): the driver form's day buttons. */
export function nextOpenDays(s, n) {
  const out = [];
  let d = s;
  for (let i = 0; i < n; i++) { d = stepOpenDay(d, 1); out.push(d); }
  return out;
}

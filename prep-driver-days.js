/* ═══════════════════════════════════════════════════════════════════════════
   DRIVERS' PICKUP DAYS, for the prep list's old orders (Rivo, "Bakery weekly
   minimums" plan, Phase 5, D18, 2026-12-06).

   Until the driver form asked for the day (D17), it filled in today's date and
   almost every driver left it: 94% of orders from Sep 7 to Dec 6 carry the day
   they were typed, while the driver picks them up on a later day. This list,
   from the owner (which days each driver picks up), moves those old orders
   onto the driver's real pickup day, so the prep list's history is right.

   - formFixedAt: when the new form went live on the phones (an ISO time, New
     York). Orders created from then on are counted on the day they carry.
     null = not live yet: every order counts as old.
   - drivers: one line per driver, keyed by the driver's id (drivers.id; no
     names in this file):
       'id': ['mon', 'tue', 'thu']  → an old order typed the same day it's dated
                                      moves to the next of these days after it
       'id': 'same-day'             → this driver picks up the day they order:
                                      their orders stay as dated
     A driver not listed keeps their orders as dated. Orders dated ahead (the
     driver typed the real day) always keep their date.

   Empty list = the prep list counts every order on the day it carries, exactly
   as before Phase 5. 4 weeks after formFixedAt, the 4-week view no longer reads
   any old order; the 12 and 26-week views still do.
   ═══════════════════════════════════════════════════════════════════════════ */
export const DRIVER_DAYS = {
  formFixedAt: null,
  drivers: {},
};

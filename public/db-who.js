// The bakery's signed-in pages tell the database who they are (Rivo, Phase R3.2 of "Fix · the bakery's database lets
// anyone change it", 2026-11-24; plan: ~/Rivo Lessons/Work/2026-10-08 Database hosting/plan.md, decision 2).
//
// window.bakeryDb.clerkClient(url, key) makes a database client that sends a fresh Clerk token ("supabase" template,
// 60 seconds) on every request and on the live updates (supabase-js asks again each time, and on each heartbeat).
// With no one signed in, a request fails with "Not signed in" instead of quietly going out as the public key, so a
// screen shows an error rather than an empty list that looks real (incident check 1).
(function () {
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // Clerk's session once Clerk has loaded (up to 15 s); null when nobody is signed in.
  async function clerkSession() {
    for (var i = 0; i < 150; i++) {
      var c = window.Clerk;
      if (c && (c.loaded === true || c.session !== undefined)) return c.session || null;
      await sleep(100);
    }
    return (window.Clerk && window.Clerk.session) || null;
  }

  async function clerkToken() {
    var s = await clerkSession();
    if (!s) throw new Error('Not signed in');
    var t = await s.getToken({ template: 'supabase' });
    if (!t) throw new Error('Not signed in');
    return t;
  }

  function clerkClient(url, key, options) {
    if (!window.supabase || !window.supabase.createClient) return null;
    var o = Object.assign({}, options || {}, { accessToken: clerkToken });
    return window.supabase.createClient(url, key, o);
  }

  window.bakeryDb = { clerkToken: clerkToken, clerkSession: clerkSession, clerkClient: clerkClient };
})();

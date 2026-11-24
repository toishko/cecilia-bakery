// Who's calling a server function (Rivo, Phase R3 of "Fix · the bakery's database lets anyone change it",
// 2026-11-24; plan: ~/Rivo Lessons/Work/2026-10-08 Database hosting/plan.md, decisions 3 and 6).
//
//  - A driver's pass: a token the database trusts, signed here with the stack's JWT secret by /api/driver-sign-in,
//    naming the driver (issuer 'cecilia-driver-pass', claim driver_id). The database's my_driver_id() reads it.
//  - The caller's role: asked of the database itself (rpc my_role with the caller's own token), so the server and
//    the row rules always agree on who someone is. A page's word ("x-user-role", an id in the body) never counts.
// Node's own crypto only; nothing secret is logged.
import crypto from 'node:crypto';

export const PASS_ISSUER = 'cecilia-driver-pass';
export const PASS_HOURS = 12;

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const fromB64url = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

function secret() {
  const s = process.env.SUPABASE_JWT_SECRET;
  if (!s) throw Object.assign(new Error('SUPABASE_JWT_SECRET is not set'), { status: 500 });
  return s;
}

export function signPass(driverId, now = Date.now()) {
  const iat = Math.floor(now / 1000);
  const exp = iat + PASS_HOURS * 3600;
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({
    iss: PASS_ISSUER, role: 'authenticated', aud: 'authenticated', sub: `driver:${driverId}`, driver_id: driverId, iat, exp,
  }));
  const sig = b64url(crypto.createHmac('sha256', secret()).update(`${head}.${body}`).digest());
  return { pass: `${head}.${body}.${sig}`, expires_at: new Date(exp * 1000).toISOString() };
}

// The pass's claims when it's one of ours, signed with our secret and not run out; else null.
export function readPass(token, now = Date.now()) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  let head, body;
  try {
    head = JSON.parse(fromB64url(parts[0]).toString('utf8'));
    body = JSON.parse(fromB64url(parts[1]).toString('utf8'));
  } catch { return null; }
  if (head.alg !== 'HS256') return null;
  const want = crypto.createHmac('sha256', secret()).update(`${parts[0]}.${parts[1]}`).digest();
  const got = fromB64url(parts[2]);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  if (body.iss !== PASS_ISSUER || typeof body.driver_id !== 'string' || !(body.exp * 1000 > now)) return null;
  return body;
}

export function bearer(req) {
  const h = req.headers?.authorization || req.headers?.Authorization || '';
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m ? m[1] : null;
}

// The address that reached Traefik: the last X-Forwarded-For entry is the one Traefik added itself.
export function clientIp(req) {
  const xff = String(req.headers?.['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return xff[xff.length - 1] || req.headers?.['x-real-ip'] || req.socket?.remoteAddress || 'unknown';
}

// Claims of a token the database has just accepted (so they're trusted); undefined fields when unreadable.
export function claimsOf(token) {
  try { return JSON.parse(fromB64url(String(token).split('.')[1]).toString('utf8')); } catch { return {}; }
}

// {role, claims} for the caller's token, as the database sees it: 'admin', 'staff', 'customer', 'driver', 'anon'.
// No token, or one the database refuses (wrong signature, run out): role 'anon'. The database not answering: throws.
export async function callerRole(req) {
  const token = bearer(req);
  if (!token) return { role: 'anon', claims: {} };
  const url = process.env.SUPABASE_URL || 'https://db.ceciliabakery.com';
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw Object.assign(new Error('SUPABASE_SERVICE_ROLE_KEY is not set'), { status: 500 });
  const r = await fetch(`${url}/rest/v1/rpc/my_role`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(8000),
  });
  if (r.status === 401 || r.status === 403) return { role: 'anon', claims: {} };
  if (!r.ok) throw Object.assign(new Error(`the database answered ${r.status} for who's calling`), { status: 502 });
  const role = await r.json();
  return { role: typeof role === 'string' ? role : 'anon', claims: claimsOf(token) };
}

// Wrong codes, per phone and per address: five on one phone (or twenty from one address) in 15 minutes make it wait
// until 15 minutes after the last one. In memory: a restart forgets them, which only ever lets someone try again.
const WINDOW_MS = 15 * 60 * 1000;
const tries = new Map();

function entry(key, now) {
  const e = tries.get(key);
  if (!e || now - e.last > WINDOW_MS) return { n: 0, last: now };
  return e;
}

export function waitFor(keys, now = Date.now()) {
  let wait = 0;
  for (const [key, max] of keys) {
    const e = entry(key, now);
    if (e.n >= max) wait = Math.max(wait, e.last + WINDOW_MS - now);
  }
  return wait;
}

export function wrongTry(keys, now = Date.now()) {
  for (const [key] of keys) {
    const e = entry(key, now);
    tries.set(key, { n: e.n + 1, last: now });
  }
  if (tries.size > 5000) {  // old entries out, so the map can't grow without end
    for (const [k, e] of tries) if (now - e.last > WINDOW_MS) tries.delete(k);
  }
}

export function rightTry(keys) {
  for (const [key] of keys) if (key.startsWith('phone:')) tries.delete(key);
}

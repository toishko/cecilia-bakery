// A driver signs in with their code and gets a pass the database trusts (Rivo, Phase R3.1 of "Fix · the bakery's
// database lets anyone change it", 2026-11-24; plan: ~/Rivo Lessons/Work/2026-10-08 Database hosting/plan.md, decision 3).
//
// POST {code, phone}            the code is checked here, never in the page; five wrong codes on one phone (or twenty
//                               from one address) in 15 minutes and it waits 15 minutes. Answers {pass, expires_at, driver}.
// POST {renew: true} + Bearer   a pass still good (and its driver still active) is swapped for a fresh one, so a driver
//                               with the app open is never signed out on a route.
// The pass lasts 12 hours. The code itself never leaves the server, and no code or pass is logged.
import { signPass, readPass, bearer, clientIp, waitFor, wrongTry, rightTry } from './lib/who.js';

const ALLOWED_ORIGINS = ['ceciliabakery.com', 'www.ceciliabakery.com', 'localhost', '127.0.0.1'];
const EXTRA_ORIGINS = (process.env.EXTRA_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);

function isOriginAllowed(origin) {
  if (!origin) return false;
  let host;
  try { host = new URL(origin).hostname; } catch { return false; }
  return [...ALLOWED_ORIGINS, ...EXTRA_ORIGINS].some((a) => host === a || host === a.replace(/^https?:\/\//, '').split(/[/:]/)[0]);
}

// What the app keeps about the driver (no code): the columns every signed-in reader may see.
const DRIVER_COLUMNS = 'id,name,phone,is_active,language,created_at,updated_at,advanced_features,scanner_enabled,voice_order_enabled';

async function drivers(filter) {
  const url = process.env.SUPABASE_URL || 'https://db.ceciliabakery.com';
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw Object.assign(new Error('SUPABASE_SERVICE_ROLE_KEY is not set'), { status: 500 });
  const r = await fetch(`${url}/rest/v1/drivers?${filter}`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw Object.assign(new Error(`drivers read answered ${r.status}`), { status: 502 });
  return r.json();
}

function strip(d) {
  const out = {};
  for (const c of DRIVER_COLUMNS.split(',')) out[c] = d[c] ?? null;
  return out;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ success: false, message: 'Method not allowed' });
  const origin = req.headers.origin || req.headers.referer || '';
  if (!isOriginAllowed(origin)) return res.status(403).json({ success: false, message: 'Forbidden' });
  res.setHeader('Cache-Control', 'no-store');
  const body = req.body && typeof req.body === 'object' ? req.body : {};

  try {
    // ── Renew a pass ──
    if (body.renew) {
      const claims = readPass(bearer(req));
      if (!claims) return res.status(401).json({ success: false, reason: 'signed_out', message: 'Sign in again' });
      const [d] = await drivers(`select=${DRIVER_COLUMNS}&id=eq.${encodeURIComponent(claims.driver_id)}`);
      if (!d || !d.is_active) return res.status(401).json({ success: false, reason: d ? 'inactive' : 'signed_out', message: 'Sign in again' });
      return res.status(200).json({ success: true, ...signPass(d.id), driver: strip(d) });
    }

    // ── Sign in with a code ──
    const code = typeof body.code === 'string' ? body.code.trim().toLowerCase() : '';
    const phone = typeof body.phone === 'string' && /^[\w-]{8,64}$/.test(body.phone) ? body.phone : 'none';
    const keys = [[`phone:${phone}:${clientIp(req)}`, 5], [`ip:${clientIp(req)}`, 20]];
    const wait = waitFor(keys);
    if (wait > 0) {
      return res.status(429).json({ success: false, reason: 'wait', wait_seconds: Math.ceil(wait / 1000), message: 'Too many tries' });
    }
    if (!code || code.length > 64) {
      return res.status(400).json({ success: false, reason: 'no_code', message: 'Enter your code' });
    }
    // Every driver is read and compared here (a few dozen rows), so nothing in the code is ever a search pattern.
    const all = await drivers(`select=${DRIVER_COLUMNS},code`);
    const found = all.filter((d) => typeof d.code === 'string' && d.code.trim().toLowerCase() === code);
    if (found.length !== 1) {
      wrongTry(keys);
      return res.status(401).json({ success: false, reason: 'wrong_code', message: 'Code not recognized' });
    }
    const d = found[0];
    if (!d.is_active) return res.status(403).json({ success: false, reason: 'inactive', message: 'This account has been disabled' });
    rightTry(keys);
    return res.status(200).json({ success: true, ...signPass(d.id), driver: strip(d) });
  } catch (e) {
    console.error('driver-sign-in:', e.message);
    return res.status(e.status || 500).json({ success: false, reason: 'server', message: 'Server error' });
  }
}

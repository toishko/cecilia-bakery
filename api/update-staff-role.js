// Vercel Serverless Function — updates a user's role in the profiles table
// Uses the Supabase service role key to bypass RLS + the guard_profile_role trigger
// Only allows requests from verified admins: since R3.4 (2026-11-24) the caller is whoever the database says their
// own sign-in token belongs to (rpc my_role), never an id sent in the body.
//
// POST {clerk_user_id, role}   a signed-in person's role
// POST {email, role}           the role of the profile with that email, or a new profile for it, linked to them the
//                              first time they sign in (link_my_profile()); answers {created: true} when made

import { createClient } from '@supabase/supabase-js';
import { callerRole } from './lib/who.js';

// ── Allowed origins ──
const ALLOWED_ORIGINS = [
  'ceciliabakery.com',
  'www.ceciliabakery.com',
  'localhost',
  '127.0.0.1',
];

// More allowed sites from the server's settings, comma-separated (the preview address on the VPS, 2026-10-10);
// empty entries are dropped, since every origin includes ''.
const EXTRA_ORIGINS = (process.env.EXTRA_ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);

function isOriginAllowed(origin) {
  if (!origin) return false;
  return [...ALLOWED_ORIGINS, ...EXTRA_ORIGINS].some(allowed => origin.includes(allowed));
}

// ── In-memory rate limiter ──
const rateMap = new Map();
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 10;

function isRateLimited(ip) {
  const now = Date.now();
  const entry = rateMap.get(ip);
  if (!entry || now - entry.start > RATE_WINDOW_MS) {
    rateMap.set(ip, { start: now, count: 1 });
    return false;
  }
  entry.count++;
  return entry.count > RATE_MAX;
}

// Valid roles that can be assigned
const VALID_ROLES = ['admin', 'staff', 'customer'];

export default async function handler(req, res) {
  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    return res.status(200).end();
  }

  // Only POST
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Method not allowed' });
  }

  // Origin check
  const origin = req.headers['origin'] || req.headers['referer'] || '';
  if (!isOriginAllowed(origin)) {
    return res.status(403).json({ success: false, message: 'Forbidden' });
  }

  // Rate limit
  const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim()
    || req.headers['x-real-ip']
    || req.socket?.remoteAddress
    || 'unknown';
  if (isRateLimited(clientIp)) {
    return res.status(429).json({ success: false, message: 'Too many requests' });
  }

  // Validate env
  const SUPABASE_URL = process.env.SUPABASE_URL || 'https://db.ceciliabakery.com';
  const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!SUPABASE_SERVICE_ROLE_KEY) {
    console.error('SUPABASE_SERVICE_ROLE_KEY is not set');
    return res.status(500).json({ success: false, message: 'Server configuration error' });
  }

  // Parse body
  const { clerk_user_id, role } = req.body || {};
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';

  if (!clerk_user_id && !email) {
    return res.status(400).json({ success: false, message: 'clerk_user_id or email is required' });
  }
  if (clerk_user_id && typeof clerk_user_id !== 'string') {
    return res.status(400).json({ success: false, message: 'clerk_user_id is required' });
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ success: false, message: 'Not an email address' });
  }
  if (!role || !VALID_ROLES.includes(role)) {
    return res.status(400).json({ success: false, message: `Invalid role. Must be one of: ${VALID_ROLES.join(', ')}` });
  }

  try {
    // ── Step 1: The caller is an admin, as the database sees their own token ──
    let caller;
    try {
      caller = await callerRole(req);
    } catch (e) {
      console.error('Who-is-calling check failed:', e.message);
      return res.status(502).json({ success: false, message: 'Server error verifying admin' });
    }
    if (caller.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Only admins can change user roles' });
    }
    const adminClerkId = caller.claims.sub;

    // Prevent self-demotion by admins
    if (clerk_user_id && clerk_user_id === adminClerkId && role !== 'admin') {
      return res.status(400).json({ success: false, message: 'Cannot change your own role' });
    }

    // Create service-role client (bypasses RLS)
    const sbAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    // ── By email: that profile's role, or a new profile for the email ──
    if (!clerk_user_id) {
      const { data: found, error: findErr } = await sbAdmin
        .from('profiles').select('id, clerk_user_id, email, role')
        .ilike('email', email.replace(/[\\%_]/g, (c) => '\\' + c)).limit(2);
      if (findErr) {
        console.error('Profile lookup error:', findErr);
        return res.status(500).json({ success: false, message: 'Failed to update role' });
      }
      if (found && found.length > 1) {
        return res.status(409).json({ success: false, message: 'More than one profile has that email' });
      }
      if (found && found.length === 1) {
        if (found[0].clerk_user_id && found[0].clerk_user_id === adminClerkId && role !== 'admin') {
          return res.status(400).json({ success: false, message: 'Cannot change your own role' });
        }
        const { data: upd, error: updErr } = await sbAdmin.from('profiles').update({ role })
          .eq('id', found[0].id).select('id, clerk_user_id, email, role').maybeSingle();
        if (updErr || !upd) {
          console.error('Role update error:', updErr);
          return res.status(500).json({ success: false, message: 'Failed to update role' });
        }
        return res.status(200).json({ success: true, message: `Role updated to "${role}"`, profile: upd });
      }
      const { data: made, error: makeErr } = await sbAdmin.from('profiles').insert({ email, role })
        .select('id, clerk_user_id, email, role').maybeSingle();
      if (makeErr || !made) {
        console.error('Profile insert error:', makeErr);
        return res.status(500).json({ success: false, message: 'Failed to create the profile' });
      }
      return res.status(200).json({ success: true, created: true, message: `Account created with ${role} access`, profile: made });
    }

    // ── Step 2: Update the target user's role ──
    const { data: updated, error: updateErr } = await sbAdmin
      .from('profiles')
      .update({ role })
      .eq('clerk_user_id', clerk_user_id)
      .select('id, clerk_user_id, email, role')
      .maybeSingle();

    if (updateErr) {
      console.error('Role update error:', updateErr);
      return res.status(500).json({ success: false, message: 'Failed to update role' });
    }

    if (!updated) {
      return res.status(404).json({ success: false, message: 'User profile not found' });
    }

    return res.status(200).json({
      success: true,
      message: `Role updated to "${role}"`,
      profile: {
        id: updated.id,
        clerk_user_id: updated.clerk_user_id,
        email: updated.email,
        role: updated.role,
      },
    });
  } catch (err) {
    console.error('update-staff-role error:', err);
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
}

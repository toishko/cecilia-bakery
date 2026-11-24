// push-utils.js — shared push subscription utilities
// Used by both admin-dashboard.js and driver-order.js
// M1: Production-safe logger — silences debug logs on production
const __DEV__ = typeof location !== 'undefined' && (location.hostname === 'localhost' || location.hostname === '127.0.0.1');
const _log = __DEV__ ? console.log.bind(console) : () => {};


const VAPID_PUBLIC_KEY = 'BPK9nQfqIXaf-kc5HHJ5G6trkWxjAX9MzeYwLTUfcnk4jWVYVO6gpzXS-d0tNgGTmHp0ntzYe3xRKT0Ud3t5a3Q';

/**
 * Subscribe to Web Push notifications.
 * Safe to call multiple times — upserts the subscription in Supabase.
 *
 * @param {object} sb — Supabase client instance
 * @param {string} userType — 'admin' or 'driver'
 * @param {string} userId — Supabase user/driver ID
 * @param {string} lang — 'en' or 'es'
 * @param {function} showToast — toast function (message, type)
 */
export async function subscribeToPush(sb, userType, userId, lang, showToast) {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    _log('Push not supported in this browser');
    return;
  }
  if (!sb) return;

  try {
    // Wait for SW — 15 seconds (iOS PWA can be slow on first load)
    const reg = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise((_, reject) => setTimeout(() => reject(new Error('SW ready timeout (15s)')), 15000))
    ]);

    _log('Service Worker ready, checking push subscription...');

    // Request notification permission first
    if (Notification.permission === 'default') {
      const perm = await Notification.requestPermission();
      _log('Notification permission:', perm);
      if (perm !== 'granted') {
        console.warn('Notification permission denied');
        return;
      }
    } else if (Notification.permission === 'denied') {
      console.warn('Notifications are blocked in browser settings');
      return;
    }

    // Convert VAPID key
    const urlBase64 = VAPID_PUBLIC_KEY;
    const padding = '='.repeat((4 - urlBase64.length % 4) % 4);
    const base64 = (urlBase64 + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData = atob(base64);
    const applicationServerKey = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; i++) applicationServerKey[i] = rawData.charCodeAt(i);

    // Check existing subscription
    let sub = await reg.pushManager.getSubscription();

    if (sub) {
      // Verify the existing subscription matches our current VAPID key
      try {
        const existingKey = sub.options?.applicationServerKey;
        if (existingKey) {
          const existingKeyArray = new Uint8Array(existingKey);
          const keysMatch = existingKeyArray.length === applicationServerKey.length &&
            existingKeyArray.every((val, i) => val === applicationServerKey[i]);
          if (!keysMatch) {
            console.warn('VAPID key mismatch — unsubscribing stale subscription');
            await sub.unsubscribe();
            sub = null;
          }
        }
      } catch (keyCheckErr) {
        console.warn('Could not verify existing sub key, re-subscribing:', keyCheckErr);
        try { await sub.unsubscribe(); } catch (_) {}
        sub = null;
      }
    }

    if (!sub) {
      try {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey
        });
        _log('Push subscription created');
      } catch (subErr) {
        // If subscribe fails (e.g., stale registration), try unsubscribe + retry once
        console.warn('Subscribe failed, attempting cleanup + retry:', subErr.message);
        const oldSub = await reg.pushManager.getSubscription();
        if (oldSub) {
          await oldSub.unsubscribe();
          _log('Unsubscribed stale registration');
        }
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey
        });
        _log('Push subscription created (retry succeeded)');
      }
    } else {
      _log('Existing push subscription found (VAPID key verified)');
    }

    // Save the sign-up through the database's own function (R3.3): it checks the phone belongs to the person signed in
    const subJson = sub.toJSON();
    const { error } = await sb.rpc('save_push_subscription', {
      p_user_type: userType,
      p_user_id: String(userId),
      p_endpoint: subJson.endpoint,
      p_p256dh: subJson.keys.p256dh,
      p_auth: subJson.keys.auth
    });

    if (error) {
      console.error('Push sub save error:', error);
      if (showToast) showToast(lang === 'es' ? 'Error guardando notificaciones push' : 'Error saving push notification subscription', 'error');
    } else {
      _log('✅ Push subscription saved for', userType, userId);
    }
  } catch (e) {
    console.error('Push subscription failed:', e.message || e);
    if (showToast) showToast(lang === 'es' ? 'Error configurando notificaciones' : 'Error setting up notifications — please reload', 'error');
  }
}

/**
 * Unsubscribe from Web Push and clean up Supabase record.
 *
 * @param {object} sb — Supabase client instance
 * @param {string} userType — 'admin' or 'driver'
 * @param {string} userId — Supabase user/driver ID
 */
export async function unsubscribeFromPush(sb, userType, userId) {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;

  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      const { error } = await sb.rpc('remove_push_subscription', {
        p_user_type: userType, p_user_id: String(userId), p_endpoint: sub.endpoint
      });
      if (error) console.warn('Push sign-up removal:', error.message);
      await sub.unsubscribe();
      _log('Push subscription cleaned up for', userType, userId);
    }
  } catch (e) {
    console.warn('Push unsubscribe error:', e);
  }
}

/**
 * Tell the admins a staff member edited a driver's order (the push function's "Order Edited").
 * Sent with the staff member's own sign-in token: since R3.4 the push function takes only the database's own calls
 * and, for this one notice, a staff or admin token; it reads the order's driver itself.
 *
 * @param {string} token — the caller's Clerk token (template "supabase")
 * @param {object} record — { order_id, edited_by }
 */
export async function notifyStaffEdit(token, record) {
  const SUPABASE_URL = 'https://db.ceciliabakery.com';
  const SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImR5a3p0cGhwdG55dGJpaHBhdnBhIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzM4OTY4NzksImV4cCI6MjA4OTQ3Mjg3OX0.jinnkmJj5tjYmMXPEx0FsbE8qHKU2j6kvv5HyczWr4w';
  if (!token) throw new Error('Not signed in');
  const res = await fetch(SUPABASE_URL + '/functions/v1/send-push-notification', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + token },
    body: JSON.stringify({ type: 'UPDATE', table: 'driver_order_items', record })
  });
  if (!res.ok) throw new Error('Push function answered ' + res.status);
  _log('Push notification result:', await res.json().catch(() => null));
}

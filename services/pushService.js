// services/pushService.js
// Notifications push sur le téléphone (Web Push : Android/Chrome, iPhone avec
// le site ajouté à l'écran d'accueil, ordinateurs). Aucune application à installer.
//
// Clés à générer UNE fois :  npx web-push generate-vapid-keys
// puis dans le .env du backend : VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT=mailto:contact@...
const supabase = require('../config/supabase');

let webpush = null;
let configured = false;

function getWebPush() {
  if (configured) return webpush;
  const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY } = process.env;
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return null;
  try {
    webpush = require('web-push');
    webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:contact@academiedelagrace.org', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    configured = true;
    return webpush;
  } catch (err) {
    console.error('Notifications push indisponibles:', err.message);
    return null;
  }
}

const isEnabled = () => Boolean(getWebPush());

async function saveSubscription(user, subscription, userAgent) {
  const endpoint = subscription?.endpoint;
  const p256dh = subscription?.keys?.p256dh;
  const auth = subscription?.keys?.auth;
  if (typeof endpoint !== 'string' || !/^https:\/\//.test(endpoint) || endpoint.length > 1000 || !p256dh || !auth) {
    throw Object.assign(new Error('Abonnement invalide'), { status: 400 });
  }
  const { error } = await supabase.from('push_subscriptions').upsert(
    {
      endpoint,
      user_id: user.id,
      user_role: user.role,
      p256dh: String(p256dh).slice(0, 200),
      auth: String(auth).slice(0, 100),
      user_agent: userAgent ? String(userAgent).slice(0, 300) : null,
      last_seen_at: new Date().toISOString(),
    },
    { onConflict: 'endpoint' }
  );
  if (error) throw error;
}

async function removeSubscription(userId, endpoint) {
  await supabase.from('push_subscriptions').delete().eq('endpoint', endpoint).eq('user_id', userId);
}

// Envoi à une liste d'utilisateurs, 20 envois en parallèle au maximum
async function sendToUsers(userIds, payload) {
  const wp = getWebPush();
  if (!wp || !userIds.length) return { sent: 0 };
  const ids = [...new Set(userIds)];
  let subs = [];
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await supabase
      .from('push_subscriptions')
      .select('endpoint, p256dh, auth, user_id')
      .in('user_id', ids.slice(i, i + 200));
    if (error) throw error;
    subs = subs.concat(data || []);
  }

  const body = JSON.stringify({
    title: String(payload.title || 'Académie de la Grâce').slice(0, 120),
    body: String(payload.body || '').slice(0, 300),
    url: payload.url || '/dashboard/student',
    tag: payload.tag || undefined,
  });

  let sent = 0;
  const expired = [];
  let index = 0;
  async function worker() {
    while (index < subs.length) {
      const s = subs[index++];
      try {
        await wp.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, body, { TTL: 24 * 3600, urgency: payload.urgency || 'normal' });
        sent += 1;
      } catch (err) {
        if (err.statusCode === 404 || err.statusCode === 410) expired.push(s.endpoint); // abonnement supprimé par le téléphone
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(20, subs.length) }, worker));

  for (let i = 0; i < expired.length; i += 100) {
    await supabase.from('push_subscriptions').delete().in('endpoint', expired.slice(i, i + 100));
  }
  return { sent, expired: expired.length, subscriptions: subs.length };
}

// Appelé à chaque création de notification : regroupe par contenu identique
function pushForNotifications(rows) {
  if (!isEnabled() || !rows?.length) return;
  const groups = new Map();
  for (const n of rows) {
    if (!n?.user_id) continue;
    const key = `${n.title}|${n.message}|${n.link || ''}`;
    if (!groups.has(key)) groups.set(key, { title: n.title, body: n.message, url: n.link || null, users: [] });
    groups.get(key).users.push(n.user_id);
  }
  for (const g of groups.values()) {
    sendToUsers(g.users, { title: g.title, body: g.body, url: g.url || undefined }).catch((err) =>
      console.error('Envoi push échoué:', err.message)
    );
  }
}

module.exports = { isEnabled, saveSubscription, removeSubscription, sendToUsers, pushForNotifications };

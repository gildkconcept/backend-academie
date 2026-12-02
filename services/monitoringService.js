// services/monitoringService.js
// Centre de surveillance technique (superadmin).
const os = require('os');
const supabase = require('../config/supabase');
const metrics = require('../utils/metrics');

const INSTANCE = `${os.hostname()}#${process.env.NODE_APP_INSTANCE ?? process.pid}`;
const START_TIME = Date.now();

// ---------------------------------------------------------------------------
// Événements techniques (regroupés, et limités pour éviter d'inonder la base)
// ---------------------------------------------------------------------------
const SECRET_PATTERNS = [
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWT
  /(password|mot de passe|token|secret|apikey|api_key)\s*[:=]\s*\S+/gi,
  /sk-[A-Za-z0-9_-]{10,}/g,
];

function scrub(text) {
  let out = String(text ?? '');
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[masqué]');
  return out.slice(0, 500);
}

const pending = [];
const recentKeys = new Map(); // limite : 5 événements identiques par minute
let flushTimer = null;

function recordEvent({ type, severity = 'error', service = null, message = '', details = null }) {
  const key = `${type}|${service}|${String(message).slice(0, 80)}`;
  const now = Date.now();
  const entry = recentKeys.get(key);
  if (entry && now - entry.since < 60_000) {
    entry.count += 1;
    if (entry.count > 5) return;
  } else {
    recentKeys.set(key, { since: now, count: 1 });
    if (recentKeys.size > 1000) recentKeys.clear();
  }
  pending.push({
    type,
    severity,
    service: service ? String(service).slice(0, 120) : null,
    message: scrub(message),
    details: details ? JSON.parse(scrub(JSON.stringify(details))) : null,
  });
  if (!flushTimer) flushTimer = setTimeout(flushEvents, 3000);
}

function flushEvents() {
  flushTimer = null;
  if (!pending.length) return;
  const rows = pending.splice(0, pending.length);
  supabase.from('system_events').insert(rows).then(({ error }) => {
    if (error && error.code !== '42P01' && error.code !== 'PGRST205') {
      console.error('Événements techniques non enregistrés:', error.message);
    }
  });
}

// ---------------------------------------------------------------------------
// Chaque processus envoie ses mesures toutes les minutes
// ---------------------------------------------------------------------------
let reporterStarted = false;
function startProcessReporter() {
  if (reporterStarted) return;
  reporterStarted = true;
  setInterval(async () => {
    const snap = metrics.snapshot();
    const { error } = await supabase.from('metrics_snapshots').insert({
      instance: INSTANCE,
      requests: snap.requests,
      avg_ms: snap.avgMs,
      status_4xx: snap.status4xx,
      status_5xx: snap.status5xx,
      auth_failures: snap.authFailures,
      memory_mb: Math.round(process.memoryUsage().rss / 1048576),
      details: { routes: snap.routes, windowStartedAt: snap.windowStartedAt, slow: snap.slow },
    });
    if (error && error.code !== '42P01' && error.code !== 'PGRST205') {
      console.error('Mesures non enregistrées:', error.message);
    }
  }, 60_000).unref();
}

// ---------------------------------------------------------------------------
// Sonde (tâche health_probe, une fois par minute)
// ---------------------------------------------------------------------------
async function timed(fn) {
  const start = Date.now();
  try {
    await fn();
    return { ok: true, ms: Date.now() - start };
  } catch (err) {
    return { ok: false, ms: Date.now() - start, error: scrub(err?.message || err) };
  }
}

async function checkServices() {
  const db = await timed(async () => {
    const { error } = await supabase.from('students').select('id', { head: true, count: 'planned' }).limit(1);
    if (error) throw error;
  });
  const storage = await timed(async () => {
    const { error } = await supabase.storage.listBuckets();
    if (error) throw error;
  });
  const services = [
    { name: 'Backend (API)', ok: true, ms: 0 },
    { name: 'Base de données Supabase', ...db },
    { name: 'Stockage Supabase (photos, documents)', ...storage },
    { name: 'Notifications push', ok: Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY), configured: Boolean(process.env.VAPID_PUBLIC_KEY) },
    { name: 'Assistant IA (Gemini ou Claude)', ok: Boolean(process.env.GEMINI_API_KEY || process.env.ANTHROPIC_API_KEY), configured: Boolean(process.env.GEMINI_API_KEY || process.env.ANTHROPIC_API_KEY) },
  ];
  return { db, storage, services };
}

async function notifyOnce(kind, title, message) {
  // Une alerte du même type au maximum toutes les 30 minutes
  const since = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const { data } = await supabase
    .from('system_events')
    .select('id')
    .eq('type', `alert_sent:${kind}`)
    .gte('created_at', since)
    .limit(1);
  if (data && data.length) return;
  await supabase.from('system_events').insert({ type: `alert_sent:${kind}`, severity: 'warning', message: title });
  await require('./notifyService').notifySuperadmins({ title, message, type: 'system', link: '/dashboard/superadmin/monitoring' });
}

async function probe() {
  const { db, storage } = await checkServices();
  const settings = await require('../utils/settings').get('monitoring').catch(() => ({ errorThreshold5min: 20 }));

  if (!db.ok) {
    recordEvent({ type: 'db_down', severity: 'critical', service: 'supabase', message: db.error });
    try {
      await notifyOnce('db_down', 'Base de données inaccessible', `La base Supabase ne répond plus (${db.error}).`);
    } catch { /* la base est justement indisponible */ }
    return { db: false };
  }
  if (!storage.ok) recordEvent({ type: 'service_down', severity: 'error', service: 'storage', message: storage.error });

  await supabase.from('metrics_snapshots').insert({
    instance: `${INSTANCE}:probe`,
    db_ok: db.ok,
    db_ms: db.ms,
    storage_ok: storage.ok,
  });

  // Accumulation d'erreurs serveur sur 5 minutes (tous processus confondus)
  const since = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const { count: errors5 } = await supabase
    .from('system_events')
    .select('id', { count: 'exact', head: true })
    .eq('type', 'server_error')
    .gte('created_at', since);
  if ((errors5 || 0) >= (settings.errorThreshold5min || 20)) {
    recordEvent({ type: 'error_spike', severity: 'critical', service: 'api', message: `${errors5} erreurs serveur en 5 minutes` });
    await notifyOnce('error_spike', 'Nombreuses erreurs serveur', `${errors5} erreurs serveur en 5 minutes. Consultez le centre de surveillance.`);
  }

  // Tâches automatiques en échec répété
  const { data: jobs } = await supabase.from('job_runs').select('job, status, error, details').eq('run_key', 'last');
  for (const j of jobs || []) {
    if ((j.details?.consecutiveFailures || 0) >= 3) {
      await notifyOnce(`job:${j.job}`, 'Tâche automatique en échec', `La tâche « ${j.job} » échoue de façon répétée : ${j.error || 'erreur inconnue'}`);
    }
  }
  return { db: true, dbMs: db.ms };
}

// ---------------------------------------------------------------------------
// Tableau de bord
// ---------------------------------------------------------------------------
async function overview() {
  const { services } = await checkServices();
  const since15 = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const since24h = new Date(Date.now() - 24 * 3600 * 1000).toISOString();

  const [{ data: snaps }, { data: events }, { data: jobs }, { count: errors24h }] = await Promise.all([
    supabase.from('metrics_snapshots').select('*').gte('created_at', since15).order('created_at', { ascending: false }).limit(200),
    supabase.from('system_events').select('*').not('type', 'like', 'alert_sent:%').order('created_at', { ascending: false }).limit(50),
    supabase.from('job_runs').select('*').eq('run_key', 'last'),
    supabase.from('system_events').select('id', { count: 'exact', head: true }).in('type', ['server_error', 'job_failure', 'db_down', 'service_down']).gte('created_at', since24h),
  ]);

  const traffic = (snaps || []).filter((s) => s.requests !== null);
  const requests = traffic.reduce((a, s) => a + (s.requests || 0), 0);
  const weighted = traffic.reduce((a, s) => a + (s.requests || 0) * (s.avg_ms || 0), 0);
  const status5xx = traffic.reduce((a, s) => a + (s.status_5xx || 0), 0);
  const status4xx = traffic.reduce((a, s) => a + (s.status_4xx || 0), 0);
  const authFailures = traffic.reduce((a, s) => a + (s.auth_failures || 0), 0);
  const instances = [...new Set(traffic.map((s) => s.instance))];

  const down = services.filter((s) => s.configured !== false && !s.ok);
  const failingJobs = (jobs || []).filter((j) => (j.details?.consecutiveFailures || 0) > 0);
  const overall = down.some((s) => /Base de données/.test(s.name)) ? 'down' : down.length || failingJobs.length || status5xx > 20 ? 'degraded' : 'ok';

  // Série minute par minute (15 dernières minutes)
  const byMinute = new Map();
  for (const s of traffic) {
    const k = s.created_at.slice(0, 16);
    const m = byMinute.get(k) || { minute: k, requests: 0, weighted: 0, errors: 0 };
    m.requests += s.requests || 0;
    m.weighted += (s.requests || 0) * (s.avg_ms || 0);
    m.errors += s.status_5xx || 0;
    byMinute.set(k, m);
  }

  return {
    overall,
    instance: INSTANCE,
    uptimeSeconds: Math.round((Date.now() - START_TIME) / 1000),
    services,
    last15min: {
      requests,
      avgMs: requests ? Math.round(weighted / requests) : 0,
      status4xx,
      status5xx,
      authFailures,
      processes: instances.length,
    },
    errors24h: errors24h || 0,
    series: [...byMinute.values()]
      .map((m) => ({ minute: m.minute, requests: m.requests, avgMs: m.requests ? Math.round(m.weighted / m.requests) : 0, errors: m.errors }))
      .sort((a, b) => a.minute.localeCompare(b.minute)),
    slowRoutes: metrics.snapshot().routes,
    jobs: (jobs || []).map((j) => ({
      job: j.job,
      status: j.status,
      lastRunAt: j.started_at,
      lastSuccessAt: j.details?.lastSuccessAt || null,
      consecutiveFailures: j.details?.consecutiveFailures || 0,
      everyMinutes: j.details?.everyMs ? Math.round(j.details.everyMs / 60000) : null,
      error: j.error,
    })),
    events: events || [],
  };
}

async function listEvents({ type, severity, page = 1, pageSize = 50 }) {
  let q = supabase.from('system_events').select('*', { count: 'exact' }).not('type', 'like', 'alert_sent:%').order('created_at', { ascending: false });
  if (type) q = q.eq('type', type);
  if (severity) q = q.eq('severity', severity);
  const size = Math.min(Math.max(parseInt(pageSize, 10) || 50, 1), 200);
  const p = Math.max(parseInt(page, 10) || 1, 1);
  const { data, error, count } = await q.range((p - 1) * size, p * size - 1);
  if (error) throw error;
  return { items: data || [], total: count || 0, page: p, pageSize: size };
}

async function cleanup() {
  const d90 = new Date(Date.now() - 90 * 86400000).toISOString();
  const d30 = new Date(Date.now() - 30 * 86400000).toISOString();
  await supabase.from('system_events').delete().lt('created_at', d90);
  await supabase.from('metrics_snapshots').delete().lt('created_at', d30);
  await supabase.from('job_runs').delete().lt('started_at', d90).neq('run_key', 'last');
  await supabase.from('online_users').delete().eq('is_online', false).lt('last_seen', d90);
  return { ok: true };
}

module.exports = { recordEvent, startProcessReporter, probe, overview, listEvents, cleanup, checkServices };

// utils/metrics.js
// Mesures en mémoire (par processus) : temps de réponse, erreurs HTTP, échecs
// de connexion. Elles sont remontées en base toutes les minutes par la tâche
// health_probe, ce qui donne une vue d'ensemble même avec plusieurs processus.
const WINDOW_MS = 5 * 60 * 1000;

let current = newBucket();
let previous = null;

function newBucket() {
  return { since: Date.now(), count: 0, totalMs: 0, slow: 0, status4xx: 0, status5xx: 0, authFailures: 0, byRoute: new Map() };
}

function routeKey(req) {
  // /api/students/1234-... -> /api/students/:id (évite d'enregistrer des identifiants)
  return `${req.method} ${(req.baseUrl || '') + (req.route?.path || req.path || '')}`
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
    .replace(/\/\d+(?=\/|$)/g, '/:n')
    .slice(0, 120);
}

function rotate() {
  if (Date.now() - current.since >= WINDOW_MS) {
    previous = current;
    current = newBucket();
  }
}

function middleware(req, res, next) {
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    rotate();
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    current.count += 1;
    current.totalMs += ms;
    if (ms > 3000) current.slow += 1;
    if (res.statusCode >= 500) current.status5xx += 1;
    else if (res.statusCode >= 400) current.status4xx += 1;
    if (res.statusCode === 401 && /\/api\/auth\/login/.test(req.originalUrl || '')) current.authFailures += 1;
    const key = routeKey(req);
    const r = current.byRoute.get(key) || { count: 0, totalMs: 0, errors: 0 };
    r.count += 1;
    r.totalMs += ms;
    if (res.statusCode >= 500) r.errors += 1;
    if (current.byRoute.size < 300 || current.byRoute.has(key)) current.byRoute.set(key, r);
  });
  next();
}

function recordError(req, err) {
  try {
    require('../services/monitoringService').recordEvent({
      type: 'server_error',
      severity: 'error',
      service: routeKey(req),
      message: String(err?.message || err).slice(0, 300),
      details: { code: err?.code || null },
    });
  } catch { /* jamais bloquant */ }
}

function snapshot() {
  rotate();
  const b = current;
  const routes = [...b.byRoute.entries()]
    .map(([route, r]) => ({ route, count: r.count, avgMs: Math.round(r.totalMs / r.count), errors: r.errors }))
    .sort((a, z) => z.avgMs * z.count - a.avgMs * a.count)
    .slice(0, 15);
  return {
    windowStartedAt: new Date(b.since).toISOString(),
    requests: b.count,
    avgMs: b.count ? Math.round(b.totalMs / b.count) : 0,
    slow: b.slow,
    status4xx: b.status4xx,
    status5xx: b.status5xx,
    authFailures: b.authFailures,
    routes,
    previous: previous
      ? { requests: previous.count, avgMs: previous.count ? Math.round(previous.totalMs / previous.count) : 0, status5xx: previous.status5xx }
      : null,
  };
}

module.exports = { middleware, recordError, snapshot };

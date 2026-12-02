// services/auditService.js
// Journal des modifications : « qui a modifié quoi, et quand ».
//  - auditMiddleware : enregistre automatiquement toute modification réussie
//    faite par un administrateur (et les changements de profil des étudiants) ;
//  - logAudit : enregistrement explicite et détaillé depuis un service.
// Les écritures sont regroupées (toutes les 2 s) pour ne pas ralentir les requêtes.
const supabase = require('../config/supabase');

const SENSITIVE = /pass|token|secret|code|recovery|authorization|cookie|key|p256dh|auth/i;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

// Routes trop fréquentes ou sans intérêt pour le journal
const IGNORED = [
  /^\/api\/live\//,
  /^\/api\/chat\//,
  /^\/api\/notifications\//,
  /^\/api\/push\//,
  /^\/api\/assistant\//,
  /^\/api\/auth\//,
  /^\/api\/quizzes\/[^/]+\/submit/,
  /^\/api\/documents\/[^/]+\/(view|download)/,
];

const buffer = [];
let timer = null;

function sanitize(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return value.length > 200 ? `${value.slice(0, 200)}…` : value;
  if (typeof value !== 'object') return value;
  if (depth > 2) return '[…]';
  if (Array.isArray(value)) {
    const items = value.slice(0, 20).map((v) => sanitize(v, depth + 1));
    return value.length > 20 ? [...items, `… +${value.length - 20}`] : items;
  }
  const out = {};
  for (const [k, v] of Object.entries(value).slice(0, 40)) {
    out[k] = SENSITIVE.test(k) ? '[masqué]' : sanitize(v, depth + 1);
  }
  return out;
}

function flush() {
  timer = null;
  if (!buffer.length) return;
  const rows = buffer.splice(0, buffer.length);
  supabase
    .from('audit_log')
    .insert(rows)
    .then(({ error }) => {
      if (error && error.code !== '42P01' && error.code !== 'PGRST205') {
        console.error('Journal des modifications non enregistré:', error.message);
      }
    });
}

function enqueue(row) {
  buffer.push(row);
  if (buffer.length >= 50) flush();
  else if (!timer) timer = setTimeout(flush, 2000);
}

function logAudit({ actor, action, entity = null, entityId = null, summary = null, changes = null, method = null, path = null, status = null }) {
  enqueue({
    actor_id: actor?.id && UUID_RE.test(actor.id) ? actor.id : null,
    actor_role: actor?.role || null,
    actor_name: actor?.name || actor?.username || null,
    action,
    entity,
    entity_id: entityId ? String(entityId) : null,
    method,
    path,
    status,
    summary: summary ? String(summary).slice(0, 300) : null,
    changes: changes ? sanitize(changes) : null,
  });
}

function describe(req) {
  const path = (req.originalUrl || '').split('?')[0];
  const parts = path.replace(/^\/api\//, '').split('/').filter(Boolean);
  const entity = (parts[0] || 'inconnu').replace(/s$/, '');
  const idMatch = path.match(UUID_RE);
  const verb = { POST: 'create', PUT: 'update', PATCH: 'update', DELETE: 'delete' }[req.method] || req.method.toLowerCase();
  const tail = parts.filter((p) => !UUID_RE.test(p)).slice(1).join('.');
  return {
    path: path.replace(new RegExp(UUID_RE.source, 'gi'), ':id'),
    entity,
    entityId: idMatch ? idMatch[0] : null,
    action: `${entity}.${tail || verb}`,
  };
}

function auditMiddleware(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const path = (req.originalUrl || '').split('?')[0];
  if (IGNORED.some((re) => re.test(path))) return next();

  res.on('finish', () => {
    if (res.statusCode >= 400 || !req.user) return;
    const isAdmin = req.user.role === 'superadmin' || req.user.role === 'service_manager';
    const isOwnProfile = path.startsWith('/api/profile');
    if (!isAdmin && !isOwnProfile) return;
    const d = describe(req);
    logAudit({
      actor: req.user,
      action: d.action,
      entity: d.entity,
      entityId: d.entityId,
      method: req.method,
      path: d.path,
      status: res.statusCode,
      changes: req.body && typeof req.body === 'object' && Object.keys(req.body).length ? req.body : null,
    });
  });
  next();
}

async function listAudit({ entity, entityId, actorId, from, to, search, page = 1, pageSize = 50 }) {
  let q = supabase.from('audit_log').select('*', { count: 'exact' }).order('created_at', { ascending: false });
  if (entity) q = q.eq('entity', entity);
  if (entityId) q = q.eq('entity_id', entityId);
  if (actorId) q = q.eq('actor_id', actorId);
  if (from) q = q.gte('created_at', from);
  if (to) q = q.lte('created_at', `${to}T23:59:59.999Z`);
  if (search) q = q.or(`action.ilike.%${String(search).replace(/[%,()]/g, '')}%,actor_name.ilike.%${String(search).replace(/[%,()]/g, '')}%`);
  const size = Math.min(Math.max(parseInt(pageSize, 10) || 50, 1), 200);
  const p = Math.max(parseInt(page, 10) || 1, 1);
  const { data, error, count } = await q.range((p - 1) * size, p * size - 1);
  if (error) throw error;
  return { items: data || [], total: count || 0, page: p, pageSize: size };
}

process.on('beforeExit', flush);

module.exports = { auditMiddleware, logAudit, listAudit, sanitize, flush };

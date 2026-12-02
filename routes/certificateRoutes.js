// routes/certificateRoutes.js — /api/certificates
const express = require('express');
const router = express.Router();
const { roleMiddleware } = require('../middleware/auth');
const svc = require('../services/certificateService');

const handle = (fn, label) => async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await fn(req));
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message, ...(error.criteria ? { criteria: error.criteria } : {}) });
    console.error(`Erreur ${label}:`, error.message || error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
};

// Étudiant : ses certificats, et le détail (avec QR) d'un certificat délivré
router.get('/me', roleMiddleware('student'), handle((req) => svc.mine(req.user.id), 'certificates.me'));
router.get('/:id', roleMiddleware('student', 'superadmin'), handle((req) => svc.get(req.params.id, req.user), 'certificates.get'));

// Administration
router.use(roleMiddleware('superadmin'));
router.get('/', handle((req) => svc.list(req.query), 'certificates.list'));
router.get('/criteria/:studentId', handle(async (req) => {
  const level = req.query.level !== undefined ? parseInt(req.query.level, 10) : null;
  const { data: s } = await require('../config/supabase').from('students').select('level').eq('id', req.params.studentId).maybeSingle();
  if (!s) throw Object.assign(new Error('Étudiant introuvable'), { status: 404 });
  return svc.evaluateCriteria(req.params.studentId, Number.isFinite(level) ? level : s.level);
}, 'certificates.criteria'));
router.post('/', handle((req) => svc.create(req.body?.studentId, req.body || {}, req.user), 'certificates.create'));
router.post('/:id/approve', handle((req) => svc.approve(req.params.id, req.user), 'certificates.approve'));
router.post('/:id/reject', handle((req) => svc.reject(req.params.id, req.body?.reason, req.user), 'certificates.reject'));
router.post('/:id/revoke', handle((req) => svc.revoke(req.params.id, req.body?.reason, req.user), 'certificates.revoke'));

module.exports = router;

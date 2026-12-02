// routes/alertRoutes.js — /api/alerts (superadmin)
const express = require('express');
const router = express.Router();
const { roleMiddleware } = require('../middleware/auth');
const alertService = require('../services/alertService');

router.use(roleMiddleware('superadmin'));

const handle = (fn, label) => async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await fn(req));
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    console.error(`Erreur ${label}:`, error.message || error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
};

const id = (req) => {
  const n = parseInt(req.params.id, 10);
  if (!Number.isFinite(n) || n <= 0) throw Object.assign(new Error('Alerte invalide'), { status: 400 });
  return n;
};

router.get('/', handle((req) => alertService.listAlerts(req.query), 'alerts.list'));
router.post('/run', handle((req) => alertService.runDetection({ trigger: 'manual', actor: req.user }), 'alerts.run'));
router.get('/:id', handle((req) => alertService.getAlert(id(req)), 'alerts.get'));
router.patch('/:id', handle((req) => alertService.updateStatus(id(req), req.body?.status, req.user), 'alerts.status'));
router.post('/:id/notes', handle((req) => alertService.addNote(id(req), req.body?.note, req.user), 'alerts.note'));

module.exports = router;

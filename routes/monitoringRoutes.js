// routes/monitoringRoutes.js — /api/monitoring (superadmin) : surveillance + journal des modifications
const express = require('express');
const router = express.Router();
const { roleMiddleware } = require('../middleware/auth');
const monitoring = require('../services/monitoringService');
const { listAudit } = require('../services/auditService');
const supabase = require('../config/supabase');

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

router.get('/overview', handle(() => monitoring.overview(), 'monitoring.overview'));
router.get('/events', handle((req) => monitoring.listEvents(req.query), 'monitoring.events'));
router.get('/audit', handle((req) => listAudit(req.query), 'monitoring.audit'));
router.get('/backups', handle(async () => {
  const { data } = await supabase.from('system_events').select('created_at, severity, message, details').eq('type', 'backup').order('created_at', { ascending: false }).limit(30);
  return { items: data || [] };
}, 'monitoring.backups'));

module.exports = router;

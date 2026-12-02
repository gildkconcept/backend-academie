// routes/taughtCourseRoutes.js — /api/taught-courses  (Pédagogie → Cours dispensés)
const express = require('express');
const router = express.Router();
const { roleMiddleware } = require('../middleware/auth');
const svc = require('../services/taughtCourseService');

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

// Espace étudiant
router.get('/me', roleMiddleware('student'), handle((req) => svc.forStudent(req.user.id, req.query), 'courses.me'));

// Administration
router.use(roleMiddleware('superadmin'));
router.get('/', handle((req) => svc.list(req.query), 'courses.list'));
router.get('/suggestions', handle((req) => svc.suggestions(req.query.search), 'courses.suggestions'));
router.post('/', handle((req) => svc.create(req.body || {}, req.user), 'courses.create'));
router.put('/:id', handle((req) => svc.update(req.params.id, req.body || {}, req.user), 'courses.update'));
router.delete('/:id', handle((req) => svc.remove(req.params.id, req.user), 'courses.delete'));

module.exports = router;

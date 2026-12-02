// routes/dossierRoutes.js — /api/dossiers
const express = require('express');
const router = express.Router();
const { roleMiddleware } = require('../middleware/auth');
const dossierService = require('../services/dossierService');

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

// GET /api/dossiers/me — l'étudiant connecté consulte SON dossier
router.get('/me', roleMiddleware('student'), handle((req) => dossierService.getDossier(req.user.id, req.user), 'dossier.me'));

// GET /api/dossiers?search=&serviceId=&level=&difficulty=true&page= (superadmin)
router.get('/', roleMiddleware('superadmin'), handle((req) => dossierService.searchDossiers(req.query), 'dossier.search'));

// GET /api/dossiers/:studentId (superadmin, ou l'étudiant lui-même)
router.get('/:studentId', roleMiddleware('superadmin', 'student'), handle((req) => dossierService.getDossier(req.params.studentId, req.user), 'dossier.get'));

module.exports = router;

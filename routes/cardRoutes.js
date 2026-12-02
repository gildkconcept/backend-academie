// routes/cardRoutes.js
// Routes PRIVÉES (après authMiddleware) : /api/cards/...
// Les responsables de service ne gèrent pas les cartes pour l'instant (décision du 2026-12-01).
const express = require('express');
const router = express.Router();
const { roleMiddleware } = require('../middleware/auth');
const cardService = require('../services/cardService');

const handleError = (res, error, label) => {
  if (error instanceof cardService.CardError) {
    return res.status(error.status).json({ error: error.message });
  }
  console.error(`Erreur ${label}:`, error.message || error);
  res.status(500).json({ error: 'Erreur serveur' });
};

const noStore = (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
};

// GET /api/cards/me — la carte de l'étudiant connecté (et seulement la sienne)
router.get('/me', noStore, roleMiddleware('student'), async (req, res) => {
  try {
    res.json(await cardService.getMyCard(req.user.id));
  } catch (error) {
    handleError(res, error, 'getMyCard');
  }
});

// ---- Administration (superadmin) ----
router.use(roleMiddleware('superadmin'));

// GET /api/cards?search=&status=&serviceId=&level=&page=
router.get('/', noStore, async (req, res) => {
  try {
    res.json(await cardService.listCards(req.query));
  } catch (error) {
    handleError(res, error, 'listCards');
  }
});

// GET /api/cards/:studentId — carte, QR et historique des opérations
router.get('/:studentId', noStore, async (req, res) => {
  try {
    res.json(await cardService.getCardAdmin(req.params.studentId));
  } catch (error) {
    handleError(res, error, 'getCardAdmin');
  }
});

const action = (fn, label) => async (req, res) => {
  try {
    const result = await fn(req.params.studentId, { reason: req.body?.reason, actor: req.user });
    const { token, ...safe } = result; // le jeton n'est jamais renvoyé ici
    res.json({ success: true, ...safe });
  } catch (error) {
    handleError(res, error, label);
  }
};

router.post('/:studentId/suspend', action(cardService.suspendCard, 'suspendCard'));
router.post('/:studentId/reactivate', action(cardService.reactivateCard, 'reactivateCard'));
router.post('/:studentId/revoke', action(cardService.revokeCard, 'revokeCard'));
router.post('/:studentId/renew', action(cardService.renewCard, 'renewCard'));

module.exports = router;

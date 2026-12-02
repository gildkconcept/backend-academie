// routes/assistantRoutes.js — /api/assistant  (assistant pédagogique IA, phase 8)
const express = require('express');
const router = express.Router();
const { rateLimit } = require('express-rate-limit');
const { roleMiddleware } = require('../middleware/auth');
const svc = require('../services/assistantService');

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

// Pas plus de 6 questions par minute et par étudiant (en plus de la limite par jour)
const askLimiter = rateLimit({
  windowMs: 60_000,
  max: 6,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => `assistant:${req.user.id}`,
  message: { error: 'Trop de questions en peu de temps. Patientez une minute.' },
  validate: { keyGeneratorIpFallback: false },
});

// Espace étudiant
router.get('/status', roleMiddleware('student'), handle((req) => svc.status(req.user.id), 'assistant.status'));
router.get('/conversations', roleMiddleware('student'), handle((req) => svc.listConversations(req.user.id), 'assistant.conversations'));
router.get('/conversations/:id', roleMiddleware('student'), handle((req) => svc.getConversation(req.user.id, req.params.id), 'assistant.conversation'));
router.delete('/conversations/:id', roleMiddleware('student'), handle((req) => svc.deleteConversation(req.user.id, req.params.id), 'assistant.conversation.delete'));
router.post('/ask', roleMiddleware('student'), askLimiter, handle((req) => svc.ask(req.user.id, req.body || {}), 'assistant.ask'));

// Administration (sources autorisées, consommation)
router.use(roleMiddleware('superadmin'));
router.get('/usage', handle((req) => svc.usage(req.query), 'assistant.usage'));
router.get('/sources', handle(() => svc.listSources(), 'assistant.sources'));
router.get('/sources/:id', handle((req) => svc.getSource(req.params.id), 'assistant.source'));
router.post('/sources', handle((req) => svc.createSource(req.body || {}, req.user), 'assistant.source.create'));
router.put('/sources/:id', handle((req) => svc.updateSource(req.params.id, req.body || {}, req.user), 'assistant.source.update'));
router.post('/sources/:id/reindex', handle((req) => svc.reindexSource(req.params.id, req.user), 'assistant.source.reindex'));
router.delete('/sources/:id', handle((req) => svc.deleteSource(req.params.id, req.user), 'assistant.source.delete'));

module.exports = router;

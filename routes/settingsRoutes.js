// routes/settingsRoutes.js — /api/settings (superadmin) : seuils d'alerte, certificats, IA...
const express = require('express');
const router = express.Router();
const { roleMiddleware } = require('../middleware/auth');
const settings = require('../utils/settings');

router.use(roleMiddleware('superadmin'));

router.get('/', async (req, res) => {
  try {
    res.json({ settings: await settings.loadAll(), defaults: settings.DEFAULTS });
  } catch (error) {
    console.error('Erreur settings.get:', error.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.put('/:section', async (req, res) => {
  try {
    const value = await settings.set(req.params.section, req.body || {}, req.user.id);
    res.json({ success: true, section: req.params.section, value });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    console.error('Erreur settings.set:', error.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

module.exports = router;

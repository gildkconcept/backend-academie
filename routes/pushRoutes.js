// routes/pushRoutes.js — /api/push : abonnement du téléphone aux notifications
const express = require('express');
const router = express.Router();
const pushService = require('../services/pushService');

router.post('/subscribe', async (req, res) => {
  try {
    if (!pushService.isEnabled()) return res.status(503).json({ error: 'Notifications push non configurées sur le serveur' });
    await pushService.saveSubscription(req.user, req.body?.subscription, req.headers['user-agent']);
    res.json({ success: true });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    console.error('Erreur push.subscribe:', error.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/unsubscribe', async (req, res) => {
  try {
    if (typeof req.body?.endpoint === 'string') await pushService.removeSubscription(req.user.id, req.body.endpoint);
    res.json({ success: true });
  } catch (error) {
    console.error('Erreur push.unsubscribe:', error.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Envoi d'un test à soi-même
router.post('/test', async (req, res) => {
  try {
    const result = await pushService.sendToUsers([req.user.id], {
      title: 'Notifications activées',
      body: 'Vous recevrez ici les rappels et les annonces de l\'Académie.',
      url: req.user.role === 'student' ? '/dashboard/student' : '/dashboard/superadmin',
    });
    res.json({ success: true, ...result });
  } catch (error) {
    console.error('Erreur push.test:', error.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

module.exports = router;

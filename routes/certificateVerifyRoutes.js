// routes/certificateVerifyRoutes.js — PUBLIC : GET /api/certificates/verify/:token
const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const svc = require('../services/certificateService');

const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { valid: false, status: 'rate_limited' },
});

router.get('/:token', limiter, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { httpStatus, body } = await svc.verify(req.params.token);
    res.status(httpStatus).json(body);
  } catch (error) {
    console.error('Erreur verifyCertificate:', error.message);
    res.status(500).json({ valid: false, status: 'error' });
  }
});

module.exports = router;

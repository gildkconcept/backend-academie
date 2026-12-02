// routes/reportV3Routes.js — /api/reports/v3 (superadmin)
const express = require('express');
const router = express.Router();
const { roleMiddleware } = require('../middleware/auth');
const reportService = require('../services/reportService');

router.use(roleMiddleware('superadmin'));

const fail = (res, error, label) => {
  if (error.status) return res.status(error.status).json({ error: error.message });
  console.error(`Erreur ${label}:`, error.message || error);
  res.status(500).json({ error: 'Erreur serveur' });
};

router.get('/types', (req, res) => res.json({ types: reportService.TYPES }));

// Rapports générés automatiquement
router.get('/generated', async (req, res) => {
  try {
    res.json(await reportService.listGenerated(req.query));
  } catch (e) {
    fail(res, e, 'reports.generated');
  }
});
router.get('/generated/:id', async (req, res) => {
  try {
    res.json(await reportService.getGenerated(parseInt(req.params.id, 10)));
  } catch (e) {
    fail(res, e, 'reports.generated.get');
  }
});
router.get('/generated/:id/:type/excel', async (req, res) => {
  try {
    const row = await reportService.getGenerated(parseInt(req.params.id, 10));
    const report = row.data?.[req.params.type];
    if (!report) return res.status(404).json({ error: 'Rapport introuvable' });
    const buf = await reportService.toExcel(report);
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.set('Content-Disposition', `attachment; filename="${req.params.type}-${row.period_key}.xlsx"`);
    res.send(Buffer.from(buf));
  } catch (e) {
    fail(res, e, 'reports.generated.excel');
  }
});

// Rapport à la demande (JSON) : /api/reports/v3/attendance?from=&to=&serviceId=&level=&method=
router.get('/:type', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await reportService.buildReport(req.params.type, req.query));
  } catch (e) {
    fail(res, e, 'reports.build');
  }
});

// Export Excel
router.get('/:type/excel', async (req, res) => {
  try {
    const report = await reportService.buildReport(req.params.type, req.query);
    const buf = await reportService.toExcel(report);
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.set('Content-Disposition', `attachment; filename="${req.params.type}-${report.period.from}_${report.period.to}.xlsx"`);
    res.send(Buffer.from(buf));
  } catch (e) {
    fail(res, e, 'reports.excel');
  }
});

module.exports = router;

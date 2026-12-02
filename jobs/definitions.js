// jobs/definitions.js — liste des tâches automatiques
const { register, runOnce } = require('./index');

const MIN = 60 * 1000;

// Absents : chaque minute, les séances dont le code a expiré et qui n'ont pas encore été traitées
register('mark_absents', 1 * MIN, () => require('../services/sessionService').processExpiredSessions());

// Utilisateurs en ligne : passage « hors ligne » des inactifs
register('online_cleanup', 1 * MIN, () => require('../routes/liveRoutes').cleanupInactiveUsers());

// Cartes : chiffrer les anciens jetons encore stockés en clair (une fois, au démarrage)
register('secure_card_tokens', 6 * 60 * MIN, () => require('../services/cardService').secureLegacyTokens(), { initialDelayMs: 5_000 });

// Surveillance : test de la base et des services externes
register('health_probe', 1 * MIN, () => require('../services/monitoringService').probe(), { initialDelayMs: 10_000 });

// Alertes d'absentéisme et de décrochage : toutes les heures (une seule analyse par jour)
register('dropout_alerts', 60 * MIN, () => {
  const day = new Date().toISOString().slice(0, 10);
  return runOnce('dropout_alerts', day, () => require('../services/alertService').runDetection({ trigger: 'auto' }));
}, { initialDelayMs: 2 * MIN });

// Rappels avant les cours et les examens (notifications push)
register('reminders', 5 * MIN, () => require('../services/reminderService').run(), { initialDelayMs: 60_000 });

// Rapports automatiques hebdomadaires et mensuels
register('scheduled_reports', 60 * MIN, () => require('../services/reportService').runScheduled(), { initialDelayMs: 3 * MIN });

// Ménage : vieux journaux techniques, anciennes exécutions de tâches
register('housekeeping', 24 * 60 * MIN, () => require('../services/monitoringService').cleanup(), { initialDelayMs: 10 * MIN });

// Sauvegarde de la base : une fois par jour, vers 2 h du matin (heure du serveur)
register('db_backup', 30 * MIN, () => {
  if (new Date().getHours() < 2) return { skipped: 'avant 2 h' };
  const day = new Date().toISOString().slice(0, 10);
  return runOnce('db_backup', day, () => require('../services/backupService').runBackup());
}, { initialDelayMs: 5 * MIN });

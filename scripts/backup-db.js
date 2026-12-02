#!/usr/bin/env node
// Sauvegarde manuelle de la base : `node scripts/backup-db.js`
// (la même sauvegarde est faite automatiquement chaque nuit par le serveur).
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
require('../services/backupService')
  .runBackup()
  .then((r) => { console.log('Sauvegarde :', r); process.exit(0); })
  .catch((e) => { console.error(e.message); process.exit(1); });

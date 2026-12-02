// services/backupService.js
// Sauvegarde automatique de la base (pg_dump compressé), une fois par jour.
// Nécessite SUPABASE_DB_URL (chaîne de connexion Postgres de Supabase, menu Project Settings → Database)
// et l'outil pg_dump installé sur le serveur (paquet postgresql-client, version >= celle de Supabase).
// Les fichiers sont gardés BACKUP_KEEP_DAYS jours (14 par défaut) dans BACKUP_DIR.
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const supabase = require('../config/supabase');

const BACKUP_DIR = process.env.BACKUP_DIR || path.join(os.homedir(), 'backups', 'academie');
const KEEP_DAYS = Math.max(parseInt(process.env.BACKUP_KEEP_DAYS, 10) || 14, 1);

async function logEvent(severity, message, details) {
  try {
    await supabase.from('system_events').insert({ type: 'backup', severity, service: 'database', message, details });
  } catch (_) {
    // la sauvegarde ne doit jamais faire tomber le serveur
  }
}

function pruneOld() {
  const limit = Date.now() - KEEP_DAYS * 86400000;
  let removed = 0;
  for (const name of fs.readdirSync(BACKUP_DIR)) {
    if (!/^academie-.*\.sql\.gz$/.test(name)) continue;
    const file = path.join(BACKUP_DIR, name);
    if (fs.statSync(file).mtimeMs < limit) {
      fs.unlinkSync(file);
      removed += 1;
    }
  }
  return removed;
}

async function runBackup() {
  const url = process.env.SUPABASE_DB_URL;
  if (!url) return { skipped: 'SUPABASE_DB_URL absent' };
  fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
  const file = path.join(BACKUP_DIR, `academie-${stamp}.sql.gz`);
  const tmp = `${file}.part`;
  const started = Date.now();

  const dump = spawn(process.env.PG_DUMP_PATH || 'pg_dump', ['--no-owner', '--no-privileges', '--schema=public', '--dbname', url], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  dump.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-2000); });
  const exited = new Promise((resolve, reject) => {
    dump.on('error', reject);
    dump.on('close', resolve);
  });

  try {
    await pipeline(dump.stdout, zlib.createGzip({ level: 6 }), fs.createWriteStream(tmp, { mode: 0o600 }));
    const code = await exited;
    if (code !== 0) throw new Error(`pg_dump a échoué (code ${code}) : ${stderr.replace(/postgres(ql)?:\/\/\S+/g, '[url]').trim()}`);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    const message = e.code === 'ENOENT' ? 'pg_dump est introuvable sur le serveur (installer postgresql-client)' : String(e.message || e);
    await logEvent('error', `Échec de la sauvegarde : ${message}`.slice(0, 500), null);
    throw new Error(message);
  }

  const size = fs.statSync(file).size;
  const removed = pruneOld();
  const details = { file: path.basename(file), sizeBytes: size, durationMs: Date.now() - started, removedOld: removed, keepDays: KEEP_DAYS };
  await logEvent('info', `Sauvegarde réussie (${(size / 1048576).toFixed(1)} Mo)`, details);
  return details;
}

module.exports = { runBackup, BACKUP_DIR };

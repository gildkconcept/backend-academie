require('dotenv').config();

const {app} = require('./app');

const PORT = process.env.PORT || 3001;

// Logs structurés
const log = {
  info:  (msg, meta = {}) => console.log(JSON.stringify({ level: 'INFO',  time: new Date().toISOString(), msg, ...meta })),
  warn:  (msg, meta = {}) => console.warn(JSON.stringify({ level: 'WARN',  time: new Date().toISOString(), msg, ...meta })),
  error: (msg, meta = {}) => console.error(JSON.stringify({ level: 'ERROR', time: new Date().toISOString(), msg, ...meta })),
};

// Vérification .env 
const requiredEnvVars = ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'JWT_SECRET'];

log.info('📋 Vérification .env');
const missingVars = requiredEnvVars.filter(key => !process.env[key]);

requiredEnvVars.forEach(key => {
  log.info(`   ${key}: ${process.env[key] ? '✅' : '❌'}`);
});

if (missingVars.length > 0) {
  log.error('Variables d\'environnement manquantes', { missing: missingVars });
  process.exit(1);
}

// Connexion base de données
// Utilise le client partagé (clé service_role, relance des connexions ratées), et
// réessaie plusieurs fois : une coupure réseau de quelques secondes au démarrage ne
// doit pas empêcher le serveur de se lancer.
async function connectDatabase() {
  const supabase = require('./config/supabase');
  const MAX_ATTEMPTS = 5;
  for (let attempt = 1; ; attempt++) {
    const { error } = await supabase.from('students').select('id').limit(1);
    if (!error) {
      log.info('✅ Connexion Supabase établie');
      return supabase;
    }
    if (attempt >= MAX_ATTEMPTS) {
      throw new Error(`Connexion Supabase échouée : ${error.message}`);
    }
    log.warn(`Connexion Supabase impossible (essai ${attempt}/${MAX_ATTEMPTS}), nouvel essai dans 3 s`, { error: error.message });
    await new Promise((r) => setTimeout(r, 3000));
  }
}

// Démarrage serveur 
async function startServer() {
  await connectDatabase();

  checkServiceRoleKey();
  if ((process.env.JWT_SECRET || '').length < 32) {
    log.warn('⚠️ JWT_SECRET trop court : un attaquant pourrait fabriquer des jetons. Utilisez au moins 32 caractères aléatoires (openssl rand -base64 48).');
  }
  if (process.env.NODE_ENV !== 'production') {
    log.warn('⚠️ NODE_ENV n\'est pas « production » : les erreurs détaillées sont renvoyées aux visiteurs.');
  }

  const server = app.listen(PORT, () => {
    log.info('🚀 Serveur démarré', {
      url: `http://localhost:${PORT}`,
      health: `http://localhost:${PORT}/api/health`,
      env: process.env.NODE_ENV || 'development',
    });
  });

  // Connexions HTTP réutilisées (keep-alive) : la valeur doit dépasser celle de
  // Nginx (65 s par défaut), sinon Nginx renvoie des erreurs 502 aléatoires sous charge.
  server.keepAliveTimeout = 70_000;
  server.headersTimeout = 75_000;
  server.requestTimeout = 60_000;

  // Tâches automatiques (absents, alertes, rappels, rapports, surveillance)
  require('./jobs').startJobs();
  require('./services/monitoringService').startProcessReporter();

  // Graceful shutdown 
  function shutdown(signal) {
    log.warn(`${signal} reçu — arrêt en cours...`);

    server.close((err) => {
      if (err) {
        log.error('Erreur lors de la fermeture du serveur', { error: err.message });
        process.exit(1);
      }
      log.info('✅ Serveur arrêté proprement');
      process.exit(0);
    });

    // Forcer l'arrêt après 10s si le serveur ne se ferme pas
    setTimeout(() => {
      log.error('⏱️ Timeout dépassé — arrêt forcé');
      process.exit(1);
    }, 10_000).unref();
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));
}

//  Erreurs non catchées
process.on('uncaughtException', (err) => {
  log.error('💥 uncaughtException — arrêt immédiat', {
    error: err.message,
    stack: err.stack,
  });
  process.exit(1);
});

// Une promesse rejetée non gérée est journalisée, mais n'arrête plus le serveur :
// avant, une seule erreur réseau passagère vers Supabase coupait le site pour tout le monde.
process.on('unhandledRejection', (reason) => {
  log.error('💥 unhandledRejection', {
    reason: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error ? reason.stack : undefined,
  });
});

// La RLS est activée sur toutes les tables (migration 01) : le backend DOIT
// utiliser la clé service_role, sinon il ne verrait plus aucune donnée.
function checkServiceRoleKey() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (key.startsWith('sb_secret_')) return;
  try {
    const payload = JSON.parse(Buffer.from(key.split('.')[1] || '', 'base64url').toString('utf8'));
    if (payload.role !== 'service_role') {
      log.error('SUPABASE_SERVICE_ROLE_KEY ne contient pas la clé service_role', { role: payload.role });
    }
  } catch {
    log.warn('Impossible de vérifier le type de SUPABASE_SERVICE_ROLE_KEY');
  }
}

// Lancement 
startServer().catch((err) => {
  log.error('❌ Échec du démarrage', { error: err.message });
  process.exit(1);
});
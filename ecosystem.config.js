// ecosystem.config.js — lancement du backend avec pm2 en mode cluster.
// Un processus Node n'utilise qu'UN cœur du processeur : en cluster, pm2 lance
// un processus par cœur et répartit les connexions entre eux.
//
//   npm install -g pm2
//   pm2 start ecosystem.config.js --env production
//   pm2 save && pm2 startup        (redémarrage automatique du VPS)
//   pm2 reload academie-backend    (mise à jour sans coupure)
module.exports = {
  apps: [
    {
      name: 'academie-backend',
      script: 'server.js',
      // Le VPS (4 cœurs) héberge aussi d'autres backends : 2 processus suffisent
      instances: process.env.WEB_CONCURRENCY || 2,
      exec_mode: 'cluster',
      max_memory_restart: '600M',
      kill_timeout: 10000,
      listen_timeout: 15000,
      env_production: {
        NODE_ENV: 'production',
      },
    },
  ],
};

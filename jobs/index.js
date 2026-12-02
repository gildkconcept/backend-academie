// jobs/index.js
// Tâches automatiques du backend (absents, nettoyage, alertes, rappels, rapports, surveillance).
//
// Plusieurs processus peuvent tourner en même temps (mode cluster pm2) :
//  - les tâches ne démarrent que dans le processus n° 0 (NODE_APP_INSTANCE) ;
//  - chaque traitement « réserve » son travail en base avant de le faire
//    (ex. absent_marked_at, job_runs), donc même lancé deux fois rien n'est fait en double.
const supabase = require('../config/supabase');

const registry = [];
const status = new Map(); // nom -> { lastRunAt, lastSuccessAt, lastError, lastErrorAt, runs, failures, consecutiveFailures, running }

function log(level, msg, meta = {}) {
  const line = JSON.stringify({ level, time: new Date().toISOString(), msg, ...meta });
  if (level === 'ERROR') console.error(line);
  else console.log(line);
}

function register(name, everyMs, run, { initialDelayMs = 15_000 } = {}) {
  registry.push({ name, everyMs, run, initialDelayMs });
  status.set(name, { everyMs, runs: 0, failures: 0, consecutiveFailures: 0, running: false });
}

async function runJob(job) {
  const st = status.get(job.name);
  if (st.running) return; // l'exécution précédente n'est pas finie
  st.running = true;
  st.lastRunAt = new Date().toISOString();
  try {
    const result = await job.run();
    st.runs += 1;
    st.consecutiveFailures = 0;
    st.lastSuccessAt = new Date().toISOString();
    st.lastResult = result ?? null;
  } catch (err) {
    st.failures += 1;
    st.consecutiveFailures += 1;
    st.lastError = String(err?.message || err).slice(0, 300);
    st.lastErrorAt = new Date().toISOString();
    log('ERROR', `Tâche ${job.name} en échec`, { error: st.lastError });
    try {
      require('../services/monitoringService').recordEvent({
        type: 'job_failure',
        severity: st.consecutiveFailures >= 3 ? 'critical' : 'error',
        service: `job:${job.name}`,
        message: st.lastError,
      });
    } catch { /* la surveillance ne doit jamais faire échouer une tâche */ }
  } finally {
    st.running = false;
    // État visible depuis tous les processus (page Surveillance)
    supabase
      .from('job_runs')
      .upsert({
        job: job.name,
        run_key: 'last',
        status: st.consecutiveFailures ? 'error' : 'success',
        started_at: st.lastRunAt,
        finished_at: new Date().toISOString(),
        error: st.consecutiveFailures ? st.lastError : null,
        details: { everyMs: job.everyMs, runs: st.runs, failures: st.failures, consecutiveFailures: st.consecutiveFailures, lastSuccessAt: st.lastSuccessAt || null, result: st.lastResult ?? null },
      })
      .then(({ error }) => { if (error) log('WARN', 'job_runs non mis à jour', { error: error.message }); });
  }
}

let started = false;
function startJobs() {
  if (started) return;
  if (process.env.JOBS_DISABLED === 'true') {
    log('INFO', 'Tâches automatiques désactivées (JOBS_DISABLED=true)');
    return;
  }
  const instance = process.env.NODE_APP_INSTANCE;
  if (instance !== undefined && instance !== '0') return;
  started = true;

  require('./definitions'); // enregistre les tâches
  for (const job of registry) {
    setTimeout(() => {
      runJob(job);
      setInterval(() => runJob(job), job.everyMs).unref();
    }, job.initialDelayMs).unref();
  }
  log('INFO', 'Tâches automatiques démarrées', { jobs: registry.map((j) => j.name) });
}

// Réserve une exécution unique (ex. le rapport de la semaine 2026-W49).
// Renvoie false si elle a déjà été faite ou est en cours ailleurs.
async function claimRun(job, runKey) {
  const { error } = await supabase.from('job_runs').insert({ job, run_key: runKey, status: 'running' });
  if (!error) return true;
  if (error.code === '23505') {
    // Une exécution précédente a échoué : on peut la retenter
    const { data } = await supabase
      .from('job_runs')
      .update({ status: 'running', started_at: new Date().toISOString(), error: null })
      .eq('job', job)
      .eq('run_key', runKey)
      .eq('status', 'error')
      .select('job');
    return Boolean(data && data.length);
  }
  throw error;
}

async function finishRun(job, runKey, { error = null, details = null } = {}) {
  await supabase
    .from('job_runs')
    .update({
      status: error ? 'error' : 'success',
      finished_at: new Date().toISOString(),
      error: error ? String(error.message || error).slice(0, 500) : null,
      details,
    })
    .eq('job', job)
    .eq('run_key', runKey);
}

// Exécute fn une seule fois pour (job, runKey), en enregistrant le résultat
async function runOnce(job, runKey, fn) {
  if (!(await claimRun(job, runKey))) return { skipped: true };
  try {
    const details = await fn();
    await finishRun(job, runKey, { details: details ?? null });
    return details;
  } catch (err) {
    await finishRun(job, runKey, { error: err });
    throw err;
  }
}

function getStatus() {
  return [...status.entries()].map(([name, st]) => ({ name, ...st }));
}

module.exports = { register, startJobs, claimRun, finishRun, runOnce, getStatus };

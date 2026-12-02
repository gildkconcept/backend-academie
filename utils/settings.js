// utils/settings.js
// Réglages modifiables par le superadmin (table app_settings), avec valeurs par défaut.
// Lecture mise en cache 60 s : les réglages changent rarement.
const supabase = require('../config/supabase');

const DEFAULTS = {
  academic: {
    startMonth: 9, // l'année académique commence en septembre (2026-2027)
  },
  alerts: {
    enabled: true,
    consecutiveAbsences: 3, // première alerte
    criticalConsecutiveAbsences: 5, // alerte renforcée
    minAttendanceRate: 60, // % en dessous duquel on alerte
    minSessionsForRate: 5, // nombre minimal de séances avant de juger le taux
    lowGradeAverage: 50, // moyenne des quiz/examens (%) en dessous de laquelle on alerte
    minResultsForGrade: 3, // nombre minimal de résultats avant de juger la moyenne
    notifyStudent: false, // prévenir aussi l'étudiant
  },
  certificates: {
    autoOnPromotion: true, // attestation générée automatiquement à la fin d'un niveau
    minAttendanceRate: 50,
    minQuizAverage: 50,
    requireApproval: true, // true : l'attestation est préparée puis validée par un superadmin
    programTitle: 'Formation biblique — Académie de la Grâce',
    signatoryName: '',
    signatoryTitle: 'La Direction',
  },
  reminders: {
    enabled: true,
    courseHoursBefore: [24, 1],
    examHoursBefore: [24, 1],
  },
  reports: {
    weekly: true,
    monthly: true,
  },
  monitoring: {
    errorThreshold5min: 20, // erreurs serveur en 5 min avant alerte
    slowRequestMs: 3000,
  },
  assistant: {
    enabled: false,
    model: 'claude-opus-5-5', // ou claude-sonnet-5-5 / claude-haiku-5-5 (moins chers)
    effort: 'medium', // low | medium | high : profondeur de réflexion
    dailyMessagesPerStudent: 30,
    monthlyBudgetUsd: 20,
    maxOutputTokens: 4000, // inclut la réflexion du modèle
  },
};

let cache = { at: 0, values: null };

function deepMerge(base, extra) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    out[k] = base[k] && typeof base[k] === 'object' && !Array.isArray(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

async function loadAll() {
  if (cache.values && Date.now() - cache.at < 60_000) return cache.values;
  const values = JSON.parse(JSON.stringify(DEFAULTS));
  const { data, error } = await supabase.from('app_settings').select('key, value');
  if (!error) {
    for (const row of data || []) {
      if (values[row.key]) values[row.key] = deepMerge(values[row.key], row.value);
    }
  }
  cache = { at: Date.now(), values };
  return values;
}

async function get(section) {
  const all = await loadAll();
  return all[section];
}

// Ne garde que les clés connues, avec le même type que la valeur par défaut
function sanitize(section, input) {
  const def = DEFAULTS[section];
  const out = {};
  for (const [k, v] of Object.entries(input || {})) {
    if (!(k in def)) continue;
    const d = def[k];
    if (typeof d === 'number' && Number.isFinite(Number(v))) out[k] = Number(v);
    else if (typeof d === 'boolean') out[k] = v === true || v === 'true';
    else if (typeof d === 'string' && typeof v === 'string') out[k] = v.slice(0, 200);
    else if (Array.isArray(d) && Array.isArray(v)) out[k] = v.map(Number).filter(Number.isFinite).slice(0, 5);
  }
  return out;
}

async function set(section, input, userId) {
  if (!DEFAULTS[section]) throw Object.assign(new Error('Réglage inconnu'), { status: 400 });
  const current = await get(section);
  const value = { ...current, ...sanitize(section, input) };
  const { error } = await supabase
    .from('app_settings')
    .upsert({ key: section, value, updated_at: new Date().toISOString(), updated_by: userId || null });
  if (error) throw error;
  cache = { at: 0, values: null };
  return value;
}

// Année académique d'une date : « 2026-2027 » si l'année commence en septembre
async function academicYearOf(date = new Date()) {
  const { startMonth } = await get('academic');
  return academicYearSync(date, startMonth);
}

function academicYearSync(date, startMonth = 9) {
  const d = new Date(date);
  const y = d.getUTCFullYear();
  const startYear = d.getUTCMonth() + 1 >= startMonth ? y : y - 1;
  return `${startYear}-${startYear + 1}`;
}

function academicYearRange(label, startMonth = 9) {
  const m = /^(\d{4})-(\d{4})$/.exec(String(label || ''));
  if (!m) return null;
  const start = new Date(Date.UTC(Number(m[1]), startMonth - 1, 1));
  const end = new Date(Date.UTC(Number(m[1]) + 1, startMonth - 1, 1));
  return { from: start.toISOString().slice(0, 10), to: new Date(end - 86400000).toISOString().slice(0, 10) };
}

module.exports = { DEFAULTS, get, set, loadAll, academicYearOf, academicYearSync, academicYearRange };

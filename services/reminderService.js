// services/reminderService.js
// Rappels envoyés avant les cours planifiés et les examens (notification + push).
// Chaque rappel n'est envoyé qu'une fois (table reminders_sent).
const supabase = require('../config/supabase');
const settings = require('../utils/settings');
const { fetchAll } = require('../utils/fetchAll');
const { notifyUsers } = require('./notifyService');

const HOUR = 3600 * 1000;

function label(hours) {
  if (hours >= 24 && hours % 24 === 0) return hours === 24 ? 'demain' : `dans ${hours / 24} jours`;
  return hours === 1 ? 'dans 1 heure' : `dans ${hours} heures`;
}

function formatTime(iso) {
  return new Date(iso).toLocaleString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: process.env.APP_TIMEZONE || 'Africa/Abidjan' });
}

async function claim(kind, refId, offset) {
  const { error } = await supabase.from('reminders_sent').insert({ kind, ref_id: String(refId), offset_h: offset });
  if (!error) return true;
  if (error.code === '23505') return false;
  throw error;
}

async function recipients({ level = null, serviceId = null }) {
  const { data, error } = await fetchAll(() => {
    let q = supabase.from('students').select('id').is('deleted_at', null).order('id');
    if (level !== null && level !== undefined) q = q.eq('level', level);
    if (serviceId) q = q.eq('service_id', serviceId);
    return q;
  });
  if (error) throw error;
  return (data || []).map((s) => s.id);
}

async function run() {
  const cfg = await settings.get('reminders');
  if (!cfg.enabled) return { skipped: 'disabled' };
  const now = Date.now();
  let sent = 0;

  // ---- Cours planifiés ----
  const maxCourse = Math.max(...cfg.courseHoursBefore, 0);
  if (maxCourse > 0) {
    const { data: courses, error } = await supabase
      .from('taught_courses')
      .select('id, title, starts_at, level, service_id, teacher')
      .eq('status', 'planned')
      .is('deleted_at', null)
      .gt('starts_at', new Date(now).toISOString())
      .lte('starts_at', new Date(now + maxCourse * HOUR).toISOString());
    if (error && error.code !== '42P01' && error.code !== 'PGRST205') throw error;
    for (const c of courses || []) {
      const start = new Date(c.starts_at).getTime();
      // le plus petit délai déjà atteint (ex. 1 h avant plutôt que 24 h avant)
      const due = cfg.courseHoursBefore.filter((h) => start - h * HOUR <= now).sort((a, b) => a - b)[0];
      if (due === undefined || !(await claim('course', c.id, due))) continue;
      const ids = await recipients({ level: c.level, serviceId: c.service_id });
      sent += await notifyUsers(ids, {
        title: `Rappel : cours ${label(due)}`,
        message: `${c.title} — ${formatTime(c.starts_at)}${c.teacher ? ` avec ${c.teacher}` : ''}.`,
        type: 'reminder',
        link: '/dashboard/student',
      });
    }
  }

  // ---- Examens / quiz qui ouvrent bientôt ----
  const maxExam = Math.max(...cfg.examHoursBefore, 0);
  if (maxExam > 0) {
    const { data: quizzes, error } = await supabase
      .from('quizzes')
      .select('id, title, level, start_date')
      .gt('start_date', new Date(now).toISOString())
      .lte('start_date', new Date(now + maxExam * HOUR).toISOString());
    if (error) throw error;
    for (const q of quizzes || []) {
      const start = new Date(q.start_date).getTime();
      const due = cfg.examHoursBefore.filter((h) => start - h * HOUR <= now).sort((a, b) => a - b)[0];
      if (due === undefined || !(await claim('exam', q.id, due))) continue;
      const ids = await recipients({ level: q.level });
      sent += await notifyUsers(ids, {
        title: `Rappel : examen ${label(due)}`,
        message: `« ${q.title} » ouvre ${formatTime(q.start_date)}. Préparez-vous !`,
        type: 'reminder',
        link: '/dashboard/student',
      });
    }
  }
  return { sent };
}

module.exports = { run };

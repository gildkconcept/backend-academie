// services/alertService.js
// Alertes automatiques d'absentéisme et de décrochage (phase 3).
// L'analyse lit les présences et les résultats existants ; elle ne crée jamais
// deux alertes ouvertes du même type pour le même étudiant (index unique en base).
const supabase = require('../config/supabase');
const settings = require('../utils/settings');
const { fetchAll } = require('../utils/fetchAll');
const { notifySuperadmins, notifyUsers } = require('./notifyService');
const { logAudit } = require('./auditService');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KIND_LABELS = {
  consecutive_absences: 'Absences consécutives',
  low_attendance: 'Taux de présence faible',
  low_grades: 'Résultats faibles',
};

class AlertError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function evaluate(student, streak, quiz, cfg) {
  const found = [];
  const total = Number(streak?.total || 0);
  const attended = Number(streak?.attended || 0);
  const consecutive = Number(streak?.consecutive_absences || 0);
  const rate = total ? Math.round((attended / total) * 1000) / 10 : null;
  const common = {
    absences_count: Number(streak?.absences || 0),
    consecutive_absences: consecutive,
    attendance_rate: rate,
    last_absence_date: streak?.last_absence || null,
    grade_average: quiz?.average !== undefined && quiz?.average !== null ? Number(quiz.average) : null,
  };

  if (consecutive >= cfg.consecutiveAbsences) {
    const critical = consecutive >= cfg.criticalConsecutiveAbsences;
    found.push({
      kind: 'consecutive_absences',
      severity: critical ? 'critical' : 'warning',
      reason: `${consecutive} absences consécutives${critical ? ' (absences persistantes)' : ''}`,
      ...common,
    });
  }
  if (rate !== null && total >= cfg.minSessionsForRate && rate < cfg.minAttendanceRate) {
    found.push({
      kind: 'low_attendance',
      severity: rate < cfg.minAttendanceRate / 2 ? 'critical' : 'warning',
      reason: `Taux de présence de ${rate} % (seuil : ${cfg.minAttendanceRate} %) sur ${total} séances`,
      ...common,
    });
  }
  const results = Number(quiz?.results || 0);
  if (common.grade_average !== null && results >= cfg.minResultsForGrade && common.grade_average < cfg.lowGradeAverage) {
    found.push({
      kind: 'low_grades',
      severity: common.grade_average < cfg.lowGradeAverage - 20 ? 'critical' : 'warning',
      reason: `Moyenne de ${common.grade_average} % sur ${results} évaluations (seuil : ${cfg.lowGradeAverage} %)`,
      ...common,
    });
  }
  return found;
}

async function runDetection({ trigger = 'manual', actor = null } = {}) {
  const cfg = await settings.get('alerts');
  if (!cfg.enabled) return { skipped: 'disabled' };

  const [{ data: students, error: sErr }, { data: streaks, error: stErr }, { data: quizzes, error: qErr }, { data: open, error: oErr }] = await Promise.all([
    fetchAll(() => supabase.from('students').select('id, full_name').is('deleted_at', null).order('id')),
    supabase.rpc('student_absence_streaks'),
    supabase.rpc('student_quiz_stats', { p_student_ids: null }),
    fetchAll(() => supabase.from('student_alerts').select('id, student_id, kind, severity, status').neq('status', 'resolved').order('id')),
  ]);
  if (sErr || stErr || qErr || oErr) throw sErr || stErr || qErr || oErr;

  const streakMap = new Map((streaks || []).map((r) => [r.student_id, r]));
  const quizMap = new Map((quizzes || []).map((r) => [r.student_id, r]));
  const openMap = new Map((open || []).map((a) => [`${a.student_id}|${a.kind}`, a]));
  const now = new Date().toISOString();

  const inserts = [];
  const escalated = [];
  let refreshed = 0;

  for (const s of students || []) {
    for (const f of evaluate(s, streakMap.get(s.id), quizMap.get(s.id), cfg)) {
      const existing = openMap.get(`${s.id}|${f.kind}`);
      if (!existing) {
        inserts.push({ student_id: s.id, ...f, last_detected_at: now, _name: s.full_name });
        continue;
      }
      const update = {
        reason: f.reason,
        absences_count: f.absences_count,
        consecutive_absences: f.consecutive_absences,
        attendance_rate: f.attendance_rate,
        grade_average: f.grade_average,
        last_absence_date: f.last_absence_date,
        last_detected_at: now,
        updated_at: now,
      };
      if (existing.severity === 'warning' && f.severity === 'critical') {
        update.severity = 'critical';
        escalated.push(s.full_name);
      }
      const { error } = await supabase.from('student_alerts').update(update).eq('id', existing.id);
      if (error) throw error;
      refreshed += 1;
    }
  }

  let created = 0;
  for (let i = 0; i < inserts.length; i += 200) {
    const rows = inserts.slice(i, i + 200).map(({ _name, ...r }) => r);
    const { data, error } = await supabase.from('student_alerts').insert(rows).select('id');
    if (error) {
      if (error.code !== '23505') throw error;
      // Une alerte vient d'être créée en parallèle : on reprend une par une
      for (const r of rows) {
        const { error: oneErr } = await supabase.from('student_alerts').insert(r);
        if (!oneErr) created += 1;
        else if (oneErr.code !== '23505') throw oneErr;
      }
    } else {
      created += (data || []).length;
    }
  }

  if (created || escalated.length) {
    const parts = [];
    if (created) parts.push(`${created} nouvelle(s) alerte(s)`);
    if (escalated.length) parts.push(`${escalated.length} alerte(s) renforcée(s) : ${escalated.slice(0, 5).join(', ')}${escalated.length > 5 ? '…' : ''}`);
    await notifySuperadmins({
      title: 'Alertes de décrochage',
      message: parts.join(' · '),
      type: 'alert',
      link: '/dashboard/superadmin/alerts',
    });
  }
  if (cfg.notifyStudent && inserts.length) {
    const absenceStudents = inserts.filter((r) => r.kind !== 'low_grades').map((r) => r.student_id);
    if (absenceStudents.length) {
      await notifyUsers(absenceStudents, {
        title: 'Nous avons remarqué votre absence',
        message: 'Vous avez manqué plusieurs séances. N\'hésitez pas à contacter l\'administration si vous rencontrez une difficulté.',
        type: 'alert',
        link: '/dashboard/student',
      });
    }
  }

  if (actor) logAudit({ actor, action: 'alerts.run', entity: 'alert', summary: `${created} créée(s), ${refreshed} mise(s) à jour` });
  return { trigger, analyzed: (students || []).length, created, refreshed, escalated: escalated.length };
}

async function listAlerts({ status, kind, severity, serviceId, level, search, page = 1, pageSize = 30 }) {
  const size = Math.min(Math.max(parseInt(pageSize, 10) || 30, 1), 100);
  const p = Math.max(parseInt(page, 10) || 1, 1);
  let q = supabase
    .from('student_alerts')
    .select('*, students!inner(id, full_name, level, service_id, profile_image_url, deleted_at, services(name), student_cards(serial_no))', { count: 'exact' })
    .order('status', { ascending: true })
    .order('severity', { ascending: true })
    .order('created_at', { ascending: false });
  if (status && status !== 'all') q = q.eq('status', status);
  else if (!status) q = q.neq('status', 'resolved');
  if (kind && KIND_LABELS[kind]) q = q.eq('kind', kind);
  if (severity && ['warning', 'critical'].includes(severity)) q = q.eq('severity', severity);
  if (serviceId && serviceId !== 'all') q = q.eq('students.service_id', serviceId);
  if (level && level !== 'all') q = q.eq('students.level', parseInt(level, 10));
  if (search) q = q.ilike('students.full_name', `%${String(search).replace(/[%,()]/g, '')}%`);
  const { data, error, count } = await q.range((p - 1) * size, p * size - 1);
  if (error) throw error;

  const counts = {};
  const { data: all } = await supabase.from('student_alerts').select('status');
  for (const a of all || []) counts[a.status] = (counts[a.status] || 0) + 1;

  return { items: (data || []).map(formatAlert), total: count || 0, page: p, pageSize: size, counts };
}

function formatAlert(a) {
  const s = a.students || {};
  const card = Array.isArray(s.student_cards) ? s.student_cards[0] : s.student_cards;
  return {
    id: a.id,
    kind: a.kind,
    kindLabel: KIND_LABELS[a.kind] || a.kind,
    severity: a.severity,
    reason: a.reason,
    status: a.status,
    absencesCount: a.absences_count,
    consecutiveAbsences: a.consecutive_absences,
    attendanceRate: a.attendance_rate !== null ? Number(a.attendance_rate) : null,
    gradeAverage: a.grade_average !== null ? Number(a.grade_average) : null,
    lastAbsenceDate: a.last_absence_date,
    createdAt: a.created_at,
    updatedAt: a.updated_at,
    handledAt: a.handled_at,
    resolvedAt: a.resolved_at,
    student: {
      id: s.id,
      fullName: s.full_name,
      level: s.level,
      serviceName: s.services?.name || null,
      photoUrl: s.profile_image_url || null,
      matricule: card ? `AG-${String(card.serial_no).padStart(6, '0')}` : null,
    },
  };
}

async function getAlert(id) {
  const { data, error } = await supabase
    .from('student_alerts')
    .select('*, students(id, full_name, level, service_id, profile_image_url, services(name), student_cards(serial_no))')
    .eq('id', id)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new AlertError(404, 'Alerte introuvable');
  const { data: notes } = await supabase.from('student_alert_notes').select('*').eq('alert_id', id).order('created_at');
  return { ...formatAlert(data), notes: notes || [] };
}

async function updateStatus(id, status, actor) {
  if (!['open', 'in_progress', 'resolved'].includes(status)) throw new AlertError(400, 'Statut invalide');
  const now = new Date().toISOString();
  const update = { status, updated_at: now };
  if (status === 'in_progress') Object.assign(update, { handled_by: actor.id, handled_at: now });
  if (status === 'resolved') Object.assign(update, { resolved_by: actor.id, resolved_at: now });
  if (status === 'open') Object.assign(update, { resolved_by: null, resolved_at: null });
  const { data, error } = await supabase.from('student_alerts').update(update).eq('id', id).select('id, student_id, kind');
  if (error) {
    if (error.code === '23505') throw new AlertError(409, 'Une autre alerte de ce type est déjà ouverte pour cet étudiant');
    throw error;
  }
  if (!data || !data.length) throw new AlertError(404, 'Alerte introuvable');
  return getAlert(id);
}

async function addNote(id, note, actor) {
  const text = String(note || '').trim();
  if (!text) throw new AlertError(400, 'Observation vide');
  const { error } = await supabase.from('student_alert_notes').insert({
    alert_id: id,
    author_id: UUID_RE.test(actor.id) ? actor.id : null,
    author_name: actor.name || actor.username || null,
    note: text.slice(0, 2000),
  });
  if (error) {
    if (error.code === '23503') throw new AlertError(404, 'Alerte introuvable');
    throw error;
  }
  await supabase.from('student_alerts').update({ updated_at: new Date().toISOString() }).eq('id', id);
  return getAlert(id);
}

module.exports = { runDetection, listAlerts, getAlert, updateStatus, addNote, evaluate, KIND_LABELS, AlertError };

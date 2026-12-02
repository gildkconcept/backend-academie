// services/dossierService.js
// Dossier numérique de l'étudiant (phase 1).
// Le dossier n'est PAS une copie : tout est lu à la demande dans les tables existantes
// (students, attendance, sessions, quiz_results, student_level_history, documents,
// student_badges, student_cards, certificates, taught_courses).
const supabase = require('../config/supabase');
const settings = require('../utils/settings');
const cardService = require('./cardService');
const { methodLabel } = require('./cardScanService');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class DossierError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Une table optionnelle absente (migration pas encore faite) ne casse pas le dossier
async function safe(promise, fallback = []) {
  try {
    const { data, error } = await promise;
    if (error) {
      if (['42P01', 'PGRST205', '42703', 'PGRST204', 'PGRST200'].includes(error.code)) return fallback;
      throw error;
    }
    return data ?? fallback;
  } catch (err) {
    if (['42P01', 'PGRST205'].includes(err?.code)) return fallback;
    throw err;
  }
}

function rate(attended, total) {
  return total > 0 ? Math.round((attended / total) * 1000) / 10 : null;
}

// ---------------------------------------------------------------------------
// Dossier complet d'un étudiant
// ---------------------------------------------------------------------------
async function getDossier(studentId, viewer) {
  if (!UUID_RE.test(String(studentId))) throw new DossierError(400, 'Identifiant invalide');
  // Un étudiant ne voit JAMAIS que son propre dossier (contrôle côté serveur)
  if (viewer.role === 'student' && viewer.id !== studentId) throw new DossierError(403, 'Accès refusé');
  if (!['student', 'superadmin'].includes(viewer.role)) throw new DossierError(403, 'Accès refusé');

  const isAdmin = viewer.role === 'superadmin';
  const { data: student, error } = await supabase
    .from('students')
    .select('id, full_name, prenom, nom, username, branch, level, phone, has_phone, baptized, maison_grace, profile_image_url, created_at, updated_at, deleted_at, service_id, services(id, name)')
    .eq('id', studentId)
    .maybeSingle();
  if (error) throw error;
  if (!student || (student.deleted_at && !isAdmin)) throw new DossierError(404, 'Étudiant introuvable');

  const alertSettings = await settings.get('alerts');
  const { startMonth } = await settings.get('academic');

  const [card, levelHistory, attendanceStats, attendanceRows, quizResults, quizzesAtLevel, downloads, badges, certificates, cardEvents, alerts, taught] =
    await Promise.all([
      safe(supabase.from('student_cards').select('serial_no, status, issued_at, renewed_at').eq('student_id', studentId).maybeSingle(), null),
      safe(supabase.from('student_level_history').select('old_level, new_level, reason, changed_at, changed_by').eq('student_id', studentId).order('changed_at', { ascending: false })),
      safe(supabase.rpc('student_attendance_stats', { p_student_ids: [studentId] })),
      safe(
        supabase
          .from('attendance')
          .select('id, status, date, scanned_at, method, recorded_by, session_id, sessions(id, code, date, level, created_at)')
          .eq('student_id', studentId)
          .order('date', { ascending: false })
          .order('scanned_at', { ascending: false })
          .limit(300)
      ),
      safe(
        supabase
          .from('quiz_results')
          .select('id, quiz_id, score, percentage, submitted_at, quizzes(id, title, level)')
          .eq('student_id', studentId)
          .order('submitted_at', { ascending: false })
          .limit(300)
      ),
      safe(supabase.from('quizzes').select('id', { count: 'exact' }).eq('level', student.level ?? -1).limit(1000)),
      safe(
        supabase
          .from('document_downloads')
          .select('document_id, downloaded_at, documents(id, title, level)')
          .eq('student_id', studentId)
          .order('downloaded_at', { ascending: false })
          .limit(200)
      ),
      safe(supabase.from('student_badges').select('*, badges(*)').eq('student_id', studentId)),
      safe(supabase.from('certificates').select('id, number, kind, program_title, level, academic_year, status, issued_at, revoked_at').eq('student_id', studentId).order('created_at', { ascending: false })),
      isAdmin ? safe(supabase.from('card_events').select('action, reason, created_at').eq('student_id', studentId).order('created_at', { ascending: false }).limit(50)) : Promise.resolve([]),
      isAdmin ? safe(supabase.from('student_alerts').select('id, kind, severity, reason, status, created_at').eq('student_id', studentId).order('created_at', { ascending: false }).limit(20)) : Promise.resolve([]),
      safe(
        supabase
          .from('taught_courses')
          .select('id, title, taught_on, teacher, level, status')
          .is('deleted_at', null)
          .eq('status', 'done')
          .or(`level.is.null,level.eq.${parseInt(student.level, 10) || 0}`)
          .or(`service_id.is.null,service_id.eq.${student.service_id || '00000000-0000-0000-0000-000000000000'}`)
          .gte('taught_on', String(student.created_at || '2000-01-01').slice(0, 10))
          .order('taught_on', { ascending: false })
          .limit(100)
      ),
    ]);

  // --- Présences ---
  const st = (Array.isArray(attendanceStats) ? attendanceStats[0] : attendanceStats) || {};
  const total = Number(st.total || 0);
  const present = Number(st.present || 0);
  const late = Number(st.late || 0);
  const absent = Number(st.absent || 0);

  // Noms des administrateurs qui ont scanné / saisi
  const recorderIds = [...new Set((attendanceRows || []).map((a) => a.recorded_by).filter(Boolean))];
  let recorders = new Map();
  if (recorderIds.length) {
    const users = await safe(supabase.from('users').select('id, name').in('id', recorderIds));
    recorders = new Map(users.map((u) => [u.id, u.name]));
  }

  const attendanceHistory = (attendanceRows || []).map((a) => ({
    id: a.id,
    date: a.date,
    status: a.status,
    method: methodLabel(a.method),
    at: a.scanned_at,
    recordedBy: a.recorded_by ? recorders.get(a.recorded_by) || 'Administrateur' : null,
    session: a.sessions ? { id: a.sessions.id, date: a.sessions.date, level: a.sessions.level, openedAt: a.sessions.created_at } : null,
  }));

  // Absences consécutives (depuis la dernière présence)
  let consecutive = 0;
  for (const a of attendanceHistory) {
    if (a.status === 'absent') consecutive += 1;
    else break;
  }

  // --- Résultats ---
  const results = (quizResults || []).map((r) => ({
    id: r.id,
    quizId: r.quiz_id,
    title: r.quizzes?.title || 'Évaluation',
    level: r.quizzes?.level ?? null,
    score: r.score,
    percentage: r.percentage !== null ? Number(r.percentage) : null,
    at: r.submitted_at,
  }));
  const graded = results.filter((r) => r.percentage !== null);
  const average = graded.length ? Math.round((graded.reduce((a, r) => a + r.percentage, 0) / graded.length) * 10) / 10 : null;
  const levelQuizIds = new Set((quizzesAtLevel || []).map((q) => q.id));
  const doneAtLevel = results.filter((r) => levelQuizIds.has(r.quizId)).length;

  // --- Documents / leçons consultés (un par document) ---
  const seen = new Map();
  for (const d of downloads || []) {
    if (!seen.has(d.document_id)) {
      seen.set(d.document_id, { id: d.document_id, title: d.documents?.title || 'Document', level: d.documents?.level ?? null, lastAt: d.downloaded_at, count: 0 });
    }
    seen.get(d.document_id).count += 1;
  }

  // --- Difficultés ---
  const attendanceRate = rate(present + late, total);
  const difficulties = [];
  if (consecutive >= alertSettings.consecutiveAbsences) difficulties.push(`${consecutive} absences consécutives`);
  if (attendanceRate !== null && total >= alertSettings.minSessionsForRate && attendanceRate < alertSettings.minAttendanceRate) {
    difficulties.push(`Taux de présence faible (${attendanceRate} %)`);
  }
  if (average !== null && graded.length >= alertSettings.minResultsForGrade && average < alertSettings.lowGradeAverage) {
    difficulties.push(`Moyenne faible (${average} %)`);
  }

  // --- Historique des activités ---
  const timeline = [];
  timeline.push({ at: student.created_at, type: 'registration', label: 'Inscription à l\'Académie' });
  for (const h of levelHistory || []) {
    timeline.push({ at: h.changed_at, type: 'level', label: `Changement de niveau : ${h.old_level ?? '?'} → ${h.new_level}`, detail: h.reason || null });
  }
  for (const r of results.slice(0, 100)) {
    timeline.push({ at: r.at, type: 'exam', label: `${r.title} : ${r.percentage !== null ? `${Math.round(r.percentage)} %` : r.score}` });
  }
  for (const c of certificates || []) {
    if (c.issued_at) timeline.push({ at: c.issued_at, type: 'certificate', label: `${c.kind === 'certificate' ? 'Certificat' : 'Attestation'} délivré(e) : ${c.program_title}${c.level ? ` (niveau ${c.level})` : ''}`, detail: c.number });
    if (c.revoked_at) timeline.push({ at: c.revoked_at, type: 'certificate', label: `Certificat révoqué : ${c.number}` });
  }
  for (const e of cardEvents || []) {
    const labels = { created: 'Carte étudiante créée', suspended: 'Carte suspendue', reactivated: 'Carte réactivée', revoked: 'Carte révoquée', renewed: 'Carte remplacée' };
    if (labels[e.action]) timeline.push({ at: e.created_at, type: 'card', label: labels[e.action], detail: e.reason || null });
  }
  for (const t of (taught || []).slice(0, 30)) {
    timeline.push({ at: t.taught_on, type: 'course', label: `Cours dispensé : ${t.title}` });
  }
  if (student.deleted_at) timeline.push({ at: student.deleted_at, type: 'admin', label: 'Compte désactivé' });
  timeline.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));

  const cardInfo = card
    ? { cardNumber: cardService.formatCardNumber(card.serial_no), status: card.status, issuedAt: card.issued_at, renewedAt: card.renewed_at }
    : null;

  return {
    student: {
      id: student.id,
      fullName: student.full_name,
      firstName: student.prenom || null,
      lastName: student.nom || null,
      matricule: cardInfo?.cardNumber || null,
      username: student.username,
      phone: student.phone || null,
      maisonGrace: student.maison_grace || null,
      baptized: student.baptized ?? null,
      branch: student.branch || null,
      serviceId: student.service_id,
      serviceName: student.services?.name || null,
      level: student.level,
      academicYear: settings.academicYearSync(new Date(), startMonth),
      registeredAt: student.created_at,
      status: student.deleted_at ? 'inactif' : 'actif',
      profileImageUrl: student.profile_image_url || null,
    },
    card: cardInfo,
    academic: {
      currentLevel: student.level,
      levelHistory: (levelHistory || []).map((h) => ({ from: h.old_level, to: h.new_level, at: h.changed_at, reason: h.reason || null })),
      results,
      average,
      evaluationsDone: results.length,
      progression: {
        levelQuizzes: levelQuizIds.size,
        levelQuizzesDone: doneAtLevel,
        percent: levelQuizIds.size ? Math.round((doneAtLevel / levelQuizIds.size) * 100) : null,
      },
      documentsViewed: [...seen.values()],
      coursesTaught: (taught || []).map((t) => ({ id: t.id, title: t.title, date: t.taught_on, teacher: t.teacher || null })),
      badges: badges || [],
      certificates: certificates || [],
    },
    attendance: {
      totalSessions: total,
      present,
      late,
      absent,
      attendanceRate,
      consecutiveAbsences: consecutive,
      byMethod: { CODE: Number(st.by_code || 0), QR_SCAN: Number(st.by_card || 0), MANUEL: Number(st.by_manual || 0) },
      history: attendanceHistory,
    },
    timeline: timeline.slice(0, 200),
    difficulties,
    alerts: alerts || [],
  };
}

// ---------------------------------------------------------------------------
// Recherche / liste des dossiers (superadmin)
// ---------------------------------------------------------------------------
async function searchDossiers({ search, serviceId, level, difficulty, page = 1, pageSize = 30 }) {
  const size = Math.min(Math.max(parseInt(pageSize, 10) || 30, 1), 100);
  const p = Math.max(parseInt(page, 10) || 1, 1);
  const alertSettings = await settings.get('alerts');

  const buildQuery = () => {
    let q = supabase
      .from('students')
      .select('id, full_name, level, branch, profile_image_url, created_at, service_id, services(name), student_cards(serial_no, status)', { count: 'exact' })
      .is('deleted_at', null)
      .order('full_name')
      .order('id');
    if (serviceId && serviceId !== 'all') q = q.eq('service_id', serviceId);
    if (level && level !== 'all') q = q.eq('level', parseInt(level, 10));
    if (search) {
      const term = String(search).trim().replace(/[%,()]/g, '');
      if (term) q = q.or(`full_name.ilike.%${term}%,username.ilike.%${term}%,phone.ilike.%${term}%`);
    }
    return q;
  };

  const decorate = (rows, attMap, quizMap) =>
    rows.map((s) => {
      const a = attMap.get(s.id) || {};
      const qz = quizMap.get(s.id) || {};
      const total = Number(a.total || 0);
      const attended = Number(a.present || 0) + Number(a.late || 0);
      const attendanceRate = rate(attended, total);
      const average = qz.average !== undefined && qz.average !== null ? Number(qz.average) : null;
      const flags = [];
      if (attendanceRate !== null && total >= alertSettings.minSessionsForRate && attendanceRate < alertSettings.minAttendanceRate) flags.push('presence');
      if (average !== null && Number(qz.results || 0) >= alertSettings.minResultsForGrade && average < alertSettings.lowGradeAverage) flags.push('notes');
      const card = Array.isArray(s.student_cards) ? s.student_cards[0] : s.student_cards;
      return {
        id: s.id,
        fullName: s.full_name,
        level: s.level,
        branch: s.branch,
        serviceName: s.services?.name || null,
        photoUrl: s.profile_image_url || null,
        matricule: card ? cardService.formatCardNumber(card.serial_no) : null,
        cardStatus: card?.status || null,
        attendanceRate,
        sessions: total,
        average,
        evaluations: Number(qz.results || 0),
        inDifficulty: flags.length > 0,
        flags,
      };
    });

  async function statsFor(ids) {
    const [att, qz] = await Promise.all([
      safe(supabase.rpc('student_attendance_stats', { p_student_ids: ids })),
      safe(supabase.rpc('student_quiz_stats', { p_student_ids: ids })),
    ]);
    return [new Map(att.map((r) => [r.student_id, r])), new Map(qz.map((r) => [r.student_id, r]))];
  }

  if (difficulty === 'true' || difficulty === true) {
    // Filtre « en difficulté » : il faut évaluer tous les étudiants correspondant aux filtres
    const { fetchAll } = require('../utils/fetchAll');
    const { data: all, error } = await fetchAll(() => buildQuery());
    if (error) throw error;
    const [attMap, quizMap] = await statsFor(null);
    const items = decorate(all || [], attMap, quizMap).filter((x) => x.inDifficulty);
    return { items: items.slice((p - 1) * size, p * size), total: items.length, page: p, pageSize: size };
  }

  const { data, error, count } = await buildQuery().range((p - 1) * size, p * size - 1);
  if (error) throw error;
  const ids = (data || []).map((s) => s.id);
  const [attMap, quizMap] = ids.length ? await statsFor(ids) : [new Map(), new Map()];
  return { items: decorate(data || [], attMap, quizMap), total: count || 0, page: p, pageSize: size };
}

module.exports = { getDossier, searchDossiers, DossierError };

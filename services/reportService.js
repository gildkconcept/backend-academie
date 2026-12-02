// services/reportService.js
// Rapports pour les responsables (phase 5) : étudiants, présences, pédagogie, administration.
// Chaque rapport a la même forme (sections, indicateurs, tableaux) : le site l'affiche
// et l'exporte en PDF, le backend l'exporte en Excel.
const supabase = require('../config/supabase');
const settings = require('../utils/settings');
const { fetchAll } = require('../utils/fetchAll');
const { methodLabel } = require('./cardScanService');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TYPES = {
  students: 'Rapport sur les étudiants',
  attendance: 'Rapport sur les présences',
  pedagogy: 'Rapport pédagogique',
  admin: 'Rapport administratif',
};
const METHOD_DB = { CODE: 'code', QR_SCAN: 'card', MANUEL: 'manual', AUTO: 'auto_mark' };

class ReportError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);
const avg = (arr) => (arr.length ? Math.round((arr.reduce((x, y) => x + y, 0) / arr.length) * 10) / 10 : null);

async function must(promise) {
  const { data, error } = await promise;
  if (error) throw error;
  return data || [];
}

async function optional(promise) {
  const { data, error } = await promise;
  if (error) {
    if (['42P01', 'PGRST205', '42703'].includes(error.code)) return [];
    throw error;
  }
  return data || [];
}

// ---------------------------------------------------------------------------
// Filtres communs
// ---------------------------------------------------------------------------
async function normalizeFilters(q = {}) {
  const f = {};
  const { startMonth } = await settings.get('academic');
  if (q.academicYear) {
    const range = settings.academicYearRange(q.academicYear, startMonth);
    if (!range) throw new ReportError(400, 'Année académique invalide (ex. 2026-2027)');
    f.academicYear = q.academicYear;
    f.from = range.from;
    f.to = range.to;
  }
  if (q.from) {
    if (!DATE_RE.test(q.from)) throw new ReportError(400, 'Date de début invalide');
    f.from = q.from;
  }
  if (q.to) {
    if (!DATE_RE.test(q.to)) throw new ReportError(400, 'Date de fin invalide');
    f.to = q.to;
  }
  if (!f.from) {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - 30);
    f.from = d.toISOString().slice(0, 10);
  }
  if (!f.to) f.to = new Date().toISOString().slice(0, 10);
  if (f.from > f.to) throw new ReportError(400, 'La date de début est après la date de fin');
  if (q.serviceId && q.serviceId !== 'all') {
    if (!UUID_RE.test(q.serviceId)) throw new ReportError(400, 'Service invalide');
    f.serviceId = q.serviceId;
  }
  if (q.level && q.level !== 'all') f.level = parseInt(q.level, 10);
  if (q.sessionId && UUID_RE.test(q.sessionId)) f.sessionId = q.sessionId;
  if (q.studentId && UUID_RE.test(q.studentId)) f.studentId = q.studentId;
  if (q.method && METHOD_DB[q.method]) f.method = q.method;
  return f;
}

async function loadStudents(f, { includeDeleted = true } = {}) {
  const { data, error } = await fetchAll(() => {
    let q = supabase.from('students').select('id, full_name, level, branch, service_id, created_at, deleted_at, services(name), student_cards(serial_no)').order('id');
    if (!includeDeleted) q = q.is('deleted_at', null);
    if (f.serviceId) q = q.eq('service_id', f.serviceId);
    if (f.level !== undefined && Number.isFinite(f.level)) q = q.eq('level', f.level);
    if (f.studentId) q = q.eq('id', f.studentId);
    return q;
  });
  if (error) throw error;
  return data || [];
}

const matricule = (s) => {
  const c = Array.isArray(s.student_cards) ? s.student_cards[0] : s.student_cards;
  return c ? `AG-${String(c.serial_no).padStart(6, '0')}` : '';
};

function countBy(items, keyFn) {
  const m = new Map();
  for (const it of items) {
    const k = keyFn(it);
    m.set(k, (m.get(k) || 0) + 1);
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

// ---------------------------------------------------------------------------
// Rapports
// ---------------------------------------------------------------------------
async function studentsReport(f) {
  const students = await loadStudents(f);
  const active = students.filter((s) => !s.deleted_at);
  const inactive = students.filter((s) => s.deleted_at);
  return [
    {
      title: 'Effectifs',
      kpis: [
        { label: 'Étudiants (total)', value: students.length },
        { label: 'Actifs', value: active.length },
        { label: 'Inactifs', value: inactive.length },
        { label: 'Inscrits sur la période', value: students.filter((s) => s.created_at && s.created_at.slice(0, 10) >= f.from && s.created_at.slice(0, 10) <= f.to).length },
      ],
      tables: [
        { title: 'Répartition par service (actifs)', columns: ['Service', 'Étudiants', '%'], rows: countBy(active, (s) => s.services?.name || 'Sans service').map(([k, v]) => [k, v, pct(v, active.length)]) },
        { title: 'Répartition par niveau (actifs)', columns: ['Niveau', 'Étudiants', '%'], rows: countBy(active, (s) => (s.level ?? '—')).sort((a, b) => String(a[0]).localeCompare(String(b[0]))).map(([k, v]) => [`Niveau ${k}`, v, pct(v, active.length)]) },
      ],
    },
  ];
}

async function attendanceReport(f) {
  const students = await loadStudents(f);
  const byId = new Map(students.map((s) => [s.id, s]));

  const sessions = await must(
    (() => {
      let q = supabase.from('sessions').select('id, date, level, code').gte('date', f.from).lte('date', f.to).order('date');
      if (f.sessionId) q = q.eq('id', f.sessionId);
      if (f.level !== undefined && Number.isFinite(f.level)) q = q.or(`level.is.null,level.eq.${f.level}`);
      return q.limit(5000);
    })()
  );

  const { data: rowsRaw, error } = await fetchAll(() => {
    let q = supabase.from('attendance').select('student_id, session_id, status, method, date').gte('date', f.from).lte('date', f.to).order('id');
    if (f.sessionId) q = q.eq('session_id', f.sessionId);
    if (f.studentId) q = q.eq('student_id', f.studentId);
    return q;
  });
  if (error) throw error;
  let rows = (rowsRaw || []).filter((r) => byId.has(r.student_id));
  const attendedRows = rows.filter((r) => r.status === 'present' || r.status === 'late');
  const methodRows = f.method ? attendedRows.filter((r) => r.method === METHOD_DB[f.method]) : attendedRows;
  const absences = rows.filter((r) => r.status === 'absent');

  // Étudiants les plus absents
  const perStudent = new Map();
  for (const r of rows) {
    const p = perStudent.get(r.student_id) || { total: 0, absent: 0, attended: 0 };
    p.total += 1;
    if (r.status === 'absent') p.absent += 1;
    else if (r.status === 'present' || r.status === 'late') p.attended += 1;
    perStudent.set(r.student_id, p);
  }
  const mostAbsent = [...perStudent.entries()]
    .filter(([, p]) => p.absent > 0)
    .sort((a, b) => b[1].absent - a[1].absent)
    .slice(0, 25)
    .map(([id, p]) => {
      const s = byId.get(id);
      return [s.full_name, matricule(s), s.services?.name || '', s.level ?? '', p.absent, p.total, pct(p.attended, p.total)];
    });

  const sessionRows = sessions.map((s) => {
    const r = rows.filter((x) => x.session_id === s.id);
    const att = r.filter((x) => x.status === 'present' || x.status === 'late').length;
    return [s.date, s.level === null ? 'Tous' : `Niveau ${s.level}`, att, r.filter((x) => x.status === 'absent').length, pct(att, r.length)];
  });

  return [
    {
      title: 'Présences',
      kpis: [
        { label: 'Séances réalisées', value: sessions.length },
        { label: 'Présences', value: attendedRows.length },
        { label: 'Absences', value: absences.length },
        { label: 'Retards', value: rows.filter((r) => r.status === 'late').length },
        { label: 'Taux global de présence', value: `${pct(attendedRows.length, rows.length)} %` },
        ...(f.method ? [{ label: `Pointages ${f.method}`, value: methodRows.length }] : []),
      ],
      tables: [
        { title: 'Répartition des pointages par méthode', columns: ['Méthode', 'Pointages', '%'], rows: countBy(attendedRows, (r) => methodLabel(r.method) || 'INCONNU').map(([k, v]) => [k, v, pct(v, attendedRows.length)]) },
        { title: 'Étudiants les plus absents', columns: ['Étudiant', 'Matricule', 'Service', 'Niveau', 'Absences', 'Séances', 'Taux de présence %'], rows: mostAbsent },
        { title: 'Détail par séance', columns: ['Date', 'Public', 'Présents', 'Absents', 'Taux %'], rows: sessionRows },
      ],
    },
  ];
}

async function pedagogyReport(f) {
  const students = await loadStudents(f, { includeDeleted: false });
  const byId = new Map(students.map((s) => [s.id, s]));
  const alerts = await settings.get('alerts');

  const courses = await optional(
    (() => {
      let q = supabase.from('taught_courses').select('title, taught_on, level, teacher, status, services(name)').is('deleted_at', null).eq('status', 'done').gte('taught_on', f.from).lte('taught_on', f.to).order('taught_on');
      if (f.level !== undefined && Number.isFinite(f.level)) q = q.or(`level.is.null,level.eq.${f.level}`);
      if (f.serviceId) q = q.or(`service_id.is.null,service_id.eq.${f.serviceId}`);
      return q.limit(2000);
    })()
  );

  const { data: results, error } = await fetchAll(() =>
    supabase.from('quiz_results').select('student_id, quiz_id, percentage, submitted_at, quizzes(title, level)').gte('submitted_at', `${f.from}T00:00:00Z`).lte('submitted_at', `${f.to}T23:59:59Z`).order('id')
  );
  if (error) throw error;
  const res = (results || []).filter((r) => byId.has(r.student_id) && r.percentage !== null);

  const byQuiz = new Map();
  for (const r of res) {
    const k = r.quiz_id;
    const e = byQuiz.get(k) || { title: r.quizzes?.title || 'Évaluation', level: r.quizzes?.level ?? '', values: [] };
    e.values.push(Number(r.percentage));
    byQuiz.set(k, e);
  }
  const byLevel = new Map();
  for (const r of res) {
    const lvl = byId.get(r.student_id).level ?? '—';
    byLevel.set(lvl, [...(byLevel.get(lvl) || []), Number(r.percentage)]);
  }
  const byStudent = new Map();
  for (const r of res) byStudent.set(r.student_id, [...(byStudent.get(r.student_id) || []), Number(r.percentage)]);
  const difficulties = [...byStudent.entries()]
    .map(([id, v]) => ({ s: byId.get(id), avg: avg(v), n: v.length }))
    .filter((x) => x.n >= alerts.minResultsForGrade && x.avg < alerts.lowGradeAverage)
    .sort((a, b) => a.avg - b.avg)
    .map((x) => [x.s.full_name, matricule(x.s), x.s.services?.name || '', x.s.level ?? '', x.avg, x.n]);

  return [
    {
      title: 'Pédagogie',
      kpis: [
        { label: 'Cours dispensés', value: courses.length },
        { label: 'Évaluations passées', value: res.length },
        { label: 'Moyenne générale', value: res.length ? `${avg(res.map((r) => Number(r.percentage)))} %` : '—' },
        { label: 'Taux de réussite (≥ 50 %)', value: `${pct(res.filter((r) => Number(r.percentage) >= 50).length, res.length)} %` },
        { label: 'Étudiants en difficulté', value: difficulties.length },
      ],
      tables: [
        { title: 'Cours dispensés', columns: ['Date', 'Cours', 'Niveau', 'Service', 'Enseignant'], rows: courses.map((c) => [c.taught_on, c.title, c.level ?? 'Tous', c.services?.name || 'Tous', c.teacher || '']) },
        { title: 'Résultats par évaluation', columns: ['Évaluation', 'Niveau', 'Participants', 'Moyenne %', 'Min %', 'Max %'], rows: [...byQuiz.values()].map((e) => [e.title, e.level, e.values.length, avg(e.values), Math.min(...e.values), Math.max(...e.values)]) },
        { title: 'Moyennes par niveau', columns: ['Niveau', 'Résultats', 'Moyenne %'], rows: [...byLevel.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0]))).map(([l, v]) => [`Niveau ${l}`, v.length, avg(v)]) },
        { title: 'Étudiants présentant des difficultés', columns: ['Étudiant', 'Matricule', 'Service', 'Niveau', 'Moyenne %', 'Évaluations'], rows: difficulties },
      ],
    },
  ];
}

async function adminReport(f) {
  const students = await loadStudents(f);
  const inPeriod = (d) => d && String(d).slice(0, 10) >= f.from && String(d).slice(0, 10) <= f.to;
  const ids = new Set(students.map((s) => s.id));

  const { data: history, error } = await fetchAll(() =>
    supabase.from('student_level_history').select('student_id, old_level, new_level, changed_at, reason').gte('changed_at', `${f.from}T00:00:00Z`).lte('changed_at', `${f.to}T23:59:59Z`).order('id')
  );
  if (error) throw error;
  const changes = (history || []).filter((h) => ids.has(h.student_id));
  const certificates = (await optional(
    supabase.from('certificates').select('number, kind, program_title, level, issued_at, status, student_id, students(full_name)').eq('status', 'issued').gte('issued_at', `${f.from}T00:00:00Z`).lte('issued_at', `${f.to}T23:59:59Z`).order('issued_at')
  )).filter((c) => ids.has(c.student_id));

  const byMonth = countBy(students.filter((s) => inPeriod(s.created_at)), (s) => s.created_at.slice(0, 7)).sort((a, b) => a[0].localeCompare(b[0]));
  const byService = new Map();
  for (const s of students) {
    const k = s.services?.name || 'Sans service';
    const e = byService.get(k) || { active: 0, inactive: 0 };
    if (s.deleted_at) e.inactive += 1;
    else e.active += 1;
    byService.set(k, e);
  }
  const names = new Map(students.map((s) => [s.id, s.full_name]));

  return [
    {
      title: 'Administration',
      kpis: [
        { label: 'Nouvelles inscriptions', value: students.filter((s) => inPeriod(s.created_at)).length },
        { label: 'Changements de niveau', value: changes.length },
        { label: 'Désactivations', value: students.filter((s) => inPeriod(s.deleted_at)).length },
        { label: 'Certificats délivrés', value: certificates.length },
      ],
      tables: [
        { title: 'Évolution des inscriptions', columns: ['Mois', 'Inscriptions'], rows: byMonth },
        { title: 'Changements de niveau', columns: ['Date', 'Étudiant', 'Ancien niveau', 'Nouveau niveau', 'Motif'], rows: changes.map((h) => [String(h.changed_at).slice(0, 10), names.get(h.student_id) || '', h.old_level ?? '', h.new_level, h.reason || '']) },
        { title: 'Situation par service', columns: ['Service', 'Actifs', 'Inactifs'], rows: [...byService.entries()].map(([k, v]) => [k, v.active, v.inactive]) },
        { title: 'Certificats délivrés', columns: ['Date', 'Numéro', 'Étudiant', 'Formation', 'Niveau'], rows: certificates.map((c) => [String(c.issued_at).slice(0, 10), c.number, c.students?.full_name || '', c.program_title, c.level ?? '']) },
      ],
    },
  ];
}

const BUILDERS = { students: studentsReport, attendance: attendanceReport, pedagogy: pedagogyReport, admin: adminReport };

async function describeFilters(f) {
  const parts = [];
  if (f.academicYear) parts.push(`Année académique ${f.academicYear}`);
  if (f.serviceId) {
    const { data } = await supabase.from('services').select('name').eq('id', f.serviceId).maybeSingle();
    parts.push(`Service : ${data?.name || f.serviceId}`);
  }
  if (f.level !== undefined && Number.isFinite(f.level)) parts.push(`Niveau ${f.level}`);
  if (f.sessionId) parts.push('Séance sélectionnée');
  if (f.studentId) {
    const { data } = await supabase.from('students').select('full_name').eq('id', f.studentId).maybeSingle();
    parts.push(`Étudiant : ${data?.full_name || ''}`);
  }
  if (f.method) parts.push(`Méthode : ${f.method}`);
  return parts;
}

async function buildReport(type, query) {
  if (!BUILDERS[type]) throw new ReportError(404, 'Type de rapport inconnu');
  const f = await normalizeFilters(query);
  const sections = await BUILDERS[type](f);
  return {
    type,
    title: TYPES[type],
    academy: 'Académie de la Grâce',
    period: { from: f.from, to: f.to },
    filters: await describeFilters(f),
    generatedAt: new Date().toISOString(),
    sections,
  };
}

// ---------------------------------------------------------------------------
// Export Excel
// ---------------------------------------------------------------------------
async function toExcel(report) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Académie de la Grâce';
  wb.created = new Date();
  const ws = wb.addWorksheet('Synthèse');
  ws.addRow([report.academy]).font = { bold: true, size: 14 };
  ws.addRow([report.title]).font = { bold: true, size: 12 };
  ws.addRow([`Période : du ${report.period.from} au ${report.period.to}`]);
  if (report.filters.length) ws.addRow([`Filtres : ${report.filters.join(' · ')}`]);
  ws.addRow([`Généré le ${new Date(report.generatedAt).toLocaleString('fr-FR')}`]);
  ws.addRow([]);
  for (const section of report.sections) {
    ws.addRow([section.title]).font = { bold: true };
    for (const k of section.kpis) ws.addRow([k.label, k.value]);
    ws.addRow([]);
  }
  ws.getColumn(1).width = 40;
  ws.getColumn(2).width = 18;

  const used = new Set();
  for (const section of report.sections) {
    for (const t of section.tables) {
      let name = t.title.replace(/[\\/*?:[\]]/g, '').slice(0, 28) || 'Tableau';
      while (used.has(name)) name = `${name.slice(0, 25)}_${used.size}`;
      used.add(name);
      const sheet = wb.addWorksheet(name);
      sheet.addRow([t.title]).font = { bold: true };
      sheet.addRow([`${report.academy} — du ${report.period.from} au ${report.period.to}`]);
      sheet.addRow([]);
      const header = sheet.addRow(t.columns);
      header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      header.eachCell((c) => {
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F2D82' } };
      });
      for (const r of t.rows) sheet.addRow(r);
      t.columns.forEach((c, i) => {
        sheet.getColumn(i + 1).width = Math.min(Math.max(String(c).length + 4, 12), 45);
      });
      sheet.views = [{ state: 'frozen', ySplit: 4 }];
    }
  }
  return wb.xlsx.writeBuffer();
}

// ---------------------------------------------------------------------------
// Rapports automatiques (hebdomadaires et mensuels)
// ---------------------------------------------------------------------------
function isoWeek(d) {
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  return `${date.getUTCFullYear()}-W${String(Math.ceil(((date - yearStart) / 86400000 + 1) / 7)).padStart(2, '0')}`;
}

async function saveGenerated(kind, periodKey, from, to, actor = null) {
  const data = {};
  for (const type of Object.keys(TYPES)) data[type] = await buildReport(type, { from, to });
  const title = kind === 'weekly' ? `Rapport hebdomadaire ${periodKey}` : kind === 'monthly' ? `Rapport mensuel ${periodKey}` : `Rapport du ${from} au ${to}`;
  const { data: row, error } = await supabase
    .from('generated_reports')
    .insert({ kind, period_key: periodKey, title, period_from: from, period_to: to, data, created_by: actor?.id || null })
    .select('id, title')
    .single();
  if (error) {
    if (error.code === '23505') return null;
    throw error;
  }
  return row;
}

async function runScheduled() {
  const cfg = await settings.get('reports');
  const now = new Date();
  const done = [];
  const { runOnce } = require('../jobs');
  const { notifySuperadmins } = require('./notifyService');

  if (cfg.weekly) {
    // Semaine précédente (lundi -> dimanche)
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    end.setUTCDate(end.getUTCDate() - (end.getUTCDay() || 7)); // dimanche dernier
    const start = new Date(end);
    start.setUTCDate(start.getUTCDate() - 6);
    const key = isoWeek(start);
    const r = await runOnce('report_weekly', key, () => saveGenerated('weekly', key, start.toISOString().slice(0, 10), end.toISOString().slice(0, 10)));
    if (r && !r.skipped && r.id) done.push(r);
  }
  if (cfg.monthly) {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0));
    const key = start.toISOString().slice(0, 7);
    const r = await runOnce('report_monthly', key, () => saveGenerated('monthly', key, start.toISOString().slice(0, 10), end.toISOString().slice(0, 10)));
    if (r && !r.skipped && r.id) done.push(r);
  }
  // Fin d'année académique : rapport de l'année écoulée, le premier jour de la nouvelle
  const { startMonth } = await settings.get('academic');
  if (now.getUTCMonth() + 1 === startMonth) {
    const prevYear = settings.academicYearSync(new Date(Date.UTC(now.getUTCFullYear(), startMonth - 2, 15)), startMonth);
    const range = settings.academicYearRange(prevYear, startMonth);
    const r = await runOnce('report_year', prevYear, () => saveGenerated('year', prevYear, range.from, range.to));
    if (r && !r.skipped && r.id) done.push(r);
  }

  if (done.length) {
    await notifySuperadmins({
      title: 'Nouveaux rapports disponibles',
      message: done.map((d) => d.title).join(' · '),
      type: 'report',
      link: '/dashboard/superadmin/reports',
    });
  }
  return { generated: done.length };
}

async function listGenerated({ page = 1, pageSize = 20 }) {
  const size = Math.min(Math.max(parseInt(pageSize, 10) || 20, 1), 100);
  const p = Math.max(parseInt(page, 10) || 1, 1);
  const { data, error, count } = await supabase
    .from('generated_reports')
    .select('id, kind, period_key, title, period_from, period_to, created_at', { count: 'exact' })
    .order('created_at', { ascending: false })
    .range((p - 1) * size, p * size - 1);
  if (error) throw error;
  return { items: data || [], total: count || 0, page: p, pageSize: size };
}

async function getGenerated(id) {
  const { data, error } = await supabase.from('generated_reports').select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!data) throw new ReportError(404, 'Rapport introuvable');
  return data;
}

module.exports = { TYPES, buildReport, toExcel, runScheduled, listGenerated, getGenerated, saveGenerated, normalizeFilters, ReportError, isoWeek };

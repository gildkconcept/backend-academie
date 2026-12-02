// services/taughtCourseService.js
// Cours réellement dispensés (phase 4), distincts du catalogue (documents, quiz).
// Un cours « planifié » (status = planned, avec une heure) déclenche aussi les rappels push.
const supabase = require('../config/supabase');
const settings = require('../utils/settings');
const { fetchAll } = require('../utils/fetchAll');
const { logAudit } = require('./auditService');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

class CourseError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const COLUMNS = 'id, title, document_id, taught_on, starts_at, status, level, service_id, teacher, session_id, notes, academic_year, created_at, updated_at, created_by, updated_by, services(name), documents(title)';

function dto(c) {
  return {
    id: c.id,
    title: c.title,
    documentId: c.document_id,
    documentTitle: c.documents?.title || null,
    date: c.taught_on,
    startsAt: c.starts_at,
    status: c.status,
    level: c.level,
    serviceId: c.service_id,
    serviceName: c.services?.name || null,
    teacher: c.teacher,
    sessionId: c.session_id,
    notes: c.notes,
    academicYear: c.academic_year,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
  };
}

async function validate(input, { partial = false } = {}) {
  const out = {};
  const has = (k) => input[k] !== undefined;

  if (!partial || has('title')) {
    const title = String(input.title || '').trim();
    if (title.length < 2) throw new CourseError(400, 'Intitulé du cours obligatoire');
    out.title = title.slice(0, 200);
  }
  if (!partial || has('date')) {
    if (!DATE_RE.test(String(input.date || ''))) throw new CourseError(400, 'Date invalide (AAAA-MM-JJ)');
    out.taught_on = input.date;
    out.academic_year = await settings.academicYearOf(new Date(`${input.date}T12:00:00Z`));
  }
  if (has('startsAt')) {
    if (input.startsAt === null || input.startsAt === '') out.starts_at = null;
    else {
      const d = new Date(input.startsAt);
      if (Number.isNaN(d.getTime())) throw new CourseError(400, 'Heure de début invalide');
      out.starts_at = d.toISOString();
    }
  }
  if (has('status')) {
    if (!['planned', 'done', 'cancelled'].includes(input.status)) throw new CourseError(400, 'Statut invalide');
    out.status = input.status;
  }
  if (has('level')) {
    out.level = input.level === null || input.level === '' || input.level === 'all' ? null : parseInt(input.level, 10);
    if (out.level !== null && (!Number.isFinite(out.level) || out.level < 0 || out.level > 20)) throw new CourseError(400, 'Niveau invalide');
  }
  for (const [key, col] of [['serviceId', 'service_id'], ['documentId', 'document_id'], ['sessionId', 'session_id']]) {
    if (has(key)) {
      const v = input[key];
      if (v === null || v === '' || v === 'all') out[col] = null;
      else if (UUID_RE.test(String(v))) out[col] = v;
      else throw new CourseError(400, `${key} invalide`);
    }
  }
  if (has('teacher')) out.teacher = input.teacher ? String(input.teacher).trim().slice(0, 120) : null;
  if (has('notes')) out.notes = input.notes ? String(input.notes).trim().slice(0, 2000) : null;
  return out;
}

async function list({ from, to, level, serviceId, status, academicYear, search, page = 1, pageSize = 50 }) {
  const size = Math.min(Math.max(parseInt(pageSize, 10) || 50, 1), 200);
  const p = Math.max(parseInt(page, 10) || 1, 1);
  let q = supabase.from('taught_courses').select(COLUMNS, { count: 'exact' }).is('deleted_at', null).order('taught_on', { ascending: false }).order('created_at', { ascending: false });
  if (from && DATE_RE.test(from)) q = q.gte('taught_on', from);
  if (to && DATE_RE.test(to)) q = q.lte('taught_on', to);
  if (level && level !== 'all') q = q.eq('level', parseInt(level, 10));
  if (serviceId && serviceId !== 'all' && UUID_RE.test(serviceId)) q = q.eq('service_id', serviceId);
  if (status && ['planned', 'done', 'cancelled'].includes(status)) q = q.eq('status', status);
  if (academicYear) q = q.eq('academic_year', String(academicYear).slice(0, 9));
  if (search) q = q.ilike('title', `%${String(search).replace(/[%,()]/g, '')}%`);
  const { data, error, count } = await q.range((p - 1) * size, p * size - 1);
  if (error) throw error;
  return { items: (data || []).map(dto), total: count || 0, page: p, pageSize: size };
}

async function create(input, actor) {
  const row = await validate({ status: 'done', ...input });
  row.created_by = actor.id;
  row.updated_by = actor.id;
  const { data, error } = await supabase.from('taught_courses').insert(row).select(COLUMNS).single();
  if (error) throw error;
  logAudit({ actor, action: 'taught_course.create', entity: 'taught_course', entityId: data.id, summary: `${data.title} (${data.taught_on})`, changes: input });
  return dto(data);
}

async function update(id, input, actor) {
  if (!UUID_RE.test(String(id))) throw new CourseError(400, 'Identifiant invalide');
  const { data: before } = await supabase.from('taught_courses').select(COLUMNS).eq('id', id).is('deleted_at', null).maybeSingle();
  if (!before) throw new CourseError(404, 'Cours introuvable');
  const row = await validate(input, { partial: true });
  row.updated_by = actor.id;
  row.updated_at = new Date().toISOString();
  const { data, error } = await supabase.from('taught_courses').update(row).eq('id', id).select(COLUMNS).single();
  if (error) throw error;
  const changes = {};
  for (const [k, v] of Object.entries(row)) if (!['updated_by', 'updated_at'].includes(k) && before[k] !== v) changes[k] = { avant: before[k], après: v };
  logAudit({ actor, action: 'taught_course.update', entity: 'taught_course', entityId: id, summary: data.title, changes });
  return dto(data);
}

async function remove(id, actor) {
  if (!UUID_RE.test(String(id))) throw new CourseError(400, 'Identifiant invalide');
  const { data, error } = await supabase
    .from('taught_courses')
    .update({ deleted_at: new Date().toISOString(), updated_by: actor.id })
    .eq('id', id)
    .is('deleted_at', null)
    .select('id, title');
  if (error) throw error;
  if (!data || !data.length) throw new CourseError(404, 'Cours introuvable');
  logAudit({ actor, action: 'taught_course.delete', entity: 'taught_course', entityId: id, summary: data[0].title });
  return { success: true };
}

// Intitulés proposés : documents de la bibliothèque + cours déjà saisis (évite les doublons)
async function suggestions(search) {
  const term = String(search || '').replace(/[%,()]/g, '').trim();
  let dq = supabase.from('documents').select('id, title, level').order('title').limit(20);
  let cq = supabase.from('taught_courses').select('title').is('deleted_at', null).order('taught_on', { ascending: false }).limit(200);
  if (term) {
    dq = dq.ilike('title', `%${term}%`);
    cq = cq.ilike('title', `%${term}%`);
  }
  const [{ data: docs }, { data: past }] = await Promise.all([dq, cq]);
  const titles = [...new Set((past || []).map((c) => c.title))].slice(0, 20);
  return { documents: docs || [], titles };
}

// Niveau de l'étudiant à une date donnée (d'après l'historique des changements de niveau)
function levelAt(date, currentLevel, history) {
  const d = String(date);
  let level = null;
  for (const h of history) {
    if (String(h.changed_at).slice(0, 10) <= d) level = h.new_level;
  }
  if (level !== null) return level;
  const firstAfter = history.find((h) => String(h.changed_at).slice(0, 10) > d);
  return firstAfter ? firstAfter.old_level : currentLevel;
}

// Espace étudiant : cours dispensés correspondant à SON service, SON niveau à la date du cours,
// et à sa période d'inscription ; + cours planifiés à venir pour son niveau actuel.
async function forStudent(studentId, { academicYear } = {}) {
  const { data: student, error } = await supabase.from('students').select('id, level, service_id, created_at').eq('id', studentId).maybeSingle();
  if (error) throw error;
  if (!student) throw new CourseError(404, 'Étudiant introuvable');

  const { data: history } = await supabase
    .from('student_level_history')
    .select('old_level, new_level, changed_at')
    .eq('student_id', studentId)
    .order('changed_at');

  const since = String(student.created_at || '2000-01-01').slice(0, 10);
  const { data: rows, error: cErr } = await fetchAll(() => {
    let q = supabase
      .from('taught_courses')
      .select('id, title, taught_on, starts_at, status, level, service_id, teacher, academic_year, documents(title)')
      .is('deleted_at', null)
      .neq('status', 'cancelled')
      .gte('taught_on', since)
      .or(`service_id.is.null,service_id.eq.${student.service_id || '00000000-0000-0000-0000-000000000000'}`)
      .order('taught_on', { ascending: false })
      .order('id');
    if (academicYear) q = q.eq('academic_year', String(academicYear).slice(0, 9));
    return q;
  });
  if (cErr) throw cErr;

  const today = new Date().toISOString().slice(0, 10);
  const done = [];
  const upcoming = [];
  for (const c of rows || []) {
    if (c.status === 'planned') {
      if (c.taught_on >= today && (c.level === null || c.level === student.level)) upcoming.push(c);
      continue;
    }
    const lvl = levelAt(c.taught_on, student.level, history || []);
    if (c.level === null || c.level === lvl) done.push(c);
  }

  const toItem = (c) => ({
    id: c.id,
    title: c.title,
    date: c.taught_on,
    startsAt: c.starts_at,
    level: c.level,
    teacher: c.teacher || null,
    academicYear: c.academic_year,
    documentTitle: c.documents?.title || null,
  });
  const years = [...new Set((rows || []).map((c) => c.academic_year).filter(Boolean))].sort().reverse();
  return { items: done.map(toItem), upcoming: upcoming.reverse().map(toItem), academicYears: years };
}

module.exports = { list, create, update, remove, suggestions, forStudent, levelAt, CourseError };

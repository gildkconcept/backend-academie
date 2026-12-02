// services/certificateService.js
// Certificats et attestations (phase 6) avec QR de vérification publique.
//  - Génération automatique à la fin d'un niveau (promotion), selon des critères configurables.
//  - Si « validation requise » : l'attestation est préparée (pending) puis validée par un superadmin.
//  - Le QR contient un jeton aléatoire ; seule son empreinte est en base (comme la carte).
const crypto = require('crypto');
const supabase = require('../config/supabase');
const settings = require('../utils/settings');
const { fetchAll } = require('../utils/fetchAll');
const { hashToken, encryptToken, decryptToken, formatCardNumber } = require('./cardService');
const { notifyUsers } = require('./notifyService');
const { logAudit } = require('./auditService');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;

class CertificateError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const COLUMNS = 'id, number, student_id, kind, program_title, level, academic_year, status, criteria, issued_at, issued_by, revoked_at, revoked_reason, token_hash, token_enc, created_at, students(id, full_name, level, profile_image_url, services(name), student_cards(serial_no))';

function dto(c, { withToken = false } = {}) {
  const s = c.students || {};
  const card = Array.isArray(s.student_cards) ? s.student_cards[0] : s.student_cards;
  let verifyToken = null;
  if (withToken && c.status === 'issued' && c.token_enc) {
    const t = decryptToken(c.token_enc);
    if (t && hashToken(t) === c.token_hash) verifyToken = t;
  }
  return {
    id: c.id,
    number: c.number,
    kind: c.kind,
    kindLabel: c.kind === 'certificate' ? 'Certificat' : 'Attestation',
    programTitle: c.program_title,
    level: c.level,
    academicYear: c.academic_year,
    status: c.status,
    criteria: c.criteria,
    issuedAt: c.issued_at,
    revokedAt: c.revoked_at,
    revokedReason: c.revoked_reason,
    createdAt: c.created_at,
    student: { id: s.id, fullName: s.full_name, matricule: card ? formatCardNumber(card.serial_no) : null, serviceName: s.services?.name || null },
    ...(withToken ? { verifyToken } : {}),
  };
}

// Résultats de l'étudiant pour un niveau donné (présence pendant ce niveau, moyenne des évaluations du niveau)
async function evaluateCriteria(studentId, level) {
  const cfg = await settings.get('certificates');
  const { data: history } = await supabase.from('student_level_history').select('old_level, new_level, changed_at').eq('student_id', studentId).order('changed_at');
  // Période passée à ce niveau
  let from = null;
  let to = null;
  for (const h of history || []) {
    if (h.new_level === level) from = h.changed_at;
    if (h.old_level === level) to = h.changed_at;
  }

  const { data: rows, error } = await fetchAll(() => {
    let q = supabase.from('attendance').select('status, date').eq('student_id', studentId).order('id');
    if (from) q = q.gte('date', String(from).slice(0, 10));
    if (to) q = q.lte('date', String(to).slice(0, 10));
    return q;
  });
  if (error) throw error;
  const total = (rows || []).length;
  const attended = (rows || []).filter((r) => r.status === 'present' || r.status === 'late').length;
  const attendanceRate = total ? Math.round((attended / total) * 1000) / 10 : null;

  const { data: quizzes } = await supabase.from('quizzes').select('id').eq('level', level);
  const quizIds = (quizzes || []).map((q) => q.id);
  let average = null;
  let evaluations = 0;
  if (quizIds.length) {
    const { data: results } = await supabase.from('quiz_results').select('percentage').eq('student_id', studentId).in('quiz_id', quizIds);
    const vals = (results || []).map((r) => Number(r.percentage)).filter(Number.isFinite);
    evaluations = vals.length;
    average = vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10 : null;
  }

  const checks = [
    {
      label: `Présence ≥ ${cfg.minAttendanceRate} %`,
      ok: attendanceRate === null ? total === 0 && cfg.minAttendanceRate === 0 : attendanceRate >= cfg.minAttendanceRate,
      value: attendanceRate === null ? 'aucune séance' : `${attendanceRate} %`,
    },
    {
      label: `Moyenne des évaluations ≥ ${cfg.minQuizAverage} %`,
      ok: quizIds.length === 0 ? true : average !== null && average >= cfg.minQuizAverage,
      value: quizIds.length === 0 ? 'aucune évaluation au programme' : average === null ? 'aucune évaluation passée' : `${average} % (${evaluations}/${quizIds.length})`,
    },
  ];
  return { level, attendanceRate, sessions: total, average, evaluations, levelEvaluations: quizIds.length, checks, eligible: checks.every((c) => c.ok), evaluatedAt: new Date().toISOString() };
}

async function issueColumns() {
  const token = crypto.randomBytes(24).toString('base64url');
  return { token_hash: hashToken(token), token_enc: encryptToken(token) };
}

async function create(studentId, { level, kind = 'attestation', programTitle, force = false, auto = false }, actor) {
  if (!UUID_RE.test(String(studentId))) throw new CertificateError(400, 'Étudiant invalide');
  const cfg = await settings.get('certificates');
  const { data: student } = await supabase.from('students').select('id, full_name, level, deleted_at').eq('id', studentId).maybeSingle();
  if (!student || student.deleted_at) throw new CertificateError(404, 'Étudiant introuvable ou inactif');
  const lvl = level === undefined || level === null || level === '' ? student.level : parseInt(level, 10);
  if (!Number.isFinite(lvl)) throw new CertificateError(400, 'Niveau invalide');
  if (!['attestation', 'certificate'].includes(kind)) throw new CertificateError(400, 'Type invalide');

  const criteria = await evaluateCriteria(studentId, lvl);
  if (!criteria.eligible && !force) {
    if (auto) return { created: false, reason: 'criteria', criteria };
    throw Object.assign(new CertificateError(422, 'Les conditions de délivrance ne sont pas remplies'), { criteria });
  }

  const status = auto && cfg.requireApproval ? 'pending' : 'issued';
  const { data: number, error: nErr } = await supabase.rpc('next_certificate_number');
  if (nErr) throw nErr;
  const now = new Date().toISOString();
  const row = {
    number,
    student_id: studentId,
    kind,
    program_title: String(programTitle || cfg.programTitle).slice(0, 200),
    level: lvl,
    academic_year: await settings.academicYearOf(new Date()),
    status,
    criteria: { ...criteria, forced: Boolean(force && !criteria.eligible) },
    created_by: actor?.id && UUID_RE.test(actor.id) ? actor.id : null,
    ...(status === 'issued' ? { issued_at: now, issued_by: actor?.id || null, ...(await issueColumns()) } : {}),
  };
  const { data, error } = await supabase.from('certificates').insert(row).select(COLUMNS).single();
  if (error) {
    if (error.code === '23505') {
      if (auto) return { created: false, reason: 'exists' };
      throw new CertificateError(409, 'Un certificat valide ou en attente existe déjà pour ce niveau');
    }
    throw error;
  }
  logAudit({ actor, action: `certificate.${status === 'issued' ? 'issue' : 'prepare'}`, entity: 'certificate', entityId: data.id, summary: `${data.number} — ${student.full_name} (niveau ${lvl})` });
  if (status === 'issued') await notifyIssued(data);
  return { created: true, certificate: dto(data) };
}

async function notifyIssued(c) {
  await notifyUsers([c.student_id], {
    title: `${c.kind === 'certificate' ? 'Certificat' : 'Attestation'} disponible`,
    message: `Félicitations ! Votre ${c.kind === 'certificate' ? 'certificat' : 'attestation'} « ${c.program_title} »${c.level ? ` (niveau ${c.level})` : ''} est disponible dans votre espace.`,
    type: 'certificate',
    link: '/dashboard/student/certificates',
  });
}

async function approve(id, actor) {
  const { data: c } = await supabase.from('certificates').select(COLUMNS).eq('id', id).maybeSingle();
  if (!c) throw new CertificateError(404, 'Certificat introuvable');
  if (c.status !== 'pending') throw new CertificateError(409, 'Seul un certificat en attente peut être validé');
  const { data, error } = await supabase
    .from('certificates')
    .update({ status: 'issued', issued_at: new Date().toISOString(), issued_by: actor.id, updated_at: new Date().toISOString(), ...(await issueColumns()) })
    .eq('id', id)
    .eq('status', 'pending')
    .select(COLUMNS)
    .single();
  if (error) throw error;
  logAudit({ actor, action: 'certificate.approve', entity: 'certificate', entityId: id, summary: data.number });
  await notifyIssued(data);
  return dto(data);
}

async function reject(id, reason, actor) {
  const { data, error } = await supabase
    .from('certificates')
    .update({ status: 'rejected', revoked_reason: reason ? String(reason).slice(0, 300) : null, updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('status', 'pending')
    .select(COLUMNS);
  if (error) throw error;
  if (!data || !data.length) throw new CertificateError(409, 'Seul un certificat en attente peut être refusé');
  logAudit({ actor, action: 'certificate.reject', entity: 'certificate', entityId: id, summary: data[0].number });
  return dto(data[0]);
}

async function revoke(id, reason, actor) {
  const { data, error } = await supabase
    .from('certificates')
    .update({ status: 'revoked', revoked_at: new Date().toISOString(), revoked_by: actor.id, revoked_reason: reason ? String(reason).slice(0, 300) : null, updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('status', 'issued')
    .select(COLUMNS);
  if (error) throw error;
  if (!data || !data.length) throw new CertificateError(409, 'Seul un certificat délivré peut être révoqué');
  logAudit({ actor, action: 'certificate.revoke', entity: 'certificate', entityId: id, summary: data[0].number, changes: { reason } });
  return dto(data[0]);
}

async function list({ status, search, level, page = 1, pageSize = 30 }) {
  const size = Math.min(Math.max(parseInt(pageSize, 10) || 30, 1), 100);
  const p = Math.max(parseInt(page, 10) || 1, 1);
  let q = supabase.from('certificates').select(COLUMNS.replace('students(', 'students!inner('), { count: 'exact' }).order('created_at', { ascending: false });
  if (status && status !== 'all') q = q.eq('status', status);
  if (level && level !== 'all') q = q.eq('level', parseInt(level, 10));
  if (search) {
    const term = String(search).replace(/[%,()]/g, '');
    if (/^AG-CERT/i.test(term)) q = q.ilike('number', `%${term}%`);
    else q = q.ilike('students.full_name', `%${term}%`);
  }
  const { data, error, count } = await q.range((p - 1) * size, p * size - 1);
  if (error) throw error;
  const { data: all } = await supabase.from('certificates').select('status');
  const counts = {};
  for (const c of all || []) counts[c.status] = (counts[c.status] || 0) + 1;
  return { items: (data || []).map((c) => dto(c)), total: count || 0, page: p, pageSize: size, counts };
}

async function get(id, viewer) {
  if (!UUID_RE.test(String(id))) throw new CertificateError(400, 'Identifiant invalide');
  const { data } = await supabase.from('certificates').select(COLUMNS).eq('id', id).maybeSingle();
  if (!data) throw new CertificateError(404, 'Certificat introuvable');
  if (viewer.role === 'student' && (data.student_id !== viewer.id || data.status !== 'issued')) throw new CertificateError(404, 'Certificat introuvable');
  const cfg = await settings.get('certificates');
  return { ...dto(data, { withToken: true }), signatory: { name: cfg.signatoryName, title: cfg.signatoryTitle } };
}

async function mine(studentId) {
  const { data, error } = await supabase.from('certificates').select(COLUMNS).eq('student_id', studentId).in('status', ['issued', 'revoked']).order('issued_at', { ascending: false });
  if (error) throw error;
  return { items: (data || []).map((c) => dto(c)) };
}

async function verify(token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return { httpStatus: 404, body: { valid: false, status: 'unknown' } };
  const { data: c, error } = await supabase
    .from('certificates')
    .select('number, kind, program_title, level, academic_year, status, issued_at, revoked_at, students(full_name, student_cards(serial_no))')
    .eq('token_hash', hashToken(token))
    .maybeSingle();
  if (error) throw error;
  if (!c) return { httpStatus: 404, body: { valid: false, status: 'unknown' } };
  if (c.status === 'revoked') return { httpStatus: 200, body: { valid: false, status: 'revoked', number: c.number, revokedAt: c.revoked_at } };
  if (c.status !== 'issued') return { httpStatus: 404, body: { valid: false, status: 'unknown' } };
  const card = Array.isArray(c.students?.student_cards) ? c.students.student_cards[0] : c.students?.student_cards;
  return {
    httpStatus: 200,
    body: {
      valid: true,
      status: 'valid',
      number: c.number,
      kind: c.kind === 'certificate' ? 'Certificat' : 'Attestation',
      programTitle: c.program_title,
      level: c.level,
      academicYear: c.academic_year,
      issuedAt: c.issued_at,
      student: { fullName: c.students?.full_name || '', matricule: card ? formatCardNumber(card.serial_no) : null },
    },
  };
}

// Appelé après une promotion : attestation automatique du niveau terminé
function onPromotion(studentId, oldLevel, newLevel, actor) {
  Promise.resolve()
    .then(async () => {
      const cfg = await settings.get('certificates');
      if (!cfg.autoOnPromotion || oldLevel === null || oldLevel === undefined || !(newLevel > oldLevel)) return;
      const res = await create(studentId, { level: oldLevel, kind: 'attestation', auto: true }, actor);
      if (res.created && res.certificate.status === 'pending') {
        await require('./notifyService').notifySuperadmins({
          title: 'Attestation à valider',
          message: `${res.certificate.student.fullName} a terminé le niveau ${oldLevel} : attestation ${res.certificate.number} en attente de validation.`,
          type: 'certificate',
          link: '/dashboard/superadmin/certificates',
        });
      }
    })
    .catch((err) => {
      if (!['42P01', 'PGRST205'].includes(err?.code)) console.error('Attestation automatique non créée:', err.message);
    });
}

module.exports = { create, approve, reject, revoke, list, get, mine, verify, onPromotion, evaluateCriteria, CertificateError };

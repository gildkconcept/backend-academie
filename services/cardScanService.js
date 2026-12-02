// services/cardScanService.js
// Pointage des présences par scan de la carte étudiant (réservé au superadmin).
//
// PRINCIPE : on écrit dans la MÊME table `attendance` que le code de présence existant, avec
// method = 'card' au lieu de 'code'. Mêmes règles d'éligibilité (niveau), mêmes statistiques,
// même historique : aucun système de présences parallèle.

const supabase = require('../config/supabase');
const cardService = require('./cardService');

const { CardError, TOKEN_RE, UUID_RE, formatCardNumber, fetchAllRows } = cardService;

// Même convention que le code de présence existant (sessionService.createSession)
const todayString = () => new Date().toISOString().split('T')[0];

// Méthodes : valeur en base -> libellé du cahier des charges
const METHOD_LABELS = { code: 'CODE', card: 'QR_SCAN', manual: 'MANUEL', auto_mark: 'AUTO' };
const methodLabel = (m) => METHOD_LABELS[m] || (m ? String(m).toUpperCase() : null);

const STUDENT_COLUMNS = 'id, full_name, branch, level, profile_image_url, deleted_at, services(id, name)';

const result = (outcome, message, extra = {}) => ({
  ok: outcome === 'recorded' || outcome === 'upgraded',
  outcome,
  message,
  ...extra,
});

const studentInfo = (student, card) => ({
  id: student.id,
  fullName: student.full_name,
  photoUrl: student.profile_image_url || null,
  branch: student.branch || null,
  serviceName: student.services?.name || null,
  level: student.level ?? null,
  cardNumber: formatCardNumber(card.serial_no),
  matricule: formatCardNumber(card.serial_no),
});

function alreadyResult(prev, info) {
  const previous = { status: prev.previous_status, method: methodLabel(prev.previous_method), at: prev.previous_at };
  if (prev.previous_method === 'card') {
    return result('already_present', 'Présence déjà enregistrée.', { student: info, previous });
  }
  if (prev.previous_status === 'late') {
    return result('already_present', 'Cet étudiant est déjà enregistré en retard pour cette séance.', { student: info, previous });
  }
  return result('already_present', 'Cet étudiant est déjà marqué présent pour cette séance.', { student: info, previous });
}

// ---------------------------------------------------------------------------
// Scan d'une carte par un administrateur (son téléphone sert de lecteur).
// Le navigateur n'enregistre rien lui-même : toutes les vérifications sont ici.
// ---------------------------------------------------------------------------
async function scanCard({ sessionId, token, admin }) {
  if (!UUID_RE.test(String(sessionId || ''))) throw new CardError(400, 'Séance invalide');
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) {
    return result('invalid_card', 'QR code invalide : ce n\'est pas une carte de l\'Académie.');
  }

  // 1. La séance : elle doit exister et être celle du jour
  const { data: session, error: sessionError } = await supabase
    .from('sessions')
    .select('id, date, level')
    .eq('id', sessionId)
    .maybeSingle();
  if (sessionError) throw sessionError;
  if (!session) return result('session_not_found', 'Séance introuvable.');
  if (session.date !== todayString()) {
    return result('session_closed', "Cette séance est fermée (séance d'un autre jour).");
  }

  // 2. La carte (recherche par empreinte du jeton, jamais en clair)
  const { card, replaced } = await cardService.findCardByToken(token);
  if (!card && replaced) return result('revoked', 'Carte révoquée : elle a été remplacée. Pointage refusé.');
  if (!card) return result('invalid_card', 'Carte inconnue ou invalide.');

  const cardNumber = formatCardNumber(card.serial_no);
  if (card.status === 'revoked') return result('revoked', 'Carte révoquée. Pointage refusé.', { card: { cardNumber } });
  if (card.status === 'suspended') return result('suspended', 'Carte suspendue. Pointage refusé.', { card: { cardNumber } });

  // 3. L'étudiant
  const { data: student, error: studentError } = await supabase
    .from('students')
    .select(STUDENT_COLUMNS)
    .eq('id', card.student_id)
    .maybeSingle();
  if (studentError) throw studentError;
  if (!student) return result('student_not_found', 'Étudiant introuvable.', { card: { cardNumber } });
  if (student.deleted_at) return result('inactive', 'Étudiant inactif : pointage refusé.', { card: { cardNumber } });
  const info = studentInfo(student, card);

  // 4. Éligibilité : même règle que le code de présence
  if (session.level !== null && student.level !== session.level) {
    return result(
      'not_eligible',
      `Étudiant non autorisé pour cette séance : niveau ${student.level}, séance réservée au niveau ${session.level}.`,
      { student: info }
    );
  }

  // 5 + 6. Enregistrement atomique (même fonction et même règle d'unicité que le code)
  const { data, error } = await supabase.rpc('record_attendance', {
    p_student_id: student.id,
    p_session_id: session.id,
    p_date: session.date,
    p_method: 'card',
    p_status: 'present',
    p_recorded_by: admin?.id && UUID_RE.test(admin.id) ? admin.id : null,
    p_lat: null,
    p_lng: null,
  });
  if (error) {
    console.error('Erreur technique pointage par carte:', error.code, error.message);
    if (error.code === 'PGRST202' || error.code === '42883') {
      throw new CardError(503, 'Le pointage par carte n\'est pas encore initialisé (migration 02 à exécuter).');
    }
    throw error;
  }
  const row = Array.isArray(data) ? data[0] : data;
  if (row?.outcome === 'already') return alreadyResult(row, info);

  return result(row?.outcome === 'upgraded' ? 'upgraded' : 'recorded', 'Présence enregistrée avec succès !', {
    student: info,
    scannedAt: row?.recorded_at || new Date().toISOString(),
    method: 'QR_SCAN',
  });
}

// ---------------------------------------------------------------------------
// Séances du jour (celles créées par la génération de code existante)
// ---------------------------------------------------------------------------
const summarize = (rows) => {
  const counts = { present: 0, late: 0, absent: 0, byMethod: {} };
  for (const r of rows) {
    if (r.status === 'present') counts.present += 1;
    else if (r.status === 'late') counts.late += 1;
    else if (r.status === 'absent') counts.absent += 1;
    if (r.status === 'present' || r.status === 'late') {
      const method = methodLabel(r.method) || 'INCONNU';
      counts.byMethod[method] = (counts.byMethod[method] || 0) + 1;
    }
  }
  return counts;
};

async function listScannableSessions() {
  const { data: sessions, error } = await supabase
    .from('sessions')
    .select('id, code, date, level, created_at, expires_at')
    .eq('date', todayString())
    .order('created_at', { ascending: false });
  if (error) throw error;

  const list = sessions || [];
  if (!list.length) return [];

  const rows = await fetchAllRows(() =>
    supabase.from('attendance').select('session_id, status, method').in('session_id', list.map((s) => s.id)).order('id')
  );

  const now = Date.now();
  return list.map((s) => ({
    id: s.id,
    code: s.code,
    date: s.date,
    level: s.level,
    createdAt: s.created_at,
    expiresAt: s.expires_at,
    codeOpen: new Date(s.expires_at).getTime() > now,
    counts: summarize(rows.filter((r) => r.session_id === s.id)),
  }));
}

// Liste des présents d'une séance (tous moyens confondus) + compteurs
async function getSessionAttendance(sessionId) {
  if (!UUID_RE.test(String(sessionId || ''))) throw new CardError(400, 'Séance invalide');

  const { data: session, error: sessionError } = await supabase
    .from('sessions')
    .select('id, code, date, level, expires_at')
    .eq('id', sessionId)
    .maybeSingle();
  if (sessionError) throw sessionError;
  if (!session) throw new CardError(404, 'Séance introuvable');

  const rows = await fetchAllRows(() =>
    supabase.from('attendance').select('status, method').eq('session_id', sessionId).order('id')
  );

  const { data: present, error } = await supabase
    .from('attendance')
    .select('status, method, scanned_at, recorded_by, students(id, full_name, branch, level, profile_image_url, services(name))')
    .eq('session_id', sessionId)
    .in('status', ['present', 'late'])
    .order('scanned_at', { ascending: false })
    .limit(300);
  if (error) throw error;

  // Nom de l'administrateur qui a pointé (scan de carte, pointage manuel)
  const adminIds = [...new Set((present || []).map((a) => a.recorded_by).filter(Boolean))];
  let adminNames = new Map();
  if (adminIds.length) {
    const { data: admins } = await supabase.from('users').select('id, name').in('id', adminIds);
    adminNames = new Map((admins || []).map((u) => [u.id, u.name]));
  }

  return {
    session: {
      id: session.id,
      code: session.code,
      date: session.date,
      level: session.level,
      expiresAt: session.expires_at,
    },
    counts: summarize(rows),
    items: (present || []).map((a) => ({
      studentId: a.students?.id || null,
      fullName: a.students?.full_name || 'Étudiant',
      photoUrl: a.students?.profile_image_url || null,
      branch: a.students?.branch || null,
      serviceName: a.students?.services?.name || null,
      level: a.students?.level ?? null,
      status: a.status,
      method: methodLabel(a.method),
      recordedBy: a.recorded_by ? adminNames.get(a.recorded_by) || 'Administrateur' : null,
      scannedAt: a.scanned_at,
    })),
  };
}

module.exports = { scanCard, listScannableSessions, getSessionAttendance, methodLabel };
// services/cardService.js
// Carte étudiante numérique (v3.0).
//
// Principes :
//  - AUCUNE donnée de profil n'est copiée dans student_cards : nom, photo, service,
//    niveau sont lus dans students à chaque affichage (la carte est toujours à jour).
//  - Le QR code contient un jeton aléatoire de 192 bits, sans rapport avec le matricule.
//  - En base, le jeton n'est JAMAIS stocké en clair :
//      token_hash = SHA-256 du jeton (sert à le retrouver lors d'un scan) ;
//      token_enc  = jeton chiffré AES-256-GCM (sert à réafficher le même QR à l'étudiant).
//    Une copie de la base ne permet donc ni de fabriquer ni de lire un QR valide.
//  - Cycle de vie : active -> suspended -> active ; revoked (définitif) ; renouvellement
//    (perte, compromission) = nouveau jeton, l'ancien répond « carte révoquée ».
const crypto = require('crypto');
const supabase = require('../config/supabase');
const settings = require('../utils/settings');

const TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES = ['active', 'suspended', 'revoked'];

class CardError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Jetons
// ---------------------------------------------------------------------------
const newToken = () => crypto.randomBytes(24).toString('base64url'); // 32 caractères
const hashToken = (token) => crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');

let warnedKey = false;
function encryptionKey() {
  const raw = process.env.CARD_TOKEN_KEY;
  if (raw) {
    const buf = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : crypto.createHash('sha256').update(raw).digest();
    return buf;
  }
  if (!warnedKey) {
    warnedKey = true;
    console.warn('⚠️ CARD_TOKEN_KEY absent du .env : clé des cartes dérivée de JWT_SECRET. Définissez CARD_TOKEN_KEY (openssl rand -hex 32) et ne la changez plus.');
  }
  return crypto.createHash('sha256').update(`card-token:${process.env.JWT_SECRET || ''}`).digest();
}

function encryptToken(token) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const enc = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return `v1.${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${enc.toString('base64url')}`;
}

function decryptToken(value) {
  try {
    const [v, iv, tag, enc] = String(value || '').split('.');
    if (v !== 'v1') return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(enc, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    return null; // clé changée ou donnée altérée
  }
}

function tokenColumns(token) {
  return { token_hash: hashToken(token), token_enc: encryptToken(token), verify_token: null };
}

// ---------------------------------------------------------------------------
// Lecture
// ---------------------------------------------------------------------------
const showPhotoOnVerify = () => String(process.env.CARD_VERIFY_SHOW_PHOTO || 'true').toLowerCase() !== 'false';

const STUDENT_COLUMNS = 'id, full_name, prenom, nom, branch, level, phone, profile_image_url, created_at, deleted_at, service_id, services(id, name)';
const CARD_COLUMNS = 'id, student_id, serial_no, status, issued_at, revoked_at, revoked_reason, suspended_at, suspended_reason, renewed_at, token_version, token_hash, token_enc, verify_token';

const formatCardNumber = (serialNo) => `AG-${String(serialNo).padStart(6, '0')}`;

const dbError = (error) => {
  if (error && (error.code === '42P01' || error.code === 'PGRST205' || error.code === '42703' || error.code === 'PGRST204')) {
    return new CardError(503, "La carte étudiante n'est pas encore initialisée (migration 02 à exécuter).");
  }
  return error;
};

async function getStudent(studentId, { includeDeleted = false } = {}) {
  let query = supabase.from('students').select(STUDENT_COLUMNS).eq('id', studentId);
  if (!includeDeleted) query = query.is('deleted_at', null);
  const { data, error } = await query.maybeSingle();
  if (error) throw error;
  return data;
}

async function findCardByStudent(studentId) {
  const { data, error } = await supabase.from('student_cards').select(CARD_COLUMNS).eq('student_id', studentId).maybeSingle();
  if (error) throw dbError(error);
  return data;
}

async function logCardEvent(card, action, { reason = null, actor = null } = {}) {
  const { error } = await supabase.from('card_events').insert({
    card_id: card?.id ? String(card.id) : null,
    student_id: card.student_id,
    action,
    reason: reason ? String(reason).slice(0, 300) : null,
    actor_id: actor?.id && UUID_RE.test(actor.id) ? actor.id : null,
    actor_role: actor?.role || null,
  });
  if (error) console.error('Historique de carte non enregistré:', error.message);
}

// Crée la carte la première fois (à l'inscription en arrière-plan, ou à la première ouverture)
async function getOrCreateCard(studentId) {
  const existing = await findCardByStudent(studentId);
  if (existing) return existing;

  const token = newToken();
  const { data, error } = await supabase
    .from('student_cards')
    .insert({ student_id: studentId, status: 'active', ...tokenColumns(token) })
    .select(CARD_COLUMNS)
    .single();
  if (error) {
    if (error.code === '23505') {
      const again = await findCardByStudent(studentId);
      if (again) return again;
    }
    throw dbError(error);
  }
  await logCardEvent(data, 'created');
  return data;
}

// Jeton en clair pour afficher le QR (carte de l'étudiant, PDF)
async function revealToken(card) {
  if (card.token_enc) {
    const token = decryptToken(card.token_enc);
    if (token && hashToken(token) === card.token_hash) return token;
  }
  if (card.verify_token) {
    // Ancien jeton encore en clair : on le sécurise au passage (le QR imprimé reste valide)
    await secureOne(card);
    return card.verify_token;
  }
  if (card.status === 'revoked') return null;
  // Clé de chiffrement changée : on émet un nouveau jeton (l'ancien QR devient révoqué)
  const renewed = await renewCard(card.student_id, { reason: 'Clé de chiffrement des cartes modifiée', actor: null, system: true });
  return renewed.token;
}

async function secureOne(card) {
  if (!card.verify_token) return false;
  const { error } = await supabase
    .from('student_cards')
    .update({ token_hash: hashToken(card.verify_token), token_enc: encryptToken(card.verify_token), verify_token: null })
    .eq('id', card.id)
    .not('verify_token', 'is', null);
  if (error) throw dbError(error);
  await logCardEvent(card, 'secured', { reason: 'Jeton chiffré (migration v3)' });
  return true;
}

// Tâche automatique : chiffre les jetons encore en clair (cartes créées avant la v3)
async function secureLegacyTokens() {
  let secured = 0;
  for (let round = 0; round < 50; round++) {
    const { data, error } = await supabase.from('student_cards').select('id, student_id, verify_token').not('verify_token', 'is', null).limit(200);
    if (error) throw dbError(error);
    if (!data || !data.length) break;
    for (const card of data) if (await secureOne(card)) secured += 1;
  }
  return { secured };
}

async function academicInfo(student) {
  const year = await settings.academicYearOf(new Date());
  return { academicYear: year };
}

function studentDto(s) {
  return {
    id: s.id,
    fullName: s.full_name,
    firstName: s.prenom || null,
    lastName: s.nom || null,
    branch: s.branch || null,
    level: s.level ?? null,
    serviceId: s.service_id || s.services?.id || null,
    serviceName: s.services?.name || null,
    profileImageUrl: s.profile_image_url || null,
    registeredAt: s.created_at || null,
    active: !s.deleted_at,
  };
}

function cardDto(card) {
  return {
    cardNumber: formatCardNumber(card.serial_no),
    status: card.status,
    issuedAt: card.issued_at,
    renewedAt: card.renewed_at || null,
    suspendedAt: card.suspended_at || null,
    suspendedReason: card.suspended_reason || null,
    revokedAt: card.revoked_at || null,
    revokedReason: card.revoked_reason || null,
    version: card.token_version || 1,
  };
}

// ---------------------------------------------------------------------------
// Carte PRIVÉE de l'étudiant connecté
// ---------------------------------------------------------------------------
async function getMyCard(studentId) {
  const student = await getStudent(studentId);
  if (!student) throw new CardError(404, 'Étudiant introuvable');

  let card = await getOrCreateCard(studentId);
  const token = card.status === 'revoked' ? null : await revealToken(card);
  card = (await findCardByStudent(studentId)) || card;
  const { academicYear } = await academicInfo(student);

  return {
    card: {
      ...cardDto(card),
      academicYear,
      // Le QR n'est affiché que pour une carte utilisable
      verifyToken: card.status === 'revoked' ? null : token,
    },
    student: studentDto(student),
  };
}

// ---------------------------------------------------------------------------
// Vérification PUBLIQUE (aucune connexion) : le strict nécessaire
// ---------------------------------------------------------------------------
async function findCardByToken(token) {
  const { data, error } = await supabase.from('student_cards').select(CARD_COLUMNS).eq('token_hash', hashToken(token)).maybeSingle();
  if (error) throw dbError(error);
  if (data) return { card: data, replaced: null };

  // Jeton remplacé (carte perdue ou compromise) ?
  const { data: old, error: oldError } = await supabase
    .from('card_revoked_tokens')
    .select('student_id, revoked_at, reason')
    .eq('token_hash', hashToken(token))
    .maybeSingle();
  if (oldError) throw dbError(oldError);
  return { card: null, replaced: old || null };
}

async function verifyCard(token) {
  const unknown = { httpStatus: 404, body: { valid: false, status: 'unknown' } };
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return unknown;

  const { card, replaced } = await findCardByToken(token);
  if (!card && replaced) {
    return { httpStatus: 200, body: { valid: false, status: 'revoked', revokedAt: replaced.revoked_at, replaced: true } };
  }
  if (!card) return unknown;

  const cardNumber = formatCardNumber(card.serial_no);
  if (card.status === 'revoked') {
    return { httpStatus: 200, body: { valid: false, status: 'revoked', cardNumber, revokedAt: card.revoked_at } };
  }

  const student = await getStudent(card.student_id, { includeDeleted: true });
  if (!student || student.deleted_at) {
    return { httpStatus: 200, body: { valid: false, status: 'inactive', cardNumber } };
  }
  if (card.status === 'suspended') {
    return { httpStatus: 200, body: { valid: false, status: 'suspended', cardNumber, suspendedAt: card.suspended_at } };
  }

  const { academicYear } = await academicInfo(student);
  return {
    httpStatus: 200,
    body: {
      valid: true,
      status: 'valid',
      cardNumber,
      issuedAt: card.issued_at,
      student: {
        fullName: student.full_name,
        matricule: cardNumber,
        serviceName: student.services?.name || null,
        level: student.level ?? null,
        academicYear,
        photoUrl: showPhotoOnVerify() ? student.profile_image_url || null : null,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Administration (superadmin)
// ---------------------------------------------------------------------------
function cleanReason(reason) {
  return typeof reason === 'string' ? reason.trim().slice(0, 200) || null : null;
}

async function loadForAdmin(studentId) {
  if (!UUID_RE.test(String(studentId))) throw new CardError(400, 'Identifiant étudiant invalide');
  const student = await getStudent(studentId, { includeDeleted: true });
  if (!student) throw new CardError(404, 'Étudiant introuvable');
  const card = await getOrCreateCard(studentId);
  return { student, card };
}

async function suspendCard(studentId, { reason, actor } = {}) {
  const { card } = await loadForAdmin(studentId);
  if (card.status === 'revoked') throw new CardError(409, 'Carte révoquée : utilisez « Remplacer la carte »');
  if (card.status === 'suspended') return { cardNumber: formatCardNumber(card.serial_no), status: 'suspended' };
  const { error } = await supabase
    .from('student_cards')
    .update({ status: 'suspended', suspended_at: new Date().toISOString(), suspended_reason: cleanReason(reason) })
    .eq('id', card.id);
  if (error) throw dbError(error);
  await logCardEvent(card, 'suspended', { reason, actor });
  return { cardNumber: formatCardNumber(card.serial_no), status: 'suspended' };
}

async function reactivateCard(studentId, { actor } = {}) {
  const { card } = await loadForAdmin(studentId);
  if (card.status === 'revoked') {
    throw new CardError(409, 'Une carte révoquée ne peut pas être réactivée : utilisez « Remplacer la carte »');
  }
  if (card.status === 'active') return { cardNumber: formatCardNumber(card.serial_no), status: 'active' };
  const { error } = await supabase
    .from('student_cards')
    .update({ status: 'active', suspended_at: null, suspended_reason: null })
    .eq('id', card.id);
  if (error) throw dbError(error);
  await logCardEvent(card, 'reactivated', { actor });
  return { cardNumber: formatCardNumber(card.serial_no), status: 'active' };
}

async function revokeCard(studentId, { reason, actor } = {}) {
  const { card } = await loadForAdmin(studentId);
  if (card.status === 'revoked') return { cardNumber: formatCardNumber(card.serial_no), status: 'revoked' };
  const { error } = await supabase
    .from('student_cards')
    .update({
      status: 'revoked',
      revoked_at: new Date().toISOString(),
      revoked_reason: cleanReason(reason),
      revoked_by: actor?.id && UUID_RE.test(actor.id) ? actor.id : null,
    })
    .eq('id', card.id);
  if (error) throw dbError(error);
  await logCardEvent(card, 'revoked', { reason, actor });
  return { cardNumber: formatCardNumber(card.serial_no), status: 'revoked' };
}

// Remplacement (perte, vol, compromission) : nouveau jeton, l'ancien est invalidé
async function renewCard(studentId, { reason, actor, system = false } = {}) {
  const { card } = system ? { card: await findCardByStudent(studentId) } : await loadForAdmin(studentId);
  if (!card) throw new CardError(404, 'Carte introuvable');

  if (card.token_hash) {
    const { error: oldError } = await supabase
      .from('card_revoked_tokens')
      .upsert({ token_hash: card.token_hash, student_id: card.student_id, reason: cleanReason(reason) || 'Carte remplacée' }, { onConflict: 'token_hash' });
    if (oldError) throw dbError(oldError);
  }

  const token = newToken();
  const { error } = await supabase
    .from('student_cards')
    .update({
      ...tokenColumns(token),
      status: 'active',
      renewed_at: new Date().toISOString(),
      token_version: (card.token_version || 1) + 1,
      suspended_at: null,
      suspended_reason: null,
      revoked_at: null,
      revoked_reason: null,
      revoked_by: null,
    })
    .eq('id', card.id);
  if (error) throw dbError(error);
  await logCardEvent(card, 'renewed', { reason, actor });
  return { cardNumber: formatCardNumber(card.serial_no), status: 'active', token };
}

// Compatibilité avec les anciennes routes /revoke et /reactivate
async function setCardStatus(studentId, status, { reason, adminId } = {}) {
  const actor = adminId ? { id: adminId, role: 'superadmin' } : null;
  if (status === 'revoked') return revokeCard(studentId, { reason, actor });
  return reactivateCard(studentId, { actor });
}

async function getCardAdmin(studentId) {
  const { student, card } = await loadForAdmin(studentId);
  const { data: events } = await supabase
    .from('card_events')
    .select('id, action, reason, actor_id, actor_role, created_at')
    .eq('student_id', studentId)
    .order('created_at', { ascending: false })
    .limit(100);

  const actorIds = [...new Set((events || []).map((e) => e.actor_id).filter(Boolean))];
  let names = new Map();
  if (actorIds.length) {
    const { data: users } = await supabase.from('users').select('id, name').in('id', actorIds);
    names = new Map((users || []).map((u) => [u.id, u.name]));
  }
  const token = card.status === 'revoked' ? null : await revealToken(card);
  const { academicYear } = await academicInfo(student);
  return {
    student: studentDto(student),
    card: { ...cardDto(card), academicYear, verifyToken: token },
    events: (events || []).map((e) => ({ ...e, actor_name: e.actor_id ? names.get(e.actor_id) || null : null })),
  };
}

// Liste paginée des cartes (avec les étudiants qui n'en ont pas encore)
async function listCards({ search, status, serviceId, level, page = 1, pageSize = 30 }) {
  const size = Math.min(Math.max(parseInt(pageSize, 10) || 30, 1), 100);
  const p = Math.max(parseInt(page, 10) || 1, 1);
  const cardsJoin = status && STATUSES.includes(status) ? 'student_cards!inner' : 'student_cards';

  let q = supabase
    .from('students')
    .select(`id, full_name, level, branch, profile_image_url, deleted_at, services(name), ${cardsJoin}(serial_no, status, issued_at, renewed_at, suspended_at, revoked_at)`, { count: 'exact' })
    .is('deleted_at', null)
    .order('full_name')
    .order('id');
  if (status && STATUSES.includes(status)) q = q.eq('student_cards.status', status);
  if (serviceId && serviceId !== 'all') q = q.eq('service_id', serviceId);
  if (level && level !== 'all') q = q.eq('level', parseInt(level, 10));
  if (search) {
    const term = String(search).trim().replace(/[%,()]/g, '');
    const m = /^AG-?0*(\d+)$/i.exec(term);
    if (m) {
      const { data: c } = await supabase.from('student_cards').select('student_id').eq('serial_no', parseInt(m[1], 10));
      q = q.in('id', (c || []).map((x) => x.student_id).concat(['00000000-0000-0000-0000-000000000000']));
    } else if (term) {
      q = q.ilike('full_name', `%${term}%`);
    }
  }
  const { data, error, count } = await q.range((p - 1) * size, p * size - 1);
  if (error) throw dbError(error);
  return {
    items: (data || []).map((s) => {
      const c = Array.isArray(s.student_cards) ? s.student_cards[0] : s.student_cards;
      return {
        studentId: s.id,
        fullName: s.full_name,
        level: s.level,
        branch: s.branch,
        serviceName: s.services?.name || null,
        photoUrl: s.profile_image_url || null,
        card: c ? { cardNumber: formatCardNumber(c.serial_no), status: c.status, issuedAt: c.issued_at, renewedAt: c.renewed_at } : null,
      };
    }),
    total: count || 0,
    page: p,
    pageSize: size,
  };
}

// ---------------------------------------------------------------------------
// Création automatique des cartes
// ---------------------------------------------------------------------------
function ensureCardInBackground(studentId) {
  Promise.resolve()
    .then(() => getOrCreateCard(studentId))
    .catch((err) => console.error('⚠️ Carte étudiant non créée (elle le sera à la première ouverture):', err.message));
}

async function fetchAllRows(buildQuery) {
  const pageSize = 1000;
  const rows = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await buildQuery().range(from, from + pageSize - 1);
    if (error) throw dbError(error);
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return rows;
}

async function findStudentsWithoutCard() {
  const students = await fetchAllRows(() => supabase.from('students').select('id').is('deleted_at', null).order('id'));
  const cards = await fetchAllRows(() => supabase.from('student_cards').select('student_id').order('student_id'));
  const withCard = new Set(cards.map((c) => c.student_id));
  return { totalActive: students.length, missing: students.map((s) => s.id).filter((id) => !withCard.has(id)) };
}

async function countMissingCards() {
  const { totalActive, missing } = await findStudentsWithoutCard();
  return { totalActive, missing: missing.length };
}

async function backfillMissingCards() {
  const { totalActive, missing } = await findStudentsWithoutCard();
  let created = 0;
  for (let i = 0; i < missing.length; i += 200) {
    const rows = missing.slice(i, i + 200).map((id) => ({ student_id: id, status: 'active', ...tokenColumns(newToken()) }));
    const { data, error } = await supabase
      .from('student_cards')
      .upsert(rows, { onConflict: 'student_id', ignoreDuplicates: true })
      .select('id, student_id');
    if (error) throw dbError(error);
    created += (data || []).length;
    if (data && data.length) {
      await supabase.from('card_events').insert(data.map((c) => ({ card_id: String(c.id), student_id: c.student_id, action: 'created', reason: 'Création groupée' })));
    }
  }
  const { secured } = await secureLegacyTokens();
  return { totalActive, alreadyHadCard: totalActive - missing.length, created, secured };
}

module.exports = {
  CardError,
  TOKEN_RE,
  UUID_RE,
  hashToken,
  encryptToken,
  decryptToken,
  formatCardNumber,
  getStudent,
  getMyCard,
  verifyCard,
  findCardByToken,
  setCardStatus,
  suspendCard,
  reactivateCard,
  revokeCard,
  renewCard,
  getCardAdmin,
  listCards,
  getOrCreateCard,
  ensureCardInBackground,
  fetchAllRows,
  countMissingCards,
  backfillMissingCards,
  secureLegacyTokens,
  studentDto,
};

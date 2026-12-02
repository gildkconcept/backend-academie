// Tests unitaires v3.0 : `npm test` (aucune base réelle n'est utilisée)
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_secret_test_secret_test_secret_42';
process.env.CARD_TOKEN_KEY = 'a'.repeat(64);
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { createFake, op } = require('./fakeSupabase');

// Le client Supabase est remplacé avant de charger les services
let handler = () => ({ data: null, error: null });
const fake = createFake((q) => handler(q));
require.cache[require.resolve('../config/supabase')] = { id: 'supabase', filename: path.resolve(__dirname, '../config/supabase.js'), loaded: true, exports: fake };

const cardService = require('../services/cardService');
const { scanCard, methodLabel } = require('../services/cardScanService');
const { evaluate } = require('../services/alertService');
const { levelAt } = require('../services/taughtCourseService');
const settings = require('../utils/settings');
const assistant = require('../services/assistantService');

const today = new Date().toISOString().split('T')[0];
const SESSION = '11111111-1111-1111-1111-111111111111';
const STUDENT = '22222222-2222-2222-2222-222222222222';
const TOKEN = 'A'.repeat(32);

// ---------------------------------------------------------------- jetons de carte
test('jeton de carte : chiffrement réversible, empreinte stable, falsification détectée', () => {
  const enc = cardService.encryptToken(TOKEN);
  assert.match(enc, /^v1\./);
  assert.equal(cardService.decryptToken(enc), TOKEN);
  assert.equal(cardService.hashToken(TOKEN), cardService.hashToken(TOKEN));
  assert.equal(cardService.hashToken(TOKEN).length, 64);
  const parts = enc.split('.');
  parts[3] = Buffer.from('autre').toString('base64url');
  assert.equal(cardService.decryptToken(parts.join('.')), null);
  assert.notEqual(cardService.encryptToken(TOKEN), enc, 'IV aléatoire');
});

// ---------------------------------------------------------------- scan QR
function scanWorld({ session = { id: SESSION, date: today, level: 2 }, card = { id: 'c', student_id: STUDENT, status: 'active', serial_no: 123 }, replaced = null, student = { id: STUDENT, full_name: 'Jean', level: 2, deleted_at: null, services: { name: 'Louange' } }, rpc = { outcome: 'inserted', recorded_at: new Date().toISOString() } } = {}) {
  const calls = [];
  handler = (q) => {
    calls.push(q);
    if (q.rpc === 'record_attendance') return { data: [rpc], error: null };
    if (q.table === 'sessions') return { data: session, error: null };
    if (q.table === 'student_cards') return { data: card, error: null };
    if (q.table === 'card_revoked_tokens') return { data: replaced, error: null };
    if (q.table === 'students') return { data: student, error: null };
    return { data: null, error: null };
  };
  return calls;
}

test('scan : QR qui n\'est pas une carte', async () => {
  scanWorld();
  const r = await scanCard({ sessionId: SESSION, token: 'https://exemple.com', admin: { id: STUDENT } });
  assert.equal(r.outcome, 'invalid_card');
  assert.equal(r.ok, false);
});

test('scan : présence enregistrée une fois, en QR_SCAN, avec l\'admin', async () => {
  const calls = scanWorld();
  const r = await scanCard({ sessionId: SESSION, token: TOKEN, admin: { id: STUDENT } });
  assert.equal(r.outcome, 'recorded');
  assert.equal(r.method, 'QR_SCAN');
  assert.equal(r.student.matricule, 'AG-000123');
  const rpc = calls.find((c) => c.rpc === 'record_attendance');
  assert.equal(rpc.args.p_method, 'card');
  assert.equal(rpc.args.p_recorded_by, STUDENT);
  const cardQuery = calls.find((c) => c.table === 'student_cards');
  assert.deepEqual(op(cardQuery.ops, 'eq'), ['eq', 'token_hash', cardService.hashToken(TOKEN)], 'recherche par empreinte, jamais en clair');
});

test('scan : déjà présent par CODE → refus du doublon', async () => {
  scanWorld({ rpc: { outcome: 'already', previous_status: 'present', previous_method: 'code', previous_at: 'x' } });
  const r = await scanCard({ sessionId: SESSION, token: TOKEN, admin: {} });
  assert.equal(r.outcome, 'already_present');
  assert.equal(r.previous.method, 'CODE');
  assert.equal(r.ok, false);
});

test('scan : carte suspendue, révoquée, remplacée', async () => {
  scanWorld({ card: { id: 'c', student_id: STUDENT, status: 'suspended', serial_no: 1 } });
  assert.equal((await scanCard({ sessionId: SESSION, token: TOKEN })).outcome, 'suspended');
  scanWorld({ card: { id: 'c', student_id: STUDENT, status: 'revoked', serial_no: 1 } });
  assert.equal((await scanCard({ sessionId: SESSION, token: TOKEN })).outcome, 'revoked');
  scanWorld({ card: null, replaced: { student_id: STUDENT } });
  assert.equal((await scanCard({ sessionId: SESSION, token: TOKEN })).outcome, 'revoked');
  scanWorld({ card: null, replaced: null });
  assert.equal((await scanCard({ sessionId: SESSION, token: TOKEN })).outcome, 'invalid_card');
});

test('scan : séance d\'un autre jour, étudiant inactif, mauvais niveau', async () => {
  scanWorld({ session: { id: SESSION, date: '2020-01-01', level: null } });
  assert.equal((await scanCard({ sessionId: SESSION, token: TOKEN })).outcome, 'session_closed');
  scanWorld({ student: { id: STUDENT, level: 2, deleted_at: '2026-01-01' } });
  assert.equal((await scanCard({ sessionId: SESSION, token: TOKEN })).outcome, 'inactive');
  scanWorld({ student: { id: STUDENT, level: 3, deleted_at: null } });
  assert.equal((await scanCard({ sessionId: SESSION, token: TOKEN })).outcome, 'not_eligible');
});

test('libellés des méthodes de pointage', () => {
  assert.equal(methodLabel('code'), 'CODE');
  assert.equal(methodLabel('card'), 'QR_SCAN');
  assert.equal(methodLabel('manual'), 'MANUEL');
  assert.equal(methodLabel('auto_mark'), 'AUTO');
});

// ---------------------------------------------------------------- alertes
const CFG = { ...settings.DEFAULTS.alerts };
test('alertes : absences consécutives, avertissement puis critique', () => {
  assert.deepEqual(evaluate({}, { consecutive_absences: 2, total: 2, attended: 0 }, null, CFG), []);
  const w = evaluate({}, { consecutive_absences: 3, total: 3, attended: 0 }, null, CFG);
  assert.equal(w[0].kind, 'consecutive_absences');
  assert.equal(w[0].severity, 'warning');
  const c = evaluate({}, { consecutive_absences: 5, total: 10, attended: 5 }, null, CFG);
  assert.equal(c.find((a) => a.kind === 'consecutive_absences').severity, 'critical');
});

test('alertes : taux de présence et résultats faibles', () => {
  const low = evaluate({}, { consecutive_absences: 0, total: 10, attended: 5 }, null, CFG);
  assert.equal(low[0].kind, 'low_attendance');
  assert.equal(low[0].attendance_rate, 50);
  assert.deepEqual(evaluate({}, { total: 4, attended: 0 }, null, CFG).filter((a) => a.kind === 'low_attendance'), [], 'pas de jugement avant 5 séances');
  const g = evaluate({}, null, { average: 40, results: 3 }, CFG);
  assert.equal(g[0].kind, 'low_grades');
  assert.deepEqual(evaluate({}, null, { average: 40, results: 2 }, CFG), []);
});

// ---------------------------------------------------------------- cours / années
test('niveau de l\'étudiant à une date (historique)', () => {
  const h = [{ changed_at: '2026-03-01T10:00:00Z', old_level: 1, new_level: 2 }, { changed_at: '2026-09-01T10:00:00Z', old_level: 2, new_level: 3 }];
  assert.equal(levelAt('2026-01-15', 3, h), 1);
  assert.equal(levelAt('2026-03-01', 3, h), 2);
  assert.equal(levelAt('2026-06-01', 3, h), 2);
  assert.equal(levelAt('2026-10-01', 3, h), 3);
  assert.equal(levelAt('2026-10-01', 4, []), 4);
});

test('année académique de septembre à août', () => {
  assert.equal(settings.academicYearSync('2026-09-01T12:00:00Z'), '2026-2027');
  assert.equal(settings.academicYearSync('2026-08-31T12:00:00Z'), '2025-2026');
  assert.equal(settings.academicYearSync('2027-01-10T12:00:00Z', 1), '2027-2028');
  assert.deepEqual(settings.academicYearRange('2026-2027'), { from: '2026-09-01', to: '2027-08-31' });
});

// ---------------------------------------------------------------- assistant
test('assistant : découpage des sources et coût', () => {
  const text = 'Phrase courte. '.repeat(300);
  const chunks = assistant.chunkText(text);
  assert.ok(chunks.length >= 3);
  assert.ok(chunks.every((c) => c.length <= 1200));
  assert.deepEqual(assistant.chunkText('   '), []);
  assert.equal(assistant.costOf('claude-opus-5-5', { input_tokens: 1_000_000, output_tokens: 0 }), 4);
  assert.equal(assistant.costOf('claude-haiku-5-5', { input_tokens: 0, output_tokens: 1_000_000 }), 0.5);
});

test('assistant : appel Gemini (requête, réponse, clé refusée)', async () => {
  const realFetch = global.fetch;
  process.env.GEMINI_API_KEY = 'cle-de-test';
  try {
    let sent;
    global.fetch = async (url, init) => {
      sent = { url, init, body: JSON.parse(init.body) };
      return { ok: true, status: 200, json: async () => ({
        candidates: [{ content: { parts: [{ text: 'Moïse a conduit ' }, { text: 'le peuple.' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 30 },
      }) };
    };
    const r = await assistant.askGemini({
      model: 'gemini-flash-latest',
      system: 'Consignes',
      messages: [{ role: 'user', content: 'Q1' }, { role: 'assistant', content: 'R1' }, { role: 'user', content: 'Qui est Moïse ?' }],
      maxOutputTokens: 1000,
    });
    assert.equal(r.text, 'Moïse a conduit le peuple.');
    assert.equal(r.stop, 'end_turn');
    assert.deepEqual(r.usage, { input_tokens: 120, output_tokens: 30 });
    assert.match(sent.url, /models\/gemini-flash-latest:generateContent$/);
    assert.equal(sent.init.headers['x-goog-api-key'], 'cle-de-test');
    assert.deepEqual(sent.body.contents.map((c) => c.role), ['user', 'model', 'user']);
    assert.equal(sent.body.systemInstruction.parts[0].text, 'Consignes');
    assert.equal(assistant.costOf('gemini-flash-latest', r.usage), 0);

    let calls = 0;
    global.fetch = async () => { calls++; return { ok: false, status: 400, json: async () => ({ error: { message: 'API key not valid' } }) }; };
    await assert.rejects(() => assistant.askGemini({ model: 'gemini-flash-latest', system: '', messages: [{ role: 'user', content: 'x' }], maxOutputTokens: 1000 }), (e) => e.status === 400);
    assert.equal(calls, 1); // une erreur de clé n'est pas réessayée
  } finally {
    global.fetch = realFetch;
    delete process.env.GEMINI_API_KEY;
  }
});

test('assistant : désactivé par défaut, question refusée proprement', async () => {
  handler = () => ({ data: [], error: null, count: 0 });
  await assert.rejects(() => assistant.ask(STUDENT, { message: 'Qui est Moïse ?' }), (e) => e.status === 403);
  await assert.rejects(() => assistant.ask(STUDENT, { message: '' }), (e) => e.status === 400);
});

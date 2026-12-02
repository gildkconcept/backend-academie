// services/sessionService.js
const AcademySession = require('../models/AcademySession');
const Attendance = require('../models/Attendance');
const Student = require('../models/Student');
const { haversineDistance } = require('../utils/distance');
const supabase = require('../config/supabase');
const { fetchAll } = require('../utils/fetchAll');

class SessionService {
  // Générer un code aléatoire à 6 chiffres
  static generateCode() {
    return String(require('crypto').randomInt(100000, 1000000));
  }

  // Créer une nouvelle session de code
  static async createSession(lat, lng, radius = 200, level = null) {
    const latN = Number(lat);
    const lngN = Number(lng);
    if (lat === null || lat === undefined || lng === null || lng === undefined || !Number.isFinite(latN) || !Number.isFinite(lngN)) {
      const err = new Error('La position de l\'administrateur est obligatoire pour générer un code.');
      err.status = 400;
      throw err;
    }
    const radiusN = Math.min(Math.max(parseInt(radius, 10) || 200, 30), 2000);
    // Éviter qu'un code encore valide soit attribué deux fois
    let code = this.generateCode();
    for (let i = 0; i < 5; i++) {
      const existing = await AcademySession.findByCode(code);
      if (!existing || new Date(existing.expires_at) < new Date()) break;
      code = this.generateCode();
    }
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes
    const today = new Date().toISOString().split('T')[0];
    
    const session = await AcademySession.create({
      code: code,
      expires_at: expiresAt.toISOString(),
      date: today,
      level: level,
      lat: latN,
      lng: lngN,
      radius: radiusN
    });
    
    return session;
  }

  // Vérifier un code saisi par un étudiant
  // Géolocalisation OBLIGATOIRE : sans position, ou trop loin du lieu où le code
  // a été généré, la présence est refusée (avant, la vérification était sautée
  // quand le téléphone n'envoyait pas sa position).
  static async verifyCode(studentId, code, studentLat, studentLng, accuracy = null) {
    const session = await AcademySession.findByCode(String(code || '').trim());
    if (!session) {
      throw new Error('Code invalide');
    }

    if (new Date() > new Date(session.expires_at)) {
      throw new Error('Code expiré');
    }

    const student = await Student.findById(studentId);
    if (session.level !== null && student.level !== session.level) {
      throw new Error(`Ce code est pour le niveau ${session.level}. Votre niveau est ${student.level}`);
    }

    const lat = Number(studentLat);
    const lng = Number(studentLng);
    const hasPosition = studentLat !== null && studentLat !== undefined && studentLng !== null && studentLng !== undefined
      && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

    if (session.lat !== null && session.lat !== undefined && session.lng !== null && session.lng !== undefined) {
      if (!hasPosition) {
        const err = new Error('Activez la localisation de votre téléphone pour pointer votre présence.');
        err.code = 'LOCATION_REQUIRED';
        throw err;
      }
      const distance = haversineDistance(session.lat, session.lng, lat, lng);
      // La précision GPS en intérieur est souvent de 20 à 80 m : on l'accepte, plafonnée à 100 m
      const acc = Number(accuracy);
      const tolerance = Number.isFinite(acc) && acc > 0 ? Math.min(acc, 100) : 0;
      const radius = session.radius || 200;
      if (distance > radius + tolerance) {
        const err = new Error(`Vous êtes trop loin du lieu du cours (${Math.round(distance)} m, maximum ${radius} m).`);
        err.code = 'TOO_FAR';
        throw err;
      }
    }

    // Enregistrement atomique : même règle d'unicité que le scan de carte
    const { data, error } = await supabase.rpc('record_attendance', {
      p_student_id: studentId,
      p_session_id: session.id,
      p_date: session.date,
      p_method: 'code',
      p_status: 'present',
      p_recorded_by: null,
      p_lat: hasPosition ? lat : null,
      p_lng: hasPosition ? lng : null,
    });
    if (error) throw error;
    const row = Array.isArray(data) ? data[0] : data;

    if (row?.outcome === 'already') {
      const err = new Error(row.previous_method === 'card'
        ? 'Présence déjà enregistrée : votre carte a été scannée pour cette séance.'
        : 'Présence déjà enregistrée pour cette session');
      err.code = 'ALREADY';
      throw err;
    }

    return {
      success: true,
      message: 'Présence enregistrée avec succès',
      sessionLevel: session.level,
      studentLevel: student.level
    };
  }

  // Récupérer les sessions actives pour un étudiant
  static async getActiveSessions(studentId) {
    const student = await Student.findById(studentId);
    const sessions = await AcademySession.findActiveByStudentLevel(student.level);
    
    const sessionsWithStatus = await Promise.all(sessions.map(async (session) => {
      const attendance = await Attendance.findByStudentAndSession(studentId, session.id);
      const timeLeftMs = new Date(session.expires_at) - new Date();
      
      return {
        id: session.id,
        // Le code n'est PAS renvoyé à l'étudiant : il doit le lire sur place.
        // (Avant, n'importe quel étudiant pouvait le lire dans la réponse de l'API.)
        level: session.level,
        expires_at: session.expires_at,
        created_at: session.created_at,
        hasMarked: !!attendance,
        isUniversal: session.level === null,
        isExpired: timeLeftMs <= 0,
        timeLeft: {
          minutes: Math.max(0, Math.floor(timeLeftMs / 60000)),
          seconds: Math.max(0, Math.floor((timeLeftMs % 60000) / 1000)),
          totalMs: timeLeftMs
        }
      };
    }));
    
    return sessionsWithStatus;
  }

  // ✅ NOUVELLE MÉTHODE - Récupérer l'historique des sessions (pour superadmin)
  static async getSessionHistory(limit = 50, offset = 0) {
    const { data: sessions, error } = await supabase
      .from('sessions')
      .select('*')
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);
    
    if (error) throw error;
    return sessions || [];
  }

  // Marquer les absents après expiration de la session
  static async markAbsentAfterExpiration(sessionId) {
    const session = await AcademySession.findById(sessionId);
    
    // Vérifier si la session est expirée
    if (new Date() <= new Date(session.expires_at)) {
      return { 
        status: 'waiting', 
        message: 'La session n\'est pas encore expirée' 
      };
    }
    
    // Récupérer les étudiants concernés
    let query = supabase
      .from('students')
      .select('id')
      .is('deleted_at', null);
    
    if (session.level !== null) {
      query = query.eq('level', session.level);
    }
    
    query = query.order('id'); // ordre stable pour la pagination
    const { data: students } = await fetchAll(() => query);
    if (!students || students.length === 0) {
      return { status: 'completed', absents: 0 };
    }
    
    // Récupérer les étudiants qui ont déjà une ligne de présence pour cette séance
    // (présent par code ou par carte, en retard, saisi à la main...) : on ne les marque pas absents.
    const { data: existingRows } = await fetchAll(() => supabase
      .from('attendance')
      .select('student_id, status')
      .eq('session_id', sessionId)
      .order('id'));
    
    const presents = (existingRows || []).filter(r => r.status === 'present');
    const presentIds = new Set((existingRows || []).map(r => r.student_id));
    const absentStudents = students.filter(s => !presentIds.has(s.id));
    
    // Marquer les absents
    if (absentStudents.length > 0) {
      await AcademySession.markAbsent(sessionId, absentStudents.map(s => s.id));
    }
    
    return { 
      status: 'completed', 
      absents: absentStudents.length,
      total: students.length,
      presents: presents?.length || 0
    };
  }

  // Tâche automatique : traite les séances expirées non encore marquées.
  // La séance est « réservée » (absent_marked_at) avant le marquage : deux
  // processus ne peuvent pas la traiter en même temps. En cas d'échec, la
  // réservation est annulée et la séance sera retentée à la minute suivante.
  static async processExpiredSessions() {
    const now = new Date();
    const { data: pending, error } = await supabase
      .from('sessions')
      .select('id')
      .is('absent_marked_at', null)
      .lt('expires_at', now.toISOString())
      .gt('expires_at', new Date(now.getTime() - 7 * 24 * 3600 * 1000).toISOString())
      .order('expires_at')
      .limit(20);
    if (error) throw error;

    let processed = 0;
    for (const { id } of pending || []) {
      const { data: claimed, error: claimError } = await supabase
        .from('sessions')
        .update({ absent_marked_at: new Date().toISOString() })
        .eq('id', id)
        .is('absent_marked_at', null)
        .select('id');
      if (claimError) throw claimError;
      if (!claimed || !claimed.length) continue;

      try {
        await this.markAbsentAfterExpiration(id);
        processed += 1;
      } catch (err) {
        await supabase.from('sessions').update({ absent_marked_at: null }).eq('id', id);
        throw err;
      }
    }
    return { processed };
  }

  // Obtenir les statistiques d'une session
  static async getSessionStats(sessionId) {
    const session = await AcademySession.findById(sessionId);
    
    // Récupérer tous les étudiants concernés
    let query = supabase
      .from('students')
      .select('id')
      .is('deleted_at', null);
    
    if (session.level !== null) {
      query = query.eq('level', session.level);
    }
    
    query = query.order('id'); // ordre stable pour la pagination
    const { data: students } = await fetchAll(() => query);
    const totalStudents = students?.length || 0;
    
    // Récupérer les présences
    const { data: attendances } = await fetchAll(() => supabase
      .from('attendance')
      .select('status')
      .eq('session_id', sessionId)
      .order('id'));
    
    const present = attendances?.filter(a => a.status === 'present').length || 0;
    const absent = attendances?.filter(a => a.status === 'absent').length || 0;
    const late = attendances?.filter(a => a.status === 'late').length || 0;
    
    return {
      sessionId,
      code: session.code,
      date: session.date,
      level: session.level,
      totalStudents,
      present,
      absent,
      late,
      attendanceRate: totalStudents > 0 ? Math.round((present / totalStudents) * 100) : 0
    };
  }
}

module.exports = SessionService;
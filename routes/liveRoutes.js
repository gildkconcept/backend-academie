// routes/liveRoutes.js
const express = require('express');
const router = express.Router();
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { authMiddleware, roleMiddleware } = require('../middleware/auth');
const supabase = require('../config/supabase');
const { fetchAll } = require('../utils/fetchAll');

// Appliquer authMiddleware à toutes les routes
router.use(authMiddleware);

// ==================== 🔧 FIX : RATE LIMIT PAR UTILISATEUR ====================
// Le heartbeat frontend est envoyé toutes les 2 minutes (120000ms).
// On autorise 1 requête / 90 secondes PAR UTILISATEUR (via son ID JWT, pas
// par IP) : ça laisse une marge confortable pour le cycle normal, tout en
// bloquant un onglet buggé ou un script qui spammerait l'endpoint.
// Comme c'est keyé par user.id, ça ne pénalise jamais les autres étudiants
// du même réseau (contrairement à un rate limit par IP).
const heartbeatLimiter = rateLimit({
  windowMs: 90 * 1000,
  max: 2, // deux onglets ouverts ne doivent pas déclencher d'erreur
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id || ipKeyGenerator(req.ip),
  message: { error: 'Heartbeat trop fréquent, réessayez dans quelques secondes.' },
});

// ==================== NETTOYAGE PÉRIODIQUE ====================
// Le passage « hors ligne » des inactifs est fait par la tâche automatique
// jobs/onlineCleanup (une seule fois par minute pour tout le serveur).
const INACTIVITY_THRESHOLD_MS = 3 * 60 * 1000; // 3 min (marge sur le cycle de 2 min)

async function cleanupInactiveUsers() {
  const threshold = new Date(Date.now() - INACTIVITY_THRESHOLD_MS).toISOString();
  const { error } = await supabase
    .from('online_users')
    .update({ is_online: false })
    .lt('last_seen', threshold)
    .eq('is_online', true);
  if (error) throw error;
}

// ==================== PROFIL EN MÉMOIRE ====================
// Le nom, la photo, le service et le niveau changent rarement : on les garde
// 10 minutes en mémoire au lieu de relire la base à chaque battement de cœur.
const PROFILE_TTL_MS = 10 * 60 * 1000;
const profileCache = new Map();

async function getProfile(user) {
  const cached = profileCache.get(user.id);
  if (cached && cached.expiresAt > Date.now()) return cached.profile;

  let profile = { name: user.name || null, photo: null, serviceId: user.serviceId || null, level: user.level ?? null, branch: null };
  if (user.role === 'student') {
    const { data } = await supabase
      .from('students')
      .select('full_name, profile_image_url, service_id, level, branch')
      .eq('id', user.id)
      .maybeSingle();
    if (data) profile = { name: data.full_name, photo: data.profile_image_url, serviceId: data.service_id, level: data.level, branch: data.branch };
  } else {
    const { data } = await supabase
      .from('users')
      .select('name, profile_image_url, service_id')
      .eq('id', user.id)
      .maybeSingle();
    if (data) profile = { ...profile, name: data.name, photo: data.profile_image_url, serviceId: data.service_id };
  }

  if (profileCache.size > 20000) profileCache.clear();
  profileCache.set(user.id, { profile, expiresAt: Date.now() + PROFILE_TTL_MS });
  return profile;
}

// POST - Heartbeat : UNE seule écriture en base (fonction touch_online_user)
router.post('/heartbeat', heartbeatLimiter, async (req, res) => {
  try {
    const userId = req.user.id;
    const { currentPage, isOnline } = req.body || {};

    if (isOnline === false) {
      await supabase.from('online_users').update({ is_online: false, last_seen: new Date().toISOString() }).eq('user_id', userId);
      return res.json({ success: true });
    }

    const profile = await getProfile(req.user);
    const page = typeof currentPage === 'string' ? currentPage.slice(0, 60) : null;

    const { data, error } = await supabase.rpc('touch_online_user', {
      p_user_id: userId,
      p_user_name: profile.name || req.user.name || req.user.username || 'Utilisateur',
      p_user_role: req.user.role,
      p_profile_image_url: profile.photo,
      p_service_id: profile.serviceId,
      p_level: profile.level,
      p_branch: profile.branch,
      p_current_page: page,
    });
    if (error) throw error;

    const row = Array.isArray(data) ? data[0] : data;
    const now = new Date().toISOString();
    res.json({ success: true, timestamp: now, connected_at: row?.connected_at || now });
  } catch (error) {
    console.error('Erreur heartbeat:', error.message || error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// GET - Récupérer les utilisateurs en ligne
router.get('/online-users', roleMiddleware('superadmin'), async (req, res) => {
  try {
    const { role, serviceId, level, branch, status = 'all' } = req.query;

    // 🔧 FIX : plus de nettoyage inline ici non plus, le job périodique
    // s'en charge déjà toutes les 60s.

    let query = supabase
      .from('online_users')
      .select('*')
      .order('last_seen', { ascending: false });

    if (status === 'online') {
      query = query.eq('is_online', true);
    } else if (status === 'offline') {
      query = query.eq('is_online', false);
    }
    if (role && role !== 'all') {
      query = query.eq('user_role', role);
    }
    if (serviceId && serviceId !== 'all') {
      query = query.eq('service_id', serviceId);
    }
    if (level && level !== 'all') {
      query = query.eq('level', parseInt(level));
    }
    if (branch && branch !== 'all') {
      query = query.eq('branch', branch);
    }

    query = query.order('id'); // ordre stable pour la pagination
    const { data: users, error } = await fetchAll(() => query);
    if (error) throw error;

    const serviceIds = [...new Set((users || []).map(u => u.service_id).filter(Boolean))];
    let serviceMap = new Map();
    if (serviceIds.length > 0) {
      const { data: services } = await supabase
        .from('services')
        .select('id, name')
        .in('id', serviceIds);
      serviceMap = new Map((services || []).map(s => [s.id, s.name]));
    }

    const enrichedUsers = (users || []).map((user) => {
      const serviceName = user.service_id ? serviceMap.get(user.service_id) : null;

      let connectedDuration = null;
      if (user.is_online && user.connected_at) {
        const connectedAt = new Date(user.connected_at);
        const now = new Date();
        let diffMs = Math.max(0, now.getTime() - connectedAt.getTime());
        const diffMinutes = Math.floor(diffMs / 60000);
        const diffHours = Math.floor(diffMinutes / 60);
        const diffDays = Math.floor(diffHours / 24);

        if (diffDays > 0) {
          connectedDuration = `${diffDays}j ${diffHours % 24}h`;
        } else if (diffHours > 0) {
          connectedDuration = `${diffHours}h ${diffMinutes % 60}min`;
        } else {
          connectedDuration = `${diffMinutes}min`;
        }
      }

      let lastSeenFormatted = '';
      if (user.last_seen) {
        const lastSeen = new Date(user.last_seen);
        const now = new Date();
        let diffMinutes = Math.max(0, Math.floor((now.getTime() - lastSeen.getTime()) / 60000));

        if (diffMinutes < 1) {
          lastSeenFormatted = 'À l\'instant';
        } else if (diffMinutes < 60) {
          lastSeenFormatted = `Il y a ${diffMinutes} min`;
        } else if (diffMinutes < 1440) {
          lastSeenFormatted = `Il y a ${Math.floor(diffMinutes / 60)}h`;
        } else {
          lastSeenFormatted = lastSeen.toLocaleDateString('fr-FR');
        }
      }

      return {
        ...user,
        service_name: serviceName,
        connected_duration: connectedDuration,
        last_seen_formatted: lastSeenFormatted
      };
    });

    const onlineUsers = enrichedUsers.filter(u => u.is_online);
    const studentsOnline = onlineUsers.filter(u => u.user_role === 'student').length;
    const managersOnline = onlineUsers.filter(u => u.user_role === 'service_manager').length;

    const serviceCount = new Map();
    onlineUsers.forEach(u => {
      if (u.service_name) {
        serviceCount.set(u.service_name, (serviceCount.get(u.service_name) || 0) + 1);
      } else if (u.service_id) {
        serviceCount.set(`Service ${u.service_id}`, (serviceCount.get(`Service ${u.service_id}`) || 0) + 1);
      }
    });
    let mostActiveService = null;
    let maxCount = 0;
    for (const [service, count] of serviceCount) {
      if (count > maxCount) {
        maxCount = count;
        mostActiveService = service;
      }
    }

    res.json({
      users: enrichedUsers,
      stats: {
        totalOnline: onlineUsers.length,
        studentsOnline,
        managersOnline,
        mostActiveService
      },
      lastUpdate: new Date().toISOString()
    });
  } catch (error) {
    console.error('Erreur getOnlineUsers:', error);
    res.status(500).json({ error: error.message });
  }
});

// POST - Déconnecter manuellement un utilisateur (superadmin uniquement)
router.post('/disconnect/:userId', async (req, res) => {
  try {
    const { userId } = req.params;

    if (req.user.role !== 'superadmin') {
      return res.status(403).json({ error: 'Accès refusé' });
    }

    console.log(`🔌 Déconnexion manuelle de l'utilisateur: ${userId}`);

    await supabase
      .from('online_users')
      .update({ is_online: false })
      .eq('user_id', userId);

    res.json({ success: true });
  } catch (error) {
    console.error('Erreur disconnect:', error);
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
module.exports.cleanupInactiveUsers = cleanupInactiveUsers;
const jwt = require('jsonwebtoken');

// ============================================================================
// ROUTES RÉELLEMENT PUBLIQUES : méthode HTTP + chemin EXACT.
// ============================================================================
const PUBLIC_ROUTES = new Set([
  'POST /api/auth/login',
  'POST /api/auth/logout',
  'POST /api/auth/register',
  'GET /api/auth/check-username',
  'POST /api/auth/verify-recovery',
  'POST /api/auth/reset-account',
  'GET /api/health',
  'HEAD /api/health',
  'GET /api/services',
  'GET /api/verses/today',
  'GET /api/push/public-key',
]);

// ============================================================================
// COOKIE DE SESSION (httpOnly) : le jeton n'est plus lisible par le JavaScript
// de la page, donc une faille XSS ne permet plus de voler la session.
// ============================================================================
const AUTH_COOKIE = 'token';

function cookieMaxAgeMs() {
  const raw = String(process.env.JWT_EXPIRES_IN || '7d').trim();
  const m = raw.match(/^(\d+)\s*([smhd]?)$/i);
  if (!m) return 7 * 24 * 3600 * 1000;
  const n = parseInt(m[1], 10);
  const unit = (m[2] || 's').toLowerCase();
  return n * { s: 1000, m: 60000, h: 3600000, d: 86400000 }[unit];
}

function cookieOptions() {
  const isProd = process.env.NODE_ENV === 'production';
  const sameSite = (process.env.COOKIE_SAMESITE || 'lax').toLowerCase();
  return {
    httpOnly: true,
    // En production le site est en HTTPS : le cookie ne voyage que chiffré.
    secure: process.env.COOKIE_SECURE ? process.env.COOKIE_SECURE === 'true' : isProd || sameSite === 'none',
    sameSite,
    path: '/',
    ...(process.env.COOKIE_DOMAIN ? { domain: process.env.COOKIE_DOMAIN } : {}),
  };
}

function setAuthCookie(res, token) {
  res.cookie(AUTH_COOKIE, token, { ...cookieOptions(), maxAge: cookieMaxAgeMs() });
}

function clearAuthCookie(res) {
  res.clearCookie(AUTH_COOKIE, cookieOptions());
}

// Le jeton vient du cookie httpOnly (nouveau) ou de l'en-tête Authorization
// (ancien fonctionnement, gardé pour les onglets ouverts avant la mise à jour).
function extractToken(req) {
  const fromCookie = req.cookies?.[AUTH_COOKIE];
  if (fromCookie) return { token: fromCookie, source: 'cookie' };
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) {
    const token = header.slice(7).trim();
    if (token && token !== 'null' && token !== 'undefined') return { token, source: 'header' };
  }
  return { token: null, source: null };
}

function decodeToken(token) {
  return jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
}

// Identifie l'utilisateur SANS bloquer (utilisé par le limiteur de requêtes,
// qui compte ainsi par personne et non par adresse IP partagée).
function peekUser(req) {
  if (req._peekedUser !== undefined) return req._peekedUser;
  const { token } = extractToken(req);
  let user = null;
  if (token) {
    try {
      user = decodeToken(token);
    } catch {
      user = null;
    }
  }
  req._peekedUser = user;
  return user;
}

function getCleanPath(req) {
  const path = (req.originalUrl || '').split('?')[0];
  return path.length > 1 ? path.replace(/\/+$/, '') : path;
}

const authMiddleware = (req, res, next) => {
  const isPublicRoute = PUBLIC_ROUTES.has(`${req.method} ${getCleanPath(req)}`);
  req.isPublicRoute = isPublicRoute;
  if (isPublicRoute) return next();

  // Déjà authentifié par un middleware précédent (le middleware est monté à
  // plusieurs niveaux) : inutile de vérifier deux fois la signature.
  if (req.user) return next();

  const { token, source } = extractToken(req);
  if (!token) return res.status(401).json({ error: 'Non autorisé' });

  try {
    req.user = decodeToken(token);
    req.authSource = source;
    next();
  } catch (error) {
    return res.status(401).json({ error: 'Token invalide' });
  }
};

const roleMiddleware = (...roles) => {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Non autorisé' });
    if (!roles.includes(req.user.role)) return res.status(403).json({ error: 'Accès refusé' });
    next();
  };
};

module.exports = {
  authMiddleware,
  roleMiddleware,
  extractToken,
  decodeToken,
  peekUser,
  setAuthCookie,
  clearAuthCookie,
  AUTH_COOKIE,
};

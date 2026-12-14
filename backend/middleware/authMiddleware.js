import jwt from 'jsonwebtoken';

// Requires a valid login token (Authorization: Bearer <token>, as issued by
// POST /api/users/login) and puts its claims on req.user ({ userId, role }).
const requireAuth = (req, res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null;
  if (!token) {
    return res.status(401).json({ message: 'Please log in to perform this action.' });
  }
  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ message: 'Your session has expired. Please log in again.' });
  }
};

// API paths anyone may call: logging in and the forgot-password steps.
export const PUBLIC_API_PATHS = new Set([
  '/api/users/login',
  '/api/users/request-password-otp',
  '/api/users/verify-password-otp',
  '/api/users/update-password',
]);

// Mounted on /api: every route needs a login except PUBLIC_API_PATHS (and
// CORS preflight requests, which browsers send without credentials).
export const apiAuthGate = (req, res, next) => {
  const path = req.originalUrl.split('?')[0].replace(/\/+$/, '');
  if (req.method === 'OPTIONS' || PUBLIC_API_PATHS.has(path)) return next();
  return requireAuth(req, res, next);
};

export default requireAuth;

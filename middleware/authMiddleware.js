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

export default requireAuth;

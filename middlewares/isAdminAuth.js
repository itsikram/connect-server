const jwt = require('jsonwebtoken');
const { prisma } = require('../utils/db');
const { jwtVerifyKey } = require('../utils/jwtKey');
const { matchesPassword, passwordMark, WITH_PASSWORD } = require('../utils/sessionToken');

const SECRET_KEY = process.env.JWT_SECRET_KEY;

/**
 * Admin JWT auth. Accepts raw token or "Bearer <token>".
 * Expects payload { admin_id, role, pm }: a login token (signAdminSession), made
 * for the admin's current password. Other tokens signed with the same secret,
 * such as the one in the Google Drive link, are no login.
 */
const isAdminAuth = async (req, res, next) => {
  try {
    let token = req.headers.authorization;
    if (!token) {
      return res.status(401).json({ message: 'Authentication token is required' });
    }

    if (token.startsWith('Bearer ')) {
      token = token.slice(7).trim();
    }

    const decoded = jwt.verify(token, jwtVerifyKey(SECRET_KEY));
    if (!decoded?.admin_id || !decoded.pm || decoded.purpose) {
      return res.status(401).json({ message: 'Admin authentication required' });
    }

    const row = await prisma.admin.findUnique({ where: { id: String(decoded.admin_id) }, ...WITH_PASSWORD });
    if (!row) {
      return res.status(401).json({ message: 'Admin account not found' });
    }
    if (!matchesPassword(decoded, passwordMark(row))) {
      return res.status(401).json({ message: 'Your password was changed. Please sign in again.' });
    }

    const { password: _hash, ...admin } = row;
    req.admin = admin;
    req.adminToken = decoded;
    next();
  } catch (error) {
    if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
      return res.status(401).json({ message: 'Invalid or expired token' });
    }
    next(error);
  }
};

module.exports = isAdminAuth;

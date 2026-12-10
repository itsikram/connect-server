const jwt = require('jsonwebtoken');
const { prisma } = require('../utils/db');
const { jwtVerifyKey } = require('../utils/jwtKey');

const SECRET_KEY = process.env.JWT_SECRET_KEY;

const verifyToken = async (req, res, next) => {
  try {
    let token = req.headers.authorization;

    // Check if token exists
    if (!token) {
      return res.status(401).json({
        success: false,
        error: 'Authentication token is required',
      });
    }

    // Verify JWT token
    const decoded = jwt.verify(token, jwtVerifyKey(SECRET_KEY));
    const userId = decoded.user_id || decoded.id;

    // Get user from database
    const user = userId
      ? await prisma.user.findUnique({ where: { id: String(userId) } })
      : null;
    if (!user) {
      return res.status(401).json({
        success: false,
        error: 'User not found',
      });
    }

    // Attach user info to request
    req.user = {
      id: user._id,
      userId: user._id,
      email: user.email,
    };

    next();
  } catch (error) {
    if (
      error.name === 'JsonWebTokenError' ||
      error.name === 'TokenExpiredError'
    ) {
      return res.status(401).json({
        success: false,
        error: 'Invalid or expired token',
      });
    }
    res.status(500).json({
      success: false,
      error: error.message || 'Authentication failed',
    });
  }
};

module.exports = verifyToken;

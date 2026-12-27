const { profileForToken } = require('./isAuth');

/**
 * Sets req.profile when a valid token is present; does not reject missing or
 * invalid tokens. Any other fault is one: a route that needs the person would
 * answer 401, and the apps sign out on that.
 */
const optionalAuth = async (req, res, next) => {
    try {
        const token = req.headers.authorization;
        if (!token) {
            return next();
        }

        const profileData = await profileForToken(token);
        if (profileData) {
            req.profile = profileData;
        }
    } catch (error) {
        if (!/^(JsonWebToken|TokenExpired|NotBefore)Error$/.test(error?.name)) return next(error);
    }
    next();
};

module.exports = optionalAuth;

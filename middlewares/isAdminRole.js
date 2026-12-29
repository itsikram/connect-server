const isAdminAuth = require("./isAdminAuth");

// A viewer only reads (isAdminAuth). A moderator may also remove content and
// handle reports. Everything else needs an administrator.
const ADMIN_ROLES = new Set(["admin", "superAdmin"]);
const MODERATOR_ROLES = new Set([...ADMIN_ROLES, "moderator"]);

const createAdminRoleMiddleware =
  ({ authenticate = isAdminAuth, roles = ADMIN_ROLES, message = "Administrator role required" } = {}) =>
  (req, res, next) =>
    authenticate(req, res, () => {
      if (!req.admin || !roles.has(req.admin.role)) {
        return res.status(403).json({ message });
      }
      return next();
    });

module.exports = createAdminRoleMiddleware();
module.exports.createAdminRoleMiddleware = createAdminRoleMiddleware;
module.exports.ADMIN_ROLES = ADMIN_ROLES;
module.exports.isModeratorRole = createAdminRoleMiddleware({ roles: MODERATOR_ROLES, message: "Moderator role required" });

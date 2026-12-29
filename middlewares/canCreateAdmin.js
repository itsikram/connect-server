const { createHash, timingSafeEqual } = require("crypto");
const isAdminAuth = require("./isAdminAuth");
const { prisma } = require("../utils/db");

const hash = (value) => createHash("sha256").update(String(value)).digest();

/**
 * Who may create an admin account: a logged-in superAdmin, or, while the
 * database has no admin at all, whoever knows ADMIN_SETUP_KEY from the
 * server's environment (so a fresh install can make its first one). Sets
 * req.bootstrapAdmin for that first account.
 */
const createCanCreateAdmin =
  ({ authenticate = isAdminAuth, countAdmins = () => prisma.admin.count(), setupKey = () => process.env.ADMIN_SETUP_KEY } = {}) =>
  async (req, res, next) => {
    let existing;
    try {
      existing = await countAdmins();
    } catch (error) {
      return next(error);
    }
    if (existing === 0) {
      const expected = String(setupKey() || "").trim();
      const fromBody = typeof req.body?.setupKey === "string" ? req.body.setupKey : "";
      const given = String(req.headers?.["x-admin-setup-key"] || fromBody).trim();
      if (!expected || !timingSafeEqual(hash(given), hash(expected))) {
        return res.status(403).json({
          code: "setup_key_required",
          message: expected
            ? "Enter the setup key (ADMIN_SETUP_KEY on the server) to create the first admin account"
            : "Set ADMIN_SETUP_KEY on the server first. It is asked for once, to create the first admin account.",
        });
      }
      req.bootstrapAdmin = true;
      return next();
    }
    return authenticate(req, res, () => {
      if (req.admin?.role !== "superAdmin") {
        return res.status(403).json({ message: "Only a super admin can create admin accounts" });
      }
      return next();
    });
  };

module.exports = createCanCreateAdmin();
module.exports.createCanCreateAdmin = createCanCreateAdmin;

const { prisma, isValidId } = require("../utils/db");

const SUBSCRIPTION_STATUSES = new Set(["none", "active", "expired", "cancelled"]);
const SUBSCRIPTION_TIERS = new Set(["plus_basic", "plus_pro"]);

/**
 * Adds days to the running subscription, or starts one now. One statement, so
 * that two approvals at the same moment both count. Returns the number of
 * changed users (0: no such user).
 */
const extendSubscription = (db, userId, tier, days) => {
  const now = new Date();
  return db.$executeRaw`
    UPDATE users
    SET subscriptionStatus = 'active', subscriptionTier = ${tier},
        subscriptionExpiresAt = DATE_ADD(GREATEST(COALESCE(subscriptionExpiresAt, ${now}), ${now}), INTERVAL ${days} DAY), updatedAt = ${now}
    WHERE id = ${userId}`;
};

const serializeUser = (user) => ({
  _id: user._id,
  firstName: user.firstName,
  surname: user.surname,
  email: user.email,
  username: user.username,
  createdAt: user.createdAt,
  lastLogin: user.lastLogin,
  subscriptionStatus: user.subscriptionStatus || "none",
  subscriptionTier: user.subscriptionTier || "none",
  subscriptionExpiresAt: user.subscriptionExpiresAt || null,
});

const listSubscriptions = async (req, res) => {
  const status = typeof req.query.status === "string" ? req.query.status : "all";
  const tier = typeof req.query.tier === "string" ? req.query.tier : "all";
  const search = typeof req.query.search === "string" ? req.query.search.trim() : "";

  if (status !== "all" && !SUBSCRIPTION_STATUSES.has(status)) {
    return res.status(400).json({ success: false, message: "Invalid subscription status" });
  }
  if (tier !== "all" && !SUBSCRIPTION_TIERS.has(tier)) {
    return res.status(400).json({ success: false, message: "Invalid subscription tier" });
  }

  try {
    const where = {};
    if (status !== "all") where.subscriptionStatus = status;
    if (tier !== "all") where.subscriptionTier = tier;
    if (search) {
      where.OR = [
        { email: { contains: search } },
        { firstName: { contains: search } },
        { surname: { contains: search } },
        { username: { contains: search } },
      ];
    }

    const users = await prisma.user.findMany({
      where,
      orderBy: { updatedAt: "desc" },
      take: 200,
    });

    return res.json({ success: true, users: users.map(serializeUser) });
  } catch (error) {
    console.error("Admin subscription listing failed:", error);
    return res.status(500).json({ success: false, message: "Unable to list subscriptions" });
  }
};

const grantSubscription = async (req, res) => {
  const { tier, durationDays } = req.body || {};
  const days = Number(durationDays);

  if (!SUBSCRIPTION_TIERS.has(tier)) {
    return res.status(400).json({ success: false, message: "tier must be plus_basic or plus_pro" });
  }
  if (!Number.isInteger(days) || days < 1 || days > 3650) {
    return res.status(400).json({ success: false, message: "durationDays must be an integer between 1 and 3650" });
  }

  try {
    const found = isValidId(req.params.id) && await extendSubscription(prisma, req.params.id, tier, days);
    const updated = found ? await prisma.user.findUnique({ where: { id: req.params.id } }) : null;
    if (!updated) return res.status(404).json({ success: false, message: "User not found" });

    return res.json({
      success: true,
      message: "Complimentary subscription applied",
      user: serializeUser(updated),
    });
  } catch (error) {
    console.error("Admin subscription grant failed:", error);
    return res.status(500).json({ success: false, message: "Unable to grant subscription" });
  }
};

const revokeSubscription = async (req, res) => {
  try {
    const { count } = isValidId(req.params.id)
      ? await prisma.user.updateMany({
        where: { id: req.params.id },
        data: { subscriptionStatus: "cancelled", subscriptionTier: "none", subscriptionExpiresAt: null },
      })
      : { count: 0 };
    const user = count ? await prisma.user.findUnique({ where: { id: req.params.id } }) : null;
    if (!user) return res.status(404).json({ success: false, message: "User not found" });

    return res.json({ success: true, message: "Subscription access removed", user: serializeUser(user) });
  } catch (error) {
    console.error("Admin subscription revoke failed:", error);
    return res.status(500).json({ success: false, message: "Unable to revoke subscription" });
  }
};

module.exports = { listSubscriptions, grantSubscription, revokeSubscription, extendSubscription };

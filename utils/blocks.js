// A block works in both directions: whoever blocked whom, neither of the two
// may reach the other or see what the other posts.
const { prisma } = require("./db");

/**
 * Has either of the two blocked the other? Throws when the database cannot
 * answer: callers must refuse then, not let the action through.
 */
const isBlockedBetween = async (a, b) => {
  const one = String(a || "");
  const two = String(b || "");
  if (!one || !two || one === two) return false;
  const blocks = await prisma.block.count({
    where: { OR: [{ profile: one, blocked: two }, { profile: two, blocked: one }] },
  });
  return blocks > 0;
};

/** Ids of everyone this person has blocked or was blocked by. */
const blockedAround = async (id) => {
  const me = String(id || "");
  if (!me) return [];
  const rows = await prisma.block.findMany({
    where: { OR: [{ profile: me }, { blocked: me }] },
    select: { profile: true, blocked: true },
  });
  return [...new Set(rows.map((row) => String(String(row.profile) === me ? row.blocked : row.profile)))];
};

module.exports = { isBlockedBetween, blockedAround };

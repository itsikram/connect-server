const { prisma, jsonArray, isValidId } = require("../utils/db");
const { withUsers } = require("./adminPaymentsController");

const statuses = new Set(["pending", "approved", "rejected"]);
const adminId = (req) => String(req.admin?._id || "");
const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });

exports.listPayouts = async (req, res, next) => {
  const status = req.query.status || "pending";
  if (!statuses.has(status)) return res.status(400).json({ success: false, message: "Invalid payout status." });
  try {
    const payouts = await prisma.payoutRequest.findMany({
      where: { status },
      orderBy: { createdAt: "desc" },
    });
    return res.json({
      success: true,
      payouts: await withUsers(payouts, { username: true, creatorEarningsCoins: true, payoutReservedCoins: true }),
    });
  } catch (error) { return next(error); }
};

// Moves a pending payout to `status` and adjusts the owner's coins in one
// transaction. `takeCoins(tx, payout)` returns the number of changed users.
// Both changes are single statements that check and write at once: Prisma's
// updateMany first reads and then writes by id only, so two reviews at the same
// moment would both count.
async function review(req, status, takeCoins, extra = {}) {
  if (!isValidId(req.params.id)) throw httpError(404, "Pending payout not found.");
  return prisma.$transaction(async (tx) => {
    const reviewedAt = new Date();
    const claimed = await tx.$executeRaw`
      UPDATE payoutrequests SET status = ${status}, updatedAt = ${reviewedAt}
      WHERE id = ${req.params.id} AND status = 'pending'`;
    if (!claimed) throw httpError(404, "Pending payout not found.");
    const payout = await tx.payoutRequest.findUnique({ where: { id: req.params.id } });
    if (!(await takeCoins(tx, payout))) throw httpError(409, "Reserved payout coins are unavailable.");
    return tx.payoutRequest.update({
      where: { id: payout.id },
      data: {
        ...extra,
        reviewedAt,
        reviewedByAdminId: adminId(req),
        auditLog: [...jsonArray(payout.auditLog), { action: status, adminId: adminId(req), timestamp: reviewedAt }],
      },
    });
  });
}

const sendError = (res, next, error) =>
  error.statusCode ? res.status(error.statusCode).json({ success: false, message: error.message }) : next(error);

exports.approvePayout = async (req, res, next) => {
  try {
    const payout = await review(req, "approved", (tx, { userId, amountCoins }) => tx.$executeRaw`
      UPDATE users
      SET creatorEarningsCoins = creatorEarningsCoins - ${amountCoins}, payoutReservedCoins = payoutReservedCoins - ${amountCoins}, updatedAt = ${new Date()}
      WHERE id = ${userId} AND payoutReservedCoins >= ${amountCoins} AND creatorEarningsCoins >= ${amountCoins}`);
    return res.json({ success: true, payout });
  } catch (error) { return sendError(res, next, error); }
};

exports.rejectPayout = async (req, res, next) => {
  const reason = typeof req.body?.rejectionReason === "string" ? req.body.rejectionReason.trim() : "";
  if (!reason) return res.status(400).json({ success: false, message: "rejectionReason is required." });
  if (reason.length > 1000) return res.status(400).json({ success: false, message: "The reason can have at most 1000 characters." });
  try {
    const payout = await review(
      req,
      "rejected",
      // A request only reserved the coins (earnings were never reduced), so a
      // reject just releases the reservation. Adding them back to earnings
      // would hand the creator the amount a second time.
      (tx, { userId, amountCoins }) => tx.$executeRaw`
        UPDATE users SET payoutReservedCoins = payoutReservedCoins - ${amountCoins}, updatedAt = ${new Date()}
        WHERE id = ${userId} AND payoutReservedCoins >= ${amountCoins}`,
      { rejectionReason: reason },
    );
    return res.json({ success: true, payout });
  } catch (error) { return sendError(res, next, error); }
};

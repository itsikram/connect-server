const { Prisma, prisma, jsonArray, isValidId } = require("../utils/db");
const { findSamePayment } = require("./paymentsController");
const { extendSubscription } = require("./adminSubscriptionController");

const PAYMENT_STATUSES = new Set(["pending", "approved", "rejected"]);
const SUBSCRIPTION_TIERS = new Set(["plus_basic", "plus_pro"]);

const adminId = (req) => String(req.admin?._id || "");
const reviewTimestamp = () => new Date();
const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });

/** Puts the user in place of `userId`; null when the account was deleted. */
const withUsers = async (rows, fields = {}) => {
  const users = await prisma.user.findMany({
    where: { id: { in: [...new Set(rows.map((row) => row.userId))] } },
    select: { id: true, firstName: true, surname: true, email: true, ...fields },
  });
  const byId = new Map(users.map((user) => [user.id, user]));
  return rows.map((row) => ({ ...row, userId: byId.get(row.userId) || null }));
};

const listPayments = async (req, res) => {
  const status = req.query.status || "pending";
  const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : "";
  if (!PAYMENT_STATUSES.has(status)) {
    return res.status(400).json({
      success: false,
      message: "status must be pending, approved, or rejected",
    });
  }

  try {
    const where = { status };
    if (search) {
      where.OR = [
        { transactionId: { contains: search } },
        { senderMsisdn: { contains: search } },
      ];
    }
    const transactions = await prisma.transaction.findMany({
      where,
      orderBy: { submittedAt: "desc" },
    });
    return res.json({ success: true, transactions: await withUsers(transactions) });
  } catch (error) {
    console.error("Admin payment listing failed:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to list payments",
    });
  }
};

const approveSubscription = async (transaction, db = prisma) => {
  const userId = String(transaction.userId);
  let tier = transaction.subscriptionTier;
  if (!SUBSCRIPTION_TIERS.has(tier)) {
    const user = await db.user.findUnique({ where: { id: userId }, select: { subscriptionTier: true } });
    tier = SUBSCRIPTION_TIERS.has(user?.subscriptionTier) ? user.subscriptionTier : "plus_basic";
  }
  if (!(await extendSubscription(db, userId, tier, 30))) throw httpError(404, "Payment user not found");
};

const approveWalletTopup = async (transaction, db = prisma) => {
  if (
    typeof transaction.coinsAmount !== "number" ||
    !Number.isFinite(transaction.coinsAmount) ||
    transaction.coinsAmount <= 0
  ) {
    const error = new Error("Approved wallet top-up is missing a valid coinsAmount");
    error.statusCode = 422;
    throw error;
  }

  const { count } = await db.user.updateMany({
    where: { id: String(transaction.userId) },
    data: { walletBalanceCoins: { increment: transaction.coinsAmount } },
  });
  if (!count) throw httpError(404, "Payment user not found");
};

const approveCoachingPurchase = async (transaction, db = prisma) => {
  if (!transaction.coachingPlanId) {
    const error = new Error("Approved coaching payment is missing a coaching plan");
    error.statusCode = 422;
    throw error;
  }

  await db.coachingPurchase.create({
    data: {
      userId: String(transaction.userId),
      transactionId: String(transaction.id ?? transaction._id),
      planId: transaction.coachingPlanId,
      unlockedAt: reviewTimestamp(),
    },
  });
};

// `db` may be a Prisma transaction client so the effect commits with the approval.
const applyApprovalEffect = async (transaction, db = prisma) => {
  switch (transaction.type) {
    case "subscription":
      return approveSubscription(transaction, db);
    case "wallet_topup":
      return approveWalletTopup(transaction, db);
    case "coaching_purchase":
      return approveCoachingPurchase(transaction, db);
    default:
      return undefined;
  }
};

// Atomically moves a pending payment to `status`; returns the updated row or
// null. Use it inside a transaction. The claim is one statement: Prisma's
// updateMany first reads and then writes by id only, so two reviews at the same
// moment would both count.
const reviewPending = async (tx, id, status, req, extra = {}) => {
  if (!isValidId(id)) return null;
  const reviewedAt = reviewTimestamp();
  const claimed = await tx.$executeRaw`
    UPDATE transactions SET status = ${status}, updatedAt = ${reviewedAt} WHERE id = ${id} AND status = 'pending'`;
  if (!claimed) return null;
  const payment = await tx.transaction.findUnique({ where: { id }, select: { auditLog: true } });
  return tx.transaction.update({
    where: { id },
    data: {
      reviewedAt,
      reviewedByAdminId: adminId(req),
      ...extra,
      auditLog: [
        ...jsonArray(payment.auditLog),
        { action: status, adminId: adminId(req), timestamp: reviewedAt },
      ],
    },
  });
};

// Two spellings of one number may both be waiting from before numbers were
// cleaned. FOR UPDATE: an approval of the other one at this moment is waited for.
const refuseSecondApproval = async (tx, payment) => {
  const same = await findSamePayment(tx, payment, Prisma.sql`AND status = 'approved' AND id <> ${payment.id} FOR UPDATE`);
  if (!same) return;
  const day = same.reviewedAt ? ` on ${same.reviewedAt.toISOString().slice(0, 10)}` : "";
  throw httpError(409, `This payment was already approved${day} under the number ${same.transactionId}. Please reject this one.`);
};

// Claim + effect in one DB transaction: no double approval, and a failed
// effect leaves the payment pending. Two approvals at the same moment wait for
// each other; the database then stops one of them, and it runs again.
const approveOnce = async (req, triesLeft = 3) => {
  try {
    return await prisma.$transaction(async (tx) => {
      const payment = await reviewPending(tx, req.params.id, "approved", req);
      if (!payment) return null;
      await refuseSecondApproval(tx, payment);
      await applyApprovalEffect(payment, tx);
      return payment;
    });
  } catch (error) {
    if (!triesLeft || error.statusCode || !/P2034|1213|deadlock/i.test(`${error.code} ${error.message}`)) throw error;
    return approveOnce(req, triesLeft - 1);
  }
};

const approvePayment = async (req, res) => {
  try {
    const transaction = await approveOnce(req);
    if (!transaction) {
      return res.status(404).json({
        success: false,
        message: "Pending payment not found",
      });
    }

    return res.json({ success: true, transaction });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Admin payment approval failed:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to approve payment",
    });
  }
};

const rejectPayment = async (req, res) => {
  const rejectionReason =
    typeof req.body?.rejectionReason === "string"
      ? req.body.rejectionReason.trim()
      : "";
  if (!rejectionReason) {
    return res.status(400).json({
      success: false,
      message: "rejectionReason is required",
    });
  }
  if (rejectionReason.length > 1000) {
    return res.status(400).json({
      success: false,
      message: "The reason can have at most 1000 characters",
    });
  }

  try {
    const transaction = await prisma.$transaction((tx) =>
      reviewPending(tx, req.params.id, "rejected", req, { rejectionReason }));
    if (!transaction) {
      return res.status(404).json({
        success: false,
        message: "Pending payment not found",
      });
    }

    return res.json({ success: true, transaction });
  } catch (error) {
    console.error("Admin payment rejection failed:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to reject payment",
    });
  }
};

module.exports = {
  listPayments,
  approvePayment,
  rejectPayment,
  applyApprovalEffect,
  withUsers,
};

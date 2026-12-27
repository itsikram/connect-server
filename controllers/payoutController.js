const { prisma, toId, isDuplicate } = require("../utils/db");

const getUserId = (req) => toId(req.profile?.user?._id || req.profile?.user || req.profile?._id);
const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const isFilled = (value, max) => typeof value === "string" && value.trim() !== "" && value.trim().length <= max;
const getSettings = async () => {
  const settings = await prisma.monetizationSettings.findUnique({ where: { singletonKey: "default" } });
  return {
    coinToBDTRate: Number(settings?.payout?.coinToBDTRate || 0.1),
    minimumCoins: Number(settings?.payout?.minimumCoins || 100),
    actionRewardCoins: Number(settings?.payout?.actionRewardCoins || 10),
  };
};

exports.listPayoutRequests = async (req, res, next) => {
  try {
    const requests = await prisma.payoutRequest.findMany({
      where: { userId: getUserId(req) },
      orderBy: { createdAt: "desc" },
      take: 200,
      // Which administrator looked at it is not for the user.
      omit: { auditLog: true, reviewedByAdminId: true },
    });
    return res.json({ success: true, requests });
  } catch (error) {
    return next(error);
  }
};

exports.createPayoutRequest = async (req, res, next) => {
  const { method, payoutAddress, recipientName, phoneNumber } = req.body || {};
  const amountCoins = Number(req.body?.amountCoins);
  if (!["mobile_recharge", "bkash", "nagad"].includes(method)) {
    return res.status(400).json({ success: false, message: "Choose mobile recharge, bKash, or Nagad." });
  }
  if (!Number.isInteger(amountCoins) || amountCoins < 1 || amountCoins > 1000000000 ||
      !isFilled(payoutAddress, 120) || !isFilled(recipientName, 120) || !isFilled(phoneNumber, 30)) {
    return res.status(400).json({ success: false, message: "Valid payout details and a whole coin amount are required." });
  }

  try {
    const settings = await getSettings();
    if (amountCoins < settings.minimumCoins) {
      return res.status(400).json({ success: false, message: `Minimum payout is ${settings.minimumCoins} coins.` });
    }
    const userId = getUserId(req);
    const request = await prisma.$transaction(async (tx) => {
      // Atomic reservation: only succeeds while withdrawable earnings cover the
      // amount. It also makes a second request of this person wait here.
      const reserved = await tx.$executeRaw`
        UPDATE users
        SET payoutReservedCoins = payoutReservedCoins + ${amountCoins}, updatedAt = ${new Date()}
        WHERE id = ${userId} AND creatorEarningsCoins - payoutReservedCoins >= ${amountCoins}`;
      if (!reserved) throw httpError(400, "You do not have enough withdrawable earnings.");
      const pending = await tx.payoutRequest.count({ where: { userId, status: "pending" } });
      if (pending >= 3) throw httpError(429, "You can have at most 3 pending payout requests.");
      return tx.payoutRequest.create({
        data: {
          userId,
          method,
          payoutAddress: payoutAddress.trim(),
          recipientName: recipientName.trim(),
          phoneNumber: phoneNumber.trim(),
          amountCoins,
          amountBDT: Number((amountCoins * settings.coinToBDTRate).toFixed(2)),
          exchangeRate: settings.coinToBDTRate,
          auditLog: [],
        },
      });
    });
    return res.status(201).json({ success: true, request });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
    return next(error);
  }
};

// Not mounted on any route (see Routes/walletRoutes.js): it trusts any
// client-sent actionKey/referenceId, which lets a script mint coins.
exports.claimActionReward = async (req, res, next) => {
  const actionKey = typeof req.body?.actionKey === "string" ? req.body.actionKey.trim() : "";
  const referenceId = typeof req.body?.referenceId === "string" ? req.body.referenceId.trim() : "";
  if (!actionKey || !referenceId) {
    return res.status(400).json({ success: false, message: "actionKey and referenceId are required." });
  }
  try {
    const settings = await getSettings();
    const userId = getUserId(req);
    try {
      await prisma.coinReward.create({ data: { userId, actionKey, referenceId, coins: settings.actionRewardCoins } });
    } catch (error) {
      if (isDuplicate(error)) {
        return res.status(409).json({ success: false, message: "This action has already earned coins." });
      }
      throw error;
    }
    await prisma.user.updateMany({
      where: { id: userId },
      data: { creatorEarningsCoins: { increment: settings.actionRewardCoins } },
    });
    return res.json({ success: true, coinsAwarded: settings.actionRewardCoins });
  } catch (error) {
    return next(error);
  }
};

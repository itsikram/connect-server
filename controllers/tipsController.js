const { prisma, toId } = require("../utils/db");
const { isBlockedBetween } = require("../utils/blocks");

const getUserId = (req) => toId(req.profile?.user?._id || req.profile?.user || req.profile?._id);
const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });

/**
 * The person who shows this username. The database also finds other capitals
 * and accents, so the name is compared again here. Capitals do not matter
 * (phones write the first letter as a capital), unless two people differ by
 * nothing else.
 */
const findRecipients = async (username) => {
  const rows = await prisma.profile.findMany({
    where: { username },
    select: { id: true, user: true, username: true, fullName: true },
    take: 20,
  });
  const exact = rows.filter((row) => row.username === username);
  return exact.length ? exact : rows.filter((row) => row.username.toLowerCase() === username.toLowerCase());
};

/** Rounded up, so that a tip split into small ones pays the fee as well. */
const platformFee = (amountCoins, feePercent) => Math.ceil(Number((amountCoins * feePercent / 100).toFixed(6)));

/**
 * How many coins this person bought and did not tip yet; the rest of the
 * wallet are free daily coins. There is no column for it, so it is counted
 * from the approved payments and the tips in the order they happened, bought
 * coins going first.
 */
const boughtCoinsLeft = async (db, userId) => {
  const payments = await db.transaction.findMany({
    where: { userId, type: "wallet_topup", status: "approved", coinsAmount: { gt: 0 } },
    select: { coinsAmount: true, reviewedAt: true, updatedAt: true },
  });
  if (!payments.length) return 0;
  const tips = await db.tip.findMany({ where: { senderId: userId }, select: { amountCoins: true, createdAt: true } });
  return [
    ...payments.map((payment) => ({ at: payment.reviewedAt || payment.updatedAt, coins: payment.coinsAmount })),
    ...tips.map((tip) => ({ at: tip.createdAt, coins: -tip.amountCoins })),
  ]
    .sort((a, b) => a.at - b.at)
    .reduce((left, { coins }) => Math.max(0, left + coins), 0);
};

exports.sendTip = async (req, res, next) => {
  const senderId = getUserId(req);
  const recipientUsername = typeof req.body?.recipientUsername === "string"
    ? req.body.recipientUsername.trim()
    : "";
  const amountCoins = req.body?.amountCoins;

  if (!recipientUsername || recipientUsername.length > 80) {
    return res.status(400).json({ message: "recipientUsername is required" });
  }
  if (!Number.isInteger(amountCoins) || amountCoins <= 0 || amountCoins > 100000) {
    return res.status(400).json({ message: "amountCoins must be an integer from 1 to 100000" });
  }

  try {
    const settings = await prisma.monetizationSettings.findUnique({ where: { singletonKey: "default" } });
    if (settings?.featureFlags?.tippingEnabled !== true) {
      return res.status(403).json({ message: "Creator tipping is currently unavailable" });
    }

    const recipients = await findRecipients(recipientUsername);
    if (recipients.length > 1) {
      return res.status(409).json({ message: "More than one person uses this username, so no tip was sent" });
    }
    const [recipient] = recipients;
    if (recipient?.user && recipient.user === String(senderId)) {
      return res.status(400).json({ message: "You cannot tip yourself" });
    }
    // Somebody across a block looks like nobody.
    if (!recipient?.user || await isBlockedBetween(String(req.profile._id), recipient.id)) {
      return res.status(404).json({ message: "Creator not found" });
    }

    const feePercent = Number(settings?.tipping?.platformFeePercent ?? 20);
    const platformFeeCoins = platformFee(amountCoins, feePercent);
    const creatorAmountCoins = amountCoins - platformFeeCoins;
    if (!(creatorAmountCoins >= 1)) {
      return res.status(400).json({ message: `This tip is too small: the platform fee is ${platformFeeCoins} coin${platformFeeCoins === 1 ? "" : "s"}. Please send more coins.` });
    }

    const tip = await prisma.$transaction(async (tx) => {
      // One statement: Prisma's updateMany first reads and then writes by id
      // only, so tips sent at the same moment would spend the same coins.
      const debited = await tx.$executeRaw`
        UPDATE users SET walletBalanceCoins = walletBalanceCoins - ${amountCoins}, updatedAt = ${new Date()}
        WHERE id = ${senderId} AND walletBalanceCoins >= ${amountCoins}`;
      if (!debited) throw httpError(400, "Insufficient coin balance");
      // Only bought coins become earnings that can be paid out. Free daily
      // coins stay coins: they go to the wallet of the creator.
      const bought = Math.min(amountCoins, await boughtCoinsLeft(tx, senderId));
      const earned = Math.floor(creatorAmountCoins * bought / amountCoins);
      const credited = await tx.user.updateMany({
        where: { id: recipient.user },
        data: {
          creatorEarningsCoins: { increment: earned },
          walletBalanceCoins: { increment: creatorAmountCoins - earned },
        },
      });
      if (!credited.count) throw httpError(404, "Creator not found");
      return tx.tip.create({
        data: {
          senderId,
          creatorId: recipient.user,
          amountCoins,
          platformFeeCoins,
          creatorAmountCoins,
        },
      });
    });
    return res.status(201).json({
      success: true,
      tip,
      message: `Tip sent to ${recipient.fullName || recipient.username}. Creator received ${creatorAmountCoins} coins.`,
    });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ message: error.message });
    return next(error);
  }
};

exports.platformFee = platformFee;
exports.boughtCoinsLeft = boughtCoinsLeft;

const { prisma, toId } = require("../utils/db");
const DAILY_REWARD_COINS = 10;

const todayKey = () => new Date().toISOString().slice(0, 10);

exports.getWallet = async (req, res, next) => {
  try {
    const userId = toId(req.profile?.user?._id || req.profile?.user || req.profile?._id);
    const user = userId ? await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        walletBalanceCoins: true,
        creatorEarningsCoins: true,
        payoutReservedCoins: true,
        subscriptionStatus: true,
        subscriptionTier: true,
        subscriptionExpiresAt: true,
        lastDailyCoinRewardDate: true,
      },
    }) : null;

    if (!user) {
      return res.status(404).json({ message: "Wallet owner not found" });
    }

    const hasExpired = user.subscriptionStatus === "active" &&
      user.subscriptionExpiresAt &&
      user.subscriptionExpiresAt <= new Date();
    if (hasExpired) {
      const now = new Date();
      // The date is checked again: a payment may have been approved just now.
      await prisma.$executeRaw`
        UPDATE users SET subscriptionStatus = 'expired', subscriptionTier = 'none', updatedAt = ${now}
        WHERE id = ${user.id} AND subscriptionStatus = 'active' AND subscriptionExpiresAt <= ${now}`;
    }

    const connectPlusActive = !hasExpired &&
      user.subscriptionStatus === "active" &&
      Boolean(user.subscriptionExpiresAt) &&
      user.subscriptionExpiresAt > new Date();

    return res.json({
      walletBalanceCoins: user.walletBalanceCoins || 0,
      creatorEarningsCoins: Math.max(
        0,
        (user.creatorEarningsCoins || 0) - (user.payoutReservedCoins || 0),
      ),
      payoutReservedCoins: user.payoutReservedCoins || 0,
      subscriptionStatus: hasExpired ? "expired" : user.subscriptionStatus || "none",
      subscriptionTier: hasExpired ? "none" : user.subscriptionTier || "none",
      subscriptionExpiresAt: user.subscriptionExpiresAt || null,
      connectPlusActive,
      dailyRewardCoins: DAILY_REWARD_COINS,
      dailyRewardAvailable: user.lastDailyCoinRewardDate !== todayKey(),
    });
  } catch (error) {
    return next(error);
  }
};

exports.claimDailyReward = async (req, res, next) => {
  try {
    const userId = toId(req.profile?.user?._id || req.profile?.user || req.profile?._id);
    const rewardDate = todayKey();
    // One statement: Prisma's updateMany first reads and then writes by id
    // only, so claims at the same moment would all be paid.
    const claimed = await prisma.$executeRaw`
      UPDATE users
      SET walletBalanceCoins = walletBalanceCoins + ${DAILY_REWARD_COINS}, lastDailyCoinRewardDate = ${rewardDate}, updatedAt = ${new Date()}
      WHERE id = ${userId} AND (lastDailyCoinRewardDate IS NULL OR lastDailyCoinRewardDate <> ${rewardDate})`;

    if (!claimed) {
      return res.status(409).json({
        success: false,
        message: "Daily coin reward has already been claimed",
        dailyRewardAvailable: false,
      });
    }

    return res.json({
      success: true,
      coinsAwarded: DAILY_REWARD_COINS,
      dailyRewardAvailable: false,
    });
  } catch (error) {
    return next(error);
  }
};

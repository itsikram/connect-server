const { prisma } = require("../utils/db");
const { graphIds } = require("../utils/profileGraph");
const { withoutOfficial } = require("../utils/officialConnect");
const { audienceLists, audienceWhere } = require("../services/contentShape");

exports.getDigest = async (req, res, next) => {
  try {
    const profileId = req.profile?._id;
    if (!profileId) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const soon = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);

    const me = String(profileId);
    // Everything except the connects' top post is independent: one round trip.
    const [allConnects, pendingConnectReqs, myPosts, notesThisWeek, upcomingEvents] = await Promise.all([
      graphIds.connects(me),
      prisma.connectRequest.count({ where: { profile: me } }),
      prisma.post.findMany({
        where: { author: me, createdAt: { gte: weekAgo } },
        select: {
          id: true,
          caption: true,
          createdAt: true,
          _count: { select: { reacts: true, comments: true } },
        },
      }),
      prisma.note.count({
        where: { user: me, updatedAt: { gte: weekAgo } },
      }),
      prisma.calendarEvent.findMany({
        where: { user: me, date: { gte: new Date(), lte: soon } },
        orderBy: { date: "asc" },
        take: 5,
        select: { id: true, title: true, date: true, time: true },
      }),
    ]);

    const reactsReceived = myPosts.reduce((n, post) => n + post._count.reacts, 0);
    const commentsReceived = myPosts.reduce((n, post) => n + post._count.comments, 0);

    // People only: the official account's daily posts would always be on top.
    const connectsList = await withoutOfficial(allConnects);
    const topConnectPost = connectsList.length
      ? await prisma.post.findFirst({
          where: {
            AND: [
              { author: { in: connectsList }, createdAt: { gte: weekAgo } },
              // Only what they let this person see: the audience, their
              // privacy setting, and no block in either direction.
              audienceWhere(me, await audienceLists({ _id: me, connects: connectsList })),
            ],
          },
          orderBy: { createdAt: "desc" },
          select: { id: true, caption: true, author: true, createdAt: true },
        })
      : null;

    return res.status(200).json({
      postsThisWeek: myPosts.length,
      reactsReceived,
      commentsReceived,
      connectCount: connectsList.length,
      pendingConnectReqs,
      notesThisWeek,
      upcomingEvents,
      topConnectPost,
    });
  } catch (error) {
    next(error);
  }
};

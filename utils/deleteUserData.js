const { Prisma, prisma, pluck, jsonArray } = require('./db')
const { deleteFilesLater } = require('./cloudinaryCleanup')
const { madeAt } = require('./objectId')
const { deleteSecureContent } = require('./secureMessages')
const feedFeedback = require('../services/feed/feedbackStore')
const watchViews = require('../services/feed/watchViews')
const { COMMENT_FILE, commentFiles } = require('../services/contentShape')
const officialConnect = require('./officialConnect')
const chessStore = require('../sockets/chess/store')
const carromStore = require('../sockets/carrom/store')
const { sharedRegistry } = require('../sockets/rooms/registry')
const { createParlorStore, NAMES: PARLOR_GAMES } = require('../sockets/parlor/store')

const parlorStores = Object.keys(PARLOR_GAMES).map(createParlorStore)

/**
 * Removes a profile, its user and every row that belongs to them, including
 * the social-graph join tables and the reacts/shares/views on content they
 * authored (relationMode = "prisma" means nothing cascades in the database).
 */
const deleteUserData = async (profileId) => {
    profileId = String(profileId)
    const sid = { select: { id: true } }

    const [profile, stories, posts, watches, messages, settings] = await Promise.all([
        prisma.profile.findUnique({ where: { id: profileId }, select: { id: true, user: true, profilePic: true, coverPic: true } }),
        prisma.story.findMany({ where: { author: profileId }, select: { id: true, image: true, music: true, createdAt: true } }),
        prisma.post.findMany({ where: { author: profileId }, select: { id: true, photos: true, gallery: true, createdAt: true } }),
        prisma.watch.findMany({ where: { author: profileId }, select: { id: true, videoUrl: true, thumbnail: true, createdAt: true } }),
        prisma.message.findMany({ where: { OR: [{ senderId: profileId }, { receiverId: profileId }] }, select: { id: true, attachment: true, senderId: true, timestamp: true } }),
        prisma.setting.findFirst({ where: { profile: profileId }, select: { id: true, chatBackground: true } }),
    ])

    const userIds = (await prisma.user.findMany({ where: { profile: profileId }, ...sid })).map((u) => u.id)
    if (profile?.user) userIds.push(profile.user)

    const postIds = pluck(posts, 'id')
    const watchIds = pluck(watches, 'id')
    const storyIds = pluck(stories, 'id')
    // Also what others wrote under this person's posts, videos and stories.
    const allComments = await prisma.comment.findMany({
        where: { OR: [{ author: profileId }, { post: { in: postIds } }, { watch: { in: watchIds } }, { story: { in: storyIds } }] },
        select: { id: true, ...COMMENT_FILE },
    })
    const commentIds = pluck(allComments, 'id')
    const allReplies = await prisma.cmntReply.findMany({
        where: { OR: [{ author: profileId }, { parent: { in: commentIds } }, { post: { in: postIds } }] },
        select: COMMENT_FILE,
    })

    // The feed's table is created on first use; leave it out if that never
    // happened and it cannot be created now.
    const hasFeedTable = await feedFeedback.ensureTable().then(() => true, () => false)
    const hasViewsTable = await watchViews.ensureTable().then(() => true, () => false)
    const hasOfficialTable = await officialConnect.ensureTable().then(() => true, () => false)
    const hasChessTable = await chessStore.ensureTable().then(() => true, () => false)
    const hasCarromTable = await carromStore.ensureTable().then(() => true, () => false)
    const hasRoomsTable = await sharedRegistry().ensureTable().then(() => true, () => false)
    const parlorTables = []
    for (const store of parlorStores) {
        if (await store.ensureTable().then(() => true, () => false)) parlorTables.push(store)
    }

    const own = { profile: profileId }
    const byUser = { user: profileId }
    const byUserId = { userId: { in: userIds } }

    await prisma.$transaction([
        // Content they authored, and everything hanging off it
        prisma.postMention.deleteMany({ where: { OR: [own, { post: { in: postIds } }] } }),
        prisma.postReact.deleteMany({ where: { OR: [own, { post: { in: postIds } }] } }),
        prisma.postShare.deleteMany({ where: { OR: [own, { post: { in: postIds } }] } }),
        prisma.postViewer.deleteMany({ where: { OR: [own, { post: { in: postIds } }] } }),
        prisma.watchReact.deleteMany({ where: { OR: [own, { watch: { in: watchIds } }] } }),
        prisma.watchShare.deleteMany({ where: { OR: [own, { watch: { in: watchIds } }] } }),
        prisma.storyReact.deleteMany({ where: { OR: [own, { story: { in: storyIds } }] } }),
        prisma.storySeen.deleteMany({ where: { OR: [own, { story: { in: storyIds } }] } }),
        prisma.cmntReply.deleteMany({ where: { OR: [{ author: profileId }, { parent: { in: commentIds } }, { post: { in: postIds } }] } }),
        prisma.comment.deleteMany({ where: { id: { in: commentIds } } }),
        prisma.report.deleteMany({ where: { OR: [{ reportedBy: profileId }, { targetProfile: profileId }, { targetPost: { in: postIds } }] } }),
        prisma.aIGeneratedPost.deleteMany({ where: { OR: [{ author: profileId }, { post: { in: postIds } }] } }),
        // Raw DELETEs for rows other rows may still point at (a share of their
        // post, the User row's profile ref): relationMode "prisma" emulates
        // NoAction as restrict, while Mongo left those references dangling.
        prisma.$executeRaw`DELETE FROM posts WHERE author = ${profileId}`,
        prisma.$executeRaw`DELETE FROM watches WHERE author = ${profileId}`,
        prisma.$executeRaw`DELETE FROM stories WHERE author = ${profileId}`,
        // Raw too: a reply inside this set points at another message in it,
        // which the emulated restrict on Message.parent would refuse.
        prisma.$executeRaw`DELETE FROM messages WHERE senderId = ${profileId} OR receiverId = ${profileId}`,
        prisma.notification.deleteMany({ where: { receiverId: profileId } }),

        // Social graph
        prisma.profileConnect.deleteMany({ where: { OR: [own, { connect: profileId }] } }),
        prisma.connectRequest.deleteMany({ where: { OR: [own, { requester: profileId }] } }),
        prisma.follow.deleteMany({ where: { OR: [{ follower: profileId }, { following: profileId }] } }),
        prisma.block.deleteMany({ where: { OR: [own, { blocked: profileId }] } }),
        prisma.relationship.deleteMany({ where: { OR: [{ userA: profileId }, { userB: profileId }, { createdBy: profileId }] } }),

        // Per-profile settings and tools
        prisma.setting.deleteMany({ where: own }),
        prisma.faceEncoding.deleteMany({ where: own }),
        prisma.userInterestProfile.deleteMany({ where: own }),
        ...(hasFeedTable ? [feedFeedback.deletesForProfile(profileId, postIds, watchIds)] : []),
        ...(hasViewsTable ? [watchViews.deletesForProfile(profileId, watchIds)] : []),
        ...(hasOfficialTable ? [prisma.officialConnect.deleteMany({ where: { id: profileId } })] : []),
        prisma.aIChat.deleteMany({ where: byUser }),
        prisma.calendarEvent.deleteMany({ where: byUser }),
        prisma.flashcard.deleteMany({ where: byUser }),
        prisma.habit.deleteMany({ where: byUser }),
        prisma.note.deleteMany({ where: byUser }),
        prisma.task.deleteMany({ where: byUser }),
        prisma.timerSession.deleteMany({ where: byUser }),
        prisma.reminder.deleteMany({ where: byUser }),
        prisma.fitnessProfile.deleteMany({ where: byUser }),
        prisma.fitnessDailyLog.deleteMany({ where: byUser }),
        prisma.meal.deleteMany({ where: byUser }),
        prisma.weightLog.deleteMany({ where: byUser }),
        prisma.workoutLog.deleteMany({ where: byUser }),
        prisma.recoveryProfile.deleteMany({ where: byUser }),
        prisma.recoveryCheckIn.deleteMany({ where: byUser }),
        prisma.recoveryCraving.deleteMany({ where: byUser }),
        prisma.recoveryLapse.deleteMany({ where: byUser }),
        prisma.recoveryChatMessage.deleteMany({ where: byUser }),
        prisma.ludoGame.deleteMany({ where: { host: profileId } }),
        ...(hasChessTable ? [chessStore.deletesForProfile(profileId)] : []),
        ...(hasCarromTable ? [carromStore.deletesForProfile(profileId)] : []),
        ...parlorTables.map((store) => store.deletesForProfile(profileId)),
        ...(hasRoomsTable ? [sharedRegistry().deletesForProfile(profileId)] : []),

        // Rows keyed by the User id
        prisma.savedVideo.deleteMany({ where: byUserId }),
        prisma.videoPlaylist.deleteMany({ where: byUserId }),
        prisma.coinReward.deleteMany({ where: byUserId }),
        prisma.coachingPurchase.deleteMany({ where: byUserId }),
        prisma.payoutRequest.deleteMany({ where: byUserId }),
        // An approved payment number stays, without the person's number and
        // picture, or the same payment could be handed in again from a new account.
        prisma.transaction.deleteMany({ where: { ...byUserId, status: { not: 'approved' } } }),
        prisma.transaction.updateMany({ where: byUserId, data: { senderMsisdn: '', screenshotUrl: null } }),
        prisma.tip.deleteMany({ where: { OR: [{ senderId: { in: userIds } }, { creatorId: { in: userIds } }] } }),

        prisma.$executeRaw`DELETE FROM profiles WHERE id = ${profileId}`,
        ...(userIds.length ? [prisma.$executeRaw`DELETE FROM users WHERE id IN (${Prisma.join(userIds)})`] : []),
    ])

    const files = (rows, ...fields) => rows.flatMap((row) => fields.map((field) => ({ url: row[field], since: row.createdAt })))
    deleteFilesLater([
        profile?.profilePic,
        profile?.coverPic,
        ...files(stories, 'image', 'music'),
        ...files(posts, 'photos'),
        ...posts.flatMap((post) => jsonArray(post.gallery).map((url) => ({ url, since: post.createdAt }))),
        ...files(watches, 'videoUrl', 'thumbnail'),
        ...messages.map((message) => ({ url: message.attachment, owner: message.senderId, since: madeAt(message) })),
        ...commentFiles([...allComments, ...allReplies]),
        settings?.chatBackground,
    ], { owner: profileId })
    // Encrypted secure-message content lives in its own table.
    await deleteSecureContent(messages.map((message) => message.id))
}

module.exports = deleteUserData

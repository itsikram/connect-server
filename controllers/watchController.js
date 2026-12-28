const { prisma, isValidId, toId, containsInsensitive } = require('../utils/db')
const generateAndUploadThumbnail = require('../utils/generateThumbnail')
const { enqueueCategorization } = require('../services/contentCategorizationQueue')
const { deleteCloudinaryResources } = require('../utils/cloudinaryCleanup')
const { invalidateFeed } = require('../services/feed/feedService')
const { forgetWatch } = require('../services/feed/watchViews')
const { rankedWatchIds, rankFoundWatches } = require('../services/feed/watchFeedService')
const { parseDriveMediaUrl, ownMediaUrl, getDriveFileMeta } = require('../utils/googleDrive')
const { createLimit } = require('../utils/limits')
const { readMediaUrl, readAudience, isAudience, readText, isCloudinaryUrl } = require('../utils/postInput')
const {
    profileArgs,
    commentInclude,
    watchInclude,
    postInclude,
    shapeWatch,
    shapePost,
    deleteCommentsWhere,
    removeContent,
    visibleWhere,
    audienceLists,
    canOpen,
    TOO_LONG,
    isStorableText,
} = require('../services/contentShape')

// comments: author (profilePic, user{firstName, surname}), replies with full author
const watchComments = commentInclude(
    profileArgs(['profilePic'], ['firstName', 'surname']),
    profileArgs()
)

const fullWatchInclude = () => watchInclude({ author: profileArgs(), comments: watchComments })

/** `?limit=` as a page size: missing, zero, negative or huge values never return everything. */
const pageSizeOf = (value, normal, max) => Math.min(Math.max(parseInt(value, 10) || normal, 1), max)

// A thumbnail downloads the whole video and runs ffmpeg on it: two at a time,
// with a short line behind them, and ten per person in ten minutes (people post
// one or two). Beyond that a video is saved without a picture of its own.
const THUMBNAILS_AT_ONCE = 2
const THUMBNAILS_WAITING = 6
const mayMakeThumbnail = createLimit({ windowMs: 10 * 60 * 1000, max: 10 })
const thumbnailLine = []
let thumbnailsRunning = 0
// Storage that never answers must not keep a place for good.
const THUMBNAIL_MS = 5 * 60 * 1000
// The website waits 30 seconds for its answer. A picture that takes longer is
// added to the video afterwards.
const ANSWER_WITHIN_MS = 20 * 1000
const within = (promise, ms, otherwise) => {
    let timer
    const late = new Promise((resolve, reject) => { timer = setTimeout(() => otherwise(resolve, reject), ms) })
    return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

const makeThumbnail = async (videoUrl, owner) => {
    if (!mayMakeThumbnail(String(owner)) || thumbnailLine.length >= THUMBNAILS_WAITING) throw new Error('too many videos at once')
    if (thumbnailsRunning >= THUMBNAILS_AT_ONCE) await new Promise((resolve) => thumbnailLine.push(resolve))
    else thumbnailsRunning += 1
    try {
        return await within(generateAndUploadThumbnail(videoUrl, { owner }), THUMBNAIL_MS, (_, reject) => reject(new Error('took too long')))
    } finally {
        // The next one takes over this place
        if (thumbnailLine.length) thumbnailLine.shift()()
        else thumbnailsRunning -= 1
    }
}

exports.createWatch = async (req, res, next) => {
    const profileId = toId(req.profile._id)
    const body = req.body || {}
    if (!isStorableText(body.caption)) return res.status(400).json({ message: TOO_LONG })
    const caption = readText(body.caption)
    const feeling = readText(body.feeling).trim().slice(0, 191)
    // Anything but 1, 2 or 3 is saved as Only Me, never wider than asked.
    const audience = readAudience(body.audience)

    try {
        const video = readMediaUrl(body.videoUrl)
        if (!video.url && !video.invalid) {
            return res.status(400).json({ message: 'videoUrl is required' })
        }
        // Only a video uploaded to this app's storage (/upload/video): the
        // server reads the file to make its thumbnail, and people's players
        // open the address.
        const videoUrl = video.invalid ? null : await ownMediaUrl(video.url, req)
        if (!videoUrl) {
            return res.status(400).json({ message: 'The video did not finish uploading. Please add it again.' })
        }
        const ownThumbnail = readMediaUrl(body.thumbnailUrl)
        const thumbnailUrl = ownThumbnail.url ? await ownMediaUrl(ownThumbnail.url, req) : null

        const cloudinaryFrameThumb = (url) => {
            if (!url || !url.includes('/upload/')) return ''
            // Prefer Cloudinary video frame transform when available.
            return url
                .replace('/video/upload/', '/video/upload/so_1,w_720,h_405,c_fill/')
                .replace(/\.(mp4|mov|webm|mkv|avi)(\?.*)?$/i, '.jpg$2')
        }

        let thumbnail = thumbnailUrl || ''
        let lateThumbnail = null
        const driveFile = parseDriveMediaUrl(videoUrl)
        if (thumbnail && driveFile) {
            // With its own thumbnail the file is not read below, so check here
            // that the address really is a video in this app's storage.
            let meta
            try {
                meta = await getDriveFileMeta(driveFile.account, driveFile.fileId)
            } catch (metaErr) {
                const status = Number(metaErr?.response?.status || metaErr?.code)
                // Drive being busy must not stop a post; a missing file must
                meta = status === 404 ? null : {}
            }
            if (!meta || (meta.mimeType && !/^(video\/|application\/octet-stream)/i.test(meta.mimeType))) {
                return res.status(400).json({ message: 'The video did not finish uploading. Please add it again.' })
            }
        }
        if (!thumbnail) {
            try {
                const job = makeThumbnail(videoUrl, req.profile._id)
                job.catch(() => {}) // looked at below, now or after the answer
                const result = await within(job, ANSWER_WITHIN_MS, (resolve) => { lateThumbnail = job; resolve(null) })
                thumbnail = result?.secure_url || (lateThumbnail && isCloudinaryUrl(videoUrl) && cloudinaryFrameThumb(videoUrl)) || ''
            } catch (thumbErr) {
                if (thumbErr.code === 'VIDEO_NOT_FOUND') {
                    return res.status(400).json({ message: 'The video did not finish uploading. Please add it again.' })
                }
                console.warn('Watch thumbnail generation failed, using fallback:', thumbErr.message)
                // No picture is better than the video's own address: players
                // then show the video's first frame instead of a broken image.
                thumbnail = (isCloudinaryUrl(videoUrl) && cloudinaryFrameThumb(videoUrl)) || ''
            }
        }

        const savedData = await prisma.watch.create({
            data: {
                caption,
                videoUrl,
                author: profileId,
                thumbnail,
                feeling,
                audience,
            },
        })
        lateThumbnail?.then((result) => result?.secure_url && prisma.watch.updateMany({
            where: { id: savedData.id, thumbnail },
            data: { thumbnail: result.secure_url },
        })).catch((error) => console.warn('Watch thumbnail could not be added later:', error.message))
        enqueueCategorization(savedData.id, 'watch')
        // Their own new video leads their video feed on the next visit.
        invalidateFeed(profileId)
        const populated = shapeWatch(await prisma.watch.findUnique({
            where: { id: savedData.id },
            include: watchInclude({ author: profileArgs(['profilePic', 'fullName', 'displayName'], ['firstName', 'surname']) }),
        }))

        return res.status(200).json({
            message: 'Watch Created Successfully',
            data: populated || savedData,
        })
    } catch (error) {
        next(error)
    }
}

exports.deleteWatch = async (req, res, next) => {
    try {
        const profileId = toId(req.profile?._id)
        const watchId = req.body.watchId

        if (!profileId) {
            return res.status(401).json({ message: 'Authentication required' })
        }

        if (!watchId || !isValidId(watchId)) {
            return res.status(400).json({ message: 'Valid watchId is required' })
        }

        // Only the author can delete — verify ownership server-side
        const existing = await prisma.watch.findUnique({ where: { id: String(watchId) } })
        if (!existing) {
            return res.status(404).json({ message: 'Watch not found' })
        }
        if (existing.author !== profileId) {
            return res.status(403).json({ message: 'Not authorized to delete this watch' })
        }

        const { attachments, commentIds } = await deleteCommentsWhere({ watch: existing.id })
        await removeContent('watch', existing.id)
        await prisma.$transaction([
            prisma.cmntReply.deleteMany({ where: { parent: { in: commentIds } } }),
            prisma.comment.deleteMany({ where: { watch: existing.id } }),
        ])
        forgetWatch(existing.id)
        invalidateFeed(profileId)
        await deleteCloudinaryResources([
            existing.videoUrl,
            existing.thumbnail,
            ...attachments,
        ], { owner: existing.author, since: existing.createdAt })
        return res.status(200).json({
            message: 'Watch Deleted Successfully',
            watchId,
        })
    } catch (error) {
        console.error('deleteWatch error:', error)
        return next(error)
    }
}

const listFields = {
    id: true, caption: true, thumbnail: true, videoUrl: true, youtubeId: true,
    feeling: true, audience: true, author: true, type: true, createdAt: true,
}

// The lists below are ordered the way the video feed is (services/feed/
// watchFeedService.js). Should that ever fail they are served newest first,
// as before, with at most one log line a minute.
let rankingFailureLoggedAt = 0
const newestInstead = (error) => {
    if (Date.now() - rankingFailureLoggedAt >= 60000) {
        rankingFailureLoggedAt = Date.now()
        console.error('[watch] personal ranking failed, serving newest first:', error)
    }
    return null
}
/** `rows` in the order of `ids`; rows the ids do not name are left out. */
const inOrder = (ids, rows) => {
    const byId = new Map(rows.map((row) => [String(row.id), row]))
    return ids.map((id) => byId.get(String(id))).filter(Boolean)
}

/**
 * GET /watch/related: videos for the player's Connect playlist. They come in
 * the order of the person's video feed; when the feed has fewer than asked
 * for, the newest other videos they may see fill the list up.
 */
exports.getRelatedWatchs = async (req, res, next) => {

    try {
        const pageSize = pageSizeOf(req.query.limit, 24, 40);
        // Fresh lists, as GET /feed/watches reads them: both share one ranking.
        const lists = await audienceLists({ _id: req.profile._id })
        const visible = await visibleWhere(req.profile, lists)
        const select = {
            ...listFields,
            authorDoc: profileArgs(['profilePic', 'fullName', 'displayName'], ['firstName', 'surname']),
            reacts: { orderBy: { createdAt: 'asc' }, select: { id: true, profile: true, type: true } },
            shares: { orderBy: { createdAt: 'asc' }, select: { id: true, profile: true } },
            comments: {
                orderBy: { createdAt: 'asc' },
                select: {
                    id: true, body: true, attachment: true, author: true, reacts: true,
                    authorDoc: profileArgs(['profilePic'], ['firstName', 'surname']),
                },
            },
        }
        const ranked = await rankedWatchIds({ profile: req.profile, lists, visible, limit: pageSize }).catch(newestInstead)
        const watches = ranked
            ? inOrder(ranked, ranked.length ? await prisma.watch.findMany({ where: { AND: [{ id: { in: ranked } }, visible] }, select }) : [])
            : await prisma.watch.findMany({ where: visible, select, orderBy: { createdAt: 'desc' }, take: pageSize })

        return res.status(200).json(watches.map((watch) => {
            shapeWatch(watch)
            // these comments were never populated with replies
            watch.comments.forEach((comment) => { delete comment.replies })
            return watch
        }));

    } catch (error) {
        next(error)
    }
}

// Searches every Watch on the server by caption or author name, so clients are
// not limited to the most recent page returned by /related. What is found
// comes in the order the video feed would give it, not newest first.
exports.searchWatches = async (req, res, next) => {
    try {
        const query = String(req.query.q || '').trim().slice(0, 100)
        if (!query) return res.status(200).json([])
        const pageSize = pageSizeOf(req.query.limit, 10, 30)

        const matchingProfiles = await prisma.profile.findMany({
            where: { OR: [{ fullName: containsInsensitive(query) }, { displayName: containsInsensitive(query) }] },
            select: { id: true },
            take: 50,
        })

        const or = [{ caption: containsInsensitive(query) }]
        if (matchingProfiles.length) {
            or.push({ author: { in: matchingProfiles.map((p) => p.id) } })
        }

        const lists = await audienceLists({ _id: req.profile._id })
        const where = {
            AND: [{ videoUrl: { not: null } }, { videoUrl: { not: '' } }, await visibleWhere(req.profile, lists)],
            OR: or,
        }
        const select = {
            id: true, caption: true, thumbnail: true, videoUrl: true, youtubeId: true,
            author: true, type: true, createdAt: true,
            authorDoc: profileArgs(['profilePic', 'fullName', 'displayName'], ['firstName', 'surname']),
        }
        const ranked = await rankFoundWatches({ profile: req.profile, lists, where, seed: query.toLowerCase(), limit: pageSize }).catch(newestInstead)
        const watches = ranked
            ? inOrder(ranked, ranked.length ? await prisma.watch.findMany({ where: { AND: [{ id: { in: ranked } }, where] }, select }) : [])
            : await prisma.watch.findMany({ where, select, orderBy: { createdAt: 'desc' }, take: pageSize })

        return res.status(200).json(watches.map(shapeWatch))
    } catch (error) {
        next(error)
    }
}

exports.getMyWatchs = async (req, res, next) => {

    try {
        let profile_id = req.query.profile;
        if (profile_id == req.profile._id && !req.query.profile) {
            profile_id = req.profile._id
        }
        if (!isValidId(profile_id)) return res.json().status(400)
        const watchs = await prisma.watch.findMany({
            where: { AND: [{ author: String(profile_id) }, await visibleWhere(req.profile)] },
            include: fullWatchInclude(),
            orderBy: { createdAt: 'desc' },
            // The profile page has no pages: more than anybody posted so far
            take: 1000,
        })

        res.json(watchs.map(shapeWatch)).status(200)

    } catch (error) {
        next(error)
    }
}

exports.getSingleWatch = async (req, res, next) => {

    try {

        let { watchId } = req.query
        if (!isValidId(watchId)) {
            return res.status(400).json({ message: 'Invalid watch id' })
        }
        watchId = String(watchId)

        // A watch the viewer may not see answers like a missing one.
        const watch = await canOpen('watch', watchId, req.profile)
            ? shapeWatch(await prisma.watch.findUnique({ where: { id: watchId }, include: fullWatchInclude() }))
            : null

        if (!watch) {
            return res.status(404).json({ message: 'Watch not found' })
        }
        return res.status(200).json(watch)

    } catch (error) {
        next(error)
    }
}

exports.updateWatch = async (req, res, next) => {

    try {

        let { watchId, caption, audience } = req.body
        let authorId = toId(req.profile?._id)

        let updateFields = {}
        if (!isStorableText(caption)) return res.status(400).json({ message: TOO_LONG })
        if (caption !== undefined) updateFields.caption = caption
        if (audience !== undefined) {
            if (!isAudience(audience)) {
                return res.status(400).json({ message: 'Choose Public, Connects or Only Me' })
            }
            updateFields.audience = Number(audience)
        }

        if (!watchId || Object.keys(updateFields).length === 0) {
            return res.status(400).json({ message: 'Nothing to update' })
        }

        const { count } = isValidId(watchId) && authorId
            ? await prisma.watch.updateMany({ where: { id: String(watchId), author: authorId }, data: updateFields })
            : { count: 0 }

        if (count) {
            enqueueCategorization(String(watchId), 'watch')
            const updatedWatch = shapeWatch(await prisma.watch.findUnique({ where: { id: String(watchId) }, include: watchInclude({ author: false }) }))
            return res.status(200).json({ message: 'Watch updated', watch: updatedWatch })
        }

        return res.status(404).json({ message: 'Watch not found or not authorized' })

    } catch (error) {
        console.log(error)
        return res.status(500).json({ message: 'Failed to update watch' })
    }
}


exports.getProfileWatch = async (req, res, next) => {
    const profileId = req.query.profile
    const pageNumber = pageSizeOf(req.query.pageNumber, 1, 100000)
    const limit = 3
    try {
        if (profileId && !isValidId(profileId)) {
            return res.status(400).json({ message: 'Valid profile is required' })
        }
        const where = { AND: [await visibleWhere(req.profile)] }
        if (profileId) where.AND.push({ author: String(profileId) })

        const newsFeedWatchs = await prisma.watch.findMany({
            where,
            include: fullWatchInclude(),
            orderBy: { createdAt: 'desc' },
            skip: (pageNumber - 1) * limit,
            take: limit,
        })

        const nextWatchs = await prisma.watch.findMany({
            where,
            select: { id: true },
            orderBy: { createdAt: 'desc' },
            skip: pageNumber * limit,
            take: limit,
        })

        let hasNewWatch = nextWatchs.length == 0 ? false : true
        res.json({ watchs: newsFeedWatchs.map(shapeWatch), hasNewWatch }).status(200)

    } catch (error) {
        console.log(error)
        next(error)
    }
}

exports.shareWatch = async (req, res, next) => {
    try {
        const profileId = toId(req.profile._id)
        const watchId = req.body.watchId
        const caption = req.body.caption || ''

        if (!isValidId(watchId)) {
            return res.status(400).json({ message: 'Watch share failed' })
        }
        if (!isStorableText(caption)) return res.status(400).json({ message: TOO_LONG })

        // A video this person may not open answers like a missing one.
        const theWatch = await canOpen('watch', watchId, req.profile) ? await prisma.watch.findUnique({ where: { id: watchId } }) : null
        if (!theWatch) {
            return res.status(404).json({ message: 'Watch not found' })
        }
        // A share shows it to other people, so of somebody else's videos only
        // those that everybody can see anyway.
        if (theWatch.author !== profileId && !(await canOpen('watch', watchId))) {
            return res.status(403).json({ message: 'Only public videos can be shared.' })
        }

        const savedPost = await prisma.post.create({
            data: {
                caption,
                photos: theWatch.thumbnail || '',
                author: profileId,
                type: 'shareWatch',
                location: String(watchId),
                hashtags: [],
                gallery: [],
            },
        })

        await prisma.watchShare.create({ data: { watch: theWatch.id, profile: profileId } })
        const updateWatch = shapeWatch(await prisma.watch.findUnique({ where: { id: theWatch.id }, include: watchInclude({ author: false }) }))

        const getPost = shapePost(await prisma.post.findUnique({
            where: { id: savedPost.id },
            include: postInclude({ author: profileArgs(), comments: watchComments }),
        }))

        if (updateWatch && getPost) {
            return res.status(200).json({
                message: 'Watch Shared Successfully',
                post: getPost,
                watch: updateWatch,
            })
        }

        return res.status(400).json({ message: 'Watch share failed' })
    } catch (error) {
        next(error)
    }
}

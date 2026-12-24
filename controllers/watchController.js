const { prisma, isValidId, toId, containsInsensitive } = require('../utils/db')
const generateAndUploadThumbnail = require('../utils/generateThumbnail')
const { enqueueCategorization } = require('../services/contentCategorizationQueue')
const { deleteCloudinaryResources } = require('../utils/cloudinaryCleanup')
const { invalidateFeed } = require('../services/feed/feedService')
const { forgetWatch } = require('../services/feed/watchViews')
const { parseDriveMediaUrl, getDriveFileMeta } = require('../utils/googleDrive')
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
    audienceLists,
    audienceWhere,
    publicWhere,
} = require('../services/contentShape')

// Watches `viewer` may see under the feed's audience rules (public only when
// signed out); authors always see their own, including Connects-only ones.
const visibleWhere = async (viewer) => {
    if (!viewer?._id) return publicWhere(await audienceLists())
    const viewerId = toId(viewer._id)
    return { OR: [{ author: viewerId }, audienceWhere(viewerId, await audienceLists(viewer))] }
}

// comments: author (profilePic, user{firstName, surname}), replies with full author
const watchComments = commentInclude(
    profileArgs(['profilePic'], ['firstName', 'surname']),
    profileArgs()
)

const fullWatchInclude = () => watchInclude({ author: profileArgs(), comments: watchComments })

exports.createWatch = async (req, res, next) => {
    const profileId = toId(req.profile._id)
    const body = req.body || {}
    const caption = readText(body.caption)
    const feeling = readText(body.feeling).trim()
    // Anything but 1, 2 or 3 is saved as Only Me, never wider than asked.
    const audience = readAudience(body.audience)

    try {
        const video = readMediaUrl(body.videoUrl)
        if (!video.url && !video.invalid) {
            return res.status(400).json({ message: 'videoUrl is required' })
        }
        const videoUrl = video.url
        // Only a video uploaded to this app's storage (/upload/video): the
        // server reads the file to make its thumbnail, and people's players
        // open the address.
        if (video.invalid || !(parseDriveMediaUrl(videoUrl) || isCloudinaryUrl(videoUrl))) {
            return res.status(400).json({ message: 'The video did not finish uploading. Please add it again.' })
        }
        const ownThumbnail = readMediaUrl(body.thumbnailUrl)
        const thumbnailUrl = ownThumbnail.invalid ? null : ownThumbnail.url

        const cloudinaryFrameThumb = (url) => {
            if (!url || !url.includes('/upload/')) return ''
            // Prefer Cloudinary video frame transform when available.
            return url
                .replace('/video/upload/', '/video/upload/so_1,w_720,h_405,c_fill/')
                .replace(/\.(mp4|mov|webm|mkv|avi)(\?.*)?$/i, '.jpg$2')
        }

        let thumbnail = thumbnailUrl || ''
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
                const result = await generateAndUploadThumbnail(videoUrl)
                thumbnail = result?.secure_url || ''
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

        const { comments, replies, commentIds } = await deleteCommentsWhere({ watch: existing.id })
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
            ...comments.map((comment) => comment.attachment),
            ...replies.map((reply) => reply.attachment),
        ])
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

exports.getRelatedWatchs = async (req, res, next) => {

    try {
        const pageSize = Math.min(parseInt(req.query.limit, 10) || 24, 40);
        const watches = await prisma.watch.findMany({
            where: await visibleWhere(req.profile),
            select: {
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
            },
            orderBy: { createdAt: 'desc' },
            take: pageSize,
        });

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
// not limited to the most recent page returned by /related.
exports.searchWatches = async (req, res, next) => {
    try {
        const query = String(req.query.q || '').trim().slice(0, 100)
        if (!query) return res.status(200).json([])
        const pageSize = Math.min(parseInt(req.query.limit, 10) || 10, 30)

        const matchingProfiles = await prisma.profile.findMany({
            where: { OR: [{ fullName: containsInsensitive(query) }, { displayName: containsInsensitive(query) }] },
            select: { id: true },
            take: 50,
        })

        const or = [{ caption: containsInsensitive(query) }]
        if (matchingProfiles.length) {
            or.push({ author: { in: matchingProfiles.map((p) => p.id) } })
        }

        const watches = await prisma.watch.findMany({
            where: {
                AND: [{ videoUrl: { not: null } }, { videoUrl: { not: '' } }, await visibleWhere(req.profile)],
                OR: or,
            },
            select: {
                id: true, caption: true, thumbnail: true, videoUrl: true, youtubeId: true,
                author: true, type: true, createdAt: true,
                authorDoc: profileArgs(['profilePic', 'fullName', 'displayName'], ['firstName', 'surname']),
            },
            orderBy: { createdAt: 'desc' },
            take: pageSize,
        })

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
            where: { AND: [{ author: toId(profile_id) }, await visibleWhere(req.profile)] },
            include: fullWatchInclude(),
            orderBy: { createdAt: 'desc' },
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
        const visible = await prisma.watch.count({ where: { AND: [{ id: watchId }, await visibleWhere(req.profile)] } })
        const watch = visible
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

        let where = { id: String(watchId) }
        if (authorId) where.author = authorId

        const { count } = isValidId(watchId) ? await prisma.watch.updateMany({ where, data: updateFields }) : { count: 0 }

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
    const pageNumber = Math.max(parseInt(req.query.pageNumber, 10) || 1, 1)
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

        const theWatch = await prisma.watch.findUnique({ where: { id: String(watchId) } })
        if (!theWatch) {
            return res.status(404).json({ message: 'Watch not found' })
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

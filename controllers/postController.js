const { prisma, isValidId, toId, sameId, jsonArray } = require('../utils/db')
const { rankPosts } = require('../utils/feedRanking')
const { invalidateFeed } = require('../services/feed/feedService')
const { enqueueCategorization } = require('../services/contentCategorizationQueue')
const { deleteCloudinaryResources } = require('../utils/cloudinaryCleanup')
const { ownMediaUrl } = require('../utils/googleDrive')
const { readMediaUrl, readGallery, readAudience, isAudience, readText } = require('../utils/postInput')
const {
    profileArgs,
    commentInclude,
    postInclude,
    shapePost,
    shapeComment,
    audienceLists,
    audienceWhere,
    visibleWhere,
    canOpen,
    hideClosedParents,
    TOO_LONG,
    isStorableText,
    deleteCommentsWhere,
    removeContent,
} = require('../services/contentShape')

// Names are at most 191 characters. Without the limit and without "[" inside a
// name, a text of thousands of "@[" is searched again from every one of them.
const mentionTokenPattern = /@\[[^\]\[]{1,200}\]\(([a-f\d]{24})\)/gi
// Far more than anybody tags in one post
const MAX_MENTIONS = 100
const MAX_HASHTAGS = 100
const MAX_GALLERY = 500
const NOT_UPLOADED = 'The photo or video did not finish uploading. Please add it again.'
const hashtagPattern = /(^|[^\p{L}\p{N}_])#([\p{L}\p{N}_]{1,50})/gu

const extractPostTags = async (caption) => {
    const text = String(caption || '')
    const hashtags = new Set()
    let hashtagMatch
    while ((hashtagMatch = hashtagPattern.exec(text))) {
        hashtags.add(hashtagMatch[2].toLowerCase())
    }
    hashtagPattern.lastIndex = 0

    const mentionIds = new Set()
    let mentionMatch
    while ((mentionMatch = mentionTokenPattern.exec(text))) {
        if (isValidId(mentionMatch[1])) mentionIds.add(mentionMatch[1].toLowerCase())
    }
    mentionTokenPattern.lastIndex = 0

    const usernames = []
    const usernamePattern = /(^|[^\p{L}\p{N}_])@([a-zA-Z0-9_.-]{3,50})/gu
    let usernameMatch
    while ((usernameMatch = usernamePattern.exec(text)) && usernames.length < MAX_MENTIONS) usernames.push(usernameMatch[2])
    if (usernames.length) {
        const profiles = await prisma.profile.findMany({ where: { username: { in: usernames } }, select: { id: true } })
        profiles.forEach((profile) => mentionIds.add(String(profile.id)))
    }

    return { hashtags: [...hashtags].slice(0, MAX_HASHTAGS), mentions: [...mentionIds].slice(0, MAX_MENTIONS) }
}
exports.extractPostTags = extractPostTags // for its test

/**
 * The post's pictures as they may be stored, or null when one of them is not a
 * file of this app. What the post already has may stay: an edit screen sends it
 * back as it was stored, also from before addresses were checked.
 */
const ownPictures = async (req, urls, stored = []) => {
    if (urls.length > MAX_GALLERY) return null
    const kept = new Set(stored)
    const own = await Promise.all(urls.map((url) => (kept.has(url) ? url : ownMediaUrl(url, req))))
    return own.every(Boolean) ? own : null
}

// Mentions live in a join table; keep only ids that point at a profile.
const mentionRows = async (mentions) => {
    if (!mentions.length) return []
    const existing = await prisma.profile.findMany({ where: { id: { in: mentions } }, select: { id: true } })
    return existing.map((profile) => ({ profile: profile.id }))
}

const replaceMentions = async (postId, mentions) => {
    const rows = await mentionRows(mentions)
    await prisma.$transaction([
        prisma.postMention.deleteMany({ where: { post: postId } }),
        ...(rows.length ? [prisma.postMention.createMany({ data: rows.map((row) => ({ ...row, post: postId })), skipDuplicates: true })] : []),
    ])
}

const commentAuthor = profileArgs(
    ['profilePic', 'fullName', 'displayName', 'username', 'nickname'],
    ['firstName', 'surname']
)
const fullComments = commentInclude(commentAuthor)

// author (+ user), parentPost (+ author + user), comments (+ author, replies)
const fullPostInclude = (extra = {}) => postInclude({
    author: profileArgs(),
    parent: profileArgs(),
    comments: fullComments,
    ...extra,
})

/** The whole post as `viewer` may see it. */
const findFullPost = async (id, viewer, extra) => {
    const post = shapePost(await prisma.post.findUnique({ where: { id }, include: fullPostInclude(extra) }))
    return post && (await hideClosedParents([post], await visibleWhere(viewer)))[0]
}


exports.createPost = async (req, res, next) => {
    try {
        let profileId = toId(req.profile._id)
        const body = req.body || {}
        if (!isStorableText(body.caption) || !isStorableText(body.location)) {
            return res.status(400).json({ message: TOO_LONG })
        }
        let caption = readText(body.caption)
        let feelings = readText(body.feelings).trim().slice(0, 191)
        let location = readText(body.location).trim()
        // Anything but 1, 2 or 3 is saved as Only Me, never wider than asked.
        let audience = readAudience(body.audience)
        const gallery = readGallery(body.gallery)
        if (!gallery) {
            return res.status(400).json({ message: 'Gallery must be an array of image URLs' })
        }
        // Forms send a missing picture as '' or 'null'; that is no picture.
        // Website copies from before this fix sent their "uploading" spinner
        // in place of the first picture after "Add more images". The pictures
        // that did upload are in the gallery, so the first of them leads.
        const sentSpinner = typeof body.photos === 'string' && /\/assets\/images\/loading\.gif$/.test(body.photos.trim())
        const photo = readMediaUrl(sentSpinner && gallery.length ? '' : body.photos)
        if (photo.invalid) {
            return res.status(400).json({ message: NOT_UPLOADED })
        }
        let thumbnail_url = photo.url
        if (sentSpinner && !thumbnail_url && gallery.length) thumbnail_url = gallery.shift()
        if (!caption && !thumbnail_url && !gallery.length && !feelings && !location) {
            return res.status(400).json({ message: 'Write something or add a photo or video first.' })
        }
        const pictures = await ownPictures(req, [...(thumbnail_url ? [thumbnail_url] : []), ...gallery])
        if (!pictures) return res.status(400).json({ message: NOT_UPLOADED })
        if (thumbnail_url) thumbnail_url = pictures.shift()
        const { hashtags, mentions } = await extractPostTags(caption)

        const savedData = await prisma.post.create({
            data: {
                caption,
                photos: thumbnail_url,
                gallery: pictures,
                author: profileId,
                feelings,
                location,
                audience,
                hashtags,
            },
        })
        if (mentions.length) await replaceMentions(savedData.id, mentions)
        enqueueCategorization(savedData.id, 'post')
        // Their next look at the feed ranks again, so the new post is in it.
        invalidateFeed(profileId)

        const getPost = await findFullPost(savedData.id, req.profile, { parent: false })
        res.status(200).json({
            message: 'Post Created Successfully',
            post: getPost
        })


    } catch (error) {
        next(error)
    }

}

exports.deletePost = async (req, res, next) => {
    try {
        let profileId = req.profile._id
        let postId = req.body.postId

        if (!isValidId(postId)) {
            return res.status(400).json({ message: 'Invalid post id' })
        }
        // Ownership comes from the post itself, never from the request body.
        const deletePost = await prisma.post.findUnique({ where: { id: String(postId) } })
        if (!deletePost) {
            return res.status(404).json({ message: 'Post not found' })
        }
        if (!sameId(deletePost.author, profileId)) {
            return res.status(403).json({ message: 'You can only delete your own posts' })
        }

        const { attachments, commentIds } = await deleteCommentsWhere({ post: deletePost.id })
        await removeContent('post', deletePost.id)
        await prisma.$transaction([
            prisma.cmntReply.deleteMany({ where: { parent: { in: commentIds } } }),
            prisma.comment.deleteMany({ where: { post: deletePost.id } }),
        ])
        await deleteCloudinaryResources([
            deletePost.photos,
            ...(Array.isArray(deletePost.gallery) ? deletePost.gallery : []),
            ...attachments,
        ], { owner: deletePost.author, since: deletePost.createdAt })
        return res.status(200).json({
            message: 'Post Deleted Successfully'
        })
    } catch (error) {
        next(error)
    }
}

exports.sharePost = async (req, res, next) => {
    try {
        let profileId = toId(req.profile._id)
        let postId = req.body.postId
        let caption = req.body.caption
        if (!isStorableText(caption)) return res.status(400).json({ message: TOO_LONG })
        // A post this person may not open answers like a missing one.
        let thePost = await canOpen('post', postId, req.profile) ? await prisma.post.findUnique({ where: { id: postId } }) : null
        if (!thePost) return res.status(404).json({ message: 'Post not found' })
        // A share carries the text and pictures on to other people, so of
        // somebody else's posts only those that everybody can see anyway.
        if (!sameId(thePost.author, profileId)) {
            const everybody = await visibleWhere()
            if (!(await prisma.post.count({ where: { AND: [{ id: postId }, everybody] } }))) {
                return res.status(403).json({ message: 'Only public posts can be shared.' })
            }
            // A share of a share: its pictures are only public while the original is
            thePost = (await hideClosedParents([thePost], everybody))[0]
        }
        const { hashtags, mentions } = await extractPostTags(caption)

        const savedPost = await prisma.post.create({
            data: {
                caption,
                photos: thePost.photos,
                gallery: Array.isArray(thePost.gallery) ? thePost.gallery : [],
                author: profileId,
                parentPost: thePost.id,
                type: 'share',
                hashtags,
            },
        })
        if (mentions.length) await replaceMentions(savedPost.id, mentions)
        invalidateFeed(profileId)

        if (savedPost) {
            await prisma.postShare.create({ data: { post: thePost.id, profile: profileId } })
            const getPost = await findFullPost(savedPost.id, req.profile)
            return res.status(200).json({ message: 'Post Shared Succesfully', post: getPost })
        }


        return res.status(400).json({ message: 'Post Shared Failed' })



    } catch (error) {
        next(error)
    }
}

exports.getMyPosts = async (req, res, next) => {

    try {
        let profile_id = req.query.profile;
        if (req.profile.username == profile_id) {
            profile_id = req.profile._id
        }


        if (!isValidId(profile_id)) return res.json().status(400)
        const visible = await visibleWhere(req.profile)
        const posts = await prisma.post.findMany({
            where: { AND: [{ author: String(profile_id) }, visible] },
            include: fullPostInclude(),
            orderBy: { createdAt: 'desc' },
            // The profile page has no pages: more than anybody wrote so far
            take: 1000,
        })

        res.status(200).json(await hideClosedParents(posts.map(shapePost), visible))

    } catch (error) {
        next(error)
    }
}

exports.getSinglePost = async (req, res, next) => {

    try {

        let { postId } = req.query
        if (!isValidId(postId)) {
            return res.status(400).json({ message: 'Invalid post id' })
        }
        postId = String(postId)

        // A post the viewer may not see answers like a missing one.
        const post = await canOpen('post', postId, req.profile) ? await findFullPost(postId, req.profile, {
            viewers: { select: { id: true, fullName: true, displayName: true, profilePic: true, username: true, isActive: true } },
        }) : null

        if (!post) {
            return res.status(404).json({ message: 'Post not found' })
        }
        // Who looked at it is not for visitors from outside
        return res.status(200).json(req.profile?._id ? post : { ...post, viewers: [] })

    } catch (error) {
        next(error)
    }
}

exports.updatePost = async (req, res, next) => {
    let { postId, caption, feelings, location, photos, audience, gallery } = req.body
    try {
        const existing = isValidId(postId) ? await prisma.post.findUnique({ where: { id: String(postId) }, select: { id: true, author: true, photos: true, gallery: true, type: true, parentPost: true } }) : null
        if (!existing) {
            return res.status(404).json({ message: 'Post not found' })
        }
        if (!sameId(existing.author, req.profile._id)) {
            return res.status(403).json({ message: 'You can only edit your own posts' })
        }
        if (![caption, feelings, location].every(isStorableText)) {
            return res.status(400).json({ message: TOO_LONG })
        }

        // A share comes without its pictures while the original is closed to
        // the sharer. The app's edit screen sends that back; they stay stored.
        const noGallery = gallery !== undefined && readGallery(gallery)?.length === 0
        const isShare = existing.parentPost || existing.type === 'shareWatch'
        if (isShare && ((photos !== undefined && !photos) || noGallery)) {
            const shown = await findFullPost(existing.id, req.profile)
            if (existing.photos && !shown?.photos && !photos) photos = undefined
            if (jsonArray(existing.gallery).length && !shown?.gallery?.length && noGallery) gallery = undefined
        }

        let updateData = {}
        let mentions = null
        const storedPictures = [existing.photos, ...jsonArray(existing.gallery)]

        if (caption !== undefined) {
            updateData.caption = caption
            const tags = await extractPostTags(caption)
            updateData.hashtags = tags.hashtags
            mentions = tags.mentions
        }

        if (feelings !== undefined) {
            updateData.feelings = feelings && feelings.slice(0, 191)
        }

        if (location !== undefined) {
            updateData.location = location
        }

        if (photos !== undefined) {
            const photo = readMediaUrl(photos)
            // An edit screen sends the picture back as it was stored; only a
            // changed value has to be a web address.
            if (photo.invalid && photos !== existing.photos) {
                return res.status(400).json({ message: NOT_UPLOADED })
            }
            if (!photo.invalid) {
                const own = await ownPictures(req, photo.url ? [photo.url] : [], storedPictures)
                if (!own) return res.status(400).json({ message: NOT_UPLOADED })
                updateData.photos = own[0] || null
            }
        }

        if (gallery !== undefined) {
            gallery = readGallery(gallery)
            if (!gallery) {
                return res.status(400).json({ message: 'Gallery must be an array of image URLs' })
            }

            updateData.gallery = await ownPictures(req, gallery, storedPictures)
            if (!updateData.gallery) return res.status(400).json({ message: NOT_UPLOADED })
        }

        if (audience !== undefined) {
            if (!isAudience(audience)) {
                return res.status(400).json({ message: 'Choose Public, Connects or Only Me' })
            }
            updateData.audience = Number(audience)
        }

        await prisma.post.update({ where: { id: existing.id }, data: updateData })
        if (mentions) await replaceMentions(existing.id, mentions)
        enqueueCategorization(existing.id, 'post')
        invalidateFeed(req.profile._id)

        const populatedPost = await findFullPost(existing.id, req.profile)

        res.status(200).json({
            message: 'Post Updated Successfully',
            post: populatedPost
        })
    } catch (error) {
        next(error)
    }
}


exports.getNewsFeed = async (req, res, next) => {
    let profile = req.profile
    let pageNumber = Number(req.query.pageNumber) || 1
    let limit = 10
    try {
        if (!profile || !profile._id) {
            return res.status(401).json({ message: 'Unauthorized' })
        }

        const currentUserId = toId(profile._id)
        const lists = await audienceLists(profile)

        // Audience values: 1 = Public, 2 = Connects, 3 = Only Me; blocked authors excluded
        const where = audienceWhere(currentUserId, lists)

        const RANK_WINDOW = 40
        const connectIds = new Set(lists.connects.map((id) => String(id)))
        const authorLite = profileArgs(
            ['fullName', 'displayName', 'username', 'nickname', 'profilePic', 'isOfficial', 'isVerified', 'isActive', 'lastActive'],
            ['firstName', 'surname']
        )

        const rankedWindow = (await prisma.post.findMany({
            where,
            include: postInclude({
                author: authorLite,
                parent: authorLite,
                parentSelect: ['caption', 'photos', 'type', 'location', 'createdAt', 'parentPost'],
            }),
            orderBy: { createdAt: 'desc' },
            take: RANK_WINDOW,
        })).map(shapePost)

        const ranked = rankPosts(rankedWindow, {
            connectIds,
            currentUserId: String(currentUserId),
        })
        const start = (pageNumber - 1) * limit
        const pagePosts = await hideClosedParents(ranked.slice(start, start + limit), await visibleWhere(profile, lists))

        // populate comments (author + replies) for the page only, as before
        const pageIds = pagePosts.map((post) => post._id)
        const commentRows = pageIds.length ? await prisma.comment.findMany({
            where: { post: { in: pageIds } },
            include: fullComments,
            orderBy: { createdAt: 'asc' },
        }) : []
        const byPost = new Map()
        for (const comment of commentRows) {
            if (!byPost.has(comment.post)) byPost.set(comment.post, [])
            byPost.get(comment.post).push(shapeComment(comment))
        }
        const newsFeedPosts = pagePosts.map((post) => ({ ...post, comments: byPost.get(post._id) || [] }))
        const hasNewPost = start + limit < ranked.length
        res.status(200).json({ posts: newsFeedPosts, hasNewPost })

    } catch (error) {
        console.log(error)
        next(error)
    }
}

const { prisma, isValidId, toId, sameId } = require('../utils/db')
const { deleteCloudinaryResources } = require('../utils/cloudinaryCleanup')
const { ownMediaUrl } = require('../utils/googleDrive')
const { readMediaUrl, readAudience } = require('../utils/postInput')
const {
    profileArgs,
    commentInclude,
    storyInclude,
    shapeStory,
    audienceLists,
    audienceWhere,
    publicWhere,
    visibleWhere,
    canOpen,
    deleteCommentsWhere,
    removeContent,
} = require('../services/contentShape')

// comments populated with author only (no replies), as the Mongo populate did
const authorOnlyComments = commentInclude(profileArgs(['profilePic'], ['firstName', 'surname']), undefined, false)

// The background is a gradient of two colours, and everybody who opens the
// story gets it as a page style: no quotes, slashes or colons, so it cannot
// load an address. The column holds 64 characters. The website writes its
// colours as rgb(..), which is longer than that, so they are kept as #rrggbb.
const hexByte = (value) => Math.min(Math.round(value), 255).toString(16).padStart(2, '0')
const shortColours = (style) => style.replace(
    /rgba?\(\s?(\d{1,3}),\s?(\d{1,3}),\s?(\d{1,3})(?:,\s?([\d.]{1,8}))?\s?\)/gi,
    (_, r, g, b, a) => `#${[r, g, b].map(hexByte).join('')}${a === undefined ? '' : hexByte((Number(a) || 0) * 255)}`,
)
const readStyle = (value) => {
    if (typeof value !== 'string' || value.length > 200 || !/^[a-z0-9#%.,()\s-]*$/i.test(value)) return ''
    const style = value.length > 64 ? shortColours(value) : value
    return style.length > 64 ? '' : style
}

/** Who looked at a story is only for its author. */
const forViewer = (story, viewer) => (story && !sameId(story.author, viewer) ? { ...story, seenBy: [] } : story)

exports.postStory = async(req,res,next) => {
    try {
        let profileId = toId(req.profile._id)
        const picture = readMediaUrl(req.body.image)
        let image = picture.url ? await ownMediaUrl(picture.url, req) : ''
        if (picture.invalid || image === null) {
            return res.status(400).json({ message: 'The photo did not finish uploading. Please add it again.' })
        }
        let storyBg = readStyle(req.body.storyBg)
        // Without a choice public as before, a value that means nothing is Only Me
        let audience = readAudience(req.body.audience || 1)
        await prisma.story.create({
            data: {
                image,
                bgColor: storyBg,
                audience,
                author: profileId
            }
        })
        return res.status(200).json({
            message: 'Story Created Successfully'
        })

    } catch (error) {
        next(error)
    }

}

exports.deleteStory = async (req,res,next) => {
    try {
        let profileId = req.profile._id
        let storyId = req.body.storyId
        let story = isValidId(storyId) ? await prisma.story.findUnique({ where: { id: String(storyId) } }) : null

        if (!story) {
            return res.status(404).json({ message: 'Story not found' })
        }
        if (!sameId(profileId, story.author)) {
            return res.status(403).json({ message: 'You can only delete your own stories' })
        }

        const { attachments, commentIds } = await deleteCommentsWhere({ story: story.id })
        await removeContent('story', story.id)
        await prisma.$transaction([
            prisma.cmntReply.deleteMany({ where: { parent: { in: commentIds } } }),
            prisma.comment.deleteMany({ where: { story: story.id } }),
        ])
        await deleteCloudinaryResources([
            story.image,
            story.music,
            ...attachments,
        ], { owner: story.author, since: story.createdAt })
        return res.status(200).json({
            message: 'Story Deleted Successfully'
        })

    } catch (error) {
        next(error)
    }
}

exports.getMyStories = async(req,res,next) => {

    try {
        let profile_id = req.query.profile;

        if(isValidId(profile_id)) {
            let stories = await prisma.story.findMany({
                where: { AND: [{ author: String(profile_id) }, await visibleWhere(req.profile)] },
                include: storyInclude({ author: profileArgs(), comments: authorOnlyComments }),
                orderBy: { createdAt: 'desc' },
            })

            return res.json(stories.map((story) => forViewer(shapeStory(story), req.profile))).status(200)
        }

        return res.json({message: 'Invalid Profile Id'}).status(403)


    } catch (error) {
        next(error)
    }
}

exports.getSingleStory = async(req,res,next) => {
    try {

        let storyId = req.query.storyId;


        if(isValidId(storyId)) {
            // A story this person may not open answers like a missing one.
            if (!(await canOpen('story', storyId, req.profile))) return res.status(404).json({ message: 'Story not found' })

            const commentAuthor = profileArgs(['profilePic', 'fullName', 'displayName'], ['firstName', 'surname'])
            let story = await prisma.story.findUnique({
                where: { id: storyId },
                include: storyInclude({ author: profileArgs(), comments: commentInclude(commentAuthor) }),
            })

            return res.status(200).json(forViewer(shapeStory(story), req.profile))
        }

        return res.json({message: 'Invalid story id passed'}).status(404)




    } catch (error) {
        next(error)
    }
}


exports.getAllStories = async(req,res,next) => {

    try {
        const profile = req.profile;
        let where
        if (profile) {
            where = audienceWhere(toId(profile._id), await audienceLists(profile))
        } else {
            where = publicWhere(await audienceLists())
        }

        let newsFeedStories = await prisma.story.findMany({
            where,
            include: storyInclude({
                author: profileArgs(['profilePic', 'fullName'], ['firstName', 'surname']),
                comments: authorOnlyComments,
            }),
            orderBy: { createdAt: 'desc' },
            take: 10,
        })

        res.json(newsFeedStories.map((story) => forViewer(shapeStory(story), profile))).status(200)

    } catch (error) {
        console.log(error)
        next(error)
    }
}

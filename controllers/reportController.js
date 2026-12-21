const { prisma } = require('../utils/db')
const { ensureOfficialAccount } = require('../utils/connectOfficialAccount')

const REPORT_REASONS = [
    'Spam',
    'Harassment or bullying',
    'Hate speech',
    'Violence or dangerous acts',
    'Nudity or sexual content',
    'False information',
    'Impersonation',
    'Scam or fraud',
    'Other',
]

const normalizeReason = (reason) => String(reason || '').trim()
const normalizeDetails = (details) => String(details || '').trim().slice(0, 500)

const validateReason = (reason) => {
    if (!reason) return 'Please select a reason for this report'
    if (!REPORT_REASONS.includes(reason)) return 'Please select a valid reason'
    return null
}

exports.REPORT_REASONS = REPORT_REASONS

exports.reportPost = async (req, res, next) => {
    try {
        const reporterId = req.profile._id
        const postId = req.body.postId || req.body.targetPost
        const reason = normalizeReason(req.body.reason)
        const details = normalizeDetails(req.body.details)

        if (!postId) {
            return res.status(400).json({ message: 'Post is required' })
        }

        const reasonError = validateReason(reason)
        if (reasonError) {
            return res.status(400).json({ message: reasonError })
        }

        const post = await prisma.post.findUnique({ where: { id: String(postId) }, select: { id: true, author: true } })
        if (!post) {
            return res.status(404).json({ message: 'Post not found' })
        }

        if (String(post.author) === String(reporterId)) {
            return res.status(400).json({ message: 'You cannot report your own post' })
        }

        const existing = await prisma.report.findFirst({
            where: {
                type: 'post',
                targetPost: String(postId),
                reportedBy: String(reporterId),
                status: 'open',
            },
        })
        if (existing) {
            return res.status(409).json({ message: 'You already reported this post' })
        }

        const report = await prisma.report.create({
            data: {
                type: 'post',
                targetPost: String(postId),
                reportedBy: String(reporterId),
                reason,
                details,
            },
        })

        return res.status(201).json({
            message: 'Thanks. Your report was submitted.',
            report,
        })
    } catch (error) {
        next(error)
    }
}

exports.reportProfile = async (req, res, next) => {
    try {
        const reporterId = req.profile._id
        const profileId = req.body.profileId || req.body.targetProfile || req.body.profile
        const reason = normalizeReason(req.body.reason)
        const details = normalizeDetails(req.body.details)

        if (!profileId) {
            return res.status(400).json({ message: 'Profile is required' })
        }

        const reasonError = validateReason(reason)
        if (reasonError) {
            return res.status(400).json({ message: reasonError })
        }

        const profile = await prisma.profile.findUnique({ where: { id: String(profileId) }, select: { id: true } })
        if (!profile) {
            return res.status(404).json({ message: 'Profile not found' })
        }

        if (String(profile.id) === String(reporterId)) {
            return res.status(400).json({ message: 'You cannot report your own profile' })
        }

        const existing = await prisma.report.findFirst({
            where: {
                type: 'profile',
                targetProfile: String(profileId),
                reportedBy: String(reporterId),
                status: 'open',
            },
        })
        if (existing) {
            return res.status(409).json({ message: 'You already reported this profile' })
        }

        const report = await prisma.report.create({
            data: {
                type: 'profile',
                targetProfile: String(profileId),
                reportedBy: String(reporterId),
                reason,
                details,
            },
        })

        return res.status(201).json({
            message: 'Thanks. Your report was submitted.',
            report,
        })
    } catch (error) {
        next(error)
    }
}

// What can be reported besides posts and profiles. A report about one of these
// is kept as a report about the person who made it, with what it was in
// `details`, so the admin's "Reported profiles" list shows it as it is.
const CONTENT_KINDS = {
    comment: 'Comment',
    story: 'Story',
    watch: 'Video',
    message: 'Chat message',
    ai: 'AI answer',
}

exports.reportContent = async (req, res, next) => {
    try {
        const reporterId = String(req.profile._id)
        const { kind, contentId } = req.body
        const reason = normalizeReason(req.body.reason)
        const label = Object.hasOwn(CONTENT_KINDS, String(kind)) ? CONTENT_KINDS[kind] : null

        if (!label) {
            return res.status(400).json({ message: 'This cannot be reported' })
        }
        const reasonError = validateReason(reason)
        if (reasonError) {
            return res.status(400).json({ message: reasonError })
        }

        // Nobody wrote an AI answer: those reports belong to Connect itself.
        const targetProfile = String(
            (kind === 'ai' ? (await ensureOfficialAccount())?.id : req.body.profileId) || '',
        )
        if (!targetProfile) {
            return res.status(400).json({ message: 'Profile is required' })
        }
        if (targetProfile === reporterId) {
            return res.status(400).json({ message: `You cannot report your own ${label.toLowerCase()}` })
        }
        if (kind !== 'ai' && !(await prisma.profile.findUnique({ where: { id: targetProfile }, select: { id: true } }))) {
            return res.status(404).json({ message: 'Profile not found' })
        }

        const id = String(contentId || '').replace(/[^\w-]/g, '').slice(0, 64)
        const heading = `${label}${id ? ` ${id}` : ''}`
        const existing = id && await prisma.report.findFirst({
            where: {
                type: 'profile',
                targetProfile,
                reportedBy: reporterId,
                status: 'open',
                details: { startsWith: `${heading}:` },
            },
        })
        if (existing) {
            return res.status(409).json({ message: `You already reported this ${label.toLowerCase()}` })
        }

        const report = await prisma.report.create({
            data: {
                type: 'profile',
                targetProfile,
                reportedBy: reporterId,
                reason,
                details: `${heading}: ${normalizeDetails(req.body.details)}`.trim(),
            },
        })
        return res.status(201).json({ message: 'Thanks. Your report was submitted.', report })
    } catch (error) {
        next(error)
    }
}

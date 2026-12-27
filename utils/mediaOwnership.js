// Who may have a stored file deleted.
//
// A row holds the file address the client sent, so an address in someone's row
// does not prove that the file is theirs. A file only goes when:
//  1. it is not recorded as somebody else's (Drive files carry the profile id
//     of the person who uploaded them), and
//  2. it is not in use any more. Older files carry no owner, so for them any
//     remaining use counts. For a recorded owner only their own rows and the
//     site's count: what others made of it are copies, like a forwarded photo.
const { Prisma, prisma } = require('./db')

const KEYS_PER_QUERY = 25
const MAX_ROWS = 1000

// Every place where a file address keeps a file in use. `owner` is the profile
// the row belongs to; places without one belong to the site. Shares, playlists
// and saved videos are left out: they only point at somebody else's content.
const PLACES = [
    { model: 'Post', owner: 'author', columns: ['photos', 'gallery'], skip: { column: 'type', values: ['share', 'shareWatch'] } },
    { model: 'Watch', owner: 'author', columns: ['videoUrl', 'thumbnail'] },
    { model: 'Story', owner: 'author', columns: ['image', 'music'] },
    { model: 'Comment', owner: 'author', columns: ['attachment'] },
    { model: 'CmntReply', owner: 'author', columns: ['attachment'] },
    { model: 'Message', owner: 'senderId', columns: ['attachment'], at: 'timestamp' },
    { model: 'Profile', owner: 'id', columns: ['profilePic', 'coverPic'] },
    { model: 'Setting', owner: 'profile', columns: ['chatBackground', 'connectChatSettings'] },
    { model: 'AIGeneratedPost', owner: 'author', columns: ['imageUrl', 'personalization'] },
    { model: 'Meal', owner: 'user', columns: ['imageUrl'] },
    { model: 'AIStudioItem', columns: ['images', 'videoUrl', 'thumbnailUrl', 'options'] },
    { model: 'Transaction', columns: ['screenshotUrl'] },
    { model: 'Connect', columns: ['siteLogo', 'apkUrl', 'ipaUrl'] },
    { model: 'ApkVersion', columns: ['url'] },
    { model: 'QuickAppSettings', columns: ['apps'] },
    {
        model: 'Portfolio',
        columns: ['profile', 'hero', 'homeAbout', 'skills', 'projects', 'homeExperience', 'aboutPage', 'resumePage', 'experiences', 'education', 'blogs', 'contactPage', 'seo'],
    },
]

const modelOf = (name) => Prisma.dmmf.datamodel.models.find((model) => model.name === name)

const id = (name) => Prisma.raw(`\`${name}\``)
// Some tables are only created on first use; one that does not exist uses nothing.
const isMissingTable = (error) => /\b1146\b|doesn'?t exist/i.test(`${error?.meta?.code || ''} ${error?.message || ''}`)
const likeText = (key) => `%${key.replace(/[\\%_]/g, '\\$&')}%`

const rowsUsing = async (place, keys, owners) => {
    const model = modelOf(place.model)
    const columns = place.columns.map((name) => ({ name, json: model.fields.find((field) => field.name === name).type === 'Json' }))
    // Each column on its own: joining columns of different collations is an error.
    const matches = columns.flatMap(({ name, json }) =>
        keys.map((key) => (json
            ? Prisma.sql`CAST(${id(name)} AS CHAR) LIKE ${likeText(key)}`
            : Prisma.sql`${id(name)} LIKE ${likeText(key)}`)))
    const filters = [Prisma.sql`(${Prisma.join(matches, ' OR ')})`]
    if (place.owner && owners) filters.push(Prisma.sql`${id(place.owner)} IN (${Prisma.join(owners)})`)
    if (place.skip) filters.push(Prisma.sql`${id(place.skip.column)} NOT IN (${Prisma.join(place.skip.values)})`)
    const selected = [
        place.owner ? Prisma.sql`${id(place.owner)} AS owner` : Prisma.sql`NULL AS owner`,
        place.at ? Prisma.sql`${id(place.at)} AS at` : Prisma.sql`NULL AS at`,
        ...columns.map(({ name }, index) => Prisma.sql`${id(name)} AS ${id(`c${index}`)}`),
    ]
    try {
        const rows = await prisma.$queryRaw(Prisma.sql`SELECT ${Prisma.join(selected)} FROM ${id(model.dbName || model.name)} WHERE ${Prisma.join(filters, ' AND ')} LIMIT ${MAX_ROWS}`)
        // More uses than one answer holds: count every file of this query as used.
        if (rows.length >= MAX_ROWS) return [{ model: place.model, owner: null, at: null, text: keys.join('\n') }]
        return rows.map((row) => ({
            model: place.model,
            owner: row.owner == null ? null : String(row.owner),
            at: row.at ? new Date(row.at).getTime() : null,
            text: columns.map((_, index) => row[`c${index}`]).map((value) => (typeof value === 'string' ? value : JSON.stringify(value ?? ''))).join('\n'),
        }))
    } catch (error) {
        if (isMissingTable(error)) return []
        throw error
    }
}

/**
 * Where the files are still used, as key -> [{ model, owner, at }].
 * `owners` limits the search to rows of these profiles and to the site's own.
 */
const usesOf = async (keys, owners = null) => {
    const uses = new Map(keys.map((key) => [key, []]))
    for (let start = 0; start < keys.length; start += KEYS_PER_QUERY) {
        const group = keys.slice(start, start + KEYS_PER_QUERY)
        for (const place of PLACES) {
            for (const { text, ...use } of await rowsUsing(place, group, owners)) {
                for (const key of group) if (text.includes(key)) uses.get(key).push(use)
            }
        }
    }
    return uses
}

/**
 * The files of the list that may really be deleted.
 *
 * @param {Array<{ key: string, recordedOwner: string|null, claims: Array<{ owner: string|null, since: any }> }>} files
 *   `claims`: the removed rows that named the file: whose they were, and since when they existed.
 */
const removableFiles = async (files) => {
    const recorded = files.filter((file) => file.recordedOwner && file.claims.some((claim) => claim.owner === file.recordedOwner))
    const older = files.filter((file) => !file.recordedOwner)
    const allowed = []

    if (recorded.length) {
        const uses = await usesOf(recorded.map((file) => file.key), [...new Set(recorded.map((file) => file.recordedOwner))])
        allowed.push(...recorded.filter((file) => !uses.get(file.key).some((use) => !use.owner || use.owner === file.recordedOwner)))
    }
    if (older.length) {
        const uses = await usesOf(older.map((file) => file.key))
        // Somebody else's later message is a forward of this file, not its origin.
        const isForward = (use, claims) => use.model === 'Message' && use.at != null &&
            !claims.some((claim) => claim.owner === use.owner) &&
            claims.some((claim) => claim.owner && claim.since && new Date(claim.since).getTime() < use.at)
        allowed.push(...older.filter((file) => uses.get(file.key).every((use) => isForward(use, file.claims))))
    }
    return new Set(allowed)
}

module.exports = { removableFiles, usesOf, PLACES }

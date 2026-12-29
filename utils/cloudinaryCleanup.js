const { getAccountForCloudName, withCloudinaryAccount } = require('./cloudinary')
const { parseDriveMediaUrl, deleteFromDrive, getDriveFileOwner } = require('./googleDrive')
const { removableFiles } = require('./mediaOwnership')

// Calls to the storage provider at the same time, also for a long conversation
const CONCURRENCY = 6

const isMissingCloudinaryAsset = (error) =>
    error?.http_code === 404 ||
    error?.statusCode === 404 ||
    error?.response?.status === 404 ||
    /\bstatus code 404\b/i.test(String(error?.message || error))

const getCloudinaryAsset = (value) => {
    if (typeof value !== 'string' || !value.includes('/upload/')) return null

    let url
    try {
        url = new URL(value)
    } catch {
        return null
    }

    const pathParts = url.pathname.split('/').filter(Boolean)
    let cloudName
    let resourceType
    let parts
    if (url.hostname === 'res.cloudinary.com') {
        [cloudName, resourceType] = pathParts
        if (pathParts[2] !== 'upload') return null
        parts = pathParts.slice(3)
    } else if (url.hostname.endsWith('.res.cloudinary.com')) {
        cloudName = url.hostname.split('.')[0]
        resourceType = pathParts[0]
        if (pathParts[1] !== 'upload') return null
        parts = pathParts.slice(2)
    } else {
        return null
    }

    if (!['image', 'video', 'raw'].includes(resourceType)) return null
    const versionIndex = parts.findIndex((part) => /^v\d+$/.test(part))
    const publicIdParts = versionIndex >= 0 ? parts.slice(versionIndex + 1) : parts
    if (!publicIdParts.length) return null

    const lastPart = publicIdParts[publicIdParts.length - 1]
    if (resourceType !== 'raw' && /\.[^./]+$/.test(lastPart)) {
        publicIdParts[publicIdParts.length - 1] = lastPart.replace(/\.[^./]+$/, '')
    }

    return {
        cloudName,
        publicId: publicIdParts.join('/'),
        resourceType,
    }
}

const mapLimited = async (items, work) => {
    const results = new Array(items.length)
    let next = 0
    const worker = async () => {
        while (next < items.length) {
            const index = next++
            results[index] = await work(items[index])
        }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker))
    return results
}

const deleteDriveResource = async (asset) => {
    try {
        return { ...asset, result: await deleteFromDrive(asset.account, asset.fileId) }
    } catch (error) {
        console.error('[media-cleanup] failed to delete Drive file', {
            account: asset.account,
            fileId: asset.fileId,
            error: error?.message || error,
        })
        return { ...asset, error }
    }
}

const deleteCloudinaryResource = async (asset) => {
    try {
        const result = await withCloudinaryAccount(
            getAccountForCloudName(asset.cloudName),
            (cloudinary) => cloudinary.uploader.destroy(asset.publicId, {
                resource_type: asset.resourceType,
                type: 'upload',
                invalidate: true,
            }),
        )
        return { ...asset, result }
    } catch (error) {
        if (isMissingCloudinaryAsset(error)) {
            return { ...asset, result: { result: 'not found' } }
        }
        console.error('[cloudinary-cleanup] failed to delete asset', {
            publicId: asset.publicId,
            resourceType: asset.resourceType,
            error: error?.message || error,
        })
        return { ...asset, error }
    }
}

const idOf = (value) => (value == null ? null : String(value?._id ?? value?.id ?? value))
const ASK_AGAIN_MS = 1500

/**
 * Deletes the stored files behind these addresses, on Google Drive
 * (/api/media/... URLs) and on Cloudinary. Call it after the rows are gone.
 *
 * The addresses came from clients, so each one needs the profile id of whoever
 * the removed row belonged to: as `owner`, or per item as { url, owner, since }
 * (`since`: when that row was made). A file that is somebody else's, or still
 * in use, stays; see utils/mediaOwnership.js. `anyOwner` is for an admin who
 * picked the files themselves.
 */
const deleteCloudinaryResources = async (values, { owner = null, since = null, anyOwner = false } = {}) => {
    const assets = new Map()
    for (const value of values.flat(Infinity)) {
        const item = value && typeof value === 'object' ? value : { url: value }
        const drive = parseDriveMediaUrl(item.url)
        const asset = drive || getCloudinaryAsset(item.url)
        if (!asset) continue
        const key = drive ? drive.fileId : asset.publicId
        const mapKey = drive ? `${drive.account}:${key}` : `${asset.cloudName}:${asset.resourceType}:${key}`
        if (!assets.has(mapKey)) assets.set(mapKey, { asset, drive: Boolean(drive), key, recordedOwner: null, claims: [] })
        assets.get(mapKey).claims.push({ owner: idOf(item.owner ?? owner), since: item.since ?? since })
    }
    let files = [...assets.values()]
    if (!files.length) return []

    if (!anyOwner) {
        try {
            // Google is asked twice; a file without an answer stays, the others go.
            const unknown = new Set()
            await mapLimited(files.filter((file) => file.drive), async (file) => {
                const ask = async () => { file.recordedOwner = await getDriveFileOwner(file.asset.account, file.asset.fileId) }
                try {
                    await ask().catch(async () => {
                        await new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS))
                        return ask()
                    })
                } catch (error) {
                    unknown.add(file)
                    console.error('[media-cleanup] could not check the owner, file kept:', error?.message || error)
                }
            })
            files = files.filter((file) => !unknown.has(file))
            const removable = await removableFiles(files)
            files = files.filter((file) => removable.has(file))
        } catch (error) {
            // Not certain whose they are: leave them, a stray file harms nobody.
            console.error('[media-cleanup] could not check the owner, files kept:', error?.message || error)
            return []
        }
    }
    return mapLimited(files, ({ asset, drive }) => (drive ? deleteDriveResource(asset) : deleteCloudinaryResource(asset)))
}

/**
 * The same without waiting for it: a long chat or a whole account can have
 * hundreds of files, and their rows are gone already.
 */
const deleteFilesLater = (values, options) => {
    deleteCloudinaryResources(values, options).catch((error) => console.error('[media-cleanup] failed:', error?.message || error))
}

module.exports = {
    deleteCloudinaryResources,
    deleteFilesLater,
    getCloudinaryAsset,
}

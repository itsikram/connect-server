// Latest Android APK (admin → Settings → General). APKs are stored in the
// admin Drive (admin → Settings → Admin Drive), or in the user-upload Drive
// accounts (admin → Google Drive) until one is connected, and served through
// /api/media. They never pass through this server's request body: Cloudflare
// rejects bodies over 100 MB and cuts responses slower than 100 s. So a file
// is uploaded by the browser straight to Google, and a link is copied by a
// background job the admin page polls.
//
// Every version is kept (utils/apkVersionStore.js) as connect-app-<version>.apk
// so users can pick one on the web download page; "latest" is the Connect
// row's apkUrl / appVersion, which Android apps auto-update to.

const fs = require('fs')
const os = require('os')
const path = require('path')
const { Transform } = require('stream')
const { pipeline } = require('stream/promises')
const { prisma } = require('../utils/db')
const {
    uploadToDrive,
    createResumableUpload,
    getDriveFileMeta,
    buildMediaUrl,
    parseDriveMediaUrl,
    deleteFromDrive,
} = require('../utils/googleDrive')
const { getEffectiveDriveConfig } = require('../utils/driveSettingsStore')
const { publicGet, assertPublicUrl } = require('../utils/publicFetch')
const {
    cleanVersion,
    isValidVersion,
    apkFileName,
    findCurrentConnect,
    listApkVersions,
    getApkVersion,
    saveApkVersion,
    deleteApkVersion,
} = require('../utils/apkVersionStore')

const APK_MIME = 'application/vnd.android.package-archive'
const MAX_APK_BYTES = 500 * 1024 * 1024
const URL_JOB_TIMEOUT_MS = 30 * 60 * 1000

const httpError = (status, message) => Object.assign(new Error(message), { status })

const assertDriveConnected = async () => {
    const config = await getEffectiveDriveConfig()
    if (!config.clientId || !config.clientSecret || !config.accounts.some((a) => a.enabled)) {
        throw httpError(400, 'Connect a Google Drive account first (admin → Settings → Admin Drive)')
    }
}

// Version and "make latest" sent with an upload or a copy-from-link
const readVersionInput = (body = {}) => {
    const version = cleanVersion(body.version)
    if (!isValidVersion(version)) throw httpError(400, 'Enter the APK version, e.g. 2.1.8 (letters, numbers, . - _)')
    return { version, makeLatest: body.makeLatest !== false }
}

const deleteDriveCopy = (url, label) => {
    const file = parseDriveMediaUrl(url)
    if (!file) return
    deleteFromDrive(file.account, file.fileId).catch((error) =>
        console.error(`[apk] could not delete ${label}`, { ...file, error: error?.message || error }))
}

// Points the Connect row (apps' auto-update target) at a version
const makeLatestVersion = async (row) => {
    const current = await findCurrentConnect()
    const data = { apkUrl: row.url, appVersion: row.version }
    return current?.id
        ? prisma.connect.update({ where: { id: current.id }, data })
        : prisma.connect.create({ data })
}

const apkState = async (connect) => ({
    apkUrl: connect?.apkUrl || '',
    appVersion: connect?.appVersion || '',
    versions: await listApkVersions(),
})

// Saves a stored Drive file as a version (replacing that version's old file)
// and, when asked, makes it the latest. A replaced latest stays the latest.
const saveUploadedApk = async (req, stored, { version, makeLatest }) => {
    const url = await buildMediaUrl(req, stored)
    const { row, replaced } = await saveApkVersion({ version, url, fileName: stored.name, size: stored.size })
    let connect = await findCurrentConnect()
    if (makeLatest || (replaced && connect?.apkUrl === replaced.url)) connect = await makeLatestVersion(row)
    if (replaced && replaced.url !== url) deleteDriveCopy(replaced.url, `replaced APK ${version}`)
    return { ...(await apkState(connect)), saved: row }
}

const sendApkError = (res, error, fallback) => {
    if (!error.status) console.error('[apk]', fallback, error?.message || error)
    return res.status(error.status || 502).json({ message: error?.message || fallback })
}

/** Step 1 of a file upload: a Google upload URL the browser PUTs the APK to. */
exports.startApkUpload = async (req, res) => {
    try {
        const name = String(req.body?.name || '')
        const size = Number(req.body?.size)
        if (!/\.apk$/i.test(name)) throw httpError(400, 'Only .apk files can be uploaded')
        if (!(size > 0)) throw httpError(400, 'The APK file is empty')
        if (size > MAX_APK_BYTES) throw httpError(400, 'The APK is larger than 500 MB')
        const { version } = readVersionInput(req.body)
        await assertDriveConnected()
        const session = await createResumableUpload({
            name: apkFileName(version),
            mimeType: APK_MIME,
            size,
            origin: req.get('Origin'),
            pool: 'admin',
            owner: 'admin',
        })
        return res.status(200).json(session)
    } catch (error) {
        return sendApkError(res, error, 'Could not start the APK upload')
    }
}

/** Step 2 of a file upload: the browser finished; make the file the APK URL. */
exports.finishApkUpload = async (req, res) => {
    try {
        const account = String(req.body?.account || '')
        const fileId = String(req.body?.fileId || '')
        if (!/^[a-z0-9_-]{10,}$/i.test(fileId)) throw httpError(400, 'Missing Drive file id')
        const input = readVersionInput(req.body)
        const meta = await getDriveFileMeta(account, fileId)
        if (!meta) throw httpError(404, 'Uploaded APK not found in Google Drive')
        if (!/\.apk$/i.test(meta.name || '')) throw httpError(400, 'Uploaded file is not an APK')
        const stored = { account, fileId, name: meta.name, size: Number(meta.size) || null }
        return res.status(200).json(await saveUploadedApk(req, stored, input))
    } catch (error) {
        return sendApkError(res, error, 'Could not save the uploaded APK')
    }
}

// Copy-from-link job. One at a time; the admin page polls getApkJob.
let apkJob = { state: 'idle' }
const isJobRunning = () => apkJob.state === 'downloading' || apkJob.state === 'uploading'

// Google Drive share links open a web page; this is the file itself.
const toDirectDownloadUrl = (value) => {
    const url = new URL(value)
    if (/(^|\.)(drive|docs)\.google\.com$/i.test(url.hostname)) {
        const id = url.pathname.match(/\/file\/d\/([\w-]{10,})/)?.[1] || url.searchParams.get('id')
        if (id) return `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t`
    }
    return url.toString()
}

const runApkUrlJob = async (req, sourceUrl, input) => {
    const tempPath = path.join(os.tmpdir(), `connect-apk-${Date.now()}.part`)
    try {
        const response = await publicGet(toDirectDownloadUrl(sourceUrl), {
            responseType: 'stream',
            signal: AbortSignal.timeout(URL_JOB_TIMEOUT_MS),
            validateStatus: () => true,
        })
        const isPage = /text\/html/i.test(response.headers['content-type'] || '')
        if (response.status !== 200 || isPage) response.data.destroy()
        if (response.status !== 200) throw new Error('The link does not open. Check it in a browser.')
        if (isPage) {
            throw new Error('The link opened a web page, not an APK. For Google Drive, share the file as "Anyone with the link".')
        }
        const total = Number(response.headers['content-length']) || 0
        if (total > MAX_APK_BYTES) {
            response.data.destroy()
            throw new Error('The APK is larger than 500 MB')
        }
        const name = apkFileName(input.version)

        let written = 0
        const counter = new Transform({
            transform(chunk, _encoding, callback) {
                written += chunk.length
                if (written > MAX_APK_BYTES) return callback(new Error('The APK is larger than 500 MB'))
                if (total) apkJob.progress = Math.round((written / total) * 100)
                callback(null, chunk)
            },
        })
        await pipeline(response.data, counter, fs.createWriteStream(tempPath))

        // An APK is a zip archive
        const handle = await fs.promises.open(tempPath, 'r')
        const { buffer } = await handle.read(Buffer.alloc(4), 0, 4, 0)
        await handle.close()
        if (buffer.toString('binary') !== 'PK\x03\x04') throw new Error('The link did not return an APK file')

        apkJob = { ...apkJob, state: 'uploading', progress: 100, name, size: written }
        const stored = await uploadToDrive({ filePath: tempPath, size: written, mimeType: APK_MIME, name, pool: 'admin', owner: 'admin' })
        const result = await saveUploadedApk(req, { ...stored, name }, input)
        apkJob = { ...apkJob, state: 'done', apkUrl: result.apkUrl, appVersion: result.appVersion, finishedAt: Date.now() }
    } catch (error) {
        console.error('[apk] copy from link failed', error?.message || error)
        const message = /timed? ?out|canceled/i.test(`${error?.name} ${error?.message}`)
            ? 'Download timed out'
            : error?.isAxiosError ? 'The link does not open. Check it in a browser.' : error?.message || 'Copy failed'
        apkJob = { ...apkJob, state: 'failed', message, finishedAt: Date.now() }
    } finally {
        fs.promises.unlink(tempPath).catch(() => {})
    }
}

/** Copies an APK from a link (direct or Google Drive share link) into Drive. */
exports.copyApkFromUrl = async (req, res) => {
    try {
        const url = String(req.body?.url || '').trim()
        assertPublicUrl(url)
        if (isJobRunning()) throw httpError(409, 'An APK is already being copied')
        const input = readVersionInput(req.body)
        // Taken before the first wait, so that two requests can't both start
        const before = apkJob
        apkJob = { state: 'downloading', progress: 0, url, version: input.version, startedAt: Date.now() }
        try {
            await assertDriveConnected()
        } catch (error) {
            apkJob = before
            throw error
        }
        runApkUrlJob(req, url, input)
        return res.status(202).json(apkJob)
    } catch (error) {
        return sendApkError(res, error, 'Could not start copying the APK')
    }
}

exports.getApkJob = (req, res) => res.set('Cache-Control', 'no-store').json(apkJob)

/** Admin: every version plus the current latest. */
exports.listVersionsAdmin = async (req, res) => {
    try {
        return res.set('Cache-Control', 'no-store').json(await apkState(await findCurrentConnect()))
    } catch (error) {
        return sendApkError(res, error, 'Could not load APK versions')
    }
}

/** Admin: make a version the latest, so Android apps update (or roll back) to it. */
exports.makeVersionLatest = async (req, res) => {
    try {
        const row = await getApkVersion(req.params.id)
        if (!row) throw httpError(404, 'APK version not found')
        return res.status(200).json(await apkState(await makeLatestVersion(row)))
    } catch (error) {
        return sendApkError(res, error, 'Could not change the latest APK')
    }
}

/** Admin: delete a version and its Drive file (never the latest one). */
exports.deleteVersion = async (req, res) => {
    try {
        const row = await getApkVersion(req.params.id)
        if (!row) throw httpError(404, 'APK version not found')
        const connect = await findCurrentConnect()
        if (connect?.apkUrl === row.url) throw httpError(400, 'This is the latest version. Make another version the latest first.')
        await deleteApkVersion(row.id)
        deleteDriveCopy(row.url, `APK ${row.version}`)
        return res.status(200).json(await apkState(connect))
    } catch (error) {
        return sendApkError(res, error, 'Could not delete the APK version')
    }
}

/** Public: versions users can pick on the download page, newest first. */
exports.listVersionsPublic = async (req, res) => {
    try {
        const versions = (await listApkVersions()).map(({ id, version, fileName, url, size, createdAt, latest }) => ({
            id, version, fileName, url, size, createdAt, latest,
        }))
        return res.set('Cache-Control', 'public, max-age=60').json({ versions })
    } catch (error) {
        return sendApkError(res, error, 'Could not load app versions')
    }
}

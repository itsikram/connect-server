const streamifier = require('streamifier');
const { withCloudinaryAccount } = require('../utils/cloudinary')
const { isDriveStorageEnabled, isAdminDriveConnected } = require('../utils/googleDrive')
const { uploadUserMediaToDrive } = require('../utils/mediaStorage')

const sendDriveUpload = async (req, res, options, extra = () => ({})) => {
    try {
        const result = await uploadUserMediaToDrive(req, req.file, options);
        return res.status(200).json({ ...extra(result), ...result });
    } catch (error) {
        const full = error?.code === 'MEDIA_STORAGE_FULL';
        const unavailable = error?.code === 'MEDIA_STORAGE_UNAVAILABLE';
        console.error('[upload] Google Drive upload failed', error?.message || error);
        if (!res.headersSent) {
            return res.status(full ? 507 : unavailable ? 503 : 502).json({
                error: full
                    ? 'Media storage is full. Please try again later.'
                    : unavailable
                        ? 'Media storage is temporarily unavailable. Please try again later.'
                        : 'Media upload failed',
                code: full ? 'MEDIA_STORAGE_FULL' : unavailable ? 'MEDIA_STORAGE_UNAVAILABLE' : 'MEDIA_UPLOAD_FAILED',
                // Google's reason (e.g. invalid_grant), no credentials included
                detail: error?.failures?.map((f) => `${f.account}: ${f.reason}`).join('; ') || error?.message,
            });
        }
    }
};

const getCloudinaryErrorResponse = (error) => {
    const message = String(error?.message || error || 'Cloudinary upload failed');
    const blocked = /blocked|suspend|disabled|terms of use|acceptable use|prohibited|under review/i.test(message);

    return {
        status: blocked ? 503 : 502,
        body: {
            error: blocked
                ? 'Media uploads are temporarily unavailable while the media provider reviews this account.'
                : message,
            code: blocked ? 'MEDIA_PROVIDER_BLOCKED' : 'MEDIA_UPLOAD_FAILED',
        },
    };
};

const sendCloudinaryError = (res, error, context) => {
    const response = getCloudinaryErrorResponse(error);
    console.error(`[upload] ${context}`, {
        status: response.status,
        code: response.body.code,
        error: error?.message || error,
    });
    if (!res.headersSent) {
        res.status(response.status).json(response.body);
    }
};

exports.uploadImage = async (req, res, next) => {
    if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded' });
    }

    if (!req.file.buffer || req.file.buffer.length === 0) {
        return res.status(400).json({ error: 'Uploaded file is empty' });
    }

    if (await isDriveStorageEnabled()) {
        return sendDriveUpload(req, res, { kind: 'image' });
    }

    try {
        await withCloudinaryAccount('image', (cloudinary) => new Promise((resolve, reject) => {
            const uploadStream = cloudinary.uploader.upload_stream(
                { resource_type: 'image' },
                (error, result) => {
                    if (error) {
                        console.error('[upload] Cloudinary image upload failed', error?.message || error);
                        sendCloudinaryError(res, error, 'Cloudinary image upload failed');
                        return reject(error);
                    }
                    res.status(200).json(result);
                    resolve(result);
                }
            );
            const inputStream = streamifier.createReadStream(req.file.buffer);
            inputStream.on('error', reject);
            uploadStream.on('error', reject);
            inputStream.pipe(uploadStream);
        }));
    } catch (error) {
        console.error('[upload] image upload handler failed', error?.message || error);
        if (!res.headersSent) return res.status(500).json({ error: error?.message || 'Upload failed' });
    }
};
// Admin assets (site logo, portfolio images): the admin Drive when one is
// connected, otherwise the same storage as user images.
exports.uploadAdminAsset = async (req, res, next) => {
    if (!req.file?.buffer?.length) {
        return res.status(400).json({ error: req.file ? 'Uploaded file is empty' : 'No file uploaded' });
    }
    if (await isAdminDriveConnected()) {
        return sendDriveUpload(req, res, { kind: 'asset', pool: 'admin' });
    }
    return exports.uploadImage(req, res, next);
};
exports.uploadVideo = async (req, res, next) => {

    if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded' });
    }

    if (!req.file.buffer || req.file.buffer.length === 0) {
        return res.status(400).json({ error: 'Uploaded file is empty' });
    }

    const fileType = String(req.file.mimetype || '').split('/')[0];

    if (fileType !== 'video') {
        return res.status(400).json({ error: 'Uploaded file is not a video' });
    }

    if (await isDriveStorageEnabled()) {
        return sendDriveUpload(req, res, { kind: 'video' }, (result) => ({
            success: true,
            videoId: result.public_id,
            filename: req.file.originalname,
            size: req.file.size,
        }));
    }

    // Create an upload stream and pipe the file buffer to Cloudinary
    try {
        await withCloudinaryAccount('video', (cloudinary) => new Promise((resolve, reject) => {
            const uploadStream = cloudinary.uploader.upload_stream(
                {
                    // No public_id: Cloudinary generates a unique one. An id built
                    // from the file name (e.g. "upload.mp4") overwrote other users' videos.
                    resource_type: 'video',
                    chunk_size: 6000000
                },
                (error, result) => {
                    if (error) {
                        sendCloudinaryError(res, error, 'Cloudinary video upload failed');
                        return reject(error);
                    }
                    res.json({
                        success: true,
                        videoId: result.public_id,
                        url: result.secure_url || result.url,
                        filename: req.file.originalname,
                        size: req.file.size,
                        ...result,
                    });
                    resolve(result);
                }
            );
            const inputStream = streamifier.createReadStream(req.file.buffer);
            inputStream.on('error', reject);
            uploadStream.on('error', reject);
            inputStream.pipe(uploadStream);
        }));
    } catch (error) {
        if (!res.headersSent) return res.status(500).json({ error: error?.message || 'Upload failed' });
    }

};


exports.uploadFile = async (req, res, next) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: 'No file uploaded' });
        }
        if (!req.file.buffer || req.file.buffer.length < 1024) {
            console.warn('[upload] rejecting empty or truncated file', {
                name: req.file.originalname,
                mime: req.file.mimetype,
                bytes: req.file.buffer?.length || 0,
            });
            return res.status(400).json({ error: 'Uploaded file is empty or truncated' });
        }

        const originalName = String(req.file.originalname || '').toLowerCase();
        const mime = String(req.file.mimetype || '').toLowerCase();
        const isAudio = mime.startsWith('audio/') ||
            /\.(m4a|mp3|wav|aac|flac|webm|ogg|oga|opus)$/i.test(originalName);
        const needsAudioTranscode = isAudio;

        if (await isDriveStorageEnabled()) {
            return sendDriveUpload(req, res, { kind: isAudio ? 'audio' : 'file', transcodeAudio: needsAudioTranscode });
        }

        // Cloudinary uses resource_type=video for audio files, but audio is
        // kept in the image account per the media-account policy.
        const account = 'default';
        await withCloudinaryAccount(account, (cloudinary) => new Promise((resolve, reject) => {
            const uploadStream = cloudinary.uploader.upload_stream(
                {
                    resource_type: isAudio ? 'video' : 'auto',
                    folder: 'chat-uploads',
                    ...(needsAudioTranscode ? { format: 'mp3' } : {}),
                },
                (error, result) => {
                    if (error) {
                        console.error('[upload] Cloudinary file upload failed', error?.message || error);
                        sendCloudinaryError(res, error, 'Cloudinary file upload failed');
                        return reject(error);
                    }
                    res.status(200).json(result);
                    resolve(result);
                }
            );
            const inputStream = streamifier.createReadStream(req.file.buffer);
            inputStream.on('error', reject);
            uploadStream.on('error', reject);
            inputStream.pipe(uploadStream);
        }));
    } catch (err) {
        console.error('[upload] file upload handler failed', err?.message || err);
        if (!res.headersSent) return res.status(500).json({ error: err?.message || 'Upload failed' });
    }

}
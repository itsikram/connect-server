const fs = require('fs');
const path = require('path');
const axios = require('axios');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
const { storeMedia } = require('./mediaStorage');
const { saveStream } = require('../services/downloadFile');
const { isCloudinaryUrl } = require('./postInput');
const { v4: uuidv4 } = require('uuid');

ffmpeg.setFfmpegPath(ffmpegInstaller.path);

const THUMB_WIDTH = 720;
const FRAME_SECONDS = 60; // ffmpeg is stopped when one frame takes longer
const COPY_MS = 3 * 60 * 1000;

// Only a video this app stored is read: its own Drive file (straight from
// Drive, not over the web) or a Cloudinary file. Any other address is refused,
// so nobody can make the server fetch a link of their choosing.
const openVideoStream = async (videoUrl) => {
  const { parseDriveMediaUrl, getDriveFileStream } = require('./googleDrive');
  const driveFile = parseDriveMediaUrl(videoUrl);
  if (driveFile) {
    const upstream = await getDriveFileStream(driveFile.account, driveFile.fileId);
    if (!upstream || upstream.status === 404) {
      if (upstream?.data?.resume) upstream.data.resume();
      throw Object.assign(new Error('video file not found in storage'), { code: 'VIDEO_NOT_FOUND' });
    }
    if (upstream.status >= 400) {
      // Drive is busy or refusing for a moment: the file may well be there
      if (upstream.data?.resume) upstream.data.resume();
      throw new Error(`storage answered ${upstream.status}`);
    }
    const headers = upstream.headers || {};
    const type = String((typeof headers.get === 'function' ? headers.get('content-type') : headers['content-type']) || '');
    // A picture or document is not a video, even though ffmpeg could read a frame from it
    if (type && !/^(video\/|application\/octet-stream)/i.test(type)) {
      if (upstream.data?.destroy) upstream.data.destroy();
      throw Object.assign(new Error(`stored file is ${type}, not a video`), { code: 'VIDEO_NOT_FOUND' });
    }
    return upstream.data;
  }
  if (isCloudinaryUrl(videoUrl)) {
    const response = await axios.get(videoUrl, { responseType: 'stream', timeout: 120000, maxRedirects: 0 });
    return response.data;
  }
  throw Object.assign(new Error('not an uploaded video'), { code: 'VIDEO_NOT_UPLOADED' });
};

// One frame as a JPEG, at most 720 wide, in the video's own shape (a tall
// phone video stays tall). Resolves false when ffmpeg wrote no picture, which
// is what happens when `second` is past the end of a short clip.
const grabFrame = (videoPath, thumbnailPath, second) => new Promise((resolve, reject) => {
  ffmpeg(videoPath, { timeout: FRAME_SECONDS })
    .seekInput(second)
    .outputOptions(['-frames:v', '1', '-vf', `scale='min(${THUMB_WIDTH},iw)':-2`, '-q:v', '4'])
    .output(thumbnailPath)
    .on('end', () => {
      try {
        resolve(fs.statSync(thumbnailPath).size > 0);
      } catch (_) {
        resolve(false);
      }
    })
    .on('error', reject)
    .run();
});

async function generateAndUploadThumbnail(videoUrl, { owner = null } = {}) {
  const tempDir = path.join(__dirname, 'temp');
  fs.mkdirSync(tempDir, { recursive: true });

  const id = uuidv4();
  const videoPath = path.join(tempDir, `video-${id}.mp4`);
  const thumbnailPath = path.join(tempDir, `thumb-${id}.jpg`);

  try {
    // Step 1: Copy the video to disk
    await saveStream(await openVideoStream(videoUrl), videoPath, { maxMs: COPY_MS });

    // Step 2: A frame one second in; clips shorter than that give their first frame
    let made = false;
    for (const second of [1, 0]) {
      try {
        made = await grabFrame(videoPath, thumbnailPath, second);
      } catch (error) {
        if (second === 0) throw error;
      }
      if (made) break;
    }
    if (!made) throw new Error('no frame could be read');

    // Step 3: Upload to media storage (Google Drive, Cloudinary only if Drive is off)
    // A Drive-served video's own address is the right base for its thumbnail link
    let baseUrl = null;
    if (/\/api\/media\//.test(String(videoUrl))) {
      try { baseUrl = new URL(videoUrl).origin; } catch (_) {}
    }
    return await storeMedia({
      baseUrl,
      filePath: thumbnailPath,
      mimeType: 'image/jpeg',
      kind: 'thumbnail',
      folder: 'video-thumbnails',
      owner,
    });
  } catch (error) {
    throw Object.assign(new Error('Failed to process video: ' + error.message), { code: error.code });
  } finally {
    for (const file of [videoPath, thumbnailPath]) fs.rmSync(file, { force: true });
  }
}

module.exports = generateAndUploadThumbnail;

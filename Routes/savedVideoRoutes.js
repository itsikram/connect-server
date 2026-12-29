const express = require('express');
const { prisma, populated } = require('../utils/db');
const isAuth = require('../middlewares/isAuth');

const router = express.Router();

// What the column holds. A longer id would only be a database error.
const MAX_VIDEO_ID = 191;
const MAX_URL = 2048;
const MAX_TEXT = 1000;
// Rows kept per person, the deleted ones included. The history shows them all
// at once, and nobody has saved more than a few hundred videos.
const MAX_SAVED = 1000;
// All that the history can show
const MAX_BATCH = MAX_SAVED;

const readVideoId = (value) => {
  const id = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  return id.length <= MAX_VIDEO_ID ? id : '';
};

const readText = (value, max = MAX_TEXT) => (typeof value === 'string' ? value.slice(0, max) : '');
// Half an address opens nothing
const readUrl = (value) => (typeof value === 'string' && value.length <= MAX_URL ? value : '');
// The website sends the whole video, where these are lists of people: a count
// is all that was ever shown of them.
const readCount = (value) => {
  if (Array.isArray(value)) return value.length;
  return typeof value === 'number' ? value : readText(value, 32);
};

/**
 * What the Downloads screens of the website and the app show and need to
 * download a video again. Anything else that came along is not kept.
 */
const normalizeMetadata = (metadata) => {
  if (!metadata || typeof metadata !== 'object') return {};

  const safe = {};
  if (metadata._id) safe._id = readVideoId(metadata._id);
  for (const key of ['caption', 'title', 'name', 'source', 'createdAt']) {
    if (metadata[key]) safe[key] = readText(metadata[key]);
  }
  for (const key of ['thumbnail', 'videoURL', 'videoUrl', 'youtubeUrl']) {
    if (metadata[key]) safe[key] = readUrl(metadata[key]);
  }
  const { author } = metadata;
  if (author && typeof author === 'object') {
    safe.author = { profilePic: readUrl(author.profilePic) };
    for (const key of ['_id', 'name', 'fullName', 'displayName', 'username']) {
      if (author[key]) safe.author[key] = readText(author[key], 191);
    }
  }
  for (const key of ['likes', 'comments', 'shares', 'playCount']) safe[key] = readCount(metadata[key]);

  return safe;
};

const extractSourceUrl = (metadata, sourceUrl) => {
  const direct = typeof sourceUrl === 'string' ? sourceUrl.trim() : '';
  if (direct) return direct;

  const candidates = [
    metadata?.videoURL,
    metadata?.videoUrl,
    metadata?.url,
    metadata?.downloadUrl,
    metadata?.downloadURL,
    metadata?.mediaUrl,
    metadata?.mediaURL,
    metadata?.video?.url,
  ];

  return String(candidates.find((v) => typeof v === 'string' && v.trim()) || '').trim();
};

/** Past MAX_SAVED the oldest leave, those the person deleted first. */
const dropOldest = async (userId) => {
  const extra = await prisma.savedVideo.findMany({
    where: { userId },
    orderBy: [{ status: 'asc' }, { downloadedAt: 'desc' }], // 'active' before 'deleted'
    skip: MAX_SAVED,
    take: 100,
    select: { id: true },
  });
  if (extra.length) await prisma.savedVideo.deleteMany({ where: { id: { in: extra.map((row) => row.id) } } });
};

/**
 * Save video to database history
 * POST /api/saved-videos/save
 */
router.post('/save', isAuth, async (req, res) => {
  try {
    const { metadata, sourceUrl } = req.body;
    const videoId = readVideoId(req.body.videoId);
    const safeMetadata = normalizeMetadata(metadata);
    const canonicalSourceUrl = readUrl(extractSourceUrl(metadata, sourceUrl));
    if (canonicalSourceUrl && !safeMetadata.videoURL) {
      safeMetadata.videoURL = canonicalSourceUrl;
    }
    // Get userId from profile (which is populated by isAuth middleware)
    const userId = req.profile?.user?._id ? String(req.profile.user._id) : null;

    console.log('[SavedVideo] Save request:', {
      videoId,
      hasMetadata: !!metadata,
      hasSourceUrl: !!canonicalSourceUrl,
      userId: userId?.toString(),
    });

    if (!userId || !videoId) {
      console.error('[SavedVideo] ❌ Missing userId or videoId', {
        userId: !!userId,
        videoId: !!videoId,
      });
      return res.status(400).json({
        success: false,
        error: 'Missing userId or videoId',
      });
    }

    // Upsert: update if exists, create if doesn't
    const fields = {
      metadata: safeMetadata,
      status: 'active',
      sourceUrl: canonicalSourceUrl,
      downloadedAt: new Date(),
    };
    const savedVideo = await prisma.savedVideo.upsert({
      where: { userId_videoId: { userId, videoId } },
      update: fields,
      create: { userId, videoId, ...fields },
    });
    await dropOldest(userId);

    console.log('[SavedVideo] ✓ Video saved successfully:', {
      videoId: savedVideo.videoId,
      userId: savedVideo.userId?.toString(),
      _id: savedVideo._id?.toString(),
    });

    res.status(200).json({
      success: true,
      message: 'Video saved to history',
      data: savedVideo,
    });
  } catch (error) {
    console.error('[SavedVideo] ❌ Error saving video:', {
      message: error.message,
      stack: error.stack,
    });
    res.status(500).json({
      success: false,
      error: 'Failed to save video',
    });
  }
});

/**
 * Get all saved videos history for current user
 * GET /api/saved-videos/history
 */
router.get('/history', isAuth, async (req, res) => {
  try {
    // Get userId from profile (which is populated by isAuth middleware)
    const userId = req.profile?.user?._id ? String(req.profile.user._id) : null;

    console.log('[SavedVideo] History request for user:', userId?.toString());

    if (!userId) {
      console.error('[SavedVideo] ❌ No userId in profile');
      return res.status(400).json({
        success: false,
        error: 'User not authenticated',
      });
    }

    const savedVideos = populated(
      await prisma.savedVideo.findMany({
        where: { userId, status: 'active' },
        include: { userIdDoc: { select: { id: true, email: true, firstName: true, surname: true } } },
        orderBy: { downloadedAt: 'desc' },
        take: MAX_SAVED,
      }),
      'userId'
    );

    console.log('[SavedVideo] ✓ Found videos:', {
      count: savedVideos.length,
      userId: userId.toString(),
    });

    res.status(200).json({
      success: true,
      data: savedVideos,
      count: savedVideos.length,
    });
  } catch (error) {
    console.error('[SavedVideo] ❌ Error fetching videos:', {
      message: error.message,
      stack: error.stack,
    });
    res.status(500).json({
      success: false,
      error: 'Failed to fetch saved videos',
    });
  }
});

/**
 * Clear all saved videos history (registered before /:videoId, which
 * would otherwise catch DELETE /clear-all)
 * DELETE /api/saved-videos/clear-all
 */
router.delete('/clear-all', isAuth, async (req, res) => {
  try {
    const userId = req.profile?.user?._id ? String(req.profile.user._id) : null;

    if (!userId) {
      return res.status(400).json({
        success: false,
        error: 'User not authenticated',
      });
    }

    const { count } = await prisma.savedVideo.updateMany({
      where: { userId, status: { not: 'deleted' } },
      data: { status: 'deleted' },
    });
    const result = { modifiedCount: count };

    console.log('[SavedVideo] ✓ Cleared all videos:', { count: result.modifiedCount });

    res.status(200).json({
      success: true,
      message: 'All videos removed from history',
    });
  } catch (error) {
    console.error('[SavedVideo] ❌ Error clearing videos:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to clear videos',
    });
  }
});

/**
 * Delete video from history
 * DELETE /api/saved-videos/:videoId
 */
router.delete('/:videoId', isAuth, async (req, res) => {
  try {
    const userId = req.profile?.user?._id ? String(req.profile.user._id) : null;
    const { videoId } = req.params;

    console.log('[SavedVideo] Delete request:', { videoId, userId: userId?.toString() });

    if (!userId) {
      return res.status(400).json({
        success: false,
        error: 'User not authenticated',
      });
    }

    const { count } = await prisma.savedVideo.updateMany({
      where: { userId, videoId: String(videoId) },
      data: { status: 'deleted' },
    });

    if (!count) {
      console.log('[SavedVideo] Video not found:', { videoId, userId: userId.toString() });
      return res.status(404).json({
        success: false,
        error: 'Video not found',
      });
    }

    console.log('[SavedVideo] ✓ Video deleted:', videoId);

    res.status(200).json({
      success: true,
      message: 'Video removed from history',
    });
  } catch (error) {
    console.error('[SavedVideo] ❌ Error deleting video:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to delete video',
    });
  }
});

/**
 * Batch delete videos
 * POST /api/saved-videos/batch-delete
 */
router.post('/batch-delete', isAuth, async (req, res) => {
  try {
    const userId = req.profile?.user?._id ? String(req.profile.user._id) : null;
    const { videoIds } = req.body;

    if (!userId) {
      return res.status(400).json({
        success: false,
        error: 'User not authenticated',
      });
    }

    if (!Array.isArray(videoIds) || videoIds.length === 0 || videoIds.length > MAX_BATCH) {
      return res.status(400).json({
        success: false,
        error: 'Invalid videoIds',
      });
    }

    const { count } = await prisma.savedVideo.updateMany({
      where: { userId, videoId: { in: videoIds.map(readVideoId).filter(Boolean) }, status: { not: 'deleted' } },
      data: { status: 'deleted' },
    });
    const result = { modifiedCount: count };

    console.log('[SavedVideo] ✓ Batch deleted:', { count: result.modifiedCount });

    res.status(200).json({
      success: true,
      message: `${result.modifiedCount} videos removed from history`,
    });
  } catch (error) {
    console.error('[SavedVideo] ❌ Error batch deleting videos:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to delete videos',
    });
  }
});

module.exports = router;

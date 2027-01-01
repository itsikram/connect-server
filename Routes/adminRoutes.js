const Router = require("express").Router();
const {signUp,login,deleteAccount,getProfiles,getProfile,updateProfile,deleteProfile,getPosts,getPost,updatePost,deletePost,getWatches,getWatch,updateWatch,deleteWatch,getStories,deleteStory,setUserPassword,getStats,getReportedPosts,getReportedProfiles,updateReportStatus,forgotPassword,resetPassword,bulkDeletePosts,bulkUpdatePosts,bulkDeleteWatches,bulkUpdateWatches,bulkDeleteStories,bulkDeleteProfiles,bulkUpdateProfiles,bulkUpdateReportStatus} = require('../controllers/adminController')
const {uploadImage} = require('../controllers/uploadControllers')
const {listResources, deleteResources, migrateResources, migrateConfiguredResources, getMigrationStatus} = require('../controllers/cloudinaryController')
const isAdminAuth = require('../middlewares/isAdminAuth');
const isAdminRole = require('../middlewares/isAdminRole');
const { isModeratorRole } = isAdminRole;
const canCreateAdmin = require('../middlewares/canCreateAdmin');
const {
  listPayments,
  approvePayment,
  rejectPayment,
} = require('../controllers/adminPaymentsController');
const multer = require('multer');
const {
  getMonetizationSettings,
  updateMonetizationSettings,
} = require('../controllers/monetizationSettingsController');
const {
  listSubscriptions,
  grantSubscription,
  revokeSubscription,
} = require('../controllers/adminSubscriptionController');
const { listPayouts, approvePayout, rejectPayout } = require("../controllers/adminPayoutController");

const { passwordLimit, emailLimit, resetLimit } = require('../middlewares/rateLimit')
const adminPasswordLimit = passwordLimit()

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

// Only a logged-in superAdmin can create admins (or anyone on an empty database)
Router.post('/signup', canCreateAdmin, signUp)
Router.post('/login', adminPasswordLimit, login)
Router.post('/forgot-password', emailLimit(), forgotPassword)
Router.post('/reset-password/:token', resetLimit(), resetPassword)
Router.post('/delete', adminPasswordLimit, deleteAccount)
// Bulk actions need the same role as the single edit/delete routes below
Router.post('/profiles/bulk-update', isAdminRole, bulkUpdateProfiles)
Router.post('/profiles/bulk-delete', isAdminRole, bulkDeleteProfiles)
Router.post('/posts/bulk-update', isAdminRole, bulkUpdatePosts)
Router.post('/posts/bulk-delete', isModeratorRole, bulkDeletePosts)
Router.post('/watches/bulk-update', isAdminRole, bulkUpdateWatches)
Router.post('/watches/bulk-delete', isModeratorRole, bulkDeleteWatches)
Router.post('/stories/bulk-delete', isModeratorRole, bulkDeleteStories)
Router.post('/reports/bulk-status', isModeratorRole, bulkUpdateReportStatus)
Router.get('/profiles', isAdminAuth, getProfiles)
Router.get('/profile/:id', isAdminAuth, getProfile)
Router.put('/profile/:id', isAdminRole, updateProfile)
// Admin set password for a user (by profile id) without current password
Router.post('/profile/:id/set-password', isAdminRole, setUserPassword)
Router.delete('/profile/:id', isAdminRole, deleteProfile)
Router.get('/posts', isAdminAuth, getPosts)
Router.get('/posts/:id', isAdminAuth, getPost)
Router.put('/posts/:id', isAdminRole, updatePost)
Router.delete('/posts/:id', isModeratorRole, deletePost)
Router.get('/watches', isAdminAuth, getWatches)
Router.get('/watches/:id', isAdminAuth, getWatch)
Router.put('/watches/:id', isAdminRole, updateWatch)
Router.delete('/watches/:id', isModeratorRole, deleteWatch)
Router.get('/stories', isAdminAuth, getStories)
Router.delete('/stories/:id', isModeratorRole, deleteStory)
Router.post('/upload', isAdminRole, upload.single('image'), uploadImage)
// Admin summary stats and recent activities
Router.get('/stats', isAdminAuth, getStats)
// Lists private chat files too
Router.get('/cloudinary/resources', isAdminRole, listResources)
Router.post('/cloudinary/resources/delete', isAdminRole, deleteResources)
Router.post('/cloudinary/migrate', isAdminRole, migrateResources)
Router.post('/cloudinary/migrate-configured', isAdminRole, migrateConfiguredResources)
Router.get('/cloudinary/migrate/:jobId', isAdminRole, getMigrationStatus)
// Reports
Router.get('/reports/posts', isAdminAuth, getReportedPosts)
Router.get('/reports/profiles', isAdminAuth, getReportedProfiles)
Router.put('/reports/:id/status', isModeratorRole, updateReportStatus)
Router.get('/payments', isAdminRole, listPayments)
Router.post('/payments/:id/approve', isAdminRole, approvePayment)
Router.post('/payments/:id/reject', isAdminRole, rejectPayment)
Router.get('/payouts', isAdminRole, listPayouts)
Router.post('/payouts/:id/approve', isAdminRole, approvePayout)
Router.post('/payouts/:id/reject', isAdminRole, rejectPayout)
Router.get('/monetization/settings', isAdminRole, getMonetizationSettings)
Router.put('/monetization/settings', isAdminRole, updateMonetizationSettings)
Router.get('/subscriptions', isAdminRole, listSubscriptions)
Router.post('/subscriptions/:id/grant', isAdminRole, grantSubscription)
Router.post('/subscriptions/:id/revoke', isAdminRole, revokeSubscription)

const {
  getAdminAiSettings,
  updateAdminAiSettings,
  listAdminCursorModels,
  testAdminAiProvider,
  listAdminClaudeModels,
} = require('../controllers/aiSettingsController');
const aiAutoPostController = require('../controllers/aiAutoPostController');
const aiStudio = require('../controllers/aiStudioController');

Router.get('/ai-settings', isAdminAuth, getAdminAiSettings);
Router.put('/ai-settings', isAdminRole, updateAdminAiSettings);
Router.get('/ai-settings/models', isAdminAuth, listAdminCursorModels);
Router.get('/ai-settings/claude-models', isAdminRole, listAdminClaudeModels);
Router.post('/ai-settings/test', isAdminRole, testAdminAiProvider);

const {
  getAdminServerSettings,
  updateAdminServerSettings,
  checkAdminServers,
} = require('../controllers/serverSettingsController');
Router.get('/server-settings', isAdminAuth, getAdminServerSettings);
Router.put('/server-settings', isAdminRole, updateAdminServerSettings);
Router.post('/server-settings/check', isAdminRole, checkAdminServers);

// Quick apps shown on the web and Expo Menu page
const quickApps = require('../controllers/quickAppsController');
Router.get('/quick-apps', isAdminAuth, quickApps.getAdminQuickApps);
Router.put('/quick-apps', isAdminRole, quickApps.updateAdminQuickApps);

// Who sees the bug button on the website and in the app
const bugReporters = require('../controllers/bugReportersController');
Router.get('/bug-reporters', isAdminRole, bugReporters.listPeople);
Router.put('/bug-reporters/:id', isAdminRole, bugReporters.changePerson);
Router.delete('/bug-reporters/:id', isAdminRole, bugReporters.changePerson);

const driveSettings = require('../controllers/driveSettingsController');
Router.get('/gdrive', isAdminAuth, driveSettings.getDriveSettings);
Router.put('/gdrive', isAdminRole, driveSettings.updateDriveSettings);
Router.post('/gdrive/connect', isAdminRole, driveSettings.startConnect);
// Google redirects the browser here, so no admin token; the signed state authenticates it
Router.get('/gdrive/callback', driveSettings.connectCallback);
Router.patch('/gdrive/accounts/:name', isAdminRole, driveSettings.setAccountEnabled);
Router.delete('/gdrive/accounts/:name', isAdminRole, driveSettings.removeAccount);

// Copy every Cloudinary file the database links to into Google Drive and relink it
const cloudinaryToDrive = require('../utils/cloudinaryToDrive');
Router.get('/gdrive/migrate-cloudinary', isAdminAuth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ job: cloudinaryToDrive.getMigrationStatus() });
});
Router.post('/gdrive/migrate-cloudinary', isAdminRole, async (req, res) => {
    try {
        const job = await cloudinaryToDrive.startMigration({ dryRun: req.body?.dryRun === true, baseUrl: req });
        res.status(202).json({ job });
    } catch (error) {
        res.status(error.status || 500).json({ message: error.message || 'Could not start the migration' });
    }
});

// Latest APK, stored in Google Drive: the browser uploads straight to Drive,
// or the server copies it from a link
const apk = require('../controllers/apkController');
Router.post('/apk/upload-session', isAdminRole, apk.startApkUpload);
Router.post('/apk/complete', isAdminRole, apk.finishApkUpload);
Router.post('/apk/from-url', isAdminRole, apk.copyApkFromUrl);
Router.get('/apk/status', isAdminRole, apk.getApkJob);
// Every uploaded version; the latest is the one Android apps update to
Router.get('/apk/versions', isAdminAuth, apk.listVersionsAdmin);
Router.post('/apk/versions/:id/latest', isAdminRole, apk.makeVersionLatest);
Router.delete('/apk/versions/:id', isAdminRole, apk.deleteVersion);

Router.use('/ai-auto-post', aiStudio.rememberBase);
Router.get('/ai-auto-post/options', isAdminRole, aiAutoPostController.getOptions);
Router.get('/ai-auto-post/config', isAdminRole, aiAutoPostController.getConfig);
Router.get('/ai-auto-post/author-profiles', isAdminRole, aiAutoPostController.searchAuthorProfiles);
Router.put('/ai-auto-post/config', isAdminRole, aiAutoPostController.updateConfig);
Router.post('/ai-auto-post/ideas', isAdminRole, aiAutoPostController.ideas);
Router.post('/ai-auto-post/generate-now', isAdminRole, aiAutoPostController.generateNow);
Router.post('/ai-auto-post/generate', isAdminRole, aiAutoPostController.generateNow);
Router.get('/ai-auto-post/history', isAdminRole, aiAutoPostController.listHistory);
Router.get('/ai-auto-post/items/:id', isAdminRole, aiAutoPostController.getGenerated);
Router.post('/ai-auto-post/:id/publish', isAdminRole, aiAutoPostController.publish);
Router.post('/ai-auto-post/:id/regenerate', isAdminRole, aiAutoPostController.regenerate);
Router.put('/ai-auto-post/:id', isAdminRole, aiAutoPostController.updateGenerated);
Router.delete('/ai-auto-post/:id', isAdminRole, aiAutoPostController.deleteGenerated);
Router.post('/ai-auto-post/pause', isAdminRole, (req, res, next) => aiAutoPostController.setPaused({ ...req, body: { ...(req.body || {}), paused: true } }, res, next));
Router.post('/ai-auto-post/resume', isAdminRole, (req, res, next) => aiAutoPostController.setPaused({ ...req, body: { ...(req.body || {}), paused: false } }, res, next));

// AI Content Studio: images (Gemini), presenter videos (HeyGen), copy and scripts (Claude / Gemini)
Router.use('/ai-studio', aiStudio.rememberBase);
Router.get('/ai-studio/settings', isAdminRole, aiStudio.getSettings);
Router.put('/ai-studio/settings', isAdminRole, aiStudio.updateSettings);
Router.post('/ai-studio/test', isAdminRole, aiStudio.testProvider);
Router.get('/ai-studio/claude-models', isAdminRole, aiStudio.listClaudeModels);
Router.get('/ai-studio/heygen/avatars', isAdminRole, aiStudio.listAvatars);
Router.get('/ai-studio/heygen/voices', isAdminRole, aiStudio.listVoices);
Router.get('/ai-studio/heygen/videos', isAdminRole, aiStudio.listHeygenVideos);
Router.post('/ai-studio/import', isAdminRole, aiStudio.importVideo);
Router.get('/ai-studio/packs', isAdminRole, aiStudio.listPacks);
Router.post('/ai-studio/packs/:id', isAdminRole, aiStudio.runPack);
Router.post('/ai-studio/ideas', isAdminRole, aiStudio.ideas);
Router.get('/ai-studio/free/settings', isAdminRole, aiStudio.freeSettings);
Router.put('/ai-studio/free/settings', isAdminRole, aiStudio.saveFreeSettings);
Router.post('/ai-studio/free/test', isAdminRole, aiStudio.testFreeKey);
Router.get('/ai-studio/free/search', isAdminRole, aiStudio.searchFree);
Router.post('/ai-studio/free/import', isAdminRole, aiStudio.importFree);
Router.post('/ai-studio/items/:id/schedule', isAdminRole, aiStudio.schedule);
Router.get('/ai-studio/items', isAdminRole, aiStudio.list);
Router.post('/ai-studio/items', isAdminRole, aiStudio.create);
Router.get('/ai-studio/items/:id', isAdminRole, aiStudio.get);
Router.put('/ai-studio/items/:id', isAdminRole, aiStudio.update);
Router.post('/ai-studio/items/:id/publish', isAdminRole, aiStudio.publish);
Router.post('/ai-studio/items/:id/unpublish', isAdminRole, aiStudio.unpublish);
Router.post('/ai-studio/items/:id/regenerate', isAdminRole, aiStudio.regenerate);
Router.post('/ai-studio/items/:id/attach', isAdminRole, aiStudio.attach);
Router.delete('/ai-studio/items/:id', isAdminRole, aiStudio.remove);

module.exports = Router;
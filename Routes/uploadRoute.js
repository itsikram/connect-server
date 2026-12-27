const Router = require('express').Router()
const {uploadImage,uploadAdminAsset,uploadVideo,uploadFile} = require('../controllers/uploadControllers')
const isAuth = require('../middlewares/isAuth')
const isAdminRole = require('../middlewares/isAdminRole')
const { byProfile } = require('../middlewares/rateLimit')
const { createLimit } = require('../utils/limits')
const personalDrive = require('../controllers/personalDriveController');
const { CHAT_LIMIT } = require('../services/personalDrive');
const multer = require('multer');

const MAX_FILE = 100 * 1024 * 1024;
const upload = multer({
    storage: multer.memoryStorage(),
    // Files are held in memory; Cloudflare refuses bodies over 100 MB anyway.
    limits: { fileSize: MAX_FILE },
});

// Because they are held in memory, one person can have 200 MB on the way at the
// same time: two of the biggest videos, or some forty photos.
const MAX_ON_THE_WAY = 2 * MAX_FILE;
const onTheWay = new Map(); // profile id -> bytes
// Everybody shares the storage behind this: 3 GB a day is thirty of the biggest videos.
const mayStore = createLimit({ windowMs: 24 * 60 * 60 * 1000, max: 30 * MAX_FILE });
const tooMuch = (res, error) => res.status(429).json({ error, message: error });
const roomForUpload = (req, res, next) => {
    const me = byProfile(req);
    const size = Math.min(Number(req.headers['content-length']) || MAX_FILE, MAX_FILE);
    const before = onTheWay.get(me) || 0;
    if (before + size > MAX_ON_THE_WAY) {
        return tooMuch(res, 'Too many files at once. Please wait until the others have finished.');
    }
    if (!mayStore(me, size)) return tooMuch(res, 'You have uploaded a lot today. Please go on tomorrow.');
    onTheWay.set(me, before + size);
    res.once('close', () => {
        const left = onTheWay.get(me) - size;
        if (left > 0) onTheWay.set(me, left);
        else onTheWay.delete(me);
    });
    return next();
};

Router.post('/', isAuth, roomForUpload, upload.single('image'), uploadImage);
Router.post('/admin', isAdminRole, upload.single('image'), uploadAdminAsset);
Router.post('/video', isAuth, roomForUpload, upload.single('attachment'), uploadVideo);
Router.post('/file', isAuth, roomForUpload, upload.single('file'), uploadFile);

const chatUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: CHAT_LIMIT, files: 1, fields: 1, fieldSize: 100 },
}).single('file');
const prepareChatUpload = (req, res, next) => personalDrive.prepareUpload(req, res, next).catch(next);
const cloudinaryChatUpload = upload.single('file');
Router.post('/chat/:kind', isAuth, roomForUpload, prepareChatUpload, (req, res, next) => {
    const parse = req.personalDriveUpload ? chatUpload : cloudinaryChatUpload;
    parse(req, res, (error) => {
        if (error?.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json({ error: 'Chat files must be 25 MB or smaller.' });
        }
        if (error) return res.status(400).json({ error: 'Invalid chat upload.' });
        Promise.resolve(personalDrive.upload(req, res, next)).catch(next);
    });
});

module.exports = Router;

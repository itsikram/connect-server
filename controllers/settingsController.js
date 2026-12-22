const { prisma, pickModelFields } = require('../utils/db')
const streamifier = require('streamifier')
const { deleteCloudinaryResources } = require('../utils/cloudinaryCleanup')
const { withCloudinaryAccount } = require('../utils/cloudinary')
const { isDriveStorageEnabled } = require('../utils/googleDrive')
const { uploadUserMediaToDrive } = require('../utils/mediaStorage')
const { keepConnectSoundFields } = require('../utils/connectSounds')
const { normalizeVisibility } = require('../utils/settingVisibility')
const { getRecordingMode, setRecordingMode, normalizeMode } = require('../utils/callRecordingPrefs')
const nearbyStore = require('../utils/nearbyStore')
const { nearby } = require('../utils/nearbyPeople')
const cache = require('../utils/cache')

const defaultSettings = () => ({
    isShareEmotion: false,
    isShareLocation: true,
    showIsTyping: true,
    ringtone: 1,
    themeMode: 'dark',
    language: 'eng',
    postVisibility: 'public',
    connectRequestVisibility: 'public',
    timelinePostVisibility: 'public',
    connectRequestReceived: true,
    connectRequestAccepted: true,
    newMessageReceived: true,
    newConnectPost: true,
    newConnectStory: true,
    newConnectWatch: true,
    connectRequestReceivedEmail: false,
    connectRequestAcceptedEmail: false,
    newMessageReceivedEmail: false,
    newConnectPostEmail: false,
    newConnectStoryEmail: false,
    newConnectWatchEmail: false,
    connectChatSettings: {},
})

const findSetting = (profileId) =>
    prisma.setting.findFirst({ where: { profile: String(profileId) }, orderBy: { createdAt: 'asc' } })

const createSetting = (profileId, values) =>
    prisma.setting.create({
        data: { ...pickModelFields('Setting', { ...defaultSettings(), ...values }), profile: String(profileId) },
    })

exports.getSetting = async (req, res, next) => {
    try {
        const profileId = req.query.profileId
        if (!profileId) {
            return res.status(400).json({ message: 'profileId is required' })
        }

        const settings = await findSetting(profileId)
        const own = String(profileId) === String(req.profile?._id)
        // "Call recording requests" and "People nearby" are kept in their own
        // tables (utils/callRecordingPrefs, utils/nearbyStore) and shown to
        // their owner only. nearbyPeople: 'on' | 'off' | 'ask' (never chosen).
        const ownExtras = own
            ? {
                callRecordingRequests: await getRecordingMode(profileId),
                nearbyPeople: await nearbyStore.getMode(profileId),
            }
            : {}
        if (settings) {
            // Another profile's settings come without its private chat settings.
            if (!own) {
                const { connectChatSettings, chatBackground, ...visible } = settings
                return res.status(200).json(visible)
            }
            return res.status(200).json({ ...settings, ...ownExtras })
        }

        return res.status(200).json({ ...defaultSettings(), ...ownExtras })
    } catch (error) {
        next(error)
    }
}

exports.addSetting = async (req, res, next) => {
    try {
        const profileId = req.profile._id
        const existing = await findSetting(profileId)
        if (existing) {
            return res.status(200).json(existing)
        }

        const saved = await createSetting(profileId, req.body)

        return res.status(200).json(saved)
    } catch (error) {
        next(error)
    }
}

exports.updateSetting = async (req, res, next) => {
    try {
        const settingObject = { ...req.body }
        const profileId = req.profile._id
        delete settingObject.profile

        if (settingObject.ringtone !== undefined) {
            settingObject.ringtone = Number(settingObject.ringtone) || 1
        }

        if (settingObject.language !== undefined) {
            const languageAliases = { en: 'eng', 'en-US': 'eng', 'bn-BD': 'bn' }
            settingObject.language = languageAliases[settingObject.language] || settingObject.language
            if (!['eng', 'bn'].includes(settingObject.language)) {
                return res.status(400).json({ message: 'Invalid language. Use eng or bn' })
            }
        }

        for (const key of ['postVisibility', 'connectRequestVisibility', 'timelinePostVisibility']) {
            if (settingObject[key] === undefined) continue
            settingObject[key] = normalizeVisibility(settingObject[key])
            if (!settingObject[key]) {
                return res.status(400).json({ message: 'Invalid choice. Use public, fof or om' })
            }
        }

        // Not a column of `settings`: saved in its own table.
        let callRecordingRequests
        if (settingObject.callRecordingRequests !== undefined) {
            callRecordingRequests = normalizeMode(settingObject.callRecordingRequests)
            delete settingObject.callRecordingRequests
            if (!callRecordingRequests) {
                return res.status(400).json({ message: 'Invalid choice. Use ask or decline' })
            }
            await setRecordingMode(profileId, callRecordingRequests)
            cache.invalidateModels(['Setting'])
        }

        // Not a column either: the People nearby switch (true / false).
        let nearbyPeople
        if (settingObject.nearbyPeople !== undefined) {
            nearbyPeople = nearbyStore.normalizeMode(settingObject.nearbyPeople)
            delete settingObject.nearbyPeople
            if (!nearbyPeople) {
                return res.status(400).json({ message: 'Invalid choice. Use on or off' })
            }
            await nearbyStore.setMode(profileId, nearbyPeople)
            if (nearbyPeople !== 'on') nearby(req.app?.get('io')).leave(profileId)
            cache.invalidateModels(['Setting'])
        }
        const withExtras = (row) => ({
            ...row,
            ...(callRecordingRequests ? { callRecordingRequests } : {}),
            ...(nearbyPeople ? { nearbyPeople } : {}),
        })

        if (typeof settingObject.connectChatSettings === 'string') {
            try {
                settingObject.connectChatSettings = JSON.parse(settingObject.connectChatSettings)
            } catch (error) {
                delete settingObject.connectChatSettings
            }
        }

        // Handle chatBackground file upload if present
        if (req.file) {
            try {
                const uploadResult = (await isDriveStorageEnabled())
                    ? await uploadUserMediaToDrive(req, req.file, { kind: 'chat-background' })
                    : await withCloudinaryAccount('image', (cloudinary) =>
                    new Promise((resolve, reject) => {
                        const uploadStream = cloudinary.uploader.upload_stream(
                            {
                                resource_type: 'auto',
                                folder: 'chat-backgrounds',
                            },
                            (error, result) => {
                                if (error) reject(error)
                                else resolve(result)
                            }
                        )
                        streamifier.createReadStream(req.file.buffer).pipe(uploadStream)
                    }),
                )
                settingObject.chatBackground = uploadResult.secure_url
            } catch (uploadError) {
                console.error('Cloudinary upload error:', uploadError)
                return res.status(500).json({ message: 'Failed to upload chat background' })
            }
        }

        const existing = await findSetting(profileId)
        if (!existing) {
            const saved = await createSetting(profileId, settingObject)
            return res.status(200).json(withExtras(saved))
        }

        // Per-connection ringtone / message sound survive a save from an
        // older app build that does not know those fields.
        if (settingObject.connectChatSettings && typeof settingObject.connectChatSettings === 'object') {
            settingObject.connectChatSettings = keepConnectSoundFields(
                existing.connectChatSettings,
                settingObject.connectChatSettings,
            )
        }

        const updatedSetting = await prisma.setting.update({
            where: { id: existing.id },
            data: pickModelFields('Setting', settingObject),
        })

        if (updatedSetting) {
            // Replaced or removed: delete the old uploaded background.
            if (existing?.chatBackground && existing.chatBackground !== updatedSetting.chatBackground) {
                await deleteCloudinaryResources([existing.chatBackground])
            }
            return res.status(200).json(withExtras(updatedSetting))
        }

        return res.status(404).json({ message: 'Settings not found' })
    } catch (error) {
        next(error)
    }
}

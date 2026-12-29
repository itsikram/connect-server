const { prisma, pickModelFields } = require('../utils/db')
const streamifier = require('streamifier')
const { deleteCloudinaryResources } = require('../utils/cloudinaryCleanup')
const { withCloudinaryAccount } = require('../utils/cloudinary')
const { isDriveStorageEnabled, ownMediaUrl } = require('../utils/googleDrive')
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

// ── what people may save ────────────────────────────────────────────────
// Every column is named here with its type and size. Other names in a request
// are ignored; a value that does not fit is refused.
const shortText = (max) => (value) => typeof value === 'string' && value.length <= max
const oneOf = (...choices) => (value) => choices.includes(value)
const visibility = oneOf('public', 'fof', 'om')

// A chat with its own look and sounds takes about 300 characters, so this is
// enough for hundreds of them. Every request for the settings carries it.
const MAX_CHAT_SETTINGS = 256 * 1024
const isChatSettings = (value) =>
    Boolean(value) && typeof value === 'object' && !Array.isArray(value) && JSON.stringify(value).length <= MAX_CHAT_SETTINGS

const SETTING_FIELDS = {
    ...Object.fromEntries(
        Object.entries(defaultSettings())
            .filter(([, value]) => typeof value === 'boolean')
            .map(([key]) => [key, (value) => typeof value === 'boolean']),
    ),
    ringtone: (value) => Number.isInteger(value) && value >= 0 && value <= 1000,
    actionEmoji: shortText(64),
    themeMode: shortText(32),
    language: oneOf('eng', 'bn'),
    postVisibility: visibility,
    connectRequestVisibility: visibility,
    timelinePostVisibility: visibility,
    chatBackground: shortText(8000),
    connectChatSettings: isChatSettings,
}
const CAN_BE_EMPTY = ['actionEmoji', 'chatBackground', 'connectChatSettings']
const refuse = (message) => Object.assign(new Error(message), { refused: true })

/** The columns to save. Throws an error with `refused` and a text for the person when a value does not fit. */
const settingData = (values) => {
    const data = {}
    for (const [key, value] of Object.entries(pickModelFields('Setting', values))) {
        if (!SETTING_FIELDS[key]) continue
        if (values[key] === null) {
            if (CAN_BE_EMPTY.includes(key)) data[key] = value
            continue
        }
        if (!SETTING_FIELDS[key](value)) throw refuse('This setting cannot be saved')
        data[key] = value
    }
    return data
}

const createSetting = (profileId, values) =>
    prisma.setting.create({
        data: { ...pickModelFields('Setting', defaultSettings()), ...settingData(values), profile: String(profileId) },
    })

// The picture behind the chats: none, the one it is, or a file of this app.
// The clients send the picture itself, and after that the address they got back.
const checkBackground = async (settingObject, current, req) => {
    const { chatBackground } = settingObject
    if (chatBackground === undefined || chatBackground === null || chatBackground === '' || chatBackground === current) return
    settingObject.chatBackground = await ownMediaUrl(chatBackground, req)
    if (!settingObject.chatBackground) throw refuse('The picture did not finish uploading. Please add it again.')
}

exports.getSetting = async (req, res, next) => {
    try {
        const profileId = req.query.profileId
        if (!profileId) {
            return res.status(400).json({ message: 'profileId is required' })
        }

        // What somebody else has chosen is theirs alone. The clients only ask
        // for their own; an answer in the usual shape cannot break an old one.
        if (String(profileId) !== String(req.profile?._id)) {
            return res.status(200).json(defaultSettings())
        }

        const settings = await findSetting(profileId)
        // "Call recording requests" and "People nearby" are kept in their own
        // tables (utils/callRecordingPrefs, utils/nearbyStore) and shown to
        // their owner only. nearbyPeople: 'on' | 'off' | 'ask' (never chosen).
        const ownExtras = {
            callRecordingRequests: await getRecordingMode(profileId),
            nearbyPeople: await nearbyStore.getMode(profileId),
        }
        if (settings) {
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

        const values = { ...req.body }
        await checkBackground(values, null, req)
        const saved = await createSetting(profileId, values)

        return res.status(200).json(saved)
    } catch (error) {
        if (error.refused) return res.status(400).json({ message: error.message })
        next(error)
    }
}

exports.updateSetting = async (req, res, next) => {
    try {
        if (req.notAPicture) return res.status(400).json({ message: 'Please choose a picture' })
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

        const existing = await findSetting(profileId)
        await checkBackground(settingObject, existing?.chatBackground, req)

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
            data: settingData(settingObject),
        })

        if (updatedSetting) {
            // Replaced or removed: delete the old uploaded background.
            if (existing?.chatBackground && existing.chatBackground !== updatedSetting.chatBackground) {
                await deleteCloudinaryResources([existing.chatBackground], { owner: profileId })
            }
            return res.status(200).json(withExtras(updatedSetting))
        }

        return res.status(404).json({ message: 'Settings not found' })
    } catch (error) {
        if (error.refused) return res.status(400).json({ message: error.message })
        next(error)
    }
}

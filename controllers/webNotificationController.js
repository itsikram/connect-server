const { prisma, isValidId, jsonArray } = require('../utils/db');
const config = require('../config/config.json');
const {
    MAX_SUBSCRIPTIONS,
    isPushAddress,
    getVapidPublicKey,
    isWebPushReady,
    sendWebPushToProfile,
} = require('../utils/webPush');
const { personId, mayReach, areConnected } = require('../utils/chatRules');
const { createLimit } = require('../utils/limits');

const MINUTE = 60 * 1000;
// Normal use: a person has one or two browsers. The ones not used for the
// longest time leave first.
const MAX_BROWSERS = 20;
// Normal use: a tap on the notification test page, or an invitation to a game.
const mayNotifyMyself = createLimit({ windowMs: MINUTE, max: 30 });
const mayInvite = createLimit({ windowMs: MINUTE, max: 6 });
const mayInviteAnyone = createLimit({ windowMs: 60 * MINUTE, max: 60 });

// Profile.browserIds / webPushSubscriptions are Json arrays: load, change, write back.
async function loadProfile(profileId) {
    if (!isValidId(profileId)) return null;
    const row = await prisma.profile.findUnique({
        where: { id: String(profileId) },
        select: { id: true, _id: true, browserIds: true, webPushSubscriptions: true },
    });
    return row && {
        ...row,
        browserIds: jsonArray(row.browserIds),
        webPushSubscriptions: jsonArray(row.webPushSubscriptions),
    };
}

async function editProfileArray(profileId, field, change) {
    const profile = await loadProfile(profileId);
    if (!profile) return null;
    const next = change(profile[field]);
    await prisma.profile.update({ where: { id: profile.id }, data: { [field]: next } });
    return next;
}

function createNotification(data) {
    return prisma.notification.create({ data: { ...data, receiverId: String(data.receiverId) } });
}

// The signed-in profile. Browser ids and push subscriptions are only ever
// changed for it, never for a profileId sent by the client.
const ownProfileId = (req) => String(req.profile?._id || '');

// Everything in these requests comes from the browser and is loaded again with
// every signed-in request of this person: short texts only.
const shortText = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
// About 40 characters, see web/src/services/webNotificationService.js.
const browserIdOf = (value) => (typeof value === 'string' && value.length <= 100 ? value : '');
const isPushKey = (value) => typeof value === 'string' && value.length <= 200;

const activeBrowserIdsOf = (profile) =>
    profile.browserIds.filter((browser) => browser?.isActive).map((browser) => browser.browserId);

// Notification links open inside the app: keep same-site paths only. Browsers
// read "/\" like "//": another site.
const safeLink = (link) =>
    typeof link === 'string' && link.length <= 2000 && /^\/(?![\\/])/.test(link) && !/[\t\r\n]/.test(link) ? link : '/';

// A notice to the own browsers, as the notification test page sends it.
const ownNotice = (notice) => {
    const data = notice.data && typeof notice.data === 'object' && !Array.isArray(notice.data) ? notice.data : {};
    return {
        text: shortText(notice.text, 1000) || 'New notification',
        title: shortText(notice.title, 200) || 'Connect',
        icon: shortText(notice.icon, 2000) || config?.logo,
        link: safeLink(notice.link),
        type: shortText(notice.type, 64) || 'general',
        data: JSON.stringify(data).length <= 4000 ? data : {},
    };
};

// The one notice that goes to somebody else: web pages from before Dec 25 2026
// invite to a game this way (now sockets/ludo and sockets/chess do it). Who
// invites is the signed-in person, whatever the page says.
const GAMES = {
    ludo_invite: { name: 'Ludo', page: '/ludo-game' },
    chess_invite: { name: 'Chess', page: '/chess-game' },
};
const gameInvite = (me, { type, data }) => {
    const game = typeof type === 'string' && Object.hasOwn(GAMES, type) ? GAMES[type] : null;
    const gameId = data?.gameId;
    if (!game || typeof gameId !== 'string' || !/^[\w-]{1,64}$/.test(gameId)) return null;
    const small = (value) => (Number.isInteger(value) && value >= 0 && value <= 10 ? value : undefined);
    const name = me.fullName || 'A connect';
    return {
        text: `${name} invited you to play ${game.name}`,
        title: `${game.name} Invitation`,
        icon: me.profilePic || config?.logo,
        link: `${game.page}?gameId=${encodeURIComponent(gameId)}`,
        type,
        data: {
            gameId,
            slotIndex: small(data.slotIndex),
            playerCount: small(data.playerCount),
            inviterId: String(me._id),
            inviterName: name,
            inviterAvatar: me.profilePic,
            inviterCover: me.coverPic,
        },
    };
};

// Public VAPID key for PushManager.subscribe (safe to expose)
exports.getVapidPublicKeyHandler = async (req, res) => {
    try {
        const publicKey = getVapidPublicKey();
        if (!publicKey) {
            return res.status(503).json({
                success: false,
                message: 'Web Push is not configured on the server',
            });
        }
        return res.json({
            success: true,
            publicKey,
            ready: isWebPushReady(),
        });
    } catch (error) {
        console.error('getVapidPublicKey error:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error',
        });
    }
};

// Save / refresh a PushManager subscription for background iOS/PWA notifications
exports.subscribeWebPush = async (req, res) => {
    try {
        const { subscription } = req.body;
        const browserId = browserIdOf(req.body.browserId);
        const userAgent = shortText(req.body.userAgent, 300);
        const profileId = ownProfileId(req);
        const endpoint = subscription?.endpoint;
        const p256dh = subscription?.keys?.p256dh;
        const auth = subscription?.keys?.auth;

        if (!profileId || !endpoint || !p256dh || !auth) {
            return res.status(400).json({
                success: false,
                message: 'profileId and a full Push subscription are required',
            });
        }
        if (!isPushAddress(endpoint) || !isPushKey(p256dh) || !isPushKey(auth)) {
            return res.status(400).json({
                success: false,
                message: 'Notifications are not possible with this browser',
            });
        }

        const profileExists = await loadProfile(profileId);
        if (!profileExists) {
            return res.status(404).json({
                success: false,
                message: 'Profile not found',
            });
        }

        await editProfileArray(profileId, 'webPushSubscriptions', (subs) => {
            // Drop older subs for this browser so one device does not get duplicate pushes
            const kept = browserId
                ? subs.filter((s) => !(s && s.browserId === browserId && s.endpoint !== endpoint))
                : subs;
            // One entry per address, the one used last at the end
            const existing = kept.find((s) => s && s.endpoint === endpoint);
            return [
                ...kept.filter((s) => s && s.endpoint !== endpoint),
                {
                    endpoint,
                    keys: { p256dh, auth },
                    userAgent,
                    browserId,
                    createdAt: existing?.createdAt || new Date(),
                    lastUsedAt: new Date(),
                },
            ].slice(-MAX_SUBSCRIPTIONS);
        });

        return res.json({
            success: true,
            message: 'Web Push subscription saved',
        });
    } catch (error) {
        console.error('subscribeWebPush error:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error',
        });
    }
};

exports.unsubscribeWebPush = async (req, res) => {
    try {
        const { endpoint } = req.body;
        const profileId = ownProfileId(req);
        if (!profileId || !endpoint) {
            return res.status(400).json({
                success: false,
                message: 'profileId and endpoint are required',
            });
        }

        await editProfileArray(profileId, 'webPushSubscriptions', (subs) =>
            subs.filter((s) => !(s && s.endpoint === endpoint))
        );

        return res.json({
            success: true,
            message: 'Web Push subscription removed',
        });
    } catch (error) {
        console.error('unsubscribeWebPush error:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error',
        });
    }
};

// Register browser ID for a profile
exports.registerBrowserId = async (req, res, next) => {
    try {
        const browserId = browserIdOf(req.body.browserId);
        const userAgent = shortText(req.body.userAgent, 300);
        const profileId = ownProfileId(req);

        if (!profileId || !browserId) {
            return res.status(400).json({
                success: false,
                message: 'Profile ID and Browser ID are required'
            });
        }

        // Check if profile exists
        const profileExists = await loadProfile(profileId);
        if (!profileExists) {
            return res.status(404).json({
                success: false,
                message: 'Profile not found'
            });
        }

        // Update the existing browser entry, or add it when missing
        const browsers = await editProfileArray(profileId, 'browserIds', (list) => [
            ...list.filter((b) => b && b.browserId !== browserId),
            { browserId, userAgent, lastActive: new Date(), isActive: true },
        ].slice(-MAX_BROWSERS));
        const totalBrowsers = browsers?.length || 0;

        res.json({
            success: true,
            message: 'Browser ID registered successfully',
            data: {
                profileId,
                browserId,
                totalBrowsers
            }
        });

    } catch (error) {
        console.error('Error registering browser ID:', error);
        res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Unregister browser ID from a profile
exports.unregisterBrowserId = async (req, res, next) => {
    try {
        const { browserId } = req.body;
        const profileId = ownProfileId(req);

        if (!profileId || !browserId) {
            return res.status(400).json({
                success: false,
                message: 'Profile ID and Browser ID are required'
            });
        }

        // Check if profile exists
        const profileExists = await loadProfile(profileId);
        if (!profileExists) {
            return res.status(404).json({
                success: false,
                message: 'Profile not found'
            });
        }

        const browsers = await editProfileArray(profileId, 'browserIds', (list) =>
            list.filter((b) => !(b && b.browserId === browserId))
        );
        const remainingBrowsers = browsers?.length || 0;

        res.json({
            success: true,
            message: 'Browser ID unregistered successfully',
            data: {
                profileId,
                browserId,
                remainingBrowsers
            }
        });

    } catch (error) {
        console.error('Error unregistering browser ID:', error);
        res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Unregister all browser IDs for the authenticated profile
exports.unregisterAllBrowsers = async (req, res, next) => {
    try {
        const profileId = req?.profile?._id;

        if (!profileId) {
            return res.status(401).json({
                success: false,
                message: 'Unauthorized'
            });
        }

        // Check if profile exists
        const profileExists = await loadProfile(profileId);
        if (!profileExists) {
            return res.status(404).json({
                success: false,
                message: 'Profile not found'
            });
        }

        await prisma.profile.update({ where: { id: String(profileId) }, data: { browserIds: [] } });

        res.json({
            success: true,
            message: 'All browsers unregistered successfully',
            data: {
                profileId,
                remainingBrowsers: 0
            }
        });

    } catch (error) {
        console.error('Error unregistering all browsers:', error);
        res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Get browser IDs for a profile
exports.getBrowserIds = async (req, res, next) => {
    try {
        const { profileId } = req.params;

        if (!profileId) {
            return res.status(400).json({
                success: false,
                message: 'Profile ID is required'
            });
        }

        if (String(profileId) !== ownProfileId(req)) {
            return res.status(403).json({
                success: false,
                message: 'You can only list your own browsers'
            });
        }

        const profile = await loadProfile(profileId);
        if (!profile) {
            return res.status(404).json({
                success: false,
                message: 'Profile not found'
            });
        }

        res.json({
            success: true,
            data: {
                profileId,
                browserIds: profile.browserIds
            }
        });

    } catch (error) {
        console.error('Error getting browser IDs:', error);
        res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

const tooFast = (res) => res.status(429).json({
    success: false,
    message: 'Too many notifications. Please wait a moment.'
});

// Send notification to specific browser IDs
exports.sendNotificationToBrowsers = async (req, res, next) => {
    try {
        const { browserIds } = req.body;
        const profileId = personId(req.body.profileId);
        const notificationData = req.body.notificationData || {};

        if (!profileId || !browserIds || !Array.isArray(browserIds)) {
            return res.status(400).json({
                success: false,
                message: 'Profile ID and browser IDs array are required'
            });
        }

        // Picking browsers is only for your own ones (the notification test page).
        if (profileId !== ownProfileId(req)) {
            return res.status(403).json({
                success: false,
                message: 'You can only send to your own browsers'
            });
        }
        if (!mayNotifyMyself(profileId)) return tooFast(res);

        // Find the profile
        const profile = await loadProfile(profileId);
        if (!profile) {
            return res.status(404).json({
                success: false,
                message: 'Profile not found'
            });
        }

        // Filter valid browser IDs
        const validBrowserIds = activeBrowserIdsOf(profile).filter((id) => browserIds.includes(id));

        if (validBrowserIds.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'No valid active browser IDs found'
            });
        }

        // Create notification in database
        const notice = ownNotice(notificationData);
        const notification = await createNotification({
            ...notice,
            receiverId: profileId,
            data: { ...notice.data, browserIds: validBrowserIds }
        });

        // Emit to socket for real-time delivery
        const io = req.app.get('io');
        if (io) {
            io.to(profileId).emit('newNotification', notification);
        }

        res.json({
            success: true,
            message: 'Notification sent successfully',
            data: {
                notificationId: notification._id,
                sentToBrowsers: validBrowserIds.length,
                totalRequested: browserIds.length
            }
        });

    } catch (error) {
        console.error('Error sending notification to browsers:', error);
        res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Send notification to all browsers of a profile
exports.sendNotificationToAllBrowsers = async (req, res, next) => {
    try {
        const profileId = personId(req.body.profileId);
        const notificationData = req.body.notificationData || {};

        if (!profileId) {
            return res.status(400).json({
                success: false,
                message: 'Profile ID is required'
            });
        }

        // Game invites go to connects without a block; anything else is only
        // for your own browsers.
        const me = ownProfileId(req);
        const isSelf = profileId === me;
        const notice = isSelf ? ownNotice(notificationData) : gameInvite(req.profile, notificationData);
        const allowed = isSelf ||
            (await areConnected(me, profileId, { peopleOnly: true }) && await mayReach(me, profileId));
        if (!notice || !allowed) {
            return res.status(403).json({
                success: false,
                message: 'You can only invite your connects to a game'
            });
        }
        if (isSelf ? !mayNotifyMyself(me) : !mayInvite(`${me}:${profileId}`) || !mayInviteAnyone(me)) return tooFast(res);

        // Find the profile
        const profile = await loadProfile(profileId);
        if (!profile) {
            return res.status(404).json({
                success: false,
                message: 'Profile not found'
            });
        }

        // Get all active browser IDs
        const activeBrowserIds = activeBrowserIdsOf(profile);

        if (activeBrowserIds.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'No active browser IDs found for this profile'
            });
        }

        // Create notification in database
        const notification = await createNotification({
            ...notice,
            receiverId: profileId,
            data: { ...notice.data, browserIds: activeBrowserIds }
        });

        // Emit to socket for real-time delivery
        const io = req.app.get('io');
        if (io) {
            io.to(String(profileId)).emit('newNotification', notification);
        }

        res.json({
            success: true,
            message: 'Notification sent to all browsers successfully',
            data: {
                notificationId: notification._id,
                sentToBrowsers: activeBrowserIds.length,
                // A connect's browser ids are theirs; only list your own.
                ...(isSelf ? { browserIds: activeBrowserIds } : {})
            }
        });

    } catch (error) {
        console.error('Error sending notification to all browsers:', error);
        res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Update browser activity
exports.updateBrowserActivity = async (req, res, next) => {
    try {
        const { browserId } = req.body;
        const profileId = ownProfileId(req);

        if (!profileId || !browserId) {
            return res.status(400).json({
                success: false,
                message: 'Profile ID and Browser ID are required'
            });
        }

        // Check if profile exists
        const profileExists = await loadProfile(profileId);
        if (!profileExists) {
            return res.status(404).json({
                success: false,
                message: 'Profile not found'
            });
        }

        await editProfileArray(profileId, 'browserIds', (list) =>
            list.map((b) =>
                b && b.browserId === browserId ? { ...b, lastActive: new Date(), isActive: true } : b
            )
        );

        res.json({
            success: true,
            message: 'Browser activity updated successfully'
        });

    } catch (error) {
        console.error('Error updating browser activity:', error);
        res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Example endpoint to send notification to specific browser IDs
exports.sendTestNotification = async (req, res, next) => {
    try {
        const { browserIds, message } = req.body;
        const profileId = personId(req.body.profileId);

        if (!profileId) {
            return res.status(400).json({
                success: false,
                message: 'Profile ID is required'
            });
        }

        const notificationData = {
            title: 'Test Notification',
            text: shortText(message, 1000) || 'This is a test notification from the server',
            icon: config?.logo,
            link: '/',
            type: 'test',
            requireInteraction: true
        };

        // Find the profile
        const profile = await loadProfile(profileId);
        if (!profile) {
            return res.status(404).json({
                success: false,
                message: 'Profile not found'
            });
        }

        let result;
        if (browserIds && Array.isArray(browserIds) && browserIds.length > 0) {
            // Send to specific browser IDs
            const validBrowserIds = activeBrowserIdsOf(profile).filter((id) => browserIds.includes(id));

            if (validBrowserIds.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'No valid active browser IDs found'
                });
            }

            // Create notification in database
            const notification = await createNotification({
                receiverId: profileId,
                text: notificationData.text,
                title: notificationData.title,
                icon: notificationData.icon,
                link: notificationData.link,
                type: notificationData.type,
                data: {
                    ...notificationData.data,
                    browserIds: validBrowserIds
                }
            });

            // Emit to socket for real-time delivery
            const io = req.app.get('io');
            if (io) {
                io.to(profileId).emit('newNotification', notification);
            }

            const webPush = await sendWebPushToProfile(profileId, {
                title: notificationData.title,
                body: notificationData.text,
                icon: notificationData.icon,
                link: notificationData.link,
                type: notificationData.type,
                requireInteraction: true,
            });

            result = {
                notificationId: notification._id,
                sentToBrowsers: validBrowserIds.length,
                totalRequested: browserIds.length,
                webPush,
            };
        } else {
            // Send to all browsers
            const activeBrowserIds = activeBrowserIdsOf(profile);

            // Create notification in database
            const notification = await createNotification({
                receiverId: profileId,
                text: notificationData.text,
                title: notificationData.title,
                icon: notificationData.icon,
                link: notificationData.link,
                type: notificationData.type,
                data: {
                    ...notificationData.data,
                    browserIds: activeBrowserIds
                }
            });

            // Emit to socket for real-time delivery
            const io = req.app.get('io');
            if (io) {
                io.to(profileId).emit('newNotification', notification);
            }

            const webPush = await sendWebPushToProfile(profileId, {
                title: notificationData.title,
                body: notificationData.text,
                icon: notificationData.icon,
                link: notificationData.link,
                type: notificationData.type,
                requireInteraction: true,
            });

            result = {
                notificationId: notification._id,
                sentToBrowsers: activeBrowserIds.length,
                browserIds: activeBrowserIds,
                webPush,
            };
        }

        res.json({
            success: true,
            message: 'Test notification sent successfully',
            data: result
        });

    } catch (error) {
        console.error('Error sending test notification:', error);
        res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

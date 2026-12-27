const { prisma } = require('../utils/db')

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { signSession, keepForAMoment, WITH_PASSWORD } = require('../utils/sessionToken');
const {
    EMAIL_PROVEN, WITH_SIGN_INS, isEmailProven, resetTokenFor, resetTokenIs,
    closeOldSockets, replacePassword, ownerMissing, signFaceDevice, faceDeviceProfiles,
} = require('../utils/signIns');

const { OAuth2Client } = require('google-auth-library');
const crypto = require('crypto');
const deleteUserData = require('../utils/deleteUserData')
const { connectNewProfile } = require('../utils/officialConnect')
const sendEmailNotification = require('../utils/sendEmailNotification');
const { getFaceServiceConfig } = require('../utils/faceServiceSync');
const { getFaceApiUrl, isBridgeEnabled } = require('../sockets/expressionBridge');
const {
    findBestMatch,
    isValidVector,
    loadEncodings,
    removeEncodings,
    saveEncoding,
} = require('../utils/faceEncodingStore');
const {
    enrollDevice,
    verifyDevice,
    removeDevice,
    revokeAllDevices,
    isValidDeviceId,
} = require('../utils/deviceCredentials');

// JWTs are stateless; clearing the client token completes logout.
exports.logout = async (req, res) => {
    return res.status(200).json({ success: true, message: 'Logged out successfully' });
};

// With the expression bridge on, face login uses the same hosted face
// service (cPanel) as expression analysis.
const getFaceServiceUrl = () =>
    (isBridgeEnabled() ? getFaceApiUrl() : getFaceServiceConfig().url || 'http://localhost:5001')
        .replace(/\/+$/, '');
const FACE_SERVICE_TIMEOUT_MS = 60000;

// The face service's host rejects request bodies over 1 MB ("413 Payload Too
// Large"), and detailed phone frames can pass that. Keep evenly spaced frames,
// so the capture still spans the same time, until it fits.
const FACE_UPLOAD_LIMIT = 980 * 1000;
const fitFrames = (frames, minFrames) => {
    const size = (list) => list.reduce((total, frame) => total + frame.length + 3, 100);
    let fitted = frames;
    for (let count = frames.length - 1; size(fitted) > FACE_UPLOAD_LIMIT && count >= minFrames; count -= 1) {
        fitted = Array.from({ length: count }, (_, i) => frames[Math.round((i * (frames.length - 1)) / (count - 1))]);
    }
    return size(fitted) > FACE_UPLOAD_LIMIT ? null : fitted;
};
const FACE_TOO_LARGE = {
    success: false,
    code: 'capture_too_large',
    message: 'The camera pictures are too large to send. Refresh the page or use the Connect website, then try again.',
};
// A blink needs closely spaced frames; registration only needs clear ones.
const MIN_LOGIN_FRAMES = 12;
const MIN_REGISTER_FRAMES = 5;

const callFaceService = async (path, payload) => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), FACE_SERVICE_TIMEOUT_MS);
        const startedAt = Date.now();
        try {
            console.info('[face-auth] calling face service', {
                path,
                frameCount: Array.isArray(payload?.frames) ? payload.frames.length : 0,
                attempt: attempt + 1,
            });
            const headers = { 'Content-Type': 'application/json' };
            if (process.env.FACE_SERVICE_API_KEY) {
                headers['X-Face-Service-Key'] = process.env.FACE_SERVICE_API_KEY;
            }
            let response;
            try {
                response = await fetch(`${getFaceServiceUrl()}${path}`, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(payload),
                    signal: controller.signal,
                });
            } catch (error) {
                if (attempt === 0) {
                    await new Promise((resolve) => setTimeout(resolve, 1500));
                    continue;
                }
                throw error;
            }
            const responseText = await response.text();
            console.info('[face-auth] face service response', {
                path,
                status: response.status,
                contentType: response.headers.get('content-type'),
                durationMs: Date.now() - startedAt,
                bodyLength: responseText.length,
                attempt: attempt + 1,
            });
            let data;
            try {
                data = responseText ? JSON.parse(responseText) : {};
            } catch (parseError) {
                if (attempt === 0 && (response.status === 502 || response.status === 503 || response.status === 530)) {
                    await new Promise((resolve) => setTimeout(resolve, 1500));
                    continue;
                }
                const error = new Error(`Face service returned a non-JSON response (${response.status})`);
                error.status = response.status;
                throw error;
            }
            return { response, data };
        } finally {
            clearTimeout(timeout);
        }
    }
};


// Google OAuth2 Client
// The client id of the website and the app. It is public; it is here so that a
// forgotten setting can't make the server accept tokens made for other apps.
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID
    || '560231541864-igg3lvikjeii27kd0qoj6drm7jgkh9u6.apps.googleusercontent.com';
const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);




const getClientAppUrl = () => {
    const url = (
        process.env.CLIENT_URL ||
        process.env.REACT_APP_URL ||
        process.env.FRONTEND_URL ||
        'http://localhost:3000'
    ).replace(/\/+$/, '');

    // Live reset emails must not point at localhost — set CLIENT_URL on the host (Render env)
    if (
        process.env.NODE_ENV === 'production' &&
        /localhost|127\.0\.0\.1/i.test(url)
    ) {
        console.warn(
            `CLIENT_URL is "${url}" in production. ` +
                'Set CLIENT_URL to your live web app URL (e.g. https://connect-bd.online) in Render env vars.'
        );
    }

    return url;
};

const MIN_PASSWORD_LENGTH = 6;
const MAX_PASSWORD_LENGTH = 200;
const passwordProblem = (password) => {
    if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) return `The password needs at least ${MIN_PASSWORD_LENGTH} characters`;
    return password.length > MAX_PASSWORD_LENGTH ? 'The password is too long' : null;
};

const cleanEmail = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');
/**
 * The account with exactly this address. MySQL's own comparison ignores accents
 * and invisible characters: look-alikes would find the account too, each with
 * its own fresh number of password attempts, or with somebody else's Google
 * account behind it.
 */
const findUserByEmail = async (value) => {
    const email = cleanEmail(value);
    if (!email) return null; // `{ email: undefined }` would match anybody
    const users = await prisma.user.findMany({ where: { email }, take: 20, ...WITH_SIGN_INS });
    return users.find((user) => cleanEmail(user.email) === email) || null;
};

// Checked when there is no such account, so that the answer takes as long.
const NO_ACCOUNT_HASH = '$2a$10$5SC4SJRvPAjtVI30sct/yeCOfZ2TKduPBxJOJTMgNCIlnlJcHgBKW';
// What the official account's password looked like before it was random; its
// time could be read from the public profile.
const OLD_OFFICIAL_PASSWORD = /^connect-official-\d+$/;

const mailNotice = (email, subject, lines) => {
    sendEmailNotification(email, subject, lines.join('\n'), 'Connect').catch(() => {});
};

const escapeHtml = (value) =>
    String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

exports.forgotPassword = async (req, res, next) => {
    const email = cleanEmail(req.body?.email);

    if (!email) {
        return res.status(400).json({ message: 'Email is required' });
    }

    try {
        const user = await findUserByEmail(email);

        // Always return a generic success to avoid email enumeration
        if (!user) {
            return res.status(200).json({
                message: 'If an account with that email exists, a reset link has been sent.'
            });
        }

        const resetToken = crypto.randomBytes(32).toString('hex');
        const hashedResetToken = crypto.createHash('sha256').update(resetToken).digest('hex');

        await prisma.user.update({
            where: { id: user.id },
            data: {
                resetPasswordToken: resetTokenFor(user, hashedResetToken),
                resetPasswordExpire: new Date(Date.now() + 15 * 60 * 1000),
            },
        });

        const resetUrl = `${getClientAppUrl()}/reset-password/${resetToken}`;
        const displayName = user.firstName || 'there';
        const text = [
            `Hello ${displayName},`,
            '',
            'We received a request to reset your Connect account password.',
            '',
            'Reset your password using this link:',
            resetUrl,
            '',
            'This link expires in 15 minutes.',
            'If you did not request this, you can ignore this email safely.',
        ].join('\n');

        const html = `
            <div style="font-family:Arial,sans-serif;line-height:1.5;color:#111;max-width:560px">
              <h2 style="margin:0 0 12px">Reset your Connect password</h2>
              <p>Hello ${escapeHtml(displayName)},</p>
              <p>We received a request to reset your Connect account password.</p>
              <p style="margin:24px 0">
                <a href="${escapeHtml(resetUrl)}"
                   style="display:inline-block;background:#6a77ff;color:#fff;text-decoration:none;padding:12px 18px;border-radius:8px;font-weight:600">
                  Reset password
                </a>
              </p>
              <p style="word-break:break-all;font-size:13px;color:#555">Or open this link:<br/>${escapeHtml(resetUrl)}</p>
              <p style="color:#555;font-size:13px">This link expires in 15 minutes. If you did not request this, you can ignore this email.</p>
            </div>
        `;

        try {
            await sendEmailNotification(
                user.email,
                'Connect password reset',
                text,
                'Connect',
                { html, throwOnError: true }
            );
        } catch (mailError) {
            await prisma.user.update({
                where: { id: user.id },
                data: { resetPasswordToken: isEmailProven(user) ? EMAIL_PROVEN : null, resetPasswordExpire: null },
            });
            console.error('Forgot password email send failed:', mailError.message || mailError);
            return res.status(500).json({
                message: 'Unable to send reset email right now. Please try again later.',
            });
        }

        return res.status(200).json({
            message: 'If an account with that email exists, a reset link has been sent.'
        });
    } catch (e) {
        next(e)
    }
}

exports.resetPassword = async (req, res, next) => {
    const resetToken = req.params?.token;
    const { password, confirmPassword } = req.body || {};

    if (!resetToken) {
        return res.status(400).json({ message: 'Reset token is required' });
    }

    if (!password || !confirmPassword) {
        return res.status(400).json({ message: 'Password and confirm password are required' });
    }

    if (password !== confirmPassword) {
        return res.status(400).json({ message: 'Password and confirm password do not match' });
    }

    const problem = passwordProblem(password);
    if (problem) return res.status(400).json({ message: problem });

    try {
        const hashedResetToken = crypto.createHash('sha256').update(resetToken).digest('hex');

        const user = await prisma.user.findFirst({
            where: {
                resetPasswordToken: resetTokenIs(hashedResetToken),
                resetPasswordExpire: { gt: new Date() },
            },
        });

        if (!user) {
            return res.status(400).json({ message: 'Invalid or expired reset link' });
        }

        // Whoever had the old password may have added a device, a face or their
        // own Google account too. The owner's Google account is linked again
        // by its address the next time they use it.
        await replacePassword(user, password, {
            data: { resetPasswordToken: EMAIL_PROVEN, googleId: null },
            io: req.app?.get('io'),
        });

        // Somebody who came in with another Google address would get a new,
        // empty account there.
        return res.status(200).json({
            message: user.googleId
                ? 'Password reset successful. Please sign in with this e-mail address and your new password.'
                : 'Password reset successful. Please login.',
        });
    } catch (e) {
        next(e)
    }
}

exports.signUp = async (req, res, next) => {
    let { firstName, surname, password, DOB, gender, language = 'eng' } = req.body || {}
    let email = cleanEmail(req.body?.email);

    if (!email || !password) {
        return res.status(400).json({ message: 'Email and password are required' })
    }
    const problem = passwordProblem(password);
    if (problem) return res.status(400).json({ message: problem })

    try {

        let isUser = await prisma.user.findMany({ where: { email }, select: { id: true } });
        if (isUser.length === 0) {

            let hashPassword = await bcrypt.hash(password, 10);

            if (!['eng', 'bn'].includes(language)) {
                return res.status(400).json({ message: 'Invalid language. Use eng or bn' })
            }

            let userData = await prisma.user.create({
                data: {
                    firstName,
                    surname,
                    email,
                    password: hashPassword,
                    DOB: DOB == null ? null : String(DOB),
                    gender,
                    language
                }
            })
            let profile = await prisma.profile.create({
                data: {
                    user: userData.id,
                    fullName: firstName + ' ' + surname,
                    displayName: surname
                }
            })

            if (profile) {
                await connectNewProfile(profile.id)

                let updatedUser = await prisma.user.update({ where: { id: userData.id }, data: { profile: profile.id }, ...WITH_PASSWORD })


                if (updatedUser) {
                    let accessToken = signSession(updatedUser, { expiresIn: '5d' })

                    return res.status(201).json({
                        firstName: updatedUser.firstName,
                        user_id: updatedUser._id,
                        surname: updatedUser.surname,
                        profile: updatedUser.profile,
                        language: updatedUser.language || 'eng',
                        accessToken
                    })
                }

            }


            return res.status(201).json({
                message: 'Account Created successfully'
            })

        } else {
            return res.status(200).json({ message: `Already Created a account with ${email}` });
        }




    } catch (e) {
        next(e)
    }

}
exports.changePass = async (req, res, next) => {
    let { newPassword, currentPassword, confirmPassword } = req.body
    let myProfile = req.profile || ''
    let userId = req.profile.user._id || ''

    // Validate all required fields
    if (!newPassword || !currentPassword || !confirmPassword) {
        return res.status(400).json({ message: 'All password fields are required' })
    }

    if (newPassword !== confirmPassword) {
        return res.status(400).json({ message: 'Your New Password and confirm password is not same' })
    }
    const problem = passwordProblem(newPassword);
    if (problem) return res.status(400).json({ message: problem })

    try {
        let user = await prisma.user.findFirst({ where: { profile: myProfile._id }, ...WITH_PASSWORD });
        if (!user) {
            return res.status(404).json({ message: 'User not found' })
        }

        if (!user.password) {
            return res.status(400).json({ message: 'You sign in with Google, so there is no password yet. To set one, use "Forgot password" on the sign-in page.' })
        }
        let matchPassword = await bcrypt.compare(String(currentPassword), user.password)
        if (!matchPassword) {
            return res.status(400).json({ message: 'Your Current Password Is Invalid' })
        }

        // This device goes on with the token in the answer; every other
        // sign-in ends. The app enrolls its device again when the user asks.
        // `pushAgain`: it also registers for messages and calls again. Apps
        // that don't do that yet would miss them until their next start.
        keepForAMoment(req.headers.authorization);
        let updatedUser = await replacePassword(user, newPassword, { io: req.app?.get('io'), keepPush: req.body?.pushAgain !== true });

        if (updatedUser) {
            let profile = await prisma.profile.findUnique({ where: { id: myProfile._id } })
            let accessToken = signSession(updatedUser)

            let resData = {
                firstName: updatedUser.firstName,
                user_id: updatedUser._id,
                surname: updatedUser.surname,
                profile: profile._id,
                faceLoginEnabled: false,
                accessToken
            }

            return res.status(200).json(resData)
        }
    } catch (e) {
        next(e)
    }
}
exports.changeEmail = async (req, res, next) => {
    try {
        const email = String(req.body?.email || '').trim().toLowerCase();
        const userId = req.profile?.user?._id;

        if (!userId) {
            return res.status(401).json({ message: 'You are not authenticated' });
        }

        // The length first: on a very long text the pattern alone takes hours.
        if (email && (email.length < 10 || email.length > 40)) {
            return res.status(400).json({ message: 'Email must be between 10 and 40 characters' });
        }

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ message: 'Please enter a valid email address' });
        }

        const currentEmail = String(req.profile?.user?.email || '').trim().toLowerCase();
        if (email === currentEmail) {
            return res.status(200).json({
                firstName: req.profile.user.firstName,
                user_id: userId,
                surname: req.profile.user.surname,
                profile: req.profile._id,
                email,
            });
        }

        const user = await prisma.user.findUnique({ where: { id: String(userId) }, ...WITH_PASSWORD });
        const refusal = user && await ownerMissing(req, user);
        if (refusal) return res.status(400).json(refusal);

        const existing = await prisma.user.findFirst({
            where: { email, id: { not: String(userId) } },
            select: { id: true },
        });
        if (existing) {
            return res.status(409).json({ message: 'An account with that email already exists' });
        }

        const updatedUser = await prisma.user
            .update({
                where: { id: String(userId) },
                // Nobody has shown yet that the new address is theirs, and
                // links sent to the old one end.
                data: { email, resetPasswordToken: null, resetPasswordExpire: null },
                ...WITH_PASSWORD,
            })
            .catch((err) => {
                if (err?.code === 'P2025') return null;
                throw err;
            });

        if (!updatedUser) {
            return res.status(404).json({ message: 'User not found' });
        }

        mailNotice(currentEmail, 'Your Connect e-mail address was changed', [
            `Hello ${updatedUser.firstName || 'there'},`,
            '',
            `The e-mail address of your Connect account is now ${email}.`,
            '',
            'If this was not you, please answer this mail right away.',
        ]);

        // The same sign-in goes on, so its start stays the same.
        const session = jwt.decode(req.headers.authorization);
        const accessToken = signSession(updatedUser, { startedAt: Number(session?.st) || Date.now(), by: session?.by });

        return res.status(200).json({
            firstName: updatedUser.firstName,
            user_id: updatedUser._id,
            surname: updatedUser.surname,
            profile: updatedUser.profile,
            email: updatedUser.email,
            accessToken
        });
    } catch (e) {
        next(e);
    }
}

exports.login = async (req, res, next) => {
    let password = String(req.body?.password ?? '').slice(0, MAX_PASSWORD_LENGTH);

    try {

        let user = await findUserByEmail(req.body?.email)
        let matchPassword = await bcrypt.compare(password, user?.password || NO_ACCOUNT_HASH)

        // The same answer in every case: it must not tell strangers who has an
        // account. Not 401: an app that adds a second account would take that
        // for the end of the sign-in it is using.
        if (!user?.password || !matchPassword || OLD_OFFICIAL_PASSWORD.test(password)) {
            return res.status(404).json({
                message: 'Wrong e-mail address or password. If you joined with Google, please use "Continue with Google".'
            })
        }



        let accessToken = signSession(user)

        return res.status(202).json({
            firstName: user.firstName,
            user_id: user._id,
            surname: user.surname,
            profile: user.profile,
            language: user.language || 'eng',
            faceLoginEnabled: Boolean(user.faceLoginEnabled),
            faceDevice: signFaceDevice(user),
            accessToken
        })

    } catch (e) {
        next(e)
    }


}

exports.faceRegister = async (req, res, next) => {
    const startedAt = Date.now();
    const frames = req.body?.frames;
    // Usernames belong to the authenticated profile, not the User document.
    const username = req.profile?.username || req.profile?.user?.email;

    if (!username) {
        return res.status(400).json({
            success: false,
            message: 'Your account needs a username or email before face login can be registered',
        });
    }

    if (!Array.isArray(frames) || frames.length < 15) {
        return res.status(400).json({
            success: false,
            message: `At least 15 camera frames are required (received ${Array.isArray(frames) ? frames.length : 0})`,
        });
    }
    if (frames.length > 40 || frames.some((frame) => typeof frame !== "string" || frame.length > 1000000)) {
        return res.status(400).json({
            success: false,
            message: "Face capture is too large or contains an invalid frame.",
        });
    }

    try {
        // 'register' makes the face service average several eyes-open
        // frames, so the stored template is steadier than a single frame.
        const fitted = fitFrames(frames, MIN_REGISTER_FRAMES);
        if (!fitted) return res.status(413).json(FACE_TOO_LARGE);
        const { response, data } = await callFaceService('/api/face/encode', { frames: fitted, purpose: 'register' });

        if (!response.ok || !data.success || !isValidVector(data.encoding)) {
            // A failed liveness check is not an expired Connect session and
            // must not trigger client logout/token refresh behavior.
            const status = response.status >= 500 ? 503 : 400;
            return res.status(status).json({
                success: false,
                code: data.code,
                message: data.message || (status === 503
                    ? 'Face verification service failed while processing the camera frames'
                    : 'Face registration failed'),
            });
        }

        const profileId = String(req.profile.id || req.profile._id);
        const vector = data.encoding.map(Number);
        const match = findBestMatch(vector, await loadEncodings(prisma));
        if (match && match.profile !== profileId) {
            return res.status(409).json({
                success: false,
                code: 'face_already_registered',
                message: 'This face is already registered to another account.',
            });
        }
        await saveEncoding(prisma, { profileId, name: username, vector });
        const user = await prisma.user.update({ where: { id: String(req.profile.user._id) }, data: { faceLoginEnabled: true }, ...WITH_PASSWORD });
        return res.status(200).json({
            success: true,
            message: data.message || 'Face registered successfully',
            faceDevice: signFaceDevice(user),
        });
    } catch (error) {
        console.error('[face-auth] face registration service error', {
            name: error.name,
            message: error.message,
            code: error.code,
            durationMs: Date.now() - startedAt,
        });
        if (error.name === 'AbortError' || error.cause?.code === 'ECONNREFUSED' || error.code === 'ECONNREFUSED') {
            return res.status(503).json({
                success: false,
                message: 'Face verification service is unavailable. Please try again later.',
            });
        }
        if (error.status === 413) return res.status(413).json(FACE_TOO_LARGE);
        if (error.status) {
            return res.status(503).json({
                success: false,
                message: 'Face verification service failed while processing the camera frames. Please try again.',
            });
        }
        return next(error);
    }
};

exports.faceRemove = async (req, res, next) => {
    try {
        await removeEncodings(prisma, req.profile.id || req.profile._id);
        await prisma.user.update({ where: { id: String(req.profile.user._id) }, data: { faceLoginEnabled: false } });
        return res.status(200).json({ success: true, message: 'Face login removed successfully' });
    } catch (error) {
        console.error('[face-auth] face removal service error', error);
        return next(error);
    }
};

// The face service loads its recognition models on first use (~10 s on
// the host after it was idle). The camera panel calls this when it opens so
// the models are loading while the user is still framing their face.
const FACE_WARMUP_INTERVAL_MS = 60 * 1000;
let lastFaceWarmupAt = 0;
exports.faceWarmup = (req, res) => {
    const now = Date.now();
    if (now - lastFaceWarmupAt >= FACE_WARMUP_INTERVAL_MS) {
        lastFaceWarmupAt = now;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 30000);
        fetch(`${getFaceServiceUrl()}/api/face/warmup`, { method: 'POST', signal: controller.signal })
            .catch((error) => console.warn('[face-auth] warmup failed', error?.message))
            .finally(() => clearTimeout(timeout));
    }
    return res.status(202).json({ ok: true });
};

exports.faceLogin = async (req, res, next) => {
    const frames = req.body?.frames;

    if (!Array.isArray(frames) || frames.length < 15) {
        return res.status(400).json({
            success: false,
            message: `At least 15 camera frames are required (received ${Array.isArray(frames) ? frames.length : 0})`,
        });
    }
    if (frames.length > 40 || frames.some((frame) => typeof frame !== "string" || frame.length > 1000000)) {
        return res.status(400).json({
            success: false,
            message: "Face capture is too large or contains an invalid frame.",
        });
    }

    try {
        const allowed = await faceDeviceProfiles(req.body?.faceDevices);
        if (!allowed.length) {
            return res.status(403).json({
                success: false,
                code: 'face_device_unknown',
                message: 'Face sign-in works on devices where you have signed in before. Please sign in with your password or Google once (and update Connect if you use an older version), then your face works here.',
            });
        }
        const fitted = fitFrames(frames, MIN_LOGIN_FRAMES);
        if (!fitted) return res.status(413).json(FACE_TOO_LARGE);
        const { response, data } = await callFaceService('/api/face/encode', { frames: fitted, purpose: 'login' });

        if (!response.ok || !data.success || !isValidVector(data.encoding)) {
            const status = response.status >= 500 ? 503 : response.status === 400 ? 400 : 401;
            return res.status(status).json({
                success: false,
                code: data.code,
                message: data.message || (status === 503
                    ? 'Face verification service failed while processing the camera frames'
                    : 'Could not verify your face'),
            });
        }

        // Faces are stored per profile in MySQL. Only accounts that turned
        // face login on and were signed in on this device before count.
        const match = findBestMatch(data.encoding.map(Number), (await loadEncodings(prisma)).filter((face) => allowed.includes(face.profile)));
        if (!match) {
            return res.status(401).json({
                success: false,
                code: 'face_not_recognized',
                message: 'Face not recognized. Use the account you registered your face on, or update your face in Settings.',
            });
        }
        const matchedProfile = await prisma.profile.findUnique({
            where: { id: match.profile },
            include: { userDoc: WITH_PASSWORD },
        });
        const user = matchedProfile?.userDoc || null;
        if (!user || !user.faceLoginEnabled) {
            return res.status(404).json({
                success: false,
                message: 'No matching Connect account was found',
            });
        }

        const accessToken = signSession(user, { by: 'face' });

        return res.status(202).json({
            firstName: user.firstName,
            user_id: user._id,
            surname: user.surname,
            profile: user.profile,
            faceLoginEnabled: true,
            faceDevice: signFaceDevice(user),
            accessToken,
        });
    } catch (error) {
        console.error('[face-auth] face login service error', {
            name: error.name,
            message: error.message,
            code: error.code,
        });
        if (error.name === 'AbortError' || error.cause?.code === 'ECONNREFUSED' || error.code === 'ECONNREFUSED') {
            return res.status(503).json({
                success: false,
                message: 'Face verification service is unavailable. Please try again later.',
            });
        }
        if (error.status === 413) return res.status(413).json(FACE_TOO_LARGE);
        if (error.status) {
            return res.status(503).json({
                success: false,
                message: 'Face verification service failed while processing the camera frames. Please try again.',
            });
        }
        return next(error);
    }
};

// ---- Device sign-in (fingerprint / face / screen lock in the app) ----

// Turns on device sign-in for the signed-in account on this device. The
// secret is returned once; the app stores it behind the phone's lock.
exports.deviceEnroll = async (req, res, next) => {
    const userId = req.profile?.user?._id?.toString();
    if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
    const { deviceId, deviceName, platform } = req.body || {};
    if (!isValidDeviceId(deviceId)) {
        return res.status(400).json({ success: false, message: 'A valid device id is required' });
    }
    try {
        const { id, secret } = await enrollDevice({ userId, deviceId, name: deviceName, platform });
        return res.status(201).json({ success: true, credentialId: id, secret });
    } catch (error) {
        return next(error);
    }
};

exports.deviceLogin = async (req, res, next) => {
    const { credentialId, secret } = req.body || {};
    try {
        const userId = await verifyDevice({ credentialId, secret });
        const user = userId ? await prisma.user.findUnique({ where: { id: userId }, ...WITH_PASSWORD }) : null;
        if (!user) {
            return res.status(401).json({
                success: false,
                code: 'device_not_recognized',
                message: 'Device sign-in is no longer active for this account. Log in with your password and turn it on again.',
            });
        }

        const accessToken = signSession(user, { by: 'device' });

        return res.status(202).json({
            firstName: user.firstName,
            user_id: user._id,
            surname: user.surname,
            profile: user.profile,
            language: user.language || 'eng',
            faceLoginEnabled: Boolean(user.faceLoginEnabled),
            faceDevice: signFaceDevice(user),
            accessToken,
        });
    } catch (error) {
        return next(error);
    }
};

exports.deviceRemove = async (req, res, next) => {
    const userId = req.profile?.user?._id?.toString();
    if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
    try {
        const removed = await removeDevice({
            userId,
            credentialId: req.body?.credentialId,
            deviceId: req.body?.deviceId,
        });
        return res.status(200).json({ success: true, removed });
    } catch (error) {
        return next(error);
    }
};

exports.googleSignIn = async (req, res, next) => {
    const { googleId, idToken } = req.body || {};
    const startedAt = Date.now();
    console.log('[google] sign-in attempt', {
        googleIdPresent: Boolean(googleId)
    });
    if (!idToken || typeof idToken !== 'string') {
        return res.status(400).json({ message: 'Google idToken is required' });
    }

    try {
        // Verify the Google ID token
        const ticket = await googleClient.verifyIdToken({
            idToken: idToken,
            audience: GOOGLE_CLIENT_ID,
        });
        console.log('[google] idToken verified', { ms: Date.now() - startedAt });

        const payload = ticket.getPayload();
        const googleUserId = payload['sub'];

        // Verify that the Google ID matches what we received
        if (googleId && googleUserId !== googleId) {
            return res.status(401).json({
                message: 'Invalid Google authentication'
            });
        }

        // Identity comes only from the verified token, never from the request
        // body: a body email would let anyone sign in to someone else's account.
        const email = String(payload.email || '').toLowerCase();
        if (!email || payload.email_verified !== true) {
            return res.status(401).json({
                message: 'Your Google account email is not verified'
            });
        }
        const textOf = (value) => (typeof value === 'string' ? value.trim().slice(0, 191) : '');
        const name = textOf(payload.name) || textOf(req.body?.name) || email.split('@')[0];
        const givenName = textOf(payload.given_name) || textOf(req.body?.givenName);
        const familyName = textOf(payload.family_name) || textOf(req.body?.familyName);
        const photo = payload.picture; // everybody who sees the profile opens it

        // Check if user already exists: by Google account first, then by email
        let user = await prisma.user.findFirst({ where: { googleId: googleUserId }, ...WITH_SIGN_INS })
            || await findUserByEmail(email);

        if (user) {
            if (user.googleId && user.googleId !== googleUserId) {
                // This email's account is linked to a different Google account
                return res.status(401).json({
                    message: 'This account is linked to a different Google account'
                });
            }
            if (!user.googleId) {
                // Sign-up never checks the address, so this account may have
                // been prepared by somebody else who knows its password. Google
                // has shown who owns the address: that person keeps the
                // account, and what was set up before stops working, unless
                // the password came from a link sent to this address.
                if (user.password && !isEmailProven(user)) {
                    user = await replacePassword(user, null, { data: { googleId: googleUserId }, io: req.app?.get('io') });
                    mailNotice(user.email, 'You now sign in to Connect with Google', [
                        `Hello ${user.firstName || 'there'},`,
                        '',
                        'You signed in to your Connect account with Google for the first time.',
                        'For your safety the old password, fingerprint and face sign-in were turned off, and other devices were signed out.',
                        '',
                        'Keep using "Continue with Google", or set a new password with "Forgot password" on the sign-in page.',
                    ]);
                } else {
                    user = await prisma.user.update({ where: { id: user.id }, data: { googleId: googleUserId }, ...WITH_PASSWORD });
                }
            }

            // Generate JWT token
            let accessToken = signSession(user);

            return res.status(202).json({
                firstName: user.firstName,
                user_id: user._id,
                surname: user.surname,
                profile: user.profile,
                language: user.language || 'eng',
                faceLoginEnabled: Boolean(user.faceLoginEnabled),
                faceDevice: signFaceDevice(user),
                accessToken
            });
        } else {
            // Create new user with Google authentication
            let userData = await prisma.user.create({ data: {
                firstName: givenName || name.split(' ')[0],
                surname: familyName || name.split(' ').slice(1).join(' ') || '',
                email,
                googleId: googleUserId,
                // No password for Google users
                password: null,
                // Set default values for required fields
                DOB: null,
                gender: 'other',
                language: 'eng',
            } });

            // Create profile for the new user
            let profile = await prisma.profile.create({ data: {
                user: userData.id,
                fullName: name,
                displayName: familyName || name.split(' ')[0],
                profilePic: photo || null
            } });

            if (profile) {
                await connectNewProfile(profile.id);

                // Update user with profile reference
                let updatedUser = await prisma.user.update({ where: { id: userData.id }, data: { profile: profile.id }, ...WITH_PASSWORD });

                if (updatedUser) {
                    let accessToken = signSession(updatedUser);

                    return res.status(201).json({
                        firstName: updatedUser.firstName,
                        user_id: updatedUser._id,
                        surname: updatedUser.surname,
                        profile: updatedUser.profile,
                        language: updatedUser.language || 'eng',
                        accessToken
                    });
                }
            }

            return res.status(500).json({
                message: 'Failed to create user profile'
            });
        }

    } catch (error) {
        console.error('[google] idToken verification FAILED', {
            ms: Date.now() - startedAt,
            message: error && error.message ? error.message : error
        });
        return res.status(500).json({
            message: 'Google authentication failed'
        });
    }
}

exports.deleteAccount = async (req, res, next) => {
    const authUserId = req.profile?.user?._id?.toString()
    if (!authUserId) {
        return res.status(401).json({ message: 'Unauthorized' })
    }

    const userId = authUserId

    try {
        let getUser = await prisma.user.findUnique({ where: { id: userId }, ...WITH_PASSWORD })

        if (getUser) {
            const refusal = await ownerMissing(req, getUser)
            if (refusal) return res.status(400).json(refusal)

            let profileId = getUser.profile || req.profile?._id

            await revokeAllDevices(userId)

            if (profileId) {
                // Deletes the profile, this user row and everything they own.
                await deleteUserData(profileId)
            } else {
                // Raw DELETE: with relationMode "prisma", prisma.user.delete is
                // refused while any row (a profile, a payout) still points at the user.
                await prisma.$executeRaw`DELETE FROM users WHERE id = ${userId}`
            }
            closeOldSockets(req.app?.get('io'), profileId)

            return res.status(200).json({ message: 'Account Deleted Successfully' })
        }

        return res.status(404).json({ message: 'Account not found' })
    } catch (error) {
        console.log(error)
        return res.status(500).json({ message: 'Account Deletion Failed' })
    }
}

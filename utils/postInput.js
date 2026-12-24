// Checks for what the create post / create video screens send. Form posts
// carry every value as text, so a missing picture arrives as '', 'null' or
// 'undefined', and an audience as '1'.

const MAX_URL_LENGTH = 2048
const NOTHING = new Set(['', 'null', 'undefined'])

const isWebUrl = (value) =>
    typeof value === 'string' && value.length <= MAX_URL_LENGTH && /^https?:\/\/[^\s/]+\S*$/i.test(value)

/**
 * A picture or video address from a form: `{ url }` (null when none was sent)
 * or `{ invalid: true }` when it is not a web address.
 */
const readMediaUrl = (value) => {
    if (value === undefined || value === null) return { url: null }
    if (typeof value !== 'string') return { invalid: true }
    const text = value.trim()
    if (NOTHING.has(text.toLowerCase())) return { url: null }
    return isWebUrl(text) ? { url: text } : { invalid: true }
}

/** Gallery as an array of web addresses, or null when it is not one. */
const readGallery = (value) => {
    let gallery = value
    if (typeof gallery === 'string') {
        if (NOTHING.has(gallery.trim().toLowerCase())) return []
        try {
            gallery = JSON.parse(gallery)
        } catch (_) {
            return null
        }
    }
    if (gallery === undefined || gallery === null) return []
    if (!Array.isArray(gallery)) return null
    const urls = gallery.map((url) => (typeof url === 'string' ? url.trim() : url))
    return urls.every(isWebUrl) ? urls : null
}

// 1 = Public, 2 = Connects, 3 = Only Me
const isAudience = (value) =>
    (typeof value === 'number' || typeof value === 'string') && /^[123]$/.test(String(value).trim())

/** Anything that is not 1, 2 or 3 becomes Only Me: never wider than asked. */
const readAudience = (value, fallback = 3) => (isAudience(value) ? Number(value) : fallback)

/** Text from a form field; a caption of only spaces counts as empty. */
const readText = (value) => {
    if (value === undefined || value === null) return ''
    const text = typeof value === 'string' ? value : String(value)
    return text.trim() ? text : ''
}

const isCloudinaryUrl = (value) => {
    if (!isWebUrl(value)) return false
    try {
        const { hostname } = new URL(value)
        return hostname === 'res.cloudinary.com' || hostname.endsWith('.res.cloudinary.com')
    } catch (_) {
        return false
    }
}

module.exports = { isWebUrl, readMediaUrl, readGallery, isAudience, readAudience, readText, isCloudinaryUrl }

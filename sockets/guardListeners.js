// socket.io calls event listeners without a try/catch. A listener that throws
// on a malformed payload would therefore end the whole process, and with it
// the API for everybody, even when an anonymous socket sent it. Every listener
// added after guardListeners(socket) logs its error instead.
const report = (event, error) =>
    console.error(`[socket] "${String(event)}" failed:`, error?.message || error);

// One socket may send this many events; more are dropped until the time is
// over. Normal use stays far below: a walkie-talkie sends about ten a second,
// typing, game moves and mood updates fewer.
const MAX_EVENTS = 1000;
const WINDOW_MS = 10 * 1000;
const LIFECYCLE = new Set(['disconnect', 'disconnecting', 'error']);

function guardListeners(socket, { now = Date.now } = {}) {
    let windowStart = 0;
    let count = 0;
    const tooMany = (event) => {
        if (LIFECYCLE.has(event)) return false;
        if (now() - windowStart > WINDOW_MS) {
            windowStart = now();
            count = 0;
        }
        count += 1;
        if (count === MAX_EVENTS + 1) console.warn('[socket] too many events, dropping some', { profileId: socket.data?.profileId || null });
        return count > MAX_EVENTS;
    };

    const on = socket.on;
    socket.on = function guardedOn(event, listener) {
        const guarded = function (...args) {
            if (tooMany(event)) return undefined;
            try {
                const result = listener.apply(this, args);
                if (typeof result?.then === 'function') result.then(undefined, (error) => report(event, error));
                return result;
            } catch (error) {
                report(event, error);
                return undefined;
            }
        };
        // Node looks at `.listener` too, so off() and once() keep working.
        guarded.listener = listener;
        return on.call(this, event, guarded);
    };
    return socket;
}

module.exports = { guardListeners };

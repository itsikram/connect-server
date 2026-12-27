// socket.io calls event listeners without a try/catch. A listener that throws
// on a malformed payload would therefore end the whole process, and with it
// the API for everybody, even when an anonymous socket sent it. Every listener
// added after guardListeners(socket) logs its error instead.
const report = (event, error) =>
    console.error(`[socket] "${String(event)}" failed:`, error?.message || error);

function guardListeners(socket) {
    const on = socket.on;
    socket.on = function guardedOn(event, listener) {
        const guarded = function (...args) {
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

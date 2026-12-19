// The expression each person is sharing right now, per friend, for the
// emotion_change relay in sockets/messageSocket.js.
//
// Clients only send an expression when it changes, so on its own the relay
// leaves two gaps:
// - a friend who opens the chat a moment later sees nothing until the face
//   changes again. They get the current expression when they join the room;
// - nothing says that sharing ended, so the last expression looked live for
//   as long as the chat stayed open. It is taken away when the sender leaves
//   the chat, goes offline or says so (emotion_stop).
//
// Leaving and reconnecting happen all the time without the person noticing
// (a chat screen re-joins its room, a phone changes network), so both wait a
// moment and are called off when the sender is back in the chat.

const DEFAULT_LEAVE_GRACE_MS = 2000;
const DEFAULT_DISCONNECT_GRACE_MS = 15000;

function createLiveMoods({
  onEnd,
  leaveGraceMs = DEFAULT_LEAVE_GRACE_MS,
  disconnectGraceMs = DEFAULT_DISCONNECT_GRACE_MS,
}) {
  const entries = new Map(); // "from>to" -> { from, to, data, socketId, timer }
  const keyOf = (from, to) => `${from}>${to}`;

  const end = (entry) => {
    const key = keyOf(entry.from, entry.to);
    if (entries.get(key) !== entry) return false;
    if (entry.timer) clearTimeout(entry.timer);
    entries.delete(key);
    onEnd(entry.from, entry.to);
    return true;
  };

  const endAfter = (entry, ms) => {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => end(entry), ms);
    entry.timer.unref?.();
  };

  const ownedBy = (socketId) => [...entries.values()].filter((entry) => entry.socketId === socketId);

  return {
    /** `from` shares `data` with `to`, from this socket. */
    set(from, to, socketId, data) {
      const old = entries.get(keyOf(from, to));
      if (old?.timer) clearTimeout(old.timer);
      entries.set(keyOf(from, to), { from, to, data, socketId, timer: null });
    },
    /** What `from` is sharing with `to` now, or null. */
    get: (from, to) => entries.get(keyOf(from, to))?.data || null,
    /** The sender is in the chat (again): an end that was waiting is called off. */
    joined(from, to, socketId) {
      const entry = entries.get(keyOf(from, to));
      if (!entry?.timer) return;
      clearTimeout(entry.timer);
      entry.timer = null;
      entry.socketId = socketId;
    },
    /** The sender closed the chat on this socket. */
    left(from, to, socketId) {
      const entry = entries.get(keyOf(from, to));
      if (entry && entry.socketId === socketId) endAfter(entry, leaveGraceMs);
    },
    /** The sender's app went to the background: its camera is off. */
    away(socketId) {
      ownedBy(socketId).forEach((entry) => endAfter(entry, leaveGraceMs));
    },
    /** The sender's socket is gone; it may be back in a moment. */
    disconnected(socketId) {
      ownedBy(socketId).forEach((entry) => endAfter(entry, disconnectGraceMs));
    },
    /**
     * The sender stopped sharing from this socket. One whose own socket is gone
     * (stopped while offline) may be ended from the next one. True when that
     * ended something.
     */
    stop(from, to, socketId) {
      const entry = entries.get(keyOf(from, to));
      return entry && (entry.socketId === socketId || entry.timer) ? end(entry) : false;
    },
    get size() {
      return entries.size;
    },
  };
}

module.exports = { createLiveMoods, DEFAULT_LEAVE_GRACE_MS, DEFAULT_DISCONNECT_GRACE_MS };

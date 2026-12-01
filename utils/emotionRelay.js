// Helpers for the emotion_change relay in sockets/messageSocket.js.
//
// Expressions are now detected on the sender's own device, several times a
// second, and every change is relayed to the friend at once. The relay must
// not wait on the database for each one:
// - the sender's connect list is cached for a few seconds (a target that is
//   not in the cached list triggers one fresh lookup, so a new connect is
//   not missed);
// - the profile's "last emotion" is written at most once per interval, with
//   the latest value, after the friend already has the update.

const DEFAULT_CONNECT_TTL_MS = 10000;
// Re-read the list for an unknown target at most this often.
const MISS_RELOAD_MS = 2000;
const MAX_CACHED_PROFILES = 5000;

function createConnectCache({ load, ttlMs = DEFAULT_CONNECT_TTL_MS, now = Date.now }) {
  const entries = new Map(); // profileId -> { at, set, promise }

  const prune = () => {
    if (entries.size <= MAX_CACHED_PROFILES) return;
    const cutoff = now() - ttlMs;
    for (const [key, entry] of entries) {
      if (!entry.promise && entry.at < cutoff) entries.delete(key);
    }
  };

  /**
   * The profile's connect ids as a Set of strings. `mustInclude` lists the
   * targets of this update; one missing from a fresh list forces a reload.
   */
  async function get(profileId, { mustInclude = [] } = {}) {
    const key = String(profileId);
    const entry = entries.get(key);
    if (entry && entry.promise) return entry.promise;
    if (entry && entry.set) {
      const age = now() - entry.at;
      const missing = mustInclude.some((id) => !entry.set.has(String(id)));
      if (age < ttlMs && (!missing || age < MISS_RELOAD_MS)) return entry.set;
    }
    const promise = Promise.resolve()
      .then(() => load(key))
      .then(
        (ids) => {
          const set = new Set((ids || []).map(String));
          entries.set(key, { at: now(), set, promise: null });
          prune();
          return set;
        },
        (error) => {
          entries.delete(key);
          throw error;
        },
      );
    entries.set(key, { at: entry ? entry.at : 0, set: entry ? entry.set : null, promise });
    return promise;
  }

  return {
    get,
    invalidate: (profileId) => entries.delete(String(profileId)),
    get size() {
      return entries.size;
    },
  };
}

const DEFAULT_WRITE_INTERVAL_MS = 3000;

/**
 * Coalesces writes per key: the first is written at once, later ones at most
 * once per `intervalMs`, always with the newest data.
 */
function createThrottledWriter({
  write,
  intervalMs = DEFAULT_WRITE_INTERVAL_MS,
  now = Date.now,
  onError = () => {},
}) {
  const state = new Map(); // key -> { lastAt, timer, data }

  const flush = async (key) => {
    const entry = state.get(key);
    if (!entry) return;
    entry.timer = null;
    const data = entry.data;
    entry.data = null;
    if (!data) return;
    entry.lastAt = now();
    try {
      await write(key, data);
    } catch (error) {
      onError(key, error);
    }
    // Idle keys are dropped once their interval has passed.
    if (!entry.timer && !entry.data) {
      setTimeout(() => {
        const current = state.get(key);
        if (current === entry && !entry.timer && !entry.data) state.delete(key);
      }, intervalMs).unref?.();
    }
  };

  function schedule(key, data) {
    const id = String(key);
    let entry = state.get(id);
    if (!entry) {
      entry = { lastAt: 0, timer: null, data: null };
      state.set(id, entry);
    }
    entry.data = data;
    if (entry.timer) return;
    const wait = Math.max(0, entry.lastAt + intervalMs - now());
    entry.timer = setTimeout(() => flush(id), wait);
    entry.timer.unref?.();
  }

  return {
    schedule,
    get pending() {
      let count = 0;
      for (const entry of state.values()) if (entry.data) count += 1;
      return count;
    },
  };
}

module.exports = { createConnectCache, createThrottledWriter };

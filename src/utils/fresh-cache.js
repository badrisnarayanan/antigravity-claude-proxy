/**
 * A small cache for results that cost a call to Google. A result is reused for
 * `ttlMs` (a failure for `errorTtlMs` only); callers that arrive while one is
 * loading share it; and a caller that asks for a fresh result still waits
 * `minRefreshMs` since the last load, so asking cannot become polling (#435).
 */

/**
 * @param {Object} options
 * @param {number} options.ttlMs - How long a result is reused
 * @param {number} options.minRefreshMs - Shortest time between two loads of a key, even when asked to refresh
 * @param {number} [options.errorTtlMs] - How long a failed result is reused (default minRefreshMs)
 * @param {(value: *) => boolean} [options.isFailure] - Whether a loaded value is a failure
 * @param {() => number} [options.now]
 */
export function createFreshCache({ ttlMs, minRefreshMs, errorTtlMs = minRefreshMs, isFailure = () => false, now = Date.now }) {
    /** @type {Map<string, {at: number, failed: boolean, value?: *, rejection?: {error: *}, pending?: Promise<*>}>} */
    const entries = new Map();

    return {
        /**
         * @param {string} key
         * @param {() => Promise<*>} load
         * @param {{ refresh?: boolean }} [options]
         */
        get(key, load, { refresh = false } = {}) {
            const entry = entries.get(key);
            if (entry?.pending) return entry.pending;
            if (entry) {
                const age = now() - entry.at;
                const reusable = refresh ? age < minRefreshMs : age < (entry.failed ? errorTtlMs : ttlMs);
                if (reusable) return entry.rejection ? Promise.reject(entry.rejection.error) : Promise.resolve(entry.value);
            }
            const fresh = { at: now(), failed: false };
            const pending = Promise.resolve().then(load).then((value) => {
                fresh.value = value;
                fresh.failed = isFailure(value);
                return value;
            }, (error) => {
                // A load that throws is kept like a failed result: it is not repeated at once
                fresh.failed = true;
                fresh.rejection = { error };
                throw error;
            }).finally(() => { fresh.pending = undefined; });
            fresh.pending = pending;
            entries.set(key, fresh);
            return pending;
        },
        clear() {
            entries.clear();
        }
    };
}

/**
 * Queue between the events of an agy turn, which arrive on their own, and the
 * HTTP response that reads them.
 */

export class EventQueue {
    constructor() {
        this.items = [];
        this.waiter = null;
    }

    push(item) {
        if (this.waiter) {
            const wake = this.waiter;
            this.waiter = null;
            wake(item);
        } else {
            this.items.push(item);
        }
    }

    /**
     * The next event; null after `timeoutMs` without one or when `signal` aborts.
     * @param {{ timeoutMs: number, signal?: AbortSignal }} options
     */
    next({ timeoutMs, signal }) {
        if (this.items.length) return Promise.resolve(this.items.shift());
        if (signal?.aborted) return Promise.resolve(null);
        return new Promise((resolve) => {
            const done = (item) => {
                clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                if (this.waiter === done) this.waiter = null;
                resolve(item);
            };
            const onAbort = () => done(null);
            const timer = setTimeout(done, timeoutMs, null);
            signal?.addEventListener('abort', onAbort, { once: true });
            this.waiter = done;
        });
    }
}

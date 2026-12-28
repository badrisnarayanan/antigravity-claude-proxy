/**
 * One agy `session/prompt`. It can outlive several HTTP replies: each tool call
 * ends one, and the request that brings the result continues the same turn.
 */

import { AGY_QUOTA_ATTEMPTS } from './constants.js';
import { EventQueue } from './event-queue.js';

export class Turn {
    constructor(worker, sessionId) {
        this.worker = worker;
        this.sessionId = sessionId;
        this.queue = new EventQueue();
        /** @type {Map<string, {callId: *, name: string}>} Calls waiting for the client, by tool_use id */
        this.waiting = new Map();
        this.settled = false;
        this.contextTokens = 0;
        this.lastFailure = null;
        this.ended = new Promise(resolve => { this.markEnded = resolve; });
    }

    push(event) {
        this.queue.push(event);
    }

    /**
     * A model call agy is retrying. Capacity often returns after a few tries; a
     * refused quota rarely does, so the reply fails instead of waiting.
     */
    noteFailure(failure) {
        this.lastFailure = failure;
        if (failure.attempt >= AGY_QUOTA_ATTEMPTS && /RESOURCE_EXHAUSTED|HTTP 429/.test(failure.detail)) {
            this.push({ type: 'failed', message: failure.detail });
        }
    }

    /** The prompt returned or failed; the last event of the turn. */
    settle(event) {
        if (this.settled) return;
        this.settled = true;
        this.push(event);
        this.markEnded();
    }
}

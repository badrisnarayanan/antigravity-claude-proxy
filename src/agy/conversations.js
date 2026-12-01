/**
 * Which agy session belongs to which request. A conversation is found again by
 * the id of a tool call it waits on, or by the messages it has already seen.
 */

import { logger } from '../utils/logger.js';
import { AGY_TOOL_WAIT_MS } from './constants.js';

const startsWith = (seen, hashes) => seen.every((hash, index) => hashes[index] === hash);

export class Conversation {
    constructor(worker, sessionId) {
        this.worker = worker;
        this.sessionId = sessionId;
        /** The turn waiting for tool results, if any */
        this.turn = null;
        /** tool_use ids the client still has to answer */
        this.pendingIds = new Set();
        this.key = null;
        this.settings = {};
        this.waitTimer = null;
        this.parkedAt = 0;
        /** What the session has seen: the fingerprints of its messages */
        this.seen = [];
        this.systemKey = null;
    }
}

export class Conversations {
    constructor() {
        this.byToolUseId = new Map();
        /** @type {Set<Conversation>} Sessions between turns, with what they have seen */
        this.idle = new Set();
    }

    /** Remember a finished reply, so the next request can continue it. */
    keep(conversation, { key, seen, systemKey }) {
        Object.assign(conversation, { key, seen, systemKey });
        this.idle.add(conversation);
    }

    /** Put back a conversation that was taken but could not be used. */
    restore(conversation) {
        if (!conversation.worker.dead) this.idle.add(conversation);
    }

    /**
     * Take the session that has seen the start of this conversation. Sessions
     * that saw the longest start win; else a session whose first message, system
     * prompt and last reply match, if exactly one does. It is used once.
     * @param {{ systemKey: string, hashes: string[], key: string|null }} state
     * @returns {{ conversation: Conversation, from: number|null }|null}
     *   `from`: messages the session has seen; null when only the last turn is known
     */
    takeContinuation({ systemKey, hashes, key }) {
        let best = null;
        // Sessions that tie have seen exactly the same messages, so either one will do.
        for (const conversation of this.idle) {
            if (conversation.systemKey !== systemKey || conversation.seen.length >= hashes.length) continue;
            if (startsWith(conversation.seen, hashes) && (!best || conversation.seen.length > best.seen.length)) best = conversation;
        }
        if (best) {
            this.idle.delete(best);
            return { conversation: best, from: best.seen.length };
        }

        const same = key ? [...this.idle].filter(conversation => conversation.key === key) : [];
        if (same.length === 1) {
            this.idle.delete(same[0]);
            return { conversation: same[0], from: null };
        }
        if (this.idle.size) {
            logger.debug(`[Agy] No kept session matches this history (${this.idle.size} kept, ${same.length} share its last reply)`);
        }
        return null;
    }

    /** The conversation waiting for any of these tool results. */
    findByToolResults(ids) {
        for (const id of ids) {
            const conversation = this.byToolUseId.get(id);
            if (conversation) return conversation;
        }
        return null;
    }

    /** Keep a turn open while the client runs its tools. */
    park(conversation, turn) {
        conversation.turn = turn;
        conversation.parkedAt = Date.now();
        for (const id of turn.waiting.keys()) {
            conversation.pendingIds.add(id);
            this.byToolUseId.set(id, conversation);
        }
        conversation.waitTimer = setTimeout(() => {
            logger.info('[Agy] No tool result yet; pausing the turn to free its process');
            this.pause(conversation);
        }, AGY_TOOL_WAIT_MS);
        conversation.waitTimer.unref();
    }

    /** Take the parked turn back, or null when it has been paused. */
    unpark(conversation) {
        clearTimeout(conversation.waitTimer);
        const { turn } = conversation;
        conversation.turn = null;
        return turn;
    }

    /** Forget the tool calls of a conversation. */
    settleToolCalls(conversation) {
        for (const id of conversation.pendingIds) this.byToolUseId.delete(id);
        conversation.pendingIds.clear();
    }

    /**
     * Stop a parked turn. The session stays, and the tool results are sent to
     * it as a new message when they arrive.
     */
    async pause(conversation) {
        const turn = this.unpark(conversation);
        if (!turn) return;
        await turn.worker.cancelTurn(turn);
        turn.worker.release(turn);
    }

    /** Pause the turn that has waited longest; false when none is waiting. */
    async pauseOldest() {
        const parked = [...new Set(this.byToolUseId.values())]
            .filter(conversation => conversation.turn)
            .sort((a, b) => a.parkedAt - b.parkedAt)[0];
        if (!parked) return false;
        logger.info('[Agy] All processes are busy; pausing the longest waiting turn');
        await this.pause(parked);
        return true;
    }

    /** Drop everything held on a process that is gone. */
    forgetWorker(worker) {
        for (const conversation of this.idle) {
            if (conversation.worker === worker) this.idle.delete(conversation);
        }
        for (const [id, conversation] of this.byToolUseId) {
            if (conversation.worker !== worker) continue;
            this.unpark(conversation);
            this.byToolUseId.delete(id);
        }
    }

    clear() {
        for (const conversation of this.byToolUseId.values()) clearTimeout(conversation.waitTimer);
        this.byToolUseId.clear();
        this.idle.clear();
    }
}

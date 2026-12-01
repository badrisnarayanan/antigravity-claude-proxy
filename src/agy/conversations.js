/**
 * Which agy session belongs to which request. A conversation is found again by
 * the id of a tool call it waits on, or else by the text of its last reply.
 */

import { logger } from '../utils/logger.js';
import { AGY_TOOL_WAIT_MS } from './constants.js';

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
    }
}

export class Conversations {
    constructor() {
        this.byToolUseId = new Map();
        this.byKey = new Map();
    }

    /** Remember a finished text reply, so the next request can continue it. */
    keep(conversation, key) {
        conversation.key = key;
        this.byKey.set(key, conversation);
    }

    /** Take the conversation a continuation belongs to; it is used once. */
    takeByKey(key) {
        const conversation = key ? this.byKey.get(key) : null;
        if (!conversation) return null;
        this.byKey.delete(key);
        conversation.key = null;
        return conversation;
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
        for (const [key, conversation] of this.byKey) {
            if (conversation.worker === worker) this.byKey.delete(key);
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
        this.byKey.clear();
    }
}

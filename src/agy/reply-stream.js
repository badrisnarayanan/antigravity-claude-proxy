/**
 * Turn the events of an agy turn into one Anthropic reply. The reply ends when
 * the turn does, or earlier with tool calls, which keeps the turn open.
 */

import crypto from 'crypto';
import { STREAM_PING_INTERVAL_MS } from '../constants.js';
import { logger } from '../utils/logger.js';
import { AGY_RESPONSE_TIMEOUT_MS, AGY_TOOL_SETTLE_MS } from './constants.js';
import { AgyError, agyOverloadedError, classifyAgyFailure } from './errors.js';
import { turnErrorText } from './step-log.js';
import { rememberedState } from './prompt-builder.js';
import { resolvedPages } from './search-results.js';

// agy writes its own failure notices as reply text that starts with this sign.
const NOTICE = /^\s*⚠/;
const CODE_FENCE = /^\s*```(?:json)?\s*\n?([\s\S]*?)\n?\s*```\s*$/;

// agy adds a "toolSummary" argument of its own to some calls.
function clientInput(args, tool) {
    if (!Object.hasOwn(args, 'toolSummary') || tool?.input_schema?.properties?.toolSummary) return args;
    const { toolSummary: _summary, ...input } = args;
    return input;
}

function failureOf(turn, message) {
    const retries = turn.lastFailure && turn.lastFailure.detail !== message
        ? ` Last model call error (attempt ${turn.lastFailure.attempt}): ${turn.lastFailure.detail}`
        : '';
    return `${message}${retries}`;
}

export class ReplyStream {
    /**
     * @param {Object} options
     * @param {Object} options.request - The Anthropic request
     * @param {Object} options.plan - From planRequest
     * @param {Map<string,string>} options.realName - Tool alias to client name
     * @param {import('./reply.js').AnthropicReply} options.reply
     * @param {import('./conversations.js').Conversation} options.conversation
     * @param {import('./conversations.js').Conversations} options.conversations
     * @param {AbortSignal} [options.signal]
     */
    constructor(options) {
        Object.assign(this, options);
        this.calls = [];
        this.held = '';
        // JSON output is checked and cleaned as a whole, so it is held back.
        // A web search reply lists the searches before its text, which is known at the end.
        this.holding = this.plan.jsonOutput || this.plan.webSearch;
        this.searches = [];
        this.finished = false;
        this.parked = false;
    }

    async *events(turn) {
        let lastEventAt = Date.now();
        let settleUntil = 0;
        try {
            while (!this.finished) {
                const timeoutMs = this.calls.length
                    ? Math.max(0, settleUntil - Date.now())
                    : Math.min(STREAM_PING_INTERVAL_MS, AGY_RESPONSE_TIMEOUT_MS);
                const event = await turn.queue.next({ timeoutMs, signal: this.signal });
                this.signal?.throwIfAborted();

                if (!event) {
                    if (this.calls.length) {
                        yield* this.#endWithToolCalls(turn);
                    } else if (Date.now() - lastEventAt >= AGY_RESPONSE_TIMEOUT_MS) {
                        throw agyOverloadedError(failureOf(turn, `agy sent nothing for ${Math.round(AGY_RESPONSE_TIMEOUT_MS / 1000)} seconds.`));
                    } else {
                        // Held text must not leave the connection silent.
                        if (this.holding) yield* this.reply.start();
                        yield { type: 'ping' };
                    }
                    continue;
                }

                lastEventAt = Date.now();
                if (event.type === 'thinking') {
                    yield* this.reply.addThinking(event.text);
                } else if (event.type === 'text') {
                    yield* this.#text(turn, event.text);
                } else if (event.type === 'tool_call') {
                    if (this.#acceptCall(turn, event)) settleUntil = Date.now() + AGY_TOOL_SETTLE_MS;
                } else if (event.type === 'search') {
                    const { maxUses } = this.plan.webSearch;
                    if (!maxUses || this.searches.length < maxUses) this.searches.push({ query: event.query });
                } else if (event.type === 'tool_cancelled') {
                    this.calls = this.calls.filter(call => call.id !== event.id);
                } else if (event.type === 'done') {
                    yield* this.#endTurn(turn, event.result || {});
                } else if (event.type === 'failed') {
                    throw classifyAgyFailure(failureOf(turn, event.message));
                }
            }
        } finally {
            // A turn waiting for tool results stays open; every other one ends here.
            if (!this.parked) {
                await turn.worker.cancelTurn(turn);
                turn.worker.release(turn);
            }
        }
    }

    *#text(turn, text) {
        if (this.holding || NOTICE.test(text)) {
            this.holding = true;
            this.held += text;
            return;
        }
        yield* this.reply.addText(text);
        if (this.reply.stopSequence) yield* this.#finish('stop_sequence', turn.contextTokens);
    }

    async *#searchAnswer() {
        const { text, results } = await resolvedPages(this.held, this.plan.webSearch);
        this.held = text;
        yield* this.reply.addWebSearch(this.searches, results);
    }

    *#releaseHeldText() {
        if (!this.held) return;
        const fenced = this.plan.jsonOutput && this.held.match(CODE_FENCE);
        const text = fenced ? fenced[1] : this.held;
        this.held = '';
        yield* this.reply.addText(text);
    }

    /** True when the call goes to the client. */
    #acceptCall(turn, { id, name, args }) {
        const realName = this.realName.get(name);
        if (realName === undefined) {
            logger.warn(`[Agy] The model called a tool this request does not offer: ${name}`);
            turn.worker.peer.answer(id, [{ type: 'text', text: `The tool ${name} is not available now.` }], true);
            return false;
        }
        const tool = this.plan.tools.find(t => t.name === realName);
        this.calls.push({ id, name: realName, input: clientInput(args, tool) });
        return true;
    }

    *#endWithToolCalls(turn) {
        const events = [...this.#releaseHeldText()];
        for (const call of this.calls) {
            const toolUseId = `toolu_agy_${crypto.randomBytes(12).toString('hex')}`;
            turn.waiting.set(toolUseId, { callId: call.id });
            events.push(...this.reply.addToolUse(toolUseId, call.name, call.input));
        }
        // Park before the client can see the call and answer it.
        this.conversations.park(this.conversation, turn);
        this.parked = true;
        yield* events;
        yield* this.#finish('tool_use', turn.contextTokens);
    }

    async *#endTurn(turn, { stopReason }) {
        const errorText = turnErrorText(turn.worker.paths.home, turn.sessionId, turn.stepBefore);
        if (errorText) throw classifyAgyFailure(failureOf(turn, errorText));
        if (stopReason === 'refusal') throw classifyAgyFailure(failureOf(turn, 'RESOURCE_EXHAUSTED: agy refused the turn'));
        if (stopReason === 'cancelled') throw new AgyError(failureOf(turn, 'agy cancelled the turn.'));

        if (this.plan.webSearch && this.searches.length) yield* this.#searchAnswer();
        yield* this.#releaseHeldText();
        if (!this.reply.outputChars) {
            if (turn.lastFailure) throw classifyAgyFailure(failureOf(turn, 'agy returned no reply.'));
            throw agyOverloadedError('agy returned an empty reply.');
        }
        const reason = String(stopReason).startsWith('max_') ? 'max_tokens' : 'end_turn';
        // After a stop sequence agy's history holds more than the client saw.
        if (!this.reply.stopSequence && this.reply.text && !this.plan.webSearch) {
            this.conversations.keep(this.conversation, rememberedState(this.request.system, this.request.messages, this.reply.text));
        }
        yield* this.#finish(reason, turn.contextTokens);
    }

    *#finish(stopReason, contextTokens = 0) {
        this.finished = true;
        const outputTokens = Math.ceil(this.reply.outputChars / 4);
        yield* this.reply.finish({
            stopReason,
            inputTokens: Math.max(contextTokens - outputTokens, this.reply.inputTokens),
            outputTokens
        });
    }
}

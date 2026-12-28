/**
 * Build one Anthropic reply from what agy streams: the SSE events for a
 * streaming client, or the whole message for the others.
 */

import crypto from 'crypto';

/** Rough token count for text agy has not reported usage for. */
export const estimateTokens = (text) => Math.ceil(String(text || '').length / 4);

const IMAGE_TOKENS = 1500;

/** Rough size of a request, for clients that compact on input_tokens. */
export function requestTokens({ system, messages, tools }) {
    let images = 0;
    const text = JSON.stringify([system, messages, tools], (key, value) => {
        if ((key === 'data' || key === 'blob') && typeof value === 'string' && value.length > 1000) {
            images++;
            return '';
        }
        return value;
    });
    return estimateTokens(text) + images * IMAGE_TOKENS;
}

export class AnthropicReply {
    /**
     * @param {{ model: string, includeThinking: boolean, stopSequences?: string[], inputTokens?: number }} options
     *   inputTokens: the estimate sent before agy has reported usage
     */
    constructor({ model, includeThinking, stopSequences = [], inputTokens = 0 }) {
        this.model = model;
        this.inputTokens = inputTokens;
        this.includeThinking = includeThinking;
        this.stopSequences = stopSequences.filter(s => typeof s === 'string' && s);
        this.index = 0;
        this.openType = null;
        this.pendingText = '';
        this.text = '';
        this.outputChars = 0;
        this.hasToolUse = false;
        this.searchCount = 0;
        this.stopSequence = null;
        this.started = false;
    }

    start() {
        if (this.started) return [];
        this.started = true;
        return [{
            type: 'message_start',
            message: {
                id: `msg_${crypto.randomBytes(16).toString('hex')}`,
                type: 'message',
                role: 'assistant',
                content: [],
                model: this.model,
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: this.inputTokens, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
            }
        }];
    }

    #close() {
        if (!this.openType) return [];
        this.openType = null;
        return [{ type: 'content_block_stop', index: this.index++ }];
    }

    #delta(type, emptyBlock, delta) {
        const events = this.start();
        if (this.openType !== type) {
            events.push(...this.#close());
            this.openType = type;
            events.push({ type: 'content_block_start', index: this.index, content_block: emptyBlock });
        }
        events.push({ type: 'content_block_delta', index: this.index, delta });
        return events;
    }

    #writeText(text) {
        if (!text) return [];
        this.text += text;
        this.outputChars += text.length;
        return this.#delta('text', { type: 'text', text: '' }, { type: 'text_delta', text });
    }

    /** Text of the thinking process. Unsigned: only agy could check a signature. */
    addThinking(thinking) {
        if (!thinking || this.stopSequence) return [];
        this.outputChars += thinking.length;
        if (!this.includeThinking) return [];
        // Text held back for a stop sequence goes out first, to keep the order.
        const events = this.#flushText();
        events.push(...this.#delta('thinking', { type: 'thinking', thinking: '' }, { type: 'thinking_delta', thinking }));
        return events;
    }

    /**
     * Reply text. Holds back a tail that could be the start of a stop sequence;
     * once one is found, `stopSequence` is set and nothing more goes out.
     */
    addText(chunk) {
        if (!chunk || this.stopSequence) return [];
        this.pendingText += chunk;

        let found = null;
        for (const sequence of this.stopSequences) {
            const at = this.pendingText.indexOf(sequence);
            if (at >= 0 && (!found || at < found.at)) found = { at, sequence };
        }
        if (found) {
            const before = this.pendingText.slice(0, found.at);
            this.pendingText = '';
            this.stopSequence = found.sequence;
            return this.#writeText(before);
        }

        let keep = 0;
        for (const sequence of this.stopSequences) {
            for (let length = Math.min(sequence.length - 1, this.pendingText.length); length > keep; length--) {
                if (this.pendingText.endsWith(sequence.slice(0, length))) {
                    keep = length;
                    break;
                }
            }
        }
        const ready = this.pendingText.slice(0, this.pendingText.length - keep);
        this.pendingText = this.pendingText.slice(this.pendingText.length - keep);
        return this.#writeText(ready);
    }

    #flushText() {
        const rest = this.pendingText;
        this.pendingText = '';
        return this.#writeText(rest);
    }

    addToolUse(id, name, input) {
        if (this.stopSequence) return [];
        const events = [...this.start(), ...this.#flushText(), ...this.#close()];
        this.hasToolUse = true;
        const json = JSON.stringify(input ?? {});
        this.outputChars += json.length;
        events.push(
            { type: 'content_block_start', index: this.index, content_block: { type: 'tool_use', id, name, input: {} } },
            { type: 'content_block_delta', index: this.index, delta: { type: 'input_json_delta', partial_json: json } },
            { type: 'content_block_stop', index: this.index++ }
        );
        return events;
    }

    /**
     * Web searches agy ran: each as a server tool call. The pages found go in
     * the first result, since agy reports no pages of its own.
     * @param {Array<{ query: string }>} searches
     * @param {Object[]} results
     */
    addWebSearch(searches, results) {
        const events = [...this.start(), ...this.#flushText(), ...this.#close()];
        searches.forEach((search, position) => {
            const id = `srvtoolu_${crypto.randomBytes(12).toString('hex')}`;
            const input = JSON.stringify({ query: search.query });
            this.outputChars += input.length;
            events.push(
                { type: 'content_block_start', index: this.index, content_block: { type: 'server_tool_use', id, name: 'web_search', input: {} } },
                { type: 'content_block_delta', index: this.index, delta: { type: 'input_json_delta', partial_json: input } },
                { type: 'content_block_stop', index: this.index++ },
                {
                    type: 'content_block_start',
                    index: this.index,
                    content_block: { type: 'web_search_tool_result', tool_use_id: id, content: position === 0 ? results : [] }
                },
                { type: 'content_block_stop', index: this.index++ }
            );
            this.searchCount++;
        });
        return events;
    }

    /**
     * @param {{ stopReason?: string, inputTokens: number, outputTokens?: number }} result
     */
    finish({ stopReason, inputTokens, outputTokens }) {
        const events = [...this.start(), ...this.#flushText()];
        // A reply needs at least one block, as the Anthropic API sends.
        if (this.index === 0 && !this.openType) {
            events.push(...this.#delta('text', { type: 'text', text: '' }, { type: 'text_delta', text: '' }));
        }
        events.push(...this.#close());

        let reason = stopReason || 'end_turn';
        if (this.stopSequence) reason = 'stop_sequence';
        else if (this.hasToolUse) reason = 'tool_use';

        events.push({
            type: 'message_delta',
            delta: { stop_reason: reason, stop_sequence: this.stopSequence },
            usage: {
                input_tokens: inputTokens,
                output_tokens: outputTokens || Math.ceil(this.outputChars / 4),
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
                ...(this.searchCount ? { server_tool_use: { web_search_requests: this.searchCount } } : {})
            }
        }, { type: 'message_stop' });
        return events;
    }
}

/**
 * Collect a stream of Anthropic events into the message they describe.
 * @param {AsyncIterable<Object>} events
 */
export async function collectMessage(events) {
    let message = null;
    const blocks = [];
    const toolInputs = new Map();

    for await (const event of events) {
        if (event.type === 'message_start') {
            message = { ...event.message };
        } else if (event.type === 'content_block_start') {
            blocks[event.index] = { ...event.content_block };
        } else if (event.type === 'content_block_delta') {
            const block = blocks[event.index];
            const { delta } = event;
            if (delta.type === 'text_delta') block.text += delta.text;
            else if (delta.type === 'thinking_delta') block.thinking += delta.thinking;
            else if (delta.type === 'input_json_delta') toolInputs.set(event.index, (toolInputs.get(event.index) || '') + delta.partial_json);
        } else if (event.type === 'message_delta') {
            Object.assign(message, event.delta, { usage: event.usage });
        }
    }

    for (const [index, json] of toolInputs) blocks[index].input = JSON.parse(json);
    return { ...message, content: blocks.filter(Boolean) };
}

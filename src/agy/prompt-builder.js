/**
 * Turn Anthropic requests into what agy takes: a system prompt, ACP prompt
 * blocks, and MCP tool results. Also the keys that tell whether a request
 * continues a conversation an agy session already holds.
 */

import crypto from 'crypto';
import { stripBillingHeader } from '../format/billing-header.js';
import { scrubClientIdentity } from '../format/client-identity.js';
import { AGY_TOOL_PREFIX } from './constants.js';
import { aliasFor } from './tool-names.js';

const blocksOf = (message) => {
    const content = message?.content;
    if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
    return Array.isArray(content) ? content.filter(Boolean) : [];
};

const textOf = (blocks) => blocks.filter(b => b.type === 'text').map(b => b.text || '').join('');

// Text of a system prompt as it may be sent to Google (see newSessionPrompt).
const asInstructions = (text) => scrubClientIdentity(stripBillingHeader(text));

// Claude Code also sends system messages among the others.
const promptBlocks = (message) => (message.role === 'system'
    ? blocksOf(message).map(b => (b.type === 'text' ? { ...b, text: asInstructions(b.text) } : b))
    : blocksOf(message));

/** The system prompt as one string, without Claude Code's billing line. */
export function systemText(system) {
    const parts = typeof system === 'string'
        ? [system]
        : (Array.isArray(system) ? system : []).filter(b => b?.type === 'text').map(b => b.text);
    return parts.map(stripBillingHeader).filter(Boolean).join('\n\n');
}

// agy expands a text block that starts with "/" as one of its slash commands.
const noSlashCommand = (text) => (/^\s*\//.test(text) ? `Message:\n${text}` : text);

/** Collects ACP content blocks, merging neighbouring text. */
class PromptParts {
    constructor() {
        this.blocks = [];
    }

    text(text) {
        if (!text) return;
        const last = this.blocks[this.blocks.length - 1];
        if (last?.type === 'text') last.text += `\n${text}`;
        else this.blocks.push({ type: 'text', text });
    }

    attachment(block) {
        this.blocks.push(block);
    }

    done() {
        return this.blocks.map(b => (b.type === 'text' ? { type: 'text', text: noSlashCommand(b.text) } : b));
    }
}

function addImage(parts, source) {
    if (source?.type === 'base64') {
        parts.attachment({ type: 'image', mimeType: source.media_type, data: source.data });
    } else if (source?.url) {
        parts.text(`[Image at ${source.url}]`);
    }
}

function addDocument(parts, block, index) {
    const { source = {}, title } = block;
    const name = title || `document-${index}`;
    if (source.type === 'base64') {
        parts.attachment({
            type: 'resource',
            resource: {
                uri: `file:///attachments/${encodeURIComponent(name)}`,
                mimeType: source.media_type,
                blob: source.data
            }
        });
    } else if (source.type === 'text') {
        parts.text(`<document name="${name}">\n${source.data}\n</document>`);
    } else if (source.type === 'content') {
        addContent(parts, blocksOf(source));
    } else if (source.url) {
        parts.text(`[Document at ${source.url}]`);
    }
}

/**
 * Add Anthropic content blocks. Thinking blocks are left out: their signatures
 * mean nothing to agy.
 */
function addContent(parts, blocks) {
    blocks.forEach((block, index) => {
        switch (block.type) {
            case 'text':
                parts.text(block.text);
                break;
            case 'image':
                addImage(parts, block.source);
                break;
            case 'document':
                addDocument(parts, block, index + 1);
                break;
            case 'tool_use':
            case 'server_tool_use':
                parts.text(`<tool_call id="${block.id}" name="${block.name}">\n${JSON.stringify(block.input ?? {})}\n</tool_call>`);
                break;
            case 'tool_reference':
                // A tool loaded on demand (Claude Code's ToolSearch).
                parts.text(`The tool ${block.tool_name} is loaded now. Call it as ${AGY_TOOL_PREFIX}${aliasFor(block.tool_name)}.`);
                break;
            case 'tool_result':
            case 'web_search_tool_result':
                parts.text(`<tool_result id="${block.tool_use_id}"${block.is_error ? ' is_error="true"' : ''}>`);
                addContent(parts, blocksOf(block));
                parts.text('</tool_result>');
                break;
            default:
                break;
        }
    });
}

/** Index of the last assistant message, or -1. */
export function lastAssistantIndex(messages) {
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'assistant') return i;
    }
    return -1;
}

/** Content blocks the client added after the last assistant message. */
export function newBlocks(messages) {
    return messages.slice(lastAssistantIndex(messages) + 1).flatMap(promptBlocks);
}

/** Prompt for a session that already holds everything before the new messages. */
export function followUpPrompt(messages) {
    const parts = new PromptParts();
    addContent(parts, newBlocks(messages));
    if (parts.blocks.length === 0) parts.text('Continue.');
    return parts.done();
}

/**
 * Prompt for a new session: the system prompt, earlier turns as a transcript,
 * then the new message.
 *
 * The system prompt goes into the message, not agy's own system prompt, and
 * with the calling product's name neutralized: Google answers 429 to requests
 * that carry it as a system instruction (issues #375, #408, #410), as the
 * Cloud Code backend also works around.
 */
export function newSessionPrompt(messages, system) {
    const parts = new PromptParts();
    const instructions = scrubClientIdentity(systemText(system));
    if (instructions) parts.text(`<system-instructions>\n${instructions}\n</system-instructions>`);
    const last = lastAssistantIndex(messages);
    const prefill = last === messages.length - 1 && last >= 0;
    const historyEnd = prefill ? messages.length : last + 1;
    const latest = messages.slice(historyEnd).flatMap(promptBlocks);
    const toolResultsOnly = latest.length > 0 && latest.every(b => b.type === 'tool_result');

    // Tool results belong with their calls, so they stay inside the transcript.
    const history = toolResultsOnly ? messages : messages.slice(0, historyEnd);
    if (history.length > 0) {
        parts.text('This conversation started before this session. Its history so far:\n<conversation_history>');
        for (const message of history) {
            parts.text(`<message role="${message.role}">`);
            addContent(parts, promptBlocks(message));
            parts.text('</message>');
        }
        parts.text('</conversation_history>');
    }

    if (prefill) {
        parts.text('Continue the last assistant message exactly where it stops. Do not repeat what it already says.');
    } else if (toolResultsOnly) {
        parts.text('Continue from the latest tool result. Do not repeat tool calls that already have results.');
    } else {
        if (history.length > 0 || instructions) parts.text('The user\'s new message:');
        addContent(parts, latest);
    }
    if (parts.blocks.length === 0) parts.text('Continue.');
    return parts.done();
}

/** MCP tool result content for the blocks of an Anthropic tool_result. */
export function mcpResultContent(blocks) {
    const content = [];
    for (const block of blocks) {
        if (block.type === 'text') {
            content.push({ type: 'text', text: block.text || '' });
        } else if (block.type === 'image' && block.source?.type === 'base64') {
            content.push({ type: 'image', data: block.source.data, mimeType: block.source.media_type });
        } else {
            const parts = new PromptParts();
            addContent(parts, [block]);
            content.push(...parts.blocks.filter(b => b.type === 'text'));
        }
    }
    return content;
}

/**
 * Split the new blocks of a request into tool results (by tool_use id) and the
 * rest, such as a message the user typed while a tool ran.
 */
export function splitToolResults(messages) {
    const results = new Map();
    const extra = [];
    for (const block of newBlocks(messages)) {
        if (block.type === 'tool_result') {
            results.set(block.tool_use_id, { blocks: blocksOf(block), isError: Boolean(block.is_error) });
        } else {
            extra.push(block);
        }
    }
    return { results, extra };
}

const hash = (...values) => crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex');

const firstUserText = (messages) => textOf(blocksOf(messages.find(m => m.role === 'user'))).trim();

/** Key of a conversation after a plain assistant reply with this text. */
export function textTurnKey(system, messages, assistantText) {
    return hash(systemText(system), firstUserText(messages), String(assistantText).trim());
}

/** Key the next request of that conversation produces, or null for a new one. */
export function continuationKey(system, messages) {
    const last = lastAssistantIndex(messages);
    if (last < 0 || last === messages.length - 1) return null;
    const blocks = blocksOf(messages[last]);
    if (blocks.some(b => b.type === 'tool_use')) return null;
    return textTurnKey(system, messages, textOf(blocks));
}

/**
 * The agy backend: Anthropic requests answered by Google's Antigravity CLI
 * (`agy acp`) on the one account it is signed in to.
 */

import { logger } from '../utils/logger.js';
import { Conversation, Conversations } from './conversations.js';
import { agyInvalidRequest, AgyError } from './errors.js';
import { WorkerPool } from './pool.js';
import {
    catchUpPrompt, continuationState, followUpPrompt, mcpResultContent, newSessionPrompt, splitToolResults
} from './prompt-builder.js';
import { AnthropicReply, collectMessage, requestTokens } from './reply.js';
import { ReplyStream } from './reply-stream.js';
import { closestEffort, modelFor, planRequest } from './request-options.js';
import { lastStepIndex } from './step-log.js';
import { removeBridgeFiles } from './tool-bridge.js';
import { toMcpTools } from './tool-names.js';

const INTERRUPTED_NOTE = 'Your earlier tool call was interrupted while the client was still running it. Its result has arrived now:';
const NEW_TOOLS_NOTE = 'Your tool call finished and new tools were loaded. The call was only paused to add them, so do not repeat it. Its result:';

const conversations = new Conversations();
const pool = new WorkerPool({
    reclaim: () => conversations.pauseOldest(),
    onWorkerGone: worker => conversations.forgetWorker(worker)
});

// Claude Code checks its quota with a one-token request; no model call is needed.
function* quotaCheckReply(request) {
    const reply = new AnthropicReply({ model: request.model, includeThinking: false });
    yield* reply.addText('.');
    yield* reply.finish({ stopReason: 'max_tokens', inputTokens: 1, outputTokens: 1 });
}

function offeredValues(configOptions, id) {
    return (configOptions || []).find(option => option.id === id)?.options?.map(option => option.value) || [];
}

/** Set the session's model and thinking level for this request. */
async function configure(conversation, request, plan) {
    const { worker, sessionId, settings } = conversation;
    const model = modelFor(request.model, worker.models);
    if (model && settings.model !== model) {
        settings.configOptions = await worker.setOption(sessionId, 'model', model);
        settings.model = model;
        settings.effort = null;
    }
    const levels = offeredValues(settings.configOptions, 'thought_level');
    // Some models have no thinking level to set.
    const effort = levels.length ? closestEffort(plan.effort, levels) : null;
    if (effort && settings.effort !== effort) {
        settings.configOptions = await worker.setOption(sessionId, 'thought_level', effort);
        settings.effort = effort;
    }
}

/** The model name a reply reports: the one agy ran, with its thinking level. */
function replyModel({ settings }, requested) {
    const model = settings.model
        || (settings.configOptions || []).find(option => option.id === 'model')?.currentValue;
    return model ? [model, settings.effort].filter(Boolean).join('-') : requested;
}

async function openConversation(signal) {
    const worker = await pool.lease(signal);
    try {
        const { sessionId, configOptions } = await worker.newSession();
        const conversation = new Conversation(worker, sessionId);
        conversation.settings.configOptions = configOptions;
        return conversation;
    } catch (error) {
        pool.unreserve(worker);
        throw error;
    }
}

/**
 * Find where a request belongs: a turn waiting for these tool results, a
 * session that holds the earlier turns, or a new session.
 */
async function route(request, tools, signal) {
    const { messages, system } = request;
    const { results, extra } = splitToolResults(messages);
    const waiting = conversations.findByToolResults(results.keys());

    if (waiting) {
        const turn = conversations.unpark(waiting);
        const alive = Boolean(turn) && !turn.settled && !turn.worker.dead;
        // agy reads new tools only when a turn starts.
        const newTools = alive && tools.list.some(tool => !turn.toolNames.has(tool.name));
        if (alive && !newTools) return { conversation: waiting, turn, results, extra };
        // The turn was paused, ended while it waited, or has to start again.
        if (newTools) await turn.worker.cancelTurn(turn);
        turn?.worker.release(turn);
        conversations.settleToolCalls(waiting);
        if (pool.tryLease(waiting.worker)) {
            const note = newTools ? NEW_TOOLS_NOTE : INTERRUPTED_NOTE;
            return { conversation: waiting, prompt: [{ type: 'text', text: note }, ...followUpPrompt(messages)] };
        }
    } else {
        const found = conversations.takeContinuation(continuationState(system, messages));
        if (found && pool.tryLease(found.conversation.worker)) {
            const prompt = found.from === null ? followUpPrompt(messages) : catchUpPrompt(messages, found.from);
            return { conversation: found.conversation, prompt };
        }
        if (found) conversations.restore(found.conversation);
    }
    const conversation = await openConversation(signal);
    logger.debug(`[Agy] New conversation for ${messages.length} message(s)`);
    return { conversation, prompt: newSessionPrompt(messages, system) };
}

/** Hand the client's tool results to the calls agy is waiting on. */
function answerToolCalls(turn, results, extra) {
    const waiting = [...turn.waiting];
    waiting.forEach(([toolUseId, { callId }], index) => {
        const result = results.get(toolUseId);
        const content = result
            ? mcpResultContent(result.blocks)
            : [{ type: 'text', text: 'The client sent no result for this call.' }];
        // Anything the user or client added goes along with the last result.
        if (index === waiting.length - 1 && extra.length) {
            content.push({ type: 'text', text: 'The client sent this along with the result:' }, ...mcpResultContent(extra));
        }
        if (!content.length) content.push({ type: 'text', text: '' });
        turn.worker.peer.answer(callId, content, result ? result.isError : true);
    });
    turn.waiting.clear();
}

/**
 * A web search request: one new session on the search agent, never kept. agy
 * runs the search; the reply lists it as a server tool call, as Anthropic's API does.
 */
async function* searchReply(request, plan, signal) {
    pool.syncAccount();
    const worker = await pool.lease(signal, 'search');
    let turn;
    let conversation;
    try {
        const { sessionId, configOptions } = await worker.newSession();
        conversation = new Conversation(worker, sessionId);
        conversation.settings.configOptions = configOptions;
        await configure(conversation, request, plan);
        signal?.throwIfAborted();
        const prompt = [...newSessionPrompt(request.messages, request.system), ...plan.instructions.map(text => ({ type: 'text', text }))];
        const stepBefore = lastStepIndex(worker.paths.home, sessionId);
        turn = worker.startTurn(sessionId, prompt);
        turn.stepBefore = stepBefore;
    } catch (error) {
        pool.unreserve(worker);
        throw error;
    }
    const reply = new AnthropicReply({
        model: replyModel(conversation, request.model),
        includeThinking: plan.includeThinking,
        stopSequences: plan.stopSequences,
        inputTokens: requestTokens(request)
    });
    const stream = new ReplyStream({ request, plan, realName: new Map(), reply, conversation, conversations, signal });
    yield* stream.events(turn);
}

/**
 * @param {Object} request - Anthropic Messages request
 * @param {{ signal?: AbortSignal }} [options] - Aborted when the client leaves
 * @yields {Object} Anthropic stream events
 */
export async function* sendMessageStream(request, { signal } = {}) {
    if (!Array.isArray(request.messages) || request.messages.length === 0) {
        throw agyInvalidRequest('messages must be a non-empty array');
    }
    if (request.max_tokens === 1) {
        yield* quotaCheckReply(request);
        return;
    }
    const plan = planRequest(request);
    if (plan.webSearch) {
        yield* searchReply(request, plan, signal);
        return;
    }
    const tools = toMcpTools(plan.tools);
    pool.syncAccount();
    const target = await route(request, tools, signal);
    const { conversation } = target;
    const { worker } = conversation;
    let { turn } = target;

    try {
        signal?.throwIfAborted();
        await worker.setTools(tools);
        if (turn) {
            answerToolCalls(turn, target.results, target.extra);
            conversations.settleToolCalls(conversation);
        } else {
            await configure(conversation, request, plan);
            signal?.throwIfAborted();
            const prompt = [...target.prompt, ...plan.instructions.map(text => ({ type: 'text', text }))];
            const stepBefore = lastStepIndex(worker.paths.home, conversation.sessionId);
            turn = worker.startTurn(conversation.sessionId, prompt);
            turn.stepBefore = stepBefore;
            turn.toolNames = new Set(tools.list.map(tool => tool.name));
        }
    } catch (error) {
        if (turn) {
            conversations.settleToolCalls(conversation);
            await worker.cancelTurn(turn);
            worker.release(turn);
        } else {
            pool.unreserve(worker);
        }
        throw error;
    }

    const reply = new AnthropicReply({
        model: replyModel(conversation, request.model),
        includeThinking: plan.includeThinking,
        stopSequences: plan.stopSequences,
        inputTokens: requestTokens(request)
    });
    const stream = new ReplyStream({
        request, plan, realName: tools.realName, reply, conversation, conversations, signal
    });
    yield* stream.events(turn);
}

/** The whole reply as one message, for requests that do not stream. */
export async function sendMessage(request, options) {
    const message = await collectMessage(sendMessageStream(request, options));
    if (request.output_config?.format && message.stop_reason === 'end_turn') {
        const text = message.content.filter(block => block.type === 'text').map(block => block.text).join('');
        try {
            JSON.parse(text);
        } catch {
            throw new AgyError('agy did not return the JSON the request asked for');
        }
    }
    return message;
}

/** Close agy processes: idle ones now, busy ones when their reply is done. */
export function retire() {
    for (const conversation of new Set(conversations.byToolUseId.values())) {
        conversations.pause(conversation).catch(error => logger.warn(`[Agy] Could not pause a turn: ${error.message}`));
    }
    pool.retireAll();
}

export function shutdown() {
    conversations.clear();
    pool.closeAll();
    removeBridgeFiles();
}

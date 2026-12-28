/**
 * What an Anthropic request asks for, in agy's terms. agy has no settings for
 * max_tokens, temperature, top_p or top_k, so those are not passed on.
 */

import { config } from '../config.js';
import { isWebSearchTool } from '../format/web-search.js';
import { logger } from '../utils/logger.js';
import { AGY_DEFAULT_EFFORT, AGY_EFFORTS } from './constants.js';
import { agyInvalidRequest } from './errors.js';
import { pickDefaultModel, withoutLevel } from './models.js';

// Upper bounds of Claude Code's thinking budgets for each of agy's levels.
const BUDGET_LEVELS = [[4000, 'low'], [12000, 'medium'], [24000, 'high']];

// A thinking level at the end of a Claude id, as `agy models` lists them.
const CLAUDE_LEVEL = /-(low|medium|high|xhigh)$/;

// Claude Code marks a long context window in the model name, as in "model[1m]".
const withoutContextTag = (model) => String(model || '').replace(/\[[^\]]*\]$/, '');

/** The thinking level for a request: its own wish first, then the setting. */
export function effortFor(request) {
    const model = withoutContextTag(request.model);
    const named = /^(gemini|claude)-/.test(model) && model.match(/-(low|medium|high|xhigh)$/);
    if (named) return named[1];

    const effort = request.output_config?.effort;
    if (effort === 'max') return 'xhigh';
    if (AGY_EFFORTS.includes(effort)) return effort;

    const { type, budget_tokens: budget } = request.thinking || {};
    if (type === 'disabled') return 'low';
    if (budget > 0) return BUDGET_LEVELS.find(([limit]) => budget <= limit)?.[1] || 'xhigh';

    const configured = config.agy?.effort;
    return AGY_EFFORTS.includes(configured) ? configured : AGY_DEFAULT_EFFORT;
}

/** The nearest level a model offers, preferring a lower one. */
export function closestEffort(wanted, offered) {
    if (!offered?.length || offered.includes(wanted)) return wanted;
    const rank = AGY_EFFORTS.indexOf(wanted);
    const lower = AGY_EFFORTS.slice(0, rank).reverse().find(level => offered.includes(level));
    return lower || AGY_EFFORTS.slice(rank + 1).find(level => offered.includes(level)) || offered[0];
}

/**
 * The agy model for a request. A model of the agy account picked by name (for
 * example with /model) is used. A Claude id with its thinking level, as
 * /v1/models lists it (claude-opus-5-5-high), names the account's Claude model.
 * Plain Claude names, which Claude Code sends without any setting, and unknown
 * ones go to the default model.
 * @param {string} requested
 * @param {string[]} offered - Model values of the agy account
 * @returns {string|null} null leaves agy's own default
 */
export function modelFor(requested, offered) {
    const name = withoutContextTag(requested);
    if (!name.startsWith('claude-')) {
        if (offered.includes(name)) return name;
        if (offered.includes(withoutLevel(name))) return withoutLevel(name);
        if (name.startsWith('gemini-')) logger.warn(`[Agy] The agy account does not offer ${name}; using the default model`);
        return pickDefaultModel(offered);
    }
    const level = name.match(CLAUDE_LEVEL);
    if (level) {
        const model = name.slice(0, -level[0].length);
        if (offered.includes(model)) return model;
        logger.warn(`[Agy] The agy account does not offer ${name}; using the default model`);
    }
    return pickDefaultModel(offered);
}

const forcedTool = (choice) => (choice?.type === 'tool' ? choice.name : null);

/** Names of the on-demand tools the conversation has loaded. */
function loadedToolNames(messages) {
    const names = new Set();
    const visit = (content) => {
        if (!Array.isArray(content)) return;
        for (const block of content) {
            if (block?.type === 'tool_reference') names.add(block.tool_name);
            else if (block?.type === 'tool_result') visit(block.content);
        }
    };
    for (const message of messages || []) visit(message.content);
    return names;
}

/** What the search agent is told about the request's search limits. */
function searchInstructions({ allowed_domains: allowed, blocked_domains: blocked, max_uses: maxUses }) {
    const lines = ['Search the web for what the user asks, then answer from the results. Name the pages you used as markdown links.'];
    if (allowed?.length) lines.push(`Use only pages from these domains: ${allowed.join(', ')}.`);
    if (blocked?.length) lines.push(`Do not use pages from these domains: ${blocked.join(', ')}.`);
    if (maxUses > 0) lines.push(`Search at most ${maxUses} time(s).`);
    return lines;
}

/** Client tools to offer, and what the prompt has to say about using them. */
function toolPlan({ tools, tool_choice: choice, messages }) {
    // As with Anthropic's API, a deferred tool is offered once it is referenced.
    const loaded = loadedToolNames(messages);
    const all = (Array.isArray(tools) ? tools : [])
        .filter(tool => !tool?.defer_loading || loaded.has(tool.name) || forcedTool(choice) === tool.name);
    const choiceType = typeof choice === 'string' ? choice : choice?.type;
    // Server tools (web_search and the like) run inside Anthropic's API.
    const client = all.filter(tool => tool?.input_schema && !isWebSearchTool(tool));
    const search = all.find(isWebSearchTool);

    if (choiceType === 'none') return { tools: [], instructions: [] };
    if (search && (client.length === 0 || forcedTool(choice) === (search.name || 'web_search'))) {
        if (config.agy?.webSearch === false) {
            throw agyInvalidRequest('Web search is switched off for the agy backend (agy.webSearch). Switch with "acc backend cloudcode" to search the web.');
        }
        return {
            tools: [],
            instructions: searchInstructions(search),
            webSearch: { allowed: search.allowed_domains || [], blocked: search.blocked_domains || [], maxUses: search.max_uses || 0 }
        };
    }
    if (client.length < all.length) {
        logger.debug('[Agy] Leaving out server tools, which agy cannot run');
    }

    const name = forcedTool(choice);
    if (name) {
        const only = client.filter(tool => tool.name === name);
        if (!only.length) throw agyInvalidRequest(`tool_choice names a tool that is not in tools: ${name}`);
        return { tools: only, instructions: [`In this reply you must call the tool ${name}.`] };
    }
    const instructions = choiceType === 'any' && client.length ? ['In this reply you must call at least one tool.'] : [];
    return { tools: client, instructions };
}

/** The JSON schema the reply has to follow, or null. */
function outputSchema(request) {
    const format = request.output_config?.format;
    if (!format) return null;
    if (format.type !== 'json_schema' || !format.schema) {
        throw agyInvalidRequest('output_config.format must be a json_schema with a schema');
    }
    return format.schema;
}

export function planRequest(request) {
    const { tools, instructions, webSearch = false } = toolPlan(request);
    const schema = outputSchema(request);
    if (schema) {
        instructions.push(`Reply with only a JSON value that matches this JSON Schema, with no code fence and no other text:\n${JSON.stringify(schema)}`);
    }
    const stopSequences = [...(request.stop_sequences || []), ...(config.extraStopSequences || [])];
    return {
        tools,
        instructions,
        webSearch,
        jsonOutput: Boolean(schema),
        stopSequences: [...new Set(stopSequences)],
        includeThinking: Boolean(request.thinking) && request.thinking.type !== 'disabled',
        effort: effortFor(request)
    };
}

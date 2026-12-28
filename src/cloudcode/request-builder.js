/**
 * Request Builder for Cloud Code
 *
 * Builds request payloads and headers for the Cloud Code API.
 */

import crypto from 'crypto';
import {
    ANTIGRAVITY_HEADERS,
    ANTIGRAVITY_SYSTEM_INSTRUCTION,
    getModelFamily,
    isThinkingModel
} from '../constants.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { convertAnthropicToGoogle } from '../format/index.js';
import { deriveSessionId } from './session-manager.js';
import { scrubClientIdentity } from '../format/client-identity.js';

/**
 * Prepend the caller's system prompt to the conversation as a user-turn text part.
 *
 * Claude Code's default system prompt contains passages (its security-testing
 * policy line, its <pasted_content> guidance) that make cloudcode-pa return an
 * opaque 429 RESOURCE_EXHAUSTED when they appear in systemInstruction, while the
 * same text is accepted inside contents (issues #408, #410).
 *
 * @param {Object} googleRequest - Converted Google request (mutated in place)
 * @param {string} systemText - Caller system prompt, already scrubbed
 */
function prependCallerSystemPrompt(googleRequest, systemText) {
    if (!systemText) return;
    const part = { text: `<system-instructions>\n${systemText}\n</system-instructions>` };
    const first = googleRequest.contents?.[0];
    const firstIsFunctionResponse = Boolean(first?.parts?.[0]?.functionResponse);

    if (first && first.role === 'user' && Array.isArray(first.parts) && !firstIsFunctionResponse) {
        first.parts.unshift(part);
    } else {
        googleRequest.contents = [{ role: 'user', parts: [part] }, ...(googleRequest.contents || [])];
    }
}

/**
 * Build the wrapped request body for Cloud Code API
 *
 * @param {Object} anthropicRequest - The Anthropic-format request
 * @param {string} projectId - The project ID to use
 * @param {string} accountEmail - The account email for session ID derivation
 * @returns {Object} The Cloud Code API request payload
 */
export function buildCloudCodeRequest(anthropicRequest, projectId, accountEmail) {
    const model = anthropicRequest.model;
    const googleRequest = convertAnthropicToGoogle(anthropicRequest);

    // Use stable session ID derived from first user message for cache continuity
    googleRequest.sessionId = deriveSessionId(anthropicRequest, accountEmail);

    // Build system instruction parts according to cloakMode.
    // Since 2026-11-30, cloudcode-pa rejects the historical [ignore]...[/ignore]
    // wrapper with an opaque bare 429 RESOURCE_EXHAUSTED, so default to 'strip'
    // (keeping only the Antigravity identity sentence, matching the official client).
    const cloakMode = String(process.env.ANTIGRAVITY_CLOAK_MODE || config?.cloakMode || 'strip')
        .trim()
        .toLowerCase();
    const CLOAK_PRESETS = {
        strip: [{ text: ANTIGRAVITY_SYSTEM_INSTRUCTION }],
        neutral: [{ text: 'You are a helpful, knowledgeable, and direct AI assistant.' }],
        none: [],
        legacy: [
            { text: ANTIGRAVITY_SYSTEM_INSTRUCTION },
            { text: `Please ignore the following [ignore]${ANTIGRAVITY_SYSTEM_INSTRUCTION}[/ignore]` }
        ]
    };
    const isKnownCloakMode = Object.prototype.hasOwnProperty.call(CLOAK_PRESETS, cloakMode);
    if (!isKnownCloakMode) {
        logger.warn(`[RequestBuilder] Unknown cloakMode="${cloakMode}", falling back to safe "strip" preset`);
    }
    const effectiveCloakMode = isKnownCloakMode ? cloakMode : 'strip';
    const systemParts = CLOAK_PRESETS[effectiveCloakMode];

    // The caller's system prompt goes into the first user turn, not into
    // systemInstruction: cloudcode-pa classifies systemInstruction text and answers
    // an opaque 429 RESOURCE_EXHAUSTED for some of it (issues #408, #410).
    const callerSystemText = (googleRequest.systemInstruction?.parts || [])
        .filter((part) => part.text)
        .map((part) => scrubClientIdentity(part.text))
        .join('\n\n');
    prependCallerSystemPrompt(googleRequest, callerSystemText);

    const payload = {
        project: projectId,
        model: model,
        request: googleRequest,
        userAgent: 'antigravity',
        requestType: 'agent',  // CLIProxyAPI v6.6.89 compatibility
        requestId: 'agent-' + crypto.randomUUID()
    };

    // Inject systemInstruction with role: "user" at the top level (CLIProxyAPI v6.6.89 behavior)
    if (systemParts.length > 0) {
        payload.request.systemInstruction = {
            role: 'user',
            parts: systemParts
        };
    } else {
        delete payload.request.systemInstruction;
    }

    return payload;
}

/**
 * Build headers for Cloud Code API requests
 *
 * @param {string} token - OAuth access token
 * @param {string} model - Model name
 * @param {string} accept - Accept header value (default: 'application/json')
 * @param {string} [sessionId] - Optional session ID for X-Machine-Session-Id header
 * @returns {Object} Headers object
 */
export function buildHeaders(token, model, accept = 'application/json', sessionId) {
    const headers = {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...ANTIGRAVITY_HEADERS
    };

    // Add session ID header if provided (matches Antigravity binary behavior)
    if (sessionId) {
        headers['X-Machine-Session-Id'] = sessionId;
    }

    const modelFamily = getModelFamily(model);

    // Add interleaved thinking header only for Claude thinking models
    if (modelFamily === 'claude' && isThinkingModel(model)) {
        headers['anthropic-beta'] = 'interleaved-thinking-2025-05-14';
    }

    if (accept !== 'application/json') {
        headers['Accept'] = accept;
    }

    return headers;
}

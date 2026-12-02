/**
 * Errors of the agy backend. Each carries the Anthropic error type and HTTP
 * status the client should see, so the server does not guess them from text.
 */

import { AntigravityError } from '../errors.js';

export class AgyError extends AntigravityError {
    /**
     * @param {string} message
     * @param {{ code?: string, errorType?: string, statusCode?: number }} [options]
     */
    constructor(message, { code = 'AGY_ERROR', errorType = 'api_error', statusCode = 500 } = {}) {
        super(message, code, false);
        this.name = 'AgyError';
        this.anthropic = { errorType, statusCode };
    }
}

// Setup problems answer 400, so Claude Code shows them at once instead of retrying.
const setupError = (message, code) => new AgyError(message, { code, errorType: 'invalid_request_error', statusCode: 400 });

const INSTALL_COMMAND = process.platform === 'win32'
    ? 'irm https://antigravity.google/cli/install.ps1 | iex'
    : 'curl -fsSL https://antigravity.google/cli/install.sh | bash';

export function agyNotInstalledError(detail) {
    return setupError(
        `The agy backend needs Google's Antigravity CLI (agy), which was not found${detail ? ` (${detail})` : ''}. `
        + `Install it with: ${INSTALL_COMMAND} `
        + '(other systems: https://antigravity.google/docs/cli), or set AGY_BIN to its path. Then sign in with: acc agy login. '
        + 'Or switch back with: acc backend cloudcode.',
        'AGY_NOT_INSTALLED'
    );
}

export function agyNotSignedInError() {
    return setupError(
        'The agy backend is not signed in. Sign in with "acc agy login" (or on the dashboard\'s Accounts page), '
        + 'or switch back with "acc backend cloudcode".',
        'AGY_NOT_SIGNED_IN'
    );
}

export function agyInvalidRequest(message) {
    return setupError(message, 'AGY_INVALID_REQUEST');
}

/** Google had no capacity, or agy stayed silent for too long: worth retrying later. */
export function agyOverloadedError(message) {
    return new AgyError(message, { code: 'AGY_OVERLOADED', errorType: 'overloaded_error', statusCode: 529 });
}

// agy's errors carry trace ids, response headers and the raw body after the
// message, and stray protobuf bytes before it.
function readableFailure(text) {
    return String(text || 'unknown error')
        .split(/\s*(?:Sherlog:|TraceID:|Headers:|HTTP \d{3} [A-Z]|\{\s*"error")/)[0]
        .replace(/^[^A-Za-z]*[A-Z]?(?=RESOURCE_EXHAUSTED|UNAVAILABLE)/, '')
        .trim()
        .slice(0, 400);
}

/**
 * Turn the text of an agy failure (an ACP error or a log line) into an error.
 * @param {string} text
 */
export function classifyAgyFailure(text) {
    const message = readableFailure(text);
    if (/disabled in this account for violation of Terms of Service/i.test(message)) {
        return setupError(
            'Google disabled Antigravity for this account for a Terms of Service violation. Appeal to Google, or switch back with "acc backend cloudcode".',
            'AGY_ACCOUNT_DISABLED'
        );
    }
    if (/VALIDATION_REQUIRED|verify your account/i.test(message)) {
        return setupError(`Google asks you to verify this account before it can be used: ${message}`, 'AGY_VERIFICATION_REQUIRED');
    }
    if (/authentication required|not logged in|please sign in|UNAUTHENTICATED|\b401\b/i.test(message)) return agyNotSignedInError();
    if (/RESOURCE_EXHAUSTED|quota|\b429\b/i.test(message)) {
        return setupError(
            'RESOURCE_EXHAUSTED: Google refused the request with 429. Check the quota with "acc agy status"; '
            + `if some is left, wait a moment or Google is refusing this request. ${message}`,
            'AGY_QUOTA'
        );
    }
    if (/no capacity|UNAVAILABLE|\b503\b|overloaded/i.test(message)) {
        return agyOverloadedError(`Google has no capacity for this model right now: ${message}`);
    }
    if (/context (window|length)|too (long|many tokens)|exceeds the maximum number of tokens/i.test(message)) {
        return setupError(`prompt is too long: ${message}`, 'AGY_PROMPT_TOO_LONG');
    }
    return new AgyError(`agy failed: ${message}`);
}

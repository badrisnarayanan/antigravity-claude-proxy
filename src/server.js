/**
 * Express Server - Anthropic-compatible API
 * Proxies to Google Cloud Code via Antigravity
 * Supports multi-account load balancing
 */

import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import { sendMessage, sendMessageStream, listModels, retrieveModel, getModelQuotas, isValidModel, getAvailableModelIds } from './cloudcode/index.js';
import { resolveModelAlias } from './cloudcode/model-resolver.js';
import { addModelEffortAliases, resolveModelEffort } from './cloudcode/model-effort.js';
import { createAccountQuotaReporter } from './cloudcode/quota-summary.js';
import { createFreshCache } from './utils/fresh-cache.js';
import { mountWebUI } from './webui/index.js';
import { createRequestGuard, isAdminPath, safeEqual, toList } from './utils/request-guard.js';
import { config } from './config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import { forceRefresh } from './auth/token-extractor.js';
import { REQUEST_BODY_LIMIT, BUILTIN_MODEL_MAPPINGS, STREAM_HEADER_GRACE_MS, STREAM_PING_INTERVAL_MS } from './constants.js';
import { ClientDisconnectedError } from './errors.js';
import { firstEvent, writeEvents } from './utils/stream-response.js';
import { AccountManager } from './account-manager/index.js';
import { refreshAccountQuota, ModelCatalogRefresher } from './account-manager/model-catalog.js';
import { isBanned, BANNED_REASON } from './account-manager/rate-limits.js';
import { isBanError } from './cloudcode/rate-limit-state.js';
import { clearAllSignatureCaches } from './format/signature-cache.js';
import { geminiOutputSchema, assertGeminiStructuredResponse } from './format/structured-output.js';
import { assertToolSchemaDepth } from './format/schema-sanitizer.js';
import { getBackend, onBackendLeft, overrideBackend, backendArgument, BACKENDS } from './backend.js';
import * as agyBackend from './agy/index.js';
import { getStatus as getAgyStatus, listModels as listAgyModels } from './agy/account.js';
import { routeWebSearchModel } from './format/web-search.js';
import { formatDuration } from './utils/helpers.js';
import { logger } from './utils/logger.js';
import usageStats from './modules/usage-stats.js';

// Parse fallback flag directly from command line args to avoid circular dependency
const args = process.argv.slice(2);
const FALLBACK_ENABLED = args.includes('--fallback') || process.env.FALLBACK === 'true';

// Parse --strategy flag (format: --strategy=sticky or --strategy sticky)
let STRATEGY_OVERRIDE = null;
for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--strategy=')) {
        STRATEGY_OVERRIDE = args[i].split('=')[1];
    } else if (args[i] === '--strategy' && args[i + 1]) {
        STRATEGY_OVERRIDE = args[i + 1];
    }
}

const BACKEND_FLAG = backendArgument(args);
if (BACKEND_FLAG !== null) {
    if (BACKENDS.includes(BACKEND_FLAG)) overrideBackend(BACKEND_FLAG);
    else logger.warn(`[Startup] Unknown backend "${BACKEND_FLAG}". Valid options: ${BACKENDS.join(', ')}.`);
}
onBackendLeft(previous => {
    if (previous === 'agy') agyBackend.retire();
});
process.once('exit', () => agyBackend.shutdown());

const app = express();

// Disable x-powered-by header for security
app.disable('x-powered-by');

// Initialize account manager (will be fully initialized on first request or startup)
export const accountManager = new AccountManager();

// Per-account 5-hour and weekly quota for GET /v1/account-quotas (Google is asked once per 15 min per account; ?refresh=true once per minute)
const accountQuotaReporter = createAccountQuotaReporter({ accountManager });

// /v1/account-quotas lists account emails. With an API key set, the /v1 key
// check protects it. Without one, the /v1 API is open to every machine and web
// page, so the endpoint gets the same protection as /account-limits instead:
// the request guard, then the WebUI password when one is set.
const accountQuotasGuard = createRequestGuard({ getConfig: () => config, logger, isProtected: () => true });
function guardAccountQuotasWithoutApiKey(req, res, next) {
    if (config.apiKey) return next();
    accountQuotasGuard(req, res, () => {
        const password = config.webuiPassword;
        const provided = req.headers['x-webui-password'] || req.query?.password;
        if (password && !safeEqual(String(provided ?? ''), password)) {
            return res.status(401).json({
                status: 'error',
                error: 'Unauthorized: set an API key, or send the WebUI password'
            });
        }
        next();
    });
}

// Keeps each account's model list (quota.models) filled without the dashboard (#420)
const modelCatalog = new ModelCatalogRefresher(accountManager, {
    intervalMs: config.modelCatalogRefreshMs ?? 30 * 60 * 1000,
    // The agy backend leaves the account pool alone.
    isActive: () => getBackend() === 'cloudcode'
});

// Track initialization status
let isInitialized = false;
let initPromise = null;

/**
 * Ensure account manager is initialized (with race condition protection)
 */
async function ensureInitialized() {
    if (isInitialized) return;

    // If initialization is already in progress, wait for it
    if (initPromise) return initPromise;

    initPromise = (async () => {
        try {
            await accountManager.initialize(STRATEGY_OVERRIDE);
            isInitialized = true;
            const status = accountManager.getStatus();
            logger.success(`[Server] Account pool initialized: ${status.summary}`);
            // Load each account's model list in the background (#420)
            modelCatalog.start();
        } catch (error) {
            initPromise = null; // Allow retry on failure
            logger.error('[Server] Failed to initialize account manager:', error.message);
            throw error;
        }
    })();

    return initPromise;
}

/**
 * Initialize the account pool at startup (instead of on the first request),
 * which also starts the background model-list refresh. Never throws.
 */
export function warmUp() {
    // The agy backend uses its own account, not the pool.
    if (getBackend() === 'agy') return;
    ensureInitialized().catch(err => {
        logger.debug(`[Server] Startup initialization deferred: ${err.message}`);
    });
}

// Middleware
// Block DNS rebinding, cross-origin browser requests and (without a WebUI
// password) access from other machines on the WebUI and admin endpoints.
// The /v1 API is not touched by the guard.
app.use(createRequestGuard({ getConfig: () => config, logger }));

// CORS: the /v1 API stays open as before. The WebUI and admin endpoints only
// allow origins listed in config.corsOrigins / CORS_ORIGINS; the WebUI is
// served from this server, so it never needs CORS itself.
const openCors = cors();
const adminCors = cors({
    origin: (origin, callback) => {
        const allowed = [...toList(config.corsOrigins), ...toList(process.env.CORS_ORIGINS)]
            .map(o => o.replace(/\/+$/, '').toLowerCase());
        callback(null, Boolean(origin) && allowed.includes(origin.toLowerCase()));
    }
});
app.use((req, res, next) => (isAdminPath(req.path) ? adminCors : openCors)(req, res, next));

// CORS is off unless origins are listed in config.corsOrigins / CORS_ORIGINS.
// The WebUI is served from this server, so it never needs CORS.
app.use(cors({
    origin: (origin, callback) => {
        const allowed = [...toList(config.corsOrigins), ...toList(process.env.CORS_ORIGINS)]
            .map(o => o.replace(/\/+$/, '').toLowerCase());
        callback(null, Boolean(origin) && allowed.includes(origin.toLowerCase()));
    }
}));
app.use(express.json({ limit: REQUEST_BODY_LIMIT }));
// Express 5 leaves req.body undefined when no body was parsed (Express 4 set {}).
// Keep the old behavior so handlers can destructure req.body safely.
app.use((req, res, next) => {
    if (req.body === undefined) req.body = {};
    next();
});

// API Key authentication middleware for /v1/* endpoints
app.use('/v1', (req, res, next) => {
    // Skip validation if apiKey is not configured
    if (!config.apiKey) {
        return next();
    }

    const authHeader = req.headers['authorization'];
    const xApiKey = req.headers['x-api-key'];

    let providedKey = '';
    if (authHeader && authHeader.startsWith('Bearer ')) {
        providedKey = authHeader.substring(7);
    } else if (xApiKey) {
        providedKey = xApiKey;
    }

    if (!providedKey || !safeEqual(providedKey, String(config.apiKey))) {
        logger.warn(`[API] Unauthorized request from ${req.ip}, invalid API key`);
        return res.status(401).json({
            type: 'error',
            error: {
                type: 'authentication_error',
                message: 'Invalid or missing API key'
            }
        });
    }

    next();
});

usageStats.setupMiddleware(app);

/**
 * Silent handler for Claude Code CLI root POST requests
 * Claude Code sends heartbeat/event requests to POST / which we don't need
 * Using app.use instead of app.post for earlier middleware interception
 */
app.use((req, res, next) => {
    if (req.method === 'POST' && req.path === '/api/event_logging/batch') {
        return res.status(200).json({ status: 'ok' });
    }
    if (req.method === 'POST' && req.path === '/') {
        return res.status(200).json({ status: 'ok' });
    }
    next();
});

// Mount WebUI (optional web interface for account management)
mountWebUI(app, __dirname, accountManager);

/**
 * Parse error message to extract error type, status code, and user-friendly message
 */
export function parseError(error) {
    let errorType = 'api_error';
    let statusCode = 500;
    let errorMessage = error.message;

    if (error.anthropic) {
        // The agy backend says itself what the client should see.
        return { ...error.anthropic, errorMessage };
    }

    if (error.message.startsWith('Network error:')) {
        // Couldn't reach Google at all (#384). Not a quota problem, so don't say it is.
        errorType = 'api_error';
        statusCode = 503;
    } else if (error.message.startsWith('AUTH_NETWORK_ERROR:')) {
        // The token refresh before the request couldn't reach Google (#384)
        errorType = 'api_error';
        statusCode = 503;
        const detail = error.message.slice('AUTH_NETWORK_ERROR:'.length).trim();
        errorMessage = `Network error: could not reach Google to refresh the account token (${detail}). Check your internet connection or proxy settings.`;
    } else if (error.message.includes('401') || error.message.includes('UNAUTHENTICATED')) {
        errorType = 'authentication_error';
        statusCode = 401;
        errorMessage = 'Authentication failed. Make sure Antigravity is running with a valid token.';
    } else if (error.message.includes('429') || error.message.includes('RESOURCE_EXHAUSTED') || error.message.includes('QUOTA_EXHAUSTED')) {
        errorType = 'invalid_request_error';  // Use invalid_request_error to force client to purge/stop
        statusCode = 400;  // Use 400 to ensure client does not retry (429 and 529 trigger retries)

        // Try to extract the quota reset time from the error
        const resetMatch = error.message.match(/quota will reset after ([\dh\dm\ds]+)/i);
        // Try to extract model from our error format "Rate limited on <model>" or JSON format
        const modelMatch = error.message.match(/Rate limited on ([^.]+)\./) || error.message.match(/"model":\s*"([^"]+)"/);
        const model = modelMatch ? modelMatch[1] : 'the model';

        if (resetMatch) {
            errorMessage = `RESOURCE_EXHAUSTED: You have exhausted your capacity on ${model}. Quota will reset after ${resetMatch[1]}.`;
        } else {
            errorMessage = `RESOURCE_EXHAUSTED: You have exhausted your capacity on ${model}. Please wait for your quota to reset.`;
        }
    } else if (error.message.includes('invalid_request_error') || error.message.includes('INVALID_ARGUMENT')) {
        errorType = 'invalid_request_error';
        statusCode = 400;
        const msgMatch = error.message.match(/"message":"([^"]+)"/);
        if (msgMatch) errorMessage = msgMatch[1];
    } else if (error.message.includes('All endpoints failed')) {
        errorType = 'api_error';
        statusCode = 503;
        errorMessage = 'Unable to connect to Claude API. Check that Antigravity is running.';
    } else if (error.message.includes('PERMISSION_DENIED')) {
        errorType = 'permission_error';
        statusCode = 403;
    }

    return { errorType, statusCode, errorMessage };
}

// Request logging middleware
app.use((req, res, next) => {
    const start = Date.now();

    res.on('finish', () => {
        const duration = Date.now() - start;
        const status = res.statusCode;
        const logMsg = `[${req.method}] ${req.originalUrl} ${status} (${duration}ms)`;

        // Skip standard logging for event logging batch unless in debug mode
        if (req.originalUrl === '/api/event_logging/batch' || req.originalUrl.startsWith('/v1/messages/count_tokens') || req.originalUrl.startsWith('/.well-known/')) {
            if (logger.isDebugEnabled) {
                logger.debug(logMsg);
            }
        } else {
            // Colorize status code
            if (status >= 500) {
                logger.error(logMsg);
            } else if (status >= 400) {
                logger.warn(logMsg);
            } else {
                logger.info(logMsg);
            }
        }
    });

    next();
});

/**
 * Silent handler for Claude Code CLI root POST requests
 * Claude Code sends heartbeat/event requests to POST / which we don't need
 */
app.post('/', (req, res) => {
    res.status(200).json({ status: 'ok' });
});

/**
 * Test endpoint - Clear all signature caches (in-memory + persisted store)
 * Used for testing cold cache scenarios in cross-model tests
 */
app.post('/test/clear-signature-cache', (req, res) => {
    clearAllSignatureCaches();
    logger.debug('[Test] Cleared all signature caches and removed persisted store');
    res.json({ success: true, message: 'All signature caches cleared' });
});

// Quotas shown by /health: reused for 5 minutes, and a ?refresh=true waits 60 s since the last read
const HEALTH_QUOTA_TTL_MS = 5 * 60 * 1000;
const HEALTH_QUOTA_REFRESH_MIN_MS = 60 * 1000;
const healthQuotas = createFreshCache({
    ttlMs: HEALTH_QUOTA_TTL_MS,
    minRefreshMs: HEALTH_QUOTA_REFRESH_MIN_MS,
    isFailure: result => result.error !== undefined
});

/** One account's model quotas as /health lists them, or its error */
async function loadHealthQuotas(account) {
    try {
        const token = await accountManager.getTokenForAccount(account);
        const projectId = account.subscription?.projectId || null;
        const quotas = await getModelQuotas(token, projectId);

        // Format quotas for readability
        const models = {};
        for (const [modelId, info] of Object.entries(quotas)) {
            models[modelId] = {
                remaining: info.remainingFraction !== null ? `${Math.round(info.remainingFraction * 100)}%` : 'N/A',
                remainingFraction: info.remainingFraction,
                resetTime: info.resetTime || null
            };
        }
        return { models };
    } catch (error) {
        // Google refused with its ToS ban message: mark the account, as a chat request would
        if (isBanError(error)) {
            accountManager.markInvalid(account.email, BANNED_REASON);
            return { error: BANNED_REASON };
        }
        return { error: error.message };
    }
}

/**
 * Health check endpoint - Detailed status
 * Returns status of all accounts including rate limits and model quotas
 */
app.get('/health', async (req, res) => {
    try {
        if (getBackend() === 'agy') {
            const agy = await getAgyStatus();
            const ready = agy.installed && agy.signedIn !== false;
            return res.status(ready ? 200 : 503).json({
                status: ready ? 'ok' : 'error',
                backend: 'agy',
                timestamp: new Date().toISOString(),
                agy
            });
        }

        await ensureInitialized();
        const start = Date.now();

        const status = accountManager.getStatus();
        const allAccounts = accountManager.getAllAccounts();

        const forceRefresh = req.query.refresh === 'true';

        // Fetch quotas for each account in parallel to get detailed model info
        const accountDetails = await Promise.allSettled(
            allAccounts.map(async (account) => {
                const activeModelLimits = Object.entries(account.modelRateLimits || {})
                    .filter(([_, limit]) => limit.isRateLimited && limit.resetTime > Date.now());
                const isRateLimited = activeModelLimits.length > 0;
                const soonestReset = activeModelLimits.length > 0
                    ? Math.min(...activeModelLimits.map(([_, l]) => l.resetTime))
                    : null;

                const baseInfo = {
                    email: account.email,
                    lastUsed: account.lastUsed ? new Date(account.lastUsed).toISOString() : null,
                    modelRateLimits: account.modelRateLimits || {},
                    rateLimitCooldownRemaining: soonestReset ? Math.max(0, soonestReset - Date.now()) : 0
                };

                // Skip invalid accounts for quota check
                if (account.isInvalid) {
                    return {
                        ...baseInfo,
                        status: isBanned(account) ? 'banned' : 'invalid',
                        error: account.invalidReason,
                        models: {}
                    };
                }

                // A disabled account is left alone: no token refresh, no quota call
                if (account.enabled === false) {
                    return { ...baseInfo, status: 'disabled', models: {} };
                }

                // Quotas cost Google calls, so a monitor probing /health reuses them (#435)
                const quotaResult = await healthQuotas.get(account.email, () => loadHealthQuotas(account), { refresh: forceRefresh });
                if (quotaResult.error !== undefined) {
                    return {
                        ...baseInfo,
                        status: 'error',
                        error: quotaResult.error,
                        models: {}
                    };
                }
                return {
                    ...baseInfo,
                    status: isRateLimited ? 'rate-limited' : 'ok',
                    models: quotaResult.models
                };
            })
        );

        const detailedAccounts = accountDetails.map((result, index) => {
            if (result.status === 'fulfilled') {
                return result.value;
            } else {
                const acc = allAccounts[index];
                return {
                    email: acc.email,
                    status: 'error',
                    error: result.reason?.message || 'Unknown error',
                    modelRateLimits: acc.modelRateLimits || {}
                };
            }
        });

        res.json({
            status: 'ok',
            timestamp: new Date().toISOString(),
            latencyMs: Date.now() - start,
            summary: status.summary,
            counts: {
                total: status.total,
                available: status.available,
                rateLimited: status.rateLimited,
                invalid: status.invalid
            },
            accounts: detailedAccounts
        });

    } catch (error) {
        logger.error('[API] Health check failed:', error);
        res.status(503).json({
            status: 'error',
            error: error.message,
            timestamp: new Date().toISOString()
        });
    }
});

/**
 * Account limits endpoint - fetch quota/limits for all accounts × all models
 * Returns a table showing remaining quota and reset time for each combination
 * Use ?format=table for ASCII table output, default is JSON
 */
app.get('/account-limits', async (req, res) => {
    try {
        // The agy backend leaves the account pool alone.
        if (getBackend() === 'agy') {
            if (req.query.format === 'table') {
                res.setHeader('Content-Type', 'text/plain; charset=utf-8');
                return res.send('The agy backend uses one account: see its quota with "acc agy status". Account limits apply to the Cloud Code backend.');
            }
            return res.json({
                backend: 'agy',
                timestamp: new Date().toLocaleString(),
                totalAccounts: 0,
                models: [],
                modelConfig: config.modelMapping || {},
                accounts: [],
                ...(req.query.includeHistory === 'true' ? { history: usageStats.getHistory() } : {})
            });
        }

        await ensureInitialized();
        const allAccounts = accountManager.getAllAccounts();
        const format = req.query.format || 'json';
        const includeHistory = req.query.includeHistory === 'true';

        const results = await Promise.allSettled(
            allAccounts.map(async (account) => {
                // Skip invalid accounts (a saved ToS ban shows as banned, so the
                // dashboard offers Appeal, and Refresh to clear it once lifted)
                if (account.isInvalid) {
                    return {
                        email: account.email,
                        status: isBanned(account) ? 'banned' : 'invalid',
                        error: account.invalidReason,
                        models: {}
                    };
                }

                // A disabled account is left alone: no token refresh, no quota call
                if (account.enabled === false) {
                    return { email: account.email, status: 'disabled', models: {} };
                }

                const r = await refreshAccountQuota(accountManager, account);
                if (r.status === 'ok') {
                    return {
                        email: account.email,
                        status: 'ok',
                        subscription: account.subscription,
                        models: r.quotas
                    };
                }
                return {
                    email: account.email,
                    status: r.status,
                    error: r.error,
                    subscription: account.subscription || { tier: 'unknown', projectId: null },
                    models: {}
                };
            })
        );

        const accountLimits = results.map((result, index) => {
            if (result.status === 'fulfilled') {
                return result.value;
            } else {
                return {
                    email: allAccounts[index].email,
                    status: 'error',
                    error: result.reason?.message || 'Unknown error',
                    models: {}
                };
            }
        });

        // Collect all unique model IDs
        const allModelIds = new Set();
        for (const account of accountLimits) {
            for (const modelId of Object.keys(account.models || {})) {
                allModelIds.add(modelId);
            }
        }

        const sortedModels = Array.from(allModelIds).sort();

        if (format === 'table') {
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');

            const lines = [];
            const timestamp = new Date().toLocaleString();
            lines.push(`Account Limits (${timestamp})`);

            const status = accountManager.getStatus();
            lines.push(`Accounts: ${status.total} total, ${status.available} available, ${status.rateLimited} rate-limited, ${status.invalid} invalid`);
            lines.push('');

            // Table 1: Account status
            const accColWidth = 25;
            const statusColWidth = 15;
            const lastUsedColWidth = 25;
            const resetColWidth = 25;

            let accHeader = 'Account'.padEnd(accColWidth) + 'Status'.padEnd(statusColWidth) + 'Last Used'.padEnd(lastUsedColWidth) + 'Quota Reset';
            lines.push(accHeader);
            lines.push('─'.repeat(accColWidth + statusColWidth + lastUsedColWidth + resetColWidth));

            for (const acc of status.accounts) {
                const shortEmail = acc.email.split('@')[0].slice(0, 22);
                const lastUsed = acc.lastUsed ? new Date(acc.lastUsed).toLocaleString() : 'never';

                const accLimit = accountLimits.find(a => a.email === acc.email);
                let accStatus;
                if (acc.isInvalid) {
                    accStatus = 'invalid';
                } else if (accLimit?.status === 'disabled') {
                    accStatus = 'disabled';
                } else if (accLimit?.status === 'error') {
                    accStatus = 'error';
                } else {
                    // Count exhausted models (0% or null remaining)
                    const models = accLimit?.models || {};
                    const modelCount = Object.keys(models).length;
                    const exhaustedCount = Object.values(models).filter(
                        q => q.remainingFraction === 0 || q.remainingFraction === null
                    ).length;

                    if (exhaustedCount === 0) {
                        accStatus = 'ok';
                    } else {
                        accStatus = `(${exhaustedCount}/${modelCount}) limited`;
                    }
                }

                const claudeModel = sortedModels.find(m => m.includes('claude'));
                const quota = claudeModel && accLimit?.models?.[claudeModel];
                const resetTime = quota?.resetTime
                    ? new Date(quota.resetTime).toLocaleString()
                    : '-';

                let row = shortEmail.padEnd(accColWidth) + accStatus.padEnd(statusColWidth) + lastUsed.padEnd(lastUsedColWidth) + resetTime;

                // Add error on next line if present
                if (accLimit?.error) {
                    lines.push(row);
                    lines.push('  └─ ' + accLimit.error);
                } else {
                    lines.push(row);
                }
            }
            lines.push('');

            // Calculate column widths - need more space for reset time info
            const modelColWidth = Math.max(28, ...sortedModels.map(m => m.length)) + 2;
            const accountColWidth = 30;

            // Header row
            let header = 'Model'.padEnd(modelColWidth);
            for (const acc of accountLimits) {
                const shortEmail = acc.email.split('@')[0].slice(0, 26);
                header += shortEmail.padEnd(accountColWidth);
            }
            lines.push(header);
            lines.push('─'.repeat(modelColWidth + accountLimits.length * accountColWidth));

            // Data rows
            for (const modelId of sortedModels) {
                let row = modelId.padEnd(modelColWidth);
                for (const acc of accountLimits) {
                    const quota = acc.models?.[modelId];
                    let cell;
                    if (acc.status !== 'ok' && acc.status !== 'rate-limited') {
                        cell = `[${acc.status}]`;
                    } else if (!quota) {
                        cell = '-';
                    } else if (quota.remainingFraction === 0 || quota.remainingFraction === null) {
                        // Show reset time for exhausted models
                        if (quota.resetTime) {
                            const resetMs = new Date(quota.resetTime).getTime() - Date.now();
                            if (resetMs > 0) {
                                cell = `0% (wait ${formatDuration(resetMs)})`;
                            } else {
                                cell = '0% (resetting...)';
                            }
                        } else {
                            cell = '0% (exhausted)';
                        }
                    } else {
                        const pct = Math.round(quota.remainingFraction * 100);
                        cell = `${pct}%`;
                    }
                    row += cell.padEnd(accountColWidth);
                }
                lines.push(row);
            }

            return res.send(lines.join('\n'));
        }

        const accountStatus = accountManager.getStatus();
        const accountMetadataMap = new Map(
            accountStatus.accounts.map(a => [a.email, a])
        );

        const responseData = {
            timestamp: new Date().toLocaleString(),
            totalAccounts: allAccounts.length,
            models: sortedModels,
            modelConfig: config.modelMapping || {},
            globalQuotaThreshold: config.globalQuotaThreshold || 0,
            accounts: accountLimits.map(acc => {
                // Merge quota data with account metadata
                const metadata = accountMetadataMap.get(acc.email) || {};
                return {
                    email: acc.email,
                    status: acc.status,
                    error: acc.error || null,
                    // Include metadata from AccountManager (WebUI needs these)
                    source: metadata.source || 'unknown',
                    enabled: metadata.enabled !== false,
                    projectId: metadata.projectId || null,
                    isInvalid: metadata.isInvalid || false,
                    invalidReason: metadata.invalidReason || null,
                    verifyUrl: metadata.verifyUrl || null,
                    lastUsed: metadata.lastUsed || null,
                    modelRateLimits: metadata.modelRateLimits || {},
                    // Quota threshold settings
                    quotaThreshold: metadata.quotaThreshold,
                    modelQuotaThresholds: metadata.modelQuotaThresholds || {},
                    // Subscription data (new)
                    subscription: acc.subscription || metadata.subscription || { tier: 'unknown', projectId: null },
                    // Quota limits
                    limits: Object.fromEntries(
                        sortedModels.map(modelId => {
                            const quota = acc.models?.[modelId];
                            if (!quota) {
                                return [modelId, null];
                            }
                            return [modelId, {
                                remaining: quota.remainingFraction !== null
                                    ? `${Math.round(quota.remainingFraction * 100)}%`
                                    : 'N/A',
                                remainingFraction: quota.remainingFraction,
                                resetTime: quota.resetTime || null
                            }];
                        })
                    )
                };
            })
        };

        // Optionally include usage history (for dashboard performance optimization)
        if (includeHistory) {
            responseData.history = usageStats.getHistory();
        }

        res.json(responseData);
    } catch (error) {
        res.status(500).json({
            status: 'error',
            error: error.message
        });
    }
});

/**
 * Force token refresh endpoint
 */
app.post('/refresh-token', async (req, res) => {
    try {
        await ensureInitialized();
        // Clear all caches
        accountManager.clearTokenCache();
        accountManager.clearProjectCache();
        // Force refresh default token
        const token = await forceRefresh();
        res.json({
            status: 'ok',
            message: 'Token caches cleared and refreshed',
            tokenPrefix: token.substring(0, 10) + '...'
        });
    } catch (error) {
        res.status(500).json({
            status: 'error',
            error: error.message
        });
    }
});

/**
 * List models endpoint (OpenAI-compatible format)
 */
app.get('/v1/models', async (req, res) => {
    try {
        if (getBackend() === 'agy') return res.json(await listAgyModels());

        await ensureInitialized();
        const { account } = accountManager.selectAccount();
        if (!account) {
            return res.status(503).json({
                type: 'error',
                error: {
                    type: 'api_error',
                    message: 'No accounts available'
                }
            });
        }
        const token = await accountManager.getTokenForAccount(account);
        const models = await listModels(token);
        res.json(addModelEffortAliases(models));
    } catch (error) {
        logger.error('[API] Error listing models:', error);
        res.status(error.anthropic?.statusCode || 500).json({
            type: 'error',
            error: {
                type: error.anthropic?.errorType || 'api_error',
                message: error.message
            }
        });
    }
});

/**
 * Retrieve one model (Anthropic Models API format), so clients can read its
 * context window (max_input_tokens) and output cap (max_tokens) (#430).
 */
app.get('/v1/models/:modelId', async (req, res) => {
    const notFound = () => res.status(404).json({
        type: 'error',
        error: {
            type: 'not_found_error',
            message: `model: ${req.params.modelId}`
        }
    });
    try {
        if (getBackend() === 'agy') {
            const model = (await listAgyModels()).data.find(m => m.id === req.params.modelId);
            return model ? res.json(model) : notFound();
        }

        await ensureInitialized();
        const { account } = accountManager.selectAccount();
        if (!account) {
            return res.status(503).json({
                type: 'error',
                error: {
                    type: 'api_error',
                    message: 'No accounts available'
                }
            });
        }
        const token = await accountManager.getTokenForAccount(account);
        const model = await retrieveModel(token, req.params.modelId);
        return model ? res.json(model) : notFound();
    } catch (error) {
        logger.error('[API] Error retrieving model:', error);
        res.status(error.anthropic?.statusCode || 500).json({
            type: 'error',
            error: {
                type: error.anthropic?.errorType || 'api_error',
                message: error.message
            }
        });
    }
});

/**
 * Account quotas endpoint - the 5-hour and weekly window of each quota group
 * for every account. Under /v1, so the API key protects it; with no API key
 * set, the WebUI request guard protects it. Each account's result is cached
 * for 60 s, and Google is asked about an account at most every 15 minutes
 * (?refresh=true: every minute); one account's failure does not fail the reply.
 */
const noPoolQuotas = () => ({ backend: 'agy', fetchedAt: new Date().toISOString(), accounts: [] });

app.get('/v1/account-quotas', guardAccountQuotasWithoutApiKey, async (req, res) => {
    try {
        if (getBackend() === 'agy') return res.json(noPoolQuotas());
        await ensureInitialized();
        res.json(await accountQuotaReporter.getAccountQuotas({ refresh: req.query.refresh === 'true' }));
    } catch (error) {
        logger.error('[API] Error fetching account quotas:', error);
        res.status(500).json({
            type: 'error',
            error: {
                type: 'api_error',
                message: error.message
            }
        });
    }
});

/**
 * Same data for the WebUI dashboard (#390). Under /api, so the WebUI password and
 * request guard protect it, and the dashboard works whether or not an API key is set.
 */
app.get('/api/account-quotas', async (req, res) => {
    try {
        if (getBackend() === 'agy') return res.json({ status: 'ok', ...noPoolQuotas() });
        await ensureInitialized();
        res.json({ status: 'ok', ...(await accountQuotaReporter.getAccountQuotas({ refresh: req.query.refresh === 'true' })) });
    } catch (error) {
        logger.error('[WebUI] Error fetching account quotas:', error);
        res.status(500).json({ status: 'error', error: error.message });
    }
});

/**
 * Count tokens endpoint - Anthropic Messages API compatible
 * Uses local tokenization with official tokenizers (@anthropic-ai/tokenizer for Claude, @lenml/tokenizer-gemini for Gemini)
 */
app.post('/v1/messages/count_tokens', (req, res) => {
    res.status(501).json({
        type: 'error',
        error: {
            type: 'not_implemented',
            message: 'Token counting is not implemented. Use /v1/messages with max_tokens or configure your client to skip token counting.'
        }
    });
});

/**
 * Cloud Code only: resolve the requested model against what the accounts offer
 * and make sure an account can serve it.
 * @returns {Promise<string>} The model id to request
 */
async function resolvePoolModel(model, { tools, tool_choice, effort }) {
    let requestedModel = model;
    const { account: validationAccount } = accountManager.selectAccount();
    let validationToken = null;
    let validationProjectId = null;
    let availableModels = null;
    if (validationAccount) {
        validationToken = await accountManager.getTokenForAccount(validationAccount);
        validationProjectId = validationAccount.subscription?.projectId || null;
        availableModels = await getAvailableModelIds(validationToken, validationProjectId);
    }

    // Resolve effort within the requested family before generic alias fallback.
    const effortModel = resolveModelEffort(requestedModel, effort,
        id => availableModels?.has(id) || accountManager.anyAccountOffers(id));
    if (effortModel !== requestedModel) {
        logger.info(`[Server] Resolved effort model ${requestedModel} -> ${effortModel}`);
        requestedModel = effortModel;
    } else {
        // Resolve client aliases (claude-sonnet-5, claude-opus-5-5[1m], ...) and
        // retired ids against the models the account offers right now, falling
        // back to the static table only when the live list is unavailable.
        const resolved = resolveModelAlias(requestedModel, availableModels, BUILTIN_MODEL_MAPPINGS);
        if (resolved.model !== requestedModel) {
            const how = resolved.source === 'live' ? 'live catalog' : resolved.source === 'static' ? 'built-in table' : 'exact';
            logger.info(`[Server] Resolved model ${requestedModel} -> ${resolved.model} (${how})`);
            requestedModel = resolved.model;
        }
    }

    // Google Search grounding only works on Gemini models: a request that
    // only asks for a web search (Claude Code's WebSearch tool) runs on a
    // Gemini model when another model was picked.
    const searchModel = routeWebSearchModel(requestedModel, { tools, tool_choice }, availableModels);
    if (searchModel !== requestedModel) {
        logger.info(`[Server] Web search request: running on ${searchModel} instead of ${requestedModel}`);
        requestedModel = searchModel;
    }

    const modelId = requestedModel;

    if (validationAccount) {
        // The validation cache holds one account's model list, and tiers differ:
        // a model any account offers is valid, and routing then picks an
        // account that has it (#420).
        const valid = accountManager.anyAccountOffers(modelId)
            || await isValidModel(modelId, validationToken, validationProjectId);

        if (!valid) {
            throw new Error(`invalid_request_error: Invalid model: ${modelId}. Use /v1/models to see available models.`);
        }
    }

    // Optimistic Retry: If ALL accounts are rate-limited for this model, reset them to force a fresh check.
    // If we have some available accounts, we try them first.
    if (accountManager.isAllRateLimited(modelId)) {
        logger.warn(`[Server] All accounts rate-limited for ${modelId}. Resetting state for optimistic retry.`);
        accountManager.resetAllRateLimits();
    }

    return modelId;
}

/**
 * Main messages endpoint - Anthropic Messages API compatible
 */

/**
 * Anthropic-compatible Messages API
 * POST /v1/messages
 */
app.post('/v1/messages', async (req, res) => {
    try {
        // Fixed for the whole reply, so switching does not affect running ones
        const backend = getBackend();
        // Ensure account manager is initialized
        if (backend === 'cloudcode') await ensureInitialized();

        const {
            model,
            messages,
            stream,
            system,
            max_tokens,
            tools,
            tool_choice,
            thinking,
            top_p,
            top_k,
            temperature,
            stop_sequences,
            output_config
        } = req.body;

        // Resolve model mapping if configured
        let requestedModel = model || 'claude-3-5-sonnet-20241022';
        const modelMapping = config.modelMapping || {};
        if (modelMapping[requestedModel] && modelMapping[requestedModel].mapping) {
            const targetModel = modelMapping[requestedModel].mapping;
            logger.info(`[Server] Mapping model ${requestedModel} -> ${targetModel}`);
            requestedModel = targetModel;
        }

        const modelId = backend === 'agy'
            ? requestedModel
            : await resolvePoolModel(requestedModel, { tools, tool_choice, effort: output_config?.effort });

        if (!messages || !Array.isArray(messages)) {
            return res.status(400).json({
                type: 'error',
                error: {
                    type: 'invalid_request_error',
                    message: 'messages is required and must be an array'
                }
            });
        }

        // Filter out "count" requests (often automated background checks)
        if (messages.length === 1 && messages[0].content === 'count') {
            return res.json({});
        }

        const request = {
            model: modelId,
            messages,
            max_tokens: max_tokens || 4096,
            stream,
            system,
            tools,
            tool_choice,
            thinking,
            top_p,
            top_k,
            temperature,
            stop_sequences,
            output_config
        };

        // Reject unsupported output formats before making a backend request.
        if (backend === 'cloudcode') {
            geminiOutputSchema(request);
            assertToolSchemaDepth(request.tools);
        }
        logger.info(`[API] Request for model: ${request.model}, stream: ${!!stream}`);

        // Debug: Log message structure to diagnose tool_use/tool_result ordering
        if (logger.isDebugEnabled) {
            logger.debug('[API] Message structure:');
            messages.forEach((msg, i) => {
                const contentTypes = Array.isArray(msg.content)
                    ? msg.content.map(c => c.type || 'text').join(', ')
                    : (typeof msg.content === 'string' ? 'text' : 'unknown');
                logger.debug(`  [${i}] ${msg.role}: ${contentTypes}`);
            });
        }

        if (stream) {
            // Handle streaming response. Headers wait for the first upstream
            // event so an immediate failure (429, 503, 400) keeps its HTTP
            // status; a slow first event gets headers and pings instead (see
            // utils/stream-response.js).
            const started = Date.now();
            const clientGone = new AbortController();
            const onClose = () => {
                if (!res.writableFinished) clientGone.abort(new ClientDisconnectedError());
            };
            res.on('close', onClose);
            let slowStart = false;

            try {
                const generator = backend === 'agy'
                    ? agyBackend.sendMessageStream(request, { signal: clientGone.signal })
                    : sendMessageStream(request, accountManager, FALLBACK_ENABLED, { signal: clientGone.signal });
                const firstResult = await firstEvent(res, generator, {
                    graceMs: STREAM_HEADER_GRACE_MS,
                    pingMs: STREAM_PING_INTERVAL_MS,
                    onSlowStart: () => {
                        slowStart = true;
                        logger.info(`[API] No upstream event for ${modelId} after ${STREAM_HEADER_GRACE_MS}ms; sending headers and pings`);
                    }
                });
                if (slowStart) logger.info(`[API] First upstream event for ${modelId} after ${Date.now() - started}ms`);

                // agy answers every Claude model name with its own model
                const answeredBy = backend === 'agy' && firstResult.value?.message?.model;
                usageStats.track(answeredBy || modelId);
                await writeEvents(res, generator, firstResult);

            } catch (error) {
                if (clientGone.signal.aborted) {
                    logger.info(`[API] Client disconnected from ${modelId} stream after ${Date.now() - started}ms; upstream request cancelled`);
                    return;
                }

                // If we haven't sent headers yet, we can send a proper error status
                if (!res.headersSent) {
                    logger.error('[API] Initial stream error:', error);
                    const { errorType, statusCode, errorMessage } = parseError(error);
                    
                    return res.status(statusCode).json({
                        type: 'error',
                        error: {
                            type: errorType,
                            message: errorMessage
                        }
                    });
                }
                
                // Headers already sent: mid-stream error, or an error after a
                // slow start. Report it as an SSE error event.
                logger.error('[API] Mid-stream error:', error);
                const { errorType, errorMessage } = parseError(error);

                res.write(`event: error\ndata: ${JSON.stringify({
                    type: 'error',
                    error: { type: errorType, message: errorMessage }
                })}\n\n`);
                res.end();
            } finally {
                res.off('close', onClose);
            }

        } else if (backend === 'agy') {
            const clientGone = new AbortController();
            res.on('close', () => {
                if (!res.writableFinished) clientGone.abort(new ClientDisconnectedError());
            });
            const response = await agyBackend.sendMessage(request, { signal: clientGone.signal });
            usageStats.track(response.model);
            res.json(response);
        } else {
            const response = await sendMessage(request, accountManager, FALLBACK_ENABLED);
            assertGeminiStructuredResponse(request, response);
            usageStats.track(response?.model || modelId);
            res.json(response);
        }

    } catch (error) {
        logger.error('[API] Error:', error);

        let { errorType, statusCode, errorMessage } = parseError(error);

        // For auth errors, try to refresh token
        if (errorType === 'authentication_error') {
            logger.warn('[API] Token might be expired, attempting refresh...');
            try {
                accountManager.clearProjectCache();
                accountManager.clearTokenCache();
                await forceRefresh();
                errorMessage = 'Token was expired and has been refreshed. Please retry your request.';
            } catch (refreshError) {
                logger.warn(`[API] Token refresh failed: ${refreshError.message}`);
                errorMessage = 'Could not refresh token. Make sure Antigravity is running.';
            }
        }

        logger.warn(`[API] Returning error response: ${statusCode} ${errorType} - ${errorMessage}`);

        // Check if headers have already been sent (for streaming that failed mid-way)
        if (res.headersSent) {
            logger.warn('[API] Headers already sent, writing error as SSE event');
            res.write(`event: error\ndata: ${JSON.stringify({
                type: 'error',
                error: { type: errorType, message: errorMessage }
            })}\n\n`);
            res.end();
        } else {
            res.status(statusCode).json({
                type: 'error',
                error: {
                    type: errorType,
                    message: errorMessage
                }
            });
        }
    }
});

/**
 * Catch-all for unsupported endpoints
 */
usageStats.setupRoutes(app);

app.use((req, res) => {
    if (logger.isDebugEnabled) {
        logger.debug(`[API] 404 Not Found: ${req.method} ${req.originalUrl}`);
    }
    res.status(404).json({
        type: 'error',
        error: {
            type: 'not_found_error',
            message: `Endpoint ${req.method} ${req.originalUrl} not found`
        }
    });
});

export default app;

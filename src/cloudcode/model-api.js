/**
 * Model API for Cloud Code
 *
 * Handles model listing and quota retrieval from the Cloud Code API.
 */

import {
    ANTIGRAVITY_ENDPOINT_FALLBACKS,
    ANTIGRAVITY_HEADERS,
    LOAD_CODE_ASSIST_ENDPOINTS,
    LOAD_CODE_ASSIST_HEADERS,
    CLIENT_METADATA,
    getModelFamily,
    MODEL_VALIDATION_CACHE_TTL_MS
} from '../constants.js';
import { logger } from '../utils/logger.js';
import { throttledFetch } from '../utils/helpers.js';
import { recordModels } from './model-registry.js';
import { fetchQuotaSummary, mapQuotaSummary } from './quota-summary.js';
import { isAccountBanned, isBanError } from './rate-limit-state.js';

// Model validation cache
const modelCache = {
    validModels: new Set(),
    lastFetched: 0,
    fetchPromise: null  // Prevents concurrent fetches
};

/**
 * Check if a model is supported (Claude or Gemini, by name or backend provider)
 * @param {string} modelId - Model ID to check
 * @returns {boolean} True if model is supported
 */
function isSupportedModel(modelId) {
    const family = getModelFamily(modelId);
    return family === 'claude' || family === 'gemini';
}

/**
 * Whether a model id is an old Gemini generation (version below 3.5),
 * hidden from the /v1/models listing in favor of the current line. Claude
 * ids aren't versioned this way and are unaffected.
 * @param {string} modelId
 * @returns {boolean}
 */
function isOldGemini(modelId) {
    // 'gemini-pro-agent' carries no version number in its id at all - it's
    // an unversioned duplicate alias of gemini-3.1-pro-high, so it's always
    // old regardless of what the version regex below would say.
    if (modelId === 'gemini-pro-agent') return true;

    const match = modelId.match(/^gemini-(\d+(?:\.\d+)?)/);
    return !!match && parseFloat(match[1]) < 3.5;
}

/**
 * Whether a model id is a backend placeholder for a model the account can't
 * use (e.g. 'gemini-4-argon-disabled' on free-tier accounts), hidden from the
 * /v1/models listing since requests to it can't succeed.
 * @param {string} modelId
 * @returns {boolean}
 */
function isDisabledPlaceholder(modelId) {
    return modelId.endsWith('-disabled');
}

// Variant order inside one model line (#430): effort tiers first, then the
// tiered routing aliases, then the special variants. Unknown suffixes go last.
const VARIANT_ORDER = ['', 'low', 'medium', 'high', 'xhigh', 'tiered', 'tiered-low', 'tiered-medium',
    'tiered-high', 'tiered-xhigh', 'sonar', 'lite'];
const VARIANT_RE = /-(tiered(?:-(?:low|medium|high|xhigh))?|low|medium|high|xhigh|sonar|lite)$/;

/**
 * Split a model id into its model line and variant, e.g.
 * 'gemini-4-hydrogen-tiered-high' -> { base: 'gemini-4-hydrogen', variant: 'tiered-high' }.
 * @param {string} modelId
 * @returns {{base: string, variant: string}}
 */
function splitVariant(modelId) {
    const match = modelId.match(VARIANT_RE);
    if (!match) return { base: modelId, variant: '' };
    return { base: modelId.slice(0, match.index), variant: match[1] };
}

/**
 * Compare two model ids for the /v1/models listing: by model line (natural
 * order, so 3.5 sorts before 3.8 and 4), then by variant, then by id.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareModelIds(a, b) {
    const left = splitVariant(a);
    const right = splitVariant(b);
    const byBase = left.base.localeCompare(right.base, 'en', { numeric: true });
    if (byBase !== 0) return byBase;
    const rank = (variant) => {
        const index = VARIANT_ORDER.indexOf(variant);
        return index === -1 ? VARIANT_ORDER.length : index;
    };
    return (rank(left.variant) - rank(right.variant)) || a.localeCompare(b, 'en', { numeric: true });
}

/**
 * Build one /v1/models entry. Keeps the fields the proxy always returned and
 * adds the Anthropic Models API fields (#430): max_input_tokens (context
 * window) and max_tokens (output cap) come straight from what Cloud Code
 * reports for the model (maxTokens / maxOutputTokens); a limit Cloud Code
 * doesn't report is left out rather than guessed.
 * @param {string} modelId
 * @param {Object} modelData - the model's entry in fetchAvailableModels
 * @param {number} createdSeconds
 * @returns {Object}
 */
function toModelEntry(modelId, modelData, createdSeconds) {
    const displayName = modelData?.displayName || modelId;
    const entry = {
        id: modelId,
        object: 'model',
        type: 'model',
        created: createdSeconds,
        created_at: new Date(createdSeconds * 1000).toISOString(),
        owned_by: 'anthropic',
        display_name: displayName,
        description: displayName
    };
    const isLimit = (value) => Number.isInteger(value) && value > 0;
    if (isLimit(modelData?.maxTokens)) entry.max_input_tokens = modelData.maxTokens;
    if (isLimit(modelData?.maxOutputTokens)) entry.max_tokens = modelData.maxOutputTokens;
    return entry;
}

/**
 * The supported model entries of a fetchAvailableModels response; also
 * records their metadata and warms the model validation cache.
 * @param {Object} data
 * @returns {Array<[string, Object]>}
 */
function readSupportedEntries(data) {
    recordModels(data);
    const supportedEntries = Object.entries(data.models).filter(([modelId]) => isSupportedModel(modelId));

    // Warm the model validation cache with every supported id, unfiltered -
    // isValidModel() (the actual request-time gate) must keep accepting an
    // id a client already has configured even if it's hidden from the
    // listing below.
    modelCache.validModels = new Set(supportedEntries.map(([modelId]) => modelId));
    modelCache.lastFetched = Date.now();
    return supportedEntries;
}

/**
 * List available models in Anthropic API format
 * Fetches models dynamically from the Cloud Code API
 *
 * @param {string} token - OAuth access token
 * @returns {Promise<{object: string, data: Array<Object>, has_more: boolean, first_id: string|null, last_id: string|null}>} List of available models, sorted
 */
export async function listModels(token) {
    const data = await fetchAvailableModels(token);
    if (!data || !data.models) {
        return { object: 'list', data: [], has_more: false, first_id: null, last_id: null };
    }

    const created = Math.floor(Date.now() / 1000);
    const modelList = readSupportedEntries(data)
        .filter(([modelId]) => !isOldGemini(modelId) && !isDisabledPlaceholder(modelId))
        .sort(([a], [b]) => compareModelIds(a, b))
        .map(([modelId, modelData]) => toModelEntry(modelId, modelData, created));

    return {
        object: 'list',
        data: modelList,
        has_more: false,
        first_id: modelList[0]?.id ?? null,
        last_id: modelList[modelList.length - 1]?.id ?? null
    };
}

/**
 * One model in the same format as a /v1/models entry (GET /v1/models/:id).
 * Finds any supported id the backend reports, including ones hidden from the
 * listing (old Gemini generations), so a client that already has one
 * configured still gets its limits; placeholders for models the account
 * can't use are not found.
 *
 * @param {string} token - OAuth access token
 * @param {string} modelId
 * @returns {Promise<Object|null>} The model, or null if the backend doesn't offer it
 */
export async function retrieveModel(token, modelId) {
    const data = await fetchAvailableModels(token);
    if (!data || !data.models) return null;
    const found = readSupportedEntries(data).find(([id]) => id === modelId);
    if (!found || isDisabledPlaceholder(modelId) || found[1]?.disabled === true) return null;
    return toModelEntry(found[0], found[1], Math.floor(Date.now() / 1000));
}

/**
 * Fetch available models with quota info from Cloud Code API
 * Returns model quotas including remaining fraction and reset time
 *
 * @param {string} token - OAuth access token
 * @param {string} [projectId] - Optional project ID for accurate quota info
 * @returns {Promise<Object>} Raw response from fetchAvailableModels API
 */
export async function fetchAvailableModels(token, projectId = null) {
    const headers = {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...ANTIGRAVITY_HEADERS
    };

    // Include project ID in body for accurate quota info (per Quotio implementation)
    const body = projectId ? { project: projectId } : {};

    for (const endpoint of ANTIGRAVITY_ENDPOINT_FALLBACKS) {
        try {
            const url = `${endpoint}/v1internal:fetchAvailableModels`;
            const response = await throttledFetch(url, {
                method: 'POST',
                headers,
                body: JSON.stringify(body)
            });

            if (!response.ok) {
                const errorText = await response.text();
                logger.warn(`[CloudCode] fetchAvailableModels error at ${endpoint}: ${response.status}`);
                // Detect permanent ToS ban — no point trying other endpoints
                if (response.status === 403 && isAccountBanned(errorText)) {
                    throw new Error(`ACCOUNT_BANNED: ${errorText}`);
                }
                continue;
            }

            return await response.json();
        } catch (error) {
            // A ban is the account's own answer: pass it on (it used to be
            // swallowed here, so the quota check never noticed a ban)
            if (isBanError(error)) throw error;
            logger.warn(`[CloudCode] fetchAvailableModels failed at ${endpoint}:`, error.message);
        }
    }

    throw new Error('Failed to fetch available models from all endpoints');
}

/**
 * Pick the most constrained pool quota for third-party (Claude/GPT) models
 * from mapped retrieveUserQuotaSummary groups.
 *
 * Compares the 5-hour and weekly windows and returns the one with the lower
 * remainingFraction (on a 0% tie, prefers weekly since its reset unblocks the
 * account; on a non-zero tie, prefers fiveHour). Falls back to whichever window
 * is present if only one is reported.
 *
 * @param {Array<{id: string|null, name: string|null, windows: Object}>} groups
 * @returns {{remainingFraction: number, resetTime: string|null}|null}
 */
function pickThirdPartyPoolQuota(groups) {
    if (!Array.isArray(groups)) return null;
    const group = groups.find((g) => g?.id === '3p')
        || groups.find((g) => typeof g?.name === 'string' && /claude/i.test(g.name));
    if (!group?.windows) return null;

    const { fiveHour, weekly } = group.windows;
    if (fiveHour && weekly) {
        if (weekly.remainingFraction < fiveHour.remainingFraction) {
            return { remainingFraction: weekly.remainingFraction, resetTime: weekly.resetTime ?? null };
        }
        if (fiveHour.remainingFraction < weekly.remainingFraction) {
            return { remainingFraction: fiveHour.remainingFraction, resetTime: fiveHour.resetTime ?? null };
        }
        // Tie: if both are exhausted (0%), weekly reset is what actually unblocks requests
        const chosen = weekly.remainingFraction === 0 ? weekly : fiveHour;
        return { remainingFraction: chosen.remainingFraction, resetTime: chosen.resetTime ?? null };
    }
    if (fiveHour) {
        return { remainingFraction: fiveHour.remainingFraction, resetTime: fiveHour.resetTime ?? null };
    }
    if (weekly) {
        return { remainingFraction: weekly.remainingFraction, resetTime: weekly.resetTime ?? null };
    }
    return null;
}

/**
 * Overlay third-party pool quota from retrieveUserQuotaSummary onto Claude
 * entries in a per-model quota map.
 *
 * Cloud Code's fetchAvailableModels leaves per-model quotaInfo on Claude models
 * stuck at 100% (rolling now+5h) even when the shared "Claude and GPT models"
 * (3p) pool is depleted. Overlaying the stricter 3p pool quota keeps both the
 * Models page and quota-aware account routing accurate without ever inflating
 * a stricter per-model quota.
 *
 * @param {Object<string, {remainingFraction: number|null, resetTime: string|null}>} quotas
 * @param {Array<{id: string|null, name: string|null, windows: Object}>} groups
 * @returns {Object<string, {remainingFraction: number|null, resetTime: string|null}>}
 */
export function applyQuotaSummaryToModels(quotas, groups) {
    if (!quotas || typeof quotas !== 'object') return quotas;
    const pool = pickThirdPartyPoolQuota(groups);
    if (!pool) return quotas;

    const merged = { ...quotas };
    for (const [modelId, info] of Object.entries(quotas)) {
        if (getModelFamily(modelId) !== 'claude' || !info) continue;
        if (info.remainingFraction === null || pool.remainingFraction < info.remainingFraction) {
            merged[modelId] = {
                remainingFraction: pool.remainingFraction,
                resetTime: pool.resetTime ?? info.resetTime ?? null
            };
        } else if (pool.remainingFraction === 0 && info.remainingFraction === 0 && pool.resetTime) {
            merged[modelId] = {
                remainingFraction: 0,
                resetTime: pool.resetTime
            };
        }
    }
    return merged;
}

/**
 * Get model quotas for an account
 * Extracts quota info (remaining fraction and reset time) for each model
 *
 * @param {string} token - OAuth access token
 * @param {string} [projectId] - Optional project ID for accurate quota info
 * @param {Object} [deps] - Overridable fetchers (tests)
 * @returns {Promise<Object>} Map of modelId -> { remainingFraction, resetTime }
 */
export async function getModelQuotas(token, projectId = null, deps = {}) {
    const fetchModels = deps.fetchAvailableModels || fetchAvailableModels;
    const fetchSummary = deps.fetchQuotaSummary || fetchQuotaSummary;

    const data = await fetchModels(token, projectId);
    if (!data || !data.models) return {};
    recordModels(data);

    const quotas = {};
    for (const [modelId, modelData] of Object.entries(data.models)) {
        // Only include Claude and Gemini models
        if (!isSupportedModel(modelId)) continue;

        if (modelData.quotaInfo) {
            quotas[modelId] = {
                // When remainingFraction is missing but resetTime is present, quota is exhausted (0%)
                remainingFraction: modelData.quotaInfo.remainingFraction ?? (modelData.quotaInfo.resetTime ? 0 : null),
                resetTime: modelData.quotaInfo.resetTime ?? null
            };
        }
    }

    // fetchAvailableModels often reports Claude models at 100% even when the shared
    // 3p (Claude/GPT) pool is depleted; overlay retrieveUserQuotaSummary when available.
    const hasClaudeModel = Object.keys(quotas).some((modelId) => getModelFamily(modelId) === 'claude');
    if (projectId && hasClaudeModel) {
        try {
            const summary = await fetchSummary(token, projectId);
            return applyQuotaSummaryToModels(quotas, mapQuotaSummary(summary));
        } catch (error) {
            logger.debug(`[CloudCode] Could not overlay quota summary onto Claude models: ${error.message}`);
        }
    }

    return quotas;
}

/**
 * Parse tier ID string to determine subscription level
 * @param {string} tierId - The tier ID from the API
 * @returns {'free' | 'pro' | 'ultra' | 'unknown'} The subscription tier
 */
export function parseTierId(tierId) {
    if (!tierId) return 'unknown';
    const lower = tierId.toLowerCase();

    if (lower.includes('ultra')) {
        return 'ultra';
    }
    if (lower === 'standard-tier') {
        // standard-tier = "Gemini Code Assist" (paid, project-based)
        return 'pro';
    }
    if (lower.includes('pro') || lower.includes('premium')) {
        return 'pro';
    }
    if (lower === 'free-tier' || lower.includes('free')) {
        return 'free';
    }
    return 'unknown';
}

/**
 * Get subscription tier for an account
 * Calls loadCodeAssist API to discover project ID and subscription tier
 *
 * @param {string} token - OAuth access token
 * @returns {Promise<{tier: string, projectId: string|null}>} Subscription tier (free/pro/ultra) and project ID
 */
export async function getSubscriptionTier(token) {
    const headers = {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...LOAD_CODE_ASSIST_HEADERS
    };

    for (const endpoint of LOAD_CODE_ASSIST_ENDPOINTS) {
        try {
            const url = `${endpoint}/v1internal:loadCodeAssist`;
            const response = await throttledFetch(url, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    metadata: CLIENT_METADATA,
                    mode: 1
                })
            });

            if (!response.ok) {
                const errorText = await response.text().catch(() => '');
                logger.warn(`[CloudCode] loadCodeAssist error at ${endpoint}: ${response.status}`);
                // Detect permanent ToS ban — no point trying other endpoints
                if (response.status === 403 && isAccountBanned(errorText)) {
                    throw new Error(`ACCOUNT_BANNED: ${errorText}`);
                }
                continue;
            }

            const data = await response.json();

            // Debug: Log all tier-related fields from the response
            logger.debug(`[CloudCode] loadCodeAssist tier data: paidTier=${JSON.stringify(data.paidTier)}, currentTier=${JSON.stringify(data.currentTier)}, allowedTiers=${JSON.stringify(data.allowedTiers?.map(t => ({ id: t?.id, isDefault: t?.isDefault })))}`);

            // Extract project ID
            let projectId = null;
            if (typeof data.cloudaicompanionProject === 'string') {
                projectId = data.cloudaicompanionProject;
            } else if (data.cloudaicompanionProject?.id) {
                projectId = data.cloudaicompanionProject.id;
            }

            // Extract subscription tier
            // Priority: paidTier > currentTier > allowedTiers
            // - paidTier.id: "g1-pro-tier", "g1-ultra-tier" (Google One subscription)
            // - currentTier.id: "standard-tier" (pro), "free-tier" (free)
            // - allowedTiers: fallback when currentTier is missing
            // Note: paidTier is sometimes missing from the response even for Pro accounts
            let tier = 'unknown';
            let tierId = null;
            let tierSource = null;

            // 1. Check paidTier first (Google One AI subscription - most reliable)
            if (data.paidTier?.id) {
                tierId = data.paidTier.id;
                tier = parseTierId(tierId);
                tierSource = 'paidTier';
            }

            // 2. Fall back to currentTier if paidTier didn't give us a tier
            if (tier === 'unknown' && data.currentTier?.id) {
                tierId = data.currentTier.id;
                tier = parseTierId(tierId);
                tierSource = 'currentTier';
            }

            // 3. Fall back to allowedTiers (find the default or first non-free tier)
            if (tier === 'unknown' && Array.isArray(data.allowedTiers) && data.allowedTiers.length > 0) {
                // First look for the default tier
                let defaultTier = data.allowedTiers.find(t => t?.isDefault);
                if (!defaultTier) {
                    defaultTier = data.allowedTiers[0];
                }
                if (defaultTier?.id) {
                    tierId = defaultTier.id;
                    tier = parseTierId(tierId);
                    tierSource = 'allowedTiers';
                }
            }

            logger.debug(`[CloudCode] Subscription detected: ${tier} (tierId: ${tierId}, source: ${tierSource}), Project: ${projectId}`);

            return { tier, projectId };
        } catch (error) {
            // Pass a ban on instead of falling back to the default tier
            if (isBanError(error)) throw error;
            logger.warn(`[CloudCode] loadCodeAssist failed at ${endpoint}:`, error.message);
        }
    }

    // Fallback: return default values if all endpoints fail
    logger.warn('[CloudCode] Failed to detect subscription tier from all endpoints. Defaulting to free.');
    return { tier: 'free', projectId: null };
}

/**
 * Populate the model validation cache
 * @param {string} token - OAuth access token
 * @param {string} [projectId] - Optional project ID
 * @returns {Promise<void>}
 */
async function populateModelCache(token, projectId = null) {
    const now = Date.now();

    // Check if cache is fresh
    if (modelCache.validModels.size > 0 && (now - modelCache.lastFetched) < MODEL_VALIDATION_CACHE_TTL_MS) {
        return;
    }

    // If already fetching, wait for it
    if (modelCache.fetchPromise) {
        await modelCache.fetchPromise;
        return;
    }

    // Start fetch
    modelCache.fetchPromise = (async () => {
        try {
            const data = await fetchAvailableModels(token, projectId);
            if (data && data.models) {
                recordModels(data);
                const validIds = Object.keys(data.models).filter(modelId => isSupportedModel(modelId));
                modelCache.validModels = new Set(validIds);
                modelCache.lastFetched = Date.now();
                logger.debug(`[CloudCode] Model cache populated with ${validIds.length} models`);
            }
        } catch (error) {
            logger.warn(`[CloudCode] Failed to populate model cache: ${error.message}`);
            // Don't throw - validation should degrade gracefully
        } finally {
            modelCache.fetchPromise = null;
        }
    })();

    await modelCache.fetchPromise;
}

/**
 * Check if a model ID is valid (exists in the available models list)
 * Uses a cached model list with TTL-based refresh
 * @param {string} modelId - Model ID to validate
 * @param {string} token - OAuth access token for cache population
 * @param {string} [projectId] - Optional project ID
 * @returns {Promise<boolean>} True if model is valid
 */
export async function isValidModel(modelId, token, projectId = null) {
    try {
        // Populate cache if needed
        await populateModelCache(token, projectId);

        // If cache is populated, validate against it
        if (modelCache.validModels.size > 0) {
            return modelCache.validModels.has(modelId);
        }

        // Cache empty (fetch failed) - fail open, let API validate
        return true;
    } catch (error) {
        logger.debug(`[CloudCode] Model validation error: ${error.message}`);
        // Fail open - let the API validate
        return true;
    }
}

/**
 * Get the model ids the backend currently offers (cached, same TTL as
 * validation). Used to resolve client aliases like `claude-sonnet-5` to a
 * model that actually exists.
 * @param {string} token - OAuth access token for cache population
 * @param {string} [projectId] - Optional project ID
 * @returns {Promise<Set<string>>} Available ids, empty if the list couldn't be fetched
 */
export async function getAvailableModelIds(token, projectId = null) {
    try {
        await populateModelCache(token, projectId);
    } catch (error) {
        logger.debug(`[CloudCode] Could not load available models: ${error.message}`);
    }
    return new Set([...modelCache.validModels].filter(id => !isDisabledPlaceholder(id)));
}

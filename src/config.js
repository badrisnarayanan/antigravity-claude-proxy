import fs from 'fs';
import path from 'path';
import os from 'os';
import { logger } from './utils/logger.js';

function isObject(item) {
    return (item && typeof item === 'object' && !Array.isArray(item));
}

const DENIED_KEYS = ['__proto__', 'constructor', 'prototype'];

function deepMerge(target, source) {
    const output = { ...target };
    if (isObject(target) && isObject(source)) {
        Object.keys(source).forEach(key => {
            if (DENIED_KEYS.includes(key)) return;
            if (isObject(source[key])) {
                if (!(key in target)) {
                    Object.assign(output, { [key]: source[key] });
                } else {
                    output[key] = deepMerge(target[key], source[key]);
                }
            } else {
                Object.assign(output, { [key]: source[key] });
            }
        });
    }
    return output;
}

const BACKEND_KEYS = ['backend', 'backendChangedAt'];

// Default config
const DEFAULT_CONFIG = {
    apiKey: '',
    webuiPassword: '',
    debug: false,
    devMode: false,
    logLevel: 'info',
    maxRetries: 5,
    retryBaseMs: 1000,
    retryMaxMs: 30000,
    persistTokenCache: false,
    defaultCooldownMs: 10000,  // 10 seconds
    maxWaitBeforeErrorMs: 120000, // 2 minutes
    maxAccounts: 10, // Maximum number of accounts allowed
    globalQuotaThreshold: 0, // 0 = disabled, 0.01-0.99 = minimum quota fraction before switching accounts
    requestThrottlingEnabled: false, // Opt-in: enable delay before Google API requests
    requestDelayMs: 200, // Delay in ms when throttling enabled (100-5000ms)
    // Rate limit handling (matches opencode-antigravity-auth)
    rateLimitDedupWindowMs: 2000,  // 2 seconds - prevents concurrent retry storms
    maxConsecutiveFailures: 3,     // Before applying extended cooldown
    extendedCooldownMs: 60000,     // 1 minute extended cooldown
    maxCapacityRetries: 5,         // Max retries for capacity exhaustion
    switchAccountDelayMs: 5000,    // Delay before switching accounts on rate limit
    capacityBackoffTiersMs: [5000, 10000, 20000, 30000, 60000], // Progressive backoff tiers for capacity exhaustion
    // System instruction cloak mode sent to Cloud Code:
    //   'strip'   (default) - Antigravity identity sentence only (omits [ignore]...[/ignore] which triggers bare 429)
    //   'neutral'           - neutral assistant prompt only
    //   'none'              - omit systemInstruction entirely
    //   'legacy'            - historical identity + [ignore]...[/ignore] wrapper (opt-in for A/B testing)
    cloakMode: 'strip',
    modelMapping: {},
    // Which backend answers /v1 requests: 'cloudcode' (account pool) or 'agy'
    // (Google's Antigravity CLI with one account). See docs/agy-backend.md.
    backend: 'cloudcode',
    agy: {
        model: 'gemini-4-hydrogen', // agy model every Claude model name goes to
        effort: 'medium',           // Thinking level when a request names none
        binary: '',                 // Path of agy; empty = find it
        maxProcesses: 4,            // agy processes kept at once
        responseTimeoutSeconds: 300, // Longest silence from agy before a request fails
        webSearch: true             // Answer Claude Code's WebSearch with agy's own search
    },
    // How often the proxy reloads each account's model list (ms), so models
    // only some tiers offer go to accounts that have them. 0 = only at startup.
    modelCatalogRefreshMs: 1800000, // 30 minutes
    extraStopSequences: [], // Additional stop sequences appended to every request (capped at 5 total with client stop_sequences)
    // Antigravity client version sent to Cloud Code (X-Client-Version / User-Agent).
    // Empty = auto-detect from local Antigravity install, then hardcoded fallback.
    // The backend hides newer models from outdated client versions.
    antigravityClientVersion: '',
    antigravityIdeVersion: '',
    // Account selection strategy configuration
    accountSelection: {
        strategy: 'hybrid',           // 'sticky' | 'round-robin' | 'hybrid'
        // Hybrid strategy tuning (optional - sensible defaults)
        healthScore: {
            initial: 70,              // Starting score for new accounts
            successReward: 1,         // Points on successful request
            rateLimitPenalty: -10,    // Points on rate limit
            failurePenalty: -20,      // Points on other failures
            recoveryPerHour: 10,      // Passive recovery rate (matches health-tracker.js)
            minUsable: 50,            // Minimum score to be selected
            maxScore: 100             // Maximum score cap
        },
        tokenBucket: {
            maxTokens: 50,            // Maximum token capacity
            tokensPerMinute: 6,       // Regeneration rate
            initialTokens: 50         // Starting tokens
        },
        quota: {
            lowThreshold: 0.10,       // 10% - reduce score
            criticalThreshold: 0.05,  // 5% - exclude from candidates
            staleMs: 300000           // 5 min - max age of quota data to trust
        },
        weights: {
            health: 2,                // Weight for health score component
            tokens: 5,                // Weight for token bucket component
            quota: 3,                 // Weight for quota awareness component
            lru: 0.1                  // Weight for LRU freshness component
        }
    }
};

// Config locations
const HOME_DIR = os.homedir();
const CONFIG_DIR = path.join(HOME_DIR, '.config', 'antigravity-proxy');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

// Ensure config dir exists
if (!fs.existsSync(CONFIG_DIR)) {
    try {
        fs.mkdirSync(CONFIG_DIR, { recursive: true });
    } catch (err) {
        logger.warn(`[Config] Could not create config directory ${CONFIG_DIR}: ${err.message}`);
    }
}

// Load config
let config = { ...DEFAULT_CONFIG };

function loadConfig() {
    try {
        // Env vars take precedence for initial defaults, but file overrides them if present?
        // Usually Env > File > Default.

        const ownConfig = fs.existsSync(CONFIG_FILE) ? JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) : null;
        // `acc backend` can create the file with the backend choice alone;
        // that does not replace a config.json in the current folder.
        const backendOnly = ownConfig && Object.keys(ownConfig).every(key => BACKEND_KEYS.includes(key));
        if (ownConfig && !backendOnly) {
            config = deepMerge(DEFAULT_CONFIG, ownConfig);
        } else {
             // Try looking in current dir for config.json as fallback
             const localConfigPath = path.resolve('config.json');
             if (fs.existsSync(localConfigPath)) {
                 const fileContent = fs.readFileSync(localConfigPath, 'utf8');
                 const userConfig = JSON.parse(fileContent);
                 config = deepMerge(DEFAULT_CONFIG, userConfig);
             }
             config = deepMerge(config, ownConfig || {});
        }

        // Environment overrides
        if (process.env.API_KEY) config.apiKey = process.env.API_KEY;
        if (process.env.WEBUI_PASSWORD) config.webuiPassword = process.env.WEBUI_PASSWORD;
        if (process.env.DEBUG === 'true') config.debug = true;
        if (process.env.DEV_MODE === 'true') config.devMode = true;

        // Backward compat: debug implies devMode
        if (config.debug && !config.devMode) config.devMode = true;

    } catch (error) {
        logger.error('[Config] Error loading config:', error);
    }
}

// Initial load
loadConfig();

export function getPublicConfig() {
    // Create a deep copy and redact sensitive fields
    const publicConfig = JSON.parse(JSON.stringify(config));

    // Redact sensitive values
    if (publicConfig.webuiPassword) publicConfig.webuiPassword = '********';
    if (publicConfig.apiKey) publicConfig.apiKey = '********';

    return publicConfig;
}

function readConfigFile(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') logger.warn(`[Config] Could not read ${file}: ${error.message}`);
        return error.code === 'ENOENT' ? {} : null;
    }
}

/** The backend choice as saved on disk, or null when the file cannot be read. */
export function readBackendSetting() {
    const saved = readConfigFile(fs.existsSync(CONFIG_FILE) ? CONFIG_FILE : path.resolve('config.json'));
    if (!saved) return null;
    return { backend: saved.backend || DEFAULT_CONFIG.backend, backendChangedAt: saved.backendChangedAt || 0 };
}

/**
 * Save the backend choice, leaving the rest of the file as it is. Used by the
 * web UI and by `acc backend`, which runs beside the server.
 * @param {'cloudcode'|'agy'} backend
 * @returns {boolean}
 */
export function writeBackendSetting(backend) {
    // Never copy a config.json that happens to be in the current folder.
    const saved = readConfigFile(CONFIG_FILE);
    if (!saved) return false;
    const change = { backend, backendChangedAt: Date.now() };
    try {
        fs.writeFileSync(CONFIG_FILE, JSON.stringify({ ...saved, ...change }, null, 2), 'utf8');
    } catch (error) {
        logger.error('[Config] Failed to save config:', error);
        return false;
    }
    Object.assign(config, change);
    return true;
}

export function saveConfig(updates) {
    try {
        // `acc backend` may have changed the file since it was loaded.
        Object.assign(config, readBackendSetting());

        // Apply updates (deep merge to preserve nested configs)
        config = deepMerge(config, updates);

        // Save to disk
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf8');
        return true;
    } catch (error) {
        logger.error('[Config] Failed to save config:', error);
        return false;
    }
}

export { config, CONFIG_FILE };
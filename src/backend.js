/**
 * Which backend answers /v1 requests: Google Cloud Code with the account pool
 * (the default), or the Antigravity CLI with its single account.
 *
 * The choice is switched live. It is read from the config file whenever that
 * changes, so `acc backend` reaches a running proxy. A --backend flag wins over
 * the file until the backend is switched again.
 */

import fs from 'fs';
import { config, CONFIG_FILE, readBackendSetting, writeBackendSetting } from './config.js';
import { logger } from './utils/logger.js';

export const BACKENDS = ['cloudcode', 'agy'];
export const DEFAULT_BACKEND = 'cloudcode';

let override = null;
let seenFileTime = null;
let current = null;
const leaveListeners = new Set();

/** The --backend flag (or BACKEND variable) of a command line, or null. */
export function backendArgument(args, env = process.env) {
    const index = args.findIndex(arg => arg === '--backend' || arg.startsWith('--backend='));
    if (index < 0) return env.BACKEND || null;
    return args[index].includes('=') ? args[index].slice('--backend='.length) : args[index + 1] || '';
}

/** Use this backend until it is switched in the web UI or the terminal. */
export function overrideBackend(name) {
    override = { name, since: Date.now() };
    current = null;
}

/** Run `listener(previous)` whenever requests stop going to a backend. */
export function onBackendLeft(listener) {
    leaveListeners.add(listener);
}

function refreshFromFile() {
    const time = fs.statSync(CONFIG_FILE, { throwIfNoEntry: false })?.mtimeMs ?? null;
    if (time === seenFileTime) return;
    seenFileTime = time;
    const saved = readBackendSetting();
    if (saved) Object.assign(config, saved);
}

/** @returns {'cloudcode'|'agy'} */
export function getBackend() {
    refreshFromFile();
    if (override && (config.backendChangedAt || 0) > override.since) override = null;
    const wanted = override?.name || config.backend;
    const next = BACKENDS.includes(wanted) ? wanted : DEFAULT_BACKEND;
    if (current && current !== next) {
        logger.info(`[Backend] Switched from ${current} to ${next}`);
        for (const listener of leaveListeners) listener(current);
    }
    current = next;
    return next;
}

/** Switch and save. Replies already running finish on the old backend. */
export function setBackend(name) {
    if (!BACKENDS.includes(name)) throw new Error(`Unknown backend "${name}". Use one of: ${BACKENDS.join(', ')}`);
    getBackend();
    override = null;
    if (!writeBackendSetting(name)) return false;
    getBackend();
    return true;
}

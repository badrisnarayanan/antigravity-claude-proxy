/**
 * Finding agy and the folder and environment the proxy runs it with.
 */

import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { agyInvalidRequest as agySetupError } from './errors.js';

const execFileAsync = promisify(execFile);
const VERSION_TIMEOUT_MS = 15000;

// Environment variables that would make agy use another sign-in than the one in
// its own folder. The agy backend uses exactly one account.
const OTHER_AUTH_VARIABLES = [
    'JETSKI_OAUTH_TOKEN', 'AGY_ADC_AUTH', 'AGY_ACCOUNT', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GEMINI_BASE_URL',
    'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_CLOUD_QUOTA_PROJECT',
    'GOOGLE_GENAI_USE_VERTEXAI', 'GCLOUD_PROJECT', 'CLOUDSDK_CORE_PROJECT', 'GEMINI_HOME'
];

function isExecutableFile(file) {
    try {
        fs.accessSync(file, fs.constants.X_OK);
        return fs.statSync(file).isFile();
    } catch {
        return false;
    }
}

/** Where the installer puts agy: ~/.local/bin, or %LOCALAPPDATA%\\agy\\bin on Windows. */
function installerFolders() {
    if (process.platform !== 'win32') return [path.join(os.homedir(), '.local', 'bin')];
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return [path.join(local, 'agy', 'bin'), path.join(os.homedir(), '.local', 'bin')];
}

/**
 * Path of the agy program, or null. AGY_BIN or config `agy.binary` win; else
 * PATH, then the installer's folder (a service often runs with a short PATH).
 * @returns {string|null}
 */
export function findAgyBinary() {
    const configured = process.env.AGY_BIN || config.agy?.binary;
    if (configured) return isExecutableFile(configured) ? path.resolve(configured) : null;

    // Windows can only start the .exe the installer writes (a .cmd needs a shell).
    const names = process.platform === 'win32' ? ['agy.exe'] : ['agy'];
    const folders = [...(process.env.PATH || '').split(path.delimiter), ...installerFolders()];
    for (const folder of folders.filter(Boolean)) {
        for (const name of names) {
            const candidate = path.join(folder, name);
            if (isExecutableFile(candidate)) return candidate;
        }
    }
    return null;
}

/**
 * @param {string} binary
 * @returns {Promise<string|null>} The version agy reports, or null
 */
export async function getAgyVersion(binary) {
    try {
        const { stdout } = await execFileAsync(binary, ['--version'], { timeout: VERSION_TIMEOUT_MS, env: agyEnv() });
        return stdout.trim().split('\n')[0] || null;
    } catch (error) {
        logger.debug(`[Agy] Could not read the agy version: ${error.message}`);
        return null;
    }
}

/**
 * Folder agy keeps its sign-in, settings and conversations in. The proxy owns it
 * and writes its tool server into agy's settings there.
 */
export function getAgyHome() {
    const chosen = process.env.AGY_GEMINI_DIR;
    if (!chosen) return path.join(os.homedir(), '.config', 'antigravity-proxy', 'agy');
    // Windows and macOS paths differ only in case.
    const same = (a, b) => (process.platform === 'linux' ? a === b : a.toLowerCase() === b.toLowerCase());
    if (same(path.resolve(chosen), path.join(os.homedir(), '.gemini'))) {
        throw agySetupError('AGY_GEMINI_DIR must not be ~/.gemini: the proxy would change the settings of your own agy. Use a folder only the proxy uses.');
    }
    return chosen;
}

const accountStampFile = () => path.join(getAgyHome(), 'proxy', 'account-changed');

/** Tell a running proxy that the sign-in changed, also from the terminal. */
export function markAccountChanged() {
    const file = accountStampFile();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${Date.now()}\n`, { mode: 0o600 });
}

/** Changes whenever the sign-in does. */
export function accountStamp() {
    try {
        return fs.readFileSync(accountStampFile(), 'utf8');
    } catch (error) {
        if (error.code !== 'ENOENT') logger.debug(`[Agy] Could not read the sign-in marker: ${error.message}`);
        return '';
    }
}

/**
 * Environment for every agy process. File token storage keeps the sign-in inside
 * the proxy's folder; without it agy shares the system keychain, and so the
 * account of the user's own agy.
 * @param {Object} [extra]
 */
export function agyEnv(extra = {}) {
    const env = {
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true',
        ...process.env,
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
        ...extra
    };
    // Windows names its variables without regard to case.
    const unwanted = new Set(OTHER_AUTH_VARIABLES.map(name => name.toUpperCase()));
    for (const name of Object.keys(env)) {
        if (unwanted.has(name.toUpperCase())) delete env[name];
    }
    return env;
}

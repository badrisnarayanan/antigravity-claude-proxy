/**
 * The one Google account of the agy backend: sign-in, sign-out, status and the
 * models it offers.
 */

import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { AcpClient } from './acp-client.js';
import { accountStamp, agyEnv, findAgyBinary, getAgyHome, getAgyVersion, markAccountChanged } from './binary.js';
import { AGY_BASE_MODEL, AGY_DEFAULT_EFFORT, AGY_EFFORTS, AGY_START_TIMEOUT_MS } from './constants.js';
import { AgyError, agyInvalidRequest, agyNotInstalledError, classifyAgyFailure } from './errors.js';
import { createLineReader } from './line-reader.js';
import { configuredModel, modelValues, pickDefaultModel, withoutLevel } from './models.js';
import { prepareWorkspace } from './workspace.js';

const execFileAsync = promisify(execFile);
const STATUS_CACHE_MS = 60000;
const MODELS_RETRY_MS = 60000;
// Seconds the model list is kept before it is read again (config agy.modelsCacheSeconds).
const modelsCacheMs = () => (config.agy?.modelsCacheSeconds ?? 600) * 1000;
const QUOTA_CACHE_MS = 60000;
const LOGIN_TIMEOUT_MS = 600000;
const LOGIN_RESULT_TIMEOUT_MS = 60000;
const LOGIN_URL = /(https:\/\/accounts\.google\.com\/\S+|https:\/\/\S+oauth\S+)/;

let statusCache = null;
let modelsCache = null;
let quotaCache = null;
let pendingLogin = null;
let modelsRefresh = null;
let quotaRefresh = null;

function requireBinary() {
    const binary = findAgyBinary();
    if (!binary) throw agyNotInstalledError();
    return binary;
}

let seenStamp = null;

/** Forget what was read from the account once the sign-in has changed. */
function forgetStaleAccount() {
    const stamp = accountStamp();
    if (stamp === seenStamp) return;
    seenStamp = stamp;
    statusCache = null;
    modelsCache = null;
    quotaCache = null;
}

/** Run `use(client)` against a short-lived agy process. */
async function withAcp(use) {
    const home = getAgyHome();
    const { cwd } = prepareWorkspace(home);
    const child = spawn(requireBinary(), ['acp', `--gemini_dir=${home}`], {
        cwd, env: agyEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
    });
    const client = new AcpClient(child, { onUpdate: () => {}, onRequest: () => null });
    try {
        await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} }, { timeoutMs: AGY_START_TIMEOUT_MS });
        return await use(client, cwd);
    } finally {
        child.kill();
    }
}

async function checkSignIn() {
    try {
        await withAcp((client, cwd) => client.request('session/new', { cwd, mcpServers: [] }, { timeoutMs: AGY_START_TIMEOUT_MS }));
        return { signedIn: true };
    } catch (error) {
        if (/authentication required|not logged in/i.test(error.message)) return { signedIn: false };
        logger.debug(`[Agy] Could not check the sign-in: ${error.message}`);
        return { signedIn: null, error: error.message };
    }
}

/** @param {{ refresh?: boolean }} [options] */
export async function getStatus({ refresh = false } = {}) {
    forgetStaleAccount();
    const binary = findAgyBinary();
    const settings = {
        home: getAgyHome(),
        model: config.agy?.model || AGY_BASE_MODEL,
        effort: config.agy?.effort || AGY_DEFAULT_EFFORT,
        loginPending: Boolean(pendingLogin)
    };
    if (!binary) {
        return { ...settings, installed: false, signedIn: false, error: agyNotInstalledError().message };
    }
    if (refresh || !statusCache || statusCache.binary !== binary || Date.now() - statusCache.at > STATUS_CACHE_MS) {
        const [version, signIn] = await Promise.all([getAgyVersion(binary), checkSignIn()]);
        statusCache = { binary, at: Date.now(), result: { version, ...signIn } };
    }
    return { ...settings, installed: true, binary, ...statusCache.result };
}

/** Model ids `agy models` lists for the account. */
async function readModels() {
    const { stdout } = await execFileAsync(requireBinary(), [`--gemini_dir=${getAgyHome()}`, 'models'], {
        env: agyEnv(), timeout: AGY_START_TIMEOUT_MS
    });
    return stdout.split('\n')
        .map(line => line.split('\t'))
        .filter(([id, name]) => id && name)
        .map(([id, name]) => ({ id: id.trim(), name: name.trim() }));
}

/**
 * The account's models, the one that answers by default, and the configured one
 * when it is no longer offered.
 */
export async function getModelChoice() {
    const { data } = await listModels();
    const values = modelValues(data.map(model => model.id));
    const defaultModel = pickDefaultModel(values);
    const configured = configuredModel();
    return {
        models: data,
        values,
        defaultModel,
        missingModel: defaultModel && defaultModel !== configured ? configured : null,
        // True while the list is the last one that could be read
        stale: modelsCache?.stale === true
    };
}

/**
 * Read the model list again when it is due. If that fails, the last list that
 * could be read stays in use, and another try waits a minute. A sign-in problem
 * is not hidden that way.
 */
async function refreshModels() {
    const due = !modelsCache || Date.now() - modelsCache.at > modelsCacheMs();
    if (!due || (modelsCache?.retryAt > Date.now())) return modelsCache;
    // Requests that arrive while the list is being read share that one read.
    modelsRefresh ||= readModelList().finally(() => { modelsRefresh = null; });
    return modelsRefresh;
}

async function readModelList() {
    try {
        modelsCache = { at: Date.now(), models: await readModels(), stale: false, retryAt: 0 };
    } catch (error) {
        const failure = error.anthropic || classifyAgyFailure(`could not list the models: ${String(error.stderr || error.message).trim().slice(-300)}`);
        if (!modelsCache || failure.code === 'AGY_NOT_SIGNED_IN' || failure.code === 'AGY_NOT_INSTALLED') {
            modelsCache = null;
            throw failure;
        }
        if (!modelsCache.stale) logger.warn(`[Agy] Could not read the model list; using the last one that worked: ${failure.message}`);
        modelsCache = { ...modelsCache, stale: true, retryAt: Date.now() + MODELS_RETRY_MS };
    }
    return modelsCache;
}

/** The models in the format of GET /v1/models. */
export async function listModels() {
    forgetStaleAccount();
    // The sign-in can change while the list is read, which empties the cache.
    const list = await refreshModels();
    if (!list) throw new AgyError('agy returned no model list');
    return {
        object: 'list',
        data: list.models.map(({ id, name }) => ({
            id, object: 'model', created: Math.floor(list.at / 1000), owned_by: 'google', description: name
        }))
    };
}

// agy's "/usage" command answers from its quota service without a model call.
async function readQuota() {
    const args = [`--gemini_dir=${getAgyHome()}`, '--output-format', 'json', '-p', '/usage'];
    let stdout;
    try {
        ({ stdout } = await execFileAsync(requireBinary(), args, { env: agyEnv(), timeout: AGY_START_TIMEOUT_MS }));
    } catch (error) {
        if (error.anthropic) throw error;
        throw classifyAgyFailure(`could not read the quota: ${String(error.stderr || error.stdout || error.message).trim().slice(-300)}`);
    }
    let reply;
    try {
        reply = JSON.parse(stdout);
    } catch {
        throw new AgyError('agy did not report its quota as JSON');
    }
    if (reply.command?.name !== 'usage') throw new AgyError(`This agy version reports no quota: ${String(reply.response || '').slice(0, 200)}`);
    return (reply.command.data?.groups || []).map(group => ({
        name: group.name,
        description: group.description || '',
        windows: (group.buckets || []).map(bucket => ({
            id: bucket.id,
            window: bucket.window,
            remainingFraction: Math.min(1, Math.max(0, Number(bucket.remaining_fraction) || 0)),
            resetTime: bucket.reset_time || null
        }))
    }));
}

/**
 * The account's quota by model group.
 * @returns {Promise<{ fetchedAt: string, groups: Object[] }>}
 */
export async function getQuota() {
    forgetStaleAccount();
    let cached = quotaCache;
    if (!cached || Date.now() - cached.at >= QUOTA_CACHE_MS) {
        quotaRefresh ||= readQuota()
            .then((groups) => { quotaCache = { at: Date.now(), groups }; return quotaCache; })
            .finally(() => { quotaRefresh = null; });
        cached = await quotaRefresh;
    }
    return { fetchedAt: new Date(cached.at).toISOString(), groups: cached.groups };
}

/** Check and normalise the agy settings a user may change. */
export function validateAgySettings({ model, effort }) {
    const updates = {};
    if (model !== undefined) {
        if (typeof model !== 'string' || !/^[\w.-]{1,80}$/.test(model)) throw agyInvalidRequest('model must be an agy model id');
        updates.model = withoutLevel(model);
    }
    if (effort !== undefined) {
        if (!AGY_EFFORTS.includes(effort)) throw agyInvalidRequest(`effort must be one of: ${AGY_EFFORTS.join(', ')}`);
        updates.effort = effort;
    }
    return updates;
}

export function cancelLogin() {
    pendingLogin?.child.kill();
    pendingLogin = null;
}

/**
 * Start `agy acp --login` and wait for the link the user has to open. The code
 * Google then shows goes to `finishLogin`.
 * @returns {Promise<{ url: string }>}
 */
export function startLogin() {
    cancelLogin();
    const child = spawn(requireBinary(), [`--gemini_dir=${getAgyHome()}`, 'acp', '--login'], {
        env: agyEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
    });
    const login = { child, output: '' };
    pendingLogin = login;
    login.exited = new Promise((resolve) => {
        child.on('error', error => resolve({ code: 1, output: error.message }));
        child.on('exit', code => resolve({ code, output: login.output }));
    });
    const expiry = setTimeout(() => child.kill(), LOGIN_TIMEOUT_MS);
    expiry.unref();
    login.exited.then(() => {
        clearTimeout(expiry);
        if (pendingLogin === login) pendingLogin = null;
    });
    child.stdin.on('error', error => logger.debug(`[Agy] Sign-in input: ${error.message}`));

    return new Promise((resolve, reject) => {
        const read = createLineReader((line) => {
            login.output = `${login.output}${line}\n`.slice(-4000);
            const url = line.match(LOGIN_URL)?.[1];
            if (url) resolve({ url });
        });
        child.stdout.on('data', read);
        child.stderr.on('data', createLineReader(line => { login.output = `${login.output}${line}\n`.slice(-4000); }));
        login.exited.then(({ output }) => reject(new AgyError(`agy sign-in ended without a link: ${output.trim().slice(-300)}`)));
    });
}

/**
 * @param {string} code - The code, or the full URL of the page Google lands on
 */
export async function finishLogin(code) {
    const login = pendingLogin;
    if (!login) throw agyInvalidRequest('No sign-in is waiting for a code. Start the sign-in again.');
    const value = String(code || '').trim();
    if (!value || /[\r\n]/.test(value)) throw agyInvalidRequest('Paste the authorization code or the page URL');

    login.child.stdin.write(`${value}\n`);
    let timer;
    const result = await Promise.race([
        login.exited,
        new Promise((resolve) => { timer = setTimeout(resolve, LOGIN_RESULT_TIMEOUT_MS, null); })
    ]);
    clearTimeout(timer);
    if (!result) {
        cancelLogin();
        throw new AgyError('agy did not finish the sign-in in time. Start it again.');
    }
    if (result.code !== 0) {
        const lastLine = result.output.trim().split('\n').pop() || `exit code ${result.code}`;
        throw agyInvalidRequest(`Sign-in failed: ${lastLine.slice(-300)}`);
    }
    markAccountChanged();
}

export async function logout() {
    cancelLogin();
    await withAcp(client => client.request('logout', {}, { timeoutMs: AGY_START_TIMEOUT_MS }));
    markAccountChanged();
}

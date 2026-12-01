/**
 * One `agy acp` process with its tool server connection. It holds any number of
 * conversations (agy sessions) and runs one turn at a time, because the tool
 * list belongs to the process.
 */

import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { logger } from '../utils/logger.js';
import { getPackageVersion } from '../utils/helpers.js';
import { AcpClient } from './acp-client.js';
import { agyEnv } from './binary.js';
import {
    AGY_AGENT_NAME, AGY_CANCEL_TIMEOUT_MS, AGY_SEARCH_AGENT_NAME, AGY_START_TIMEOUT_MS, AGY_TOOL_PREFIX, AGY_TOOL_SERVER_PORT
} from './constants.js';
import { classifyAgyFailure } from './errors.js';
import { watchAgyLog } from './log-watch.js';
import { McpPeer } from './tool-bridge.js';
import { Turn } from './turn.js';

const TOOL_CONNECT_TIMEOUT_MS = 15000;

let workerCount = 0;

export class AgyWorker {
    /**
     * @param {{ binary: string, home: string, cwd: string, logDir: string }} paths
     * @param {(worker: AgyWorker) => void} onChange - A turn ended or the process died
     * @param {'chat'|'search'} [kind] - 'search' runs the agent whose only tool is web search
     */
    constructor(paths, onChange, kind = 'chat') {
        this.paths = paths;
        this.onChange = onChange;
        this.kind = kind;
        this.id = ++workerCount;
        this.turn = null;
        this.dead = false;
        this.sessionCount = 0;
        this.models = [];
        this.reserved = false;
        this.retiring = false;
        this.idleSince = Date.now();
        this.logFile = path.join(paths.logDir, `agy-${process.pid}-${this.id}${kind === 'search' ? '-search' : ''}.log`);
        this.peer = new McpPeer({
            onCall: call => this.#onToolCall(call),
            onCancelled: id => this.turn?.push({ type: 'tool_cancelled', id })
        });
    }

    async start() {
        const bridgeEnv = await this.peer.open();
        fs.rmSync(this.logFile, { force: true });
        const child = spawn(this.paths.binary, [
            'acp',
            '--agent', this.kind === 'search' ? AGY_SEARCH_AGENT_NAME : AGY_AGENT_NAME,
            '--ide-mcp-port', String(AGY_TOOL_SERVER_PORT),
            '--log-file', this.logFile,
            `--gemini_dir=${this.paths.home}`
        ], { cwd: this.paths.cwd, env: agyEnv(bridgeEnv), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        this.child = child;
        this.client = new AcpClient(child, {
            onUpdate: (sessionId, update) => this.#onUpdate(sessionId, update),
            onRequest: (method, params) => this.#onRequest(method, params)
        });
        this.client.closed.then(reason => this.#onExit(reason));
        this.stopLogWatch = watchAgyLog(this.logFile, failure => this.turn?.noteFailure(failure));

        await this.client.request('initialize', {
            protocolVersion: 1,
            clientInfo: { name: 'antigravity-claude-proxy', version: getPackageVersion() },
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }
        }, { timeoutMs: AGY_START_TIMEOUT_MS });
    }

    get busy() {
        return this.turn !== null;
    }

    /**
     * Open a conversation.
     * @returns {Promise<{ sessionId: string, configOptions: Object[] }>}
     */
    async newSession() {
        let result;
        try {
            result = await this.client.request('session/new', { cwd: this.paths.cwd, mcpServers: [] }, { timeoutMs: AGY_START_TIMEOUT_MS });
        } catch (error) {
            throw classifyAgyFailure(error.message);
        }
        this.sessionCount++;
        const model = (result.configOptions || []).find(option => option.id === 'model');
        this.models = (model?.options || []).map(option => option.value);
        return { sessionId: result.sessionId, configOptions: result.configOptions || [] };
    }

    /** @returns {Promise<Object[]>} The session's options after the change */
    async setOption(sessionId, configId, value) {
        try {
            const result = await this.client.request('session/set_config_option', { sessionId, configId, value }, { timeoutMs: AGY_START_TIMEOUT_MS });
            return result?.configOptions || [];
        } catch (error) {
            throw classifyAgyFailure(`could not set ${configId} to ${value}: ${error.message}`);
        }
    }

    /**
     * Show agy these tools, and make sure it can reach them.
     * @param {{ list: Object[], realName: Map<string,string>, key: string }} tools
     */
    async setTools(tools) {
        await this.peer.setTools(tools);
        if (tools.list.length && !await this.peer.waitUntilListed(TOOL_CONNECT_TIMEOUT_MS)) {
            throw classifyAgyFailure(`agy did not connect to the proxy's tool server (log: ${this.logFile})`);
        }
    }

    /**
     * Send a prompt; the reply arrives as events on the returned turn.
     * @param {string} sessionId
     * @param {Object[]} prompt - ACP content blocks
     */
    startTurn(sessionId, prompt) {
        const turn = new Turn(this, sessionId);
        this.turn = turn;
        this.reserved = false;
        this.client.request('session/prompt', { sessionId, prompt }).then(
            result => turn.settle({ type: 'done', result }),
            error => turn.settle({ type: 'failed', message: error.message })
        );
        return turn;
    }

    release(turn) {
        if (this.turn !== turn) return;
        this.turn = null;
        this.idleSince = Date.now();
        this.onChange(this);
    }

    /** Cancel the running turn; a process that does not react is replaced. */
    async cancelTurn(turn) {
        if (turn.settled || this.dead) return;
        this.client.notify('session/cancel', { sessionId: turn.sessionId });
        let timer;
        const timedOut = await Promise.race([
            turn.ended.then(() => false),
            new Promise((resolve) => { timer = setTimeout(resolve, AGY_CANCEL_TIMEOUT_MS, true); })
        ]);
        clearTimeout(timer);
        if (timedOut) {
            logger.warn(`[Agy] Process ${this.id} ignored a cancel; stopping it`);
            this.close();
        }
    }

    #onToolCall({ id, name, args, sessionId }) {
        const turn = this.turn;
        if (!turn || (sessionId && sessionId !== turn.sessionId)) {
            this.peer.answer(id, [{ type: 'text', text: 'This tool call belongs to a turn that has ended.' }], true);
            return;
        }
        turn.push({ type: 'tool_call', id, name, args });
    }

    #onUpdate(sessionId, update) {
        const turn = this.turn;
        if (!turn || sessionId !== turn.sessionId) return;
        const { sessionUpdate: kind, content } = update;
        if (kind === 'agent_message_chunk' && content?.text) {
            turn.push({ type: 'text', text: content.text });
        } else if (kind === 'agent_thought_chunk' && content?.text) {
            turn.push({ type: 'thinking', text: content.text });
        } else if (kind === 'usage_update' && update.used) {
            turn.contextTokens = update.used;
        } else if (kind === 'tool_call' && update.name === 'search_web') {
            turn.push({ type: 'search', query: update.args?.query || update.rawInput?.query || '' });
        } else if (kind === 'tool_call' || kind === 'tool_call_update') {
            // Client tools come through the tool server; this only shows life.
            turn.push({ type: 'activity' });
        }
    }

    #onRequest(method, params) {
        if (method !== 'session/request_permission') return null;
        const name = String(params.toolCall?.name || '');
        // The search agent may use agy's own search, and nothing else.
        const label = `${name} ${params.toolCall?.title || ''}`;
        if (this.kind === 'search' && /search_web|web search/i.test(label)) {
            const allow = (params.options || []).find(o => o.kind === 'allow_once' || o.kind === 'allow_always');
            if (allow) return { outcome: { outcome: 'selected', optionId: allow.optionId } };
        }
        const alias = name.startsWith(AGY_TOOL_PREFIX) ? name.slice(AGY_TOOL_PREFIX.length) : null;
        const ours = alias !== null && this.peer.tools.some(tool => tool.name === alias);
        const kinds = ours ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
        const option = (params.options || []).find(o => kinds.includes(o.kind));
        if (!ours) logger.warn(`[Agy] Refused agy's own tool "${name || params.toolCall?.title}"`);
        return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
    }

    #onExit(reason) {
        if (!this.dead) logger.warn(`[Agy] Process ${this.id}: ${reason}`);
        const turn = this.turn;
        this.close();
        turn?.settle({ type: 'failed', message: reason });
    }

    close() {
        if (this.dead) return;
        this.dead = true;
        this.stopLogWatch?.();
        this.peer.close();
        this.child?.kill();
        this.onChange(this);
    }
}

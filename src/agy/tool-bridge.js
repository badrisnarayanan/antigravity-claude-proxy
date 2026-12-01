/**
 * The MCP server agy reads the client's tools from. It runs inside the proxy,
 * behind a local socket (mcp-shim.js connects agy to it), so that a tool call
 * can wait for the client's result from a later HTTP request. Each agy process
 * connects with its own token.
 */

import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { logger } from '../utils/logger.js';
import { createLineReader } from './line-reader.js';

const TOKEN_BYTES = 24;

let serverPromise = null;
let socketPath = null;
const peers = new Map(); // token -> McpPeer

function newSocketPath() {
    const name = `agy-bridge-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    if (process.platform === 'win32') return `\\\\.\\pipe\\${name}`;
    // A private folder: other users of the machine cannot reach the socket.
    return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-')), `${name.slice(-12)}.sock`);
}

function handleConnection(socket) {
    let peer = null;
    socket.on('error', error => logger.debug(`[Agy] Tool bridge connection: ${error.message}`));
    socket.on('data', createLineReader((line) => {
        if (!peer) {
            peer = peers.get(line);
            if (peer) peer.attach(socket);
            else socket.destroy();
            return;
        }
        peer.receive(line);
    }));
    socket.on('close', () => peer?.detach(socket));
}

function startServer() {
    serverPromise ||= new Promise((resolve, reject) => {
        socketPath = newSocketPath();
        const server = net.createServer(handleConnection);
        server.once('error', (error) => {
            serverPromise = null;
            reject(error);
        });
        server.listen(socketPath, () => {
            server.unref();
            resolve(socketPath);
        });
    });
    return serverPromise;
}

/** One agy process's MCP connection. */
export class McpPeer {
    /**
     * @param {{ onCall: (call: { id: *, name: string, args: Object, sessionId: string|null }) => void,
     *           onCancelled: (id: *) => void }} handlers
     */
    constructor({ onCall, onCancelled }) {
        this.onCall = onCall;
        this.onCancelled = onCancelled;
        this.token = crypto.randomBytes(TOKEN_BYTES).toString('hex');
        this.socket = null;
        this.tools = [];
        this.toolsKey = '[]';
        this.listWaiters = [];
        this.listed = false;
    }

    /** Register the peer and give the environment its shim needs. */
    async open() {
        const address = await startServer();
        peers.set(this.token, this);
        return { AGY_BRIDGE_SOCKET: address, AGY_BRIDGE_TOKEN: this.token };
    }

    attach(socket) {
        this.socket = socket;
    }

    detach(socket) {
        if (this.socket === socket) this.socket = null;
    }

    #send(message) {
        if (this.socket?.writable) this.socket.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    }

    /**
     * Change the tools agy sees. Resolves once agy has read the new list, or
     * after `waitMs` if it does not ask.
     * @param {{ list: Object[], key: string }} tools
     */
    async setTools(tools, waitMs = 5000) {
        const changed = tools.key !== this.toolsKey;
        this.tools = tools.list;
        this.toolsKey = tools.key;
        if (!changed || !this.listed) return;
        const read = this.#nextList(waitMs);
        this.#send({ method: 'notifications/tools/list_changed' });
        await read;
    }

    /** Resolves true once agy has read the tool list, false after `waitMs`. */
    waitUntilListed(waitMs) {
        return this.listed ? Promise.resolve(true) : this.#nextList(waitMs);
    }

    #nextList(waitMs) {
        return new Promise((resolve) => {
            const timer = setTimeout(resolve, waitMs, false);
            this.listWaiters.push((read) => {
                clearTimeout(timer);
                resolve(read);
            });
        });
    }

    /** Answer a tool call that was passed to onCall. */
    answer(id, content, isError = false) {
        this.#send({ id, result: { content, ...(isError ? { isError: true } : {}) } });
    }

    receive(line) {
        let message;
        try {
            message = JSON.parse(line);
        } catch {
            logger.debug(`[Agy] Tool bridge got invalid JSON: ${line.slice(0, 200)}`);
            return;
        }
        const { id, method, params } = message;
        if (method === undefined) return;
        if (id === undefined) {
            // roots/list_changed and initialized need nothing from us.
            if (method === 'notifications/cancelled') this.onCancelled(params?.requestId);
            return;
        }

        if (method === 'initialize') {
            this.#send({
                id,
                result: {
                    protocolVersion: params?.protocolVersion || '2025-11-25',
                    capabilities: { tools: { listChanged: true } },
                    serverInfo: { name: 'claude-code-tools', version: '1.0.0' }
                }
            });
        } else if (method === 'tools/list') {
            this.#send({ id, result: { tools: this.tools } });
            this.listed = true;
            for (const resolve of this.listWaiters.splice(0)) resolve(true);
        } else if (method === 'tools/call') {
            this.onCall({
                id,
                name: params?.name,
                args: params?.arguments || {},
                sessionId: params?._meta?.['antigravity.google/conversation_id'] || null
            });
        } else if (method === 'ping') {
            this.#send({ id, result: {} });
        } else if (method === 'resources/list') {
            this.#send({ id, result: { resources: [] } });
        } else if (method === 'resources/templates/list') {
            this.#send({ id, result: { resourceTemplates: [] } });
        } else {
            // Includes server/discover, a newer method agy tries first.
            this.#send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
        }
    }

    close() {
        peers.delete(this.token);
        this.socket?.destroy();
        this.socket = null;
        for (const resolve of this.listWaiters.splice(0)) resolve(false);
    }
}

/** Remove the socket folder on exit. */
export function removeBridgeFiles() {
    if (socketPath && process.platform !== 'win32') {
        fs.rmSync(path.dirname(socketPath), { recursive: true, force: true });
    }
}

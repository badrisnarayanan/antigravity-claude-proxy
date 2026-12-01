/**
 * Minimal Agent Client Protocol client: newline-delimited JSON-RPC over the
 * stdio of an `agy acp` process.
 */

import { logger } from '../utils/logger.js';
import { createLineReader } from './line-reader.js';

const STDERR_TAIL = 2000;

export class AcpClient {
    /**
     * @param {import('child_process').ChildProcess} child
     * @param {{ onUpdate: (sessionId: string, update: Object) => void,
     *           onRequest: (method: string, params: Object) => Object|null }} handlers
     */
    constructor(child, { onUpdate, onRequest }) {
        this.child = child;
        this.onUpdate = onUpdate;
        this.onRequest = onRequest;
        this.nextId = 1;
        this.pending = new Map();
        this.stderrTail = '';
        this.closedReason = null;

        this.closed = new Promise(resolve => {
            const finish = (reason) => {
                if (this.closedReason) return;
                this.closedReason = reason;
                for (const { reject } of this.pending.values()) reject(new Error(reason));
                this.pending.clear();
                resolve(reason);
            };
            child.on('error', error => finish(`agy could not start: ${error.message}`));
            child.on('exit', (code, signal) => finish(
                `agy exited (${signal || `code ${code}`})${this.stderrTail ? `: ${this.stderrTail.trim().slice(-400)}` : ''}`
            ));
        });

        child.stdin.on('error', error => logger.debug(`[Agy] stdin: ${error.message}`));
        child.stderr?.on('data', data => { this.stderrTail = (this.stderrTail + data).slice(-STDERR_TAIL); });
        child.stdout.on('data', createLineReader(line => this.#handleLine(line)));
    }

    #send(message) {
        if (this.closedReason || !this.child.stdin.writable) return;
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    }

    /**
     * @param {string} method
     * @param {Object} params
     * @param {{ timeoutMs?: number }} [options] - No timeout when omitted
     */
    request(method, params, { timeoutMs } = {}) {
        if (this.closedReason) return Promise.reject(new Error(this.closedReason));
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            let timer = null;
            const settle = (done) => (value) => {
                clearTimeout(timer);
                this.pending.delete(id);
                done(value);
            };
            this.pending.set(id, { resolve: settle(resolve), reject: settle(reject) });
            if (timeoutMs) {
                timer = setTimeout(() => this.pending.get(id)?.reject(new Error(`${method} timed out after ${timeoutMs}ms`)), timeoutMs);
            }
            this.#send({ id, method, params });
        });
    }

    notify(method, params) {
        this.#send({ method, params });
    }

    #handleLine(line) {
        let message;
        try {
            message = JSON.parse(line);
        } catch {
            logger.debug(`[Agy] Ignoring non-JSON output: ${line.slice(0, 200)}`);
            return;
        }

        if (message.method === undefined) {
            const waiting = this.pending.get(message.id);
            if (!waiting) return;
            if (message.error) {
                const { message: text, data } = message.error;
                waiting.reject(new Error(data ? `${text}: ${JSON.stringify(data).slice(0, 400)}` : text));
            } else {
                waiting.resolve(message.result);
            }
        } else if (message.id !== undefined) {
            const result = this.onRequest(message.method, message.params || {});
            this.#send(result
                ? { id: message.id, result }
                : { id: message.id, error: { code: -32601, message: `Not supported: ${message.method}` } });
        } else if (message.method === 'session/update') {
            this.onUpdate(message.params?.sessionId, message.params?.update || {});
        }
    }
}

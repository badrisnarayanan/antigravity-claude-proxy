/**
 * The agy processes, and handing a free one to a request.
 */

import { execFile } from 'child_process';
import { logger } from '../utils/logger.js';
import { accountStamp, agyEnv, findAgyBinary, getAgyHome, getAgyVersion } from './binary.js';
import {
    AGY_IDLE_PROCESS_MS, AGY_MAX_PROCESSES, AGY_MAX_SEARCH_PROCESSES, AGY_MAX_SESSIONS_PER_PROCESS, AGY_MIN_VERSION,
    AGY_START_TIMEOUT_MS
} from './constants.js';
import { agyNotInstalledError, agyOverloadedError, classifyAgyFailure } from './errors.js';
import { AgyWorker } from './worker.js';
import { prepareWorkspace } from './workspace.js';

const REAP_INTERVAL_MS = 60000;
const LEASE_TIMEOUT_MS = 120000;
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const KEEP_CONVERSATIONS = '7d';

const olderThan = (version, minimum) => version.localeCompare(minimum, undefined, { numeric: true }) < 0;

export class WorkerPool {
    /**
     * @param {() => Promise<boolean>} reclaim - Free a process held by a turn
     *   that waits for its client; false when there is none
     * @param {(worker: AgyWorker) => void} onWorkerGone
     */
    constructor({ reclaim, onWorkerGone }) {
        this.reclaim = reclaim;
        this.onWorkerGone = onWorkerGone;
        /** @type {Set<AgyWorker>} */
        this.workers = new Set();
        this.waiters = new Set();
        this.checkedBinary = null;
        this.reaper = null;
        this.prunedAt = 0;
        this.stamp = null;
    }

    /** Replace processes that still use an earlier sign-in. */
    syncAccount() {
        const stamp = accountStamp();
        if (this.stamp !== null && stamp !== this.stamp) this.retireAll();
        this.stamp = stamp;
    }

    // Every conversation stays on disk; the proxy's own folder is kept small.
    #pruneConversations(binary, home) {
        // A folder the user chose may hold conversations they want.
        if (process.env.AGY_GEMINI_DIR || Date.now() - this.prunedAt < PRUNE_INTERVAL_MS) return;
        this.prunedAt = Date.now();
        const args = [`--gemini_dir=${home}`, 'conversations', 'clean', '--older-than', KEEP_CONVERSATIONS, '--yes'];
        execFile(binary, args, { env: agyEnv(), timeout: AGY_START_TIMEOUT_MS }, (error) => {
            if (error) logger.debug(`[Agy] Could not delete old conversations: ${error.message}`);
        });
    }

    async #binary() {
        const binary = findAgyBinary();
        if (!binary) throw agyNotInstalledError();
        if (this.checkedBinary !== binary) {
            const version = await getAgyVersion(binary);
            if (version && olderThan(version, AGY_MIN_VERSION)) {
                throw agyNotInstalledError(`agy ${version} is too old; version ${AGY_MIN_VERSION} or newer is needed`);
            }
            this.checkedBinary = binary;
        }
        return binary;
    }

    #changed(worker) {
        if (worker.dead) {
            this.workers.delete(worker);
            this.onWorkerGone(worker);
        } else if (!worker.busy && (worker.retiring || worker.sessionCount >= AGY_MAX_SESSIONS_PER_PROCESS)) {
            worker.close();
        }
        for (const wake of this.waiters) wake();
    }

    async #start(kind) {
        const worker = { starting: true, kind };
        // Hold the place while starting, so concurrent requests count it.
        this.workers.add(worker);
        let started;
        try {
            const binary = await this.#binary();
            const home = getAgyHome();
            started = new AgyWorker({ binary, home, ...prepareWorkspace(home) }, w => this.#changed(w), kind);
            started.reserved = true;
            await started.start();
            this.#pruneConversations(binary, home);
        } catch (error) {
            started?.close();
            if (error.anthropic) throw error;
            throw classifyAgyFailure(error.message);
        } finally {
            this.workers.delete(worker);
            for (const wake of this.waiters) wake();
        }
        this.workers.add(started);
        this.reaper ||= setInterval(() => this.#reap(), REAP_INTERVAL_MS).unref();
        return started;
    }

    #isFree(worker, kind = 'chat') {
        return !worker.starting && !worker.dead && !worker.busy && !worker.reserved && !worker.retiring && worker.kind === kind;
    }

    /** Take a particular process if it is free. */
    tryLease(worker) {
        if (!this.workers.has(worker) || !this.#isFree(worker)) return false;
        worker.reserved = true;
        return true;
    }

    /**
     * Reserve a free process, starting one or waiting when none is free. The
     * caller starts a turn on it or hands it back with `unreserve`.
     * @param {AbortSignal} [signal]
     * @param {'chat'|'search'} [kind]
     */
    async lease(signal, kind = 'chat') {
        const deadline = Date.now() + LEASE_TIMEOUT_MS;
        for (;;) {
            signal?.throwIfAborted();
            const free = [...this.workers].find(worker => this.#isFree(worker, kind));
            if (free) {
                free.reserved = true;
                return free;
            }
            const limit = kind === 'search' ? AGY_MAX_SEARCH_PROCESSES : AGY_MAX_PROCESSES;
            if ([...this.workers].filter(worker => worker.kind === kind).length < limit) return this.#start(kind);
            // Only a chat turn waiting for its client can be paused for room.
            if (kind === 'chat' && await this.reclaim()) continue;
            if (Date.now() >= deadline) {
                throw agyOverloadedError(`All ${limit} agy ${kind} processes are busy. Try again shortly.`);
            }
            await this.#nextChange(deadline - Date.now(), signal);
        }
    }

    #nextChange(timeoutMs, signal) {
        return new Promise((resolve) => {
            const done = () => {
                clearTimeout(timer);
                this.waiters.delete(done);
                signal?.removeEventListener('abort', done);
                resolve();
            };
            const timer = setTimeout(done, timeoutMs);
            this.waiters.add(done);
            signal?.addEventListener('abort', done, { once: true });
        });
    }

    unreserve(worker) {
        worker.reserved = false;
        if (!worker.dead) this.#changed(worker);
    }

    #reap() {
        for (const worker of this.workers) {
            if (this.#isFree(worker, worker.kind) && Date.now() - worker.idleSince > AGY_IDLE_PROCESS_MS) {
                logger.debug(`[Agy] Closing idle process ${worker.id}`);
                worker.close();
            }
        }
    }

    /** Close idle processes now and busy ones when their turn ends. */
    retireAll() {
        for (const worker of this.workers) {
            if (worker.starting) continue;
            worker.retiring = true;
            if (!worker.busy && !worker.reserved) worker.close();
        }
        this.checkedBinary = null;
    }

    closeAll() {
        for (const worker of this.workers) worker.close?.();
        clearInterval(this.reaper);
        this.reaper = null;
    }
}

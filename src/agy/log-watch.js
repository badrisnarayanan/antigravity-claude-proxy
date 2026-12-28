/**
 * agy retries failed model calls without telling the client, and records each
 * failure only in its log file. This follows that file.
 */

import fs from 'fs';
import { logger } from '../utils/logger.js';
import { createLineReader } from './line-reader.js';

const POLL_MS = 1000;
const MAX_CHUNK = 1024 * 1024;
// Failures of the reply itself. agy's own side calls (titles, monitors) fail
// with other lines and do not concern the client.
const ATTEMPT_FAILED = /\bRun: attempt (\d+) failed \((.*)\)(?:, retrying in \S+)?\s*$/;

/**
 * @param {string} file
 * @param {(failure: { attempt: number, detail: string }) => void} onFailure
 * @returns {() => void} Stop watching
 */
export function watchAgyLog(file, onFailure) {
    let position = 0;
    let reading = false;
    const read = createLineReader((line) => {
        const match = line.match(ATTEMPT_FAILED);
        if (match) onFailure({ attempt: Number(match[1]), detail: match[2] });
    });

    const timer = setInterval(async () => {
        if (reading) return;
        reading = true;
        try {
            const handle = await fs.promises.open(file, 'r');
            try {
                const { size } = await handle.stat();
                if (size < position) position = 0;
                const length = Math.min(size - position, MAX_CHUNK);
                if (length > 0) {
                    const buffer = Buffer.alloc(length);
                    const { bytesRead } = await handle.read(buffer, 0, length, position);
                    position += bytesRead;
                    read(buffer.subarray(0, bytesRead));
                }
            } finally {
                await handle.close();
            }
        } catch (error) {
            // agy creates the file shortly after it starts.
            if (error.code !== 'ENOENT') logger.debug(`[Agy] Could not read the agy log: ${error.message}`);
        } finally {
            reading = false;
        }
    }, POLL_MS);
    timer.unref();
    return () => clearInterval(timer);
}

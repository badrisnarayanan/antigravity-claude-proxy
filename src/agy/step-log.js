/**
 * agy reports a failed model call as an ordinary reply that ends with
 * `end_turn`. Its conversation database ends such a turn with an error step,
 * which is how a failure is told from an answer (as t3code does).
 */

import fs from 'fs';
import path from 'path';
import { loadDatabaseModule } from '../auth/database.js';
import { logger } from '../utils/logger.js';

const ERROR_STEP_TYPE = 17;
const MAX_PAYLOAD_BYTES = 16384;
const ERROR_TEXT = /Agent execution terminated due to error\.?\s*(.*)|((?:Error \d{3}, Message:|[A-Z_]{4,} \(code \d{3}\):|RESOURCE_EXHAUSTED).*)/s;

function readConversation(home, sessionId, read) {
    const file = path.join(home, 'antigravity-cli', 'conversations', `${sessionId}.db`);
    if (!/^[\w-]+$/.test(sessionId) || !fs.existsSync(file)) return null;
    try {
        const Database = loadDatabaseModule();
        const database = new Database(file, { readonly: true });
        try {
            return read(database);
        } finally {
            database.close();
        }
    } catch (error) {
        logger.debug(`[Agy] Could not read the conversation database: ${error.message}`);
        return null;
    }
}

/** Index of the newest step of a conversation, or -1. */
export function lastStepIndex(home, sessionId) {
    return readConversation(home, sessionId, db => db.prepare('SELECT max(idx) AS idx FROM steps').get()?.idx) ?? -1;
}

/**
 * The error a turn ended with, or null when it ended with anything else.
 * @param {string} home - agy's folder
 * @param {string} sessionId
 * @param {number} sinceIndex - Newest step before the turn
 * @returns {string|null}
 */
export function turnErrorText(home, sessionId, sinceIndex) {
    const step = readConversation(home, sessionId, db => db
        .prepare('SELECT step_type AS type, substr(step_payload, 1, ?) AS payload FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1')
        .get(MAX_PAYLOAD_BYTES, sinceIndex));
    if (step?.type !== ERROR_STEP_TYPE) return null;
    // The payload is a protobuf message; its readable parts hold the error.
    const readable = Buffer.from(step.payload || '').toString('utf8').replace(/[^\x20-\x7e]+/g, ' ');
    const match = readable.match(ERROR_TEXT);
    return (match?.[1] || match?.[2] || 'agy stopped this turn because of an error').slice(0, 600);
}

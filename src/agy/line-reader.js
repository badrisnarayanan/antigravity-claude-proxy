/**
 * Split a byte stream into lines. Returns the handler for its 'data' events.
 * Decoding is per stream, so a multi-byte character split between two chunks
 * stays intact.
 */

import { StringDecoder } from 'string_decoder';

/**
 * @param {(line: string) => void} onLine - Called for each non-empty line
 * @returns {(chunk: Buffer) => void}
 */
export function createLineReader(onLine) {
    const decoder = new StringDecoder('utf8');
    // Pieces of the unfinished line, joined only once it ends: one line can be
    // megabytes (an image), and rebuilding a string per chunk is quadratic.
    let parts = [];
    return (chunk) => {
        let text = decoder.write(chunk);
        let end = text.indexOf('\n');
        while (end >= 0) {
            parts.push(text.slice(0, end));
            const line = parts.join('').trim();
            parts = [];
            text = text.slice(end + 1);
            end = text.indexOf('\n');
            if (line) onLine(line);
        }
        if (text) parts.push(text);
    };
}

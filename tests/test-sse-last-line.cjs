/**
 * Last SSE line without a newline is still parsed (#440) (unit, no server needed)
 *
 * Both the non-streaming SSE parser and the streaming converter must handle
 * a final "data:" line that the server did not end with a newline.
 */
const assert = require('node:assert/strict');

function sseBody(chunks) {
    const encoder = new TextEncoder();
    return {
        body: new ReadableStream({
            start(controller) {
                for (const c of chunks) controller.enqueue(typeof c === 'string' ? encoder.encode(c) : c);
                controller.close();
            }
        })
    };
}

const line = 'data: ' + JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: 'hello' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 } } });

async function collect(gen) {
    const events = [];
    for await (const e of gen) events.push(e);
    return events;
}

async function runTests() {
    const { parseThinkingSSEResponse } = await import('../src/cloudcode/sse-parser.js');
    const { streamSSEResponse } = await import('../src/cloudcode/sse-streamer.js');
    let passed = 0;
    const ok = (name) => { passed++; console.log(`PASS: ${name}`); };

    for (const [label, chunks] of [
        ['with trailing newline', [line + '\n']],
        ['without trailing newline', [line]],
        ['without newline, split across chunks', [line.slice(0, 20), line.slice(20)]]
    ]) {
        const res = await parseThinkingSSEResponse(sseBody(chunks), 'gemini-3-flash');
        assert.deepEqual(res.content, [{ type: 'text', text: 'hello' }], label);
        assert.equal(res.usage.input_tokens, 3, label);
        assert.equal(res.usage.output_tokens, 1, label);
        ok(`sse-parser: ${label}`);

        const events = await collect(streamSSEResponse(sseBody(chunks), 'gemini-3-flash'));
        const text = events.filter(e => e.delta?.type === 'text_delta').map(e => e.delta.text).join('');
        assert.equal(text, 'hello', label);
        const delta = events.find(e => e.type === 'message_delta');
        assert.equal(delta.usage.output_tokens, 1, label);
        assert.equal(delta.delta.stop_reason, 'end_turn', label);
        ok(`sse-streamer: ${label}`);
    }

    // A multi-byte character split between chunks, with no final newline
    const multi = 'data: ' + JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: 'héllo ✓' }] }, finishReason: 'STOP' }] } });
    const bytes = new TextEncoder().encode(multi);
    const cut = bytes.length - 4; // inside the 3-byte check mark
    const res = await parseThinkingSSEResponse(sseBody([bytes.slice(0, cut), bytes.slice(cut)]), 'gemini-3-flash');
    assert.equal(res.content[0].text, 'héllo ✓');
    ok('sse-parser: multi-byte character split across the last two chunks');

    // Two events, the second one unterminated: both are kept
    const two = [line + '\n\n', line.replace('hello', ' world')];
    const res2 = await parseThinkingSSEResponse(sseBody(two), 'gemini-3-flash');
    assert.equal(res2.content[0].text, 'hello world');
    ok('sse-parser: earlier events plus an unterminated last one');

    console.log(`\n${passed} passed, 0 failed`);
}

runTests().catch(err => { console.error('FAIL:', err.message); process.exit(1); });

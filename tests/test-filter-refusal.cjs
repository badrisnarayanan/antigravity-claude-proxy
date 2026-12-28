/**
 * Google content filters map to stop_reason "refusal" (#441) (unit, no server needed)
 *
 * SAFETY, RECITATION, BLOCKLIST, PROHIBITED_CONTENT, SPII (and the image
 * variants) or a blocked prompt must not look like a normal end_turn, in the
 * non-streaming and the streaming path. A filtered stream with no content is a
 * refusal, not an empty reply to retry.
 */
const assert = require('node:assert/strict');

function sseBody(events) {
    const payload = events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('');
    const encoder = new TextEncoder();
    return { body: new ReadableStream({ start(c) { c.enqueue(encoder.encode(payload)); c.close(); } }) };
}
const cand = (parts, finishReason, extra = {}) => ({ response: { candidates: [{ content: { role: 'model', parts }, finishReason }], ...extra } });
async function collect(gen) { const out = []; for await (const e of gen) out.push(e); return out; }

async function runTests() {
    const { convertGoogleToAnthropic } = await import('../src/format/response-converter.js');
    const { parseThinkingSSEResponse } = await import('../src/cloudcode/sse-parser.js');
    const { streamSSEResponse } = await import('../src/cloudcode/sse-streamer.js');
    const { assertGeminiStructuredResponse } = await import('../src/format/structured-output.js');
    let passed = 0;
    const ok = (name) => { passed++; console.log(`PASS: ${name}`); };
    const model = 'gemini-3-flash';

    for (const fr of ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY']) {
        assert.equal(convertGoogleToAnthropic(cand([], fr), model).stop_reason, 'refusal', fr);
    }
    ok('convert: filter finish reasons -> refusal');

    const partial = convertGoogleToAnthropic(cand([{ text: 'partial' }], 'RECITATION'), model);
    assert.equal(partial.stop_reason, 'refusal');
    assert.deepEqual(partial.content, [{ type: 'text', text: 'partial' }]);
    ok('convert: partial text is kept with refusal');

    for (const [fr, want] of [['STOP', 'end_turn'], ['MAX_TOKENS', 'max_tokens'], ['OTHER', 'end_turn'], ['MALFORMED_FUNCTION_CALL', 'end_turn'], [undefined, 'end_turn']]) {
        assert.equal(convertGoogleToAnthropic(cand([{ text: 'x' }], fr), model).stop_reason, want, String(fr));
    }
    ok('convert: other finish reasons unchanged');

    const call = { functionCall: { name: 'get_weather', args: { city: 'Paris' } } };
    assert.equal(convertGoogleToAnthropic(cand([call], 'SAFETY'), model).stop_reason, 'tool_use');
    ok('convert: a tool call still wins');

    const blocked = convertGoogleToAnthropic({ response: { promptFeedback: { blockReason: 'SAFETY' } } }, model);
    assert.equal(blocked.stop_reason, 'refusal');
    ok('convert: blocked prompt (promptFeedback.blockReason, no candidates) -> refusal');

    const parsed = await parseThinkingSSEResponse(sseBody([cand([{ text: 'Once upon' }], undefined), cand([], 'RECITATION')]), model);
    assert.equal(parsed.stop_reason, 'refusal');
    assert.equal(parsed.content[0].text, 'Once upon');
    ok('sse-parser: RECITATION after text -> refusal');

    const parsedBlocked = await parseThinkingSSEResponse(sseBody([{ response: { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } } }]), model);
    assert.equal(parsedBlocked.stop_reason, 'refusal');
    ok('sse-parser: blocked prompt -> refusal');

    // Streaming, text then SAFETY
    let events = await collect(streamSSEResponse(sseBody([cand([{ text: 'Hel' }], undefined), cand([], 'SAFETY')]), model));
    assert.equal(events.find(e => e.type === 'message_delta').delta.stop_reason, 'refusal');
    assert.equal(events.filter(e => e.delta?.type === 'text_delta').map(e => e.delta.text).join(''), 'Hel');
    ok('stream: text then SAFETY -> refusal');

    // Streaming, SAFETY with no parts: no EmptyResponseError, a proper refusal message
    events = await collect(streamSSEResponse(sseBody([cand([], 'SAFETY', { usageMetadata: { promptTokenCount: 7 } })]), model));
    assert.deepEqual(events.map(e => e.type), ['message_start', 'message_delta', 'message_stop']);
    assert.equal(events[1].delta.stop_reason, 'refusal');
    assert.equal(events[0].message.usage.input_tokens, 7);
    ok('stream: SAFETY with no content -> refusal message, not an empty-response retry');

    events = await collect(streamSSEResponse(sseBody([{ response: { promptFeedback: { blockReason: 'SAFETY' } } }]), model));
    assert.equal(events.find(e => e.type === 'message_delta').delta.stop_reason, 'refusal');
    ok('stream: blocked prompt -> refusal');

    // Streaming, a genuinely empty reply still throws for the retry logic
    await assert.rejects(collect(streamSSEResponse(sseBody([cand([], 'STOP')]), model)), /No content parts/);
    ok('stream: empty STOP reply still throws EmptyResponseError');

    // Structured output: a refusal is returned as is, not turned into an error
    const req = { model, output_config: { format: { type: 'json_schema', schema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } } } };
    assert.doesNotThrow(() => assertGeminiStructuredResponse(req, { model, stop_reason: 'refusal', content: [{ type: 'text', text: '' }] }));
    assert.throws(() => assertGeminiStructuredResponse(req, { model, stop_reason: 'end_turn', content: [{ type: 'text', text: '' }] }));
    ok('structured output: refusal passes through, empty end_turn still rejected');

    console.log(`\n${passed} passed, 0 failed`);
}

runTests().catch(err => { console.error('FAIL:', err.message); process.exit(1); });

/**
 * tool_result is_error is kept (#439) (unit, no server needed)
 *
 * A failed tool call must not convert to the same functionResponse as a
 * successful one. Gemini models get the failure under an "error" key.
 */
const assert = require('node:assert/strict');

async function runTests() {
    const { convertContentToParts } = await import('../src/format/content-converter.js');
    let passed = 0;
    const ok = (name) => { passed++; console.log(`PASS: ${name}`); };

    const failed = { type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'command failed' };
    const succeeded = { type: 'tool_result', tool_use_id: 't1', content: 'command failed' };

    // Gemini: string content
    const gErr = convertContentToParts([failed], false, true);
    const gOk = convertContentToParts([succeeded], false, true);
    assert.deepEqual(gErr[0].functionResponse.response, { error: 'command failed' });
    assert.deepEqual(gOk[0].functionResponse.response, { result: 'command failed' });
    assert.notDeepEqual(gErr, gOk);
    ok('Gemini: failed string result carries error, success keeps result');

    // Gemini: array content with text
    const gArr = convertContentToParts([{ ...failed, content: [{ type: 'text', text: 'line 1' }, { type: 'text', text: 'line 2' }] }], false, true);
    assert.deepEqual(gArr[0].functionResponse.response, { error: 'line 1\nline 2' });
    ok('Gemini: failed array result joins text under error');

    // Gemini: image in a failed result is still deferred to the end
    const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
    const gImg = convertContentToParts([{ ...failed, content: [img] }], false, true);
    assert.deepEqual(gImg[0].functionResponse.response, { error: 'Image attached' });
    assert.equal(gImg[1].inlineData.mimeType, 'image/png');
    ok('Gemini: failed result with only an image keeps the image');

    // is_error: false behaves like a success
    const gFalse = convertContentToParts([{ ...failed, is_error: false }], false, true);
    assert.deepEqual(gFalse[0].functionResponse.response, { result: 'command failed' });
    ok('is_error false is a normal result');

    // Claude models: shape unchanged (Cloud Code handling of extra keys unverified)
    const cErr = convertContentToParts([failed], true, false);
    assert.deepEqual(cErr[0].functionResponse, { name: 't1', response: { result: 'command failed' }, id: 't1' });
    ok('Claude: failed result shape unchanged');

    console.log(`\n${passed} passed, 0 failed`);
}

runTests().catch(err => { console.error('FAIL:', err.message); process.exit(1); });

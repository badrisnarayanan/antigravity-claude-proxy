/**
 * functionResponse.name preserves tool name across multi-turn tool calls (unit, no server needed)
 *
 * Gemini/Google requires functionResponse.name to match the original functionCall.name
 * (e.g. "read_file"), NOT the synthetic Anthropic tool_use ID ("toolu_<hex>").
 */
const assert = require('node:assert/strict');

async function runTests() {
    const { convertContentToParts } = await import('../src/format/content-converter.js');
    const { convertAnthropicToGoogle } = await import('../src/format/request-converter.js');
    let passed = 0;
    const ok = (name) => { passed++; console.log(`PASS: ${name}`); };

    // 1. Gemini multi-turn tool_use + tool_result (including parallel calls and is_error: true)
    const geminiReq = convertAnthropicToGoogle({
        model: 'gemini-2.5-pro',
        messages: [
            { role: 'user', content: 'Read two files' },
            {
                role: 'assistant',
                content: [
                    { type: 'tool_use', id: 'toolu_01ABC', name: 'read_file', input: { path: 'a.js' } },
                    { type: 'tool_use', id: 'toolu_02DEF', name: 'grep_search', input: { query: 'foo' } }
                ]
            },
            {
                role: 'user',
                content: [
                    { type: 'tool_result', tool_use_id: 'toolu_01ABC', content: 'file contents' },
                    { type: 'tool_result', tool_use_id: 'toolu_02DEF', is_error: true, content: 'no matches' }
                ]
            }
        ]
    });

    const geminiUserParts = geminiReq.contents[2].parts;
    assert.equal(geminiUserParts[0].functionResponse.name, 'read_file');
    assert.equal('id' in geminiUserParts[0].functionResponse, false);
    assert.deepEqual(geminiUserParts[0].functionResponse.response, { result: 'file contents' });

    assert.equal(geminiUserParts[1].functionResponse.name, 'grep_search');
    assert.equal('id' in geminiUserParts[1].functionResponse, false);
    assert.deepEqual(geminiUserParts[1].functionResponse.response, { error: 'no matches' });
    ok('Gemini: multi-turn parallel tool_result uses tool names and omits id');

    // 2. Claude multi-turn tool_use + tool_result
    const claudeReq = convertAnthropicToGoogle({
        model: 'claude-sonnet-4-5',
        messages: [
            { role: 'user', content: 'Read a file' },
            {
                role: 'assistant',
                content: [
                    { type: 'tool_use', id: 'toolu_01ABC', name: 'read_file', input: { path: 'a.js' } }
                ]
            },
            {
                role: 'user',
                content: [
                    { type: 'tool_result', tool_use_id: 'toolu_01ABC', content: 'file contents' }
                ]
            }
        ]
    });

    const claudeFr = claudeReq.contents[2].parts[0].functionResponse;
    assert.equal(claudeFr.name, 'read_file');
    assert.equal(claudeFr.id, 'toolu_01ABC');
    ok('Claude: multi-turn tool_result uses tool name and preserves id');

    // 3. Direct convertContentToParts fallback when toolNamesById is omitted or unknown
    const fallbackParts = convertContentToParts(
        [{ type: 'tool_result', tool_use_id: 'toolu_UNKNOWN', content: 'ok' }],
        false,
        true
    );
    assert.equal(fallbackParts[0].functionResponse.name, 'toolu_UNKNOWN');
    assert.equal('id' in fallbackParts[0].functionResponse, false);
    ok('Direct convertContentToParts: falls back to tool_use_id when map is omitted');

    const mapMissParts = convertContentToParts(
        [{ type: 'tool_result', tool_use_id: 'toolu_MISSING', content: 'ok' }],
        false,
        true,
        new Map([['toolu_01ABC', 'read_file']])
    );
    assert.equal(mapMissParts[0].functionResponse.name, 'toolu_MISSING');
    ok('Direct convertContentToParts: falls back to tool_use_id when not in map');

    console.log(`\n${passed} passed, 0 failed`);
}

runTests().catch(err => { console.error('FAIL:', err.message); process.exit(1); });

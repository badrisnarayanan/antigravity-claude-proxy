/**
 * Test the agy backend against a fake agy (tests/helpers/fake-agy.mjs): turns,
 * tool calls across requests, session reuse, failures and edge cases. No
 * server, network or Google account is needed.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-test-'));
const STATE = path.join(TEMP, 'state');
const AGY_HOME = path.join(TEMP, 'agy-home');
fs.mkdirSync(STATE, { recursive: true });
fs.mkdirSync(path.join(TEMP, '.config', 'antigravity-proxy'), { recursive: true });
fs.writeFileSync(path.join(TEMP, '.config', 'antigravity-proxy', 'config.json'), JSON.stringify({
    agy: { maxProcesses: 2, responseTimeoutSeconds: 2, toolWaitMs: 2500 },
    streamPingIntervalMs: 200
}));
Object.assign(process.env, {
    HOME: TEMP,
    USERPROFILE: TEMP,
    AGY_BIN: path.join(__dirname, 'helpers', 'fake-agy.mjs'),
    AGY_GEMINI_DIR: AGY_HOME,
    FAKE_AGY_STATE: STATE,
    GEMINI_API_KEY: 'must-not-reach-agy'
});

async function runTests() {
    console.log('╔══════════════════════════════════════════════════════════════╗');
    console.log('║                  AGY BACKEND TEST SUITE                      ║');
    console.log('╚══════════════════════════════════════════════════════════════╝\n');

    fs.chmodSync(process.env.AGY_BIN, 0o755);
    const agy = await import('../src/agy/index.js');
    const account = await import('../src/agy/account.js');

    let passed = 0;
    let failed = 0;

    async function test(name, fn) {
        try {
            await fn();
            console.log(`✓ ${name}`);
            passed++;
        } catch (e) {
            console.log(`✗ ${name}`);
            console.log(`  Error: ${e.message}`);
            failed++;
        }
    }

    function assert(cond, msg) {
        if (!cond) throw new Error(msg);
    }

    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const journalFile = path.join(STATE, 'journal.jsonl');
    const journal = () => (fs.existsSync(journalFile)
        ? fs.readFileSync(journalFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
        : []);
    const since = (mark) => journal().slice(mark);
    const entries = (mark, event) => since(mark).filter(e => e.event === event);

    const TOOLS = [{
        name: 'Read',
        description: 'Read a file',
        input_schema: { type: 'object', properties: { q: { type: 'string' } } }
    }, {
        name: 'Bash',
        description: 'Run a command',
        input_schema: { type: 'object', properties: { q: { type: 'string' } } }
    }];

    const request = (text, extra = {}) => ({
        model: 'claude-opus-5-5',
        max_tokens: 1000,
        system: 'You are a test.',
        messages: [{ role: 'user', content: text }],
        ...extra
    });
    const textOf = (message) => message.content.filter(b => b.type === 'text').map(b => b.text).join('');
    const toolUses = (message) => message.content.filter(b => b.type === 'tool_use');
    const resultFor = (use, content, isError) => ({
        type: 'tool_result', tool_use_id: use.id, content, ...(isError ? { is_error: true } : {})
    });
    /** The request that follows `message` in the same conversation. */
    const next = (req, message, content) => ({
        ...req,
        messages: [...req.messages, { role: 'assistant', content: message.content }, { role: 'user', content }]
    });
    async function failure(promise) {
        try {
            await promise;
        } catch (error) {
            return error;
        }
        throw new Error('expected the request to fail');
    }
    async function collect(generator) {
        const events = [];
        for await (const event of generator) events.push(event);
        return events;
    }

    // ----- Replies -----

    await test('text and thinking come back as Anthropic blocks', async () => {
        const message = await agy.sendMessage(request('SCENARIO:hello', { thinking: { type: 'enabled', budget_tokens: 2000 } }));
        assert(message.content[0].type === 'thinking' && message.content[0].thinking === 'Let me think.', 'thinking first');
        assert(!message.content[0].signature, 'no made-up signature');
        assert(textOf(message) === 'Hello world', `text: ${textOf(message)}`);
        assert(message.stop_reason === 'end_turn', message.stop_reason);
        assert(message.usage.input_tokens > 4000, `context usage reported: ${message.usage.input_tokens}`);
        assert(message.usage.output_tokens > 0, 'output tokens');
    });

    await test('thinking is left out when the request does not ask for it', async () => {
        const message = await agy.sendMessage(request('SCENARIO:hello'));
        assert(message.content.every(b => b.type === 'text'), JSON.stringify(message.content));
    });

    await test('stream events are well formed', async () => {
        const events = await collect(agy.sendMessageStream(request('SCENARIO:hello', { thinking: { type: 'adaptive' } })));
        const types = events.map(e => e.type).filter(t => t !== 'ping');
        assert(types[0] === 'message_start' && types.at(-1) === 'message_stop' && types.at(-2) === 'message_delta', types.join(','));
        assert(events[0].message.usage.input_tokens > 0, 'input tokens from the start');
        const starts = events.filter(e => e.type === 'content_block_start').map(e => e.index);
        const stops = events.filter(e => e.type === 'content_block_stop').map(e => e.index);
        assert(JSON.stringify(starts) === '[0,1]' && JSON.stringify(stops) === '[0,1]', `blocks ${starts} ${stops}`);
    });

    await test('a silent gap inside a reply sends pings', async () => {
        const events = await collect(agy.sendMessageStream(request('SCENARIO:slow')));
        assert(events.some(e => e.type === 'ping'), 'no ping');
        const text = events.filter(e => e.delta?.type === 'text_delta').map(e => e.delta.text).join('');
        assert(text === 'first second', text);
    });

    await test('agy runs with file token storage and no API key; billing header dropped', async () => {
        const mark = journal().length;
        await agy.sendMessage(request('SCENARIO:hello', {
            system: [{ type: 'text', text: 'x-anthropic-billing-header: cc_version=1;' }, { type: 'text', text: 'Unique system.' }]
        }));
        const prompt = entries(mark, 'prompt')[0].blocks[0].text;
        assert(prompt.startsWith('<system-instructions>\nUnique system.\n</system-instructions>'), prompt);
        const start = journal().find(e => e.event === 'start' && e.args.includes('--agent'));
        assert(start.fileTokens === 'true', 'file token storage');
        assert(start.apiKey === null, 'API key removed from the environment');
        assert(!start.args.some(a => a.includes('dangerously')), 'never skips permissions');
        assert(start.args.includes(`--gemini_dir=${AGY_HOME}`), 'own folder');
    });

    await test('the agy folder gets an agent without tools and a long tool timeout', async () => {
        const agent = fs.readFileSync(path.join(AGY_HOME, 'proxy', 'workspace', '.agents', 'agents', 'claude-code-proxy', 'agent.md'), 'utf8');
        assert(/^tools: \[\]$/m.test(agent) && /^inheritMcp: false$/m.test(agent), agent);
        const config = journal().find(e => e.event === 'mcp_config');
        assert(config.timeoutSeconds >= 3600, `timeout ${config.timeoutSeconds}`);
    });

    await test('server/discover is answered as unknown and the tool list is still read', async () => {
        const discover = journal().find(e => e.event === 'discover');
        assert(discover?.error === -32601, JSON.stringify(discover));
        assert(journal().some(e => e.event === 'tools'), 'tools read');
    });

    // ----- Model and effort -----

    const settingsOf = async (extra) => textOf(await agy.sendMessage(request('SCENARIO:settings', extra)));

    await test('Claude names use the configured model; effort comes from the request', async () => {
        assert(await settingsOf({}) === 'gemini-4-hydrogen/medium', 'default');
        assert(await settingsOf({ output_config: { effort: 'low' } }) === 'gemini-4-hydrogen/low', 'effort');
        assert(await settingsOf({ output_config: { effort: 'max' } }) === 'gemini-4-hydrogen/high', 'max clamps to the highest offered');
        assert(await settingsOf({ thinking: { type: 'enabled', budget_tokens: 31999 } }) === 'gemini-4-hydrogen/high', 'budget');
        assert(await settingsOf({ thinking: { type: 'disabled' } }) === 'gemini-4-hydrogen/low', 'disabled');
    });

    await test('/model with an agy id picks it, with its level and a [1m] tag', async () => {
        assert(await settingsOf({ model: 'gemini-4-hydrogen-low', output_config: { effort: 'high' } }) === 'gemini-4-hydrogen/low', 'level in the name');
        assert(await settingsOf({ model: 'gemini-4-hydrogen-high[1m]' }) === 'gemini-4-hydrogen/high', '[1m]');
        assert(await settingsOf({ model: 'other-model' }) === 'other-model/medium', 'another offered model');
        assert(await settingsOf({ model: 'gemini-9-unknown' }) === 'gemini-4-hydrogen/medium', 'unknown falls back');
    });

    await test('a Claude id with its level, as /v1/models lists it, picks the account\'s Claude model', async () => {
        assert(await settingsOf({ model: 'claude-opus-5-5-high' }) === 'claude-opus-5-5/high', 'listed Claude id');
        assert(await settingsOf({ model: 'claude-opus-5-5-low[1m]', output_config: { effort: 'high' } }) === 'claude-opus-5-5/low', 'level in the name wins');
        assert(await settingsOf({ model: 'claude-opus-5-5' }) === 'gemini-4-hydrogen/medium', 'plain Claude name keeps the configured model');
        assert(await settingsOf({ model: 'claude-sonnet-5-5-high' }) === 'gemini-4-hydrogen/high', 'Claude id the account lacks falls back');
    });

    await test('the reply names the model that answered', async () => {
        const message = await agy.sendMessage(request('SCENARIO:hello', { output_config: { effort: 'low' } }));
        assert(message.model === 'gemini-4-hydrogen-low', message.model);
    });

    // ----- Sessions -----

    const sessionOf = (message) => textOf(message).match(/session=([\w-]+)/)?.[1];

    await test('a follow-up reuses the session and sends only the new message', async () => {
        const first = request('SCENARIO:session');
        const reply = await agy.sendMessage(first);
        const mark = journal().length;
        const second = await agy.sendMessage(next(first, reply, 'again SCENARIO:session'));
        assert(sessionOf(second) === sessionOf(reply), 'same session');
        const prompt = entries(mark, 'prompt')[0].blocks[0].text;
        assert(prompt === 'again SCENARIO:session', `prompt: ${prompt}`);
    });

    const promptsAfter = (mark) => entries(mark, 'prompt');
    const say = (...turns) => turns.flatMap(([role, text]) => ({ role, content: text }));
    const chat = async (messages, extra = {}) => agy.sendMessage(request('', { messages, ...extra }));

    await test('what Claude Code rewrites does not lose the session: reminders, cleared tool results, dropped thinking', async () => {
        const first = request('SCENARIO:tool', { tools: TOOLS });
        const reply = await agy.sendMessage(first);
        const use = toolUses(reply)[0];
        const afterTool = next(first, reply, [resultFor(use, 'FILE BODY')]);
        const answer = await agy.sendMessage(afterTool);
        const session = journal().filter(e => e.event === 'prompt').at(-1).sessionId;
        // The next request, as Claude Code rewrites it.
        const messages = [
            { role: 'user', content: [{ type: 'text', text: first.messages[0].content }, { type: 'text', text: '<system-reminder>today is Tuesday</system-reminder>' }] },
            { role: 'assistant', content: [{ type: 'thinking', thinking: 'dropped' }, ...reply.content] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: use.id, content: '[Old tool result content cleared]' }] },
            { role: 'assistant', content: [{ type: 'text', text: textOf(answer) }] },
            { role: 'user', content: 'and now SCENARIO:session' }
        ];
        const mark = journal().length;
        await agy.sendMessage({ ...first, messages });
        const [prompt] = promptsAfter(mark);
        assert(prompt.sessionId === session, 'a new session was started');
        assert(prompt.blocks.map(b => b.text).join('') === 'and now SCENARIO:session', JSON.stringify(prompt.blocks));
    });

    await test('turns the session missed are sent as a transcript with the new message', async () => {
        const first = request('SCENARIO:session');
        const one = await agy.sendMessage(first);
        const session = journal().filter(e => e.event === 'prompt').at(-1).sessionId;
        const mark = journal().length;
        const messages = [...first.messages, { role: 'assistant', content: textOf(one) },
            { role: 'user', content: 'asked elsewhere' }, { role: 'assistant', content: 'answered elsewhere' },
            { role: 'user', content: 'back here SCENARIO:session' }];
        await agy.sendMessage({ ...first, messages });
        const [prompt] = promptsAfter(mark);
        const sent = prompt.blocks.map(b => b.text).join('\n');
        assert(prompt.sessionId === session, 'a new session was started');
        assert(sent.includes('asked elsewhere') && sent.includes('answered elsewhere') && /new message:\nback here/.test(sent), sent);
    });

    await test('conversations that start the same stay apart once they differ', async () => {
        const start = request('SCENARIO:hello same start');
        const answer = 'Hello world';
        const a1 = await agy.sendMessage(start);
        const sessionA = journal().filter(e => e.event === 'prompt').at(-1).sessionId;
        await agy.sendMessage(start);
        const sessionB = journal().filter(e => e.event === 'prompt').at(-1).sessionId;
        assert(sessionA !== sessionB, 'two sessions');
        const base = [...start.messages, { role: 'assistant', content: answer }];
        let mark = journal().length;
        await chat([...base, { role: 'user', content: 'SCENARIO:hello only A' }]);
        const sessionOfFirst = promptsAfter(mark)[0].sessionId;
        // The other conversation must reach the other session, then each its own.
        mark = journal().length;
        await chat([...base, { role: 'user', content: 'SCENARIO:hello only B' }]);
        const sessionOfSecond = promptsAfter(mark)[0].sessionId;
        assert(new Set([sessionOfFirst, sessionOfSecond]).size === 2, 'the same session served both');
        assert([sessionA, sessionB].includes(sessionOfFirst) && [sessionA, sessionB].includes(sessionOfSecond), 'new sessions were started');
        mark = journal().length;
        await chat([...base, { role: 'user', content: 'SCENARIO:hello only A' }, { role: 'assistant', content: answer }, { role: 'user', content: 'SCENARIO:hello more A' }]);
        assert(promptsAfter(mark)[0].sessionId === sessionOfFirst, 'A went to another conversation\'s session');
        assert(a1.stop_reason === 'end_turn', 'ok');
    });

    await test('an edited earlier message still finds the session by its last reply', async () => {
        const first = request('SCENARIO:session');
        const one = await agy.sendMessage(first);
        const sessionId = journal().filter(e => e.event === 'prompt').at(-1).sessionId;
        const history = [...first.messages, { role: 'assistant', content: textOf(one) }, { role: 'user', content: 'second SCENARIO:session' }];
        const two = await chat(history);
        const edited = [...first.messages, { role: 'assistant', content: textOf(one) }, { role: 'user', content: 'second, reworded SCENARIO:session' },
            { role: 'assistant', content: textOf(two) }, { role: 'user', content: 'third SCENARIO:session' }];
        const mark = journal().length;
        await chat(edited);
        const [prompt] = promptsAfter(mark);
        assert(prompt.sessionId === sessionId && prompt.blocks[0].text === 'third SCENARIO:session', JSON.stringify(prompt));
    });

    await test('an edited history starts a new session with a transcript', async () => {
        const first = request('SCENARIO:session');
        const reply = await agy.sendMessage(first);
        const mark = journal().length;
        const edited = next(first, { content: [{ type: 'text', text: 'something else' }] }, 'SCENARIO:session');
        const second = await agy.sendMessage(edited);
        assert(sessionOf(second) !== sessionOf(reply), 'new session');
        const prompt = entries(mark, 'prompt')[0].blocks[0].text;
        assert(prompt.includes('<conversation_history>') && prompt.includes('something else'), prompt);
    });

    await test('a changed system prompt starts a new session', async () => {
        const first = request('SCENARIO:session');
        const reply = await agy.sendMessage(first);
        const second = await agy.sendMessage({ ...next(first, reply, 'SCENARIO:session'), system: 'Different.' });
        assert(sessionOf(second) !== sessionOf(reply), 'new session');
    });

    await test('text that starts with "/" is never sent as an agy command', async () => {
        const mark = journal().length;
        await agy.sendMessage(request('/plan SCENARIO:hello'));
        const prompt = entries(mark, 'prompt')[0].blocks[0].text;
        assert(!prompt.startsWith('/') && prompt.includes('/plan'), prompt);
    });

    await test('images and documents reach agy as ACP blocks', async () => {
        const mark = journal().length;
        await agy.sendMessage(request('', { messages: [{ role: 'user', content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
            { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'BBBB' }, title: 'a b.pdf' },
            { type: 'text', text: 'SCENARIO:hello', cache_control: { type: 'ephemeral' } }
        ] }] }));
        const blocks = entries(mark, 'prompt')[0].blocks;
        assert(blocks[1].type === 'image' && blocks[1].mimeType === 'image/png' && blocks[1].data === 'AAAA', JSON.stringify(blocks[1]));
        assert(blocks[2].type === 'resource' && blocks[2].resource.blob === 'BBBB', JSON.stringify(blocks[2]));
        assert(!JSON.stringify(blocks).includes('cache_control'), 'cache_control stripped');
    });

    // ----- Tools -----

    const toolRequest = (scenario, extra = {}) => request(`SCENARIO:${scenario}`, { tools: TOOLS, ...extra });

    await test('a tool call ends the reply and the result continues the same turn', async () => {
        const first = toolRequest('tool');
        const mark = journal().length;
        const reply = await agy.sendMessage(first);
        const [use] = toolUses(reply);
        assert(reply.stop_reason === 'tool_use' && use.name === 'Read', JSON.stringify(reply));
        assert(JSON.stringify(use.input) === '{"q":"x"}', `agy's toolSummary removed: ${JSON.stringify(use.input)}`);
        const final = await agy.sendMessage(next(first, reply, [resultFor(use, 'FILE BODY')]));
        assert(textOf(final) === 'RESULT:FILE BODY', textOf(final));
        assert(final.stop_reason === 'end_turn', final.stop_reason);
        assert(entries(mark, 'prompt').length === 1, 'one agy prompt for both requests');
        assert(entries(mark, 'permission')[0].option === 'allow', 'our tool allowed');
    });

    await test('text before a tool call stays in the same reply', async () => {
        const first = toolRequest('preamble-tool');
        const reply = await agy.sendMessage(first);
        assert(reply.content[0].text === 'Let me check.' && reply.content[1].type === 'tool_use', JSON.stringify(reply.content));
        await agy.sendMessage(next(first, reply, [resultFor(toolUses(reply)[0], 'ok')]));
    });

    await test('text arriving just after the call is kept before it', async () => {
        const first = toolRequest('late-text');
        const reply = await agy.sendMessage(first);
        assert(reply.content[0].text === 'trailing words' && reply.content[1].type === 'tool_use', JSON.stringify(reply.content));
        await agy.sendMessage(next(first, reply, [resultFor(toolUses(reply)[0], 'ok')]));
    });

    await test('two tool calls in a row each get their own round trip', async () => {
        const first = toolRequest('two-tools');
        const one = await agy.sendMessage(first);
        const second = next(first, one, [resultFor(toolUses(one)[0], 'A')]);
        const two = await agy.sendMessage(second);
        assert(two.stop_reason === 'tool_use', JSON.stringify(two));
        const final = await agy.sendMessage(next(second, two, [resultFor(toolUses(two)[0], 'B')]));
        assert(textOf(final) === 'RESULTS:A,B', textOf(final));
    });

    await test('parallel calls arrive in one reply and take one request to answer', async () => {
        const first = toolRequest('parallel');
        const reply = await agy.sendMessage(first);
        const uses = toolUses(reply);
        assert(uses.length === 2 && uses[0].id !== uses[1].id, JSON.stringify(reply.content));
        const final = await agy.sendMessage(next(first, reply, uses.map(u => resultFor(u, u.name))));
        assert(textOf(final) === 'RESULTS:Read,Bash', textOf(final));
    });

    await test('errors, images and added messages go back with the tool result', async () => {
        const first = toolRequest('tool');
        const reply = await agy.sendMessage(first);
        const mark = journal().length;
        const final = await agy.sendMessage(next(first, reply, [
            resultFor(toolUses(reply)[0], [
                { type: 'text', text: 'boom' },
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'CCCC' } }
            ], true),
            { type: 'text', text: 'user interrupts' }
        ]));
        const { result } = entries(mark, 'tool_result')[0];
        assert(result.isError === true, 'error flag');
        assert(result.content[1].type === 'image' && result.content[1].data === 'CCCC', JSON.stringify(result.content));
        assert(result.content.some(c => c.text === 'user interrupts'), 'extra message kept');
        assert(textOf(final).endsWith('(error)'), textOf(final));
    });

    await test('long and unusual tool names are shortened for agy and restored', async () => {
        const name = 'mcp__plugin_some-very-long.server__and_an_even_longer_tool_name_for_testing';
        const mark = journal().length;
        const tools = [{ name, input_schema: { type: 'object', properties: {} } }];
        const first = request('SCENARIO:tool', { tools });
        const reply = await agy.sendMessage(first);
        const listed = entries(mark, 'tools').at(-1)?.names || journal().filter(e => e.event === 'tools').at(-1).names;
        assert(listed[0].length <= 50 && /^[\w-]+$/.test(listed[0]), `alias ${listed[0]}`);
        assert(toolUses(reply)[0].name === name, toolUses(reply)[0].name);
        await agy.sendMessage(next(first, reply, [resultFor(toolUses(reply)[0], 'ok')]));
    });

    await test('a changed tool list is read again before the next prompt', async () => {
        const first = request('SCENARIO:session', { tools: TOOLS });
        const reply = await agy.sendMessage(first);
        const mark = journal().length;
        await agy.sendMessage({
            ...next(first, reply, 'SCENARIO:session'),
            tools: [...TOOLS, { name: 'Added', input_schema: { type: 'object', properties: {} } }]
        });
        const order = since(mark).map(e => e.event);
        assert(order.indexOf('tools') >= 0 && order.indexOf('tools') < order.indexOf('prompt'), order.join(','));
        assert(entries(mark, 'tools')[0].names.includes('Added'), 'new tool listed');
    });

    await test('a tool the request does not offer is refused without reaching the client', async () => {
        const reply = await agy.sendMessage(toolRequest('unknown-tool'));
        assert(reply.stop_reason === 'end_turn' && textOf(reply).includes('(error)'), JSON.stringify(reply.content));
    });

    await test('on-demand tools are offered once loaded, and the reference names them', async () => {
        const schema = { type: 'object', properties: {} };
        const long = 'mcp__company-platform-deployments__lookup_the_current_deployment_status_for_service_alpha';
        const base = [{ name: 'ToolSearch', input_schema: schema }];
        const deferred = [{ name: 'DeferredToolPlaceholder', input_schema: schema, defer_loading: true }];
        const first = request('SCENARIO:tool TOOL=ToolSearch', { tools: [...base, ...deferred] });
        let mark = journal().length;
        const reply = await agy.sendMessage(first);
        assert(JSON.stringify(entries(mark, 'tools').at(-1)?.names ?? journal().filter(e => e.event === 'tools').at(-1).names) === '["ToolSearch"]', 'placeholder hidden');
        mark = journal().length;
        const final = await agy.sendMessage({
            ...next(first, reply, [resultFor(toolUses(reply)[0], [{ type: 'tool_reference', tool_name: long }])]),
            tools: [...base, ...deferred, { name: long, input_schema: schema, defer_loading: true }]
        });
        const listed = entries(mark, 'tools')[0].names;
        const alias = listed.find(name => name !== 'ToolSearch');
        // agy sees new tools only in a new turn, so the same session gets one.
        const order = since(mark).map(e => e.event);
        const [prompt] = entries(mark, 'prompt');
        assert(listed.length === 2 && order.indexOf('cancel') < order.indexOf('tools') && order.indexOf('tools') < order.indexOf('prompt'), `${listed} ${order}`);
        assert(prompt.sessionId === entries(0, 'prompt').at(-2).sessionId, 'same session');
        const text = prompt.blocks.map(b => b.text).join(' ');
        assert(text.includes(`mcp_ide-tools_${alias}`) && text.includes(long) && text.includes('do not repeat'), text);
        assert(final.stop_reason, JSON.stringify(final));
    });

    await test('permission for an agy tool is refused', async () => {
        const reply = await agy.sendMessage(toolRequest('builtin'));
        assert(textOf(reply) === 'permission:deny', textOf(reply));
    });

    await test('tool_choice none offers no tools; a named tool offers only that one', async () => {
        let mark = journal().length;
        await agy.sendMessage(toolRequest('hello', { tool_choice: { type: 'none' } }));
        assert(entries(mark, 'tools').every(e => e.names.length === 0), 'no tools');
        mark = journal().length;
        const first = toolRequest('tool', { tool_choice: { type: 'tool', name: 'Bash' } });
        const reply = await agy.sendMessage(first);
        assert(toolUses(reply)[0].name === 'Bash', JSON.stringify(reply.content));
        const prompt = entries(mark, 'prompt')[0].blocks.map(b => b.text).join('\n');
        assert(prompt.includes('must call the tool Bash'), prompt);
        await agy.sendMessage(next(first, reply, [resultFor(toolUses(reply)[0], 'ok')]));
    });

    await test('a result for an unknown call starts a new session with the history', async () => {
        const mark = journal().length;
        const reply = await agy.sendMessage({
            ...toolRequest('hello'),
            messages: [
                { role: 'user', content: 'SCENARIO:hello' },
                { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_gone', name: 'Read', input: {} }] },
                { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_gone', content: 'late' }] }
            ]
        });
        assert(textOf(reply) === 'Hello world', textOf(reply));
        const prompt = entries(mark, 'prompt')[0].blocks[0].text;
        assert(prompt.includes('<tool_result id="toolu_gone">') && prompt.includes('Continue from the latest tool result'), prompt);
    });

    await test('a result that comes after the wait limit goes to the same session', async () => {
        const first = toolRequest('tool');
        const mark = journal().length;
        const reply = await agy.sendMessage(first);
        await sleep(3200);
        assert(entries(mark, 'cancel').length === 1, 'turn paused');
        const final = await agy.sendMessage(next(first, reply, [resultFor(toolUses(reply)[0], 'SCENARIO:session')]));
        const prompts = entries(mark, 'prompt');
        assert(prompts.length === 2 && prompts[0].sessionId === prompts[1].sessionId, 'same session');
        assert(prompts[1].blocks[0].text.includes('interrupted'), prompts[1].blocks[0].text);
        assert(sessionOf(final) === prompts[0].sessionId, textOf(final));
    });

    await test('agy giving up on a call does not break the conversation', async () => {
        const first = toolRequest('agy-timeout');
        const reply = await agy.sendMessage(first);
        if (reply.stop_reason !== 'tool_use') return;
        const final = await agy.sendMessage(next(first, reply, [resultFor(toolUses(reply)[0], 'late')]));
        assert(textOf(final).includes('tool timed out'), textOf(final));
    });

    await test('when every process waits on a tool, the oldest turn is paused', async () => {
        const first = toolRequest('tool');
        const one = await agy.sendMessage(first);
        const two = await agy.sendMessage(toolRequest('tool'));
        assert(two.stop_reason === 'tool_use', 'second held');
        const third = await agy.sendMessage(request('SCENARIO:hello'));
        assert(textOf(third) === 'Hello world', 'third served with 2 processes');
        const mark = journal().length;
        const resumed = await agy.sendMessage(next(first, one, [resultFor(toolUses(one)[0], 'SCENARIO:hello')]));
        assert(textOf(resumed) === 'Hello world', textOf(resumed));
        assert(entries(mark, 'prompt').length === 1, 'sent as a new prompt');
    });

    await test('concurrent requests share the processes without mixing replies', async () => {
        const replies = await Promise.all(Array.from({ length: 6 }, (_, i) =>
            agy.sendMessage(request(`n=${i} SCENARIO:session`))));
        assert(new Set(replies.map(sessionOf)).size === 6, 'six sessions');
        const running = new Set(journal().filter(e => e.event === 'start' && e.args.includes('--agent')).map(e => e.pid));
        const alive = [...running].filter(pid => { try { process.kill(pid, 0); return true; } catch { return false; } });
        assert(alive.length <= 2, `at most 2 processes alive, got ${alive.length}`);
    });

    // ----- Stop sequences, JSON, quota check -----

    await test('a stop sequence split between chunks ends the reply', async () => {
        const mark = journal().length;
        const message = await agy.sendMessage(request('SCENARIO:stop-word', { stop_sequences: ['STOP'] }));
        assert(textOf(message) === 'one two ', JSON.stringify(textOf(message)));
        assert(message.stop_reason === 'stop_sequence' && message.stop_sequence === 'STOP', JSON.stringify(message));
        await sleep(100);
        assert(entries(mark, 'cancel').length === 1, 'agy turn cancelled');
    });

    await test('structured output is returned as bare JSON', async () => {
        const output_config = { format: { type: 'json_schema', schema: { type: 'object', properties: { answer: { type: 'integer' } } } } };
        const mark = journal().length;
        const message = await agy.sendMessage(request('SCENARIO:json', { output_config }));
        assert(textOf(message) === '{"answer":42}', textOf(message));
        assert(entries(mark, 'prompt')[0].blocks.some(b => b.text?.includes('JSON Schema')), 'schema in the prompt');
        const error = await failure(agy.sendMessage(request('SCENARIO:bad-json', { output_config })));
        assert(/JSON/.test(error.message), error.message);
    });

    await test('max_tokens 1 is answered without a model call', async () => {
        const mark = journal().length;
        const message = await agy.sendMessage(request('quota', { max_tokens: 1 }));
        assert(message.stop_reason === 'max_tokens', message.stop_reason);
        assert(since(mark).length === 0, 'agy not used');
    });

    await test('max_tokens from agy is passed on', async () => {
        const message = await agy.sendMessage(request('SCENARIO:max-tokens'));
        assert(message.stop_reason === 'max_tokens', message.stop_reason);
    });

    const search = { type: 'web_search_20250305', name: 'web_search' };

    await test('a web search is answered by agy\'s own search and listed as a server tool call', async () => {
        const mark = journal().length;
        const message = await agy.sendMessage(request('SCENARIO:search', {
            system: 'You are an assistant for performing a web search tool use',
            tools: [{ ...search, max_uses: 3, allowed_domains: ['nodejs.org'], blocked_domains: ['example.org'] }]
        }));
        const types = message.content.map(b => b.type);
        assert(JSON.stringify(types) === '["server_tool_use","web_search_tool_result","text"]', types.join(','));
        const [use, result, answer] = message.content;
        assert(use.name === 'web_search' && use.input.query === 'latest node version', JSON.stringify(use));
        assert(result.tool_use_id === use.id, 'result belongs to the call');
        const urls = result.content.map(r => r.url);
        assert(JSON.stringify(urls) === '["https://nodejs.org/","https://nodejs.org/en/about/releases"]', urls.join(' '));
        assert(result.content[0].title === 'Node.js' && result.content[1].title === 'nodejs.org', JSON.stringify(result.content.slice(0, 2)));
        assert(answer.text.includes('Node is at v26'), answer.text);
        assert(message.stop_reason === 'end_turn' && message.usage.server_tool_use.web_search_requests === 1, JSON.stringify(message.usage));
        const [prompt] = entries(mark, 'prompt');
        const sent = prompt.blocks.map(b => b.text).join('\n');
        assert(/only pages from these domains: nodejs.org/.test(sent) && /not use pages from these domains: example.org/.test(sent) && /at most 3/.test(sent), sent);
        const start = since(mark).find(e => e.event === 'start');
        assert(start.args.includes('client-search'), `search agent: ${start.args}`);
    });

    await test('pages outside the allowed domains, or in the blocked ones, are dropped', async () => {
        const { domainAllowed } = await import('../src/agy/search-results.js');
        assert(domainAllowed('https://docs.nodejs.org/a', { allowed: ['nodejs.org'] }), 'subdomain of an allowed domain');
        assert(!domainAllowed('https://example.com/a', { allowed: ['nodejs.org'] }), 'outside the allowed list');
        assert(!domainAllowed('https://www.example.org/a', { blocked: ['example.org'] }), 'blocked');
        assert(!domainAllowed('https://notnodejs.org/', { allowed: ['nodejs.org'] }), 'a longer name is not a subdomain');
        assert(domainAllowed('https://example.com/a'), 'no limits');
    });

    await test('Google\'s search redirect links are replaced by the pages they lead to', async () => {
        const { resolvedPages } = await import('../src/agy/search-results.js');
        const answer = 'See [a](https://example.com/page) and https://example.com/page.';
        const same = await resolvedPages(answer);
        assert(same.text === answer && same.results.length === 1 && same.results[0].url === 'https://example.com/page', JSON.stringify(same));
        const redirect = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/NOT-REAL';
        const unresolved = await resolvedPages(`[x](${redirect})`);
        assert(unresolved.results[0].url === redirect && unresolved.text === `[x](${redirect})`, 'unresolvable links are kept');
    });

    await test('web search streams its blocks in order', async () => {
        const events = await collect(agy.sendMessageStream(request('SCENARIO:search', { tools: [search], stream: true })));
        const blocks = events.filter(e => e.type === 'content_block_start').map(e => e.content_block.type);
        assert(JSON.stringify(blocks) === '["server_tool_use","web_search_tool_result","text"]', blocks.join(','));
        assert(events.at(-2).usage.server_tool_use.web_search_requests === 1, JSON.stringify(events.at(-2).usage));
    });

    await test('several searches are listed, with the pages on the first', async () => {
        const message = await agy.sendMessage(request('SCENARIO:search-twice', { tools: [search] }));
        assert(message.content.filter(b => b.type === 'server_tool_use').length === 2, JSON.stringify(message.content));
        assert(message.usage.server_tool_use.web_search_requests === 2, JSON.stringify(message.usage));
        assert(message.content.filter(b => b.type === 'web_search_tool_result').every(b => b.content.length === 0), 'no links in the answer');
    });

    await test('searching uses its own process and never the chat agent\'s tools', async () => {
        const mark = journal().length;
        await agy.sendMessage(request('SCENARIO:search', { tools: [search] }));
        await agy.sendMessage(request('SCENARIO:hello'));
        const agents = entries(mark, 'start').map(e => e.args[e.args.indexOf('--agent') + 1]);
        assert(agents.every(agent => ['client-search', 'claude-code-proxy'].includes(agent)), agents.join(','));
        const agentFile = fs.readFileSync(path.join(AGY_HOME, 'proxy', 'workspace', '.agents', 'agents', 'client-search', 'agent.md'), 'utf8');
        assert(/^tools: \[search_web\]$/m.test(agentFile), agentFile);
    });

    await test('a forced search wins over client tools; otherwise server tools are left out', async () => {
        const forced = await agy.sendMessage(request('SCENARIO:search', { tools: [...TOOLS, search], tool_choice: { type: 'tool', name: 'web_search' } }));
        assert(forced.content[0].type === 'server_tool_use', JSON.stringify(forced.content));
        const message = await agy.sendMessage(request('SCENARIO:hello', { tools: [...TOOLS, search] }));
        assert(textOf(message) === 'Hello world', 'mixed tools work');
    });

    await test('web search can be switched off', async () => {
        const { config } = await import('../src/config.js');
        config.agy.webSearch = false;
        try {
            const error = await failure(agy.sendMessage(request('search', { tools: [search] })));
            assert(error.anthropic.statusCode === 400 && /switched off/.test(error.message), error.message);
        } finally {
            config.agy.webSearch = true;
        }
    });

    await test('an empty or missing message list is a 400', async () => {
        const error = await failure(agy.sendMessage({ model: 'x', messages: [] }));
        assert(error.anthropic.statusCode === 400, error.message);
    });

    // ----- Failures -----

    const fails = async (scenario, status, pattern) => {
        const error = await failure(agy.sendMessage(request(`SCENARIO:${scenario}`)));
        assert(error.anthropic?.statusCode === status, `${scenario}: ${error.anthropic?.statusCode} ${error.message}`);
        assert(pattern.test(error.message), `${scenario}: ${error.message}`);
        return error;
    };

    await test('a quota error reported as reply text becomes a 400 error', async () => {
        await fails('quota-error', 400, /RESOURCE_EXHAUSTED/);
    });
    await test('a capacity error reported as reply text becomes 529 overloaded', async () => {
        const error = await fails('capacity-error', 529, /no capacity/i);
        assert(error.anthropic.errorType === 'overloaded_error', error.anthropic.errorType);
    });
    await test('an error after partial text still fails the reply', async () => {
        await fails('silent-error', 500, /something broke/);
    });
    await test('a reply that only starts with a warning sign is not an error', async () => {
        const message = await agy.sendMessage(request('SCENARIO:warning-text'));
        assert(textOf(message) === '⚠ careful: this deletes files', textOf(message));
    });
    await test('a refusal is a quota error', async () => {
        await fails('refusal', 400, /RESOURCE_EXHAUSTED/);
    });
    await test('an empty reply is retryable', async () => {
        await fails('empty', 529, /empty reply/);
    });
    await test('silence times out with 529 and cancels the turn', async () => {
        const mark = journal().length;
        await fails('silent', 529, /sent nothing for 2 seconds/);
        assert(entries(mark, 'cancel').length === 1, 'cancelled');
    });
    await test('a capacity retry seen in agy\'s log explains the timeout', async () => {
        await fails('capacity', 529, /No capacity available.*gemini-4-hydrogen-high/);
    });
    await test('repeated quota refusals fail the reply without waiting for agy to give up', async () => {
        const started = Date.now();
        const mark = journal().length;
        const error = await fails('quota-retries', 400, /RESOURCE_EXHAUSTED/);
        assert(Date.now() - started < 1900, `took ${Date.now() - started}ms`);
        assert(!/Sherlog|Headers/.test(error.message), error.message);
        assert(entries(mark, 'cancel').length === 1, 'cancelled');
    });
    await test('the system prompt goes in the message, with the client name neutralized', async () => {
        const mark = journal().length;
        await agy.sendMessage(request('SCENARIO:hello', { system: 'You are Claude Code, Anthropic\'s official CLI for Claude.' }));
        assert(entries(mark, 'session_new')[0].system === null, 'not agy\'s system prompt');
        const prompt = entries(mark, 'prompt')[0].blocks[0].text;
        assert(prompt.startsWith('<system-instructions>') && !/Claude Code|Anthropic/.test(prompt), prompt);
        const again = journal().length;
        await agy.sendMessage(request('', { messages: [
            { role: 'user', content: 'SCENARIO:hello' },
            { role: 'system', content: [{ type: 'text', text: 'Claude Code reminder from Anthropic' }] }
        ] }));
        const later = entries(again, 'prompt')[0].blocks.map(b => b.text).join('\n');
        assert(later.includes('reminder') && !/Claude Code|Anthropic/.test(later), later);
    });
    await test('an agy crash fails the request, and the next one works', async () => {
        await fails('crash', 500, /agy/);
        const message = await agy.sendMessage(request('SCENARIO:hello'));
        assert(textOf(message) === 'Hello world', textOf(message));
    });
    await test('a process that ignores cancel is replaced', async () => {
        await fails('stubborn', 529, /sent nothing/);
        const message = await agy.sendMessage(request('SCENARIO:hello'));
        assert(textOf(message) === 'Hello world', textOf(message));
    });
    await test('a client that leaves cancels the turn and frees the process', async () => {
        const controller = new AbortController();
        const mark = journal().length;
        const promise = agy.sendMessage(request('SCENARIO:silent'), { signal: controller.signal });
        await sleep(600);
        controller.abort(new Error('client left'));
        const error = await failure(promise);
        assert(error.message === 'client left', error.message);
        await sleep(100);
        assert(entries(mark, 'cancel').length === 1, 'cancelled');
        const replies = await Promise.all([1, 2].map(() => agy.sendMessage(request('SCENARIO:hello'))));
        assert(replies.every(r => textOf(r) === 'Hello world'), 'both processes usable');
    });
    await test('a client that leaves before the start does nothing', async () => {
        const controller = new AbortController();
        controller.abort(new Error('gone'));
        const error = await failure(agy.sendMessage(request('SCENARIO:hello'), { signal: controller.signal }));
        assert(error.message === 'gone', error.message);
        const message = await agy.sendMessage(request('SCENARIO:hello'));
        assert(textOf(message) === 'Hello world', 'still works');
    });

    await test('Cloud Code accepts a conversation agy started', async () => {
        const { convertAnthropicToGoogle } = await import('../src/format/request-converter.js');
        const first = toolRequest('tool', { thinking: { type: 'enabled', budget_tokens: 2000 } });
        const reply = await agy.sendMessage(first);
        const history = next(first, reply, [resultFor(toolUses(reply)[0], 'ok')]);
        history.messages[1].content = [{ type: 'thinking', thinking: 'from agy' }, ...history.messages[1].content];
        await agy.sendMessage(history);
        for (const model of ['claude-opus-4-6-thinking', 'gemini-3-flash']) {
            const converted = convertAnthropicToGoogle({ ...history, model, max_tokens: 4000 });
            const parts = converted.contents.flatMap(content => content.parts);
            assert(!parts.some(p => p.thought && !p.thoughtSignature), `${model}: unsigned thinking sent`);
            assert(parts.some(p => p.functionCall?.name === 'Read'), `${model}: call kept`);
            assert(parts.some(p => p.functionResponse), `${model}: result kept`);
        }
    });

    await test('the model list refresher leaves the pool alone while agy answers', async () => {
        const { ModelCatalogRefresher } = await import('../src/account-manager/model-catalog.js');
        let asked = 0;
        const refresher = new ModelCatalogRefresher({
            getAllAccounts: () => [{ email: 'pool@example.com' }],
            getTokenForAccount: async () => { asked++; throw new Error('not expected'); }
        }, { isActive: () => false });
        const result = await refresher.refreshAll();
        assert(asked === 0 && result.skipped === 1, JSON.stringify(result));
    });

    // ----- Setup and account -----

    await test('retiring closes the processes; the next request starts a new one', async () => {
        const mark = journal().length;
        agy.retire();
        await sleep(100);
        await agy.sendMessage(request('SCENARIO:hello'));
        assert(entries(mark, 'start').length === 1, 'new process');
    });

    await test('not signed in gives a 400 with the sign-in command', async () => {
        fs.writeFileSync(path.join(STATE, 'signed-out'), '');
        agy.retire();
        await sleep(100);
        const error = await failure(agy.sendMessage(request('SCENARIO:hello')));
        assert(error.anthropic.statusCode === 400 && /acc agy login/.test(error.message), error.message);
        const status = await account.getStatus({ refresh: true });
        assert(status.installed && status.signedIn === false, JSON.stringify(status));
        const listError = await failure(account.listModels());
        assert(/acc agy login/.test(listError.message), listError.message);
    });

    await test('signing in through the proxy: link, wrong code, right code', async () => {
        const { url } = await account.startLogin();
        assert(url.startsWith('https://accounts.google.com/'), url);
        const error = await failure(account.finishLogin('wrong'));
        assert(/invalid_grant/.test(error.message), error.message);
        const noLogin = await failure(account.finishLogin('good-code'));
        assert(/Start the sign-in again/.test(noLogin.message), noLogin.message);
        await account.startLogin();
        const twoLines = await failure(account.finishLogin('a\nb'));
        assert(/Paste/.test(twoLines.message), twoLines.message);
        await account.finishLogin('good-code');
        assert((await account.getStatus()).signedIn === true, 'signed in');
        assert(journal().find(e => e.event === 'login').env === 'true', 'login uses file token storage');
    });

    await test('models are listed in the /v1/models format', async () => {
        const list = await account.listModels();
        assert(list.object === 'list' && list.data[0].id === 'gemini-4-hydrogen-low', JSON.stringify(list));
    });

    await test('requests that arrive together share one read of the model list', async () => {
        const { config } = await import('../src/config.js');
        config.agy.modelsCacheSeconds = 0.01;
        try {
            await sleep(30);
            const mark = journal().length;
            await Promise.all([account.listModels(), account.listModels(), account.getModelChoice()]);
            assert(entries(mark, 'models').length === 1, `${entries(mark, 'models').length} reads`);
        } finally {
            config.agy.modelsCacheSeconds = 600;
        }
    });

    await test('a failed sign-in does not mark the account as changed', async () => {
        const { accountStamp } = await import('../src/agy/binary.js');
        await account.startLogin();
        const before = accountStamp();
        await sleep(5);
        const error = await failure(account.finishLogin('wrong'));
        assert(/invalid_grant/.test(error.message), error.message);
        assert(accountStamp() === before, 'the marker changed');
    });

    await test('web search results in the history reach agy as readable lines', async () => {
        const { newSessionPrompt } = await import('../src/agy/prompt-builder.js');
        const prompt = newSessionPrompt([
            { role: 'user', content: 'search' },
            { role: 'assistant', content: [
                { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: 'node' } },
                { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [{ type: 'web_search_result', title: 'Node.js', url: 'https://nodejs.org/' }] },
                { type: 'text', text: 'Node is at v26.' }
            ] },
            { role: 'user', content: 'thanks' }
        ], 'system');
        const text = prompt.map(b => b.text || '').join('\n');
        assert(text.includes('- Node.js: https://nodejs.org/'), text);
    });

    await test('the last model list that worked is kept while agy models fails', async () => {
        const { config } = await import('../src/config.js');
        const failFile = path.join(STATE, 'models-fail');
        config.agy.modelsCacheSeconds = 0.01;
        try {
            await sleep(30);
            const good = (await account.getModelChoice()).models.map(m => m.id);
            assert(good.length > 0, 'a list to start from');
            fs.writeFileSync(failFile, '');
            await sleep(30);
            const mark = journal().length;
            const kept = await account.getModelChoice();
            assert(kept.stale === true && JSON.stringify(kept.models.map(m => m.id)) === JSON.stringify(good), JSON.stringify(kept.models));
            const again = await account.getModelChoice();
            assert(again.stale === true, 'still the last list');
            assert(entries(mark, 'models').length === 1, `retried ${entries(mark, 'models').length} times within a minute`);
            assert((await account.listModels()).data.length === good.length, '/v1/models keeps answering');
            fs.rmSync(failFile);
        } finally {
            fs.rmSync(failFile, { force: true });
            config.agy.modelsCacheSeconds = 600;
        }
    });

    await test('without an earlier list, a failing agy models is an error; a sign-in problem always is', async () => {
        const { config } = await import('../src/config.js');
        const { markAccountChanged } = await import('../src/agy/binary.js');
        fs.writeFileSync(path.join(STATE, 'models-fail'), '');
        markAccountChanged();
        try {
            const error = await failure(account.listModels());
            assert(/could not list the models/.test(error.message), error.message);
        } finally {
            fs.rmSync(path.join(STATE, 'models-fail'));
        }
        // With a list in hand, being signed out must still show.
        markAccountChanged();
        await account.listModels();
        config.agy.modelsCacheSeconds = 0.01;
        fs.writeFileSync(path.join(STATE, 'signed-out'), '');
        try {
            await sleep(30);
            const error = await failure(account.listModels());
            assert(/acc agy login/.test(error.message), error.message);
        } finally {
            fs.rmSync(path.join(STATE, 'signed-out'));
            config.agy.modelsCacheSeconds = 600;
            markAccountChanged();
        }
    });

    await test('the quota comes from agy\'s /usage command', async () => {
        const quota = await account.getQuota();
        const [group] = quota.groups;
        assert(group.name === 'Gemini Models' && group.windows[0].remainingFraction === 0.75, JSON.stringify(quota));
        assert(group.windows[0].window === 'weekly' && group.windows[0].resetTime, JSON.stringify(quota));
    });

    await test('a retired default model: another answers, and everything says which', async () => {
        const { config } = await import('../src/config.js');
        const { agyClaudePreset } = await import('../src/agy/presets.js');
        const chosen = config.agy.model;
        config.agy.model = 'gemini-3-gone';
        try {
            for (const model of ['claude-opus-5-5', 'gemini-3-gone', 'gemini-3-gone-high[1m]']) {
                const message = await agy.sendMessage(request('SCENARIO:settings', { model }));
                const level = model.includes('-high') ? 'high' : 'medium';
                assert(textOf(message) === `gemini-4-hydrogen/${level}`, `${model}: ran ${textOf(message)}`);
                assert(message.model === `gemini-4-hydrogen-${level}`, `${model}: reply says ${message.model}`);
            }
            const choice = await account.getModelChoice();
            assert(choice.missingModel === 'gemini-3-gone' && choice.defaultModel === 'gemini-4-hydrogen', JSON.stringify(choice));
            const preset = (await agyClaudePreset()).config;
            assert(preset.ANTHROPIC_MODEL === 'gemini-4-hydrogen[1m]', preset.ANTHROPIC_MODEL);
            assert(preset.ANTHROPIC_DEFAULT_HAIKU_MODEL === 'gemini-4-hydrogen-low[1m]', preset.ANTHROPIC_DEFAULT_HAIKU_MODEL);
            assert(!JSON.stringify(preset).includes('gone'), JSON.stringify(preset));
            assert(config.agy.model === 'gemini-3-gone', 'the saved choice is not edited');
        } finally {
            config.agy.model = chosen;
        }
        const choice = await account.getModelChoice();
        assert(choice.missingModel === null && choice.defaultModel === 'gemini-4-hydrogen', JSON.stringify(choice));
    });

    await test('which model stands in, and which ids carry a thinking level', async () => {
        const { modelValues, pickDefaultModel } = await import('../src/agy/models.js');
        const values = modelValues(['gpt-oss-120b-medium', 'gemini-9-new-low', 'gemini-9-new-high']);
        assert(JSON.stringify(values) === '["gpt-oss-120b-medium","gemini-9-new"]', JSON.stringify(values));
        assert(pickDefaultModel(values) === 'gemini-9-new', pickDefaultModel(values));
        assert(pickDefaultModel(['gpt-oss-120b-medium']) === 'gpt-oss-120b-medium', 'any model beats none');
        assert(pickDefaultModel([]) === null, 'no list, agy decides');
        assert(account.validateAgySettings({ model: 'gpt-oss-120b-medium' }).model === 'gpt-oss-120b-medium', 'name kept');
    });

    await test('the preset still builds while the models cannot be listed', async () => {
        const { agyClaudePreset } = await import('../src/agy/presets.js');
        const { markAccountChanged } = await import('../src/agy/binary.js');
        fs.writeFileSync(path.join(STATE, 'signed-out'), '');
        markAccountChanged();
        try {
            const preset = (await agyClaudePreset()).config;
            assert(preset.ANTHROPIC_MODEL === 'gemini-4-hydrogen[1m]', preset.ANTHROPIC_MODEL);
        } finally {
            fs.rmSync(path.join(STATE, 'signed-out'));
            markAccountChanged();
        }
    });

    await test('settings are validated', async () => {
        assert(account.validateAgySettings({ model: 'gemini-4-hydrogen-high' }).model === 'gemini-4-hydrogen', 'level removed');
        for (const bad of [{ effort: 'huge' }, { model: '../x y' }]) {
            const error = await failure(Promise.resolve().then(() => account.validateAgySettings(bad)));
            assert(error.anthropic.statusCode === 400, error.message);
        }
    });

    await test('signing out is passed to agy', async () => {
        await account.logout();
        assert((await account.getStatus()).signedIn === false, 'signed out');
        fs.rmSync(path.join(STATE, 'signed-out'), { force: true });
    });

    await test('the user\'s own Gemini folder is refused', async () => {
        const { getAgyHome } = await import('../src/agy/binary.js');
        const before = process.env.AGY_GEMINI_DIR;
        process.env.AGY_GEMINI_DIR = path.join(TEMP, '.gemini');
        try {
            const error = await failure(Promise.resolve().then(getAgyHome));
            assert(/must not be/.test(error.message), error.message);
        } finally {
            process.env.AGY_GEMINI_DIR = before;
        }
    });

    await test('on Windows agy is found in the installer folder, and only as an .exe', async () => {
        const fs = require('fs');
        const os = require('os');
        const path = require('path');
        const { findAgyBinary } = await import('../src/agy/binary.js');
        const local = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-win-'));
        const bin = path.join(local, 'agy', 'bin');
        fs.mkdirSync(bin, { recursive: true });
        const saved = { platform: Object.getOwnPropertyDescriptor(process, 'platform'), path: process.env.PATH, local: process.env.LOCALAPPDATA, bin: process.env.AGY_BIN };
        try {
            Object.defineProperty(process, 'platform', { value: 'win32' });
            process.env.PATH = '';
            process.env.LOCALAPPDATA = local;
            delete process.env.AGY_BIN;
            fs.writeFileSync(path.join(bin, 'agy.cmd'), '');
            fs.chmodSync(path.join(bin, 'agy.cmd'), 0o755);
            assert(findAgyBinary() === null, 'a .cmd cannot be started without a shell');
            fs.writeFileSync(path.join(bin, 'agy.exe'), '');
            fs.chmodSync(path.join(bin, 'agy.exe'), 0o755);
            assert(findAgyBinary() === path.join(bin, 'agy.exe'), String(findAgyBinary()));
        } finally {
            Object.defineProperty(process, 'platform', saved.platform);
            for (const [key, value] of [['PATH', saved.path], ['LOCALAPPDATA', saved.local], ['AGY_BIN', saved.bin]]) {
                if (value === undefined) delete process.env[key]; else process.env[key] = value;
            }
            fs.rmSync(local, { recursive: true, force: true });
        }
    });

    await test('other sign-in variables are removed whatever their case', async () => {
        const { agyEnv } = await import('../src/agy/binary.js');
        process.env.gemini_api_key = 'x';
        try {
            const env = agyEnv();
            assert(!Object.keys(env).some(name => name.toUpperCase() === 'GEMINI_API_KEY'), 'still there');
        } finally {
            delete process.env.gemini_api_key;
        }
    });

    await test('a missing or too old agy is explained', async () => {
        agy.retire();
        await sleep(100);
        const binary = process.env.AGY_BIN;
        process.env.AGY_BIN = path.join(TEMP, 'no-agy');
        try {
            const error = await failure(agy.sendMessage(request('SCENARIO:hello')));
            assert(error.anthropic.statusCode === 400 && /install\.sh/.test(error.message), error.message);
            assert((await account.getStatus()).installed === false, 'not installed');
        } finally {
            process.env.AGY_BIN = binary;
        }
        process.env.FAKE_AGY_VERSION = '1.4.0';
        agy.retire();
        const error = await failure(agy.sendMessage(request('SCENARIO:hello')));
        assert(/too old/.test(error.message), error.message);
        delete process.env.FAKE_AGY_VERSION;
    });

    agy.shutdown();
    await sleep(200);
    const left = [...new Set(journal().filter(e => e.event === 'start').map(e => e.pid))]
        .filter(pid => { try { process.kill(pid, 0); return true; } catch { return false; } });
    await test('shutdown leaves no agy process running', async () => {
        assert(left.length === 0, `still running: ${left}`);
    });

    console.log(`\nTests completed: ${passed} passed, ${failed} failed`);
    fs.rmSync(TEMP, { recursive: true, force: true });
    process.exit(failed ? 1 : 0);
}

runTests().catch((e) => {
    console.error(e);
    process.exit(1);
});

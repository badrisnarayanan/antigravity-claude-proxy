/**
 * Test the agy backend through the running proxy: switching the backend from
 * the terminal, the flag and the web API, HTTP statuses and SSE, and the web
 * routes' protection. Starts its own server on a free port with a temporary
 * home folder and the fake agy.
 */
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-server-test-'));
const STATE = path.join(TEMP, 'state');
const CONFIG_FILE = path.join(TEMP, '.config', 'antigravity-proxy', 'config.json');
fs.mkdirSync(STATE, { recursive: true });
const FAKE_AGY = path.join(__dirname, 'helpers', 'fake-agy.mjs');
const ENV = {
    ...process.env,
    HOME: TEMP,
    USERPROFILE: TEMP,
    HOST: '127.0.0.1',
    AGY_BIN: FAKE_AGY,
    AGY_GEMINI_DIR: path.join(TEMP, 'agy-home'),
    FAKE_AGY_STATE: STATE,
    BACKEND: '',
    API_KEY: '',
    WEBUI_PASSWORD: '',
    // Never the real Claude Code settings.
    CLAUDE_CONFIG_PATH: path.join(TEMP, '.claude')
};
delete ENV.BACKEND;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const journalFile = path.join(STATE, 'journal.jsonl');
const journal = () => (fs.existsSync(journalFile)
    ? fs.readFileSync(journalFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    : []);

const freePort = () => new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        server.close(() => resolve(port));
    });
});

async function startServer(args = [], env = {}) {
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js'), ...args], {
        cwd: TEMP, env: { ...ENV, ...env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe']
    });
    let log = '';
    child.stdout.on('data', d => { log += d; });
    child.stderr.on('data', d => { log += d; });
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100; i++) {
        if (log.includes('Server started successfully')) return { base, port, child, log: () => log };
        await sleep(100);
    }
    child.kill('SIGKILL');
    throw new Error(`server did not start:\n${log}`);
}

const stopServer = (server) => new Promise((resolve) => {
    server.child.once('exit', resolve);
    server.child.kill('SIGTERM');
});

const cli = (...args) => execFileSync(process.execPath, [path.join(ROOT, 'bin', 'cli.js'), ...args], {
    cwd: TEMP, env: ENV, encoding: 'utf8'
});

async function runTests() {
    console.log('╔══════════════════════════════════════════════════════════════╗');
    console.log('║                AGY BACKEND SERVER TEST SUITE                 ║');
    console.log('╚══════════════════════════════════════════════════════════════╝\n');
    fs.chmodSync(FAKE_AGY, 0o755);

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

    let server = await startServer();
    const api = async (url, options = {}) => {
        const response = await fetch(`${server.base}${url}`, {
            ...options,
            headers: { 'Content-Type': 'application/json', ...options.headers },
            body: options.body ? JSON.stringify(options.body) : undefined,
            signal: AbortSignal.timeout(60000)
        });
        const text = await response.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* SSE or plain text */ }
        return { status: response.status, headers: response.headers, text, json };
    };
    const message = (text, extra = {}) => api('/v1/messages', {
        method: 'POST',
        body: { model: 'claude-opus-5-5', max_tokens: 100, messages: [{ role: 'user', content: text }], ...extra }
    });
    const events = (sse) => sse.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
    const backend = async () => (await api('/api/backend')).json.backend;
    // With no accounts, Cloud Code waits for one; give it a moment and leave.
    const askCloudCode = () => fetch(`${server.base}/v1/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(2000),
        body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 100, messages: [{ role: 'user', content: 'SCENARIO:hello' }] })
    }).then(response => response.text()).catch(error => error.name);
    const agyStarts = () => journal().filter(e => e.event === 'start').length;

    await test('the backend is Cloud Code until switched, and agy is not started', async () => {
        assert(await backend() === 'cloudcode', await backend());
        const reply = await askCloudCode();
        assert(!reply.includes('Hello world') && agyStarts() === 0, 'agy must stay off');
    });

    await test('acc backend agy switches the running server', async () => {
        const output = cli('backend', 'agy');
        assert(/Backend set to agy/.test(output), output);
        assert(await backend() === 'agy', 'server switched');
        assert(/Backend: agy/.test(cli('backend')), 'status command');
    });

    await test('a streaming reply is valid SSE', async () => {
        const reply = await message('SCENARIO:hello', { stream: true });
        assert(reply.status === 200, `${reply.status} ${reply.text}`);
        assert(reply.headers.get('content-type').startsWith('text/event-stream'), reply.headers.get('content-type'));
        const types = events(reply.text).map(e => e.type).filter(t => t !== 'ping');
        assert(types[0] === 'message_start' && types.at(-1) === 'message_stop', types.join(','));
        assert(reply.text.includes('event: message_start\ndata: '), 'event lines');
    });

    await test('a plain reply is an Anthropic message', async () => {
        const reply = await message('SCENARIO:hello');
        assert(reply.status === 200 && reply.json.type === 'message', reply.text);
        assert(reply.json.content[0].text === 'Hello world', reply.text);
    });

    await test('a tool round trip works over HTTP', async () => {
        const body = {
            model: 'claude-sonnet-5', max_tokens: 100, stream: true,
            tools: [{ name: 'Read', input_schema: { type: 'object', properties: {} } }],
            messages: [{ role: 'user', content: 'SCENARIO:tool' }]
        };
        const first = events((await api('/v1/messages', { method: 'POST', body })).text);
        const use = first.find(e => e.content_block?.type === 'tool_use').content_block;
        assert(first.find(e => e.type === 'message_delta').delta.stop_reason === 'tool_use', 'stop reason');
        body.messages.push(
            { role: 'assistant', content: [{ ...use, input: { q: 'x' } }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: use.id, content: 'DONE' }] }
        );
        const second = await api('/v1/messages', { method: 'POST', body });
        const text = events(second.text).filter(e => e.delta?.type === 'text_delta').map(e => e.delta.text).join('');
        assert(text === 'RESULT:DONE', text);
    });

    await test('errors before the first event keep their HTTP status', async () => {
        for (const [scenario, status, type] of [
            ['quota-error', 400, 'invalid_request_error'],
            ['acp-error', 400, 'invalid_request_error']
        ]) {
            const reply = await message(`SCENARIO:${scenario}`, { stream: true });
            assert(reply.status === status && reply.json?.error.type === type, `${scenario}: ${reply.status} ${reply.text}`);
        }
        const plain = await message('SCENARIO:capacity-error');
        assert(plain.status === 529 && plain.json.error.type === 'overloaded_error', `${plain.status} ${plain.text}`);
    });

    await test('an error after partial text is sent as an SSE error event', async () => {
        const reply = await message('SCENARIO:silent-error', { stream: true });
        assert(reply.status === 200, `${reply.status}`);
        const error = events(reply.text).find(e => e.type === 'error');
        assert(/something broke/.test(error?.error.message), reply.text);
    });

    await test('invalid requests are 400s', async () => {
        const noMessages = await api('/v1/messages', { method: 'POST', body: { model: 'claude-opus-5-5' } });
        assert(noMessages.status === 400, `${noMessages.status} ${noMessages.text}`);
    });

    await test('a web search over HTTP returns the server tool blocks', async () => {
        const tools = [{ type: 'web_search_20250305', name: 'web_search' }];
        const streamed = await message('SCENARIO:search', { tools, stream: true });
        const blocks = events(streamed.text).filter(e => e.type === 'content_block_start').map(e => e.content_block.type);
        assert(JSON.stringify(blocks) === '["server_tool_use","web_search_tool_result","text"]', `${blocks} ${streamed.text.slice(0, 300)}`);
        const plain = await message('SCENARIO:search', { tools });
        assert(plain.json.content[1].content.length === 3, plain.text);
    });

    await test('closing the connection cancels the agy turn', async () => {
        const mark = journal().length;
        const request = http.request(`${server.base}/v1/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
        request.on('error', () => {});
        request.end(JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'SCENARIO:silent' }] }));
        for (let i = 0; i < 50 && !journal().slice(mark).some(e => e.event === 'prompt'); i++) await sleep(100);
        request.destroy();
        for (let i = 0; i < 30 && !journal().slice(mark).some(e => e.event === 'cancel'); i++) await sleep(100);
        assert(journal().slice(mark).some(e => e.event === 'cancel'), 'no cancel');
    });

    await test('the same for a request that does not stream', async () => {
        const mark = journal().length;
        const controller = new AbortController();
        const pending = fetch(`${server.base}/v1/messages`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
            body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 100, messages: [{ role: 'user', content: 'SCENARIO:silent' }] })
        }).catch(() => 'aborted');
        for (let i = 0; i < 50 && !journal().slice(mark).some(e => e.event === 'prompt'); i++) await sleep(100);
        controller.abort();
        await pending;
        for (let i = 0; i < 30 && !journal().slice(mark).some(e => e.event === 'cancel'); i++) await sleep(100);
        assert(journal().slice(mark).some(e => e.event === 'cancel'), 'no cancel');
    });

    await test('health, models and account limits answer for agy', async () => {
        const health = await api('/health');
        assert(health.status === 200 && health.json.backend === 'agy' && health.json.agy.signedIn, health.text);
        const models = await api('/v1/models');
        assert(models.json.data.some(m => m.id === 'gemini-4-hydrogen-low'), models.text);
        const table = await api('/account-limits?format=table');
        assert(/agy backend/.test(table.text), table.text);
    });

    await test('usage is counted under the model that answered', async () => {
        const history = (await api('/api/stats/history')).json;
        const text = JSON.stringify(history);
        assert(text.includes('gemini') && !text.includes('"claude"'), text.slice(0, 300));
    });

    await test('switching during a reply lets it finish on agy', async () => {
        const mark = journal().length;
        const pending = message('SCENARIO:slow', { stream: true });
        for (let i = 0; i < 50 && !journal().slice(mark).some(e => e.event === 'prompt'); i++) await sleep(50);
        const switched = await api('/api/backend', { method: 'POST', body: { backend: 'cloudcode' } });
        assert(switched.json.backend === 'cloudcode', switched.text);
        const reply = await pending;
        const text = events(reply.text).filter(e => e.delta?.type === 'text_delta').map(e => e.delta.text).join('');
        assert(text === 'first second', reply.text);
        const starts = agyStarts();
        const after = await askCloudCode();
        assert(!after.includes('Hello world') && agyStarts() === starts, 'the next request goes to Cloud Code (no accounts here)');
    });

    await test('agy processes are closed after switching away', async () => {
        await sleep(300);
        const alive = [...new Set(journal().filter(e => e.event === 'start' && e.args.includes('--agent')).map(e => e.pid))]
            .filter(isRunning);
        assert(alive.length === 0, `still running: ${alive}`);
    });

    await test('web switching saves the choice and rejects unknown names', async () => {
        const bad = await api('/api/backend', { method: 'POST', body: { backend: 'openai' } });
        assert(bad.status === 400, bad.text);
        await api('/api/backend', { method: 'POST', body: { backend: 'agy' } });
        assert(JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')).backend === 'agy', 'saved');
    });

    await test('saving other settings keeps a backend chosen in the terminal', async () => {
        cli('backend', 'cloudcode');
        const saved = await api('/api/config', { method: 'POST', body: { logLevel: 'info' } });
        assert(saved.status === 200, saved.text);
        assert(JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')).backend === 'cloudcode', 'kept');
        assert(await backend() === 'cloudcode', 'active');
    });

    await test('agy settings are saved and used', async () => {
        cli('backend', 'agy');
        const saved = await api('/api/agy/settings', { method: 'POST', body: { effort: 'low' } });
        assert(saved.json.agy.effort === 'low' && saved.json.agy.model === 'gemini-4-hydrogen', saved.text);
        const reply = await message('SCENARIO:settings');
        assert(reply.json.content[0].text === 'gemini-4-hydrogen/low', reply.text);
        const bad = await api('/api/agy/settings', { method: 'POST', body: { effort: 'huge' } });
        assert(bad.status === 400, bad.text);
    });

    await test('a web page on another site cannot switch the backend or sign in', async () => {
        for (const url of ['/api/backend', '/api/agy/login', '/api/agy/logout']) {
            const reply = await api(url, { method: 'POST', body: { backend: 'cloudcode' }, headers: { Origin: 'https://evil.example' } });
            assert(reply.status === 403, `${url}: ${reply.status}`);
        }
    });

    await test('the web sign-in flow reaches agy', async () => {
        const start = await api('/api/agy/login', { method: 'POST', body: {} });
        assert(start.json.url?.startsWith('https://accounts.google.com/'), start.text);
        const wrong = await api('/api/agy/login/complete', { method: 'POST', body: { code: 'nope' } });
        assert(wrong.status === 400, wrong.text);
        await api('/api/agy/login', { method: 'POST', body: {} });
        const right = await api('/api/agy/login/complete', { method: 'POST', body: { code: 'good-code' } });
        assert(right.status === 200, right.text);
    });

    await stopServer(server);

    await test('acc backend does not copy a config.json of the current folder', async () => {
        const saved = fs.readFileSync(CONFIG_FILE, 'utf8');
        fs.rmSync(CONFIG_FILE);
        const local = path.join(TEMP, 'config.json');
        fs.writeFileSync(local, JSON.stringify({ apiKey: 'local-only', logLevel: 'warn' }));
        try {
            cli('backend', 'agy');
            const written = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
            assert(written.backend === 'agy' && !('apiKey' in written), JSON.stringify(written));
            // The server still reads the local file beside the backend choice.
            server = await startServer();
            assert((await api('/v1/models')).status === 401, 'local apiKey still applies');
            assert(await backend() === 'agy', 'backend applied');
            await stopServer(server);
        } finally {
            fs.rmSync(local);
            fs.writeFileSync(CONFIG_FILE, saved);
        }
    });

    await test('--backend=agy wins over the saved choice until it is switched', async () => {
        cli('backend', 'cloudcode');
        server = await startServer(['--backend=agy']);
        assert(await backend() === 'agy', 'flag');
        await sleep(20);
        cli('backend', 'cloudcode');
        assert(await backend() === 'cloudcode', 'terminal switch wins afterwards');
        await stopServer(server);
        server = await startServer(['--backend', 'agy']);
        assert(await backend() === 'agy', 'space form');
        await stopServer(server);
        server = await startServer(['--backend=nonsense']);
        assert(await backend() === 'cloudcode' && /Unknown backend/.test(server.log()), 'unknown name ignored');
        await stopServer(server);
    });

    await test('with a WebUI password the agy routes need it', async () => {
        server = await startServer(['--backend=agy'], { WEBUI_PASSWORD: 'secret' });
        for (const url of ['/api/backend', '/api/agy/status']) {
            assert((await api(url)).status === 401, `${url} open`);
        }
        assert((await api('/api/agy/login', { method: 'POST', body: {} })).status === 401, 'login open');
        const allowed = await api('/api/backend', { headers: { 'x-webui-password': 'secret' } });
        assert(allowed.json.backend === 'agy', allowed.text);
        await stopServer(server);
    });

    await test('old conversations are deleted from the proxy\'s own folder', async () => {
        const mark = journal().length;
        server = await startServer(['--backend=agy'], { AGY_GEMINI_DIR: '' });
        await message('SCENARIO:hello');
        for (let i = 0; i < 30 && !journal().slice(mark).some(e => e.event === 'prune'); i++) await sleep(100);
        const prune = journal().slice(mark).find(e => e.event === 'prune');
        const own = `--gemini_dir=${path.join(TEMP, '.config', 'antigravity-proxy', 'agy')}`;
        assert(prune?.args.includes(own) && prune.args.includes('7d'), JSON.stringify(prune));
        await stopServer(server);
    });

    await test('a sign-in from the terminal reaches the running server', async () => {
        server = await startServer(['--backend=agy']);
        const mark = journal().length;
        await message('SCENARIO:hello');
        const worker = journal().slice(mark).find(e => e.event === 'start' && e.args.includes('--agent')).pid;
        assert((await api('/api/agy/status')).json.agy.signedIn === true, 'signed in');
        const before = agyStarts();
        fs.writeFileSync(path.join(STATE, 'signed-out'), '');
        execFileSync(process.execPath, [path.join(ROOT, 'bin', 'cli.js'), 'agy', 'login'], { cwd: TEMP, env: ENV, input: 'good-code\n' });
        const reply = await message('SCENARIO:hello');
        assert(reply.status === 200 && agyStarts() > before, `no new process: ${agyStarts()} ${before}`);
        await sleep(200);
        let alive = true;
        try { process.kill(worker, 0); } catch { alive = false; }
        assert(!alive, 'the process with the earlier sign-in is still running');
        const signedOut = cli('agy', 'logout');
        assert(/signed out/.test(signedOut), signedOut);
        assert((await api('/api/agy/status')).json.agy.signedIn === false, 'status cache dropped');
        assert((await message('SCENARIO:hello')).status === 400, 'old process not reused after sign-out');
        fs.rmSync(path.join(STATE, 'signed-out'));
        await stopServer(server);
    });

    await test('terminal commands show the backend and what applies to it', async () => {
        cli('backend', 'agy');
        assert(/Note: the agy backend is selected/.test(cli('accounts', 'list')), 'accounts note');
        server = await startServer();
        assert(/acc agy login/.test(server.log()) && !/npm run accounts/.test(server.log()), 'agy banner');
        await stopServer(server);
        cli('backend', 'cloudcode');
        assert(!/Note: the agy backend/.test(cli('accounts', 'list')), 'no note');
        server = await startServer();
        assert(/npm run accounts/.test(server.log()), 'pool banner');
        await stopServer(server);
    });

    await test('the agy Claude Code preset is offered in agy mode and written where Claude Code reads', async () => {
        server = await startServer(['--backend=agy']);
        const { presets } = (await api('/api/claude/presets')).json;
        const [first] = presets;
        assert(first.name === 'Antigravity CLI (agy)' && first.config.ANTHROPIC_MODEL === 'gemini-4-hydrogen[1m]', JSON.stringify(first));
        assert(first.config.ANTHROPIC_BASE_URL.endsWith(`:${server.port}`), first.config.ANTHROPIC_BASE_URL);
        const saved = await api('/api/claude/config', { method: 'POST', body: { env: first.config } });
        assert(saved.status === 200, saved.text);
        const written = JSON.parse(fs.readFileSync(path.join(TEMP, '.claude', 'settings.json'), 'utf8'));
        assert(written.env.ANTHROPIC_DEFAULT_HAIKU_MODEL === 'gemini-4-hydrogen-low[1m]', JSON.stringify(written));
        await api('/api/claude/mode', { method: 'POST', body: { mode: 'paid' } });
        const proxy = await api('/api/claude/mode', { method: 'POST', body: { mode: 'proxy' } });
        assert(proxy.json.config.env.ANTHROPIC_MODEL === 'gemini-4-hydrogen[1m]', proxy.text);
        await api('/api/backend', { method: 'POST', body: { backend: 'cloudcode' } });
        const after = (await api('/api/claude/presets')).json.presets;
        assert(!after.some(preset => preset.name === first.name), 'agy preset hidden for Cloud Code');
        await stopServer(server);
    });

    await test('a retired default model is reported to the web UI and the terminal', async () => {
        server = await startServer(['--backend=agy']);
        const set = await api('/api/agy/settings', { method: 'POST', body: { model: 'gemini-3-gone' } });
        assert(set.status === 200, set.text);
        const choice = (await api('/api/agy/models')).json;
        assert(choice.missingModel === 'gemini-3-gone' && choice.defaultModel === 'gemini-4-hydrogen', JSON.stringify(choice));
        const [preset] = (await api('/api/claude/presets')).json.presets;
        assert(preset.config.ANTHROPIC_MODEL === 'gemini-4-hydrogen[1m]', preset.config.ANTHROPIC_MODEL);
        const reply = await message('SCENARIO:hello');
        assert(reply.json.model.startsWith('gemini-4-hydrogen-'), reply.json.model);
        assert(/no longer offers gemini-3-gone/.test(server.log()), 'logged');
        assert(/gemini-3-gone is no longer offered; gemini-4-hydrogen answers/.test(cli('agy', 'status')), 'terminal notice');
        await api('/api/agy/settings', { method: 'POST', body: { model: 'gemini-4-hydrogen' } });
        assert((await api('/api/agy/models')).json.missingModel === null, 'cleared');
        assert(!/no longer offered/.test(cli('agy', 'status')), 'no notice');
        await stopServer(server);
    });

    await test('in agy mode the account pool is never started', async () => {
        server = await startServer(['--backend=agy']);
        await message('SCENARIO:hello');
        for (const url of ['/health', '/v1/models', '/account-limits?includeHistory=true', '/api/account-quotas', '/v1/account-quotas', '/api/backend', '/api/agy/quota']) {
            const reply = await api(url);
            assert(reply.status === 200, `${url}: ${reply.status} ${reply.text}`);
        }
        assert(!/Account pool initialized|ModelCatalog/.test(server.log()), server.log().slice(-800));
        await stopServer(server);
    });

    // A process that has exited but was not yet reaped by its parent (a zombie) still
    // answers kill(pid, 0). In containers whose PID 1 never reaps orphans, every
    // stopped agy stays a zombie, so on Linux read its state and count Z as stopped.
    function isRunning(pid) {
        try { process.kill(pid, 0); } catch { return false; }
        try {
            const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
            return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
        } catch {
            return true;
        }
    }

    await test('stopping the server stops agy', async () => {
        server = await startServer(['--backend=agy']);
        await message('SCENARIO:hello');
        await stopServer(server);
        await sleep(500);
        const alive = [...new Set(journal().filter(e => e.event === 'start').map(e => e.pid))]
            .filter(isRunning);
        assert(alive.length === 0, `still running: ${alive}`);
    });

    console.log(`\nTests completed: ${passed} passed, ${failed} failed`);
    server.child.kill('SIGKILL');
    fs.rmSync(TEMP, { recursive: true, force: true });
    process.exit(failed ? 1 : 0);
}

runTests().catch((e) => {
    console.error(e);
    process.exit(1);
});

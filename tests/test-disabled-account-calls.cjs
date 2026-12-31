/**
 * A disabled account is left alone
 *
 * Turning an account off in the WebUI should stop the proxy from talking to
 * Google for it. /health and /account-limits (which the dashboard polls) used to
 * refresh its token and ask for its quotas anyway.
 *
 * The server runs with HTTPS_PROXY pointing at a local listener that counts
 * every outbound connection and refuses it, so any Google call shows up as a
 * count, without reaching Google.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function freePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.listen(0, '127.0.0.1', () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
        srv.on('error', reject);
    });
}

/** A stand-in proxy that records every CONNECT (or plain request) and refuses it */
async function startCounter() {
    const hosts = [];
    const server = http.createServer((req, res) => {
        hosts.push(req.headers.host || req.url);
        res.writeHead(502);
        res.end();
    });
    server.on('connect', (req, socket) => {
        hosts.push(req.url);
        socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    const port = await freePort();
    await new Promise(r => server.listen(port, '127.0.0.1', r));
    return { port, hosts, close: () => new Promise(r => server.close(r)) };
}

function makeHome(enabled) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'disabled-acct-'));
    const dir = path.join(home, '.config', 'antigravity-proxy');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({
        accounts: [{
            email: 'someone@example.com',
            source: 'oauth',
            refreshToken: 'fake-refresh-token||fake-project',
            enabled,
            isInvalid: false,
            invalidReason: null,
            modelRateLimits: {},
            lastUsed: null,
            addedAt: new Date().toISOString()
        }],
        settings: {},
        activeIndex: 0
    }));
    return home;
}

async function startServer(home, proxyPort) {
    const port = await freePort();
    const env = { ...process.env, HOME: home, USERPROFILE: home, PORT: String(port) };
    for (const k of ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'no_proxy', 'NO_PROXY']) delete env[k];
    env.HTTPS_PROXY = `http://127.0.0.1:${proxyPort}`;
    env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;
    env.NO_PROXY = 'localhost';
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], {
        cwd: home, env, stdio: ['ignore', 'pipe', 'pipe']
    });
    let log = '';
    child.stdout.on('data', d => { log += d; });
    child.stderr.on('data', d => { log += d; });
    for (let i = 0; i < 150; i++) {
        if (log.includes('Server started successfully')) {
            return { base: `http://127.0.0.1:${port}`, child, log: () => log };
        }
        await sleep(100);
    }
    child.kill('SIGKILL');
    throw new Error(`server did not start:\n${log}`);
}

const stopServer = (server) => new Promise((resolve) => {
    server.child.once('exit', resolve);
    server.child.kill('SIGKILL');
});

async function getJson(url) {
    const res = await fetch(url);
    return { status: res.status, body: await res.json() };
}

async function runTests() {
    console.log('╔══════════════════════════════════════════════════════════════╗');
    console.log('║          DISABLED ACCOUNT: NO GOOGLE CALLS TEST SUITE        ║');
    console.log('╚══════════════════════════════════════════════════════════════╝\n');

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
    const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

    await test('/health and /account-limits make no outbound call for a disabled account', async () => {
        const counter = await startCounter();
        const home = makeHome(false);
        const server = await startServer(home, counter.port);
        try {
            const health = await getJson(`${server.base}/health`);
            const limits = await getJson(`${server.base}/account-limits`);
            await sleep(300);
            const h = health.body.accounts?.[0];
            const l = limits.body.accounts?.[0];
            assert(h?.status === 'disabled', `/health status: ${h?.status}`);
            assert(l?.status === 'disabled', `/account-limits status: ${l?.status}`);
            assert(l?.enabled === false, 'enabled flag still reported as false');
            assert(counter.hosts.length === 0, `outbound calls: ${counter.hosts.join(', ')}`);
        } finally {
            await stopServer(server);
            await counter.close();
            fs.rmSync(home, { recursive: true, force: true });
        }
    });

    await test('the table view lists a disabled account as disabled', async () => {
        const counter = await startCounter();
        const home = makeHome(false);
        const server = await startServer(home, counter.port);
        try {
            const res = await fetch(`${server.base}/account-limits?format=table`);
            const text = await res.text();
            assert(/someone\s+disabled/.test(text), `table:\n${text}`);
            assert(counter.hosts.length === 0, `outbound calls: ${counter.hosts.join(', ')}`);
        } finally {
            await stopServer(server);
            await counter.close();
            fs.rmSync(home, { recursive: true, force: true });
        }
    });

    await test('control: an enabled account does reach out (the counter sees calls)', async () => {
        const counter = await startCounter();
        const home = makeHome(true);
        const server = await startServer(home, counter.port);
        try {
            await getJson(`${server.base}/account-limits`);
            await sleep(300);
            assert(counter.hosts.length > 0, 'no outbound call seen for an enabled account');
        } finally {
            await stopServer(server);
            await counter.close();
            fs.rmSync(home, { recursive: true, force: true });
        }
    });

    console.log(`\nTests completed: ${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
}

runTests().catch((e) => {
    console.error(e);
    process.exit(1);
});

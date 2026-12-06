/**
 * A Terms of Service ban mark survives a restart.
 *
 * A banned account still refreshes its OAuth token, so before this fix a
 * restart (which reset every invalid mark) and the next token refresh (which
 * cleared the mark on success) sent requests to the banned account again.
 *
 * Tests:
 * 1. ban / lasting-mark helpers
 * 2. save + load keeps ban and verification marks, resets transient ones
 * 3. AccountManager: a marked ban is still skipped after a "restart"
 * 4. a successful token refresh keeps a ban mark, clears a transient one
 * 5. CLI: list/verify show the mark, unban clears it, other marks survive saves
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// The token-refresh test stubs global fetch; an outbound proxy setting would
// route the call through undici instead, so turn it off for this process.
for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) delete process.env[k];

const BANNED = 'Account banned — Gemini disabled for Terms of Service violation';

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        console.log(`  ✓ ${name}`);
        passed++;
    } catch (e) {
        console.log(`  ✗ ${name}`);
        console.log(`    ${e.message}`);
        failed++;
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

function accountsFixture() {
    return [
        { email: 'banned@example.com', source: 'oauth', refreshToken: 'rt-banned', isInvalid: true, invalidReason: BANNED, verifyUrl: null },
        { email: 'verify@example.com', source: 'oauth', refreshToken: 'rt-verify', isInvalid: true, invalidReason: 'Account requires verification', verifyUrl: 'https://accounts.google.com/signin/continue?x=1' },
        { email: 'revoked@example.com', source: 'oauth', refreshToken: 'rt-revoked', isInvalid: true, invalidReason: 'Token revoked - re-authentication required', verifyUrl: null },
        { email: 'ok@example.com', source: 'oauth', refreshToken: 'rt-ok', isInvalid: false, invalidReason: null, verifyUrl: null },
        { email: 'off@example.com', source: 'oauth', refreshToken: 'rt-off', enabled: false, isInvalid: false, invalidReason: null, verifyUrl: null }
    ];
}

function tmpConfig() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ban-mark-'));
    return path.join(dir, 'accounts.json');
}

async function run() {
    console.log('\n=== Ban mark survives restart ===\n');
    const { isBanReason, isBanned, hasLastingInvalidMark } = await import('../src/account-manager/rate-limits.js');
    const { loadAccounts, saveAccounts } = await import('../src/account-manager/storage.js');
    const { AccountManager } = await import('../src/account-manager/index.js');
    const { getTokenForAccount } = await import('../src/account-manager/credentials.js');

    await test('isBanReason matches the ToS ban reason only', () => {
        assert(isBanReason(BANNED));
        assert(isBanReason('Gemini disabled for Terms of Service violation'));
        assert(!isBanReason('Account requires verification'));
        assert(!isBanReason('Token revoked - re-authentication required'));
        assert(!isBanReason(null));
    });

    await test('isBanned / hasLastingInvalidMark need isInvalid', () => {
        assert(isBanned({ isInvalid: true, invalidReason: BANNED }));
        assert(!isBanned({ isInvalid: false, invalidReason: BANNED }));
        assert(hasLastingInvalidMark({ isInvalid: true, invalidReason: BANNED }));
        assert(hasLastingInvalidMark({ isInvalid: true, invalidReason: 'x', verifyUrl: 'https://a' }));
        assert(!hasLastingInvalidMark({ isInvalid: true, invalidReason: 'Token revoked' }));
        assert(!hasLastingInvalidMark({ isInvalid: false, verifyUrl: 'https://a' }));
    });

    await test('save + load keeps ban and verification marks, resets others', async () => {
        const configPath = tmpConfig();
        await saveAccounts(configPath, accountsFixture(), {}, 0);
        const { accounts } = await loadAccounts(configPath);
        const by = Object.fromEntries(accounts.map(a => [a.email, a]));
        assert(by['banned@example.com'].isInvalid === true, 'ban mark lost on load');
        assert(by['banned@example.com'].invalidReason === BANNED, 'ban reason lost on load');
        assert(by['verify@example.com'].isInvalid === true, 'verification mark lost on load');
        assert(by['revoked@example.com'].isInvalid === false, 'transient mark should reset on load');
        assert(by['revoked@example.com'].invalidReason === null);
        assert(by['ok@example.com'].isInvalid === false);
    });

    await test('AccountManager: a ban marked at runtime is still skipped after a restart', async () => {
        const configPath = tmpConfig();
        const fixture = accountsFixture().filter(a => a.email === 'ok@example.com');
        fixture.push({ email: 'soon-banned@example.com', source: 'oauth', refreshToken: 'rt-x', isInvalid: false });
        await saveAccounts(configPath, fixture, {}, 0);

        const first = new AccountManager(configPath, 'round-robin');
        await first.initialize();
        first.markInvalid('soon-banned@example.com', BANNED);
        await first.saveToDisk();

        const second = new AccountManager(configPath, 'round-robin');
        await second.initialize();
        const acc = second.getAllAccounts().find(a => a.email === 'soon-banned@example.com');
        assert(acc.isInvalid === true, 'mark lost after restart');
        const available = second.getAvailableAccounts().map(a => a.email);
        assert(!available.includes('soon-banned@example.com'), 'banned account is available after restart');
        for (let i = 0; i < 4; i++) {
            const { account } = second.selectAccount('gemini-3-flash');
            assert(account && account.email === 'ok@example.com', `selected ${account?.email}`);
        }
    });

    await test('a successful token refresh keeps a ban mark, clears a transient one', async () => {
        const realFetch = globalThis.fetch;
        globalThis.fetch = async () => new Response(JSON.stringify({ access_token: 'at', expires_in: 3600 }), {
            status: 200, headers: { 'content-type': 'application/json' }
        });
        try {
            const banned = { email: 'b@example.com', source: 'oauth', refreshToken: 'rt', isInvalid: true, invalidReason: BANNED };
            await getTokenForAccount(banned, new Map(), null, null);
            assert(banned.isInvalid === true, 'token refresh cleared the ban mark');

            const transient = { email: 't@example.com', source: 'oauth', refreshToken: 'rt', isInvalid: true, invalidReason: 'Token refresh failed' };
            await getTokenForAccount(transient, new Map(), null, null);
            assert(transient.isInvalid === false, 'transient mark should clear on a good refresh');
        } finally {
            globalThis.fetch = realFetch;
        }
    });

    // CLI runs against a temp HOME (config lives in ~/.config/antigravity-proxy)
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ban-cli-'));
    const cliConfig = path.join(home, '.config', 'antigravity-proxy', 'accounts.json');
    fs.mkdirSync(path.dirname(cliConfig), { recursive: true });
    fs.writeFileSync(cliConfig, JSON.stringify({ accounts: accountsFixture(), settings: {}, activeIndex: 0 }, null, 2));
    const cli = path.join(__dirname, '..', 'src', 'cli', 'accounts.js');
    const env = { ...process.env, HOME: home, USERPROFILE: home, PORT: '1' };
    const runCli = (...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', input: '' });

    await test('CLI list shows banned and verification marks', () => {
        const r = runCli('list');
        assert(/banned@example\.com \(banned by Google/.test(r.stdout), r.stdout);
        assert(/verify@example\.com \(needs verification/.test(r.stdout), r.stdout);
        assert(/accounts unban/.test(r.stdout), 'list should say how to clear a ban');
    });

    await test('CLI unban <email> clears only that mark; other saved marks stay', () => {
        const r = runCli('unban', 'banned@example.com');
        assert(/Cleared the ban mark on banned@example\.com/.test(r.stdout), r.stdout + r.stderr);
        const saved = JSON.parse(fs.readFileSync(cliConfig, 'utf8')).accounts;
        const by = Object.fromEntries(saved.map(a => [a.email, a]));
        assert(!by['banned@example.com'].isInvalid, 'ban mark not cleared');
        assert(by['verify@example.com'].isInvalid === true, 'CLI save dropped the verification mark');
        assert(by['verify@example.com'].verifyUrl, 'CLI save dropped the verify URL');
        assert(by['ok@example.com'].refreshToken === 'rt-ok', 'CLI save dropped a token');
        assert(by['off@example.com'].enabled === false, 'CLI save turned a disabled account back on');
    });

    await test('CLI unban with nothing banned says so', () => {
        const r = runCli('unban', 'banned@example.com');
        assert(/No account is marked banned/.test(r.stdout), r.stdout);
    });

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
}

run().catch(e => { console.error(e); process.exit(1); });

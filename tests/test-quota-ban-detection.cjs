/**
 * The quota check notices a Terms of Service ban.
 *
 * loadCodeAssist and fetchAvailableModels threw ACCOUNT_BANNED inside their
 * own try, and their own catch swallowed it, so the background model-list
 * refresh, /account-limits and /health never marked a banned account: only a
 * chat request did.
 *
 * retrieveUserQuotaSummary is left as it was: its answers are shared by every
 * account on the same project (free accounts share one), so a ban there can't
 * be pinned on one account.
 *
 * Only Google's ToS ban message counts. Other 403s (VALIDATION_REQUIRED, a
 * bare refusal) are not a ban, and a normal answer never clears a saved mark.
 * No test here makes a call that the proxy didn't already make.
 *
 * Tests:
 * 1. tier and model list calls report the ban and stop there
 * 2. other 403s are not a ban
 * 3. refreshAccountQuota marks the account banned (background refresh and /account-limits)
 * 4. the shared quota summary never marks an account
 * 5. a normal answer never clears a saved ban mark
 */

// The tests stub global fetch; an outbound proxy setting would route calls
// through undici instead, so turn it off for this process.
for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) delete process.env[k];

const BANNED = 'Account banned — Gemini disabled for Terms of Service violation';

// The 403 body Google sends for a ToS ban (#283)
const TOS_BAN_BODY = JSON.stringify({
    error: {
        code: 403,
        message: 'Gemini has been disabled in this account for violation of Terms of Service. If you believe this is an error, contact gemini-code-assist-user-feedback@google.com.',
        status: 'PERMISSION_DENIED'
    }
});
// What the banned test account gets from retrieveUserQuotaSummary today
const VALIDATION_BODY = JSON.stringify({
    error: {
        code: 403,
        message: 'Verify your account to continue.',
        status: 'PERMISSION_DENIED',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'VALIDATION_REQUIRED', domain: 'cloudcode-pa.googleapis.com' }]
    }
});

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

/** Stub global fetch: route(url) -> { status, body }. Returns the list of called URLs. */
function stubFetch(route) {
    const calls = [];
    globalThis.fetch = async (url) => {
        calls.push(String(url));
        const { status, body } = route(String(url));
        return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
            status,
            headers: { 'Content-Type': 'application/json' }
        });
    };
    return calls;
}
const method = url => url.split(':').pop();
const isBanError = e => typeof e?.message === 'string' && e.message.startsWith('ACCOUNT_BANNED:');

function fakeManager(accounts) {
    const marked = [];
    return {
        marked,
        getAllAccounts: () => accounts,
        getTokenForAccount: async () => 'token',
        getProjectForAccount: async () => 'project-1',
        saveToDisk: async () => {},
        markInvalid(email, reason) {
            marked.push({ email, reason });
            const a = accounts.find(x => x.email === email);
            if (a) { a.isInvalid = true; a.invalidReason = reason; }
        }
    };
}

async function run() {
    console.log('\n=== Quota check notices a ToS ban ===\n');
    const realFetch = globalThis.fetch;
    const { getSubscriptionTier, fetchAvailableModels, getModelQuotas } = await import('../src/cloudcode/model-api.js');
    const { requestQuotaSummary, createAccountQuotaReporter } = await import('../src/cloudcode/quota-summary.js');
    const { refreshAccountQuota, ModelCatalogRefresher } = await import('../src/account-manager/model-catalog.js');

    try {
        console.log('1. Calls report the ban and stop there');
        await test('loadCodeAssist ToS 403 -> ACCOUNT_BANNED, second endpoint not asked', async () => {
            const calls = stubFetch(() => ({ status: 403, body: TOS_BAN_BODY }));
            let err = null;
            try { await getSubscriptionTier('token'); } catch (e) { err = e; }
            assert(err && isBanError(err), `expected ACCOUNT_BANNED, got ${err ? err.message : 'no error (default tier)'}`);
            assert(calls.length === 1, `expected 1 call, got ${calls.length}`);
        });
        await test('fetchAvailableModels ToS 403 -> ACCOUNT_BANNED, second endpoint not asked', async () => {
            const calls = stubFetch(() => ({ status: 403, body: TOS_BAN_BODY }));
            let err = null;
            try { await fetchAvailableModels('token', 'project-1'); } catch (e) { err = e; }
            assert(err && isBanError(err), `expected ACCOUNT_BANNED, got ${err ? err.message : 'no error'}`);
            assert(calls.length === 1, `expected 1 call, got ${calls.length}`);
        });
        console.log('\n2. Other 403s are not a ban');
        await test('loadCodeAssist VALIDATION_REQUIRED -> default tier, no ban', async () => {
            stubFetch(() => ({ status: 403, body: VALIDATION_BODY }));
            const r = await getSubscriptionTier('token');
            assert(r.tier === 'free' && r.projectId === null, JSON.stringify(r));
        });
        await test('fetchAvailableModels VALIDATION_REQUIRED -> ordinary failure', async () => {
            stubFetch(() => ({ status: 403, body: VALIDATION_BODY }));
            let err = null;
            try { await fetchAvailableModels('token'); } catch (e) { err = e; }
            assert(err && !isBanError(err), `expected ordinary failure, got ${err ? err.message : 'no error'}`);
        });
        await test('retrieveUserQuotaSummary VALIDATION_REQUIRED -> HTTP 403, no ban', async () => {
            stubFetch(() => ({ status: 403, body: VALIDATION_BODY }));
            let err = null;
            try { await requestQuotaSummary('token', 'project-1'); } catch (e) { err = e; }
            assert(err && err.message === 'HTTP 403' && err.status === 403, err && err.message);
        });

        console.log('\n3. refreshAccountQuota marks the account banned');
        await test('ban on loadCodeAssist -> banned, model list not asked', async () => {
            const calls = stubFetch(url => method(url) === 'loadCodeAssist'
                ? { status: 403, body: TOS_BAN_BODY }
                : { status: 200, body: { models: {} } });
            const account = { email: 'a@example.com' };
            const am = fakeManager([account]);
            const r = await refreshAccountQuota(am, account);
            assert(r.status === 'banned', JSON.stringify(r));
            assert(am.marked.length === 1 && am.marked[0].reason === BANNED, JSON.stringify(am.marked));
            assert(!calls.some(u => method(u) === 'fetchAvailableModels'), 'no model-list call after a ban');
        });
        await test('ban on fetchAvailableModels -> banned', async () => {
            stubFetch(url => method(url) === 'loadCodeAssist'
                ? { status: 200, body: { cloudaicompanionProject: 'project-1', currentTier: { id: 'free-tier' } } }
                : { status: 403, body: TOS_BAN_BODY });
            const account = { email: 'b@example.com' };
            const am = fakeManager([account]);
            const r = await refreshAccountQuota(am, account);
            assert(r.status === 'banned', JSON.stringify(r));
            assert(am.marked.length === 1, JSON.stringify(am.marked));
        });
        await test('VALIDATION_REQUIRED on both -> error, not marked', async () => {
            stubFetch(() => ({ status: 403, body: VALIDATION_BODY }));
            const account = { email: 'c@example.com' };
            const am = fakeManager([account]);
            const r = await refreshAccountQuota(am, account);
            assert(r.status === 'error', JSON.stringify(r));
            assert(am.marked.length === 0 && !account.isInvalid, 'not marked');
        });
        await test('background refresher marks a banned account', async () => {
            stubFetch(() => ({ status: 403, body: TOS_BAN_BODY }));
            const account = { email: 'd@example.com' };
            const am = fakeManager([account]);
            const refresher = new ModelCatalogRefresher(am, { intervalMs: 0, staggerMs: 0 });
            const r = await refresher.refreshAll();
            assert(r.failed === 1, JSON.stringify(r));
            assert(account.isInvalid && account.invalidReason === BANNED, 'marked banned');
        });

        console.log('\n4. The shared quota summary never marks an account');
        await test('retrieveUserQuotaSummary ToS 403 -> plain HTTP 403, one call', async () => {
            const calls = stubFetch(() => ({ status: 403, body: TOS_BAN_BODY }));
            let err = null;
            try { await requestQuotaSummary('token', 'project-1'); } catch (e) { err = e; }
            assert(err && err.message === 'HTTP 403' && !isBanError(err), err && err.message);
            assert(calls.length === 1, `expected 1 call, got ${calls.length}`);
        });
        await test('/v1/account-quotas reporter: a refused summary is an error, not a mark', async () => {
            const account = { email: 'e@example.com' };
            const am = fakeManager([account]);
            const reporter = createAccountQuotaReporter({
                accountManager: am,
                fetchSummary: async () => { throw Object.assign(new Error('HTTP 403'), { status: 403 }); }
            });
            const reply = await reporter.getAccountQuotas();
            assert(am.marked.length === 0 && !account.isInvalid, 'not marked');
            assert(reply.accounts[0].status === 'error', JSON.stringify(reply.accounts[0]));
        });
        await test('a failed summary overlay still falls back to the model list', async () => {
            const q = await getModelQuotas('token', 'project-1', {
                fetchAvailableModels: async () => ({ models: { 'claude-sonnet-4-6': { quotaInfo: { remainingFraction: 1 } } } }),
                fetchQuotaSummary: async () => { throw Object.assign(new Error('HTTP 403'), { status: 403 }); }
            });
            assert(q['claude-sonnet-4-6']?.remainingFraction === 1, JSON.stringify(q));
        });

        console.log('\n5. A normal answer never clears a saved ban');
        await test('refreshAccountQuota with good answers leaves the mark alone', async () => {
            const account = { email: 'g@example.com', isInvalid: true, invalidReason: BANNED };
            const am = fakeManager([account]);
            const r = await refreshAccountQuota(am, account, {
                getSubscriptionTier: async () => ({ tier: 'free', projectId: 'project-1' }),
                getModelQuotas: async () => ({ 'gemini-3-flash': { remainingFraction: 1, resetTime: null } })
            });
            assert(r.status === 'ok', JSON.stringify(r));
            assert(account.isInvalid === true && account.invalidReason === BANNED, 'mark kept');
        });
        await test('background refresher skips a banned account (no Google call)', async () => {
            const calls = stubFetch(() => ({ status: 200, body: {} }));
            const account = { email: 'h@example.com', isInvalid: true, invalidReason: BANNED };
            const am = fakeManager([account]);
            const refresher = new ModelCatalogRefresher(am, { intervalMs: 0, staggerMs: 0 });
            const r = await refresher.refreshAll();
            assert(r.skipped === 1 && calls.length === 0, `${JSON.stringify(r)} calls=${calls.length}`);
            assert(account.isInvalid === true, 'mark kept');
        });
    } finally {
        globalThis.fetch = realFetch;
    }

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : 0);
}

run().catch((e) => {
    console.error(e);
    process.exit(1);
});

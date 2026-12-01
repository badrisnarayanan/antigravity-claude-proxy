/**
 * Test WAF Bare-429 & ToS-Ban Circuit Breaker + Ban State Persistence
 *
 * Verifies:
 * 1. isBareWaf429 classifies opaque bare 429 (object & SSE array) without
 *    misclassifying genuine quota, capacity, Retry-After, or slow 429s.
 * 2. isAccountBanned matches TOS_VIOLATION and Terms of Service violation variants.
 * 3. WAF_CONTENT_FILTER / ACCOUNT_TOS_BANNED errors never match isRateLimitError /
 *    isAccountForbiddenError and map to HTTP 400 invalid_request_error in parseError
 *    even when elapsedMs contains '401' or '429'.
 * 4. loadAccounts preserves isInvalid across restarts for permanently ToS-banned,
 *    token-revoked, and verifyUrl accounts while resetting transient invalid flags.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

async function runTests() {
    console.log('╔══════════════════════════════════════════════════════════════╗');
    console.log('║       WAF 429 & TOS BAN CIRCUIT-BREAKER TEST SUITE           ║');
    console.log('╚══════════════════════════════════════════════════════════════╝\n');

    const {
        isBareWaf429,
        isWafFilterError,
        isAccountTosBannedError,
        isAccountBanned
    } = await import('../src/cloudcode/rate-limit-state.js');
    const { isRateLimitError, isAccountForbiddenError, isAuthError } = await import('../src/errors.js');
    const { loadAccounts } = await import('../src/account-manager/storage.js');
    const { parseError } = await import('../src/server.js');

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

    function assert(cond, message) {
        if (!cond) throw new Error(message);
    }

    const emptyHeaders = { get: () => null };
    const bareObj = JSON.stringify({
        error: {
            code: 429,
            message: 'Resource has been exhausted (e.g. check quota).',
            status: 'RESOURCE_EXHAUSTED'
        }
    });
    const bareArr = JSON.stringify([{
        error: {
            code: 429,
            message: 'Resource has been exhausted (e.g. check quota).',
            status: 'RESOURCE_EXHAUSTED'
        }
    }]);

    await test('isBareWaf429 matches bare 429 object and SSE array-wrapped body within 15s', () => {
        assert(isBareWaf429({ status: 429, headers: emptyHeaders }, bareObj, null, 950) === true, 'expected bare object to match');
        assert(isBareWaf429({ status: 429, headers: emptyHeaders }, bareArr, null, 12000) === true, 'expected SSE array to match');
    });

    await test('isBareWaf429 ignores genuine quota, capacity, Retry-After, resetMs, and slow 429s', () => {
        const quotaBody = JSON.stringify({
            error: {
                code: 429,
                status: 'RESOURCE_EXHAUSTED',
                details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'QUOTA_EXHAUSTED' }]
            }
        });
        const capBody = JSON.stringify({
            error: { code: 429, message: 'MODEL_CAPACITY_EXHAUSTED', status: 'RESOURCE_EXHAUSTED' }
        });
        const retryHeaders = { get: (k) => (k === 'retry-after' ? '30' : null) };

        assert(isBareWaf429({ status: 429, headers: emptyHeaders }, quotaBody, null, 500) === false, 'quota details should not match');
        assert(isBareWaf429({ status: 429, headers: emptyHeaders }, capBody, null, 500) === false, 'capacity should not match');
        assert(isBareWaf429({ status: 429, headers: retryHeaders }, bareObj, null, 500) === false, 'Retry-After header should not match');
        assert(isBareWaf429({ status: 429, headers: emptyHeaders }, bareObj, 5000, 500) === false, 'parsed resetMs should not match');
        assert(isBareWaf429({ status: 429, headers: emptyHeaders }, bareObj, null, 16000) === false, 'slow (>15s) response should not match');
    });

    await test('isAccountBanned matches TOS_VIOLATION and Terms of Service violation variants', () => {
        assert(isAccountBanned('PERMISSION_DENIED: TOS_VIOLATION') === true, 'should match TOS_VIOLATION');
        assert(isAccountBanned('Gemini disabled for Terms of Service violation') === true, 'should match Terms of Service violation');
        assert(isAccountBanned('Account has been disabled for violation of Terms of Service') === true, 'should match legacy phrasing');
        assert(isAccountBanned('VALIDATION_REQUIRED') === false, 'should not match validation required');
    });

    await test('WAF and ToS circuit-breaker errors bypass failover classifiers and map to HTTP 400', () => {
        const waf401 = new Error('WAF_CONTENT_FILTER: Upstream content filter rejected request for gemini-3.8-flash (1401ms). Aborted without account rotation to protect pool.');
        const waf429 = new Error('WAF_CONTENT_FILTER: Upstream content filter rejected request for gemini-3.8-flash (1429ms). Aborted without account rotation to protect pool.');
        const tosErr = new Error('ACCOUNT_TOS_BANNED: Account test@example.com disabled by upstream ToS enforcement. Aborted without account rotation to protect pool.');

        assert(isWafFilterError(waf401) === true, 'isWafFilterError should match');
        assert(isRateLimitError(waf401) === false, 'WAF error must not match isRateLimitError');
        assert(isAccountForbiddenError(waf401) === false, 'WAF error must not match isAccountForbiddenError');
        assert(isAuthError(waf401) === false, 'WAF error must not match isAuthError');

        assert(isAccountTosBannedError(tosErr) === true, 'isAccountTosBannedError should match');
        assert(isRateLimitError(tosErr) === false, 'ToS error must not match isRateLimitError');
        assert(isAccountForbiddenError(tosErr) === false, 'ToS error must not match isAccountForbiddenError');

        const parsed401 = parseError(waf401);
        assert(parsed401.statusCode === 400 && parsed401.errorType === 'invalid_request_error', `expected 400 invalid_request_error for 1401ms, got ${JSON.stringify(parsed401)}`);
        const parsed429 = parseError(waf429);
        assert(parsed429.statusCode === 400 && parsed429.errorType === 'invalid_request_error' && parsed429.errorMessage.includes('WAF_CONTENT_FILTER:'), `expected WAF message for 1429ms, got ${JSON.stringify(parsed429)}`);
        const parsedTos = parseError(tosErr);
        assert(parsedTos.statusCode === 400 && parsedTos.errorType === 'invalid_request_error', `expected 400 invalid_request_error for ToS, got ${JSON.stringify(parsedTos)}`);
    });

    await test('loadAccounts preserves permanent ban, revoked token, and verifyUrl invalid flags across restarts', async () => {
        const tmpFile = path.join(os.tmpdir(), `acp-test-accounts-${Date.now()}.json`);
        try {
            fs.writeFileSync(tmpFile, JSON.stringify({
                accounts: [
                    { email: 'banned@example.com', isInvalid: true, invalidReason: 'Account banned — Gemini disabled for Terms of Service violation', verifyUrl: null },
                    { email: 'revoked@example.com', isInvalid: true, invalidReason: 'Token revoked - re-authentication required', verifyUrl: null },
                    { email: 'verify@example.com', isInvalid: true, invalidReason: 'Account requires verification', verifyUrl: 'https://accounts.google.com/signin/continue?sarp=1' },
                    { email: 'transient@example.com', isInvalid: true, invalidReason: 'Temporary glitch', verifyUrl: null }
                ]
            }));
            const { accounts } = await loadAccounts(tmpFile);
            const byEmail = Object.fromEntries(accounts.map(a => [a.email, a]));

            assert(byEmail['banned@example.com'].isInvalid === true, 'ToS-banned account must remain invalid');
            assert(byEmail['revoked@example.com'].isInvalid === true, 'Revoked account must remain invalid');
            assert(byEmail['verify@example.com'].isInvalid === true, 'verifyUrl account must remain invalid');
            assert(byEmail['transient@example.com'].isInvalid === false, 'Transient invalid account should reset on startup');
        } finally {
            if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
        }
    });

    console.log('\n' + '═'.repeat(60));
    console.log(`Tests completed: ${passed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(err => {
    console.error('Test suite failed:', err);
    process.exit(1);
});

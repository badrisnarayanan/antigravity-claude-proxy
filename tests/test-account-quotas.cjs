/**
 * Test Account Quotas - Verifies the GET /v1/account-quotas reply
 *
 * Tests that mapQuotaSummary maps retrieveUserQuotaSummary groups to
 * fiveHour/weekly windows (skipping unknown windows, omitting missing ones,
 * clamping fractions), and that the reporter reports disabled, invalid and
 * failed accounts without a Google call or without failing the reply, and
 * reuses each account's result for 60 s, plus the shared Google-side cache and
 * back-off (#435).
 */

async function runTests() {
    console.log('╔══════════════════════════════════════════════════════════════╗');
    console.log('║               ACCOUNT QUOTAS TEST SUITE                      ║');
    console.log('╚══════════════════════════════════════════════════════════════╝\n');

    const { mapQuotaSummary, createAccountQuotaReporter } = await import('../src/cloudcode/quota-summary.js');
    const { applyQuotaSummaryToModels, getModelQuotas } = await import('../src/cloudcode/model-api.js');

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

    function assertEqual(actual, expected, message = '') {
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
            throw new Error(
                `${message}\nExpected: ${JSON.stringify(expected, null, 2)}\nActual: ${JSON.stringify(actual, null, 2)}`
            );
        }
    }

    function assert(cond, message) {
        if (!cond) throw new Error(message);
    }

    const SUMMARY = {
        groups: [
            {
                displayName: 'Gemini Models',
                description: 'Models within this group: …',
                buckets: [
                    { bucketId: 'gemini-weekly', window: 'weekly', resetTime: '2026-11-28T09:22:04Z', remainingFraction: 0.95908904 },
                    { bucketId: 'gemini-5h', window: '5h', resetTime: '2026-11-21T14:22:04Z', remainingFraction: 0.8442105 }
                ]
            },
            {
                displayName: 'Claude and GPT models',
                buckets: [
                    { bucketId: '3p-weekly', window: 'weekly', resetTime: '2026-11-28T09:22:04Z', remainingFraction: 0.5 },
                    { bucketId: '3p-5h', window: '5h', resetTime: '2026-11-21T14:22:04Z', remainingFraction: 0.25 }
                ]
            }
        ],
        description: 'Within each group, models share a weekly limit and a 5-hour limit.'
    };

    /**
     * Build a fake account manager and a counting fetcher
     */
    function setup(accounts, fetchSummary = async () => SUMMARY) {
        const calls = [];
        const accountManager = {
            getAllAccounts: () => accounts,
            getTokenForAccount: async (account) => `token-${account.email}`,
            getProjectForAccount: async (account) => `project-${account.email}`
        };
        let clock = Date.parse('2026-11-21T12:00:00Z');
        const reporter = createAccountQuotaReporter({
            accountManager,
            fetchSummary: async (token, projectId) => {
                calls.push({ token, projectId });
                return fetchSummary(token, projectId);
            },
            now: () => clock
        });
        return { reporter, calls, advance: (ms) => { clock += ms; } };
    }

    await test('Both groups map to id, name, fiveHour and weekly windows', () => {
        assertEqual(mapQuotaSummary(SUMMARY), [
            {
                id: 'gemini',
                name: 'Gemini Models',
                windows: {
                    weekly: { remainingFraction: 0.95908904, resetTime: '2026-11-28T09:22:04Z' },
                    fiveHour: { remainingFraction: 0.8442105, resetTime: '2026-11-21T14:22:04Z' }
                }
            },
            {
                id: '3p',
                name: 'Claude and GPT models',
                windows: {
                    weekly: { remainingFraction: 0.5, resetTime: '2026-11-28T09:22:04Z' },
                    fiveHour: { remainingFraction: 0.25, resetTime: '2026-11-21T14:22:04Z' }
                }
            }
        ]);
    });

    await test('A bucket with an unknown window is skipped', () => {
        const groups = mapQuotaSummary({
            groups: [{
                displayName: 'Gemini Models',
                buckets: [
                    { bucketId: 'gemini-daily', window: 'daily', remainingFraction: 0.1 },
                    { bucketId: 'gemini-5h', window: '5h', resetTime: 'r', remainingFraction: 0.7 }
                ]
            }]
        });
        assertEqual(groups, [{ id: 'gemini', name: 'Gemini Models', windows: { fiveHour: { remainingFraction: 0.7, resetTime: 'r' } } }]);
    });

    await test('A missing window is omitted and a missing resetTime is null', () => {
        const groups = mapQuotaSummary({
            groups: [{ displayName: 'G', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.4 }] }]
        });
        assertEqual(groups, [{ id: 'gemini', name: 'G', windows: { weekly: { remainingFraction: 0.4, resetTime: null } } }]);
        assert(!('fiveHour' in groups[0].windows), 'fiveHour should be absent');
    });

    await test('remainingFraction is clamped to 0-1', () => {
        const groups = mapQuotaSummary({
            groups: [{
                displayName: 'G',
                buckets: [
                    { bucketId: 'x-5h', window: '5h', remainingFraction: 1.7 },
                    { bucketId: 'x-weekly', window: 'weekly', remainingFraction: -0.2 }
                ]
            }]
        });
        assertEqual(groups[0].windows.fiveHour.remainingFraction, 1);
        assertEqual(groups[0].windows.weekly.remainingFraction, 0);
    });

    await test('An empty or malformed summary maps to no groups', () => {
        assertEqual(mapQuotaSummary({}), []);
        assertEqual(mapQuotaSummary(null), []);
    });

    await test('Disabled, invalid, failed and ok accounts each get their status', async () => {
        const accounts = [
            { email: 'a@example.com', enabled: true, subscription: { tier: 'ultra', projectId: 'secret-project' }, refreshToken: 'secret-refresh' },
            { email: 'b@example.com', enabled: false, subscription: { tier: 'pro' } },
            { email: 'c@example.com', isInvalid: true, invalidReason: 'Token revoked', subscription: { tier: 'ultra' } },
            { email: 'd@example.com', subscription: { tier: 'ultra' } }
        ];
        const { reporter, calls } = setup(accounts, async (token) => {
            if (token === 'token-d@example.com') throw new Error('HTTP 503');
            return SUMMARY;
        });
        const reply = await reporter.getAccountQuotas();

        assertEqual(reply.fetchedAt, '2026-11-21T12:00:00.000Z');
        assertEqual(reply.accounts.map(a => [a.email, a.enabled, a.status, a.tier]), [
            ['a@example.com', true, 'ok', 'ultra'],
            ['b@example.com', false, 'disabled', null],
            ['c@example.com', true, 'invalid', 'ultra'],
            ['d@example.com', true, 'error', 'ultra']
        ]);
        assertEqual(reply.accounts[0].groups.length, 2);
        assert(!('error' in reply.accounts[0]), 'ok account has no error');
        assertEqual(reply.accounts[1].groups, []);
        assertEqual(reply.accounts[2].error, 'Token revoked');
        assertEqual(reply.accounts[3].error, 'HTTP 503');
        assertEqual(reply.accounts[3].groups, []);
        assertEqual(calls.map(c => c.projectId), ['project-a@example.com', 'project-d@example.com'], 'only enabled, valid accounts are fetched');

        const text = JSON.stringify(reply);
        assert(!text.includes('secret') && !text.includes('token-') && !text.includes('project-'), `reply leaks a secret: ${text}`);
    });

    await test('A long error message is shortened', async () => {
        const { reporter } = setup([{ email: 'a@example.com' }], async () => { throw new Error('x'.repeat(500)); });
        const reply = await reporter.getAccountQuotas();
        assert(reply.accounts[0].error.length <= 121, `error too long: ${reply.accounts[0].error.length}`);
    });

    await test('A tier that is not known is null', async () => {
        const { reporter } = setup([{ email: 'a@example.com' }]);
        const reply = await reporter.getAccountQuotas();
        assertEqual(reply.accounts[0].tier, null);
    });

    await test('Results are reused within 60 s and fetched again after', async () => {
        const { reporter, calls, advance } = setup([{ email: 'a@example.com' }, { email: 'b@example.com' }]);
        await reporter.getAccountQuotas();
        assertEqual(calls.length, 2);

        advance(59_000);
        await Promise.all([reporter.getAccountQuotas(), reporter.getAccountQuotas()]);
        assertEqual(calls.length, 2, 'cached within 60 s');

        advance(1_000);
        const reply = await reporter.getAccountQuotas();
        assertEqual(calls.length, 4, 'fetched again at 60 s');
        assertEqual(reply.accounts[0].status, 'ok');
    });

    await test('A failed result is cached too, so a failing account costs one call per minute', async () => {
        const { reporter, calls, advance } = setup([{ email: 'a@example.com' }], async () => { throw new Error('HTTP 429'); });
        await reporter.getAccountQuotas();
        advance(30_000);
        const reply = await reporter.getAccountQuotas();
        assertEqual(calls.length, 1);
        assertEqual(reply.accounts[0].error, 'HTTP 429');
    });

    await test('applyQuotaSummaryToModels overlays 3p 5h pool onto Claude models only', () => {
        const quotas = {
            'claude-sonnet-5-5-high': { remainingFraction: 1, resetTime: '2026-12-03T05:00:00Z' },
            'claude-opus-5-5-high': { remainingFraction: 1, resetTime: '2026-12-03T05:00:00Z' },
            'gemini-4-neon-high': { remainingFraction: 0.73, resetTime: '2026-12-03T04:54:00Z' }
        };
        const groups = mapQuotaSummary(SUMMARY);
        const merged = applyQuotaSummaryToModels(quotas, groups);

        assertEqual(merged['claude-sonnet-5-5-high'], { remainingFraction: 0.25, resetTime: '2026-11-21T14:22:04Z' });
        assertEqual(merged['claude-opus-5-5-high'], { remainingFraction: 0.25, resetTime: '2026-11-21T14:22:04Z' });
        assertEqual(merged['gemini-4-neon-high'], { remainingFraction: 0.73, resetTime: '2026-12-03T04:54:00Z' }, 'Gemini untouched');
    });

    await test('applyQuotaSummaryToModels uses the more constrained window (weekly < fiveHour and 0% tie)', () => {
        const quotas = {
            'claude-sonnet-5-5-high': { remainingFraction: 1, resetTime: '2026-12-03T05:00:00Z' }
        };
        // Non-zero weekly lower than fiveHour -> picks weekly
        const lowWeekly = applyQuotaSummaryToModels(quotas, [{
            id: '3p',
            name: 'Claude and GPT models',
            windows: {
                fiveHour: { remainingFraction: 0.84, resetTime: '2026-12-03T04:59:00Z' },
                weekly: { remainingFraction: 0.13, resetTime: '2026-12-09T14:00:00Z' }
            }
        }]);
        assertEqual(lowWeekly['claude-sonnet-5-5-high'], { remainingFraction: 0.13, resetTime: '2026-12-09T14:00:00Z' });

        // Both exhausted (0% tie) -> prefers weekly resetTime
        const bothZero = applyQuotaSummaryToModels(quotas, [{
            id: '3p',
            name: 'Claude and GPT models',
            windows: {
                fiveHour: { remainingFraction: 0, resetTime: '2026-12-03T04:59:00Z' },
                weekly: { remainingFraction: 0, resetTime: '2026-12-09T14:00:00Z' }
            }
        }]);
        assertEqual(bothZero['claude-sonnet-5-5-high'], { remainingFraction: 0, resetTime: '2026-12-09T14:00:00Z' });
    });

    await test('applyQuotaSummaryToModels never inflates a stricter per-model Claude quota', () => {
        const quotas = {
            'claude-opus-5-5-high': { remainingFraction: 0.1, resetTime: '2026-12-03T03:00:00Z' }
        };
        const groups = mapQuotaSummary(SUMMARY); // 3p fiveHour = 0.25
        const merged = applyQuotaSummaryToModels(quotas, groups);
        assertEqual(merged['claude-opus-5-5-high'], { remainingFraction: 0.1, resetTime: '2026-12-03T03:00:00Z' });
    });

    await test('applyQuotaSummaryToModels matches Claude group by name fallback and handles missing 5h', () => {
        const quotas = {
            'claude-sonnet-5-5-high': { remainingFraction: 1, resetTime: '2026-12-03T05:00:00Z' }
        };
        const groups = [{
            id: 'third-party',
            name: 'Claude and GPT models',
            windows: {
                weekly: { remainingFraction: 0.4, resetTime: '2026-12-09T14:00:00Z' }
            }
        }];
        const merged = applyQuotaSummaryToModels(quotas, groups);
        assertEqual(merged['claude-sonnet-5-5-high'], { remainingFraction: 0.4, resetTime: '2026-12-09T14:00:00Z' });
    });

    await test('getModelQuotas overlays summary when projectId is set and fails open on summary error', async () => {
        let summaryMode = 'ok';
        let summaryCalls = 0;

        const deps = {
            fetchAvailableModels: async () => ({
                models: {
                    'claude-sonnet-5-5-high': { quotaInfo: { remainingFraction: 1, resetTime: '2026-12-03T05:00:00Z' } },
                    'gemini-4-neon-high': { quotaInfo: { remainingFraction: 0.73, resetTime: '2026-12-03T04:54:00Z' } }
                }
            }),
            fetchQuotaSummary: async () => {
                summaryCalls++;
                if (summaryMode === 'fail') throw new Error('HTTP 503');
                return SUMMARY;
            }
        };

        // Without projectId, summary is not called
        const noProj = await getModelQuotas('fake-token', null, deps);
        assertEqual(summaryCalls, 0);
        assertEqual(noProj['claude-sonnet-5-5-high'].remainingFraction, 1);

        // With projectId, Claude quota is overlaid from 3p summary
        const withProj = await getModelQuotas('fake-token', 'proj-1', deps);
        assertEqual(summaryCalls, 1);
        assertEqual(withProj['claude-sonnet-5-5-high'], { remainingFraction: 0.25, resetTime: '2026-11-21T14:22:04Z' });
        assertEqual(withProj['gemini-4-neon-high'], { remainingFraction: 0.73, resetTime: '2026-12-03T04:54:00Z' });

        // If retrieveUserQuotaSummary fails, falls back cleanly to fetchAvailableModels
        summaryMode = 'fail';
        const fallback = await getModelQuotas('fake-token', 'proj-1', deps);
        assertEqual(fallback['claude-sonnet-5-5-high'], { remainingFraction: 1, resetTime: '2026-12-03T05:00:00Z' });
    });

    await test('models: sorted keys when the list is fresh, null when unknown or stale, read live past the cache', async () => {
        const { MODEL_LIST_MAX_AGE_MS } = await import('../src/constants.js');
        const fresh = () => new Date().toISOString();
        const stale = () => new Date(Date.now() - MODEL_LIST_MAX_AGE_MS - 60_000).toISOString();
        const withList = { email: 'a@example.com', quota: { lastChecked: fresh(), models: { 'gemini-b': {}, 'claude-x': {}, 'gemini-a': {} } } };
        const noQuota = { email: 'b@example.com' };
        const empty = { email: 'c@example.com', quota: { lastChecked: fresh(), models: {} } };
        const disabled = { email: 'd@example.com', enabled: false, quota: { lastChecked: fresh(), models: { z: {}, y: {} } } };
        const invalid = { email: 'e@example.com', isInvalid: true, quota: { lastChecked: fresh(), models: {} } };
        const old = { email: 'f@example.com', quota: { lastChecked: stale(), models: { m: {} } } };
        const unchecked = { email: 'g@example.com', quota: { models: { m: {} } } };
        const { reporter, calls } = setup([withList, noQuota, empty, disabled, invalid, old, unchecked]);
        let reply = await reporter.getAccountQuotas();
        assertEqual(reply.accounts.map(a => a.models), [['claude-x', 'gemini-a', 'gemini-b'], null, null, ['y', 'z'], null, null, null]);

        withList.quota.models = { 'gemini-4-neon-pro': {} };
        reply = await reporter.getAccountQuotas();
        assertEqual(reply.accounts[0].models, ['gemini-4-neon-pro'], 'new list despite cached quota');
        assertEqual(calls.length, 5, 'quota still served from cache');
    });

    const { createQuotaSummaryFetcher, requestQuotaSummary } = await import('../src/cloudcode/quota-summary.js');
    const MIN = 60_000;

    function gate(behaviour) {
        const clock = { at: 1_000_000 };
        const calls = [];
        const fetcher = createQuotaSummaryFetcher({
            now: () => clock.at,
            request: async (token, project) => {
                calls.push(project);
                return behaviour(calls.length);
            }
        });
        return { fetcher, calls, clock };
    }
    const failWith = (status) => Object.assign(new Error(`HTTP ${status}`), { status });

    await test('a good summary is reused for 15 minutes, by every caller', async () => {
        const { fetcher, calls, clock } = gate(() => ({ groups: [] }));
        await Promise.all([fetcher('t', 'p1'), fetcher('t', 'p1'), fetcher('t', 'p1')]);
        clock.at += 14 * MIN;
        await fetcher('t', 'p1');
        assertEqual(calls.length, 1, 'one call for the first 14 minutes');
        clock.at += 2 * MIN;
        await fetcher('t', 'p1');
        assertEqual(calls.length, 2, 'asked again after 15 minutes');
        await fetcher('t', 'p2');
        assertEqual(calls.length, 3, 'another account has its own entry');
    });

    await test('after a 401 or 403 the account is not asked for 24 hours', async () => {
        const { fetcher, calls, clock } = gate(() => { throw failWith(403); });
        for (let i = 0; i < 3; i++) await fetcher('t', 'p1').then(() => assert(false, 'should fail'), () => {});
        clock.at += 23 * 60 * MIN;
        const error = await fetcher('t', 'p1').then(() => null, e => e);
        assertEqual(calls.length, 1, 'one call in 23 hours');
        assert(/HTTP 403/.test(error.message) && /not asked again/.test(error.message), error.message);
        clock.at += 2 * 60 * MIN;
        await fetcher('t', 'p1').then(() => {}, () => {});
        assertEqual(calls.length, 2, 'asked again after 24 hours');
    });

    await test('other errors back off from 15 minutes, doubling up to 6 hours', async () => {
        const { fetcher, calls, clock } = gate(() => { throw failWith(503); });
        const pauses = [];
        for (let i = 0; i < 6; i++) {
            await fetcher('t', 'p1').then(() => {}, () => {});
            const before = clock.at;
            let waited = 0;
            while (calls.length === i + 1 && waited < 7 * 60 * MIN) {
                clock.at += MIN;
                waited += MIN;
                if (calls.length === i + 1) await fetcher('t', 'p1').then(() => {}, () => {});
            }
            pauses.push((clock.at - before) / MIN);
        }
        assertEqual(pauses.slice(0, 5), [15, 30, 60, 120, 240], 'doubling');
        assert(pauses[5] <= 360, `capped at 6 hours: ${pauses[5]}`);
    });

    await test('a success after errors starts the pauses over', async () => {
        const { fetcher, calls, clock } = gate(n => { if (n === 1) throw failWith(500); return { groups: [] }; });
        await fetcher('t', 'p1').then(() => {}, () => {});
        clock.at += 16 * MIN;
        await fetcher('t', 'p1');
        assertEqual(calls.length, 2);
        clock.at += 16 * MIN;
        await fetcher('t', 'p1');
        assertEqual(calls.length, 3, 'normal 15 minute cadence again');
    });

    await test('a refusal (4xx but 429) does not try the second endpoint', async () => {
        const { ANTIGRAVITY_ENDPOINT_FALLBACKS } = await import('../src/constants.js');
        const { initProxy } = await import('../src/utils/proxy.js');
        assert(ANTIGRAVITY_ENDPOINT_FALLBACKS.length > 1, 'needs two endpoints to mean anything');
        const urls = [];
        const realFetch = globalThis.fetch;
        const statuses = [403, 429, 503];
        // With HTTPS_PROXY set, requests go through undici's own fetch and skip the
        // stubbed globalThis.fetch (and reach Google for real), so turn the proxy off here.
        initProxy({});
        try {
            for (const status of statuses) {
                urls.length = 0;
                globalThis.fetch = async (url) => {
                    urls.push(String(url));
                    return new Response('x', { status });
                };
                await requestQuotaSummary('t', 'p').then(() => assert(false, 'should fail'), () => {});
                const expected = status === 403 ? 1 : ANTIGRAVITY_ENDPOINT_FALLBACKS.length;
                assertEqual(urls.length, expected, `status ${status}`);
            }
        } finally {
            globalThis.fetch = realFetch;
            initProxy(process.env);
        }
    });

    await test('a refresh looks now, but only once a minute per account', async () => {
        const { fetcher, calls, clock } = gate(() => ({ groups: [] }));
        await fetcher('t', 'p1');
        await fetcher('t', 'p1', { refresh: true });
        assertEqual(calls.length, 1, 'a refresh right after a look is answered from the cache');
        clock.at += 61_000;
        await fetcher('t', 'p1', { refresh: true });
        assertEqual(calls.length, 2, 'a minute later a refresh asks Google');
        await fetcher('t', 'p1');
        assertEqual(calls.length, 2, 'and the new answer serves everyone for 15 minutes');
    });

    await test('a refresh cannot lift the 24 hour pause after a 403, but can retry other errors', async () => {
        const refused = gate(() => { throw failWith(403); });
        await refused.fetcher('t', 'p1').catch(() => {});
        refused.clock.at += 5 * MIN;
        await refused.fetcher('t', 'p1', { refresh: true }).catch(() => {});
        assertEqual(refused.calls.length, 1, 'still paused');

        const flaky = gate(n => { if (n === 1) throw failWith(503); return { groups: [] }; });
        await flaky.fetcher('t', 'p1').catch(() => {});
        flaky.clock.at += 5 * MIN;
        await flaky.fetcher('t', 'p1', { refresh: true });
        assertEqual(flaky.calls.length, 2, 'retried before the 15 minute pause ended');
    });

    await test('the reporter passes a refresh on, and reuses a refreshed reply for a minute', async () => {
        const seen = [];
        const clock = { at: 5_000_000 };
        const accountManager = {
            getAllAccounts: () => [{ email: 'a@example.com', enabled: true }],
            getTokenForAccount: async () => 't',
            getProjectForAccount: async () => 'p'
        };
        const reporter = createAccountQuotaReporter({
            accountManager,
            now: () => clock.at,
            fetchSummary: async (token, project, options) => { seen.push(options); return { groups: [] }; }
        });
        await reporter.getAccountQuotas();
        await reporter.getAccountQuotas({ refresh: true });
        await reporter.getAccountQuotas({ refresh: true });
        assertEqual(seen.length, 2, 'two loads: the plain one and one refresh');
        assertEqual(seen[1], { refresh: true });
        clock.at += 61_000;
        await reporter.getAccountQuotas();
        assertEqual(seen.length, 3, 'a plain read after the reply cache expired');
    });

    const { createFreshCache } = await import('../src/utils/fresh-cache.js');

    await test('the fresh cache reuses results, shares loads and limits refreshes', async () => {
        const clock = { at: 0 };
        const cache = createFreshCache({ ttlMs: 5 * MIN, minRefreshMs: MIN, now: () => clock.at });
        let loads = 0;
        const load = async () => ++loads;
        const [a, b] = await Promise.all([cache.get('k', load), cache.get('k', load)]);
        assertEqual([a, b, loads], [1, 1, 1], 'two callers, one load');
        clock.at += 4 * MIN;
        assertEqual(await cache.get('k', load), 1, 'reused within 5 minutes');
        assertEqual(await cache.get('k', load, { refresh: true }), 2, 'a refresh after a minute loads');
        assertEqual(await cache.get('k', load, { refresh: true }), 2, 'but not twice within a minute');
        clock.at += 6 * MIN;
        assertEqual(await cache.get('k', load), 3, 'expired after 5 minutes');
        assertEqual(await cache.get('other', load), 4, 'keys are separate');
    });

    await test('the fresh cache keeps a failure only for the short time, and a throwing load is not repeated at once', async () => {
        const clock = { at: 0 };
        const cache = createFreshCache({ ttlMs: 5 * MIN, minRefreshMs: MIN, isFailure: r => r.error !== undefined, now: () => clock.at });
        let loads = 0;
        const load = async () => (++loads === 1 ? { error: 'x' } : { ok: true });
        await cache.get('k', load);
        clock.at += 30_000;
        assertEqual((await cache.get('k', load)).error, 'x', 'failure reused for a short while');
        clock.at += 31_000;
        assertEqual((await cache.get('k', load)).ok, true, 'and then tried again, long before 5 minutes');

        let throws = 0;
        const boom = async () => { throws++; throw new Error('boom'); };
        await cache.get('t', boom).then(() => assert(false, 'should throw'), () => {});
        await cache.get('t', boom).then(() => assert(false, 'should throw'), e => assertEqual(e.message, 'boom'));
        assertEqual(throws, 1, 'the second call did not load again');
    });

    console.log('\n' + '═'.repeat(60));
    console.log(`Tests completed: ${passed} passed, ${failed} failed`);

    // Exit either way: rate-limit-state.js keeps a 60 s cleanup interval running,
    // so a run where every test passes would otherwise never end.
    process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(err => {
    console.error('Test suite failed:', err);
    process.exit(1);
});

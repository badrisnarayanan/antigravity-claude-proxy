#!/usr/bin/env node
/**
 * Test Runner
 *
 * Runs all tests in sequence and reports results.
 * Usage: node tests/run-all.cjs
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const SIGNATURE_STORE_FOR_TESTS = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'sigstore-tests-')),
    'store.json'
);

const tests = [
    { name: 'Account Selection Strategies', file: 'test-strategies.cjs' },
    { name: 'Per-Account Model Availability', file: 'test-per-account-models.cjs' },
    { name: 'Session Manager', file: 'test-session-manager.cjs' },
    { name: 'Signature Cache', file: 'test-signature-cache.cjs' },
    { name: 'Cache Control Stripping', file: 'test-cache-control.cjs' },
    { name: 'Thinking Signatures', file: 'test-thinking-signatures.cjs' },
    { name: 'Trailing Gemini Text Signatures (Unit)', file: 'test-trailing-thought-signature.cjs' },
    { name: 'Multi-turn Tools (Non-Streaming)', file: 'test-multiturn-thinking-tools.cjs' },
    { name: 'Multi-turn Tools (Streaming)', file: 'test-multiturn-thinking-tools-streaming.cjs' },
    { name: 'Interleaved Thinking', file: 'test-interleaved-thinking.cjs' },
    { name: 'Image Support', file: 'test-images.cjs' },
    { name: 'Prompt Caching', file: 'test-caching-streaming.cjs' },
    { name: 'Cross-Model Thinking', file: 'test-cross-model-thinking.cjs' },
    { name: 'OAuth No-Browser Mode', file: 'test-oauth-no-browser.cjs' },
    { name: 'Empty Response Retry', file: 'test-empty-response-retry.cjs' },
    { name: 'Schema Sanitizer', file: 'test-schema-sanitizer.cjs' },
    { name: 'Billing Header Stripping', file: 'test-billing-header.cjs' },
    { name: 'Gemini Tool Choice', file: 'test-gemini-tool-choice.cjs' },
    { name: 'Gemini Structured Output', file: 'test-gemini-structured-output.cjs' },
    { name: 'Web Search Grounding', file: 'test-web-search.cjs' },
    { name: 'Non-Streaming Stop Reason', file: 'test-non-streaming-stop-reason.cjs' },
    { name: 'Tool Result Errors (#439)', file: 'test-tool-result-error.cjs' },
    { name: 'Function Response Tool Name', file: 'test-function-response-name.cjs' },
    { name: 'SSE Last Line (#440)', file: 'test-sse-last-line.cjs' },
    { name: 'Content Filter Refusal (#441)', file: 'test-filter-refusal.cjs' },
    { name: 'Identity Scrubbing', file: 'test-identity-scrub.cjs' },
    { name: 'System Prompt Placement', file: 'test-system-prompt-placement.cjs' },
    { name: 'Stop Sequences', file: 'test-stop-sequences.cjs' },
    { name: 'Stream Response', file: 'test-stream-response.cjs' },
    { name: 'Request Guard', file: 'test-request-guard.cjs' },
    { name: 'Outbound Proxy Support', file: 'test-proxy-support.cjs' },
    { name: 'Model Alias Resolver', file: 'test-model-resolver.cjs' },
    { name: 'Streaming Whitespace', file: 'test-streaming-whitespace.cjs' },
    { name: 'Account Quotas', file: 'test-account-quotas.cjs' },
    { name: '403 Account Rotation (Unit)', file: 'test-403-account-rotation.cjs' },
    { name: '403 Account Rotation (Integration)', file: 'test-403-integration.cjs' },
    { name: 'Ban Mark Survives Restart', file: 'test-ban-persistence.cjs' },
    { name: 'Disabled Account: No Google Calls', file: 'test-disabled-account-calls.cjs' },
    { name: 'Quota Check Notices a Ban', file: 'test-quota-ban-detection.cjs' },
    { name: 'Model Registry & Routing', file: 'test-model-registry.cjs' },
    { name: 'Version Detection', file: 'test-version-detection.js' },
    { name: 'Usage Stats & Model Tracking', file: 'test-usage-stats.js' },
    { name: 'CLI Launch (#409)', file: 'test-cli-launch.cjs' },
    { name: 'Network Errors & DNS Order (#384)', file: 'test-network-errors.cjs' },
    { name: 'agy Backend (fake agy)', file: 'test-agy-backend.cjs' },
    { name: 'agy Backend Server (fake agy)', file: 'test-agy-server.cjs' }
];

async function runTest(test) {
    return new Promise((resolve) => {
        const testPath = path.join(__dirname, test.file);
        const child = spawn('node', [testPath], {
            stdio: 'inherit',
            // Unit tests must never write into the real persisted signature store.
            env: { ...process.env, ANTIGRAVITY_SIGNATURE_STORE: SIGNATURE_STORE_FOR_TESTS }
        });

        child.on('close', (code) => {
            resolve({ ...test, passed: code === 0 });
        });

        child.on('error', (err) => {
            console.error(`Error running ${test.name}:`, err);
            resolve({ ...test, passed: false });
        });
    });
}

async function main() {
    console.log('╔══════════════════════════════════════════════════════════════╗');
    console.log('║              ANTIGRAVITY PROXY TEST SUITE                    ║');
    console.log('╚══════════════════════════════════════════════════════════════╝');
    console.log('');
    console.log('Make sure the server is running on port 8080 before running tests.');
    console.log('');

    // Check if running specific test
    const specificTest = process.argv[2];
    let testsToRun = tests;

    if (specificTest) {
        testsToRun = tests.filter(t =>
            t.file.includes(specificTest) || t.name.toLowerCase().includes(specificTest.toLowerCase())
        );
        if (testsToRun.length === 0) {
            console.log(`No test found matching: ${specificTest}`);
            console.log('\nAvailable tests:');
            tests.forEach(t => console.log(`  - ${t.name} (${t.file})`));
            process.exit(1);
        }
    }

    const results = [];

    for (const test of testsToRun) {
        console.log('\n');
        console.log('╔' + '═'.repeat(60) + '╗');
        console.log('║ Running: ' + test.name.padEnd(50) + '║');
        console.log('╚' + '═'.repeat(60) + '╝');
        console.log('');

        const result = await runTest(test);
        results.push(result);

        console.log('\n');
    }

    // Summary
    console.log('╔══════════════════════════════════════════════════════════════╗');
    console.log('║                      FINAL RESULTS                           ║');
    console.log('╠══════════════════════════════════════════════════════════════╣');

    let allPassed = true;
    for (const result of results) {
        const status = result.passed ? '✓ PASS' : '✗ FAIL';
        const statusColor = result.passed ? '' : '';
        console.log(`║ ${status.padEnd(8)} ${result.name.padEnd(50)} ║`);
        if (!result.passed) allPassed = false;
    }

    console.log('╠══════════════════════════════════════════════════════════════╣');
    const overallStatus = allPassed ? '✓ ALL TESTS PASSED' : '✗ SOME TESTS FAILED';
    console.log(`║ ${overallStatus.padEnd(60)} ║`);
    console.log('╚══════════════════════════════════════════════════════════════╝');

    process.exit(allPassed ? 0 : 1);
}

main().catch(err => {
    console.error('Test runner failed:', err);
    process.exit(1);
});

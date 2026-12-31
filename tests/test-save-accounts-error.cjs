#!/usr/bin/env node
/**
 * Unit test for saveAccounts() error propagation, .tmp cleanup, lock release,
 * and AccountManager.saveToDisk() unhandled-rejection safety.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

async function run() {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'save-accounts-err-'));
    const dirAsConfigPath = path.join(tmpRoot, 'accounts-dir.json');
    fs.mkdirSync(dirAsConfigPath);

    const validConfigPath = path.join(tmpRoot, 'sub', 'accounts.json');

    const unhandledRejections = [];
    const onUnhandled = (reason) => {
        unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
        const storageMod = await import('../src/account-manager/storage.js');
        const managerMod = await import('../src/account-manager/index.js');
        const { saveAccounts } = storageMod;
        const { AccountManager } = managerMod;

        const sampleAccounts = [
            {
                email: 'test@example.com',
                source: 'oauth',
                refreshToken: 'rt-1',
                enabled: true
            }
        ];

        // 1. saveAccounts rejects when rename fails (configPath is an existing directory)
        let threw = false;
        try {
            await saveAccounts(dirAsConfigPath, sampleAccounts, {}, 0);
        } catch (err) {
            threw = true;
            assert(err instanceof Error, 'Expected rejected error to be an Error instance');
        }
        assert.strictEqual(threw, true, 'saveAccounts must reject when rename fails');

        // 2. No .tmp file left behind
        const tmpFilePath = dirAsConfigPath + '.tmp';
        assert.strictEqual(fs.existsSync(tmpFilePath), false, 'Leftover .tmp file should be cleaned up');

        // 3. Subsequent saveAccounts to valid path succeeds (writeLock not deadlocked)
        await saveAccounts(validConfigPath, sampleAccounts, { theme: 'dark' }, 0);
        assert.strictEqual(fs.existsSync(validConfigPath), true, 'Valid config file should be written');
        const parsed = JSON.parse(fs.readFileSync(validConfigPath, 'utf-8'));
        assert.strictEqual(parsed.accounts.length, 1);
        assert.strictEqual(parsed.accounts[0].email, 'test@example.com');

        // 4. AccountManager.saveToDisk() fire-and-forget on failing path must not cause unhandledRejection
        const manager = new AccountManager(dirAsConfigPath);
        manager.saveToDisk();
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.strictEqual(
            unhandledRejections.length,
            0,
            `Expected no unhandledRejection from saveToDisk(), got: ${unhandledRejections.map(String).join('; ')}`
        );

        console.log('PASS: test-save-accounts-error.cjs');
    } finally {
        process.off('unhandledRejection', onUnhandled);
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
}

run()
    .then(() => process.exit(0))
    .catch((err) => {
        console.error('FAIL:', err);
        process.exit(1);
    });

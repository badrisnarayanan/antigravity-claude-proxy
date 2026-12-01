/**
 * `acc backend` and `acc agy`: choose the backend and manage the agy account
 * from the terminal. A running proxy picks changes up on its next request.
 */

import { spawn } from 'child_process';
import { BACKENDS, DEFAULT_BACKEND } from '../backend.js';
import { readBackendSetting, writeBackendSetting } from '../config.js';
import { agyEnv, findAgyBinary, getAgyHome, markAccountChanged } from '../agy/binary.js';
import { getModelChoice, getQuota, getStatus, logout } from '../agy/account.js';
import { agyNotInstalledError } from '../agy/errors.js';

const print = (text = '') => console.log(text);

const BACKEND_LABELS = {
    cloudcode: 'cloudcode (Google Cloud Code with your accounts)',
    agy: 'agy (Google Antigravity CLI, one account)'
};

async function describeAgy() {
    const status = await getStatus({ refresh: true });
    if (!status.installed) {
        print(status.error);
        return false;
    }
    const signIn = { true: 'signed in', false: 'not signed in', null: 'unknown' }[status.signedIn];
    print(`  agy:      ${status.version || 'unknown version'} (${status.binary})`);
    print(`  Folder:   ${status.home}`);
    print(`  Sign-in:  ${signIn}`);
    print(`  Model:    ${status.model}, ${status.effort} thinking by default`);
    if (status.error) print(`  Problem:  ${status.error}`);
    if (status.signedIn) {
        await printModelNotice();
        await printQuota();
    }
    if (status.signedIn === false) print('\nSign in with: acc agy login');
    return status.signedIn === true;
}

async function printModelNotice() {
    try {
        const { missingModel, defaultModel, values } = await getModelChoice();
        if (!missingModel) return;
        print(`  Notice:   ${missingModel} is no longer offered; ${defaultModel} answers instead.`);
        print(`            Set agy.model in config.json (offered: ${values.join(', ')}).`);
    } catch (error) {
        print(`  Models:   ${error.message}`);
    }
}

async function printQuota() {
    try {
        for (const group of (await getQuota()).groups) {
            for (const { window, remainingFraction, resetTime } of group.windows) {
                const resets = resetTime ? `, resets ${new Date(resetTime).toLocaleString()}` : '';
                print(`  Quota:    ${group.name}: ${Math.round(remainingFraction * 100)}% of the ${window} limit left${resets}`);
            }
        }
    } catch (error) {
        print(`  Quota:    ${error.message}`);
    }
}

/** @returns {Promise<number>} Exit code */
export async function runBackendCommand([name]) {
    const saved = readBackendSetting();
    if (!saved) {
        console.error('The config file could not be read; fix it first.');
        return 1;
    }
    if (!name || name === 'status') {
        const active = BACKENDS.includes(saved.backend) ? saved.backend : DEFAULT_BACKEND;
        print(`Backend: ${BACKEND_LABELS[active]}`);
        print('Switch with: acc backend cloudcode | acc backend agy');
        return 0;
    }
    if (!BACKENDS.includes(name)) {
        console.error(`Unknown backend "${name}". Use one of: ${BACKENDS.join(', ')}`);
        return 1;
    }
    if (!writeBackendSetting(name)) return 1;
    print(`Backend set to ${BACKEND_LABELS[name]}.`);
    print('A running proxy uses it from its next request; replies already running finish first.');
    if (name === 'agy') {
        print();
        await describeAgy();
    }
    return 0;
}

// agy prints the link itself and reads the code from the terminal.
function login() {
    const binary = findAgyBinary();
    if (!binary) {
        console.error(agyNotInstalledError().message);
        return Promise.resolve(1);
    }
    const home = getAgyHome();
    print(`Signing the agy backend in. This sign-in is kept in ${home}, apart from your own agy.\n`);
    const child = spawn(binary, [`--gemini_dir=${home}`, 'acp', '--login'], { stdio: 'inherit', env: agyEnv() });
    return new Promise((resolve) => {
        child.on('error', (error) => {
            console.error(`Could not run agy: ${error.message}`);
            resolve(1);
        });
        child.on('exit', (code) => {
            if (code === 0) {
                markAccountChanged();
                print('\nSigned in. A running proxy uses this account from its next request.');
                if (readBackendSetting()?.backend !== 'agy') print('Switch to it with: acc backend agy');
            }
            resolve(code ?? 1);
        });
    });
}

/** @returns {Promise<number>} Exit code */
export async function runAgyCommand([command = 'status']) {
    if (command === 'login') return login();
    if (command === 'status') return await describeAgy() ? 0 : 1;
    if (command === 'logout') {
        await logout();
        print('The agy backend is signed out.');
        return 0;
    }
    console.error(`Unknown agy command "${command}". Use: acc agy login | status | logout`);
    return 1;
}

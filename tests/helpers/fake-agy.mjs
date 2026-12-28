#!/usr/bin/env node
/**
 * Stands in for the real `agy` in tests. It speaks the parts of ACP the proxy
 * uses, starts the "ide-tools" MCP server from mcp_config.json as agy does, and
 * acts out the scenario named by the last "SCENARIO:<name>" in a prompt.
 *
 * FAKE_AGY_STATE   folder for the journal (journal.jsonl) and sign-in state
 * FAKE_AGY_VERSION version to report
 */

import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const home = args.find(a => a.startsWith('--gemini_dir='))?.slice('--gemini_dir='.length);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const state = process.env.FAKE_AGY_STATE;
const signedOutFile = path.join(state, 'signed-out');
const signedOut = () => fs.existsSync(signedOutFile);
const journal = (event, data = {}) => fs.appendFileSync(
    path.join(state, 'journal.jsonl'), `${JSON.stringify({ pid: process.pid, event, ...data })}\n`
);
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

if (args.includes('--version')) {
    console.log(process.env.FAKE_AGY_VERSION || '1.5.21');
    process.exit(0);
}

if (args.includes('conversations')) {
    journal('prune', { args });
    process.exit(0);
}

if (args.includes('/usage')) {
    if (signedOut()) {
        console.error('Error: Please sign in to view usage.');
        process.exit(1);
    }
    console.log(JSON.stringify({ status: 'SUCCESS', num_turns: 0, command: { name: 'usage', data: { groups: [{
        name: 'Gemini Models',
        buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.75, reset_time: '2099-01-01T00:00:00Z' }]
    }] } } }));
    process.exit(0);
}

if (args.includes('models')) {
    journal('models');
    if (fs.existsSync(path.join(state, 'models-fail'))) {
        console.error('Error: could not reach the model service.');
        process.exit(1);
    }
    if (signedOut()) {
        console.error('Error: Please sign in to view available models.');
        process.exit(1);
    }
    console.log('Fetching available models...');
    for (const level of ['low', 'medium', 'high']) console.log(`gemini-4-hydrogen-${level}\tGemini 4 Hydrogen (${level})`);
    for (const level of ['low', 'medium', 'high']) console.log(`claude-opus-5-5-${level}\tClaude Opus 5.5 (${level})`);
    process.exit(0);
}

if (args.includes('--login')) {
    journal('login', { env: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE });
    console.log('Open this link in a browser to log in with Google:\n');
    console.log('  https://accounts.google.com/o/oauth2/auth?state=fake\n');
    console.log('Then paste the authorization code and press Enter:');
    process.stdin.once('data', (data) => {
        if (String(data).trim() === 'good-code') {
            fs.rmSync(signedOutFile, { force: true });
            process.exit(0);
        }
        console.log('couldn\'t log in: invalid_grant');
        process.exit(1);
    });
} else if (args.includes('acp')) {
    serveAcp();
}

function lineReader(stream, onLine) {
    let buffer = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, end).trim();
            buffer = buffer.slice(end + 1);
            if (line) onLine(JSON.parse(line));
        }
    });
}

/** The MCP client side of the "ide-tools" server. */
function startToolServer() {
    const config = JSON.parse(fs.readFileSync(path.join(home, 'config', 'mcp_config.json'), 'utf8'));
    const entry = config.mcpServers['ide-tools'];
    journal('mcp_config', { timeoutSeconds: entry.timeoutSeconds });
    const child = spawn(entry.command, entry.args, { stdio: ['pipe', 'pipe', 'inherit'], env: process.env });
    const pending = new Map();
    let nextId = 1;
    const mcp = { tools: [] };
    const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    mcp.request = (method, params) => {
        const id = nextId++;
        const response = new Promise(resolve => pending.set(id, resolve));
        send({ id, method, params });
        response.id = id;
        return response;
    };
    mcp.notify = (method, params) => send({ method, params });
    const list = async () => {
        mcp.tools = (await mcp.request('tools/list', {})).result.tools;
        journal('tools', { names: mcp.tools.map(t => t.name) });
    };
    lineReader(child.stdout, (message) => {
        if (message.method === 'notifications/tools/list_changed') list();
        else if (pending.has(message.id)) {
            pending.get(message.id)(message);
            pending.delete(message.id);
        }
    });
    mcp.ready = (async () => {
        const discover = await mcp.request('server/discover', {});
        journal('discover', { error: discover.error?.code });
        await mcp.request('initialize', { protocolVersion: '2025-11-25', capabilities: { roots: { listChanged: true } } });
        mcp.notify('notifications/initialized', {});
        await list();
        mcp.notify('notifications/roots/list_changed', {});
    })();
    return mcp;
}

function serveAcp() {
    const logFile = option('--log-file');
    const sessions = new Map();
    const mcp = args.includes('--ide-mcp-port') ? startToolServer() : null;
    const waiting = new Map();
    let permissionId = 0;
    journal('start', {
        args,
        fileTokens: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
        apiKey: process.env.GEMINI_API_KEY || null
    });
    process.on('SIGTERM', () => process.exit(0));
    process.stdin.on('end', () => process.exit(0));

    const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    const update = (sessionId, body) => send({ method: 'session/update', params: { sessionId, update: body } });

    const configOptions = (session) => [
        { id: 'model', currentValue: session.model, options: [{ value: 'gemini-4-hydrogen' }, { value: 'other-model' }, { value: 'claude-opus-5-5' }] },
        { id: 'thought_level', currentValue: session.effort, options: ['low', 'medium', 'high'].map(value => ({ value })) }
    ];

    function addStep(sessionId, type, text = '') {
        const Database = require('better-sqlite3');
        const folder = path.join(home, 'antigravity-cli', 'conversations');
        fs.mkdirSync(folder, { recursive: true });
        const db = new Database(path.join(folder, `${sessionId}.db`));
        db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY AUTOINCREMENT, step_type INTEGER, step_payload BLOB)');
        db.prepare('INSERT INTO steps (step_type, step_payload) VALUES (?, ?)').run(type, Buffer.from(`\u0001\u0002${text}\u0003`));
        db.close();
    }

    async function askPermission(sessionId, name) {
        const id = `p${++permissionId}`;
        const answer = new Promise(resolve => waiting.set(id, resolve));
        send({
            id,
            method: 'session/request_permission',
            params: {
                sessionId,
                toolCall: { toolCallId: id, name, title: `Run ${name}` },
                options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }]
            }
        });
        return (await answer).outcome;
    }

    async function runPrompt(sessionId, promptText, turn) {
        const names = [...promptText.matchAll(/SCENARIO:([\w-]+)/g)].map(m => m[1]);
        const scenario = names[names.length - 1] || 'hello';
        const wanted = [...promptText.matchAll(/TOOL=([\w-]+)/g)].pop()?.[1];
        const text = (value) => update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } });
        const think = (value) => update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: value } });
        const never = () => new Promise(() => {});
        const finish = (stopReason = 'end_turn', stepType = 15, stepText = '') => {
            addStep(sessionId, stepType, stepText);
            return { stopReason };
        };
        addStep(sessionId, 14);

        async function call(name, { permission = true } = {}) {
            await mcp.ready;
            const full = `mcp_ide-tools_${name}`;
            update(sessionId, { sessionUpdate: 'tool_call', toolCallId: name, name: full, status: 'in_progress' });
            if (permission) {
                const outcome = await askPermission(sessionId, full);
                journal('permission', { name: full, option: outcome.optionId });
                if (outcome.optionId !== 'allow') return 'refused';
            }
            const response = mcp.request('tools/call', {
                name,
                arguments: { q: 'x', toolSummary: 'summary' },
                _meta: { 'antigravity.google/conversation_id': sessionId }
            });
            turn.calls.add(response.id);
            const { result } = await response;
            turn.calls.delete(response.id);
            journal('tool_result', { name, result });
            const content = result.content.map(c => (c.type === 'text' ? c.text : `[${c.type}]`)).join('|');
            return `${content}${result.isError ? ' (error)' : ''}`;
        }

        if (turn.interrupted) return finish('cancelled');
        const firstTool = async () => { await mcp.ready; return wanted || mcp.tools[0]?.name || 'missing'; };

        switch (scenario) {
            case 'hello':
                think('Let me think.');
                text('Hello ');
                text('world');
                update(sessionId, { sessionUpdate: 'usage_update', used: 5000, size: 100000 });
                return finish();
            case 'settings': {
                const session = sessions.get(sessionId);
                text(`${session.model}/${session.effort}`);
                return finish();
            }
            case 'session':
                text(`session=${sessionId}`);
                return finish();
            case 'tool':
                text(`RESULT:${await call(await firstTool())}`);
                return finish();
            case 'preamble-tool':
                text('Let me check.');
                text(`RESULT:${await call(await firstTool())}`);
                return finish();
            case 'late-text': {
                const result = call(await firstTool(), { permission: false });
                await sleep(30);
                text('trailing words');
                text(`RESULT:${await result}`);
                return finish();
            }
            case 'two-tools': {
                const first = await call(await firstTool());
                const second = await call(await firstTool());
                text(`RESULTS:${first},${second}`);
                return finish();
            }
            case 'parallel': {
                await mcp.ready;
                const results = await Promise.all(mcp.tools.slice(0, 2).map(t => call(t.name, { permission: false })));
                text(`RESULTS:${results.join(',')}`);
                return finish();
            }
            case 'unknown-tool':
                text(`RESULT:${await call('nope_tool', { permission: false })}`);
                return finish();
            case 'builtin': {
                const outcome = await askPermission(sessionId, 'run_command');
                text(`permission:${outcome.optionId}`);
                return finish();
            }
            case 'agy-timeout': {
                await mcp.ready;
                const response = mcp.request('tools/call', { name: mcp.tools[0].name, arguments: {}, _meta: { 'antigravity.google/conversation_id': sessionId } });
                await sleep(500);
                mcp.notify('notifications/cancelled', { requestId: response.id, reason: 'context deadline exceeded' });
                await sleep(100);
                text('the tool timed out');
                return finish();
            }
            case 'silent':
                return never();
            case 'stubborn':
                turn.ignoreCancel = true;
                text('working');
                return never();
            case 'slow':
                text('first ');
                await sleep(700);
                text('second');
                return finish();
            case 'capacity':
                fs.appendFileSync(logFile, 'I1201 10:00:00.0 1 run.go:308] Run: attempt 2 failed (transport error (Unavailable, HTTP 503): No capacity available for model gemini-4-hydrogen-high), retrying in 4s\n');
                return never();
            case 'quota-retries':
                for (const attempt of [1, 2, 3]) {
                    fs.appendFileSync(logFile, `I1201 10:00:00.0 1 run.go:308] Run: attempt ${attempt} failed (transport error (ResourceExhausted, HTTP 429): Resource has been exhausted (e.g. check quota).: RESOURCE_EXHAUSTED (code 429)), retrying in 4s\n`);
                }
                return never();
            case 'quota-error':
                text('⚠ the request failed');
                return finish('end_turn', 17, 'Agent execution terminated due to error. RESOURCE_EXHAUSTED (code 429): quota exceeded');
            case 'capacity-error':
                text('⚠ the request failed');
                return finish('end_turn', 17, 'Agent execution terminated due to error. UNAVAILABLE (code 503): No capacity available');
            case 'silent-error':
                text('partial answer');
                return finish('end_turn', 17, 'Agent execution terminated due to error. something broke');
            case 'acp-error':
                throw new Error('Authentication required');
            case 'warning-text':
                text('⚠ careful: this deletes files');
                return finish();
            case 'refusal':
                return finish('refusal');
            case 'max-tokens':
                text('cut off');
                return finish('max_tokens');
            case 'empty':
                return finish();
            case 'crash':
                text('about to crash');
                await sleep(50);
                process.exit(3);
                break;
            case 'search':
                update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 's1', name: 'search_web', kind: 'search', status: 'in_progress', args: { query: 'latest node version', domain: 'nodejs.org' } });
                update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 's1', name: 'search_web', kind: 'search', status: 'completed' });
                text('Node is at v26. Source: [Node.js](https://nodejs.org/) and ');
                text('https://nodejs.org/en/about/releases, see also https://example.com/a.');
                return finish();
            case 'search-twice':
                for (const id of ['s1', 's2']) update(sessionId, { sessionUpdate: 'tool_call', toolCallId: id, name: 'search_web', kind: 'search', status: 'in_progress', args: { query: `query ${id}` } });
                text('Answer without links.');
                return finish();
            case 'stop-word':
                text('one two ST');
                text('OP three');
                await sleep(100);
                text(' four');
                return never();
            case 'json':
                text('```json\n{"answer":');
                text('42}\n```');
                return finish();
            case 'bad-json':
                text('no json here');
                return finish();
            default:
                text(`unknown scenario ${scenario}`);
                return finish();
        }
        return finish();
    }

    lineReader(process.stdin, async (message) => {
        const { id, method, params } = message;
        if (method === undefined) {
            waiting.get(id)?.(message.result);
            return;
        }
        if (method === 'initialize') {
            send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (method === 'session/new') {
            if (signedOut()) {
                send({ id, error: { code: -32000, message: 'Authentication required' } });
                return;
            }
            const sessionId = crypto.randomUUID();
            const session = { model: 'gemini-4-hydrogen', effort: 'high' };
            sessions.set(sessionId, session);
            journal('session_new', { sessionId, system: params._meta?.antigravity?.systemPrompt?.append || null });
            send({ id, result: { sessionId, configOptions: configOptions(session) } });
        } else if (method === 'session/set_config_option') {
            const session = sessions.get(params.sessionId);
            session[params.configId === 'model' ? 'model' : 'effort'] = params.value;
            journal('set', { sessionId: params.sessionId, configId: params.configId, value: params.value });
            send({ id, result: { configOptions: configOptions(session) } });
        } else if (method === 'session/prompt') {
            const session = sessions.get(params.sessionId);
            const text = params.prompt.filter(b => b.type === 'text').map(b => b.text).join('\n');
            journal('prompt', { sessionId: params.sessionId, blocks: params.prompt });
            const turn = { calls: new Set(), ignoreCancel: false };
            const cancelled = new Promise((resolve) => { turn.cancel = resolve; });
            session.turn = turn;
            try {
                send({ id, result: await Promise.race([runPrompt(params.sessionId, text, turn), cancelled]) });
            } catch (error) {
                send({ id, error: { code: -32603, message: error.message } });
            }
        } else if (method === 'session/cancel') {
            journal('cancel', { sessionId: params.sessionId });
            const turn = sessions.get(params.sessionId)?.turn;
            if (!turn || turn.ignoreCancel) return;
            for (const callId of turn.calls) mcp.notify('notifications/cancelled', { requestId: callId });
            turn.cancel({ stopReason: 'cancelled' });
        } else if (method === 'logout') {
            fs.writeFileSync(signedOutFile, '');
            journal('logout');
            send({ id, result: {} });
        } else {
            send({ id, error: { code: -32601, message: 'unknown' } });
        }
    });
}

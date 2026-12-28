/**
 * The files agy needs around it: an empty workspace with an agent that has no
 * tools of its own, and the entry for the client's tool server.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { logger } from '../utils/logger.js';
import { AGY_AGENT_NAME, AGY_SEARCH_AGENT_NAME, AGY_TOOL_SERVER, AGY_TOOL_TIMEOUT_SECONDS } from './constants.js';

const KEEP_LOGS_MS = 24 * 60 * 60 * 1000;
const SHIM_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-shim.js');

const AGENT_DEFINITION = `---
name: ${AGY_AGENT_NAME}
description: Answers with the tools of the connected client only
mainAgent: true
subagent: false
tools: []
inheritMcp: false
inheritCustomizations: false
excludeDefaultComponents: true
---
You are the model behind a coding client. Work only through the tools of the ${AGY_TOOL_SERVER} server, which the client runs for you, and follow the client's instructions.
`;

const SEARCH_AGENT_DEFINITION = `---
name: ${AGY_SEARCH_AGENT_NAME}
description: Answers by searching the web
mainAgent: true
subagent: false
tools: [search_web]
inheritMcp: false
inheritCustomizations: false
excludeDefaultComponents: true
---
Answer with the web search tool: search, then answer from what you find. Name the pages you used as markdown links.
`;

function writeIfChanged(file, content) {
    try {
        if (fs.readFileSync(file, 'utf8') === content) return;
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, content, { mode: 0o600 });
}

function registerToolServer(home) {
    const file = path.join(home, 'config', 'mcp_config.json');
    let settings = {};
    try {
        settings = JSON.parse(fs.readFileSync(file, 'utf8') || '{}');
    } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    settings.mcpServers = {
        ...settings.mcpServers,
        [AGY_TOOL_SERVER]: { command: process.execPath, args: [SHIM_SCRIPT], timeoutSeconds: AGY_TOOL_TIMEOUT_SECONDS }
    };
    writeIfChanged(file, `${JSON.stringify(settings, null, 2)}\n`);
}

function removeOldLogs(logDir) {
    for (const name of fs.readdirSync(logDir)) {
        const file = path.join(logDir, name);
        // `force` covers a file another proxy removed meanwhile.
        const stats = fs.statSync(file, { throwIfNoEntry: false });
        if (!stats || Date.now() - stats.mtimeMs <= KEEP_LOGS_MS) continue;
        try {
            fs.rmSync(file, { force: true });
        } catch (error) {
            // Windows refuses to delete a log another running proxy's agy still has open.
            logger.debug(`[Agy] Kept the old log ${name}: ${error.message}`);
        }
    }
}

/**
 * @param {string} home - agy's folder
 * @returns {{ cwd: string, logDir: string }}
 */
export function prepareWorkspace(home) {
    const root = path.join(home, 'proxy');
    const cwd = path.join(root, 'workspace');
    const logDir = path.join(root, 'logs');
    fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });

    writeIfChanged(path.join(cwd, '.agents', 'agents', AGY_AGENT_NAME, 'agent.md'), AGENT_DEFINITION);
    writeIfChanged(path.join(cwd, '.agents', 'agents', AGY_SEARCH_AGENT_NAME, 'agent.md'), SEARCH_AGENT_DEFINITION);
    registerToolServer(home);
    removeOldLogs(logDir);
    return { cwd, logDir };
}

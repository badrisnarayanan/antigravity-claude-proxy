/**
 * Client tools as agy's MCP tools. agy adds its own prefix to every name and
 * silently leaves out a tool whose full name is too long for the model API, so
 * long or unusual names (many MCP tool names) get a short alias.
 */

import crypto from 'crypto';
import { MAX_TOOL_NAME_LENGTH } from './constants.js';

const SAFE_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** The name agy knows a client tool by, without agy's prefix. */
export function aliasFor(name) {
    if (name.length <= MAX_TOOL_NAME_LENGTH && SAFE_NAME.test(name)) return name;
    const suffix = crypto.createHash('sha256').update(name).digest('hex').slice(0, 8);
    const stem = name.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^[^A-Za-z_]+/, '');
    return `${stem.slice(0, MAX_TOOL_NAME_LENGTH - suffix.length - 1)}_${suffix}`;
}

/**
 * @param {Array<Object>} tools - Anthropic client tools
 * @returns {{ list: Object[], realName: Map<string,string>, key: string }}
 *   MCP tool definitions, alias to real name, and a key that changes with them
 */
export function toMcpTools(tools) {
    const list = [];
    const realName = new Map();
    for (const tool of tools || []) {
        const alias = aliasFor(tool.name);
        if (realName.has(alias)) continue;
        realName.set(alias, tool.name);
        list.push({
            name: alias,
            description: alias === tool.name ? (tool.description || '') : `${tool.name}: ${tool.description || ''}`,
            inputSchema: tool.input_schema || { type: 'object', properties: {} }
        });
    }
    return { list, realName, key: JSON.stringify(list) };
}

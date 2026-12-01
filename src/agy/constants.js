/**
 * Constants of the agy backend.
 */

import { config } from '../config.js';

export const AGY_BASE_MODEL = 'gemini-4-hydrogen';
export const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
export const AGY_DEFAULT_EFFORT = 'medium';

/** The MCP server agy treats as the editor's own; its tool names get a prefix. */
export const AGY_TOOL_SERVER = 'ide-tools';
export const AGY_TOOL_PREFIX = `mcp_${AGY_TOOL_SERVER}_`;
/** Any port: it only switches the editor tool server on, nothing connects to it. */
export const AGY_TOOL_SERVER_PORT = 9;
/** Gemini function names end at 64 characters, agy's prefix included. */
export const MAX_TOOL_NAME_LENGTH = 64 - AGY_TOOL_PREFIX.length;

export const AGY_AGENT_NAME = 'claude-code-proxy';
/** The agent for web search requests; its only tool is agy's own search. */
export const AGY_SEARCH_AGENT_NAME = 'client-search';

/** agy processes kept at once; each serves one reply at a time. */
export const AGY_MAX_PROCESSES = config.agy?.maxProcesses || 4;
/** Search processes kept at once, besides the chat ones. */
export const AGY_MAX_SEARCH_PROCESSES = 2;
/** Longest silence from agy within a turn before the request fails. */
export const AGY_RESPONSE_TIMEOUT_MS = (config.agy?.responseTimeoutSeconds || 300) * 1000;
/** How long agy may wait for one tool result (its own default is 3 minutes). */
export const AGY_TOOL_TIMEOUT_SECONDS = 86400;
/**
 * A turn waiting longer than this for the client is stopped, to free its agy
 * process. It is picked up again when the result arrives.
 */
export const AGY_TOOL_WAIT_MS = config.agy?.toolWaitMs || 3600000;
/** An idle agy process is closed after this long. */
export const AGY_IDLE_PROCESS_MS = config.agy?.idleProcessMs || 600000;
/** Time for agy to start and open a session. */
export const AGY_START_TIMEOUT_MS = 90000;
/** Time for a cancelled turn to end before its agy process is killed. */
export const AGY_CANCEL_TIMEOUT_MS = 10000;
/** After a tool call, how long to wait for text or further calls still on the way. */
export const AGY_TOOL_SETTLE_MS = 200;
/** A process is replaced once it has held this many conversations. */
export const AGY_MAX_SESSIONS_PER_PROCESS = 30;
/** The version the backend was tested with. */
export const AGY_MIN_VERSION = '1.5.21';
/** A request fails once Google has refused it for quota this many times. */
export const AGY_QUOTA_ATTEMPTS = 3;

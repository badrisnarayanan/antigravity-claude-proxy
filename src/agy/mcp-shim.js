#!/usr/bin/env node
/**
 * The "IDE tools" MCP server as agy starts it: a pipe between agy's stdio and
 * the proxy's local socket, so nothing listens on the network and a tool call
 * can wait inside the proxy.
 */

import net from 'net';

const { AGY_BRIDGE_SOCKET: socketPath, AGY_BRIDGE_TOKEN: token } = process.env;
if (!socketPath || !token) {
    process.stderr.write('This program is run by the agy backend of antigravity-claude-proxy.\n');
    process.exit(1);
}

const socket = net.connect(socketPath, () => {
    socket.write(`${token}\n`);
    process.stdin.pipe(socket);
    socket.pipe(process.stdout);
});
socket.on('error', (error) => {
    process.stderr.write(`agy tool bridge: ${error.message}\n`);
    process.exit(1);
});
socket.on('close', () => process.exit(0));

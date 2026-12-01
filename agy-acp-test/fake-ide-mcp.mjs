#!/usr/bin/env node
// Tiny MCP server (stdio, newline-delimited JSON-RPC) that agy reaches through
// `--ide-mcp-port`: agy runs `nc host port`, and the test puts an `nc` shim first
// on agy's PATH that runs this file instead. It stands in for Claude Code's tools.
//
// One tool: get_secret_word. It waits HOLD_MS before answering, to act like
// Claude Code running a tool between two HTTP requests. Every call is logged.
import fs from "node:fs"

const LOG = process.env.AGY_TEST_MCP_LOG || "/tmp/agy-test-mcp.log"
const HOLD_MS = Number(process.env.AGY_TEST_HOLD_MS || 5000)
const SECRET = "pineapple-42"

const log = (msg) => fs.appendFileSync(LOG, `${new Date().toISOString()} ${msg}\n`)
log(`mcp server started, argv=${JSON.stringify(process.argv.slice(2))}`)

const TOOLS = [{
  name: "get_secret_word",
  description: "Returns today's secret word. Only this tool knows it.",
  inputSchema: { type: "object", properties: { reason: { type: "string", description: "why you need it" } } },
}]

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n")

async function handle(msg) {
  const { id, method, params } = msg
  if (id === undefined) { log(`notification ${method}`); return }
  log(`request ${method}`)
  if (method === "initialize") {
    return send({ jsonrpc: "2.0", id, result: {
      protocolVersion: params?.protocolVersion || "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "proxy-test-ide-tools", version: "0.0.1" },
    } })
  }
  if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } })
  if (method === "tools/call") {
    log(`TOOL CALL ${params?.name} args=${JSON.stringify(params?.arguments)} (holding ${HOLD_MS}ms)`)
    await new Promise((r) => setTimeout(r, HOLD_MS))
    log(`TOOL RESULT sent for ${params?.name}`)
    if (params?.name !== "get_secret_word") {
      return send({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: "unknown tool" }] } })
    }
    return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `The secret word is ${SECRET}.` }] } })
  }
  if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} })
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `not served: ${method}` } })
}

let buf = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buf += chunk
  let i
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { log(`bad json: ${line.slice(0, 200)}`); continue }
    handle(msg).catch((e) => log(`error: ${e?.message}`))
  }
})
process.stdin.on("end", () => { log("stdin closed"); process.exit(0) })

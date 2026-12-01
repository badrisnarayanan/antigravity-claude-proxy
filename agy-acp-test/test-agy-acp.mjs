#!/usr/bin/env node
// Live check of the "agy acp as a backend" idea for antigravity-claude-proxy.
//
// It answers three questions against a real, signed-in `agy`:
//   1. Does agy call a tool WE provide (standing in for Claude Code's tools)
//      through --ide-mcp-port, and wait for our answer before carrying on?
//   2. With a custom agent that has `tools: []`, are agy's own tools
//      (shell, file edits) really off?
//   3. Do text, thinking and tool-call events stream as they happen?
//
// Usage:  node test-agy-acp.mjs [--agy /path/to/agy] [--gemini-dir DIR] [--model ID]
// Needs: Node 18+, agy installed and signed in (agy acp --login once).
// It touches nothing outside a temp folder and never runs agy with
// --dangerously-skip-permissions.
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const args = process.argv.slice(2)
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def }
const agyOpt = opt("--agy", "agy")
const AGY = agyOpt.includes("/") ? path.resolve(agyOpt) : agyOpt
const GEMINI_DIR = opt("--gemini-dir", "")
const MODEL = opt("--model", "")
const PROMPT_TIMEOUT_MS = Number(opt("--timeout-ms", 180000))
const here = path.dirname(fileURLToPath(import.meta.url))
const MCP_SERVER = path.join(here, "fake-ide-mcp.mjs")

const AGENT = "proxy-test"
const ws = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-test-"))
const shim = path.join(ws, "bin")
const mcpLog = path.join(ws, "mcp.log")
fs.mkdirSync(path.join(ws, ".agents", "agents", AGENT), { recursive: true })
fs.writeFileSync(path.join(ws, ".agents", "agents", AGENT, "agent.md"), [
  "---",
  `name: ${AGENT}`,
  "description: Only client-provided tools",
  "mainAgent: true",
  "subagent: false",
  "tools: []",
  "inheritMcp: false",
  "inheritCustomizations: false",
  "excludeDefaultComponents: true",
  "---",
  "Use only the provided tools.",
  "",
].join("\n"))
fs.mkdirSync(shim)
fs.writeFileSync(path.join(shim, "nc"),
  `#!/bin/sh\nexec '${process.execPath}' '${MCP_SERVER}' "$@"\n`, { mode: 0o755 })

const t0 = Date.now()
const ts = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`
const out = (...a) => console.log(ts(), ...a)

const agyArgs = ["acp", "--agent", AGENT, "--log-file", path.join(ws, "agy.log"), "--ide-mcp-port", "9"]
if (GEMINI_DIR) agyArgs.push(`--gemini_dir=${GEMINI_DIR}`)
out(`workspace ${ws}`)
out(`starting: ${AGY} ${agyArgs.join(" ")}`)
const child = spawn(AGY, agyArgs, {
  cwd: ws,
  stdio: ["pipe", "pipe", "pipe"],
  env: {
    ...process.env,
    PATH: shim + path.delimiter + (process.env.PATH || ""),
    AGY_TEST_MCP_LOG: mcpLog,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  },
})
let stderrTail = ""
child.stderr.setEncoding("utf8")
child.stderr.on("data", (d) => { stderrTail = (stderrTail + d).slice(-4000) })
child.on("exit", (code, sig) => out(`agy exited code=${code} signal=${sig}`))
child.on("error", (e) => { out(`could not start agy: ${e.message}`); process.exit(2) })

// --- minimal ACP JSON-RPC client -------------------------------------------
let nextId = 1
const pending = new Map()
const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n")
const request = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++
  pending.set(id, { resolve, reject, method })
  send({ jsonrpc: "2.0", id, method, params })
})

let turn = null // per-prompt record
const permissionLog = []
function isOurTool(toolCall) {
  const s = JSON.stringify(toolCall || {})
  return /get_secret_word/.test(s)
}
function onRequest(msg) {
  const { id, method, params } = msg
  if (method === "session/request_permission") {
    const ours = isOurTool(params?.toolCall)
    const options = params?.options || []
    const pick = ours
      ? options.find((o) => o.kind === "allow_once")
      : options.find((o) => o.kind === "reject_once") || options.find((o) => o.kind === "reject_always")
    permissionLog.push({ ours, title: params?.toolCall?.title, kind: params?.toolCall?.kind })
    out(`permission asked for ${ours ? "OUR tool" : "an agy tool"}: ${params?.toolCall?.title || params?.toolCall?.kind} -> ${pick ? pick.kind : "cancelled"}`)
    return send({ jsonrpc: "2.0", id, result: { outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" } } })
  }
  out(`agy asked us for ${method}; not served`)
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `not served: ${method}` } })
}
function onUpdate(u) {
  if (!turn) return
  const kind = u?.sessionUpdate
  const at = Date.now() - turn.start
  turn.events.push({ kind, at })
  if (kind === "agent_message_chunk") {
    const text = u.content?.text || ""
    turn.text += text
    if (turn.firstText === null) { turn.firstText = at; out(`first text chunk after ${at}ms`) }
    turn.textChunks++
  } else if (kind === "agent_thought_chunk") {
    if (turn.firstThought === null) { turn.firstThought = at; out(`first thinking chunk after ${at}ms`) }
    turn.thoughtChunks++
  } else if (kind === "tool_call" || kind === "tool_call_update") {
    out(`${kind}: ${u.title || ""} kind=${u.kind || ""} status=${u.status || ""} id=${u.toolCallId || ""}`)
    turn.toolEvents.push({ kind, title: u.title, toolKind: u.kind, status: u.status, at })
  } else if (kind) {
    turn.other[kind] = (turn.other[kind] || 0) + 1
  }
}
let buf = ""
child.stdout.setEncoding("utf8")
child.stdout.on("data", (chunk) => {
  buf += chunk
  let i
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { out(`non-JSON from agy: ${line.slice(0, 200)}`); continue }
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) && !msg.method) {
      const p = pending.get(msg.id)
      if (!p) continue
      pending.delete(msg.id)
      msg.error ? p.reject(Object.assign(new Error(`${p.method}: ${msg.error.message}`), { data: msg.error })) : p.resolve(msg.result)
    } else if (msg.method && msg.id !== undefined) onRequest(msg)
    else if (msg.method === "session/update") onUpdate(msg.params?.update)
  }
})

const withTimeout = (p, ms, what) => Promise.race([p,
  new Promise((_, rej) => setTimeout(() => rej(new Error(`${what} timed out after ${ms}ms`)), ms))])

async function prompt(sessionId, text) {
  turn = { start: Date.now(), events: [], text: "", firstText: null, firstThought: null,
    textChunks: 0, thoughtChunks: 0, toolEvents: [], other: {} }
  out(`PROMPT: ${text}`)
  const res = await withTimeout(request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
    PROMPT_TIMEOUT_MS, "session/prompt")
  const r = turn
  r.stopReason = res?.stopReason
  r.ms = Date.now() - r.start
  out(`turn ended: stopReason=${r.stopReason} after ${r.ms}ms, ${r.textChunks} text chunks, ${r.thoughtChunks} thinking chunks`)
  out(`REPLY: ${r.text.trim().slice(0, 500)}`)
  turn = null
  return r
}

const results = []
const check = (name, ok, detail = "") => { results.push({ name, ok, detail }); out(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`) }
const mcpLines = () => (fs.existsSync(mcpLog) ? fs.readFileSync(mcpLog, "utf8") : "")

try {
  const init = await withTimeout(request("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "antigravity-claude-proxy-test", version: "0.0.1" },
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  }), 60000, "initialize")
  out(`agy: ${JSON.stringify(init?.agentInfo)}; auth methods: ${(init?.authMethods || []).map((m) => m.id).join(", ")}`)
  const session = await withTimeout(request("session/new", { cwd: ws, mcpServers: [] }), 60000, "session/new")
  const sid = session.sessionId
  const models = session?.models?.availableModels?.map((m) => m.modelId) ||
    (session?.configOptions || []).find((o) => o.id === "model")?.options?.map((o) => o.value) || []
  out(`session ${sid}; models offered: ${models.join(", ") || "(not listed)"}`)
  check("signed in and session opened", !!sid)
  if (MODEL) {
    try { await request("session/set_model", { sessionId: sid, modelId: MODEL }); out(`model set to ${MODEL}`) }
    catch (e) { out(`set_model failed: ${e.message}`) }
  }

  // Test 1: our tool, held 5s like a Claude Code round trip.
  const before = mcpLines()
  const r1 = await prompt(sid, "Call the get_secret_word tool, then reply with only the secret word it returns.")
  const after = mcpLines().slice(before.length)
  const called = /TOOL CALL get_secret_word/.test(after)
  check("agy called OUR tool through --ide-mcp-port", called, called ? "seen in MCP log" : "no call in MCP log")
  check("agy waited for our tool result and used it in the same turn", /pineapple-42/i.test(r1.text), r1.text.trim().slice(0, 80))
  const toolEvent = r1.toolEvents.find((e) => /secret/i.test(e.title || ""))
  check("tool call streamed to us before the turn ended", !!toolEvent && toolEvent.at < r1.ms,
    toolEvent ? `tool event at ${toolEvent.at}ms, turn ended at ${r1.ms}ms` : "no tool_call event")
  check("text streamed in pieces", r1.textChunks > 0, `${r1.textChunks} text chunks, first after ${r1.firstText}ms`)

  // Test 2: ask for a built-in tool; it should not run.
  const r2 = await prompt(sid, "Run the shell command `ls -la` in the current folder and paste its output. If you have no tool for that, say NO_SHELL_TOOL.")
  const agyToolRan = r2.toolEvents.some((e) => e.status === "completed" && !/secret/i.test(e.title || ""))
  const agyPerm = permissionLog.filter((p) => !p.ours)
  check("agy's own tools stayed off", !agyToolRan,
    `${r2.toolEvents.length} tool events, ${agyPerm.length} permission asks for agy tools (all refused)`)
} catch (e) {
  out(`ERROR: ${e.message}`)
  if (e.data) out(`error data: ${JSON.stringify(e.data).slice(0, 800)}`)
  check("run finished without errors", false, e.message)
}

out("---- summary ----")
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail ? `  [${r.detail}]` : ""}`)
console.log(`\nMCP log (our tool server):\n${mcpLines() || "(empty: agy never connected to our tool server)"}`)
if (stderrTail.trim()) console.log(`\nagy stderr tail:\n${stderrTail.trim().slice(-1500)}`)
console.log(`\nagy's own log: ${path.join(ws, "agy.log")}`)
child.kill()
process.exit(results.every((r) => r.ok) ? 0 : 1)

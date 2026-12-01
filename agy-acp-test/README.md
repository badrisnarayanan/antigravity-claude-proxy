# agy acp live test

Checks whether `agy acp` can be the proxy's backend with Claude Code's tools:

1. agy calls a tool we provide (through `--ide-mcp-port`) and waits for our answer.
2. agy's own tools (shell, file edits) stay off with a `tools: []` agent.
3. Text, thinking and tool calls stream as they happen.

## Run

```sh
# 1. Install agy (Google's official installer)
curl -fsSL https://antigravity.google/cli/install.sh | bash

# 2. Sign in. Use a spare Google account, not your main one:
mkdir -p ~/agy-test-account
agy --gemini_dir="$HOME/agy-test-account" acp --login

# 3. Run the test (Node 18+)
node test-agy-acp.mjs --gemini-dir "$HOME/agy-test-account"
```

Options: `--agy /path/to/agy`, `--model <id>`, `--timeout-ms 180000`.
`AGY_TEST_HOLD_MS` (default 5000) is how long our tool waits before answering,
to act like Claude Code running a tool between two requests.

It prints a PASS/FAIL line per check, our tool server's log and agy's stderr.
Everything goes in a temp folder. It never uses `--dangerously-skip-permissions`;
any permission ask for agy's own tools is refused.

Checked only against a fake agy so far (plumbing works). Not yet run against the real one.

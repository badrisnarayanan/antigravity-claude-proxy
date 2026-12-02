# agy Backend

The proxy can answer Claude Code in two ways. **Cloud Code** (the default) sends
requests to Google's Cloud Code API with your account pool. The **agy** backend
runs Google's Antigravity CLI (`agy acp`) and lets it answer, with one Google
account.

> **Warning:** Google's Antigravity terms forbid using agy as a model backend for
> another agent, and the proxy also rewrites the client's name in the system
> prompt (see [Limits](#limits)). Accounts can be banned. Use a spare account.

## Set up

1. Install agy 1.5.21 or newer (the version this was tested with). agy is a
   separate program that the proxy does not bundle, so the agy backend needs it
   installed on the same machine; the default Cloud Code backend does not.

   ```bash
   curl -fsSL https://antigravity.google/cli/install.sh | bash
   ```

   On Windows (PowerShell):

   ```powershell
   irm https://antigravity.google/cli/install.ps1 | iex
   ```

   The proxy finds agy on `PATH`, then in the installer's folder
   (`~/.local/bin`, or `%LOCALAPPDATA%\agy\bin` on Windows). Set `AGY_BIN` or
   `agy.binary` when it is somewhere else.

   The proxy turns off agy's auto-update while it runs agy. Update with
   `agy update`.

2. Switch the backend:

   ```bash
   acc backend agy
   ```

3. Sign in:

   ```bash
   acc agy login
   ```

   Or open the dashboard, switch to **agy** in the top bar and sign in on the
   **Accounts** page.

Claude Code needs no change: it keeps pointing at the proxy.

### Without the dashboard

Everything works from a terminal, including over SSH: `acc agy login` prints a
link to open on any machine, and you paste the code Google shows back into the
terminal. A running proxy picks up the sign-in and the backend choice on its next
request.

| Installed as | Switch | Sign in |
|--------------|--------|---------|
| Global package | `acc backend agy` | `acc agy login` |
| `npx` | `npx antigravity-claude-proxy@latest backend agy` | `npx antigravity-claude-proxy@latest agy login` |
| Cloned repository | `npm run backend -- agy` | `npm run agy -- login` |

The settings and the sign-in belong to the user who runs the command. For a
systemd service or a container, run the commands as the same user, with the same
`HOME`, as the proxy (`docker exec -it` keeps the terminal the code is pasted
into).

## Switching

The switch takes effect without a restart. Replies already running finish on the
backend they started on.

| From | How |
|------|-----|
| Terminal | `acc backend agy`, `acc backend cloudcode`, `acc backend` (show) |
| Dashboard | The **Cloud Code / agy** switch in the top bar |
| Startup | `acc start --backend=agy` or `BACKEND=agy`. It wins over the saved choice until you switch again. |

The choice is saved as `backend` in `~/.config/antigravity-proxy/config.json`.

## Account

agy mode uses one account. Signing in again replaces it. The account pool does
not answer requests, and its quotas and model lists are not fetched.

The sign-in is stored in `~/.config/antigravity-proxy/agy`, apart from your own
agy. The proxy sets `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` for this: without it
agy keeps its sign-in in the system keychain, which your own agy shares. If you
run `agy` against that folder yourself, set the variable too.

| Command | What it does |
|---------|--------------|
| `acc agy login` | Sign in with Google |
| `acc agy status` | agy version, sign-in and remaining quota |
| `acc agy logout` | Sign out |

## Claude Code settings

Claude Code needs no change. To name agy's models in its settings, apply the
**Antigravity CLI (agy)** preset under Settings > Claude CLI (shown in agy mode),
or add this to `~/.claude/settings.json`:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://localhost:8080",
    "ANTHROPIC_AUTH_TOKEN": "test",
    "ANTHROPIC_MODEL": "gemini-4-hydrogen[1m]",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "gemini-4-hydrogen[1m]",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "gemini-4-hydrogen[1m]",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "gemini-4-hydrogen-low[1m]",
    "CLAUDE_CODE_SUBAGENT_MODEL": "gemini-4-hydrogen[1m]"
  }
}
```

`[1m]` tells Claude Code that the model takes a million tokens.

Settings that name Cloud Code's Gemini models keep working in agy mode: unknown
names go to the default agy model. Change them back after switching to Cloud
Code, which does not know agy's names.

## Models and thinking

Claude model names go to one agy model (`agy.model`). When the account stops
offering it, `gemini-4-hydrogen` (or else the first Gemini model listed) answers
instead. The dashboard, `acc agy status` and the log say so, the Claude Code
preset names the model that answers, and replies report it. Your saved
`agy.model` and any settings you already applied are not edited.

To use another model of the account, pick its id in Claude Code:

```
/model gemini-4-hydrogen-high
```

The ending (`-low`, `-medium`, `-high`, `-xhigh`) sets the thinking level.
Without it, the level comes from Claude Code's effort setting or thinking budget,
then from `agy.effort`. `GET /v1/models` lists the ids. Claude Code prints an
`unrecognized_model` warning for these names and carries on.

## Dashboard

With **agy** selected, the pages show the agy account instead of the pool:

| Page | Shows |
|------|-------|
| Dashboard | The account, a quota bar with its reset time, request volume |
| Accounts | Sign in, change account and sign out |
| Models | The account's models and thinking levels, and **Make default** |
| Settings | The default model and thinking level; pool-only settings are hidden |

The quota is what is left now, from agy's own `/usage`, not a history. The same
numbers are in `acc agy status`. `acc status` shows which backend is saved.

Under **Cloud Code** the pages are as before. The web routes are `GET/POST
/api/backend` and `/api/agy/*` (status, models, quota, settings, login, logout);
they need the WebUI password when one is set.

## Settings

In `config.json`:

```json
{
  "backend": "agy",
  "agy": {
    "model": "gemini-4-hydrogen",
    "effort": "medium",
    "binary": "",
    "maxProcesses": 4,
    "responseTimeoutSeconds": 300,
    "webSearch": true
  }
}
```

| Setting | Meaning |
|---------|---------|
| `binary` | Path of agy. Empty: `PATH`, then `~/.local/bin`. `AGY_BIN` overrides it. |
| `maxProcesses` | agy processes kept at once. Each serves one reply at a time. |
| `responseTimeoutSeconds` | Longest silence from agy before a request fails. |
| `webSearch` | Answer WebSearch with agy's own search (default `true`). |
| `modelsCacheSeconds` | How long the model list is kept before it is read again (default 600). If `agy models` fails, the last list that worked stays in use and the next try waits a minute. |

`AGY_GEMINI_DIR` moves the agy folder. Give it a folder only the proxy uses: the
proxy writes its tool server into `config/mcp_config.json` there, which would
break the editor tools of an agy that shares the folder. `~/.gemini` is refused.

## How it works

- agy gets a custom agent with no tools of its own. Claude Code's tools reach it
  through a tool server inside the proxy, and the proxy refuses every other
  permission agy asks for. Web search requests run on a second agent whose only
  tool is agy's search.
- A tool call ends the reply with `stop_reason: tool_use`. The agy turn stays
  open until the next request brings the result. After an hour, or when every
  process is busy, the turn is paused and resumed when the result arrives.
- A follow-up request reuses the agy session that has already seen the start of
  the conversation. Messages are compared by what was said, so reminders Claude
  Code adds, tool results it clears and thinking it drops do not matter. Turns the
  session missed (the conversation went on elsewhere) are sent as a transcript with
  the new message. When the history differs in the middle but the first message and
  last reply match one session, that session is used. After `/compact`, a changed
  system prompt or a restart, a new session receives the earlier turns as a
  transcript.
- Tool names longer than agy allows are shortened and restored. Tools that Claude
  Code loads on demand (`ToolSearch`) restart the agy turn once, because agy
  reads new tools only when a turn starts.
- Conversations older than 7 days are deleted from the proxy's agy folder.

## Limits

- **Web search is agy's own.** Claude Code's WebSearch tool is answered by agy's
  Google Search in a separate search-only agy process. agy reports the query and
  writes its sources as links, so the result list is only as complete as those
  links; it has no page ages or snippets. `allowed_domains`, `blocked_domains`
  and `max_uses` are passed as instructions, not enforced. Set
  `agy.webSearch: false` to refuse WebSearch as before.
- **One tool call at a time.** agy does not call tools in parallel.
- **Ignored settings:** `max_tokens`, `temperature`, `top_p` and `top_k`.
- **Structured output** is requested in the prompt and checked, not enforced by
  the model.
- **System prompt.** Google answers `429 RESOURCE_EXHAUSTED` to requests that
  identify as Claude Code. As the Cloud Code backend does, the proxy replaces
  those names and sends the system prompt inside the first message. This hides
  the client from Google and adds to the risk of a ban.
- **Slow answers.** When Google has no capacity, agy retries for minutes. The
  proxy keeps the connection open with pings and fails after
  `responseTimeoutSeconds` of silence.
- **Token counts** are estimates, and prompt caching is not reported.
- agy sends requests to `daily-cloudcode-pa.googleapis.com`, its default.

## Troubleshooting

| Message | What to do |
|---------|------------|
| `needs Google's Antigravity CLI (agy), which was not found` | Install agy, or set `AGY_BIN`. |
| `The agy backend is not signed in` | `acc agy login` |
| `RESOURCE_EXHAUSTED: Google refused the request with 429` | Check `acc agy status`. With quota left, Google is limiting or refusing the request. |
| `No capacity available for model` | Google is overloaded. Retry, or pick another thinking level. |

`You are not logged into Antigravity` lines in agy's own log appear while it
starts and can be ignored. The proxy keeps those logs for a day in
`~/.config/antigravity-proxy/agy/proxy/logs`.

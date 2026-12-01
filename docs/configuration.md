# Advanced Configuration

While most users can use the default settings, you can tune the proxy behavior via the **Settings → Server** tab in the WebUI or by creating a `config.json` file.

## Environment Variables

The proxy supports the following environment variables:

| Variable | Description | Default |
|----------|-------------|---------|
| `PORT` | Server port | `8080` |
| `HOST` | Bind address | `0.0.0.0` |
| `HTTP_PROXY` | Route outbound requests through a proxy | - |
| `HTTPS_PROXY` | Proxy for HTTPS requests (all Google API calls); falls back to `HTTP_PROXY` | - |
| `NO_PROXY` | Comma-separated hosts that skip the proxy (e.g. `localhost,.internal.corp`) | - |
| `DNS_RESULT_ORDER` | Which address to try first when a host has both IPv4 and IPv6: `ipv4first`, `ipv6first` or `verbatim`. IPv4 first avoids timeouts on networks with broken IPv6. An explicit `--dns-result-order` in `NODE_OPTIONS` also wins over the default | `ipv4first` |
| `API_KEY` | Protect `/v1/*` API endpoints | - |
| `WEBUI_PASSWORD` | Password-protect the web dashboard. Without it, the WebUI and its admin endpoints only answer requests from this machine (the `/v1` API is not affected) | - |
| `ALLOWED_HOSTS` | Comma-separated hostnames the WebUI answers to besides `localhost` and IP addresses (e.g. `proxy.lan`) | - |
| `CORS_ORIGINS` | Comma-separated browser origins allowed to call the WebUI API from another site | - |
| `DEBUG` | Enable debug logging (`true`/`false`) | `false` |
| `DEV_MODE` | Enable developer mode (`true`/`false`) | `false` |
| `FALLBACK` | Enable model fallback (`true`/`false`) | `false` |
| `FALLBACK_ANTIGRAVITY_VERSION` | Override the User-Agent version string (useful when Google APIs reject old versions) | `1.23.2` |
| `ANTIGRAVITY_CLIENT_VERSION` | Override the X-Client-Version header sent to the API (prevents "no longer supported" errors) | Auto-detected from product.json |
| `ANTIGRAVITY_CLIENT_VERSION_FALLBACK` | Override the fallback X-Client-Version (used when product.json is not found) | `1.110.0` |
| `CLAUDE_CONFIG_PATH` | Path to `.claude` directory for CLI settings (for systemd/service deployments) | `~/.claude` |
| `ANTIGRAVITY_SIGNATURE_STORE` | Path to the persisted thought-signature cache file | `~/.config/antigravity-proxy/signature-store.json` |
| `ANTIGRAVITY_SIGNATURE_CACHE_MAX_TOOL` | Maximum LRU entries kept in the tool signature cache | `20000` |
| `ANTIGRAVITY_SIGNATURE_CACHE_MAX_THINK` | Maximum LRU entries kept in the thinking-family signature cache | `10000` |
| `ANTIGRAVITY_SIGNATURE_CACHE_MAX_TEXT` | Maximum LRU entries kept for Gemini signatures that arrive on a reply's final text part | `10000` |
| `ANTIGRAVITY_DISABLE_THINKING_RECOVERY` | Set to `1` to skip synthetic tool-loop recovery message injection on Gemini models | `0` |
| `ANTIGRAVITY_CLOAK_MODE` | System instruction sent to Google: `strip` (Antigravity identity line only), `neutral` (a plain assistant line), `none` (no system instruction) or `legacy` (the old `[ignore]` wrapper, which Google has answered with a bare 429 since 2026-11-30). Unknown values fall back to `strip`. Also settable as `cloakMode` in config.json | `strip` |

### Setting Environment Variables

#### Inline (single command)

Set variables for just one command. Works on macOS, Linux, and Windows with Git Bash/WSL:

```bash
PORT=3000 HTTP_PROXY=http://proxy:8080 npm start
```

#### macOS / Linux (persistent)

Add to your shell profile (`~/.zshrc` or `~/.bashrc`):

```bash
export PORT=3000
export HTTP_PROXY=http://proxy:8080
```

Then reload: `source ~/.zshrc`

#### Windows Command Prompt (persistent)

```cmd
setx PORT 3000
setx HTTP_PROXY http://proxy:8080
```

Restart your terminal for changes to take effect.

#### Windows PowerShell (persistent)

```powershell
[Environment]::SetEnvironmentVariable("PORT", "3000", "User")
[Environment]::SetEnvironmentVariable("HTTP_PROXY", "http://proxy:8080", "User")
```

Restart your terminal for changes to take effect.

### HTTP Proxy Support

If you're behind a corporate firewall or VPN, you can route all outbound API requests through a proxy server:

```bash
# Route through a local proxy (e.g., for debugging with mitmproxy)
HTTP_PROXY=http://127.0.0.1:8888 npm start

# Route through a corporate proxy
HTTP_PROXY=http://proxy.company.com:3128 npm start

# With authentication
HTTP_PROXY=http://user:password@proxy.company.com:3128 npm start
```

The proxy supports `http_proxy`, `HTTP_PROXY`, `https_proxy`, and `HTTPS_PROXY` (case-insensitive).

## Configurable Options

- **API Key Authentication**: Protect `/v1/*` API endpoints with `API_KEY` env var or `apiKey` in config.
- **WebUI Password**: Secure your dashboard with `WEBUI_PASSWORD` env var or in config.
- **Custom Port**: Change the default `8080` port.
- **Retry Logic**: Configure `maxRetries`, `retryBaseMs`, and `retryMaxMs`.
- **Rate Limit Handling**: Comprehensive rate limit detection from headers and error messages with intelligent retry-after parsing.
- **Load Balancing**: Adjust `defaultCooldownMs` and `maxWaitBeforeErrorMs`.
- **Per-Account Models**: Accounts on different tiers offer different models. Shortly after startup, and then every `modelCatalogRefreshMs` (default 1800000, 30 minutes; `0` = startup only), the proxy loads each account's model list, one account at a time. A model is accepted if any account offers it, and requests for it only go to accounts that have it. If a list can't be loaded, that account is treated as able to serve any model, as before.
- **Slow First Replies**: A streamed request holds its headers for `streamHeaderGraceMs` (default 10000) waiting for the first upstream event, so an immediate upstream error keeps its HTTP status. After that the proxy sends the headers and an SSE `ping` every `streamPingIntervalMs` (default 15000) until the first event, so clients with a first-byte timeout (Claude Code: `CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS`) do not abort and resend.
- **Backend**: `backend` is `cloudcode` (default) or `agy`; the `agy` object sets the model, thinking level, binary path, process limit and response timeout. See [agy Backend](agy-backend.md).
- **Persistence**: Enable `persistTokenCache` to save OAuth sessions across restarts.
- **Max Accounts**: Set `maxAccounts` (1-100) to limit the number of Google accounts. Default: 10.
- **Quota Threshold**: Set `globalQuotaThreshold` (0-0.99) to switch accounts before quota drops below a minimum level. Supports per-account and per-model overrides.
- **Extra Stop Sequences**: Set `extraStopSequences` (array of strings, default `[]`) to append proxy-level stop sequences to every request (deduplicated with client `stop_sequences` and capped at 5 total, client entries first). Example: `["\nuser\n<system-reminder>"]` — some Gemini models occasionally write a made-up next user turn after their own text in Claude Code sessions.
- **Endpoint Fallback**: Automatic 403/404 endpoint fallback for API compatibility.

Refer to `config.example.json` for a complete list of fields and documentation.

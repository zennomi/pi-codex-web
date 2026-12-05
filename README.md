# pi-codex-web

Pi extension that exposes Codex's native Responses API web search as a Pi tool.
It talks directly to the Codex Responses endpoint and prioritizes active
accounts in `~/.cli-proxy-api/` before falling back to Codex `auth.json`.
If Codex fails, the same tool falls back to Antigravity grounded web search.

## Tools

- `ai_web_search` — live web search, with optional related queries, domains, and freshness hint.
  Codex is the primary provider; Antigravity is the automatic fallback.

The implementation follows Codex's request shape: a streamed `POST` to
`/responses` with a `web_search` tool whose `external_web_access` is `true`
and `include: ["web_search_call.action.sources"]` (falling back to `include: []`
if rejected with HTTP 400). It does not spawn `codex exec` or depend on the
Codex CLI binary.

### Output sections

`ai_web_search` returns every non-empty output section from the server and omits
empty fields:

- Summary text
- `Sources (cited)` — inline `url_citation` annotations
- `Search actions` — `web_search_call` actions and statuses
- `All sources consulted` — deduplicated URLs from `web_search_call.action.sources`
- `Reasoning summary` — reasoning summary items when returned
- `Other outputs` — any other output items (with `encrypted_content` and empty values stripped)
- `Meta` — provider (`codex`), model, response ID, status, active account label, and token usage

When the Antigravity fallback answers, the output contains the summary text,
`Sources (cited)`, and `Meta: provider=antigravity account=<label>`.

## Fallback provider: Antigravity

`ai_web_search` calls Codex first. If Codex fails for any reason (no usable
credentials, every account returning `401`/`403`/`429`, other HTTP errors,
network errors, streamed errors, or an empty result), the same call is retried
once against Antigravity. A caller cancellation never falls back. If both
providers fail, the tool error names both failures
(`Codex: …; Antigravity fallback: …`).

The fallback sends one HTTP request directly to the Antigravity backend,
without spawning `agy` or running an agent loop. Tool parameters are folded
into the search text: `domains` become `site:` hints (`site:a` or
`(site:a OR site:b)`, not an enforced filter), and `queries` and `recency` are
appended as extra instructions.

The fallback is available when an active `antigravity` account exists in
`~/.cli-proxy-api/` (or on the configured remote CLIProxyAPI), or when `AGY_WEB_ACCESS_TOKEN` and `AGY_WEB_PROJECT` are
set in the environment. Active CLIProxyAPI accounts are tried first (using each
account's `project_id`, `antigravity_capability_hints.endpoint` on `*.googleapis.com`,
and `web_search_model_ids[0]` unless `AGY_WEB_MODEL` is set), falling back to
environment variables:

| Variable                 | Purpose                                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AGY_WEB_ACCESS_TOKEN`   | Fallback OAuth bearer token authorized for the Antigravity Cloud Code service. Used when no active CLIProxyAPI account exists.                                      |
| `AGY_WEB_PROJECT`        | Fallback Antigravity backend project assigned to your account.                                                                                                      |
| `AGY_WEB_MODEL`          | Optional. Overrides the model for all accounts (otherwise `web_search_model_ids[0]` or `gemini-3.8-flash-high`).                                                    |
| `AGY_WEB_GROUNDING_TOOL` | Optional. `googleSearch` (default) or `enterpriseWebSearch` for accounts using that tool.                                                                           |
| `AGY_WEB_USER_AGENT`     | Optional. Overrides the Antigravity client User-Agent. Cloud Code returns `403 SUBSCRIPTION_REQUIRED` without one; bump it if the built-in version becomes too old. |

A CLI login alone does not enable the adapter. It does not read the OS keyring,
refresh tokens, or accept Gemini API keys. Supply a fresh token and restart Pi
when it expires. Don't paste credentials into prompts or commit them.

**What was verified:** the local `agy` 1.5.15 binary identifies the built-in as
`search_web` and contains the Go source path `third_party/oneharness/internal/tools/search_web.go`.
Google also lists [SEARCH_WEB in the SDK](https://antigravity.google/docs/sdk/tools/).
The HTTP adapter is experimental: it follows the [observed consumer request
on CLI 1.2.9](https://github.com/google-antigravity/antigravity-cli/issues/1086),
not a documented API contract for 1.5.15. That request posts to
`https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent` with
`requestType: "web_search"`. The report observed `enterpriseWebSearch` on the
wire and grounding with `googleSearch` on some consumer accounts. Neither
backend access nor model availability is guaranteed. A response without HTTP(S)
source URLs in `groundingMetadata.groundingChunks` is a tool error, not a live
search result. Antigravity is the last provider; there is no further fallback.

## Install

From this checkout:

```bash
pi -e .
```

From npm after publishing:

```bash
pi install npm:pi-codex-web
```

## Credentials priority

Both providers behind `ai_web_search` (Codex and the Antigravity fallback)
resolve credentials in this order:

1. Active CLIProxyAPI accounts, from one of:
   - **Remote CLIProxyAPI** when both `CLI_PROXY_API_URL` and
     `CLI_PROXY_API_MANAGEMENT_KEY` are set. Accounts are listed and downloaded
     through the Management API (`/v0/management/auth-files`) and **replace** the
     local directory. Entries marked `disabled` or `unavailable` are skipped.
     The Management UI URL (`http://host:8317/management.html#/`) is accepted as
     `CLI_PROXY_API_URL`. Results are cached in memory for 5 minutes; when an
     upstream request returns `401`, the accounts are re-downloaded once and the
     request is retried if the token changed.
   - Otherwise, JSON accounts in `~/.cli-proxy-api/` (override with
     `CLI_PROXY_API_AUTH_DIR`; set to `""` to disable).

   An account is active when its `type` matches (`codex` or `antigravity`),
   `disabled` is not `true`, `access_token` and required account/project IDs are
   present, and `expired` is not within 60 seconds of expiry. If the remote
   Management API fails, the error is reported and the fallbacks below are used.
2. Fallback:
   - Codex: `~/.codex/auth.json` (or `$CODEX_HOME/auth.json`, or `CODEX_WEB_AUTH_PATH`).
   - Antigravity: `AGY_WEB_ACCESS_TOKEN` + `AGY_WEB_PROJECT`.

When multiple active accounts exist, they are tried sequentially in filename
order; HTTP `401`, `403`, or `429` fails over to the next account. CLIProxyAPI
accounts (local or remote) are read-only and never refreshed or modified by this
extension (because CLIProxyAPI manages token rotation itself).

For Codex `auth.json`, the supported ChatGPT token shape is
`tokens.access_token`, `tokens.refresh_token`, and `tokens.account_id`. On a
401 response against `auth.json`, the extension uses the same OAuth refresh
client ID and scope as Codex, writes the rotated credentials back to
`auth.json`, and retries once. API-key auth files containing `OPENAI_API_KEY`
are also accepted (default endpoint: `https://api.openai.com/v1`).

## Configuration

Environment variables:

| Variable                       | Default                                 | Purpose                                                |
| ------------------------------ | --------------------------------------- | ------------------------------------------------------ |
| `CLI_PROXY_API_AUTH_DIR`       | `~/.cli-proxy-api`                      | Directory of CLIProxyAPI JSON accounts (`""` disables) |
| `CLI_PROXY_API_URL`            | unset                                   | Remote CLIProxyAPI base URL (replaces the local dir)   |
| `CLI_PROXY_API_MANAGEMENT_KEY` | unset                                   | Remote CLIProxyAPI management key (required with URL)  |
| `CODEX_HOME`                   | `~/.codex`                              | Directory containing `auth.json`                       |
| `CODEX_WEB_AUTH_PATH`          | `$CODEX_HOME/auth.json`                 | Explicit auth file path                                |
| `CODEX_WEB_MODEL`              | `gpt-6-luna`                            | Responses API model                                    |
| `CODEX_WEB_BASE_URL`           | `https://chatgpt.com/backend-api/codex` | ChatGPT/Codex Responses base URL                       |
| `CODEX_WEB_API_BASE_URL`       | `https://api.openai.com/v1`             | Base URL used for API-key auth                         |
| `CODEX_WEB_ORIGINATOR`         | `codex_cli_rs`                          | Codex-compatible request originator header             |

## Source reference

The wire format was derived from the Codex Rust source at the `rust-v0.105.0`
tag:

- [`ToolSpec::WebSearch`](https://github.com/openai/codex/blob/rust-v0.105.0/codex-rs/core/src/client_common.rs)
- [`ResponsesApiRequest`](https://github.com/openai/codex/blob/rust-v0.105.0/codex-rs/codex-api/src/common.rs)
- [`WebSearchAction`](https://github.com/openai/codex/blob/rust-v0.105.0/codex-rs/protocol/src/models.rs)
- [`ResponsesClient`](https://github.com/openai/codex/blob/rust-v0.105.0/codex-rs/codex-api/src/endpoint/responses.rs)

## Development

```bash
npm install
npm run ci
```

The web tests mock both Codex SSE and Antigravity JSON responses. They use
no real credentials or network requests.

## Security

This extension reads local Codex credentials and sends them to the configured
Responses endpoint. Keep `auth.json` private and review the endpoint-related
environment variables before loading third-party extensions.

`CLI_PROXY_API_MANAGEMENT_KEY` grants access to every OAuth token stored on the
remote CLIProxyAPI. Reach the Management API over HTTPS or a private tunnel
(SSH, WireGuard, Tailscale) rather than plain HTTP on the public internet, and
keep the key out of shell history and committed files. Management requests
refuse redirects so the key is not forwarded to another host, and error
messages never include the key or downloaded tokens.

See [`SECURITY.md`](SECURITY.md) for vulnerability reports.

## License

MIT

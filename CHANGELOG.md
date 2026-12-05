# Changelog

This project follows semantic versioning.

## Unreleased

- **BREAKING**: Renamed `search_query` to `ai_web_search` and removed the `open` and `find_in_page` tools.
- Prioritized active accounts from `~/.cli-proxy-api/` (configurable via `CLI_PROXY_API_AUTH_DIR`) with sequential failover on HTTP 401/403/429 before falling back to `~/.codex/auth.json` or Antigravity env vars.
- Added remote CLIProxyAPI support: set `CLI_PROXY_API_URL` and `CLI_PROXY_API_MANAGEMENT_KEY` to load Codex/Antigravity accounts through the Management API instead of the local directory (5-minute in-memory cache, one re-download and retry on upstream HTTP 401).
- Returned all non-empty structured output sections from Codex Responses web search (summary text, citations, search actions, all consulted sources via `web_search_call.action.sources`, reasoning summary, other outputs, and metadata).
- Added Antigravity grounded web search as an automatic fallback provider for `ai_web_search` when Codex fails for any reason other than caller cancellation; `queries`, `domains`, and `recency` are folded into the Antigravity prompt and the output reports `provider=codex|antigravity` in `Meta`.
- **BREAKING**: There is no separate `agy_search_web` tool; Antigravity is reachable only through the `ai_web_search` fallback.

## [0.1.0] - 2026-10-23

### Added

- `search_query`, `open`, and `find_in_page` Pi tools backed by Codex's native Responses API `web_search` tool.
- ChatGPT `auth.json` loading, OAuth refresh, streamed SSE parsing, citations, and API-key authentication.

import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  expandHome,
  isRecord,
  loadCliProxyAccounts,
  nonEmptyString,
  reloadRemoteCliProxyAccount,
  type CliProxyAccount,
  type CliProxyRemoteConfig,
} from "./cli-proxy-auth.ts";

export interface WebSearchOperation {
  q: string;
  queries?: string[];
  domains?: string[];
  recency?: string;
}

export interface WebSearchAction {
  type: string;
  query?: string;
  queries?: string[];
  url?: string;
  pattern?: string;
  status?: string;
  [key: string]: unknown;
}

export interface WebCitation {
  url: string;
  title?: string;
  startIndex?: number;
  endIndex?: number;
}

export interface WebSource {
  url: string;
  title?: string;
}

export interface CodexWebUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  [key: string]: unknown;
}

export interface CodexWebResult {
  text: string;
  citations: WebCitation[];
  searches: WebSearchAction[];
  sources: WebSource[];
  reasoning: string[];
  otherOutputs: Record<string, unknown>[];
  responseId?: string;
  model?: string;
  status?: string;
  usage?: CodexWebUsage;
  account?: string;
}

export interface CodexWebClientOptions {
  authPath?: string;
  cliProxyDir?: string | null;
  /** Remote CLIProxyAPI management config; `null` disables remote, `undefined` reads env. */
  cliProxyRemote?: CliProxyRemoteConfig | null;
  env?: NodeJS.ProcessEnv;
  baseUrl?: string;
  model?: string;
  originator?: string;
  fetchImpl?: FetchImpl;
}

export type FetchImpl = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

interface AuthDocument {
  auth_mode?: string;
  OPENAI_API_KEY?: string;
  tokens?: {
    access_token?: string;
    refresh_token?: string;
    account_id?: string;
    id_token?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface Credentials {
  source: "cli-proxy" | "auth-file";
  label: string;
  kind: "chatgpt" | "api_key";
  accessToken: string;
  refreshToken?: string;
  accountId?: string;
  cliProxyAccount?: CliProxyAccount;
}

interface ParsedResponse {
  result: CodexWebResult;
  error?: string;
}

interface ParserState {
  deltas: string[];
  fallbackText: string[];
  searchesByKey: Map<string, WebSearchAction>;
  sourcesByUrl: Map<string, WebSource>;
  citations: WebCitation[];
  reasoning: string[];
  otherOutputsByKey: Map<string, Record<string, unknown>>;
  responseId?: string;
  model?: string;
  status?: string;
  usage?: CodexWebUsage;
}

const DEFAULT_MODEL = "gpt-6-luna";
const DEFAULT_CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";
const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const CODEX_REFRESH_URL = "https://auth.openai.com/oauth/token";
const CODEX_ORIGINATOR = "codex_cli_rs";
const FAILOVER_STATUSES = new Set([401, 403, 429]);

export function pruneEmpty(
  value: unknown,
  options: { stripKeys?: ReadonlySet<string> } = {},
): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") {
    return value.trim().length > 0 ? value : undefined;
  }
  if (Array.isArray(value)) {
    const items = value
      .map((item) => pruneEmpty(item, options))
      .filter((item) => item !== undefined);
    return items.length > 0 ? items : undefined;
  }
  if (isRecord(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (options.stripKeys?.has(key)) continue;
      const pruned = pruneEmpty(entry, options);
      if (pruned !== undefined) result[key] = pruned;
    }
    return Object.keys(result).length > 0 ? result : undefined;
  }
  return value;
}

export function defaultCodexAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.CODEX_WEB_AUTH_PATH;
  if (configured) return resolve(expandHome(configured));

  const codexHome = env.CODEX_HOME ? expandHome(env.CODEX_HOME) : join(homedir(), ".codex");
  return resolve(codexHome, "auth.json");
}

export function responsesEndpoint(baseUrl: string): string {
  const normalized = baseUrl.replace(/\/+$/, "");
  return normalized.endsWith("/responses") ? normalized : `${normalized}/responses`;
}

export function operationPrompt(operation: WebSearchOperation): string {
  const queries = operation.queries?.filter(nonEmptyString) ?? [];
  const domainHint = operation.domains?.length
    ? ` Restrict results to these domains when possible: ${operation.domains.join(", ")}.`
    : "";
  const recencyHint = operation.recency
    ? ` Prefer results from the last ${operation.recency}.`
    : "";
  const batchHint = queries.length
    ? ` Also search these related queries in the same web search: ${queries.join("; ")}.`
    : "";
  return [
    "Use the built-in web_search tool to perform a live web search.",
    `Primary query: ${operation.q}`,
    `${batchHint}${domainHint}${recencyHint}`,
    "After the tool finishes, return the useful search results with source URLs and a concise factual summary.",
    "Do not answer from memory and do not describe the tool call itself.",
  ].join(" ");
}

export function buildResponsesRequest(
  operation: WebSearchOperation,
  model: string,
  sessionId: string,
  options: { includeSources?: boolean } = {},
): Record<string, unknown> {
  const includeSources = options.includeSources ?? true;
  return {
    model,
    instructions:
      "You are a web retrieval adapter for Pi. Use the supplied built-in web_search tool exactly as requested and return grounded results.",
    input: [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: operationPrompt(operation) }],
      },
    ],
    tools: [{ type: "web_search", external_web_access: true }],
    tool_choice: "auto",
    parallel_tool_calls: false,
    reasoning: null,
    store: false,
    stream: true,
    include: includeSources ? ["web_search_call.action.sources"] : [],
    prompt_cache_key: sessionId,
  };
}

function authDocumentCredentials(document: AuthDocument, authPath: string): Credentials {
  const tokens = document.tokens;
  if (isRecord(tokens) && nonEmptyString(tokens.access_token)) {
    return {
      source: "auth-file",
      label: "auth.json",
      kind: "chatgpt",
      accessToken: tokens.access_token,
      refreshToken: nonEmptyString(tokens.refresh_token) ? tokens.refresh_token : undefined,
      accountId: nonEmptyString(tokens.account_id) ? tokens.account_id : undefined,
    };
  }

  if (nonEmptyString(document.OPENAI_API_KEY)) {
    return {
      source: "auth-file",
      label: "auth.json",
      kind: "api_key",
      accessToken: document.OPENAI_API_KEY,
    };
  }

  throw new Error(`Codex auth at ${authPath} has no usable tokens or OPENAI_API_KEY`);
}

async function readAuthDocument(authPath: string): Promise<AuthDocument> {
  const raw = await readFile(authPath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) throw new Error(`Codex auth at ${authPath} is not a JSON object`);
  return parsed as AuthDocument;
}

async function loadAuthFileCredentials(authPath: string): Promise<Credentials> {
  const document = await readAuthDocument(authPath);
  const credentials = authDocumentCredentials(document, authPath);
  if (credentials.kind === "chatgpt" && !credentials.accountId) {
    throw new Error(`Codex auth at ${authPath} has no tokens.account_id`);
  }
  return credentials;
}

async function refreshCredentials(
  authPath: string,
  credentials: Credentials,
  fetchImpl: FetchImpl,
  signal: AbortSignal | undefined,
): Promise<Credentials> {
  if (credentials.source !== "auth-file" || credentials.kind !== "chatgpt" || !credentials.refreshToken) {
    throw new Error("Codex web request was unauthorized and no ChatGPT refresh token is available");
  }

  const response = await fetchImpl(CODEX_REFRESH_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_id: CODEX_OAUTH_CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: credentials.refreshToken,
      scope: "openid profile email",
    }),
    signal,
  });

  if (!response.ok) {
    throw new Error(`Codex token refresh failed with HTTP ${response.status}`);
  }

  const refreshed: unknown = await response.json();
  if (!isRecord(refreshed) || !nonEmptyString(refreshed.access_token)) {
    throw new Error("Codex token refresh returned no access token");
  }

  const document = await readAuthDocument(authPath);
  const tokens = isRecord(document.tokens) ? document.tokens : {};
  tokens.access_token = refreshed.access_token;
  if (nonEmptyString(refreshed.refresh_token)) tokens.refresh_token = refreshed.refresh_token;
  if (nonEmptyString(refreshed.id_token)) tokens.id_token = refreshed.id_token;
  document.tokens = tokens;
  document.last_refresh = new Date().toISOString();

  const temporaryPath = `${authPath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
  await rename(temporaryPath, authPath);

  return authDocumentCredentials(document, authPath);
}

const OTHER_OUTPUT_STRIP_KEYS = new Set(["encrypted_content"]);
const SEARCH_ACTION_STRIP_KEYS = new Set(["sources"]);

function citationFromValue(value: unknown): WebCitation | undefined {
  if (!isRecord(value) || value.type !== "url_citation" || !nonEmptyString(value.url)) return undefined;
  const citation: WebCitation = { url: value.url };
  if (nonEmptyString(value.title)) citation.title = value.title;
  if (typeof value.start_index === "number") citation.startIndex = value.start_index;
  if (typeof value.end_index === "number") citation.endIndex = value.end_index;
  return citation;
}

function collectCitations(value: unknown, output: WebCitation[]): void {
  const citation = citationFromValue(value);
  if (citation && !output.some((item) => item.url === citation.url && item.title === citation.title)) {
    output.push(citation);
  }
  if (Array.isArray(value)) {
    for (const item of value) collectCitations(item, output);
  } else if (isRecord(value)) {
    for (const item of Object.values(value)) collectCitations(item, output);
  }
}

function collectOutputText(value: unknown, output: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectOutputText(item, output);
    return;
  }
  if (!isRecord(value)) return;

  if (value.type === "output_text" && nonEmptyString(value.text)) output.push(value.text);
  for (const item of Object.values(value)) collectOutputText(item, output);
}

function addSource(sourcesByUrl: Map<string, WebSource>, raw: unknown): void {
  if (nonEmptyString(raw)) {
    const url = raw.trim();
    if (!sourcesByUrl.has(url)) sourcesByUrl.set(url, { url });
    return;
  }
  if (!isRecord(raw) || !nonEmptyString(raw.url)) return;
  const url = raw.url.trim();
  const title = nonEmptyString(raw.title) ? raw.title.trim() : undefined;
  const existing = sourcesByUrl.get(url);
  if (!existing) {
    sourcesByUrl.set(url, title ? { url, title } : { url });
  } else if (!existing.title && title) {
    existing.title = title;
  }
}

function addReasoningText(reasoning: string[], text: unknown): void {
  if (!nonEmptyString(text)) return;
  const trimmed = text.trim();
  if (!reasoning.includes(trimmed)) reasoning.push(trimmed);
}

function inspectOutputItem(item: unknown, state: ParserState): void {
  if (!isRecord(item) || !nonEmptyString(item.type)) return;

  const itemKey = nonEmptyString(item.id) ? `id:${item.id}` : undefined;

  if (item.type === "message") {
    if (Array.isArray(item.content)) {
      for (const content of item.content) {
        if (!isRecord(content)) continue;
        if (content.type === "output_text" && nonEmptyString(content.text)) {
          state.fallbackText.push(content.text);
        } else if (content.type !== "output_text") {
          const pruned = pruneEmpty(content, { stripKeys: OTHER_OUTPUT_STRIP_KEYS });
          if (isRecord(pruned)) {
            const key = `msg-part:${JSON.stringify(pruned)}`;
            state.otherOutputsByKey.set(key, pruned);
          }
        }
      }
    }
    collectCitations(item, state.citations);
    return;
  }

  if (item.type === "web_search_call") {
    if (isRecord(item.action)) {
      if (Array.isArray(item.action.sources)) {
        for (const source of item.action.sources) {
          addSource(state.sourcesByUrl, source);
        }
      }
      if (nonEmptyString(item.action.type)) {
        const rawAction: Record<string, unknown> = { ...item.action };
        if (nonEmptyString(item.status) && !nonEmptyString(rawAction.status)) {
          rawAction.status = item.status;
        }
        const pruned = pruneEmpty(rawAction, { stripKeys: SEARCH_ACTION_STRIP_KEYS });
        if (isRecord(pruned) && nonEmptyString(pruned.type)) {
          const action = pruned as WebSearchAction;
          const key = itemKey ?? `json:${JSON.stringify(action)}`;
          state.searchesByKey.set(key, action);
        }
      }
    }
    return;
  }

  if (item.type === "reasoning") {
    if (Array.isArray(item.summary)) {
      for (const entry of item.summary) {
        if (nonEmptyString(entry)) {
          addReasoningText(state.reasoning, entry);
        } else if (isRecord(entry) && nonEmptyString(entry.text)) {
          addReasoningText(state.reasoning, entry.text);
        }
      }
    }
    return;
  }

  const pruned = pruneEmpty(item, { stripKeys: OTHER_OUTPUT_STRIP_KEYS });
  if (isRecord(pruned)) {
    const key = itemKey ?? `json:${JSON.stringify(pruned)}`;
    state.otherOutputsByKey.set(key, pruned);
  }
}

function inspectEvent(event: Record<string, unknown>, state: ParserState): string | undefined {
  if (isRecord(event.response)) {
    if (nonEmptyString(event.response.id)) state.responseId = event.response.id;
    if (nonEmptyString(event.response.model)) state.model = event.response.model;
    if (nonEmptyString(event.response.status)) state.status = event.response.status;
    if (isRecord(event.response.usage)) {
      const prunedUsage = pruneEmpty(event.response.usage);
      if (isRecord(prunedUsage)) state.usage = prunedUsage as CodexWebUsage;
    }
  }
  if (nonEmptyString(event.id) && event.type === "response.created") state.responseId = event.id;

  if (event.type === "response.output_text.delta" && typeof event.delta === "string" && event.delta.length > 0) {
    state.deltas.push(event.delta);
  }
  if (event.type === "response.output_text.done" && nonEmptyString(event.text)) {
    state.fallbackText.push(event.text);
  }
  if (event.type === "response.reasoning_summary_text.done" && nonEmptyString(event.text)) {
    addReasoningText(state.reasoning, event.text);
  }

  if (event.type === "response.output_item.done" || (event.item && event.type !== "response.output_item.added")) {
    inspectOutputItem(event.item, state);
  }

  collectCitations(event, state.citations);

  if (event.type === "response.failed" || event.type === "error" || event.type === "response.error") {
    if (isRecord(event.error) && nonEmptyString(event.error.message)) return event.error.message;
    if (nonEmptyString(event.message)) return event.message;
    return "Codex web request failed";
  }

  if (isRecord(event.response)) {
    if (Array.isArray(event.response.output)) {
      for (const outputItem of event.response.output) {
        inspectOutputItem(outputItem, state);
      }
    }
    const responseText: string[] = [];
    collectOutputText(event.response, responseText);
    state.fallbackText.push(...responseText);
  }

  return undefined;
}

function dedupeStrings(values: string[]): string[] {
  return values.filter((value, index) => value.trim().length > 0 && values.indexOf(value) === index);
}

function finalizeParsedResponse(state: ParserState): CodexWebResult {
  const text = dedupeStrings(state.deltas.length ? [state.deltas.join("")] : state.fallbackText).join("\n\n");
  const result: CodexWebResult = {
    text,
    citations: state.citations,
    searches: [...state.searchesByKey.values()],
    sources: [...state.sourcesByUrl.values()],
    reasoning: state.reasoning,
    otherOutputs: [...state.otherOutputsByKey.values()],
  };
  if (state.responseId) result.responseId = state.responseId;
  if (state.model) result.model = state.model;
  if (state.status) result.status = state.status;
  if (state.usage) result.usage = state.usage;
  return result;
}

async function parseSseResponse(response: Response): Promise<ParsedResponse> {
  if (!response.body) {
    return {
      result: {
        text: await response.text(),
        citations: [],
        searches: [],
        sources: [],
        reasoning: [],
        otherOutputs: [],
      },
    };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventData: string[] = [];
  const state: ParserState = {
    deltas: [],
    fallbackText: [],
    searchesByKey: new Map(),
    sourcesByUrl: new Map(),
    citations: [],
    reasoning: [],
    otherOutputsByKey: new Map(),
  };

  const consumeEvent = (): string | undefined => {
    if (eventData.length === 0) return undefined;
    const raw = eventData.join("\n");
    eventData = [];
    if (raw === "[DONE]") return undefined;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) return undefined;
      return inspectEvent(parsed, state);
    } catch {
      return `Codex web response contained invalid SSE JSON: ${raw.slice(0, 120)}`;
    }
  };

  while (true) {
    const chunk = await reader.read();
    buffer += decoder.decode(chunk.value ?? new Uint8Array(), { stream: !chunk.done });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line === "") {
        const error = consumeEvent();
        if (error) return { result: finalizeParsedResponse(state), error };
      } else if (line.startsWith("data:")) {
        eventData.push(line.slice(5).trimStart());
      }
    }
    if (chunk.done) break;
  }

  if (buffer.startsWith("data:")) eventData.push(buffer.slice(5).trimStart());
  const error = consumeEvent();
  return { result: finalizeParsedResponse(state), error };
}

function errorSummary(error: unknown): string {
  if (isRecord(error) && nonEmptyString(error.code)) return error.code;
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

function cliProxyCredentials(account: CliProxyAccount): Credentials {
  return {
    source: "cli-proxy",
    label: account.label,
    kind: "chatgpt",
    accessToken: account.accessToken,
    accountId: account.accountId,
    cliProxyAccount: account,
  };
}

export class CodexWebClient {
  private readonly authPath: string;
  private readonly cliProxyDir: string | null | undefined;
  private readonly cliProxyRemote: CliProxyRemoteConfig | null | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly originator: string;
  private readonly fetchImpl: FetchImpl;
  private includeSources = true;

  constructor(options: CodexWebClientOptions = {}) {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch?.bind(globalThis);
    if (!fetchImpl) throw new Error("This runtime does not provide fetch");

    this.env = options.env ?? process.env;
    this.authPath = options.authPath ?? defaultCodexAuthPath(this.env);
    this.cliProxyDir = options.cliProxyDir;
    this.cliProxyRemote = options.cliProxyRemote;
    this.model = options.model ?? this.env.CODEX_WEB_MODEL ?? DEFAULT_MODEL;
    this.originator = options.originator ?? this.env.CODEX_WEB_ORIGINATOR ?? CODEX_ORIGINATOR;
    this.fetchImpl = fetchImpl;
    this.baseUrl = options.baseUrl ?? this.env.CODEX_WEB_BASE_URL ?? DEFAULT_CODEX_BASE_URL;
  }

  private cliProxyOptions(signal?: AbortSignal) {
    return {
      dir: this.cliProxyDir,
      remote: this.cliProxyRemote,
      env: this.env,
      fetchImpl: this.fetchImpl,
      signal,
    };
  }

  private remoteConfigured(): boolean {
    if (this.cliProxyRemote !== undefined) return this.cliProxyRemote !== null;
    return nonEmptyString(this.env.CLI_PROXY_API_URL) && nonEmptyString(this.env.CLI_PROXY_API_MANAGEMENT_KEY);
  }

  private async resolveCredentialChain(
    signal?: AbortSignal,
  ): Promise<{ chain: Credentials[]; cliProxyError?: string }> {
    const chain: Credentials[] = [];
    const cliProxyName = this.remoteConfigured() ? "cli-proxy remote" : "cli-proxy";

    let cliProxyAccounts: CliProxyAccount[] = [];
    let cliProxyError: string | undefined;
    try {
      cliProxyAccounts = await loadCliProxyAccounts("codex", this.cliProxyOptions(signal));
    } catch (error) {
      if (signal?.aborted) throw error;
      cliProxyError = `${cliProxyName}: ${errorSummary(error)}`;
    }
    for (const account of cliProxyAccounts) {
      chain.push(cliProxyCredentials(account));
    }

    let authFileError: string | undefined;
    try {
      chain.push(await loadAuthFileCredentials(this.authPath));
    } catch (error) {
      authFileError = errorSummary(error);
    }

    if (chain.length === 0) {
      throw new Error(
        `No usable credentials (${cliProxyError ?? `${cliProxyName}: 0 active`}; auth.json: ${authFileError ?? "unavailable"})`,
      );
    }

    return { chain, cliProxyError };
  }

  async run(operation: WebSearchOperation, signal?: AbortSignal): Promise<CodexWebResult> {
    const { chain, cliProxyError } = await this.resolveCredentialChain(signal);
    const failures: string[] = cliProxyError ? [cliProxyError] : [];

    for (const initialCredentials of chain) {
      let credentials = initialCredentials;
      const sessionId = randomUUID();
      const endpoint = responsesEndpoint(
        credentials.kind === "api_key" && this.baseUrl === DEFAULT_CODEX_BASE_URL
          ? this.env.CODEX_WEB_API_BASE_URL ?? DEFAULT_OPENAI_BASE_URL
          : this.baseUrl,
      );

      let refreshed = false;
      let reloadedRemote = false;
      let retriedWithoutInclude = false;

      while (true) {
        const body = buildResponsesRequest(operation, this.model, sessionId, {
          includeSources: this.includeSources,
        });
        const headers: Record<string, string> = {
          accept: "text/event-stream",
          "content-type": "application/json",
          authorization: `Bearer ${credentials.accessToken}`,
          originator: this.originator,
          "user-agent": "pi-codex-web/0.1.0",
          session_id: sessionId,
        };
        if (credentials.accountId) headers["chatgpt-account-id"] = credentials.accountId;

        const response = await this.fetchImpl(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal,
        });

        if (response.status === 400 && this.includeSources && !retriedWithoutInclude) {
          const errorBody = (await response.text()).slice(0, 1_000).replace(/\s+/g, " ").trim();
          if (/include/i.test(errorBody)) {
            this.includeSources = false;
            retriedWithoutInclude = true;
            continue;
          }
          throw new Error(
            `Codex web request failed with HTTP 400${errorBody ? `: ${errorBody}` : ""}`,
          );
        }

        if (
          response.status === 401 &&
          credentials.source === "auth-file" &&
          !refreshed &&
          credentials.refreshToken
        ) {
          credentials = await refreshCredentials(this.authPath, credentials, this.fetchImpl, signal);
          refreshed = true;
          continue;
        }

        if (response.status === 401 && credentials.cliProxyAccount?.source === "remote" && !reloadedRemote) {
          reloadedRemote = true;
          await response.body?.cancel().catch(() => {});
          const fresh = await reloadRemoteCliProxyAccount(credentials.cliProxyAccount, this.cliProxyOptions(signal));
          if (fresh) {
            credentials = cliProxyCredentials(fresh);
            continue;
          }
        }

        if (FAILOVER_STATUSES.has(response.status)) {
          await response.body?.cancel().catch(() => {});
          failures.push(`${credentials.label}: HTTP ${response.status}`);
          break;
        }

        if (!response.ok) {
          const errorBody = (await response.text()).slice(0, 1_000).replace(/\s+/g, " ").trim();
          throw new Error(
            `Codex web request failed with HTTP ${response.status}${errorBody ? `: ${errorBody}` : ""}`,
          );
        }

        const parsed = await parseSseResponse(response);
        if (parsed.error) throw new Error(parsed.error);
        return { ...parsed.result, account: credentials.label };
      }
    }

    throw new Error(`Codex web request failed across all accounts (${failures.join(", ")})`);
  }
}

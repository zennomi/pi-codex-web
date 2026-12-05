import {
  isRecord,
  loadCliProxyAccounts,
  nonEmptyString,
  reloadRemoteCliProxyAccount,
  type CliProxyAccount,
  type CliProxyRemoteConfig,
} from "./cli-proxy-auth.ts";

// Antigravity's observed Cloud Code wire format (not a public, versioned API).
const ENDPOINT = "https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent";
const ALLOWED_ENDPOINT_BASE = /^https:\/\/[a-z0-9-]+\.googleapis\.com$/;
const DEFAULT_MODEL = "gemini-3.8-flash-high";
const FAILOVER_STATUSES = new Set([401, 403, 429]);
// Cloud Code answers 403 SUBSCRIPTION_REQUIRED unless the request identifies as an Antigravity client.
// Mirrors CLIProxyAPI's fallback in internal/misc/antigravity_version.go.
const DEFAULT_USER_AGENT = "antigravity/hub/2.35.1 (aidev_client; os_type=darwin; arch=arm64; cl=1029194470)";

export interface AgySearchInput {
  query: string;
  queries?: string[];
  domains?: string[];
  recency?: string;
}
type Citation = { url: string; title?: string };

export interface AgyWebResult {
  text: string;
  citations: Citation[];
  account: string;
}

interface AgyCredential {
  label: string;
  accessToken: string;
  project: string;
  endpoint: string;
  defaultModel: string;
  cliProxyAccount?: CliProxyAccount;
}

function accountCredential(account: CliProxyAccount): AgyCredential {
  return {
    label: account.label,
    accessToken: account.accessToken,
    project: account.projectId!,
    endpoint: resolveEndpoint(account.endpoint),
    defaultModel: account.webSearchModels?.[0] ?? DEFAULT_MODEL,
    cliProxyAccount: account,
  };
}

function cleanList(values: string[] | undefined): string[] {
  return (values ?? []).map((value) => value.trim()).filter((value) => value.length > 0);
}

/** Builds the Antigravity prompt, folding related queries, domains and recency hints into text. */
export function agyPrompt(input: AgySearchInput): string {
  const query = input.query.trim();
  const domains = cleanList(input.domains);
  const queries = cleanList(input.queries);
  const recency = input.recency?.trim();

  const sitePrefix = domains.length === 1
    ? `site:${domains[0]} `
    : domains.length > 1
      ? `(${domains.map((domain) => `site:${domain}`).join(" OR ")}) `
      : "";
  const lines = [`${sitePrefix}${query}`];
  if (queries.length > 0) lines.push(`Also search these related queries: ${queries.join("; ")}.`);
  if (recency) lines.push(`Prefer results from the last ${recency}.`);
  return lines.join("\n");
}

function resolveEndpoint(hintEndpoint: string | undefined): string {
  if (!hintEndpoint) return ENDPOINT;
  const base = hintEndpoint.trim().replace(/\/+$/, "");
  return ALLOWED_ENDPOINT_BASE.test(base) ? `${base}/v1internal:generateContent` : ENDPOINT;
}

function parseResult(payload: unknown): { text: string; citations: Citation[] } {
  // Cloud Code wraps GenerateContentResponse under 'response'; some captures are unwrapped.
  const response = isRecord(payload) ? payload.response ?? payload : undefined;
  if (!isRecord(response) || !Array.isArray(response.candidates)) {
    throw new Error("Antigravity returned no search candidates.");
  }
  for (const candidate of response.candidates) {
    if (!isRecord(candidate) || (candidate.finishReason && candidate.finishReason !== "STOP")) continue;
    const metadata = candidate.groundingMetadata;
    if (!isRecord(metadata) || !Array.isArray(metadata.groundingChunks)) continue;
    const sources = new Map<string, Citation>();
    for (const chunk of metadata.groundingChunks) {
      const web = isRecord(chunk) ? chunk.web : undefined;
      if (!isRecord(web) || typeof web.uri !== "string" || !URL.canParse(web.uri)) continue;
      const url = new URL(web.uri);
      if (!["https:", "http:"].includes(url.protocol) || sources.has(url.href)) continue;
      const title = typeof web.title === "string" ? web.title.trim() : "";
      sources.set(url.href, title ? { url: url.href, title } : { url: url.href });
    }
    if (!sources.size) continue;
    const parts = isRecord(candidate.content) ? candidate.content.parts : undefined;
    const text = Array.isArray(parts)
      ? parts.flatMap((part) => (
          isRecord(part) && part.thought !== true && typeof part.text === "string" ? [part.text] : []
        )).join("").trim()
      : "";
    return { text, citations: [...sources.values()] };
  }
  // A successful HTTP response can contain a plausible answer without doing a search.
  throw new Error("Antigravity returned no grounded web sources.");
}

function httpErrorMessage(status: number): string {
  const hint = status === 401
    ? " Supply a fresh authorized access token."
    : status === 403
      ? " Check that your account has access to this project and service."
      : "";
  return `Antigravity web search failed (HTTP ${status}).${hint}`;
}

export async function searchAgyWeb(
  input: AgySearchInput,
  options: {
    env?: NodeJS.ProcessEnv;
    cliProxyDir?: string | null;
    /** Remote CLIProxyAPI management config; `null` disables remote, `undefined` reads env. */
    cliProxyRemote?: CliProxyRemoteConfig | null;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<AgyWebResult> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const cliProxyOptions = {
    dir: options.cliProxyDir,
    remote: options.cliProxyRemote,
    env,
    fetchImpl,
    signal: options.signal,
  };
  const remoteConfigured = options.cliProxyRemote !== undefined
    ? options.cliProxyRemote !== null
    : nonEmptyString(env.CLI_PROXY_API_URL) && nonEmptyString(env.CLI_PROXY_API_MANAGEMENT_KEY);

  let accounts: CliProxyAccount[] = [];
  let cliProxyError: string | undefined;
  try {
    accounts = await loadCliProxyAccounts("antigravity", cliProxyOptions);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    cliProxyError = error instanceof Error ? error.message : String(error);
  }

  const chain: AgyCredential[] = accounts.map(accountCredential);

  const envToken = env.AGY_WEB_ACCESS_TOKEN?.trim();
  const envProject = env.AGY_WEB_PROJECT?.trim();
  if (envToken && envProject) {
    chain.push({
      label: "env",
      accessToken: envToken,
      project: envProject,
      endpoint: ENDPOINT,
      defaultModel: DEFAULT_MODEL,
    });
  }

  if (chain.length === 0) {
    const source = remoteConfigured
      ? "add an active antigravity account to the remote CLIProxyAPI at CLI_PROXY_API_URL"
      : "configure an active antigravity account in ~/.cli-proxy-api, or set CLI_PROXY_API_URL and CLI_PROXY_API_MANAGEMENT_KEY";
    const detail = cliProxyError ? ` (${cliProxyError})` : "";
    throw new Error(`Set AGY_WEB_ACCESS_TOKEN and AGY_WEB_PROJECT (or ${source}) for Antigravity search.${detail}`);
  }

  const query = input.query.trim();
  if (!query) throw new Error("Antigravity search requires a non-empty query.");
  const tool = env.AGY_WEB_GROUNDING_TOOL ?? "googleSearch";
  if (tool !== "googleSearch" && tool !== "enterpriseWebSearch") {
    throw new Error("AGY_WEB_GROUNDING_TOOL must be googleSearch or enterpriseWebSearch.");
  }

  const explicitModel = env.AGY_WEB_MODEL?.trim();
  const prompt = agyPrompt(input);
  const userAgent = env.AGY_WEB_USER_AGENT?.trim() || DEFAULT_USER_AGENT;
  const failures: string[] = cliProxyError ? [cliProxyError] : [];

  for (const initialCred of chain) {
    let cred = initialCred;
    let reloadedRemote = false;
    while (true) {
      const body = {
        project: cred.project,
        model: explicitModel || cred.defaultModel,
        requestType: "web_search",
        request: {
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          systemInstruction: { parts: [{ text: "Search the web for the query and summarize the results using the sources found." }] },
          tools: [{ [tool]: {} }],
          generationConfig: {},
        },
      };
      const timeout = AbortSignal.timeout(60_000);
      const response = await fetchImpl(cred.endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${cred.accessToken}`,
          "content-type": "application/json",
          "user-agent": userAgent,
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      });

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (response.status === 401 && cred.cliProxyAccount?.source === "remote" && !reloadedRemote) {
          reloadedRemote = true;
          const fresh = await reloadRemoteCliProxyAccount(cred.cliProxyAccount, cliProxyOptions);
          if (fresh) {
            cred = accountCredential(fresh);
            continue;
          }
        }
        if (FAILOVER_STATUSES.has(response.status) && chain.length > 1) {
          failures.push(`${cred.label}: HTTP ${response.status}`);
          break;
        }
        throw new Error(httpErrorMessage(response.status));
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch (error) {
        if (error instanceof SyntaxError) throw new Error("Antigravity returned invalid JSON.");
        throw error;
      }
      return { ...parseResult(payload), account: cred.label };
    }
  }

  throw new Error(`Antigravity web search failed across all accounts (${failures.join(", ")}).`);
}

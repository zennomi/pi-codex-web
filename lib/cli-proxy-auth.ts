import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type CliProxyAccountType = "codex" | "antigravity";

export type CliProxyAccountSource = "local" | "remote";

export interface CliProxyAccount {
  type: CliProxyAccountType;
  source: CliProxyAccountSource;
  label: string;
  /** Local file path, or the remote download URL (an identifier only; never read or written). */
  filePath: string;
  fileName: string;
  expiresAt?: number;
  accessToken: string;
  accountId?: string;
  projectId?: string;
  endpoint?: string;
  webSearchModels?: string[];
}

export interface CliProxyRemoteConfig {
  baseUrl: string;
  managementKey: string;
}

export type CliProxyFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface CliProxyAuthOptions {
  dir?: string | null;
  env?: NodeJS.ProcessEnv;
  now?: number;
  /** Remote CLIProxyAPI management config; `null` disables remote, `undefined` reads env. */
  remote?: CliProxyRemoteConfig | null;
  fetchImpl?: CliProxyFetch;
  signal?: AbortSignal;
}

const EXPIRY_MARGIN_MS = 60_000;
const REMOTE_CACHE_TTL_MS = 5 * 60_000;
const REMOTE_TIMEOUT_MS = 15_000;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

export function cliProxyAuthDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (Object.prototype.hasOwnProperty.call(env, "CLI_PROXY_API_AUTH_DIR") && env.CLI_PROXY_API_AUTH_DIR !== undefined) {
    const trimmed = env.CLI_PROXY_API_AUTH_DIR.trim();
    if (!trimmed) return undefined;
    return resolve(expandHome(trimmed));
  }
  return resolve(join(homedir(), ".cli-proxy-api"));
}

function resolveDir(options: CliProxyAuthOptions = {}): string | undefined {
  if ("dir" in options && options.dir !== undefined) {
    if (options.dir === null) return undefined;
    const trimmed = options.dir.trim();
    return trimmed ? resolve(expandHome(trimmed)) : undefined;
  }
  return cliProxyAuthDir(options.env);
}

function expiryOf(doc: Record<string, unknown>): number | undefined {
  if (!nonEmptyString(doc.expired)) return undefined;
  const parsed = Date.parse(doc.expired);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isExpiredAt(expiresAt: number | undefined, now: number): boolean {
  return expiresAt !== undefined && expiresAt <= now + EXPIRY_MARGIN_MS;
}

function parseAccountDocument(
  raw: string,
  type: CliProxyAccountType,
  filename: string,
  filePath: string,
  now: number,
  source: CliProxyAccountSource = "local",
): CliProxyAccount | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }

  if (!isRecord(parsed)) return undefined;
  if (parsed.type !== type) return undefined;
  if (parsed.disabled === true) return undefined;
  if (!nonEmptyString(parsed.access_token)) return undefined;
  const expiresAt = expiryOf(parsed);
  if (isExpiredAt(expiresAt, now)) return undefined;

  const label = nonEmptyString(parsed.email) ? parsed.email.trim() : filename;
  const base = { type, source, label, filePath, fileName: filename, ...(expiresAt !== undefined ? { expiresAt } : {}) };

  if (type === "codex") {
    if (!nonEmptyString(parsed.account_id)) return undefined;
    return {
      ...base,
      accessToken: parsed.access_token.trim(),
      accountId: parsed.account_id.trim(),
    };
  }

  if (!nonEmptyString(parsed.project_id)) return undefined;

  const account: CliProxyAccount = {
    ...base,
    accessToken: parsed.access_token.trim(),
    projectId: parsed.project_id.trim(),
  };

  if (isRecord(parsed.antigravity_capability_hints)) {
    const hints = parsed.antigravity_capability_hints;
    if (nonEmptyString(hints.endpoint)) {
      account.endpoint = hints.endpoint.trim();
    }
    if (Array.isArray(hints.web_search_model_ids)) {
      const models = hints.web_search_model_ids
        .filter(nonEmptyString)
        .map((model) => model.trim());
      if (models.length > 0) account.webSearchModels = models;
    }
  }

  return account;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortJsonFilenames(entries: string[]): string[] {
  return entries
    .filter((name) => name.endsWith(".json") && !name.startsWith("."))
    .sort(compareCodeUnits);
}

/** Normalizes a CLIProxyAPI base URL, accepting the Management UI URL (`…/management.html#/`) too. */
export function normalizeCliProxyUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("CLI_PROXY_API_URL must be an absolute http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("CLI_PROXY_API_URL must be an absolute http(s) URL");
  }
  let path = url.pathname.replace(/\/+$/, "");
  path = path.replace(/\/management\.html$/i, "").replace(/\/+$/, "");
  path = path.replace(/\/v0\/management$/i, "").replace(/\/+$/, "");
  return `${url.origin}${path}`;
}

/** Raw (unvalidated) remote config from env; present only when both URL and management key are set. */
function remoteConfigFromEnv(env: NodeJS.ProcessEnv): CliProxyRemoteConfig | undefined {
  const baseUrl = env.CLI_PROXY_API_URL?.trim();
  const managementKey = env.CLI_PROXY_API_MANAGEMENT_KEY?.trim();
  return baseUrl && managementKey ? { baseUrl, managementKey } : undefined;
}

function normalizeRemoteConfig(remote: CliProxyRemoteConfig): CliProxyRemoteConfig {
  return { baseUrl: normalizeCliProxyUrl(remote.baseUrl), managementKey: remote.managementKey.trim() };
}

/** Remote CLIProxyAPI config from env; enabled only when both URL and management key are set. */
export function cliProxyRemoteConfig(env: NodeJS.ProcessEnv = process.env): CliProxyRemoteConfig | undefined {
  const remote = remoteConfigFromEnv(env);
  return remote && normalizeRemoteConfig(remote);
}

/** Whether account loading uses a remote CLIProxyAPI instead of the local directory (URL not validated). */
export function isCliProxyRemoteConfigured(options: Pick<CliProxyAuthOptions, "remote" | "env"> = {}): boolean {
  if (options.remote !== undefined) return options.remote !== null;
  return remoteConfigFromEnv(options.env ?? process.env) !== undefined;
}

function resolveRemote(options: CliProxyAuthOptions): CliProxyRemoteConfig | undefined {
  if (options.remote !== undefined) return options.remote === null ? undefined : normalizeRemoteConfig(options.remote);
  return cliProxyRemoteConfig(options.env ?? process.env);
}

interface RemoteCacheEntry {
  fetchedAt: number;
  accounts: CliProxyAccount[];
}

const remoteCache = new Map<string, RemoteCacheEntry>();

function remoteCacheKey(remote: CliProxyRemoteConfig, type: CliProxyAccountType): string {
  const keyHash = createHash("sha256").update(remote.managementKey).digest("hex");
  return `${remote.baseUrl}\u0000${keyHash}\u0000${type}`;
}

/** Drops all cached remote accounts. */
export function clearRemoteCliProxyCache(): void {
  remoteCache.clear();
}

function fetchFailureReason(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError") return "timeout";
    const cause = (error as { cause?: unknown }).cause;
    if (isRecord(cause) && nonEmptyString(cause.code)) return cause.code;
    if (cause instanceof Error && cause.message) return cause.message;
    return error.message || error.name;
  }
  return String(error);
}

function managementUrl(remote: CliProxyRemoteConfig, path: string): string {
  return `${remote.baseUrl}/v0/management/${path}`;
}

async function managementGet(
  remote: CliProxyRemoteConfig,
  path: string,
  fetchImpl: CliProxyFetch,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const timeout = AbortSignal.timeout(REMOTE_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(managementUrl(remote, path), {
      method: "GET",
      headers: { accept: "application/json", authorization: `Bearer ${remote.managementKey}` },
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`CLIProxyAPI management request failed (${fetchFailureReason(error)})`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`CLIProxyAPI management request failed (HTTP ${response.status})`);
  }
  return response;
}

async function fetchRemoteAccounts(
  remote: CliProxyRemoteConfig,
  type: CliProxyAccountType,
  fetchImpl: CliProxyFetch,
  signal: AbortSignal | undefined,
  now: number,
): Promise<CliProxyAccount[]> {
  const listResponse = await managementGet(remote, "auth-files", fetchImpl, signal);
  let listed: unknown;
  try {
    listed = await listResponse.json();
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error("CLIProxyAPI management request failed (invalid JSON)");
  }
  const files = Array.isArray(listed) ? listed : isRecord(listed) ? listed.files : undefined;
  if (!Array.isArray(files)) throw new Error("CLIProxyAPI management request failed (unexpected auth-files response)");

  const names = files
    .filter((entry): entry is Record<string, unknown> => isRecord(entry))
    .filter((entry) => (entry.type ?? entry.provider) === type)
    .filter((entry) => entry.disabled !== true && entry.unavailable !== true)
    .map((entry) => entry.name)
    .filter(nonEmptyString)
    .map((name) => name.trim());
  const sortedNames = [...new Set(names)].sort(compareCodeUnits);

  const downloads = await Promise.allSettled(sortedNames.map(async (name) => {
    const path = `auth-files/download?name=${encodeURIComponent(name)}`;
    const response = await managementGet(remote, path, fetchImpl, signal);
    const raw = await response.text();
    return parseAccountDocument(raw, type, name, managementUrl(remote, path), now, "remote");
  }));
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");

  const accounts: CliProxyAccount[] = [];
  for (const download of downloads) {
    if (download.status === "fulfilled" && download.value) accounts.push(download.value);
  }
  return accounts;
}

/** Loads accounts from a remote CLIProxyAPI Management API, cached in memory for 5 minutes. */
async function loadRemoteCliProxyAccounts(
  type: CliProxyAccountType,
  remote: CliProxyRemoteConfig,
  options: Pick<CliProxyAuthOptions, "fetchImpl" | "signal" | "now"> = {},
): Promise<CliProxyAccount[]> {
  const now = options.now ?? Date.now();
  const key = remoteCacheKey(remote, type);
  const cached = remoteCache.get(key);
  if (cached && now - cached.fetchedAt < REMOTE_CACHE_TTL_MS) {
    return cached.accounts.filter((account) => !isExpiredAt(account.expiresAt, now));
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch?.bind(globalThis);
  if (!fetchImpl) throw new Error("This runtime does not provide fetch");
  const accounts = await fetchRemoteAccounts(remote, type, fetchImpl, options.signal, now);
  remoteCache.set(key, { fetchedAt: now, accounts });
  return [...accounts];
}

/**
 * Re-downloads remote accounts after an upstream 401 and returns the same account if its token changed.
 * Returns undefined when the account is local, gone, unchanged, or the reload fails.
 */
export async function reloadRemoteCliProxyAccount(
  account: CliProxyAccount,
  options: CliProxyAuthOptions = {},
): Promise<CliProxyAccount | undefined> {
  if (account.source !== "remote") return undefined;
  let remote: CliProxyRemoteConfig | undefined;
  try {
    remote = resolveRemote(options);
  } catch {
    return undefined;
  }
  if (!remote) return undefined;
  remoteCache.delete(remoteCacheKey(remote, account.type));
  try {
    const accounts = await loadRemoteCliProxyAccounts(account.type, remote, options);
    const fresh = accounts.find((candidate) => candidate.fileName === account.fileName);
    return fresh && fresh.accessToken !== account.accessToken ? fresh : undefined;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return undefined;
  }
}

/**
 * Loads active accounts of `type`. When a remote CLIProxyAPI is configured (CLI_PROXY_API_URL +
 * CLI_PROXY_API_MANAGEMENT_KEY) it replaces the local directory; remote failures throw.
 */
export async function loadCliProxyAccounts(
  type: CliProxyAccountType,
  options: CliProxyAuthOptions = {},
): Promise<CliProxyAccount[]> {
  const remote = resolveRemote(options);
  if (remote) return loadRemoteCliProxyAccounts(type, remote, options);

  const dir = resolveDir(options);
  if (!dir) return [];

  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }

  const now = options.now ?? Date.now();
  const accounts: CliProxyAccount[] = [];
  for (const filename of sortJsonFilenames(entries)) {
    const filePath = join(dir, filename);
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch {
      continue;
    }
    const account = parseAccountDocument(raw, type, filename, filePath, now);
    if (account) accounts.push(account);
  }
  return accounts;
}

/** Synchronous local-directory check only; remote CLIProxyAPI accounts are not considered. */
export function hasActiveCliProxyAccount(
  type: CliProxyAccountType,
  options: CliProxyAuthOptions = {},
): boolean {
  const dir = resolveDir(options);
  if (!dir) return false;

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return false;
  }

  const now = options.now ?? Date.now();
  for (const filename of sortJsonFilenames(entries)) {
    const filePath = join(dir, filename);
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    if (parseAccountDocument(raw, type, filename, filePath, now)) {
      return true;
    }
  }
  return false;
}

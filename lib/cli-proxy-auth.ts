import { readdirSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type CliProxyAccountType = "codex" | "antigravity";

export interface CliProxyAccount {
  type: CliProxyAccountType;
  label: string;
  filePath: string;
  accessToken: string;
  accountId?: string;
  projectId?: string;
  endpoint?: string;
  webSearchModels?: string[];
}

export interface CliProxyAuthOptions {
  dir?: string | null;
  env?: NodeJS.ProcessEnv;
  now?: number;
}

const EXPIRY_MARGIN_MS = 60_000;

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

function isExpired(doc: Record<string, unknown>, now: number): boolean {
  if (!nonEmptyString(doc.expired)) return false;
  const parsed = Date.parse(doc.expired);
  if (!Number.isFinite(parsed)) return false;
  return parsed <= now + EXPIRY_MARGIN_MS;
}

function parseAccountDocument(
  raw: string,
  type: CliProxyAccountType,
  filename: string,
  filePath: string,
  now: number,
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
  if (isExpired(parsed, now)) return undefined;

  const label = nonEmptyString(parsed.email) ? parsed.email.trim() : filename;

  if (type === "codex") {
    if (!nonEmptyString(parsed.account_id)) return undefined;
    return {
      type,
      label,
      filePath,
      accessToken: parsed.access_token.trim(),
      accountId: parsed.account_id.trim(),
    };
  }

  if (!nonEmptyString(parsed.project_id)) return undefined;

  const account: CliProxyAccount = {
    type,
    label,
    filePath,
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

function sortJsonFilenames(entries: string[]): string[] {
  return entries
    .filter((name) => name.endsWith(".json") && !name.startsWith("."))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export async function loadCliProxyAccounts(
  type: CliProxyAccountType,
  options: CliProxyAuthOptions = {},
): Promise<CliProxyAccount[]> {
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

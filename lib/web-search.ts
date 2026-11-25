import { searchAgyWeb, type AgySearchInput, type AgyWebResult } from "./agy-web.ts";
import type { CodexWebResult, WebSearchOperation } from "./codex-web.ts";

export type WebSearchResult =
  | ({ provider: "codex" } & CodexWebResult)
  | ({ provider: "antigravity" } & AgyWebResult);

export interface CodexRunner {
  run(operation: WebSearchOperation, signal?: AbortSignal): Promise<CodexWebResult>;
}

export type AgySearch = (
  input: AgySearchInput,
  options: { signal?: AbortSignal },
) => Promise<AgyWebResult>;

export interface RunWebSearchOptions {
  codex: CodexRunner;
  agySearch?: AgySearch;
  signal?: AbortSignal;
}

export function isEmptyCodexResult(result: CodexWebResult): boolean {
  return !result.text.trim() && result.citations.length === 0 && result.sources.length === 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Runs Codex web search first and falls back to Antigravity on any non-abort failure. */
export async function runWebSearch(
  operation: WebSearchOperation,
  options: RunWebSearchOptions,
): Promise<WebSearchResult> {
  const { codex, agySearch = searchAgyWeb, signal } = options;

  let codexError: string;
  try {
    const result = await codex.run(operation, signal);
    if (!isEmptyCodexResult(result)) return { ...result, provider: "codex" };
    codexError = "Codex returned an empty result";
  } catch (error) {
    if (signal?.aborted) throw error;
    codexError = errorMessage(error);
  }

  try {
    const result = await agySearch(
      {
        query: operation.q,
        queries: operation.queries,
        domains: operation.domains,
        recency: operation.recency,
      },
      { signal },
    );
    return { ...result, provider: "antigravity" };
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`Codex: ${codexError}; Antigravity fallback: ${errorMessage(error)}`);
  }
}

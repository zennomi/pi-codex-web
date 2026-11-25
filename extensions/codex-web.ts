import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import type { AgyWebResult } from "../lib/agy-web.ts";
import {
  CodexWebClient,
  type CodexWebResult,
  type WebSearchAction,
  type WebSearchOperation,
} from "../lib/codex-web.ts";
import { runWebSearch, type WebSearchResult } from "../lib/web-search.ts";

const aiWebSearchParameters = Type.Object({
  q: Type.String({ description: "The primary search query" }),
  queries: Type.Optional(Type.Array(Type.String(), { description: "Optional related queries to run together" })),
  domains: Type.Optional(Type.Array(Type.String(), { description: "Optional domains to prefer" })),
  recency: Type.Optional(Type.String({ description: "Optional freshness window, for example 24h or 7d" })),
});

type AiWebSearchParams = Static<typeof aiWebSearchParameters>;

type WebToolDetails = WebSearchResult | { error: string };

const KNOWN_ACTION_KEYS = new Set(["type", "query", "queries", "url", "pattern", "status"]);

function formatSearchAction(action: WebSearchAction): string {
  const parts: string[] = [];

  const queryList: string[] = [];
  if (typeof action.query === "string" && action.query.trim()) {
    queryList.push(action.query);
  }
  if (Array.isArray(action.queries)) {
    for (const q of action.queries) {
      if (typeof q === "string" && q.trim() && !queryList.includes(q)) {
        queryList.push(q);
      }
    }
  }
  if (queryList.length > 0) {
    parts.push(queryList.map((q) => JSON.stringify(q)).join(", "));
  }

  if (typeof action.pattern === "string" && action.pattern.trim() && typeof action.url === "string" && action.url.trim()) {
    parts.push(`${JSON.stringify(action.pattern)} in ${action.url}`);
  } else {
    if (typeof action.url === "string" && action.url.trim()) parts.push(action.url);
    if (typeof action.pattern === "string" && action.pattern.trim()) parts.push(JSON.stringify(action.pattern));
  }

  const extras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(action)) {
    if (!KNOWN_ACTION_KEYS.has(key) && value !== undefined) {
      extras[key] = value;
    }
  }
  if (Object.keys(extras).length > 0) {
    parts.push(JSON.stringify(extras));
  }

  const detail = parts.length > 0 ? `: ${parts.join(" ")}` : "";
  const status = typeof action.status === "string" && action.status.trim() ? ` (${action.status})` : "";
  return `- ${action.type}${detail}${status}`;
}

function formatMeta(result: CodexWebResult & { provider?: "codex" }): string | undefined {
  const parts: string[] = [];
  if (result.provider) parts.push(`provider=${result.provider}`);
  if (result.model) parts.push(`model=${result.model}`);
  if (result.responseId) parts.push(`response=${result.responseId}`);
  if (result.status) parts.push(`status=${result.status}`);
  if (result.account) parts.push(`account=${result.account}`);
  if (result.usage) {
    const input = typeof result.usage.input_tokens === "number" ? result.usage.input_tokens : undefined;
    const output = typeof result.usage.output_tokens === "number" ? result.usage.output_tokens : undefined;
    if (input !== undefined || output !== undefined) {
      parts.push(`usage: ${input ?? "?"}/${output ?? "?"} tokens`);
    } else {
      parts.push(`usage=${JSON.stringify(result.usage)}`);
    }
  }
  return parts.length > 0 ? `Meta: ${parts.join(" ")}` : undefined;
}

export function agyResultText(result: AgyWebResult): string {
  const sections: string[] = [];
  if (result.text.trim()) sections.push(result.text.trim());
  if (result.citations.length > 0) {
    const lines = result.citations.map(({ url, title }) => `- ${title ? `${title}: ` : ""}${url}`);
    sections.push(`Sources (cited):\n${lines.join("\n")}`);
  }
  sections.push(`Meta: provider=antigravity account=${result.account}`);
  return sections.join("\n\n");
}

export function webSearchResultText(result: WebSearchResult): string {
  return result.provider === "antigravity" ? agyResultText(result) : resultText(result);
}

export function resultText(result: CodexWebResult & { provider?: "codex" }): string {
  const sections: string[] = [];

  if (result.text.trim()) {
    sections.push(result.text.trim());
  }

  if (result.citations.length > 0) {
    const lines = result.citations.map(
      (citation) => `- ${citation.title ? `${citation.title}: ` : ""}${citation.url}`,
    );
    sections.push(`Sources (cited):\n${lines.join("\n")}`);
  }

  if (result.searches.length > 0) {
    const lines = result.searches.map(formatSearchAction);
    sections.push(`Search actions:\n${lines.join("\n")}`);
  }

  if (result.sources.length > 0) {
    const lines = result.sources.map(
      (source) => `- ${source.title ? `${source.title}: ` : ""}${source.url}`,
    );
    sections.push(`All sources consulted:\n${lines.join("\n")}`);
  }

  if (result.reasoning.length > 0) {
    sections.push(`Reasoning summary:\n${result.reasoning.join("\n\n")}`);
  }

  if (result.otherOutputs.length > 0) {
    const lines = result.otherOutputs.map((item) => JSON.stringify(item));
    sections.push(`Other outputs:\n${lines.join("\n")}`);
  }

  const meta = formatMeta(result);
  if (meta) {
    sections.push(meta);
  }

  return sections.length > 0 ? sections.join("\n\n") : "Web request completed without output.";
}

function renderCall(label: string, value: string, theme: Parameters<NonNullable<ToolDefinition["renderCall"]>>[1]) {
  return new Text(`${theme.fg("toolTitle", theme.bold(`${label} `))}${theme.fg("accent", value)}`, 0, 0);
}

function renderResult(
  result: { content: Array<{ type: string; text?: string }>; details: WebToolDetails },
  theme: Parameters<NonNullable<ToolDefinition["renderResult"]>>[2],
) {
  if ("error" in result.details) {
    return new Text(`${theme.fg("error", "✗ ")}${theme.fg("error", result.details.error)}`, 0, 0);
  }
  const text = result.content.find((item) => item.type === "text")?.text ?? result.details.text;
  return new Text(`${theme.fg("success", "→ ")}${theme.fg("text", text)}`, 0, 0);
}

function createClient(): CodexWebClient {
  return new CodexWebClient();
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default function (pi: ExtensionAPI) {
  const client = createClient();

  const execute = async (
    operation: WebSearchOperation,
    signal: AbortSignal | undefined,
  ): Promise<{ content: [{ type: "text"; text: string }]; details: WebToolDetails; isError?: boolean }> => {
    try {
      const result = await runWebSearch(operation, { codex: client, signal });
      return { content: [{ type: "text", text: webSearchResultText(result) }], details: result };
    } catch (error) {
      const message = `Web search failed: ${safeError(error)}`;
      return { content: [{ type: "text", text: message }], details: { error: message }, isError: true };
    }
  };

  pi.registerTool({
    name: "ai_web_search",
    label: "AI Web Search",
    description:
      "Search the live web through Codex's Responses API web_search tool (falls back to Antigravity grounded search) and return full grounded output.",
    promptSnippet: "ai_web_search: search the live web with Codex web search, falls back to Antigravity",
    promptGuidelines: ["Use ai_web_search for current information and include source URLs in the answer."],
    parameters: aiWebSearchParameters,
    async execute(_toolCallId, params: AiWebSearchParams, signal) {
      return execute(params, signal);
    },
    renderCall(args, theme) {
      return renderCall("ai_web_search", JSON.stringify(args.q), theme);
    },
    renderResult(result, _options, theme) {
      return renderResult(result, theme);
    },
  });
}

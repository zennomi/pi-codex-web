import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const {
  CodexWebClient,
  buildResponsesRequest,
  operationPrompt,
  pruneEmpty,
  responsesEndpoint,
} = await import("../lib/codex-web.ts");
const { default: registerCodexWeb, resultText, agyResultText } = await import("../extensions/codex-web.ts");
const { clearRemoteCliProxyCache } = await import("../lib/cli-proxy-auth.ts");
const { REMOTE, remoteCliProxyFetch } = await import("./fixtures/remote-cli-proxy.mjs");

// Keep the host's remote CLIProxyAPI config from leaking into tests that read process.env.
delete process.env.CLI_PROXY_API_URL;
delete process.env.CLI_PROXY_API_MANAGEMENT_KEY;

function sse(events) {
  return `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
}

function responseFor(events) {
  return new Response(sse(events), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

async function withTempWorkspace(setup, callback) {
  const dir = await mkdtemp(join(tmpdir(), "pi-codex-web-"));
  try {
    const authPath = join(dir, "auth.json");
    const cliProxyDir = join(dir, "cli-proxy");
    if (setup.auth) {
      await writeFile(authPath, `${JSON.stringify(setup.auth, null, 2)}\n`);
    }
    if (setup.cliProxyFiles) {
      const { mkdir } = await import("node:fs/promises");
      await mkdir(cliProxyDir, { recursive: true });
      for (const [name, content] of Object.entries(setup.cliProxyFiles)) {
        const value = typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`;
        await writeFile(join(cliProxyDir, name), value);
      }
    }
    return await callback({ dir, authPath, cliProxyDir: setup.cliProxyFiles ? cliProxyDir : null });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("builds the Responses request with web_search and include web_search_call.action.sources", () => {
  const request = buildResponsesRequest(
    { q: "latest TypeScript release", queries: ["ts 6 changelog"], domains: ["typescriptlang.org"], recency: "7d" },
    "gpt-test",
    "session-test",
  );

  assert.equal(request.model, "gpt-test");
  assert.deepEqual(request.tools, [{ type: "web_search", external_web_access: true }]);
  assert.deepEqual(request.include, ["web_search_call.action.sources"]);
  assert.equal(request.tool_choice, "auto");
  assert.equal(request.stream, true);
  assert.equal(request.prompt_cache_key, "session-test");
  assert.equal(request.input[0].type, "message");
  const prompt = operationPrompt({
    q: "latest TypeScript release",
    queries: ["ts 6 changelog"],
    domains: ["typescriptlang.org"],
    recency: "7d",
  });
  assert.match(prompt, /latest TypeScript release/);
  assert.match(prompt, /ts 6 changelog/);
  assert.match(prompt, /typescriptlang\.org/);
  assert.match(prompt, /7d/);
  assert.equal(
    responsesEndpoint("https://example.test/backend-api/codex/"),
    "https://example.test/backend-api/codex/responses",
  );
});

test("pruneEmpty removes null, undefined, empty strings, arrays, objects, and stripped keys while keeping false and 0", () => {
  assert.deepEqual(
    pruneEmpty(
      {
        a: "",
        b: "   ",
        c: null,
        d: undefined,
        e: [],
        f: {},
        g: { nested: [null, "", {}] },
        h: false,
        i: 0,
        j: "ok",
        encrypted_content: "secret-blob",
      },
      { stripKeys: new Set(["encrypted_content"]) },
    ),
    { h: false, i: 0, j: "ok" },
  );
});

test("parses full structured output: searches, sources, citations, reasoning, otherOutputs, and metadata", async () => {
  await withTempWorkspace(
    {
      auth: {
        auth_mode: "chatgpt",
        tokens: {
          access_token: "access-test",
          refresh_token: "refresh-test",
          account_id: "account-test",
        },
      },
    },
    async ({ authPath }) => {
      const calls = [];
      const client = new CodexWebClient({
        authPath,
        cliProxyDir: null,
        baseUrl: "https://example.test/backend-api/codex",
        model: "gpt-test",
        fetchImpl: async (input, init) => {
          calls.push({ input: String(input), init });
          return responseFor([
            { type: "response.created", response: { id: "resp-test", model: "gpt-test", status: "in_progress" } },
            {
              type: "response.output_item.added",
              item: { id: "ws-1", type: "web_search_call", status: "in_progress" },
            },
            {
              type: "response.output_item.done",
              item: {
                id: "ws-1",
                type: "web_search_call",
                status: "completed",
                action: {
                  type: "search",
                  query: "latest TypeScript release",
                  queries: ["latest TypeScript release", "typescript release notes"],
                  sources: [
                    { type: "url", url: "https://example.com/typescript", title: "TypeScript" },
                    { type: "url", url: "https://example.com/notes" },
                  ],
                },
              },
            },
            {
              type: "response.output_item.done",
              item: {
                id: "rs-1",
                type: "reasoning",
                encrypted_content: "opaque-encrypted-data",
                summary: [{ type: "summary_text", text: "Checked release notes on official site." }],
              },
            },
            {
              type: "response.output_item.done",
              item: {
                id: "other-1",
                type: "custom_note",
                detail: "extra signal",
                emptyField: "",
                nullField: null,
                encrypted_content: "should-not-appear",
              },
            },
            {
              type: "response.output_item.done",
              item: {
                id: "msg-1",
                type: "message",
                content: [
                  {
                    type: "output_text",
                    text: "TypeScript 6 is available.",
                    annotations: [
                      { type: "url_citation", url: "https://example.com/typescript", title: "TypeScript" },
                    ],
                  },
                ],
              },
            },
            {
              type: "response.completed",
              response: {
                id: "resp-test",
                model: "gpt-test",
                status: "completed",
                usage: { input_tokens: 120, output_tokens: 45, total_tokens: 165, empty_detail: null },
                output: [
                  {
                    id: "ws-1",
                    type: "web_search_call",
                    status: "completed",
                    action: {
                      type: "search",
                      query: "latest TypeScript release",
                      queries: ["latest TypeScript release", "typescript release notes"],
                      sources: [
                        { type: "url", url: "https://example.com/typescript", title: "TypeScript" },
                        { type: "url", url: "https://example.com/notes", title: "Release Notes" },
                      ],
                    },
                  },
                ],
              },
            },
          ]);
        },
      });

      const result = await client.run({ q: "latest TypeScript release" });
      const body = JSON.parse(calls[0].init.body);
      const headers = calls[0].init.headers;

      assert.equal(calls[0].input, "https://example.test/backend-api/codex/responses");
      assert.equal(headers.authorization, "Bearer access-test");
      assert.equal(headers["chatgpt-account-id"], "account-test");
      assert.equal(headers.originator, "codex_cli_rs");
      assert.match(headers.session_id, /^[0-9a-f-]{36}$/);
      assert.deepEqual(body.tools, [{ type: "web_search", external_web_access: true }]);
      assert.deepEqual(body.include, ["web_search_call.action.sources"]);

      assert.equal(result.responseId, "resp-test");
      assert.equal(result.model, "gpt-test");
      assert.equal(result.status, "completed");
      assert.equal(result.account, "auth.json");
      assert.deepEqual(result.usage, { input_tokens: 120, output_tokens: 45, total_tokens: 165 });
      assert.equal(result.text, "TypeScript 6 is available.");
      assert.deepEqual(result.citations, [{ url: "https://example.com/typescript", title: "TypeScript" }]);
      assert.deepEqual(result.searches, [
        {
          type: "search",
          query: "latest TypeScript release",
          queries: ["latest TypeScript release", "typescript release notes"],
          status: "completed",
        },
      ]);
      assert.deepEqual(result.sources, [
        { url: "https://example.com/typescript", title: "TypeScript" },
        { url: "https://example.com/notes", title: "Release Notes" },
      ]);
      assert.deepEqual(result.reasoning, ["Checked release notes on official site."]);
      assert.deepEqual(result.otherOutputs, [
        { id: "other-1", type: "custom_note", detail: "extra signal" },
      ]);

      const formatted = resultText(result);
      assert.match(formatted, /TypeScript 6 is available\./);
      assert.match(formatted, /Sources \(cited\):\n- TypeScript: https:\/\/example\.com\/typescript/);
      assert.match(formatted, /Search actions:\n- search: "latest TypeScript release", "typescript release notes" \(completed\)/);
      assert.match(formatted, /All sources consulted:\n- TypeScript: https:\/\/example\.com\/typescript\n- Release Notes: https:\/\/example\.com\/notes/);
      assert.match(formatted, /Reasoning summary:\nChecked release notes on official site\./);
      assert.match(formatted, /Other outputs:\n\{"id":"other-1","type":"custom_note","detail":"extra signal"\}/);
      assert.match(formatted, /Meta: model=gpt-test response=resp-test status=completed account=auth\.json usage: 120\/45 tokens/);
      assert.match(resultText({ ...result, provider: "codex" }), /Meta: provider=codex model=gpt-test /);
      assert.doesNotMatch(formatted, /opaque-encrypted-data|should-not-appear/);
    },
  );
});

test("prefers active CLIProxyAPI codex accounts over auth.json, fails over on 401/403/429 without writing CLIProxyAPI files", async () => {
  const fileA = {
    type: "codex",
    disabled: false,
    email: "a@example.com",
    access_token: "cli-tok-a",
    refresh_token: "cli-ref-a",
    account_id: "cli-acc-a",
  };
  const fileB = {
    type: "codex",
    disabled: false,
    email: "b@example.com",
    access_token: "cli-tok-b",
    refresh_token: "cli-ref-b",
    account_id: "cli-acc-b",
  };
  const fileDisabled = {
    type: "codex",
    disabled: true,
    email: "disabled@example.com",
    access_token: "cli-tok-disabled",
    account_id: "cli-acc-disabled",
  };

  await withTempWorkspace(
    {
      auth: {
        auth_mode: "chatgpt",
        tokens: {
          access_token: "auth-file-token",
          refresh_token: "auth-file-refresh",
          account_id: "auth-file-account",
        },
      },
      cliProxyFiles: {
        "codex-a.json": fileA,
        "codex-b.json": fileB,
        "codex-c-disabled.json": fileDisabled,
      },
    },
    async ({ authPath, cliProxyDir }) => {
      const seenAuth = [];
      const client = new CodexWebClient({
        authPath,
        cliProxyDir,
        baseUrl: "https://example.test/backend-api/codex",
        fetchImpl: async (input, init) => {
          assert.notEqual(String(input), "https://auth.openai.com/oauth/token", "must not refresh CLIProxyAPI tokens");
          seenAuth.push(init.headers.authorization);
          if (seenAuth.length === 1) return new Response("unauthorized", { status: 401 });
          if (seenAuth.length === 2) return new Response("rate limited", { status: 429 });
          return responseFor([{ type: "response.completed", response: { id: "resp-fallback" } }]);
        },
      });

      const result = await client.run({ q: "failover test" });
      assert.deepEqual(seenAuth, [
        "Bearer cli-tok-a",
        "Bearer cli-tok-b",
        "Bearer auth-file-token",
      ]);
      assert.equal(result.account, "auth.json");
      assert.equal(result.responseId, "resp-fallback");

      // Verify CLIProxyAPI files were never modified.
      assert.deepEqual(JSON.parse(await readFile(join(cliProxyDir, "codex-a.json"), "utf8")), fileA);
      assert.deepEqual(JSON.parse(await readFile(join(cliProxyDir, "codex-b.json"), "utf8")), fileB);
    },
  );
});

test("uses first active CLIProxyAPI codex account directly when it succeeds", async () => {
  await withTempWorkspace(
    {
      auth: {
        auth_mode: "chatgpt",
        tokens: { access_token: "auth-tok", account_id: "auth-acc" },
      },
      cliProxyFiles: {
        "codex-active.json": {
          type: "codex",
          disabled: false,
          email: "active@example.com",
          access_token: "cli-active-tok",
          account_id: "cli-active-acc",
        },
      },
    },
    async ({ authPath, cliProxyDir }) => {
      const seen = [];
      const client = new CodexWebClient({
        authPath,
        cliProxyDir,
        baseUrl: "https://example.test/backend-api/codex",
        fetchImpl: async (_input, init) => {
          seen.push(init.headers.authorization);
          return responseFor([{ type: "response.completed", response: { id: "resp-cli" } }]);
        },
      });

      const result = await client.run({ q: "hello" });
      assert.deepEqual(seen, ["Bearer cli-active-tok"]);
      assert.equal(result.account, "active@example.com");
    },
  );
});

test("retries the same account with include: [] on HTTP 400 mentioning include and remembers it", async () => {
  await withTempWorkspace(
    {
      cliProxyFiles: {
        "codex-a.json": {
          type: "codex",
          disabled: false,
          email: "a@example.com",
          access_token: "tok-a",
          account_id: "acc-a",
        },
      },
    },
    async ({ authPath, cliProxyDir }) => {
      const includes = [];
      const client = new CodexWebClient({
        authPath,
        cliProxyDir,
        baseUrl: "https://example.test/backend-api/codex",
        fetchImpl: async (_input, init) => {
          const body = JSON.parse(init.body);
          includes.push(body.include);
          if (includes.length === 1) {
            return new Response("Unsupported include value: web_search_call.action.sources", { status: 400 });
          }
          return responseFor([{ type: "response.completed", response: { id: "resp-ok" } }]);
        },
      });

      await client.run({ q: "first" });
      await client.run({ q: "second" });
      assert.deepEqual(includes, [
        ["web_search_call.action.sources"],
        [],
        [],
      ]);
    },
  );
});

test("refreshes auth.json once after a 401 and retries the Responses request when CLIProxyAPI is disabled", async () => {
  await withTempWorkspace(
    {
      auth: {
        auth_mode: "chatgpt",
        tokens: {
          access_token: "old-access",
          refresh_token: "old-refresh",
          account_id: "account-test",
        },
      },
    },
    async ({ authPath }) => {
      const calls = [];
      const client = new CodexWebClient({
        authPath,
        cliProxyDir: null,
        baseUrl: "https://example.test/backend-api/codex",
        fetchImpl: async (input, init) => {
          calls.push({ input: String(input), init });
          if (String(input) === "https://auth.openai.com/oauth/token") {
            return new Response(
              JSON.stringify({
                access_token: "new-access",
                refresh_token: "new-refresh",
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (calls.length === 1) return new Response("expired", { status: 401 });
          return responseFor([{ type: "response.completed", response: { id: "resp-retried" } }]);
        },
      });

      const result = await client.run({ q: "refresh test" });
      const persisted = JSON.parse(await readFile(authPath, "utf8"));

      assert.equal(calls.length, 3);
      assert.equal(calls[0].init.headers.authorization, "Bearer old-access");
      assert.equal(calls[2].init.headers.authorization, "Bearer new-access");
      assert.equal(calls[1].init.body.includes("old-refresh"), true);
      assert.equal(persisted.tokens.access_token, "new-access");
      assert.equal(persisted.tokens.refresh_token, "new-refresh");
      assert.equal(result.responseId, "resp-retried");
    },
  );
});

test("reports combined error when no credentials exist or all accounts fail without leaking tokens", async () => {
  await withTempWorkspace({}, async ({ authPath }) => {
    const client = new CodexWebClient({
      authPath,
      cliProxyDir: null,
      fetchImpl: async () => assert.fail("unexpected request"),
    });
    await assert.rejects(
      client.run({ q: "test" }),
      /No usable credentials \(cli-proxy: 0 active; auth\.json: ENOENT\)/,
    );
  });

  await withTempWorkspace(
    {
      cliProxyFiles: {
        "codex-a.json": {
          type: "codex",
          disabled: false,
          email: "a@example.com",
          access_token: "super-secret-token-a",
          account_id: "acc-a",
        },
        "codex-b.json": {
          type: "codex",
          disabled: false,
          email: "b@example.com",
          access_token: "super-secret-token-b",
          account_id: "acc-b",
        },
      },
    },
    async ({ authPath, cliProxyDir }) => {
      const client = new CodexWebClient({
        authPath,
        cliProxyDir,
        baseUrl: "https://example.test/backend-api/codex",
        fetchImpl: async () => new Response("denied", { status: 403 }),
      });
      await assert.rejects(
        client.run({ q: "test" }),
        (error) =>
          /a@example\.com: HTTP 403/.test(error.message) &&
          /b@example\.com: HTTP 403/.test(error.message) &&
          !error.message.includes("super-secret-token"),
      );
    },
  );
});

test("extension registers only ai_web_search (no open or find_in_page)", () => {
  const tools = [];
  registerCodexWeb({ registerTool: (tool) => tools.push(tool) });
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["ai_web_search"],
  );
});

test("agyResultText renders summary, cited sources, and provider metadata", () => {
  assert.equal(
    agyResultText({ text: "Summary.", citations: [{ url: "https://a.test/", title: "A" }, { url: "https://b.test/" }], account: "agy@example.com" }),
    "Summary.\n\nSources (cited):\n- A: https://a.test/\n- https://b.test/\n\nMeta: provider=antigravity account=agy@example.com",
  );
});

test("ai_web_search tool falls back to Antigravity when every Codex account fails", async (t) => {
  const keys = ["CLI_PROXY_API_AUTH_DIR", "CODEX_WEB_AUTH_PATH", "CODEX_WEB_BASE_URL", "AGY_WEB_ACCESS_TOKEN", "AGY_WEB_PROJECT"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  await withTempWorkspace(
    {
      cliProxyFiles: {
        "antigravity-a.json": {
          type: "antigravity",
          email: "agy@example.com",
          access_token: "agy-secret-token",
          project_id: "agy-proj",
        },
        "codex-a.json": {
          type: "codex",
          email: "codex@example.com",
          access_token: "codex-secret-token",
          account_id: "acc-a",
        },
      },
    },
    async ({ authPath, cliProxyDir }) => {
      process.env.CLI_PROXY_API_AUTH_DIR = cliProxyDir;
      process.env.CODEX_WEB_AUTH_PATH = authPath;
      delete process.env.CODEX_WEB_BASE_URL;
      delete process.env.AGY_WEB_ACCESS_TOKEN;
      delete process.env.AGY_WEB_PROJECT;

      const requested = [];
      const fetchMock = t.mock.method(globalThis, "fetch", async (url, init) => {
        requested.push(String(url));
        if (String(url).includes("chatgpt.com")) return new Response("denied", { status: 403 });
        const body = JSON.parse(init.body);
        assert.equal(body.request.contents[0].parts[0].text, "site:nodejs.org latest node");
        return Response.json({
          response: {
            candidates: [{
              finishReason: "STOP",
              content: { parts: [{ text: "Node 30 released." }] },
              groundingMetadata: { groundingChunks: [{ web: { uri: "https://nodejs.org/en/blog", title: "Blog" } }] },
            }],
          },
        });
      });
      try {
        const tools = [];
        registerCodexWeb({ registerTool: (tool) => tools.push(tool) });
        const result = await tools[0].execute("call", { q: "latest node", domains: ["nodejs.org"] });
        assert.equal(result.isError, undefined);
        assert.equal(result.details.provider, "antigravity");
        assert.match(result.content[0].text, /^Node 30 released\./);
        assert.match(result.content[0].text, /Meta: provider=antigravity account=agy@example\.com$/);
        assert.equal(requested.length, 2);
        assert.match(requested[0], /chatgpt\.com/);
        assert.match(requested[1], /cloudcode-pa\.googleapis\.com/);
      } finally {
        fetchMock.mock.restore();
      }
    },
  );
});

test("uses remote CLIProxyAPI codex accounts and reloads a rotated token once after HTTP 401", async () => {
  clearRemoteCliProxyCache();
  const fake = remoteCliProxyFetch({
    files: {
      "codex-a.json": { type: "codex", email: "remote@example.com", access_token: "remote-old", account_id: "remote-acc" },
    },
    upstream: async (_url, init) => {
      if (init.headers.authorization === "Bearer remote-old") {
        fake.files["codex-a.json"].access_token = "remote-new";
        return new Response("expired", { status: 401 });
      }
      return responseFor([{ type: "response.completed", response: { id: "resp-remote" } }]);
    },
  });
  const client = new CodexWebClient({
    authPath: join(tmpdir(), "pi-codex-web-missing-auth.json"),
    env: {
      CLI_PROXY_API_URL: `${REMOTE.baseUrl}/management.html#/`,
      CLI_PROXY_API_MANAGEMENT_KEY: REMOTE.managementKey,
      CLI_PROXY_API_AUTH_DIR: "",
    },
    baseUrl: "https://example.test/backend-api/codex",
    fetchImpl: fake.fetchImpl,
  });

  const result = await client.run({ q: "remote test" });
  assert.equal(result.account, "remote@example.com");
  assert.equal(result.responseId, "resp-remote");
  assert.deepEqual(fake.calls.upstream.map(({ init }) => init.headers.authorization), ["Bearer remote-old", "Bearer remote-new"]);
  assert.equal(fake.calls.upstream[1].init.headers["chatgpt-account-id"], "remote-acc");
  assert.equal(fake.calls.list, 2);
  assert.ok(!fake.calls.upstream.some(({ url }) => url.includes("auth.openai.com")), "must not refresh remote tokens");
});

test("reports remote CLIProxyAPI management errors without leaking the key", async () => {
  clearRemoteCliProxyCache();
  const fake = remoteCliProxyFetch({ managementKey: "mgt-other-key" });
  const client = new CodexWebClient({
    authPath: join(tmpdir(), "pi-codex-web-missing-auth.json"),
    cliProxyRemote: REMOTE,
    fetchImpl: fake.fetchImpl,
  });
  await assert.rejects(client.run({ q: "remote test" }), (error) => {
    assert.match(error.message, /No usable credentials \(cli-proxy remote: CLIProxyAPI management request failed \(HTTP 401\); auth\.json: /);
    assert.doesNotMatch(error.message, /mgt-/);
    return true;
  });
});

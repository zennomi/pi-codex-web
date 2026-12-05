import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agyPrompt, searchAgyWeb } from "../lib/agy-web.ts";
import { clearRemoteCliProxyCache } from "../lib/cli-proxy-auth.ts";
import { REMOTE, remoteCliProxyFetch } from "./fixtures/remote-cli-proxy.mjs";

const env = {
  AGY_WEB_ACCESS_TOKEN: "test-token",
  AGY_WEB_PROJECT: "test-project",
  CLI_PROXY_API_AUTH_DIR: "",
};
const input = { query: "latest release" };
const url = "https://example.org/releases";
const source = { web: { uri: url, title: "Releases" } };
const candidates = [{
  finishReason: "STOP",
  content: { parts: [{ thought: true, text: "private" }, { text: "Release " }, { text: "notes." }] },
  groundingMetadata: { groundingChunks: [source, source, { web: { uri: "file:///etc/hosts" } }, null] },
}];

async function withCliProxyDir(files, callback) {
  const dir = await mkdtemp(join(tmpdir(), "pi-agy-web-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      await writeFile(join(dir, name), `${JSON.stringify(content, null, 2)}\n`);
    }
    return await callback(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("sends one authenticated web_search request and extracts only grounded sources", async () => {
  let calls = 0;
  const result = await searchAgyWeb({ ...input, domains: ["example.org"] }, {
    env,
    fetchImpl: async (endpoint, init) => {
      calls++;
      assert.equal(endpoint, "https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent");
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      assert.equal(init.headers.authorization, "Bearer test-token");
      assert.match(init.headers["user-agent"], /^antigravity\/hub\/\d+\.\d+\.\d+ \(aidev_client; /);
      const body = JSON.parse(init.body);
      assert.equal(body.project, env.AGY_WEB_PROJECT);
      assert.equal(body.model, "gemini-3.8-flash-high");
      assert.equal(body.requestType, "web_search");
      assert.deepEqual(body.request.tools, [{ googleSearch: {} }]);
      assert.equal(body.request.contents[0].parts[0].text, "site:example.org latest release");
      return Response.json({ response: { candidates } });
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, { text: "Release notes.", citations: [{ url, title: "Releases" }], account: "env" });
});

test("supports explicit model and grounding-tool selection, and sources without summary text", async () => {
  const result = await searchAgyWeb(input, {
    env: { ...env, AGY_WEB_MODEL: "test-model", AGY_WEB_GROUNDING_TOOL: "enterpriseWebSearch", AGY_WEB_USER_AGENT: "antigravity/hub/9.9.9 (test)" },
    fetchImpl: async (_url, init) => {
      assert.equal(init.headers["user-agent"], "antigravity/hub/9.9.9 (test)");
      const body = JSON.parse(init.body);
      assert.equal(body.model, "test-model");
      assert.deepEqual(body.request.tools, [{ enterpriseWebSearch: {} }]);
      assert.equal(body.request.contents[0].parts[0].text, input.query);
      return Response.json({ candidates: [{ groundingMetadata: { groundingChunks: [source] } }] });
    },
  });
  assert.equal(result.text, "");
  assert.equal(result.citations[0].url, url);
});

test("prefers active CLIProxyAPI antigravity accounts, uses model/endpoint hints, and fails over on 403", async () => {
  await withCliProxyDir(
    {
      "antigravity-a.json": {
        type: "antigravity",
        disabled: false,
        email: "first@example.com",
        access_token: "agy-tok-a",
        project_id: "proj-a",
        antigravity_capability_hints: {
          endpoint: "https://autopush-cloudcode-pa.googleapis.com",
          web_search_model_ids: ["gemini-3.5-flash-lite"],
        },
      },
      "antigravity-b.json": {
        type: "antigravity",
        disabled: false,
        email: "second@example.com",
        access_token: "agy-tok-b",
        project_id: "proj-b",
        antigravity_capability_hints: {
          endpoint: "https://evil.example.com",
          web_search_model_ids: ["gemini-3.5-flash-lite"],
        },
      },
      "antigravity-disabled.json": {
        type: "antigravity",
        disabled: true,
        email: "disabled@example.com",
        access_token: "agy-tok-disabled",
        project_id: "proj-disabled",
      },
    },
    async (dir) => {
      const requests = [];
      const result = await searchAgyWeb(input, {
        env: { ...env, CLI_PROXY_API_AUTH_DIR: dir },
        fetchImpl: async (endpoint, init) => {
          requests.push({ endpoint: String(endpoint), auth: init.headers.authorization, body: JSON.parse(init.body) });
          if (requests.length === 1) return new Response("forbidden body", { status: 403 });
          return Response.json({ response: { candidates } });
        },
      });

      assert.equal(requests.length, 2);
      assert.equal(requests[0].endpoint, "https://autopush-cloudcode-pa.googleapis.com/v1internal:generateContent");
      assert.equal(requests[0].auth, "Bearer agy-tok-a");
      assert.equal(requests[0].body.project, "proj-a");
      assert.equal(requests[0].body.model, "gemini-3.5-flash-lite");

      // Non-googleapis.com endpoint hint falls back to default endpoint.
      assert.equal(requests[1].endpoint, "https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent");
      assert.equal(requests[1].auth, "Bearer agy-tok-b");
      assert.equal(requests[1].body.project, "proj-b");
      assert.equal(requests[1].body.model, "gemini-3.5-flash-lite");

      assert.equal(result.account, "second@example.com");
      assert.equal(result.text, "Release notes.");
    },
  );
});

test("does not pass off ungrounded text, search suggestions, or blocked candidates as results", async () => {
  for (const payload of [
    { candidates: [{ content: { parts: [{ text: "invented https://example.com" }] } }] },
    { candidates: [{ groundingMetadata: { webSearchQueries: ["just a query"] } }] },
    { candidates: [{ ...candidates[0], finishReason: "SAFETY" }] },
    {},
  ]) {
    await assert.rejects(searchAgyWeb(input, { env, fetchImpl: async () => Response.json(payload) }), /no (grounded web sources|search candidates)/);
  }
});

test("rejects missing credentials/project, empty query and unsupported tool before sending", async () => {
  const fetchImpl = () => assert.fail("unexpected request");
  for (const [args, config, error] of [
    [input, { CLI_PROXY_API_AUTH_DIR: "" }, /AGY_WEB_ACCESS_TOKEN/],
    [input, { AGY_WEB_ACCESS_TOKEN: "test", CLI_PROXY_API_AUTH_DIR: "" }, /AGY_WEB_PROJECT/],
    [{ query: " " }, env, /non-empty query/],
    [input, { ...env, AGY_WEB_GROUNDING_TOOL: "bad" }, /AGY_WEB_GROUNDING_TOOL/],
  ]) {
    await assert.rejects(searchAgyWeb(args, { env: config, fetchImpl }), error);
  }
});

test("reports HTTP failure without exposing raw response data or silently retrying", async () => {
  let calls = 0;
  await assert.rejects(searchAgyWeb(input, { env, fetchImpl: async () => {
    calls++;
    return new Response("private response", { status: 401 });
  } }), (error) => /HTTP 401/.test(error.message) && !error.message.includes("private response"));
  assert.equal(calls, 1);
});

test("reports invalid JSON without leaking the response body", async () => {
  await assert.rejects(searchAgyWeb(input, { env, fetchImpl: async () => new Response("sensitive") }), {
    message: "Antigravity returned invalid JSON.",
  });
});

test("propagates caller cancellation to fetch", async () => {
  const controller = new AbortController();
  await assert.rejects(searchAgyWeb(input, { env, signal: controller.signal, fetchImpl: async (_url, init) => {
    controller.abort();
    init.signal.throwIfAborted();
    assert.fail("expected abort");
  } }), { name: "AbortError" });
});

test("agyPrompt folds domains, related queries, and recency into the search text", () => {
  assert.equal(agyPrompt({ query: " latest release " }), "latest release");
  assert.equal(agyPrompt({ query: "latest release", domains: ["example.org"] }), "site:example.org latest release");
  assert.equal(
    agyPrompt({
      query: "latest release",
      domains: ["a.org", " ", "b.org"],
      queries: ["changelog", ""],
      recency: "7d",
    }),
    "(site:a.org OR site:b.org) latest release\nAlso search these related queries: changelog.\nPrefer results from the last 7d.",
  );
});

test("sends the composed prompt for multi-domain, related-query, and recency input", async () => {
  await searchAgyWeb({ query: "node", domains: ["nodejs.org", "github.com"], queries: ["lts"], recency: "24h" }, {
    env,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(
        body.request.contents[0].parts[0].text,
        "(site:nodejs.org OR site:github.com) node\nAlso search these related queries: lts.\nPrefer results from the last 24h.",
      );
      return Response.json({ candidates });
    },
  });
});

test("uses remote CLIProxyAPI antigravity accounts and reloads a rotated token after HTTP 401", async () => {
  clearRemoteCliProxyCache();
  const fake = remoteCliProxyFetch({
    files: {
      "antigravity-a.json": {
        type: "antigravity",
        email: "remote-agy@example.com",
        access_token: "agy-old",
        project_id: "remote-proj",
        antigravity_capability_hints: { web_search_model_ids: ["gemini-remote"] },
      },
    },
    upstream: async (_url, init) => {
      if (init.headers.authorization === "Bearer agy-old") {
        fake.files["antigravity-a.json"].access_token = "agy-new";
        return new Response("expired", { status: 401 });
      }
      return Response.json({ response: { candidates } });
    },
  });

  const result = await searchAgyWeb(input, {
    env: { CLI_PROXY_API_AUTH_DIR: "", CLI_PROXY_API_URL: REMOTE.baseUrl, CLI_PROXY_API_MANAGEMENT_KEY: REMOTE.managementKey },
    fetchImpl: fake.fetchImpl,
  });
  assert.equal(result.account, "remote-agy@example.com");
  assert.equal(result.text, "Release notes.");
  assert.deepEqual(fake.calls.upstream.map(({ init }) => init.headers.authorization), ["Bearer agy-old", "Bearer agy-new"]);
  const body = JSON.parse(fake.calls.upstream[1].init.body);
  assert.equal(body.project, "remote-proj");
  assert.equal(body.model, "gemini-remote");
});

test("remote CLIProxyAPI without antigravity accounts or with a failing management API reports why", async () => {
  clearRemoteCliProxyCache();
  const empty = remoteCliProxyFetch({ files: { "codex-a.json": { type: "codex", access_token: "t", account_id: "a" } } });
  await assert.rejects(
    searchAgyWeb(input, { env: { CLI_PROXY_API_AUTH_DIR: "" }, cliProxyRemote: REMOTE, fetchImpl: empty.fetchImpl }),
    /antigravity account to the remote CLIProxyAPI/,
  );

  clearRemoteCliProxyCache();
  const denied = remoteCliProxyFetch({ managementKey: "mgt-other" });
  await assert.rejects(
    searchAgyWeb(input, { env: { CLI_PROXY_API_AUTH_DIR: "" }, cliProxyRemote: REMOTE, fetchImpl: denied.fetchImpl }),
    (error) => {
      assert.match(error.message, /management request failed \(HTTP 401\)/);
      assert.doesNotMatch(error.message, /mgt-/);
      return true;
    },
  );

  // Env fallback still works when the remote management API fails.
  clearRemoteCliProxyCache();
  const fallback = remoteCliProxyFetch({ managementKey: "mgt-other", upstream: async () => Response.json({ response: { candidates } }) });
  const result = await searchAgyWeb(input, { env, cliProxyRemote: REMOTE, fetchImpl: fallback.fetchImpl });
  assert.equal(result.account, "env");
});

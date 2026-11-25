import assert from "node:assert/strict";
import test from "node:test";
import { isEmptyCodexResult, runWebSearch } from "../lib/web-search.ts";

const operation = { q: "latest node", queries: ["node lts"], domains: ["nodejs.org"], recency: "7d" };
const codexResult = {
  text: "Node 30 is out.",
  citations: [{ url: "https://nodejs.org/en/blog" }],
  searches: [],
  sources: [],
  reasoning: [],
  otherOutputs: [],
  account: "codex@example.com",
};
const emptyCodexResult = { ...codexResult, text: " ", citations: [] };
const agyResult = { text: "Node 30 released.", citations: [{ url: "https://nodejs.org/" }], account: "agy@example.com" };

function fakeCodex(behavior) {
  const calls = [];
  return {
    calls,
    async run(op, signal) {
      calls.push({ op, signal });
      return behavior(op, signal);
    },
  };
}

function fakeAgy(behavior) {
  const calls = [];
  const fn = async (input, options) => {
    calls.push({ input, options });
    return behavior(input, options);
  };
  fn.calls = calls;
  return fn;
}

test("isEmptyCodexResult detects results without text, citations, or sources", () => {
  assert.equal(isEmptyCodexResult(emptyCodexResult), true);
  assert.equal(isEmptyCodexResult(codexResult), false);
  assert.equal(isEmptyCodexResult({ ...emptyCodexResult, sources: [{ url: "https://x.test" }] }), false);
});

test("returns Codex results without calling Antigravity", async () => {
  const codex = fakeCodex(() => codexResult);
  const agySearch = fakeAgy(() => assert.fail("unexpected Antigravity call"));
  const result = await runWebSearch(operation, { codex, agySearch });
  assert.equal(result.provider, "codex");
  assert.equal(result.text, codexResult.text);
  assert.equal(codex.calls.length, 1);
  assert.equal(agySearch.calls.length, 0);
});

test("falls back to Antigravity with mapped params when Codex fails", async () => {
  for (const message of [
    "Codex web request failed across all accounts (a@example.com: HTTP 429)",
    "No usable credentials (cli-proxy: 0 active; auth.json: ENOENT)",
    "Codex web request failed with HTTP 500",
  ]) {
    const codex = fakeCodex(() => {
      throw new Error(message);
    });
    const agySearch = fakeAgy(() => agyResult);
    const signal = new AbortController().signal;
    const result = await runWebSearch(operation, { codex, agySearch, signal });
    assert.equal(result.provider, "antigravity");
    assert.equal(result.account, "agy@example.com");
    assert.deepEqual(agySearch.calls[0].input, {
      query: "latest node",
      queries: ["node lts"],
      domains: ["nodejs.org"],
      recency: "7d",
    });
    assert.equal(agySearch.calls[0].options.signal, signal);
  }
});

test("falls back to Antigravity when Codex returns an empty result", async () => {
  const agySearch = fakeAgy(() => agyResult);
  const result = await runWebSearch({ q: "x" }, { codex: fakeCodex(() => emptyCodexResult), agySearch });
  assert.equal(result.provider, "antigravity");
  assert.equal(agySearch.calls.length, 1);
});

test("reports both failures when Codex and Antigravity fail, without leaking tokens", async () => {
  const codex = fakeCodex(() => {
    throw new Error("Codex web request failed across all accounts (a@example.com: HTTP 403)");
  });
  const agySearch = fakeAgy(() => {
    throw new Error("Antigravity web search failed (HTTP 401).");
  });
  await assert.rejects(
    runWebSearch(operation, { codex, agySearch }),
    (error) =>
      /^Codex: .*HTTP 403.*; Antigravity fallback: .*HTTP 401/.test(error.message) &&
      !error.message.includes("secret"),
  );
});

test("does not fall back when the caller aborts", async () => {
  const controller = new AbortController();
  const codex = fakeCodex(() => {
    controller.abort();
    controller.signal.throwIfAborted();
  });
  const agySearch = fakeAgy(() => assert.fail("unexpected Antigravity call"));
  await assert.rejects(runWebSearch(operation, { codex, agySearch, signal: controller.signal }), { name: "AbortError" });
  assert.equal(agySearch.calls.length, 0);
});

test("rethrows abort raised during the Antigravity fallback", async () => {
  const controller = new AbortController();
  const codex = fakeCodex(() => {
    throw new Error("HTTP 500");
  });
  const agySearch = fakeAgy(() => {
    controller.abort();
    controller.signal.throwIfAborted();
  });
  await assert.rejects(runWebSearch(operation, { codex, agySearch, signal: controller.signal }), { name: "AbortError" });
});

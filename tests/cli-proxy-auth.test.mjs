import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  cliProxyAuthDir,
  hasActiveCliProxyAccount,
  loadCliProxyAccounts,
} from "../lib/cli-proxy-auth.ts";

async function withTempDir(files, callback) {
  const dir = await mkdtemp(join(tmpdir(), "pi-cli-proxy-auth-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      const value = typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`;
      await writeFile(join(dir, name), value);
    }
    return await callback(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("filters disabled, expired, wrong type, incomplete, lock, and broken files; sorts deterministically", async () => {
  const now = Date.parse("2026-11-25T12:00:00Z");
  await withTempDir(
    {
      "codex-z.json": {
        type: "codex",
        disabled: false,
        email: "z@example.com",
        access_token: "tok-z",
        account_id: "acc-z",
        expired: "2026-11-25T13:00:00Z",
      },
      "codex-a.json": {
        type: "codex",
        access_token: "tok-a",
        account_id: "acc-a",
      },
      "codex-disabled.json": {
        type: "codex",
        disabled: true,
        email: "disabled@example.com",
        access_token: "tok-disabled",
        account_id: "acc-disabled",
        expired: "2026-12-01T00:00:00Z",
      },
      "codex-expired-past.json": {
        type: "codex",
        disabled: false,
        access_token: "tok-past",
        account_id: "acc-past",
        expired: "2026-11-25T11:59:00Z",
      },
      "codex-expiring-soon.json": {
        type: "codex",
        disabled: false,
        access_token: "tok-soon",
        account_id: "acc-soon",
        expired: "2026-11-25T12:00:30Z",
      },
      "codex-missing-account.json": {
        type: "codex",
        disabled: false,
        access_token: "tok-no-acc",
      },
      "codex-missing-token.json": {
        type: "codex",
        disabled: false,
        account_id: "acc-no-tok",
      },
      "codex-a.json.lock": "",
      "codex-broken.json": "{not valid json",
      "codex-array.json": "[]",
      ".hidden-codex.json": {
        type: "codex",
        access_token: "tok-hidden",
        account_id: "acc-hidden",
      },
      "antigravity-b.json": {
        type: "antigravity",
        disabled: false,
        email: "agy-b@example.com",
        access_token: "agy-tok-b",
        project_id: "proj-b",
        expired: "2026-11-25T13:00:00Z",
        antigravity_capability_hints: {
          endpoint: "https://daily-cloudcode-pa.googleapis.com",
          web_search_model_ids: ["gemini-3.5-flash-lite"],
        },
      },
      "antigravity-no-project.json": {
        type: "antigravity",
        disabled: false,
        access_token: "agy-tok-no-proj",
      },
      "claude-active.json": {
        type: "claude",
        disabled: false,
        access_token: "claude-tok",
      },
    },
    async (dir) => {
      const codex = await loadCliProxyAccounts("codex", { dir, now });
      assert.deepEqual(
        codex.map(({ label, accessToken, accountId }) => ({ label, accessToken, accountId })),
        [
          { label: "codex-a.json", accessToken: "tok-a", accountId: "acc-a" },
          { label: "z@example.com", accessToken: "tok-z", accountId: "acc-z" },
        ],
      );
      assert.equal(hasActiveCliProxyAccount("codex", { dir, now }), true);

      const agy = await loadCliProxyAccounts("antigravity", { dir, now });
      assert.deepEqual(
        agy.map(({ label, accessToken, projectId, endpoint, webSearchModels }) => ({
          label,
          accessToken,
          projectId,
          endpoint,
          webSearchModels,
        })),
        [
          {
            label: "agy-b@example.com",
            accessToken: "agy-tok-b",
            projectId: "proj-b",
            endpoint: "https://daily-cloudcode-pa.googleapis.com",
            webSearchModels: ["gemini-3.5-flash-lite"],
          },
        ],
      );
      assert.equal(hasActiveCliProxyAccount("antigravity", { dir, now }), true);
    },
  );
});

test("empty CLI_PROXY_API_AUTH_DIR disables loading and missing directory returns empty", async () => {
  assert.equal(cliProxyAuthDir({ CLI_PROXY_API_AUTH_DIR: "" }), undefined);
  assert.equal(cliProxyAuthDir({ CLI_PROXY_API_AUTH_DIR: "   " }), undefined);

  assert.deepEqual(await loadCliProxyAccounts("codex", { env: { CLI_PROXY_API_AUTH_DIR: "" } }), []);
  assert.equal(hasActiveCliProxyAccount("antigravity", { env: { CLI_PROXY_API_AUTH_DIR: "" } }), false);

  const missingDir = join(tmpdir(), "pi-cli-proxy-auth-does-not-exist-xyz");
  assert.deepEqual(await loadCliProxyAccounts("codex", { dir: missingDir }), []);
  assert.equal(hasActiveCliProxyAccount("codex", { dir: missingDir }), false);
});

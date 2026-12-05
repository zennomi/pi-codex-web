import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  clearRemoteCliProxyCache,
  cliProxyAuthDir,
  cliProxyRemoteConfig,
  hasActiveCliProxyAccount,
  invalidateRemoteCliProxyCache,
  loadCliProxyAccounts,
  normalizeCliProxyUrl,
  reloadRemoteCliProxyAccount,
} from "../lib/cli-proxy-auth.ts";
import { REMOTE, remoteCliProxyFetch } from "./fixtures/remote-cli-proxy.mjs";

// Keep the host's remote CLIProxyAPI config from leaking into local-directory tests.
delete process.env.CLI_PROXY_API_URL;
delete process.env.CLI_PROXY_API_MANAGEMENT_KEY;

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

test("normalizes remote CLIProxyAPI URLs and requires both URL and management key", () => {
  for (const raw of [
    "http://52.0.0.1:8173",
    "http://52.0.0.1:8173/",
    " http://52.0.0.1:8173/management.html#/ ",
    "http://52.0.0.1:8173/management.html?x=1#/auth",
    "http://52.0.0.1:8173/v0/management/",
  ]) {
    assert.equal(normalizeCliProxyUrl(raw), "http://52.0.0.1:8173");
  }
  assert.equal(normalizeCliProxyUrl("https://host.test/cpa/management.html"), "https://host.test/cpa");
  assert.throws(() => normalizeCliProxyUrl("ftp://host.test"), /http\(s\) URL/);
  assert.throws(() => normalizeCliProxyUrl("not a url"), /http\(s\) URL/);

  assert.equal(cliProxyRemoteConfig({}), undefined);
  assert.equal(cliProxyRemoteConfig({ CLI_PROXY_API_URL: "http://h.test" }), undefined);
  assert.equal(cliProxyRemoteConfig({ CLI_PROXY_API_URL: " ", CLI_PROXY_API_MANAGEMENT_KEY: "k" }), undefined);
  assert.deepEqual(
    cliProxyRemoteConfig({ CLI_PROXY_API_URL: "http://h.test/management.html#/", CLI_PROXY_API_MANAGEMENT_KEY: " k " }),
    { baseUrl: "http://h.test", managementKey: "k" },
  );
});

test("loads remote accounts: filters type/disabled/unavailable, skips failed downloads and expired tokens", async () => {
  clearRemoteCliProxyCache();
  const now = Date.parse("2026-11-25T12:00:00Z");
  const fake = remoteCliProxyFetch({
    files: {
      "codex-b.json": { type: "codex", email: "b@example.com", access_token: "tok-b", account_id: "acc-b", expired: "2026-11-26T00:00:00Z" },
      "codex-a.json": { type: "codex", access_token: "tok-a", account_id: "acc-a" },
      "codex-disabled.json": { type: "codex", access_token: "tok-d", account_id: "acc-d" },
      "codex-unavailable.json": { type: "codex", access_token: "tok-u", account_id: "acc-u" },
      "codex-broken.json": { type: "codex", access_token: "tok-x", account_id: "acc-x" },
      "codex-expired.json": { type: "codex", access_token: "tok-e", account_id: "acc-e", expired: "2026-11-25T11:00:00Z" },
      "claude.json": { type: "claude", access_token: "tok-c" },
      "agy.json": { type: "antigravity", email: "agy@example.com", access_token: "tok-g", project_id: "proj-g" },
    },
    entries: [
      { name: "codex-b.json", type: "codex" },
      { name: "codex-a.json", provider: "codex" },
      { name: "codex-disabled.json", type: "codex", disabled: true },
      { name: "codex-unavailable.json", type: "codex", unavailable: true },
      { name: "codex-broken.json", type: "codex" },
      { name: "codex-expired.json", type: "codex" },
      { name: "claude.json", type: "claude" },
      { name: "agy.json", type: "antigravity" },
      { type: "codex" },
      "garbage",
    ],
    failDownloads: ["codex-broken.json"],
  });

  const accounts = await loadCliProxyAccounts("codex", { remote: REMOTE, fetchImpl: fake.fetchImpl, now });
  assert.deepEqual(
    accounts.map(({ source, label, fileName, accessToken, accountId }) => ({ source, label, fileName, accessToken, accountId })),
    [
      { source: "remote", label: "codex-a.json", fileName: "codex-a.json", accessToken: "tok-a", accountId: "acc-a" },
      { source: "remote", label: "b@example.com", fileName: "codex-b.json", accessToken: "tok-b", accountId: "acc-b" },
    ],
  );
  assert.equal(accounts[0].filePath, `${REMOTE.baseUrl}/v0/management/auth-files/download?name=codex-a.json`);
  assert.equal(accounts[1].expiresAt, Date.parse("2026-11-26T00:00:00Z"));
  assert.deepEqual([...fake.calls.downloads].sort(), ["codex-a.json", "codex-b.json", "codex-broken.json", "codex-expired.json"]);
  for (const init of fake.calls.inits) {
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.authorization, `Bearer ${REMOTE.managementKey}`);
  }

  const agy = await loadCliProxyAccounts("antigravity", { remote: REMOTE, fetchImpl: fake.fetchImpl, now });
  assert.deepEqual(agy.map(({ label, projectId }) => ({ label, projectId })), [{ label: "agy@example.com", projectId: "proj-g" }]);
});

test("remote management failures throw without leaking the management key", async () => {
  clearRemoteCliProxyCache();
  const wrongKey = { ...REMOTE, managementKey: "mgt-wrong-key" };
  const fake = remoteCliProxyFetch();
  await assert.rejects(loadCliProxyAccounts("codex", { remote: wrongKey, fetchImpl: fake.fetchImpl }), (error) => {
    assert.match(error.message, /CLIProxyAPI management request failed \(HTTP 401\)/);
    assert.doesNotMatch(error.message, /mgt-/);
    return true;
  });

  await assert.rejects(
    loadCliProxyAccounts("codex", { remote: REMOTE, fetchImpl: remoteCliProxyFetch({ listStatus: 500 }).fetchImpl }),
    /HTTP 500/,
  );
  await assert.rejects(
    loadCliProxyAccounts("codex", {
      remote: REMOTE,
      fetchImpl: async () => {
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) });
      },
    }),
    /management request failed \(ECONNREFUSED\)/,
  );
  await assert.rejects(
    loadCliProxyAccounts("codex", { remote: REMOTE, fetchImpl: async () => new Response("<html>") }),
    /invalid JSON/,
  );
  await assert.rejects(
    loadCliProxyAccounts("codex", { env: { CLI_PROXY_API_URL: "ftp://x", CLI_PROXY_API_MANAGEMENT_KEY: "k" } }),
    /CLI_PROXY_API_URL/,
  );
});

test("remote config from env replaces the local directory", async () => {
  clearRemoteCliProxyCache();
  await withTempDir(
    { "codex-local.json": { type: "codex", access_token: "tok-local", account_id: "acc-local" } },
    async (dir) => {
      const fake = remoteCliProxyFetch({
        files: { "codex-remote.json": { type: "codex", access_token: "tok-remote", account_id: "acc-remote" } },
      });
      const env = {
        CLI_PROXY_API_AUTH_DIR: dir,
        CLI_PROXY_API_URL: `${REMOTE.baseUrl}/management.html#/`,
        CLI_PROXY_API_MANAGEMENT_KEY: REMOTE.managementKey,
      };
      const accounts = await loadCliProxyAccounts("codex", { env, fetchImpl: fake.fetchImpl });
      assert.deepEqual(accounts.map((account) => account.accessToken), ["tok-remote"]);

      const local = await loadCliProxyAccounts("codex", { env, remote: null });
      assert.deepEqual(local.map((account) => [account.source, account.accessToken]), [["local", "tok-local"]]);
    },
  );
});

test("caches remote accounts for 5 minutes, drops cached tokens nearing expiry, and reloads rotated tokens", async () => {
  clearRemoteCliProxyCache();
  const now = Date.parse("2026-11-25T12:00:00Z");
  const fake = remoteCliProxyFetch({
    files: {
      "codex-a.json": { type: "codex", access_token: "tok-a", account_id: "acc-a" },
      "codex-soon.json": { type: "codex", access_token: "tok-soon", account_id: "acc-soon", expired: "2026-11-25T12:02:00Z" },
    },
  });
  const options = { remote: REMOTE, fetchImpl: fake.fetchImpl };

  assert.equal((await loadCliProxyAccounts("codex", { ...options, now })).length, 2);
  assert.equal((await loadCliProxyAccounts("codex", { ...options, now: now + 30_000 })).length, 2);
  assert.equal(fake.calls.list, 1);

  // Within TTL, but the cached token now expires inside the 60 s safety margin.
  const later = await loadCliProxyAccounts("codex", { ...options, now: now + 90_000 });
  assert.deepEqual(later.map((account) => account.fileName), ["codex-a.json"]);
  assert.equal(fake.calls.list, 1);

  await loadCliProxyAccounts("codex", { ...options, now: now + 5 * 60_000 + 1 });
  assert.equal(fake.calls.list, 2);

  invalidateRemoteCliProxyCache("antigravity");
  await loadCliProxyAccounts("codex", { ...options, now: now + 5 * 60_000 + 2 });
  assert.equal(fake.calls.list, 2);
  invalidateRemoteCliProxyCache("codex");
  const [account] = await loadCliProxyAccounts("codex", { ...options, now: now + 5 * 60_000 + 3 });
  assert.equal(fake.calls.list, 3);

  assert.equal(await reloadRemoteCliProxyAccount(account, options), undefined, "unchanged token is not retried");
  fake.files["codex-a.json"].access_token = "tok-a-rotated";
  const fresh = await reloadRemoteCliProxyAccount(account, options);
  assert.equal(fresh?.accessToken, "tok-a-rotated");
  assert.equal(await reloadRemoteCliProxyAccount({ ...account, source: "local" }, options), undefined);
  assert.equal(
    await reloadRemoteCliProxyAccount(account, { remote: { ...REMOTE, managementKey: "wrong" }, fetchImpl: fake.fetchImpl }),
    undefined,
  );
});

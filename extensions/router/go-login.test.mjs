import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GoLogin } from "./go-login.ts";

for (const entry of [
  { type: "api_key", key: "!ignored-command" },
  { type: "api_key", key: "$TEST_KEY" },
  { type: "api_key", key: "invalid\nvalue" },
  { type: "oauth", key: "not-an-api-key" },
]) {
  test(`Go login ignores non-literal credentials (${entry.type}, ${entry.key[0]})`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "router-go-login-"));
    const login = new GoLogin(dir, () => undefined);
    t.after(async () => {
      login.stop();
      await rm(dir, { recursive: true, force: true });
    });
    await writeFile(join(dir, "auth.json"), JSON.stringify({ "opencode-go": entry }));
    await login.refresh();
    assert.equal(login.key, undefined);
  });
}

test("Go login does not reuse a rejected credential until its cache is cleared", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "router-go-login-"));
  const login = new GoLogin(dir, () => undefined);
  t.after(async () => {
    login.stop();
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, "auth.json"), JSON.stringify({ "opencode-go": { type: "api_key", key: "test-key" } }));
  await Promise.all([login.refresh(), login.refresh()]);
  assert.equal(login.key, "test-key");
  login.reject("old-key");
  assert.equal(login.key, "test-key");
  login.reject("test-key");
  await login.refresh();
  assert.equal(login.key, undefined);
  login.stop();
  await login.refresh();
  assert.equal(login.key, "test-key");
});

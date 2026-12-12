import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const fixtureValue = "fake-fixture-value";

function fixture(t, contents) {
  const dir = mkdtempSync(join(tmpdir(), "artificial-analysis-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scripts = join(dir, "scripts");
  mkdirSync(scripts);
  const script = join(scripts, "check-artificial-analysis.mjs");
  copyFileSync(new URL("./check-artificial-analysis.mjs", import.meta.url), script);
  copyFileSync(new URL("./artificial-analysis-key.mjs", import.meta.url), join(scripts, "artificial-analysis-key.mjs"));
  if (contents !== undefined) writeFileSync(join(dir, ".env.artificial-analysis"), contents, { mode: 0o600 });
  return script;
}

function run(script, { key, args = [] } = {}) {
  const env = key === undefined ? {} : { ARTIFICIAL_ANALYSIS_API_KEY: key };
  const result = spawnSync(process.execPath, [script, ...args], { cwd: dirname(script), env, encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.ok(!result.stdout.includes(fixtureValue));
  assert.ok(!result.stderr.includes(fixtureValue));
  return result;
}

describe("check-artificial-analysis CLI", () => {
  it("uses an inherited key over the checkout's env file", (t) => {
    const script = fixture(t, "ARTIFICIAL_ANALYSIS_API_KEY=\n");
    const { status, stdout, stderr } = run(script, { key: fixtureValue });
    assert.equal(status, 0);
    assert.match(stdout, /ARTIFICIAL_ANALYSIS_API_KEY is set/);
    assert.equal(stderr, "");
  });

  it("fails when the key is neither inherited nor in the env file", (t) => {
    const { status, stdout, stderr } = run(fixture(t));
    assert.equal(status, 1);
    assert.equal(stdout, "");
    assert.match(stderr, /ARTIFICIAL_ANALYSIS_API_KEY is not set/);
  });

  it("fails for empty and whitespace-only inherited keys, naming the blank variable", (t) => {
    const script = fixture(t);
    for (const key of ["", " \t "]) {
      const { status, stdout, stderr } = run(script, { key });
      assert.equal(status, 1);
      assert.equal(stdout, "");
      assert.match(stderr, /ARTIFICIAL_ANALYSIS_API_KEY is set but empty in the environment/);
    }
  });

  it("loads the checkout's env file even when run from another directory", (t) => {
    const script = fixture(t, `ARTIFICIAL_ANALYSIS_API_KEY="${fixtureValue}"\n`);
    const { status, stdout, stderr } = run(script);
    assert.equal(status, 0);
    assert.match(stdout, /ARTIFICIAL_ANALYSIS_API_KEY is set/);
    assert.equal(stderr, "");
  });

  it("does not fall back to the file if the inherited key is explicitly blank", (t) => {
    const script = fixture(t, `ARTIFICIAL_ANALYSIS_API_KEY=${fixtureValue}\n`);
    const { status, stderr } = run(script, { key: "" });
    assert.equal(status, 1);
    assert.match(stderr, /set but empty in the environment, which takes precedence over \.env\.artificial-analysis/);
  });

  it("shows help without requiring a key", (t) => {
    const { status, stdout, stderr } = run(fixture(t), { args: ["--help"] });
    assert.equal(status, 0);
    assert.match(stdout, /^Usage:/);
    assert.equal(stderr, "");
  });

  it("rejects unexpected arguments without echoing them through the documented entrypoint", () => {
    const script = fileURLToPath(new URL("./check-artificial-analysis.mjs", import.meta.url));
    const { status, stdout, stderr } = run(script, { args: [fixtureValue] });
    assert.equal(status, 1);
    assert.equal(stdout, "");
    assert.match(stderr, /^Usage:/);
  });
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./check-artificial-analysis.mjs", import.meta.url));
const fixtureValue = "fake-fixture-value";

function run({ key, nodeArgs = [], args = [] } = {}) {
  const env = key === undefined ? {} : { ARTIFICIAL_ANALYSIS_API_KEY: key };
  const result = spawnSync(process.execPath, [...nodeArgs, script, ...args], { env, encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.ok(!result.stdout.includes(fixtureValue));
  assert.ok(!result.stderr.includes(fixtureValue));
  return result;
}

describe("check-artificial-analysis CLI", () => {
  it("confirms an inherited key without printing it", () => {
    const { status, stdout, stderr } = run({ key: fixtureValue });
    assert.equal(status, 0);
    assert.match(stdout, /ARTIFICIAL_ANALYSIS_API_KEY is set/);
    assert.equal(stderr, "");
  });

  it("fails for missing, empty, and whitespace-only keys", () => {
    for (const key of [undefined, "", " \t "]) {
      const { status, stdout, stderr } = run({ key });
      assert.equal(status, 1);
      assert.equal(stdout, "");
      assert.match(stderr, /ARTIFICIAL_ANALYSIS_API_KEY is not set/);
    }
  });

  it("accepts a key loaded by Node from an explicit external env file", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "artificial-analysis-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "credentials.env");
    writeFileSync(file, `ARTIFICIAL_ANALYSIS_API_KEY=${fixtureValue}\n`, { mode: 0o600 });

    assert.equal(run({ nodeArgs: [`--env-file=${file}`] }).status, 0);
  });

  it("shows help without requiring a key", () => {
    const { status, stdout, stderr } = run({ args: ["--help"] });
    assert.equal(status, 0);
    assert.match(stdout, /^Usage:/);
    assert.equal(stderr, "");
  });

  it("rejects unexpected arguments without echoing them", () => {
    const { status, stdout, stderr } = run({ args: [fixtureValue] });
    assert.equal(status, 1);
    assert.equal(stdout, "");
    assert.match(stderr, /^Usage:/);
  });
});

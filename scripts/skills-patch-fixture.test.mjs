import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { assertCleanPackage } from "./skills-patch-fixture.mjs";

const version = "1.6.0";
const baseline = createHash("sha256").update("original\n").digest("hex");

test("baseline manifest errors take precedence over a missing Pi fixture", async (t) => {
  const artifacts = await mkdtemp(join(tmpdir(), "pi-fixture-manifests-"));
  t.after(() => rm(artifacts, { recursive: true, force: true }));
  const packageRoot = join(artifacts, "unavailable-package");
  const manifest = join(artifacts, "baseline.sha256");
  const absent = join(artifacts, "baseline.absent");

  await assert.rejects(assertCleanPackage(packageRoot, artifacts, version), { code: "ENOENT", path: manifest });
  await writeFile(manifest, `${baseline}  runtime.js\n`);
  await assert.rejects(assertCleanPackage(packageRoot, artifacts, version), { code: "ENOENT", path: absent });
  await writeFile(absent, "created.js\n");
  await assert.rejects(assertCleanPackage(packageRoot, artifacts, version), {
    code: "ENOENT",
    path: join(packageRoot, "package.json"),
  });
});

test("a Pi fixture must match both committed baseline manifests", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-fixture-checksums-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all([
    writeFile(join(root, "package.json"), JSON.stringify({ version })),
    writeFile(join(root, "baseline.sha256"), `${baseline}  runtime.js\n`),
    writeFile(join(root, "baseline.absent"), "created.js\n"),
    writeFile(join(root, "runtime.js"), "original\n"),
  ]);
  assert.deepEqual(await assertCleanPackage(root, root, version), ["runtime.js"]);
  await writeFile(join(root, "created.js"), "unexpected\n");
  await assert.rejects(assertCleanPackage(root, root, version), /Expected created\.js to be absent/u);
  await writeFile(join(root, "runtime.js"), "changed\n");
  await assert.rejects(assertCleanPackage(root, root, version), /Unexpected baseline bytes at runtime\.js/u);
});

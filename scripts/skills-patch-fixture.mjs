import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseChecksumManifest } from "./build-pi-patch.mjs";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));

// An explicit fixture uses the same npm layout as the pinned development dependency.
export const version = process.env.PI_SKILLS_TEST_VERSION ?? "1.9.0";
export const patchDirectory = join(repositoryRoot, "patches", `pi-${version}`);
export const packageRoot =
  process.env.PI_SKILLS_TEST_PACKAGE_DIR ?? join(repositoryRoot, "node_modules", "@earendil-works", "pi-coding-agent");

export async function assertCleanPackage(root, artifacts, expectedVersion) {
  // Repository manifests are required even if the package fixture itself is missing.
  const present = parseChecksumManifest(await readFile(join(artifacts, "baseline.sha256"), "utf8"));
  assert.ok(present.length > 0, `Empty baseline checksum manifest in ${artifacts}`);
  const absent = (await readFile(join(artifacts, "baseline.absent"), "utf8")).trim().split(/\s+/u).filter(Boolean);

  const metadata = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  assert.equal(metadata.version, expectedVersion, `Wrong Pi version in ${root}`);
  for (const { sha256, path } of present) {
    const contents = await readFile(join(root, path));
    assert.equal(createHash("sha256").update(contents).digest("hex"), sha256, `Unexpected baseline bytes at ${path}`);
  }
  for (const path of absent) {
    // lstat also detects a dangling symlink at a path the patch is meant to create.
    await assert.rejects(lstat(join(root, path)), { code: "ENOENT" }, `Expected ${path} to be absent in ${root}`);
  }
  return present.map(({ path }) => path);
}

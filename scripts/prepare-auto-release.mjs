#!/usr/bin/env node
// Assign ephemeral, monotonically numbered alpha versions to packages whose inputs changed.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { STAGED_KINDS, isPackageInput } from "./release-inputs.mjs";
import { PACKAGE_KINDS, parseVersion } from "./release-packages.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const RUNTIME_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"];

export function affectedPackages(paths, manifests = new Map()) {
  const affected = new Set(STAGED_KINDS.filter((kind) => paths.some((path) => isPackageInput(kind, path))));
  // Walk reverse runtime edges to a fixed point. Check both sides of the diff
  // so a removed dependency can still invalidate its former consumers.
  for (;;) {
    const count = affected.size;
    for (const [kind, versions] of manifests) {
      if (
        versions.some((manifest) =>
          RUNTIME_FIELDS.some((field) =>
            [...affected].some((dependency) => Object.hasOwn(manifest[field] ?? {}, `@zew1me/pi-${dependency}`)),
          ),
        )
      )
        affected.add(kind);
    }
    if (affected.size === count) return PACKAGE_KINDS.filter((kind) => affected.has(kind));
  }
}

function releaseManifests(commit, root, git) {
  return new Map(
    STAGED_KINDS.map((kind) => {
      const path = `packages/pi-${kind}/package.json`;
      const versions = [];
      if (git(["ls-tree", "--name-only", commit, "--", path])) {
        versions.push(JSON.parse(git(["show", `${commit}:${path}`])));
      }
      if (existsSync(join(root, path))) versions.push(JSON.parse(readFileSync(join(root, path), "utf8")));
      return [kind, versions];
    }),
  );
}

export function prepare(base, runNumber, root = ROOT) {
  if (!base || /^0+$/.test(base)) throw new Error("A nonzero base commit is required");
  if (!/^[1-9]\d*$/.test(runNumber ?? "")) throw new Error("A positive numeric workflow run number is required");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const git = (args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  const commit = git(["rev-parse", "--verify", `${base}^{commit}`]);
  git(["merge-base", "--is-ancestor", commit, "HEAD"]);
  const paths = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", commit, "HEAD"], {
    cwd: root,
    env,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);
  const kinds = affectedPackages(paths, releaseManifests(commit, root, git));
  const updates = kinds.map((kind) => {
    const path = join(root, "packages", `pi-${kind}`, "package.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    const { core, channel, number } = parseVersion(manifest.version);
    // A stable template advances to the next patch; an alpha template retains its core.
    if (channel === "latest") core[2] += 1n;
    else if (channel !== "alpha" || number !== 0n)
      throw new Error(`Automatic releases require a stable or alpha.0 template: ${path}`);
    manifest.version = `${core.join(".")}-alpha.${runNumber}`;
    return { path, manifest };
  });
  for (const { path, manifest } of updates) {
    writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(`Prepared ${manifest.name}@${manifest.version}`);
  }
  return kinds;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    prepare(process.argv[2], process.argv[3]);
  } catch (error) {
    console.error(`prepare-auto-release: ${error.message}`);
    process.exitCode = 1;
  }
}

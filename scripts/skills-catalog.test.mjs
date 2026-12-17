import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  access,
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { devNull, homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { assertCleanPackage, packageRoot, patchDirectory, version } from "./skills-patch-fixture.mjs";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const patchPath = join(patchDirectory, "skills.patch");
const hoistedDependencies = join(packageRoot, "..", "..");

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function sha256(path) {
  const contents = await readFile(path);
  return createHash("sha256").update(contents).digest("hex");
}

async function verifyManifest(target, manifestName) {
  const manifest = await readFile(join(patchDirectory, manifestName), "utf8");
  for (const line of manifest.trim().split("\n")) {
    const [expected, relativePath] = line.trim().split(/\s+/, 2);
    assert.ok(expected && relativePath, `${manifestName} contains a malformed entry`);
    assert.equal(await sha256(join(target, relativePath)), expected, relativePath);
  }
}

async function applyPatch(target, source = patchPath, reverse = false) {
  const patchContents = await readFile(source);
  await new Promise((resolvePromise, reject) => {
    const child = spawn("patch", ["--batch", reverse ? "--reverse" : "--forward", "--strip=1"], {
      cwd: target,
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        resolvePromise();
      } else {
        reject(new Error(`patch exited with code ${String(code)}: ${stderr.trim()}`));
      }
    });
    child.stdin.end(patchContents);
  });
}

// Git exports these to hooks, so `npm run check` from pre-push would otherwise point fixture git commands at
// this repository instead of the fixture checkout.
const repositoryGitEnvironment = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
];

function testEnvironment(overrides = {}) {
  const env = { ...process.env, ...overrides };
  for (const key of repositoryGitEnvironment) {
    delete env[key];
  }
  return env;
}

async function runPatchedCli(target, args, options) {
  return runPatchedEntrypoint(target, "cli.js", args, options);
}

async function runPatchedEntrypoint(
  target,
  entrypoint,
  args,
  { agentDir, cwd, home = process.env.HOME, env = {}, request },
) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [join(target, "dist", "bundle", entrypoint), ...args], {
      cwd,
      timeout: 30_000,
      env: {
        ...testEnvironment({
          ...(home === undefined ? {} : { HOME: home }),
          PI_CODING_AGENT_DIR: agentDir,
          PI_OFFLINE: "1",
          PI_SKIP_VERSION_CHECK: "1",
        }),
        // Keep explicit overrides so tests can verify that Pi itself ignores repository-selection variables.
        ...env,
      },
      stdio: [request ? "pipe" : "ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      // RPC shuts down on EOF. Keep stdin open until it sends the response.
      if (child.stdin && !child.stdin.writableEnded && stdout.includes("\n")) child.stdin.end();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (signal) reject(new Error(`${entrypoint} terminated by ${signal}: ${stderr}`));
      else resolvePromise({ code, stdout, stderr });
    });
    if (child.stdin) {
      child.stdin.once("error", reject);
      child.stdin.write(`${JSON.stringify(request)}\n`);
    }
  });
}

async function linkOnce(source, destination) {
  if (!(await exists(destination))) {
    await symlink(source, destination, process.platform === "win32" ? "junction" : "dir");
  }
}

/**
 * Recreates in-place module resolution for the copied package: its own nested dependencies win, then the
 * dependencies npm hoisted to the repository root because they did not conflict with the repository's.
 */
async function linkDependencies(target) {
  const destination = join(target, "node_modules");
  await mkdir(destination, { recursive: true });
  for (const layer of [join(packageRoot, "node_modules"), hoistedDependencies]) {
    if (!(await exists(layer))) continue;
    for (const entry of await readdir(layer, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      if (!entry.name.startsWith("@")) {
        await linkOnce(join(layer, entry.name), join(destination, entry.name));
        continue;
      }
      await mkdir(join(destination, entry.name), { recursive: true });
      for (const scoped of await readdir(join(layer, entry.name))) {
        await linkOnce(join(layer, entry.name, scoped), join(destination, entry.name, scoped));
      }
    }
  }
}

async function copyCleanPackage(target) {
  await mkdir(target, { recursive: true });
  await Promise.all([
    cp(join(packageRoot, "dist"), join(target, "dist"), { recursive: true }),
    cp(join(packageRoot, "docs"), join(target, "docs"), { recursive: true }),
    copyFile(join(packageRoot, "package.json"), join(target, "package.json")),
  ]);
}

async function createPatchedPackage(target) {
  await copyCleanPackage(target);
  await linkDependencies(target);
  await applyPatch(target);
  await verifyManifest(target, "patched.sha256");
}

async function runInstaller(packageDirectory, agentDirectory) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("bash", [join(repositoryRoot, "scripts", "install-extensions.sh")], {
      env: { ...process.env, PI_AGENT_DIR: agentDirectory, PI_PACKAGE_DIR: packageDirectory },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.once("error", reject);
    child.once("close", (code) => resolvePromise({ code, stdout, stderr }));
  });
}

async function writeSkill(skillDirectory, name, description) {
  await mkdir(skillDirectory, { recursive: true });
  await writeFile(
    join(skillDirectory, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`,
  );
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

// Fixture repositories must not read the caller's Git configuration, which can register hooks or templates
// that reject or alter fixture commits. Only fixture setup is isolated; the CLI under test keeps the caller's.
function fixtureGitEnvironment(configHome, environment = process.env) {
  const ignored = new Set([
    ...repositoryGitEnvironment,
    "GIT_CONFIG",
    "HOME",
    "XDG_CONFIG_HOME",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_NOSYSTEM",
    "GIT_CONFIG_PARAMETERS",
    "GIT_TEMPLATE_DIR",
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_AUTHOR_DATE",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
    "GIT_COMMITTER_DATE",
  ]);
  // Windows looks up environment keys case-insensitively, including our explicit config overrides.
  const env = Object.fromEntries(Object.entries(environment).filter(([key]) => !ignored.has(key.toUpperCase())));
  return {
    ...env,
    HOME: configHome,
    XDG_CONFIG_HOME: configHome,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

test("fixture Git ignores mixed-case repository, config, template, and identity overrides", () => {
  assert.deepEqual(
    fixtureGitEnvironment("fixture-config", {
      PATH: "fixture-path",
      Home: "foreign-home",
      Xdg_Config_Home: "foreign-xdg",
      Git_Dir: "other-git-dir",
      Git_Config: "other-config",
      Git_Config_Count: "1",
      Git_Config_Global: "other-global-config",
      Git_Config_NoSystem: "0",
      Git_Config_Parameters: "invalid",
      Git_Template_Dir: "other-template",
      Git_Author_Name: "",
      Git_Author_Email: "outside@example.invalid",
      Git_Committer_Name: "",
      Git_Committer_Email: "outside@example.invalid",
    }),
    {
      PATH: "fixture-path",
      HOME: "fixture-config",
      XDG_CONFIG_HOME: "fixture-config",
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: "1",
    },
  );
});

async function runGit(cwd, args) {
  // Older Git does not honor GIT_CONFIG_GLOBAL, so redirect both user configuration roots.
  const configHome = await mkdtemp(join(tmpdir(), "pi-skills-git-config-"));
  try {
    await new Promise((resolvePromise, reject) => {
      const child = spawn("git", args, {
        cwd,
        env: fixtureGitEnvironment(configHome),
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
      });
      child.once("error", reject);
      child.once("close", (code) => {
        if (code === 0) resolvePromise();
        else reject(new Error(`git exited with code ${String(code)}: ${stderr.trim()}`));
      });
    });
  } finally {
    await rm(configHome, { recursive: true, force: true });
  }
}

async function addSkillsConcurrently(patchedPackage, sources, scope, options) {
  const results = await Promise.all(
    sources.map((source) => runPatchedCli(patchedPackage, ["skills", "add", source, `--${scope}`], options)),
  );
  for (const result of results) {
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, "");
  }
}

async function pathListFixtureBase() {
  // Git discovery ceilings and PATH both use the platform's path-list delimiter.
  const tempBase = await realpath(tmpdir());
  const fixtureBase = tempBase.includes(delimiter)
    ? await realpath(process.platform === "win32" ? homedir() : "/tmp")
    : tempBase;
  assert.ok(!fixtureBase.includes(delimiter), `${fixtureBase} cannot be a single path-list entry`);
  return fixtureBase;
}

test(`pi ${version}: the patched catalog resolves fixed, package, and settings skills with trust and precedence`, async () => {
  await assertCleanPackage(packageRoot, patchDirectory, version);

  const fixtureBase = await pathListFixtureBase();
  const temporaryRoot = await mkdtemp(join(fixtureBase, "pi-skills-catalog-"));
  const patchedPackage = join(temporaryRoot, "package");
  const fixtureRoot = join(temporaryRoot, "fixtures");
  const cwd = join(fixtureRoot, "project");
  const projectConfig = join(cwd, ".pi");
  const agentDir = join(fixtureRoot, "agent");
  const previousHome = process.env.HOME;
  // In-process loaders inherit this process's environment rather than testEnvironment().
  const previousGitEnvironment = [...repositoryGitEnvironment, "GIT_CEILING_DIRECTORIES"].map((key) => [
    key,
    process.env[key],
  ]);

  try {
    process.env.HOME = join(fixtureRoot, "home");
    for (const key of repositoryGitEnvironment) {
      delete process.env[key];
    }
    await createPatchedPackage(patchedPackage);

    // Every recognized earlier patch state for this version must migrate to the current patch.
    const upgradeStates = (await readdir(patchDirectory))
      .filter((name) => name.endsWith("-upgrade.patch"))
      .map((name) => name.slice(0, -"-upgrade.patch".length));
    for (const state of upgradeStates) {
      const upgradePatch = join(patchDirectory, `${state}-upgrade.patch`);
      const previousPackage = join(temporaryRoot, `${state}-package`);
      await createPatchedPackage(previousPackage);
      await applyPatch(previousPackage, upgradePatch, true);
      await verifyManifest(previousPackage, `${state}-patched.sha256`);
      const result = await runInstaller(previousPackage, join(temporaryRoot, `${state}-agent`));
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /Upgrading a previously applied \/skills patch/u);
      await verifyManifest(previousPackage, "patched.sha256");
    }

    await Promise.all([
      writeSkill(join(agentDir, "skills", "fixed"), "fixed-choice", "global fixed directory"),
      writeSkill(join(projectConfig, "skills", "fixed"), "fixed-choice", "project fixed directory"),
      writeSkill(
        join(agentDir, "packages", "convention", "skills", "directory"),
        "package-directory",
        "package convention directory",
      ),
      writeSkill(
        join(projectConfig, "packages", "manifest", "declared"),
        "package-manifest",
        "package pi.skills declaration",
      ),
      writeSkill(join(agentDir, "packages", "global-choice", "skills", "choice"), "package-choice", "global package"),
      writeSkill(
        join(projectConfig, "packages", "project-choice", "skills", "choice"),
        "package-choice",
        "project package",
      ),
      writeSkill(join(agentDir, "packages", "cross-group", "skills", "choice"), "package-vs-setting", "package group"),
      writeSkill(join(agentDir, "settings", "global"), "setting-global", "global settings.skills"),
      writeSkill(join(projectConfig, "settings", "project"), "setting-project", "project settings.skills"),
      writeSkill(join(agentDir, "settings", "global-choice"), "settings-choice", "global setting"),
      writeSkill(join(projectConfig, "settings", "project-choice"), "settings-choice", "project setting"),
      writeSkill(join(agentDir, "settings", "cross-group"), "package-vs-setting", "settings group"),
    ]);
    await Promise.all([
      writeJson(join(projectConfig, "packages", "manifest", "package.json"), {
        pi: { skills: ["./declared"] },
      }),
      writeJson(join(agentDir, "settings.json"), {
        defaultProjectTrust: "always",
        packages: ["./packages/convention", "./packages/global-choice", "./packages/cross-group"],
        skills: ["./settings/global", "./settings/global-choice", "./settings/cross-group"],
      }),
      writeJson(join(projectConfig, "settings.json"), {
        packages: ["./packages/manifest", "./packages/project-choice"],
        skills: ["./settings/project", "./settings/project-choice"],
      }),
      writeJson(join(agentDir, "skills.json"), {
        enabled: ["package-directory", "setting-global"],
      }),
    ]);

    const moduleUrl = (relativePath) => pathToFileURL(join(patchedPackage, relativePath)).href;
    const [
      { SettingsManager },
      { getSkillCatalog, normalizeGitRemoteUrl, resolveSkillEntryPath, runSkillsCommand },
      { DefaultResourceLoader },
    ] = await Promise.all([
      import(moduleUrl("dist/core/settings-manager.js")),
      import(moduleUrl("dist/core/skill-management.js")),
      import(moduleUrl("dist/core/resource-loader.js")),
    ]);
    const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });

    const normalizedPathAgentDir = join(fixtureRoot, "normalized-path-agent");
    const temporaryHome = join(fixtureRoot, "home");
    const homeSkill = join(temporaryHome, "skills", "home-skill");
    const relativeSkill = join(cwd, "relative-skill");
    const bareRelativeSkill = join(cwd, "bare-relative-skill");
    await Promise.all([
      writeSkill(homeSkill, "home-skill", "tilde path fixture"),
      writeSkill(relativeSkill, "relative-skill", "relative path fixture"),
      writeSkill(bareRelativeSkill, "bare-relative-skill", "bare relative path fixture"),
    ]);
    for (const source of ["~/skills/home-skill", "./relative-skill", "bare-relative-skill"]) {
      const result = await runPatchedCli(patchedPackage, ["skills", "add", source, "--global"], {
        cwd,
        agentDir: normalizedPathAgentDir,
        home: temporaryHome,
      });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stderr, "");
    }
    const normalizedConfig = JSON.parse(await readFile(join(normalizedPathAgentDir, "skills.json"), "utf8"));
    const canonicalCwd = await realpath(cwd);
    // A `~` spelling is kept for expansion at load time; other global paths are stored absolute.
    assert.deepEqual(normalizedConfig.enabled, [
      "~/skills/home-skill",
      join(canonicalCwd, "relative-skill"),
      join(canonicalCwd, "bare-relative-skill"),
    ]);

    // A bare name persisted as a path must stay removable by that name once the path is gone.
    await rm(bareRelativeSkill, { recursive: true, force: true });
    const removedBare = await runPatchedCli(patchedPackage, ["skills", "remove", "bare-relative-skill", "--global"], {
      cwd,
      agentDir: normalizedPathAgentDir,
      home: temporaryHome,
    });
    assert.equal(removedBare.code, 0, removedBare.stderr);
    assert.deepEqual(JSON.parse(await readFile(join(normalizedPathAgentDir, "skills.json"), "utf8")).enabled, [
      "~/skills/home-skill",
      join(canonicalCwd, "relative-skill"),
    ]);

    assert.equal(normalizeGitRemoteUrl("https://git.example.com:8443/org/repo.git"), "git.example.com:8443:org/repo");
    assert.equal(normalizeGitRemoteUrl("https://git.example.com:9443/org/repo.git"), "git.example.com:9443:org/repo");
    assert.equal(normalizeGitRemoteUrl("git@github.com:org/repo.git"), "github.com:org/repo");
    assert.equal(normalizeGitRemoteUrl("ssh://git@github.com/org/repo.git"), "github.com:org/repo");
    assert.equal(normalizeGitRemoteUrl("ssh://git@github.com:22/org/repo.git"), "github.com:org/repo");
    assert.equal(normalizeGitRemoteUrl("ssh://git@github.com:2222/org/repo.git"), "github.com:2222:org/repo");

    for (const invalidConfig of [[], null, "fixed-choice", 1]) {
      await writeJson(join(agentDir, "skills.json"), invalidConfig);
      const result = await runSkillsCommand(["active"], { cwd, agentDir, settingsManager });
      assert.equal(result.exitCode, 1);
      assert.deepEqual(result.lines, [`Could not parse ${join(agentDir, "skills.json")}: Expected a JSON object`]);
    }
    await writeJson(join(agentDir, "skills.json"), {
      enabled: ["package-directory", "setting-global"],
    });

    const invalidCommand = await runPatchedCli(patchedPackage, ["skills", "unknown"], { agentDir, cwd });
    assert.equal(invalidCommand.code, 1);
    assert.equal(invalidCommand.stdout, "");
    assert.match(invalidCommand.stderr, /Usage: pi skills/);

    const catalog = await getSkillCatalog({ cwd, agentDir, settingsManager });
    const catalogByName = new Map(catalog.map((skill) => [skill.name, skill]));

    assert.deepEqual(
      catalog.map((skill) => skill.name),
      [
        "fixed-choice",
        "package-choice",
        "package-directory",
        "package-manifest",
        "package-vs-setting",
        "setting-global",
        "setting-project",
        "settings-choice",
      ],
    );
    assert.equal(catalogByName.get("fixed-choice")?.description, "global fixed directory");
    assert.equal(catalogByName.get("package-choice")?.description, "project package");
    assert.equal(catalogByName.get("package-vs-setting")?.description, "package group");
    assert.equal(catalogByName.get("settings-choice")?.description, "project setting");

    const listResult = await runSkillsCommand(["list"], { cwd, agentDir, settingsManager });
    assert.equal(listResult.exitCode, 0);
    assert.deepEqual(
      listResult.lines,
      catalog.map((skill) => `${skill.name}\t${skill.description}`),
      "CLI and interactive command callers share the same catalog output",
    );
    const cliList = await runPatchedCli(patchedPackage, ["skills", "list"], { agentDir, cwd });
    assert.equal(cliList.code, 0);
    assert.equal(cliList.stderr, "");
    assert.deepEqual(cliList.stdout.trim().split("\n"), listResult.lines);

    const rpc = await runPatchedEntrypoint(patchedPackage, "rpc-entry.js", ["--no-session", "--no-extensions"], {
      agentDir,
      cwd,
      request: { id: "skills-smoke", type: "get_commands" },
    });
    assert.equal(rpc.code, 0, rpc.stderr);
    const response = JSON.parse(rpc.stdout);
    assert.equal(response.id, "skills-smoke");
    assert.equal(response.type, "response");
    assert.equal(response.command, "get_commands");
    assert.equal(response.success, true, rpc.stdout);
    const skillCommands = response.data.commands.filter(({ source }) => source === "skill").map(({ name }) => name);
    assert.deepEqual(skillCommands.sort(), ["skill:package-directory", "skill:setting-global"]);

    const concurrentRoot = join(fixtureRoot, "concurrent-updates");
    const concurrentSources = Array.from({ length: 12 }, (_, index) =>
      join(concurrentRoot, "skills", `skill-${String(index)}`),
    );
    await Promise.all(
      concurrentSources.map((source, index) => writeSkill(source, `concurrent-${String(index)}`, "lock fixture")),
    );
    const seededEntries = Array.from({ length: 3_000 }, (_, index) => `existing-${String(index)}`);

    const concurrentGlobalAgentDir = join(concurrentRoot, "global-agent");
    const globalConfigPath = join(concurrentGlobalAgentDir, "skills.json");
    await writeJson(globalConfigPath, { enabled: seededEntries });
    await addSkillsConcurrently(patchedPackage, concurrentSources, "global", {
      agentDir: concurrentGlobalAgentDir,
      cwd,
    });
    const globalConfig = JSON.parse(await readFile(globalConfigPath, "utf8"));
    assert.equal(globalConfig.enabled.length, seededEntries.length + concurrentSources.length);
    assert.deepEqual(new Set(globalConfig.enabled), new Set([...seededEntries, ...concurrentSources]));
    assert.equal(await exists(`${globalConfigPath}.lock`), false);

    const concurrentRepoAgentDir = join(concurrentRoot, "repo-agent");
    const concurrentRepo = join(concurrentRoot, "repo");
    await mkdir(concurrentRepo, { recursive: true });
    await runGit(concurrentRepo, ["init", "--quiet"]);
    await runGit(concurrentRepo, ["remote", "add", "origin", "https://example.com/org/repo.git"]);
    const repoConfigPath = join(concurrentRepoAgentDir, "repo-skills.json");
    const repoKey = "example.com:org/repo";
    await writeJson(repoConfigPath, { [repoKey]: { enabled: seededEntries } });
    await addSkillsConcurrently(patchedPackage, concurrentSources, "repo", {
      agentDir: concurrentRepoAgentDir,
      cwd: concurrentRepo,
    });
    const repoConfig = JSON.parse(await readFile(repoConfigPath, "utf8"));
    assert.equal(repoConfig[repoKey].enabled.length, seededEntries.length + concurrentSources.length);
    assert.deepEqual(new Set(repoConfig[repoKey].enabled), new Set([...seededEntries, ...concurrentSources]));
    assert.equal(await exists(`${repoConfigPath}.lock`), false);

    // `/skills` arguments never pass through a shell, so the module expands variables itself. A spelling that
    // resolves now is persisted as typed and expanded again whenever skills load.
    const variableRoot = join(fixtureRoot, "variable-paths");
    const variableSkill = join(variableRoot, "skills", "expanded");
    await writeSkill(variableSkill, "expanded-variable", "variable fixture");
    const variableAgentDir = join(variableRoot, "agent");
    const variableOptions = {
      agentDir: variableAgentDir,
      cwd,
      env: { PI_SKILLS_FIXTURE: join(variableRoot, "skills") },
    };
    const variableAdd = await runPatchedCli(
      patchedPackage,
      ["skills", "add", "${PI_SKILLS_FIXTURE}/expanded", "--global"],
      variableOptions,
    );
    assert.equal(variableAdd.code, 0, variableAdd.stderr);
    const variableConfig = JSON.parse(await readFile(join(variableAgentDir, "skills.json"), "utf8"));
    assert.deepEqual(variableConfig.enabled, ["${PI_SKILLS_FIXTURE}/expanded"]);
    const variableRemove = await runPatchedCli(
      patchedPackage,
      ["skills", "remove", "$PI_SKILLS_FIXTURE/expanded", "--global"],
      variableOptions,
    );
    assert.equal(variableRemove.code, 0, variableRemove.stderr);
    assert.deepEqual(JSON.parse(await readFile(join(variableAgentDir, "skills.json"), "utf8")).enabled, []);
    const unsetVariable = await runPatchedCli(
      patchedPackage,
      ["skills", "add", "$PI_SKILLS_UNSET_FIXTURE/expanded", "--global"],
      variableOptions,
    );
    assert.equal(unsetVariable.code, 1);
    assert.match(unsetVariable.stderr, /environment variable \$PI_SKILLS_UNSET_FIXTURE is not set/u);

    // A repository-relative entry follows the remote but loads only in a trusted checkout.
    const cloneRoot = join(fixtureRoot, "clones");
    const [firstClone, secondClone] = [join(cloneRoot, "first"), join(cloneRoot, "second")];
    const cloneAgentDir = join(cloneRoot, "agent");
    for (const clone of [firstClone, secondClone]) {
      await mkdir(clone, { recursive: true });
      await runGit(clone, ["init", "--quiet"]);
      await runGit(clone, ["remote", "add", "origin", "https://example.com/org/cloned.git"]);
      await writeSkill(join(clone, ".agents", "skills", "cloned"), "cloned-skill", "clone fixture");
    }
    const cloneAdd = await runPatchedCli(patchedPackage, ["skills", "add", "./.agents/skills/cloned", "--repo"], {
      agentDir: cloneAgentDir,
      cwd: firstClone,
    });
    assert.equal(cloneAdd.code, 0, cloneAdd.stderr);
    const cloneConfig = JSON.parse(await readFile(join(cloneAgentDir, "repo-skills.json"), "utf8"));
    assert.deepEqual(cloneConfig["example.com:org/cloned"].enabled, ["./.agents/skills/cloned"]);
    const cloneLoader = new DefaultResourceLoader({
      cwd: secondClone,
      agentDir: cloneAgentDir,
      settingsManager: SettingsManager.create(secondClone, cloneAgentDir, { projectTrusted: false }),
    });
    await cloneLoader.reload();
    assert.deepEqual(cloneLoader.getSkills().skills, []);
    assert.ok(cloneLoader.getSkills().diagnostics.some(({ message }) => message.includes("requires project trust")));
    const trustedCloneLoader = new DefaultResourceLoader({
      cwd: secondClone,
      agentDir: cloneAgentDir,
      settingsManager: SettingsManager.create(secondClone, cloneAgentDir, { projectTrusted: true }),
    });
    await trustedCloneLoader.reload();
    assert.deepEqual(
      trustedCloneLoader.getSkills().skills.map((skill) => [skill.name, skill.filePath]),
      [["cloned-skill", join(await realpath(secondClone), ".agents", "skills", "cloned", "SKILL.md")]],
    );

    // A directory entry is keyed by the worktree root rather than the remote, so a second worktree of the same
    // repository does not see it, and outside a repository the working directory itself is the key.
    const worktreeRoot = join(fixtureRoot, "worktrees");
    const [mainCheckout, featureWorktree] = [join(worktreeRoot, "main"), join(worktreeRoot, "feature")];
    const worktreeAgentDir = join(worktreeRoot, "agent");
    await mkdir(mainCheckout, { recursive: true });
    // Default templates can install a post-checkout hook that runs during worktree add.
    await runGit(mainCheckout, ["init", "--quiet", "--template="]);
    await runGit(mainCheckout, ["remote", "add", "origin", "https://example.com/org/worktrees.git"]);
    const disabledHooks = join(mainCheckout, ".git", "disabled-hooks");
    await mkdir(disabledHooks, { recursive: true });
    await runGit(mainCheckout, [
      "-c",
      `core.hooksPath=${disabledHooks}`,
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.com",
      "commit",
      "--quiet",
      "--no-gpg-sign",
      "--allow-empty",
      "-m",
      "init",
    ]);
    await runGit(mainCheckout, ["worktree", "add", "--quiet", "--detach", featureWorktree, "HEAD"]);
    process.env.GIT_CEILING_DIRECTORIES = await realpath(worktreeRoot);
    const plainDirectory = join(worktreeRoot, "plain");
    for (const base of [mainCheckout, featureWorktree, plainDirectory]) {
      await writeSkill(join(base, ".agents", "skills", "local"), "directory-skill", "directory fixture");
    }
    const reloadDirectory = async (base, extraOptions = {}) => {
      const directoryLoader = new DefaultResourceLoader({
        cwd: base,
        agentDir: worktreeAgentDir,
        settingsManager: SettingsManager.create(base, worktreeAgentDir, { projectTrusted: false }),
        ...extraOptions,
      });
      await directoryLoader.reload();
      return directoryLoader;
    };
    const directoryLoad = async (base, extraOptions = {}) => (await reloadDirectory(base, extraOptions)).getSkills();
    const directoryPaths = async (base, options) =>
      (await directoryLoad(base, options)).skills.map((skill) => skill.filePath);
    for (const base of [mainCheckout, plainDirectory]) {
      const directoryAdd = await runPatchedCli(
        patchedPackage,
        ["skills", "add", "./.agents/skills/local", "--directory"],
        { agentDir: worktreeAgentDir, cwd: base },
      );
      assert.equal(directoryAdd.code, 0, directoryAdd.stderr);
    }
    const directoryConfig = JSON.parse(await readFile(join(worktreeAgentDir, "directory-skills.json"), "utf8"));
    assert.deepEqual(directoryConfig, {
      [await realpath(mainCheckout)]: { enabled: [".agents/skills/local"] },
      [await realpath(plainDirectory)]: { enabled: [".agents/skills/local"] },
    });
    const mainSkill = join(await realpath(mainCheckout), ".agents", "skills", "local", "SKILL.md");
    const plainSkill = join(await realpath(plainDirectory), ".agents", "skills", "local", "SKILL.md");
    assert.deepEqual(await directoryPaths(mainCheckout), [mainSkill]);
    assert.deepEqual(await directoryPaths(featureWorktree), [], "another worktree of the same remote is unaffected");
    const mainActive = await runPatchedCli(patchedPackage, ["skills", "active"], {
      agentDir: worktreeAgentDir,
      cwd: mainCheckout,
    });
    assert.equal(mainActive.code, 0, mainActive.stderr);
    assert.ok(mainActive.stdout.includes(`  directory: ${dirname(mainSkill)}`), mainActive.stdout);
    const inheritedGit = await runPatchedCli(patchedPackage, ["skills", "active"], {
      agentDir: worktreeAgentDir,
      cwd: featureWorktree,
      env: { GIT_DIR: join(mainCheckout, ".git"), GIT_WORK_TREE: mainCheckout },
    });
    assert.equal(inheritedGit.code, 0, inheritedGit.stderr);
    assert.equal(inheritedGit.stdout.trim(), "Skills: none", "inherited Git settings must not select another checkout");
    assert.deepEqual(await directoryPaths(plainDirectory), [plainSkill]);

    // Git exits 128 both outside a repository and for a malformed config, but only the former may use cwd.
    const brokenCheckout = join(worktreeRoot, "broken");
    const brokenSubdirectory = join(brokenCheckout, "sub");
    await writeSkill(join(brokenSubdirectory, "local"), "broken-config-skill", "broken config fixture");
    await runGit(brokenCheckout, ["init", "--quiet"]);
    await writeFile(join(brokenCheckout, ".git", "config"), "[invalid\n");
    const directoryConfigPath = join(worktreeAgentDir, "directory-skills.json");
    const beforeBrokenAdd = await readFile(directoryConfigPath, "utf8");
    const brokenAdd = await runPatchedCli(patchedPackage, ["skills", "add", "./local", "--directory"], {
      agentDir: worktreeAgentDir,
      cwd: brokenSubdirectory,
    });
    assert.equal(brokenAdd.code, 1);
    assert.match(brokenAdd.stderr, /Git checkout discovery failed/);
    assert.equal(await readFile(directoryConfigPath, "utf8"), beforeBrokenAdd);
    assert.deepEqual(
      await directoryPaths(mainCheckout, { noSkills: true }),
      [],
      "--no-skills suppresses directory scope",
    );
    // Pi's main() passes explicit `--skill` files as additionalSkillPaths, not cliEnabledSkills.
    assert.deepEqual(
      await directoryPaths(mainCheckout, { additionalSkillPaths: [plainSkill] }),
      [mainSkill],
      "a persisted skill wins over an explicit --skill file on a name collision",
    );
    assert.deepEqual(
      await directoryPaths(mainCheckout, { additionalSkillPaths: [plainSkill], noSkills: true }),
      [plainSkill],
      "an explicit --skill file remains active when --no-skills suppresses persisted activation",
    );

    if (process.platform !== "win32") {
      // Both target directories exist; selecting the trimmed neighbor would visibly load the wrong skill.
      const [spaced, unspaced] = [join(plainDirectory, "review "), join(plainDirectory, "review")];
      await writeSkill(spaced, "literal-space", "literal trailing space");
      await writeSkill(unspaced, "trimmed-neighbor", "different target");
      const url = pathToFileURL(spaced).href;
      const cli = { agentDir: worktreeAgentDir, cwd: plainDirectory };
      const saved = await readFile(directoryConfigPath, "utf8");
      assert.equal(new URL(url).pathname.endsWith("%20"), true);
      const added = await runPatchedCli(patchedPackage, ["skills", "add", url, "--directory"], cli);
      assert.equal(added.code, 1, added.stdout);
      assert.match(added.stderr, /whitespace.*trim/i);
      assert.equal(await readFile(directoryConfigPath, "utf8"), saved);

      const stored = JSON.parse(saved);
      stored[await realpath(plainDirectory)].enabled.push(url);
      await writeFile(directoryConfigPath, JSON.stringify(stored));
      const warningLoader = await reloadDirectory(plainDirectory);
      const loaded = warningLoader.getSkills();
      assert.deepEqual(
        loaded.skills.map((skill) => skill.filePath),
        [plainSkill],
      );
      assert.ok(
        loaded.diagnostics.some(
          (diagnostic) => diagnostic.path === url && /whitespace.*trim/i.test(diagnostic.message),
        ),
      );
      warningLoader.extendResources({
        skillPaths: [
          {
            path: join(unspaced, "SKILL.md"),
            metadata: { source: "local", scope: "temporary", origin: "extension" },
          },
        ],
      });
      const extended = warningLoader.getSkills();
      assert.ok(extended.skills.some((skill) => skill.name === "trimmed-neighbor"));
      assert.equal(extended.diagnostics.filter((diagnostic) => diagnostic.path === url).length, 1);

      const usableAlias = join(plainDirectory, "review-link");
      await symlink(spaced, usableAlias, "dir");
      const aliasAdd = await runPatchedCli(patchedPackage, ["skills", "add", usableAlias, "--directory"], cli);
      assert.equal(aliasAdd.code, 0, aliasAdd.stderr);
      const aliasLoad = await directoryLoad(plainDirectory);
      assert.deepEqual(aliasLoad.skills.map((skill) => skill.name).sort(), ["directory-skill", "literal-space"]);

      const removed = await runPatchedCli(patchedPackage, ["skills", "remove", url, "--directory"], cli);
      assert.equal(removed.code, 0, removed.stderr);
      const afterUrlRemoval = JSON.parse(await readFile(directoryConfigPath, "utf8"));
      assert.deepEqual(afterUrlRemoval[await realpath(plainDirectory)].enabled, [
        ".agents/skills/local",
        "./review-link",
      ]);
      const removedAlias = await runPatchedCli(patchedPackage, ["skills", "remove", url, "--directory"], cli);
      assert.equal(removedAlias.code, 0, removedAlias.stderr);
      assert.deepEqual(JSON.parse(await readFile(directoryConfigPath, "utf8")), JSON.parse(saved));
      await warningLoader.reload();
      assert.ok(!warningLoader.getSkills().diagnostics.some((diagnostic) => diagnostic.path === url));
    }

    // A checkout catalog pin is for one file, not whatever a directory at that path may later contain.
    const pinSource = ".agents/skills/checkout-review.md";
    const pinnedFile = join(await realpath(featureWorktree), pinSource);
    await writeFile(pinnedFile, "---\nname: checkout-review\ndescription: Reviews a checkout.\n---\n");
    const pinOptions = {
      cwd: featureWorktree,
      agentDir: worktreeAgentDir,
      settingsManager: SettingsManager.create(featureWorktree, worktreeAgentDir, { projectTrusted: true }),
    };
    const pinAdd = await runSkillsCommand(["add", "checkout-review", "--directory"], pinOptions);
    assert.equal(pinAdd.exitCode, 0, pinAdd.lines.join("\n"));
    const pinLoader = await reloadDirectory(featureWorktree, { settingsManager: pinOptions.settingsManager });
    assert.deepEqual(
      pinLoader.getSkills().skills.map(({ filePath }) => filePath),
      [pinnedFile],
    );

    await rm(pinnedFile);
    await writeSkill(pinnedFile, "updated-review", "a directory skill fixture");
    await pinLoader.reload();
    assert.deepEqual(pinLoader.getSkills().skills, []);
    assert.ok(
      pinLoader
        .getSkills()
        .diagnostics.some(
          ({ path, message }) => path === pinSource && message.includes("Active skill could not be resolved"),
        ),
    );
    const explicit = await runSkillsCommand(["add", `./${pinSource}`, "--directory"], pinOptions);
    assert.equal(explicit.exitCode, 0, explicit.lines.join("\n"));
    await pinLoader.reload();
    assert.deepEqual(
      pinLoader.getSkills().skills.map(({ name }) => name),
      ["updated-review"],
    );

    const worktreeGlobalConfig = join(worktreeAgentDir, "skills.json");
    await writeFile(worktreeGlobalConfig, JSON.stringify({ enabled: [plainSkill] }));
    assert.deepEqual(
      await directoryPaths(mainCheckout),
      [plainSkill],
      "global wins over directory on a name collision",
    );
    const alias = join(worktreeRoot, "main-alias");
    await linkOnce(await realpath(mainCheckout), alias);
    await writeFile(
      worktreeGlobalConfig,
      JSON.stringify({ enabled: [join(alias, ".agents", "skills", "local", "SKILL.md")] }),
    );
    const deduplicated = await directoryLoad(mainCheckout);
    assert.equal(deduplicated.skills.length, 1, "the same file enabled in two scopes loads only once");
    assert.ok(!deduplicated.diagnostics.some((diagnostic) => diagnostic.type === "collision"));

    // Entry resolution lives in the skill-management module, so DefaultResourceLoader keeps no skill API.
    const entryContext = { cwd, agentDir, settingsManager, resolveResourcePath: (path) => path };
    for (const name of ["package-manifest", "setting-project"]) {
      const { resolved } = await resolveSkillEntryPath(entryContext, name);
      assert.equal(resolved, catalogByName.get(name)?.filePath, name);
    }

    const inactiveAgentDir = join(fixtureRoot, "inactive-agent");
    const sessionSkill = join(inactiveAgentDir, "skills", "session");
    await writeSkill(sessionSkill, "session-skill", "explicit session fixture");
    const inactiveLoader = new DefaultResourceLoader({ cwd, agentDir: inactiveAgentDir, noExtensions: true });
    await inactiveLoader.reload();
    assert.deepEqual(inactiveLoader.getSkills().skills, [], "discovered skills are inactive by default");
    const sessionLoader = new DefaultResourceLoader({
      cwd,
      agentDir: inactiveAgentDir,
      noExtensions: true,
      noSkills: true,
      additionalSkillPaths: [sessionSkill],
    });
    await sessionLoader.reload();
    assert.deepEqual(
      sessionLoader.getSkills().skills.map((skill) => skill.name),
      ["session-skill"],
      "explicit session skills still load with --no-skills",
    );
    const suppressedLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noSkills: true });
    await suppressedLoader.reload();
    assert.deepEqual(suppressedLoader.getSkills().skills, [], "--no-skills suppresses persisted activation");

    const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
    await loader.reload();
    assert.deepEqual(
      loader.getSkills().skills.map((skill) => skill.name),
      ["package-directory", "setting-global"],
      "catalog discovery does not activate skills that were not explicitly enabled",
    );

    const untrustedSettings = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
    const untrustedCatalog = await getSkillCatalog({ cwd, agentDir, settingsManager: untrustedSettings });
    const untrustedByName = new Map(untrustedCatalog.map((skill) => [skill.name, skill]));
    assert.equal(untrustedByName.has("package-manifest"), false);
    assert.equal(untrustedByName.has("setting-project"), false);
    assert.equal(untrustedByName.get("package-choice")?.description, "global package");
    assert.equal(untrustedByName.get("settings-choice")?.description, "global setting");
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    for (const [key, value] of previousGitEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

// Repository-relative activations are project resources, so they follow Pi's own trust rules: they prompt at startup,
// load whenever the project is trusted, and count when a reload saves a session's implicit trust.
test(`pi ${version}: repository-relative skills follow Pi's normal project trust`, async () => {
  await assertCleanPackage(packageRoot, patchDirectory, version);

  const temporaryRoot = await mkdtemp(join(await pathListFixtureBase(), "pi-skills-project-trust-"));
  const previousHome = process.env.HOME;
  const previousSkillBase = process.env.PI_TEST_SKILL_BASE;
  const previousGitEnvironment = repositoryGitEnvironment.map((key) => [key, process.env[key]]);
  try {
    const patchedPackage = join(temporaryRoot, "package");
    await createPatchedPackage(patchedPackage);
    const mainSource = await readFile(join(patchedPackage, "dist/main.js"), "utf8");
    assert.match(
      mainSource,
      /!hasRepositorySkillResources\(sessionCwd\)/u,
      "a session that starts with repository skills resolved trust then, so a reload does not save it implicitly",
    );

    process.env.HOME = join(temporaryRoot, "home");
    for (const key of repositoryGitEnvironment) delete process.env[key];
    const agentDir = join(temporaryRoot, "agent");
    const cwd = join(temporaryRoot, "project");
    await mkdir(cwd, { recursive: true });
    await runGit(cwd, ["init", "--quiet"]);
    await runGit(cwd, ["remote", "add", "origin", "https://example.com/pi-skills/fixture.git"]);
    await writeSkill(join(cwd, "tools", "repo"), "repo", "repository-relative activation");
    await mkdir(agentDir, { recursive: true });
    await writeJson(join(agentDir, "repo-skills.json"), {
      "example.com:pi-skills/fixture": { enabled: ["./tools/repo"] },
    });

    const { DefaultResourceLoader } = await import(
      pathToFileURL(join(patchedPackage, "dist/core/resource-loader.js")).href
    );
    const { SettingsManager } = await import(pathToFileURL(join(patchedPackage, "dist/core/settings-manager.js")).href);
    const load = async (/** @type {boolean} */ projectTrusted) => {
      const loader = new DefaultResourceLoader({
        cwd,
        agentDir,
        noExtensions: true,
        settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted }),
      });
      await loader.reload();
      return loader.getSkills();
    };
    if (process.platform !== "win32") {
      // Fail only the strict checkout probes. The later best-effort skill read still finds the repository.
      const bin = join(temporaryRoot, "git-wrapper");
      const gitWrapper = join(bin, "git");
      const gitLog = join(temporaryRoot, "git-wrapper.log");
      await mkdir(bin);
      await writeFile(
        gitWrapper,
        `#!/bin/sh
case " $* " in
  *" --is-inside-git-dir "*)
    if [ "$GIT_TRACE_SETUP" = 0 ]; then
      printf 'strict failed\\n' >> "$PI_TEST_GIT_LOG"
      exit 42
    fi
    PATH=$PI_TEST_REAL_PATH git "$@"
    status=$?
    printf 'read exited %s\\n' "$status" >> "$PI_TEST_GIT_LOG"
    exit "$status"
    ;;
esac
PATH=$PI_TEST_REAL_PATH
export PATH
exec git "$@"
`,
      );
      await chmod(gitWrapper, 0o755);
      const rpcArgs = ["--no-session", "--no-extensions"];
      const rpc = async (args, env = {}) => {
        const result = await runPatchedEntrypoint(patchedPackage, "rpc-entry.js", args, {
          cwd,
          agentDir,
          env,
          request: { id: "trust-probe", type: "get_commands" },
        });
        assert.equal(result.code, 0, result.stderr);
        const reply = JSON.parse(result.stdout);
        assert.equal(reply.success, true, result.stdout);
        return reply.data.commands.filter(({ source }) => source === "skill").map(({ name }) => name);
      };
      const realPath = process.env.PATH ?? "";
      const env = {
        PATH: `${bin}${delimiter}${realPath}`,
        PI_TEST_REAL_PATH: realPath,
        PI_TEST_GIT_LOG: gitLog,
        GIT_TRACE_SETUP: "",
      };
      assert.deepEqual(await rpc(rpcArgs, env), [], "failed startup checkout probes must not imply trust");
      assert.match(await readFile(gitLog, "utf8"), /strict failed[\s\S]*read exited 0/u);
      assert.deepEqual(await rpc([...rpcArgs, "--approve"], env), ["skill:repo"], "explicit trust still applies");
    }
    // However the host reached its decision, including implicit trust, a trusted project loads the entry.
    assert.deepEqual(
      (await load(true)).skills.map(({ name }) => name),
      ["repo"],
    );
    const untrusted = await load(false);
    assert.deepEqual(untrusted.skills, []);
    assert.ok(untrusted.diagnostics.some(({ message }) => message.includes("use /trust and restart Pi")));

    // A session that started without project resources saves its implicit trust on reload once a repository
    // skill appears, as upstream does when other project resources appear.
    const { InteractiveMode } = await import(
      pathToFileURL(join(patchedPackage, "dist/modes/interactive/interactive-mode.js")).href
    );
    const host = {
      session: { resourceLoader: { noSkills: true } },
      sessionManager: { getCwd: () => cwd },
      autoTrustOnReloadCwd: cwd,
      settingsManager: { isProjectTrusted: () => true },
      runtimeHost: { services: { agentDir } },
      showWarning: (/** @type {string} */ message) => assert.fail(message),
    };
    const maybeSave = () => InteractiveMode.prototype.maybeSaveImplicitProjectTrustAfterReload.call(host);
    // With --no-skills the activation never loads, so it cannot be the reason to save trust.
    assert.equal(maybeSave(), false);
    assert.equal(await exists(join(agentDir, "trust.json")), false);
    const { hasTrustRequiringProjectResources } = await import(
      pathToFileURL(join(patchedPackage, "dist/core/trust-manager.js")).href
    );
    await mkdir(join(cwd, ".agents", "skills"), { recursive: true });
    assert.equal(hasTrustRequiringProjectResources(cwd), true);
    assert.equal(maybeSave(), false, "ordinary project resources cannot authorize a suppressed activation");
    assert.equal(await exists(join(agentDir, "trust.json")), false);
    const repoConfig = join(agentDir, "repo-skills.json");
    process.env.PI_TEST_SKILL_BASE = join(temporaryRoot, "outside");
    await writeJson(repoConfig, { "example.com:pi-skills/fixture": { enabled: ["$PI_TEST_SKILL_BASE/repo"] } });
    assert.equal(maybeSave(), false, "a later environment can resolve the suppressed variable path in the checkout");
    assert.equal(await exists(join(agentDir, "trust.json")), false);
    const { ProjectTrustStore } = await import(pathToFileURL(join(patchedPackage, "dist/core/trust-manager.js")).href);
    await writeFile(repoConfig, "{");
    assert.equal(maybeSave(), false, "an unparseable config may contain suppressed skills once repaired");
    assert.equal(await exists(join(agentDir, "trust.json")), false);
    await rm(repoConfig);
    const directoryConfig = join(agentDir, "directory-skills.json");
    const directoryKey = await realpath(cwd);
    await writeJson(directoryConfig, {
      [directoryKey]: {
        enabled: [
          {
            source: ".agents/skills/review/SKILL.md",
            literal: true,
            projectCatalog: true,
            catalogName: "review",
          },
        ],
      },
    });
    assert.equal(maybeSave(), false, "ordinary project resources cannot authorize a suppressed directory catalog pin");
    assert.equal(await exists(join(agentDir, "trust.json")), false);
    await writeFile(directoryConfig, "{");
    assert.equal(maybeSave(), false, "an unparseable directory config may contain suppressed pins once repaired");
    assert.equal(await exists(join(agentDir, "trust.json")), false);
    await rm(directoryConfig);
    assert.equal(maybeSave(), true, "ordinary project resources still save trust when persisted configs are absent");
    assert.equal(new ProjectTrustStore(agentDir).get(cwd), true);
    await rm(join(agentDir, "trust.json"));
    host.autoTrustOnReloadCwd = cwd;
    await writeJson(repoConfig, { "example.com:pi-skills/fixture": { enabled: ["./tools/repo"] } });
    await rm(join(cwd, ".agents"), { recursive: true });
    host.session.resourceLoader.noSkills = false;
    assert.equal(maybeSave(), true);
    assert.equal(host.autoTrustOnReloadCwd, undefined);
    assert.equal(new ProjectTrustStore(agentDir).get(cwd), true);
  } finally {
    if (previousSkillBase === undefined) delete process.env.PI_TEST_SKILL_BASE;
    else process.env.PI_TEST_SKILL_BASE = previousSkillBase;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    for (const [key, value] of previousGitEnvironment) {
      if (value !== undefined) process.env[key] = value;
    }
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

// A clean package must take its version's patch exactly once, and a rerun must recognise the applied result.
test(
  `pi ${version}: persisted Markdown aliases stay loadable and dedupe by target`,
  { skip: process.platform === "win32" },
  async () => {
    await assertCleanPackage(packageRoot, patchDirectory, version);
    const temporaryRoot = await mkdtemp(join(tmpdir(), "pi-skills-alias-"));
    const previousHome = process.env.HOME;
    try {
      const home = join(await realpath(temporaryRoot), "home");
      process.env.HOME = home;
      const patchedPackage = join(temporaryRoot, "package");
      await createPatchedPackage(patchedPackage);
      const { DefaultResourceLoader } = await import(
        pathToFileURL(join(patchedPackage, "dist/core/resource-loader.js")).href
      );
      const { SettingsManager } = await import(
        pathToFileURL(join(patchedPackage, "dist/core/settings-manager.js")).href
      );
      const cwd = join(home, "checkout");
      await mkdir(cwd, { recursive: true });
      await runGit(cwd, ["init", "--quiet", "--template="]);
      await runGit(cwd, ["remote", "add", "origin", "https://example.com/org/aliases.git"]);
      const target = join(cwd, "review.txt");
      await writeFile(target, "---\nname: review\ndescription: Markdown alias fixture\n---\nReview the code.\n");
      await symlink(target, join(cwd, "review.md"));
      await symlink(target, join(cwd, "other.md"));

      for (const scope of ["directory", "repo"]) {
        const agentDir = join(cwd, `agent-${scope}`);
        const run = async (action, source) => {
          const result = await runPatchedCli(patchedPackage, ["skills", action, source, `--${scope}`], {
            cwd,
            agentDir,
          });
          assert.equal(result.code, 0, result.stderr);
        };
        const configPath = join(agentDir, scope === "directory" ? "directory-skills.json" : "repo-skills.json");
        const config = async () => JSON.parse(await readFile(configPath, "utf8"));
        const reload = async (projectTrusted, checkout = cwd, loaderOptions = {}, inspect = undefined) => {
          const loader = new DefaultResourceLoader({
            ...loaderOptions,
            cwd: checkout,
            agentDir,
            settingsManager: SettingsManager.create(checkout, agentDir, { projectTrusted }),
          });
          inspect?.(loader);
          await loader.reload();
          return loader.getSkills();
        };

        await run("add", "./review.md");
        const first = await config();
        const [key] = Object.keys(first);
        assert.deepEqual(first[key].enabled, ["./review.md"]);
        assert.deepEqual(
          (await reload(true)).skills.map(({ filePath }) => filePath),
          [join(cwd, "review.md")],
        );
        const untrusted = await reload(false);
        assert.equal(untrusted.skills.length, scope === "repo" ? 0 : 1);
        if (scope === "repo") {
          assert.ok(untrusted.diagnostics.some(({ message }) => message.includes("requires project trust")));
        }
        if (scope === "directory") {
          // Like `-e`, explicitly loading a local package contributes its manifest skill files before the overlay.
          const cliPackage = join(cwd, "cli-package");
          const cliAlias = join(cwd, "cli-review.md");
          await mkdir(cliPackage);
          const cliTarget = join(cliPackage, "review.txt");
          await copyFile(target, cliTarget);
          await symlink(cliTarget, cliAlias);
          await writeFile(join(cliPackage, "cli.md"), "---\nname: cli\ndescription: CLI package skill\n---\nCLI.\n");
          await writeJson(join(cliPackage, "package.json"), {
            name: "skills-cli-fixture",
            pi: { skills: ["review.txt", "cli.md"] },
          });
          const loaderOptions = { additionalExtensionPaths: [cliPackage] };
          await run("remove", "./review.md");
          await run("add", "./cli-review.md");
          assert.deepEqual(
            (await reload(true, cwd, loaderOptions)).skills.map(({ filePath }) => filePath),
            [join(cliPackage, "cli.md"), cliAlias],
          );
          assert.deepEqual(
            (await reload(true, cwd, { ...loaderOptions, noSkills: true })).skills.map(({ filePath }) => filePath),
            [join(cliPackage, "cli.md")],
          );
          await run("remove", "./cli-review.md");
          await run("add", "./review.md");
        }
        await run("add", "./other.md");
        assert.deepEqual((await config())[key].enabled, ["./review.md"]);

        // Another checkout can use the original spelling even when it is not a loadable file here.
        const otherCheckout = join(dirname(cwd), "other-checkout");
        const otherSkill = join(otherCheckout, "review.txt", "SKILL.md");
        const skillFiles = async (checkout) => (await reload(true, checkout)).skills.map(({ filePath }) => filePath);
        await writeJson(configPath, { [key]: { enabled: ["./review.txt"] } });
        assert.deepEqual(await skillFiles(cwd), []);
        assert.deepEqual(
          (await reload(true, cwd, { additionalSkillPaths: ["./review.md"] })).skills.map(({ filePath }) => filePath),
          [join(cwd, "review.md")],
          "an unloadable persisted spelling must not shadow an explicit Markdown path",
        );
        if (scope === "repo") {
          await mkdir(dirname(otherSkill), { recursive: true });
          await runGit(otherCheckout, ["init", "--quiet", "--template="]);
          await runGit(otherCheckout, ["remote", "add", "origin", "https://example.com/org/aliases.git"]);
          await copyFile(target, otherSkill);
          assert.deepEqual(await skillFiles(otherCheckout), [otherSkill]);
        }
        await run("add", "./review.md");
        const expected = scope === "repo" ? ["./review.txt", "./review.md"] : ["./review.md"];
        assert.deepEqual((await config())[key].enabled, expected);
        assert.deepEqual(await skillFiles(cwd), [join(cwd, "review.md")]);
        assert.deepEqual(
          (await reload(true, cwd, { additionalSkillPaths: ["./other.md"] })).skills.map(({ filePath }) => filePath),
          [join(cwd, "review.md")],
          "when both spellings load, keep persisted-path precedence",
        );
        if (scope === "repo") assert.deepEqual(await skillFiles(otherCheckout), [otherSkill]);
        await run("remove", "./review.md");
        if (scope === "repo") {
          assert.deepEqual((await config())[key].enabled, ["./review.txt"]);
          assert.deepEqual(await skillFiles(otherCheckout), [otherSkill]);
          await run("remove", "./review.txt");
        }
        assert.deepEqual((await config())[key]?.enabled ?? [], []);
        assert.deepEqual((await reload(true)).skills, []);

        // A spelling inside the checkout must stay anchored when its target is outside it.
        const external = join(cwd, "external.md");
        const externalTarget = join(dirname(cwd), `external-${scope}.txt`);
        await copyFile(target, externalTarget);
        await symlink(externalTarget, external);
        await run("add", "./external.md");
        assert.deepEqual((await config())[key].enabled, ["~/checkout/external.md"]);
        assert.deepEqual(
          (await reload(false)).skills.map(({ filePath }) => filePath),
          [external],
        );
        await rm(external);
        if (scope === "repo") {
          const outsideAlias = join(dirname(cwd), "inward.md");
          await symlink(target, outsideAlias);
          const refused = await runPatchedCli(patchedPackage, ["skills", "add", outsideAlias, "--repo"], {
            cwd,
            agentDir,
          });
          assert.equal(refused.code, 1, refused.stdout);
          assert.match(refused.stderr, /Markdown alias outside its checkout/);
          assert.deepEqual((await config())[key].enabled, ["~/checkout/external.md"]);
        }

        if (scope === "directory") {
          const front = join(cwd, "front");
          const assets = join(cwd, "assets");
          await mkdir(front);
          await mkdir(assets);
          const renamedTarget = join(assets, "review.md");
          await writeFile(renamedTarget, "---\ndescription: Alias without an explicit skill name\n---\nReview.\n");
          const frontAlias = join(front, "review.md");
          await symlink(renamedTarget, frontAlias);
          await run("add", "./front/review.md");
          assert.deepEqual(
            (await reload(true)).skills.map(({ name, baseDir, filePath }) => ({ name, baseDir, filePath })),
            [{ name: "front", baseDir: front, filePath: frontAlias }],
          );
          const txtAlias = join(cwd, "non-markdown.txt");
          await symlink(renamedTarget, txtAlias);
          await writeJson(configPath, { [key]: { enabled: ["./non-markdown.txt"] } });
          assert.deepEqual((await reload(true)).skills, []);
          const explicit = await reload(true, cwd, { additionalSkillPaths: [renamedTarget] });
          assert.deepEqual(
            explicit.skills.map(({ filePath }) => filePath),
            [renamedTarget],
          );
          await run("add", "./front/review.md");
          assert.deepEqual((await config())[key].enabled, ["front/review.md"]);
          await run("add", "./assets/review.md");
          assert.deepEqual((await config())[key].enabled, ["front/review.md"], "two Markdown spellings still dedupe");
          await run("remove", "./assets/review.md");

          const actual = join(cwd, "actual");
          const directoryAlias = join(cwd, "review-alias");
          await mkdir(actual);
          await writeFile(join(actual, "SKILL.md"), "---\ndescription: Directory alias skill\n---\nReview.\n");
          await symlink(actual, directoryAlias, "dir");
          await run("add", "./review-alias");
          assert.deepEqual((await config())[key].enabled, ["./review-alias"]);
          assert.deepEqual(
            (await reload(true)).skills.map(({ name }) => name),
            ["review-alias"],
          );
          await run("remove", "./review-alias");
          const externalHome = join(home, "outside");
          await mkdir(externalHome);
          await writeFile(join(externalHome, "SKILL.md"), "---\ndescription: External directory alias\n---\nReview.\n");
          await rm(directoryAlias);
          await symlink(externalHome, directoryAlias, "dir");
          await run("add", "./review-alias");
          assert.deepEqual((await config())[key].enabled, ["~/checkout/review-alias"]);
          assert.deepEqual(
            (await reload(true)).skills.map(({ name }) => name),
            ["review-alias"],
          );
          await run("remove", "./review-alias");
          await run("add", "./actual");
          assert.deepEqual(
            (await reload(true)).skills.map(({ name }) => name),
            ["actual"],
          );

          // Explicit trailing-space file URLs must be normalized once so Pi's merge does not trim them into a competing symlink.
          if (process.platform !== "win32") {
            const explicitDir = join(cwd, "explicit-space-test");
            await mkdir(explicitDir);
            const trailingDir = join(explicitDir, "review ");
            const reviewMd = join(explicitDir, "review.md");
            const competingLink = join(explicitDir, "review");
            await mkdir(trailingDir);
            await writeFile(reviewMd, "---\nname: explicit-md\ndescription: Explicit markdown skill\n---\nReview.\n");
            await symlink(reviewMd, competingLink);
            const trailingUrl = `${pathToFileURL(explicitDir).href}/review%20`;
            /** @type {string[][]} */
            const mergedPrimaryPaths = [];
            const loadedExplicit = await reload(
              true,
              cwd,
              {
                noSkills: true,
                additionalSkillPaths: [trailingUrl, reviewMd],
              },
              (loader) => {
                const mergePaths = loader.mergePaths.bind(loader);
                loader.mergePaths = (primary, additional) => {
                  mergedPrimaryPaths.push([...primary]);
                  return mergePaths(primary, additional);
                };
              },
            );
            assert.ok(
              mergedPrimaryPaths.some((operands) => {
                const urlIndex = operands.indexOf(trailingUrl);
                const mdIndex = operands.indexOf(reviewMd);
                return urlIndex !== -1 && mdIndex !== -1 && urlIndex < mdIndex;
              }),
              `expected mergePaths to receive ${trailingUrl} before ${reviewMd}, got ${JSON.stringify(mergedPrimaryPaths)}`,
            );
            assert.deepEqual(
              loadedExplicit.skills.map(({ name }) => name),
              ["explicit-md"],
            );
          }

          // Subdirectory `.agents/skills` cannot be activated by bare name for checkout-scoped directory or repo buckets.
          const nestedDir = join(cwd, "nested-sub");
          await writeSkill(join(nestedDir, ".agents", "skills", "sub-only"), "sub-only", "subdirectory skill");
          const rootSkillDir = join(cwd, ".agents", "skills", "root-wide");
          await writeSkill(rootSkillDir, "root-wide", "checkout root skill");
          const { ProjectTrustStore } = await import(
            pathToFileURL(join(patchedPackage, "dist/core/trust-manager.js")).href
          );
          const trustStore = new ProjectTrustStore(agentDir);
          trustStore.set(nestedDir, true);
          trustStore.set(cwd, true);
          for (const targetScope of ["directory", "repo"]) {
            const rejected = await runPatchedCli(patchedPackage, ["skills", "add", "sub-only", `--${targetScope}`], {
              cwd: nestedDir,
              agentDir,
            });
            assert.equal(rejected.code, 1, rejected.stdout);
            assert.match(rejected.stderr, /only discoverable from this working directory/);
          }
          await writeSkill(join(nestedDir, ".agents", "skills", "root-wide"), "root-wide", "nearer catalog skill");
          const acceptedRoot = await runPatchedCli(patchedPackage, ["skills", "add", "root-wide", "--directory"], {
            cwd,
            agentDir,
          });
          assert.equal(acceptedRoot.code, 0, acceptedRoot.stderr);
          for (const launchCwd of [cwd, nestedDir]) {
            const loaded = (await reload(true, launchCwd)).skills.find(({ name }) => name === "root-wide");
            assert.equal(loaded?.filePath, join(rootSkillDir, "SKILL.md"));
          }
          const untrusted = await reload(false, nestedDir);
          assert.equal(
            untrusted.skills.some(({ name }) => name === "root-wide"),
            false,
          );
          for (const args of [["list"], ["search", "root-wide"]]) {
            const catalog = await runPatchedCli(patchedPackage, ["skills", ...args], { cwd: nestedDir, agentDir });
            assert.equal(catalog.code, 0, catalog.stderr);
            assert.match(catalog.stdout, /root-wide\tnearer catalog skill/);
            assert.doesNotMatch(catalog.stdout, /root-wide\tcheckout root skill/);
          }
          await rm(join(rootSkillDir, "SKILL.md"));
          assert.equal(
            (await reload(true, nestedDir)).skills.some(({ name }) => name === "root-wide"),
            false,
          );
          const removedRoot = await runPatchedCli(
            patchedPackage,
            ["skills", "remove", join(rootSkillDir, "SKILL.md"), "--directory"],
            { cwd: nestedDir, agentDir },
          );
          assert.equal(removedRoot.code, 0, removedRoot.stderr);
        }
      }
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  },
);

test(`pi ${version}: interactive /skills uses runtimeHost.services.agentDir for custom SDK hosts`, async () => {
  await assertCleanPackage(packageRoot, patchDirectory, version);
  const temporaryRoot = await mkdtemp(join(tmpdir(), "pi-skills-sdk-agent-dir-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousHome = process.env.HOME;
  try {
    const root = await realpath(temporaryRoot);
    const home = join(root, "home");
    const defaultAgentDir = join(root, "default-agent");
    const customAgentDir = join(root, "custom-agent");
    const cwd = join(root, "workspace");
    process.env.HOME = home;
    process.env.PI_CODING_AGENT_DIR = defaultAgentDir;

    const patchedPackage = join(root, "package");
    await createPatchedPackage(patchedPackage);
    await writeSkill(join(cwd, "review"), "review", "Directory review skill");
    await writeSkill(join(cwd, "extra"), "extra", "Extra directory skill");
    await writeSkill(join(defaultAgentDir, "skills", "default-only"), "default-only", "Default catalog skill");
    await writeSkill(join(customAgentDir, "skills", "custom-only"), "custom-only", "Custom catalog skill");

    const { getAgentDir } = await import(pathToFileURL(join(patchedPackage, "dist/config.js")).href);
    const { DefaultResourceLoader } = await import(
      pathToFileURL(join(patchedPackage, "dist/core/resource-loader.js")).href
    );
    const { SettingsManager } = await import(pathToFileURL(join(patchedPackage, "dist/core/settings-manager.js")).href);
    const { InteractiveMode } = await import(
      pathToFileURL(join(patchedPackage, "dist/modes/interactive/interactive-mode.js")).href
    );
    assert.equal(getAgentDir(), defaultAgentDir);

    const settingsManager = SettingsManager.create(cwd, customAgentDir, { projectTrusted: true });
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir: customAgentDir,
      settingsManager,
      noExtensions: true,
    });
    await loader.reload();
    assert.deepEqual(loader.getSkills().skills, []);

    /** @type {string[]} */
    const outputs = [];
    /** @type {string[]} */
    const warnings = [];
    /** @type {string[]} */
    const errors = [];
    let reloadCount = 0;
    const sessionManager = { getSessionId: () => "sdk-session", getCwd: () => cwd };
    const session = {
      sessionManager,
      resourceLoader: loader,
      isStreaming: false,
      isCompacting: false,
    };
    const host = {
      runtimeHost: { services: { agentDir: customAgentDir } },
      settingsManager,
      session,
      sessionManager,
      handleReloadCommand: async () => {
        reloadCount += 1;
        await loader.reload();
      },
      showWarning: (/** @type {string} */ message) => warnings.push(message),
      showError: (/** @type {string} */ message) => errors.push(message),
      chatContainer: {
        addChild: (/** @type {{ text?: string }} */ child) => {
          if (typeof child.text === "string") outputs.push(child.text);
        },
      },
      ui: { requestRender: () => {} },
    };
    const runInteractive = async (/** @type {string} */ command) => {
      outputs.length = 0;
      warnings.length = 0;
      errors.length = 0;
      await InteractiveMode.prototype.handleSkillsCommand.call(host, command);
      return outputs.join("\n");
    };

    const listed = await runInteractive("/skills list");
    assert.deepEqual(warnings, []);
    assert.deepEqual(errors, []);
    assert.match(listed, /custom-only\tCustom catalog skill/u);
    assert.doesNotMatch(listed, /default-only/u);

    const added = await runInteractive("/skills add ./review --directory");
    assert.deepEqual(warnings, []);
    assert.deepEqual(errors, []);
    assert.match(added, /Enabled .*directory/u);
    assert.equal(reloadCount, 1);
    assert.equal(await exists(join(customAgentDir, "directory-skills.json")), true);
    assert.equal(await exists(join(defaultAgentDir, "directory-skills.json")), false);
    assert.deepEqual(
      loader.getSkills().skills.map(({ name }) => name),
      ["review"],
    );

    const defaultConfig = join(defaultAgentDir, "directory-skills.json");
    await writeJson(defaultConfig, { [cwd]: { enabled: ["./extra"] } });
    const active = await runInteractive("/skills active");
    assert.deepEqual(warnings, []);
    assert.deepEqual(errors, []);
    assert.match(active, /review/u);
    assert.doesNotMatch(active, /extra/u);

    const cliExtra = await runPatchedCli(patchedPackage, ["skills", "add", "./extra", "--directory"], {
      cwd,
      agentDir: customAgentDir,
    });
    assert.equal(cliExtra.code, 0, cliExtra.stderr);
    await runInteractive("/skills reload");
    assert.deepEqual(warnings, []);
    assert.deepEqual(errors, []);
    assert.equal(reloadCount, 2);
    assert.deepEqual(
      loader.getSkills().skills.map(({ name }) => name),
      ["review", "extra"],
    );

    await runInteractive("/skills remove ./extra --directory");
    await runInteractive("/skills remove ./review --directory");
    assert.deepEqual(warnings, []);
    assert.deepEqual(errors, []);
    assert.equal(reloadCount, 4);
    assert.deepEqual(loader.getSkills().skills, []);
    assert.deepEqual(JSON.parse(await readFile(defaultConfig, "utf8")), { [cwd]: { enabled: ["./extra"] } });
    assert.equal(await runInteractive("/skills active"), "Skills: none");
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test(`pi ${version}: the installer applies the patch to a clean package once and then reports it applied`, async () => {
  await assertCleanPackage(packageRoot, patchDirectory, version);

  const temporaryRoot = await mkdtemp(join(tmpdir(), "pi-skills-install-"));
  try {
    const cleanPackage = join(temporaryRoot, "package");
    await copyCleanPackage(cleanPackage);
    const agentDirectory = join(temporaryRoot, "agent");

    const applied = await runInstaller(cleanPackage, agentDirectory);
    assert.equal(applied.code, 0, applied.stderr);
    assert.ok(applied.stdout.includes(`Applied /skills patch for pi ${version}`), applied.stdout);
    await verifyManifest(cleanPackage, "patched.sha256");

    const rerun = await runInstaller(cleanPackage, agentDirectory);
    assert.equal(rerun.code, 0, rerun.stderr);
    assert.ok(rerun.stdout.includes(`/skills patch for pi ${version} is already applied.`), rerun.stdout);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

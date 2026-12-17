import assert from "node:assert/strict";
import { posix, win32 } from "node:path";
import { test } from "node:test";

import {
  configLocation,
  enabledEntries,
  expandEnvironmentVariables,
  getActiveSkillEntries,
  getSkillCatalogDirs,
  resolveActiveSkillPaths,
  looksLikePath,
  normalizeGitRemoteUrl,
  resolveRepoKey,
  handleSkillsInteractive,
  hasRepositoryRelativeSkills,
  runSkillsCommand,
  scopeFromArgs,
  sourceOf,
  updatePersistedSkill,
  usage,
} from "./skill-management-core.ts";

/**
 * Builds a fake {@link SkillEnvironment}. Nothing here touches the real filesystem or runs git, so the tests
 * stay deterministic and side-effect free.
 *
 * @param {object} [options]
 * @param {Record<string, string>} [options.files] Seed file contents keyed by path.
 * @param {Record<string, string>} [options.git] Responses keyed by the joined git argument list.
 * @param {string[]} [options.catalog] Skill names to expose through the catalog.
 * @param {Record<string, string>} [options.variables] Environment variables visible to the module.
 */
function createEnvironment({ files = {}, git = {}, catalog = [], variables = {} } = {}) {
  /** @type {Map<string, string>} */
  const store = new Map(Object.entries(files));
  /** @type {{ path: string; contents: string | undefined }[]} */
  const writes = [];
  /** @type {{ lockfilePath: string; held: boolean }[]} */
  const locks = [];
  /** @type {number[]} */
  const sleeps = [];
  /** @type {string[]} */
  const reported = [];
  /** @type {import("./skill-management-core.ts").SkillEnvironment} */
  const env = {
    fs: {
      existsSync: (path) => store.has(path),
      mkdirSync: () => undefined,
      readFileSync: (path) => {
        const value = store.get(path);
        if (value === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
        return value;
      },
      realpathSync: (path) => path,
      renameSync: (from, to) => {
        const value = store.get(from);
        store.delete(from);
        if (value !== undefined) store.set(to, value);
        writes.push({ path: to, contents: value });
      },
      writeFileSync: (path, data) => store.set(path, data),
    },
    path: {
      dirname: (p) => p.split("/").slice(0, -1).join("/") || "/",
      isAbsolute: (p) => p.startsWith("/"),
      join: (...parts) => parts.join("/").replace(/\/+/g, "/"),
      relative: (from, to) => {
        const fromParts = from.split("/").filter(Boolean);
        const toParts = to.split("/").filter(Boolean);
        let shared = 0;
        while (shared < fromParts.length && shared < toParts.length && fromParts[shared] === toParts[shared]) {
          shared += 1;
        }
        return [...Array.from({ length: fromParts.length - shared }, () => ".."), ...toParts.slice(shared)].join("/");
      },
      resolve: (...parts) => parts.join("/").replace(/\/+/g, "/"),
      sep: "/",
    },
    homedir: () => "/home/dev",
    environmentVariable: (name) => (Object.hasOwn(variables, name) ? variables[name] : undefined),
    execFileSync: (_file, args) => {
      const key = args.slice(2).join(" ");
      const response = git[key];
      if (response === undefined) throw new Error(`no stubbed git response for: ${key}`);
      return response;
    },
    processId: () => 4242,
    lockSync: (_directory, { lockfilePath }) => {
      const lock = { lockfilePath, held: true };
      locks.push(lock);
      return () => {
        lock.held = false;
      };
    },
    sleepSync: (milliseconds) => sleeps.push(milliseconds),
    reportError: (message) => reported.push(message),
    configDirName: ".pi",
    // Mirrors Pi's `resolvePath`: `~` expands to the home directory, and only that, after an optional trim.
    resolvePath: (input, baseDir, { trim }) => {
      const expanded = (trim ? input.trim() : input).replace(/^~(?=\/|$)/, "/home/dev");
      return expanded.startsWith("/") ? expanded : `${baseDir}/${expanded.replace(/^\.\//, "")}`;
    },
    loadSkillsFromDir: () => ({ skills: [] }),
    // Like Pi's loader given explicit paths: each existing path provides a skill named after its last component.
    loadSkills: ({ skillPaths }) => ({
      skills: skillPaths
        .filter((path) => env.fs.existsSync(path))
        .map((path) => ({ name: path.split("/").at(-1) ?? path, description: "", filePath: path })),
    }),
    createSettingsManager: () => ({ isProjectTrusted: () => false }),
    resolvePackageResources: () =>
      Promise.resolve({
        skills: catalog.map((name) => ({
          enabled: true,
          path: `/pkg/${name}`,
          metadata: { origin: "package", source: "local" },
        })),
      }),
  };
  return { env, store, writes, locks, sleeps, reported };
}

/**
 * Catalog entries come back through `loadSkills`, so route the stub through it.
 *
 * @param {import("./skill-management-core.ts").CatalogSkill[]} skills
 */
function withCatalog(skills) {
  const { env, store, writes } = createEnvironment({ catalog: skills.map((skill) => skill.name) });
  env.loadSkills = () => ({ skills });
  return { env, store, writes };
}

/**
 * Serves `local` from `loadSkills` only when it is asked about one of those paths, the way Pi's loader reads
 * just the paths it is given. Any other call falls through to `fallback`.
 *
 * @param {import("./skill-management-core.ts").SkillEnvironment} env
 * @param {Record<string, import("./skill-management-core.ts").CatalogSkill[]>} local Skills keyed by path.
 */
function withLocalSkills(env, local) {
  const fallback = env.loadSkills;
  env.loadSkills = (options) => {
    const [path] = options.skillPaths;
    if (options.skillPaths.length === 1 && path !== undefined && path in local) return { skills: local[path] ?? [] };
    return fallback(options);
  };
}

const localSkill = { name: "local-skill", description: "local skill", filePath: "/work/local-skill/SKILL.md" };

/**
 * Parses a file the test just wrote, failing loudly when it is missing.
 *
 * @param {Map<string, string>} store
 * @param {string} path
 */
function readStored(store, path) {
  const contents = store.get(path);
  assert.ok(contents !== undefined, `expected ${path} to have been written`);
  return JSON.parse(contents);
}

/**
 * Returns a command result's first output line, failing loudly when there is none.
 *
 * @param {import("./skill-management-core.ts").SkillCommandResult} result
 */
function firstLine(result) {
  const [line] = result.lines;
  assert.ok(line !== undefined, "expected at least one output line");
  return line;
}

test("normalizeGitRemoteUrl normalizes SCP-like, URL, and prefixed forms to one key", () => {
  const expected = "github.com:earendil-works/pi";
  for (const url of [
    "git@github.com:earendil-works/pi.git",
    "git@github.com:earendil-works/pi",
    "https://github.com/earendil-works/pi",
    "https://github.com/earendil-works/pi.git",
    "ssh://git@github.com/earendil-works/pi.git",
    "git+https://github.com/earendil-works/pi.git",
    "  https://github.com/earendil-works/pi.git  ",
  ]) {
    assert.equal(normalizeGitRemoteUrl(url), expected, url);
  }
});

test("normalizeGitRemoteUrl lowercases the host but preserves repository path case", () => {
  assert.equal(normalizeGitRemoteUrl("git@GitHub.com:Earendil-Works/Pi.git"), "github.com:Earendil-Works/Pi");
});

test("normalizeGitRemoteUrl normalizes default ports but keeps non-default ones distinct", () => {
  const canonical = "example.com:team/repo";
  assert.equal(normalizeGitRemoteUrl("ssh://git@example.com:22/team/repo.git"), canonical);
  assert.equal(normalizeGitRemoteUrl("git://example.com:9418/team/repo.git"), canonical);
  assert.equal(normalizeGitRemoteUrl("ssh://git@example.com/team/repo.git"), canonical);
  assert.equal(normalizeGitRemoteUrl("ssh://git@example.com:2222/team/repo.git"), "example.com:2222:team/repo");
});

test("normalizeGitRemoteUrl rejects empty and unparseable input", () => {
  for (const value of [undefined, "", "   ", "git+", "not a url"]) {
    assert.equal(normalizeGitRemoteUrl(value), undefined, String(value));
  }
});

test("resolveRepoKey prefers upstream, then origin, then the first remote", () => {
  const both = createEnvironment({
    git: {
      "remote get-url upstream": "git@github.com:upstream/repo.git",
      "remote get-url origin": "git@github.com:origin/repo.git",
    },
  });
  assert.equal(resolveRepoKey(both.env, "/work"), "github.com:upstream/repo");

  const originOnly = createEnvironment({
    git: { "remote get-url origin": "git@github.com:origin/repo.git" },
  });
  assert.equal(resolveRepoKey(originOnly.env, "/work"), "github.com:origin/repo");

  const namedOnly = createEnvironment({
    git: { remote: "fork\nbackup", "remote get-url fork": "git@github.com:fork/repo.git" },
  });
  assert.equal(resolveRepoKey(namedOnly.env, "/work"), "github.com:fork/repo");
});

test("resolveRepoKey falls back to a home-relative local key, then an absolute one", () => {
  const inHome = createEnvironment({ git: { "rev-parse --show-toplevel": "/home/dev/projects/app" } });
  assert.equal(resolveRepoKey(inHome.env, "/work"), "local:~/projects/app");

  const outsideHome = createEnvironment({ git: { "rev-parse --show-toplevel": "/srv/app" } });
  assert.equal(resolveRepoKey(outsideHome.env, "/work"), "local:/srv/app");
});

test("resolveRepoKey returns undefined outside a git repository", () => {
  const { env } = createEnvironment();
  assert.equal(resolveRepoKey(env, "/work"), undefined);
});

test("sourceOf reads strings and the source/path/name fields in precedence order", () => {
  assert.equal(sourceOf("plain"), "plain");
  assert.equal(sourceOf({ source: "a", path: "b", name: "c" }), "a");
  assert.equal(sourceOf({ path: "b", name: "c" }), "b");
  assert.equal(sourceOf({ name: "c" }), "c");
  for (const value of [undefined, null, 42, {}, { source: 7 }]) {
    assert.equal(sourceOf(value), undefined, JSON.stringify(value));
  }
});

test("enabledEntries tolerates malformed configuration shapes", () => {
  assert.deepEqual(enabledEntries({ enabled: ["a"] }), ["a"]);
  for (const value of [undefined, null, "string", [], { enabled: "no" }, {}]) {
    assert.deepEqual(enabledEntries(value), [], JSON.stringify(value));
  }
});

test("scopeFromArgs requires exactly one scope and honours session support", () => {
  assert.equal(scopeFromArgs(["skill", "--global"]), "global");
  assert.equal(scopeFromArgs(["skill", "--repo"]), "repo");
  assert.equal(scopeFromArgs(["skill", "--session"], true), "session");

  assert.throws(() => scopeFromArgs(["skill"]), /exactly one scope/);
  assert.throws(() => scopeFromArgs(["skill", "--global", "--repo"]), /exactly one scope/);
  assert.throws(() => scopeFromArgs(["skill", "--session"]), /exactly one scope/);
});

test("configLocation maps each scope to its configuration file", () => {
  const { env } = createEnvironment({ git: { "remote get-url upstream": "git@github.com:team/repo.git" } });
  assert.deepEqual(configLocation(env, "global", "/work", "/agent"), { path: "/agent/skills.json" });
  assert.deepEqual(configLocation(env, "repo", "/work", "/agent"), {
    path: "/agent/repo-skills.json",
    key: "github.com:team/repo",
  });
  assert.deepEqual(configLocation(env, "session", "/work", "/agent"), {});
});

test("configLocation rejects repository scope outside a git repository", () => {
  const { env } = createEnvironment();
  assert.throws(() => configLocation(env, "repo", "/work", "/agent"), /requires a git repository/);
});

test("updatePersistedSkill adds, deduplicates, and removes global entries", () => {
  const { env, store } = createEnvironment();
  const options = { cwd: "/work", agentDir: "/agent" };

  assert.equal(updatePersistedSkill(env, "add", "alpha", "global", options), true);
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["alpha"]);

  assert.equal(updatePersistedSkill(env, "add", "alpha", "global", options), true);
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["alpha"], "add is idempotent");

  assert.equal(updatePersistedSkill(env, "add", "beta", "global", options), true);
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["alpha", "beta"]);

  assert.equal(updatePersistedSkill(env, "remove", "alpha", "global", options), true);
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["beta"]);

  assert.equal(updatePersistedSkill(env, "remove", "absent", "global", options), false);
});

test("updatePersistedSkill scopes repository entries under the normalized repo key", () => {
  const { env, store } = createEnvironment({
    git: { "remote get-url upstream": "git@github.com:team/repo.git" },
  });
  assert.equal(updatePersistedSkill(env, "add", "alpha", "repo", { cwd: "/work", agentDir: "/agent" }), true);
  assert.deepEqual(readStored(store, "/agent/repo-skills.json"), {
    "github.com:team/repo": { enabled: ["alpha"] },
  });
});

test("updatePersistedSkill writes atomically through a pid-scoped temp file", () => {
  const { env, writes } = createEnvironment();
  updatePersistedSkill(env, "add", "alpha", "global", { cwd: "/work", agentDir: "/agent" });
  assert.deepEqual(
    writes.map((entry) => entry.path),
    ["/agent/skills.json"],
    "the temp file is renamed onto the target",
  );
});

/**
 * An error shaped like the ones `proper-lockfile` throws.
 *
 * @param {string} code
 */
function lockError(code) {
  return Object.assign(new Error(`lock failed: ${code}`), { code });
}

test("updatePersistedSkill holds the configuration lock across the whole read-modify-write", () => {
  const { env, store, locks } = createEnvironment();
  const readFileSync = env.fs.readFileSync;
  const renameSync = env.fs.renameSync;
  /** @type {boolean[]} */
  const heldDuring = [];
  env.fs.readFileSync = (path, encoding) => {
    heldDuring.push(locks.at(-1)?.held === true);
    return readFileSync(path, encoding);
  };
  env.fs.renameSync = (from, to) => {
    heldDuring.push(locks.at(-1)?.held === true);
    renameSync(from, to);
  };
  store.set("/agent/skills.json", JSON.stringify({ enabled: ["alpha"] }));

  assert.equal(updatePersistedSkill(env, "add", "beta", "global", { cwd: "/work", agentDir: "/agent" }), true);
  assert.deepEqual(heldDuring, [true, true], "the read and the rename both happen under the lock");
  assert.deepEqual(locks, [{ lockfilePath: "/agent/skills.json.lock", held: false }], "the lock is released");
});

test("updatePersistedSkill retries while another process holds the lock", () => {
  const { env, store, sleeps } = createEnvironment();
  const lockSync = env.lockSync;
  let attempts = 0;
  env.lockSync = (directory, options) => {
    attempts += 1;
    if (attempts < 3) throw lockError("ELOCKED");
    return lockSync(directory, options);
  };

  assert.equal(updatePersistedSkill(env, "add", "alpha", "global", { cwd: "/work", agentDir: "/agent" }), true);
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [20, 20], "waits between attempts instead of spinning");
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["alpha"]);
});

test("updatePersistedSkill gives up on a lock that stays held, and never retries other lock errors", () => {
  const options = { cwd: "/work", agentDir: "/agent" };

  const held = createEnvironment();
  let heldAttempts = 0;
  held.env.lockSync = () => {
    heldAttempts += 1;
    throw lockError("ELOCKED");
  };
  assert.throws(() => updatePersistedSkill(held.env, "add", "alpha", "global", options), { code: "ELOCKED" });
  assert.equal(heldAttempts, 100);
  assert.equal(held.store.has("/agent/skills.json"), false, "nothing is written without the lock");

  const denied = createEnvironment();
  let deniedAttempts = 0;
  denied.env.lockSync = () => {
    deniedAttempts += 1;
    throw lockError("EACCES");
  };
  assert.throws(() => updatePersistedSkill(denied.env, "add", "alpha", "global", options), { code: "EACCES" });
  assert.equal(deniedAttempts, 1);
  assert.deepEqual(denied.sleeps, []);
});

test("updatePersistedSkill releases the lock when the update fails", () => {
  const { env, store, locks } = createEnvironment();
  store.set("/agent/skills.json", "not json");

  assert.throws(
    () => updatePersistedSkill(env, "add", "alpha", "global", { cwd: "/work", agentDir: "/agent" }),
    /Could not parse \/agent\/skills\.json/,
  );
  assert.equal(locks.length, 1);
  assert.equal(locks[0]?.held, false);
});

/** Releases nothing and fails, the way a compromised `proper-lockfile` lock does. */
function throwingRelease() {
  throw new Error("lock compromised");
}

/** Takes a lock whose release fails. */
function failingRelease() {
  return throwingRelease;
}

test("a failed lock release is reported without replacing the update's result or error", () => {
  const options = { cwd: "/work", agentDir: "/agent" };

  const succeeded = createEnvironment();
  succeeded.env.lockSync = failingRelease;
  assert.equal(updatePersistedSkill(succeeded.env, "add", "alpha", "global", options), true);
  assert.deepEqual(readStored(succeeded.store, "/agent/skills.json").enabled, ["alpha"]);
  assert.deepEqual(succeeded.reported, [
    "Could not release skill configuration lock /agent/skills.json: lock compromised",
  ]);

  const failed = createEnvironment({ files: { "/agent/skills.json": "not json" } });
  failed.env.lockSync = failingRelease;
  assert.throws(() => updatePersistedSkill(failed.env, "add", "alpha", "global", options), /Could not parse/);
  assert.equal(failed.reported.length, 1);
});

test("getActiveSkillEntries reports global and repository scopes", () => {
  const { env } = createEnvironment({
    files: {
      "/agent/skills.json": JSON.stringify({ enabled: ["global-skill"] }),
      "/agent/repo-skills.json": JSON.stringify({
        "github.com:team/repo": { enabled: [{ source: "repo-skill" }] },
      }),
    },
    git: { "remote get-url upstream": "git@github.com:team/repo.git" },
  });

  assert.deepEqual(getActiveSkillEntries(env, { cwd: "/work", agentDir: "/agent" }), [
    { scope: "global", source: "global-skill" },
    { scope: "repo", source: "repo-skill" },
  ]);
});

test("getActiveSkillEntries warns on invalid configuration but throws when strict", () => {
  const files = { "/agent/skills.json": JSON.stringify(["not", "an", "object"]) };
  /** @type {string[]} */
  const warned = [];
  const lenient = createEnvironment({ files });
  assert.deepEqual(
    getActiveSkillEntries(lenient.env, {
      cwd: "/work",
      agentDir: "/agent",
      onWarn: (message) => warned.push(message),
    }),
    [],
  );
  assert.equal(warned.length, 1);
  assert.match(warned[0] ?? "", /Ignoring skill configuration/);

  const strict = createEnvironment({ files });
  assert.throws(
    () => getActiveSkillEntries(strict.env, { cwd: "/work", agentDir: "/agent", strict: true }),
    /Could not parse/,
  );
});

test("getSkillCatalogDirs adds project directories only when the project is trusted", () => {
  const { env } = createEnvironment();
  assert.deepEqual(getSkillCatalogDirs(env, { cwd: "/work", agentDir: "/agent" }), [
    "/agent/skills",
    "/home/dev/.agents/skills",
  ]);

  const trusted = createEnvironment({ git: { "rev-parse --show-toplevel": "/work" } });
  trusted.store.set("/work", "");
  const dirs = getSkillCatalogDirs(trusted.env, { cwd: "/work", agentDir: "/agent", projectTrusted: true });
  assert.ok(dirs.includes("/work/.pi/skills"), "includes the project config directory");
  assert.ok(dirs.includes("/work/.agents/skills"), "includes the project agent skills directory");
});

test("runSkillsCommand reports active skills and an empty state", async () => {
  const { env } = createEnvironment({
    files: { "/agent/skills.json": JSON.stringify({ enabled: ["alpha"] }) },
  });
  const active = await runSkillsCommand(env, ["active"], { cwd: "/work", agentDir: "/agent" });
  assert.equal(active.exitCode, 0);
  assert.deepEqual(active.lines, ["Active skills:", "  global: alpha"]);
  assert.deepEqual(active.activeEntries, [{ scope: "global", source: "alpha" }]);

  const empty = createEnvironment();
  const none = await runSkillsCommand(empty.env, ["active"], { cwd: "/work", agentDir: "/agent" });
  assert.deepEqual(none.lines, ["Skills: none"]);
});

test("resolveActiveSkillPaths reuses package resources resolved by the resource loader", async () => {
  const { env, store } = withCatalog([{ name: "alpha", description: "First", filePath: "/pkg/alpha/SKILL.md" }]);
  store.set("/agent/skills.json", JSON.stringify({ enabled: ["alpha"] }));
  let packageResolutions = 0;
  env.resolvePackageResources = async () => {
    packageResolutions += 1;
    throw new Error("should reuse the resource loader's package resolution");
  };

  const result = await resolveActiveSkillPaths(env, {
    cwd: "/work",
    agentDir: "/agent",
    resolvedSkillResources: [{ enabled: true, path: "/pkg/alpha", metadata: { origin: "package", source: "local" } }],
    resolveResourcePath: (path) => path,
  });

  assert.deepEqual(result, { paths: ["/pkg/alpha/SKILL.md"], diagnostics: [] });
  assert.equal(packageResolutions, 0);
});

test("runSkillsCommand lists and searches the catalog", async () => {
  const { env } = withCatalog([
    { name: "alpha", description: "First skill", filePath: "/pkg/alpha/SKILL.md" },
    { name: "beta", description: "Second skill", filePath: "/pkg/beta/SKILL.md" },
  ]);
  const options = { cwd: "/work", agentDir: "/agent" };

  const listed = await runSkillsCommand(env, ["list"], options);
  assert.deepEqual(listed.lines, ["alpha\tFirst skill", "beta\tSecond skill"]);

  const found = await runSkillsCommand(env, ["search", "second"], options);
  assert.deepEqual(found.lines, ["beta\tSecond skill"]);

  const missing = await runSkillsCommand(env, ["search", "nothing"], options);
  assert.deepEqual(missing.lines, ["No matching skills."]);
});

test("runSkillsCommand maps usage errors to exit code 1", async () => {
  const { env } = createEnvironment();
  const options = { cwd: "/work", agentDir: "/agent" };

  for (const args of [["active", "extra"], ["list", "extra"], ["search"]]) {
    const result = await runSkillsCommand(env, args, options);
    assert.equal(result.exitCode, 1, args.join(" "));
    assert.match(firstLine(result), /^Usage: pi skills/);
  }
});

test("runSkillsCommand returns usage for an unknown or missing subcommand", async () => {
  const { env } = createEnvironment();
  const options = { cwd: "/work", agentDir: "/agent" };

  for (const args of [[], ["bogus"]]) {
    const result = await runSkillsCommand(env, args, options);
    assert.equal(result.exitCode, 1);
    assert.deepEqual(result.lines, usage(false));
  }
  const interactive = await runSkillsCommand(env, ["bogus"], { ...options, allowSession: true });
  assert.deepEqual(interactive.lines, usage(true));
  assert.ok(
    interactive.lines.some((line) => line.includes("reload")),
    "interactive usage documents reload",
  );
});

test("runSkillsCommand rejects add for a skill that is not in the catalog", async () => {
  const { env } = withCatalog([]);
  const result = await runSkillsCommand(env, ["add", "ghost", "--global"], { cwd: "/work", agentDir: "/agent" });
  assert.equal(result.exitCode, 1);
  assert.match(firstLine(result), /not found in the catalog/);
});

test("runSkillsCommand enables a catalog skill and reports removal of a disabled one", async () => {
  const { env, store } = withCatalog([{ name: "alpha", description: "First", filePath: "/pkg/alpha/SKILL.md" }]);
  const options = { cwd: "/work", agentDir: "/agent" };

  const added = await runSkillsCommand(env, ["add", "alpha", "--global"], options);
  assert.equal(added.exitCode, 0);
  assert.deepEqual(added.lines, ["Enabled alpha for global scope."]);
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["alpha"]);

  const removed = await runSkillsCommand(env, ["remove", "alpha", "--global"], options);
  assert.deepEqual(removed.lines, ["Disabled alpha for global scope."]);

  const again = await runSkillsCommand(env, ["remove", "alpha", "--global"], options);
  assert.equal(again.exitCode, 1);
  assert.match(firstLine(again), /not enabled for global scope/);
});

test("runSkillsCommand defers session scope to the caller instead of persisting it", async () => {
  const { env, store } = withCatalog([{ name: "alpha", description: "First", filePath: "/pkg/alpha/SKILL.md" }]);
  const result = await runSkillsCommand(env, ["add", "alpha", "--session"], {
    cwd: "/work",
    agentDir: "/agent",
    allowSession: true,
  });

  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.session, { action: "add", source: "alpha", resolved: "/pkg/alpha/SKILL.md" });
  assert.equal(store.has("/agent/skills.json"), false, "session scope writes nothing to disk");
});

test("runSkillsCommand rejects session scope on the non-interactive surface", async () => {
  const { env } = withCatalog([{ name: "alpha", description: "First", filePath: "/pkg/alpha/SKILL.md" }]);
  const result = await runSkillsCommand(env, ["add", "alpha", "--session"], { cwd: "/work", agentDir: "/agent" });
  assert.equal(result.exitCode, 1);
  // `--session` is not an allowed scope here, so scope parsing rejects it before any usage text is produced.
  assert.deepEqual(result.lines, ["Specify exactly one scope: --global or --repo."]);
});

test("runSkillsCommand rejects extra arguments alongside a scope", async () => {
  const { env } = withCatalog([{ name: "alpha", description: "First", filePath: "/pkg/alpha/SKILL.md" }]);
  const result = await runSkillsCommand(env, ["add", "alpha", "--global", "extra"], {
    cwd: "/work",
    agentDir: "/agent",
  });
  assert.equal(result.exitCode, 1);
  assert.match(firstLine(result), /Usage: pi skills add/);
});

test("looksLikePath distinguishes paths from catalog names", () => {
  for (const value of [
    "./skill",
    "../skill",
    "~/skill",
    "dir/skill",
    "dir\\skill",
    ".hidden",
    "$SKILL_DIR",
    "${SKILLS}",
  ]) {
    assert.equal(looksLikePath(value), true, value);
  }
  for (const value of ["alpha", "alpha-beta", "alpha123"]) {
    assert.equal(looksLikePath(value), false, value);
  }
});

test("path sources resolve against the working directory before being persisted", async () => {
  const { env, store } = createEnvironment();
  env.fs.existsSync = (path) => path === "/work/skills/alpha";

  const result = await runSkillsCommand(env, ["add", "./skills/alpha", "--global"], {
    cwd: "/work",
    agentDir: "/agent",
  });

  assert.equal(result.exitCode, 0);
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["/work/skills/alpha"]);
});

test("expandEnvironmentVariables expands bare and braced references and reports unset ones", () => {
  const { env } = createEnvironment({ variables: { HOME: "/home/dev", SKILLS: "/opt/skills", EMPTY: "" } });

  assert.deepEqual(expandEnvironmentVariables(env, "$HOME/skills/alpha"), {
    value: "/home/dev/skills/alpha",
    unset: [],
  });
  assert.deepEqual(expandEnvironmentVariables(env, "${SKILLS}/alpha"), { value: "/opt/skills/alpha", unset: [] });
  assert.deepEqual(expandEnvironmentVariables(env, "${SKILLS}x/$EMPTY/y"), { value: "/opt/skillsx//y", unset: [] });
  assert.deepEqual(expandEnvironmentVariables(env, "$MISSING/a/${MISSING}/$OTHER"), {
    value: "$MISSING/a/${MISSING}/$OTHER",
    unset: ["MISSING", "OTHER"],
  });
  for (const literal of ["/tmp/price$", "/tmp/$1", "/tmp/${not valid}", "/tmp/plain"]) {
    assert.deepEqual(expandEnvironmentVariables(env, literal), { value: literal, unset: [] }, literal);
  }
});

test("~ and variable spellings are persisted as typed and deduplicate by the path they name", async () => {
  const { env, store } = createEnvironment({ variables: { HOME: "/home/dev", REPOS: "/home/dev/repos" } });
  const existing = new Set(["/home/dev/skills/alpha", "/home/dev/repos/app/.agents/skills/beta/SKILL.md"]);
  env.fs.existsSync = (path) => existing.has(path) || store.has(path);
  const options = { cwd: "/work", agentDir: "/agent" };

  for (const source of ["~/skills/alpha", "$HOME/skills/alpha", "${REPOS}/app/.agents/skills/beta/SKILL.md"]) {
    const result = await runSkillsCommand(env, ["add", source, "--global"], options);
    assert.equal(result.exitCode, 0, result.lines.join("\n"));
  }
  assert.deepEqual(
    readStored(store, "/agent/skills.json").enabled,
    ["~/skills/alpha", "${REPOS}/app/.agents/skills/beta/SKILL.md"],
    "spellings are kept for expansion at load time, and an equivalent spelling is not added twice",
  );

  const removed = await runSkillsCommand(env, ["remove", "$HOME/skills/alpha", "--global"], options);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["${REPOS}/app/.agents/skills/beta/SKILL.md"]);
});

test("a $PWD or $OLDPWD spelling is persisted as the absolute path it named", async () => {
  const { env, store } = createEnvironment({ variables: { PWD: "/srv/project", OLDPWD: "/srv/previous" } });
  env.fs.existsSync = (path) =>
    path === "/srv/project/skills/alpha" || path === "/srv/previous/beta" || store.has(path);

  for (const source of ["$PWD/skills/alpha", "${OLDPWD}/beta"]) {
    const result = await runSkillsCommand(env, ["add", source, "--global"], { cwd: "/work", agentDir: "/agent" });
    assert.equal(result.exitCode, 0, result.lines.join("\n"));
  }
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, [
    "/srv/project/skills/alpha",
    "/srv/previous/beta",
  ]);
});

test("other global paths are persisted absolute, under ~ when they are in the home directory", async () => {
  const { env, store } = createEnvironment({
    git: { "rev-parse --show-toplevel": "/home/dev/repos/app" },
  });
  const existing = new Set(["/home/dev/work/skills/alpha", "/home/dev/repos/app/.agents/skills/beta", "/srv/gamma"]);
  env.fs.existsSync = (path) => existing.has(path) || store.has(path);

  /** @type {[cwd: string, source: string][]} */
  const cases = [
    ["/home/dev/work", "./skills/alpha"],
    ["/home/dev/repos/app", ".agents/skills/beta"],
    ["/srv", "./gamma"],
  ];
  for (const [cwd, source] of cases) {
    const result = await runSkillsCommand(env, ["add", source, "--global"], { cwd, agentDir: "/agent" });
    assert.equal(result.exitCode, 0, result.lines.join("\n"));
  }
  assert.deepEqual(
    readStored(store, "/agent/skills.json").enabled,
    ["~/work/skills/alpha", "~/repos/app/.agents/skills/beta", "/srv/gamma"],
    "a global path inside a repository is not stored repository-relative",
  );
});

const trustRequiredMessage = "Repository-relative active skill requires project trust; use /trust and restart Pi";

/**
 * Stubs git for a repository whose checkouts live at different roots, as clones and worktrees do.
 *
 * @param {import("./skill-management-core.ts").SkillEnvironment} env
 * @param {Record<string, string>} roots Checkout root keyed by every working directory used in the test.
 */
function withCheckouts(env, roots) {
  env.execFileSync = (_file, args) => {
    const [, cwd = "", ...rest] = args;
    const command = rest.join(" ");
    if (command === "remote get-url upstream") return "git@github.com:team/app.git";
    if (command === "rev-parse --show-toplevel" && roots[cwd] !== undefined) return roots[cwd];
    throw new Error(`no stubbed git response for: ${cwd} ${command}`);
  };
}

test("a repository path inside the checkout is persisted relative to the checkout root", async () => {
  const { env, store } = createEnvironment();
  env.path = posix;
  withCheckouts(env, { "/home/dev/app": "/home/dev/app", "/home/dev/app/docs": "/home/dev/app" });
  const existing = new Set([
    "/home/dev/app/.agents/skills/alpha",
    "/home/dev/app/beta",
    "/home/dev/shared/gamma",
    "/home/dev/app/docs/delta",
    "/home/dev/app/~/epsilon",
  ]);
  env.fs.existsSync = (path) => existing.has(path) || store.has(path);

  /** @type {[cwd: string, source: string][]} */
  const cases = [
    ["/home/dev/app", ".agents/skills/alpha"],
    ["/home/dev/app", "~/app/beta"],
    ["/home/dev/app", "~/shared/gamma"],
    ["/home/dev/app/docs", "./delta"],
    ["/home/dev/app", "./~/epsilon"],
  ];
  for (const [cwd, source] of cases) {
    const result = await runSkillsCommand(env, ["add", source, "--repo"], { cwd, agentDir: "/agent" });
    assert.equal(result.exitCode, 0, result.lines.join("\n"));
  }

  // Every checkout-relative entry is stored with `./`, so a directory literally named `~` stays in the checkout.
  assert.deepEqual(readStored(store, "/agent/repo-skills.json")["github.com:team/app"].enabled, [
    "./.agents/skills/alpha",
    "./beta",
    "~/shared/gamma",
    "./docs/delta",
    "./~/epsilon",
  ]);
  const loaded = await resolveActiveSkillPaths(env, {
    cwd: "/home/dev/app",
    agentDir: "/agent",
    settingsManager: { isProjectTrusted: () => true },
    resolvedSkillResources: [],
    resolveResourcePath: (/** @type {string} */ path) => env.resolvePath(path, "/home/dev/app", { trim: true }),
  });
  assert.deepEqual(loaded.diagnostics, []);
  assert.ok(loaded.paths.includes("/home/dev/app/~/epsilon"), "a directory named ~ stays in the checkout");
  assert.ok(!loaded.paths.includes("/home/dev/epsilon"));
});

test("a repository-relative entry resolves in, and is removable from, any checkout of the repository", async () => {
  const { env, store } = createEnvironment({
    files: {
      "/agent/repo-skills.json": JSON.stringify({ "github.com:team/app": { enabled: [".agents/skills/alpha"] } }),
      "/home/dev/worktrees/feature/.agents/skills/alpha": "",
    },
  });
  withCheckouts(env, {
    "/home/dev/worktrees/feature": "/home/dev/worktrees/feature",
    "/home/dev/worktrees/feature/src": "/home/dev/worktrees/feature",
  });

  const resolved = await resolveActiveSkillPaths(env, {
    cwd: "/home/dev/worktrees/feature/src",
    agentDir: "/agent",
    settingsManager: { isProjectTrusted: () => true },
    resolvedSkillResources: [],
    resolveResourcePath: (path) => env.resolvePath(path, "/home/dev/worktrees/feature/src", { trim: true }),
  });
  assert.deepEqual(resolved, { paths: ["/home/dev/worktrees/feature/.agents/skills/alpha"], diagnostics: [] });

  const removed = await runSkillsCommand(
    env,
    ["remove", "/home/dev/worktrees/feature/.agents/skills/alpha", "--repo"],
    {
      cwd: "/home/dev/worktrees/feature/src",
      agentDir: "/agent",
    },
  );
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/repo-skills.json")["github.com:team/app"].enabled, []);
});

test("an unresolvable repository-relative entry says what it resolves against", async () => {
  const { env } = createEnvironment({
    files: {
      "/agent/repo-skills.json": JSON.stringify({ "github.com:team/app": { enabled: ["skills/missing"] } }),
    },
  });
  withCheckouts(env, { "/home/dev/app": "/home/dev/app" });

  const result = await resolveActiveSkillPaths(env, {
    cwd: "/home/dev/app",
    agentDir: "/agent",
    settingsManager: { isProjectTrusted: () => true },
    resolvedSkillResources: [],
    resolveResourcePath: (path) => env.resolvePath(path, "/home/dev/app", { trim: true }),
  });

  assert.deepEqual(result.diagnostics, [
    {
      type: "warning",
      message:
        "Active skill could not be resolved: relative repository paths resolve against the root of the current checkout",
      path: "skills/missing",
    },
  ]);
});

test("checkout-relative activation uses current checkout trust, with an untrusted manager fallback", async () => {
  const { env, store, writes } = createEnvironment({
    variables: { RELATIVE_SKILLS: "skills" },
    files: {
      "/agent/skills.json": JSON.stringify({ enabled: ["/personal/alpha", "./global-skill"] }),
      "/agent/repo-skills.json": JSON.stringify({
        "github.com:team/app": {
          enabled: ["./skills/alpha", "${RELATIVE_SKILLS}/beta", "/shared/alpha", "~/skills/alpha"],
        },
      }),
      "/personal/alpha": "",
      "/shared/alpha": "",
      "/home/dev/skills/alpha": "",
    },
  });
  env.path = posix;
  withCheckouts(env, { "/trusted/src": "/trusted", "/second/src": "/second" });
  for (const root of ["/trusted", "/second"]) {
    store.set(`${root}/skills/alpha`, "");
    store.set(`${root}/skills/beta`, "");
    store.set(`${root}/src/global-skill`, "");
  }
  let fallbackTrusted = false;
  env.createSettingsManager = () => ({ isProjectTrusted: () => fallbackTrusted });
  /** @type {[string, import("./skill-management-core.ts").SettingsManagerLike | undefined, boolean][]} */
  const cases = [
    ["/trusted/src", { isProjectTrusted: () => true }, false],
    ["/second/src", { isProjectTrusted: () => false }, true],
    ["/second/src", undefined, false],
    ["/second/src", undefined, true],
  ];
  for (const [cwd, manager, fallback] of cases) {
    fallbackTrusted = fallback;
    const trusted = manager?.isProjectTrusted() ?? fallback;
    const root = cwd.replace(/\/src$/, "");
    const result = await resolveActiveSkillPaths(env, {
      cwd,
      agentDir: "/agent",
      ...(manager ? { settingsManager: manager } : {}),
      resolvedSkillResources: [],
      resolveResourcePath: (path) => {
        assert.notEqual(path, "./skills/alpha", "checkout-relative entries bypass the cwd resolver");
        return env.resolvePath(path, cwd, { trim: true });
      },
    });
    assert.deepEqual(result.paths, [
      "/personal/alpha",
      `${cwd}/global-skill`,
      ...(trusted ? [`${root}/skills/alpha`, `${root}/skills/beta`] : []),
      "/shared/alpha",
      "/home/dev/skills/alpha",
    ]);
    assert.deepEqual(
      result.diagnostics,
      trusted
        ? []
        : ["./skills/alpha", "${RELATIVE_SKILLS}/beta"].map((path) => ({
            type: "warning",
            message: trustRequiredMessage,
            path,
          })),
    );
  }
  assert.deepEqual(writes, [], "denied entries are not removed from configuration");
});

test("Windows tilde-backslash repo entries stay portable and anchored without checkout trust", async () => {
  const { env, store } = createEnvironment({
    git: { "remote get-url upstream": "git@github.com:team/app.git", "rev-parse --show-toplevel": "C:\\work\\app" },
  });
  env.path = win32;
  env.homedir = () => "C:\\Users\\dev";
  env.resolvePath = (input, cwd) => win32.resolve(cwd, input.trim().replace(/^~(?=[/\\\\]|$)/, env.homedir()));
  const source = "~\\skills\\alpha";
  const resolved = "C:\\Users\\dev\\skills\\alpha";
  store.set(resolved, "");
  const options = { cwd: "C:\\work\\app\\src", agentDir: "C:\\agent" };
  const config = win32.join(options.agentDir, "repo-skills.json");

  const added = await runSkillsCommand(env, ["add", source, "--repo"], options);
  assert.equal(added.exitCode, 0, added.lines.join("\n"));
  assert.deepEqual(readStored(store, config)["github.com:team/app"].enabled, [source]);
  assert.deepEqual(
    await resolveActiveSkillPaths(env, {
      ...options,
      resolveResourcePath: (path) => env.resolvePath(path, options.cwd, { trim: true }),
    }),
    { paths: [resolved], diagnostics: [] },
  );
  const removed = await runSkillsCommand(env, ["remove", source, "--repo"], options);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, config)["github.com:team/app"].enabled, []);
});

test("POSIX tilde-backslash paths are checkout-relative, not portable home spellings", async () => {
  const source = "~\\skills\\alpha";
  const { env, store } = createEnvironment({ files: { [`/work/${source}`]: "" } });
  const options = { cwd: "/work", agentDir: "/agent" };
  const added = await runSkillsCommand(env, ["add", source, "--global"], options);
  assert.equal(added.exitCode, 0, added.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, [`/work/${source}`]);

  store.set("/agent/skills.json", JSON.stringify({ enabled: [] }));
  store.set("/agent/repo-skills.json", JSON.stringify({ "github.com:team/app": { enabled: [source] } }));
  withCheckouts(env, { "/work": "/work" });
  const result = await resolveActiveSkillPaths(env, {
    ...options,
    resolveResourcePath: (path) => env.resolvePath(path, options.cwd, { trim: true }),
  });
  assert.deepEqual(result.paths, []);
  assert.deepEqual(result.diagnostics, [{ type: "warning", message: trustRequiredMessage, path: source }]);
});

test("persistent removal expands raw spellings once, not dollar components in the resolved identity", async () => {
  for (const scope of /** @type {const} */ (["global", "repo"])) {
    const enabled = ["${SKILLS}/alpha", "/opt/other/alpha"];
    const config = scope === "global" ? "/agent/skills.json" : "/agent/repo-skills.json";
    const { env, store } = createEnvironment({
      variables: { SKILLS: "/opt/$LEAF", LEAF: "other" },
      files: {
        [config]: JSON.stringify(scope === "global" ? { enabled } : { "github.com:team/app": { enabled } }),
        "/opt/$LEAF/alpha": "",
        "/opt/other/alpha": "",
      },
    });
    withCheckouts(env, { "/work": "/work" });
    const result = await runSkillsCommand(env, ["remove", "$SKILLS/alpha", `--${scope}`], {
      cwd: "/work",
      agentDir: "/agent",
    });
    assert.equal(result.exitCode, 0, result.lines.join("\n"));
    const stored = readStored(store, config);
    assert.deepEqual((scope === "global" ? stored : stored["github.com:team/app"]).enabled, ["/opt/other/alpha"]);
  }
});

test("adding a missing relative path reports it without blaming relative resolution", async () => {
  const { env } = createEnvironment();
  const result = await runSkillsCommand(env, ["add", "./missing", "--global"], { cwd: "/work", agentDir: "/agent" });
  assert.equal(result.exitCode, 1);
  assert.equal(firstLine(result), "Skill not found in the catalog or at an existing path: ./missing");
});

test("adding a path with an unset variable names the variable and persists nothing", async () => {
  const { env, store } = createEnvironment();

  const result = await runSkillsCommand(env, ["add", "${SKILLS_HOME}/alpha", "--global"], {
    cwd: "/work",
    agentDir: "/agent",
  });

  assert.equal(result.exitCode, 1);
  assert.equal(
    firstLine(result),
    "Skill not found in the catalog or at an existing path: ${SKILLS_HOME}/alpha (environment variable $SKILLS_HOME is not set)",
  );
  assert.equal(store.has("/agent/skills.json"), false);
});

test("a path that literally contains $ is still addable when the variable is unset", async () => {
  const { env, store } = createEnvironment();
  env.fs.existsSync = (path) => path === "/srv/$skills/alpha" || store.has(path);

  const result = await runSkillsCommand(env, ["add", "/srv/$skills/alpha", "--global"], {
    cwd: "/work",
    agentDir: "/agent",
  });

  assert.equal(result.exitCode, 0, result.lines.join("\n"));
  // The resolved path is saved as literal, so setting $skills later cannot redirect it.
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, [{ source: "/srv/$skills/alpha", literal: true }]);
});

test("persisted ~ and variable entries resolve, and unresolvable path entries explain why", async () => {
  const { env } = createEnvironment({
    variables: { SKILLS: "/opt/skills" },
    files: {
      "/agent/skills.json": JSON.stringify({
        enabled: ["${SKILLS}/alpha", "~/skills/beta", "$UNSET_DIR/gamma", ".agents/skills/delta/SKILL.md", "/gone"],
      }),
      "/opt/skills/alpha": "",
      "/home/dev/skills/beta": "",
    },
  });

  const result = await resolveActiveSkillPaths(env, {
    cwd: "/elsewhere",
    agentDir: "/agent",
    resolvedSkillResources: [],
    resolveResourcePath: (path) => env.resolvePath(path, "/elsewhere", { trim: true }),
  });

  assert.deepEqual(result.paths, ["/opt/skills/alpha", "/home/dev/skills/beta"]);
  assert.deepEqual(result.diagnostics, [
    {
      type: "warning",
      message: "Active skill could not be resolved: environment variable $UNSET_DIR is not set",
      path: "$UNSET_DIR/gamma",
    },
    {
      type: "warning",
      message:
        "Active skill could not be resolved: relative paths resolve against the working directory; remove it, then add it again to store its absolute path",
      path: ".agents/skills/delta/SKILL.md",
    },
    { type: "warning", message: "Active skill could not be resolved", path: "/gone" },
  ]);
});

test("removing an absolute path also removes an entry stored with an equivalent variable spelling", async () => {
  const { env, store } = createEnvironment({
    variables: { HOME: "/home/dev" },
    files: { "/agent/skills.json": JSON.stringify({ enabled: ["$HOME/skills/alpha", "other"] }) },
  });

  const result = await runSkillsCommand(env, ["remove", "/home/dev/skills/alpha", "--global"], {
    cwd: "/work",
    agentDir: "/agent",
  });

  assert.equal(result.exitCode, 0, result.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["other"]);
});

test("a bare source naming an existing path is persisted as that path, and other bare names stay names", async () => {
  const { env, store } = withCatalog([{ name: "alpha", description: "catalog skill", filePath: "/pkg/alpha" }]);
  withLocalSkills(env, { "/work/local-skill": [localSkill] });
  env.fs.existsSync = (path) => path === "/work/local-skill" || store.has(path);
  const options = { cwd: "/work", agentDir: "/agent" };

  assert.equal((await runSkillsCommand(env, ["add", "local-skill", "--global"], options)).exitCode, 0);
  assert.equal((await runSkillsCommand(env, ["add", "alpha", "--global"], options)).exitCode, 0);
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["/work/local-skill", "alpha"]);

  assert.equal((await runSkillsCommand(env, ["remove", "local-skill", "--global"], options)).exitCode, 0);
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["alpha"]);
});

test("a local folder without skills does not shadow a catalog skill of the same name", async () => {
  const { env, store } = withCatalog([{ name: "alpha", description: "catalog skill", filePath: "/pkg/alpha" }]);
  withLocalSkills(env, { "/work/alpha": [], "/work/ghost": [] });
  env.fs.existsSync = (path) => path === "/work/alpha" || path === "/work/ghost" || store.has(path);
  const options = { cwd: "/work", agentDir: "/agent" };

  const added = await runSkillsCommand(env, ["add", "alpha", "--global"], options);
  assert.equal(added.exitCode, 0, added.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["alpha"], "the catalog name is persisted");

  const ghost = await runSkillsCommand(env, ["add", "ghost", "--global"], options);
  assert.equal(ghost.exitCode, 1, "a skill-less folder that is not a catalog skill is not addable");
  assert.match(firstLine(ghost), /Skill not found in the catalog or at an existing path: ghost/);

  const explicit = await runSkillsCommand(env, ["add", "./alpha", "--global"], options);
  assert.equal(explicit.exitCode, 1, "an explicit path that loads no skill is not addable either");
  assert.equal(firstLine(explicit), "No loadable skill found at ./alpha.");
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["alpha"]);
});

test("a bare name prefers a catalog skill over a local skill folder of the same name", async () => {
  const catalogAlpha = { name: "alpha", description: "catalog skill", filePath: "/pkg/alpha/SKILL.md" };
  const { env, store } = withCatalog([catalogAlpha]);
  let packageResolutions = 0;
  const resolvePackageResources = env.resolvePackageResources;
  env.resolvePackageResources = (options) => {
    packageResolutions += 1;
    return resolvePackageResources(options);
  };
  withLocalSkills(env, { "/work/alpha": [{ ...catalogAlpha, filePath: "/work/alpha/SKILL.md" }] });
  env.fs.existsSync = (path) => path === "/work/alpha" || store.has(path);
  const options = { cwd: "/work", agentDir: "/agent" };

  const added = await runSkillsCommand(env, ["add", "alpha", "--global"], options);
  assert.equal(added.exitCode, 0, added.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["alpha"], "the catalog name is persisted");
  assert.equal(packageResolutions, 1, "the add command builds its catalog only once");

  const explicit = await runSkillsCommand(env, ["add", "./alpha", "--global"], options);
  assert.equal(explicit.exitCode, 0, "the local folder stays reachable through an explicit path");
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["alpha", "/work/alpha"]);

  assert.equal((await runSkillsCommand(env, ["remove", "alpha", "--global"], options)).exitCode, 0);
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["/work/alpha"], "remove targets the name");
});

test("removing a bare name never resolves packages, and prefers the stored catalog name", async () => {
  const catalogAlpha = { name: "alpha", description: "catalog skill", filePath: "/pkg/alpha/SKILL.md" };
  const { env, store } = withCatalog([catalogAlpha]);
  withLocalSkills(env, { "/work/alpha": [{ ...catalogAlpha, filePath: "/work/alpha/SKILL.md" }] });
  env.fs.existsSync = (path) => path === "/work/alpha" || store.has(path);
  store.set("/agent/skills.json", JSON.stringify({ enabled: ["alpha", "/work/alpha"] }));
  let resolutions = 0;
  env.resolvePackageResources = () => {
    resolutions += 1;
    return Promise.reject(new Error("package resolution must not run during removal"));
  };
  const options = { cwd: "/work", agentDir: "/agent" };

  const removed = await runSkillsCommand(env, ["remove", "alpha", "--global"], options);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["/work/alpha"]);

  const again = await runSkillsCommand(env, ["remove", "alpha", "--global"], options);
  assert.equal(again.exitCode, 0, again.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, []);
  assert.equal(resolutions, 0);
});

test("a bare source persisted as a path stays removable by its name after the path is deleted", async () => {
  const { env, store } = createEnvironment();
  withLocalSkills(env, { "/work/local-skill": [localSkill] });
  let pathExists = true;
  env.fs.existsSync = (path) => (path === "/work/local-skill" ? pathExists : store.has(path));
  const options = { cwd: "/work", agentDir: "/agent" };

  assert.equal((await runSkillsCommand(env, ["add", "local-skill", "--global"], options)).exitCode, 0);
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["/work/local-skill"]);

  pathExists = false;
  const removed = await runSkillsCommand(env, ["remove", "local-skill", "--global"], options);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, []);
});

test("removing a bare name prefers a catalog-name entry over a deleted path with the same spelling", async () => {
  const { env, store } = createEnvironment({
    files: { "/agent/skills.json": JSON.stringify({ enabled: ["/work/local-skill", "local-skill"] }) },
  });
  const options = { cwd: "/work", agentDir: "/agent" };

  assert.equal((await runSkillsCommand(env, ["remove", "local-skill", "--global"], options)).exitCode, 0);
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["/work/local-skill"]);

  assert.equal((await runSkillsCommand(env, ["remove", "local-skill", "--global"], options)).exitCode, 0);
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, []);

  const missing = await runSkillsCommand(env, ["remove", "local-skill", "--global"], options);
  assert.equal(missing.exitCode, 1);
  assert.match(firstLine(missing), /Skill is not enabled for global scope: local-skill/);
});

test("a persisted catalog name is compared literally, whatever exists in the current directory", async () => {
  const { env, store } = withCatalog([{ name: "alpha", description: "catalog skill", filePath: "/pkg/alpha" }]);
  store.set("/agent/skills.json", JSON.stringify({ enabled: ["alpha"] }));
  env.fs.existsSync = (path) => path === "/work/alpha" || store.has(path);
  const options = { cwd: "/work", agentDir: "/agent" };

  const added = await runSkillsCommand(env, ["add", "./alpha", "--global"], options);
  assert.equal(added.exitCode, 0, added.lines.join("\n"));
  assert.deepEqual(
    readStored(store, "/agent/skills.json").enabled,
    ["alpha", "/work/alpha"],
    "a local folder named like a catalog skill does not make the path a duplicate of the name",
  );

  assert.equal((await runSkillsCommand(env, ["remove", "./alpha", "--global"], options)).exitCode, 0);
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["alpha"], "removing the path keeps the name");

  const removed = await runSkillsCommand(env, ["remove", "alpha", "--global"], options);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, [], "the catalog name is still removable");
});

/**
 * Builds an interactive context that records what the command did.
 *
 * @param {import("./skill-management-core.ts").SkillEnvironment} env
 * @param {{ additionalSkillPaths?: string[] | undefined }} [options]
 */
function createInteractiveContext(env, options = {}) {
  // Read the key rather than defaulting the parameter, so a test can pass `undefined` deliberately to model
  // a resource loader that exposes no session list.
  const additionalSkillPaths = "additionalSkillPaths" in options ? options.additionalSkillPaths : [];
  /** @type {{ reloads: number; warnings: string[]; errors: string[]; output: string[] }} */
  const calls = { reloads: 0, warnings: [], errors: [], output: [] };
  /** @type {import("./skill-management-core.ts").InteractiveSkillsContext} */
  const context = {
    cwd: "/work",
    agentDir: "/agent",
    settingsManager: env.createSettingsManager("/work", "/agent"),
    additionalSkillPaths,
    resolveResourcePath: (path) => (path.startsWith("/") ? path : `/work/${path.replace(/^\.\//, "")}`),
    isBusy: () => false,
    reload: () => {
      calls.reloads += 1;
      return Promise.resolve();
    },
    showWarning: (message) => calls.warnings.push(message),
    showError: (message) => calls.errors.push(message),
    showOutput: (message) => calls.output.push(message),
  };
  return { context, calls };
}

test("/skills reload reloads and produces no other output", async () => {
  const { env } = createEnvironment();
  const { context, calls } = createInteractiveContext(env);
  await handleSkillsInteractive(env, "/skills reload", context);
  assert.equal(calls.reloads, 1);
  assert.deepEqual(calls.output, []);
  assert.deepEqual(calls.warnings, []);
});

test("/skills reload tolerates surrounding whitespace", async () => {
  const { env } = createEnvironment();
  const { context, calls } = createInteractiveContext(env);
  await handleSkillsInteractive(env, "/skills   reload  ", context);
  assert.equal(calls.reloads, 1);
});

test("/skills reload with an extra argument shows usage instead of reloading", async () => {
  const { env } = createEnvironment();
  const { context, calls } = createInteractiveContext(env);
  await handleSkillsInteractive(env, "/skills reload now", context);
  assert.equal(calls.reloads, 0, "an unrecognized invocation must not reload");
  assert.equal(calls.warnings.length, 1);
  assert.match(calls.warnings[0] ?? "", /^Usage: \/skills/);
});

test("/skills without a subcommand shows usage instead of reloading", async () => {
  const { env } = createEnvironment();
  const { context, calls } = createInteractiveContext(env);
  await handleSkillsInteractive(env, "/skills", context);
  assert.equal(calls.reloads, 0);
  assert.equal(calls.warnings.length, 1);
  assert.match(calls.warnings[0] ?? "", /^Usage: \/skills/);
});

test("/skills active includes session paths alongside persisted scopes", async () => {
  const { env } = createEnvironment({
    files: { "/agent/skills.json": JSON.stringify({ enabled: ["global-skill"] }) },
  });
  const { context, calls } = createInteractiveContext(env, { additionalSkillPaths: ["/tmp/session-skill"] });
  await handleSkillsInteractive(env, "/skills active", context);
  assert.deepEqual(calls.output, [
    ["Active skills:", "  global: global-skill", "  session: /tmp/session-skill"].join("\n"),
  ]);
});

test("/skills add --session activates for the session and reloads", async () => {
  const { env } = withCatalog([{ name: "alpha", description: "First", filePath: "/pkg/alpha/SKILL.md" }]);
  /** @type {string[]} */
  const paths = [];
  const { context, calls } = createInteractiveContext(env, { additionalSkillPaths: paths });
  await handleSkillsInteractive(env, "/skills add alpha --session", context);
  assert.deepEqual(paths, ["/pkg/alpha/SKILL.md"], "the loader's list is mutated in place");
  assert.deepEqual(calls.output, ["Enabled /pkg/alpha/SKILL.md for this session."]);
  assert.equal(calls.reloads, 1);
});

test("/skills remove --session deactivates without resolving packages", async () => {
  const { env } = withCatalog([{ name: "alpha", description: "First", filePath: "/pkg/alpha/SKILL.md" }]);
  const paths = ["/pkg/alpha/SKILL.md"];
  const { context, calls } = createInteractiveContext(env, { additionalSkillPaths: paths });
  let packageResolutions = 0;
  env.resolvePackageResources = () => {
    packageResolutions += 1;
    return Promise.reject(new Error("package resolution must not run during session removal"));
  };

  await handleSkillsInteractive(env, "/skills remove alpha --session", context);
  assert.deepEqual(paths, [], "the loader's list is mutated in place");
  assert.deepEqual(calls.output, ["Disabled alpha for this session."]);
  assert.equal(packageResolutions, 0);
});

test("/skills remove --session matches resolved path inputs without resolving packages", async () => {
  const { env } = createEnvironment();
  const paths = ["/work/alpha"];
  const { context, calls } = createInteractiveContext(env, { additionalSkillPaths: paths });
  env.resolvePackageResources = () =>
    Promise.reject(new Error("package resolution must not run during session removal"));

  await handleSkillsInteractive(env, "/skills remove ./alpha --session", context);
  assert.deepEqual(paths, []);
  assert.deepEqual(calls.errors, []);
  assert.deepEqual(calls.output, ["Disabled /work/alpha for this session."]);
});

test("/skills add and remove --session expand variables in path inputs", async () => {
  const { env } = createEnvironment({ variables: { SKILLS: "/opt/skills" } });
  env.fs.existsSync = (path) => path === "/opt/skills/alpha";
  /** @type {string[]} */
  const paths = [];
  const { context, calls } = createInteractiveContext(env, { additionalSkillPaths: paths });

  await handleSkillsInteractive(env, "/skills add ${SKILLS}/alpha --session", context);
  assert.deepEqual(calls.errors, []);
  assert.deepEqual(paths, ["/opt/skills/alpha"]);

  await handleSkillsInteractive(env, "/skills remove $SKILLS/alpha --session", context);
  assert.deepEqual(calls.errors, []);
  assert.deepEqual(paths, []);
});

test("/skills session add/remove expands raw variables once and retains literal dollar components", async () => {
  const { env } = createEnvironment({
    variables: { SKILLS: "/opt/$LEAF", LEAF: "other" },
    files: { "/opt/$LEAF/alpha": "", "/opt/other/alpha": "" },
  });
  const paths = ["/opt/other/alpha"];
  const { context, calls } = createInteractiveContext(env, { additionalSkillPaths: paths });

  await handleSkillsInteractive(env, "/skills add ${SKILLS}/alpha --session", context);
  assert.deepEqual(calls.warnings, []);
  assert.deepEqual(calls.errors, []);
  assert.deepEqual(paths, ["/opt/other/alpha", "/opt/$LEAF/alpha"]);

  await handleSkillsInteractive(env, "/skills remove $SKILLS/alpha --session", context);
  assert.deepEqual(calls.warnings, []);
  assert.deepEqual(calls.errors, []);
  assert.deepEqual(paths, ["/opt/other/alpha"], "removal must not target the recursively-expanded path");
  assert.equal(calls.reloads, 2);
});

test("/skills remove --session removes a deleted local skill by its bare name", async () => {
  const { env, store } = createEnvironment();
  withLocalSkills(env, { "/work/local-skill": [localSkill] });
  let pathExists = true;
  env.fs.existsSync = (path) => (path === "/work/local-skill" ? pathExists : store.has(path));
  const paths = ["/pkg/other/SKILL.md"];
  const { context, calls } = createInteractiveContext(env, { additionalSkillPaths: paths });

  await handleSkillsInteractive(env, "/skills add local-skill --session", context);
  assert.deepEqual(paths, ["/pkg/other/SKILL.md", "/work/local-skill"]);

  pathExists = false;
  await handleSkillsInteractive(env, "/skills remove local-skill --session", context);
  assert.deepEqual(calls.errors, []);
  assert.deepEqual(paths, ["/pkg/other/SKILL.md"], "only the stale local path is removed");
  assert.deepEqual(calls.output.at(-1), "Disabled local-skill for this session.");
});

test("/skills remove --session reports a skill that is not active", async () => {
  const { env } = withCatalog([{ name: "alpha", description: "First", filePath: "/pkg/alpha/SKILL.md" }]);
  const { context, calls } = createInteractiveContext(env, { additionalSkillPaths: [] });
  await handleSkillsInteractive(env, "/skills remove alpha --session", context);
  assert.equal(calls.errors.length, 1);
  assert.match(calls.errors[0] ?? "", /not enabled for this session/);
});

test("/skills session scope reports unavailability when the loader exposes no session list", async () => {
  const { env } = withCatalog([{ name: "alpha", description: "First", filePath: "/pkg/alpha/SKILL.md" }]);
  const { context, calls } = createInteractiveContext(env, { additionalSkillPaths: undefined });
  await handleSkillsInteractive(env, "/skills add alpha --session", context);
  assert.deepEqual(calls.errors, ["Session skill activation is unavailable for this resource loader."]);
});

test("/skills add defers the reload while the agent is busy", async () => {
  const { env } = withCatalog([{ name: "alpha", description: "First", filePath: "/pkg/alpha/SKILL.md" }]);
  const { context, calls } = createInteractiveContext(env, { additionalSkillPaths: [] });
  context.isBusy = () => true;
  await handleSkillsInteractive(env, "/skills add alpha --session", context);
  assert.equal(calls.reloads, 0);
  assert.match(calls.output[0] ?? "", /Change will apply after `\/skills reload`/);
});

test("literal saved entries load and match by their exact spelling, never expanding variables", async () => {
  const literalPath = "/srv/$SKILLS/alpha";
  const { env, store } = createEnvironment({
    variables: { SKILLS: "/elsewhere" },
    files: {
      "/agent/skills.json": JSON.stringify({ enabled: [{ source: literalPath, literal: true }, "$SKILLS/alpha"] }),
      [literalPath]: "",
      "/elsewhere/alpha": "",
    },
  });
  const context = {
    cwd: "/work",
    agentDir: "/agent",
    resolvedSkillResources: [],
    resolveResourcePath: (/** @type {string} */ path) => env.resolvePath(path, "/work", { trim: true }),
  };
  assert.deepEqual((await resolveActiveSkillPaths(env, context)).paths, [literalPath, "/elsewhere/alpha"]);

  // Removing the literal spelling keeps the variable entry, even though they could name the same file.
  const removed = await runSkillsCommand(env, ["remove", literalPath, "--global"], context);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["$SKILLS/alpha"]);
});

test("empty and blank saved paths are reported without stopping other activations", async () => {
  const { env } = createEnvironment({
    variables: { EMPTY: "" },
    files: { "/agent/skills.json": JSON.stringify({ enabled: ["  ", "$EMPTY", "/opt/alpha"] }), "/opt/alpha": "" },
  });
  const result = await resolveActiveSkillPaths(env, {
    cwd: "/work",
    agentDir: "/agent",
    resolvedSkillResources: [],
    resolveResourcePath: (path) => path,
  });
  assert.deepEqual(result.paths, ["/opt/alpha"]);
  assert.deepEqual(result.diagnostics, [
    { type: "warning", message: "Ignoring an empty active skill path in global scope" },
    { type: "warning", message: "Active skill path is invalid: path expands to an empty string", path: "$EMPTY" },
  ]);
});

test("a saved path that now expands to an empty string is removable by its exact spelling", async () => {
  const { env, store } = createEnvironment({
    variables: { EMPTY: "" },
    files: { "/agent/skills.json": JSON.stringify({ enabled: ["$EMPTY", "/opt/alpha"] }) },
  });
  const options = { cwd: "/work", agentDir: "/agent" };
  const added = await runSkillsCommand(env, ["add", "$EMPTY", "--global"], options);
  assert.equal(added.exitCode, 1);
  assert.match(firstLine(added), /expands to an empty string/u);
  const removed = await runSkillsCommand(env, ["remove", "$EMPTY", "--global"], options);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, ["/opt/alpha"]);
});

test("checkout-relative repository entries follow the project's trust, however it was granted", async () => {
  const { env, store } = createEnvironment({
    files: { "/agent/repo-skills.json": JSON.stringify({ "github.com:team/app": { enabled: ["./skills/alpha"] } }) },
  });
  env.path = posix;
  withCheckouts(env, { "/work": "/work" });
  store.set("/work/skills/alpha", "");
  let trusted = true;
  const context = {
    cwd: "/work",
    agentDir: "/agent",
    // Pi reports a project with no trust-requiring resources as trusted; the core does not second-guess it.
    settingsManager: { isProjectTrusted: () => trusted },
    resolvedSkillResources: [],
    resolveResourcePath: (/** @type {string} */ path) => path,
  };
  assert.deepEqual((await resolveActiveSkillPaths(env, context)).paths, ["/work/skills/alpha"]);
  trusted = false;
  const untrusted = await resolveActiveSkillPaths(env, context);
  assert.deepEqual(untrusted.paths, []);
  assert.deepEqual(untrusted.diagnostics, [{ type: "warning", message: trustRequiredMessage, path: "./skills/alpha" }]);
});

test("hasRepositoryRelativeSkills reports entries that currently resolve inside the checkout", () => {
  const { env, store } = createEnvironment({ variables: { ANCHORED: "/opt", RELATIVE: "skills" } });
  withCheckouts(env, { "/work": "/work" });
  const configure = (/** @type {unknown[]} */ enabled) =>
    store.set("/agent/repo-skills.json", JSON.stringify({ "github.com:team/app": { enabled } }));
  const check = () => hasRepositoryRelativeSkills(env, "/work", "/agent");

  assert.equal(check(), false, "no repository configuration");
  configure([
    "/opt/alpha",
    "~/alpha",
    "catalog-name",
    "$ANCHORED/alpha",
    { source: "/srv/$ANCHORED/alpha", literal: true },
  ]);
  assert.equal(check(), false, "anchored, catalog, and literal entries load nothing from the checkout");
  configure(["$RELATIVE/alpha"]);
  assert.equal(check(), true, "the variable currently expands to a checkout-relative path");
  configure(["./skills/alpha"]);
  assert.equal(check(), true);
  store.set("/agent/repo-skills.json", "{");
  assert.equal(check(), false, "unreadable configuration loads nothing");
});

test("/skills ignores a command result once its session has been replaced", async () => {
  const { env } = withCatalog([{ name: "alpha", description: "First", filePath: "/pkg/alpha/SKILL.md" }]);
  /** @type {string[]} */
  const shown = [];
  let current = true;
  const additionalSkillPaths = /** @type {string[]} */ ([]);
  /** @type {Parameters<typeof handleSkillsInteractive>[2]} */
  const context = {
    cwd: "/work",
    agentDir: "/agent",
    settingsManager: { isProjectTrusted: () => true },
    additionalSkillPaths,
    resolveResourcePath: (path) => path,
    isBusy: () => false,
    isCurrentSession: () => current,
    reload: () => Promise.resolve(),
    showWarning: (message) => shown.push(message),
    showError: (message) => shown.push(message),
    showOutput: (message) => shown.push(message),
  };
  current = false;
  await handleSkillsInteractive(env, "/skills add alpha --session", context);
  assert.deepEqual(additionalSkillPaths, []);
  assert.deepEqual(shown, []);
  current = true;
  await handleSkillsInteractive(env, "/skills active", context);
  assert.equal(shown.length, 1);

  // The session can also be replaced while the command waits for its reload.
  shown.length = 0;
  /** @type {() => void} */
  let finishReload = () => assert.fail("reload was not started");
  context.reload = () =>
    new Promise((resolve) => {
      finishReload = resolve;
    });
  const pending = handleSkillsInteractive(env, "/skills add alpha --session", context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(additionalSkillPaths, ["/pkg/alpha/SKILL.md"], "the command reached its reload");
  current = false;
  finishReload();
  await pending;
  assert.deepEqual(shown, [], "a replaced session never shows the old command's result");
});

test("an unreadable skill configuration is an error, not an empty configuration", async () => {
  const { env, store } = createEnvironment();
  withCheckouts(env, { "/work": "/work" });
  const denied = new Set(["/agent/skills.json", "/agent/repo-skills.json"]);
  const read = env.fs.readFileSync;
  // An inaccessible parent directory makes existsSync report false, while a read fails with EACCES.
  env.fs.existsSync = (path) => !denied.has(path) && store.has(path);
  env.fs.readFileSync = (path, encoding) => {
    if (denied.has(path)) throw Object.assign(new Error(`EACCES: ${path}`), { code: "EACCES" });
    return read(path, encoding);
  };

  assert.equal(hasRepositoryRelativeSkills(env, "/work", "/agent"), false, "startup skips what it cannot read");

  /** @type {string[]} */
  const warnings = [];
  assert.deepEqual(
    getActiveSkillEntries(env, { cwd: "/work", agentDir: "/agent", onWarn: (m) => warnings.push(m) }),
    [],
  );
  assert.equal(warnings.length, 2);
  assert.match(warnings[0] ?? "", /^Ignoring skill configuration: Could not read \/agent\/skills\.json: EACCES/u);

  store.set("/opt/alpha", "");
  const added = await runSkillsCommand(env, ["add", "/opt/alpha", "--global"], { cwd: "/work", agentDir: "/agent" });
  assert.equal(added.exitCode, 1, "an update never replaces a configuration it could not read");
  assert.match(firstLine(added), /Could not read \/agent\/skills\.json/u);
  assert.equal(store.has("/agent/skills.json"), false);
});

test("a relative repository removal from a subdirectory never falls back to the checkout root", async () => {
  const { env, store } = createEnvironment({
    files: {
      "/agent/repo-skills.json": JSON.stringify({ "github.com:team/app": { enabled: ["skills/alpha"] } }),
      "/repo/skills/alpha": "",
    },
  });
  env.path = posix;
  withCheckouts(env, { "/repo": "/repo", "/repo/src": "/repo" });
  const options = { cwd: "/repo/src", agentDir: "/agent" };
  for (const operand of ["./skills/alpha", "skills/alpha"]) {
    const result = await runSkillsCommand(env, ["remove", operand, "--repo"], options);
    assert.equal(result.exitCode, 1, `${operand} names /repo/src/skills/alpha, which is not enabled`);
  }
  assert.deepEqual(readStored(store, "/agent/repo-skills.json")["github.com:team/app"].enabled, ["skills/alpha"]);

  const fromRoot = await runSkillsCommand(env, ["remove", "./skills/alpha", "--repo"], { ...options, cwd: "/repo" });
  assert.equal(fromRoot.exitCode, 0, fromRoot.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/repo-skills.json")["github.com:team/app"].enabled, []);
});

test("add rejects an existing path that loads no skill, in every scope", async () => {
  const { env, store } = createEnvironment({ files: { "/work/notes.txt": "" } });
  withCheckouts(env, { "/work": "/work" });
  env.loadSkills = () => ({ skills: [] });
  for (const scope of ["--global", "--repo", "--session"]) {
    const result = await runSkillsCommand(env, ["add", "./notes.txt", scope], {
      cwd: "/work",
      agentDir: "/agent",
      allowSession: true,
    });
    assert.equal(result.exitCode, 1, scope);
    assert.equal(firstLine(result), "No loadable skill found at ./notes.txt.");
    assert.equal(result.session, undefined);
  }
  assert.equal(store.has("/agent/skills.json"), false);
  assert.equal(store.has("/agent/repo-skills.json"), false);

  // Removal never loads skills, so an entry whose files are gone stays removable.
  store.set("/agent/skills.json", JSON.stringify({ enabled: ["/work/gone"] }));
  const removed = await runSkillsCommand(env, ["remove", "/work/gone", "--global"], {
    cwd: "/work",
    agentDir: "/agent",
  });
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
});

test("/skills remove <name> --session removes one skill from a directory activation", async () => {
  const { env } = createEnvironment({ files: { "/work/toolbox": "" } });
  const toolbox = [
    { name: "alpha", description: "", filePath: "/work/toolbox/alpha/SKILL.md" },
    { name: "beta", description: "", filePath: "/work/toolbox/beta/SKILL.md" },
  ];
  env.loadSkills = ({ skillPaths }) => ({
    skills: skillPaths.flatMap((path) =>
      path === "/work/toolbox" ? toolbox : toolbox.filter((skill) => skill.filePath === path),
    ),
  });
  /** @type {string[]} */
  const paths = [];
  const { context, calls } = createInteractiveContext(env, { additionalSkillPaths: paths });

  await handleSkillsInteractive(env, "/skills add ./toolbox --session", context);
  assert.deepEqual(paths, ["/work/toolbox"]);

  await handleSkillsInteractive(env, "/skills remove alpha --session", context);
  assert.deepEqual(calls.errors, []);
  assert.deepEqual(paths, ["/work/toolbox/beta/SKILL.md"], "the directory's other skills stay enabled");
  assert.equal(calls.output.at(-1), "Disabled alpha for this session.");

  await handleSkillsInteractive(env, "/skills remove alpha --session", context);
  assert.deepEqual(calls.errors, ["Skill is not enabled for this session: alpha"]);

  await handleSkillsInteractive(env, "/skills remove beta --session", context);
  assert.deepEqual(paths, []);

  // Removing the directory by its path still removes the whole activation, before or after a split.
  await handleSkillsInteractive(env, "/skills add ./toolbox --session", context);
  await handleSkillsInteractive(env, "/skills remove ./toolbox --session", context);
  assert.deepEqual(paths, []);
  await handleSkillsInteractive(env, "/skills add ./toolbox --session", context);
  await handleSkillsInteractive(env, "/skills remove alpha --session", context);
  await handleSkillsInteractive(env, "/skills remove ./toolbox --session", context);
  assert.deepEqual(paths, [], "the split skill files go with their directory");
  assert.equal(calls.output.at(-1), "Disabled /work/toolbox for this session.");
});

test("/skills remove <name> --session keeps the candidates that won precedence across the whole list", async () => {
  const { env } = createEnvironment({ files: { "/work/alias/SKILL.md": "", "/work/toolbox": "" } });
  const first = { name: "beta", description: "", filePath: "/work/toolbox/beta-1/SKILL.md" };
  const second = { name: "beta", description: "", filePath: "/work/toolbox/beta-2/SKILL.md" };
  const alpha = { name: "alpha", description: "", filePath: "/work/toolbox/alpha/SKILL.md" };
  // `alias/SKILL.md` is the same file as the first beta, so in the full list Pi drops that duplicate and the
  // second beta wins; loaded on its own, the directory would offer the first beta instead.
  env.loadSkills = ({ skillPaths }) => {
    const alias = { name: "alias", description: "", filePath: "/work/alias/SKILL.md" };
    if (skillPaths.length === 1 && skillPaths[0] === "/work/toolbox") return { skills: [first, alpha, second] };
    return {
      skills: skillPaths.flatMap((path) =>
        path === "/work/alias/SKILL.md" ? [alias] : path === "/work/toolbox" ? [alpha, second] : [],
      ),
    };
  };
  const paths = ["/work/alias/SKILL.md", "/work/toolbox"];
  const { context, calls } = createInteractiveContext(env, { additionalSkillPaths: paths });

  await handleSkillsInteractive(env, "/skills remove alpha --session", context);
  assert.deepEqual(calls.errors, []);
  assert.deepEqual(paths, ["/work/alias/SKILL.md", "/work/toolbox/beta-2/SKILL.md"]);
});

test("a relative literal repository entry is removed by spelling only where it names the same path", async () => {
  const { env, store } = createEnvironment({
    files: {
      "/agent/repo-skills.json": JSON.stringify({
        "github.com:team/app": { enabled: [{ source: "./$dir/alpha", literal: true }] },
      }),
      "/repo/$dir/alpha": "",
    },
  });
  env.path = posix;
  withCheckouts(env, { "/repo": "/repo", "/repo/src": "/repo" });
  const stored = () => readStored(store, "/agent/repo-skills.json")["github.com:team/app"].enabled;

  const fromSubdirectory = await runSkillsCommand(env, ["remove", "./$dir/alpha", "--repo"], {
    cwd: "/repo/src",
    agentDir: "/agent",
  });
  assert.equal(fromSubdirectory.exitCode, 1, "from /repo/src the spelling names /repo/src/$dir/alpha");
  assert.deepEqual(stored(), [{ source: "./$dir/alpha", literal: true }]);

  const fromRoot = await runSkillsCommand(env, ["remove", "./$dir/alpha", "--repo"], {
    cwd: "/repo",
    agentDir: "/agent",
  });
  assert.equal(fromRoot.exitCode, 0, fromRoot.lines.join("\n"));
  assert.deepEqual(stored(), []);
});

test("a relative literal repository entry is removable from the checkout root whatever its variable now holds", async () => {
  const { env, store } = createEnvironment({
    variables: { dir: "elsewhere" },
    files: {
      "/agent/repo-skills.json": JSON.stringify({
        "github.com:team/app": { enabled: [{ source: "./$dir/alpha", literal: true }] },
      }),
      "/repo/$dir/alpha": "",
    },
  });
  env.path = posix;
  withCheckouts(env, { "/repo": "/repo", "/repo/src": "/repo" });
  const fromSubdirectory = await runSkillsCommand(env, ["remove", "./$dir/alpha", "--repo"], {
    cwd: "/repo/src",
    agentDir: "/agent",
  });
  assert.equal(fromSubdirectory.exitCode, 1);
  const fromRoot = await runSkillsCommand(env, ["remove", "./$dir/alpha", "--repo"], {
    cwd: "/repo",
    agentDir: "/agent",
  });
  assert.equal(fromRoot.exitCode, 0, fromRoot.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/repo-skills.json")["github.com:team/app"].enabled, []);
});

test("/skills remove <name> --session falls back only to the exact deleted local entry", async () => {
  const { env } = createEnvironment();
  // `/work/toolbox` is gone, so nothing loads; a child of it was enabled separately.
  env.loadSkills = () => ({ skills: [] });
  const paths = ["/work/toolbox", "/work/toolbox/beta/SKILL.md"];
  const { context, calls } = createInteractiveContext(env, { additionalSkillPaths: paths });
  await handleSkillsInteractive(env, "/skills remove toolbox --session", context);
  assert.deepEqual(calls.errors, []);
  assert.deepEqual(paths, ["/work/toolbox/beta/SKILL.md"], "the separately enabled child stays enabled");
});

test("/skills remove <name> --session splits an entry Pi reads with surrounding whitespace", async () => {
  const { env } = createEnvironment({ files: { "/work/toolbox": "" } });
  const toolbox = [
    { name: "alpha", description: "", filePath: "/work/toolbox/alpha/SKILL.md" },
    { name: "beta", description: "", filePath: "/work/toolbox/beta/SKILL.md" },
  ];
  env.loadSkills = ({ skillPaths }) => ({
    skills: skillPaths.flatMap((path) => (path.trim() === "/work/toolbox" ? toolbox : [])),
  });
  const paths = ["/work/toolbox "];
  const { context, calls } = createInteractiveContext(env, { additionalSkillPaths: paths });
  await handleSkillsInteractive(env, "/skills remove alpha --session", context);
  assert.deepEqual(calls.errors, []);
  assert.deepEqual(paths, ["/work/toolbox/beta/SKILL.md"]);
});

test("a hand-edited relative literal entry with surrounding whitespace is removable by its spelling", async () => {
  const { env, store } = createEnvironment({
    // With the variable set, only the literal spelling, not the expanded operand, names the stored entry.
    variables: { dir: "elsewhere" },
    files: {
      "/agent/repo-skills.json": JSON.stringify({
        "github.com:team/app": { enabled: [{ source: " ./$dir/alpha ", literal: true }] },
      }),
      "/repo/$dir/alpha": "",
    },
  });
  env.path = posix;
  withCheckouts(env, { "/repo": "/repo" });
  const removed = await runSkillsCommand(env, ["remove", " ./$dir/alpha ", "--repo"], {
    cwd: "/repo",
    agentDir: "/agent",
  });
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/repo-skills.json")["github.com:team/app"].enabled, []);
});

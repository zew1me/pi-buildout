import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  configLocation,
  enabledEntries,
  expandEnvironmentVariables,
  getActiveSkillEntries,
  getSkillCatalogDirs,
  resolveActiveSkillPaths,
  looksLikePath,
  normalizeGitRemoteUrl,
  resolveDirectoryKey,
  resolveRepoKey,
  handleSkillsInteractive,
  repositoryRelativeSkillStatus,
  runSkillsCommand,
  scopeFromArgs,
  sourceOf,
  withoutRepositoryGitEnvironment,
  updatePersistedSkill,
  usage,
} from "./skill-management-core.ts";

/** @type {(...args: Parameters<typeof repositoryRelativeSkillStatus>) => boolean} */
const hasRepositoryRelativeSkills = (...args) => repositoryRelativeSkillStatus(...args) !== "absent";

// The fake environment models POSIX paths, so decode its file URLs as POSIX on every host.
/** @param {string} url */
const posixPathFromUrl = (url) => fileURLToPath(url, { windows: false });

const checkoutProbe =
  "rev-parse --is-inside-git-dir --is-inside-work-tree --absolute-git-dir --max-count=0 --show-toplevel --absolute-git-dir --max-count=1 --show-toplevel";

/** @param {string[]} args */
function gitCommand(args) {
  const command = args.slice(args[2]?.startsWith("--git-dir=") ? 3 : 2).join(" ");
  return command === checkoutProbe
    ? "rev-parse --show-toplevel"
    : command.replace(/^remote get-url -- /, "remote get-url ");
}

/** @param {string[]} args @param {string} root */
function checkoutOutput(args, root) {
  if (!args.includes("--absolute-git-dir")) return root;
  const worktree = root.replace(/\n$/, "");
  return checkoutRecord(worktree, `${worktree}/.git`);
}

/** @param {string} root @param {string} gitDir */
function checkoutRecord(root, gitDir) {
  return `false\ntrue\n${gitDir}\n--max-count=0\n${root}\n${gitDir}\n--max-count=1\n${root}\n`;
}

/** @param {string} scope @param {string} source @param {string} [mode] */
function exactCliRow(scope, source, mode = "expanding") {
  const command = `pi skills remove --${scope} --stored-${mode} -- '${source}'`;
  return `  ${scope}: ${source} (POSIX shell: ${command}; PowerShell: ${command})`;
}

/**
 * Builds a fake {@link SkillEnvironment}. Nothing here touches the real filesystem or runs git, so the tests
 * stay deterministic and side-effect free.
 *
 * @param {object} [options]
 * @param {Record<string, string>} [options.files] Seed file contents keyed by path.
 * @param {Record<string, string>} [options.git] Responses keyed by the joined git argument list.
 * @param {string} [options.bare] Rootless repository to report for that working directory.
 * @param {string[]} [options.catalog] Skill names to expose through the catalog.
 * @param {Record<string, string>} [options.variables] Environment variables visible to the module.
 */
function createEnvironment({ files = {}, git = {}, bare, catalog = [], variables = {} } = {}) {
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
  /** @type {string[][]} */
  const unexpectedGitCalls = [];
  /** @type {import("./skill-management-core.ts").SkillEnvironment} */
  const env = {
    fs: {
      directoryIdentity: (path) => path,
      existsSync: (path) => store.has(path),
      isDirectory: (path) => env.fs.existsSync(path) && !path.endsWith(".md"),
      isFile: (path) => env.fs.existsSync(path) && !env.fs.isDirectory(path),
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
      rmSync: (path) => void store.delete(path),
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
    fromFileUrl: (url) => fileURLToPath(url, { windows: env.path.sep === "\\" }),
    toFileUrl: (path) => pathToFileURL(path, { windows: false }).href,
    environmentVariable: (name) => (Object.hasOwn(variables, name) ? variables[name] : undefined),
    execFileSync: (_file, args) => {
      const command = args.slice(2).join(" ");
      if (args[0] === "-C" && (command === checkoutProbe || command === "rev-parse --show-toplevel")) {
        if (command === checkoutProbe && bare !== undefined && args[1] === bare)
          return `true\nfalse\n${bare}\n--max-count=0\n${bare}\n--max-count=1\n`;
        const root = git["rev-parse --show-toplevel"];
        if (root === undefined) throw nonRepositoryError();
        return checkoutOutput(args, root);
      }
      const key = gitCommand(args);
      if (key === "remote") return git[key] ?? "";
      if (/^remote get-url \S+$/.test(key)) {
        const response = git[key];
        if (response === undefined) throw missingRemoteError(args.at(-1));
        return response;
      }
      unexpectedGitCalls.push(args);
      throw new Error(`Unexpected Git probe: ${args.join(" ")}`);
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
    // Model a single skill per existing operand. As in Pi, SKILL.md without a name uses its parent directory.
    loadSkills: ({ skillPaths }) => ({
      skills: skillPaths
        .filter((path) => env.fs.existsSync(path))
        .map((path) => ({
          name: path.endsWith("/SKILL.md") ? posix.basename(posix.dirname(path)) : posix.basename(path),
          description: "",
          filePath: path,
        })),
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
  return { env, store, writes, locks, sleeps, reported, unexpectedGitCalls };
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

/** @param {string | undefined} name */
function missingRemoteError(name) {
  return Object.assign(new Error("no such remote"), { status: 2, stderr: `error: No such remote '${name}'\n` });
}

function nonRepositoryError() {
  return Object.assign(new Error("not a git repository"), {
    status: 128,
    stderr: "fatal: not a git repository (or any of the parent directories): .git\n",
  });
}

test("repository subprocesses clear mixed-case Git overrides only on Windows", () => {
  const inherited = {
    GIT_DIR: "main",
    gIt_Work_Tree: "main",
    git_config_count: "2",
    GIT_TRACE: "1",
    PATH: "/usr/bin",
  };
  assert.deepEqual(withoutRepositoryGitEnvironment(inherited, true), { GIT_TRACE: "1", PATH: "/usr/bin" });
  assert.deepEqual(withoutRepositoryGitEnvironment(inherited, false), {
    gIt_Work_Tree: "main",
    git_config_count: "2",
    GIT_TRACE: "1",
    PATH: "/usr/bin",
  });
  assert.equal(inherited.GIT_DIR, "main", "the caller environment is unchanged");
});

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
  assert.equal(scopeFromArgs(["skill", "--directory"]), "directory");
  assert.equal(scopeFromArgs(["skill", "--session"], true), "session");

  assert.throws(() => scopeFromArgs(["skill"]), /exactly one scope/);
  assert.throws(() => scopeFromArgs(["skill", "--global", "--repo"]), /exactly one scope/);
  assert.throws(() => scopeFromArgs(["skill", "--repo", "--directory"]), /exactly one scope/);
  assert.throws(() => scopeFromArgs(["skill", "--session"]), /exactly one scope/);
  assert.throws(() => scopeFromArgs(["skill"], true), {
    message: "Specify exactly one scope: --global, --repo, --directory, or --session.",
  });
});

test("usage lists the directory scope on both surfaces", () => {
  assert.ok(usage(false).includes("  pi skills add <skill-or-path> --global|--repo|--directory"));
  assert.ok(usage(true).includes("  /skills remove <skill-or-path> --global|--repo|--directory|--session"));
});

test("configLocation maps each scope to its configuration file", () => {
  const { env } = createEnvironment({
    git: { "rev-parse --show-toplevel": "/work", "remote get-url upstream": "git@github.com:team/repo.git" },
  });
  assert.deepEqual(configLocation(env, "global", "/work", "/agent"), { path: "/agent/skills.json" });
  assert.deepEqual(configLocation(env, "repo", "/work", "/agent"), {
    path: "/agent/repo-skills.json",
    key: "github.com:team/repo",
  });
  assert.deepEqual(configLocation(env, "directory", "/work", "/agent"), {
    path: "/agent/directory-skills.json",
    key: "/work",
  });
  assert.deepEqual(configLocation(env, "session", "/work", "/agent"), {});
});

test("resolveDirectoryKey uses the checkout or worktree root, else the working directory", () => {
  const { env } = createEnvironment();
  withCheckouts(env, {
    "/home/dev/app": "/home/dev/app",
    "/home/dev/app/src": "/home/dev/app",
    "/home/dev/worktrees/feature/src": "/home/dev/worktrees/feature",
  });

  assert.equal(resolveDirectoryKey(env, "/home/dev/app/src"), "/home/dev/app", "a subdirectory keys by its root");
  assert.equal(
    resolveDirectoryKey(env, "/home/dev/worktrees/feature/src"),
    "/home/dev/worktrees/feature",
    "a worktree keys by its own root, not by the remote it shares",
  );
  assert.equal(resolveDirectoryKey(env, "/tmp/scratch"), "/tmp/scratch", "outside a repository the cwd is the key");
});

test("Git checkout keys preserve trailing whitespace in the root", () => {
  const plain = createEnvironment({ git: { "rev-parse --show-toplevel": "/home/dev/app\n" } });
  const spaced = createEnvironment({ git: { "rev-parse --show-toplevel": "/home/dev/app \n" } });

  assert.equal(resolveDirectoryKey(plain.env, "/home/dev/app/src"), "/home/dev/app");
  assert.equal(resolveDirectoryKey(spaced.env, "/home/dev/app /src"), "/home/dev/app ");
  // This is the on-disk repo key used by versions that trimmed all rev-parse output.
  assert.equal(resolveRepoKey(spaced.env, "/home/dev/app /src"), "local:~/app");
});

test("a whitespace checkout never writes or resolves relative entries in its sibling's legacy repo bucket", async () => {
  const plain = "/home/dev/app";
  const spaced = `${plain} `;
  const config = "/agent/repo-skills.json";
  const { env, store, writes } = createEnvironment({
    files: { [spaced]: "", [`${plain}/review.md`]: "", [`${spaced}/review.md`]: "", "/opt/anchored.md": "" },
  });
  env.path.resolve = posix.resolve;
  const git = env.execFileSync;
  env.execFileSync = (file, args, options) =>
    args.includes("--show-toplevel") ? checkoutOutput(args, args[1] ?? "") : git(file, args, options);
  const cmd = (/** @type {string} */ cwd, source = "./review.md") =>
    runSkillsCommand(env, ["add", source, "--repo"], { cwd, agentDir: "/agent" });
  for (const source of ["./review.md", `${spaced}/review.md`]) {
    const rejected = await cmd(spaced, source);
    assert.equal(rejected.exitCode, 1);
    assert.match(
      firstLine(rejected),
      /unambiguous checkout root; use --directory for a directory-local activation\.$/u,
    );
  }
  assert.deepEqual(writes, []);
  assert.equal((await cmd(plain)).exitCode, 0);
  assert.equal(updatePersistedSkill(env, "add", "/opt/anchored.md", "repo", { cwd: spaced, agentDir: "/agent" }), true);
  assert.deepEqual(readStored(store, config), { "local:~/app": { enabled: ["./review.md", "/opt/anchored.md"] } });
  const load = async (/** @type {string} */ cwd) =>
    (
      await resolveActiveSkillPaths(env, {
        cwd,
        agentDir: "/agent",
        settingsManager: { isProjectTrusted: () => true },
        resolveResourcePath: (path) => path,
      })
    ).paths;
  assert.deepEqual(await load(plain), [`${plain}/review.md`, "/opt/anchored.md"]);
  assert.deepEqual(await load(spaced), ["/opt/anchored.md"]);

  const directory = await runSkillsCommand(env, ["add", `${spaced}/review.md`, "--directory"], {
    cwd: spaced,
    agentDir: "/agent",
  });
  assert.equal(directory.exitCode, 0, directory.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/directory-skills.json"), { [spaced]: { enabled: ["./review.md"] } });
});

test("resolveDirectoryKey keys a base reached through a symlink by its real path", () => {
  const { env } = createEnvironment({ files: { "/private/tmp/scratch": "" } });
  env.fs.realpathSync = (path) => (path === "/tmp/scratch" ? "/private/tmp/scratch" : path);
  env.fs.existsSync = (path) => path === "/tmp/scratch" || path === "/private/tmp/scratch";

  assert.equal(resolveDirectoryKey(env, "/tmp/scratch"), "/private/tmp/scratch");
  assert.equal(resolveDirectoryKey(env, "/private/tmp/scratch"), "/private/tmp/scratch");
});

test("resolveDirectoryKey falls back to the unresolved base when it disappears before realpath", () => {
  const { env } = createEnvironment({ files: { "/tmp/scratch": "" } });
  env.fs.realpathSync = () => {
    throw new Error("ENOENT: /tmp/scratch");
  };

  assert.equal(resolveDirectoryKey(env, "/tmp/scratch"), "/tmp/scratch");
});

test("directory scope works outside a git repository, where repository scope cannot", () => {
  const { env, unexpectedGitCalls } = createEnvironment();
  assert.throws(() => configLocation(env, "repo", "/scratch", "/agent"), /requires a git repository/);
  assert.equal(configLocation(env, "directory", "/scratch", "/agent").key, "/scratch");
  assert.deepEqual(unexpectedGitCalls, []);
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

test("adding a Markdown alias preserves a saved variable that can resolve differently on reload", async () => {
  const config = "/agent/skills.json";
  const alias = "/opt/review.md";
  const target = "/opt/review.txt";
  const variables = { SKILL_PATH: target };
  const { env, store } = createEnvironment({
    files: { [config]: JSON.stringify({ enabled: ["$SKILL_PATH"] }), [alias]: "", [target]: "", "/opt/other.md": "" },
    variables,
  });
  env.fs.isDirectory = () => false;
  env.fs.realpathSync = (path) => (path === alias ? target : path);
  const options = { cwd: "/work", agentDir: "/agent", resolveResourcePath: String };
  assert.equal(updatePersistedSkill(env, "add", alias, "global", options), true);
  assert.deepEqual(readStored(store, config).enabled, ["$SKILL_PATH", alias]);
  assert.deepEqual((await resolveActiveSkillPaths(env, options)).paths, [alias]);

  variables.SKILL_PATH = "/opt/other.md";
  assert.deepEqual((await resolveActiveSkillPaths(env, options)).paths, ["/opt/other.md", alias]);
});

test("updatePersistedSkill scopes repository entries under the normalized repo key", () => {
  const { env, store } = createEnvironment({
    git: { "rev-parse --show-toplevel": "/work", "remote get-url upstream": "git@github.com:team/repo.git" },
  });
  assert.equal(updatePersistedSkill(env, "add", "alpha", "repo", { cwd: "/work", agentDir: "/agent" }), true);
  assert.deepEqual(readStored(store, "/agent/repo-skills.json"), {
    "github.com:team/repo": { enabled: ["alpha"] },
  });
});

test("repo add keeps an anchored path alongside a trust-gated alias to the same skill", async () => {
  const config = "/agent/repo-skills.json";
  const anchored = "/opt/review";
  const { env, store } = createEnvironment({
    files: {
      [config]: JSON.stringify({ "github.com:team/repo": { enabled: ["./review"] } }),
      "/work/review": "",
      [anchored]: "",
      "/opt/alias": "",
    },
    git: { "rev-parse --show-toplevel": "/work", "remote get-url origin": "https://github.com/team/repo.git" },
  });
  env.path.resolve = posix.resolve;
  env.fs.realpathSync = (path) => (path === "/work/review" || path === "/opt/alias" ? anchored : path);
  const options = { cwd: "/work", agentDir: "/agent" };
  for (const source of [anchored, "/opt/alias"]) {
    const added = await runSkillsCommand(env, ["add", source, "--repo"], options);
    assert.equal(added.exitCode, 0, added.lines.join("\n"));
  }
  assert.deepEqual(readStored(store, config), { "github.com:team/repo": { enabled: ["./review", anchored] } });

  const active = await resolveActiveSkillPaths(env, { ...options, resolveResourcePath: (path) => path });
  assert.deepEqual(active.paths, [anchored]);
  assert.equal(active.diagnostics.length, 1);
  assert.match(active.diagnostics[0]?.message ?? "", /requires project trust/);
  env.createSettingsManager = () => ({ isProjectTrusted: () => true });
  assert.deepEqual(await resolveActiveSkillPaths(env, { ...options, resolveResourcePath: (path) => path }), {
    paths: ["/work/review", anchored],
    diagnostics: [],
  });
});

test("repo removal distinguishes listed paths in different trust classes", async () => {
  const config = "/agent/repo-skills.json";
  const key = "github.com:team/repo";
  const relative = "./review notes";
  const anchored = "/opt/review notes";
  const alias = "/opt/another-alias";
  const { env, store } = createEnvironment({
    files: { "/work/review notes": "", [anchored]: "", [alias]: "" },
    git: { "rev-parse --show-toplevel": "/work", "remote get-url origin": "https://github.com/team/repo.git" },
  });
  env.path.resolve = posix.resolve;
  env.resolvePath = (path, cwd) => (path.startsWith("file://") ? posixPathFromUrl(path) : posix.resolve(cwd, path));
  env.fs.realpathSync = (path) => (path === "/work/review notes" || path === alias ? anchored : path);
  const options = { cwd: "/work/sub", agentDir: "/agent", allowSession: true };
  const reset = () => store.set(config, JSON.stringify({ [key]: { enabled: [relative, anchored] } }));
  reset();
  /** @param {string} source */
  const remove = (source) => runSkillsCommand(env, ["remove", source, "--repo"], options);
  const ambiguous = await remove(alias);
  assert.equal(ambiguous.exitCode, 1);
  assert.match(ambiguous.lines.join("\n"), /matches both/);
  assert.deepEqual(readStored(store, config)[key].enabled, [relative, anchored]);

  const active = await runSkillsCommand(env, ["active"], options);
  assert.deepEqual(active.lines, [
    "Active skills:",
    "  repo: file:///work/review%20notes",
    "  repo: file:///opt/review%20notes",
  ]);
  for (const [line, remaining] of [
    [active.lines[1] ?? "", anchored],
    [active.lines[2] ?? "", relative],
  ]) {
    reset();
    assert.ok(line && remaining);
    const removed = await remove(line.trim().slice("repo: ".length));
    assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
    assert.deepEqual(readStored(store, config)[key].enabled, [remaining]);
    // An unambiguous canonical match still removes the remaining entry from a subdirectory.
    assert.equal((await remove(alias)).exitCode, 0);
  }
});

test("repo active and removal disambiguate colliding checkout-relative and anchored paths", async () => {
  const config = "/agent/repo-skills.json";
  const key = "github.com:team/repo";
  const relative = "./review notes";
  const anchoredUrl = "file:///work/review%20notes";
  const anchoredAbs = "/work/review notes";
  const { env, store } = createEnvironment({
    files: { "/work/review notes": "", "/work/sub": "" },
    git: { "rev-parse --show-toplevel": "/work", "remote get-url origin": "https://github.com/team/repo.git" },
  });
  env.path.resolve = posix.resolve;
  env.path.relative = posix.relative;
  env.resolvePath = (path, cwd) => (path.startsWith("file://") ? posixPathFromUrl(path) : posix.resolve(cwd, path));

  for (const [anchored, cliExpected] of [
    [anchoredUrl, anchoredUrl],
    [anchoredAbs, anchoredAbs],
  ]) {
    const reset = () => store.set(config, JSON.stringify({ [key]: { enabled: [relative, anchored] } }));

    // Outside session mode (CLI): each listed operand removes only its own trust class.
    reset();
    const cliOptions = { cwd: "/work/sub", agentDir: "/agent" };
    const cliActive = await runSkillsCommand(env, ["active"], cliOptions);
    assert.deepEqual(cliActive.lines, ["Active skills:", "  repo: ./../review notes", `  repo: ${cliExpected}`]);
    for (const [line, remaining] of [
      [cliActive.lines[1] ?? "", anchored],
      [cliActive.lines[2] ?? "", relative],
    ]) {
      reset();
      assert.ok(line && remaining);
      const operand = line.trim().slice("repo: ".length);
      const removed = await runSkillsCommand(env, ["remove", operand, "--repo"], cliOptions);
      assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
      assert.deepEqual(readStored(store, config)[key].enabled, [remaining]);
    }

    // Inside session mode (/skills): each listed operand round-trips through interactive removal.
    reset();
    const { context, calls } = createInteractiveContext(env);
    context.cwd = "/work/sub";
    await handleSkillsInteractive(env, "/skills active", context);
    const lines = calls.output[0]?.split("\n") ?? [];
    assert.deepEqual(lines, ["Active skills:", "  repo: ./../review notes", `  repo: ${anchoredUrl}`]);
    for (const [line, remaining] of [
      [lines[1] ?? "", anchored],
      [lines[2] ?? "", relative],
    ]) {
      reset();
      assert.ok(line && remaining);
      calls.warnings.length = 0;
      const operand = line.trim().slice("repo: ".length);
      await handleSkillsInteractive(env, `/skills remove ${operand} --repo`, context);
      assert.deepEqual(calls.warnings, []);
      assert.deepEqual(readStored(store, config)[key].enabled, [remaining]);
    }
  }
});

test("repo active lists an exact selector when a variable expands to a colliding path", async () => {
  const config = "/agent/repo-skills.json";
  const key = "github.com:team/repo";
  const relative = "$REL";
  const anchored = "file:///work/%24LEAF/review";
  const variables = { REL: "./$LEAF/review", LEAF: "other" };
  const { env, store } = createEnvironment({
    files: { "/work/$LEAF/review": "", "/work/other/review": "", "/work/sub": "" },
    git: { "rev-parse --show-toplevel": "/work", "remote get-url origin": "https://github.com/team/repo.git" },
    variables,
  });
  env.path.resolve = posix.resolve;
  env.path.relative = posix.relative;
  env.resolvePath = (path, cwd) => (path.startsWith("file://") ? posixPathFromUrl(path) : posix.resolve(cwd, path));
  const reset = () => store.set(config, JSON.stringify({ [key]: { enabled: [relative, anchored] } }));

  reset();
  const rootOptions = { cwd: "/work", agentDir: "/agent" };
  const active = await runSkillsCommand(env, ["active"], rootOptions);
  const expected = ["Active skills:", exactCliRow("repo", relative), exactCliRow("repo", anchored)];
  const selector = ["remove", "--repo", "--stored-expanding", "--", relative];
  assert.deepEqual(active.lines, expected);
  variables.REL = anchored;
  const removed = await runSkillsCommand(env, selector, rootOptions);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, config)[key].enabled, [anchored]);

  // The exact selector works from a subdirectory too, without rebasing either spelling.
  variables.REL = "./$LEAF/review";
  reset();
  const subOptions = { cwd: "/work/sub", agentDir: "/agent" };
  const subActive = await runSkillsCommand(env, ["active"], subOptions);
  assert.deepEqual(subActive.lines, expected);
  const subRemoved = await runSkillsCommand(env, selector, subOptions);
  assert.equal(subRemoved.exitCode, 0, subRemoved.lines.join("\n"));
  assert.deepEqual(readStored(store, config)[key].enabled, [anchored]);
});

test("a fixed repo path keeps its exact selector when a variable later redirects to it", async () => {
  const config = "/agent/repo-skills.json";
  const key = "github.com:team/repo";
  const variables = { SKILL_PATH: "/other/review" };
  const { env, store } = createEnvironment({
    files: { [config]: JSON.stringify({ [key]: { enabled: ["./review", "$SKILL_PATH"] } }) },
    git: { "rev-parse --show-toplevel": "/work", "remote get-url origin": "https://github.com/team/repo.git" },
    variables,
  });
  env.path.resolve = posix.resolve;
  const options = { cwd: "/work", agentDir: "/agent" };
  const list = await runSkillsCommand(env, ["active"], options);
  assert.equal(list.lines[1], exactCliRow("repo", "./review"));
  variables.SKILL_PATH = "/work/review";
  const result = await runSkillsCommand(env, ["remove", "--repo", "--stored-expanding", "--", "./review"], options);
  assert.equal(result.exitCode, 0, result.lines.join("\n"));
  assert.deepEqual(readStored(store, config)[key].enabled, ["$SKILL_PATH"]);
});

test("interactive repo active and removal support colliding paths with non-scope -- components", async () => {
  const config = "/agent/repo-skills.json";
  const key = "github.com:team/repo";
  const relative = "./review --notes";
  const anchored = "file:///work/review%20--notes";
  const { env, store } = createEnvironment({
    files: { "/work/review --notes": "", "/work/sub": "" },
    git: { "rev-parse --show-toplevel": "/work", "remote get-url origin": "https://github.com/team/repo.git" },
  });
  env.path.resolve = posix.resolve;
  env.path.relative = posix.relative;
  env.resolvePath = (path, cwd) => (path.startsWith("file://") ? posixPathFromUrl(path) : posix.resolve(cwd, path));
  const reset = () => store.set(config, JSON.stringify({ [key]: { enabled: [relative, anchored] } }));

  reset();
  const { context, calls } = createInteractiveContext(env);
  context.cwd = "/work";
  await handleSkillsInteractive(env, "/skills active", context);
  const lines = calls.output[0]?.split("\n") ?? [];
  assert.deepEqual(lines, ["Active skills:", "  repo: ./review --notes", `  repo: ${anchored}`]);
  for (const [line, remaining] of [
    [lines[1] ?? "", anchored],
    [lines[2] ?? "", relative],
  ]) {
    reset();
    assert.ok(line && remaining);
    calls.warnings.length = 0;
    const operand = line.trim().slice("repo: ".length);
    await handleSkillsInteractive(env, `/skills remove ${operand} --repo`, context);
    assert.deepEqual(calls.warnings, []);
    assert.deepEqual(readStored(store, config)[key].enabled, [remaining]);
  }
});

test("interactive repo active and literal -- removal support colliding paths containing scope flags", async () => {
  const config = "/agent/repo-skills.json";
  const key = "github.com:team/repo";
  const relative = "./review --repo draft";
  const anchored = "file:///work/review%20--repo%20draft";
  const { env, store } = createEnvironment({
    files: { "/work/review --repo draft": "", "/work/sub": "" },
    git: { "rev-parse --show-toplevel": "/work", "remote get-url origin": "https://github.com/team/repo.git" },
  });
  env.path.resolve = posix.resolve;
  env.path.relative = posix.relative;
  env.resolvePath = (path, cwd) => (path.startsWith("file://") ? posixPathFromUrl(path) : posix.resolve(cwd, path));
  const reset = () => store.set(config, JSON.stringify({ [key]: { enabled: [relative, anchored] } }));

  for (const { cwd, displayed } of [
    { cwd: "/work", displayed: "./review --repo draft" },
    { cwd: "/work/sub", displayed: "./../review --repo draft" },
  ]) {
    reset();
    const { context, calls } = createInteractiveContext(env);
    context.cwd = cwd;
    await handleSkillsInteractive(env, "/skills active", context);
    const expectedCommand = `/skills remove --repo -- ${displayed}`;
    assert.deepEqual(calls.output[0]?.split("\n"), [
      "Active skills:",
      `  repo: ${displayed} (remove with: ${expectedCommand})`,
      `  repo: ${anchored}`,
    ]);

    // Ordinary forms with an embedded scope flag are still rejected without modifying storage.
    for (const bad of [
      `/skills remove ${displayed} --repo`,
      `/skills remove --repo ${displayed}`,
      "/skills remove --repo --",
    ]) {
      calls.warnings.length = 0;
      await handleSkillsInteractive(env, bad, context);
      assert.equal(calls.warnings.length, 1);
      assert.deepEqual(readStored(store, config)[key].enabled, [relative, anchored]);
    }

    // The explicit literal form removes only the checkout-relative entry.
    calls.warnings.length = 0;
    await handleSkillsInteractive(env, expectedCommand, context);
    assert.deepEqual(calls.warnings, []);
    assert.deepEqual(readStored(store, config)[key].enabled, [anchored]);
  }

  // The anchored file URL removes only the anchored entry.
  reset();
  const { context, calls } = createInteractiveContext(env);
  context.cwd = "/work";
  await handleSkillsInteractive(env, `/skills remove ${anchored} --repo`, context);
  assert.deepEqual(calls.warnings, []);
  assert.deepEqual(readStored(store, config)[key].enabled, [relative]);
});

test("interactive repo active preserves a saved variable operand with flag-like words", async () => {
  const config = "/agent/repo-skills.json";
  const key = "github.com:team/repo";
  const saved = "$REL --repo draft";
  const anchored = "file:///work/%24LEAF/review%20--repo%20draft";
  const { env, store } = createEnvironment({
    files: {
      "/work/$LEAF/review --repo draft": "",
      "/work/other/review --repo draft": "",
      [config]: JSON.stringify({ [key]: { enabled: [saved, anchored] } }),
    },
    git: { "rev-parse --show-toplevel": "/work", "remote get-url origin": "https://github.com/team/repo.git" },
    variables: { REL: "./$LEAF/review", LEAF: "other" },
  });
  env.path.resolve = posix.resolve;
  env.path.relative = posix.relative;
  env.resolvePath = (path, cwd) => (path.startsWith("file://") ? posixPathFromUrl(path) : posix.resolve(cwd, path));
  const { context, calls } = createInteractiveContext(env);
  context.cwd = "/work/sub";
  await handleSkillsInteractive(env, "/skills active", context);
  const operand = saved;
  const command = `/skills remove --repo --stored-expanding -- ${operand}`;
  assert.deepEqual(calls.output[0]?.split("\n"), [
    "Active skills:",
    `  repo: ${operand} (remove with: ${command})`,
    `  repo: ${anchored} (remove with: /skills remove --repo --stored-expanding -- ${anchored})`,
  ]);
  await handleSkillsInteractive(env, command, context);
  assert.deepEqual(calls.warnings, []);
  assert.deepEqual(readStored(store, config)[key].enabled, [anchored]);
});

test("blank CLI operands cannot remove the directory base activation", async () => {
  const config = "/agent/directory-skills.json";
  const before = JSON.stringify({ "/work": { enabled: ["."] } });
  const { env, store, writes } = createEnvironment({ files: { "/work": "", [config]: before } });
  env.path.resolve = posix.resolve;
  env.resolvePath = (path, cwd) => posix.resolve(cwd, path.trim());
  const options = { cwd: "/work", agentDir: "/agent" };
  for (const args of [
    ["remove", "--directory", "--", " "],
    ["remove", "\t", "--directory"],
  ]) {
    const result = await runSkillsCommand(env, args, options);
    assert.equal(result.exitCode, 1);
    assert.match(result.lines.join("\n"), /Usage:/);
    assert.equal(store.get(config), before);
    assert.deepEqual(writes, []);
  }
  const result = await runSkillsCommand(env, ["remove", "--directory", "--", "."], options);
  assert.equal(result.exitCode, 0, result.lines.join("\n"));
  assert.deepEqual(readStored(store, config), {});
});

test("directory add refuses to switch its captured target when a parent checkout appears", async () => {
  /** @type {Record<string, string>} */
  const git = {};
  const { env, store } = createEnvironment({
    files: { "/work": "", "/work/sub": "", "/pkg/alpha/SKILL.md": "" },
    git,
  });
  env.fs.isDirectory = (path) => (path === "/work" || path === "/work/sub") && store.has(path);
  env.resolvePackageResources = async () => {
    git["rev-parse --show-toplevel"] = "/work";
    return {
      skills: [{ path: "/pkg/alpha/SKILL.md", enabled: true, metadata: { origin: "package", source: "npm:test" } }],
    };
  };
  env.loadSkills = () => ({
    skills: [{ name: "alpha", description: "First", filePath: "/pkg/alpha/SKILL.md" }],
  });

  const result = await runSkillsCommand(env, ["add", "alpha", "--directory"], {
    cwd: "/work/sub",
    agentDir: "/agent",
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.lines.join("\n"), /Directory scope base changed.*retry/);
  assert.equal(store.has("/agent/directory-skills.json"), false, "writes to neither directory bucket");

  const stable = await runSkillsCommand(env, ["add", "alpha", "--directory"], {
    cwd: "/work/sub",
    agentDir: "/agent",
  });
  assert.equal(stable.exitCode, 0, stable.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/directory-skills.json"), {
    "/work": { enabled: [{ source: "alpha", userCatalogPath: "/pkg/alpha/SKILL.md" }] },
  });

  // If the captured invocation directory disappears during catalog lookup, the lock-time check still blocks it.
  delete git["rev-parse --show-toplevel"];
  env.resolvePackageResources = async () => {
    store.delete("/work/sub");
    return {
      skills: [{ path: "/pkg/alpha/SKILL.md", enabled: true, metadata: { origin: "package", source: "npm:test" } }],
    };
  };
  const missing = await runSkillsCommand(env, ["add", "alpha", "--directory"], {
    cwd: "/work/sub",
    agentDir: "/agent",
  });
  assert.equal(missing.exitCode, 1);
  assert.match(missing.lines.join("\n"), /Directory scope base is unavailable: \/work\/sub/);
});

test("directory add leaves the activation list unchanged when its alias retargets under the lock", async () => {
  const cwd = "/work";
  const config = "/agent/directory-skills.json";
  const before = JSON.stringify({ [cwd]: { enabled: ["./a"] } });
  const { env, store, writes } = createEnvironment({
    files: { [cwd]: "", "/work/a": "", "/work/b": "", "/work/link": "", [config]: before },
  });
  env.path.resolve = posix.resolve;
  let target = "/work/a";
  env.fs.realpathSync = (path) => (path === "/work/link" ? target : path);
  const lock = env.lockSync;
  env.lockSync = (...args) => {
    const release = lock(...args);
    target = "/work/b";
    return release;
  };
  const result = await runSkillsCommand(env, ["add", "./link", "--directory"], { cwd, agentDir: "/agent" });
  assert.equal(result.exitCode, 1);
  assert.match(firstLine(result), /Skill path changed.*retry/);
  assert.equal(store.get(config), before);
  assert.deepEqual(writes, []);
});

test("directory add rechecks the retained alias after the lock-held checkout probe", async () => {
  const cwd = "/work";
  const agentDir = "/agent";
  const config = `${agentDir}/directory-skills.json`;
  const alias = `${cwd}/alias.md`;
  const filePath = `${cwd}/review.md`;
  const other = `${cwd}/other.md`;
  const before = JSON.stringify({ [cwd]: { enabled: ["./alias.md"] } });
  const { env, store, writes, locks } = createEnvironment({
    files: { [cwd]: "", [alias]: "", [filePath]: "", [other]: "", [config]: before },
    git: { "rev-parse --show-toplevel": cwd },
  });
  env.path = posix;
  let aliasTarget = filePath;
  env.fs.realpathSync = (path) => (path === alias ? aliasTarget : path);
  const exec = env.execFileSync;
  env.execFileSync = (file, args, options) => {
    if (gitCommand(args) === "rev-parse --show-toplevel" && locks.some(({ held }) => held)) aliasTarget = other;
    return exec(file, args, options);
  };
  const add = () => runSkillsCommand(env, ["add", "./review.md", "--directory"], { cwd, agentDir });

  const changed = await add();
  assert.equal(changed.exitCode, 1);
  assert.match(firstLine(changed), /Stored skill path changed.*retry/u);
  assert.equal(store.get(config), before);
  assert.deepEqual(writes, []);

  aliasTarget = filePath;
  env.execFileSync = exec;
  const load = env.loadSkills;
  env.loadSkills = (options) => {
    if (locks.some(({ held }) => held)) assert.deepEqual(options.skillPaths, [alias]);
    return load(options);
  };
  const stable = await add();
  assert.equal(stable.exitCode, 0, stable.lines.join("\n"));
  assert.deepEqual(readStored(store, config)[cwd].enabled, ["./alias.md"]);
});

test("worktrees of one repository share repository entries but keep separate directory entries", () => {
  const { env, store } = createEnvironment({ files: { "/home/dev/app": "", "/home/dev/worktrees/feature": "" } });
  withCheckouts(env, {
    "/home/dev/app": "/home/dev/app",
    "/home/dev/worktrees/feature": "/home/dev/worktrees/feature",
  });
  const main = { cwd: "/home/dev/app", agentDir: "/agent" };
  const feature = { cwd: "/home/dev/worktrees/feature", agentDir: "/agent" };

  assert.equal(updatePersistedSkill(env, "add", "shared", "repo", main), true);
  assert.equal(updatePersistedSkill(env, "add", "main-only", "directory", main), true);
  assert.equal(updatePersistedSkill(env, "add", "feature-only", "directory", feature), true);

  assert.deepEqual(readStored(store, "/agent/directory-skills.json"), {
    "/home/dev/app": { enabled: ["main-only"] },
    "/home/dev/worktrees/feature": { enabled: ["feature-only"] },
  });
  assert.deepEqual(getActiveSkillEntries(env, main), [
    { scope: "repo", source: "shared" },
    { scope: "directory", source: "main-only" },
  ]);
  assert.deepEqual(getActiveSkillEntries(env, feature), [
    { scope: "repo", source: "shared" },
    { scope: "directory", source: "feature-only" },
  ]);
});

test("removing the last directory entry drops its key, and other keys are never pruned", () => {
  const { env, store } = createEnvironment({
    files: {
      "/agent/directory-skills.json": JSON.stringify({
        "/gone/elsewhere": { enabled: ["stale"] },
        "/work": { enabled: ["alpha"] },
      }),
    },
  });
  const options = { cwd: "/work", agentDir: "/agent" };

  assert.equal(updatePersistedSkill(env, "remove", "alpha", "directory", options), true);
  assert.deepEqual(
    readStored(store, "/agent/directory-skills.json"),
    { "/gone/elsewhere": { enabled: ["stale"] } },
    "a key for a missing directory is inert and kept",
  );
  assert.equal(updatePersistedSkill(env, "remove", "alpha", "directory", options), false);
});

test("directory removal does not re-evaluate a stored alias after it matches", async () => {
  const config = "/agent/directory-skills.json";
  const { env, store } = createEnvironment({
    files: {
      [config]: JSON.stringify({ "/work": { enabled: ["./alias", "keep"] } }),
      "/work": "",
      "/work/alias": "",
      "/work/skill": "",
    },
  });
  env.path.resolve = posix.resolve;
  let resolutions = 0;
  env.fs.realpathSync = (path) => {
    if (path !== "/work/alias") return path;
    resolutions += 1;
    return resolutions === 1 ? "/work/skill" : "/work/retargeted";
  };

  const result = await runSkillsCommand(env, ["remove", "./skill", "--directory"], {
    cwd: "/work",
    agentDir: "/agent",
  });
  assert.equal(result.exitCode, 0, result.lines.join("\n"));
  assert.deepEqual(readStored(store, config)["/work"].enabled, ["keep"]);
  assert.equal(resolutions, 1);
});

test("updatePersistedSkill locks the directory configuration under its own lock file", () => {
  const { env, locks } = createEnvironment({ files: { "/work": "" } });
  updatePersistedSkill(env, "add", "alpha", "directory", { cwd: "/work", agentDir: "/agent" });
  assert.deepEqual(locks, [{ lockfilePath: "/agent/directory-skills.json.lock", held: false }]);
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
  const lockSync = env.lockSync;
  env.lockSync = (directory, options) => {
    assert.equal(directory, "/agent");
    assert.deepEqual(options, { realpath: false, lockfilePath: "/agent/skills.json.lock" });
    return lockSync(directory, options);
  };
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

test("directory add does not write if its base disappears while waiting for the lock", async () => {
  const config = "/agent/directory-skills.json";
  const before = JSON.stringify({ "/work": { enabled: ["old"] }, "/other": { enabled: ["untouched"] } });
  const { env, store, locks, writes } = createEnvironment({
    files: { [config]: before, "/work": "", "/skills/new": "" },
  });
  const lockSync = env.lockSync;
  let attempts = 0;
  env.lockSync = (directory, options) => {
    attempts += 1;
    if (attempts === 1) throw lockError("ELOCKED");
    return lockSync(directory, options);
  };
  env.sleepSync = () => {
    store.delete("/work");
  };
  const options = { cwd: "/work", agentDir: "/agent" };
  const add = await runSkillsCommand(env, ["add", "/skills/new", "--directory"], options);
  assert.equal(add.exitCode, 1);
  assert.match(add.lines[0] ?? "", /Directory scope base is unavailable: \/work/);
  assert.equal(attempts, 2);
  assert.equal(locks[0]?.held, false);
  assert.equal(store.get(config), before);
  assert.deepEqual(writes, []);

  const remove = await runSkillsCommand(env, ["remove", "old", "--directory"], options);
  assert.equal(remove.exitCode, 0, remove.lines.join("\n"));
  assert.deepEqual(readStored(store, config), { "/other": { enabled: ["untouched"] } });
});

test("directory add does not write if its captured key becomes a symlink while waiting for the lock", async () => {
  const config = "/agent/directory-skills.json";
  const before = JSON.stringify({ "/work/a": { enabled: ["old"] } });
  const { env, store, locks, writes } = createEnvironment({
    files: { [config]: before, "/work/a": "", "/work/b": "", "/skills/new": "" },
  });
  const lockSync = env.lockSync;
  let redirected = false;
  env.lockSync = (directory, options) => {
    if (!redirected) throw lockError("ELOCKED");
    return lockSync(directory, options);
  };
  env.sleepSync = () => {
    redirected = true;
  };
  env.fs.realpathSync = (path) => (redirected && path === "/work/a" ? "/work/b" : path);
  const result = await runSkillsCommand(env, ["add", "/skills/new", "--directory"], {
    cwd: "/work/a",
    agentDir: "/agent",
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.lines[0] ?? "", /Directory scope base is unavailable: \/work\/a/);
  assert.equal(locks[0]?.held, false);
  assert.equal(store.get(config), before);
  assert.deepEqual(writes, []);
});

test("directory remove does not match through a base redirected while waiting for the lock", async () => {
  const config = "/agent/directory-skills.json";
  const before = JSON.stringify({ "/work/a": { enabled: ["./skill"] } });
  const { env, store, writes } = createEnvironment({
    files: { [config]: before, "/work/a": "", "/work/a/skill": "", "/work/b": "", "/work/b/skill": "" },
  });
  env.path.resolve = posix.resolve;
  const lockSync = env.lockSync;
  let contended = true;
  let redirected = false;
  env.lockSync = (directory, options) => {
    if (contended) throw lockError("ELOCKED");
    return lockSync(directory, options);
  };
  env.sleepSync = () => {
    contended = false;
    redirected = true;
  };
  // While redirected, `/work/a` is a symlink to `/work/b`, so its stored `./skill` resolves to `/work/b/skill`.
  env.fs.realpathSync = (path) =>
    redirected && path.startsWith("/work/a") ? path.replace("/work/a", "/work/b") : path;
  const options = { cwd: "/work/a", agentDir: "/agent" };
  const redirectedRemove = await runSkillsCommand(env, ["remove", "/work/b/skill", "--directory"], options);
  assert.equal(redirectedRemove.exitCode, 1);
  assert.match(redirectedRemove.lines[0] ?? "", /Directory scope base was redirected: \/work\/a/);
  assert.equal(store.get(config), before);
  assert.deepEqual(writes, []);

  redirected = false;
  const remove = await runSkillsCommand(env, ["remove", "./skill", "--directory"], options);
  assert.equal(remove.exitCode, 0, remove.lines.join("\n"));
  assert.deepEqual(readStored(store, config), {});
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

test("active shows distinct removal operands for checkout-relative entries from a subdirectory", async () => {
  const { env, store } = createEnvironment({
    files: {
      "/work": "",
      "/agent/directory-skills.json": JSON.stringify({
        "/work": { enabled: ["skills/review", "sub/skills/review"] },
      }),
    },
  });
  withCheckouts(env, { "/work/sub": "/work" });
  const options = { cwd: "/work/sub", agentDir: "/agent" };
  const result = await runSkillsCommand(env, ["active"], options);
  assert.deepEqual(result.lines, [
    "Active skills:",
    "  directory: /work/skills/review",
    "  directory: /work/sub/skills/review",
  ]);

  const { context, calls } = createInteractiveContext(env);
  context.cwd = options.cwd;
  await handleSkillsInteractive(env, "/skills active", context);
  assert.deepEqual(calls.output, [result.lines.join("\n")]);

  const operand = result.lines[1]?.replace("  directory: ", "") ?? "";
  const removed = await runSkillsCommand(env, ["remove", operand, "--directory"], options);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/directory-skills.json")["/work"].enabled, ["sub/skills/review"]);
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
  assert.deepEqual(result.session, { action: "add", path: "/pkg/alpha/SKILL.md" });
  assert.equal(store.has("/agent/skills.json"), false, "session scope writes nothing to disk");
});

test("runSkillsCommand rejects session scope on the non-interactive surface", async () => {
  const { env } = withCatalog([{ name: "alpha", description: "First", filePath: "/pkg/alpha/SKILL.md" }]);
  const result = await runSkillsCommand(env, ["add", "alpha", "--session"], { cwd: "/work", agentDir: "/agent" });
  assert.equal(result.exitCode, 1);
  // `--session` is not an allowed scope here, so scope parsing rejects it before any usage text is produced.
  assert.deepEqual(result.lines, ["Specify exactly one scope: --global, --repo, or --directory."]);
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

test("~ and variable spellings are persisted as typed and repeated adds deduplicate", async () => {
  const { env, store } = createEnvironment({ variables: { HOME: "/home/dev", REPOS: "/home/dev/repos" } });
  const existing = new Set(["/home/dev/skills/alpha", "/home/dev/repos/app/.agents/skills/beta/SKILL.md"]);
  env.fs.existsSync = (path) => existing.has(path) || store.has(path);
  const options = { cwd: "/work", agentDir: "/agent" };

  for (const source of [
    "~/skills/alpha",
    "$HOME/skills/alpha",
    "${REPOS}/app/.agents/skills/beta/SKILL.md",
    "$HOME/skills/alpha",
  ]) {
    const result = await runSkillsCommand(env, ["add", source, "--global"], options);
    assert.equal(result.exitCode, 0, result.lines.join("\n"));
  }
  assert.deepEqual(
    readStored(store, "/agent/skills.json").enabled,
    ["~/skills/alpha", "$HOME/skills/alpha", "${REPOS}/app/.agents/skills/beta/SKILL.md"],
    "fixed and variable spellings persist separately without adding a repeated spelling twice",
  );

  const removed = await runSkillsCommand(env, ["remove", "$HOME/skills/alpha", "--global"], options);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, [
    "~/skills/alpha",
    "${REPOS}/app/.agents/skills/beta/SKILL.md",
  ]);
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
    const cwd = args[1] ?? "";
    const command = gitCommand(args);
    if (command === "remote get-url upstream") return "git@github.com:team/app.git";
    if (command === "rev-parse --show-toplevel" && roots[cwd] !== undefined) return checkoutOutput(args, roots[cwd]);
    throw nonRepositoryError();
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

test("a directory path is persisted relative to its base and resolves from any subdirectory", async () => {
  const { env, store } = createEnvironment();
  withCheckouts(env, { "/home/dev/app": "/home/dev/app", "/home/dev/app/docs": "/home/dev/app" });
  const existing = new Set(["/home/dev/app", "/home/dev/app/docs/delta", "/home/dev/shared/gamma"]);
  env.fs.existsSync = (path) => existing.has(path) || store.has(path);

  for (const source of ["./delta", "~/shared/gamma"]) {
    const result = await runSkillsCommand(env, ["add", source, "--directory"], {
      cwd: "/home/dev/app/docs",
      agentDir: "/agent",
    });
    assert.equal(result.exitCode, 0, result.lines.join("\n"));
    assert.deepEqual(result.lines, [`Enabled ${source} for directory scope.`]);
  }
  assert.deepEqual(readStored(store, "/agent/directory-skills.json"), {
    "/home/dev/app": { enabled: ["docs/delta", "~/shared/gamma"] },
  });

  const resolved = await resolveActiveSkillPaths(env, {
    cwd: "/home/dev/app",
    agentDir: "/agent",
    resolvedSkillResources: [],
    resolveResourcePath: (path) => env.resolvePath(path, "/home/dev/app", { trim: true }),
  });
  assert.deepEqual(resolved, { paths: ["/home/dev/app/docs/delta", "/home/dev/shared/gamma"], diagnostics: [] });

  const removed = await runSkillsCommand(env, ["remove", "/home/dev/app/docs/delta", "--directory"], {
    cwd: "/home/dev/app",
    agentDir: "/agent",
  });
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/directory-skills.json")["/home/dev/app"].enabled, ["~/shared/gamma"]);
});

test("directory-relative persistence freezes literal tilde and dollar paths inside the base", async () => {
  const variables = { SKILL_PATH: "/work/$LITERAL/skill", LITERAL: "different" };
  const { env, store } = createEnvironment({
    files: { "/work": "", "/work/~/skill": "", "/work/$LITERAL/skill": "", "/work/different/skill": "" },
    variables,
  });
  env.path.resolve = posix.resolve;
  const options = { cwd: "/work", agentDir: "/agent" };
  for (const source of ["./~/skill", "$SKILL_PATH"]) {
    const result = await runSkillsCommand(env, ["add", source, "--directory"], options);
    assert.equal(result.exitCode, 0, result.lines.join("\n"));
  }
  const literal = { source: "$LITERAL/skill", literal: true };
  assert.deepEqual(readStored(store, "/agent/directory-skills.json")["/work"].enabled, ["./~/skill", literal]);
  variables.SKILL_PATH = "/work/different/skill";
  assert.deepEqual(await resolveActiveSkillPaths(env, { ...options, resolveResourcePath: (path) => path }), {
    paths: ["/work/~/skill", "/work/$LITERAL/skill"],
    diagnostics: [],
  });
  const removed = await runSkillsCommand(
    env,
    ["remove", "--directory", "--stored-literal", "--", literal.source],
    options,
  );
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/directory-skills.json")["/work"].enabled, ["./~/skill"]);
});

test("an unset variable in an in-base directory path is saved literally", async () => {
  const { env, store } = createEnvironment({
    files: { "/work": "", "/work/$LITERAL/skill": "" },
    variables: { SKILL_PATH: "/work/$LITERAL/skill" },
  });
  env.path.resolve = posix.resolve;
  const result = await runSkillsCommand(env, ["add", "$SKILL_PATH", "--directory"], {
    cwd: "/work",
    agentDir: "/agent",
  });
  assert.equal(result.exitCode, 0, result.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/directory-skills.json")["/work"].enabled, [
    { source: "$LITERAL/skill", literal: true },
  ]);
});

test("an alias does not turn into a generated home spelling with an unset variable", async () => {
  const alias = "/work/alias";
  const target = "/home/dev/$TAG/review";
  const other = "/home/dev/blue/review";
  /** @type {Record<string, string>} */
  const variables = {};
  const { env, store } = createEnvironment({
    files: { "/work": "", [alias]: "", [target]: "", [other]: "" },
    variables,
  });
  env.path.resolve = posix.resolve;
  env.fs.realpathSync = (path) => (path === alias ? target : path);
  const options = { cwd: "/work", agentDir: "/agent" };
  const result = await runSkillsCommand(env, ["add", "./alias", "--directory"], options);
  assert.equal(result.exitCode, 0, result.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/directory-skills.json")["/work"].enabled, [alias]);
  Object.assign(variables, { TAG: "blue" });
  const loaded = await resolveActiveSkillPaths(env, { ...options, resolveResourcePath: (path) => path });
  assert.deepEqual(loaded, { paths: [alias], diagnostics: [] });
});

test("directory-relative literal entries keep their target when variables change", async () => {
  const literal = "/work/$TAG/review";
  const elsewhere = "/work/blue/review";
  /** @type {Record<string, string>} */
  const variables = {};
  const { env, store } = createEnvironment({ files: { "/work": "", [literal]: "", [elsewhere]: "" }, variables });
  env.path.resolve = posix.resolve;
  env.resolvePath = (input, cwd) => (input.startsWith("file://") ? posixPathFromUrl(input) : posix.resolve(cwd, input));
  const options = { cwd: "/work", agentDir: "/agent" };
  const added = await runSkillsCommand(env, ["add", "./$TAG/review", "--directory"], options);
  assert.equal(added.exitCode, 0, added.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/directory-skills.json")["/work"].enabled, [
    { source: "$TAG/review", literal: true },
  ]);
  variables.TAG = "blue";
  const result = await resolveActiveSkillPaths(env, { ...options, resolveResourcePath: (path) => path });
  assert.deepEqual(result, { paths: [literal], diagnostics: [] });
  const removed = await runSkillsCommand(env, ["remove", "file:///work/%24TAG/review", "--directory"], options);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/directory-skills.json"), {});
});

test("a fallback spelling whose literal variable is set now is stored without expansion", async () => {
  const { env, store } = createEnvironment({
    files: { "/work/$LITERAL/skill": "" },
    variables: { PWD: "/work/$LITERAL", LITERAL: "other" },
  });
  env.path.resolve = posix.resolve;
  const result = await runSkillsCommand(env, ["add", "$PWD/skill", "--global"], { cwd: "/work", agentDir: "/agent" });
  assert.equal(result.exitCode, 0, result.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, [
    { source: "/work/$LITERAL/skill", literal: true },
  ]);
});

test("a scoped file: path without // is relative to the stored base, not cwd", async () => {
  const source = "file:review/skill";
  const fileUrl = "file:///elsewhere/skill";
  const config = "/agent/directory-skills.json";
  const { env, store } = createEnvironment({
    files: {
      "/work": "",
      "/work/file:review/skill": "",
      "/work/sub/file:review/skill": "",
      "/elsewhere/skill": "",
      [config]: JSON.stringify({ "/work": { enabled: [source, fileUrl] } }),
    },
  });
  withCheckouts(env, { "/work/sub": "/work" });
  env.path.resolve = posix.resolve;
  env.resolvePath = (input, cwd) => (input.startsWith("file://") ? posixPathFromUrl(input) : posix.resolve(cwd, input));
  const options = { cwd: "/work/sub", agentDir: "/agent" };
  const loaded = await resolveActiveSkillPaths(env, {
    ...options,
    resolveResourcePath: (path) => env.resolvePath(path, options.cwd, { trim: true }),
  });
  assert.deepEqual(loaded, { paths: ["/work/file:review/skill", "/elsewhere/skill"], diagnostics: [] });
  assert.equal((await runSkillsCommand(env, ["remove", source, "--directory"], options)).exitCode, 1);
  assert.equal((await runSkillsCommand(env, ["remove", "../file:review/skill", "--directory"], options)).exitCode, 0);
  assert.deepEqual(readStored(store, config)["/work"].enabled, [fileUrl]);
});

test("malformed stored file URLs do not block valid skills or their removal", async () => {
  const invalid = "file:///work/bad%";
  const config = "/agent/directory-skills.json";
  const valid = "/work/valid";
  const { env, store } = createEnvironment({
    files: {
      "/work": "",
      "/skills/global": "",
      [valid]: "",
      "/agent/skills.json": JSON.stringify({ enabled: ["/skills/global"] }),
      [config]: JSON.stringify({ "/work": { enabled: [invalid, valid] } }),
    },
  });
  env.resolvePath = (input, cwd) => (input.startsWith("file://") ? posixPathFromUrl(input) : posix.resolve(cwd, input));
  const options = { cwd: "/work", agentDir: "/agent" };
  const loaded = await resolveActiveSkillPaths(env, {
    ...options,
    resolveResourcePath: (path) => env.resolvePath(path, options.cwd, { trim: true }),
  });
  assert.deepEqual(loaded.paths, ["/skills/global", valid]);
  assert.deepEqual(loaded.diagnostics, [
    { type: "warning", message: "Active skill could not be resolved: invalid file URL", path: invalid },
  ]);
  const removed = await runSkillsCommand(env, ["remove", valid, "--directory"], options);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, config)["/work"].enabled, [invalid]);
});

test("persisted removal matches malformed file URLs by exact spelling only", async () => {
  const first = "file:///tmp/%ZZ";
  const second = "file:///tmp/%YY";
  const config = "/agent/directory-skills.json";
  const { env, store } = createEnvironment({
    files: {
      "/work": "",
      [config]: JSON.stringify({ "/work": { enabled: [{ source: first }, second] } }),
      "/agent/skills.json": JSON.stringify({ enabled: [first] }),
    },
  });
  env.resolvePath = (path, cwd) => (path.startsWith("file://") ? posixPathFromUrl(path) : posix.resolve(cwd, path));
  const options = { cwd: "/work", agentDir: "/agent" };
  const removed = await runSkillsCommand(env, ["remove", first, "--directory"], options);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, config)["/work"].enabled, [second]);
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, [first]);
  assert.equal((await runSkillsCommand(env, ["remove", first, "--directory"], options)).exitCode, 1);
  assert.deepEqual(readStored(store, config)["/work"].enabled, [second]);
  assert.equal((await runSkillsCommand(env, ["remove", second, "--directory"], options)).exitCode, 0);
  assert.deepEqual(readStored(store, config), {});
});

test("an in-base file URL stays literal even when its decoded variable is set on a later load", async () => {
  const literal = "/work/$LITERAL/review";
  const expanded = "/work/other/review";
  const source = "file:///work/%24LITERAL/review";
  const { env, store } = createEnvironment({ files: { "/work": "", [literal]: "", [expanded]: "" } });
  env.resolvePath = (path, cwd) => (path.startsWith("file://") ? posixPathFromUrl(path) : posix.resolve(cwd, path));
  const options = { cwd: "/work", agentDir: "/agent" };
  const added = await runSkillsCommand(env, ["add", source, "--directory"], options);
  assert.equal(added.exitCode, 0, added.lines.join("\n"));
  env.environmentVariable = (name) => (name === "LITERAL" ? "other" : undefined);
  const loaded = await resolveActiveSkillPaths(env, {
    ...options,
    resolveResourcePath: (path) => env.resolvePath(path, options.cwd, { trim: true }),
  });
  assert.deepEqual(loaded, { paths: [literal], diagnostics: [] });
  assert.deepEqual(readStored(store, "/agent/directory-skills.json")["/work"].enabled, [
    { source: "$LITERAL/review", literal: true },
  ]);
  assert.equal((await runSkillsCommand(env, ["remove", expanded, "--directory"], options)).exitCode, 1);
  assert.equal((await runSkillsCommand(env, ["remove", source, "--directory"], options)).exitCode, 0);
});

test("an explicit file URL remains usable for a persisted path with a literal variable reference", async () => {
  const literal = "/work/$LITERAL/review";
  const expanded = "/work/other/review";
  const source = "file:///work/%24LITERAL/review";
  const { env, store } = createEnvironment({
    variables: { LITERAL: "other" },
    files: { "/work": "", [literal]: "", [expanded]: "" },
  });
  const resolvePath = env.resolvePath;
  env.resolvePath = (input, cwd, options) =>
    input.startsWith("file://") ? posixPathFromUrl(input) : resolvePath(input, cwd, options);
  const options = { cwd: "/work", agentDir: "/agent" };
  const added = await runSkillsCommand(env, ["add", source, "--directory"], options);
  assert.equal(added.exitCode, 0, added.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/directory-skills.json")["/work"].enabled, [
    { source: "$LITERAL/review", literal: true },
  ]);
  const loaded = await resolveActiveSkillPaths(env, {
    ...options,
    resolveResourcePath: (path) => env.resolvePath(path, options.cwd, { trim: true }),
  });
  assert.deepEqual(loaded, { paths: [literal], diagnostics: [] });
  assert.equal((await runSkillsCommand(env, ["remove", expanded, "--directory"], options)).exitCode, 1);
  assert.equal((await runSkillsCommand(env, ["remove", source, "--directory"], options)).exitCode, 0);
});

test("a directory-relative spelling that starts with whitespace keeps its ./ prefix", async () => {
  const { env, store } = createEnvironment({ files: { "/work": "", "/work/ notes/SKILL.md": "" } });
  env.path.resolve = posix.resolve;
  const options = { cwd: "/work", agentDir: "/agent" };
  const result = await runSkillsCommand(env, ["add", "./ notes/SKILL.md", "--directory"], options);
  assert.equal(result.exitCode, 0, result.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/directory-skills.json")["/work"].enabled, ["./ notes/SKILL.md"]);
  assert.deepEqual(await resolveActiveSkillPaths(env, { ...options, resolveResourcePath: (path) => path }), {
    paths: ["/work/ notes/SKILL.md"],
    diagnostics: [],
  });
});

test("persisted add rejects a generated dot that Pi would trim to a different checkout", async () => {
  const root = "/work/app ";
  const alias = "/tmp/review-link";
  const { env, writes } = createEnvironment({ files: { [root]: "", [alias]: "", "/work/app": "" } });
  env.path.resolve = posix.resolve;
  env.fs.realpathSync = (path) => (path === alias ? root : path);
  withCheckouts(env, { [root]: root });
  const options = { cwd: root, agentDir: "/agent" };
  const result = await runSkillsCommand(env, ["add", alias, "--repo"], options);
  assert.equal(result.exitCode, 1, result.lines.join("\n"));
  assert.match(firstLine(result), /whitespace.*trim/i);
  assert.deepEqual(writes, []);
  // Directory scope keeps the external alias rather than replacing it with the generated dot.
  const directory = await runSkillsCommand(env, ["add", alias, "--directory"], options);
  assert.equal(directory.exitCode, 0, directory.lines.join("\n"));
});

test("an unloadable stored URL cannot block adding a usable alias to the same target", async () => {
  const real = "/work/review ";
  const first = "/work/review-link";
  const second = "/work/second-link";
  const url = "file:///work/review%20";
  const config = "/agent/directory-skills.json";
  const { env, store } = createEnvironment({
    files: {
      "/work": "",
      [real]: "",
      [first]: "",
      [second]: "",
      [config]: JSON.stringify({ "/work": { enabled: [url] } }),
    },
  });
  env.path.resolve = posix.resolve;
  env.resolvePath = (path, cwd) => (path.startsWith("file://") ? posixPathFromUrl(path) : posix.resolve(cwd, path));
  env.fs.realpathSync = (path) => (path === first || path === second ? real : path);
  const options = { cwd: "/work", agentDir: "/agent" };
  for (const alias of [first, second]) {
    const added = await runSkillsCommand(env, ["add", alias, "--directory"], options);
    assert.equal(added.exitCode, 0, added.lines.join("\n"));
  }
  assert.deepEqual(readStored(store, config)["/work"].enabled, [url, "./review-link"]);
  const loaded = await resolveActiveSkillPaths(env, {
    ...options,
    resolveResourcePath: (path) => env.resolvePath(path, options.cwd, { trim: true }),
  });
  assert.deepEqual(loaded.paths, [first]);
  assert.equal(loaded.diagnostics[0]?.path, url);
  const removed = await runSkillsCommand(env, ["remove", url, "--directory"], options);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, config)["/work"].enabled, ["./review-link"]);
  const removedAlias = await runSkillsCommand(env, ["remove", url, "--directory"], options);
  assert.equal(removedAlias.exitCode, 0, removedAlias.lines.join("\n"));
  assert.deepEqual(readStored(store, config), {});
});

test("a generated directory spelling cannot turn a trailing-space alias target into a different skill", async () => {
  const alias = "/home/dev/work/alias";
  const near = "/home/dev/work/skills/review";
  const real = `${near} `;
  const { env, store } = createEnvironment({
    files: { "/home/dev/work": "", [alias]: "", [near]: "", [real]: "" },
  });
  env.path.resolve = posix.resolve;
  env.fs.realpathSync = (path) => (path === alias ? real : path);
  const options = { cwd: "/home/dev/work", agentDir: "/agent" };
  const add = await runSkillsCommand(env, ["add", "./alias", "--directory"], options);
  assert.equal(add.exitCode, 0, add.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/directory-skills.json")[options.cwd].enabled, ["./alias"]);
  const active = await resolveActiveSkillPaths(env, { ...options, resolveResourcePath: (path) => path.trim() });
  assert.deepEqual(active.paths, [alias]);
  assert.equal((await runSkillsCommand(env, ["remove", near, "--directory"], options)).exitCode, 1);
  assert.equal((await runSkillsCommand(env, ["remove", "./alias", "--directory"], options)).exitCode, 0);
});

test("a directory path add leaves both buckets unchanged if the checkout changes under the lock", async () => {
  const config = "/agent/directory-skills.json";
  const before = JSON.stringify({ "/work/sub": { enabled: ["existing"] } });
  const { env, store, writes } = createEnvironment({
    files: { "/work/sub": "", "/work/sub/skills/review": "", [config]: before },
  });
  env.path = posix;
  const lockSync = env.lockSync;
  env.lockSync = (path, args) => {
    const release = lockSync(path, args);
    withCheckouts(env, { "/work/sub": "/work" });
    return release;
  };
  const result = await runSkillsCommand(env, ["add", "./skills/review", "--directory"], {
    cwd: "/work/sub",
    agentDir: "/agent",
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.lines.join("\n"), /Directory scope base changed.*retry/);
  assert.equal(store.get(config), before);
  assert.deepEqual(writes, []);
});

test("a directory add does not write if the skill disappears while taking the lock", async () => {
  const target = "/work/review";
  const config = "/agent/directory-skills.json";
  const before = JSON.stringify({ "/work": { enabled: ["existing"] } });
  const { env, store, writes } = createEnvironment({ files: { "/work": "", [target]: "", [config]: before } });
  env.path = posix;
  const lockSync = env.lockSync;
  env.lockSync = (path, args) => {
    const release = lockSync(path, args);
    store.delete(target);
    return release;
  };
  const result = await runSkillsCommand(env, ["add", "./review", "--directory"], { cwd: "/work", agentDir: "/agent" });
  assert.equal(result.exitCode, 1);
  assert.match(result.lines.join("\n"), /No longer a loadable skill.*retry/);
  assert.equal(store.get(config), before);
  assert.deepEqual(writes, []);
});

test("a directory file add rejects a Markdown file replaced by a skill directory while taking the lock", async () => {
  const root = "/work/app";
  const agentDir = "/agent";
  const config = `${agentDir}/directory-skills.json`;
  const userSkill = `${agentDir}/skills/review.md`;
  const localSkill = `${root}/local.md`;
  const before = JSON.stringify({ [root]: { enabled: ["existing"] } });
  const { env, store, writes } = createEnvironment({
    files: { [root]: "", [userSkill]: "", [localSkill]: "", [config]: before },
  });
  env.path = posix;
  withCheckouts(env, { [root]: root });
  const directories = new Set([root]);
  env.fs.isDirectory = (path) => directories.has(path);
  env.loadSkillsFromDir = ({ dir }) => ({
    skills: dir === `${agentDir}/skills` ? [{ name: "review", description: "User review", filePath: userSkill }] : [],
  });
  env.loadSkills = ({ skillPaths }) => ({
    skills: skillPaths.flatMap((path) =>
      store.has(path) ? [{ name: "review", description: "Skill", filePath: path }] : [],
    ),
  });
  const lockSync = env.lockSync;
  /** @type {string | undefined} */
  let replaceOnLock;
  env.lockSync = (path, args) => {
    const release = lockSync(path, args);
    if (replaceOnLock !== undefined) directories.add(replaceOnLock);
    return release;
  };
  const options = { cwd: root, agentDir };

  // User-catalog pin: review.md turns into a directory containing SKILL.md under the lock.
  replaceOnLock = userSkill;
  const userReplaced = await runSkillsCommand(env, ["add", "review", "--directory"], options);
  assert.equal(userReplaced.exitCode, 1, userReplaced.lines.join("\n"));
  assert.match(firstLine(userReplaced), /No longer a Markdown file at \/agent\/skills\/review\.md; retry/u);
  assert.equal(store.get(config), before);
  assert.deepEqual(writes, []);

  // Explicit Markdown path: local.md turns into a directory containing SKILL.md under the lock.
  replaceOnLock = localSkill;
  const pathReplaced = await runSkillsCommand(env, ["add", "./local.md", "--directory"], options);
  assert.equal(pathReplaced.exitCode, 1, pathReplaced.lines.join("\n"));
  assert.match(firstLine(pathReplaced), /No longer a Markdown file at \/work\/app\/local\.md; retry/u);
  assert.equal(store.get(config), before);
  assert.deepEqual(writes, []);

  // Unchanged Markdown files still pass both checks and reload.
  directories.delete(userSkill);
  replaceOnLock = undefined;
  const userStable = await runSkillsCommand(env, ["add", "review", "--directory"], options);
  assert.equal(userStable.exitCode, 0, userStable.lines.join("\n"));
  assert.deepEqual(readStored(store, config)[root].enabled, [
    "existing",
    { source: "review", userCatalogPath: userSkill },
  ]);
  assert.deepEqual(
    (await resolveActiveSkillPaths(env, { cwd: root, agentDir, resolveResourcePath: (path) => path })).paths,
    [userSkill],
  );
});

test("a checkout catalog pin still requires a file if its type changes after discovery", async () => {
  const root = "/work/app";
  const agentDir = "/agent";
  const config = `${agentDir}/directory-skills.json`;
  const filePath = `${root}/.agents/skills/review.md`;
  const before = JSON.stringify({ [root]: { enabled: ["existing"] } });
  const { env, store, writes } = createEnvironment({ files: { [root]: "", [filePath]: "", [config]: before } });
  env.path = posix;
  withCheckouts(env, { [root]: root });
  const skill = { name: "review", description: "Checkout review", filePath };
  let replaced = false;
  env.fs.isDirectory = (path) => path === root || (path === filePath && replaced);
  env.loadSkillsFromDir = ({ dir }) => ({ skills: dir === `${root}/.agents/skills` ? [skill] : [] });
  env.loadSkills = ({ skillPaths }) => ({
    skills: skillPaths.includes(filePath) ? [{ ...skill, filePath: replaced ? `${filePath}/SKILL.md` : filePath }] : [],
  });
  env.resolvePackageResources = () => {
    replaced = true;
    return Promise.resolve({ skills: [] });
  };
  const options = { cwd: root, agentDir, settingsManager: { isProjectTrusted: () => true } };

  const added = await runSkillsCommand(env, ["add", "review", "--directory"], options);
  assert.equal(added.exitCode, 1);
  assert.match(firstLine(added), /No longer a Markdown file.*retry/u);
  assert.equal(store.get(config), before);
  assert.deepEqual(writes, []);

  // The same directory remains a valid explicit path operand.
  const explicit = await runSkillsCommand(env, ["add", "./.agents/skills/review.md", "--directory"], options);
  assert.equal(explicit.exitCode, 0, explicit.lines.join("\n"));
  assert.deepEqual(readStored(store, config)[root].enabled, ["existing", ".agents/skills/review.md"]);
});

for (const kind of ["user pin", "checkout pin", "plain directory name"]) {
  test(`a directory ${kind} still provides the selected catalog name under the lock`, async () => {
    const cwd = "/work/app";
    const agentDir = "/agent";
    const config = `${agentDir}/directory-skills.json`;
    const catalogDir = kind === "user pin" ? `${agentDir}/skills` : `${cwd}/.agents/skills`;
    const filePath = `${catalogDir}/review.md`;
    const before = JSON.stringify({ [cwd]: { enabled: [] } });
    const { env, store, writes } = createEnvironment({ files: { [cwd]: "", [filePath]: "", [config]: before } });
    env.path = posix;
    if (kind !== "plain directory name") withCheckouts(env, { [cwd]: cwd });
    let name = "review";
    const skill = () => ({ name, description: "A catalog skill", filePath });
    env.loadSkillsFromDir = ({ dir }) => ({ skills: dir === catalogDir ? [skill()] : [] });
    env.loadSkills = ({ skillPaths }) => ({ skills: skillPaths.includes(filePath) ? [skill()] : [] });
    const lockSync = env.lockSync;
    env.lockSync = (path, args) => {
      const release = lockSync(path, args);
      name = "revised";
      return release;
    };
    const options = { cwd, agentDir, settingsManager: { isProjectTrusted: () => true } };
    const add = () => runSkillsCommand(env, ["add", "review", "--directory"], options);

    const renamed = await add();
    assert.equal(renamed.exitCode, 1);
    assert.match(firstLine(renamed), /No longer a loadable skill named review.*retry/u);
    assert.equal(store.get(config), before);
    assert.deepEqual(writes, []);

    // Retrying with the selected name still present succeeds for the same file.
    env.lockSync = lockSync;
    name = "review";
    const stable = await add();
    assert.equal(stable.exitCode, 0, stable.lines.join("\n"));
    assert.equal(readStored(store, config)[cwd].enabled.length, 1);
  });
}

test("directory mutations do not fall back to a subdirectory when Git times out", async () => {
  const { env, store, writes } = createEnvironment({ files: { "/work/app": "", "/work/app/docs/skill": "" } });
  env.path.resolve = posix.resolve;
  env.execFileSync = () => {
    throw Object.assign(new Error("git did not finish"), { code: "ETIMEDOUT", signal: "SIGTERM" });
  };
  const options = { cwd: "/work/app/docs", agentDir: "/agent" };
  for (const command of ["add", "remove"]) {
    const result = await runSkillsCommand(env, [command, "./skill", "--directory"], options);
    assert.equal(result.exitCode, 1, result.lines.join("\n"));
    assert.match(result.lines.join("\n"), /Git checkout discovery timed out/);
  }
  assert.deepEqual(writes, []);

  withCheckouts(env, { "/work/app/docs": "/work/app" });
  const retry = await runSkillsCommand(env, ["add", "./skill", "--directory"], options);
  assert.equal(retry.exitCode, 0, retry.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/directory-skills.json"), {
    "/work/app": { enabled: ["docs/skill"] },
  });
});

test("directory discovery failures skip cwd entries but keep the other scopes available", async () => {
  const { env } = createEnvironment({
    files: {
      "/work/app/docs": "",
      "/agent/skills.json": JSON.stringify({ enabled: ["/skills/global"] }),
      "/agent/directory-skills.json": JSON.stringify({ "/work/app/docs": { enabled: ["/skills/directory"] } }),
      "/skills/global": "",
      "/skills/directory": "",
    },
  });
  // Record the invocation: the Git wrapper converts any error thrown here, assertions included, into the
  // discovery failure this test expects.
  /** @type {{ env?: Record<string, string>; stdio?: string[] }[]} */
  const invocations = [];
  env.execFileSync = (_file, _args, options) => {
    invocations.push(options);
    throw Object.assign(new Error("bad Git config"), {
      status: 128,
      stderr: "fatal: bad config line 1 in file .git/config\n",
    });
  };
  const result = await resolveActiveSkillPaths(env, {
    cwd: "/work/app/docs",
    agentDir: "/agent",
    resolveResourcePath: (path) => path,
  });
  assert.deepEqual(result.paths, ["/skills/global"]);
  assert.match(result.diagnostics[0]?.message ?? "", /Ignoring directory skills: Git checkout discovery failed/);
  // Strict discovery pipes stderr to classify it, so it must request Git's C-locale diagnostics.
  const strict = invocations.filter((options) => options.stdio?.[2] === "pipe");
  assert.ok(strict.length > 0);
  for (const options of strict) assert.equal(options.env?.LC_ALL, "C");
});

test("active keeps listing other scopes when directory discovery fails", async () => {
  const { env, writes } = createEnvironment({
    files: {
      "/srv/bare.git": "",
      "/srv/bare.git/skill": "",
      "/agent/skills.json": JSON.stringify({ enabled: ["global-skill"] }),
      "/agent/directory-skills.json": JSON.stringify({ "/work/other": { enabled: ["./skills/review"] } }),
    },
  });
  env.execFileSync = () => {
    throw Object.assign(new Error("bare repository"), {
      status: 128,
      stderr: "fatal: this operation must be run in a work tree\n",
    });
  };
  const result = await runSkillsCommand(env, ["active"], { cwd: "/srv/bare.git", agentDir: "/agent" });
  assert.equal(result.exitCode, 0, result.lines.join("\n"));
  assert.deepEqual(result.lines.slice(0, 2), ["Active skills:", "  global: global-skill"]);
  assert.match(result.lines[2] ?? "", /Ignoring directory skills: Git checkout discovery failed/);
  assert.deepEqual(result.activeEntries, [{ scope: "global", source: "global-skill" }]);
  assert.deepEqual(writes, []);

  const mutation = await runSkillsCommand(env, ["add", "./skill", "--directory"], {
    cwd: "/srv/bare.git",
    agentDir: "/agent",
  });
  assert.equal(mutation.exitCode, 1, mutation.lines.join("\n"));
  assert.match(mutation.lines.join("\n"), /Git checkout discovery failed/);
  assert.deepEqual(writes, []);
});

test("directory discovery recognizes Git's filesystem-boundary diagnostic", () => {
  const { env } = createEnvironment();
  env.execFileSync = () => {
    throw Object.assign(new Error("not a git repository"), {
      status: 128,
      stderr:
        "fatal: not a git repository (or any parent up to mount point /vol)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n",
    });
  };
  assert.equal(resolveDirectoryKey(env, "/vol/docs"), "/vol/docs");
});

test("relative directory entries resolve against the same base used to select them", async () => {
  const { env } = createEnvironment({
    files: {
      "/checkout": "",
      "/agent/directory-skills.json": JSON.stringify({ "/checkout": { enabled: ["skills/local"] } }),
      "/checkout/skills/local": "",
    },
    git: { "remote get-url origin": "https://example.com/team/app" },
  });
  const git = env.execFileSync;
  let lookups = 0;
  env.execFileSync = (file, args, options) => {
    if (gitCommand(args) === "rev-parse --show-toplevel") {
      lookups += 1;
      return checkoutOutput(args, lookups === 1 ? "/checkout" : "/changed");
    }
    return git(file, args, options);
  };
  assert.deepEqual(
    await resolveActiveSkillPaths(env, {
      cwd: "/checkout/subdirectory",
      agentDir: "/agent",
      resolveResourcePath: (path) => path,
    }),
    { paths: ["/checkout/skills/local"], diagnostics: [] },
  );
  assert.equal(lookups, 1);
});

test("a vanished directory base does not activate its absolute paths on reload", async () => {
  const config = JSON.stringify({ "/work": { enabled: ["/skills/directory"] } });
  const { env, store, writes } = createEnvironment({
    files: {
      "/work": "",
      "/agent/skills.json": JSON.stringify({ enabled: ["/skills/global"] }),
      "/agent/directory-skills.json": config,
      "/skills/directory": "",
      "/skills/global": "",
    },
  });
  /** @type {import("./skill-management-core.ts").ActiveSkillPathsContext} */
  const options = { cwd: "/work", agentDir: "/agent", resolveResourcePath: (path) => path };
  assert.deepEqual((await resolveActiveSkillPaths(env, options)).paths, ["/skills/global", "/skills/directory"]);

  store.delete("/work");
  assert.deepEqual(await resolveActiveSkillPaths(env, options), { paths: ["/skills/global"], diagnostics: [] });
  assert.deepEqual(writes, []);
  assert.equal(store.get("/agent/directory-skills.json"), config);

  store.set("/work", "");
  assert.deepEqual((await resolveActiveSkillPaths(env, options)).paths, ["/skills/global", "/skills/directory"]);
});

test("a file replacing the directory base does not activate the saved bucket", async () => {
  const config = JSON.stringify({ "/work": { enabled: ["/skills/directory"] } });
  const { env, store } = createEnvironment({
    files: {
      "/work": "",
      "/agent/skills.json": JSON.stringify({ enabled: ["/skills/global"] }),
      "/agent/directory-skills.json": config,
      "/skills/directory": "",
      "/skills/global": "",
    },
  });
  let isDirectory = false;
  env.fs.isDirectory = () => isDirectory;
  /** @type {import("./skill-management-core.ts").ActiveSkillPathsContext} */
  const options = { cwd: "/work", agentDir: "/agent", resolveResourcePath: (path) => path };
  assert.deepEqual((await resolveActiveSkillPaths(env, options)).paths, ["/skills/global"]);
  assert.equal(store.get("/agent/directory-skills.json"), config);

  isDirectory = true;
  assert.deepEqual((await resolveActiveSkillPaths(env, options)).paths, ["/skills/global", "/skills/directory"]);
});

test("reload skips directory entries if the captured base vanishes during catalog resolution", async () => {
  const config = JSON.stringify({ "/work": { enabled: ["/skills/directory"] } });
  const { env, store, writes } = createEnvironment({
    files: {
      "/work": "",
      "/agent/skills.json": JSON.stringify({ enabled: ["global-skill"] }),
      "/agent/repo-skills.json": JSON.stringify({ "github.com:team/app": { enabled: ["/skills/repo"] } }),
      "/agent/directory-skills.json": config,
      "/skills/directory": "",
      "/skills/repo": "",
    },
  });
  withCheckouts(env, { "/work": "/work" });
  env.resolvePackageResources = async () => {
    await Promise.resolve();
    store.delete("/work");
    return {
      skills: [{ enabled: true, path: "/skills/global", metadata: { origin: "package", source: "local" } }],
    };
  };
  env.loadSkills = () => ({
    skills: [{ name: "global-skill", description: "From catalog", filePath: "/skills/global" }],
  });
  const pending = resolveActiveSkillPaths(env, {
    cwd: "/work",
    agentDir: "/agent",
    resolveResourcePath: (path) => path,
  });
  assert.deepEqual(await pending, { paths: ["/skills/global", "/skills/repo"], diagnostics: [] });
  assert.deepEqual(writes, []);
  assert.equal(store.get("/agent/directory-skills.json"), config);
});

/** A directory bucket with a relative entry, plus a catalog name that makes resolution wait. */
function catalogWaitEnvironment() {
  const config = JSON.stringify({ "/work": { enabled: ["skills/directory"] } });
  const created = createEnvironment({
    files: {
      "/work": "",
      "/agent/skills.json": JSON.stringify({ enabled: ["global-skill"] }),
      "/agent/directory-skills.json": config,
      "/work/skills/directory": "",
    },
  });
  const { env } = created;
  env.path.resolve = posix.resolve;
  env.loadSkills = () => ({
    skills: [{ name: "global-skill", description: "From catalog", filePath: "/skills/global" }],
  });
  /** @type {import("./skill-management-core.ts").ActiveSkillPathsContext} */
  const options = { cwd: "/work", agentDir: "/agent", resolveResourcePath: (path) => path };
  return { ...created, config, options };
}

test("reload skips directory entries if a symlink replaces the captured base during catalog resolution", async () => {
  const { env, store, writes, config, options } = catalogWaitEnvironment();
  let swapped = false;
  env.fs.realpathSync = (path) => (swapped && path === "/work" ? "/elsewhere" : path);
  env.resolvePackageResources = async () => {
    await Promise.resolve();
    // `/work` is renamed and replaced by a symlink to another directory that also has the relative entry.
    swapped = true;
    return { skills: [] };
  };
  assert.deepEqual(await resolveActiveSkillPaths(env, options), { paths: ["/skills/global"], diagnostics: [] });
  assert.deepEqual(writes, []);
  assert.equal(store.get("/agent/directory-skills.json"), config);

  swapped = false;
  env.resolvePackageResources = async () => ({ skills: [] });
  assert.deepEqual((await resolveActiveSkillPaths(env, options)).paths, ["/skills/global", "/work/skills/directory"]);
});

test("a resolved directory key stays on the canonical check if the base is swapped right after resolution", async () => {
  const { env, options } = catalogWaitEnvironment();
  let resolutions = 0;
  env.fs.realpathSync = (path) => {
    if (path !== "/work") return path;
    // Key resolution sees the real base; every later check sees the symlink swapped in for it.
    resolutions += 1;
    return resolutions === 1 ? "/work" : "/elsewhere";
  };
  env.resolvePackageResources = async () => {
    await Promise.resolve();
    return { skills: [] };
  };
  assert.deepEqual(await resolveActiveSkillPaths(env, options), { paths: ["/skills/global"], diagnostics: [] });
});

test("reload skips an unresolved directory key if realpath detects a redirect after the catalog wait", async () => {
  const { env, store, writes, config, options } = catalogWaitEnvironment();
  let redirected = false;
  env.fs.realpathSync = (path) => {
    if (path !== "/work") return path;
    if (redirected) return "/elsewhere";
    throw Object.assign(new Error("realpath temporarily unavailable"), { code: "EINVAL" });
  };
  env.resolvePackageResources = async () => {
    await Promise.resolve();
    redirected = true;
    return { skills: [] };
  };
  assert.deepEqual(await resolveActiveSkillPaths(env, options), { paths: ["/skills/global"], diagnostics: [] });
  assert.equal(store.get("/agent/directory-skills.json"), config);
  assert.deepEqual(writes, []);
});

test("reload skips an unresolved directory base whose realpath reports absence after the catalog wait", async () => {
  for (const code of ["ENOENT", "ENOTDIR"]) {
    const { env, store, writes, options } = catalogWaitEnvironment();
    const config = JSON.stringify({ "/work": { enabled: ["/skills/directory"] } });
    store.set("/agent/directory-skills.json", config);
    store.set("/skills/directory", "");
    let didWait = false;
    // Keep the positive directory check to simulate the base changing before the subsequent realpath.
    env.fs.realpathSync = (path) => {
      if (path !== "/work") return path;
      throw Object.assign(new Error("cannot canonicalize base"), { code: didWait ? code : "EINVAL" });
    };
    env.resolvePackageResources = async () => {
      await Promise.resolve();
      didWait = true;
      return { skills: [] };
    };

    assert.deepEqual(await resolveActiveSkillPaths(env, options), { paths: ["/skills/global"], diagnostics: [] }, code);
    assert.deepEqual(writes, []);
    assert.equal(store.get("/agent/directory-skills.json"), config);
  }
});

test("a directory key captured without realpath keeps its entries across the catalog wait", async () => {
  const { env, options } = catalogWaitEnvironment();
  env.fs.realpathSync = (path) => {
    if (path === "/work") throw Object.assign(new Error("realpath unsupported"), { code: "EINVAL" });
    return path;
  };
  env.resolvePackageResources = async () => {
    await Promise.resolve();
    return { skills: [] };
  };
  assert.deepEqual(await resolveActiveSkillPaths(env, options), {
    paths: ["/skills/global", "/work/skills/directory"],
    diagnostics: [],
  });
});

test("trusted catalog discovery preserves other scopes if the checkout vanishes before realpath", async () => {
  const root = "/work/project";
  const cwd = "/work/project/sub";
  const directoryConfig = JSON.stringify({ [root]: { enabled: ["project-skill"] } });
  const { env, store } = createEnvironment({
    files: {
      [root]: "",
      [cwd]: "",
      "/agent/directory-skills.json": directoryConfig,
      "/agent/skills.json": JSON.stringify({ enabled: ["global-skill"] }),
      "/agent/repo-skills.json": JSON.stringify({ "github.com:team/app": { enabled: ["/skills/repo"] } }),
      "/skills/repo": "",
    },
  });
  withCheckouts(env, { [cwd]: root });
  const exec = env.execFileSync;
  let checkoutProbes = 0;
  let catalogRealpathFailed = false;
  env.execFileSync = (file, args, options) => {
    if (gitCommand(args) === "rev-parse --show-toplevel") checkoutProbes += 1;
    return exec(file, args, options);
  };
  env.fs.realpathSync = (path) => {
    if (path === root && checkoutProbes === 2 && !catalogRealpathFailed) {
      assert.ok(store.has(cwd), "catalog reaches its realpath after checking cwd exists");
      catalogRealpathFailed = true;
      store.delete(root);
      store.delete(cwd);
      throw Object.assign(new Error("checkout vanished"), { code: "ENOENT" });
    }
    return path;
  };
  /** @type {string[]} */
  const searched = [];
  env.loadSkillsFromDir = ({ dir }) => {
    searched.push(dir);
    if (dir === "/agent/skills") {
      return { skills: [{ name: "global-skill", description: "Global", filePath: "/skills/global" }] };
    }
    if (dir === `${root}/.agents/skills`) {
      return { skills: [{ name: "project-skill", description: "Project", filePath: "/skills/project" }] };
    }
    return { skills: [] };
  };
  const options = {
    cwd,
    agentDir: "/agent",
    settingsManager: { isProjectTrusted: () => true },
    resolveResourcePath: (/** @type {string} */ path) => path,
  };
  assert.deepEqual(await resolveActiveSkillPaths(env, options), {
    paths: ["/skills/global", "/skills/repo"],
    diagnostics: [],
  });
  assert.ok(catalogRealpathFailed);
  assert.equal(
    searched.some((dir) => dir.startsWith("/work") && dir.endsWith("/.agents/skills")),
    false,
  );
  assert.equal(store.get("/agent/directory-skills.json"), directoryConfig);

  store.set(root, "");
  store.set(cwd, "");
  assert.deepEqual((await resolveActiveSkillPaths(env, options)).paths, [
    "/skills/global",
    "/skills/repo",
    "/skills/project",
  ]);
});

test("repository entries resolve against the checkout observed before the catalog wait", async () => {
  const { env } = createEnvironment({
    files: {
      "/agent/skills.json": JSON.stringify({ enabled: ["global-skill"] }),
      "/agent/repo-skills.json": JSON.stringify({ "github.com:team/app": { enabled: ["skills/review"] } }),
      "/work/app/skills/review": "",
      "/work/app/sub/skills/review": "",
    },
  });
  env.path.resolve = posix.resolve;
  withCheckouts(env, { "/work/app/sub": "/work/app" });
  env.resolvePackageResources = async () => {
    await Promise.resolve();
    // `sub` becomes a nested checkout of the same remote while the catalog builds.
    withCheckouts(env, { "/work/app/sub": "/work/app/sub" });
    return {
      skills: [{ enabled: true, path: "/skills/global", metadata: { origin: "package", source: "local" } }],
    };
  };
  env.loadSkills = () => ({
    skills: [{ name: "global-skill", description: "From catalog", filePath: "/skills/global" }],
  });
  const result = await resolveActiveSkillPaths(env, {
    cwd: "/work/app/sub",
    agentDir: "/agent",
    settingsManager: { isProjectTrusted: () => true },
    resolveResourcePath: (path) => path,
  });
  assert.deepEqual(result, { paths: ["/skills/global", "/work/app/skills/review"], diagnostics: [] });
});

test("repository entries resolve against the checkout whose key selected them", async () => {
  const { env } = createEnvironment({
    files: {
      "/agent/repo-skills.json": JSON.stringify({ "github.com:team/app": { enabled: ["skills/review"] } }),
      "/work/app/skills/review": "",
      "/work/app/sub/skills/review": "",
    },
  });
  env.path.resolve = posix.resolve;
  let nested = false;
  let lookups = 0;
  env.execFileSync = (_file, args) => {
    const cwd = args[1] ?? "";
    const command = gitCommand(args);
    if (command === "remote get-url upstream") {
      const remote =
        nested && cwd === "/work/app/sub" ? "git@github.com:team/other.git" : "git@github.com:team/app.git";
      // `sub` becomes a nested checkout of another remote right after the bucket is chosen.
      nested = true;
      return remote;
    }
    if (command === "rev-parse --show-toplevel") {
      lookups += 1;
      return checkoutOutput(args, nested && cwd.startsWith("/work/app/sub") ? "/work/app/sub" : "/work/app");
    }
    throw nonRepositoryError();
  };
  const result = await resolveActiveSkillPaths(env, {
    cwd: "/work/app/sub",
    agentDir: "/agent",
    settingsManager: { isProjectTrusted: () => true },
    resolveResourcePath: (path) => path,
  });
  assert.deepEqual(result, { paths: ["/work/app/skills/review"], diagnostics: [] });
  assert.equal(lookups, 1);
});

test("a lookup that found no checkout keys directory entries without asking Git again", async () => {
  const { env } = createEnvironment({
    files: {
      "/scratch": "",
      "/agent/skills.json": JSON.stringify({ enabled: ["/skills/global"] }),
      "/agent/directory-skills.json": JSON.stringify({ "/scratch": { enabled: ["/skills/directory"] } }),
      "/skills/global": "",
      "/skills/directory": "",
    },
  });
  let lookups = 0;
  env.execFileSync = (_file, args) => {
    if (gitCommand(args) === "rev-parse --show-toplevel") {
      lookups += 1;
      // A second probe would time out and abort loading.
      if (lookups > 1) throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
    }
    throw nonRepositoryError();
  };
  const result = await resolveActiveSkillPaths(env, {
    cwd: "/scratch",
    agentDir: "/agent",
    resolveResourcePath: (path) => path,
  });
  assert.deepEqual(result, { paths: ["/skills/global", "/skills/directory"], diagnostics: [] });
  assert.equal(lookups, 1);
});

test("Windows keyed scopes reject drive-relative add and load but allow cleanup", async () => {
  const cwd = String.raw`C:\work`;
  const agentDir = String.raw`C:\agent`;
  const source = "D:skills/review";
  const target = String.raw`D:\skills\review`;
  const config = win32.join(agentDir, "directory-skills.json");
  const { env, store, writes } = createEnvironment({
    files: {
      [cwd]: "",
      [target]: "",
      [config]: JSON.stringify({ [cwd]: { enabled: [source] } }),
    },
  });
  // Model the other drive's current directory explicitly instead of depending on the host process.
  env.path = { ...win32, resolve: (...parts) => (parts.at(-1) === source ? target : win32.resolve(...parts)) };
  env.homedir = () => String.raw`C:\home\dev`;
  env.resolvePath = (input, base) => env.path.resolve(base, input);
  const options = { cwd, agentDir };
  const added = await runSkillsCommand(env, ["add", source, "--directory"], options);
  assert.equal(added.exitCode, 1);
  assert.match(added.lines.join("\n"), /drive-relative.*absolute/);
  assert.deepEqual(writes, []);
  const loaded = await resolveActiveSkillPaths(env, {
    ...options,
    resolveResourcePath: (path) => env.resolvePath(path, cwd, { trim: true }),
  });
  assert.deepEqual(loaded.paths, []);
  assert.equal(loaded.diagnostics[0]?.path, source);
  assert.match(loaded.diagnostics[0]?.message ?? "", /drive-relative.*absolute/);
  const absoluteAdd = await runSkillsCommand(env, ["add", target, "--directory"], options);
  assert.equal(absoluteAdd.exitCode, 0, absoluteAdd.lines.join("\n"));
  const active = await runSkillsCommand(env, ["active"], { ...options, allowSession: true });
  assert.deepEqual(active.lines, ["Active skills:", `  directory: ${source}`, `  directory: ${target}`]);
  const displayed = active.lines[1]?.trim().slice("directory: ".length) ?? "";
  const removed = await runSkillsCommand(env, ["remove", displayed, "--directory"], options);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, config)[cwd].enabled, [target]);
});

test("Windows keyed scopes reject drive-less roots and incomplete UNC paths but keep shell drives and complete UNC", async () => {
  const cwd = String.raw`D:\work`;
  const agentDir = String.raw`C:\agent`;
  const source = String.raw`\skills\review`;
  const lineSeparator = "/c/skills/re\u2028view";
  const incomplete = ["//skills", "\\\\skills\\", "///skills/review"];
  const [shell, unc] = ["/c/skills/review", String.raw`\\server\share\review`];
  const config = win32.join(agentDir, "directory-skills.json");
  const { env, store, writes } = createEnvironment({
    files: {
      [cwd]: "",
      [String.raw`C:\skills\review`]: "",
      [String.raw`D:\skills\review`]: "",
      [unc]: "",
      [String.raw`D:\skills`]: "",
      [config]: JSON.stringify({ [cwd]: { enabled: [source, ...incomplete] } }),
    },
  });
  env.path = win32;
  env.homedir = () => String.raw`C:\home\dev`;
  // Model Pi's resolver: shell drive paths become drive paths; a drive-less root takes the process's drive (C:).
  env.resolvePath = (input, base) => {
    const shellDrive = /^\/([a-z])(?:\/(.*))?$/i.exec(input);
    if (shellDrive) return `${shellDrive[1]?.toUpperCase()}:\\${(shellDrive[2] ?? "").replaceAll("/", "\\")}`;
    return /^[\\/](?![\\/])/.test(input) ? `C:${input}` : win32.resolve(base, input);
  };
  const options = { cwd, agentDir };
  const added = await runSkillsCommand(env, ["add", source, "--directory"], options);
  assert.equal(added.exitCode, 1);
  assert.match(added.lines.join("\n"), /without a drive.*absolute/);
  for (const scope of ["--repo", "--directory"]) {
    const result = await runSkillsCommand(env, ["add", lineSeparator, scope], options);
    assert.equal(result.exitCode, 1);
    assert.match(result.lines.join("\n"), /without a drive/);
  }
  for (const scope of ["--repo", "--directory"])
    for (const input of incomplete) {
      const result = await runSkillsCommand(env, ["add", input, scope], options);
      assert.equal(result.exitCode, 1);
      assert.match(result.lines.join("\n"), /incomplete UNC.*server and share/);
    }
  assert.deepEqual(writes, []);
  const loaded = await resolveActiveSkillPaths(env, {
    ...options,
    resolveResourcePath: (path) => env.resolvePath(path, cwd, { trim: true }),
  });
  assert.deepEqual(loaded.paths, []);
  assert.equal(loaded.diagnostics[0]?.path, source);
  assert.match(loaded.diagnostics[0]?.message ?? "", /without a drive.*absolute/);
  assert.deepEqual(
    loaded.diagnostics.slice(1).map(({ path }) => path),
    incomplete,
  );
  for (const diagnostic of loaded.diagnostics.slice(1)) assert.match(diagnostic.message, /incomplete UNC/);

  for (const spelling of [shell, unc]) {
    const result = await runSkillsCommand(env, ["add", spelling, "--directory"], options);
    assert.equal(result.exitCode, 0, result.lines.join("\n"));
  }
  const active = await runSkillsCommand(env, ["active"], { ...options, allowSession: true });
  assert.equal(active.lines[1], `  directory: ${source}`);
  for (const input of [source, ...incomplete]) {
    const removed = await runSkillsCommand(env, ["remove", input, "--directory"], options);
    assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  }
  // The shell spelling is stored in the drive-qualified form it resolved to.
  assert.deepEqual(readStored(store, config)[cwd].enabled, [String.raw`C:\skills\review`, unc]);
});

for (const scope of ["repo", "directory"]) {
  test(`Windows ${scope} scope rejects file URLs with no UNC share and removes only the exact entry`, async () => {
    const cwd = String.raw`D:\work`;
    const agentDir = String.raw`C:\agent`;
    const incomplete = "file://nas/";
    const driveRelative = "file:///D:review";
    const absolute = String.raw`D:\nas`;
    const completeUrl = "file://nas/team/review";
    const completePath = String.raw`\\nas\team\review`;
    const config = win32.join(agentDir, `${scope}-skills.json`);
    const key = scope === "repo" ? "github.com:team/app" : cwd;
    const { env, store, writes } = createEnvironment({
      files: {
        [cwd]: "",
        [absolute]: "",
        [completePath]: "",
        [config]: JSON.stringify({ [key]: { enabled: [incomplete, driveRelative, absolute] } }),
      },
      git: { "rev-parse --show-toplevel": cwd, "remote get-url origin": "https://github.com/team/app.git" },
    });
    env.path = win32;
    env.homedir = () => String.raw`D:\home\dev`;
    env.resolvePath = (input, base) =>
      win32.resolve(base, input.startsWith("file://") ? env.fromFileUrl(input) : input);
    const options = { cwd, agentDir };
    const list = () =>
      resolveActiveSkillPaths(env, {
        ...options,
        resolveResourcePath: (path) => env.resolvePath(path, cwd, { trim: true }),
      });
    const rejected = await runSkillsCommand(env, ["add", incomplete, `--${scope}`], options);
    assert.equal(rejected.exitCode, 1);
    assert.match(rejected.lines.join("\n"), /incomplete UNC/);
    const rejectedDrive = await runSkillsCommand(env, ["add", driveRelative, `--${scope}`], options);
    assert.equal(rejectedDrive.exitCode, 1);
    assert.match(rejectedDrive.lines.join("\n"), /drive-relative/);
    assert.deepEqual(writes, []);
    const initial = await list();
    assert.deepEqual(initial.paths, [absolute]);
    assert.equal(initial.diagnostics[0]?.path, incomplete);
    assert.match(initial.diagnostics[0]?.message ?? "", /incomplete UNC/);
    assert.equal(initial.diagnostics[1]?.path, driveRelative);
    assert.match(initial.diagnostics[1]?.message ?? "", /drive-relative/);

    const added = await runSkillsCommand(env, ["add", completeUrl, `--${scope}`], options);
    assert.equal(added.exitCode, 0, added.lines.join("\n"));
    const removed = await runSkillsCommand(env, ["remove", incomplete, `--${scope}`], options);
    assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
    const removedDrive = await runSkillsCommand(env, ["remove", driveRelative, `--${scope}`], options);
    assert.equal(removedDrive.exitCode, 0, removedDrive.lines.join("\n"));
    assert.deepEqual(readStored(store, config)[key].enabled, [absolute, completePath]);
    assert.deepEqual(await list(), { paths: [absolute, completePath], diagnostics: [] });
    const removedComplete = await runSkillsCommand(env, ["remove", completeUrl, `--${scope}`], options);
    assert.equal(removedComplete.exitCode, 0, removedComplete.lines.join("\n"));
    assert.deepEqual(readStored(store, config)[key].enabled, [absolute]);
  });
}

test("Windows home-relative entries round-trip in both keyed scopes without changing POSIX resolution", async () => {
  const source = String.raw`~\skills\review`;
  const path = String.raw`C:\home\dev\skills\review`;
  const cwd = String.raw`C:\work`;
  const agentDir = String.raw`C:\agent`;
  const directoryConfig = win32.join(agentDir, "directory-skills.json");
  const repoConfig = win32.join(agentDir, "repo-skills.json");
  const { env } = createEnvironment({
    git: { "rev-parse --show-toplevel": cwd, "remote get-url origin": "https://github.com/team/app.git" },
    files: {
      [cwd]: "",
      [path]: "",
      [directoryConfig]: JSON.stringify({ [cwd]: { enabled: [source] } }),
      [repoConfig]: JSON.stringify({ "github.com:team/app": { enabled: [source] } }),
    },
  });
  env.path = win32;
  env.homedir = () => String.raw`C:\home\dev`;
  env.resolvePath = (input, base) => win32.resolve(base, input.replace(/^~[\\/]/, `${env.homedir()}\\`));
  const options = { cwd, agentDir };
  const active = await runSkillsCommand(env, ["active"], options);
  assert.deepEqual(active.lines, ["Active skills:", `  repo: ${source}`, `  directory: ${source}`]);
  const loaded = await resolveActiveSkillPaths(env, {
    ...options,
    resolveResourcePath: (input) => env.resolvePath(input, cwd, { trim: true }),
  });
  assert.deepEqual(loaded, { paths: [path, path], diagnostics: [] });
  for (const scope of ["--repo", "--directory"]) {
    const result = await runSkillsCommand(env, ["remove", source, scope], options);
    assert.equal(result.exitCode, 0, result.lines.join("\n"));
    const added = await runSkillsCommand(env, ["add", source, scope], options);
    assert.equal(added.exitCode, 0, added.lines.join("\n"));
  }
  assert.deepEqual((await runSkillsCommand(env, ["active"], options)).lines, active.lines);

  const literalPath = `/work/${source}`;
  const plain = createEnvironment({
    files: {
      "/work": "",
      [literalPath]: "",
      "/agent/directory-skills.json": JSON.stringify({ "/work": { enabled: [source] } }),
    },
  });
  const posixLoaded = await resolveActiveSkillPaths(plain.env, {
    cwd: "/work",
    agentDir: "/agent",
    resolveResourcePath: () => {
      throw new Error("expected base-relative resolution");
    },
  });
  assert.deepEqual(posixLoaded, { paths: [literalPath], diagnostics: [] });
});

test("relative repository entries stay unresolved when no checkout root was observed", async () => {
  const { env } = createEnvironment({
    files: {
      "/agent/repo-skills.json": JSON.stringify({
        "github.com:team/app": { enabled: ["skills/review", "/skills/absolute"] },
      }),
      "/work/skills/review": "",
      "/skills/absolute": "",
    },
  });
  env.execFileSync = (_file, args) => {
    const command = gitCommand(args);
    // The root lookup finds no checkout; one appears before the remote lookup.
    if (command === "remote get-url upstream") return "git@github.com:team/app.git";
    throw nonRepositoryError();
  };
  const result = await resolveActiveSkillPaths(env, {
    cwd: "/work",
    agentDir: "/agent",
    resolveResourcePath: (path) => posix.resolve("/work", path),
  });
  assert.deepEqual(result.paths, ["/skills/absolute"]);
  assert.equal(result.diagnostics.length, 1);
});

test("rootless repository mutations never match stored checkout-relative paths", async () => {
  const shared = "github.com:team/app";
  const config = "/agent/repo-skills.json";
  const relative = { source: "./skills/review" };
  const variable = "$REVIEW";
  const absolute = "/bare/skills/review";
  const { env, store } = createEnvironment({
    bare: "/bare",
    git: { "remote get-url origin": "https://github.com/team/app.git" },
    variables: { REVIEW: "./skills/review" },
    files: {
      [config]: JSON.stringify({ [shared]: { enabled: [relative, variable, "catalog-skill"] } }),
      [absolute]: "",
    },
  });
  const options = { cwd: "/bare", agentDir: "/agent" };
  const entries = () => readStored(store, config)[shared].enabled;

  const add = await runSkillsCommand(env, ["add", absolute, "--repo"], options);
  assert.equal(add.exitCode, 0, add.lines.join("\n"));
  assert.deepEqual(entries(), [relative, variable, "catalog-skill", absolute]);

  const remove = await runSkillsCommand(env, ["remove", "./skills/review", "--repo"], options);
  assert.equal(remove.exitCode, 0, remove.lines.join("\n"));
  assert.deepEqual(entries(), [relative, variable, "catalog-skill"]);

  const missing = await runSkillsCommand(env, ["remove", absolute, "--repo"], options);
  assert.equal(missing.exitCode, 1);
  assert.deepEqual(entries(), [relative, variable, "catalog-skill"]);

  const catalog = await runSkillsCommand(env, ["remove", "catalog-skill", "--repo"], options);
  assert.equal(catalog.exitCode, 0, catalog.lines.join("\n"));
  assert.deepEqual(entries(), [relative, variable]);
});

test("a rootless repository removal explains a listed checkout-relative entry", async () => {
  const shared = "github.com:team/app";
  const config = "/agent/repo-skills.json";
  const before = JSON.stringify({ [shared]: { enabled: ["./skills/review"] } });
  const { env, store, writes } = createEnvironment({
    bare: "/bare",
    git: { "remote get-url origin": "https://github.com/team/app.git" },
    files: { [config]: before },
  });
  const options = { cwd: "/bare", agentDir: "/agent" };
  const active = await runSkillsCommand(env, ["active"], options);
  assert.deepEqual(active.lines, [
    "Active skills:",
    "  repo: ./skills/review (requires a checkout with the same repository key)",
  ]);

  const remove = await runSkillsCommand(env, ["remove", "./skills/review", "--repo"], options);
  assert.equal(remove.exitCode, 1);
  assert.deepEqual(remove.lines, [
    "Skill ./skills/review is stored relative to a checkout. Run remove from the root of a checkout with the same repository key, or use a path to the skill from your current directory within that checkout.",
  ]);
  assert.equal(store.get(config), before);
  assert.deepEqual(writes, []);

  const other = await runSkillsCommand(env, ["remove", "./skills/other", "--repo"], options);
  assert.deepEqual(other.lines, ["Skill is not enabled for repo scope: ./skills/other"]);

  env.resolvePath = (path, cwd) => posix.resolve(cwd, path.trim());
  env.path.resolve = posix.resolve;
  withCheckouts(env, { "/work/app": "/work/app", "/work/app/docs": "/work/app" });
  const subdirectory = { ...options, cwd: "/work/app/docs" };
  const unadjusted = await runSkillsCommand(env, ["remove", "./skills/review", "--repo"], subdirectory);
  assert.equal(unadjusted.exitCode, 1, "the original spelling still means cwd-relative");
  assert.equal(store.get(config), before);
  const adjusted = await runSkillsCommand(env, ["remove", "../skills/review", "--repo"], subdirectory);
  assert.equal(adjusted.exitCode, 0, adjusted.lines.join("\n"));

  store.set(config, before);
  const atRoot = await runSkillsCommand(env, ["remove", "./skills/review", "--repo"], { ...options, cwd: "/work/app" });
  assert.equal(atRoot.exitCode, 0, atRoot.lines.join("\n"));
});

test("a repository add aborts under the lock if the checkout changes before writing", async () => {
  const { env, store, writes, locks } = createEnvironment({ files: { "/work/outer/sub/skills/review": "" } });
  env.path.resolve = posix.resolve;
  /** @type {boolean[]} */
  const probeHeldStates = [];
  env.execFileSync = (_file, args) => {
    const command = gitCommand(args);
    if (command === "remote get-url upstream") return "git@github.com:team/outer.git";
    if (command === "rev-parse --show-toplevel") {
      const held = locks.some((lock) => lock.held);
      probeHeldStates.push(held);
      // `sub` becomes a nested checkout only once the configuration lock is held.
      return checkoutOutput(args, held ? "/work/outer/sub" : "/work/outer");
    }
    throw nonRepositoryError();
  };
  const result = await runSkillsCommand(env, ["add", "skills/review", "--repo"], {
    cwd: "/work/outer/sub",
    agentDir: "/agent",
  });
  assert.equal(result.exitCode, 1);
  assert.match(firstLine(result), /Repository scope bucket changed while adding the skill; retry the command\./);
  assert.equal(store.has("/agent/repo-skills.json"), false);
  assert.deepEqual(writes, []);
  assert.deepEqual(probeHeldStates, [false, true]);

  // When the checkout stays unchanged across the lock recheck, the captured bucket and root are written.
  probeHeldStates.length = 0;
  env.execFileSync = (_file, args) => {
    const command = gitCommand(args);
    if (command === "remote get-url upstream") return "git@github.com:team/outer.git";
    if (command === "rev-parse --show-toplevel") {
      probeHeldStates.push(locks.some((lock) => lock.held));
      return checkoutOutput(args, "/work/outer");
    }
    throw nonRepositoryError();
  };
  const stable = await runSkillsCommand(env, ["add", "skills/review", "--repo"], {
    cwd: "/work/outer/sub",
    agentDir: "/agent",
  });
  assert.equal(stable.exitCode, 0, stable.lines.join("\n"));
  assert.deepEqual(probeHeldStates, [false, true]);
  assert.deepEqual(readStored(store, "/agent/repo-skills.json")["github.com:team/outer"].enabled, [
    "./sub/skills/review",
  ]);
});

test("remote lookups stay in the captured checkout even with a path-list separator in its parent", (t) => {
  const { env } = createEnvironment();
  const area = mkdtempSync(join(tmpdir(), "pi-skills-checkout-"));
  t.after(() => rmSync(area, { recursive: true, force: true }));
  const outer = join(area, `team${delimiter}tools`);
  const nested = join(outer, "nested");
  const linked = join(area, "linked");
  const inherited = withoutRepositoryGitEnvironment(process.env, process.platform === "win32");
  // The fixture commit uses its own user.name and user.email, not the caller’s author/committer identity or dates.
  const home = join(area, "home");
  const xdg = join(area, "xdg");
  mkdirSync(home);
  mkdirSync(xdg);
  const childEnv = {
    ...Object.fromEntries(
      Object.entries(inherited).filter(([key]) => !/^GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL|DATE)$/i.test(key)),
    ),
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(area, "nonexistent-config"),
  };
  /** @param {...string} args */
  const git = (...args) => execFileSync("git", args, { env: childEnv, stdio: "ignore" });
  mkdirSync(nested, { recursive: true });
  git("-C", outer, "init", "--template=");
  git("-C", outer, "remote", "add", "origin", "https://github.com/team/outer.git");
  git(
    "-C",
    outer,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "--no-gpg-sign",
    "-m",
    "fixture",
  );
  git("-C", outer, "worktree", "add", "--detach", linked, "HEAD");
  git("-C", nested, "init", "--template=");
  git("-C", nested, "remote", "add", "origin", "https://github.com/team/nested.git");
  env.execFileSync = (file, args, { env: overrides, ...options }) =>
    execFileSync(file, args, { ...options, env: { ...childEnv, ...overrides } });

  env.path = { dirname, isAbsolute, join, relative, resolve, sep };
  assert.ok(statSync(join(linked, ".git")).isFile(), "exercise a linked worktree's gitfile");
  assert.equal(resolveRepoKey(env, linked), "github.com:team/outer");
  const nestedRoot = execFileSync("git", ["-C", nested, "rev-parse", "--show-toplevel"], {
    encoding: "utf-8",
    env: childEnv,
  }).trimEnd();
  const captured = { value: nestedRoot, gitDir: join(nestedRoot, ".git") };
  assert.equal(resolveRepoKey(env, nested, captured), "github.com:team/nested");
  renameSync(join(nested, ".git"), join(area, "saved-metadata"));
  assert.match(resolveRepoKey(env, nested, captured) ?? "", /^local:/);
});

test("repository scope uses Git metadata outside the configured worktree", async (t) => {
  const area = mkdtempSync(join(tmpdir(), "pi-skills-separate-worktree-"));
  t.after(() => rmSync(area, { recursive: true, force: true }));
  const checkout = join(area, "checkout with metadata");
  const tree = join(checkout, "tree");
  mkdirSync(tree, { recursive: true });
  const childEnv = {
    ...withoutRepositoryGitEnvironment(process.env, process.platform === "win32"),
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: area,
    XDG_CONFIG_HOME: area,
    GIT_CONFIG_GLOBAL: join(area, "nonexistent-config"),
  };
  for (const args of [
    ["init", "--template="],
    ["config", "core.worktree", "../tree"],
    ["remote", "add", "origin", "https://github.com/team/separate.git"],
  ]) {
    execFileSync("git", ["-C", checkout, ...args], { env: childEnv, stdio: "ignore" });
  }
  const { env, store } = createEnvironment();
  env.execFileSync = (file, args, { env: overrides, ...options }) =>
    execFileSync(file, args, { ...options, env: { ...childEnv, ...overrides } });
  env.path = { dirname, isAbsolute, join, relative, resolve, sep };
  assert.equal(resolveRepoKey(env, checkout), "github.com:team/separate");
  const treeRoot = execFileSync("git", ["-C", checkout, "rev-parse", "--show-toplevel"], {
    encoding: "utf-8",
    env: childEnv,
  }).trimEnd();
  env.resolvePath = (input, cwd, options) => resolve(cwd, options.trim ? input.trim() : input);
  const file = join(treeRoot, "skills", "review");
  env.fs.existsSync = (path) => path === file || store.has(path);
  const options = { cwd: checkout, agentDir: "/agent" };
  const added = await runSkillsCommand(env, ["add", file, "--repo"], options);
  assert.equal(added.exitCode, 0, added.lines.join("\n"));
  assert.deepEqual(readStored(store, join(options.agentDir, "repo-skills.json")), {
    "github.com:team/separate": { enabled: ["./skills/review"] },
  });
  const { paths } = await resolveActiveSkillPaths(env, {
    ...options,
    settingsManager: { isProjectTrusted: () => true },
    resolveResourcePath: (path) => path,
  });
  assert.deepEqual(paths, [file]);
});

test("a retried checkout probe keeps remote lookup on Git metadata outside an external worktree", async (t) => {
  const area = mkdtempSync(join(tmpdir(), "pi-skills-external-worktree-"));
  t.after(() => rmSync(area, { recursive: true, force: true }));
  const project = join(area, "project");
  mkdirSync(project, { recursive: true });
  mkdirSync(join(area, "tree"), { recursive: true });
  const childEnv = {
    ...withoutRepositoryGitEnvironment(process.env, process.platform === "win32"),
    GIT_CONFIG_NOSYSTEM: "1",
    // Keep a repository above the temporary area from answering a lookup run in the external worktree.
    GIT_CEILING_DIRECTORIES: realpathSync(area),
    HOME: area,
    XDG_CONFIG_HOME: area,
    GIT_CONFIG_GLOBAL: join(area, "nonexistent-config"),
  };
  // `core.worktree` is relative to the Git directory, so the worktree sits beside the metadata's parent.
  for (const args of [
    ["init", "--template="],
    ["config", "core.worktree", "../../tree"],
    ["remote", "add", "origin", "https://github.com/team/external.git"],
  ]) {
    execFileSync("git", ["-C", project, ...args], { env: childEnv, stdio: "ignore" });
  }
  const treeRoot = execFileSync("git", ["-C", project, "rev-parse", "--show-toplevel"], {
    encoding: "utf-8",
    env: childEnv,
  }).trimEnd();
  assert.ok(
    relative(realpathSync(project), treeRoot).startsWith(".."),
    "the worktree is outside the metadata's parent",
  );

  const relativeSkill = join(treeRoot, "skills", "review");
  const anchoredSkill = join(area, "anchored", "skill");
  const { env, store } = createEnvironment({
    files: {
      "/agent/repo-skills.json": JSON.stringify({
        "github.com:team/external": { enabled: ["./skills/review", anchoredSkill] },
      }),
      // A directory entry makes the first probe strict.
      "/agent/directory-skills.json": JSON.stringify({ [join(area, "elsewhere")]: { enabled: [anchoredSkill] } }),
    },
  });
  env.path = { dirname, isAbsolute, join, relative, resolve, sep };
  env.fs.existsSync = (path) => path === relativeSkill || path === anchoredSkill || store.has(path);
  let probes = 0;
  env.execFileSync = (file, args, { env: overrides, ...options }) => {
    if (args.includes("--absolute-git-dir") && (probes += 1) === 1) {
      throw Object.assign(new Error("Git timed out"), { code: "ETIMEDOUT" });
    }
    return execFileSync(file, args, { ...options, env: { ...childEnv, ...overrides } });
  };

  const active = await resolveActiveSkillPaths(env, {
    cwd: project,
    agentDir: "/agent",
    settingsManager: { isProjectTrusted: () => true },
    resolveResourcePath: (path) => path,
  });
  assert.equal(probes, 2);
  assert.equal(active.diagnostics.length, 1, JSON.stringify(active.diagnostics));
  assert.match(active.diagnostics[0]?.message ?? "", /^Ignoring directory skills:/u);
  assert.deepEqual(active.paths, [relativeSkill, anchoredSkill]);
});

for (const name of [
  "app\ntrue\ncopy",
  "app\ntrue",
  "app\nfalse",
  "app\n--max-count=0\n--max-count=1\ncopy",
  undefined,
]) {
  test(
    `checkout discovery accepts a multiline path: ${JSON.stringify(name ?? "repeated absolute prefix")}`,
    { skip: sep === "\\" },
    async (t) => {
      const area = mkdtempSync(join(tmpdir(), "pi-skills-boolean-path-"));
      t.after(() => rmSync(area, { recursive: true, force: true }));
      const prefix = join(realpathSync(area), "app");
      const checkout = name === undefined ? `${prefix}\n${prefix}` : join(area, name);
      mkdirSync(join(checkout, "skills", "review"), { recursive: true });
      const childEnv = {
        ...withoutRepositoryGitEnvironment(process.env, false),
        GIT_CONFIG_NOSYSTEM: "1",
        HOME: area,
        XDG_CONFIG_HOME: area,
        GIT_CONFIG_GLOBAL: join(area, "nonexistent-config"),
      };
      for (const args of [
        ["init", "--template="],
        ["remote", "add", "origin", "https://github.com/team/boolean.git"],
      ]) {
        execFileSync("git", ["-C", checkout, ...args], { env: childEnv, stdio: "ignore" });
      }
      const { env, store } = createEnvironment();
      env.execFileSync = (file, args, { env: overrides, ...options }) =>
        execFileSync(file, args, { ...options, env: { ...childEnv, ...overrides } });
      env.path = { dirname, isAbsolute, join, relative, resolve, sep };
      env.resolvePath = (input, cwd, options) => resolve(cwd, options.trim ? input.trim() : input);
      const root = resolveDirectoryKey(env, checkout);
      const file = join(root, "skills", "review");
      env.fs.existsSync = (path) => path === root || path === file || store.has(path);
      env.fs.isDirectory = (path) => path === root;
      env.fs.realpathSync = (path) => path;
      const options = { cwd: join(root, "skills"), agentDir: "/agent" };

      for (const scope of ["--repo", "--directory"]) {
        const added = await runSkillsCommand(env, ["add", file, scope], options);
        assert.equal(added.exitCode, 0, added.lines.join("\n"));
      }
      assert.deepEqual(readStored(store, "/agent/repo-skills.json"), {
        "github.com:team/boolean": { enabled: ["./skills/review"] },
      });
      assert.deepEqual(readStored(store, "/agent/directory-skills.json"), { [root]: { enabled: ["skills/review"] } });
      const resolved = await resolveActiveSkillPaths(env, {
        ...options,
        settingsManager: { isProjectTrusted: () => true },
        resolveResourcePath: (path) => path,
      });
      assert.deepEqual(resolved, { paths: [file, file], diagnostics: [] });
    },
  );
}

test("a successful rootless Git record pins repo removal without enabling directory scope", async () => {
  const cwd = "/srv/bare.git";
  const source = "/skills/review";
  const savedDirectorySkill = "/skills/stale-directory";
  const config = "/agent/repo-skills.json";
  const { env, store } = createEnvironment({
    files: {
      [cwd]: "",
      [source]: "",
      [savedDirectorySkill]: "",
      [config]: JSON.stringify({ "github.com:team/bare": { enabled: [source] } }),
      "/agent/directory-skills.json": JSON.stringify({ [cwd]: { enabled: [savedDirectorySkill] } }),
    },
  });
  env.execFileSync = (_file, args) => {
    if (args.includes("--show-toplevel"))
      return args.includes("--absolute-git-dir") ? `true\nfalse\n${cwd}\n--max-count=0\n${cwd}\n--max-count=1\n` : "";
    assert.equal(args[2], `--git-dir=${cwd}`);
    return "https://github.com/team/bare.git";
  };
  const options = { cwd, agentDir: "/agent" };
  const loaded = await resolveActiveSkillPaths(env, { ...options, resolveResourcePath: (path) => path });
  assert.deepEqual(loaded.paths, [source]);
  assert.deepEqual(loaded.diagnostics, []);
  const removed = await runSkillsCommand(env, ["remove", source, "--repo"], options);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, config)["github.com:team/bare"].enabled, []);
  const directory = await runSkillsCommand(env, ["remove", source, "--directory"], options);
  assert.equal(directory.exitCode, 1);
  assert.match(directory.lines.join("\n"), /Git checkout discovery failed/);
});

test("repo mutation checks origin after older Git reports missing upstream", async () => {
  const cwd = "/work/project";
  const source = "/skills/review";
  const config = "/agent/repo-skills.json";
  const { env, store } = createEnvironment({ files: { [source]: "" } });
  env.execFileSync = (_file, args) => {
    if (args.includes("--show-toplevel")) return checkoutOutput(args, cwd);
    assert.equal(args[2], `--git-dir=${cwd}/.git`);
    if (args.at(-1) === "upstream") {
      throw Object.assign(new Error("missing upstream"), {
        status: 128,
        stderr: "fatal: No such remote 'upstream'\n",
      });
    }
    assert.equal(args.at(-1), "origin");
    return "https://github.com/team/project.git";
  };
  const result = await runSkillsCommand(env, ["add", source, "--repo"], { cwd, agentDir: "/agent" });
  assert.equal(result.exitCode, 0, result.lines.join("\n"));
  assert.deepEqual(readStored(store, config), { "github.com:team/project": { enabled: [source] } });
});

test("repo mutations do not probe remotes if checkout discovery times out or finds no repository", async () => {
  const config = "/agent/repo-skills.json";
  const source = "/skills/review";
  const before = JSON.stringify({ "github.com:team/fallback": { enabled: [source] } });
  const added = "/skills/new";
  const { env, store, writes } = createEnvironment({ files: { [config]: before, [source]: "", [added]: "" } });
  const options = { cwd: "/work", agentDir: "/agent" };
  /** @type {Array<[Error, RegExp]>} */
  const cases = [
    [Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }), /Git checkout discovery timed out.*repository-scoped/],
    [nonRepositoryError(), /Repository scope requires a git repository/],
  ];
  for (const [error, message] of cases) {
    /** @type {string[][]} */
    const remoteProbes = [];
    env.execFileSync = (_file, args) => {
      if (args.includes("--show-toplevel")) throw error;
      remoteProbes.push(args);
      if (args.at(-1) === "upstream") throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
      return "https://github.com/team/fallback.git";
    };
    for (const [action, operand] of /** @type {const} */ ([
      ["add", added],
      ["remove", source],
    ])) {
      const result = await runSkillsCommand(env, [action, operand, "--repo"], options);
      assert.equal(result.exitCode, 1);
      assert.match(result.lines.join("\n"), message);
    }
    assert.deepEqual(remoteProbes, []);
  }
  assert.equal(store.get(config), before);
  assert.deepEqual(writes, []);
});

test("repo mutations pin a dash-prefixed remote in a real bare repository", (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-skills-bare-repo-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const childEnv = {
    ...withoutRepositoryGitEnvironment(process.env, sep === "\\"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TRACE: "1",
    GIT_TRACE2: "1",
    GIT_TRACE2_EVENT: "1",
    GIT_TRACE2_PERF: "1",
    GIT_TRACE_SETUP: "1",
    GIT_TRACE_REFS: "1",
    GIT_TRACE_PERFORMANCE: "1",
    HOME: cwd,
    XDG_CONFIG_HOME: cwd,
    GIT_CONFIG_GLOBAL: join(cwd, "nonexistent-config"),
  };
  for (const args of [
    ["init", "--bare", "--template="],
    ["config", "remote.-archive.url", "https://github.com/team/bare.git"],
  ]) {
    execFileSync("git", ["-C", cwd, ...args], { env: childEnv, stdio: "ignore" });
  }
  const { env, store } = createEnvironment();
  env.path = { dirname, isAbsolute, join, relative, resolve, sep };
  env.fs.realpathSync = realpathSync;
  /** @type {string[][]} */
  const probes = [];
  env.execFileSync = (file, args, { env: overrides, ...options }) => {
    probes.push(args);
    return execFileSync(file, args, { ...options, env: { ...childEnv, ...overrides } });
  };
  assert.equal(updatePersistedSkill(env, "add", "alpha", "repo", { cwd, agentDir: "/agent" }), true);
  assert.deepEqual(readStored(store, join("/agent", "repo-skills.json")), {
    "github.com:team/bare": { enabled: ["alpha"] },
  });
  const remotes = probes.filter((args) => args.includes("remote"));
  assert.equal(probes.filter((args) => args.includes("rev-parse")).length, 1);
  assert.ok(remotes.length > 0);
  assert.ok(remotes.every((args) => args[2]?.startsWith("--git-dir=")));
});

test("repo removal works inside Git metadata without treating it as a checkout root", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-skills-git-dir-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const childEnv = {
    ...withoutRepositoryGitEnvironment(process.env, sep === "\\"),
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: root,
    XDG_CONFIG_HOME: root,
    GIT_CONFIG_GLOBAL: join(root, "nonexistent-config"),
    GIT_TRACE: "1",
  };
  for (const args of [
    ["init", "--template="],
    ["remote", "add", "origin", "https://github.com/team/project.git"],
  ]) {
    execFileSync("git", ["-C", root, ...args], { env: childEnv, stdio: "ignore" });
  }
  const cwd = join(root, ".git", "objects");
  const config = join("/agent", "repo-skills.json");
  const key = "github.com:team/project";
  const anchored = join(root, "review");
  const saved = "./skills/review";
  const { env, store } = createEnvironment({
    files: { [config]: JSON.stringify({ [key]: { enabled: [anchored, saved] } }) },
  });
  env.path = { dirname, isAbsolute, join, relative, resolve, sep };
  env.fs.realpathSync = realpathSync;
  /** @type {string[][]} */
  const probes = [];
  env.execFileSync = (file, args, { env: overrides, ...options }) => {
    probes.push(args);
    return execFileSync(file, args, { ...options, env: { ...childEnv, ...overrides } });
  };

  const options = { cwd, agentDir: "/agent" };
  const result = await runSkillsCommand(env, ["remove", anchored, "--repo"], options);
  assert.equal(result.exitCode, 0, result.lines.join("\n"));
  assert.deepEqual(readStored(store, config)[key].enabled, [saved]);
  const remotes = probes.filter((args) => args.includes("remote"));
  assert.equal(probes.filter((args) => args.includes("rev-parse")).length, 1);
  assert.ok(remotes.length > 0);
  assert.ok(remotes.every((args) => args[2]?.startsWith("--git-dir=")));
  const relativeResult = await runSkillsCommand(env, ["remove", saved, "--repo"], options);
  assert.equal(relativeResult.exitCode, 1);
  assert.match(relativeResult.lines.join("\n"), /stored relative to a checkout/);
  const directory = await runSkillsCommand(env, ["remove", saved, "--directory"], options);
  assert.equal(directory.exitCode, 1);
  assert.match(directory.lines.join("\n"), /Git checkout discovery failed/);
});

test("rootless discovery uses only the Git directory captured by the failed checkout probe", async () => {
  const cwd = "/outer/nested";
  const config = "/agent/repo-skills.json";
  const anchored = "/skills/review";
  const entries = {
    "github.com:team/nested": { enabled: [anchored] },
    "github.com:team/outer": { enabled: [anchored] },
  };
  const { env, store } = createEnvironment({ files: { [config]: JSON.stringify(entries) } });
  let checkoutProbes = 0;
  /** @type {string[][]} */
  const remotes = [];
  env.execFileSync = (_file, args) => {
    if (args.includes("rev-parse")) {
      checkoutProbes += 1;
      if (checkoutProbes > 1) return "true\nfalse\n/outer\n";
      throw Object.assign(new Error("worktree required"), {
        status: 128,
        stderr: "fatal: this operation must be run in a work tree\n",
        stdout: `true\nfalse\n${cwd}\n--max-count=0\n`,
      });
    }
    remotes.push(args);
    return args[2] === `--git-dir=${cwd}` ? "https://github.com/team/nested.git" : "https://github.com/team/outer.git";
  };
  const result = await runSkillsCommand(env, ["remove", anchored, "--repo"], { cwd, agentDir: "/agent" });
  assert.equal(result.exitCode, 0, result.lines.join("\n"));
  assert.equal(checkoutProbes, 1);
  assert.ok(remotes.length > 0 && remotes.every((args) => args[2] === `--git-dir=${cwd}`));
  assert.deepEqual(readStored(store, config), { ...entries, "github.com:team/nested": { enabled: [] } });
});

test("rootless discovery rejects unverifiable partial checkout records before reading remotes", () => {
  const cwd = "/outer/nested";
  const valid = `true\nfalse\n${cwd}\n--max-count=0\n`;
  for (const [stdout, canonical, wrongIdentity] of [
    [valid, "/other", true],
    [valid, cwd, true],
    [valid.replace(cwd, "/unrelated"), cwd, false],
    [valid.replace("true\nfalse", "false\ntrue"), cwd, false],
    [valid.replace("--max-count=0", "--max-count=1"), cwd, false],
  ]) {
    const { env } = createEnvironment();
    env.fs.realpathSync = (path) => (path === cwd ? String(canonical) : path);
    let stats = 0;
    env.fs.directoryIdentity = () => (++stats === 1 || !wrongIdentity ? "first" : "second");
    /** @type {string[][]} */
    const calls = [];
    env.execFileSync = (_file, args) => {
      calls.push(args);
      throw Object.assign(new Error("worktree required"), {
        status: 128,
        stderr: "fatal: this operation must be run in a work tree\n",
        stdout,
      });
    };
    assert.throws(() => configLocation(env, "repo", cwd, "/agent"), /Git checkout discovery failed/);
    assert.equal(calls.length, 1);
    assert.ok(calls[0]?.includes("rev-parse"));
  }
});

test("repo mutations consider origin when Git tracing precedes the missing-upstream diagnostic", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-skills-traced-repo-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const childEnv = {
    ...withoutRepositoryGitEnvironment(process.env, sep === "\\"),
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: cwd,
    XDG_CONFIG_HOME: cwd,
    GIT_CONFIG_GLOBAL: join(cwd, "nonexistent-config"),
    GIT_TRACE: "1",
  };
  execFileSync("git", ["-C", cwd, "init", "--template="], { env: childEnv, stdio: "ignore" });
  execFileSync("git", ["-C", cwd, "remote", "add", "origin", "https://github.com/team/traced.git"], {
    env: childEnv,
    stdio: "ignore",
  });
  const { env, store } = createEnvironment();
  env.path.isAbsolute = isAbsolute;
  env.path.sep = sep;
  let upstreamStderr;
  env.execFileSync = (file, args, { env: overrides, ...options }) => {
    const isUpstream = args.at(-3) === "get-url" && args.at(-1) === "upstream";
    try {
      return execFileSync(file, args, {
        ...options,
        env: { ...childEnv, ...overrides, ...(isUpstream ? { GIT_TRACE: "1" } : {}) },
      });
    } catch (error) {
      if (isUpstream && error instanceof Error && "stderr" in error) upstreamStderr = error.stderr;
      throw error;
    }
  };
  assert.equal(updatePersistedSkill(env, "add", "alpha", "repo", { cwd, agentDir: "/agent" }), true);
  assert.match(String(upstreamStderr), /trace: .*git remote get-url -- upstream/);
  assert.deepEqual(readStored(store, "/agent/repo-skills.json"), { "github.com:team/traced": { enabled: ["alpha"] } });
});

test("repo mutation does not fall back to a local bucket if captured metadata disappears", async () => {
  const cwd = "/work/project";
  const source = "/skills/review";
  const { env, writes } = createEnvironment({ files: { [source]: "" } });
  /** @type {string[][]} */
  const remoteProbes = [];
  env.execFileSync = (_file, args) => {
    if (args.includes("--show-toplevel")) return checkoutOutput(args, cwd);
    // Assert after the command: the Git wrapper reports any error thrown here as the failure expected below.
    remoteProbes.push(args);
    throw nonRepositoryError();
  };
  const result = await runSkillsCommand(env, ["add", source, "--repo"], { cwd, agentDir: "/agent" });
  assert.equal(result.exitCode, 1);
  assert.match(result.lines.join("\n"), /Git remote lookup failed/);
  assert.deepEqual(writes, []);
  assert.ok(remoteProbes.length > 0);
  for (const args of remoteProbes) assert.equal(args[2], `--git-dir=${cwd}/.git`);
});

test("checkout discovery rejects malformed records without retrying", () => {
  const { env } = createEnvironment();
  const good = checkoutRecord("/work/a", "/work/a/.git");
  for (const output of [
    good.replace("--max-count=1", "--max-count=0"),
    good.replace("/work/a/.git\n--max-count=1", "/work/b/.git\n--max-count=1"),
    good.slice(0, -4),
  ]) {
    let probes = 0;
    env.execFileSync = () => {
      probes += 1;
      return output;
    };
    assert.throws(() => configLocation(env, "repo", "/work/link", "/agent"), /malformed checkout metadata/);
    assert.equal(probes, 1);
  }
});

test("checkout discovery never mixes metadata with a shorter root from another probe", () => {
  const root = "/work/app\ntrue\n/sub";
  const gitDir = `${root}/.git`;
  const { env } = createEnvironment();
  let probes = 0;
  env.execFileSync = (_file, args) => {
    if (args.includes("--show-toplevel")) {
      probes += 1;
      if (!args.includes("--absolute-git-dir")) return "/work/app\n";
      return checkoutRecord(root, gitDir);
    }
    if (args[2] === `--git-dir=${gitDir}` && args.at(-1) === "origin") return "https://github.com/team/app.git\n";
    throw nonRepositoryError();
  };
  assert.equal(resolveRepoKey(env, "/work/link"), "github.com:team/app");
  assert.equal(probes, 1);
});

test("active entries list directory scope after global and repository scopes", async () => {
  const { env } = createEnvironment({
    files: {
      "/agent/skills.json": JSON.stringify({ enabled: ["/skills/global/review"] }),
      "/agent/repo-skills.json": JSON.stringify({ "github.com:team/app": { enabled: ["/skills/repo/review"] } }),
      "/home/dev/app": "",
      "/agent/directory-skills.json": JSON.stringify({ "/home/dev/app": { enabled: ["/skills/dir/review"] } }),
      "/skills/global/review": "",
      "/skills/repo/review": "",
      "/skills/dir/review": "",
    },
  });
  withCheckouts(env, { "/home/dev/app": "/home/dev/app" });
  const options = { cwd: "/home/dev/app", agentDir: "/agent" };

  // Pi keeps the first of two different skills with the same name, so this order is the precedence.
  const resolved = await resolveActiveSkillPaths(env, {
    ...options,
    resolvedSkillResources: [],
    resolveResourcePath: (path) => path,
  });
  assert.deepEqual(resolved.paths, ["/skills/global/review", "/skills/repo/review", "/skills/dir/review"]);

  const active = await runSkillsCommand(env, ["active"], options);
  assert.deepEqual(active.lines, [
    "Active skills:",
    "  global: /skills/global/review",
    "  repo: /skills/repo/review",
    "  directory: /skills/dir/review",
  ]);
});

test("an unresolvable directory-relative entry says what it resolves against", async () => {
  const { env } = createEnvironment({
    files: {
      "/scratch": "",
      "/agent/directory-skills.json": JSON.stringify({ "/scratch": { enabled: ["skills/missing"] } }),
    },
  });

  const result = await resolveActiveSkillPaths(env, {
    cwd: "/scratch",
    agentDir: "/agent",
    resolvedSkillResources: [],
    resolveResourcePath: (path) => env.resolvePath(path, "/scratch", { trim: true }),
  });

  assert.deepEqual(result.diagnostics, [
    {
      type: "warning",
      message:
        "Active skill could not be resolved: relative directory paths resolve against the root of the current checkout, or the working directory outside one",
      path: "skills/missing",
    },
  ]);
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

test("a path that expands to an empty string is unresolved rather than the base directory", async () => {
  const { env, store } = createEnvironment({
    files: {
      "/agent/directory-skills.json": JSON.stringify({ "/work": { enabled: ["$SKILL_DIR", "."] } }),
      "/work": "",
    },
    variables: { SKILL_DIR: "" },
  });
  env.path.resolve = posix.resolve;
  const options = { cwd: "/work", agentDir: "/agent" };

  const resolved = await resolveActiveSkillPaths(env, { ...options, resolveResourcePath: (path) => path });
  assert.deepEqual(resolved.paths, ["/work"], "an explicit . still selects the base");
  assert.deepEqual(
    resolved.diagnostics.map((diagnostic) => diagnostic.path),
    ["$SKILL_DIR"],
  );

  const added = await runSkillsCommand(env, ["add", "$SKILL_DIR", "--global"], options);
  assert.equal(added.exitCode, 1);
  assert.equal(store.has("/agent/skills.json"), false);

  const removed = await runSkillsCommand(env, ["remove", "$SKILL_DIR", "--directory"], options);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/directory-skills.json")["/work"].enabled, ["."]);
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

test("/skills handles long whitespace and rejects extra flags", async () => {
  const { env } = createEnvironment();
  const { context, calls } = createInteractiveContext(env);
  await handleSkillsInteractive(env, `/skills remove alpha${" ".repeat(20_000)}beta`, context);
  assert.equal(calls.warnings.length, 1);

  calls.warnings.length = 0;
  await handleSkillsInteractive(env, "/skills remove alpha --global --repo", context);
  assert.equal(calls.warnings.length, 1);
  assert.match(calls.warnings[0] ?? "", /Specify exactly one scope/);

  calls.warnings.length = 0;
  await handleSkillsInteractive(env, "/skills remove --session ./review notes", context);
  assert.deepEqual(calls.errors, ["Skill is not enabled for this session: ./review notes"]);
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

test("session paths listed by active can be pasted into remove without expansion or word splitting", async () => {
  const literal = "/opt/$PROFILE/review notes";
  const { env } = createEnvironment({ variables: { PROFILE: "prod" } });
  const paths = [literal, "/opt/prod/review notes"];
  const { context, calls } = createInteractiveContext(env, { additionalSkillPaths: paths });
  context.resolveResourcePath = (path) => (path.startsWith("file://") ? posixPathFromUrl(path) : path);

  await handleSkillsInteractive(env, "/skills active", context);
  const operand = calls.output[0]?.split("\n")[1]?.replace("  session: ", "");
  assert.equal(operand, "file:///opt/%24PROFILE/review%20notes");
  await handleSkillsInteractive(env, `/skills remove ${operand} --session`, context);
  assert.deepEqual(paths, ["/opt/prod/review notes"]);
  assert.deepEqual(calls.errors, []);
});

test("active still lists other skills when a saved path disappears during URL formatting", async () => {
  const source = "./team notes";
  const path = "/work/team notes";
  const { env, store } = createEnvironment({
    files: {
      "/work": "",
      [path]: "",
      "/agent/skills.json": JSON.stringify({ enabled: ["global-skill"] }),
      "/agent/directory-skills.json": JSON.stringify({ "/work": { enabled: [source, "directory-skill"] } }),
    },
  });
  env.path = posix;
  env.fs.realpathSync = (input) => {
    if (input !== path) return input;
    store.delete(path);
    throw Object.assign(new Error("path disappeared"), { code: "ENOENT" });
  };
  const { context, calls } = createInteractiveContext(env, { additionalSkillPaths: ["/session/skill"] });
  await handleSkillsInteractive(env, "/skills active", context);
  assert.deepEqual(calls.errors, []);
  assert.deepEqual(calls.output[0]?.split("\n"), [
    "Active skills:",
    "  global: global-skill",
    `  directory: ${source} (relative to /work)`,
    "  directory: directory-skill",
    "  session: /session/skill",
  ]);
  assert.equal(store.has(path), false);
});

test("persisted absolute paths with whitespace are listed as operands that remove the same entry", async () => {
  const [spaced, literal, plain] = ["/opt/team skills/review", "/opt/review notes", "/opt/plain/review"];
  const { env, store } = createEnvironment({
    files: {
      "/work": "",
      [spaced]: "",
      [literal]: "",
      [plain]: "",
      "/agent/skills.json": JSON.stringify({ enabled: [spaced, plain] }),
      "/agent/directory-skills.json": JSON.stringify({ "/work": { enabled: [literal] } }),
    },
  });
  const resolvePath = env.resolvePath;
  env.resolvePath = (input, cwd, options) =>
    input.startsWith("file://") ? posixPathFromUrl(input) : resolvePath(input, cwd, options);
  const cli = await runSkillsCommand(env, ["active"], { cwd: "/work", agentDir: "/agent" });
  assert.deepEqual(cli.lines.slice(1), [`  global: ${spaced}`, `  global: ${plain}`, `  directory: ${literal}`]);

  const { context, calls } = createInteractiveContext(env);
  await handleSkillsInteractive(env, "/skills active", context);
  const lines = calls.output[0]?.split("\n").slice(1) ?? [];
  assert.deepEqual(lines, [
    "  global: file:///opt/team%20skills/review",
    `  global: ${plain}`,
    "  directory: file:///opt/review%20notes",
  ]);
  for (const line of [lines[0], lines[2]]) {
    const [scope, operand] = (line ?? "").trim().split(": ");
    await handleSkillsInteractive(env, `/skills remove ${operand} --${scope}`, context);
  }
  assert.deepEqual(calls.warnings, []);
  assert.deepEqual(readStored(store, "/agent/skills.json").enabled, [plain]);
  assert.deepEqual(readStored(store, "/agent/directory-skills.json"), {});
});

test("interactive active quotes a valid saved file URL with spaces but leaves a malformed URL alone", async () => {
  const path = "/opt/team skills/review";
  const saved = `file://${path}`;
  const malformed = `file://${path}/%XX`;
  const config = "/agent/directory-skills.json";
  const { env, store } = createEnvironment({
    files: {
      "/work": "",
      [path]: "",
      [config]: JSON.stringify({ "/work": { enabled: [saved, malformed] } }),
    },
  });
  const resolvePath = env.resolvePath;
  env.resolvePath = (input, cwd, options) =>
    input.startsWith("file://") ? posixPathFromUrl(input) : resolvePath(input, cwd, options);
  const { context, calls } = createInteractiveContext(env);
  await handleSkillsInteractive(env, "/skills active", context);
  const operand = "file:///opt/team%20skills/review";
  assert.deepEqual(calls.output[0]?.split("\n"), [
    "Active skills:",
    `  directory: ${operand}`,
    `  directory: ${malformed}`,
  ]);
  await handleSkillsInteractive(env, `/skills remove ${operand} --directory`, context);
  assert.deepEqual(calls.warnings, []);
  assert.deepEqual(readStored(store, config)["/work"].enabled, [malformed]);
});

test("interactive active offers a removal operand for an absolute path in a bare repository", async () => {
  const remote = "github.com:team/bare";
  const cwd = "/bare";
  const path = "/opt/team skills/review";
  const relative = "./team skills/review";
  const config = "/agent/repo-skills.json";
  const { env, store } = createEnvironment({
    bare: cwd,
    git: { "remote get-url origin": `https://${remote.replace(":", "/")}.git` },
    files: { [path]: "", [config]: JSON.stringify({ [remote]: { enabled: [path, relative] } }) },
  });
  const resolvePath = env.resolvePath;
  env.resolvePath = (input, base, options) =>
    input.startsWith("file://") ? posixPathFromUrl(input) : resolvePath(input, base, options);
  const { context, calls } = createInteractiveContext(env);
  context.cwd = cwd;
  await handleSkillsInteractive(env, "/skills active", context);
  const operand = "file:///opt/team%20skills/review";
  assert.deepEqual(calls.output[0]?.split("\n"), [
    "Active skills:",
    `  repo: ${operand}`,
    `  repo: ${relative} (requires a checkout with the same repository key)`,
  ]);
  await handleSkillsInteractive(env, `/skills remove ${operand} --repo`, context);
  assert.deepEqual(calls.warnings, []);
  assert.deepEqual(readStored(store, config)[remote].enabled, [relative]);
});

test("relative persisted paths with whitespace fall back to a file URL operand before the base label", async () => {
  const stored = "skills/code review";
  const { env, store } = createEnvironment({
    files: {
      "/work": "",
      "/work/skills/code review": "",
      "/agent/directory-skills.json": JSON.stringify({ "/work": { enabled: [stored] } }),
    },
  });
  const resolvePath = env.resolvePath;
  env.resolvePath = (input, cwd, options) =>
    input.startsWith("file://") ? posixPathFromUrl(input) : resolvePath(input, cwd, options);
  const cli = await runSkillsCommand(env, ["active"], { cwd: "/work", agentDir: "/agent" });
  assert.deepEqual(cli.lines.slice(1), ["  directory: /work/skills/code review"]);

  const { context, calls } = createInteractiveContext(env);
  await handleSkillsInteractive(env, "/skills active", context);
  const operand = calls.output[0]?.split("\n")[1]?.replace("  directory: ", "");
  assert.equal(operand, "file:///work/skills/code%20review");
  await handleSkillsInteractive(env, `/skills remove ${operand} --directory`, context);
  assert.deepEqual(calls.warnings, []);
  assert.deepEqual(readStored(store, "/agent/directory-skills.json"), {});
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

test("session add and remove agree when an expanded value contains a literal variable", async () => {
  const literal = "/opt/$PROFILE/tool";
  const expandedAgain = "/opt/prod/tool";
  const { env } = createEnvironment({
    variables: { SKILL_DIR: literal, PROFILE: "prod" },
    files: { [literal]: "", [expandedAgain]: "" },
  });
  const paths = [expandedAgain];
  const { context, calls } = createInteractiveContext(env, { additionalSkillPaths: paths });

  await handleSkillsInteractive(env, "/skills add $SKILL_DIR --session", context);
  assert.deepEqual(paths, [expandedAgain, literal]);

  await handleSkillsInteractive(env, "/skills remove $SKILL_DIR --session", context);
  assert.deepEqual(paths, [expandedAgain]);
  assert.deepEqual(calls.errors, []);
  assert.equal(calls.reloads, 2);
});

test("session remove reports malformed file URLs without mutating or reloading", async () => {
  const { env } = createEnvironment();
  const paths = ["/work/kept"];
  const { context, calls } = createInteractiveContext(env, { additionalSkillPaths: paths });
  context.resolveResourcePath = (path) => (path.startsWith("file://") ? posixPathFromUrl(path) : path);
  await handleSkillsInteractive(env, "/skills remove file:///work/bad% --session", context);
  assert.deepEqual(paths, ["/work/kept"]);
  assert.deepEqual(calls.errors, ["Invalid file URL: file:///work/bad%"]);
  assert.equal(calls.reloads, 0);
  assert.deepEqual(calls.output, []);
});

test("session add rejects a file URL whose decoded path Pi would trim", async () => {
  const { env } = createEnvironment({ files: { "/work/review ": "", "/work/review": "" } });
  env.resolvePath = (input, cwd) => (input.startsWith("file://") ? posixPathFromUrl(input) : posix.resolve(cwd, input));
  /** @type {string[]} */
  const paths = [];
  const { context, calls } = createInteractiveContext(env, { additionalSkillPaths: paths });
  await handleSkillsInteractive(env, "/skills add file:///work/review%20 --session", context);
  assert.deepEqual(paths, []);
  assert.match(calls.warnings[0] ?? "", /whitespace.*trim/i);
  assert.equal(calls.reloads, 0);
});

test("session removal trims the expansion just like session add", async () => {
  const path = "/opt/review";
  const withSpace = `${path} `;
  const { env } = createEnvironment({ variables: { SKILL_DIR: withSpace }, files: { [path]: "" } });
  env.resolvePath = (input, cwd, options) => posix.resolve(cwd, options.trim ? input.trim() : input);
  const paths = [withSpace];
  const { context, calls } = createInteractiveContext(env, { additionalSkillPaths: paths });

  await handleSkillsInteractive(env, "/skills add $SKILL_DIR --session", context);
  assert.deepEqual(paths, [withSpace, path]);
  await handleSkillsInteractive(env, "/skills remove $SKILL_DIR --session", context);
  assert.deepEqual(paths, [withSpace]);
  assert.deepEqual(calls.errors, []);
});

test("/skills remove --session does not treat an empty expanded path as the working directory", async () => {
  const { env } = createEnvironment({ variables: { SKILL_DIR: "" } });
  const paths = ["/work"];
  const { context, calls } = createInteractiveContext(env, { additionalSkillPaths: paths });
  context.resolveResourcePath = (path) => posix.resolve(context.cwd, path.trim());

  await handleSkillsInteractive(env, "/skills remove $SKILL_DIR --session", context);
  assert.deepEqual(paths, ["/work"]);
  assert.match(calls.errors[0] ?? "", /Skill is not enabled/);
  assert.equal(calls.reloads, 0);

  await handleSkillsInteractive(env, "/skills remove . --session", context);
  assert.deepEqual(paths, [], "an explicit dot still removes the working directory");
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
  const { env, store } = createEnvironment({ variables: { ANCHORED: "/opt", RELATIVE: "skills", EMPTY: "" } });
  withCheckouts(env, { "/work": "/work" });
  const configure = (/** @type {unknown[]} */ enabled) =>
    store.set("/agent/repo-skills.json", JSON.stringify({ "github.com:team/app": { enabled } }));
  const check = () => hasRepositoryRelativeSkills(env, "/work", "/agent");

  const potential = () => hasRepositoryRelativeSkills(env, "/work", "/agent", "potential");

  assert.equal(check(), false, "no repository configuration");
  assert.equal(potential(), false);
  configure([
    "/opt/alpha",
    "~/alpha",
    "catalog-name",
    "/srv/$ANCHORED/alpha",
    { source: "/srv/$ANCHORED/alpha", literal: true },
  ]);
  assert.equal(check(), false, "anchored, catalog, and literal entries load nothing from the checkout");
  assert.equal(potential(), false, "fixed anchors do not become checkout-relative");
  for (const source of ["$ANCHORED/alpha", "$EMPTY"]) {
    configure([source]);
    assert.equal(check(), false, "not checkout-relative in this environment");
    assert.equal(potential(), true, "the next session can expand the variable to a relative path");
  }
  configure(["$RELATIVE/alpha"]);
  assert.equal(check(), true, "the variable currently expands to a checkout-relative path");
  configure(["./skills/alpha"]);
  assert.equal(check(), true);
  store.set("/agent/repo-skills.json", "{");
  assert.equal(repositoryRelativeSkillStatus(env, "/work", "/agent"), "unknown");
  assert.equal(potential(), true, "a repaired configuration can contain suppressed entries");
});

test("the potential repository trust check distinguishes missing keys from failed probes", () => {
  const config = "/agent/repo-skills.json";
  const { env, store } = createEnvironment({
    files: { [config]: JSON.stringify({ "github.com:team/app": { enabled: ["./review"] } }) },
  });
  const check = () => hasRepositoryRelativeSkills(env, "/work", "/agent", "potential");
  assert.equal(check(), false, "Git established the caller is not in a repository");
  withCheckouts(env, { "/work": "/work" });
  assert.equal(check(), true);
  const git = env.execFileSync;
  for (const [which, code] of [
    ["discovery", "ETIMEDOUT"],
    ["remote", "ETIMEDOUT"],
    ["remote", "EACCES"],
  ]) {
    env.execFileSync = (file, args, options) => {
      if (gitCommand(args).startsWith(which === "discovery" ? "rev-parse" : "remote"))
        throw Object.assign(new Error("Git probe failed"), { code });
      return git(file, args, options);
    };
    assert.equal(repositoryRelativeSkillStatus(env, "/work", "/agent"), "unknown", `startup ${which} failure`);
    assert.equal(repositoryRelativeSkillStatus(env, "/work", "/agent", "potential"), "unknown");
  }
  store.delete(config);
  assert.equal(check(), false, "missing configuration is enough without a Git probe");
});

test("invalid Windows drive-relative repo entries do not count as checkout resources", () => {
  const cwd = String.raw`D:\work`;
  const agentDir = String.raw`C:\agent`;
  const config = win32.join(agentDir, "repo-skills.json");
  const { env, store } = createEnvironment({
    variables: { SKILL: "D:review" },
    git: { "rev-parse --show-toplevel": cwd, "remote get-url origin": "https://github.com/team/app.git" },
  });
  env.path = win32;
  const configure = (/** @type {string[]} */ enabled) =>
    store.set(config, JSON.stringify({ "github.com:team/app": { enabled } }));
  configure([String.raw`D:review\skill`, "file:///D:review", String.raw`\review`]);
  assert.equal(hasRepositoryRelativeSkills(env, cwd, agentDir), false);
  assert.equal(hasRepositoryRelativeSkills(env, cwd, agentDir, "potential"), false);
  configure(["$SKILL/review"]);
  assert.equal(hasRepositoryRelativeSkills(env, cwd, agentDir), false);
  assert.equal(hasRepositoryRelativeSkills(env, cwd, agentDir, "potential"), true);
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

  assert.equal(repositoryRelativeSkillStatus(env, "/work", "/agent"), "unknown");
  assert.equal(hasRepositoryRelativeSkills(env, "/work", "/agent", "potential"), true);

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
  for (const scope of ["--global", "--repo", "--directory", "--session"]) {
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

test("directory add preserves a Markdown-to-Markdown alias for Pi's loader", async () => {
  const alias = "/work/front/review.md";
  const target = "/work/assets/review.md";
  const { env, store } = createEnvironment({ files: { "/work": "", [alias]: "", [target]: "" } });
  env.path = posix;
  env.fs.isDirectory = (path) => path === "/work";
  env.fs.realpathSync = (path) => (path === alias ? target : path);
  const options = { cwd: "/work", agentDir: "/agent" };
  const result = await runSkillsCommand(env, ["add", alias, "--directory"], options);
  assert.equal(result.exitCode, 0, result.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/directory-skills.json")["/work"].enabled, ["front/review.md"]);
  assert.deepEqual((await resolveActiveSkillPaths(env, { ...options, resolveResourcePath: (path) => path })).paths, [
    alias,
  ]);
});

test("a vanished stored path does not block adding or removing a different path", async () => {
  const config = "/agent/skills.json";
  const gone = "/opt/gone";
  const { env, store } = createEnvironment({
    files: {
      [config]: JSON.stringify({ enabled: [gone, "/opt/remove"] }),
      [gone]: "",
      "/opt/add": "",
      "/opt/remove": "",
    },
  });
  const options = { cwd: "/work", agentDir: "/agent" };
  for (const code of ["ENOENT", "ENOTDIR"]) {
    env.fs.realpathSync = (path) => {
      if (path === gone) throw Object.assign(new Error("path vanished"), { code });
      return path;
    };
    assert.equal(updatePersistedSkill(env, "add", "/opt/add", "global", options), true);
    assert.equal(updatePersistedSkill(env, "remove", "/opt/remove", "global", options), true);
    assert.deepEqual(readStored(store, config).enabled, [gone, "/opt/add"]);
    assert.equal((await runSkillsCommand(env, ["remove", gone, "--global"], options)).exitCode, 1);
    store.set(config, JSON.stringify({ enabled: [gone, "/opt/remove"] }));
  }
  store.delete(gone);
  assert.equal(updatePersistedSkill(env, "remove", gone, "global", options), true);
  assert.deepEqual(readStored(store, config).enabled, ["/opt/remove"]);
});

test("ambiguous literal and expanding directory entries have distinct listed removal operands", async () => {
  const source = "$TAG/review";
  const literal = { source, literal: true };
  const config = "/agent/directory-skills.json";
  const { env, store } = createEnvironment({
    files: {
      [config]: JSON.stringify({ "/work": { enabled: [literal, source] } }),
      "/work": "",
      "/work/$TAG/review": "",
      "/opt/review": "",
    },
    variables: { TAG: "/opt" },
  });
  env.path = posix;
  env.resolvePath = (input, cwd) => (input.startsWith("file://") ? posixPathFromUrl(input) : posix.resolve(cwd, input));
  const options = { cwd: "/work", agentDir: "/agent" };
  const remove = (/** @type {string} */ operand) => runSkillsCommand(env, ["remove", operand, "--directory"], options);
  const stored = () => readStored(store, config)["/work"]?.enabled;
  const ambiguous = await remove(source);
  assert.equal(ambiguous.exitCode, 1);
  assert.match(ambiguous.lines[0] ?? "", /both a literal and an expanded skill path/);
  assert.deepEqual(stored(), [literal, source]);
  const listed = await runSkillsCommand(env, ["active"], options);
  assert.deepEqual(listed.lines, [
    "Active skills:",
    exactCliRow("directory", source, "literal"),
    exactCliRow("directory", source),
  ]);
  assert.equal(
    (await runSkillsCommand(env, ["remove", "--directory", "--stored-expanding", "--", source], options)).exitCode,
    0,
  );
  assert.deepEqual(stored(), [literal]);
  assert.equal((await remove("file:///work/%24TAG/review")).exitCode, 0);
  assert.equal(stored(), undefined);
});

test("a repository literal activation persists beside an expanding entry while the variable is unset", async () => {
  const source = "./$TAG/review";
  const config = "/agent/repo-skills.json";
  const key = "github.com:team/app";
  const { env, store } = createEnvironment({
    files: { [config]: JSON.stringify({ [key]: { enabled: [source] } }), "/work/$TAG/review": "" },
  });
  env.path = posix;
  env.resolvePath = (input, cwd) => (input.startsWith("file://") ? posixPathFromUrl(input) : posix.resolve(cwd, input));
  withCheckouts(env, { "/work": "/work" });
  const options = { cwd: "/work", agentDir: "/agent" };
  const add = () => runSkillsCommand(env, ["add", "--repo", "file:///work/%24TAG/review"], options);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await add();
    assert.equal(result.exitCode, 0, result.lines.join("\n"));
    assert.deepEqual(readStored(store, config)[key].enabled, [source, { source, literal: true }]);
  }
});

test("a portable directory activation outside the base coexists with a literal-dollar activation", async () => {
  const config = "/agent/directory-skills.json";
  const fixed = "/opt/$TAG/review";
  const portable = "$ROOT/review";
  const variables = { ROOT: "/opt/$TAG", TAG: "blue" };
  const { env, store } = createEnvironment({
    files: { "/work": "", [fixed]: "", "/opt/blue/review": "" },
    variables,
  });
  env.path = posix;
  env.resolvePath = (path, cwd) => (path.startsWith("file://") ? posixPathFromUrl(path) : posix.resolve(cwd, path));
  const options = { cwd: "/work", agentDir: "/agent" };
  const url = "file:///opt/%24TAG/review";
  for (const source of [url, portable, portable]) {
    const result = await runSkillsCommand(env, ["add", source, "--directory"], options);
    assert.equal(result.exitCode, 0, result.lines.join("\n"));
  }
  assert.deepEqual(readStored(store, config)["/work"].enabled, [url, portable]);
  variables.ROOT = "/opt/blue";
  const active = await resolveActiveSkillPaths(env, {
    ...options,
    resolveResourcePath: (path) => env.resolvePath(path, options.cwd, { trim: true }),
  });
  assert.deepEqual(active.paths, [fixed, "/opt/blue/review"]);
});

test("fixed and variable directory activations persist in either insertion order", async () => {
  const config = "/agent/directory-skills.json";
  const fixed = "/opt/review";
  const portable = "$ROOT/review";
  const redirected = "/other/review";
  for (const sources of [
    [fixed, portable],
    [portable, fixed],
  ]) {
    const variables = { ROOT: "/opt" };
    const { env, store } = createEnvironment({
      variables,
      files: { "/work": "", [fixed]: "", [redirected]: "" },
    });
    env.path = posix;
    const options = { cwd: "/work", agentDir: "/agent" };
    for (const source of [...sources, ...sources]) {
      const result = await runSkillsCommand(env, ["add", source, "--directory"], options);
      assert.equal(result.exitCode, 0, result.lines.join("\n"));
    }
    assert.deepEqual(readStored(store, config)["/work"].enabled, sources);
    variables.ROOT = "/other";
    const active = await resolveActiveSkillPaths(env, { ...options, resolveResourcePath: (path) => path });
    assert.deepEqual(
      active.paths,
      sources.map((source) => (source === portable ? redirected : fixed)),
    );
  }
});

for (const scope of /** @type {const} */ (["global", "directory", "repo"])) {
  test(`${scope} keeps distinct variable spellings while their paths coincide`, async () => {
    const fixed = "/opt/review";
    const redirected = "/other/review";
    const alias = "/alias/review";
    const sources = /** @type {const} */ (["$ROOT/review", "${ALT}/review"]);
    const variables = { ROOT: "/opt", ALT: "/opt" };
    const config = `/agent/${scope === "global" ? "skills" : `${scope}-skills`}.json`;
    const options = { cwd: "/work", agentDir: "/agent" };
    const { env, store } = createEnvironment({
      variables,
      files: { "/work": "", [fixed]: "", [redirected]: "", [alias]: "" },
    });
    env.path = posix;
    env.fs.realpathSync = (path) => (path === alias ? fixed : path);
    withCheckouts(env, { "/work": "/work" });
    const run = async (/** @type {string[]} */ args) => {
      const result = await runSkillsCommand(env, args, options);
      assert.equal(result.exitCode, 0, result.lines.join("\n"));
      return result;
    };
    const saved = () => {
      const json = readStored(store, config);
      return (scope === "global" ? json : json[scope === "repo" ? "github.com:team/app" : options.cwd])?.enabled;
    };
    for (const source of [...sources, ...sources]) await run(["add", source, `--${scope}`]);
    assert.deepEqual(saved(), sources);
    const load = () => resolveActiveSkillPaths(env, { ...options, resolveResourcePath: (path) => path });
    assert.deepEqual(new Set((await load()).paths), new Set([fixed]));
    variables.ALT = "/other";
    assert.deepEqual((await load()).paths, [fixed, redirected]);
    variables.ALT = "/opt";
    const listed = await run(["active"]);
    for (const source of sources) {
      assert.ok(listed.lines.includes(exactCliRow(scope, source)));
    }
    const ambiguous = await runSkillsCommand(env, ["remove", alias, `--${scope}`], options);
    assert.equal(ambiguous.exitCode, 1);
    assert.match(firstLine(ambiguous), /matches multiple variable-based skills/);
    assert.deepEqual(saved(), sources);
    await run(["remove", sources[0], `--${scope}`]);
    assert.deepEqual(saved(), sources.slice(1));
    await run(["remove", `--${scope}`, "--stored-expanding", "--", sources[1]]);
    assert.deepEqual(saved() ?? [], []);
  });

  test(`${scope} removal preserves the other expansion class and lists exact selectors`, async () => {
    const fixed = "/opt/review";
    const portable = "$ROOT/review";
    const alias = "/alias/review";
    const config = `/agent/${scope === "global" ? "skills" : `${scope}-skills`}.json`;
    const options = { cwd: "/work", agentDir: "/agent" };
    const { env, store } = createEnvironment({
      files: { "/work": "", [fixed]: "", [alias]: "" },
      variables: { ROOT: "/opt" },
    });
    env.path = posix;
    env.fs.realpathSync = (path) => (path === alias ? fixed : path);
    withCheckouts(env, { "/work": "/work" });
    const run = async (/** @type {string[]} */ args) => {
      const result = await runSkillsCommand(env, args, options);
      assert.equal(result.exitCode, 0, result.lines.join("\n"));
      return result;
    };
    const saved = () => {
      const json = readStored(store, config);
      const bucket = scope === "global" ? json : json[scope === "repo" ? "github.com:team/app" : options.cwd];
      return bucket?.enabled ?? [];
    };
    for (const [operand, remaining] of /** @type {const} */ ([
      [fixed, portable],
      [portable, fixed],
      [alias, portable],
    ])) {
      for (const source of [fixed, portable]) await run(["add", source, `--${scope}`]);
      assert.deepEqual(saved(), [fixed, portable]);
      const listed = await run(["active"]);
      for (const source of [fixed, portable]) {
        assert.ok(listed.lines.includes(exactCliRow(scope, source)));
      }
      await run(["remove", operand, `--${scope}`]);
      assert.deepEqual(saved(), [remaining]);
      // A different spelling can still remove a canonical match when only one class remains.
      await run(["remove", alias, `--${scope}`]);
      assert.deepEqual(saved(), []);
    }
  });
}

test("an unverifiable expanding row does not make an ambiguous spelling safe to remove", async () => {
  const source = "$ROOT/review";
  const literal = { source, literal: true };
  const config = "/agent/directory-skills.json";
  const options = { cwd: "/work", agentDir: "/agent" };
  const { env, store } = createEnvironment({
    files: {
      [config]: JSON.stringify({ "/work": { enabled: [literal, source] } }),
      "/work": "",
      "/opt/review": "",
    },
    variables: { ROOT: "/opt" },
  });
  env.path = posix;
  let lookups = 0;
  env.fs.realpathSync = (path) => {
    if (path === "/opt/review" && ++lookups > 1)
      throw Object.assign(new Error("permission changed after resolving the operand"), { code: "EACCES" });
    return path;
  };
  const ordinary = await runSkillsCommand(env, ["remove", source, "--directory"], options);
  assert.equal(ordinary.exitCode, 1);
  assert.match(firstLine(ordinary), /both a literal and an expanded skill path/);
  assert.deepEqual(readStored(store, config)["/work"].enabled, [literal, source]);
  for (const [selector, remaining] of /** @type {const} */ ([
    ["--stored-literal", [source]],
    ["--stored-expanding", undefined],
  ])) {
    const result = await runSkillsCommand(env, ["remove", "--directory", selector, "--", source], options);
    assert.equal(result.exitCode, 0, result.lines.join("\n"));
    assert.deepEqual(readStored(store, config)["/work"]?.enabled, remaining);
  }
});

test("adding a path skips unverifiable saved rows but still deduplicates and validates the new operand", async () => {
  const config = "/agent/skills.json";
  const blocked = "/blocked/review";
  const existing = "/opt/review";
  const alias = "/alias/review";
  const healthy = "/healthy/review";
  const { env, store } = createEnvironment({
    files: {
      [config]: JSON.stringify({ enabled: [blocked, existing] }),
      [blocked]: "",
      [existing]: "",
      [alias]: "",
      [healthy]: "",
    },
  });
  env.path = posix;
  env.fs.realpathSync = (path) => {
    if (path === blocked) throw Object.assign(new Error("permission changed after existsSync"), { code: "EACCES" });
    return path === alias ? existing : path;
  };
  const options = { cwd: "/work", agentDir: "/agent" };
  const run = (/** @type {string} */ source) => runSkillsCommand(env, ["add", source, "--global"], options);
  const duplicate = await run(alias);
  assert.equal(duplicate.exitCode, 0, duplicate.lines.join("\n"));
  assert.deepEqual(readStored(store, config).enabled, [blocked, existing]);
  const valid = await run(healthy);
  assert.equal(valid.exitCode, 0, valid.lines.join("\n"));
  assert.deepEqual(readStored(store, config).enabled, [blocked, existing, healthy]);
  const denied = await run(blocked);
  assert.equal(denied.exitCode, 1);
  assert.match(firstLine(denied), /permission changed after existsSync/);
  assert.deepEqual(readStored(store, config).enabled, [blocked, existing, healthy]);
});

test("adding a catalog name does not look up unrelated saved paths", async () => {
  const config = "/agent/skills.json";
  const blocked = "/blocked/review";
  const { env, store } = withCatalog([{ name: "catalog", description: "catalog skill", filePath: "/pkg/catalog" }]);
  store.set(config, JSON.stringify({ enabled: [blocked] }));
  store.set(blocked, "");
  env.fs.realpathSync = (path) => {
    if (path === blocked) throw Object.assign(new Error("permission changed after existsSync"), { code: "EACCES" });
    return path;
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await runSkillsCommand(env, ["add", "catalog", "--global"], { cwd: "/work", agentDir: "/agent" });
    assert.equal(result.exitCode, 0, result.lines.join("\n"));
    assert.deepEqual(readStored(store, config).enabled, [blocked, "catalog"]);
  }
});

test("active lists other rows and offers exact removal when canonicalization fails", async () => {
  const config = "/agent/skills.json";
  const blocked = "/blocked/review";
  const literal = { source: "/work/$TAG/review", literal: true };
  const { env, store } = createEnvironment({
    files: { [config]: JSON.stringify({ enabled: [literal, blocked, "catalog"] }), [blocked]: "" },
  });
  env.path = posix;
  env.fs.realpathSync = (path) => {
    if (path === blocked) throw Object.assign(new Error("permission changed after existsSync"), { code: "EACCES" });
    return path;
  };
  const options = { cwd: "/work", agentDir: "/agent" };
  const active = await runSkillsCommand(env, ["active"], options);
  assert.equal(active.exitCode, 0);
  assert.deepEqual(active.lines.slice(-2), [exactCliRow("global", blocked), "  global: catalog"]);
  const removedCatalog = await runSkillsCommand(env, ["remove", "catalog", "--global"], options);
  assert.equal(removedCatalog.exitCode, 0, removedCatalog.lines.join("\n"));
  assert.deepEqual(readStored(store, config).enabled, [literal, blocked]);
  const removed = await runSkillsCommand(env, ["remove", "--global", "--stored-expanding", "--", blocked], options);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, config).enabled, [literal]);
});

test("active prints a stored-entry selector when literal, expanding, and anchored repo paths overlap", async () => {
  const source = "./$TAG/review";
  const anchored = "file:///work/%24TAG/review";
  const config = "/agent/repo-skills.json";
  const key = "github.com:team/app";
  const literal = { source, literal: true };
  const { env, store } = createEnvironment({
    files: { [config]: JSON.stringify({ [key]: { enabled: [literal, anchored, source] } }), "/work/$TAG/review": "" },
    variables: { TAG: "blue" },
  });
  env.path = posix;
  env.resolvePath = (input, cwd) => (input.startsWith("file://") ? posixPathFromUrl(input) : posix.resolve(cwd, input));
  withCheckouts(env, { "/work": "/work", "/work/sub": "/work" });
  const options = { cwd: "/work/sub", agentDir: "/agent" };
  const listed = await runSkillsCommand(env, ["active"], { ...options, allowSession: true });
  assert.deepEqual(listed.lines, [
    "Active skills:",
    `  repo: ${source} (remove with: /skills remove --repo --stored-literal -- ${source})`,
    `  repo: ${anchored} (remove with: /skills remove --repo --stored-expanding -- ${anchored})`,
    `  repo: ${source} (remove with: /skills remove --repo --stored-expanding -- ${source})`,
  ]);
  assert.equal((await runSkillsCommand(env, ["remove", "--repo", "--", source], options)).exitCode, 1);
  const root = await runSkillsCommand(env, ["remove", "--repo", "--", source], { ...options, cwd: "/work" });
  assert.equal(root.exitCode, 1);
  assert.match(root.lines[0] ?? "", /both a literal and an expanded skill path/);
  const { context, calls } = createInteractiveContext(env);
  context.cwd = options.cwd;
  await handleSkillsInteractive(env, `/skills remove --repo --stored-literal -- ${source}`, context);
  assert.deepEqual(calls.errors, []);
  assert.deepEqual(readStored(store, config)[key].enabled, [anchored, source]);
});

test("directory active uses an exact selector when its base introduces variable syntax", async () => {
  const cwd = "/work/$BRANCH";
  const source = "./review";
  const config = "/agent/directory-skills.json";
  /** @type {Record<string, string>} */
  const variables = {};
  const { env, store } = createEnvironment({
    variables,
    files: { [cwd]: "", [config]: JSON.stringify({ [cwd]: { enabled: [source, "/work/blue/review"] } }) },
  });
  env.path = posix;
  const options = { cwd, agentDir: "/agent" };
  const listed = await runSkillsCommand(env, ["active"], options);
  assert.deepEqual(listed.lines, [
    "Active skills:",
    exactCliRow("directory", source),
    "  directory: /work/blue/review",
  ]);
  Object.assign(variables, { BRANCH: "blue" });
  const removed = await runSkillsCommand(env, ["remove", "--directory", "--stored-expanding", "--", source], options);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, config)[cwd].enabled, ["/work/blue/review"]);
});

test("explicit stored selectors can remove the unresolved expanding entry without removing its literal twin", async () => {
  const config = "/agent/directory-skills.json";
  const source = "$TAG";
  const literal = { source, literal: true };
  const { env, store } = createEnvironment({
    files: { [config]: JSON.stringify({ "/work": { enabled: [literal, source] } }), "/work": "", "/work/$TAG": "" },
    variables: { TAG: "" },
  });
  env.path = posix;
  env.resolvePath = (input, cwd) => (input.startsWith("file://") ? posixPathFromUrl(input) : posix.resolve(cwd, input));
  const { context, calls } = createInteractiveContext(env);
  const options = { cwd: "/work", agentDir: "/agent", allowSession: true };
  const stored = () => readStored(store, config)["/work"]?.enabled;
  const removed = await runSkillsCommand(env, ["remove", source, "--directory"], options);
  assert.equal(removed.exitCode, 1);
  assert.deepEqual(stored(), [literal, source]);
  const active = await runSkillsCommand(env, ["active"], options);
  const command = `/skills remove --directory --stored-expanding -- ${source}`;
  assert.deepEqual(active.lines, [
    "Active skills:",
    `  directory: ${source} (remove with: /skills remove --directory --stored-literal -- ${source})`,
    `  directory: ${source} (remove with: ${command})`,
  ]);
  await handleSkillsInteractive(env, command, context);
  assert.deepEqual(calls.errors, []);
  assert.deepEqual(stored(), [literal]);
  assert.equal((await runSkillsCommand(env, ["remove", "file:///work/%24TAG", "--directory"], options)).exitCode, 0);
});

test("exact literal removal does not canonicalize the literal spelling", async () => {
  const source = "/work/$TAG/review";
  const config = "/agent/skills.json";
  const { env, store } = createEnvironment({
    files: { [config]: JSON.stringify({ enabled: [{ source, literal: true }] }), [source]: "" },
    variables: { TAG: "blue" },
  });
  env.path = posix;
  env.fs.realpathSync = (path) => {
    if (path === source) throw Object.assign(new Error("literal path just vanished"), { code: "ENOENT" });
    return path;
  };
  const removed = await runSkillsCommand(env, ["remove", source, "--global"], { cwd: "/work", agentDir: "/agent" });
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, config).enabled, []);
});

test("in-checkout dollar paths follow another trusted checkout even when added with a variable", async () => {
  const variables = { SKILL_ROOT: "/work/$LEAF/review", LEAF: "other" };
  const { env, store } = createEnvironment({
    variables,
    files: { "/work/$LEAF/review": "", "/clone/$LEAF/review": "", "/opt/$LEAF/review": "" },
  });
  env.path = posix;
  withCheckouts(env, { "/work": "/work", "/clone": "/clone" });
  const options = { cwd: "/work", agentDir: "/agent" };
  const config = "/agent/repo-skills.json";
  const added = await runSkillsCommand(env, ["add", "$SKILL_ROOT", "--repo"], options);
  assert.equal(added.exitCode, 0, added.lines.join("\n"));
  assert.deepEqual(readStored(store, config)["github.com:team/app"].enabled, [
    { source: "./$LEAF/review", literal: true },
  ]);
  let trusted = true;
  const clone = {
    ...options,
    cwd: "/clone",
    settingsManager: { isProjectTrusted: () => trusted },
    resolveResourcePath: String,
  };
  assert.equal(hasRepositoryRelativeSkills(env, clone.cwd, clone.agentDir), true);
  assert.deepEqual((await resolveActiveSkillPaths(env, clone)).paths, ["/clone/$LEAF/review"]);
  trusted = false;
  assert.deepEqual((await resolveActiveSkillPaths(env, clone)).paths, []);
  variables.SKILL_ROOT = "/opt/$LEAF/review";
  assert.equal((await runSkillsCommand(env, ["add", "$SKILL_ROOT", "--repo"], options)).exitCode, 0);
  assert.deepEqual(readStored(store, config)["github.com:team/app"].enabled, [
    { source: "./$LEAF/review", literal: true },
    "$SKILL_ROOT",
  ]);
  assert.deepEqual((await resolveActiveSkillPaths(env, clone)).paths, ["/opt/$LEAF/review"]);
});

test("active lists exact selectors when both stored modes currently name the same file", async () => {
  const source = "/work/$NAME.md";
  const literal = { source, literal: true };
  const config = "/agent/skills.json";
  const { env, store } = createEnvironment({
    files: { [config]: JSON.stringify({ enabled: [literal, source] }), [source]: "" },
  });
  env.path = posix;
  const options = { cwd: "/work", agentDir: "/agent" };
  const active = await runSkillsCommand(env, ["active"], options);
  assert.deepEqual(active.lines, [
    "Active skills:",
    exactCliRow("global", source, "literal"),
    exactCliRow("global", source),
  ]);
  for (const [mode, remaining] of [
    ["literal", source],
    ["expanding", literal],
  ]) {
    store.set(config, JSON.stringify({ enabled: [literal, source] }));
    const result = await runSkillsCommand(env, ["remove", "--global", `--stored-${mode}`, "--", source], options);
    assert.equal(result.exitCode, 0, result.lines.join("\n"));
    assert.deepEqual(readStored(store, config).enabled, [remaining]);
  }
});

test("active warns about malformed directory configuration without hiding other scopes", async () => {
  const config = "/agent/directory-skills.json";
  const invalid = '{"/work":';
  const { env, store } = createEnvironment({
    files: {
      [config]: invalid,
      "/agent/skills.json": JSON.stringify({ enabled: ["global-skill"] }),
      "/agent/repo-skills.json": JSON.stringify({ "github.com:team/app": { enabled: ["repo-skill"] } }),
      "/work/review": "",
    },
  });
  withCheckouts(env, { "/work": "/work" });
  const options = { cwd: "/work", agentDir: "/agent" };
  for (const allowSession of [false, true]) {
    const listed = await runSkillsCommand(env, ["active"], { ...options, allowSession });
    assert.equal(listed.exitCode, 0);
    assert.deepEqual(listed.lines.slice(0, -1), ["Active skills:", "  global: global-skill", "  repo: repo-skill"]);
    assert.match(listed.lines.at(-1) ?? "", /Ignoring skill configuration:.*directory-skills\.json/);
  }
  for (const action of ["add", "remove"]) {
    const changed = await runSkillsCommand(env, [action, "./review", "--directory"], options);
    assert.equal(changed.exitCode, 1);
    assert.match(firstLine(changed), /directory-skills\.json/);
    assert.equal(store.get(config), invalid);
  }
});

test("directory exact removal survives swapped variables and quotes apostrophes for each shell", async () => {
  const first = "${LEFT}/owner's/it‘s/it’s/it‚s/it‛s/SKILL.md";
  const second = "$RIGHT/owner's/it‘s/it’s/it‚s/it‛s/SKILL.md";
  const fixed = "fixed/SKILL.md";
  const variables = { LEFT: "left", RIGHT: "right" };
  const config = "/agent/directory-skills.json";
  const { env, store } = createEnvironment({
    variables,
    files: {
      "/work": "",
      "/work/left/owner's/it‘s/it’s/it‚s/it‛s/SKILL.md": "",
      "/work/right/owner's/it‘s/it’s/it‚s/it‛s/SKILL.md": "",
      "/work/fixed/SKILL.md": "",
      [config]: JSON.stringify({ "/work": { enabled: [first, second, fixed] } }),
    },
  });
  env.path = posix;
  const options = { cwd: "/work", agentDir: "/agent" };
  const active = await runSkillsCommand(env, ["active"], options);
  const command = "pi skills remove --directory --stored-expanding --";
  const posixCommand = `${command} '\${LEFT}/owner'"'"'s/it‘s/it’s/it‚s/it‛s/SKILL.md'`;
  const powerShellCommand = `${command} '\${LEFT}/owner''s/it‘‘s/it’’s/it‚‚s/it‛‛s/SKILL.md'`;
  assert.equal(active.exitCode, 0);
  assert.equal(
    active.lines[1],
    `  directory: ${first} (POSIX shell: ${posixCommand}; PowerShell: ${powerShellCommand})`,
  );
  assert.match(active.lines[2] ?? "", /--stored-expanding/);
  assert.equal(active.lines[3], "  directory: /work/fixed/SKILL.md");
  // Ask a real POSIX shell to parse the printed command, with a harmless function in place of Pi.
  if (process.platform !== "win32") {
    const output = execFileSync("sh", ["-c", `pi() { printf '%s\\n' "$@"; }; ${posixCommand}`], { encoding: "utf8" });
    assert.deepEqual(output.trimEnd().split("\n"), [
      "skills",
      "remove",
      "--directory",
      "--stored-expanding",
      "--",
      first,
    ]);
  }
  [variables.LEFT, variables.RIGHT] = [variables.RIGHT, variables.LEFT];
  const removed = await runSkillsCommand(env, ["remove", "--directory", "--stored-expanding", "--", first], options);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, config)["/work"].enabled, [second, fixed]);
});

test("a listed literal directory selector survives setting a previously unset variable", async () => {
  const source = "$TAG/review";
  const fixed = "blue/review";
  const config = "/agent/directory-skills.json";
  /** @type {Record<string, string>} */
  const variables = {};
  const { env, store } = createEnvironment({
    variables,
    files: { "/work": "", "/work/$TAG/review": "", "/work/blue/review": "" },
  });
  env.path = posix;
  env.resolvePath = (input, cwd) => (input.startsWith("file://") ? posixPathFromUrl(input) : posix.resolve(cwd, input));
  const options = { cwd: "/work", agentDir: "/agent" };
  for (const operand of ["file:///work/%24TAG/review", "./blue/review"]) {
    const added = await runSkillsCommand(env, ["add", operand, "--directory"], options);
    assert.equal(added.exitCode, 0, added.lines.join("\n"));
  }
  const listed = await runSkillsCommand(env, ["active"], options);
  assert.deepEqual(listed.lines, [
    "Active skills:",
    exactCliRow("directory", source, "literal"),
    "  directory: /work/blue/review",
  ]);
  Object.assign(variables, { TAG: "blue" });
  const removed = await runSkillsCommand(env, ["remove", "--directory", "--stored-literal", "--", source], options);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, config)["/work"].enabled, [fixed]);
});

test("dash-prefixed remotes keep an existing local bucket accessible before switching to the remote bucket", async () => {
  const cwd = "/work";
  const config = "/agent/repo-skills.json";
  const { env, store } = createEnvironment({
    files: { [config]: JSON.stringify({ "local:/work": { enabled: ["./review"] } }), "/work/review": "" },
    git: {
      "rev-parse --show-toplevel": cwd,
      remote: "-archive",
      "remote get-url -archive": "https://git.example/team/app.git",
    },
  });
  env.path = posix;
  const git = env.execFileSync;
  env.execFileSync = (file, args, options) => {
    if (args.at(-1) === "-archive") assert.deepEqual(args.slice(-4), ["remote", "get-url", "--", "-archive"]);
    return git(file, args, options);
  };
  const options = { cwd, agentDir: "/agent" };
  assert.equal(resolveRepoKey(env, cwd), "git.example:team/app");
  assert.deepEqual(getActiveSkillEntries(env, options), [{ scope: "repo", source: "./review" }]);
  assert.equal(repositoryRelativeSkillStatus(env, cwd, options.agentDir), "present");
  assert.equal((await runSkillsCommand(env, ["remove", "./review", "--repo"], options)).exitCode, 0);
  assert.equal((await runSkillsCommand(env, ["add", "./review", "--repo"], options)).exitCode, 0);
  assert.deepEqual(readStored(store, config), {
    "local:/work": { enabled: [] },
    "git.example:team/app": { enabled: ["./review"] },
  });
});

test("remote URL host local does not trigger legacy whitespace guards", async () => {
  const cwd = "/work/app ";
  const { env, store } = createEnvironment({
    files: { [`${cwd}/review`]: "" },
    git: { "rev-parse --show-toplevel": cwd, "remote get-url origin": "https://local/team/app.git" },
  });
  env.path = posix;
  const options = { cwd, agentDir: "/agent" };
  const added = await runSkillsCommand(env, ["add", "./review", "--repo"], options);
  assert.equal(added.exitCode, 0, added.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/repo-skills.json"), { "local:team/app": { enabled: ["./review"] } });
  assert.equal(repositoryRelativeSkillStatus(env, cwd, options.agentDir), "present");
  assert.deepEqual(
    (
      await resolveActiveSkillPaths(env, {
        ...options,
        settingsManager: { isProjectTrusted: () => true },
        resolveResourcePath: (path) => path,
      })
    ).paths,
    [`${cwd}/review`],
  );
});

test("bare repositories keep an anchored variable operand without later loading a relative expansion", async () => {
  const cwd = "/bare";
  const variables = { REVIEW: "/opt/review" };
  const { env, store } = createEnvironment({
    bare: cwd,
    files: { "/opt/review": "", "/bare/review": "" },
    git: { "remote get-url origin": "https://git.example/team/app.git" },
    variables,
  });
  env.path = posix;
  const options = { cwd, agentDir: "/agent" };
  const added = await runSkillsCommand(env, ["add", "$REVIEW", "--repo"], options);
  assert.equal(added.exitCode, 0, added.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/repo-skills.json"), { "git.example:team/app": { enabled: ["$REVIEW"] } });
  const load = () => resolveActiveSkillPaths(env, { ...options, resolveResourcePath: (path) => path });
  assert.deepEqual((await load()).paths, ["/opt/review"]);
  variables.REVIEW = "./review";
  assert.deepEqual((await load()).paths, []);
  assert.throws(() => updatePersistedSkill(env, "add", "$REVIEW", "repo", options), /checkout-relative/);
});

test("directory scope retains the spelling of a directory alias outside its base", async () => {
  const cwd = "/work";
  const alias = "/tmp/front";
  const target = "/work/actual";
  const { env, store } = createEnvironment({ files: { [cwd]: "", [alias]: "", [target]: "" } });
  env.path = posix;
  env.fs.realpathSync = (path) => (path === alias ? target : path);
  const options = { cwd, agentDir: "/agent" };
  const added = await runSkillsCommand(env, ["add", alias, "--directory"], options);
  assert.equal(added.exitCode, 0, added.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/directory-skills.json"), { [cwd]: { enabled: [alias] } });
  assert.deepEqual((await resolveActiveSkillPaths(env, { ...options, resolveResourcePath: (path) => path })).paths, [
    alias,
  ]);
});

test("directory scope saves a case-distinct external Windows path as absolute", async () => {
  const cwd = "C:\\work\\Review";
  const candidate = "C:\\work\\review\\skill.md";
  const { env, store } = createEnvironment({
    files: { [cwd]: "", [candidate]: "", [`${cwd}\\skill.md`]: "" },
  });
  env.path = win32;
  env.resolvePath = (input, base) => win32.resolve(base, input);
  const result = await runSkillsCommand(env, ["add", candidate, "--directory"], { cwd, agentDir: "C:\\agent" });
  assert.equal(result.exitCode, 0, result.lines.join("\n"));
  assert.deepEqual(readStored(store, "C:\\agent\\directory-skills.json"), { [cwd]: { enabled: [candidate] } });
});

test("interactive active can remove a global variable path with spaces after its value changes", async () => {
  const config = "/agent/skills.json";
  const source = "$SKILLS/review now";
  const variablePath = "/first/review now";
  const variables = { SKILLS: "/first" };
  const { env, store } = createEnvironment({
    files: { [config]: JSON.stringify({ enabled: [source] }), [variablePath]: "" },
    variables,
  });
  env.path = posix;
  const options = { cwd: "/work", agentDir: "/agent", allowSession: true };
  const active = await runSkillsCommand(env, ["active"], options);
  const command = `/skills remove --global --stored-expanding -- ${source}`;
  assert.deepEqual(active.lines, ["Active skills:", `  global: ${source} (remove with: ${command})`]);
  variables.SKILLS = "/second";
  store.set(config, JSON.stringify({ enabled: [source, variablePath] }));
  const { context, calls } = createInteractiveContext(env);
  await handleSkillsInteractive(env, command, context);
  assert.deepEqual(calls.errors, []);
  assert.deepEqual(readStored(store, config).enabled, [variablePath]);
});

test("an in-checkout alias to a path with trailing whitespace stays checkout-relative", async () => {
  const cwd = "/work";
  const clone = "/clone";
  const alias = `${cwd}/review`;
  const target = `${cwd}/actual `;
  const { env, store } = createEnvironment({ files: { [alias]: "", [target]: "", [`${clone}/review`]: "" } });
  env.path = posix;
  env.fs.realpathSync = (path) => (path === alias ? target : path);
  withCheckouts(env, { [cwd]: cwd, [clone]: clone });
  const agentDir = "/agent";
  const added = await runSkillsCommand(env, ["add", "./review", "--repo"], { cwd, agentDir });
  assert.equal(added.exitCode, 0, added.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/repo-skills.json")["github.com:team/app"].enabled, ["./review"]);
  const load = (/** @type {boolean} */ trusted) =>
    resolveActiveSkillPaths(env, {
      cwd: clone,
      agentDir,
      settingsManager: { isProjectTrusted: () => trusted },
      resolveResourcePath: (path) => path,
    });
  assert.deepEqual((await load(false)).paths, []);
  assert.deepEqual((await load(true)).paths, [`${clone}/review`]);
});

test("a global expanding spelling with a literal twin uses an exact removal selector", async () => {
  const config = "/agent/skills.json";
  const source = "$SKILL";
  const literal = { source, literal: true };
  const { env, store } = createEnvironment({
    files: { [config]: JSON.stringify({ enabled: [source, literal, "/opt/one"] }), "/opt/one": "" },
    variables: { SKILL: "/opt/one" },
  });
  const options = { cwd: "/work", agentDir: "/agent" };
  const listing = await runSkillsCommand(env, ["active"], options);
  assert.ok(listing.lines.includes(exactCliRow("global", source)));
  const removed = await runSkillsCommand(env, ["remove", "--global", "--stored-expanding", "--", source], options);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, config).enabled, [literal, "/opt/one"]);
});

test("interactive directory removal keeps an alias with spaces tied to its stored spelling", async () => {
  const cwd = "/work";
  const config = "/agent/directory-skills.json";
  const alias = "/opt/front door";
  const original = "/opt/old target";
  const { env, store } = createEnvironment({
    files: {
      [cwd]: "",
      [alias]: "",
      [original]: "",
      [config]: JSON.stringify({ [cwd]: { enabled: [alias, original] } }),
    },
  });
  let target = original;
  env.fs.realpathSync = (path) => (path === alias ? target : path);
  const parse = env.resolvePath;
  env.resolvePath = (input, base, options) =>
    input.startsWith("file://") ? posixPathFromUrl(input) : parse(input, base, options);
  const { context, calls } = createInteractiveContext(env);
  await handleSkillsInteractive(env, "/skills active", context);
  const command = `/skills remove --directory --stored-expanding -- ${alias}`;
  assert.ok(calls.output[0]?.includes(`  directory: ${alias} (remove with: ${command})`));
  target = "/opt/new target";
  store.set(target, "");
  await handleSkillsInteractive(env, command, context);
  assert.deepEqual(calls.errors, []);
  assert.deepEqual(readStored(store, config)[cwd].enabled, [original]);
});

test("bare repo listings never print exact removal for a checkout-relative row beside a variable row", async () => {
  const cwd = "/bare";
  const repo = "git.example:team/app";
  const config = "/agent/repo-skills.json";
  const { env, store } = createEnvironment({
    bare: cwd,
    git: { "remote get-url origin": "https://git.example/team/app.git" },
    variables: { SKILL: "/opt/review" },
    files: { [config]: JSON.stringify({ [repo]: { enabled: ["./review", "$SKILL"] } }) },
  });
  const options = { cwd, agentDir: "/agent" };
  const active = await runSkillsCommand(env, ["active"], options);
  assert.deepEqual(active.lines, [
    "Active skills:",
    "  repo: ./review (requires a checkout with the same repository key)",
    exactCliRow("repo", "$SKILL"),
  ]);
  const removed = await runSkillsCommand(env, ["remove", "--repo", "--stored-expanding", "--", "$SKILL"], options);
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.deepEqual(readStored(store, config)[repo].enabled, ["./review"]);
});

test("a partial staging write removes the temporary file without renaming the config", async () => {
  const cwd = "/work";
  const config = "/agent/directory-skills.json";
  const before = JSON.stringify({ [cwd]: { enabled: ["./existing"] } });
  const { env, store, writes } = createEnvironment({
    files: { [cwd]: "", "/work/review": "", [config]: before },
  });
  env.path = posix;
  const write = env.fs.writeFileSync;
  env.fs.writeFileSync = (path, data) => {
    write(path, data.slice(0, 8));
    throw Object.assign(new Error("file too large"), { code: "EFBIG" });
  };
  const result = await runSkillsCommand(env, ["add", "./review", "--directory"], { cwd, agentDir: "/agent" });
  assert.equal(result.exitCode, 1);
  assert.match(firstLine(result), /file too large/);
  assert.equal(store.get(config), before);
  assert.equal(store.has(`${config}.4242.tmp`), false);
  assert.deepEqual(writes, []);
});

test("a failed temporary-file cleanup reports separately and preserves the update error", async () => {
  const cwd = "/work";
  const config = "/agent/directory-skills.json";
  const before = JSON.stringify({ [cwd]: { enabled: ["./existing"] } });
  const { env, store, reported } = createEnvironment({
    files: { [cwd]: "", "/work/review": "", [config]: before },
  });
  env.path = posix;
  env.fs.renameSync = () => {
    throw Object.assign(new Error("read-only file system"), { code: "EROFS" });
  };
  env.fs.rmSync = () => {
    throw Object.assign(new Error("cannot unlink temp file"), { code: "EROFS" });
  };
  const result = await runSkillsCommand(env, ["add", "./review", "--directory"], { cwd, agentDir: "/agent" });
  assert.equal(result.exitCode, 1);
  assert.match(firstLine(result), /read-only file system/);
  assert.equal(reported.length, 1);
  assert.match(reported[0] ?? "", /Could not remove temporary skill configuration file.*cannot unlink temp file/);
  assert.equal(store.get(config), before);
});

test("repo add aborts under the lock if the repository key changes during catalog resolution", async () => {
  const cwd = "/work/app";
  const config = "/agent/repo-skills.json";
  let originUrl = "https://github.com/team/alpha.git";
  /** @type {boolean[]} */
  const remoteHeldStates = [];
  const { env, store, writes, locks } = createEnvironment({
    files: { [cwd]: "", "/pkg/review": "" },
    catalog: ["review"],
  });
  env.path = posix;
  env.execFileSync = (_file, args) => {
    const command = args.slice(2).join(" ");
    if (command.startsWith("rev-parse --is-inside-git-dir")) {
      return `false\ntrue\n${cwd}/.git\n--max-count=0\n${cwd}\n${cwd}/.git\n--max-count=1\n${cwd}\n`;
    }
    if (command.endsWith("remote get-url -- origin")) {
      remoteHeldStates.push(locks.some((lock) => lock.held));
      return `${originUrl}\n`;
    }
    throw Object.assign(new Error("missing"), { status: 2, stderr: "error: No such remote 'upstream'\n" });
  };
  const resolvePackages = env.resolvePackageResources;
  env.resolvePackageResources = async (options) => {
    originUrl = "https://github.com/team/beta.git";
    return await resolvePackages(options);
  };
  const changed = await runSkillsCommand(env, ["add", "review", "--repo"], { cwd, agentDir: "/agent" });
  assert.equal(changed.exitCode, 1);
  assert.match(firstLine(changed), /Repository scope bucket changed while adding the skill; retry the command\./);
  assert.equal(store.has(config), false);
  assert.deepEqual(writes, []);
  assert.deepEqual(remoteHeldStates, [false, true]);

  // When the repository key stays stable across catalog resolution, the captured bucket is written normally.
  remoteHeldStates.length = 0;
  env.resolvePackageResources = resolvePackages;
  const stable = await runSkillsCommand(env, ["add", "review", "--repo"], { cwd, agentDir: "/agent" });
  assert.equal(stable.exitCode, 0, stable.lines.join("\n"));
  assert.deepEqual(remoteHeldStates, [false, true]);
  assert.deepEqual(readStored(store, config)["github.com:team/beta"].enabled, ["review"]);
});

test("checkout-keyed directory and repo adds reject subdirectory catalog names but keep checkout-root names", async () => {
  const root = "/work/app";
  const sub = "/work/app/sub";
  const plain = "/plain";
  const subSkillPath = `${sub}/.agents/skills/sub-only/SKILL.md`;
  const rootSkillPath = `${root}/.agents/skills/root-wide/SKILL.md`;
  const cwdPiSkillPath = `${sub}/.pi/skills/cwd-pi/SKILL.md`;
  const plainSkillPath = `${plain}/.agents/skills/plain-local/SKILL.md`;
  const projectPkgPath = `${sub}/pkg/local-pkg/SKILL.md`;
  const { env, store } = createEnvironment({
    files: {
      [root]: "",
      [sub]: "",
      [plain]: "",
      [subSkillPath]: "",
      [rootSkillPath]: "",
      [cwdPiSkillPath]: "",
      [plainSkillPath]: "",
      [projectPkgPath]: "",
    },
  });
  env.path = posix;
  withCheckouts(env, { [root]: root, [sub]: root });
  const originalExec = env.execFileSync;
  env.execFileSync = (file, args, options) => {
    if (args[1] === plain) throw nonRepositoryError();
    return originalExec(file, args, options);
  };
  env.loadSkillsFromDir = ({ dir }) => {
    if (dir === `${sub}/.agents/skills`)
      return { skills: [{ name: "sub-only", description: "", filePath: subSkillPath }] };
    if (dir === `${root}/.agents/skills`)
      return { skills: [{ name: "root-wide", description: "", filePath: rootSkillPath }] };
    if (dir === `${sub}/.pi/skills`) return { skills: [{ name: "cwd-pi", description: "", filePath: cwdPiSkillPath }] };
    if (dir === `${plain}/.agents/skills`)
      return { skills: [{ name: "plain-local", description: "", filePath: plainSkillPath }] };
    return { skills: [] };
  };
  env.resolvePackageResources = ({ cwd }) =>
    Promise.resolve({
      skills:
        cwd === sub
          ? [
              {
                enabled: true,
                path: projectPkgPath,
                metadata: { origin: "package", source: "local", scope: "project" },
              },
            ]
          : [],
    });
  withLocalSkills(env, { [projectPkgPath]: [{ name: "project-pkg", description: "", filePath: projectPkgPath }] });
  const trusted = { isProjectTrusted: () => true };

  // Subdirectory `.agents/skills`, `.pi/skills`, and project-scoped packages are rejected for both --directory and --repo.
  /** @type {readonly [string, string][]} */
  const cwdOnlyCases = [
    ["sub-only", subSkillPath],
    ["cwd-pi", cwdPiSkillPath],
    ["project-pkg", projectPkgPath],
  ];
  for (const [name, expectedPath] of cwdOnlyCases) {
    for (const scope of ["directory", "repo"]) {
      const rejected = await runSkillsCommand(env, ["add", name, `--${scope}`], {
        cwd: sub,
        agentDir: "/agent",
        settingsManager: trusted,
      });
      assert.equal(rejected.exitCode, 1);
      assert.match(firstLine(rejected), /only discoverable from this working directory/);
      assert.ok(firstLine(rejected).includes(expectedPath));
    }
  }
  assert.equal(store.has("/agent/directory-skills.json"), false);
  assert.equal(store.has("/agent/repo-skills.json"), false);

  // Checkout-root `.agents/skills` resolves from every cwd in the checkout and remains addable by name.
  for (const scope of ["directory", "repo"]) {
    const added = await runSkillsCommand(env, ["add", "root-wide", `--${scope}`], {
      cwd: sub,
      agentDir: "/agent",
      settingsManager: trusted,
    });
    assert.equal(added.exitCode, 0, added.lines.join("\n"));
  }
  assert.deepEqual(readStored(store, "/agent/directory-skills.json")[root].enabled, [
    { source: ".agents/skills/root-wide/SKILL.md", literal: true, projectCatalog: true, catalogName: "root-wide" },
  ]);
  assert.deepEqual(readStored(store, "/agent/repo-skills.json")["github.com:team/app"].enabled, ["root-wide"]);

  // Outside Git, a plain directory bucket belongs only to that directory, so its local catalog name is allowed.
  const plainAdded = await runSkillsCommand(env, ["add", "plain-local", "--directory"], {
    cwd: plain,
    agentDir: "/agent",
    settingsManager: trusted,
  });
  assert.equal(plainAdded.exitCode, 0, plainAdded.lines.join("\n"));
  assert.deepEqual(readStored(store, "/agent/directory-skills.json")[plain].enabled, ["plain-local"]);
});

test("a checkout-wide user catalog activation keeps its selected file across working directories", async () => {
  const root = "/work/app";
  const sub = `${root}/docs`;
  const agentDir = "/agent";
  const config = `${agentDir}/directory-skills.json`;
  const name = "fixture";
  const filePath = `${agentDir}/packages/fixture/SKILL.md`;
  const { env, store } = createEnvironment({ files: { [root]: "", [sub]: "", [filePath]: "" } });
  env.path = posix;
  env.fs.isDirectory = (path) => path === root || path === sub;
  withCheckouts(env, { [root]: root, [sub]: root });
  env.resolvePackageResources = () =>
    Promise.resolve({
      skills: [{ enabled: true, path: filePath, metadata: { origin: "package", source: "local", scope: "user" } }],
    });
  env.loadSkills = ({ skillPaths }) => ({
    skills: skillPaths.includes(filePath) && store.has(filePath) ? [{ name, description: "Fixture", filePath }] : [],
  });
  const added = await runSkillsCommand(env, ["add", name, "--directory"], { cwd: root, agentDir });
  assert.equal(added.exitCode, 0, added.lines.join("\n"));
  assert.deepEqual(readStored(store, config)[root].enabled, [{ source: name, userCatalogPath: filePath }]);
  assert.equal(repositoryRelativeSkillStatus(env, sub, agentDir), "absent", "user pins do not require project trust");

  // Reload and bare-name removal use the saved selection without consulting the live catalog.
  env.loadSkillsFromDir = () => assert.fail("unexpected catalog directory lookup");
  env.resolvePackageResources = () => assert.fail("unexpected package resolution");
  /** @param {string} cwd */
  const resolveFrom = (cwd) => resolveActiveSkillPaths(env, { cwd, agentDir, resolveResourcePath: (path) => path });
  for (const cwd of [root, sub]) {
    assert.deepEqual(await resolveFrom(cwd), { paths: [filePath], diagnostics: [] });
  }

  store.delete(filePath);
  const missing = await resolveFrom(sub);
  assert.deepEqual(missing.paths, []);
  assert.match(missing.diagnostics[0]?.message ?? "", /Active skill could not be resolved/u);
  assert.equal(missing.diagnostics[0]?.path, filePath);
  const removed = await runSkillsCommand(env, ["remove", name, "--directory"], { cwd: sub, agentDir });
  assert.equal(removed.exitCode, 0, removed.lines.join("\n"));
  assert.equal(readStored(store, config)[root], undefined);
});

test("repeated directory user-catalog add stays idempotent and rejects conflicting pins or legacy names", async () => {
  const root = "/work/app";
  const agentDir = "/agent";
  const config = `${agentDir}/directory-skills.json`;
  const firstFile = `${agentDir}/skills/old/review/SKILL.md`;
  const secondFile = `${agentDir}/skills/new/review/SKILL.md`;
  const { env, store, writes } = createEnvironment({ files: { [root]: "", [firstFile]: "" } });
  env.path = posix;
  env.fs.isDirectory = (path) => path === root;
  /** @type {Record<string, string>} */
  const roots = { [root]: root };
  withCheckouts(env, roots);
  let activeFile = firstFile;
  env.loadSkillsFromDir = ({ dir }) => ({
    skills:
      dir === `${agentDir}/skills` && store.has(activeFile)
        ? [{ name: "review", description: "User review", filePath: activeFile }]
        : [],
  });
  env.loadSkills = ({ skillPaths }) => ({
    skills:
      skillPaths.includes(activeFile) && store.has(activeFile)
        ? [{ name: "review", description: "User review", filePath: activeFile }]
        : [],
  });
  const options = { cwd: root, agentDir };
  const addReview = () => runSkillsCommand(env, ["add", "review", "--directory"], options);

  // Initial add pins the selected user-catalog file, and an identical repeat remains idempotent.
  assert.equal((await addReview()).exitCode, 0);
  const firstPin = { source: "review", userCatalogPath: firstFile };
  assert.deepEqual(readStored(store, config)[root].enabled, [firstPin]);
  assert.equal((await addReview()).exitCode, 0);
  assert.deepEqual(readStored(store, config)[root].enabled, [firstPin]);

  // Moving the user-catalog file must fail closed instead of reporting Enabled while keeping the missing pin.
  store.delete(firstFile);
  store.set(secondFile, "");
  activeFile = secondFile;
  const writesBeforeConflict = writes.length;
  const moved = await addReview();
  assert.equal(moved.exitCode, 1, moved.lines.join("\n"));
  assert.match(
    firstLine(moved),
    /user catalog pin for review is already active.*old\/review\/SKILL\.md.*remove it first/u,
  );
  assert.deepEqual(readStored(store, config)[root].enabled, [firstPin]);
  assert.equal(writes.length, writesBeforeConflict);

  // If the directory stops being a checkout, an unpinned bare add also conflicts with the saved user-catalog pin.
  delete roots[root];
  const unpinnedConflict = await addReview();
  assert.equal(unpinnedConflict.exitCode, 1, unpinnedConflict.lines.join("\n"));
  assert.match(
    firstLine(unpinnedConflict),
    /user catalog pin for review is already active.*old\/review\/SKILL\.md.*remove it first/u,
  );
  assert.deepEqual(readStored(store, config)[root].enabled, [firstPin]);
  assert.equal(writes.length, writesBeforeConflict);

  // Removing and re-adding inside the checkout pins the newly selected file and reloads it.
  roots[root] = root;
  assert.equal((await runSkillsCommand(env, ["remove", "review", "--directory"], options)).exitCode, 0);
  assert.equal((await addReview()).exitCode, 0);
  assert.deepEqual(readStored(store, config)[root].enabled, [{ source: "review", userCatalogPath: secondFile }]);
  assert.deepEqual(
    (await resolveActiveSkillPaths(env, { cwd: root, agentDir, resolveResourcePath: (path) => path })).paths,
    [secondFile],
  );

  // An existing legacy unpinned bare-name entry also reports a conflict instead of silently staying unpinned.
  store.set(config, JSON.stringify({ [root]: { enabled: ["review"] } }));
  const writesBeforeLegacyConflict = writes.length;
  const legacyConflict = await addReview();
  assert.equal(legacyConflict.exitCode, 1, legacyConflict.lines.join("\n"));
  assert.match(firstLine(legacyConflict), /Cannot pin user catalog skill review.*already active; remove it first/u);
  assert.deepEqual(readStored(store, config)[root].enabled, ["review"]);
  assert.equal(writes.length, writesBeforeLegacyConflict);
});

test("active prints a usable protected removal command for a flag-shaped directory catalog name", async () => {
  const cwd = "/work";
  const agentDir = "/agent";
  const config = `${agentDir}/directory-skills.json`;
  const skills = ["--review", "review"].map((name) => ({
    name,
    description: "Review skill",
    filePath: `${agentDir}/skills/${name}/SKILL.md`,
  }));
  const { env, store } = createEnvironment({
    files: { [cwd]: "", ...Object.fromEntries(skills.map(({ filePath }) => [filePath, ""])) },
    git: { "rev-parse --show-toplevel": cwd },
  });
  env.path = posix;
  env.loadSkillsFromDir = ({ dir }) => ({ skills: dir === `${agentDir}/skills` ? skills : [] });
  const options = { cwd, agentDir };
  const addFlagged = () => runSkillsCommand(env, ["add", "--directory", "--", "--review"], options);

  assert.equal((await addFlagged()).exitCode, 0);
  assert.equal((await runSkillsCommand(env, ["add", "review", "--directory"], options)).exitCode, 0);
  const removal = "remove --directory --stored-expanding -- --review";
  const active = await runSkillsCommand(env, ["active"], options);
  assert.ok(
    active.lines.includes(
      "  directory: --review (POSIX shell: pi skills remove --directory --stored-expanding -- '--review'; PowerShell: pi skills remove --directory --stored-expanding -- '--review')",
    ),
  );
  assert.ok(active.lines.includes("  directory: review"));
  assert.equal(
    (await runSkillsCommand(env, ["remove", "--directory", "--stored-expanding", "--", "--review"], options)).exitCode,
    0,
  );
  assert.deepEqual(readStored(store, config)[cwd].enabled, [
    { source: "review", userCatalogPath: skills[1]?.filePath },
  ]);

  assert.equal((await addFlagged()).exitCode, 0);
  const { context, calls } = createInteractiveContext(env);
  await handleSkillsInteractive(env, "/skills active", context);
  assert.ok(calls.output[0]?.includes(`  directory: --review (remove with: /skills ${removal})`));
  await handleSkillsInteractive(env, `/skills ${removal}`, context);
  assert.deepEqual(calls.warnings, []);
  assert.deepEqual(readStored(store, config)[cwd].enabled, [
    { source: "review", userCatalogPath: skills[1]?.filePath },
  ]);
});

test("active prints exact removal selectors for fixed directory and global aliases that now share a target", async () => {
  const cwd = "/work";
  const dirConfig = "/agent/directory-skills.json";
  const globalConfig = "/agent/skills.json";
  let frontTarget = "/work/other.md";
  let globalFrontTarget = "/outside/other.md";
  const { env, store } = createEnvironment({
    files: {
      [cwd]: "",
      "/work/front.md": "",
      "/work/back.md": "",
      "/work/other.md": "",
      "/work/solo.md": "",
      "/outside/front.md": "",
      "/outside/back.md": "",
      "/outside/other.md": "",
      "/outside/solo.md": "",
    },
  });
  env.path = posix;
  env.fs.realpathSync = (path) => {
    if (path === "/work/front.md") return frontTarget;
    if (path === "/outside/front.md") return globalFrontTarget;
    return path;
  };
  const options = { cwd, agentDir: "/agent" };
  for (const args of [
    ["add", "./front.md", "--directory"],
    ["add", "./back.md", "--directory"],
    ["add", "./solo.md", "--directory"],
    ["add", "/outside/front.md", "--global"],
    ["add", "/outside/back.md", "--global"],
    ["add", "/outside/solo.md", "--global"],
  ]) {
    const added = await runSkillsCommand(env, args, options);
    assert.equal(added.exitCode, 0, added.lines.join("\n"));
  }

  // Retarget both front aliases to their respective back files.
  frontTarget = "/work/back.md";
  globalFrontTarget = "/outside/back.md";

  const active = await runSkillsCommand(env, ["active"], options);
  assert.equal(active.exitCode, 0);
  assert.deepEqual(active.lines, [
    "Active skills:",
    exactCliRow("global", "/outside/front.md"),
    exactCliRow("global", "/outside/back.md"),
    "  global: /outside/solo.md",
    exactCliRow("directory", "./front.md"),
    exactCliRow("directory", "./back.md"),
    "  directory: /work/solo.md",
  ]);

  const removedDir = await runSkillsCommand(
    env,
    ["remove", "--directory", "--stored-expanding", "--", "./front.md"],
    options,
  );
  assert.equal(removedDir.exitCode, 0, removedDir.lines.join("\n"));
  assert.deepEqual(readStored(store, dirConfig)[cwd].enabled, ["./back.md", "./solo.md"]);

  const removedGlobal = await runSkillsCommand(
    env,
    ["remove", "--global", "--stored-expanding", "--", "/outside/front.md"],
    options,
  );
  assert.equal(removedGlobal.exitCode, 0, removedGlobal.lines.join("\n"));
  assert.deepEqual(readStored(store, globalConfig).enabled, ["/outside/back.md", "/outside/solo.md"]);
});

test("interactive global removal keeps an alias with spaces tied to its stored spelling while preserving plain URLs", async () => {
  const config = "/agent/skills.json";
  const alias = "/outside/team review";
  const other = "/outside/other";
  const plain = "/outside/plain review";
  let aliasTarget = "/outside/target-a";
  let otherTarget = "/outside/target-b";
  const { env, store } = createEnvironment({
    files: {
      [alias]: "",
      [other]: "",
      [plain]: "",
      "/outside/target-a": "",
      "/outside/target-b": "",
      [config]: JSON.stringify({ enabled: [alias, other, plain] }),
    },
  });
  env.path = posix;
  env.fs.realpathSync = (path) => (path === alias ? aliasTarget : path === other ? otherTarget : path);
  const parse = env.resolvePath;
  env.resolvePath = (input, base, options) =>
    input.startsWith("file://") ? posixPathFromUrl(input) : parse(input, base, options);
  const { context, calls } = createInteractiveContext(env);
  await handleSkillsInteractive(env, "/skills active", context);
  const command = `/skills remove --global --stored-expanding -- ${alias}`;
  assert.ok(calls.output[0]?.includes(`  global: ${alias} (remove with: ${command})`));
  assert.ok(calls.output[0]?.includes("  global: file:///outside/plain%20review"));
  [aliasTarget, otherTarget] = [otherTarget, aliasTarget];
  await handleSkillsInteractive(env, command, context);
  assert.deepEqual(calls.errors, []);
  assert.deepEqual(readStored(store, config).enabled, [other, plain]);
});

test("resolveActiveSkillPaths keeps surviving explicit operands raw so Pi normalizes them only once", async () => {
  const cwd = "/work";
  const dirWithSpace = "/tmp/review ";
  const symlink = "/tmp/review";
  const markdown = "/tmp/review.md";
  const aliasTxt = "/tmp/alias.txt";
  const { env } = createEnvironment({
    files: { [dirWithSpace]: "", [symlink]: "", [markdown]: "", [aliasTxt]: "" },
  });
  env.fs.isDirectory = (path) => path === dirWithSpace;
  env.fs.realpathSync = (path) => (path === symlink || path === aliasTxt ? markdown : path);
  const resolveResourcePath = (/** @type {string} */ input) =>
    input.startsWith("file://") ? posixPathFromUrl(input) : posix.resolve(cwd, input.trim());

  // A trailing-space file URL stays raw so mergePaths decodes it once without trimming it into /tmp/review.
  const kept = await resolveActiveSkillPaths(env, {
    cwd,
    agentDir: "/agent",
    noSkills: true,
    additionalSkillPaths: ["file:///tmp/review%20", "/tmp/review.md"],
    resolveResourcePath,
  });
  assert.deepEqual(kept, { paths: ["file:///tmp/review%20", "/tmp/review.md"], diagnostics: [] });

  // Competing non-Markdown explicit aliases are still filtered using their resolved targets while preserving raw spellings.
  const preferred = await resolveActiveSkillPaths(env, {
    cwd,
    agentDir: "/agent",
    noSkills: true,
    additionalSkillPaths: ["../tmp/alias.txt", "../tmp/review.md"],
    resolveResourcePath,
  });
  assert.deepEqual(preferred, { paths: ["../tmp/review.md"], diagnostics: [] });
});

test("directory add aborts under the lock if a plain directory becomes a Git checkout during catalog resolution", async () => {
  const cwd = "/work";
  const config = "/agent/directory-skills.json";
  const skillPath = `${cwd}/.pi/skills/review/SKILL.md`;
  let initializedGit = false;
  /** @type {boolean[]} */
  const probeHeldStates = [];
  const { env, store, writes, locks } = createEnvironment({
    files: { [cwd]: "", [skillPath]: "" },
  });
  env.path = posix;
  env.createSettingsManager = () => ({ isProjectTrusted: () => true });
  env.loadSkillsFromDir = ({ dir }) =>
    dir === `${cwd}/.pi/skills`
      ? { skills: [{ name: "review", description: "", filePath: skillPath }] }
      : { skills: [] };
  env.execFileSync = (_file, args) => {
    if (gitCommand(args) === "rev-parse --show-toplevel") {
      probeHeldStates.push(locks.some(({ held }) => held));
      if (initializedGit) return `${cwd}\n`;
      throw nonRepositoryError();
    }
    throw nonRepositoryError();
  };
  const resolvePackages = env.resolvePackageResources;
  env.resolvePackageResources = async (options) => {
    initializedGit = true;
    return await resolvePackages(options);
  };

  const changed = await runSkillsCommand(env, ["add", "review", "--directory"], { cwd, agentDir: "/agent" });
  assert.equal(changed.exitCode, 1);
  assert.match(firstLine(changed), /Directory scope base changed while adding the skill; retry the command\./);
  assert.equal(store.has(config), false);
  assert.deepEqual(writes, []);
  assert.equal(probeHeldStates.at(-1), true);

  // An unchanged plain directory still allows cwd-only catalog names.
  initializedGit = false;
  probeHeldStates.length = 0;
  env.resolvePackageResources = resolvePackages;
  const stable = await runSkillsCommand(env, ["add", "review", "--directory"], { cwd, agentDir: "/agent" });
  assert.equal(stable.exitCode, 0, stable.lines.join("\n"));
  assert.deepEqual(readStored(store, config)[cwd].enabled, ["review"]);
  assert.equal(probeHeldStates.at(-1), true);
});

test("active prints exact removal selectors for noncanonical directory and global aliases while keeping direct paths", async () => {
  const cwd = "/work";
  const dirConfig = "/agent/directory-skills.json";
  const globalConfig = "/agent/skills.json";
  let dirAliasTarget = "/work/first.md";
  let globalAliasTarget = "/outside/first.md";
  const { env, store } = createEnvironment({
    files: {
      [cwd]: "",
      "/work/a.md": "",
      "/work/b.md": "",
      "/work/first.md": "",
      "/outside/a.md": "",
      "/outside/b.md": "",
      "/outside/first.md": "",
    },
  });
  env.path = posix;
  env.fs.realpathSync = (path) => {
    if (path === "/work/a.md") return dirAliasTarget;
    if (path === "/outside/a.md") return globalAliasTarget;
    return path;
  };
  const options = { cwd, agentDir: "/agent" };
  for (const args of [
    ["add", "./a.md", "--directory"],
    ["add", "./b.md", "--directory"],
    ["add", "/outside/a.md", "--global"],
    ["add", "/outside/b.md", "--global"],
  ]) {
    const added = await runSkillsCommand(env, args, options);
    assert.equal(added.exitCode, 0, added.lines.join("\n"));
  }

  // Noncanonical aliases get exact stored selectors before any collision; direct paths keep ordinary operands.
  const activeBefore = await runSkillsCommand(env, ["active"], options);
  assert.deepEqual(activeBefore.lines, [
    "Active skills:",
    exactCliRow("global", "/outside/a.md"),
    "  global: /outside/b.md",
    exactCliRow("directory", "./a.md"),
    "  directory: /work/b.md",
  ]);

  // Retargeting `a.md` to `b.md` after listing still removes only `a.md` when using the listed selector.
  dirAliasTarget = "/work/b.md";
  globalAliasTarget = "/outside/b.md";

  const removedDir = await runSkillsCommand(
    env,
    ["remove", "--directory", "--stored-expanding", "--", "./a.md"],
    options,
  );
  assert.equal(removedDir.exitCode, 0, removedDir.lines.join("\n"));
  assert.deepEqual(readStored(store, dirConfig)[cwd].enabled, ["./b.md"]);

  const removedGlobal = await runSkillsCommand(
    env,
    ["remove", "--global", "--stored-expanding", "--", "/outside/a.md"],
    options,
  );
  assert.equal(removedGlobal.exitCode, 0, removedGlobal.lines.join("\n"));
  assert.deepEqual(readStored(store, globalConfig).enabled, ["/outside/b.md"]);
});

test("listed direct path operands preserve a later-retargeted alias while keeping single-match canonical fallback", async () => {
  const cwd = "/work";
  const dirConfig = "/agent/directory-skills.json";
  const globalConfig = "/agent/skills.json";
  let dirAliasTarget = "/work/other";
  let globalAliasTarget = "/outside/other.md";
  const { env, store } = createEnvironment({
    files: {
      [cwd]: "",
      "/work/review": "",
      "/work/alias": "",
      "/work/other": "",
      "/work/third": "",
      "/outside/review.md": "",
      "/outside/alias.md": "",
      "/outside/other.md": "",
      "/outside/third.md": "",
    },
  });
  env.path = posix;
  env.fs.isDirectory = (path) => ["/work", "/work/review", "/work/alias", "/work/other", "/work/third"].includes(path);
  env.fs.realpathSync = (path) => {
    if (path === "/work/alias") return dirAliasTarget;
    if (path === "/work/third") return "/work/review";
    if (path === "/outside/alias.md") return globalAliasTarget;
    if (path === "/outside/third.md") return "/outside/review.md";
    return path;
  };
  const options = { cwd, agentDir: "/agent" };
  for (const args of [
    ["add", "./review", "--directory"],
    ["add", "./alias", "--directory"],
    ["add", "/outside/review.md", "--global"],
    ["add", "/outside/alias.md", "--global"],
  ]) {
    const added = await runSkillsCommand(env, args, options);
    assert.equal(added.exitCode, 0, added.lines.join("\n"));
  }

  // At listing time, each direct entry receives an ordinary canonical path operand.
  const activeBefore = await runSkillsCommand(env, ["active"], options);
  assert.deepEqual(activeBefore.lines, [
    "Active skills:",
    "  global: /outside/review.md",
    exactCliRow("global", "/outside/alias.md"),
    "  directory: /work/review",
    exactCliRow("directory", "./alias"),
  ]);

  // Retarget both aliases onto the direct entries before invoking the listed operands.
  dirAliasTarget = "/work/review";
  globalAliasTarget = "/outside/review.md";

  // An unrelated third alias that matches neither stored spelling fails rather than deleting both entries.
  const ambiguousDir = await runSkillsCommand(env, ["remove", "./third", "--directory"], options);
  assert.equal(ambiguousDir.exitCode, 1);
  assert.match(firstLine(ambiguousDir), /matches multiple active skills/);
  assert.deepEqual(readStored(store, dirConfig)[cwd].enabled, ["./review", "./alias"]);

  const ambiguousGlobal = await runSkillsCommand(env, ["remove", "/outside/third.md", "--global"], options);
  assert.equal(ambiguousGlobal.exitCode, 1);
  assert.match(firstLine(ambiguousGlobal), /matches multiple active skills/);
  assert.deepEqual(readStored(store, globalConfig).enabled, ["/outside/review.md", "/outside/alias.md"]);

  // Using the listed direct path operand removes only the direct entry and keeps the retargeted alias.
  const removedDir = await runSkillsCommand(env, ["remove", "/work/review", "--directory"], options);
  assert.equal(removedDir.exitCode, 0, removedDir.lines.join("\n"));
  assert.deepEqual(readStored(store, dirConfig)[cwd].enabled, ["./alias"]);

  const removedGlobal = await runSkillsCommand(env, ["remove", "/outside/review.md", "--global"], options);
  assert.equal(removedGlobal.exitCode, 0, removedGlobal.lines.join("\n"));
  assert.deepEqual(readStored(store, globalConfig).enabled, ["/outside/alias.md"]);

  // Once only one entry matches, canonical fallback still removes the remaining alias.
  const removedRemainingDir = await runSkillsCommand(env, ["remove", "/work/review", "--directory"], options);
  assert.equal(removedRemainingDir.exitCode, 0, removedRemainingDir.lines.join("\n"));
  assert.equal(readStored(store, dirConfig)[cwd], undefined);

  const removedRemainingGlobal = await runSkillsCommand(env, ["remove", "/outside/review.md", "--global"], options);
  assert.equal(removedRemainingGlobal.exitCode, 0, removedRemainingGlobal.lines.join("\n"));
  assert.deepEqual(readStored(store, globalConfig).enabled, []);
});

test("directory catalog pins stay distinct from explicit path activations and remove independently", async () => {
  const root = "/work";
  const config = "/agent/directory-skills.json";
  const plainFile = `${root}/.agents/skills/review/SKILL.md`;
  const dollarFile = `${root}/.agents/skills/$TAG/SKILL.md`;
  let trusted = true;
  const setup = () => {
    const { env, store } = createEnvironment({
      files: { [root]: "", [plainFile]: "", [dollarFile]: "" },
      git: { "rev-parse --show-toplevel": root, "remote get-url origin": "https://github.com/team/app.git" },
    });
    env.path = posix;
    env.createSettingsManager = () => ({ isProjectTrusted: () => trusted });
    const tagged = { name: "tagged", description: "", filePath: dollarFile };
    withLocalSkills(env, { [dollarFile]: [tagged] });
    env.loadSkillsFromDir = ({ dir }) => ({
      skills:
        dir === `${root}/.agents/skills` ? [{ name: "review", description: "", filePath: plainFile }, tagged] : [],
    });
    return { env, store };
  };
  const options = { cwd: root, agentDir: "/agent" };

  // Both insertion orders retain both records while repeated adds within each class stay idempotent.
  for (const order of [
    ["review", "./.agents/skills/review/SKILL.md"],
    ["./.agents/skills/review/SKILL.md", "review"],
  ]) {
    trusted = true;
    const { env, store } = setup();
    for (const source of [...order, ...order]) {
      const added = await runSkillsCommand(env, ["add", source, "--directory"], options);
      assert.equal(added.exitCode, 0, added.lines.join("\n"));
    }
    const saved = readStored(store, config)[root].enabled;
    assert.equal(saved.length, 2);
    const catalogEntry = {
      source: ".agents/skills/review/SKILL.md",
      literal: true,
      projectCatalog: true,
      catalogName: "review",
    };
    const explicitEntry = ".agents/skills/review/SKILL.md";
    assert.deepEqual(saved, order[0] === "review" ? [catalogEntry, explicitEntry] : [explicitEntry, catalogEntry]);

    // Revoking trust skips only the catalog pin; the explicit path activation still loads.
    trusted = false;
    const untrustedLoad = await resolveActiveSkillPaths(env, { ...options, resolveResourcePath: (path) => path });
    assert.deepEqual(untrustedLoad.paths, [plainFile]);
    assert.equal(untrustedLoad.diagnostics.length, 1);
    assert.match(untrustedLoad.diagnostics[0]?.message ?? "", /Directory catalog skill requires project trust/);

    // Active prints distinct exact selectors, while ordinary path removal refuses to delete both classes.
    const active = await runSkillsCommand(env, ["active"], options);
    assert.equal(active.exitCode, 0, active.lines.join("\n"));
    assert.ok(
      active.lines.some((line) =>
        line.includes("--directory --stored-catalog=review -- '.agents/skills/review/SKILL.md'"),
      ),
      active.lines.join("\n"),
    );
    assert.ok(
      active.lines.some((line) => line.includes("--directory --stored-expanding -- '.agents/skills/review/SKILL.md'")),
      active.lines.join("\n"),
    );
    for (const operand of [".agents/skills/review/SKILL.md", "./.agents/skills/review/SKILL.md", plainFile]) {
      const ambiguous = await runSkillsCommand(env, ["remove", operand, "--directory"], options);
      assert.equal(ambiguous.exitCode, 1);
      assert.match(firstLine(ambiguous), /matches both a directory catalog skill and an explicit path/);
    }

    // Exact selectors remove each record independently.
    const removeCatalog = await runSkillsCommand(
      env,
      ["remove", "--directory", "--stored-catalog", "--", ".agents/skills/review/SKILL.md"],
      options,
    );
    assert.equal(removeCatalog.exitCode, 0, removeCatalog.lines.join("\n"));
    assert.deepEqual(readStored(store, config)[root].enabled, [explicitEntry]);

    const removeExplicit = await runSkillsCommand(
      env,
      ["remove", "--directory", "--stored-expanding", "--", ".agents/skills/review/SKILL.md"],
      options,
    );
    assert.equal(removeExplicit.exitCode, 0, removeExplicit.lines.join("\n"));
    assert.equal(readStored(store, config)[root], undefined);
  }

  // Literal dollar paths also stay distinct between catalog pins and explicit paths.
  trusted = true;
  const { env, store } = setup();
  assert.equal((await runSkillsCommand(env, ["add", "tagged", "--directory"], options)).exitCode, 0);
  assert.equal(
    (await runSkillsCommand(env, ["add", "./.agents/skills/$TAG/SKILL.md", "--directory"], options)).exitCode,
    0,
  );
  assert.deepEqual(readStored(store, config)[root].enabled, [
    { source: ".agents/skills/$TAG/SKILL.md", literal: true, projectCatalog: true, catalogName: "tagged" },
    { source: ".agents/skills/$TAG/SKILL.md", literal: true },
  ]);
  const dollarActive = await runSkillsCommand(env, ["active"], options);
  assert.ok(
    dollarActive.lines.some((line) =>
      line.includes("--directory --stored-catalog=tagged -- '.agents/skills/$TAG/SKILL.md'"),
    ),
    dollarActive.lines.join("\n"),
  );
  assert.ok(
    dollarActive.lines.some((line) => line.includes("--directory --stored-literal -- '.agents/skills/$TAG/SKILL.md'")),
    dollarActive.lines.join("\n"),
  );
  const removeExplicitLiteral = await runSkillsCommand(
    env,
    ["remove", "--directory", "--stored-literal", "--", ".agents/skills/$TAG/SKILL.md"],
    options,
  );
  assert.equal(removeExplicitLiteral.exitCode, 0, removeExplicitLiteral.lines.join("\n"));
  assert.deepEqual(readStored(store, config)[root].enabled, [
    { source: ".agents/skills/$TAG/SKILL.md", literal: true, projectCatalog: true, catalogName: "tagged" },
  ]);
  const removeCatalogLiteral = await runSkillsCommand(
    env,
    ["remove", "--directory", "--stored-catalog", "--", ".agents/skills/$TAG/SKILL.md"],
    options,
  );
  assert.equal(removeCatalogLiteral.exitCode, 0, removeCatalogLiteral.lines.join("\n"));
  assert.equal(readStored(store, config)[root], undefined);

  // `--stored-catalog` is rejected outside directory scope.
  for (const flag of ["--global", "--repo"]) {
    const rejected = await runSkillsCommand(env, ["remove", flag, "--stored-catalog", "--", "x"], options);
    assert.equal(rejected.exitCode, 1);
    assert.match(firstLine(rejected), /^Usage:/);
  }
});

test("reload skips a checkout catalog pin that now names a directory but keeps explicit directory entries", async () => {
  const cwd = "/work";
  const agentDir = "/agent";
  const source = ".agents/skills/review.md";
  const filePath = `${cwd}/${source}`;
  const config = `${agentDir}/directory-skills.json`;
  const pin = { source, literal: true, projectCatalog: true, catalogName: "review" };
  const { env, store } = createEnvironment({
    files: { [cwd]: "", [filePath]: "", [config]: JSON.stringify({ [cwd]: { enabled: [pin] } }) },
    git: { "rev-parse --show-toplevel": cwd },
  });
  env.path = posix;
  let isDirectory = false;
  env.fs.isDirectory = (path) => path === cwd || (path === filePath && isDirectory);
  env.resolvePackageResources = () => assert.fail("a saved pin should not look up a catalog winner");
  const reload = () =>
    resolveActiveSkillPaths(env, {
      cwd,
      agentDir,
      resolveResourcePath: (path) => path,
      settingsManager: { isProjectTrusted: () => true },
    });

  assert.deepEqual(await reload(), { paths: [filePath], diagnostics: [] });
  isDirectory = true;
  const changed = await reload();
  assert.deepEqual(changed.paths, []);
  assert.equal(changed.diagnostics[0]?.path, source);
  assert.match(changed.diagnostics[0]?.message ?? "", /Active skill could not be resolved/u);

  store.set(config, JSON.stringify({ [cwd]: { enabled: [pin, source] } }));
  assert.deepEqual(await reload(), { paths: [filePath], diagnostics: changed.diagnostics });
});

test("pinned directory catalog skills remain removable by activation name without touching same-named paths or resolving the catalog", async () => {
  const root = "/work";
  const sub = `${root}/nested`;
  const config = "/agent/directory-skills.json";
  const catalogFile = `${root}/.agents/skills/review/SKILL.md`;
  const localDir = `${root}/review`;
  let trusted = true;
  let catalogReads = 0;
  let packageResolves = 0;
  const { env, store } = createEnvironment({
    files: { [root]: "", [sub]: "", [catalogFile]: "", [localDir]: "" },
    git: { "rev-parse --show-toplevel": root, "remote get-url origin": "https://github.com/team/app.git" },
  });
  env.path = posix;
  env.fs.isDirectory = (path) => [root, sub, localDir].includes(path);
  env.createSettingsManager = () => ({ isProjectTrusted: () => trusted });
  env.loadSkillsFromDir = ({ dir }) => {
    catalogReads += 1;
    return dir === `${root}/.agents/skills`
      ? { skills: [{ name: "review", description: "", filePath: catalogFile }] }
      : { skills: [] };
  };
  const resolvePackages = env.resolvePackageResources;
  env.resolvePackageResources = async (args) => {
    packageResolves += 1;
    return await resolvePackages(args);
  };
  const options = { cwd: root, agentDir: "/agent" };

  assert.equal((await runSkillsCommand(env, ["add", "review", "--directory"], options)).exitCode, 0);
  assert.equal((await runSkillsCommand(env, ["add", "./review", "--directory"], options)).exitCode, 0);
  const pinned = {
    source: ".agents/skills/review/SKILL.md",
    literal: true,
    projectCatalog: true,
    catalogName: "review",
  };
  assert.deepEqual(readStored(store, config)[root].enabled, [pinned, "./review"]);

  // Bare-name removal matches the saved catalogName before the cwd path fallback and never consults the catalog.
  catalogReads = 0;
  packageResolves = 0;
  const removedCatalog = await runSkillsCommand(env, ["remove", "review", "--directory"], options);
  assert.equal(removedCatalog.exitCode, 0, removedCatalog.lines.join("\n"));
  assert.equal(catalogReads, 0);
  assert.equal(packageResolves, 0);
  assert.deepEqual(readStored(store, config)[root].enabled, ["./review"]);

  // Re-add the catalog pin, then remove the explicit path with `./review`; the catalog pin stays enabled.
  assert.equal((await runSkillsCommand(env, ["add", "review", "--directory"], options)).exitCode, 0);
  const removedPath = await runSkillsCommand(env, ["remove", "./review", "--directory"], options);
  assert.equal(removedPath.exitCode, 0, removedPath.lines.join("\n"));
  assert.deepEqual(readStored(store, config)[root].enabled, [pinned]);

  // Deleting the catalog file and revoking trust still leaves the pin removable by bare name from any subdirectory.
  store.delete(catalogFile);
  trusted = false;
  catalogReads = 0;
  packageResolves = 0;
  const removedDeleted = await runSkillsCommand(env, ["remove", "review", "--directory"], {
    cwd: sub,
    agentDir: "/agent",
  });
  assert.equal(removedDeleted.exitCode, 0, removedDeleted.lines.join("\n"));
  assert.equal(catalogReads, 0);
  assert.equal(packageResolves, 0);
  assert.equal(readStored(store, config)[root], undefined);
});

test("trust status includes directory catalog pins while keeping explicit directory paths unaffected", () => {
  const root = "/work";
  const sub = `${root}/nested`;
  const config = "/agent/directory-skills.json";
  const pin = {
    source: ".agents/skills/review/SKILL.md",
    literal: true,
    projectCatalog: true,
    catalogName: "review",
  };
  const { env, store } = createEnvironment({
    files: { [root]: "", [sub]: "", [config]: JSON.stringify({ [root]: { enabled: [pin] } }) },
  });
  withCheckouts(env, { [root]: root, [sub]: root, "/other": "/other" });

  // A directory catalog pin counts as trust-requiring from both the checkout root and subdirectories.
  assert.equal(repositoryRelativeSkillStatus(env, root, "/agent"), "present");
  assert.equal(repositoryRelativeSkillStatus(env, root, "/agent", "potential"), "present");
  assert.equal(repositoryRelativeSkillStatus(env, sub, "/agent"), "present");
  assert.equal(repositoryRelativeSkillStatus(env, sub, "/agent", "potential"), "present");

  // Another checkout without pins is unaffected.
  assert.equal(repositoryRelativeSkillStatus(env, "/other", "/agent"), "absent");
  assert.equal(repositoryRelativeSkillStatus(env, "/other", "/agent", "potential"), "absent");

  // Explicit path activations in directory scope are not trust-gated.
  store.set(config, JSON.stringify({ [root]: { enabled: ["./local-skill", "/opt/alpha"] } }));
  assert.equal(repositoryRelativeSkillStatus(env, root, "/agent"), "absent");
  assert.equal(repositoryRelativeSkillStatus(env, root, "/agent", "potential"), "absent");

  // Failed checkout discovery while pins exist is inconclusive rather than confirmed absent.
  store.set(config, JSON.stringify({ [root]: { enabled: [pin] } }));
  const git = env.execFileSync;
  env.execFileSync = (file, args, options) => {
    if (gitCommand(args).startsWith("rev-parse"))
      throw Object.assign(new Error("Git timed out"), { code: "ETIMEDOUT" });
    return git(file, args, options);
  };
  assert.equal(repositoryRelativeSkillStatus(env, root, "/agent"), "unknown");
  assert.equal(repositoryRelativeSkillStatus(env, root, "/agent", "potential"), "unknown");
  env.execFileSync = git;

  // Unparseable directory configuration is inconclusive even if repo-skills.json is absent or present.
  store.set(config, "{");
  assert.equal(repositoryRelativeSkillStatus(env, root, "/agent"), "unknown");
  assert.equal(repositoryRelativeSkillStatus(env, root, "/agent", "potential"), "unknown");
});

test("directory catalogName matches bare-name removal without masking a conflicting catalog add", async () => {
  const root = "/work";
  const config = "/agent/directory-skills.json";
  const checkoutSkill = `${root}/.agents/skills/review/SKILL.md`;
  const userSkill = "/agent/skills/review/SKILL.md";
  let userCatalogHasReview = false;
  const { env, store } = createEnvironment({
    files: { [root]: "", [checkoutSkill]: "", [userSkill]: "" },
    git: { "rev-parse --show-toplevel": root, "remote get-url origin": "https://github.com/team/app.git" },
  });
  env.path = posix;
  env.fs.isDirectory = (path) => path === root;
  env.createSettingsManager = () => ({ isProjectTrusted: () => true });
  env.loadSkillsFromDir = ({ dir }) => {
    if (dir === "/agent/skills" && userCatalogHasReview) {
      return { skills: [{ name: "review", description: "User review", filePath: userSkill }] };
    }
    if (dir === `${root}/.agents/skills`) {
      return { skills: [{ name: "review", description: "Checkout review", filePath: checkoutSkill }] };
    }
    return { skills: [] };
  };
  const options = { cwd: root, agentDir: "/agent" };

  assert.equal((await runSkillsCommand(env, ["add", "review", "--directory"], options)).exitCode, 0);
  const pinned = {
    source: ".agents/skills/review/SKILL.md",
    literal: true,
    projectCatalog: true,
    catalogName: "review",
  };
  assert.deepEqual(readStored(store, config)[root].enabled, [pinned]);
  // Re-adding the same checkout pin stays idempotent.
  assert.equal((await runSkillsCommand(env, ["add", "review", "--directory"], options)).exitCode, 0);

  // Adding a higher-priority user catalog skill of the same name must not silently succeed against the checkout pin.
  userCatalogHasReview = true;
  const conflict = await runSkillsCommand(env, ["add", "review", "--directory"], options);
  assert.equal(conflict.exitCode, 1, conflict.lines.join("\n"));
  assert.match(firstLine(conflict), /checkout catalog pin for review is already active/u);
  assert.deepEqual(readStored(store, config)[root].enabled, [pinned]);

  // Removing by bare name still uses catalogName, after which adding saves the user catalog entry.
  assert.equal((await runSkillsCommand(env, ["remove", "review", "--directory"], options)).exitCode, 0);
  assert.equal(readStored(store, config)[root], undefined);
  assert.equal((await runSkillsCommand(env, ["add", "review", "--directory"], options)).exitCode, 0);
  const userPin = { source: "review", userCatalogPath: userSkill };
  assert.deepEqual(readStored(store, config)[root].enabled, [userPin]);
  assert.deepEqual(
    (
      await resolveActiveSkillPaths(env, {
        ...options,
        settingsManager: { isProjectTrusted: () => true },
        resolveResourcePath: (path) => path,
      })
    ).paths,
    [userSkill],
  );

  // Conversely, when the user selection is active, adding a checkout pin of the same name reports a conflict.
  userCatalogHasReview = false;
  const reverseConflict = await runSkillsCommand(env, ["add", "review", "--directory"], options);
  assert.equal(reverseConflict.exitCode, 1, reverseConflict.lines.join("\n"));
  assert.match(firstLine(reverseConflict), /catalog skill review is already active/u);
  assert.deepEqual(readStored(store, config)[root].enabled, [userPin]);
});

test("bare-name removal preserves directory pins when a moved catalog skill was pinned twice", async () => {
  const root = "/work";
  const config = "/agent/directory-skills.json";
  const first = ".agents/skills/old/review/SKILL.md";
  const second = ".agents/skills/new/review/SKILL.md";
  const { env, store, writes } = createEnvironment({
    files: { [root]: "", [`${root}/${first}`]: "" },
    git: { "rev-parse --show-toplevel": root },
  });
  env.path = posix;
  env.fs.isDirectory = (path) => path === root;
  env.createSettingsManager = () => ({ isProjectTrusted: () => true });
  let current = first;
  env.loadSkillsFromDir = ({ dir }) => ({
    skills:
      dir === `${root}/.agents/skills` ? [{ name: "review", description: "", filePath: `${root}/${current}` }] : [],
  });
  const options = { cwd: root, agentDir: "/agent" };
  const add = () => runSkillsCommand(env, ["add", "review", "--directory"], options);
  const removeByName = () => runSkillsCommand(env, ["remove", "review", "--directory"], options);

  assert.equal((await add()).exitCode, 0);
  store.delete(`${root}/${first}`);
  store.set(`${root}/${second}`, "");
  current = second;
  assert.equal((await add()).exitCode, 0);
  const pins = [first, second].map((source) => ({
    source,
    literal: true,
    projectCatalog: true,
    catalogName: "review",
  }));
  assert.deepEqual(readStored(store, config)[root].enabled, pins);

  const before = store.get(config);
  const writeCount = writes.length;
  const ambiguous = await removeByName();
  assert.equal(ambiguous.exitCode, 1);
  assert.match(firstLine(ambiguous), /matches multiple directory catalog pins.*exact stored selector/u);
  assert.equal(store.get(config), before);
  assert.equal(writes.length, writeCount);

  const active = await runSkillsCommand(env, ["active"], options);
  for (const source of [first, second]) {
    assert.ok(active.lines.includes(exactCliRow("directory", source, "catalog=review")), active.lines.join("\n"));
  }
  const selected = await runSkillsCommand(
    env,
    ["remove", "--directory", "--stored-catalog=review", "--", first],
    options,
  );
  assert.equal(selected.exitCode, 0, selected.lines.join("\n"));
  assert.deepEqual(readStored(store, config)[root].enabled, pins.slice(1));
  assert.equal((await removeByName()).exitCode, 0);
  assert.equal(readStored(store, config)[root], undefined);
});

test("exact catalog pin removal includes catalogName and rejects ambiguous path-only removal", async () => {
  const root = "/work";
  const config = "/agent/directory-skills.json";
  for (const relativeSkillPath of [".agents/skills/$team/SKILL.md", ".agents/skills/shared/SKILL.md"]) {
    const skillFile = `${root}/${relativeSkillPath}`;
    const skill = { name: "alpha", description: "", filePath: skillFile };
    const { env, store } = createEnvironment({
      files: { [root]: "", [skillFile]: "" },
      git: { "rev-parse --show-toplevel": root, "remote get-url origin": "https://github.com/team/app.git" },
    });
    env.path = posix;
    env.fs.isDirectory = (path) => path === root;
    env.createSettingsManager = () => ({ isProjectTrusted: () => true });
    env.loadSkillsFromDir = ({ dir }) => ({ skills: dir === `${root}/.agents/skills` ? [skill] : [] });
    withLocalSkills(env, { [skillFile]: [skill] });
    const options = { cwd: root, agentDir: "/agent" };

    // Add the same checkout file twice under different frontmatter names.
    assert.equal((await runSkillsCommand(env, ["add", "alpha", "--directory"], options)).exitCode, 0);
    skill.name = "beta";
    assert.equal((await runSkillsCommand(env, ["add", "beta", "--directory"], options)).exitCode, 0);
    const alphaPin = { source: relativeSkillPath, literal: true, projectCatalog: true, catalogName: "alpha" };
    const betaPin = { source: relativeSkillPath, literal: true, projectCatalog: true, catalogName: "beta" };
    assert.deepEqual(readStored(store, config)[root].enabled, [alphaPin, betaPin]);

    // `active` displays distinct exact selectors including each pin's catalogName on both CLI and interactive surfaces.
    const cliActive = await runSkillsCommand(env, ["active"], options);
    assert.equal(cliActive.exitCode, 0, cliActive.lines.join("\n"));
    assert.ok(
      cliActive.lines.some((line) => line.includes(`--directory --stored-catalog=alpha -- '${relativeSkillPath}'`)),
      cliActive.lines.join("\n"),
    );
    assert.ok(
      cliActive.lines.some((line) => line.includes(`--directory --stored-catalog=beta -- '${relativeSkillPath}'`)),
      cliActive.lines.join("\n"),
    );
    const interactiveActive = await runSkillsCommand(env, ["active"], { ...options, allowSession: true });
    assert.ok(
      interactiveActive.lines.some((line) =>
        line.includes(`/skills remove --directory --stored-catalog=alpha -- ${relativeSkillPath}`),
      ),
      interactiveActive.lines.join("\n"),
    );
    assert.ok(
      interactiveActive.lines.some((line) =>
        line.includes(`/skills remove --directory --stored-catalog=beta -- ${relativeSkillPath}`),
      ),
      interactiveActive.lines.join("\n"),
    );

    // Path-only `--stored-catalog` and ordinary path removal reject while multiple pins share the path.
    const ambiguousCalls = [
      ["remove", "--directory", "--stored-catalog", "--", relativeSkillPath],
      ["remove", relativeSkillPath, "--directory"],
      ...(relativeSkillPath.includes("$") ? [] : [["remove", skillFile, "--directory"]]),
    ];
    for (const args of ambiguousCalls) {
      const ambiguous = await runSkillsCommand(env, args, options);
      assert.equal(ambiguous.exitCode, 1, `${args.join(" ")}: ${ambiguous.lines.join("\n")}`);
      assert.match(firstLine(ambiguous), /matches multiple directory catalog pins/u);
      assert.deepEqual(readStored(store, config)[root].enabled, [alphaPin, betaPin]);
    }

    // Named exact selector removes only the listed pin (verified via interactive parser as well).
    /** @type {string[]} */
    const interactiveOut = [];
    await handleSkillsInteractive(env, `/skills remove --directory --stored-catalog=alpha -- ${relativeSkillPath}`, {
      cwd: root,
      agentDir: "/agent",
      settingsManager: { isProjectTrusted: () => true },
      additionalSkillPaths: [],
      resolveResourcePath: (path) => path,
      isBusy: () => false,
      reload: () => Promise.resolve(),
      showWarning: (message) => assert.fail(message),
      showError: (message) => assert.fail(message),
      showOutput: (message) => interactiveOut.push(message),
    });
    assert.equal(interactiveOut.length, 1);
    assert.deepEqual(readStored(store, config)[root].enabled, [betaPin]);

    // Once only one pin remains at the path, the path-only selector removes it cleanly.
    const remaining = await runSkillsCommand(
      env,
      ["remove", "--directory", "--stored-catalog", "--", relativeSkillPath],
      options,
    );
    assert.equal(remaining.exitCode, 0, remaining.lines.join("\n"));
    assert.equal(readStored(store, config)[root], undefined);

    // Invalid `--stored-catalog=` syntax and non-directory usage are rejected.
    for (const bad of [
      ["remove", "--directory", "--stored-catalog=", "--", relativeSkillPath],
      ["remove", "--directory", "--stored-catalog=./path", "--", relativeSkillPath],
      ["remove", "--repo", "--stored-catalog=alpha", "--", relativeSkillPath],
      ["remove", "--global", "--stored-catalog=alpha", "--", relativeSkillPath],
    ]) {
      const rejected = await runSkillsCommand(env, bad, options);
      assert.equal(rejected.exitCode, 1);
      assert.match(firstLine(rejected), /^Usage:/u);
    }
  }
});

for (const persistent of [false, true]) {
  test(`strict directory discovery failure retries one checkout probe for repository scope: ${persistent ? "persistent" : "transient"}`, async () => {
    const root = "/work";
    const repoSkill = `${root}/.pi/skills/repo-skill/SKILL.md`;
    const anchoredSkill = "/shared/anchored-skill";
    const otherSkill = "/other/skill/SKILL.md";
    const { env } = createEnvironment({
      files: {
        [root]: "",
        [`${root}/.pi/skills/repo-skill`]: "",
        [repoSkill]: "---\nname: repo-skill\n---\n",
        [anchoredSkill]: "",
        [otherSkill]: "---\nname: other-skill\n---\n",
        "/agent/repo-skills.json": JSON.stringify({
          "github.com:team/app": { enabled: [".pi/skills/repo-skill", anchoredSkill] },
        }),
        "/agent/directory-skills.json": JSON.stringify({ "/other": { enabled: [otherSkill] } }),
      },
    });
    withCheckouts(env, { [root]: root, "/other": "/other" });

    const originalExec = env.execFileSync;
    /** @type {string[][]} */
    const calls = [];
    let probes = 0;
    env.execFileSync = (file, args, options) => {
      calls.push(args);
      if (args.includes("--absolute-git-dir")) {
        probes += 1;
        if (persistent || probes === 1) throw Object.assign(new Error("Git timed out"), { code: "ETIMEDOUT" });
      }
      return originalExec(file, args, options);
    };

    const active = await resolveActiveSkillPaths(env, {
      cwd: root,
      agentDir: "/agent",
      settingsManager: { isProjectTrusted: () => true },
      additionalSkillPaths: [],
      resolveResourcePath: (path) => path,
    });

    assert.equal(probes, 2, "one strict probe and one best-effort retry");
    // The root must come from the probe that also reports its Git directory, never from a root-only lookup.
    assert.ok(
      calls.every((args) => args.slice(2).join(" ") !== "rev-parse --show-toplevel"),
      "no root-only fallback probe",
    );
    assert.match(active.diagnostics[0]?.message ?? "", /^Ignoring directory skills:/u);
    if (persistent) {
      // Without a root, remotes come from cwd: anchored entries stay active, checkout-relative ones cannot resolve.
      assert.equal(active.diagnostics.length, 2, JSON.stringify(active.diagnostics));
      assert.equal(active.diagnostics[1]?.path, ".pi/skills/repo-skill");
      assert.deepEqual(active.paths, [anchoredSkill]);
    } else {
      assert.equal(active.diagnostics.length, 1, JSON.stringify(active.diagnostics));
      assert.deepEqual(active.paths, [`${root}/.pi/skills/repo-skill`, anchoredSkill]);
    }
  });
}

test("active prints protected removal commands for flag-shaped global paths and exact selectors for flag-shaped user pins", async () => {
  const root = "/work";
  const dirConfig = "/agent/directory-skills.json";
  const globalConfig = "/agent/skills.json";
  const userPinSkill = "/agent/skills/--review/SKILL.md";
  const localFlagSkill = `${root}/--review`;
  const globalFlagPath = "--local/review.md";
  const { env, store } = createEnvironment({
    files: {
      [root]: "",
      [userPinSkill]: "---\nname: --review\n---\n",
      [localFlagSkill]: "",
      [`${localFlagSkill}/SKILL.md`]: "---\nname: --review\n---\n",
      [globalConfig]: JSON.stringify({ enabled: [globalFlagPath] }),
      [dirConfig]: JSON.stringify({
        [root]: {
          enabled: [{ source: "--review", userCatalogPath: userPinSkill }, "./--review"],
        },
      }),
    },
  });
  const options = { cwd: root, agentDir: "/agent" };

  const active = await runSkillsCommand(env, ["active"], options);
  assert.equal(active.exitCode, 0, active.lines.join("\n"));
  assert.ok(
    active.lines.some((line) => line.includes("pi skills remove --global -- '--local/review.md'")),
    active.lines.join("\n"),
  );
  assert.ok(
    active.lines.some((line) => line.includes("pi skills remove --directory --stored-expanding -- '--review'")),
    active.lines.join("\n"),
  );

  // Replaying the printed exact command removes only the user catalog pin and preserves ./--review.
  const firstRemove = await runSkillsCommand(
    env,
    ["remove", "--directory", "--stored-expanding", "--", "--review"],
    options,
  );
  assert.equal(firstRemove.exitCode, 0, firstRemove.lines.join("\n"));
  assert.deepEqual(readStored(store, dirConfig)[root].enabled, ["./--review"]);

  const replayRemove = await runSkillsCommand(
    env,
    ["remove", "--directory", "--stored-expanding", "--", "--review"],
    options,
  );
  assert.equal(replayRemove.exitCode, 1);
  assert.deepEqual(readStored(store, dirConfig)[root].enabled, ["./--review"]);
});

test("directory add rejects without writing if its non-Git base disappears during the locked Git probe", async () => {
  const cwd = "/work";
  const externalSkill = "/opt/review.md";
  const dirConfig = "/agent/directory-skills.json";
  const { env, store, writes } = createEnvironment({
    files: {
      [cwd]: "",
      [externalSkill]: "---\nname: review\n---\n",
    },
  });
  let probeCalls = 0;
  const originalExec = env.execFileSync;
  env.execFileSync = (file, args, options) => {
    if (gitCommand(args) === "rev-parse --show-toplevel") {
      probeCalls += 1;
      if (probeCalls === 2) store.delete(cwd);
    }
    return originalExec(file, args, options);
  };

  const result = await runSkillsCommand(env, ["add", externalSkill, "--directory"], { cwd, agentDir: "/agent" });
  assert.equal(result.exitCode, 1);
  assert.match(firstLine(result), /Directory scope base is unavailable/u);
  assert.equal(store.has(dirConfig), false);
  assert.equal(writes.length, 0);
});

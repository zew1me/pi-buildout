/**
 * Opt-in skill management for the patched Pi runtime.
 *
 * This module holds every piece of original logic in the `/skills` patch. It deliberately imports nothing:
 * both Node built-ins and Pi's own helpers arrive through the injected {@link SkillEnvironment} seam. That
 * keeps the module type-checkable and unit-testable inside this repository, while `skill-management.ts`
 * binds the real implementations when the file is compiled inside a Pi source tree.
 */

/** The subset of Pi's `Skill` that this module reads. Pi's own type is structurally assignable to it. */
export type CatalogSkill = {
  name: string;
  description: string;
  filePath: string;
};

/** The subset of Pi's `SettingsManager` that this module calls. */
export type SettingsManagerLike = {
  isProjectTrusted: () => boolean;
};

/** One resolved package/settings resource from Pi's package manager. */
type ResolvedSkillResource = {
  enabled: boolean;
  path: string;
  metadata: { origin: string; source: string; scope?: string };
};

type SkillCatalogOptions = {
  cwd: string;
  agentDir: string;
  settingsManager?: SettingsManagerLike;
  resolvedSkillResources?: readonly ResolvedSkillResource[];
};

type FileSystemSeam = {
  directoryIdentity: (path: string) => string | undefined;
  existsSync: (path: string) => boolean;
  isDirectory: (path: string) => boolean;
  isFile: (path: string) => boolean;
  mkdirSync: (path: string, options: { recursive: true }) => void;
  readFileSync: (path: string, encoding: "utf-8") => string;
  realpathSync: (path: string) => string;
  renameSync: (from: string, to: string) => void;
  rmSync: (path: string, options: { force: true }) => void;
  writeFileSync: (path: string, data: string) => void;
};

type PathSeam = {
  dirname: (path: string) => string;
  isAbsolute: (path: string) => boolean;
  join: (...parts: string[]) => string;
  relative: (from: string, to: string) => string;
  resolve: (...parts: string[]) => string;
  sep: string;
};

/** Everything environmental or upstream that this module needs. */
export type SkillEnvironment = {
  fs: FileSystemSeam;
  path: PathSeam;
  homedir: () => string;
  fromFileUrl: (url: string) => string;
  toFileUrl: (path: string) => string;
  /** Reads one environment variable, mirroring `process.env[name]`. */
  environmentVariable: (name: string) => string | undefined;
  /** Runs a subprocess and returns stdout, mirroring `child_process.execFileSync`. */
  execFileSync: (
    file: string,
    args: string[],
    options: {
      encoding: "utf-8";
      stdio: ["ignore", "pipe", "pipe" | "ignore"];
      timeout: number;
      /** Overrides merged over the inherited environment. */
      env?: Record<string, string>;
    },
  ) => string;
  /** Process id, used only to make the atomic-write temp filename unique. */
  processId: () => number;
  /** Pi's synchronous `proper-lockfile` lock. */
  lockSync: (directory: string, options: { realpath: false; lockfilePath: string }) => () => void;
  /** Blocks the calling thread for the given time without busy-waiting. */
  sleepSync: (milliseconds: number) => void;
  /** Reports a problem that must not replace the result or error of the operation in progress. */
  reportError: (message: string) => void;
  /** Pi's `CONFIG_DIR_NAME`. */
  configDirName: string;
  /** Pi's `resolvePath` from `utils/paths`. */
  resolvePath: (input: string, baseDir: string, options: { trim: true }) => string;
  /** Pi's `loadSkillsFromDir` from `core/skills`. */
  loadSkillsFromDir: (options: { dir: string; source: string }) => { skills: CatalogSkill[] };
  /** Pi's `loadSkills` from `core/skills`. */
  loadSkills: (options: { cwd: string; agentDir: string; skillPaths: string[]; includeDefaults: boolean }) => {
    skills: CatalogSkill[];
  };
  /** Builds an untrusted-by-default `SettingsManager` when a caller does not supply one. */
  createSettingsManager: (cwd: string, agentDir: string) => SettingsManagerLike;
  /** Runs Pi's `DefaultPackageManager.resolve()`. */
  resolvePackageResources: (options: {
    cwd: string;
    agentDir: string;
    settingsManager: SettingsManagerLike;
  }) => Promise<{ skills: ResolvedSkillResource[] }>;
};

export type SkillScope = "global" | "repo" | "directory" | "session";

/** A scope whose entries persist to a configuration file. */
type PersistedScope = Exclude<SkillScope, "session">;

export type ActiveSkillEntry = {
  scope: PersistedScope;
  source: string;
  literal?: true;
  projectCatalog?: true;
  catalogName?: string;
  userCatalogPath?: string;
};

type PersistedSkillSource =
  | string
  | { source: string; literal: true; projectCatalog?: true; catalogName?: string }
  | { source: string; userCatalogPath: string };

export type SkillCommandOptions = {
  cwd: string;
  agentDir: string;
  settingsManager?: SettingsManagerLike;
  allowSession?: boolean;
};

type SessionSkillChange = { action: "add"; path: string } | { action: "remove"; source: string };

export type SkillCommandResult = {
  exitCode: number;
  lines: string[];
  activeEntries?: ActiveSkillEntry[];
  session?: SessionSkillChange;
};

export type ActiveSkillEntriesOptions = {
  cwd: string;
  agentDir: string;
  strict?: boolean;
  onWarn?: (message: string) => void;
};

type JsonRecord = Record<string, unknown>;

function isObjectRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Reads a JSON object, treating only a missing file as empty.
 *
 * `existsSync` also reports `false` when a parent directory is unreadable, which would make an inaccessible
 * configuration look absent. Reading directly keeps that distinction, so callers can refuse to act on it.
 */
function readJson(env: SkillEnvironment, path: string): JsonRecord {
  let text: string;
  try {
    text = env.fs.readFileSync(path, "utf-8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return {};
    throw new Error(`Could not read ${path}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  try {
    const value: unknown = JSON.parse(text);
    if (!isObjectRecord(value)) throw new Error("Expected a JSON object");
    return value;
  } catch (error) {
    throw new Error(`Could not parse ${path}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
}

function writeJson(env: SkillEnvironment, path: string, value: JsonRecord): void {
  env.fs.mkdirSync(env.path.dirname(path), { recursive: true });
  const tempPath = `${path}.${String(env.processId())}.tmp`;
  const content = `${JSON.stringify(value, null, 2)}\n`;
  try {
    env.fs.writeFileSync(tempPath, content);
    env.fs.renameSync(tempPath, path);
  } catch (error) {
    try {
      env.fs.rmSync(tempPath, { force: true });
    } catch (cleanupError) {
      env.reportError(
        `Could not remove temporary skill configuration file ${tempPath}: ${
          cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
        }`,
      );
    }
    throw error;
  }
}

const skillConfigLockAttempts = 100;
const skillConfigLockDelayMs = 20;

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined;
}

/** Follows Pi's trust-store lock: retry only while another process holds the lock. */
function acquireSkillConfigLock(env: SkillEnvironment, path: string): () => void {
  const configDir = env.path.dirname(path);
  env.fs.mkdirSync(configDir, { recursive: true });
  for (let attempt = 1; ; attempt += 1) {
    try {
      return env.lockSync(configDir, { realpath: false, lockfilePath: `${path}.lock` });
    } catch (error) {
      if (errorCode(error) !== "ELOCKED" || attempt >= skillConfigLockAttempts) throw error;
      env.sleepSync(skillConfigLockDelayMs);
    }
  }
}

/**
 * Runs a read-modify-write of one configuration file under its lock.
 *
 * A failed release is reported rather than thrown, so it never hides the update's own result or error.
 */
function withSkillConfigLock<T>(env: SkillEnvironment, path: string, fn: () => T): T {
  const release = acquireSkillConfigLock(env, path);
  try {
    return fn();
  } finally {
    try {
      release();
    } catch (error) {
      env.reportError(
        `Could not release skill configuration lock ${path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

// `git rev-parse --local-env-vars` lists settings tied to a repository. These can override `git -C`.
const repositoryGitVariables = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
]);

/** Filter actual keys because Windows child processes look up environment variables case-insensitively. */
export function withoutRepositoryGitEnvironment(
  environment: Record<string, string | undefined>,
  caseInsensitive: boolean,
): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(environment).filter(
      ([name]) => !repositoryGitVariables.has(caseInsensitive ? name.toUpperCase() : name),
    ),
  );
}

function git(
  env: SkillEnvironment,
  cwd: string,
  args: string[],
  strict: boolean | "repo" | "remote" = false,
): string | undefined {
  try {
    return env.execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", strict ? "pipe" : "ignore"],
      timeout: 2000,
      // Strict calls match Git's C-locale diagnostics without trace output on either side.
      ...(strict
        ? {
            env: {
              LC_ALL: "C",
              GIT_TRACE: "0",
              GIT_TRACE_SETUP: "0",
              GIT_TRACE_REFS: "0",
              GIT_TRACE_PERFORMANCE: "0",
              GIT_TRACE2: "0",
              GIT_TRACE2_EVENT: "0",
              GIT_TRACE2_PERF: "0",
            },
          }
        : {}),
    });
  } catch (error) {
    if (strict === "remote") {
      if (args.at(-3) === "get-url" && args.at(-2) === "--" && gitReportedNoRemote(error, args.at(-1)))
        return undefined;
      throw new Error("Git remote lookup failed; check Git and retry the repository-scoped command.", { cause: error });
    }
    if (strict && !gitReportedNoRepository(error)) throw gitDiscoveryError(error, strict);
    return undefined;
  }
}

function gitDiscoveryError(error: unknown, strict: true | "repo"): Error {
  const reason = gitTimedOut(error) ? "timed out" : "failed";
  const scope = strict === "repo" ? "repository" : "directory";
  return new Error(`Git checkout discovery ${reason}; check Git and retry the ${scope}-scoped command.`, {
    cause: error,
  });
}

function gitTimedOut(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ETIMEDOUT";
}

/** Get the exact diagnostic, allowing only recognized legacy GIT_TRACE lines before it. */
function gitDiagnostic(stderr: unknown): string | undefined {
  if (typeof stderr !== "string") return undefined;
  const lines = stderr.replace(/\r?\n$/, "").split(/\r?\n/);
  const message = lines.pop();
  return lines.every((line) => /^\d{2}:\d{2}:\d{2}\.\d{6} \S+:\d+ +trace: /.test(line)) ? message : undefined;
}

function gitReportedNoRemote(error: unknown, name: string | undefined): boolean {
  if (name === undefined || !(error instanceof Error) || !("status" in error) || !("stderr" in error)) return false;
  const message = gitDiagnostic(error.stderr);
  const missing = `No such remote '${name}'`;
  return (
    (error.status === 2 && message === `error: ${missing}`) || (error.status === 128 && message === `fatal: ${missing}`)
  );
}

function gitReportedNoRepository(error: unknown): boolean {
  if (!(error instanceof Error) || !("status" in error) || error.status !== 128 || !("stderr" in error)) return false;
  if (typeof error.stderr !== "string") return false;
  const firstLine = error.stderr.split(/\r?\n/, 1)[0];
  return (
    firstLine === "fatal: not a git repository (or any of the parent directories): .git" ||
    /^fatal: not a git repository \(or any parent up to mount point .+\)$/.test(firstLine ?? "")
  );
}

function gitReportedWorktreeRequired(error: unknown): boolean {
  return (
    error instanceof Error &&
    "status" in error &&
    error.status === 128 &&
    "stderr" in error &&
    gitDiagnostic(error.stderr) === "fatal: this operation must be run in a work tree"
  );
}

export function normalizeGitRemoteUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  const url = rawUrl.trim().replace(/^git\+/, "");
  if (!url) return undefined;

  const scpLike = /^(?:[^@]+@)?([^:]+):(.+)$/.exec(url);
  const scpHost = scpLike?.[1];
  const scpPath = scpLike?.[2];
  if (scpHost && scpPath !== undefined && !url.includes("://")) {
    const repoPath = scpPath.replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
    return repoPath ? `${scpHost.toLowerCase()}:${repoPath}` : undefined;
  }

  try {
    const parsed = new URL(url);
    const repoPath = parsed.pathname.replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
    const defaultPort = parsed.protocol === "ssh:" ? "22" : parsed.protocol === "git:" ? "9418" : undefined;
    const host = parsed.port && parsed.port !== defaultPort ? parsed.host : parsed.hostname;
    return host && repoPath ? `${host.toLowerCase()}:${repoPath}` : undefined;
  } catch {
    return undefined;
  }
}

type Checkout = { value: undefined; gitDir?: string } | { value: string; gitDir: string };

type RepoIdentity = { key: string; legacyLocal: boolean; previousLocalKey?: string };

export function resolveRepoKey(
  env: SkillEnvironment,
  cwd: string,
  checkout: Checkout = findCheckout(env, cwd),
): string | undefined {
  return resolveRepoIdentity(env, cwd, checkout)?.key;
}

/** Use the same checkout for repository identity and relative entries, even when its metadata lives elsewhere. */
function resolveRepoIdentity(
  env: SkillEnvironment,
  cwd: string,
  checkout: Checkout = findCheckout(env, cwd),
  strictRemote = false,
): RepoIdentity | undefined {
  // Pin remote probes to the captured metadata, never falling back to ancestor discovery if it disappears.
  // Writes require captured metadata, including for bare repositories. Reads retain their best-effort fallback.
  if (strictRemote && checkout.gitDir === undefined) return undefined;
  const gitDir = checkout.gitDir === undefined ? [] : [`--git-dir=${checkout.gitDir}`];
  const remoteCwd = checkout.value ?? cwd;
  const strict = strictRemote ? "remote" : false;
  const remoteUrl = (name: string): string | undefined =>
    normalizeGitRemoteUrl(git(env, remoteCwd, [...gitDir, "remote", "get-url", "--", name], strict));
  for (const remote of ["upstream", "origin"]) {
    const key = remoteUrl(remote);
    if (key) return { key, legacyLocal: false };
  }

  const firstRemote = git(env, remoteCwd, [...gitDir, "remote"], strict)
    ?.split(/\r?\n/)
    .map((name) => name.trim())
    .find(Boolean);
  const firstKey = firstRemote && remoteUrl(firstRemote);
  const localKey = legacyLocalRepoKey(env, checkout.value);
  if (firstKey) {
    // Older Git calls parsed a dash-prefixed name as an option and used the local key instead.
    const previousLocalKey = firstRemote.startsWith("-") ? localKey : undefined;
    return { key: firstKey, legacyLocal: false, ...(previousLocalKey === undefined ? {} : { previousLocalKey }) };
  }
  return localKey === undefined ? undefined : { key: localKey, legacyLocal: true };
}

function legacyLocalRepoKey(env: SkillEnvironment, checkoutRoot: string | undefined): string | undefined {
  const root = checkoutRoot?.trim();
  if (!root) return undefined;
  const rel = env.path.relative(env.homedir(), root).split(env.path.sep).join("/");
  return rel && !rel.startsWith("..") && rel !== "." ? `local:~/${rel}` : `local:${root}`;
}

/** Keep using an occupied legacy bucket; never merge its contents into a shared remote bucket. */
function configuredRepoIdentity(identity: RepoIdentity, config: JsonRecord): RepoIdentity {
  const key = identity.previousLocalKey;
  return key !== undefined && enabledEntries(config[key]).length > 0 ? { key, legacyLocal: true } : identity;
}

function stripGitTerminator(env: SkillEnvironment, output: string): string {
  if (env.path.sep === "\\" && output.endsWith("\r\n")) return output.slice(0, -2);
  return output.endsWith("\n") ? output.slice(0, -1) : output;
}

/** The checkout root for directory writes and project catalog boundaries. */
function findRepoRoot(env: SkillEnvironment, cwd: string, strictDiscovery = false): string | undefined {
  const output = git(env, cwd, ["rev-parse", "--show-toplevel"], strictDiscovery);
  const root = output === undefined ? undefined : stripGitTerminator(env, output);
  if (root === "" && strictDiscovery) throw new Error("Git checkout discovery failed: Git returned no checkout root.");
  return root === "" ? undefined : root;
}

function tryRealpath(env: SkillEnvironment, path: string): string | undefined {
  try {
    return env.fs.realpathSync(path);
  } catch {
    return undefined;
  }
}

/** Capture both paths in one Git discovery; `core.worktree` can put the worktree outside the Git directory. */
function findCheckout(env: SkillEnvironment, cwd: string, strictDiscovery: boolean | "repo" = false): Checkout {
  const identity = strictDiscovery === "repo" ? env.fs.directoryIdentity(cwd) : undefined;
  const checkout = readCheckoutRecord(env, cwd, strictDiscovery);
  if (strictDiscovery !== "repo" || checkout.value !== undefined || checkout.gitDir === undefined) return checkout;

  const realCwd = tryRealpath(env, cwd);
  const gitDir = tryRealpath(env, checkout.gitDir);
  if (
    identity === undefined ||
    realCwd === undefined ||
    gitDir === undefined ||
    env.fs.directoryIdentity(realCwd) !== identity ||
    env.fs.directoryIdentity(cwd) !== identity ||
    relativeInside(env, gitDir, realCwd) === undefined
  ) {
    throw new Error("Git checkout discovery failed: working directory changed or could not be verified.");
  }
  return { value: undefined, gitDir };
}

function readCheckoutRecord(env: SkillEnvironment, cwd: string, strictDiscovery: boolean | "repo"): Checkout {
  let output: string | undefined;
  try {
    output = git(
      env,
      cwd,
      [
        "rev-parse",
        "--is-inside-git-dir",
        "--is-inside-work-tree",
        "--absolute-git-dir",
        "--max-count=0",
        "--show-toplevel",
        "--absolute-git-dir",
        "--max-count=1",
        "--show-toplevel",
      ],
      strictDiscovery,
    );
  } catch (error) {
    if (strictDiscovery && error instanceof Error) {
      const checkout = parseRootlessCheckoutError(env, error.cause);
      if (checkout !== undefined) return checkout;
    }
    throw error;
  }
  if (output === undefined) return { value: undefined };
  const checkout = parseCheckoutRecord(env, output);
  if (checkout === undefined)
    throw new Error("Git checkout discovery failed: Git returned malformed checkout metadata.");
  return checkout;
}

function checkoutLines(env: SkillEnvironment, output: string): string[] {
  return stripGitTerminator(env, output).split(env.path.sep === "\\" ? /\r?\n/ : "\n");
}

function parseRootlessCheckoutError(env: SkillEnvironment, cause: unknown): Checkout | undefined {
  if (
    !gitReportedWorktreeRequired(cause) ||
    !(cause instanceof Error) ||
    !("stdout" in cause) ||
    typeof cause.stdout !== "string"
  )
    return undefined;
  // Modern Git stops at the first --show-toplevel in a rootless context. The flags, directory and first
  // tag precede it in the same process, so there is no second discovery that might select another repository.
  const [insideGitDir, insideWorktree, ...lines] = checkoutLines(env, cause.stdout);
  if (insideGitDir !== "true" || insideWorktree !== "false" || lines.pop() !== "--max-count=0") return undefined;
  const gitDir = lines.join("\n");
  return env.path.isAbsolute(gitDir) ? { value: undefined, gitDir } : undefined;
}

function parseCheckoutRecord(env: SkillEnvironment, output: string): Checkout | undefined {
  const [insideGitDir, insideWorktree, ...lines] = checkoutLines(env, output);
  // rev-parse echoes revision-filter flags in place. Both halves contain the same raw paths;
  // only the tag line differs, even if the paths themselves contain newlines or either tag.
  const half = lines.length / 2;
  if (!Number.isInteger(half)) return undefined;
  let boundary = -1;
  for (let i = 0; i < half; i += 1) {
    if (lines[i] === lines[i + half]) continue;
    if (boundary !== -1 || lines[i] !== "--max-count=0" || lines[i + half] !== "--max-count=1") return undefined;
    boundary = i;
  }
  if (boundary <= 0) return undefined;
  const gitDir = lines.slice(0, boundary).join("\n");
  if (!env.path.isAbsolute(gitDir)) return undefined;
  // Older Git can emit no --show-toplevel line in a rootless context; still require both metadata flags.
  if (boundary === half - 1)
    return insideGitDir === "true" && insideWorktree === "false" ? { value: undefined, gitDir } : undefined;
  const root = lines.slice(boundary + 1, half).join("\n");
  return env.path.isAbsolute(root) ? { value: root, gitDir } : undefined;
}

/**
 * The directory base that keys directory-scope entries: the root of the current checkout or worktree inside a git
 * repository, otherwise the working directory itself.
 *
 * Unlike {@link resolveRepoKey}, this is a path rather than a remote, so every clone and every git worktree of the
 * same repository gets its own key. It is a real path, so a base reached through a symlink shares its key with the
 * base it points to.
 */
export function resolveDirectoryKey(
  env: SkillEnvironment,
  cwd: string,
  checkoutRoot: { value: string | undefined } = { value: findRepoRoot(env, cwd, true) },
): string {
  return captureDirectoryKey(env, cwd, checkoutRoot).key;
}

/** A directory key, and whether realpath resolved it (so it was canonical when captured). */
type DirectoryKey = { key: string; resolved: boolean };

function captureDirectoryKey(
  env: SkillEnvironment,
  cwd: string,
  checkoutRoot: { value: string | undefined },
): DirectoryKey {
  const base = env.path.resolve(checkoutRoot.value ?? cwd);
  if (!env.fs.existsSync(base)) return { key: base, resolved: false };
  // The base can disappear between the two calls; its unresolved path keeps global and repository skills
  // loading, and the next reload looks it up again.
  try {
    return { key: env.fs.realpathSync(base), resolved: true };
  } catch {
    return { key: base, resolved: false };
  }
}

/**
 * Whether a captured directory base can still supply its entries. A key realpath resolved must still be its own
 * real path, so a symlink swapped in for the base cannot supply it. Retry realpath for unresolved keys too:
 * keep the directory-only fallback unless realpath now reveals a redirect or observes that the base is gone.
 */
function directoryBaseAvailable(env: SkillEnvironment, { key, resolved }: DirectoryKey): boolean {
  if (!env.fs.isDirectory(key)) return false;
  try {
    return env.fs.realpathSync(key) === key;
  } catch (error) {
    const code = errorCode(error);
    return !resolved && code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/**
 * Stored relative entries match through the captured base, so a base redirected while a removal waited could match
 * an entry the operand does not name. Only an existing key that now resolves elsewhere proves redirection; a missing
 * or unresolvable base stays removable.
 */
function rejectRedirectedRemovalBase(
  env: SkillEnvironment,
  action: "add" | "remove",
  scope: SkillScope,
  key: string | undefined,
): void {
  if (action !== "remove" || scope !== "directory" || key === undefined || !env.fs.existsSync(key)) return;
  let resolved: string;
  try {
    resolved = env.fs.realpathSync(key);
  } catch {
    return;
  }
  if (resolved !== key) throw new Error(`Directory scope base was redirected: ${key} (retry the command).`);
}

export function sourceOf(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry;
  if (!entry || typeof entry !== "object") return undefined;
  const record = entry as JsonRecord;
  const source = record.source ?? record.path ?? record.name;
  return typeof source === "string" ? source : undefined;
}

export function enabledEntries(value: unknown): unknown[] {
  if (!isObjectRecord(value)) return [];
  const enabled = value.enabled;
  return Array.isArray(enabled) ? enabled : [];
}

/** The scope flags a command surface accepts, in the order usage text lists them. */
function scopeFlags(allowSession: boolean): string[] {
  return ["--global", "--repo", "--directory", ...(allowSession ? ["--session"] : [])];
}

/** The scope flags joined for a usage line, such as `--global|--repo|--directory`. */
function scopeList(allowSession: boolean): string {
  return scopeFlags(allowSession).join("|");
}

export function scopeFromArgs(args: string[], allowSession = false): SkillScope {
  const allowed = scopeFlags(allowSession);
  const scopes = args.filter((arg) => allowed.includes(arg));
  const scope = scopes[0];
  if (scopes.length !== 1 || scope === undefined) {
    const last = allowed.at(-1);
    throw new Error(`Specify exactly one scope: ${allowed.slice(0, -1).join(", ")}, or ${String(last)}.`);
  }
  return scope.slice(2) as SkillScope;
}

export function configLocation(
  env: SkillEnvironment,
  scope: SkillScope,
  cwd: string,
  agentDir: string,
  checkout?: Checkout,
): { path?: string; key?: string } {
  if (scope === "global") return { path: env.path.join(agentDir, "skills.json") };
  if (scope === "repo") {
    return repoMutationLocation(env, cwd, agentDir, checkout ?? findCheckout(env, cwd, "repo")).location;
  }
  if (scope === "directory") {
    return { path: env.path.join(agentDir, "directory-skills.json"), key: resolveDirectoryKey(env, cwd) };
  }
  return {};
}

function repoMutationLocation(env: SkillEnvironment, cwd: string, agentDir: string, checkout: Checkout) {
  const identity = resolveRepoIdentity(env, cwd, checkout, true);
  if (!identity) throw new Error("Repository scope requires a git repository.");
  const path = env.path.join(agentDir, "repo-skills.json");
  const selected =
    identity.previousLocalKey === undefined ? identity : configuredRepoIdentity(identity, readJson(env, path));
  return { location: { path, key: selected.key }, identity, selected };
}

export function looksLikePath(value: string): boolean {
  return (
    value.includes("/") ||
    value.includes("\\") ||
    value.startsWith(".") ||
    value.startsWith("~") ||
    value.startsWith("$")
  );
}

const environmentVariableReference = /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g;

/** Store resolved literal dollars without altering how existing string entries expand. */
function literalPath(source: string): PersistedSkillSource {
  return source.search(environmentVariableReference) === -1 ? source : { source, literal: true };
}

function isLiteralEntry(entry: unknown): boolean {
  return isObjectRecord(entry) && entry.literal === true;
}

function isProjectCatalogEntry(entry: unknown): boolean {
  return isObjectRecord(entry) && entry.projectCatalog === true;
}

function catalogNameOf(entry: unknown): string | undefined {
  if (!isProjectCatalogEntry(entry)) return undefined;
  const name = (entry as JsonRecord).catalogName;
  return typeof name === "string" && name.trim() !== "" && !looksLikePath(name) ? name : undefined;
}

function userCatalogPathOf(entry: unknown): string | undefined {
  if (isProjectCatalogEntry(entry) || !isObjectRecord(entry)) return undefined;
  const source = sourceOf(entry);
  if (source === undefined || looksLikePath(source)) return undefined;
  return typeof entry.userCatalogPath === "string" ? entry.userCatalogPath : undefined;
}

function expandSavedPath(env: SkillEnvironment, source: string, literal = false): string {
  return (literal ? source : expandEnvironmentVariables(env, source).value).trim();
}

/**
 * Expands `$NAME` and `${NAME}` references in a skill path.
 *
 * `/skills` arguments never pass through a shell, so without this a path such as `$HOME/skills/x` would be
 * resolved against the working directory. An unset variable is left as written rather than removed: a path
 * that genuinely contains `$` still resolves, and callers can name the variable when the path does not exist.
 */
export function expandEnvironmentVariables(env: SkillEnvironment, input: string): { value: string; unset: string[] } {
  const unset: string[] = [];
  const value = input.replace(environmentVariableReference, (reference, braced?: string, bare?: string) => {
    const name = braced ?? bare ?? "";
    const expanded = env.environmentVariable(name);
    if (expanded !== undefined) return expanded;
    if (!unset.includes(name)) unset.push(name);
    return reference;
  });
  return { value, unset };
}

/** Resolves a path-like skill source to the absolute path it names, expanding variables and `~`. */
function resolveSkillPath(env: SkillEnvironment, source: string, cwd: string): string {
  const expanded = expandEnvironmentVariables(env, source).value.trim();
  if (!expanded) throw new Error("Skill path expands to an empty string");
  return env.resolvePath(expanded, cwd, { trim: true });
}

/**
 * True for a path-like source that expands to nothing, such as `$SKILL_DIR` with the variable set to an empty
 * string. Resolving it would name the base directory itself, so it is treated as unresolved; `.` still selects
 * the base explicitly.
 */
function expandsToEmptyPath(env: SkillEnvironment, source: string): boolean {
  return expandEnvironmentVariables(env, source).value.trim() === "";
}

/** True for a path that does not depend on the directory it is read from: absolute, `~`, or a `file://` URL. */
function isAnchoredPath(env: SkillEnvironment, value: string): boolean {
  return env.path.isAbsolute(value) || isHomeRelativePath(env, value) || isFileUrl(value);
}

function isFileUrl(value: string): boolean {
  // Match Pi's decoder; `file:review/skill` is a regular relative path.
  return value.startsWith("file://");
}

const invalidFileUrl = Symbol("invalid file URL");

/** Distinguish URL syntax errors from unexpected resolver failures. */
function resolvePathWithUrlCheck(value: string, resolve: (value: string) => string): string | typeof invalidFileUrl {
  if (!isFileUrl(value)) return resolve(value);
  try {
    return resolve(value);
  } catch (error) {
    if (error instanceof URIError) return invalidFileUrl;
    if (
      error instanceof TypeError &&
      "code" in error &&
      (error.code === "ERR_INVALID_URL" ||
        error.code === "ERR_INVALID_FILE_URL_HOST" ||
        error.code === "ERR_INVALID_FILE_URL_PATH" ||
        error.code === "ERR_INVALID_URL_SCHEME")
    )
      return invalidFileUrl;
    throw error;
  }
}

/**
 * Why a Windows keyed-scope entry cannot be resolved the same way by every process, or undefined.
 *
 * `D:review` and `\review` each leave part of the path to the loading process (that drive's current
 * directory, or the current drive), so one bucket could load different skills in different processes.
 */
function scopedDriveRelativeIssue(
  env: SkillEnvironment,
  scope: SkillScope,
  source: string,
  literal = false,
): string | undefined {
  if (env.path.sep !== "\\" || (scope !== "repo" && scope !== "directory")) return undefined;
  const value = expandSavedPath(env, source, literal);
  const path = isFileUrl(value) ? resolvePathWithUrlCheck(value, env.fromFileUrl) : value;
  if (typeof path !== "string") return undefined; // The ordinary resolver reports malformed URLs.
  if (/^[A-Za-z]:(?![\\/])/.test(path))
    return "drive-relative paths are not supported in this scope; use a base-relative or fully absolute path";
  if (/^[\\/](?![\\/])/.test(path) && (path !== value || !isWindowsShellDrivePath(path)))
    return "paths without a drive are not supported in this scope; use a base-relative or fully absolute path";
  // Inspect UNC paths before Pi's resolver can supply the current drive.
  if (/^[\\/]{2}/.test(path) && !/^[\\/]{2}[^\\/]+[\\/]+[^\\/]/.test(path))
    return "incomplete UNC paths are not supported in this scope; use a fully qualified server and share";
  return undefined;
}

/** Git Bash, MSYS, Cygwin, and WSL drive paths (`/c/work`), which Pi's resolver converts to `C:\work`. */
function isWindowsShellDrivePath(value: string): boolean {
  return !value.includes("\\") && /^\/(?:mnt\/|cygdrive\/)?[a-z](?:\/.*)?$/i.test(value);
}

function resolveAtSkillBase(
  env: SkillEnvironment,
  value: string,
  base: string | undefined,
  resolve: (value: string) => string | typeof invalidFileUrl,
): string | typeof invalidFileUrl {
  return base !== undefined && !isAnchoredPath(env, value) ? env.path.resolve(base, value) : resolve(value);
}

function isHomeRelativePath(env: SkillEnvironment, value: string): boolean {
  return value === "~" || value.startsWith("~/") || (env.path.sep === "\\" && value.startsWith("~\\"));
}

/** `path` relative to `root` with `/` separators, or undefined when it lies outside. */
function relativeInside(env: SkillEnvironment, root: string, path: string): string | undefined {
  const relative = env.path.relative(root, path);
  if (relative === ".." || relative.startsWith(`..${env.path.sep}`) || env.path.isAbsolute(relative)) return undefined;
  return relative.split(env.path.sep).join("/");
}

/**
 * Where a persisted entry lives, which decides what its relative paths are relative to.
 *
 * `root` is the base that relative entries of a keyed scope resolve against: the checkout root for repository
 * scope, the directory base for directory scope, and undefined for global scope, whose relative entries resolve
 * against the working directory.
 */
type EntryContext = { cwd: string; scope: SkillScope; root: string | undefined };

function verifiedRelative(env: SkillEnvironment, root: string, path: string, canonical: string): string | undefined {
  const relative = relativeInside(env, root, path);
  // win32.relative folds case, even on case-sensitive volumes. Verify the spelling before saving it.
  return relative !== undefined && canonicalSkillPath(env, env.path.resolve(root, relative)) === canonical
    ? relative
    : undefined;
}

function persistedScopedRelative(
  env: SkillEnvironment,
  resolvedPath: string,
  canonical: string,
  context: EntryContext,
  keepMarkdownAlias: boolean,
  keepDirectoryAlias: boolean,
): PersistedSkillSource | undefined {
  if (context.root === undefined) return undefined;
  const root = canonicalSkillPath(env, context.root);
  const target = verifiedRelative(env, root, canonical, canonical);
  if (target === undefined) return undefined;
  const alias =
    verifiedRelative(env, context.root, resolvedPath, canonical) ??
    verifiedRelative(env, root, resolvedPath, canonical);
  const repo = context.scope === "repo";
  if (repo && keepMarkdownAlias && alias === undefined) {
    throw new Error(
      "Cannot activate a checkout skill through a Markdown alias outside its checkout; use an in-checkout alias or another scope.",
    );
  }
  const relative = persistedRelativeForm(env, keepMarkdownAlias || keepDirectoryAlias ? alias : target, repo);
  if (relative !== undefined || !repo) return relative;
  const relativeAlias = persistedRelativeForm(env, alias, true);
  if (relativeAlias !== undefined) return relativeAlias;
  throw new Error(`Cannot persist ${resolvedPath} as a checkout-relative skill without changing its spelling.`);
}

/**
 * Chooses how an added path is written to configuration.
 *
 * Repository entries are shared by every checkout with the same remote, so a path inside the current checkout
 * is stored relative to its root; a directory entry likewise stores a path inside its base relative to that base,
 * so it resolves the same way from any subdirectory. Otherwise a `~` or `$NAME` spelling that resolves now is kept as typed, so it
 * is expanded each time skills load rather than frozen at add time, and any other path is stored absolute,
 * under `~` when it is in the home directory.
 */
function persistedForm(
  env: SkillEnvironment,
  source: string,
  resolvedPath: string,
  context: EntryContext,
): PersistedSkillSource {
  const canonical = canonicalSkillPath(env, resolvedPath);
  const keepMarkdownAlias = resolvedPath !== canonical && isMarkdownFileSpelling(env, resolvedPath);
  const keepDirectoryAlias = context.scope === "directory" && env.fs.isDirectory(resolvedPath);
  const relative = persistedScopedRelative(
    env,
    resolvedPath,
    canonical,
    context,
    keepMarkdownAlias,
    keepDirectoryAlias,
  );
  if (relative !== undefined) return relative;
  const typed = source.trim();
  const portable = isPortableSpelling(env, typed);
  if (portable) return typed;
  const homeRoot = env.homedir();
  const home = verifiedRelative(
    env,
    homeRoot,
    keepDirectoryAlias || keepMarkdownAlias ? resolvedPath : canonical,
    canonical,
  );
  // Keep a stable alias rather than introducing a variable reference through a generated home spelling.
  const hasPortableHomePath = home?.search(environmentVariableReference) === -1 && home.trimEnd() === home;
  const fallback = hasPortableHomePath ? (home === "" ? "~" : `~/${home}`) : resolvedPath;
  if (
    isFileUrl(typed) &&
    typed.search(environmentVariableReference) === -1 &&
    fallback.search(environmentVariableReference) !== -1 &&
    resolveSkillPath(env, typed, context.cwd) === resolvedPath
  )
    return typed;
  if (fallback.trimEnd() !== fallback)
    throw new Error(`Cannot persist ${resolvedPath}: trailing whitespace would be trimmed when skills load.`);
  return literalPath(fallback);
}

function persistedRelativeForm(
  env: SkillEnvironment,
  relative: string | undefined,
  repo: boolean,
): PersistedSkillSource | undefined {
  if (relative === "") return ".";
  if (relative?.trimEnd() !== relative || relative === undefined) return undefined;
  const needsPrefix = repo || !looksLikePath(relative) || isAnchoredPath(env, relative) || /^\s/.test(relative);
  return literalPath(needsPrefix ? `./${relative}` : relative);
}

/** Variables naming a working directory: a path spelled with them means the directory it named at add time. */
const directoryVariables = new Set(["PWD", "OLDPWD"]);

function referencesDirectoryVariable(typed: string): boolean {
  return [...typed.matchAll(environmentVariableReference)].some((match) =>
    directoryVariables.has(match[1] ?? match[2] ?? ""),
  );
}

/** True for a `~` or `$NAME` path that resolves the same way from any directory in the current environment. */
function isPortableSpelling(env: SkillEnvironment, typed: string): boolean {
  const spelled = isHomeRelativePath(env, typed) || typed.search(environmentVariableReference) !== -1;
  if (!spelled || !looksLikePath(typed) || referencesDirectoryVariable(typed)) return false;
  const { value, unset } = expandEnvironmentVariables(env, typed);
  return unset.length === 0 && isAnchoredPath(env, value.trim());
}

function unsetVariableHint(env: SkillEnvironment, source: string): string | undefined {
  const { unset } = expandEnvironmentVariables(env, source);
  if (unset.length === 0) return undefined;
  const names = unset.map((name) => `$${name}`).join(", ");
  return `environment variable ${names} ${unset.length === 1 ? "is" : "are"} not set`;
}

function skillNotFoundMessage(env: SkillEnvironment, source: string): string {
  const hint = looksLikePath(source) ? unsetVariableHint(env, source) : undefined;
  return `Skill not found in the catalog or at an existing path: ${source}${hint ? ` (${hint})` : ""}`;
}

/** Explains why a persisted path entry could not be found, beyond its simply not existing. */
function unresolvedEntryHint(
  env: SkillEnvironment,
  source: string,
  scope: ActiveSkillEntry["scope"],
  literal?: true,
): string | undefined {
  if (!looksLikePath(source)) return undefined;
  const unset = literal ? undefined : unsetVariableHint(env, source);
  if (unset !== undefined) return unset;
  if (isAnchoredPath(env, expandSavedPath(env, source, literal))) return undefined;
  if (scope === "repo") return "relative repository paths resolve against the root of the current checkout";
  if (scope === "directory") {
    return "relative directory paths resolve against the root of the current checkout, or the working directory outside one";
  }
  return "relative paths resolve against the working directory; remove it, then add it again to store its absolute path";
}

function unresolvedSkillDiagnostic(env: SkillEnvironment, entry: ActiveSkillEntry, reason?: string): SkillDiagnostic {
  const hint = reason ?? unresolvedEntryHint(env, entry.source, entry.scope, entry.literal);
  return {
    type: "warning",
    message: `Active skill could not be resolved${hint ? `: ${hint}` : ""}`,
    path: entry.userCatalogPath ?? entry.source,
  };
}

/** True when Pi's own loader finds the expected name, or any skill if no name was selected. */
function containsSkills(
  env: SkillEnvironment,
  path: string,
  options: { cwd: string; agentDir: string },
  expectedName?: string,
): boolean {
  if (!env.fs.existsSync(path)) return false;
  const { skills } = env.loadSkills({
    cwd: options.cwd,
    agentDir: options.agentDir,
    skillPaths: [path],
    includeDefaults: false,
  });
  return expectedName === undefined ? skills.length > 0 : skills.some(({ name }) => name === expectedName);
}

/**
 * Normalizes an entry already persisted in a configuration file, for comparison.
 *
 * User input is normalized before it is stored, so a stored bare value is a catalog name and is compared
 * literally. Resolving it against whatever happens to exist in the current directory would let an unrelated
 * local folder make a catalog-name entry match, or block, a path entry. A path entry compares by the real path
 * it names, so `~/x`, `$HOME/x`, and a repository- or directory-relative `x` all match the same absolute path.
 */
const exactStoredSpelling = Symbol("exact stored spelling");
type PersistedKey = string | typeof exactStoredSpelling | undefined;
type PersistedIdentity = PersistedKey | { path: string; canonical: string };
type PersistedKind = "stored" | "dedupe" | "candidate" | "insertion";
type StoredSelector = { kind: "literal" } | { kind: "expanding" } | { kind: "catalog"; catalogName?: string };

function persistedKey(identity: PersistedIdentity): PersistedKey {
  return typeof identity === "object" ? identity.canonical : identity;
}

function persistedSpelling(
  env: SkillEnvironment,
  source: string | undefined,
  context: EntryContext,
  kind: PersistedKind,
  literal: boolean,
): PersistedKey | { path: string } {
  if (!source) return undefined;
  const unresolvedKey = kind === "candidate" ? exactStoredSpelling : undefined;
  if (scopedDriveRelativeIssue(env, context.scope, source, literal)) return unresolvedKey;
  if (!looksLikePath(source)) return source;
  const value = expandSavedPath(env, source, literal);
  if (value === "") return kind === "candidate" ? exactStoredSpelling : undefined;
  const fromConfig = kind === "stored" || kind === "dedupe";
  // Stored relative repo paths name a checkout, not the cwd of a bare repo or other rootless caller.
  if (fromConfig && context.scope === "repo" && context.root === undefined && !isAnchoredPath(env, value))
    return undefined;
  const resolve = (path: string): string => env.resolvePath(path, context.cwd, { trim: true });
  const path = resolveAtSkillBase(env, value, context.root, (input) =>
    kind === "insertion" ? resolve(input) : resolvePathWithUrlCheck(input, resolve),
  );
  if (path === invalidFileUrl) return unresolvedKey;
  // Test the spelling before canonicalizing aliases. Remove still matches an unloadable path so it can be cleaned up.
  const reason = skillLoadPathIssue(path);
  if (reason && kind === "insertion") throw new Error(`Cannot persist ${source}: ${reason}.`);
  if (reason && kind === "dedupe") return undefined;
  return { path };
}

function persistedIdentity(
  env: SkillEnvironment,
  source: string | undefined,
  context: EntryContext,
  kind: PersistedKind,
  literal = false,
): PersistedIdentity {
  const spelling = persistedSpelling(env, source, context, kind, literal);
  if (typeof spelling !== "object") return spelling;
  const { path } = spelling;
  return { path, canonical: persistedCanonicalPath(env, path, kind === "stored" || kind === "dedupe") };
}

function comparableStoredIdentity(
  env: SkillEnvironment,
  source: string,
  context: EntryContext,
  literal: boolean,
  kind: "stored" | "dedupe",
): PersistedIdentity {
  try {
    return persistedIdentity(env, source, context, kind, literal);
  } catch {
    // Leave unverifiable saved entries alone. They can be removed by exact stored spelling instead.
    return undefined;
  }
}

function persistedCanonicalPath(env: SkillEnvironment, path: string, fromConfig: boolean): string {
  try {
    return canonicalSkillPath(env, path);
  } catch (error) {
    // The saved path can vanish between existsSync and realpathSync. Its spelling is still removable.
    const code = errorCode(error);
    if (!fromConfig || (code !== "ENOENT" && code !== "ENOTDIR")) throw error;
    return path;
  }
}

/** Pi follows a symlink for stat, but checks `.md` on the supplied spelling for files, not directories. */
function isMarkdownFileSpelling(env: SkillEnvironment, path: string): boolean {
  return path.endsWith(".md") && !env.fs.isDirectory(path);
}

/** Use Pi's explicit-file rule for pins, which must never be interpreted as directories. */
function isMarkdownFile(env: SkillEnvironment, path: string): boolean {
  return path.endsWith(".md") && env.fs.isFile(path);
}

function canonicalSkillPath(env: SkillEnvironment, path: string): string {
  return env.fs.existsSync(path) ? env.fs.realpathSync(path) : path;
}

/** The legacy local key trims the root; only the untrimmed key owner may resolve relative rows. */
function repoSkillBase(identity: RepoIdentity | undefined, root: string | undefined): string | undefined {
  return identity?.legacyLocal && root !== undefined && root !== root.trim() ? undefined : root;
}

/** Where a mutation writes and what its relative paths are relative to, resolved together once. */
type MutationTarget = {
  location: { path?: string; key?: string };
  context: EntryContext;
  checkoutRoot?: string | undefined;
  directoryInCheckout?: boolean;
  repoIdentity?: RepoIdentity;
};

/**
 * Resolves the configuration location and entry context for one mutation.
 *
 * Formatting the path, matching existing entries, and selecting the bucket must all use the same base: if a
 * checkout were created or removed between separate lookups, a path could be written relative to one base
 * under the key of another. Before writing, a directory or repository add may verify the captured target but
 * never switch buckets.
 */
function mutationTarget(env: SkillEnvironment, scope: SkillScope, cwd: string, agentDir: string): MutationTarget {
  if (scope === "repo") {
    // One checkout lookup selects the bucket and is the base its relative entries are written against.
    const checkout = findCheckout(env, cwd, "repo");
    const { location, identity, selected } = repoMutationLocation(env, cwd, agentDir, checkout);
    return {
      location,
      context: { cwd, scope, root: repoSkillBase(selected, checkout.value) },
      checkoutRoot: checkout.value,
      repoIdentity: identity,
    };
  }
  if (scope === "directory") {
    const checkoutRoot = findRepoRoot(env, cwd, true);
    const key = resolveDirectoryKey(env, cwd, { value: checkoutRoot });
    return {
      location: { path: env.path.join(agentDir, "directory-skills.json"), key },
      context: { cwd, scope, root: key },
      directoryInCheckout: checkoutRoot !== undefined,
    };
  }
  const location = configLocation(env, scope, cwd, agentDir);
  return { location, context: { cwd, scope, root: undefined } };
}

/** Resolve the saved spelling again: a matched alias can change during the locked checkout probe. */
function recheckRetainedDirectoryPath(
  env: SkillEnvironment,
  entry: unknown,
  context: EntryContext,
  selected: { path: string; canonical: string },
): string {
  const source = sourceOf(entry);
  const spelling = persistedSpelling(env, source, context, "dedupe", isLiteralEntry(entry));
  if (
    typeof spelling !== "object" ||
    (spelling.path !== selected.path && persistedCanonicalPath(env, spelling.path, false) !== selected.canonical)
  ) {
    throw new Error(`Stored skill path changed while adding ${source ?? selected.path}; retry the command.`);
  }
  return spelling.path;
}

function directoryAddRecheck(
  env: SkillEnvironment,
  source: PersistedSkillSource,
  identity: PersistedIdentity,
  needsMarkdownSpelling: boolean,
  resolvedTarget: MutationTarget,
  options: { cwd: string; agentDir: string },
  validatedPath: string,
): (retained: unknown) => void {
  const userCatalogPath = userCatalogPathOf(source);
  const pinnedPath = typeof identity === "object" ? identity.path : userCatalogPath;
  const validatedCanonical = pinnedPath === undefined ? undefined : canonicalSkillPath(env, validatedPath);
  const pinnedCanonical =
    typeof identity === "object"
      ? identity.canonical
      : userCatalogPath === undefined
        ? undefined
        : persistedCanonicalPath(env, userCatalogPath, false);
  const requireMarkdownFile = needsMarkdownSpelling || isProjectCatalogEntry(source) || userCatalogPath !== undefined;
  const expectedName = catalogNameOf(source) ?? (typeof identity === "string" ? identity : undefined);

  return (retained) => {
    const previous = resolvedTarget.location.key;
    const currentCheckoutRoot = findRepoRoot(env, options.cwd, true);
    if (
      resolveDirectoryKey(env, options.cwd, { value: currentCheckoutRoot }) !== previous ||
      (resolvedTarget.directoryInCheckout !== undefined &&
        (currentCheckoutRoot !== undefined) !== resolvedTarget.directoryInCheckout)
    ) {
      throw new Error("Directory scope base changed while adding the skill; retry the command.");
    }
    const path = pinnedPath ?? validatedPath;
    if (
      pinnedPath !== undefined &&
      (pinnedCanonical !== validatedCanonical || persistedCanonicalPath(env, path, false) !== validatedCanonical)
    ) {
      throw new Error(`Skill path changed while adding ${path}; retry the command.`);
    }
    const savedPath =
      typeof identity === "object"
        ? recheckRetainedDirectoryPath(env, retained, resolvedTarget.context, identity)
        : path;
    if (requireMarkdownFile && !isMarkdownFile(env, savedPath)) {
      throw new Error(`No longer a Markdown file at ${savedPath}; retry the command.`);
    }
    if (!containsSkills(env, savedPath, options, expectedName)) {
      const skill = expectedName === undefined ? "a loadable skill" : `a loadable skill named ${expectedName}`;
      throw new Error(`No longer ${skill} at ${savedPath}; retry the command.`);
    }
  };
}

export function updatePersistedSkill(
  env: SkillEnvironment,
  action: "add" | "remove",
  source: PersistedSkillSource,
  scope: SkillScope,
  options: { cwd: string; agentDir: string },
  resolvedTarget: MutationTarget = mutationTarget(env, scope, options.cwd, options.agentDir),
  validatedPath?: string,
): boolean {
  const spelling = typeof source === "string" ? source : source.source;
  const literal = isLiteralEntry(source);
  if (action === "add") {
    const issue = scopedDriveRelativeIssue(env, scope, spelling, literal);
    if (issue) throw new Error(`Cannot persist ${spelling}: ${issue}.`);
  }
  const context = action === "add" ? resolvedTarget.context : { ...resolvedTarget.context, root: undefined };
  if (
    action === "add" &&
    scope === "repo" &&
    context.root === undefined &&
    looksLikePath(spelling) &&
    !isAnchoredPath(env, expandSavedPath(env, spelling, literal))
  ) {
    throw new Error(
      "Cannot persist a checkout-relative skill without an unambiguous checkout root; use --directory for a directory-local activation.",
    );
  }
  const identity = persistedIdentity(env, spelling, context, action === "add" ? "insertion" : "candidate", literal);
  const needsMarkdownSpelling =
    action === "add" && typeof identity === "object" && isMarkdownFileSpelling(env, identity.path);
  return updatePersistedSkillByIdentity(env, action, source, scope, resolvedTarget, identity, {
    needsMarkdownSpelling,
    ...(action === "add" && scope === "repo" && validatedPath !== undefined
      ? {
          recheckRepoAdd: (config: JsonRecord) => {
            const currentCheckout = findCheckout(env, options.cwd, "repo");
            const currentIdentity = resolveRepoIdentity(env, options.cwd, currentCheckout, true);
            const currentSelected = currentIdentity && configuredRepoIdentity(currentIdentity, config);
            if (
              currentSelected?.key !== resolvedTarget.location.key ||
              repoSkillBase(currentSelected, currentCheckout.value) !== resolvedTarget.context.root
            ) {
              throw new Error("Repository scope bucket changed while adding the skill; retry the command.");
            }
          },
        }
      : {}),
    ...(action === "add" && scope === "directory" && validatedPath !== undefined
      ? {
          recheckDirectoryAdd: directoryAddRecheck(
            env,
            source,
            identity,
            needsMarkdownSpelling,
            resolvedTarget,
            options,
            validatedPath,
          ),
        }
      : {}),
  });
}

type PersistedMatch = "same" | "non-markdown" | undefined;

function addPersistedEntry(
  enabled: unknown[],
  source: PersistedSkillSource,
  match: (entry: unknown) => PersistedMatch,
  needsMarkdownSpelling: boolean,
): { enabled: unknown[]; entry: unknown } {
  if (!needsMarkdownSpelling) {
    const entry = enabled.find((candidate) => match(candidate) === "same");
    return entry === undefined ? { enabled: [...enabled, source], entry: source } : { enabled, entry };
  }

  // Pi merges paths by canonical identity before loading. Replace an older, unusable spelling in place
  // rather than appending an alias that the older entry could shadow.
  const matches = enabled.map(match);
  const same = matches.indexOf("same");
  const replace = same === -1 ? matches.indexOf("non-markdown") : -1;
  if (replace !== -1) enabled[replace] = source;
  const retained = enabled.filter((_, index) => matches[index] !== "non-markdown" || index === replace);
  return {
    enabled: same !== -1 || replace !== -1 ? retained : [...retained, source],
    entry: same === -1 ? source : enabled[same],
  };
}

type PathMatch = {
  index: number;
  stored: string;
  path: string | undefined;
  relative: boolean | undefined;
  projectCatalog: boolean;
  catalogName: string | undefined;
  spelling: boolean;
  expands: boolean;
};

const directoryCatalogPathCollisionMessage = (source: string): string =>
  `${source} matches both a directory catalog skill and an explicit path. Use an exact stored selector from skills active.`;

const multipleDirectoryCatalogPinsMessage = (source: string): string =>
  `${source} matches multiple directory catalog pins. Use an exact stored selector from skills active.`;

function hasMultipleDirectoryCatalogPins(entries: unknown[]): boolean {
  const pins = entries.filter(isProjectCatalogEntry);
  return pins.length > 1 && pins.some((entry) => catalogNameOf(entry) !== undefined);
}

function narrowFixedPathMatches(matches: PathMatch[], source: string, hasRelative: boolean): PathMatch[] {
  if (matches.length <= 1) return matches;
  if (hasRelative && matches.every(({ relative }) => relative)) {
    const spelled = matches.filter(({ spelling }) => spelling);
    if (spelled.length === 0) {
      throw new Error(
        `${source} matches multiple checkout-relative skills. Use an exact stored selector from skills active.`,
      );
    }
    return spelled;
  }
  if (!matches.every(({ expands }) => !expands)) return matches;
  const spelled = matches.filter(({ spelling }) => spelling);
  const narrowed = spelled.length > 0 ? spelled : matches;
  if (new Set(narrowed.map(({ projectCatalog }) => projectCatalog)).size > 1) {
    throw new Error(directoryCatalogPathCollisionMessage(source));
  }
  const catalogPins = narrowed.filter(({ projectCatalog }) => projectCatalog);
  if (catalogPins.length > 1 && catalogPins.some(({ catalogName }) => catalogName !== undefined)) {
    throw new Error(multipleDirectoryCatalogPinsMessage(source));
  }
  if (spelled.length > 0) return spelled;
  if (new Set(matches.map(({ path }) => path)).size > 1) {
    throw new Error(`${source} matches multiple active skills. Use an exact stored selector from skills active.`);
  }
  return matches;
}

function withoutPathMatches(
  enabled: unknown[],
  source: string,
  operand: PersistedIdentity,
  sourceExpands: boolean,
  match: (entry: unknown) => { stored: string; identity: PersistedIdentity } | undefined,
  scope: SkillScope,
  isRelative?: (source: string, literal?: boolean) => boolean,
): unknown[] {
  let matches: PathMatch[] = enabled.flatMap((entry, index) => {
    const result = match(entry);
    if (!result) return [];
    const { stored, identity } = result;
    const literal = isLiteralEntry(entry);
    return [
      {
        index,
        stored,
        path: typeof identity === "object" ? identity.path : undefined,
        relative: isRelative?.(stored, literal),
        projectCatalog: scope === "directory" && isProjectCatalogEntry(entry),
        catalogName: scope === "directory" ? catalogNameOf(entry) : undefined,
        spelling: typeof identity === "object" && typeof operand === "object" && identity.path === operand.path,
        expands: expandsVariables(stored, literal),
      },
    ];
  });
  if (isRelative && new Set(matches.map(({ relative }) => relative)).size > 1) {
    const spelled = matches.filter(({ spelling }) => spelling);
    matches =
      new Set(spelled.map(({ relative }) => relative)).size > 1 && looksLikePath(source)
        ? spelled.filter(({ relative }) => relative === isRelative(source))
        : spelled;
    if (new Set(matches.map(({ relative }) => relative)).size !== 1) {
      throw new Error(
        `${source} matches both anchored and checkout-relative skills. Use a path listed by skills active.`,
      );
    }
  }
  // Preserve canonical alias removal unless it would erase both fixed and variable-based activations.
  if (new Set(matches.map(({ expands }) => expands)).size > 1) {
    matches = matches.filter(({ expands }) => expands === sourceExpands);
  }
  if (new Set(matches.filter(({ expands }) => expands).map(({ stored }) => stored)).size > 1) {
    const exact = matches.filter(({ expands, stored }) => expands && stored === source);
    if (exact.length === 0) {
      throw new Error(`${source} matches multiple variable-based skills. Use the operands from skills active.`);
    }
    matches = exact;
  }
  matches = narrowFixedPathMatches(matches, source, isRelative !== undefined);
  const remove = new Set(matches.map(({ index }) => index));
  return enabled.filter((_, index) => !remove.has(index));
}

function hasDirectoryCatalogLiteralCollision(
  enabled: unknown[],
  literalMatches: unknown[],
  matchesExpanded: (entry: unknown) => boolean,
): boolean {
  const firstCatalog = isProjectCatalogEntry(literalMatches[0]);
  if (literalMatches.some((entry) => isProjectCatalogEntry(entry) !== firstCatalog)) return true;
  return enabled.some(
    (entry) => !isLiteralEntry(entry) && matchesExpanded(entry) && isProjectCatalogEntry(entry) !== firstCatalog,
  );
}

function withoutExactLiteralMatches(
  env: SkillEnvironment,
  enabled: unknown[],
  source: string,
  context: EntryContext,
  operand: PersistedIdentity,
  matchesExpanded: (entry: unknown) => boolean,
): unknown[] | undefined {
  const literalMatches = enabled.filter((entry) => isLiteralEntry(entry) && sourceOf(entry) === source);
  if (literalMatches.length === 0) return undefined;
  const candidate = persistedSpelling(env, source, { ...context, root: undefined }, "candidate", true);
  if (!isAnchoredPath(env, source)) {
    const stored = persistedSpelling(env, source, context, "stored", true);
    if (typeof stored !== "object" || typeof candidate !== "object" || stored.path !== candidate.path) return undefined;
  }
  if (context.scope === "directory") {
    if (hasDirectoryCatalogLiteralCollision(enabled, literalMatches, matchesExpanded)) {
      throw new Error(directoryCatalogPathCollisionMessage(source));
    }
    if (hasMultipleDirectoryCatalogPins(literalMatches)) {
      throw new Error(multipleDirectoryCatalogPinsMessage(source));
    }
  }
  const differentInterpretation =
    operand === exactStoredSpelling ||
    (typeof operand === "object" && typeof candidate === "object" && candidate.path !== operand.path);
  const sameExpandingSpelling =
    expandsVariables(source, false) && enabled.some((entry) => !isLiteralEntry(entry) && sourceOf(entry) === source);
  if (
    sameExpandingSpelling ||
    (differentInterpretation && enabled.some((entry) => !isLiteralEntry(entry) && matchesExpanded(entry)))
  ) {
    throw new Error(
      `${source} matches both a literal and an expanded skill path. Use the operands from skills active.`,
    );
  }
  return enabled.filter((entry) => !isLiteralEntry(entry) || sourceOf(entry) !== source);
}

function expandsVariables(source: string, literal: boolean): boolean {
  return !literal && source.search(environmentVariableReference) !== -1;
}

function directoryBareNameConflictMessage(operand: string, existing: unknown): string {
  const existingPath = userCatalogPathOf(existing);
  if (existingPath === undefined) {
    return `Cannot pin user catalog skill ${operand} for directory scope because catalog skill ${operand} is already active; remove it first.`;
  }
  const location = existingPath ? ` (${existingPath})` : "";
  return `Cannot enable catalog skill ${operand} for directory scope because a user catalog pin for ${operand} is already active${location}; remove it first.`;
}

function matchesCatalogNameEntry(
  entry: unknown,
  stored: string,
  key: string,
  adding: boolean,
  scope: SkillScope,
  sourceUserCatalogPath: string | undefined,
): boolean {
  if (stored === key) {
    return !adding || scope !== "directory" || userCatalogPathOf(entry) === sourceUserCatalogPath;
  }
  return !adding && scope === "directory" && catalogNameOf(entry) === key;
}

function rejectDirectoryCatalogNameConflict(
  scope: SkillScope,
  enabled: unknown[],
  storedSource: PersistedSkillSource,
  operand: PersistedIdentity,
  match: (entry: unknown) => PersistedMatch,
): void {
  if (scope !== "directory" || enabled.some((entry) => match(entry) === "same")) return;
  if (typeof operand === "string") {
    const pinned = enabled.find((entry) => catalogNameOf(entry) === operand);
    if (pinned !== undefined) {
      throw new Error(
        `Cannot enable catalog skill ${operand} for directory scope because a checkout catalog pin for ${operand} is already active (${sourceOf(pinned) ?? operand}); remove it first.`,
      );
    }
    const existing = enabled.find((entry) => sourceOf(entry) === operand);
    if (existing !== undefined) throw new Error(directoryBareNameConflictMessage(operand, existing));
    return;
  }
  const pinnedName = catalogNameOf(storedSource);
  if (pinnedName !== undefined && enabled.some((entry) => sourceOf(entry) === pinnedName)) {
    throw new Error(
      `Cannot pin checkout catalog skill ${pinnedName} for directory scope because catalog skill ${pinnedName} is already active; remove it first.`,
    );
  }
}

function withoutStoredSelectorMatches(
  env: SkillEnvironment,
  enabled: unknown[],
  scope: SkillScope,
  source: string,
  context: EntryContext,
  selector: StoredSelector,
): unknown[] {
  if (selector.kind === "catalog") {
    if (scope !== "directory") return enabled;
    const matches = (entry: unknown): boolean =>
      isProjectCatalogEntry(entry) &&
      sourceOf(entry) === source &&
      (selector.catalogName === undefined || catalogNameOf(entry) === selector.catalogName);
    const matched = enabled.filter(matches);
    if (
      selector.catalogName === undefined &&
      matched.length > 1 &&
      matched.some((entry) => catalogNameOf(entry) !== undefined)
    ) {
      throw new Error(multipleDirectoryCatalogPinsMessage(source));
    }
    return enabled.filter((entry) => !matches(entry));
  }
  const literal = selector.kind === "literal";
  if (scope === "repo" && context.root === undefined && isCheckoutRelativeSkill(env, source, literal)) return enabled;
  return enabled.filter(
    (entry) =>
      sourceOf(entry) !== source ||
      isLiteralEntry(entry) !== literal ||
      (scope === "directory" && isProjectCatalogEntry(entry)),
  );
}

function updatePersistedSkillByIdentity(
  env: SkillEnvironment,
  action: "add" | "remove",
  storedSource: PersistedSkillSource,
  scope: SkillScope,
  { location, context, repoIdentity }: MutationTarget,
  operand: PersistedIdentity,
  {
    needsMarkdownSpelling = false,
    selector,
    recheckDirectoryAdd,
    recheckRepoAdd,
  }: {
    needsMarkdownSpelling?: boolean;
    selector?: StoredSelector;
    recheckDirectoryAdd?: (retained: unknown) => void;
    recheckRepoAdd?: (config: JsonRecord) => void;
  } = {},
): boolean {
  const path = location.path;
  if (path === undefined) throw new Error(`Scope ${scope} has no persisted configuration.`);

  const source = typeof storedSource === "string" ? storedSource : storedSource.source;
  const key = persistedKey(operand);
  const adding = action === "add";
  const sourceExpands = expandsVariables(source, isLiteralEntry(storedSource));
  const sourceProjectCatalog = scope === "directory" && isProjectCatalogEntry(storedSource);
  const sourceCatalogName = sourceProjectCatalog ? catalogNameOf(storedSource) : undefined;
  const sourceUserCatalogPath = scope === "directory" ? userCatalogPathOf(storedSource) : undefined;
  const checkoutRelative =
    scope === "repo" && action === "add"
      ? isCheckoutRelativeSkill(env, source, isLiteralEntry(storedSource))
      : undefined;
  const canRemoveExactSpelling = (stored: string, literal: boolean): boolean =>
    !adding &&
    stored === source &&
    !(scope === "repo" && context.root === undefined && isCheckoutRelativeSkill(env, stored, literal));
  const canDeduplicate = (entry: unknown, stored: string, literal: boolean): boolean => {
    // A directory catalog pin is trust-gated while an explicit path activation is not.
    if (scope === "directory" && isProjectCatalogEntry(entry) !== sourceProjectCatalog) return false;
    if (sourceProjectCatalog) {
      const existingName = catalogNameOf(entry);
      if (existingName !== undefined && sourceCatalogName !== undefined && existingName !== sourceCatalogName) {
        return false;
      }
    }
    if (sourceExpands !== expandsVariables(stored, literal)) return false;
    // Only the same variable spelling is a repeat, regardless of where other spellings point today.
    if (sourceExpands) return stored === source;
    // One spelling follows the checkout and requires trust; the other works independently of the checkout.
    return checkoutRelative === undefined || isCheckoutRelativeSkill(env, stored, literal) === checkoutRelative;
  };
  const matchingIdentity = (entry: unknown): { stored: string; identity: PersistedIdentity } | undefined => {
    const stored = sourceOf(entry);
    if (key === undefined || stored === undefined) return undefined;
    const literal = isLiteralEntry(entry);
    if (key === exactStoredSpelling) {
      return canRemoveExactSpelling(stored, literal) ? { stored, identity: key } : undefined;
    }
    // Catalog names are a distinct namespace; comparing them never needs to access the filesystem.
    if (typeof operand !== "object") {
      return matchesCatalogNameEntry(entry, stored, key, adding, scope, sourceUserCatalogPath)
        ? { stored, identity: key }
        : undefined;
    }
    if (!looksLikePath(stored)) return undefined;
    if (adding && !canDeduplicate(entry, stored, literal)) return undefined;
    if (adding && sourceExpands) return { stored, identity: operand };
    const identity = comparableStoredIdentity(env, stored, context, literal, adding ? "dedupe" : "stored");
    return persistedKey(identity) === key ? { stored, identity } : undefined;
  };
  const match = (entry: unknown): PersistedMatch => {
    const found = matchingIdentity(entry);
    if (!found) return undefined;
    const { stored, identity } = found;
    if (!needsMarkdownSpelling || typeof identity !== "object" || isMarkdownFileSpelling(env, identity.path)) {
      return "same";
    }
    // Variable-based and checkout-relative repo entries can point to a different skill in another context.
    if (checkoutRelative || expandsVariables(stored, isLiteralEntry(entry))) return undefined;
    return "non-markdown";
  };
  const withoutMatches = (enabled: unknown[]): unknown[] => {
    if (selector) return withoutStoredSelectorMatches(env, enabled, scope, source, context, selector);
    const exact = withoutExactLiteralMatches(
      env,
      enabled,
      source,
      context,
      operand,
      (entry) => matchingIdentity(entry) !== undefined,
    );
    if (exact) return exact;
    if (typeof operand !== "object" && operand !== exactStoredSpelling) {
      if (scope === "directory" && hasMultipleDirectoryCatalogPins(enabled.filter(matchingIdentity))) {
        throw new Error(multipleDirectoryCatalogPinsMessage(source));
      }
      return enabled.filter((entry) => !matchingIdentity(entry));
    }
    const isRelative =
      typeof operand === "object" && scope === "repo"
        ? (stored: string, literal?: boolean) => isCheckoutRelativeSkill(env, stored, literal)
        : undefined;
    return withoutPathMatches(enabled, source, operand, sourceExpands, matchingIdentity, scope, isRelative);
  };

  return withSkillConfigLock(env, path, () => {
    rejectRedirectedRemovalBase(env, action, scope, location.key);
    const config = readJson(env, path);
    if (repoIdentity && configuredRepoIdentity(repoIdentity, config).key !== location.key) {
      throw new Error("Repository scope bucket changed while waiting to write; retry the command.");
    }
    recheckRepoAdd?.(config);
    const existing = location.key === undefined ? config : config[location.key];
    const target: JsonRecord = location.key === undefined ? config : isObjectRecord(existing) ? existing : {};

    const enabled = enabledEntries(target);
    let addedEntry: unknown;
    if (action === "add") {
      rejectDirectoryCatalogNameConflict(scope, enabled, storedSource, operand, match);
      const added = addPersistedEntry(enabled, storedSource, match, needsMarkdownSpelling);
      target.enabled = added.enabled;
      addedEntry = added.entry;
    } else {
      const retained = withoutMatches(enabled);
      if (retained.length === enabled.length) return false;
      target.enabled = retained;
    }

    // Directory keys are paths, one per checkout, worktree, or plain directory ever used, so a key is dropped
    // once nothing is enabled under it. Keys are never pruned for a directory that no longer exists: such a key
    // is inert, and the directory may only be temporarily unavailable, such as on an unmounted volume.
    if (location.key !== undefined && scope === "directory" && enabledEntries(target).length === 0) {
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- the key is a path, so a Map-shaped object is the stored format
      delete config[location.key];
    } else if (location.key !== undefined) config[location.key] = target;
    // The captured directory may disappear or redirect while a command waits for the lock or runs its Git probe.
    const ensureDirectoryBaseAvailable = (): void => {
      if (
        action === "add" &&
        scope === "directory" &&
        location.key !== undefined &&
        !directoryBaseAvailable(env, { key: location.key, resolved: true })
      ) {
        throw new Error(
          `Directory scope base is unavailable: ${location.key} (missing or no longer canonical; retry the command).`,
        );
      }
    };
    ensureDirectoryBaseAvailable();
    recheckDirectoryAdd?.(addedEntry);
    ensureDirectoryBaseAvailable();
    writeJson(env, path, config);
    return true;
  });
}

/**
 * Compares remove operands relative to cwd, while stored entries resolve against their scope's base.
 * A path operand is expanded once; its resolved path may itself contain literal variable syntax.
 * A bare name tries the catalog name first, then the cwd-relative path, even if that path was deleted.
 */
function removePersistedSkill(
  env: SkillEnvironment,
  source: string,
  scope: SkillScope,
  resolvedTarget: MutationTarget,
  selector?: StoredSelector,
): boolean {
  if (selector)
    return updatePersistedSkillByIdentity(env, "remove", source, scope, resolvedTarget, undefined, { selector });
  const { context } = resolvedTarget;
  const operand = persistedIdentity(env, source, { ...context, root: undefined }, "candidate");
  const remove = (identity: PersistedIdentity): boolean =>
    updatePersistedSkillByIdentity(env, "remove", source, scope, resolvedTarget, identity);
  if (remove(operand)) return true;
  if (operand === exactStoredSpelling || looksLikePath(source)) return false;
  const path = env.resolvePath(source, context.cwd, { trim: true });
  return remove({ path, canonical: canonicalSkillPath(env, path) });
}

export function getActiveSkillEntries(env: SkillEnvironment, options: ActiveSkillEntriesOptions): ActiveSkillEntry[] {
  return readActiveSkillEntries(env, options).entries;
}

/**
 * `strictDirectory` defaults to `strict`. Listing passes `false` so directory configuration and Git
 * discovery failures are reported through `onWarn` while the other scopes still list.
 * Mutations use their own strict reads.
 */
function readActiveSkillEntries(
  env: SkillEnvironment,
  { cwd, agentDir, strict = false, onWarn }: ActiveSkillEntriesOptions,
  strictDirectory = strict,
): {
  entries: ActiveSkillEntry[];
  directory: DirectoryKey | undefined;
  directoryKey: string | undefined;
  repoRoot: string | undefined;
} {
  const entries: ActiveSkillEntry[] = [];
  const safeRead = (path: string, strictRead = strict): JsonRecord => {
    try {
      return readJson(env, path);
    } catch (error) {
      if (strictRead) throw error;
      onWarn?.(`Ignoring skill configuration: ${error instanceof Error ? error.message : String(error)}`);
      return {};
    }
  };

  const append = (scope: PersistedScope, config: unknown): void => {
    for (const entry of enabledEntries(config)) {
      const source = sourceOf(entry);
      if (source === undefined) continue;
      if (!source.trim()) {
        onWarn?.(`Ignoring an empty active skill path in ${scope} scope`);
        continue;
      }
      const active: ActiveSkillEntry = { scope, source };
      if (isLiteralEntry(entry)) active.literal = true;
      const userCatalogPath = userCatalogPathOf(entry);
      if (scope === "directory" && isProjectCatalogEntry(entry)) {
        active.projectCatalog = true;
        const catalogName = catalogNameOf(entry);
        if (catalogName !== undefined) active.catalogName = catalogName;
      } else if (scope === "directory" && userCatalogPath !== undefined) {
        active.userCatalogPath = userCatalogPath;
      }
      entries.push(active);
    }
  };
  append("global", safeRead(env.path.join(agentDir, "skills.json")));
  const directoryConfig = safeRead(env.path.join(agentDir, "directory-skills.json"), strictDirectory);
  const needsDirectoryKey = Object.keys(directoryConfig).length > 0;

  // One checkout lookup selects the repository bucket, keys the directory bucket and supplies the base for
  // relative repository entries, so a checkout that appears or changes in between cannot pair one checkout's
  // entries with another's root. Discovery is strict only when a directory key depends on it.
  let discovery: CheckoutDiscovery;
  try {
    discovery = findCheckout(env, cwd, needsDirectoryKey);
  } catch (error) {
    discovery = { error };
  }
  const checkout = "value" in discovery ? discovery : repositoryFallbackCheckout(env, cwd);
  const identity = resolveRepoIdentity(env, cwd, checkout);
  const repoConfig = identity ? safeRead(env.path.join(agentDir, "repo-skills.json")) : {};
  const selected = identity && configuredRepoIdentity(identity, repoConfig);
  const repoRoot = repoSkillBase(selected, checkout.value);
  if (selected) append("repo", repoConfig[selected.key]);

  // Directory entries come last, so on a name collision between different files the broader scope's skill
  // loads first and wins, as global already does over repository.
  const directory = needsDirectoryKey ? readDirectoryKey(env, cwd, discovery, strictDirectory, onWarn) : undefined;
  const directoryKey = directory?.key;
  // A running loader can retain a cwd that no longer exists. Leave its saved entries alone, but do not
  // activate them even if the entries themselves point to paths that still exist outside the base.
  if (directory !== undefined && directoryBaseAvailable(env, directory))
    append("directory", directoryConfig[directory.key]);
  return { entries, directory, directoryKey, repoRoot };
}

/** The result of one checkout-root lookup: the root (undefined outside a checkout), or why discovery failed. */
type CheckoutDiscovery = Checkout | { error: unknown };

/**
 * After strict discovery fails, retry the same probe best-effort for repository scope only; directory entries stay
 * skipped. One Git process reports the root with its Git directory, so remote lookups stay pinned to the metadata
 * that names the root even when `core.worktree` places the worktree outside it. If the retry fails too, look up
 * remotes from cwd without a root, which keeps anchored entries but not checkout-relative ones.
 */
function repositoryFallbackCheckout(env: SkillEnvironment, cwd: string): Checkout {
  try {
    return findCheckout(env, cwd);
  } catch {
    return { value: undefined };
  }
}

function readDirectoryKey(
  env: SkillEnvironment,
  cwd: string,
  discovery: CheckoutDiscovery,
  strict: boolean,
  onWarn: ActiveSkillEntriesOptions["onWarn"],
): DirectoryKey | undefined {
  // Outside Git, key by cwd. Captured metadata without a worktree is not a plain directory.
  if ("value" in discovery && (discovery.value !== undefined || discovery.gitDir === undefined))
    return captureDirectoryKey(env, cwd, discovery);
  if ("value" in discovery) return undefined; // Bare repositories have no directory-scope base.
  const error = discovery.error;
  if (strict) throw error;
  onWarn?.(`Ignoring directory skills: ${error instanceof Error ? error.message : String(error)}`);
  return undefined;
}

function hasRepositoryRelativeEntry(
  env: SkillEnvironment,
  config: JsonRecord,
  key: string,
  mode: "current" | "potential",
): boolean {
  return enabledEntries(config[key]).some((entry) => {
    const source = sourceOf(entry);
    if (!source?.trim() || !looksLikePath(source)) return false;
    const literal = isLiteralEntry(entry);
    if (mode === "potential" && !isAnchoredPath(env, source.trim())) {
      // Skip intrinsically invalid spellings, but an expanding entry can be valid with a different environment.
      return !scopedDriveRelativeIssue(env, "repo", source, true);
    }
    return !scopedDriveRelativeIssue(env, "repo", source, literal) && isCheckoutRelativeSkill(env, source, literal);
  });
}

function repositoryEntryStatus(
  env: SkillEnvironment,
  cwd: string,
  config: JsonRecord,
  checkout: Checkout,
  mode: "current" | "potential",
): "present" | "absent" | "unknown" {
  let key: string | undefined;
  try {
    const identity = resolveRepoIdentity(env, cwd, checkout, true);
    const selected = identity && configuredRepoIdentity(identity, config);
    key = selected?.key;
    if (repoSkillBase(selected, checkout.value) === undefined) return "absent";
  } catch {
    // Neither startup nor an implicit trust write may treat failed discovery as confirmed absence.
    return "unknown";
  }
  return key && hasRepositoryRelativeEntry(env, config, key, mode) ? "present" : "absent";
}

function directoryCatalogPinStatus(
  env: SkillEnvironment,
  cwd: string,
  config: JsonRecord,
  checkout: Checkout,
  mode: "current" | "potential",
): "present" | "absent" | "unknown" {
  // Bare repositories have no directory-scope base.
  if (checkout.value === undefined && checkout.gitDir !== undefined) return "absent";
  const base = env.path.resolve(checkout.value ?? cwd);
  let key = base;
  if (env.fs.existsSync(base)) {
    try {
      key = env.fs.realpathSync(base);
    } catch (error) {
      const code = errorCode(error);
      if (code !== "ENOENT" && code !== "ENOTDIR") return "unknown";
    }
  }
  const present = enabledEntries(config[key]).some((entry) => {
    if (!isProjectCatalogEntry(entry)) return false;
    const source = sourceOf(entry);
    if (!source?.trim()) return false;
    const literal = mode === "potential" ? true : isLiteralEntry(entry);
    return !scopedDriveRelativeIssue(env, "directory", source, literal);
  });
  return present ? "present" : "absent";
}

/**
 * Whether persisted skill configuration has an enabled trust-gated entry for this directory (a checkout-relative
 * repository entry or a directory catalog pin), or discovery was inconclusive. The potential check also considers
 * unanchored variable spellings, since the next session can expand them differently.
 *
 * Such entries load files from the current checkout, so they count as trust-requiring project resources.
 * Loading skips unreadable configuration, but an implicit trust decision would outlive its repair.
 */
export function repositoryRelativeSkillStatus(
  env: SkillEnvironment,
  cwd: string,
  agentDir: string,
  mode: "current" | "potential" = "current",
): "present" | "absent" | "unknown" {
  let repoConfig: JsonRecord;
  let directoryConfig: JsonRecord;
  try {
    repoConfig = readJson(env, env.path.join(agentDir, "repo-skills.json"));
    directoryConfig = readJson(env, env.path.join(agentDir, "directory-skills.json"));
  } catch {
    return "unknown";
  }
  const hasRepoConfig = Object.keys(repoConfig).length > 0;
  const hasDirectoryPins = Object.values(directoryConfig).some((bucket) =>
    enabledEntries(bucket).some((entry) => isProjectCatalogEntry(entry)),
  );
  if (!hasRepoConfig && !hasDirectoryPins) return "absent";
  let checkout: Checkout;
  try {
    checkout = findCheckout(env, cwd, hasRepoConfig ? "repo" : true);
  } catch {
    // Neither startup nor an implicit trust write may treat failed discovery as confirmed absence.
    return "unknown";
  }
  const repoStatus = hasRepoConfig ? repositoryEntryStatus(env, cwd, repoConfig, checkout, mode) : "absent";
  const directoryStatus = hasDirectoryPins
    ? directoryCatalogPinStatus(env, cwd, directoryConfig, checkout, mode)
    : "absent";
  if (repoStatus === "unknown" || directoryStatus === "unknown") return "unknown";
  return repoStatus === "present" || directoryStatus === "present" ? "present" : "absent";
}

type CatalogScope = "user" | "checkout" | "cwd";
type CatalogDirectory = { dir: string; catalogScope: CatalogScope };

function getProjectAgentSkillDirEntries(env: SkillEnvironment, cwd: string): CatalogDirectory[] {
  const dirs: CatalogDirectory[] = [];
  const repoRoot = findRepoRoot(env, cwd);
  const resolvedCwd = env.path.resolve(cwd);
  if (!env.fs.existsSync(resolvedCwd)) return dirs;

  let stopAt: string | undefined;
  let current: string;
  try {
    stopAt = repoRoot ? env.fs.realpathSync(env.path.resolve(repoRoot)) : undefined;
    current = env.fs.realpathSync(resolvedCwd);
  } catch {
    // A checkout or cwd may disappear after discovery. Skip ancestor search rather than guessing its boundary.
    return dirs;
  }
  for (;;) {
    if (stopAt !== undefined) {
      const fromRoot = env.path.relative(stopAt, current);
      if (fromRoot === ".." || fromRoot.startsWith(`..${env.path.sep}`) || env.path.isAbsolute(fromRoot)) break;
    }
    // Only `<checkoutRoot>/.agents/skills` is searched from every working directory in that checkout.
    dirs.push({
      dir: env.path.join(current, ".agents", "skills"),
      catalogScope: current === stopAt ? "checkout" : "cwd",
    });
    if (current === stopAt) break;
    const parent = env.path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return dirs;
}

function getSkillCatalogDirEntries(
  env: SkillEnvironment,
  { cwd, agentDir, projectTrusted = false }: { cwd: string; agentDir: string; projectTrusted?: boolean },
): CatalogDirectory[] {
  const dirs: CatalogDirectory[] = [
    { dir: env.path.join(agentDir, "skills"), catalogScope: "user" },
    { dir: env.path.join(env.homedir(), ".agents", "skills"), catalogScope: "user" },
  ];
  if (projectTrusted) {
    dirs.push(
      { dir: env.path.join(cwd, env.configDirName, "skills"), catalogScope: "cwd" },
      ...getProjectAgentSkillDirEntries(env, cwd),
    );
  }
  return dirs;
}

export function getSkillCatalogDirs(
  env: SkillEnvironment,
  options: { cwd: string; agentDir: string; projectTrusted?: boolean },
): string[] {
  return getSkillCatalogDirEntries(env, options).map(({ dir }) => dir);
}

type CatalogSkillEntry = CatalogSkill & { catalogScope: CatalogScope };

async function getSkillCatalogEntries(
  env: SkillEnvironment,
  { cwd, agentDir, settingsManager, resolvedSkillResources }: SkillCatalogOptions,
): Promise<CatalogSkillEntry[]> {
  const manager = settingsManager ?? env.createSettingsManager(cwd, agentDir);
  const found = new Map<string, CatalogSkillEntry>();
  const addSkills = (skills: CatalogSkill[], catalogScope: CatalogScope): void => {
    for (const skill of skills) {
      if (!found.has(skill.name)) found.set(skill.name, { ...skill, catalogScope });
    }
  };

  for (const { dir, catalogScope } of getSkillCatalogDirEntries(env, {
    cwd,
    agentDir,
    projectTrusted: manager.isProjectTrusted(),
  })) {
    addSkills(env.loadSkillsFromDir({ dir, source: "path" }).skills, catalogScope);
  }

  const resolved =
    resolvedSkillResources ?? (await env.resolvePackageResources({ cwd, agentDir, settingsManager: manager })).skills;
  const addResolvedSkills = (resources: ResolvedSkillResource[]): void => {
    const enabled = resources.filter((resource) => resource.enabled);
    if (enabled.length === 0) {
      addSkills(env.loadSkills({ cwd, agentDir, skillPaths: [], includeDefaults: false }).skills, "user");
      return;
    }
    // Partition into contiguous runs of project-scoped vs user-scoped resources so precedence stays identical
    // while recording whether the winning skill only exists in this working directory's project settings.
    let start = 0;
    while (start < enabled.length) {
      const project = enabled[start]?.metadata.scope === "project";
      let end = start + 1;
      while (end < enabled.length && (enabled[end]?.metadata.scope === "project") === project) end += 1;
      const paths = enabled.slice(start, end).map((resource) => resource.path);
      addSkills(
        env.loadSkills({ cwd, agentDir, skillPaths: paths, includeDefaults: false }).skills,
        project ? "cwd" : "user",
      );
      start = end;
    }
  };

  addResolvedSkills(resolved.filter((resource) => resource.metadata.origin === "package"));
  addResolvedSkills(
    resolved.filter((resource) => resource.metadata.origin === "top-level" && resource.metadata.source === "local"),
  );

  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function getSkillCatalog(env: SkillEnvironment, options: SkillCatalogOptions): Promise<CatalogSkill[]> {
  return (await getSkillCatalogEntries(env, options)).map(({ name, description, filePath }) => ({
    name,
    description,
    filePath,
  }));
}

type SkillSourceResolution = { normalized: string; resolved: string | undefined; catalogScope?: CatalogScope };

async function resolveSkillSource(
  env: SkillEnvironment,
  source: string,
  options: SkillCatalogOptions,
): Promise<SkillSourceResolution> {
  if (looksLikePath(source)) {
    const resolvedPath = resolveSkillPath(env, source, options.cwd);
    if (!env.fs.existsSync(resolvedPath)) return { normalized: resolvedPath, resolved: undefined };
    // Preserve the concrete path validation error for spellings that Pi would trim.
    if (!skillLoadPathIssue(resolvedPath) && !containsSkills(env, resolvedPath, options)) {
      throw new Error(`No loadable skill found at ${source}.`);
    }
    return { normalized: resolvedPath, resolved: resolvedPath };
  }
  const resolvedPath = env.resolvePath(source, options.cwd, { trim: true });

  // Build the catalog once, then use it both to prefer catalog names over same-named local folders and to
  // resolve the selected skill. A bare local folder is retained as a path only when no catalog entry wins.
  const catalog = await getSkillCatalogEntries(env, options);
  const catalogSkill = catalog.find((skill) => skill.name === source);
  const normalized = containsSkills(env, resolvedPath, options) && !catalogSkill ? resolvedPath : source;
  const isCatalogName = normalized === source;
  return {
    normalized,
    resolved: isCatalogName ? catalogSkill?.filePath : resolvedPath,
    ...(catalogSkill ? { catalogScope: catalogSkill.catalogScope } : {}),
  };
}

function commandName(allowSession = false): string {
  return allowSession ? "/skills" : "pi skills";
}

export function usage(allowSession = false): string[] {
  const command = commandName(allowSession);
  const scopes = scopeList(allowSession);
  return [
    `Usage: ${command} <active|list|search|add|remove${allowSession ? "|reload" : ""}>`,
    `  ${command} active`,
    `  ${command} list`,
    `  ${command} search <query>`,
    `  ${command} add <skill-or-path> ${scopes}`,
    `  ${command} remove <skill-or-path> ${scopes}`,
    `  ${command} remove <--global|--repo|--directory> <--stored-literal|--stored-expanding|--stored-catalog[=<name>]> -- <saved-spelling>`,
    ...(allowSession ? [`  ${command} reload`] : []),
  ];
}

function anchoredRepoEntryPaths(
  env: SkillEnvironment,
  entries: ActiveSkillEntry[],
  cwd: string,
  repoRoot: string | undefined,
): Set<string> {
  const paths = new Set<string>();
  for (const entry of entries) {
    if (entry.scope !== "repo" || isCheckoutRelativeSkill(env, entry.source, entry.literal)) continue;
    // This comparison only uses resolved spelling, not realpath identity.
    const spelling = persistedSpelling(
      env,
      entry.source,
      { cwd, scope: "repo", root: repoRoot },
      "stored",
      entry.literal === true,
    );
    if (typeof spelling === "object") paths.add(spelling.path);
  }
  return paths;
}

function quotePosix(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

function quotePowerShell(value: string): string {
  return `'${value.replace(/['‘’‚‛]/g, "$&$&")}'`;
}

function separatedRemovalCommand(
  { scope, source }: ActiveSkillEntry,
  surface: string,
  interactive: boolean | undefined,
  selector?: { flag: string; quoteFlag: boolean },
): string {
  const flag = selector?.flag;
  if (interactive && (source.trim() !== source || /[\r\n]/.test(source) || (flag !== undefined && /\s/.test(flag)))) {
    return `${JSON.stringify(source)} (exact spelling; remove from the CLI)`;
  }
  const command = (operand: string, selectorFlag = flag) =>
    `${surface} remove --${scope}${selectorFlag === undefined ? "" : ` ${selectorFlag}`} -- ${operand}`;
  if (interactive || (selector === undefined && /^[A-Za-z0-9._@-]+$/.test(source))) {
    return `${source} (remove with: ${command(source)})`;
  }
  const shell = (quote: (value: string) => string) =>
    command(quote(source), selector?.quoteFlag ? quote(selector.flag) : flag);
  return `${source} (POSIX shell: ${shell(quotePosix)}; PowerShell: ${shell(quotePowerShell)})`;
}

function storedRemovalCommand(entry: ActiveSkillEntry, surface: string, interactive: boolean | undefined): string {
  const { catalogName, literal, projectCatalog } = entry;
  const flag = projectCatalog
    ? catalogName !== undefined
      ? `--stored-catalog=${catalogName}`
      : "--stored-catalog"
    : literal
      ? "--stored-literal"
      : "--stored-expanding";
  const quoteFlag = projectCatalog === true && catalogName !== undefined && /[^A-Za-z0-9._@-]/.test(catalogName);
  return separatedRemovalCommand(entry, surface, interactive, { flag, quoteFlag });
}

function hasDistinctPathModes(entries: ActiveSkillEntry[]): boolean {
  const literal = new Set(entries.map((entry) => entry.literal === true));
  const catalog = new Set(entries.map((entry) => entry.projectCatalog === true));
  const catalogPins = entries.filter((entry) => entry.projectCatalog === true);
  const multipleNamedCatalogPins =
    catalogPins.length > 1 && catalogPins.some((entry) => entry.catalogName !== undefined);
  const expanding = entries.filter(({ source, literal }) => expandsVariables(source, literal === true));
  return (
    literal.size > 1 ||
    catalog.size > 1 ||
    multipleNamedCatalogPins ||
    (expanding.length > 0 && expanding.length < entries.length) ||
    new Set(expanding.map(({ source }) => source)).size > 1
  );
}

function isRepoPath({ scope, source }: ActiveSkillEntry): boolean {
  return scope === "repo" && looksLikePath(source);
}

function hasVariableRepoPath(entry: ActiveSkillEntry): boolean {
  return isRepoPath(entry) && expandsVariables(entry.source, entry.literal ?? false);
}

function hasStoredRemovalCollision(group: ActiveSkillEntry[]): boolean {
  return hasDistinctPathModes(group) || new Set(group.map(({ source }) => source)).size > 1;
}

function entriesNeedingStoredRemoval(
  env: SkillEnvironment,
  entries: ActiveSkillEntry[],
  cwd: string,
  baseOf: (scope: SkillScope) => string | undefined,
): Set<ActiveSkillEntry> {
  // A canonical-path operand does not reliably identify which stored spelling to remove in a mixed group.
  // Separate repository trust classes: ordinary removal already distinguishes those by spelling.
  // A resolved operand can name a different activation after variables change.
  const exact = new Set(
    entries.filter(
      ({ scope, source, literal }) =>
        (scope === "directory" && expandsVariables(source, false)) ||
        (scope === "global" && expandsVariables(source, literal ?? false) && /\s/.test(source)),
    ),
  );
  const repoHasVariablePaths = entries.some(hasVariableRepoPath);
  if (repoHasVariablePaths) for (const entry of entries.filter(isRepoPath)) exact.add(entry);
  markDirectoryCatalogNameCollisions(entries, exact);
  markStoredRemovalCollisions(env, entries, cwd, baseOf, exact);
  return exact;
}

function markDirectoryCatalogNameCollisions(entries: ActiveSkillEntry[], exact: Set<ActiveSkillEntry>): void {
  // Moving a skill can leave pins at different paths that share the same removal alias.
  const firstByName = new Map<string, ActiveSkillEntry>();
  for (const entry of entries) {
    if (entry.scope !== "directory" || entry.catalogName === undefined) continue;
    const first = firstByName.get(entry.catalogName);
    if (first === undefined) firstByName.set(entry.catalogName, entry);
    else {
      exact.add(first);
      exact.add(entry);
    }
  }
}

function markStoredRemovalCollisions(
  env: SkillEnvironment,
  entries: ActiveSkillEntry[],
  cwd: string,
  baseOf: (scope: SkillScope) => string | undefined,
  exact: Set<ActiveSkillEntry>,
): void {
  const pathGroups = new Map<string, ActiveSkillEntry[]>();
  for (const entry of entries) {
    const { scope, source, literal } = entry;
    if (scope === "repo" && exact.has(entry)) continue;
    let identity: PersistedIdentity;
    try {
      identity = persistedIdentity(env, source, { cwd, scope, root: baseOf(scope) }, "stored", literal);
    } catch {
      // Exact stored removal does not need a path lookup. Do not lose the other rows to a failed realpath.
      exact.add(entry);
      continue;
    }
    if (typeof identity !== "object") continue;
    const checkoutRelative = scope === "repo" && isCheckoutRelativeSkill(env, source, literal);
    if (!checkoutRelative && identity.path !== identity.canonical) exact.add(entry);
    const key = `${scope}:${checkoutRelative ? "relative" : "other"}:${identity.canonical}`;
    const group = pathGroups.get(key) ?? [];
    group.push(entry);
    pathGroups.set(key, group);
  }
  [...pathGroups.values()].filter(hasStoredRemovalCollision).forEach((group) => {
    group.forEach((entry) => exact.add(entry));
  });
}

function runActiveCommand(
  env: SkillEnvironment,
  rest: string[],
  surface: string,
  options: SkillCommandOptions,
): SkillCommandResult {
  if (rest.length !== 0) throw new Error(`Usage: ${surface} active`);
  const warnings: string[] = [];
  const { entries, directoryKey, repoRoot } = readActiveSkillEntries(
    env,
    { ...options, strict: true, onWarn: (message) => warnings.push(message) },
    false,
  );
  const baseOf = (scope: SkillScope): string | undefined =>
    scope === "directory" ? directoryKey : scope === "repo" ? repoRoot : undefined;
  /**
   * A single-token `file://` operand, an exact selector if verification fails, or undefined. A URL is offered only when `remove`
   * would resolve it to the same entry key, so variable expansion and invalid or unresolvable entries keep
   * their stored spelling. `$` is encoded because the slash command expands variables before decoding URLs.
   */
  const verifiedRemovalOperand = (entry: ActiveSkillEntry): string | undefined => {
    const { source, scope, literal } = entry;
    const root = baseOf(scope);
    if (!looksLikePath(source)) return undefined;
    const context: EntryContext = { cwd: options.cwd, scope, root };
    try {
      const identity = persistedIdentity(env, source, context, "stored", literal);
      if (typeof identity !== "object") return undefined;
      if ((scope === "directory" || scope === "global") && identity.path !== identity.canonical) {
        return storedRemovalCommand(entry, surface, options.allowSession);
      }
      // Repository removal uses the resolved spelling to distinguish trust classes that share a real path.
      const path = scope === "repo" ? identity.path : identity.canonical;
      if (!env.path.isAbsolute(path)) return undefined;
      const url = env.toFileUrl(path).replaceAll("$", "%24");
      const candidate = persistedIdentity(env, url, context, "candidate");
      if (typeof candidate !== "object" || candidate.canonical !== identity.canonical) return undefined;
      return scope !== "repo" || candidate.path === path ? url : undefined;
    } catch {
      return storedRemovalCommand(entry, surface, options.allowSession);
    }
  };
  // The interactive command splits its arguments on whitespace; the CLI receives shell-quoted operands.
  const splitsInSession = (text: string): boolean => options.allowSession === true && /\s/.test(text);
  const literalSpellings = new Map<SkillScope, Set<string>>();
  for (const { literal, scope, source } of entries) {
    if (!literal) continue;
    const spellings = literalSpellings.get(scope) ?? new Set<string>();
    spellings.add(source);
    literalSpellings.set(scope, spellings);
  }
  const stored = (entry: ActiveSkillEntry): string => {
    if (entry.source.startsWith("--")) {
      return entry.userCatalogPath !== undefined || literalSpellings.get(entry.scope)?.has(entry.source)
        ? storedRemovalCommand(entry, surface, options.allowSession)
        : separatedRemovalCommand(entry, surface, options.allowSession);
    }
    if (literalSpellings.get(entry.scope)?.has(entry.source)) {
      if (expandsVariables(entry.source, entry.literal === true)) {
        return storedRemovalCommand(entry, surface, options.allowSession);
      }
      return verifiedRemovalOperand(entry) ?? storedRemovalCommand(entry, surface, options.allowSession);
    }
    return splitsInSession(entry.source) ? (verifiedRemovalOperand(entry) ?? entry.source) : entry.source;
  };
  const anchoredRepoPaths = anchoredRepoEntryPaths(env, entries, options.cwd, repoRoot);
  const usableOperand = (path: string, absolute: string, allowInteractiveSpaces = false): boolean => {
    if (options.allowSession) {
      if (/[\r\n]/.test(path)) return false;
      if (allowInteractiveSpaces ? hasDisallowedInteractiveFlag(path) : /\s/.test(path)) return false;
    }
    return !expandsToEmptyPath(env, path) && resolveSkillPath(env, path, options.cwd) === absolute;
  };

  const interactiveLiteralOperand = (path: string, absolute: string): string | undefined => {
    if (!options.allowSession || /[\r\n]/.test(path) || path.trim() !== path) return undefined;
    if (!hasDisallowedInteractiveFlag(path)) return undefined;
    if (resolveSkillPath(env, path, options.cwd) !== absolute || !isCheckoutRelativeSkill(env, path)) {
      return undefined;
    }
    return `${path} (remove with: ${surface} remove --repo -- ${path})`;
  };

  const relativeCollisionFallback = (
    source: string,
    root: string,
    absolute: string,
    relative: string,
  ): string | undefined => {
    // An expanded path may contain literal variable references. Prefix the saved spelling instead so
    // remove can expand it once, then check that it names the same checkout-relative entry from cwd.
    const toRoot = env.path.relative(options.cwd, root).split(env.path.sep).join("/");
    const rebased = toRoot === "" || env.path.isAbsolute(toRoot) ? undefined : `./${toRoot}/${source.trim()}`;
    if (rebased !== undefined && usableOperand(rebased, absolute, true) && isCheckoutRelativeSkill(env, rebased)) {
      return rebased;
    }
    const literal =
      interactiveLiteralOperand(relative, absolute) ??
      interactiveLiteralOperand(source, absolute) ??
      (rebased === undefined ? undefined : interactiveLiteralOperand(rebased, absolute));
    return literal;
  };

  const collisionOperand = (entry: ActiveSkillEntry, root: string, absolute: string, relative: string) =>
    entry.literal
      ? storedRemovalCommand(entry, surface, options.allowSession)
      : relativeCollisionFallback(entry.source, root, absolute, relative);

  const exactRemovalEntries = entriesNeedingStoredRemoval(env, entries, options.cwd, baseOf);

  const rebasedOperand = (entry: ActiveSkillEntry, root: string, absolute: string): string => {
    const { source, scope } = entry;
    if (absolute.search(environmentVariableReference) !== -1) {
      return storedRemovalCommand(entry, surface, options.allowSession);
    }
    // When an anchored repo entry also resolves to this path, an anchored operand would select that entry.
    const anchoredCollision = scope === "repo" && anchoredRepoPaths.has(absolute);
    if (!anchoredCollision && usableOperand(absolute, absolute)) return absolute;
    const relative = `./${env.path.relative(options.cwd, absolute)}`;
    if (
      usableOperand(relative, absolute, anchoredCollision) &&
      (!anchoredCollision || isCheckoutRelativeSkill(env, relative))
    ) {
      return relative;
    }
    const fallback = anchoredCollision ? undefined : verifiedRemovalOperand(entry);
    if (fallback !== undefined) return fallback;
    if (
      usableOperand(source, absolute, anchoredCollision) &&
      (!anchoredCollision || isCheckoutRelativeSkill(env, source))
    ) {
      return source;
    }
    const collisionFallback = anchoredCollision ? collisionOperand(entry, root, absolute, relative) : undefined;
    if (collisionFallback !== undefined) return collisionFallback;
    return `${source} (relative to ${root})`;
  };

  const operand = (entry: ActiveSkillEntry): string => {
    const { source, scope, literal } = entry;
    if (scope === "repo" && repoRoot === undefined && isCheckoutRelativeSkill(env, source, literal)) {
      return `${source} (requires a checkout with the same repository key)`;
    }
    if (exactRemovalEntries.has(entry)) return storedRemovalCommand(entry, surface, options.allowSession);
    if (scope === "global" || !looksLikePath(source) || scopedDriveRelativeIssue(env, scope, source, literal)) {
      return stored(entry);
    }
    const value = expandSavedPath(env, source, literal);
    if (value === "" || isAnchoredPath(env, value)) return stored(entry);
    const root = baseOf(scope);
    if (root === undefined) return source;

    // `remove` resolves an operand against cwd, not the base of a stored entry. Show a path that names
    // the same target from this cwd, or label the stored spelling with its base if it cannot round-trip.
    const absolute = env.path.resolve(root, value);
    return rebasedOperand(entry, root, absolute);
  };
  return {
    exitCode: 0,
    lines: entries.length
      ? ["Active skills:", ...entries.map((entry) => `  ${entry.scope}: ${operand(entry)}`), ...warnings]
      : ["Skills: none", ...warnings],
    activeEntries: entries,
  };
}

async function runCatalogCommand(
  env: SkillEnvironment,
  command: "list" | "search",
  rest: string[],
  surface: string,
  options: SkillCommandOptions,
): Promise<SkillCommandResult> {
  if (command === "list" && rest.length !== 0) throw new Error(`Usage: ${surface} list`);
  const query = command === "search" ? rest.join(" ").trim().toLowerCase() : "";
  if (command === "search" && !query) throw new Error(`Usage: ${surface} search <query>`);

  const skills = (await getSkillCatalog(env, options)).filter(
    (skill) => !query || `${skill.name} ${skill.description}`.toLowerCase().includes(query),
  );
  return {
    exitCode: 0,
    lines: skills.length
      ? skills.map((skill) => `${skill.name}\t${skill.description}`)
      : [query ? "No matching skills." : "No catalog skills found."],
  };
}

/** What `add` writes for a resolved source: a catalog name, a pin, or a path in its {@link persistedForm}. */
function persistedAddForm(
  env: SkillEnvironment,
  source: string,
  { normalized, resolved, catalogScope }: SkillSourceResolution,
  { context: targetContext, checkoutRoot, directoryInCheckout }: MutationTarget,
): PersistedSkillSource {
  const context = { ...targetContext, root: checkoutRoot ?? targetContext.root };
  if (directoryInCheckout && catalogScope === "user" && resolved !== undefined) {
    // Keep the name as the removal key, but don't select a new catalog winner on reload.
    return { source, userCatalogPath: env.path.resolve(resolved) };
  }
  if (context.scope === "directory" && catalogScope === "checkout" && resolved !== undefined) {
    // Pin the selected checkout skill rather than repeating catalog lookup from a different cwd.
    const path = persistedForm(env, source, resolved, context);
    return {
      source: typeof path === "string" ? path : path.source,
      literal: true,
      projectCatalog: true,
      catalogName: source,
    };
  }
  if (!looksLikePath(source) && normalized === source) return source;
  return persistedForm(env, source, normalized, context);
}

function parseStoredSelector(flag: string | undefined, scope: SkillScope): StoredSelector | undefined {
  if (flag === "--stored-literal") return { kind: "literal" };
  if (flag === "--stored-expanding") return { kind: "expanding" };
  if (scope !== "directory" || flag === undefined) return undefined;
  if (flag === "--stored-catalog") return { kind: "catalog" };
  if (!flag.startsWith("--stored-catalog=")) return undefined;
  const catalogName = flag.slice("--stored-catalog=".length);
  return catalogName.trim() !== "" && !looksLikePath(catalogName) ? { kind: "catalog", catalogName } : undefined;
}

function parseMutationArgs(
  rest: string[],
  surface: string,
  command: "add" | "remove",
  allowSession: boolean,
): { source: string; scope: SkillScope; selector?: StoredSelector } {
  const usage = `Usage: ${surface} ${command} <skill-or-path> ${scopeList(allowSession)}`;
  const separator = rest.indexOf("--");
  if (separator !== -1) {
    const before = rest.slice(0, separator);
    const after = rest.slice(separator + 1);
    if (after.length !== 1 || !after[0]?.trim()) throw new Error(usage);
    const scope = scopeFromArgs(before, allowSession);
    if (before.length === 1) return { source: after[0], scope };
    const selector = parseStoredSelector(before[1], scope);
    if (command !== "remove" || scope === "session" || before.length !== 2 || before[0] !== `--${scope}` || !selector) {
      throw new Error(usage);
    }
    return { source: after[0], scope, selector };
  }
  const source = rest.find((arg) => !arg.startsWith("--"));
  if (!source?.trim()) throw new Error(usage);
  const scope = scopeFromArgs(rest, allowSession);
  if (rest.length !== 2 || rest.some((arg) => ![source, `--${scope}`].includes(arg))) {
    throw new Error(usage);
  }
  return { source, scope };
}

async function runMutationCommand(
  env: SkillEnvironment,
  command: "add" | "remove",
  rest: string[],
  surface: string,
  options: SkillCommandOptions,
): Promise<SkillCommandResult> {
  const { source, scope, selector } = parseMutationArgs(rest, surface, command, options.allowSession ?? false);

  // Removal never consults the catalog, whose package resolution can install missing packages. A stored bare
  // value is a catalog name, so removing a bare name tries that literal name first and its resolved path after.
  if (command === "add") {
    const issue = scopedDriveRelativeIssue(env, scope, source);
    if (issue) throw new Error(`Cannot activate ${source}: ${issue}.`);
  }
  const resolvedTarget = scope === "session" ? undefined : mutationTarget(env, scope, options.cwd, options.agentDir);
  const resolution = command === "add" ? await resolveSkillSource(env, source, options) : undefined;
  if (resolution) validateSkillActivation(env, source, resolution, scope, resolvedTarget);

  if (scope === "session" || resolvedTarget === undefined) {
    // Add already resolved the path or catalog name. Do not interpret the resolved path as another operand.
    const path = resolution?.resolved;
    const session: SessionSkillChange = path === undefined ? { action: "remove", source } : { action: "add", path };
    return { exitCode: 0, lines: [], session };
  }

  const updated = resolution
    ? updatePersistedSkill(
        env,
        "add",
        persistedAddForm(env, source, resolution, resolvedTarget),
        scope,
        options,
        resolvedTarget,
        resolution.resolved,
      )
    : removePersistedSkill(env, source, scope, resolvedTarget, selector);
  if (!updated) throw new Error(notEnabledMessage(env, source, scope, resolvedTarget));
  return { exitCode: 0, lines: [`${command === "add" ? "Enabled" : "Disabled"} ${source} for ${scope} scope.`] };
}

function validateSkillActivation(
  env: SkillEnvironment,
  source: string,
  { resolved, catalogScope }: SkillSourceResolution,
  scope: SkillScope,
  target: MutationTarget | undefined,
): void {
  if (!resolved) throw new Error(skillNotFoundMessage(env, source));
  const issue = skillLoadPathIssue(resolved);
  if (issue) throw new Error(`Cannot activate ${source}: ${issue}.`);
  if (catalogScope === "cwd" && (scope === "repo" || (scope === "directory" && target?.directoryInCheckout))) {
    throw new Error(
      `Cannot activate catalog skill ${source} by name for ${scope} scope because it is only discoverable from this working directory; add its path instead (${resolved}).`,
    );
  }
}

/** Pi resolves concrete paths again with trim enabled, including paths already decoded from file URLs. */
function skillLoadPathIssue(path: string | undefined | typeof invalidFileUrl): string | undefined {
  if (path === invalidFileUrl) return "invalid file URL";
  return path !== undefined && path !== path.trim() ? "path whitespace would be trimmed when skills load" : undefined;
}

/**
 * Without a checkout root, a repository removal never matches a stored checkout-relative entry, because other
 * clones still resolve it. When `active` lists the operand's spelling, say why instead of calling it not enabled.
 */
function notEnabledMessage(
  env: SkillEnvironment,
  source: string,
  scope: SkillScope,
  { location, context }: MutationTarget,
): string {
  const message = `Skill is not enabled for ${scope} scope: ${source}`;
  if (scope !== "repo" || context.root !== undefined || location.path === undefined || location.key === undefined) {
    return message;
  }
  const relativeSpelling = (value: string | undefined, literal = false): string | undefined => {
    if (value === undefined || !looksLikePath(value)) return undefined;
    const expanded = expandSavedPath(env, value, literal);
    return expanded === "" || isAnchoredPath(env, expanded) ? undefined : expanded;
  };
  const operand = relativeSpelling(source);
  if (operand === undefined) return message;
  let stored: unknown[];
  try {
    stored = enabledEntries(readJson(env, location.path)[location.key]);
  } catch {
    return message;
  }
  return stored.some((entry) => relativeSpelling(sourceOf(entry), isLiteralEntry(entry)) === operand)
    ? `Skill ${source} is stored relative to a checkout. Run remove from the root of a checkout with the same repository key, or use a path to the skill from your current directory within that checkout.`
    : message;
}

export async function runSkillsCommand(
  env: SkillEnvironment,
  args: string[],
  options: SkillCommandOptions,
): Promise<SkillCommandResult> {
  try {
    const surface = commandName(options.allowSession);
    const [command, ...rest] = args;
    if (command === "active") return runActiveCommand(env, rest, surface, options);
    if (command === "list" || command === "search") {
      return await runCatalogCommand(env, command, rest, surface, options);
    }
    if (command === "add" || command === "remove") {
      return await runMutationCommand(env, command, rest, surface, options);
    }
    return { exitCode: 1, lines: usage(options.allowSession) };
  } catch (error) {
    return { exitCode: 1, lines: [error instanceof Error ? error.message : String(error)] };
  }
}

/** A warning Pi surfaces alongside loaded skills. Structurally a subset of Pi's `ResourceDiagnostic`. */
export type SkillDiagnostic = { type: "warning"; message: string; path?: string };

/**
 * What {@link resolveActiveSkillPaths} needs from `DefaultResourceLoader`.
 *
 * `resolveResourcePath` stays a callback because it applies the loader's own `~`/relative expansion.
 */
export type ActiveSkillPathsContext = {
  cwd: string;
  agentDir: string;
  settingsManager?: SettingsManagerLike;
  /** CLI-enabled package paths retain precedence over loadable persisted entries. */
  cliEnabledSkills?: readonly string[];
  /** Explicit `--skill` and session paths, in the loader's usual last position. */
  additionalSkillPaths?: readonly string[];
  noSkills?: boolean;
  /** Package resources already resolved by the resource loader for its current reload. */
  resolvedSkillResources?: readonly ResolvedSkillResource[];
  resolveResourcePath: (path: string) => string;
};

/**
 * Resolves the skills that are explicitly active for this session into concrete paths.
 *
 * Entries are either paths, which must exist, or catalog names, which are looked up by name. Path entries
 * are expanded here, each time skills load, rather than when they are added: `~` and `$NAME` take the current
 * environment, a relative repository entry resolves against the root of the current checkout, and a relative
 * directory entry resolves against its directory base. The loader
 * keeps the result until its next reload (`/reload`, `/skills reload`, or the reload `/skills add` and
 * `/skills remove` trigger), which is what makes this a once-per-session expansion. The catalog is built at
 * most once per call: every caller resolves a whole entry list in one pass, so a longer-lived cache would only
 * need invalidating without ever being reused.
 */
type ActiveSkillCandidate = { output: string; resolved: string };

export async function resolveActiveSkillPaths(
  env: SkillEnvironment,
  context: ActiveSkillPathsContext,
): Promise<{ paths: string[]; diagnostics: SkillDiagnostic[] }> {
  const active = context.noSkills ? { paths: [], diagnostics: [] } : await resolvePersistedSkillPaths(env, context);
  const candidates: ActiveSkillCandidate[] = [
    ...(context.cliEnabledSkills ?? []).map((path) => ({ output: path, resolved: path })),
    ...active.paths.map((path) => ({ output: path, resolved: path })),
    ...(context.additionalSkillPaths ?? []).map((path) => ({
      output: path,
      resolved: context.resolveResourcePath(path),
    })),
  ];
  return { paths: preferMarkdownAliasPaths(env, candidates), diagnostics: active.diagnostics };
}

function needsCatalogLookup({ source, projectCatalog, userCatalogPath }: ActiveSkillEntry): boolean {
  return projectCatalog !== true && userCatalogPath === undefined && !looksLikePath(source);
}

async function resolvePersistedSkillPaths(
  env: SkillEnvironment,
  context: ActiveSkillPathsContext,
): Promise<{ paths: string[]; diagnostics: SkillDiagnostic[] }> {
  const { cwd, agentDir } = context;
  const paths: string[] = [];
  const diagnostics: SkillDiagnostic[] = [];

  // The checkout root comes from the same lookup that selected the repository bucket, before the catalog wait
  // below, so a checkout that changes afterwards cannot supply the base for that bucket's entries.
  const { entries, directory, directoryKey, repoRoot } = readActiveSkillEntries(env, {
    cwd,
    agentDir,
    onWarn: (message) => diagnostics.push({ type: "warning", message }),
  });

  let settingsManager = context.settingsManager;
  const manager = () => (settingsManager ??= env.createSettingsManager(cwd, agentDir));
  let catalogPathsByName: Map<string, string> | undefined;
  let directoryUnavailable = false;
  if (entries.some(needsCatalogLookup)) {
    const catalog = await getSkillCatalog(env, { ...context, settingsManager: manager() });
    catalogPathsByName = new Map(catalog.map((skill) => [skill.name, skill.filePath]));
    // Catalog lookup can yield while the base disappears. Validate the captured key, not another checkout lookup.
    directoryUnavailable = directory !== undefined && !directoryBaseAvailable(env, directory);
  }

  const resolveEntryPath = activeEntryPathResolver(env, context, directoryKey, repoRoot);
  const requiresTrust = ({ source, scope, literal, projectCatalog }: ActiveSkillEntry): boolean =>
    (projectCatalog === true || (scope === "repo" && isCheckoutRelativeSkill(env, source, literal))) &&
    !manager().isProjectTrusted();
  const resolveEntryPathOrName = (entry: ActiveSkillEntry) =>
    needsCatalogLookup(entry) ? catalogPathsByName?.get(entry.source) : resolveEntryPath(entry);
  for (const entry of entries) {
    if (entry.scope === "directory" && directoryUnavailable) continue;
    const entryIssue = scopedDriveRelativeIssue(env, entry.scope, entry.source, entry.literal);
    const diagnostic = activeEntryDiagnostic(env, entry, entryIssue === undefined && requiresTrust(entry));
    if (diagnostic) {
      diagnostics.push(diagnostic);
      continue;
    }
    const path = entryIssue ? undefined : resolveEntryPathOrName(entry);
    const issue = entryIssue ?? skillLoadPathIssue(path);
    if (typeof path === "string" && issue === undefined) paths.push(path);
    else diagnostics.push(unresolvedSkillDiagnostic(env, entry, issue));
  }
  return { paths, diagnostics };
}

function activeEntryDiagnostic(
  env: SkillEnvironment,
  entry: ActiveSkillEntry,
  needsTrust: boolean,
): SkillDiagnostic | undefined {
  if (needsTrust) {
    return {
      type: "warning",
      message: `${entry.projectCatalog ? "Directory catalog" : "Repository-relative active"} skill requires project trust; use /trust and restart Pi`,
      path: entry.source,
    };
  }
  if (!entry.literal && looksLikePath(entry.source) && expandsToEmptyPath(env, entry.source)) {
    return {
      type: "warning",
      message: "Active skill path is invalid: path expands to an empty string",
      path: entry.source,
    };
  }
  return undefined;
}

/** Avoid having Pi's canonical merge hide an eligible Markdown alias behind an unusable spelling. */
function preferMarkdownAliasPaths(env: SkillEnvironment, candidates: ActiveSkillCandidate[]): string[] {
  if (!candidates.some(({ resolved }) => !resolved.endsWith(".md"))) return candidates.map(({ output }) => output);
  const realPathOrSpelling = (path: string): string => {
    try {
      return env.fs.realpathSync(path);
    } catch {
      // If the path disappeared or cannot be canonicalized, leave Pi to handle it as before.
      return path;
    }
  };
  const markdownFiles = new Set(
    candidates
      .filter(({ resolved }) => isMarkdownFileSpelling(env, resolved))
      .map(({ resolved }) => realPathOrSpelling(resolved)),
  );
  // The input already passed trust checks. This changes neither saved entries nor other path precedence.
  return (
    markdownFiles.size === 0
      ? candidates
      : candidates.filter(
          ({ resolved }) =>
            resolved.endsWith(".md") ||
            !markdownFiles.has(realPathOrSpelling(resolved)) ||
            env.fs.isDirectory(resolved),
        )
  ).map(({ output }) => output);
}

/** Relative repo paths follow the checkout and are usable only when that checkout is trusted. */
function isCheckoutRelativeSkill(env: SkillEnvironment, source: string, literal = false): boolean {
  if (!looksLikePath(source)) return false;
  const value = expandSavedPath(env, source, literal);
  return value !== "" && !isAnchoredPath(env, value);
}

function activeEntryPathResolver(
  env: SkillEnvironment,
  { resolveResourcePath }: ActiveSkillPathsContext,
  directoryKey: string | undefined,
  repoRoot: string | undefined,
): (entry: ActiveSkillEntry) => string | undefined | typeof invalidFileUrl {
  return ({ source, scope, literal, projectCatalog, userCatalogPath }) => {
    if (userCatalogPath !== undefined) {
      // The catalog already resolved this file. Do not reinterpret the path or fall back to the name.
      return env.path.isAbsolute(userCatalogPath) &&
        !scopedDriveRelativeIssue(env, scope, userCatalogPath, true) &&
        isMarkdownFile(env, userCatalogPath)
        ? userCatalogPath
        : undefined;
    }
    const value = expandSavedPath(env, source, literal);
    if (value === "") return undefined;
    // A relative repository entry names a path inside its checkout. Without an observed root (a bare
    // repository, or a checkout that appeared after the lookup) there is nothing to resolve it against.
    if (scope === "repo" && repoRoot === undefined && !isAnchoredPath(env, value)) return undefined;
    const base = scope === "directory" ? directoryKey : scope === "repo" ? repoRoot : undefined;
    const path = resolveAtSkillBase(env, value, base, (input) => resolvePathWithUrlCheck(input, resolveResourcePath));
    if (path === invalidFileUrl) return path;
    return (projectCatalog ? isMarkdownFile(env, path) : env.fs.existsSync(path)) ? path : undefined;
  };
}

/**
 * Resolves a single skill entry against the loader's path and catalog context.
 *
 * Returns both the normalized form (an expanded path, or the catalog name unchanged) and the concrete file
 * path when one exists.
 */
export async function resolveSkillEntryPath(
  env: SkillEnvironment,
  context: ActiveSkillPathsContext,
  source: string,
): Promise<{ normalized: string; resolved: string | undefined }> {
  const { cwd, agentDir, settingsManager, resolvedSkillResources, resolveResourcePath } = context;

  if (looksLikePath(source)) {
    const normalized = resolveResourcePath(expandEnvironmentVariables(env, source).value);
    const exists = !expandsToEmptyPath(env, source) && env.fs.existsSync(normalized);
    return { normalized, resolved: exists ? normalized : undefined };
  }

  const catalog = await getSkillCatalog(env, {
    cwd,
    agentDir,
    ...(settingsManager ? { settingsManager } : {}),
    ...(resolvedSkillResources ? { resolvedSkillResources } : {}),
  });
  return { normalized: source, resolved: catalog.find((skill) => skill.name === source)?.filePath };
}

/** What {@link handleSkillsInteractive} needs from `InteractiveMode`. */
export type InteractiveSkillsContext = {
  cwd: string;
  agentDir: string;
  settingsManager: SettingsManagerLike;
  /**
   * The resource loader's session skill list, mutated in place so the loader sees the change.
   *
   * Optional because `ResourceLoader` implementations other than `DefaultResourceLoader` need not expose it;
   * session scope reports that it is unavailable rather than failing.
   */
  additionalSkillPaths: string[] | undefined;
  resolveResourcePath: (path: string) => string;
  /** True while the agent is streaming or compacting, when a reload must be deferred. */
  isBusy: () => boolean;
  /** False once the session that issued the command has been replaced, for example by `/new`; defaults to true. */
  isCurrentSession?: () => boolean;
  reload: () => Promise<void>;
  showWarning: (message: string) => void;
  showError: (message: string) => void;
  showOutput: (message: string) => void;
};

/**
 * Applies a session-scope activation to the resource loader's own skill list.
 *
 * Returns the line to show, or `undefined` when it has already reported an error. The list is mutated in
 * place because the loader holds the same array.
 */
function applySessionSkillChange(
  env: SkillEnvironment,
  session: SessionSkillChange,
  context: InteractiveSkillsContext,
): string | undefined {
  const { additionalSkillPaths, resolveResourcePath } = context;
  if (!additionalSkillPaths) {
    context.showError("Session skill activation is unavailable for this resource loader.");
    return undefined;
  }

  if (session.action === "add") {
    if (!additionalSkillPaths.includes(session.path)) additionalSkillPaths.push(session.path);
    return `Enabled ${session.path} for this session.`;
  }

  // Removal must not resolve packages. Recover bare names from the already-enabled paths, and compare explicit
  // paths after expanding once and trimming, just as session add does.
  const pathSource = looksLikePath(session.source);
  const value = pathSource ? expandEnvironmentVariables(env, session.source).value.trim() : session.source;
  if (pathSource && value === "") {
    context.showError(`Skill is not enabled for this session: ${session.source}`);
    return undefined;
  }
  const normalized = pathSource ? resolvePathWithUrlCheck(value, resolveResourcePath) : value;
  if (normalized === invalidFileUrl) {
    context.showError(`Invalid file URL: ${session.source}`);
    return undefined;
  }
  const retained = pathSource
    ? withoutPath(env, additionalSkillPaths, normalized)
    : withoutNamedSkill(env, session.source, context);
  if (retained === undefined) {
    context.showError(`Skill is not enabled for this session: ${session.source}`);
    return undefined;
  }
  additionalSkillPaths.splice(0, additionalSkillPaths.length, ...retained);
  return `Disabled ${normalized} for this session.`;
}

/**
 * The session list without the skill called `name`, recovered from the paths already enabled.
 *
 * An entry that provides the skill is replaced by the other skills it contributes when the whole list loads, so
 * removing one skill from a directory activation leaves that directory's other skills enabled, and the candidates
 * that won Pi's precedence still win after the split. A bare name added as a local path stays removable by that
 * name after the path is deleted, but only when no enabled entry provides the skill, and only that exact entry.
 * Returns `undefined` when nothing matches.
 */
function withoutNamedSkill(
  env: SkillEnvironment,
  name: string,
  context: InteractiveSkillsContext,
): string[] | undefined {
  const { cwd, agentDir } = context;
  const entries = context.additionalSkillPaths ?? [];
  const load = (skillPaths: string[]): CatalogSkill[] =>
    env.loadSkills({ cwd, agentDir, skillPaths, includeDefaults: false }).skills;
  const provides = entries.map((entry) => entry === name || load([entry]).some((skill) => skill.name === name));
  if (!provides.includes(true)) return withoutEntry(entries, env.resolvePath(name, cwd, { trim: true }));
  const kept = load(entries).filter((skill) => skill.name !== name);
  // Compare against the entry as Pi reads it, so spelling differences such as surrounding whitespace do not
  // drop the entry's other skills.
  const replacement = (entry: string): string[] => {
    const root = env.resolvePath(entry, cwd, { trim: true });
    return kept.filter((skill) => isLexicallyInside(env, root, skill.filePath)).map((skill) => skill.filePath);
  };
  return [...new Set(entries.flatMap((entry, index) => (provides[index] ? replacement(entry) : [entry])))];
}

/** `entries` without exactly `path`, or `undefined` when it is not there. */
function withoutEntry(entries: string[], path: string): string[] | undefined {
  return entries.includes(path) ? entries.filter((entry) => entry !== path) : undefined;
}

/**
 * `entries` without `path` and anything enabled beneath it, or `undefined` when none is there.
 *
 * Removing a directory also removes the skill files a name-based removal split it into.
 */
function withoutPath(env: SkillEnvironment, entries: string[], path: string): string[] | undefined {
  const retained = entries.filter((entry) => !isLexicallyInside(env, path, entry));
  return retained.length === entries.length ? undefined : retained;
}

/** True when `path` is `root` or below it, compared as spelled; symlinks are not followed. */
function isLexicallyInside(env: SkillEnvironment, root: string, path: string): boolean {
  const relative = env.path.relative(root, path);
  return !(relative === ".." || relative.startsWith(`..${env.path.sep}`) || env.path.isAbsolute(relative));
}

/** Renders `/skills active`, which adds session paths to the persisted scopes the shared command reports. */
function formatActiveSkillLines(
  env: SkillEnvironment,
  lines: string[],
  additionalSkillPaths: string[] | undefined,
): string[] {
  if (!additionalSkillPaths?.length) return lines;
  const sessionLines = additionalSkillPaths.map((path) => {
    // The slash command splits on whitespace and expands variables before Pi decodes file URLs.
    const operand =
      env.path.isAbsolute(path) && (/\s/.test(path) || path.search(environmentVariableReference) !== -1)
        ? env.toFileUrl(path).replaceAll("$", "%24")
        : path;
    return `  session: ${operand}`;
  });
  return ["Active skills:", ...lines.slice(1), ...sessionLines];
}

const interactiveScopeFlags = new Set(scopeFlags(true));

function hasDisallowedInteractiveFlag(operand: string): boolean {
  return operand.startsWith("--") || operand.split(/\s+/).some((token) => interactiveScopeFlags.has(token));
}

function splitFirstToken(text: string): [string, string] | undefined {
  const end = text.search(/\s/);
  return end === -1 ? undefined : [text.slice(0, end), text.slice(end).trimStart()];
}

function splitLastToken(text: string): [string, string] | undefined {
  let index = text.length;
  while (index > 0 && !/\s/.test(text[index - 1] ?? "")) index -= 1;
  if (index === 0) return undefined;
  return [text.slice(0, index).trimEnd(), text.slice(index)];
}

function parseInteractiveMutationArgs(command: string, rest: string): string[] | undefined {
  const prefix = splitFirstToken(rest);
  if (prefix && interactiveScopeFlags.has(prefix[0])) {
    const literal = splitFirstToken(prefix[1]);
    if (literal?.[0] === "--") return [command, prefix[0], "--", literal[1]];
    if (literal && command === "remove" && parseStoredSelector(literal[0], prefix[0].slice(2) as SkillScope)) {
      const operand = splitFirstToken(literal[1]);
      if (operand?.[0] === "--") return [command, prefix[0], literal[0], "--", operand[1]];
    }
    if (!hasDisallowedInteractiveFlag(prefix[1])) return [command, prefix[0], prefix[1]];
  }
  const suffix = splitLastToken(rest);
  if (suffix && interactiveScopeFlags.has(suffix[1]) && !hasDisallowedInteractiveFlag(suffix[0])) {
    return [command, suffix[0], suffix[1]];
  }
  return undefined;
}

function parseInteractiveSkillsArgs(text: string): string[] {
  const body = text.slice("/skills".length).trim();
  if (!body) return [];
  const first = splitFirstToken(body);
  if (!first) return [body];
  const [command, rest] = first;
  if (command === "add" || command === "remove") {
    const parsed = parseInteractiveMutationArgs(command, rest);
    if (parsed) return parsed;
  }
  return body.split(/\s+/).filter(Boolean);
}

/**
 * Runs the interactive `/skills` command.
 *
 * This holds the whole command body so `InteractiveMode` only needs to forward its context. Session scope
 * resolves entries here rather than through resource-loader methods, so the loader keeps no skill-specific
 * API of its own.
 */
export async function handleSkillsInteractive(
  env: SkillEnvironment,
  text: string,
  context: InteractiveSkillsContext,
): Promise<void> {
  const args = parseInteractiveSkillsArgs(text);
  if (args.length === 1 && args[0] === "reload") {
    await context.reload();
    return;
  }

  const { cwd, agentDir, settingsManager } = context;
  const result = await runSkillsCommand(env, args, { cwd, agentDir, settingsManager, allowSession: true });
  if (context.isCurrentSession?.() === false) return;
  if (result.exitCode !== 0) {
    context.showWarning(result.lines.join("\n"));
    return;
  }

  let lines = result.lines;
  if (result.session) {
    const line = applySessionSkillChange(env, result.session, context);
    if (line === undefined) return;
    lines = [line];
  }

  if (args[0] === "active") {
    lines = formatActiveSkillLines(env, lines, context.additionalSkillPaths);
  }

  if (args[0] === "add" || args[0] === "remove") {
    if (context.isBusy()) {
      lines = [...lines, "Change will apply after `/skills reload` when the current operation finishes."];
    } else {
      await context.reload();
    }
  }

  if (lines.length > 0 && context.isCurrentSession?.() !== false) context.showOutput(lines.join("\n"));
}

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
  metadata: { origin: string; source: string };
};

type SkillCatalogOptions = {
  cwd: string;
  agentDir: string;
  settingsManager?: SettingsManagerLike;
  resolvedSkillResources?: readonly ResolvedSkillResource[];
};

type FileSystemSeam = {
  existsSync: (path: string) => boolean;
  mkdirSync: (path: string, options: { recursive: true }) => void;
  readFileSync: (path: string, encoding: "utf-8") => string;
  realpathSync: (path: string) => string;
  renameSync: (from: string, to: string) => void;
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
  /** Reads one environment variable, mirroring `process.env[name]`. */
  environmentVariable: (name: string) => string | undefined;
  /** Runs a subprocess and returns stdout, mirroring `child_process.execFileSync`. */
  execFileSync: (
    file: string,
    args: string[],
    options: { encoding: "utf-8"; stdio: ["ignore", "pipe", "ignore"]; timeout: number },
  ) => string;
  /** Process id, used only to make the atomic-write temp filename unique. */
  processId: () => number;
  /** Pi's synchronous `proper-lockfile` lock; returns the function that releases it. */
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

export type SkillScope = "global" | "repo" | "session";

export type ActiveSkillEntry = {
  scope: "global" | "repo";
  source: string;
  literal?: true;
};

type PersistedSkillSource = string | { source: string; literal: true };

export type SkillCommandOptions = {
  cwd: string;
  agentDir: string;
  settingsManager?: SettingsManagerLike;
  allowSession?: boolean;
};

export type SkillCommandResult = {
  exitCode: number;
  lines: string[];
  activeEntries?: ActiveSkillEntry[];
  /** `source` is normalized and `resolved` is the concrete add path; neither should be expanded again. */
  session?: { action: "add" | "remove"; source: string; resolved?: string };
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
  env.fs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`);
  env.fs.renameSync(tempPath, path);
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

function git(env: SkillEnvironment, cwd: string, args: string[]): string | undefined {
  try {
    return env
      .execFileSync("git", ["-C", cwd, ...args], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 2000,
      })
      .trim();
  } catch {
    return undefined;
  }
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

export function resolveRepoKey(env: SkillEnvironment, cwd: string): string | undefined {
  for (const remote of ["upstream", "origin"]) {
    const key = normalizeGitRemoteUrl(git(env, cwd, ["remote", "get-url", remote]));
    if (key) return key;
  }

  const firstRemote = git(env, cwd, ["remote"])
    ?.split(/\r?\n/)
    .map((name) => name.trim())
    .find(Boolean);
  const firstKey = firstRemote && normalizeGitRemoteUrl(git(env, cwd, ["remote", "get-url", firstRemote]));
  if (firstKey) return firstKey;

  const root = git(env, cwd, ["rev-parse", "--show-toplevel"]);
  if (!root) return undefined;
  const rel = env.path.relative(env.homedir(), root).split(env.path.sep).join("/");
  return rel && !rel.startsWith("..") && rel !== "." ? `local:~/${rel}` : `local:${root}`;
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

export function scopeFromArgs(args: string[], allowSession = false): SkillScope {
  const allowed = allowSession ? ["--global", "--repo", "--session"] : ["--global", "--repo"];
  const scopes = args.filter((arg) => allowed.includes(arg));
  const scope = scopes[0];
  if (scopes.length !== 1 || scope === undefined) {
    throw new Error(
      `Specify exactly one scope: ${allowSession ? "--global, --repo, or --session" : "--global or --repo"}.`,
    );
  }
  return scope.slice(2) as SkillScope;
}

export function configLocation(
  env: SkillEnvironment,
  scope: SkillScope,
  cwd: string,
  agentDir: string,
): { path?: string; key?: string } {
  if (scope === "global") return { path: env.path.join(agentDir, "skills.json") };
  if (scope === "repo") {
    const key = resolveRepoKey(env, cwd);
    if (!key) throw new Error("Repository scope requires a git repository.");
    return { path: env.path.join(agentDir, "repo-skills.json"), key };
  }
  return {};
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

/** Pi expands a tilde followed by a backslash only on Windows. */
function isTildePath(env: SkillEnvironment, value: string): boolean {
  return value === "~" || value.startsWith("~/") || (env.path.sep === "\\" && value.startsWith("~\\"));
}

/** True for a path that does not depend on the directory it is read from: absolute, `~`, or a `file:` URL. */
function isAnchoredPath(env: SkillEnvironment, value: string): boolean {
  return env.path.isAbsolute(value) || isTildePath(env, value) || value.startsWith("file://");
}

/** The checkout root for `cwd`; relative repository entries resolve against it. */
function findRepoRoot(env: SkillEnvironment, cwd: string): string | undefined {
  return git(env, cwd, ["rev-parse", "--show-toplevel"]);
}

/** `path` relative to `root` with `/` separators, comparing real paths, or undefined when it lies outside. */
function pathInside(env: SkillEnvironment, root: string, path: string): string | undefined {
  const real = (value: string): string => (env.fs.existsSync(value) ? env.fs.realpathSync(value) : value);
  const relative = env.path.relative(real(root), real(path));
  if (relative === ".." || relative.startsWith(`..${env.path.sep}`) || env.path.isAbsolute(relative)) return undefined;
  return relative.split(env.path.sep).join("/");
}

/** Where a persisted entry lives, which decides what its relative paths are relative to. */
type EntryContext = { cwd: string; scope: SkillScope; repoRoot: string | undefined };

/**
 * Chooses how an added path is written to configuration.
 *
 * Repository entries are shared by every checkout with the same remote, so a path inside the current checkout
 * is stored relative to its root, always with a leading `./` (or as `.` for the root itself). Otherwise a `~` or `$NAME` spelling that resolves now is kept as typed, so it
 * is expanded each time skills load rather than frozen at add time, and any other path is stored absolute,
 * under `~` when it is in the home directory.
 */
function persistedForm(
  env: SkillEnvironment,
  source: string,
  resolvedPath: string,
  context: EntryContext,
): PersistedSkillSource {
  const repoRelative =
    context.scope === "repo" && context.repoRoot !== undefined
      ? pathInside(env, context.repoRoot, resolvedPath)
      : undefined;
  if (repoRelative !== undefined) {
    // Always anchor to the checkout: a directory literally named `~` must not become a home-relative spelling.
    return literalPath(repoRelative === "" ? "." : `./${repoRelative}`);
  }
  const typed = source.trim();
  if (isPortableSpelling(env, typed)) return typed;
  const home = pathInside(env, env.homedir(), resolvedPath);
  return literalPath(home === undefined ? resolvedPath : home === "" ? "~" : `~/${home}`);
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
  const spelled = isTildePath(env, typed) || typed.search(environmentVariableReference) !== -1;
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
  return scope === "repo"
    ? "relative repository paths resolve against the root of the current checkout"
    : "relative paths resolve against the working directory; remove it, then add it again to store its absolute path";
}

function invalidSkillPathDiagnostic(entry: ActiveSkillEntry, error: unknown): SkillDiagnostic {
  return {
    type: "warning",
    message: `Active skill path is invalid: ${error instanceof Error ? error.message : String(error)}`,
    path: entry.source,
  };
}

function unresolvedSkillDiagnostic(env: SkillEnvironment, entry: ActiveSkillEntry): SkillDiagnostic {
  const hint = unresolvedEntryHint(env, entry.source, entry.scope, entry.literal);
  return {
    type: "warning",
    message: `Active skill could not be resolved${hint ? `: ${hint}` : ""}`,
    path: entry.source,
  };
}

/** True when `path` exists and Pi's own loader finds at least one skill in it. */
function containsSkills(env: SkillEnvironment, path: string, options: { cwd: string; agentDir: string }): boolean {
  if (!env.fs.existsSync(path)) return false;
  const { skills } = env.loadSkills({
    cwd: options.cwd,
    agentDir: options.agentDir,
    skillPaths: [path],
    includeDefaults: false,
  });
  return skills.length > 0;
}

/**
 * Normalizes an entry already persisted in a configuration file, for comparison.
 *
 * User input is normalized before it is stored, so a stored bare value is a catalog name and is compared
 * literally. Resolving it against whatever happens to exist in the current directory would let an unrelated
 * local folder make a catalog-name entry match, or block, a path entry. A path entry compares by the real path
 * it names, so `~/x`, `$HOME/x`, and a repository-relative `x` all match the same absolute path.
 */
function normalizePersistedSource(
  env: SkillEnvironment,
  source: string | undefined,
  context: EntryContext,
  literal?: boolean,
): string | undefined {
  if (!source) return undefined;
  if (!looksLikePath(source)) return source;
  const value = expandSavedPath(env, source, literal);
  if (!value) return undefined;
  try {
    const path =
      context.scope === "repo" && context.repoRoot !== undefined && !isAnchoredPath(env, value)
        ? env.path.resolve(context.repoRoot, value)
        : env.resolvePath(value, context.cwd, { trim: true });
    return env.fs.existsSync(path) ? env.fs.realpathSync(path) : path;
  } catch {
    return undefined;
  }
}

/** Supplies a pre-resolved identity for a path, leaving catalog names as literal keys. */
function resolvedPathOption(source: string): { resolvedPath?: string } {
  return looksLikePath(source) ? { resolvedPath: source } : {};
}

export function updatePersistedSkill(
  env: SkillEnvironment,
  action: "add" | "remove",
  source: PersistedSkillSource,
  scope: SkillScope,
  options: { cwd: string; agentDir: string; resolvedPath?: string; exactLiteralSource?: string },
): boolean {
  const location = configLocation(env, scope, options.cwd, options.agentDir);
  const path = location.path;
  if (path === undefined) throw new Error(`Scope ${scope} has no persisted configuration.`);

  const context: EntryContext = {
    cwd: options.cwd,
    scope,
    repoRoot: scope === "repo" ? findRepoRoot(env, options.cwd) : undefined,
  };
  // Expand only raw spellings, not a command's already-resolved path, which can contain literal `$`.
  const { resolvedPath } = options;
  const key =
    resolvedPath === undefined
      ? normalizePersistedSource(env, sourceOf(source), context, isLiteralEntry(source))
      : env.fs.existsSync(resolvedPath)
        ? env.fs.realpathSync(resolvedPath)
        : resolvedPath;
  const matchesPath = (entry: unknown): boolean => {
    const stored = sourceOf(entry);
    return key === undefined
      ? action === "remove" && stored === source
      : normalizePersistedSource(env, stored, context, isLiteralEntry(entry)) === key;
  };

  return withSkillConfigLock(env, path, () => {
    const config = readJson(env, path);
    const existing = location.key === undefined ? config : config[location.key];
    const target: JsonRecord = location.key === undefined ? config : isObjectRecord(existing) ? existing : {};

    const enabled = enabledEntries(target);
    const exactSource = options.exactLiteralSource;
    // A relative literal names a different path from another directory, so its spelling alone is not enough there:
    // read literally from the working directory, the operand must name the stored entry's path.
    const literalFromCwd = (value: string): string => {
      // Saved spellings are trimmed when they load, so trim here too.
      const path = env.path.resolve(options.cwd, value.trim());
      return env.fs.existsSync(path) ? env.fs.realpathSync(path) : path;
    };
    const matchesLiteral = (entry: unknown): boolean => {
      const stored = sourceOf(entry);
      if (!isLiteralEntry(entry) || stored === undefined || stored !== exactSource) return false;
      return (
        isAnchoredPath(env, expandSavedPath(env, stored, true)) ||
        normalizePersistedSource(env, stored, context, true) === literalFromCwd(stored)
      );
    };
    // Prefer the exact literal entry over another entry whose path matches only after expansion.
    const matches =
      action === "remove" && exactSource !== undefined && enabled.some(matchesLiteral) ? matchesLiteral : matchesPath;
    const matched = enabled.some(matches);
    if (action === "remove" && !matched) return false;

    target.enabled =
      action === "add" ? (matched ? enabled : [...enabled, source]) : enabled.filter((entry) => !matches(entry));

    if (location.key !== undefined) config[location.key] = target;
    writeJson(env, path, config);
    return true;
  });
}

/**
 * Removes a persisted entry by exact literal spelling or normalized path, then by each other reading of a bare name.
 *
 * A path-like operand resolves against the working directory only. It is never retried against the checkout root:
 * from a subdirectory, `./skills/alpha` names `<cwd>/skills/alpha`, and silently removing the root's activation
 * instead would disable a different skill than the one named.
 *
 * A bare name is stored as the catalog name, or as the path it named when that path existed at add time.
 * Whether the path exists now says nothing about which form was stored: the path may have been deleted, or an
 * unrelated folder with the same name may sit in the current directory. So after the normalized form, a bare
 * name also tries its literal catalog name and its resolved path, without requiring that path to exist.
 */
function removePersistedSkill(
  env: SkillEnvironment,
  source: string,
  target: string,
  scope: SkillScope,
  options: { cwd: string; agentDir: string },
): boolean {
  const candidates = looksLikePath(source)
    ? [target]
    : [target, source, env.resolvePath(source, options.cwd, { trim: true })];
  return [...new Set(candidates)].some((candidate) =>
    updatePersistedSkill(env, "remove", candidate, scope, {
      ...options,
      exactLiteralSource: source,
      ...resolvedPathOption(candidate),
    }),
  );
}

export function getActiveSkillEntries(
  env: SkillEnvironment,
  { cwd, agentDir, strict = false, onWarn }: ActiveSkillEntriesOptions,
): ActiveSkillEntry[] {
  const entries: ActiveSkillEntry[] = [];
  const safeRead = (path: string): JsonRecord => {
    try {
      return readJson(env, path);
    } catch (error) {
      if (strict) throw error;
      onWarn?.(`Ignoring skill configuration: ${error instanceof Error ? error.message : String(error)}`);
      return {};
    }
  };

  const addEntries = (scope: ActiveSkillEntry["scope"], config: unknown): void => {
    for (const entry of enabledEntries(config)) {
      const source = sourceOf(entry);
      if (source === undefined) continue;
      if (source.trim()) entries.push(isLiteralEntry(entry) ? { scope, source, literal: true } : { scope, source });
      else onWarn?.(`Ignoring an empty active skill path in ${scope} scope`);
    }
  };
  addEntries("global", safeRead(env.path.join(agentDir, "skills.json")));

  const key = resolveRepoKey(env, cwd);
  if (key) {
    const config = safeRead(env.path.join(agentDir, "repo-skills.json"));
    addEntries("repo", config[key]);
  }
  return entries;
}

/**
 * True when the repository configuration for `cwd` has an enabled entry that resolves inside the checkout.
 *
 * Such an entry loads files from the current checkout, so it counts as a trust-requiring project resource.
 * An unreadable configuration counts as none here: loading reports it and skips its entries.
 */
export function hasRepositoryRelativeSkills(env: SkillEnvironment, cwd: string, agentDir: string): boolean {
  let config: JsonRecord;
  try {
    config = readJson(env, env.path.join(agentDir, "repo-skills.json"));
  } catch {
    return false;
  }
  if (Object.keys(config).length === 0) return false;
  const key = resolveRepoKey(env, cwd);
  if (!key) return false;
  return enabledEntries(config[key]).some((entry) => {
    const source = sourceOf(entry);
    if (!source?.trim() || !looksLikePath(source)) return false;
    const expanded = expandSavedPath(env, source, isLiteralEntry(entry));
    return expanded !== "" && !isAnchoredPath(env, expanded);
  });
}

function getProjectAgentSkillDirs(env: SkillEnvironment, cwd: string): string[] {
  const dirs: string[] = [];
  const repoRoot = git(env, cwd, ["rev-parse", "--show-toplevel"]);
  const stopAt = repoRoot ? env.fs.realpathSync(env.path.resolve(repoRoot)) : undefined;
  const resolvedCwd = env.path.resolve(cwd);
  if (!env.fs.existsSync(resolvedCwd)) return dirs;

  let current = env.fs.realpathSync(resolvedCwd);
  for (;;) {
    if (stopAt !== undefined) {
      const fromRoot = env.path.relative(stopAt, current);
      if (fromRoot === ".." || fromRoot.startsWith(`..${env.path.sep}`) || env.path.isAbsolute(fromRoot)) break;
    }
    dirs.push(env.path.join(current, ".agents", "skills"));
    if (current === stopAt) break;
    const parent = env.path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return dirs;
}

export function getSkillCatalogDirs(
  env: SkillEnvironment,
  { cwd, agentDir, projectTrusted = false }: { cwd: string; agentDir: string; projectTrusted?: boolean },
): string[] {
  const dirs = [env.path.join(agentDir, "skills"), env.path.join(env.homedir(), ".agents", "skills")];
  if (projectTrusted) {
    dirs.push(env.path.join(cwd, env.configDirName, "skills"), ...getProjectAgentSkillDirs(env, cwd));
  }
  return dirs;
}

export async function getSkillCatalog(
  env: SkillEnvironment,
  { cwd, agentDir, settingsManager, resolvedSkillResources }: SkillCatalogOptions,
): Promise<CatalogSkill[]> {
  const manager = settingsManager ?? env.createSettingsManager(cwd, agentDir);
  const found = new Map<string, CatalogSkill>();
  const addSkills = (skills: CatalogSkill[]): void => {
    for (const skill of skills) {
      if (!found.has(skill.name)) found.set(skill.name, skill);
    }
  };

  for (const dir of getSkillCatalogDirs(env, { cwd, agentDir, projectTrusted: manager.isProjectTrusted() })) {
    addSkills(env.loadSkillsFromDir({ dir, source: "path" }).skills);
  }

  const resolved =
    resolvedSkillResources ?? (await env.resolvePackageResources({ cwd, agentDir, settingsManager: manager })).skills;
  const addResolvedSkills = (resources: ResolvedSkillResource[]): void => {
    const paths = resources.filter((resource) => resource.enabled).map((resource) => resource.path);
    addSkills(env.loadSkills({ cwd, agentDir, skillPaths: paths, includeDefaults: false }).skills);
  };

  addResolvedSkills(resolved.filter((resource) => resource.metadata.origin === "package"));
  addResolvedSkills(
    resolved.filter((resource) => resource.metadata.origin === "top-level" && resource.metadata.source === "local"),
  );

  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function resolveSkillSource(
  env: SkillEnvironment,
  source: string,
  options: SkillCatalogOptions,
): Promise<{ normalized: string; resolved: string | undefined }> {
  if (looksLikePath(source)) {
    const resolvedPath = resolveSkillPath(env, source, options.cwd);
    if (!env.fs.existsSync(resolvedPath)) return { normalized: resolvedPath, resolved: undefined };
    // An activation that loads nothing would report success while leaving the skill inactive.
    if (!containsSkills(env, resolvedPath, options)) throw new Error(`No loadable skill found at ${source}.`);
    return { normalized: resolvedPath, resolved: resolvedPath };
  }
  const resolvedPath = env.resolvePath(source, options.cwd, { trim: true });

  // Build the catalog once, then use it both to prefer catalog names over same-named local folders and to
  // resolve the selected skill. A bare local folder is retained as a path only when no catalog entry wins.
  const catalog = await getSkillCatalog(env, options);
  const catalogSkill = catalog.find((skill) => skill.name === source);
  const normalized = containsSkills(env, resolvedPath, options) && !catalogSkill ? resolvedPath : source;
  return { normalized, resolved: normalized === source ? catalogSkill?.filePath : resolvedPath };
}

function commandName(allowSession = false): string {
  return allowSession ? "/skills" : "pi skills";
}

export function usage(allowSession = false): string[] {
  const command = commandName(allowSession);
  const scopes = `--global|--repo${allowSession ? "|--session" : ""}`;
  return [
    `Usage: ${command} <active|list|search|add|remove${allowSession ? "|reload" : ""}>`,
    `  ${command} active`,
    `  ${command} list`,
    `  ${command} search <query>`,
    `  ${command} add <skill-or-path> ${scopes}`,
    `  ${command} remove <skill-or-path> ${scopes}`,
    ...(allowSession ? [`  ${command} reload`] : []),
  ];
}

function runActiveCommand(
  env: SkillEnvironment,
  rest: string[],
  surface: string,
  options: SkillCommandOptions,
): SkillCommandResult {
  if (rest.length !== 0) throw new Error(`Usage: ${surface} active`);
  const entries = getActiveSkillEntries(env, { ...options, strict: true });
  return {
    exitCode: 0,
    lines: entries.length
      ? ["Active skills:", ...entries.map((entry) => `  ${entry.scope}: ${entry.source}`)]
      : ["Skills: none"],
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

/** What `add` writes for a resolved source: a catalog name as is, a path in its {@link persistedForm}. */
function persistedAddForm(
  env: SkillEnvironment,
  source: string,
  target: string,
  scope: "global" | "repo",
  cwd: string,
): PersistedSkillSource {
  if (!looksLikePath(source) && target === source) return source;
  return persistedForm(env, source, target, {
    cwd,
    scope,
    repoRoot: scope === "repo" ? findRepoRoot(env, cwd) : undefined,
  });
}

/**
 * Resolves a removal operand: a bare name stays as typed, and a path-like operand becomes the path it names.
 *
 * A saved spelling that no longer resolves, such as one whose variable now expands to an empty string, stays
 * removable by its exact spelling; that case returns the finished command result instead of a target.
 */
function removalTarget(
  env: SkillEnvironment,
  source: string,
  scope: SkillScope,
  options: SkillCommandOptions,
): { target: string } | { result: SkillCommandResult } {
  if (!looksLikePath(source)) return { target: source };
  try {
    return { target: resolveSkillPath(env, source, options.cwd) };
  } catch (error) {
    if (
      scope !== "session" &&
      updatePersistedSkill(env, "remove", source, scope, { ...options, exactLiteralSource: source })
    ) {
      return { result: { exitCode: 0, lines: [`Disabled ${source} for ${scope} scope.`] } };
    }
    throw error;
  }
}

async function runMutationCommand(
  env: SkillEnvironment,
  command: "add" | "remove",
  rest: string[],
  surface: string,
  options: SkillCommandOptions,
): Promise<SkillCommandResult> {
  const scopeList = `--global|--repo${options.allowSession ? "|--session" : ""}`;
  const source = rest.find((arg) => !arg.startsWith("--"));
  if (!source) throw new Error(`Usage: ${surface} ${command} <skill-or-path> ${scopeList}`);

  const scope = scopeFromArgs(rest, options.allowSession);
  if (rest.length !== 2 || rest.some((arg) => ![source, `--${scope}`].includes(arg))) {
    throw new Error(`Usage: ${surface} ${command} <skill-or-path> ${scopeList}`);
  }

  // Removal never consults the catalog, whose package resolution can install missing packages. A stored bare
  // value is a catalog name, so removing a bare name tries that literal name first and its resolved path after.
  const resolution = command === "add" ? await resolveSkillSource(env, source, options) : undefined;
  const selected =
    command === "remove" ? removalTarget(env, source, scope, options) : { target: resolution?.normalized ?? source };
  if ("result" in selected) return selected.result;
  const { target } = selected;
  if (!target) throw new Error(`Skill source is invalid: ${source}`);
  if (command === "add" && !resolution?.resolved) {
    throw new Error(skillNotFoundMessage(env, source));
  }

  if (scope === "session") {
    return {
      exitCode: 0,
      lines: [],
      session: { action: command, source: target, ...(resolution?.resolved ? { resolved: resolution.resolved } : {}) },
    };
  }

  const updated =
    command === "add"
      ? updatePersistedSkill(env, command, persistedAddForm(env, source, target, scope, options.cwd), scope, {
          ...options,
          ...resolvedPathOption(target),
        })
      : removePersistedSkill(env, source, target, scope, options);
  if (!updated) throw new Error(`Skill is not enabled for ${scope} scope: ${source}`);
  return { exitCode: 0, lines: [`${command === "add" ? "Enabled" : "Disabled"} ${source} for ${scope} scope.`] };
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
  /** The host found no trust-requiring resources when the session began; new repository paths still need trust. */
  projectTrustIsImplicit?: boolean;
  /** Package resources already resolved by the resource loader for its current reload. */
  resolvedSkillResources?: readonly ResolvedSkillResource[];
  resolveResourcePath: (path: string) => string;
};

/**
 * Resolves the skills that are explicitly active for this session into concrete paths.
 *
 * Entries are either paths, which must exist, or catalog names, which are looked up by name. Path entries
 * are expanded here, each time skills load, rather than when they are added: `~` and `$NAME` take the current
 * environment, and a relative repository entry resolves against the root of the current checkout. The loader
 * keeps the result until its next reload (`/reload`, `/skills reload`, or the reload `/skills add` and
 * `/skills remove` trigger), which is what makes this a once-per-session expansion. The catalog is built at
 * most once per call: every caller resolves a whole entry list in one pass, so a longer-lived cache would only
 * need invalidating without ever being reused.
 */
export async function resolveActiveSkillPaths(
  env: SkillEnvironment,
  context: ActiveSkillPathsContext,
): Promise<{ paths: string[]; diagnostics: SkillDiagnostic[] }> {
  const { cwd, agentDir, settingsManager, resolvedSkillResources, resolveResourcePath } = context;
  const manager = settingsManager ?? env.createSettingsManager(cwd, agentDir);
  const paths: string[] = [];
  const diagnostics: SkillDiagnostic[] = [];

  const entries = getActiveSkillEntries(env, {
    cwd,
    agentDir,
    onWarn: (message) => diagnostics.push({ type: "warning", message }),
  });

  let catalogPathsByName: Map<string, string> | undefined;
  const findCatalogSkillPath = async (name: string): Promise<string | undefined> => {
    catalogPathsByName ??= new Map(
      (
        await getSkillCatalog(env, {
          cwd,
          agentDir,
          settingsManager: manager,
          ...(resolvedSkillResources ? { resolvedSkillResources } : {}),
        })
      ).map((skill) => [skill.name, skill.filePath]),
    );
    return catalogPathsByName.get(name);
  };

  let repoRoot: { value: string | undefined } | undefined;
  const entryPath = (entry: ActiveSkillEntry): string | undefined => {
    const value = expandSavedPath(env, entry.source, entry.literal);
    if (!value) throw new Error("path expands to an empty string");
    if (entry.scope !== "repo" || isAnchoredPath(env, value)) return resolveResourcePath(value);

    // Entries follow the remote across clones, but trust belongs to the current checkout. Trust the host
    // granted only because the session started without trust-requiring resources does not cover them.
    if (context.projectTrustIsImplicit || !manager.isProjectTrusted()) {
      diagnostics.push({
        type: "warning",
        message: "Repository-relative active skill requires project trust; use /trust and restart Pi",
        path: entry.source,
      });
      return undefined;
    }
    repoRoot ??= { value: findRepoRoot(env, cwd) };
    if (repoRoot.value !== undefined) return env.path.resolve(repoRoot.value, value);
    diagnostics.push(unresolvedSkillDiagnostic(env, entry));
    return undefined;
  };

  // A malformed saved path (an empty expansion or a bad file URL) is reported without stopping the reload.
  const resolvePathEntry = (entry: ActiveSkillEntry): string | SkillDiagnostic | undefined => {
    let path: string | undefined;
    try {
      path = entryPath(entry);
    } catch (error) {
      return invalidSkillPathDiagnostic(entry, error);
    }
    if (path === undefined) return undefined;
    return env.fs.existsSync(path) ? path : unresolvedSkillDiagnostic(env, entry);
  };

  for (const entry of entries) {
    if (!looksLikePath(entry.source)) {
      const resolved = await findCatalogSkillPath(entry.source);
      if (resolved) paths.push(resolved);
      else diagnostics.push(unresolvedSkillDiagnostic(env, entry));
      continue;
    }
    const resolved = resolvePathEntry(entry);
    if (typeof resolved === "string") paths.push(resolved);
    else if (resolved) diagnostics.push(resolved);
  }

  return { paths, diagnostics };
}

/**
 * Resolves a single skill entry for session scope.
 *
 * Returns both the normalized form (an expanded path, or the catalog name unchanged) and the concrete file
 * path when one exists. Session activation needs both: the normalized form to match entries already in the
 * session list, and the resolved path to add.
 */
export async function resolveSkillEntryPath(
  env: SkillEnvironment,
  context: ActiveSkillPathsContext,
  source: string,
): Promise<{ normalized: string; resolved: string | undefined }> {
  const { cwd, agentDir, settingsManager, resolvedSkillResources, resolveResourcePath } = context;

  if (looksLikePath(source)) {
    const normalized = resolveResourcePath(expandEnvironmentVariables(env, source).value);
    return { normalized, resolved: env.fs.existsSync(normalized) ? normalized : undefined };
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
  session: NonNullable<SkillCommandResult["session"]>,
  context: InteractiveSkillsContext,
): string | undefined {
  const { additionalSkillPaths } = context;
  if (!additionalSkillPaths) {
    context.showError("Session skill activation is unavailable for this resource loader.");
    return undefined;
  }

  if (session.action === "add") {
    const { resolved } = session;
    if (!resolved) {
      context.showError(`Skill not found in the catalog: ${session.source}`);
      return undefined;
    }
    if (!additionalSkillPaths.includes(resolved)) additionalSkillPaths.push(resolved);
    return `Enabled ${resolved} for this session.`;
  }

  // Removal must not resolve packages or re-expand the already-normalized path.
  const retained = looksLikePath(session.source)
    ? withoutPath(env, additionalSkillPaths, session.source)
    : withoutNamedSkill(env, session.source, context);
  if (retained === undefined) {
    context.showError(`Skill is not enabled for this session: ${session.source}`);
    return undefined;
  }
  additionalSkillPaths.splice(0, additionalSkillPaths.length, ...retained);
  return `Disabled ${session.source} for this session.`;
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
  activeEntries: ActiveSkillEntry[] | undefined,
  additionalSkillPaths: string[] | undefined,
): string[] {
  const entries: { scope: string; source: string }[] = [
    ...(activeEntries ?? []),
    ...(additionalSkillPaths ?? []).map((source) => ({ scope: "session", source })),
  ];
  return entries.length
    ? ["Active skills:", ...entries.map((entry) => `  ${entry.scope}: ${entry.source}`)]
    : ["Skills: none"];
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
  const args = text.slice("/skills".length).trim().split(/\s+/).filter(Boolean);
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
    lines = formatActiveSkillLines(result.activeEntries, context.additionalSkillPaths);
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

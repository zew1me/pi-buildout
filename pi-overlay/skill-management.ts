/**
 * Pi-facing entry point for opt-in skill management.
 *
 * This file is copied into `packages/coding-agent/src/core/` when the runtime patch is built. It is the only
 * place that names Pi's own modules and Node's built-ins; all logic lives in `skill-management-core.ts`,
 * which this module binds to the real implementations.
 *
 * Every export keeps the signature Pi's call sites use, so the integration patch against upstream files
 * stays a handful of lines.
 */

import { execFileSync } from "node:child_process";
import chalk from "chalk";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import lockfile from "proper-lockfile";
import { createProjectTrustContext } from "../cli/project-trust.ts";
import { CONFIG_DIR_NAME } from "../config.ts";
import { resolveProjectTrusted } from "./project-trust.ts";
import { ProjectTrustStore } from "./trust-manager.ts";
import { resolvePath } from "../utils/paths.ts";
import { DefaultPackageManager } from "./package-manager.ts";
import { SettingsManager } from "./settings-manager.ts";
import { loadSkills, loadSkillsFromDir } from "./skills.ts";
import * as core from "./skill-management-core.ts";
import type {
  ActiveSkillEntriesOptions,
  ActiveSkillEntry,
  ActiveSkillPathsContext,
  CatalogSkill,
  InteractiveSkillsContext,
  SettingsManagerLike,
  SkillCommandOptions,
  SkillCommandResult,
  SkillDiagnostic,
  SkillEnvironment,
} from "./skill-management-core.ts";

export type {
  ActiveSkillEntriesOptions,
  ActiveSkillEntry,
  ActiveSkillPathsContext,
  CatalogSkill,
  InteractiveSkillsContext,
  SkillCommandOptions,
  SkillCommandResult,
  SkillDiagnostic,
} from "./skill-management-core.ts";

const lockWait = new Int32Array(new SharedArrayBuffer(4));

const configLockStaleMs = 10_000;
// Leave time for the final rename after the lease check. Synchronous work cannot rely on the heartbeat.
const configLockCommitMarginMs = 2_000;

function configLockStamp(path: string) {
  try {
    const { dev, ino, birthtimeNs, mtimeNs, mtimeMs } = statSync(path, { bigint: true });
    return { identity: `${dev}:${ino}:${birthtimeNs}:${mtimeNs}`, mtimeMs: Number(mtimeMs) };
  } catch {
    return undefined;
  }
}

function configLockStatIdentity(stat: { dev: number; ino: number; birthtimeMs: number; mtimeMs: number }): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}:${stat.mtimeMs}`;
}

const acquireVerifiedConfigLock: SkillEnvironment["lockSync"] = (_directory, options) => {
  const { lockfilePath } = options;
  let acquired: ReturnType<typeof configLockStamp>;
  let probedIdentity: string | undefined;
  let created = false;
  let locking = true;
  const isOwnedLock = (path: string): boolean => {
    if (acquired !== undefined) return configLockStamp(path)?.identity === acquired.identity;
    if (probedIdentity === undefined) return false;
    try {
      return configLockStatIdentity(statSync(path)) === probedIdentity;
    } catch {
      return false;
    }
  };
  const release = lockfile.lockSync(lockfilePath, {
    ...options,
    stale: configLockStaleMs,
    fs: {
      mkdirSync: (path: string) => {
        mkdirSync(path);
        if (path === lockfilePath) {
          created = true;
          probedIdentity = undefined;
        }
      },
      realpathSync,
      statSync: (path: string) => {
        const stat = statSync(path);
        if (created && path === lockfilePath) probedIdentity = configLockStatIdentity(stat);
        return stat;
      },
      utimesSync,
      rmdirSync: (path: string) => {
        // During acquisition the library may remove a stale lock. During cleanup never remove its replacement.
        if (locking || isOwnedLock(path)) rmdirSync(path);
      },
    },
  });
  acquired = configLockStamp(lockfilePath);
  locking = false;
  return {
    release,
    assertCurrent: () => {
      if (
        acquired === undefined ||
        configLockStamp(lockfilePath)?.identity !== acquired.identity ||
        Date.now() - acquired.mtimeMs >= configLockStaleMs - configLockCommitMarginMs
      ) {
        throw new Error("Skill configuration lock expired or changed before writing; retry the command.");
      }
    },
  };
};

const env: SkillEnvironment = {
  fs: {
    directoryIdentity: (path) => {
      try {
        const stat = statSync(path, { bigint: true });
        return stat.isDirectory() && stat.ino !== 0n ? `${stat.dev}:${stat.ino}` : undefined;
      } catch {
        return undefined;
      }
    },
    existsSync,
    isDirectory: (path) => {
      try {
        return statSync(path).isDirectory();
      } catch {
        return false;
      }
    },
    mkdirSync,
    readFileSync,
    // The native call returns the filesystem's own spelling on macOS and Windows, so casing aliases on a
    // case-insensitive volume share one directory key. Some Windows volumes reject it; the JS fallback may preserve input casing.
    realpathSync: (path) => {
      try {
        return realpathSync.native(path);
      } catch {
        return realpathSync(path);
      }
    },
    renameSync,
    rmSync,
    writeFileSync,
  },
  path: { dirname, isAbsolute, join, relative, resolve, sep },
  homedir,
  fromFileUrl: fileURLToPath,
  toFileUrl: (path) => pathToFileURL(path).href,
  environmentVariable: (name) => process.env[name],
  execFileSync: (file, args, { env: overrides, ...options }) => {
    const windows = process.platform === "win32";
    const inherited = core.withoutRepositoryGitEnvironment(process.env, windows);
    // Node only passes one of two differently cased names to a Windows child process.
    const filtered =
      windows && overrides
        ? Object.fromEntries(
            Object.entries(inherited).filter(([name]) => !Object.hasOwn(overrides, name.toUpperCase())),
          )
        : inherited;
    return execFileSync(file, args, { ...options, env: { ...filtered, ...overrides } });
  },
  processId: () => process.pid,
  lockSync: acquireVerifiedConfigLock,
  sleepSync: (milliseconds) => {
    Atomics.wait(lockWait, 0, 0, milliseconds);
  },
  reportError: (message) => {
    console.error(message);
  },
  configDirName: CONFIG_DIR_NAME,
  resolvePath,
  loadSkillsFromDir,
  loadSkills,
  createSettingsManager: (cwd, agentDir) => SettingsManager.create(cwd, agentDir, { projectTrusted: false }),
  // The core declares only the narrow `SettingsManagerLike` it calls, but every caller supplies a real
  // SettingsManager: either pi's own, or the one `createSettingsManager` builds just above.
  resolvePackageResources: async ({ cwd, agentDir, settingsManager }) =>
    new DefaultPackageManager({
      cwd,
      agentDir,
      settingsManager: settingsManager as SettingsManager,
    }).resolve(),
};

/** Re-exported unchanged: a pure string predicate with no environment dependency. */
export const looksLikePath = core.looksLikePath;

/** Re-exported unchanged: reads a configured entry's source with no environment dependency. */
export const sourceOf = core.sourceOf;

export function getActiveSkillEntries(options: ActiveSkillEntriesOptions): ActiveSkillEntry[] {
  return core.getActiveSkillEntries(env, options);
}

export function repositoryRelativeSkillStatus(
  cwd: string,
  agentDir: string,
  mode: "current" | "potential" = "current",
) {
  return core.repositoryRelativeSkillStatus(env, cwd, agentDir, mode);
}

export async function getSkillCatalog(options: {
  cwd: string;
  agentDir: string;
  settingsManager?: SettingsManagerLike;
}): Promise<CatalogSkill[]> {
  return core.getSkillCatalog(env, options);
}

export async function runSkillsCommand(args: string[], options: SkillCommandOptions): Promise<SkillCommandResult> {
  return core.runSkillsCommand(env, args, options);
}

/**
 * Resolves the explicitly active skills for a resource loader.
 *
 * `DefaultResourceLoader` calls this instead of carrying the resolution logic itself, which keeps the
 * upstream diff to a single call site.
 */
export async function resolveActiveSkillPaths(
  context: ActiveSkillPathsContext,
): Promise<{ paths: string[]; diagnostics: SkillDiagnostic[] }> {
  return core.resolveActiveSkillPaths(env, context);
}

/**
 * Runs the one-shot `pi skills ...` command and prints its result.
 *
 * Trust resolution lives here rather than in `main.ts` so the upstream entry point only needs to route the
 * subcommand. Catalog-reading subcommands may surface project-local skills, so they resolve project trust
 * first; mutations and `active` do not.
 */
export async function handleSkillsCli(options: {
  args: string[];
  cwd: string;
  agentDir: string;
  settingsManager: SettingsManager;
}): Promise<void> {
  const { args, cwd, agentDir, settingsManager } = options;
  const hasUI = Boolean(process.stdin.isTTY && process.stdout.isTTY);

  if (args[0] !== undefined && ["list", "search", "add"].includes(args[0])) {
    settingsManager.setProjectTrusted(
      await resolveProjectTrusted({
        cwd,
        trustStore: new ProjectTrustStore(agentDir),
        defaultProjectTrust: settingsManager.getDefaultProjectTrust(),
        projectTrustContext: createProjectTrustContext({
          cwd,
          mode: hasUI ? "interactive" : "print",
          settingsManager,
          hasUI,
        }),
      }),
    );
  }

  const result = await runSkillsCommand(args, { cwd, agentDir, settingsManager });
  const output = result.lines.join("\n");
  if (result.exitCode === 0) {
    if (output) console.log(output);
  } else {
    console.error(chalk.red(output));
    process.exitCode = result.exitCode;
  }
}

/** Runs the interactive `/skills` command. See `skill-management-core.ts` for the behaviour. */
export async function handleSkillsInteractive(text: string, context: InteractiveSkillsContext): Promise<void> {
  return core.handleSkillsInteractive(env, text, context);
}

// The runtime module keeps the full public surface the previous hand-written patch exposed, so repository
// tests and any other consumer can reach the pure helpers directly.
export const normalizeGitRemoteUrl = core.normalizeGitRemoteUrl;
export const scopeFromArgs = core.scopeFromArgs;
export const usage = core.usage;

export function resolveRepoKey(cwd: string): string | undefined {
  return core.resolveRepoKey(env, cwd);
}

export function getSkillCatalogDirs(options: { cwd: string; agentDir: string; projectTrusted?: boolean }): string[] {
  return core.getSkillCatalogDirs(env, options);
}

/**
 * Resolves one skill entry to a concrete file path, for session scope and for callers that need to check a
 * catalog name without loading every active skill.
 */
export async function resolveSkillEntryPath(
  context: ActiveSkillPathsContext,
  source: string,
): Promise<{ normalized: string; resolved: string | undefined }> {
  return core.resolveSkillEntryPath(env, context, source);
}

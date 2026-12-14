import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { QUOTA_ASYMPTOTE } from "./core/quota.ts";
import type { MeterSample } from "./core/quota.ts";
import { object } from "./usage-poller.ts";

export const ANTIGRAVITY_PROVIDER = "antigravity";
const ANTIGRAVITY_BRIDGE_BASE_URL = "agy-bridge://antigravity";
const ANTIGRAVITY_BRIDGE_API = "agy-bridge";
/** Minimum `agy` CLI version that supports the silent `agy usage` subcommand without print-mode fallback. */
export const ANTIGRAVITY_MIN_USAGE_VERSION = "1.5.22";

const VERSION_TIMEOUT_MS = 5_000;
const USAGE_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_BYTES = 512 * 1024;
const AUTH_BACKOFF_MS = 5 * 60_000;
const VERSION_TRIPLE_RE = /\d+\.\d+\.\d+/u;
const SIGNED_OUT_PATTERNS = [
  "please sign in to view account usage",
  "authentication required",
  "not logged in",
  "not signed in",
  "unauthenticated",
  '"error_code":401',
  '"status":"unauthenticated"',
] as const;

type AntigravityPool = "gemini" | "3p";

type AntigravityPoolSummary = {
  usedFraction: number;
  fiveHourFraction?: number;
  weeklyFraction?: number;
  resetAt?: number;
  exhaustedUntil?: number;
};

export type AntigravitySnapshot = {
  requestedAt: number;
  sampledAt: number;
  validUntil: number;
  version: string;
  usedFraction: number;
  pools: Partial<Record<AntigravityPool, AntigravityPoolSummary>>;
};

export type AntigravityCommandSpec = {
  program: string;
  args: readonly string[];
  env: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
  signal: AbortSignal;
};

type AntigravityCommandResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};

export type AntigravityCommandRunner = (spec: AntigravityCommandSpec) => Promise<AntigravityCommandResult>;

export type AntigravityUsageOptions = {
  now?: () => number;
  runCommand?: AntigravityCommandRunner;
  /** Called once per successful poll. Never called for a cached sample. */
  onSample?: (sample: AntigravitySnapshot) => void;
  /** Called when `agy usage` reports signed-out or unauthenticated status. */
  onAuthRejected?: (binary: string) => void;
  timeoutMs?: number;
  versionTimeoutMs?: number;
};

/** Matches only models registered by `pi-antigravity-bridge` (`agy-bridge://antigravity`). */
export function isNativeAntigravityModel(
  model: { provider: string; baseUrl?: string; api?: string } | undefined,
): boolean {
  if (model?.provider !== ANTIGRAVITY_PROVIDER || model.baseUrl !== ANTIGRAVITY_BRIDGE_BASE_URL) return false;
  return model.api === undefined || model.api === ANTIGRAVITY_BRIDGE_API;
}

/** Resolves the `agy` binary matching `pi-antigravity-bridge` (`AGY_BIN || "agy"`), unless disabled. */
export function resolveAntigravityBinary(env: Record<string, string | undefined> = process.env): string | undefined {
  if (env.PI_ROUTER_ANTIGRAVITY_USAGE === "0") return undefined;
  const trimmed = env.AGY_BIN?.trim();
  const raw = trimmed && trimmed.length > 0 ? trimmed : "agy";
  if (raw.startsWith("-") || /[\r\n\0]/u.test(raw)) return undefined;
  return raw;
}

export function parseAgyVersion(output: string): string | undefined {
  const match = VERSION_TRIPLE_RE.exec(output);
  if (!match) return undefined;
  const a = match[0].split(".").map(Number);
  const b = ANTIGRAVITY_MIN_USAGE_VERSION.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff > 0 ? match[0] : undefined;
  }
  return match[0];
}

function cleanSpawnEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key.toUpperCase() !== "AGY_CLI_DISABLE_AUTO_UPDATE") out[key] = value;
  }
  out.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  return out;
}

function killTree(child: ReturnType<typeof spawn>): void {
  try {
    if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    // Process may have already exited.
  }
}

async function defaultRunCommand(spec: AntigravityCommandSpec): Promise<AntigravityCommandResult> {
  if (spec.signal.aborted) return { code: null, stdout: "", stderr: "", timedOut: false };
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(spec.program, [...spec.args], {
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        detached: process.platform !== "win32",
        windowsHide: true,
        env: spec.env,
      });
    } catch {
      resolve({ code: null, stdout: "", stderr: "", timedOut: false });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      spec.signal.removeEventListener("abort", onAbort);
      resolve({ code, stdout, stderr, timedOut });
    };
    const append = (cur: string, chunk: string) =>
      cur.length >= spec.maxOutputBytes ? cur : (cur + chunk).slice(0, spec.maxOutputBytes);
    const onAbort = () => {
      killTree(child);
      finish(null);
    };
    spec.signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, spec.timeoutMs);
    timer.unref();
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout = append(stdout, chunk);
      if (stdout.length >= spec.maxOutputBytes) killTree(child);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr = append(stderr, chunk);
    });
    child.on("error", () => {
      finish(null);
    });
    child.on("close", finish);
  });
}

function poolForBucket(id: string, groupName: string): AntigravityPool | undefined {
  if (/^gemini(?:-|$)/iu.test(id) || /^gemini\b/iu.test(groupName)) return "gemini";
  if (/^3p(?:-|$)/iu.test(id) || /\b(?:claude|gpt|3p|third[- ]party)\b/iu.test(groupName)) return "3p";
  return undefined;
}

type ParsedBucket = { pool: AntigravityPool | undefined; window: string; usedFraction: number; resetAt?: number };

/**
 * A bucket with no scheduled reset (unused windows leave `reset_time` out, or send the zero-value epoch) has `{}`. A real
 * reset that has already passed is `"stale"`: the reading describes a window that has since renewed, so like the Go and
 * Codex parsers the whole sample is rejected rather than cached as exhausted with no end in sight.
 */
function parseResetAt(value: unknown, now: number): { resetAt?: number } | "stale" {
  if (typeof value !== "string" || !value) return {};
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return {};
  return parsed > now ? { resetAt: parsed } : "stale";
}

function parseBucket(rawBucket: unknown, groupName: string, now: number): ParsedBucket | null | undefined {
  const entry = object(rawBucket);
  if (entry.disabled === true) return null;
  const id = typeof entry.id === "string" && entry.id ? entry.id : undefined;
  const remaining = entry.remaining_fraction;
  if (!id || typeof remaining !== "number" || !Number.isFinite(remaining)) return undefined;
  const reset = parseResetAt(entry.reset_time, now);
  if (reset === "stale") return undefined;
  return {
    pool: poolForBucket(id, groupName),
    window: typeof entry.window === "string" ? entry.window : "unknown",
    usedFraction: 1 - Math.max(0, Math.min(1, remaining)),
    ...reset,
  };
}

function parseGroups(groups: unknown[], now: number): ParsedBucket[] | undefined {
  const buckets: ParsedBucket[] = [];
  for (const rawGroup of groups) {
    const group = object(rawGroup);
    const groupName = typeof group.name === "string" ? group.name : "";
    if (!groupName || !Array.isArray(group.buckets)) return undefined;
    for (const rawBucket of group.buckets) {
      const parsed = parseBucket(rawBucket, groupName, now);
      if (parsed === undefined) return undefined;
      if (parsed !== null) buckets.push(parsed);
    }
  }
  return buckets.length > 0 ? buckets : undefined;
}

function minTime(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  return b === undefined ? a : Math.min(a, b);
}

function maxTime(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  return b === undefined ? a : Math.max(a, b);
}

function summarizePool(buckets: readonly ParsedBucket[]): AntigravityPoolSummary | undefined {
  if (buckets.length === 0) return undefined;
  let usedFraction = 0;
  let fiveHourFraction: number | undefined;
  let weeklyFraction: number | undefined;
  let resetAt: number | undefined;
  let exhaustedUntil: number | undefined;
  for (const bucket of buckets) {
    usedFraction = Math.max(usedFraction, bucket.usedFraction);
    if (bucket.window === "5h") fiveHourFraction = Math.max(fiveHourFraction ?? 0, bucket.usedFraction);
    if (bucket.window === "weekly") weeklyFraction = Math.max(weeklyFraction ?? 0, bucket.usedFraction);
    resetAt = minTime(resetAt, bucket.resetAt);
    if (bucket.usedFraction >= QUOTA_ASYMPTOTE) exhaustedUntil = maxTime(exhaustedUntil, bucket.resetAt);
  }
  return {
    usedFraction,
    ...(fiveHourFraction === undefined ? {} : { fiveHourFraction }),
    ...(weeklyFraction === undefined ? {} : { weeklyFraction }),
    ...(resetAt === undefined ? {} : { resetAt }),
    ...(exhaustedUntil === undefined ? {} : { exhaustedUntil }),
  };
}

function envelopeShowsModelTurn(value: unknown): boolean {
  const env = object(value);
  return (
    (typeof env.num_turns === "number" && env.num_turns > 0) ||
    (Array.isArray(env.denied_actions) && env.denied_actions.length > 0) ||
    (typeof env.conversation_id === "string" && env.conversation_id.length > 0)
  );
}

function parseEnvelopeJson(line: string): unknown {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

/** Parses `agy usage --output-format json` stdout into per-pool summaries, rejecting model-turn envelopes. */
export function parseAntigravityUsageOutput(
  stdout: string,
  requestedAt: number,
  sampledAt: number,
  intervalMs: number,
  version: string,
): { status: "ok"; snapshot: AntigravitySnapshot } | { status: "model-turn" } | { status: "invalid" } {
  for (const line of stdout.split(/\r?\n/u)) {
    const parsed = parseEnvelopeJson(line);
    if (parsed === undefined) continue;
    if (envelopeShowsModelTurn(parsed)) return { status: "model-turn" };
    const envelope = object(parsed);
    const command = object(envelope.command);
    const data = object(command.data);
    if (envelope.status !== "SUCCESS" || command.name !== "usage" || !Array.isArray(data.groups)) continue;
    const buckets = parseGroups(data.groups, sampledAt);
    if (!buckets) return { status: "invalid" };
    const pools: Partial<Record<AntigravityPool, AntigravityPoolSummary>> = {};
    for (const pool of ["gemini", "3p"] as const) {
      const summary = summarizePool(buckets.filter((b) => b.pool === pool));
      if (summary) pools[pool] = summary;
    }
    const earliestReset = buckets.reduce<number | undefined>((min, b) => minTime(min, b.resetAt), undefined);
    return {
      status: "ok",
      snapshot: {
        requestedAt,
        sampledAt,
        validUntil: Math.min(earliestReset ?? Number.POSITIVE_INFINITY, sampledAt + 2 * intervalMs),
        version,
        usedFraction: Math.max(...buckets.map((b) => b.usedFraction)),
        pools,
      },
    };
  }
  return { status: "invalid" };
}

function formatPool(label: string, summary: AntigravityPoolSummary): string {
  const pct = (summary.usedFraction * 100).toFixed(0);
  const parts: string[] = [];
  if (summary.fiveHourFraction !== undefined) parts.push(`5h ${(summary.fiveHourFraction * 100).toFixed(0)}%`);
  if (summary.weeklyFraction !== undefined) parts.push(`weekly ${(summary.weeklyFraction * 100).toFixed(0)}%`);
  return parts.length > 0 ? `${label} ${pct}% used (${parts.join(", ")})` : `${label} ${pct}% used`;
}

/** Gemini models share the `gemini` pool; every other model agy serves (Claude, GPT) shares the `3p` pool. */
export function antigravityPoolForModel(modelId: string): AntigravityPool {
  return /^gemini(?:-|$)/iu.test(modelId) ? "gemini" : "3p";
}

/**
 * What a poll says about the provider's quota group, from the pools its routed models draw on. A group hold is shared
 * by every route in the group, so a reading lifts it when any routed pool has room (a used-up pool still excludes its
 * own models by their own fraction) and extends it only once every routed pool is used up, to when the first frees up.
 * Pools no routed model draws on are ignored: a Gemini route's hold must not follow the Claude/GPT pool, or the reverse.
 * A routed pool missing from the reading is unmeasured, not used up: it may have room, so the reading can lift a hold
 * but cannot say the group is out.
 */
export function antigravityGroupMeter(
  snapshot: AntigravitySnapshot,
  modelIds: readonly string[],
): MeterSample | undefined {
  const routed = [...new Set(modelIds.map(antigravityPoolForModel))];
  const pools = routed.flatMap((name) => snapshot.pools[name] ?? []);
  if (pools.length === 0) return undefined;
  const fraction = Math.min(...pools.map((pool) => pool.usedFraction));
  if (pools.length < routed.length && fraction >= QUOTA_ASYMPTOTE) return undefined;
  const resets = pools.flatMap((pool) => (pool.exhaustedUntil === undefined ? [] : [pool.exhaustedUntil]));
  return {
    fraction,
    requestedAt: snapshot.requestedAt,
    ...(resets.length === pools.length ? { exhaustedUntil: Math.min(...resets) } : {}),
  };
}

/**
 * Prompt-driven capture of `agy usage --output-format json` (`agy >= 1.5.22` only, never `-p /usage` fallback).
 * The reading belongs to the host `agy` login: `agy usage` exposes no account id, so it cannot be tied to the account
 * the bridge serves requests with. They are the same account unless `agy` is pointed at a different login.
 */
export class AntigravityUsage {
  private readonly now: () => number;
  private readonly runCommand: AntigravityCommandRunner;
  private readonly onSample: ((sample: AntigravitySnapshot) => void) | undefined;
  private readonly onAuthRejected: ((binary: string) => void) | undefined;
  private readonly timeoutMs: number;
  private readonly versionTimeoutMs: number;

  private binaryId: string | undefined;
  private cached: AntigravitySnapshot | undefined;
  private request: AbortController | undefined;
  private nextPollAt = -Infinity;
  private readonly verifiedVersions = new Map<string, string>();
  private readonly unsupportedBinaries = new Set<string>();

  constructor(options: AntigravityUsageOptions = {}) {
    this.now = options.now ?? Date.now;
    this.runCommand = options.runCommand ?? defaultRunCommand;
    this.onSample = options.onSample;
    this.onAuthRejected = options.onAuthRejected;
    this.timeoutMs = options.timeoutMs ?? USAGE_TIMEOUT_MS;
    this.versionTimeoutMs = options.versionTimeoutMs ?? VERSION_TIMEOUT_MS;
  }

  snapshot(binary: string | undefined): AntigravitySnapshot | undefined {
    this.acceptBinary(binary);
    return this.cached && this.now() < this.cached.validUntil ? this.cached : undefined;
  }

  /** The used fraction of the pool a model draws on, so the Claude/GPT pool never speaks for a Gemini model. */
  fractionFor(binary: string | undefined, modelId: string): number | undefined {
    return this.snapshot(binary)?.pools[antigravityPoolForModel(modelId)]?.usedFraction;
  }

  display(binary: string | undefined): string | undefined {
    const snap = this.snapshot(binary);
    if (!snap) return undefined;
    const parts: string[] = [];
    if (snap.pools.gemini) parts.push(formatPool("Gemini", snap.pools.gemini));
    if (snap.pools["3p"]) parts.push(formatPool("Claude/GPT", snap.pools["3p"]));
    if (parts.length === 0) return undefined;
    return `Antigravity CLI quota (host account): ${parts.join(", ")}`;
  }

  stop(): void {
    this.request?.abort();
    this.request = undefined;
    this.cached = undefined;
    this.binaryId = undefined;
    this.nextPollAt = -Infinity;
  }

  async refresh(
    intervalMs: number,
    binary: string | undefined,
    env: Record<string, string | undefined> = process.env,
  ): Promise<void> {
    if (intervalMs <= 0) {
      this.stop();
      return;
    }
    this.acceptBinary(binary);
    if (binary === undefined || this.request || this.now() < this.nextPollAt) return;
    const controller = new AbortController();
    this.request = controller;
    try {
      await this.poll(intervalMs, binary, cleanSpawnEnv(env), controller.signal);
    } catch {
      if (this.request === controller) this.cached = undefined;
    } finally {
      if (this.request === controller) this.request = undefined;
    }
  }

  private acceptBinary(binary: string | undefined): void {
    const id = binary === undefined ? undefined : createHash("sha256").update(binary).digest("hex");
    if (id !== this.binaryId) {
      this.stop();
      this.binaryId = id;
    }
  }

  private async resolveVersion(
    binary: string,
    env: Record<string, string>,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (this.unsupportedBinaries.has(binary)) return undefined;
    const cached = this.verifiedVersions.get(binary);
    if (cached) return cached;
    const result = await this.runCommand({
      program: binary,
      args: ["--version"],
      env,
      timeoutMs: this.versionTimeoutMs,
      maxOutputBytes: 16 * 1024,
      signal: AbortSignal.any([signal, AbortSignal.timeout(this.versionTimeoutMs)]),
    });
    signal.throwIfAborted();
    if (result.timedOut || result.code !== 0) return undefined;
    const version = parseAgyVersion(`${result.stdout}\n${result.stderr}`);
    if (!version) {
      this.unsupportedBinaries.add(binary);
      return undefined;
    }
    this.verifiedVersions.set(binary, version);
    return version;
  }

  private async poll(
    intervalMs: number,
    binary: string,
    env: Record<string, string>,
    signal: AbortSignal,
  ): Promise<void> {
    const startedAt = this.now();
    this.nextPollAt = startedAt + intervalMs;
    const version = await this.resolveVersion(binary, env, signal);
    signal.throwIfAborted();
    if (!version) {
      this.cached = undefined;
      return;
    }
    const result = await this.runCommand({
      program: binary,
      args: ["usage", "--output-format", "json"],
      env,
      timeoutMs: this.timeoutMs,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]),
    });
    signal.throwIfAborted();
    const sampledAt = this.now();
    const parsed = parseAntigravityUsageOutput(result.stdout, startedAt, sampledAt, intervalMs, version);
    if (parsed.status === "model-turn") {
      this.unsupportedBinaries.add(binary);
      this.cached = undefined;
      return;
    }
    if (parsed.status === "invalid" || result.timedOut || result.code !== 0) {
      this.cached = undefined;
      const combined = `${result.stdout}\n${result.stderr}`.toLowerCase();
      if (SIGNED_OUT_PATTERNS.some((pattern) => combined.includes(pattern))) {
        this.nextPollAt = sampledAt + Math.max(intervalMs, AUTH_BACKOFF_MS);
        this.onAuthRejected?.(binary);
      }
      return;
    }
    this.cached = parsed.snapshot;
    const resetAt = Object.values(parsed.snapshot.pools).reduce<number | undefined>(
      (min, p) => minTime(min, p.resetAt),
      undefined,
    );
    if (resetAt !== undefined) this.nextPollAt = Math.min(this.nextPollAt, resetAt);
    this.onSample?.(parsed.snapshot);
  }
}

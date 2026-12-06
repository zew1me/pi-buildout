import { randomUUID } from "node:crypto";
import { QUOTA_WINDOWS, QUOTA_WINDOW_MS, quotaGroupFor } from "./config.ts";
import type { RouterConfig } from "./config.ts";
import { routeKey } from "./types.ts";
import type { RouteRef } from "./types.ts";

/**
 * Local quota ledger. Neither OpenCode Go nor ChatGPT/Codex exposes remaining quota, so usage is
 * approximated from every response Pi processes on this machine received, weighted by configured per-model
 * request cost, and corrected by provider signals (rate-limit headers, quota errors) whenever they appear.
 * Processes share one file and merge it best effort, so records carry an id.
 */
type UsageRecord = { id: string; at: number; group: string; key: string; units: number; tokens: number };

export type Cooldown = { until: number; streak: number; reason: string };

export type QuotaState = {
  version: 1;
  records: UsageRecord[];
  /** Keyed by `provider/model` or `group:<name>`. */
  cooldowns: Record<string, Cooldown>;
  /** Latest provider-reported used fraction per group (from rate-limit headers). */
  observed: Record<string, { usedFraction: number; at: number }>;
};

const COOLDOWN_BASE_MS = 60_000;
const COOLDOWN_FACTOR = 4;
/** Weekly limits exist, so a cooldown may last up to a week. */
export const COOLDOWN_CAP_MS = 7 * 24 * 3_600_000;
/** Largest timestamp a JavaScript Date can hold. */
const MAX_DATE_MS = 8.64e15;
const OBSERVED_TTL_MS = 10 * 60_000;

export function emptyQuotaState(): QuotaState {
  return { version: 1, records: [], cooldowns: {}, observed: {} };
}

function isUsageRecord(value: unknown): value is Omit<UsageRecord, "id"> & { id?: unknown } {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.at === "number" &&
    typeof record.group === "string" &&
    typeof record.key === "string" &&
    typeof record.units === "number" &&
    typeof record.tokens === "number"
  );
}

function plainObject<T>(value: unknown): Record<string, T> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, T>) : {};
}

/** Records written before ids existed get a stable id from their content and occurrence. */
function withIds(records: (Omit<UsageRecord, "id"> & { id?: unknown })[]): UsageRecord[] {
  const seen = new Map<string, number>();
  return records.map((record) => {
    if (typeof record.id === "string" && record.id) return { ...record, id: record.id };
    const content = `${String(record.at)}:${record.key}:${String(record.tokens)}`;
    const ordinal = seen.get(content) ?? 0;
    seen.set(content, ordinal + 1);
    return { ...record, id: `${content}:${String(ordinal)}` };
  });
}

export function normalizeQuotaState(value: unknown): QuotaState {
  if (typeof value !== "object" || value === null) return emptyQuotaState();
  const candidate = value as Record<string, unknown>;
  if (candidate.version !== 1 || !Array.isArray(candidate.records)) return emptyQuotaState();
  return {
    version: 1,
    records: withIds(candidate.records.filter(isUsageRecord)),
    cooldowns: Object.fromEntries(
      Object.entries(plainObject<Cooldown | null>(candidate.cooldowns)).filter(
        (entry): entry is [string, Cooldown] =>
          typeof entry[1] === "object" &&
          entry[1] !== null &&
          Number.isFinite(entry[1].until) &&
          Math.abs(entry[1].until) <= MAX_DATE_MS &&
          Number.isFinite(entry[1].streak),
      ),
    ),
    observed: Object.fromEntries(
      Object.entries(plainObject<{ usedFraction: number; at: number } | null>(candidate.observed)).filter(
        (entry): entry is [string, { usedFraction: number; at: number }] =>
          typeof entry[1] === "object" &&
          entry[1] !== null &&
          Number.isFinite(entry[1].usedFraction) &&
          Number.isFinite(entry[1].at) &&
          Math.abs(entry[1].at) <= MAX_DATE_MS,
      ),
    ),
  };
}

/** Copy of `record` without `keys`. */
export function omitKeys<T>(record: Record<string, T>, ...keys: string[]): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));
}

function modelWeight(config: RouterConfig, route: Pick<RouteRef, "provider" | "modelId">): number {
  return config.modelWeights[routeKey(route)] ?? 1;
}

/** Appends a request and drops records older than the longest window. */
export function recordUsage(
  state: QuotaState,
  config: RouterConfig,
  entry: { now: number; provider: string; modelId: string; tokens: number; id?: string },
): QuotaState {
  const horizon = entry.now - QUOTA_WINDOW_MS.month;
  const record: UsageRecord = {
    id: entry.id ?? randomUUID(),
    at: entry.now,
    group: quotaGroupFor(config, entry.provider),
    key: routeKey(entry),
    units: modelWeight(config, entry),
    tokens: Math.max(0, entry.tokens),
  };
  return { ...state, records: [...state.records.filter((r) => r.at >= horizon), record] };
}

/**
 * Highest used fraction across budgeted windows (or an authoritative subscription meter) and any
 * fresh rate-limit observation. Undefined means no signal.
 */
export function usedFraction(
  state: QuotaState,
  config: RouterConfig,
  group: string,
  now: number,
  subscriptionFraction?: number,
): number | undefined {
  let fraction = subscriptionFraction;
  const budgets = subscriptionFraction === undefined ? (config.quotaGroups[group]?.budgets ?? {}) : {};
  for (const window of QUOTA_WINDOWS) {
    const budget = budgets[window];
    if (!budget) continue;
    const since = now - QUOTA_WINDOW_MS[window];
    const used = state.records.filter((r) => r.group === group && r.at >= since).reduce((sum, r) => sum + r.units, 0);
    fraction = Math.max(fraction ?? 0, used / budget);
  }
  const observed = state.observed[group];
  if (observed && now - observed.at <= OBSERVED_TTL_MS) fraction = Math.max(fraction ?? 0, observed.usedFraction);
  return fraction;
}

/** Used fraction at which a quota group counts as exhausted and its routes are skipped. */
export const QUOTA_ASYMPTOTE = 0.98;
const QUOTA_STEEPNESS = 0.25;

/**
 * Preference multiplier from the used fraction f: exp(-k · f / (0.98 - f)). It is 1 with no
 * signal or no usage and decays exponentially towards 0 as f approaches the 0.98 asymptote
 * (about 0.77 at 50 %, 0.33 at 80 %, 0.06 at 90 %); at or past 0.98 it is 0.
 */
export function quotaMultiplier(fraction: number | undefined): number {
  if (fraction === undefined || fraction <= 0) return 1;
  if (fraction >= QUOTA_ASYMPTOTE) return 0;
  return Math.exp((-QUOTA_STEEPNESS * fraction) / (QUOTA_ASYMPTOTE - fraction));
}

export function groupCooldownKey(group: string): string {
  return `group:${group}`;
}

export function activeCooldown(
  state: QuotaState,
  config: RouterConfig,
  route: Pick<RouteRef, "provider" | "modelId">,
  now: number,
): Cooldown | undefined {
  for (const key of [routeKey(route), groupCooldownKey(quotaGroupFor(config, route.provider))]) {
    const cooldown = state.cooldowns[key];
    if (cooldown && cooldown.until > now) return cooldown;
  }
  return undefined;
}

export function backoffMs(step: number): number {
  return Math.min(COOLDOWN_CAP_MS, COOLDOWN_BASE_MS * COOLDOWN_FACTOR ** Math.max(0, step));
}

/**
 * Starts or extends a cooldown. Each repeat failure multiplies the wait by four, capped at a week;
 * a provider-supplied retry-after wins when it is longer.
 */
export function applyCooldown(
  state: QuotaState,
  key: string,
  options: { now: number; reason: string; initialStep?: number; retryAfterMs?: number },
): QuotaState {
  const previous = state.cooldowns[key];
  const streak = previous ? previous.streak + 1 : (options.initialStep ?? 0);
  const wait = Math.min(COOLDOWN_CAP_MS, Math.max(backoffMs(streak), options.retryAfterMs ?? 0));
  return {
    ...state,
    cooldowns: {
      ...state.cooldowns,
      // Never shorten a longer hold already in place (e.g. a retry-after or weekly limit).
      [key]: { until: Math.max(previous?.until ?? 0, options.now + wait), streak, reason: options.reason },
    },
  };
}

/** A successful response clears the model's cooldown and its group's. */
export function clearCooldowns(
  state: QuotaState,
  config: RouterConfig,
  provider: string,
  modelId?: string,
): QuotaState {
  const keys = [groupCooldownKey(quotaGroupFor(config, provider))];
  if (modelId) keys.push(routeKey({ provider, modelId }));
  return { ...state, cooldowns: omitKeys(state.cooldowns, ...keys) };
}

export function recordObservedFraction(
  state: QuotaState,
  group: string,
  usedFractionValue: number,
  now: number,
): QuotaState {
  return {
    ...state,
    observed: { ...state.observed, [group]: { usedFraction: Math.min(1, Math.max(0, usedFractionValue)), at: now } },
  };
}

function header(headers: Record<string, string>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === wanted) return value;
  return undefined;
}

/** Parses `retry-after` (seconds or HTTP date) into milliseconds. */
export function parseRetryAfterMs(headers: Record<string, string>, now: number): number | undefined {
  const value = header(headers, "retry-after-ms") ?? header(headers, "retry-after");
  if (!value) return undefined;
  if (header(headers, "retry-after-ms") !== undefined) {
    const ms = Number(value);
    return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/** Used fraction from OpenAI-style `x-ratelimit-{limit,remaining}-{requests,tokens}` headers. */
export function parseRateLimitUsedFraction(headers: Record<string, string>): number | undefined {
  let fraction: number | undefined;
  for (const unit of ["requests", "tokens"]) {
    const limit = Number(header(headers, `x-ratelimit-limit-${unit}`));
    const remaining = Number(header(headers, `x-ratelimit-remaining-${unit}`));
    if (Number.isFinite(limit) && limit > 0 && Number.isFinite(remaining)) {
      fraction = Math.max(fraction ?? 0, 1 - remaining / limit);
    }
  }
  return fraction;
}

function mergeCooldowns(
  local: Readonly<Record<string, Cooldown>>,
  other: Readonly<Record<string, Cooldown>>,
  synced: Readonly<Record<string, number>>,
): Record<string, Cooldown> {
  const cooldowns: Record<string, Cooldown> = {};
  for (const [key, ours] of Object.entries(local)) {
    // Gone from the file though unchanged here since the last merge: another process cleared it.
    if (key in other || synced[key] !== ours.until) cooldowns[key] = ours;
  }
  for (const [key, theirs] of Object.entries(other)) {
    const ours = local[key];
    if (!ours) {
      if (synced[key] !== theirs.until) cooldowns[key] = theirs;
    } else if (theirs.until > ours.until) cooldowns[key] = theirs;
  }
  return cooldowns;
}

/**
 * Merges another process's ledger (read from disk) into this one. Records are a union by id within the
 * longest window. `synced` is each cooldown's `until` at the last merge: a cooldown one side cleared since then
 * stays cleared unless the other side renewed it; otherwise the later `until` wins. Observations keep the newest.
 */
export function mergeQuotaStates(
  local: QuotaState,
  other: QuotaState,
  now: number,
  synced: Readonly<Record<string, number>> = {},
): QuotaState {
  const horizon = now - QUOTA_WINDOW_MS.month;
  const records = new Map<string, UsageRecord>();
  for (const record of [...other.records, ...local.records]) if (record.at >= horizon) records.set(record.id, record);
  const cooldowns = mergeCooldowns(local.cooldowns, other.cooldowns, synced);
  const observed = { ...local.observed };
  for (const [group, value] of Object.entries(other.observed)) {
    if ((observed[group]?.at ?? -Infinity) < value.at) observed[group] = value;
  }
  return {
    version: 1,
    records: [...records.values()].sort((a, b) => a.at - b.at),
    cooldowns,
    observed,
  };
}

/**
 * The cooldown baseline after a merge, whether or not the write that follows succeeds. A key advances to the
 * merged value only where the file already holds that value (or neither side holds it); a key that differs is a
 * local change not yet written, so it keeps its old baseline until a write lands.
 */
export function syncedBaseline(
  previous: Readonly<Record<string, number>>,
  merged: Readonly<Record<string, number>>,
  disk: Readonly<Record<string, number>>,
): Record<string, number> {
  const baseline: Record<string, number> = {};
  for (const key of new Set([...Object.keys(previous), ...Object.keys(merged), ...Object.keys(disk)])) {
    const value = merged[key] === disk[key] ? merged[key] : previous[key];
    if (value !== undefined) baseline[key] = value;
  }
  return baseline;
}

/** Cooldown `until` per key: the view a later merge compares against to tell local clears from remote news. */
export function cooldownSnapshot(state: QuotaState): Record<string, number> {
  return Object.fromEntries(Object.entries(state.cooldowns).map(([key, cooldown]) => [key, cooldown.until]));
}

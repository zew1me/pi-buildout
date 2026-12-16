import { randomUUID } from "node:crypto";
import { QUOTA_WINDOWS, QUOTA_WINDOW_MS, quotaGroupFor } from "./config.ts";
import type { RouterConfig } from "./config.ts";
import { routeKey } from "./types.ts";
import type { RouteRef } from "./types.ts";

/**
 * Local quota ledger. Neither OpenCode Go nor ChatGPT/Codex exposes remaining quota, so usage is
 * approximated from every response Pi processes on this machine received, weighted by configured per-model
 * request cost, and corrected by provider signals (rate-limit headers, quota errors) whenever they appear.
 * Usage is kept as time buckets so the shared aggregate stays small; see `quota-ledger.ts` for how
 * processes share it.
 */
export type UsageBucket = {
  group: string;
  key: string;
  /** Bucket start in epoch ms; the bucket covers [start, start + span). */
  start: number;
  span: number;
  units: number;
  tokens: number;
  count: number;
};

/** One response's usage, as journaled and folded. */
export type UsageEvent = {
  t: "usage";
  id: string;
  at: number;
  group: string;
  key: string;
  units: number;
  tokens: number;
};

export type Cooldown = {
  until: number;
  streak: number;
  reason: string;
  /** When the hold began; kept while it is extended. Holds written before this field existed have none. */
  since?: number;
  /** When the latest failure set or extended the hold. A meter reading sent before it cannot change the hold. */
  failedAt?: number;
  /** Group holds only: when the last probe request was let through, and how many have been. */
  probeAt?: number;
  probes?: number;
};

export type QuotaState = {
  version: 2;
  usage: UsageBucket[];
  /** Keyed by `provider/model` or `group:<name>`. */
  cooldowns: Record<string, Cooldown>;
  /** Latest provider-reported used fraction per group (from rate-limit headers). */
  observed: Record<string, { usedFraction: number; at: number }>;
};

const COOLDOWN_BASE_MS = 60_000;
const COOLDOWN_FACTOR = 4;
/** Weekly limits exist, so a cooldown may last up to a week. */
export const COOLDOWN_CAP_MS = 7 * 24 * 3_600_000;
const OBSERVED_TTL_MS = 10 * 60_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
/** Minute buckets cover the five-hour window exactly enough; older usage is kept per hour. */
const FINE_HORIZON_MS = 6 * HOUR_MS;

export function emptyQuotaState(): QuotaState {
  return { version: 2, usage: [], cooldowns: {}, observed: {} };
}

/** Copy of `record` without `keys`. */
export function omitKeys<T>(record: Record<string, T>, ...keys: string[]): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));
}

function modelWeight(config: RouterConfig, route: Pick<RouteRef, "provider" | "modelId">): number {
  return config.modelWeights[routeKey(route)] ?? 1;
}

/** A response's usage, priced with the current config. */
export function usageEvent(
  config: RouterConfig,
  entry: { now: number; provider: string; modelId: string; tokens: number; id?: string },
): UsageEvent {
  return {
    t: "usage",
    id: entry.id ?? randomUUID(),
    at: entry.now,
    group: quotaGroupFor(config, entry.provider),
    key: routeKey(entry),
    units: modelWeight(config, entry),
    tokens: Math.max(0, entry.tokens),
  };
}

function bucketSpan(at: number, now: number): number {
  return now - at > FINE_HORIZON_MS ? HOUR_MS : MINUTE_MS;
}

function bucketId(bucket: Pick<UsageBucket, "group" | "key" | "start" | "span">): string {
  return `${bucket.group}\u0000${bucket.key}\u0000${String(bucket.start)}\u0000${String(bucket.span)}`;
}

/**
 * Moves minute buckets older than six hours into hour buckets and drops buckets past the longest window.
 * Totals are preserved: hour boundaries are minute boundaries.
 */
export function compactUsage(usage: readonly UsageBucket[], now: number): UsageBucket[] {
  const horizon = now - QUOTA_WINDOW_MS.month;
  const buckets = new Map<string, UsageBucket>();
  for (const bucket of usage) {
    if (bucket.start + bucket.span <= horizon) continue;
    const coarse = bucket.span < HOUR_MS && bucket.start + bucket.span <= now - FINE_HORIZON_MS;
    const start = coarse ? Math.floor(bucket.start / HOUR_MS) * HOUR_MS : bucket.start;
    const span = coarse ? HOUR_MS : bucket.span;
    const id = bucketId({ ...bucket, start, span });
    const existing = buckets.get(id);
    buckets.set(
      id,
      existing
        ? {
            ...existing,
            units: existing.units + bucket.units,
            tokens: existing.tokens + bucket.tokens,
            count: existing.count + bucket.count,
          }
        : { ...bucket, start, span },
    );
  }
  return [...buckets.values()].sort((a, b) => a.start - b.start || bucketId(a).localeCompare(bucketId(b)));
}

/** The bucket one response falls in: per minute within six hours of `now`, per hour before that. */
export function usageBucket(event: UsageEvent, now: number): UsageBucket {
  const span = bucketSpan(event.at, now);
  return {
    group: event.group,
    key: event.key,
    start: Math.floor(event.at / span) * span,
    span,
    units: event.units,
    tokens: event.tokens,
    count: 1,
  };
}

/** Adds one response to its bucket, then compacts. Events past the longest window are dropped. */
export function addUsage(state: QuotaState, event: UsageEvent, now: number): QuotaState {
  return { ...state, usage: compactUsage([...state.usage, usageBucket(event, now)], now) };
}

/** Records a request and drops usage older than the longest window. */
export function recordUsage(
  state: QuotaState,
  config: RouterConfig,
  entry: { now: number; provider: string; modelId: string; tokens: number; id?: string },
): QuotaState {
  return addUsage(state, usageEvent(config, entry), entry.now);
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
    // A bucket that overlaps the window counts whole: the estimate errs towards more use, by at most a minute.
    const used = state.usage
      .filter((b) => b.group === group && b.start + b.span > since)
      .reduce((sum, b) => sum + b.units, 0);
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

/** First wait before a held group is probed; it doubles with each probe, up to `PROBE_MAX_MS`. */
export const PROBE_BASE_MS = 30 * MINUTE_MS;
const PROBE_MAX_MS = 4 * HOUR_MS;

/** When a group hold next lets one request through, or undefined if it has no start (so it is due now). */
export function nextProbeAt(cooldown: Cooldown): number | undefined {
  const from = cooldown.probeAt ?? cooldown.since;
  if (from === undefined) return undefined;
  return from + Math.min(PROBE_MAX_MS, PROBE_BASE_MS * 2 ** (cooldown.probes ?? 0));
}

/**
 * A group hold can only end by expiring otherwise: while it is in force nothing is dispatched to the group, so no
 * success can clear it. Once it has lasted a probe interval, one request may go through as a probe.
 */
export function probeDue(cooldown: Cooldown, now: number): boolean {
  return cooldown.until > now && (nextProbeAt(cooldown) ?? -Infinity) <= now;
}

/** Records that a probe was let through, so this and other instances hold the group for the next interval. */
export function markProbe(state: QuotaState, key: string, now: number): QuotaState {
  const cooldown = state.cooldowns[key];
  if (!cooldown) return state;
  return {
    ...state,
    cooldowns: { ...state.cooldowns, [key]: { ...cooldown, probeAt: now, probes: (cooldown.probes ?? 0) + 1 } },
  };
}

/**
 * The hold excluding a route, if any. With `allowProbe`, a group hold whose probe is due does not exclude it: the
 * caller must then `markProbe` if it dispatches there. A probe lifts only the hold, never the quota check that
 * follows: a used fraction at or past the asymptote (a fresh meter, a configured budget or a rate-limit header) still
 * excludes the route, since a request sent then is expected to fail. The meter moves such a hold to its reset, and a
 * budget frees itself as its window rolls on.
 */
export function activeCooldown(
  state: QuotaState,
  config: RouterConfig,
  route: Pick<RouteRef, "provider" | "modelId">,
  now: number,
  allowProbe = false,
): Cooldown | undefined {
  const own = state.cooldowns[routeKey(route)];
  if (own && own.until > now) return own;
  const group = state.cooldowns[groupCooldownKey(quotaGroupFor(config, route.provider))];
  if (group && group.until > now && !(allowProbe && probeDue(group, now))) return group;
  return undefined;
}

export function backoffMs(step: number): number {
  return Math.min(COOLDOWN_CAP_MS, COOLDOWN_BASE_MS * COOLDOWN_FACTOR ** Math.max(0, step));
}

/** The first backoff step that reaches the cap; a streak never grows past it. */
const MAX_STREAK = Math.ceil(Math.log(COOLDOWN_CAP_MS / COOLDOWN_BASE_MS) / Math.log(COOLDOWN_FACTOR));

/**
 * Starts or extends a cooldown. Each repeat failure multiplies the wait by four, capped at a week;
 * failures reported within a minute of the latest report share that step while the hold is active.
 * A stated reset replaces estimated backoff; a longer retry-after still wins.
 */
export function applyCooldown(
  state: QuotaState,
  key: string,
  options: { now: number; reason: string; initialStep?: number; retryAfterMs?: number; resetAfterMs?: number },
): QuotaState {
  const previous = state.cooldowns[key];
  // A hold still in force keeps its start and probe count, so a failed probe doubles the next interval.
  const live = previous && previous.until > options.now ? previous : undefined;
  const lastFailure = live?.failedAt ?? live?.since;
  const burst = lastFailure !== undefined && options.now - lastFailure < MINUTE_MS;
  const streak = Math.min(MAX_STREAK, previous ? previous.streak + (burst ? 0 : 1) : (options.initialStep ?? 0));
  const wait = Math.min(
    COOLDOWN_CAP_MS,
    Math.max(options.resetAfterMs ?? (burst ? 0 : backoffMs(streak)), options.retryAfterMs ?? 0),
  );
  const since = live ? live.since : options.now;
  return {
    ...state,
    cooldowns: {
      ...state.cooldowns,
      // Only a stated reset can replace a longer existing hold.
      [key]: {
        until: Math.max(options.resetAfterMs === undefined ? (previous?.until ?? 0) : 0, options.now + wait),
        streak,
        reason: options.reason,
        ...(since === undefined ? {} : { since }),
        failedAt: Math.max(lastFailure ?? options.now, options.now),
        ...(live?.probeAt === undefined ? {} : { probeAt: live.probeAt }),
        ...(live?.probes === undefined ? {} : { probes: live.probes }),
      },
    },
  };
}

/** A native meter reading: its used fraction, when the poll was sent, and when its exhausted windows reset. */
export type MeterSample = { fraction: number; requestedAt: number; exhaustedUntil?: number };

/**
 * Reconciles a group hold with a fresh meter reading. Only a reading whose poll was sent after the hold's latest
 * failure counts. One that shows room clears the hold; one at or past the asymptote moves its end to when the
 * exhausted windows reset. With no hold in force, or an older reading, nothing changes. Returns the steps to journal
 * in order: shortening a hold takes a clear and then the new hold, because the shared ledger otherwise keeps the
 * longer of two holds.
 */
export function reconcileGroupHold(state: QuotaState, key: string, sample: MeterSample, now: number): QuotaState[] {
  const hold = state.cooldowns[key];
  if (!hold || hold.until <= now) return [];
  // A poll sent before the latest failure describes usage before it, whichever way it reads.
  const failedAt = hold.failedAt ?? hold.since;
  if (failedAt !== undefined && sample.requestedAt <= failedAt) return [];
  if (sample.fraction < QUOTA_ASYMPTOTE) return [{ ...state, cooldowns: omitKeys(state.cooldowns, key) }];
  if (sample.exhaustedUntil === undefined || sample.exhaustedUntil <= now) return [];
  const until = Math.min(sample.exhaustedUntil, now + COOLDOWN_CAP_MS);
  if (until === hold.until) return [];
  const held = { ...state, cooldowns: { ...state.cooldowns, [key]: { ...hold, until } } };
  if (until > hold.until) return [held];
  return [{ ...state, cooldowns: omitKeys(state.cooldowns, key) }, held];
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

import { QUOTA_ASYMPTOTE } from "./core/quota.ts";

export const CLAUDE_BRIDGE_PROVIDER = "claude-bridge";

const HEADER_PREFIX = "anthropic-ratelimit-unified-";
const UTILIZATION_SUFFIX = "-utilization";
const DEFAULT_TTL_MS = 10 * 60_000;
/** Cutoff separating Unix epoch seconds (until year 2286) from epoch milliseconds. */
const EPOCH_MS_THRESHOLD = 10_000_000_000;

/**
 * Allowlisted subscription plan window header suffixes emitted by `pi-claude-bridge` (from
 * `@anthropic-ai/claude-agent-sdk` `SDKRateLimitInfo`). Extra Usage `overage` is deliberately excluded so
 * pay-as-you-go overage caps or unprovisioned overage statuses do not masquerade as plan exhaustion.
 */
const PLAN_WINDOW_ABBREVIATIONS: ReadonlySet<string> = new Set([
  "5h",
  "7d",
  "7d_oi",
  "five_hour",
  "seven_day",
  "seven_day_opus",
  "seven_day_sonnet",
  "seven_day_overage_included",
]);

/** Maps SDK `rateLimitType` values to the header abbreviations synthesized by `pi-claude-bridge`. */
const CLAIM_ABBREVIATIONS: Readonly<Record<string, string>> = {
  five_hour: "5h",
  seven_day: "7d",
  seven_day_overage_included: "7d_oi",
};

type ParsedWindow = {
  utilization: number;
  resetAt?: number;
};

export type ClaudeBridgeRateLimitSnapshot = {
  fraction: number;
  rejected: boolean;
  resetAt?: number;
  exhaustedUntil?: number;
};

export type ClaudeBridgeRateLimitSample = ClaudeBridgeRateLimitSnapshot & {
  requestedAt: number;
};

export type ClaudeBridgeUsageOptions = {
  now: () => number;
  /** How long a passive reading remains fresh without a new rate-limit event (default: 10 minutes). */
  ttlMs?: number;
  /** Called once for each accepted header reading; never called for cache reads. */
  onSample?: (sample: ClaudeBridgeRateLimitSample) => void;
};

export function isNativeClaudeBridgeModel(
  model: { provider: string; api?: string; baseUrl?: string } | undefined,
): boolean {
  if (model?.provider !== CLAUDE_BRIDGE_PROVIDER) return false;
  if (model.api !== undefined && model.api !== CLAUDE_BRIDGE_PROVIDER) return false;
  return model.baseUrl === undefined || model.baseUrl === CLAUDE_BRIDGE_PROVIDER;
}

function normalizeHeaders(headers: Record<string, string>): Record<string, string> {
  const lower: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") lower[key.toLowerCase()] = value;
  }
  return lower;
}

/** Parses Unix epoch seconds (or ms / ISO date on drift). Absent is valid; malformed rejects the reading. */
function parseResetTimestamp(raw: string | undefined): { resetAt?: number; malformed: boolean } {
  if (raw === undefined) return { malformed: false };
  const trimmed = raw.trim();
  if (!trimmed) return { malformed: true };
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric)) {
    if (numeric <= 0) return { malformed: true };
    return { resetAt: numeric > EPOCH_MS_THRESHOLD ? numeric : numeric * 1_000, malformed: false };
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? { resetAt: parsed, malformed: false } : { malformed: true };
}

function parseUtilization(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) return undefined;
  return Math.min(value, 1);
}

function resolveClaimAbbreviation(raw: string | undefined): string | undefined {
  const claim = raw?.trim();
  if (!claim) return undefined;
  const mapped = Object.hasOwn(CLAIM_ABBREVIATIONS, claim) ? CLAIM_ABBREVIATIONS[claim] : claim;
  return mapped && PLAN_WINDOW_ABBREVIATIONS.has(mapped) ? mapped : undefined;
}

function parsePlanWindow(
  lower: Record<string, string>,
  name: string,
  rawValue: string,
  claimAbbr: string | undefined,
  now: number,
): ParsedWindow | null | undefined {
  const utilization = parseUtilization(rawValue);
  if (utilization === undefined) return undefined;
  const explicitReset = lower[`${HEADER_PREFIX}${name}-reset`];
  const fallbackReset = explicitReset === undefined && name === claimAbbr ? lower[`${HEADER_PREFIX}reset`] : undefined;
  const parsedReset = parseResetTimestamp(explicitReset ?? fallbackReset);
  if (parsedReset.malformed) return undefined;
  if (parsedReset.resetAt !== undefined && parsedReset.resetAt <= now) return null;
  return {
    utilization,
    ...(parsedReset.resetAt === undefined ? {} : { resetAt: parsedReset.resetAt }),
  };
}

function collectPlanWindows(
  lower: Record<string, string>,
  claimAbbr: string | undefined,
  now: number,
): ParsedWindow[] | undefined {
  const windows: ParsedWindow[] = [];
  for (const [key, rawValue] of Object.entries(lower)) {
    if (!key.startsWith(HEADER_PREFIX) || !key.endsWith(UTILIZATION_SUFFIX)) continue;
    const name = key.slice(HEADER_PREFIX.length, key.length - UTILIZATION_SUFFIX.length);
    if (!PLAN_WINDOW_ABBREVIATIONS.has(name)) continue;
    const window = parsePlanWindow(lower, name, rawValue, claimAbbr, now);
    if (window === undefined) return undefined;
    if (window !== null) windows.push(window);
  }
  return windows;
}

/**
 * When a reading's windows reset: the sample is good until the earliest of them, and a hold lasts until the latest
 * exhausted one. The event's own window may be one whose utilization was not reported, so its top-level reset (`planTopReset`,
 * set only when it names a plan window: Extra Usage's reset says nothing about the plan) counts too. A rejected event's own
 * window is the exhausted one, and its reset can come long after the other windows' resets.
 */
function planResets(
  windows: readonly ParsedWindow[],
  rejected: boolean,
  planTopReset: number | undefined,
  topReset: number | undefined,
): { resetAt?: number; exhaustedUntil?: number } {
  const top = planTopReset === undefined ? [] : [planTopReset];
  const resets = [...windows.flatMap((window) => (window.resetAt === undefined ? [] : [window.resetAt])), ...top];
  // The plan's own reset. Without one the reading can still expire at the event's reset (`resetAt`), but a hold has no
  // end to be extended to: the top-level reset may be Extra Usage's.
  const planReset = resets.length ? Math.min(...resets) : undefined;
  // A rejection is only as current as the event's own reset, even when that reset is no plan window's (Extra Usage's, or
  // no claim at all): it ends the rejection, though no hold. Other readings expire with the plan windows.
  const resetAt =
    rejected && planReset !== undefined && topReset !== undefined
      ? Math.min(planReset, topReset)
      : (planReset ?? topReset);
  const full = windows.flatMap((window) =>
    window.utilization >= QUOTA_ASYMPTOTE && window.resetAt !== undefined ? [window.resetAt] : [],
  );
  const exhausted = rejected ? [...full, ...top] : full;
  // A rejection's own window is known only through the event's reset: another window's reset, healthy or not, is not
  // when this one ends, so without it there is no end to hold the group until.
  const exhaustedUntil = exhausted.length ? Math.max(...exhausted) : undefined;
  return {
    ...(resetAt === undefined ? {} : { resetAt }),
    ...(exhaustedUntil === undefined ? {} : { exhaustedUntil }),
  };
}

/**
 * Parses allowlisted `anthropic-ratelimit-unified-*` headers emitted by `pi-claude-bridge` from Claude Agent SDK
 * `rate_limit_event` messages. Retains only numeric metering values and a sanitized `rejected` boolean.
 */
export function parseClaudeBridgeRateLimitHeaders(
  headers: Record<string, string>,
  now: number,
): ClaudeBridgeRateLimitSnapshot | undefined {
  const lower = normalizeHeaders(headers);
  const rejected = lower[`${HEADER_PREFIX}status`]?.trim() === "rejected";
  const claimAbbr = resolveClaimAbbreviation(lower[`${HEADER_PREFIX}representative-claim`]);
  const topResetParsed = parseResetTimestamp(lower[`${HEADER_PREFIX}reset`]);
  const topReset =
    !topResetParsed.malformed && topResetParsed.resetAt !== undefined && topResetParsed.resetAt > now
      ? topResetParsed.resetAt
      : undefined;

  // A rejection whose reset has passed (the bridge can hold an event until the next provider call) or cannot be read is
  // stale whichever window it is about: caching it would exclude the route for the whole TTL.
  const resetUnusable =
    topResetParsed.malformed || (topResetParsed.resetAt !== undefined && topResetParsed.resetAt <= now);
  if (rejected && resetUnusable) return undefined;

  const windows = collectPlanWindows(lower, claimAbbr, now);
  if (!windows) return undefined;
  if (!rejected && windows.length === 0) return undefined;

  const planTopReset = claimAbbr === undefined ? undefined : topReset;

  return {
    fraction: rejected ? 1 : Math.max(...windows.map((window) => window.utilization)),
    rejected,
    ...planResets(windows, rejected, planTopReset, topReset),
  };
}

/**
 * Passive, default-enabled cache of `claude-bridge` subscription quota state observed from
 * `after_provider_response` headers. Performs no network requests and reads no credentials.
 */
export class ClaudeBridgeUsage {
  private cached: { sample: ClaudeBridgeRateLimitSample; validUntil: number } | undefined;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly onSample: ((sample: ClaudeBridgeRateLimitSample) => void) | undefined;

  constructor(options: ClaudeBridgeUsageOptions) {
    this.now = options.now;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.onSample = options.onSample;
  }

  recordHeaders(headers: Record<string, string>, observedAt = this.now()): ClaudeBridgeRateLimitSample | undefined {
    const parsed = parseClaudeBridgeRateLimitHeaders(headers, observedAt);
    if (!parsed) return undefined;
    const sample: ClaudeBridgeRateLimitSample = { ...parsed, requestedAt: observedAt };
    const validUntil =
      parsed.resetAt !== undefined ? Math.min(parsed.resetAt, observedAt + this.ttlMs) : observedAt + this.ttlMs;
    this.cached = { sample, validUntil };
    this.onSample?.(sample);
    return sample;
  }

  fraction(): number | undefined {
    return this.sample()?.fraction;
  }

  sample(): ClaudeBridgeRateLimitSample | undefined {
    return this.cached && this.now() < this.cached.validUntil ? this.cached.sample : undefined;
  }

  stop(): void {
    this.cached = undefined;
  }
}

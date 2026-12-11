import { QUOTA_ASYMPTOTE } from "./core/quota.ts";
import type { Snapshot } from "./usage-poller.ts";
import { object, UsagePoller } from "./usage-poller.ts";

const USAGE_URL = "https://opencode.ai/inference/go/v1/usage";
const WINDOWS = ["rolling", "weekly", "monthly"] as const;

export function isNativeGoModel(model: { provider: string; baseUrl?: string } | undefined): boolean {
  if (model?.provider !== "opencode-go" || !model.baseUrl) return false;
  try {
    const url = new URL(model.baseUrl);
    return (
      url.origin === "https://opencode.ai" &&
      !url.username &&
      !url.password &&
      url.pathname.startsWith("/inference/go/")
    );
  } catch {
    return false;
  }
}

/** Require all three meters; a partial snapshot could hide an exhausted window. */
function parseMeter(value: unknown, now: number): Snapshot | undefined {
  const { percent, resetsAt, status } = object(value);
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) return;
  if (status !== "ok" && status !== "rate-limited") return;
  const resetAt = typeof resetsAt === "string" ? Date.parse(resetsAt) : NaN;
  if (!Number.isFinite(resetAt) || resetAt <= now) return;
  return { fraction: status === "rate-limited" ? 1 : percent / 100, resetAt };
}

function parseUsage(value: unknown, now: number): Snapshot | undefined {
  const usage = object(object(value).usage);
  let fraction = 0;
  let resetAt = Infinity;
  let exhaustedUntil: number | undefined;
  for (const window of WINDOWS) {
    const meter = parseMeter(usage[window], now);
    if (!meter) return;
    fraction = Math.max(fraction, meter.fraction);
    resetAt = Math.min(resetAt, meter.resetAt);
    if (meter.fraction >= QUOTA_ASYMPTOTE) exhaustedUntil = Math.max(exhaustedUntil ?? -Infinity, meter.resetAt);
  }
  return { fraction, resetAt, ...(exhaustedUntil === undefined ? {} : { exhaustedUntil }) };
}

/** The official Go usage endpoint with a plain API key. */
export class OpenCodeUsage extends UsagePoller<string> {
  protected readonly url = USAGE_URL;

  protected requestHeaders(key: string): Record<string, string> {
    return { Authorization: `Bearer ${key}` };
  }

  protected identity(key: string): string {
    return key;
  }

  /** An API key does not expire. */
  protected pollableUntil(): number {
    return Number.POSITIVE_INFINITY;
  }

  protected parse(value: unknown, now: number): Snapshot | undefined {
    return parseUsage(value, now);
  }
}

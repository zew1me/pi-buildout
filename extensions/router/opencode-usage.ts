import { createHash } from "node:crypto";

const USAGE_URL = "https://opencode.ai/inference/go/v1/usage";
const WINDOWS = ["rolling", "weekly", "monthly"] as const;
const TIMEOUT_MS = 4_000;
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

type Snapshot = { fraction: number; resetAt: number };

type UsagePollOptions = {
  now: () => number;
  fetch: typeof fetch;
  onAuthRejected?: (key: string) => void;
  /** Timeout for the background request, including the response body. */
  timeoutMs?: number;
};

/** Rejects with the abort reason as an Error, including when the signal is already aborted. */
function abortReason(signal: AbortSignal): Promise<never> {
  const reason = (): Error => {
    const value: unknown = signal.reason;
    return value instanceof Error ? value : new Error("OpenCode usage refresh aborted", { cause: value });
  };
  return new Promise((_, reject) => {
    if (signal.aborted) reject(reason());
    else
      signal.addEventListener(
        "abort",
        () => {
          reject(reason());
        },
        { once: true },
      );
  });
}

function object(value: unknown): Record<string, unknown> {
  return value != null && typeof value === "object" ? (value as Record<string, unknown>) : {};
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
  for (const window of WINDOWS) {
    const meter = parseMeter(usage[window], now);
    if (!meter) return;
    fraction = Math.max(fraction, meter.fraction);
    resetAt = Math.min(resetAt, meter.resetAt);
  }
  return { fraction, resetAt };
}

/** Prompt-driven refresh: routing never waits, idle sessions never poll, and data stays in this runtime. */
export class OpenCodeUsage {
  private snapshot: (Snapshot & { validUntil: number }) | undefined;
  /** Digest of the credential the snapshot belongs to; the key itself is never kept. */
  private keyId: string | undefined;
  private request: AbortController | undefined;
  private nextPollAt = -Infinity;

  private readonly options: UsagePollOptions;

  constructor(options: UsagePollOptions) {
    this.options = options;
  }

  fraction(key: string | undefined): number | undefined {
    this.acceptCredential(key);
    const { snapshot } = this;
    return snapshot && this.options.now() < snapshot.validUntil ? snapshot.fraction : undefined;
  }

  stop(): void {
    this.request?.abort();
    this.request = undefined;
    this.snapshot = undefined;
    this.keyId = undefined;
    this.nextPollAt = -Infinity;
  }

  private acceptCredential(key: string | undefined): void {
    // Validate against the current credential before using a sample or throttling a poll.
    const keyId = key ? createHash("sha256").update(key).digest("hex") : undefined;
    if (keyId !== this.keyId) {
      this.stop();
      this.keyId = keyId;
    }
  }

  private async poll(intervalMs: number, key: string, signal: AbortSignal): Promise<void> {
    const now = this.options.now();
    this.nextPollAt = now + intervalMs;
    const response = await this.options.fetch(USAGE_URL, {
      headers: { Authorization: `Bearer ${key}`, "User-Agent": "pi-router/1.0" },
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      // Authentication/entitlement can change before a cached sample expires.
      signal.throwIfAborted();
      if (response.status === 401 || response.status === 403) {
        this.snapshot = undefined;
        this.options.onAuthRejected?.(key);
      }
      return;
    }
    const value: unknown = await response.json();
    signal.throwIfAborted();
    const sampledAt = this.options.now();
    const snapshot = parseUsage(value, sampledAt);
    if (!snapshot) return;
    this.snapshot = { ...snapshot, validUntil: Math.min(snapshot.resetAt, sampledAt + 2 * intervalMs) };
    this.nextPollAt = Math.min(this.nextPollAt, snapshot.resetAt);
  }

  async refresh(intervalMs: number, key: string | undefined): Promise<void> {
    if (intervalMs === 0) {
      this.stop();
      return;
    }
    this.acceptCredential(key);
    if (!key || this.request || this.options.now() < this.nextPollAt) return;
    const request = new AbortController();
    this.request = request;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(this.options.timeoutMs ?? TIMEOUT_MS)]);
    try {
      await Promise.race([this.poll(intervalMs, key, signal), abortReason(signal)]);
    } catch {
      // Do not log credentials, response bodies or account data. The local ledger remains available.
    } finally {
      if (this.request === request) this.request = undefined;
    }
  }
}

import { createHash } from "node:crypto";

const USAGE_URL = "https://opencode.ai/inference/go/v1/usage";
const WINDOWS = ["rolling", "weekly", "monthly"] as const;
const TIMEOUT_MS = 4_000;
const noCredential = () => Promise.resolve(undefined);

export function isNativeGoModel(model: { provider: string; baseUrl?: string } | undefined): boolean {
  return model?.provider === "opencode-go" && model.baseUrl?.startsWith("https://opencode.ai/inference/go/") === true;
}

type Snapshot = { fraction: number; resetAt: number };

type UsagePollOptions = {
  now: () => number;
  fetch: typeof fetch;
  /** Shared budget for resolving the credential and fetching; defaults to TIMEOUT_MS. */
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
  /** False while a refresh notification is validating the credential, hiding the sample from routing. */
  private credentialVerified = false;
  private validationGeneration = 0;
  private lookup: () => Promise<string | undefined> = noCredential;
  private request: AbortController | undefined;
  private nextPollAt = -Infinity;

  private readonly options: UsagePollOptions;

  constructor(options: UsagePollOptions) {
    this.options = options;
  }

  fraction(): number | undefined {
    const { snapshot } = this;
    return this.credentialVerified && snapshot && this.options.now() < snapshot.validUntil
      ? snapshot.fraction
      : undefined;
  }

  stop(): void {
    this.request?.abort();
    this.request = undefined;
    this.snapshot = undefined;
    this.keyId = undefined;
    this.credentialVerified = false;
    this.validationGeneration++;
    this.lookup = noCredential;
    this.nextPollAt = -Infinity;
  }

  private acceptCredential(key: string | undefined): key is string {
    if (!key) {
      this.snapshot = undefined;
      this.keyId = undefined;
      return false;
    }
    // A sample belongs to one account: drop it before polling with a different credential, so a
    // failed poll can never leave another key's allowance in place.
    const keyId = createHash("sha256").update(key).digest("hex");
    if (keyId !== this.keyId) {
      this.snapshot = undefined;
      this.keyId = keyId;
      this.nextPollAt = -Infinity;
    }
    return true;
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
      if (response.status === 401 || response.status === 403) this.snapshot = undefined;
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

  async refresh(intervalMs: number, getKey: () => Promise<string | undefined>): Promise<void> {
    if (intervalMs === 0) return;
    // Quarantine the sample synchronously. HTTP throttling must never postpone credential validation:
    // until the latest lookup confirms the same key, routing falls back to the local ledger.
    this.credentialVerified = false;
    this.validationGeneration++;
    this.lookup = getKey;
    if (this.request) return;
    const request = new AbortController();
    this.request = request;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(this.options.timeoutMs ?? TIMEOUT_MS)]);
    try {
      for (;;) {
        const generation = this.validationGeneration;
        this.credentialVerified = false;
        signal.throwIfAborted();
        // Pi's `models.json` `!command` keys resolve synchronously with their own 10s timeout, but other
        // resolvers are not bounded. Race the lookup: a resolver that never settles must end this poll,
        // not leave `request` set and disable every later one.
        const key = await Promise.race([this.lookup(), abortReason(signal)]);
        signal.throwIfAborted();
        const hasCredential = this.acceptCredential(key);
        // A newer notification arrived during the lookup. Validate its resolver before exposing a
        // sample or starting a fetch with what may now be an obsolete credential.
        if (generation !== this.validationGeneration) continue;
        if (hasCredential) {
          this.credentialVerified = true;
          const now = this.options.now();
          if (now >= this.nextPollAt) await this.poll(intervalMs, key, signal);
        }
        if (generation === this.validationGeneration) break;
      }
    } catch {
      // Do not log credentials, response bodies or account data. The local ledger remains available.
    } finally {
      if (this.request === request) {
        this.request = undefined;
        this.lookup = noCredential;
      }
    }
  }
}

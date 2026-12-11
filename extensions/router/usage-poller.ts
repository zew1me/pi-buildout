import { createHash } from "node:crypto";

const TIMEOUT_MS = 4_000;

/**
 * `resetAt` is the earliest reset of any window, so the sample is never kept past a change. `exhaustedUntil` is the
 * latest reset among windows that are used up, when any is: the earliest instant the meter could show room again.
 */
export type Snapshot = { fraction: number; resetAt: number; exhaustedUntil?: number };

/** A new reading, with the time its poll was sent: a reading can only describe usage up to then. */
export type Sample = Snapshot & { requestedAt: number };

export type UsagePollOptions<Credential> = {
  now: () => number;
  fetch: typeof fetch;
  onAuthRejected?: (credential: Credential) => void;
  /** Called once per successful poll. Never called for a cached sample. */
  onSample?: (sample: Sample) => void;
  /** Timeout for the background request, including the response body. */
  timeoutMs?: number;
};

/** Rejects with the abort reason as an Error, including when the signal is already aborted. */
function abortReason(signal: AbortSignal): Promise<never> {
  const reason = (): Error => {
    const value: unknown = signal.reason;
    return value instanceof Error ? value : new Error("Usage refresh aborted", { cause: value });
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

export function object(value: unknown): Record<string, unknown> {
  return value != null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/**
 * Prompt-driven refresh of a provider's native usage meter: routing never waits, idle sessions never poll, and data
 * stays in this runtime. A subclass names the endpoint, how a credential authenticates and identifies itself, and
 * how to read the response.
 */
export abstract class UsagePoller<Credential> {
  private snapshot: (Snapshot & { validUntil: number }) | undefined;
  /** Digest of the credential the snapshot belongs to; the credential itself is never kept. */
  private credentialId: string | undefined;
  private request: AbortController | undefined;
  private nextPollAt = -Infinity;

  private readonly options: UsagePollOptions<Credential>;

  constructor(options: UsagePollOptions<Credential>) {
    this.options = options;
  }

  protected abstract readonly url: string;
  /** When true, a failed poll drops the cached sample. Codex opts in; Go keeps its sample across a failure. */
  protected readonly clearOnPollFailure: boolean = false;
  protected abstract requestHeaders(credential: Credential): Record<string, string>;
  /** Stable text that changes whenever the credential does. It is hashed, never stored. */
  protected abstract identity(credential: Credential): string;
  /** Every meter the response reports must parse, or the whole sample is rejected: a partial one could hide a limit. */
  protected abstract parse(value: unknown, now: number): Snapshot | undefined;
  /** The last instant a credential may be used to poll; the sample for its identity is kept regardless. */
  protected abstract pollableUntil(credential: Credential): number;

  fraction(credential: Credential | undefined): number | undefined {
    this.acceptCredential(credential);
    const { snapshot } = this;
    return snapshot && this.options.now() < snapshot.validUntil ? snapshot.fraction : undefined;
  }

  stop(): void {
    this.request?.abort();
    this.request = undefined;
    this.snapshot = undefined;
    this.credentialId = undefined;
    this.nextPollAt = -Infinity;
  }

  private acceptCredential(credential: Credential | undefined): void {
    // Validate against the current credential before using a sample or throttling a poll.
    const id =
      credential === undefined ? undefined : createHash("sha256").update(this.identity(credential)).digest("hex");
    if (id !== this.credentialId) {
      this.stop();
      this.credentialId = id;
    }
  }

  private async poll(intervalMs: number, credential: Credential, signal: AbortSignal): Promise<void> {
    const now = this.options.now();
    this.nextPollAt = now + intervalMs;
    const response = await this.options.fetch(this.url, {
      headers: { ...this.requestHeaders(credential), "User-Agent": "pi-router/1.0" },
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      // Authentication/entitlement can change before a cached sample expires.
      signal.throwIfAborted();
      if (response.status === 401 || response.status === 403) {
        this.snapshot = undefined;
        this.options.onAuthRejected?.(credential);
      } else if (this.clearOnPollFailure) {
        this.snapshot = undefined;
      }
      return;
    }
    const value: unknown = await response.json();
    signal.throwIfAborted();
    const sampledAt = this.options.now();
    const snapshot = this.parse(value, sampledAt);
    if (!snapshot) {
      if (this.clearOnPollFailure) this.snapshot = undefined;
      return;
    }
    this.snapshot = { ...snapshot, validUntil: Math.min(snapshot.resetAt, sampledAt + 2 * intervalMs) };
    this.nextPollAt = Math.min(this.nextPollAt, snapshot.resetAt);
    this.options.onSample?.({ ...snapshot, requestedAt: now });
  }

  async refresh(intervalMs: number, credential: Credential | undefined): Promise<void> {
    if (intervalMs === 0) {
      this.stop();
      return;
    }
    this.acceptCredential(credential);
    if (credential === undefined || this.request) return;
    const now = this.options.now();
    if (now < this.nextPollAt || now >= this.pollableUntil(credential)) return;
    const request = new AbortController();
    this.request = request;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(this.options.timeoutMs ?? TIMEOUT_MS)]);
    try {
      await Promise.race([this.poll(intervalMs, credential, signal), abortReason(signal)]);
    } catch {
      // Do not log credentials, response bodies or account data. The local ledger remains available.
      if (this.clearOnPollFailure && this.request === request) this.snapshot = undefined;
    } finally {
      if (this.request === request) this.request = undefined;
    }
  }
}

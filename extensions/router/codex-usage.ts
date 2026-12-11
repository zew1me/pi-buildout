import { QUOTA_ASYMPTOTE } from "./core/quota.ts";
import type { Snapshot } from "./usage-poller.ts";
import { object, UsagePoller } from "./usage-poller.ts";
import { StoredLogin } from "./stored-login.ts";

/**
 * Undocumented ChatGPT endpoint that the Codex CLI itself polls for its 5-hour and weekly limits. It can change
 * without notice, so every failure leaves the local ledger in charge.
 */
const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
/** A login this close to expiry is not used to poll; Pi refreshes it when a model request needs it. */
const EXPIRY_MARGIN_MS = 60_000;
/**
 * Reset assumed for a blocked account whose response carries no window. Short, so a temporary block expires quickly
 * instead of pinning the route away for the whole window.
 */
const BLOCKED_RESET_MS = 60_000;

export const CODEX_PROVIDER = "openai-codex";

export type CodexCredential = { token: string; accountId: string; expiresAt: number };

export function isNativeCodexModel(model: { provider: string; baseUrl?: string } | undefined): boolean {
  if (model?.provider !== CODEX_PROVIDER || !model.baseUrl) return false;
  try {
    const url = new URL(model.baseUrl);
    return (
      url.origin === "https://chatgpt.com" &&
      !url.username &&
      !url.password &&
      url.pathname.replace(/\/+$/u, "") === "/backend-api"
    );
  } catch {
    return false;
  }
}

/** Only a header-safe, literal OAuth login. A malformed or non-OAuth entry is never forwarded. */
function storedCodexCredential(contents: string): CodexCredential | undefined {
  const auth = JSON.parse(contents) as { [CODEX_PROVIDER]?: Record<string, unknown> } | null;
  const entry = auth?.[CODEX_PROVIDER];
  const { type, access, accountId, expires } = entry ?? {};
  if (type !== "oauth" || typeof access !== "string" || typeof accountId !== "string") return;
  if (typeof expires !== "number" || !Number.isFinite(expires)) return;
  if (!/^[\w.~+/-]+=*$/u.test(access) || !/^[\w-]+$/u.test(accountId)) return;
  return { token: access, accountId, expiresAt: expires };
}

/** The ChatGPT login Pi stored for `openai-codex`. Pi refreshes it in place; this never refreshes or writes it. */
export class CodexLogin extends StoredLogin<CodexCredential> {
  constructor(agentDir: string, onInvalidate: () => void, onReload?: () => void) {
    super(agentDir, onInvalidate, storedCodexCredential, (a, b) => a.token === b.token, onReload);
  }

  /** Reload in place so rotating the same account's token does not transiently clear the cached credential. */
  protected override onFileChange(): void {
    this.reload();
  }

  /** The stored login, even one about to expire: `CodexUsage` decides when it may poll, and keeps its sample. */
  current(): CodexCredential | undefined {
    return this.credential;
  }
}

/** A present window must parse; `null` marks one this plan does not enforce (e.g. no 5-hour window). */
function parseWindow(value: unknown, now: number): Snapshot | null | undefined {
  if (value === null || value === undefined) return null;
  const { used_percent: percent, reset_at: resetAt } = object(value);
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0) return;
  // reset_at is Unix seconds.
  if (typeof resetAt !== "number" || !Number.isFinite(resetAt) || resetAt * 1_000 <= now) return;
  // The endpoint can report more than 100 in edge cases.
  return { fraction: Math.min(percent, 100) / 100, resetAt: resetAt * 1_000 };
}

function parseUsage(value: unknown, now: number): Snapshot | undefined {
  const limit = object(object(value).rate_limit);
  // A blocked account is fully used even when the plan carries no windows to measure.
  const blocked = limit.allowed === false || limit.limit_reached === true;
  const windows = [parseWindow(limit.primary_window, now), parseWindow(limit.secondary_window, now)];
  // A window may be absent, but a malformed one could hide an exhausted limit.
  if (windows.includes(undefined)) return;
  const present = windows.filter((window): window is Snapshot => window != null);
  if (present.length === 0) {
    return blocked
      ? { fraction: 1, resetAt: now + BLOCKED_RESET_MS, exhaustedUntil: now + BLOCKED_RESET_MS }
      : undefined;
  }
  // Held until the used-up windows reset. A blocked account with no window full is held only to the earliest reset:
  // the next poll extends a block that persists, while a hold too long would outlast the block by days.
  const full = present.filter((window) => window.fraction >= QUOTA_ASYMPTOTE);
  const exhaustedUntil = full.length
    ? Math.max(...full.map((window) => window.resetAt))
    : blocked
      ? Math.min(...present.map((window) => window.resetAt))
      : undefined;
  // Windows are read by their own limits, not by position: plans differ in which windows they enforce.
  return {
    fraction: blocked ? 1 : Math.max(...present.map((window) => window.fraction)),
    resetAt: Math.min(...present.map((window) => window.resetAt)),
    ...(exhaustedUntil === undefined ? {} : { exhaustedUntil }),
  };
}

/** The ChatGPT subscription meter behind `openai-codex`. */
export class CodexUsage extends UsagePoller<CodexCredential> {
  protected readonly url = USAGE_URL;

  protected requestHeaders({ token, accountId }: CodexCredential): Record<string, string> {
    return { Authorization: `Bearer ${token}`, "ChatGPT-Account-Id": accountId };
  }

  /** The account, not the token: Pi rotates the token, which must not discard a still-valid sample. */
  protected identity({ accountId }: CodexCredential): string {
    return accountId;
  }

  /** Polls stop inside the margin before expiry, when Pi refreshes the login on use. */
  protected pollableUntil({ expiresAt }: CodexCredential): number {
    return expiresAt - EXPIRY_MARGIN_MS;
  }

  /**
   * The Codex meter is undocumented and can change without notice. Any failed poll discards its sample so a stale
   * reading never stands in for a limit the local ledger cannot see. Go keeps its retention behavior.
   */
  protected override readonly clearOnPollFailure = true;

  protected parse(value: unknown, now: number): Snapshot | undefined {
    return parseUsage(value, now);
  }
}

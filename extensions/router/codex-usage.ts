import type { Snapshot } from "./usage-poller.ts";
import { object, UsagePoller } from "./usage-poller.ts";
import { StoredLogin } from "./stored-login.ts";

/**
 * Undocumented ChatGPT endpoint that the Codex CLI itself polls for its 5-hour and weekly limits. It can change
 * without notice, so every failure leaves the local ledger in charge.
 */
const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
/** A token this close to expiry is not forwarded; Pi refreshes the login when a model request needs it. */
const EXPIRY_MARGIN_MS = 60_000;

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
  constructor(agentDir: string, onInvalidate: () => void) {
    super(agentDir, onInvalidate, storedCodexCredential, (a, b) => a.token === b.token);
  }

  /** A credential that is not about to expire. */
  usable(now: number): CodexCredential | undefined {
    const { credential } = this;
    return credential && credential.expiresAt - EXPIRY_MARGIN_MS > now ? credential : undefined;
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
  const windows = [parseWindow(limit.primary_window, now), parseWindow(limit.secondary_window, now)];
  // A window may be absent, but a malformed one could hide an exhausted limit.
  if (windows.includes(undefined)) return;
  const present = windows.filter((window): window is Snapshot => window != null);
  if (present.length === 0) return;
  // Windows are read by their own limits, not by position: plans differ in which windows they enforce.
  const blocked = limit.allowed === false || limit.limit_reached === true;
  return {
    fraction: blocked ? 1 : Math.max(...present.map((window) => window.fraction)),
    resetAt: Math.min(...present.map((window) => window.resetAt)),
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

  protected parse(value: unknown, now: number): Snapshot | undefined {
    return parseUsage(value, now);
  }
}

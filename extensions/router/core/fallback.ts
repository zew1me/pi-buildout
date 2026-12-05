/**
 * Failure classification for retries. The quota pattern is adapted from nigel-upstart/pi-buildout
 * `core/fallback.ts`; the 4xx-vs-5xx cooldown split follows green-dalii/pi-shift-router.
 */
type FailureKind = "quota" | "rate_limit" | "availability" | "client" | "model_error";

export type FailureClass = {
  kind: FailureKind;
  /** Hold the whole quota group rather than one model. */
  groupWide: boolean;
  /** Backoff step to start at for a first failure. */
  initialStep: number;
};

/* eslint-disable max-len -- long alternations read best on one line */
const QUOTA_PATTERN =
  /GoUsageLimitError|FreeUsageLimitError|usage.?limit|insufficient_quota|out of budget|quota exceeded|quota[^.]{0,20}exhaust|billing|payment required|\b402\b/i;
const RATE_LIMIT_PATTERN = /\b429\b|rate.?limit|too many requests|overloaded/i;
const AVAILABILITY_PATTERN =
  /\b5\d\d\b|service unavailable|bad gateway|gateway timeout|timed? ?out|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|network|fetch failed/i;
/* eslint-enable max-len */
const CLIENT_PATTERN = /\b4(?:0[0-9]|1[0-9]|2[0-8])\b|not found|unsupported|invalid model|unauthori[sz]ed|forbidden/i;

export function classifyFailure(errorMessage: string | undefined, status?: number): FailureClass {
  const message = errorMessage ?? "";
  if (QUOTA_PATTERN.test(message) || status === 402) return { kind: "quota", groupWide: true, initialStep: 2 };
  if (RATE_LIMIT_PATTERN.test(message) || status === 429)
    return { kind: "rate_limit", groupWide: true, initialStep: 0 };
  if (AVAILABILITY_PATTERN.test(message) || (status !== undefined && status >= 500)) {
    return { kind: "availability", groupWide: false, initialStep: 0 };
  }
  if (CLIENT_PATTERN.test(message) || (status !== undefined && status >= 400)) {
    return { kind: "client", groupWide: false, initialStep: 2 };
  }
  return { kind: "model_error", groupWide: false, initialStep: 0 };
}

/**
 * Stable signature of a tool failure for repeated-failure escalation (idea from
 * alexei-led/pi-model-router `escalation.ts`): tool name plus error text with digits, paths'
 * line/column numbers and whitespace normalised.
 */
export function failureSignature(toolName: string, errorText: string): string {
  const normalized = errorText.slice(0, 500).toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
  return `${toolName}:${normalized}`;
}

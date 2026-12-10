import type { Archetype } from "./archetype.ts";
import type { Intent } from "./features.ts";
import type { RouteRef, Tier } from "./types.ts";

/**
 * Per-task lease, stored as the virtual model's route state so Pi persists it on the session branch
 * (it follows /tree and survives compaction). Simplified from nigel-upstart/pi-buildout `TaskLease`.
 */
export type Lease = {
  version: 1;
  taskId: string;
  startedAt: number;
  archetype: Archetype | "baseline";
  intent?: Intent;
  tier: Tier;
  route: RouteRef;
  /** Consecutive decisive lower-tier decisions seen at task boundaries. */
  lowerStreak: number;
  /** Minimum tier after repeated identical failures. */
  failureFloor?: Tier;
  /** Minimum tier requested manually via /route escalate. */
  manualFloor?: Tier;
  /** Recent failure signatures within this task (bounded). */
  failureSignatures: string[];
  lastMessageAt: number;
};

export type RouterState = { version: 1; lease?: Lease };

export type HardBoundary =
  "new_session" | "post_compaction" | "manual_reset" | "image_unsupported" | "context_overflow";

export function normalizeRouterState(value: unknown): RouterState {
  if (typeof value !== "object" || value === null) return { version: 1 };
  const state = value as { version?: unknown; lease?: unknown };
  const lease = state.lease as Partial<Lease> | null | undefined;
  const route = lease?.route as Partial<Lease["route"]> | null | undefined;
  const valid =
    state.version === 1 &&
    typeof lease === "object" &&
    lease !== null &&
    lease.version === 1 &&
    typeof lease.taskId === "string" &&
    typeof route === "object" &&
    route !== null &&
    typeof route.provider === "string" &&
    typeof route.modelId === "string";
  return valid ? { version: 1, lease: lease as Lease } : { version: 1 };
}

export type GateResult =
  | { action: "new_task"; reason: string; hardBoundary?: HardBoundary }
  | { action: "continue"; reason: string }
  | { action: "classify"; reason: string };

// Patterns from nigel-upstart/pi-buildout `core/lease.ts`.
/* eslint-disable max-len -- long alternations read best on one line */
const CONTINUATION_PATTERN =
  /^(?:yes|yep|sure|ok(?:ay)?|go ahead|proceed|continue|keep going|sounds good|please do|do it|go on|yes please)(?:[.!])?$/i;
const DISCONTINUITY_PATTERN =
  /^(?:new task|separate task|unrelated|switch(?:ing)? topics?|instead[, :] |forget (?:that|the previous)|now (?:review|plan|implement|research)\b)/i;
const OBVIOUS_SAME_TASK_OPERATION_PATTERN =
  /^(?:please[, ]+)?(?:implement it|fix (?:it|that)|try again|(?:run|re-?run) (?:(?:it|them)|(?:the )?(?:(?:focused|full) )?(?:tests?|checks?)|npm run check)|commit whatever makes sense(?: to commit)?|(?:fix|address) (?:the )?(?:(?:remaining|actionable) )?(?:test failures?|check failures?|review findings?|coderabbit findings?))(?:[.!])?$/i;
/* eslint-enable max-len */
const IMPLEMENT_AFTER_PLAN_PATTERN = /\b(?:implement|execute|start|begin|apply|build|code)\b/i;

/** Deterministic pre-pass before any classifier call; only user turns reach it. */
export function boundaryGate(lease: Lease | undefined, prompt: string, hardBoundary?: HardBoundary): GateResult {
  if (hardBoundary) return { action: "new_task", reason: `hard boundary: ${hardBoundary}`, hardBoundary };
  if (!lease) return { action: "new_task", reason: "no active task lease" };
  const text = prompt.trim();
  if (lease.intent === "plan" && IMPLEMENT_AFTER_PLAN_PATTERN.test(text)) {
    return { action: "new_task", reason: "planning and implementation are separate tasks" };
  }
  if (DISCONTINUITY_PATTERN.test(text)) return { action: "new_task", reason: "explicit discontinuity" };
  if (CONTINUATION_PATTERN.test(text)) return { action: "continue", reason: "continuation phrase" };
  if (OBVIOUS_SAME_TASK_OPERATION_PATTERN.test(text) && (lease.intent === "implement" || lease.intent === "diagnose")) {
    return { action: "continue", reason: "same-task operational follow-up" };
  }
  return { action: "classify", reason: "continuity needs classification" };
}

/** Reusable cache worth resisting a marginal task switch for (downstream threshold). */
export function hasSignificantReusableCache(contextTokens: number, cachedShare: number): boolean {
  return contextTokens * cachedShare >= 20_000 && cachedShare >= 0.5;
}

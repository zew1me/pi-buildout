import { OPENAI_PROVIDERS } from "./types.ts";
import type { RouteRef } from "./types.ts";

/** USD per million tokens, as in Pi's `Model.cost`. */
export type Price = { input: number; cacheRead: number; cacheWrite: number };

export type SwitchInput = {
  from: { route: RouteRef; price: Price };
  to: { route: RouteRef; price: Price };
  /** Current context size in tokens: what a cold request must resend uncached. */
  contextTokens: number;
  /** Share of input served from cache on the last request (0..1). */
  cachedShare: number;
  /** Requests over which the switch must pay back. */
  horizon: number;
  motive: "upgrade" | "lateral" | "downgrade";
  /** For upgrades: P(task needs the higher tier) and the rework penalty R. */
  pHigher?: number;
  rework?: number;
};

export type SwitchDecision = {
  allow: boolean;
  reason:
    | "same_route"
    | "free_effort_change"
    | "rework_risk_exceeds_penalty"
    | "penalty_exceeds_rework_risk"
    | "cheaper"
    | "not_cheaper";
  stayUsd: number;
  switchUsd: number;
  penaltyUsd: number;
};

function finite(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function warmRequestUsd(price: Price, tokens: number, share: number): number {
  return (tokens * (share * finite(price.cacheRead) + (1 - share) * finite(price.input))) / 1_000_000;
}

function coldRequestUsd(price: Price, tokens: number): number {
  return (tokens * Math.max(finite(price.input), finite(price.cacheWrite))) / 1_000_000;
}

/**
 * Is a switch worth it? Combines nigel-upstart/pi-buildout's reconciliation rule (benefit must beat
 * the cache-switch penalty) with alexei-led/pi-model-router's `evaluateSwitch` horizon math:
 *
 * - stay   = H warm requests on the current route
 * - switch = 1 cold request + (H - 1) warm requests on the target
 * - upgrade: allowed when the expected rework cost of staying — p · R · (H warm requests on the
 *   target) — covers the cold-cache penalty of one request
 * - lateral / downgrade: allowed only when switching is cheaper over the horizon
 *
 * An effort-only change on the same model keeps the prompt cache only on OpenAI-provided models.
 */
export function evaluateSwitch(input: SwitchInput): SwitchDecision {
  const tokens = finite(input.contextTokens);
  const share = Math.min(1, Math.max(0, input.cachedShare));
  const horizon = Math.max(1, Math.floor(input.horizon));
  const sameModel =
    input.from.route.provider === input.to.route.provider && input.from.route.modelId === input.to.route.modelId;
  const zero = { stayUsd: 0, switchUsd: 0, penaltyUsd: 0 };
  if (sameModel && input.from.route.effort === input.to.route.effort)
    return { allow: true, reason: "same_route", ...zero };
  if (sameModel && OPENAI_PROVIDERS.has(input.to.route.provider)) {
    return { allow: true, reason: "free_effort_change", ...zero };
  }

  const stayUsd = horizon * warmRequestUsd(input.from.price, tokens, share);
  const switchUsd =
    coldRequestUsd(input.to.price, tokens) + (horizon - 1) * warmRequestUsd(input.to.price, tokens, share);
  const penaltyUsd = Math.max(
    0,
    coldRequestUsd(input.to.price, tokens) - warmRequestUsd(input.from.price, tokens, share),
  );

  if (input.motive === "upgrade") {
    const reworkRisk =
      (input.pHigher ?? 1) * (input.rework ?? 1) * horizon * warmRequestUsd(input.to.price, tokens, share);
    return reworkRisk >= penaltyUsd
      ? { allow: true, reason: "rework_risk_exceeds_penalty", stayUsd, switchUsd, penaltyUsd }
      : { allow: false, reason: "penalty_exceeds_rework_risk", stayUsd, switchUsd, penaltyUsd };
  }
  return switchUsd < stayUsd
    ? { allow: true, reason: "cheaper", stayUsd, switchUsd, penaltyUsd }
    : { allow: false, reason: "not_cheaper", stayUsd, switchUsd, penaltyUsd };
}

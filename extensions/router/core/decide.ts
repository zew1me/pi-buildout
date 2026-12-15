import { deriveArchetype, probabilityAtLeast } from "./archetype.ts";
import type { Archetype } from "./archetype.ts";
import type { ProviderKind, RouterConfig } from "./config.ts";
import { costWeightKey } from "./cost-weights.ts";
import type { TaskFeatures } from "./features.ts";
import { hasSignificantReusableCache } from "./lease.ts";
import type { GateResult, Lease } from "./lease.ts";
import { evaluateSwitch } from "./switch-cost.ts";
import type { Price } from "./switch-cost.ts";
import { REWORK_PENALTY, TIERS, isForbiddenRoute, maxTier, routeKey, sameRoute, tierIndex } from "./types.ts";
import type { Effort, IntelligenceRange, RouteRef, Tier } from "./types.ts";

/** A configured route with its eligibility and quota multiplier, evaluated by the caller. */
export type Candidate = {
  route: RouteRef;
  tier: Tier;
  /** Position in the tier's configured order. */
  index: number;
  eligible: boolean;
  exclusion?: string;
  /** Who serves the route's provider; an exact tie prefers `direct` over `reseller`. Unset means no preference. */
  kind?: ProviderKind;
  /** Quota tipping multiplier, 1 (unused) decaying towards 0 near exhaustion. */
  multiplier: number;
  price: Price;
};

type ReasonCode =
  | "pinned"
  | "new_task"
  | "continue"
  | "hold"
  | "escalate"
  | "downgrade"
  | "downgrade_deferred"
  | "fallback"
  | "no_candidate";

export type DecideInput = {
  config: RouterConfig;
  now: number;
  lease: Lease | undefined;
  gate: GateResult;
  /** Undefined means the classifier held (no answer or low confidence). */
  features: TaskFeatures | undefined;
  candidates: readonly Candidate[];
  context: { tokens: number; cachedShare: number };
  pin?: { tier?: Tier; effort?: Effort };
  newTaskId: string;
};

export type Decision = {
  route: RouteRef;
  /** Selected route's tier when known; the lease can retain a higher task tier. */
  tier: Tier;
  reason: ReasonCode;
  notes: string[];
  lease: Lease;
  archetype: Archetype | "baseline";
  pHigher?: number;
};

/** Cost scoring for one archetype band: band-relative weights and the exponent that softens them. */
export type BandCost = { weights: Readonly<Record<string, number>>; exponent: number };

/**
 * The band's cost scoring: its own exponent, else the global one. Undefined when the archetype has no weights,
 * its exponent is 0, or the global exponent is 0 (which turns cost scoring off everywhere).
 */
export function bandCost(config: RouterConfig, archetype: Archetype | "baseline" | undefined): BandCost | undefined {
  if (!archetype || archetype === "baseline" || config.costExponent <= 0) return undefined;
  const weights = config.costWeights[archetype];
  const exponent = config.archetypes[archetype].costExponent ?? config.costExponent;
  return weights && exponent > 0 ? { weights, exponent } : undefined;
}

/**
 * Base score before quota tipping: band cost weight when known, else the configured position. Only scored routes
 * keep their configured effort at dispatch (withEffort may change an unscored one), so only they use a weight.
 */
function baseScore(candidate: Candidate, cost: BandCost | undefined): number {
  const scored = candidate.route.relativeIntelligence !== undefined;
  const weight = scored ? cost?.weights[costWeightKey(candidate.route)] : undefined;
  return weight === undefined ? 1 / (candidate.index + 1) : weight ** (cost?.exponent ?? 1);
}

/** Lower sorts first: direct providers ahead of unclassified ones ahead of resellers. */
function kindRank(kind: ProviderKind | undefined): number {
  if (kind === "direct") return 0;
  return kind === "reseller" ? 2 : 1;
}

/** Eligible candidates of a tier, best first: base score (cost or position) times the quota multiplier. */
function rankTier(candidates: readonly Candidate[], tier: Tier, cost?: BandCost): Candidate[] {
  return candidates
    .filter((candidate) => candidate.tier === tier && candidate.eligible && !isForbiddenRoute(candidate.route))
    .map((candidate) => ({ candidate, score: baseScore(candidate, cost) * candidate.multiplier }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        kindRank(a.candidate.kind) - kindRank(b.candidate.kind) ||
        a.candidate.index - b.candidate.index,
    )
    .map(({ candidate }) => candidate);
}

function inRange(route: RouteRef, [min, max]: IntelligenceRange): boolean {
  const score = route.relativeIntelligence;
  return score === undefined || (score >= min && score <= max);
}

/**
 * Prefer the archetype's band in its tier, then fall back at or above its minimum score before going below.
 * Band cost weights rank only the in-band choice; they are relative to that band and mean nothing outside it.
 */
export function pickCandidate(
  candidates: readonly Candidate[],
  tier: Tier,
  range?: IntelligenceRange,
  cost?: BandCost,
): Candidate | undefined {
  const start = tierIndex(tier);
  const order = [...TIERS.slice(start), ...TIERS.slice(0, start).reverse()];
  if (range) {
    const inBand = rankTier(
      candidates.filter(({ route }) => inRange(route, range)),
      tier,
      cost,
    )[0];
    if (inBand) return inBand;
    const strongEnough = candidates.filter(({ route }) => (route.relativeIntelligence ?? Infinity) >= range[0]);
    const fallback = pickCandidate(strongEnough, tier);
    if (fallback) return fallback;
  }
  for (const t of order) {
    const best = rankTier(candidates, t)[0];
    if (best) return best;
  }
  return undefined;
}

/** Highest tier T with P(task needs ≥ T) ≥ θ = 1/R (expected-value rule from green-dalii/pi-shift-router). */
export function targetTier(features: TaskFeatures, config: RouterConfig): { tier: Tier; pHigher: number } {
  const theta = 1 / REWORK_PENALTY;
  let tier: Tier = "micro";
  let pHigher = 1;
  for (const t of TIERS) {
    const p = probabilityAtLeast(features, t, config.archetypes);
    if (p >= theta) {
      tier = t;
      pHigher = p;
    }
  }
  return { tier, pHigher };
}

function withEffort(route: RouteRef, effort: Effort | undefined): RouteRef {
  if (!effort || route.relativeIntelligence !== undefined) return route;
  const adjusted = { ...route, effort };
  return isForbiddenRoute(adjusted) ? route : adjusted;
}

function priceOf(candidates: readonly Candidate[], route: RouteRef): Price {
  const match = candidates.find((c) => c.route.provider === route.provider && c.route.modelId === route.modelId);
  return match?.price ?? { input: 0, cacheRead: 0, cacheWrite: 0 };
}

function matchesCandidate(candidate: Candidate, route: RouteRef): boolean {
  return (
    routeKey(candidate.route) === routeKey(route) &&
    (candidate.route.relativeIntelligence === undefined || sameRoute(candidate.route, route))
  );
}

function isEligible(candidates: readonly Candidate[], route: RouteRef): boolean {
  return !isForbiddenRoute(route) && candidates.some((c) => c.eligible && matchesCandidate(c, route));
}

function meetsTier(candidates: readonly Candidate[], route: RouteRef, target: Tier): boolean {
  return candidates.some((c) => tierIndex(c.tier) >= tierIndex(target) && c.eligible && matchesCandidate(c, route));
}

/** A held route may be a lower-tier fallback, or be configured in more than one tier. */
function heldTier(candidates: readonly Candidate[], route: RouteRef, leaseTier: Tier): Tier {
  let highest: Tier | undefined;
  let sawMultiple = false;
  for (const candidate of candidates) {
    if (!candidate.eligible || !matchesCandidate(candidate, route)) continue;
    if (highest && highest !== candidate.tier) sawMultiple = true;
    highest = highest ? maxTier(highest, candidate.tier) : candidate.tier;
  }
  if (!highest) return leaseTier;
  if (sawMultiple && candidates.some((c) => c.eligible && c.tier === leaseTier && matchesCandidate(c, route))) {
    return leaseTier;
  }
  return highest;
}

/** Everything a decision branch needs, computed once per turn. */
type Turn = {
  input: DecideInput;
  notes: string[];
  features: TaskFeatures | undefined;
  archetype: Archetype | undefined;
  target: { tier: Tier; pHigher: number } | undefined;
  desiredTier: Tier | undefined;
  desiredEffort: Effort | undefined;
  current: RouteRef | undefined;
  currentUsable: boolean;
};

/** An active lease and its still-present route. */
type Incumbent = { lease: Lease; route: RouteRef; usable: boolean };

function taskFloor(lease: Lease): { tier: Tier; reason: string } | undefined {
  const { failureFloor, manualFloor } = lease;
  if (manualFloor && (!failureFloor || tierIndex(manualFloor) >= tierIndex(failureFloor))) {
    return { tier: manualFloor, reason: `manual escalation raised the floor to ${manualFloor}` };
  }
  if (!failureFloor) return undefined;
  return { tier: failureFloor, reason: `repeated failures raised the floor to ${failureFloor}` };
}

function makeLease(turn: Turn, tier: Tier, route: RouteRef, fresh: boolean, lowerStreak: number): Lease {
  const { lease, now, newTaskId, pin } = turn.input;
  const intent = turn.features?.intent ?? lease?.intent;
  const keep = !fresh && lease !== undefined;
  return {
    version: 1,
    taskId: keep ? lease.taskId : newTaskId,
    startedAt: keep ? lease.startedAt : now,
    archetype: turn.archetype ?? lease?.archetype ?? "baseline",
    ...(intent ? { intent } : {}),
    // A fallback can serve a lower tier without lowering the task's tier. An explicit tier pin can override it.
    tier: keep && !pin?.tier ? maxTier(lease.tier, tier) : tier,
    route,
    lowerStreak,
    ...(keep && lease.failureFloor ? { failureFloor: lease.failureFloor } : {}),
    ...(keep && lease.manualFloor ? { manualFloor: lease.manualFloor } : {}),
    failureSignatures: keep ? lease.failureSignatures : [],
    lastMessageAt: now,
  };
}

function result(
  turn: Turn,
  reason: ReasonCode,
  tier: Tier,
  route: RouteRef,
  fresh: boolean,
  lowerStreak = 0,
): Decision {
  return {
    route,
    tier,
    reason,
    notes: turn.notes,
    lease: makeLease(turn, tier, route, fresh, lowerStreak),
    archetype: turn.archetype ?? turn.input.lease?.archetype ?? "baseline",
    ...(turn.target ? { pHigher: turn.target.pHigher } : {}),
  };
}

function switchCheck(turn: Turn, from: RouteRef, to: RouteRef, motive: "upgrade" | "lateral" | "downgrade") {
  const { candidates, context, config } = turn.input;
  return evaluateSwitch({
    from: { route: from, price: priceOf(candidates, from) },
    to: { route: to, price: priceOf(candidates, to) },
    contextTokens: context.tokens,
    cachedShare: context.cachedShare,
    horizon: config.switchHorizon,
    motive,
    ...(motive === "upgrade" && turn.target ? { pHigher: turn.target.pHigher } : {}),
    rework: REWORK_PENALTY,
  });
}

function prepareTurn(input: DecideInput): Turn {
  const { config, lease, gate, candidates } = input;
  const notes: string[] = [gate.reason];
  const confident = input.features && input.features.confidence >= config.minConfidence;
  const features = confident ? input.features : undefined;
  if (input.features && !features) {
    notes.push(`confidence ${input.features.confidence.toFixed(2)} below ${String(config.minConfidence)}`);
  }
  const archetype = features ? deriveArchetype(features.intent, features.horizon, features.risk) : undefined;
  const policy = archetype ? config.archetypes[archetype] : undefined;
  const target = features ? targetTier(features, config) : undefined;
  const desiredTier = target ? maxTier(target.tier, policy?.tier ?? "micro") : undefined;
  const saved = lease?.route;
  const current = saved ? (candidates.find((c) => sameRoute(c.route, saved))?.route ?? saved) : undefined;
  return {
    input,
    notes,
    features,
    archetype,
    target,
    desiredTier,
    desiredEffort: input.pin?.effort ?? policy?.effort,
    current,
    currentUsable: current ? isEligible(candidates, current) : false,
  };
}

/** Whether this turn starts a new task; marginal switches lose to significant reusable cache. */
function isNewTask(turn: Turn): boolean {
  const { gate, context } = turn.input;
  if (gate.action === "new_task") return true;
  if (gate.action !== "classify" || turn.features?.continuity !== "new") return false;
  if (hasSignificantReusableCache(context.tokens, context.cachedShare) && turn.features.confidence < 0.9) {
    turn.notes.push("significant reusable cache resisted a marginal task switch");
    return false;
  }
  return true;
}

function pickForArchetype(turn: Turn, tier: Tier, archetype = turn.archetype): Candidate | undefined {
  const { config, candidates } = turn.input;
  const policy = archetype ? config.archetypes[archetype] : undefined;
  if (policy?.tier !== tier) return pickCandidate(candidates, tier);
  return pickCandidate(candidates, tier, policy.intelligenceRange, bandCost(config, archetype));
}

function decidePinned(turn: Turn, tier: Tier, newTask: boolean): Decision {
  const { candidates, config, pin } = turn.input;
  const picked = pickCandidate(candidates, tier);
  if (!picked) return result(turn, "no_candidate", tier, withEffort(config.baseline, pin?.effort), newTask);
  const route = withEffort(picked.route, turn.desiredEffort ?? picked.route.effort);
  return result(turn, "pinned", picked.tier, route, newTask);
}

function currentRouteTier(
  candidates: readonly Candidate[],
  lease: Lease,
  route: RouteRef | undefined,
  usable: boolean,
): Tier {
  return route && usable ? heldTier(candidates, route, lease.tier) : lease.tier;
}

function floorNeedsEscalation(
  candidates: readonly Candidate[],
  route: RouteRef | undefined,
  usable: boolean,
  floor: { tier: Tier; reason: string },
  currentTier: Tier,
): boolean {
  if (route && usable && meetsTier(candidates, route, floor.tier)) return false;
  return tierIndex(floor.tier) > tierIndex(currentTier);
}

function floorSwitchReason(selectedTier: Tier, floorTier: Tier): "fallback" | "escalate" {
  return tierIndex(selectedTier) < tierIndex(floorTier) ? "fallback" : "escalate";
}

function escalateUnclassifiedFloor(turn: Turn, lease: Lease): Decision | undefined {
  const { candidates } = turn.input;
  const floor = taskFloor(lease);
  if (!floor) return undefined;
  const currentTier = currentRouteTier(candidates, lease, turn.current, turn.currentUsable);
  if (!floorNeedsEscalation(candidates, turn.current, turn.currentUsable, floor, currentTier)) return undefined;
  const raised = pickCandidate(candidates, floor.tier);
  if (!raised || (tierIndex(raised.tier) <= tierIndex(currentTier) && turn.currentUsable)) return undefined;
  turn.notes.push(floor.reason);
  return result(turn, floorSwitchReason(raised.tier, floor.tier), raised.tier, raised.route, false);
}

/** No usable classification: keep the current route, or fall back within its tier. */
function decideWithoutFeatures(turn: Turn, newTask: boolean): Decision {
  const { lease, candidates, config } = turn.input;
  // A task floor can change the route on a continuation even without features.
  if (lease && !newTask) {
    const floorDecision = escalateUnclassifiedFloor(turn, lease);
    if (floorDecision) return floorDecision;
  }
  if (lease && turn.current && turn.currentUsable) {
    // A hold is not a decisive lower decision, so it breaks any downgrade streak.
    const tier = newTask ? lease.tier : heldTier(candidates, turn.current, lease.tier);
    return result(turn, "hold", tier, turn.current, newTask);
  }
  const tier = lease?.tier ?? "medium";
  const archetype = lease?.archetype === "baseline" ? undefined : lease?.archetype;
  const picked = pickForArchetype(turn, tier, archetype);
  if (!picked) return result(turn, "no_candidate", tier, config.baseline, newTask);
  turn.notes.push(turn.current ? "current route ineligible" : "no lease; default tier");
  return result(turn, turn.current ? "fallback" : "hold", picked.tier, picked.route, newTask || !lease);
}

function escalateOrHold(turn: Turn, incumbent: Incumbent, picked: Candidate, proposed: RouteRef, fresh: boolean) {
  const check = switchCheck(turn, incumbent.route, proposed, "upgrade");
  if (check.allow || !incumbent.usable) {
    return result(turn, fresh ? "new_task" : "escalate", picked.tier, proposed, fresh);
  }
  turn.notes.push(`switch gate: ${check.reason}`);
  const tier = fresh ? incumbent.lease.tier : heldTier(turn.input.candidates, incumbent.route, incumbent.lease.tier);
  return result(turn, "hold", tier, incumbent.route, fresh);
}

/** Downgrades need a streak of decisive lower decisions, a cold cache, and a cheaper horizon. */
function decideDowngrade(turn: Turn, incumbent: Incumbent, picked: Candidate, proposed: RouteRef): Decision {
  const { config, candidates, now } = turn.input;
  const { lease, route, usable } = incumbent;
  const streak = lease.lowerStreak + 1;
  const warm = now - lease.lastMessageAt < config.warmCacheMs;
  if (streak < config.downgradeStreak || warm) {
    turn.notes.push(
      warm
        ? "downgrade blocked while prompt cache is warm"
        : `downgrade streak ${String(streak)}/${String(config.downgradeStreak)}`,
    );
    if (usable) return result(turn, "downgrade_deferred", lease.tier, route, true, streak);
    const replacement = pickCandidate(candidates, lease.tier) ?? picked;
    return result(turn, "downgrade_deferred", replacement.tier, replacement.route, true, streak);
  }
  const check = switchCheck(turn, route, proposed, "downgrade");
  if (!check.allow && usable) {
    turn.notes.push(`switch gate: ${check.reason}`);
    return result(turn, "downgrade_deferred", lease.tier, route, true, streak);
  }
  return result(turn, "downgrade", picked.tier, proposed, true);
}

function decideWithinTier(turn: Turn, incumbent: Incumbent, proposed: RouteRef): Decision {
  const { route, lease } = incumbent;
  const range = turn.archetype ? turn.input.config.archetypes[turn.archetype].intelligenceRange : undefined;
  if (range && !inRange(route, range) && inRange(proposed, range)) {
    // A more capable in-band route has real rework value even at the same tier.
    const stronger = (proposed.relativeIntelligence ?? 0) > (route.relativeIntelligence ?? 0);
    const check = switchCheck(turn, route, proposed, stronger ? "upgrade" : "lateral");
    if (check.allow) return result(turn, "new_task", lease.tier, proposed, true);
    turn.notes.push(`switch gate: ${check.reason}`);
    return result(turn, "new_task", lease.tier, route, true);
  }
  const keep = withEffort(route, turn.desiredEffort);
  const allowed = switchCheck(turn, route, keep, "lateral").allow;
  return result(turn, "new_task", lease.tier, allowed ? keep : route, true);
}

function decideNewTask(turn: Turn, desiredTier: Tier, incumbent: Incumbent | undefined): Decision {
  const { config, gate } = turn.input;
  const picked = pickForArchetype(turn, desiredTier);
  if (!picked) return result(turn, "no_candidate", desiredTier, config.baseline, true);
  const proposed = withEffort(picked.route, turn.desiredEffort);
  const hard = gate.action === "new_task" && gate.hardBoundary !== undefined;
  if (!incumbent || hard) return result(turn, "new_task", picked.tier, proposed, true);

  const { lease, usable } = incumbent;
  if (tierIndex(picked.tier) < tierIndex(lease.tier)) return decideDowngrade(turn, incumbent, picked, proposed);
  if (picked.tier === lease.tier && usable) return decideWithinTier(turn, incumbent, proposed);
  return escalateOrHold(turn, incumbent, picked, proposed, true);
}

function recoverSameTaskFloor(
  turn: Turn,
  desiredTier: Tier,
  incumbent: Incumbent,
  floor: { tier: Tier; reason: string } | undefined,
  currentTier: Tier,
): Decision | undefined {
  const { candidates } = turn.input;
  const { lease, route, usable } = incumbent;
  if (!usable) return undefined;
  // A retry or fallback can leave the served route below the task floor; restore the floor without
  // the switch gate, while floor-free recovery of lease.tier still obeys the cache gate.
  if (floor && floorNeedsEscalation(candidates, route, usable, floor, currentTier)) {
    const target = tierIndex(desiredTier) >= tierIndex(lease.tier) ? lease.tier : floor.tier;
    const recovered = pickForArchetype(turn, target);
    if (recovered && tierIndex(recovered.tier) > tierIndex(currentTier)) {
      turn.notes.push(floor.reason);
      const reason = floorSwitchReason(recovered.tier, floor.tier);
      return result(turn, reason, recovered.tier, withEffort(recovered.route, turn.desiredEffort), false);
    }
  }
  if (!meetsTier(candidates, route, lease.tier) && tierIndex(desiredTier) >= tierIndex(lease.tier)) {
    const recovered = pickForArchetype(turn, lease.tier);
    if (recovered && tierIndex(recovered.tier) >= tierIndex(lease.tier)) {
      return escalateOrHold(turn, incumbent, recovered, withEffort(recovered.route, turn.desiredEffort), false);
    }
  }
  return undefined;
}

/**
 * Same task: the lease tier only rises, even if the selected route falls back below it. A task floor
 * above the leased tier is binding: the switch gate cannot hold the route below it, and since
 * that switch pays the cold-cache penalty anyway, the desired tier above the floor goes ungated too.
 */
function decideSameTask(turn: Turn, desiredTier: Tier, incumbent: Incumbent): Decision {
  const { config, candidates } = turn.input;
  const { lease, route, usable } = incumbent;
  const floor = taskFloor(lease);
  const currentTier = currentRouteTier(candidates, lease, route, usable);
  if (tierIndex(desiredTier) > tierIndex(lease.tier)) {
    const picked = pickForArchetype(turn, desiredTier);
    if (picked && tierIndex(picked.tier) > tierIndex(lease.tier)) {
      const proposed = withEffort(picked.route, turn.desiredEffort);
      if (floor && tierIndex(floor.tier) > tierIndex(currentTier)) {
        turn.notes.push(floor.reason);
        return result(turn, floorSwitchReason(picked.tier, floor.tier), picked.tier, proposed, false);
      }
      return escalateOrHold(turn, incumbent, picked, proposed, false);
    }
  }
  const recovered = recoverSameTaskFloor(turn, desiredTier, incumbent, floor, currentTier);
  if (recovered) return recovered;
  if (usable) {
    return result(
      turn,
      "continue",
      heldTier(turn.input.candidates, route, lease.tier),
      route,
      false,
      lease.lowerStreak,
    );
  }
  const replacement = pickForArchetype(turn, lease.tier);
  if (!replacement) return result(turn, "no_candidate", lease.tier, config.baseline, false);
  turn.notes.push("current route ineligible");
  return result(turn, "fallback", replacement.tier, withEffort(replacement.route, route.effort), false);
}

/**
 * The single decision point for user turns. Precedence: pin → no classification (hold) →
 * new task (free upward, streak-gated downward) → same task (tier only rises). Pure: same input,
 * same output.
 */
export function decide(input: DecideInput): Decision {
  const decision = decideRoute(input);
  const effort = input.pin?.effort;
  if (!effort || decision.route.effort === effort) return decision;
  // A pin may choose another scored variant in this tier, but cannot invent an unmeasured pairing.
  const policy = decision.archetype === "baseline" ? undefined : input.config.archetypes[decision.archetype];
  const inBand = !input.pin?.tier && policy?.tier === decision.tier;
  const range = inBand ? policy.intelligenceRange : undefined;
  const cost = inBand ? bandCost(input.config, decision.archetype) : undefined;
  const route =
    decision.route.relativeIntelligence === undefined
      ? withEffort(decision.route, effort)
      : pickCandidate(
          input.candidates.filter((c) => c.tier === decision.tier && c.route.effort === effort),
          decision.tier,
          range,
          cost,
        )?.route;
  if (route?.effort !== effort) {
    decision.notes.push(`no eligible ${effort} route for the effort pin in ${decision.tier}`);
    return decision;
  }
  return { ...decision, route, lease: { ...decision.lease, route } };
}

function decideRoute(input: DecideInput): Decision {
  const turn = prepareTurn(input);
  const newTask = isNewTask(turn);
  if (input.pin?.tier) return decidePinned(turn, input.pin.tier, newTask);
  if (!turn.desiredTier) return decideWithoutFeatures(turn, newTask);
  const incumbent: Incumbent | undefined =
    input.lease && turn.current ? { lease: input.lease, route: turn.current, usable: turn.currentUsable } : undefined;
  if (newTask || !incumbent) return decideNewTask(turn, turn.desiredTier, incumbent);
  // A task floor applies only while the same task continues.
  const floor = taskFloor(incumbent.lease)?.tier;
  return decideSameTask(turn, floor ? maxTier(turn.desiredTier, floor) : turn.desiredTier, incumbent);
}

/** Route for compaction and other out-of-loop requests: cheapest eligible tier. */
export function decideDirect(candidates: readonly Candidate[], baseline: RouteRef): RouteRef {
  return pickCandidate(candidates, "micro")?.route ?? baseline;
}

/**
 * Next route after a failed request: the next eligible candidate in the lease tier (same model's
 * other endpoints come first by config order), else the nearest tier. The returned tier is the
 * retained lease tier, not necessarily the selected route's tier.
 */
export function decideRetry(
  candidates: readonly Candidate[],
  lease: Lease | undefined,
  failed: RouteRef,
  baseline: RouteRef,
  range?: IntelligenceRange,
  cost?: BandCost,
): { route: RouteRef; tier: Tier; exhausted: boolean } {
  const tier = lease?.tier ?? "medium";
  const remaining = candidates.filter(
    (c) => !(c.route.provider === failed.provider && c.route.modelId === failed.modelId),
  );
  const picked = pickCandidate(remaining, tier, range, cost);
  if (!picked) return { route: baseline, tier, exhausted: true };
  const effort = lease && sameRoute(lease.route, failed) ? lease.route.effort : picked.route.effort;
  // Within a task the tier only rises: keep an escalation, but a fallback to a lower tier keeps the task's tier.
  return { route: withEffort(picked.route, effort), tier: maxTier(tier, picked.tier), exhausted: false };
}

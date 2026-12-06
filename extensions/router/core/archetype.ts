import type { Distribution, Horizon, Intent, Risk, TaskFeatures } from "./features.ts";
import { TIERS, tierIndex } from "./types.ts";
import type { Effort, IntelligenceRange, Tier } from "./types.ts";

/**
 * Task archetypes, reduced from the twelve in nigel-upstart/pi-buildout `core/archetype.ts` to six.
 * An ordered if-chain keeps the mapping deterministic and easy to read.
 */
export const ARCHETYPES = ["trivial", "quick", "light_edit", "standard", "review", "deep"] as const;
export type Archetype = (typeof ARCHETYPES)[number];

export type ArchetypePolicy = {
  tier: Tier;
  effort: Effort;
  intelligenceRange?: IntelligenceRange;
  /** Overrides the global cost exponent for this band. */
  costExponent?: number;
};

export const DEFAULT_ARCHETYPE_POLICIES = {
  trivial: { tier: "micro", effort: "low", intelligenceRange: [18, 33] },
  quick: { tier: "low", effort: "low", intelligenceRange: [34, 44] },
  // A low exponent lets opencode-go (Kimi K3.1 Pro, 1/8 the weight) take over at ~29 % openai-codex quota use.
  light_edit: { tier: "low", effort: "medium", intelligenceRange: [45, 55], costExponent: 0.05 },
  standard: { tier: "medium", effort: "medium", intelligenceRange: [51, 55] },
  review: { tier: "medium", effort: "high", intelligenceRange: [55, 56] },
  deep: { tier: "high", effort: "high", intelligenceRange: [57, 65] },
} as const satisfies Readonly<Record<Archetype, ArchetypePolicy>>;

// eslint-disable-next-line sonarjs/cognitive-complexity -- an ordered if-chain is the clearest form of this table
export function deriveArchetype(intent: Intent, horizon: Horizon, risk: Risk): Archetype {
  const acts = intent === "implement" || intent === "diagnose" || intent === "plan" || intent === "review";
  if (risk === "high" && acts) return "deep";
  if (horizon === "large") return "deep";
  if (intent === "plan") return horizon === "one_reply" ? "standard" : "deep";
  if (intent === "review") return "review";
  if (intent === "implement" || intent === "diagnose") {
    return horizon === "multi_step" ? "standard" : "light_edit";
  }
  if (intent === "research") return horizon === "multi_step" ? "standard" : "quick";
  // answer / continue
  if (horizon === "one_reply") return risk === "low" ? "trivial" : "quick";
  if (horizon === "multi_step") return "standard";
  return "quick";
}

function normalized<K extends "intent" | "horizon" | "risk">(
  distribution: Distribution<K> | undefined,
  fallback: string,
): [string, number][] {
  const entries = Object.entries(distribution ?? {}).filter(
    (entry): entry is [string, number] => typeof entry[1] === "number" && entry[1] > 0,
  );
  const total = entries.reduce((sum, [, p]) => sum + p, 0);
  if (total <= 0) return [[fallback, 1]];
  return entries.map(([value, p]) => [value, p / total]);
}

/**
 * Probability that the task needs at least `tier`, marginalising the archetype if-chain over the
 * classifier's intent × horizon × risk distributions. Rules-only features are point masses.
 */
export function probabilityAtLeast(
  features: TaskFeatures,
  tier: Tier,
  policies: Readonly<Record<Archetype, ArchetypePolicy>> = DEFAULT_ARCHETYPE_POLICIES,
): number {
  const intents = normalized(features.distributions?.intent, features.intent);
  const horizons = normalized(features.distributions?.horizon, features.horizon);
  const risks = normalized(features.distributions?.risk, features.risk);
  const threshold = tierIndex(tier);
  let probability = 0;
  for (const [intent, pi] of intents) {
    for (const [horizon, ph] of horizons) {
      for (const [risk, pr] of risks) {
        const archetype = deriveArchetype(intent as Intent, horizon as Horizon, risk as Risk);
        if (tierIndex(policies[archetype].tier) >= threshold) probability += pi * ph * pr;
      }
    }
  }
  return Math.min(1, Math.max(0, probability));
}

export function nextTierUp(tier: Tier): Tier {
  return TIERS[Math.min(TIERS.length - 1, tierIndex(tier) + 1)] ?? tier;
}

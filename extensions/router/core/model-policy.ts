import { DEFAULT_ARCHETYPE_POLICIES } from "./archetype.ts";
import type { Effort, RouteRef, Tier } from "./types.ts";

function scored(
  provider: string,
  modelId: string,
  effort: Effort,
  relativeIntelligence: number,
): RouteRef & { relativeIntelligence: number } {
  return { provider, modelId, effort, relativeIntelligence };
}

// Relative intelligence belongs to the exact model + effort pair. Order breaks ties and feeds quota tipping.
const MODEL_SET = [
  scored("openai-codex", "gpt-6-luna", "low", 10),
  scored("openai-codex", "gpt-6-luna", "medium", 18),
  scored("opencode-go", "claude-haiku-5-5", "low", 19),
  scored("opencode-go", "mimo-v2.6-flash", "off", 27),
  scored("openai-codex", "gpt-6.1-terra", "low", 29),
  scored("opencode-go", "mimo-v2.6-pro", "off", 30),
  scored("opencode-go", "deepseek-v4.1-flash", "max", 32),
  scored("opencode", "muse-ember-1.0", "xhigh", 34),
  scored("opencode-go", "hy4", "high", 34),
  scored("opencode", "muse-ember-1.0", "max", 36),
  scored("openai-codex", "gpt-6.1-terra", "medium", 38),
  scored("opencode-go", "step-5", "high", 40),
  scored("openai-codex", "gpt-6.2-sol", "low", 41),
  scored("openai-codex", "gpt-6.1-terra", "high", 43),
  scored("opencode-go", "qwen4-max", "high", 43),
  scored("openai-codex", "gpt-6.1-sol", "medium", 46),
  scored("opencode-go", "kimi-k3.1-pro", "max", 47),
  scored("opencode-go", "gemini-4-argon", "high", 51),
  scored("openai-codex", "gpt-6.2-sol", "medium", 52),
  scored("openai-codex", "gpt-6.2-sol", "high", 55),
  scored("openai-codex", "gpt-6.2-sol", "xhigh", 56),
  scored("openai-codex", "gpt-6.2-sol", "max", 57),
  scored("openai-codex", "gpt-6.2-astra", "high", 60),
  scored("openai-codex", "gpt-6.2-astra", "xhigh", 62),
  scored("opencode", "claude-fable-5-2", "max", 65),
];

/** Every tier includes its archetypes' ranges, including their overlap with other tiers. */
export function defaultRoutes(tier: Tier): RouteRef[] {
  const policies = Object.values(DEFAULT_ARCHETYPE_POLICIES).filter((policy) => policy.tier === tier);
  return MODEL_SET.filter(
    ({ relativeIntelligence: score }) =>
      policies.some(({ intelligenceRange: [min, max] }) => score >= min && score <= max) ||
      // Below the trivial band: first for compaction and a last resort for user turns.
      (tier === "micro" && score < DEFAULT_ARCHETYPE_POLICIES.trivial.intelligenceRange[0]),
  );
}

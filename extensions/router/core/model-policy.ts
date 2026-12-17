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

/*
 * Scoped models deliberately left out (issue #133), so a new scoped model is either routed here or listed below:
 * - kimi-k3, claude-opus-4-6, gemini-pro-orchestrator, gemini-pro-orchestrator-neon: no Artificial Analysis
 *   Intelligence Index score, so there is nothing to rank them by.
 * - opencode free models (big-pickle, iceman-free, mimo-v2.6-flash-free, nemotron-*-free) and the opencode-go
 *   *-contributor models (muse-spark-*): free tiers and data-sharing terms are unsuitable for unattended routing.
 * - nemotron-3.5-*, minimax-m3, deepseek-v4-pro: weak, and beaten by routed models at the same score.
 * - qwen3.8-flash: Artificial Analysis only lists "qwen3-8-flash-next", an unclear match.
 * - github-copilot models other than mai-code-2-flash: excluded for now; only mai-code-2-flash is routed, placed at
 *   gpt-6-luna intelligence with a slight (~2 %) cost edge over Luna.
 * Antigravity and claude-bridge efforts mirror what each bridge exposes; Artificial Analysis' bare slug is the model's
 * top effort. Scores are integer Intelligence Index values.
 */
// Relative intelligence belongs to the exact model + effort pair. Order breaks ties and feeds quota tipping.
const MODEL_SET = [
  scored("github-copilot", "mai-code-2-flash", "low", 10),
  scored("openai-codex", "gpt-6-luna", "low", 10),
  scored("opencode-go", "gpt-6-luna", "low", 10),
  scored("github-copilot", "mai-code-2-flash", "medium", 18),
  scored("openai-codex", "gpt-6-luna", "medium", 18),
  scored("opencode-go", "gpt-6-luna", "medium", 18),
  scored("opencode-go", "claude-haiku-5-5", "low", 19),
  scored("claude-bridge", "claude-haiku-5-5", "medium", 25),
  scored("opencode-go", "mimo-v2.6-flash", "off", 27),
  scored("opencode-go", "glm-5.3-flash", "max", 28),
  scored("openai-codex", "gpt-6.1-terra", "low", 29),
  scored("opencode-go", "mimo-v2.6-pro", "off", 30),
  scored("claude-bridge", "claude-haiku-5-5", "high", 30),
  scored("claude-bridge", "claude-sonnet-5-5", "medium", 31),
  scored("opencode-go", "deepseek-v4.1-flash", "max", 32),
  scored("opencode-go", "glm-5.3", "max", 32),
  scored("opencode", "muse-ember-1.0", "xhigh", 34),
  scored("opencode-go", "hy4", "high", 35),
  scored("opencode-go", "qwen3.8-max", "high", 34),
  scored("opencode-go", "grok-4.7", "high", 35),
  scored("opencode", "muse-ember-1.0", "max", 36),
  scored("claude-bridge", "claude-haiku-5-5", "max", 37),
  scored("openai-codex", "gpt-6.1-terra", "medium", 38),
  scored("opencode-go", "step-5", "high", 40),
  scored("openai-codex", "gpt-6.2-sol", "low", 41),
  scored("claude-bridge", "claude-sonnet-5-5", "high", 41),
  scored("antigravity", "gemini-4-hydrogen", "medium", 41),
  scored("openai-codex", "gpt-6.1-terra", "high", 43),
  scored("opencode-go", "qwen4-max", "high", 43),
  scored("antigravity", "gemini-4-neon", "low", 44),
  scored("openai-codex", "gpt-6.1-sol", "medium", 46),
  scored("opencode-go", "kimi-k3.1-pro", "max", 47),
  scored("claude-bridge", "claude-opus-5-5", "medium", 48),
  scored("claude-bridge", "claude-sonnet-5-5", "xhigh", 50),
  scored("opencode-go", "gemini-4-argon", "high", 51),
  scored("antigravity", "gemini-4-hydrogen", "high", 51),
  scored("openai-codex", "gpt-6.2-sol", "medium", 52),
  scored("claude-bridge", "claude-opus-5-5", "high", 52),
  scored("antigravity", "gemini-4-hydrogen", "xhigh", 54),
  scored("openai-codex", "gpt-6.2-sol", "high", 55),
  scored("claude-bridge", "claude-sonnet-5-5", "max", 55),
  scored("antigravity", "gemini-4-neon", "medium", 55),
  scored("openai-codex", "gpt-6.2-sol", "xhigh", 56),
  scored("openai-codex", "gpt-6.2-sol", "max", 57),
  scored("claude-bridge", "claude-opus-5-5", "xhigh", 58),
  scored("antigravity", "gemini-4-carbon", "medium", 58),
  scored("claude-bridge", "claude-opus-5-5", "max", 59),
  scored("openai-codex", "gpt-6.2-astra", "high", 60),
  scored("antigravity", "gemini-4-neon", "high", 60),
  scored("antigravity", "gemini-4-carbon", "high", 60),
  scored("openai-codex", "gpt-6.2-astra", "xhigh", 62),
  scored("antigravity", "gemini-4-neon", "xhigh", 62),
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

import type { Api, Model } from "@earendil-works/pi-ai";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai/compat";
import { quotaGroupFor } from "./core/config.ts";
import type { RouterConfig } from "./core/config.ts";
import type { Candidate } from "./core/decide.ts";
import { QUOTA_ASYMPTOTE, activeCooldown, quotaMultiplier, usedFraction } from "./core/quota.ts";
import type { QuotaState } from "./core/quota.ts";
import { TIERS, isForbiddenRoute } from "./core/types.ts";
import type { RouteRef } from "./core/types.ts";
import { isNativeAntigravityModel } from "./antigravity-usage.ts";
import { isNativeClaudeBridgeModel } from "./claude-bridge-usage.ts";
import { isNativeCodexModel } from "./codex-usage.ts";
import { isNativeGoModel } from "./opencode-usage.ts";

/** Registry lookups the candidate builder needs. */
export type CandidateRegistry = {
  find(provider: string, modelId: string): Model<Api> | undefined;
  hasAuth(model: Model<Api>): boolean;
};

/** Leave headroom so a routed model is not forced to compact immediately. */
const CONTEXT_FILL = 0.9;

/** Match Pi's effective effort for legacy routes without changing the meaning of a scored pairing. */
export function resolveRouteEffort(model: Model<Api>, route: RouteRef): RouteRef | undefined {
  if (isForbiddenRoute(route)) return undefined;
  if (route.relativeIntelligence !== undefined) {
    return getSupportedThinkingLevels(model).includes(route.effort) ? route : undefined;
  }
  const effort = clampThinkingLevel(model, route.effort);
  const resolved = effort === route.effort ? route : { ...route, effort };
  return isForbiddenRoute(resolved) ? undefined : resolved;
}

function exclusionFor(
  route: RouteRef,
  model: Model<Api> | undefined,
  registry: CandidateRegistry,
  cooldown: { until: number; reason: string } | undefined,
  fraction: number | undefined,
  options: { contextTokens: number; needsImage: boolean },
): string | undefined {
  if (!model) return "not in catalog";
  if (!registry.hasAuth(model)) return "no credentials";
  if (!resolveRouteEffort(model, route)) return "effort unavailable";
  if (cooldown) return `cooling down until ${new Date(cooldown.until).toISOString()} (${cooldown.reason})`;
  if (fraction !== undefined && fraction >= QUOTA_ASYMPTOTE) return "quota exhausted";
  if (options.contextTokens > model.contextWindow * CONTEXT_FILL) return "context too large";
  if (options.needsImage && !model.input.includes("image")) return "no image input";
  return undefined;
}

/** The native meters that can supersede the local estimate, each only when fresh. */
type NativeFractions = {
  goFraction: number | undefined;
  codexFraction?: number | undefined;
  claudeFraction?: number | undefined;
  /** Per model, because Antigravity meters its Gemini and Claude/GPT models separately. */
  antigravityFraction?: ((modelId: string) => number | undefined) | undefined;
};

/** The native meter that supersedes the local estimate for a route's model, when one is fresh. */
function nativeFraction(model: Model<Api> | undefined, options: NativeFractions): number | undefined {
  if (isNativeGoModel(model)) return options.goFraction;
  if (isNativeCodexModel(model)) return options.codexFraction;
  if (isNativeClaudeBridgeModel(model)) return options.claudeFraction;
  return model && isNativeAntigravityModel(model) ? options.antigravityFraction?.(model.id) : undefined;
}

/**
 * Evaluates every configured route for eligibility (catalog, credentials, cooldown, quota, context
 * fit, image input) and its quota tipping multiplier.
 */
export function buildCandidates(
  config: RouterConfig,
  registry: CandidateRegistry,
  quota: QuotaState,
  options: NativeFractions & {
    now: number;
    contextTokens: number;
    needsImage: boolean;
    /** Let routes in a group whose hold is due a probe through. */
    allowProbe?: boolean;
  },
): Candidate[] {
  const candidates: Candidate[] = [];
  for (const tier of TIERS) {
    for (const [index, route] of config.tiers[tier].entries()) {
      const model = registry.find(route.provider, route.modelId);
      const fraction = usedFraction(
        quota,
        config,
        quotaGroupFor(config, route.provider),
        options.now,
        nativeFraction(model, options),
      );
      const cooldown = activeCooldown(quota, config, route, options.now, options.allowProbe);
      const exclusion = exclusionFor(route, model, registry, cooldown, fraction, options);
      candidates.push({
        route,
        tier,
        index,
        eligible: exclusion === undefined,
        ...(config.providerKinds[route.provider] && { kind: config.providerKinds[route.provider] }),
        ...(exclusion ? { exclusion } : {}),
        multiplier: quotaMultiplier(fraction),
        price: {
          input: model?.cost.input ?? 0,
          cacheRead: model?.cost.cacheRead ?? 0,
          cacheWrite: model?.cost.cacheWrite ?? 0,
        },
      });
    }
  }
  return candidates;
}

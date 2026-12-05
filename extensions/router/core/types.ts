/** Capability tiers, cheapest first. The engine reasons about tiers; config binds tiers to models. */
export const TIERS = ["micro", "low", "medium", "high"] as const;
export type Tier = (typeof TIERS)[number];

const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

const ROUTER_MODES = ["shadow", "active"] as const;
export type RouterMode = (typeof ROUTER_MODES)[number];

/** Rework penalty R: escalate when P(task needs the higher tier) >= 1 / R. */
export const REWORK_PENALTY = 3;

export type RouteRef = { provider: string; modelId: string; effort: Effort; relativeIntelligence?: number };
export type IntelligenceRange = readonly [min: number, max: number];

/** These combinations are excluded even by local config and explicit effort pins. */
export function isForbiddenRoute({ modelId, effort }: RouteRef): boolean {
  const id = modelId.toLowerCase();
  if (effort === "xhigh") return /(?:^|-)terra(?:-|$)|(?:^|-)fable(?:-|$)/.test(id);
  return effort === "max" && /(?:^|-)astra(?:-|$)/.test(id);
}

export function tierIndex(tier: Tier): number {
  return TIERS.indexOf(tier);
}

export function maxTier(a: Tier, b: Tier): Tier {
  return tierIndex(a) >= tierIndex(b) ? a : b;
}

export function isTier(value: unknown): value is Tier {
  return typeof value === "string" && (TIERS as readonly string[]).includes(value);
}

export function isEffort(value: unknown): value is Effort {
  return typeof value === "string" && (EFFORTS as readonly string[]).includes(value);
}

export function isRouterMode(value: unknown): value is RouterMode {
  return typeof value === "string" && (ROUTER_MODES as readonly string[]).includes(value);
}

export function routeKey(route: Pick<RouteRef, "provider" | "modelId">): string {
  return `${route.provider}/${route.modelId}`;
}

export function sameRoute(a: RouteRef | undefined, b: RouteRef | undefined): boolean {
  return !!a && !!b && a.provider === b.provider && a.modelId === b.modelId && a.effort === b.effort;
}

/** Providers whose models keep their prompt cache across effort changes (mid-conversation effort). */
export const OPENAI_PROVIDERS: ReadonlySet<string> = new Set(["openai", "openai-codex"]);

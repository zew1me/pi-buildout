import { existsSync, readFileSync } from "node:fs";
import { ARCHETYPES, DEFAULT_ARCHETYPE_POLICIES } from "./archetype.ts";
import type { Archetype, ArchetypePolicy } from "./archetype.ts";
import { loadCostWeights } from "./cost-weights.ts";
import type { CostWeights } from "./cost-weights.ts";
import { defaultRoutes } from "./model-policy.ts";
import { isEffort, isForbiddenRoute, isRouterMode, isTier } from "./types.ts";
import type { Effort, IntelligenceRange, RouteRef, RouterMode, Tier } from "./types.ts";

export type QuotaWindow = "fiveHour" | "week" | "month";
export const QUOTA_WINDOWS: readonly QuotaWindow[] = ["fiveHour", "week", "month"];
export const QUOTA_WINDOW_MS: Readonly<Record<QuotaWindow, number>> = {
  fiveHour: 5 * 3_600_000,
  week: 7 * 86_400_000,
  month: 30 * 86_400_000,
};

/**
 * Who serves a provider's models. A `direct` provider is the model maker's own subscription or API (OpenAI, Anthropic
 * through Claude Code, Google through Antigravity); a `reseller` serves other makers' models through its own gateway
 * (OpenCode, OpenCode Go). Candidates that score exactly equal prefer `direct`.
 */
export type ProviderKind = "direct" | "reseller";
const PROVIDER_KINDS: readonly ProviderKind[] = ["direct", "reseller"];

type QuotaGroupConfig = {
  providers: string[];
  /** Budget per window in request units (a request costs its model weight, default 1). */
  budgets: Partial<Record<QuotaWindow, number>>;
};

export type ClassifierStage =
  | { kind: "classify"; provider: string; modelId: string }
  | { kind: "chat"; provider: string; modelId: string; effort: Effort };

export type RouterConfig = {
  mode: RouterMode;
  /** Route used in shadow mode, and when nothing else is eligible. */
  baseline: RouteRef;
  /** Ordered candidates per tier; the first eligible one wins after quota tipping. */
  tiers: Record<Tier, RouteRef[]>;
  archetypes: Record<Archetype, ArchetypePolicy>;
  quotaGroups: Record<string, QuotaGroupConfig>;
  /** Provider kind for tie-breaking; a provider not listed has no preference either way. */
  providerKinds: Record<string, ProviderKind>;
  /** Relative request cost per `provider/model` (OpenCode Go "relative request allowance"). */
  modelWeights: Record<string, number>;
  classifiers: ClassifierStage[];
  classifierStageTimeoutMs: number;
  classifierTotalTimeoutMs: number;
  /** Answers below this confidence are a hold. */
  minConfidence: number;
  /** Consecutive decisive lower-tier decisions needed before a downgrade. */
  downgradeStreak: number;
  /** Downgrades are blocked this long after the last message while the prompt cache is warm. */
  warmCacheMs: number;
  /** Requests over which a switch must pay back its cold-cache cost. */
  switchHorizon: number;
  /** Minimum interval between native Go usage refreshes; zero disables polling. */
  openCodeUsagePollMs: number;
  /** Minimum interval between ChatGPT/Codex subscription usage refreshes; zero disables polling. */
  codexUsagePollMs: number;
  /** Whether to capture subscription usage headers from Claude Code through the bridge. */
  claudeBridgeUsage: boolean;
  /** Minimum interval between Antigravity CLI allowance refreshes; zero disables polling. */
  antigravityUsagePollMs: number;
  /** Band-relative cost weights per archetype; the newest committed snapshot by default. */
  costWeights: CostWeights;
  /**
   * Within an archetype band a weighted route scores `weight ** costExponent` instead of its position. An archetype's
   * own `costExponent` overrides it; 0 here turns cost scoring off everywhere.
   */
  costExponent: number;
  /** JSONL decision log; empty string disables it. */
  telemetryPath: string;
};

export const DEFAULT_CONFIG: RouterConfig = {
  mode: "active",
  baseline: { provider: "openai-codex", modelId: "gpt-6.2-sol", effort: "medium" },
  tiers: {
    high: defaultRoutes("high"),
    medium: defaultRoutes("medium"),
    low: defaultRoutes("low"),
    micro: defaultRoutes("micro"),
  },
  archetypes: { ...DEFAULT_ARCHETYPE_POLICIES },
  quotaGroups: {
    "opencode-go": { providers: ["opencode-go"], budgets: {} },
    opencode: { providers: ["opencode"], budgets: {} },
    "openai-codex": { providers: ["openai-codex"], budgets: {} },
    "openai-api": { providers: ["openai"], budgets: {} },
    // Bridge meters are sampled separately; no assumed quota budgets.
    "claude-bridge": { providers: ["claude-bridge"], budgets: {} },
    antigravity: { providers: ["antigravity"], budgets: {} },
    "github-copilot": { providers: ["github-copilot"], budgets: {} },
  },
  providerKinds: {
    "openai-codex": "direct",
    openai: "direct",
    "claude-bridge": "direct",
    antigravity: "direct",
    "opencode-go": "reseller",
    opencode: "reseller",
    "github-copilot": "reseller",
  },
  modelWeights: {},
  classifiers: [
    { kind: "classify", provider: "opencode", modelId: "jev-1.13-free" },
    { kind: "classify", provider: "openai", modelId: "gpt-6-luna" },
    { kind: "chat", provider: "openai-codex", modelId: "gpt-6-luna", effort: "low" },
    { kind: "chat", provider: "opencode-go", modelId: "gpt-6-luna", effort: "low" },
  ],
  classifierStageTimeoutMs: 4_000,
  classifierTotalTimeoutMs: 10_000,
  minConfidence: 0.5,
  downgradeStreak: 2,
  warmCacheMs: 5 * 60_000,
  switchHorizon: 5,
  openCodeUsagePollMs: 60_000,
  codexUsagePollMs: 60_000,
  claudeBridgeUsage: true,
  antigravityUsagePollMs: 60_000,
  costWeights: loadCostWeights().weights,
  costExponent: 0.15,
  telemetryPath: "",
};

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRoute(value: unknown): RouteRef | undefined {
  if (!isObject(value)) return undefined;
  const { provider, modelId, effort, relativeIntelligence } = value;
  if (typeof provider !== "string" || !provider || typeof modelId !== "string" || !modelId) return undefined;
  if (!isEffort(effort)) return undefined;
  const route: RouteRef = { provider, modelId, effort };
  if (isForbiddenRoute(route)) return undefined;
  if (relativeIntelligence === undefined) return route;
  const score = positiveNumber(relativeIntelligence);
  return score === undefined ? undefined : { ...route, relativeIntelligence: score };
}

function parseRoutes(value: unknown, where: string, warnings: string[]): RouteRef[] | undefined {
  if (!Array.isArray(value)) {
    warnings.push(`${where}: expected an array of {provider, modelId, effort}`);
    return undefined;
  }
  const routes: RouteRef[] = [];
  for (const [index, item] of value.entries()) {
    const route = parseRoute(item);
    if (route) routes.push(route);
    else warnings.push(`${where}[${String(index)}]: invalid route ignored`);
  }
  return routes;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function parseStage(value: unknown): ClassifierStage | undefined {
  if (!isObject(value)) return undefined;
  const { kind, provider, modelId, effort } = value;
  if (typeof provider !== "string" || typeof modelId !== "string" || !provider || !modelId) return undefined;
  if (kind === "classify") return { kind, provider, modelId };
  if (kind === "chat") {
    const route = { provider, modelId, effort: isEffort(effort) ? effort : ("low" as const) };
    if (!isForbiddenRoute(route)) return { kind, ...route };
  }
  return undefined;
}

type Warn = (message: string) => void;
type Applier = (config: RouterConfig, value: unknown, warn: Warn) => void;

function applyTiers(config: RouterConfig, value: unknown, warn: Warn): void {
  if (!isObject(value)) {
    warn("tiers must be an object");
    return;
  }
  const routeWarnings: string[] = [];
  for (const [tier, routes] of Object.entries(value)) {
    if (!isTier(tier)) warn(`unknown tier ${tier}`);
    else {
      const parsed = parseRoutes(routes, `tiers.${tier}`, routeWarnings);
      if (parsed) config.tiers[tier] = parsed;
    }
  }
  routeWarnings.forEach(warn);
}

function parseIntelligenceRange(value: unknown): IntelligenceRange | undefined {
  if (!Array.isArray(value) || value.length !== 2) return undefined;
  const min = positiveNumber(value[0]);
  const max = positiveNumber(value[1]);
  return min !== undefined && max !== undefined && min <= max ? [min, max] : undefined;
}

/** A cost exponent >= 0, or undefined (with a warning when one was given but invalid). */
function parseCostExponent(value: unknown, warn: Warn, where: string): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (value !== undefined) warn(`${where} needs a costExponent >= 0`);
  return undefined;
}

function applyArchetypes(config: RouterConfig, value: unknown, warn: Warn): void {
  if (!isObject(value)) {
    warn("archetypes must be an object");
    return;
  }
  for (const [name, policy] of Object.entries(value)) {
    if (
      !(ARCHETYPES as readonly string[]).includes(name) ||
      !isObject(policy) ||
      !isTier(policy.tier) ||
      !isEffort(policy.effort)
    ) {
      warn(`archetype ${name} needs a known name, a valid tier and an effort`);
      continue;
    }
    const archetype = name as Archetype;
    const range = parseIntelligenceRange(policy.intelligenceRange);
    if (policy.intelligenceRange !== undefined && !range) {
      warn(`archetype ${name} needs an ascending intelligenceRange of two positive scores`);
    }
    const intelligenceRange = range ?? config.archetypes[archetype].intelligenceRange;
    const costExponent =
      parseCostExponent(policy.costExponent, warn, `archetype ${name}`) ?? config.archetypes[archetype].costExponent;
    config.archetypes[archetype] = {
      tier: policy.tier,
      effort: policy.effort,
      ...(intelligenceRange ? { intelligenceRange } : {}),
      ...(costExponent === undefined ? {} : { costExponent }),
    };
  }
}

/** Parses budgets; an invalid window keeps the previous budget for it and warns. */
function parseBudgets(
  value: unknown,
  previous: Partial<Record<QuotaWindow, number>>,
  where: string,
  warn: Warn,
): Partial<Record<QuotaWindow, number>> {
  const budgets: Partial<Record<QuotaWindow, number>> = {};
  if (value !== undefined && !isObject(value)) {
    warn(`${where}.budgets must be an object`);
    return { ...previous };
  }
  const source = isObject(value) ? value : {};
  for (const window of QUOTA_WINDOWS) {
    const raw = source[window];
    const budget = positiveNumber(raw);
    const kept = previous[window];
    if (budget !== undefined) budgets[window] = budget;
    else {
      if (raw !== undefined) warn(`${where}.budgets.${window} must be a positive number`);
      if (raw !== undefined && kept !== undefined) budgets[window] = kept;
    }
  }
  return budgets;
}

function applyQuotaGroups(config: RouterConfig, value: unknown, warn: Warn): void {
  if (!isObject(value)) {
    warn("quotaGroups must be an object");
    return;
  }
  for (const [name, group] of Object.entries(value)) {
    const providers = isObject(group) ? group.providers : undefined;
    if (!isObject(group) || !Array.isArray(providers) || !providers.every((p) => typeof p === "string")) {
      warn(`quota group ${name} needs a providers string array`);
      continue;
    }
    const members = providers;
    // A configured group claims its providers from every other group, so its budgets apply.
    for (const [other, existing] of Object.entries(config.quotaGroups)) {
      if (other === name) continue;
      config.quotaGroups[other] = { ...existing, providers: existing.providers.filter((p) => !members.includes(p)) };
    }
    const previous = config.quotaGroups[name]?.budgets ?? {};
    config.quotaGroups[name] = {
      providers: members,
      budgets: parseBudgets(group.budgets, previous, `quotaGroups.${name}`, warn),
    };
  }
}

function applyProviderKinds(config: RouterConfig, value: unknown, warn: Warn): void {
  if (!isObject(value)) {
    warn("providerKinds must be an object");
    return;
  }
  for (const [provider, kind] of Object.entries(value)) {
    if (PROVIDER_KINDS.includes(kind as ProviderKind)) config.providerKinds[provider] = kind as ProviderKind;
    else warn(`provider kind for ${provider} must be "direct" or "reseller"`);
  }
}

function applyModelWeights(config: RouterConfig, value: unknown, warn: Warn): void {
  if (!isObject(value)) {
    warn("modelWeights must be an object");
    return;
  }
  for (const [key, weight] of Object.entries(value)) {
    const parsed = positiveNumber(weight);
    if (parsed === undefined) warn(`model weight ${key} must be a positive number`);
    else config.modelWeights[key] = parsed;
  }
}

function applyClassifiers(config: RouterConfig, value: unknown, warn: Warn): void {
  if (!Array.isArray(value)) {
    warn("classifiers must be an array");
    return;
  }
  config.classifiers = value.flatMap((stage, index) => {
    const parsed = parseStage(stage);
    if (!parsed) warn(`classifiers[${String(index)}] invalid`);
    return parsed ? [parsed] : [];
  });
}

function positiveSetting(
  key: "classifierStageTimeoutMs" | "classifierTotalTimeoutMs" | "warmCacheMs" | "switchHorizon" | "downgradeStreak",
): Applier {
  return (config, value, warn) => {
    const parsed = positiveNumber(value);
    if (parsed === undefined) warn(`${key} must be a positive number`);
    else config[key] = parsed;
  };
}

function pollSetting(key: "openCodeUsagePollMs" | "codexUsagePollMs" | "antigravityUsagePollMs"): Applier {
  return (config, value, warn) => {
    if (typeof value === "number" && Number.isSafeInteger(value) && (value === 0 || value >= 10_000)) {
      config[key] = value;
    } else warn(`${key} must be 0 or an integer of at least 10000`);
  };
}

const APPLIERS: Record<string, Applier> = {
  mode: (config, value, warn) => {
    if (isRouterMode(value)) config.mode = value;
    else warn(`invalid mode ${JSON.stringify(value)}`);
  },
  baseline: (config, value, warn) => {
    const baseline = parseRoute(value);
    if (baseline) config.baseline = baseline;
    else warn("invalid baseline");
  },
  tiers: applyTiers,
  archetypes: applyArchetypes,
  quotaGroups: applyQuotaGroups,
  providerKinds: applyProviderKinds,
  modelWeights: applyModelWeights,
  classifiers: applyClassifiers,
  classifierStageTimeoutMs: positiveSetting("classifierStageTimeoutMs"),
  classifierTotalTimeoutMs: positiveSetting("classifierTotalTimeoutMs"),
  warmCacheMs: positiveSetting("warmCacheMs"),
  switchHorizon: positiveSetting("switchHorizon"),
  downgradeStreak: positiveSetting("downgradeStreak"),
  openCodeUsagePollMs: pollSetting("openCodeUsagePollMs"),
  codexUsagePollMs: pollSetting("codexUsagePollMs"),
  claudeBridgeUsage: (config, value, warn) => {
    if (typeof value === "boolean") config.claudeBridgeUsage = value;
    else warn("claudeBridgeUsage must be a boolean");
  },
  antigravityUsagePollMs: pollSetting("antigravityUsagePollMs"),
  costExponent: (config, value, warn) => {
    config.costExponent = parseCostExponent(value ?? Number.NaN, warn, "global setting") ?? config.costExponent;
  },
  minConfidence: (config, value, warn) => {
    if (typeof value === "number" && value >= 0 && value <= 1) config.minConfidence = value;
    else warn("minConfidence must be between 0 and 1");
  },
  telemetryPath: (config, value, warn) => {
    if (typeof value === "string") config.telemetryPath = value;
    else warn("telemetryPath must be a string");
  },
};

/** Applies one config layer onto `base`. Invalid values are skipped with a warning, never thrown. */
export function mergeConfigLayer(
  base: RouterConfig,
  layer: unknown,
  source: string,
): { config: RouterConfig; warnings: string[] } {
  const warnings: string[] = [];
  if (layer === undefined) return { config: base, warnings };
  if (!isObject(layer)) return { config: base, warnings: [`${source}: expected a JSON object`] };
  const config: RouterConfig = {
    ...base,
    tiers: { ...base.tiers },
    archetypes: { ...base.archetypes },
    quotaGroups: { ...base.quotaGroups },
    providerKinds: { ...base.providerKinds },
    modelWeights: { ...base.modelWeights },
  };
  const warn: Warn = (message) => {
    warnings.push(`${source}: ${message}`);
  };
  for (const [key, value] of Object.entries(layer)) {
    const apply = Object.hasOwn(APPLIERS, key) ? APPLIERS[key] : undefined;
    if (apply) apply(config, value, warn);
    else warn(`unknown setting ${key}`);
  }
  return { config, warnings };
}

function readJson(path: string, warnings: string[]): unknown {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    warnings.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export type ConfigSources = {
  globalPath: string;
  projectPath?: string;
  env: Record<string, string | undefined>;
  defaultTelemetryPath: string;
};

/** Built-in defaults < global file < project file < PI_ROUTER_* environment. */
export function loadConfig(sources: ConfigSources): { config: RouterConfig; warnings: string[] } {
  const warnings: string[] = [];
  let config: RouterConfig = { ...DEFAULT_CONFIG, telemetryPath: sources.defaultTelemetryPath };
  const layers: [unknown, string][] = [[readJson(sources.globalPath, warnings), sources.globalPath]];
  if (sources.projectPath) layers.push([readJson(sources.projectPath, warnings), sources.projectPath]);
  const envLayer: Json = {};
  if (sources.env.PI_ROUTER_MODE !== undefined) envLayer.mode = sources.env.PI_ROUTER_MODE;
  if (sources.env.PI_ROUTER_TELEMETRY_PATH !== undefined) envLayer.telemetryPath = sources.env.PI_ROUTER_TELEMETRY_PATH;
  layers.push([envLayer, "environment"]);
  for (const [layer, source] of layers) {
    const merged = mergeConfigLayer(config, layer, source);
    config = merged.config;
    warnings.push(...merged.warnings);
  }
  return { config, warnings };
}

/** Quota group for a provider; providers not listed form their own group. */
export function quotaGroupFor(config: RouterConfig, provider: string): string {
  for (const [name, group] of Object.entries(config.quotaGroups)) {
    if (group.providers.includes(provider)) return name;
  }
  return provider;
}

/**
 * Task features a classifier extracts. Simplified from nigel-upstart/pi-buildout `core/features.ts`
 * (about twenty fields) to the seven that drive tier and effort. A classifier never names a model.
 */
export const FEATURE_VALUES = {
  intent: ["answer", "plan", "implement", "review", "diagnose", "research", "continue"],
  horizon: ["one_reply", "short", "multi_step", "large"],
  risk: ["low", "medium", "high"],
  contextShape: ["small", "repo_local", "large_context"],
  toolDependence: ["none", "light", "heavy"],
  continuity: ["same", "new", "uncertain"],
} as const;

export type FeatureName = keyof typeof FEATURE_VALUES;
export type FeatureValue<K extends FeatureName> = (typeof FEATURE_VALUES)[K][number];

export type Intent = FeatureValue<"intent">;
export type Horizon = FeatureValue<"horizon">;
export type Risk = FeatureValue<"risk">;

/** Probability distribution over one feature's values. */
export type Distribution<K extends FeatureName> = Partial<Record<FeatureValue<K>, number>>;

export type TaskFeatures = {
  intent: Intent;
  horizon: Horizon;
  risk: Risk;
  contextShape: FeatureValue<"contextShape">;
  toolDependence: FeatureValue<"toolDependence">;
  continuity: FeatureValue<"continuity">;
  /** Lowest confidence across the decisive answers (intent, horizon). */
  confidence: number;
  /** Distributions used to compute P(higher tier); absent for rules-only features. */
  distributions?: { intent?: Distribution<"intent">; horizon?: Distribution<"horizon">; risk?: Distribution<"risk"> };
  source: "classifier" | "rules";
  /** Which classifier produced the answers, for telemetry. */
  classifier?: string;
};

export function isFeatureValue<K extends FeatureName>(name: K, value: unknown): value is FeatureValue<K> {
  return typeof value === "string" && (FEATURE_VALUES[name] as readonly string[]).includes(value);
}

const PLAN_PATTERN = /\b(?:plan|design|architect(?:ure)?|proposal|roadmap|spec(?:ification)?|strategy)\b/i;
const REVIEW_PATTERN = /\b(?:review|audit|critique|look over|code review|pr #?\d+)\b/i;
const DIAGNOSE_PATTERN =
  /\b(?:debug|diagnos\w*|why (?:is|does|did)|failing|broken|stack ?trace|error|exception|crash\w*)\b/i;
const IMPLEMENT_PATTERN =
  /\b(?:implement|add|build|create|write|refactor|fix|change|update|rename|remove|delete|migrate|port)\b/i;
const RESEARCH_PATTERN = /\b(?:research|investigate|compare|survey|find out|look up)\b/i;
const LARGE_PATTERN = /\b(?:entire|whole|across (?:the )?(?:repo|codebase)|every file|all files|end[- ]to[- ]end)\b/i;

const INTENT_RULES: readonly (readonly [RegExp, Intent])[] = [
  [PLAN_PATTERN, "plan"],
  [REVIEW_PATTERN, "review"],
  [DIAGNOSE_PATTERN, "diagnose"],
  [IMPLEMENT_PATTERN, "implement"],
  [RESEARCH_PATTERN, "research"],
];

function rulesHorizon(text: string, intent: Intent): Horizon {
  if (LARGE_PATTERN.test(text)) return "large";
  if (text.length > 1_500) return "multi_step";
  return intent === "answer" && text.length < 200 ? "one_reply" : "short";
}

/**
 * Deterministic last-resort features when no classifier answers. Confidence stays at 0.5 so it can
 * start a fresh task but never justifies escalation or downgrade of an existing lease on its own.
 */
export function rulesFeatures(prompt: string): TaskFeatures {
  const text = prompt.trim();
  const intent: Intent = INTENT_RULES.find(([pattern]) => pattern.test(text))?.[1] ?? "answer";
  return {
    intent,
    horizon: rulesHorizon(text, intent),
    risk: "low",
    contextShape: "repo_local",
    toolDependence: intent === "answer" ? "none" : "light",
    continuity: "uncertain",
    confidence: 0.5,
    source: "rules",
  };
}

import type { ClassifierAnswer, ClassifierChoiceQuestion } from "@earendil-works/pi-ai";
import { FEATURE_VALUES, isFeatureValue } from "../core/features.ts";
import type { Distribution, FeatureName, TaskFeatures } from "../core/features.ts";

/** Bumped whenever questions or their mapping change; part of the classification cache key. */
export const POLICY_VERSION = "router-policy-v1";

const UNCERTAIN = "uncertain";

const CRITERIA: {
  [K in FeatureName]: { instructions: string; criteria: Record<(typeof FEATURE_VALUES)[K][number], string> };
} = {
  intent: {
    instructions: "What does `request` primarily ask the coding agent to do?",
    criteria: {
      answer: "Answer a question or explain something; no changes",
      plan: "Design, plan, or propose an approach before implementing",
      implement: "Write, change, or refactor code or files",
      review: "Review or critique existing code, a diff, or a pull request",
      diagnose: "Debug or find the cause of a failure",
      research: "Investigate or gather information across sources",
      continue: "Continue or confirm the work already in progress",
    },
  },
  horizon: {
    instructions: "How much agent work will `request` take to finish?",
    criteria: {
      one_reply: "A single reply with no tool use",
      short: "A few tool calls or a small, local change",
      multi_step: "Many steps or edits across several files",
      large: "A large, open-ended program of work across the codebase",
    },
  },
  risk: {
    instructions: "How costly would a subtle mistake in this work be?",
    criteria: {
      low: "Easy to spot and undo",
      medium: "Could break behaviour or tests in non-obvious ways",
      high: "Security, data loss, production, concurrency, or hard-to-reverse changes",
    },
  },
  contextShape: {
    instructions: "How much context does the work need?",
    criteria: {
      small: "The request itself or one file",
      repo_local: "A handful of files in the repository",
      large_context: "Large documents, logs, or many files at once",
    },
  },
  toolDependence: {
    instructions: "How much will the agent rely on tools (shell, file edits, search)?",
    criteria: {
      none: "No tools needed",
      light: "A few tool calls",
      heavy: "Long tool loops: running tests, builds, or many edits",
    },
  },
  continuity: {
    instructions: "Does `request` continue the task described in `session.recentGoals`, or start a new one?",
    criteria: {
      same: "Continues, refines, or follows up the same task",
      new: "Starts a different task or topic",
      uncertain: "Cannot tell",
    },
  },
};

/** Choice questions for every feature; each includes an `uncertain` escape. Model names never appear. */
export function featureQuestions(): Record<FeatureName, ClassifierChoiceQuestion> {
  const questions = {} as Record<FeatureName, ClassifierChoiceQuestion>;
  for (const name of Object.keys(CRITERIA) as FeatureName[]) {
    const { instructions, criteria } = CRITERIA[name];
    questions[name] = {
      type: "choice",
      instructions,
      criteria: { ...criteria, [UNCERTAIN]: "Cannot tell from the information given" },
    };
  }
  return questions;
}

function distribution<K extends FeatureName>(name: K, probabilities: Record<string, number>): Distribution<K> {
  const result: Distribution<K> = {};
  for (const [value, p] of Object.entries(probabilities)) {
    if (isFeatureValue(name, value) && Number.isFinite(p) && p > 0) result[value] = p;
  }
  return result;
}

/**
 * Converts classifier answers into features. Returns undefined (a hold) when the decisive
 * answers — intent and horizon — are missing or uncertain.
 */
export function answersToFeatures(
  answers: Record<string, ClassifierAnswer>,
  classifier: string,
): TaskFeatures | undefined {
  const choice = <K extends FeatureName>(name: K) => {
    const answer = answers[name];
    if (answer?.type !== "choice" || !isFeatureValue(name, answer.choice)) return undefined;
    return {
      value: answer.choice,
      confidence: answer.confidence,
      distribution: distribution(name, answer.probabilities),
    };
  };
  const intent = choice("intent");
  const horizon = choice("horizon");
  if (!intent || !horizon) return undefined;
  const risk = choice("risk");
  return {
    intent: intent.value,
    horizon: horizon.value,
    risk: risk?.value ?? "low",
    contextShape: choice("contextShape")?.value ?? "repo_local",
    toolDependence: choice("toolDependence")?.value ?? "light",
    continuity: choice("continuity")?.value ?? "uncertain",
    confidence: Math.min(intent.confidence, horizon.confidence),
    distributions: {
      intent: intent.distribution,
      horizon: horizon.distribution,
      ...(risk ? { risk: risk.distribution } : {}),
    },
    source: "classifier",
    classifier,
  };
}

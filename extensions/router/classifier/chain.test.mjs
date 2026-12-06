import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ClassificationCache, chatReportToAnswers, runClassifierChain } from "./chain.ts";
import { answersToFeatures, featureQuestions } from "./questions.ts";

/** @param {string} choice @param {number} [confidence] */
function choice(choice, confidence = 0.9) {
  return { type: "choice", choice, probabilities: { [choice]: confidence }, confidence };
}

const GOOD_ANSWERS = {
  intent: choice("implement"),
  horizon: choice("multi_step"),
  risk: choice("low"),
  continuity: choice("new"),
};

/**
 * @param {Record<string, any>} [overrides]
 * @returns {any}
 */
function deps(overrides = {}) {
  /** @type {string[]} */
  const calls = [];
  /** @type {string[]} */
  const failures = [];
  return {
    calls,
    failures,
    findClassifier: (/** @type {string} */ provider, /** @type {string} */ id) => ({ provider, id }),
    findChat: (/** @type {string} */ provider, /** @type {string} */ id) => ({ provider, id }),
    hasAuth: () => true,
    isCoolingDown: () => false,
    onFailure: (/** @type {string} */ provider) => failures.push(provider),
    onSuccess: () => {},
    now: () => Date.now(),
    classify: async (/** @type {any} */ model) => {
      calls.push(model.provider);
      return { stopReason: "stop", answers: GOOD_ANSWERS };
    },
    completeChat: async (/** @type {any} */ model) => {
      calls.push(`chat:${model.provider}`);
      return {
        stopReason: "toolUse",
        usage: { cost: { total: 0 } },
        content: [
          {
            type: "toolCall",
            name: "report_task_features",
            arguments: {
              intent: { choice: "review", confidence: 0.8 },
              horizon: { choice: "short", confidence: 0.7 },
            },
          },
        ],
      };
    },
    ...overrides,
  };
}

/** @type {any[]} */
const STAGES = [
  { kind: "classify", provider: "opencode", modelId: "jev-1.13-free" },
  { kind: "classify", provider: "openai", modelId: "gpt-6-luna" },
  { kind: "chat", provider: "openai-codex", modelId: "gpt-6-luna", effort: "low" },
];
const OPTIONS = { stageTimeoutMs: 200, totalTimeoutMs: 1_000 };
const INPUT = { request: "add a flag", session: {} };

describe("runClassifierChain", () => {
  it("uses the first stage that answers", async () => {
    const d = deps();
    const result = await runClassifierChain(STAGES, INPUT, d, OPTIONS);
    assert.equal(result.features?.intent, "implement");
    assert.deepEqual(d.calls, ["opencode"]);
  });

  it("skips stages without credentials and falls through errors", async () => {
    const d = deps({
      hasAuth: (/** @type {string} */ provider) => provider !== "openai",
      classify: async () => ({ stopReason: "error", errorMessage: "429 rate limited", answers: {} }),
    });
    const result = await runClassifierChain(STAGES, INPUT, d, OPTIONS);
    assert.deepEqual(
      result.attempts.map((/** @type {any} */ a) => a.outcome),
      ["error", "skipped", "ok"],
    );
    assert.equal(result.features?.intent, "review");
    assert.deepEqual(d.failures, ["opencode"]);
  });

  it("times out a slow stage and moves on", async () => {
    const d = deps({ classify: () => new Promise(() => {}) });
    const result = await runClassifierChain(STAGES, INPUT, d, { stageTimeoutMs: 20, totalTimeoutMs: 1_000 });
    assert.equal(result.attempts[0]?.outcome, "timeout");
    assert.equal(result.features?.intent, "review");
    // A stage that used its whole deadline cools down like any other failure.
    assert.deepEqual(d.failures, ["opencode", "openai"]);
  });

  it("does not cool down a stage cut short by the chain budget or by cancellation", async () => {
    const d = deps({ classify: () => new Promise(() => {}) });
    await runClassifierChain(STAGES.slice(0, 1), INPUT, d, { stageTimeoutMs: 1_000, totalTimeoutMs: 20 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);
    await runClassifierChain(STAGES.slice(0, 1), INPUT, d, { ...OPTIONS, signal: controller.signal });
    assert.deepEqual(d.failures, []);
  });

  it("returns a hold when every stage fails, and does not cache outages", async () => {
    const cache = new ClassificationCache();
    const d = deps({ hasAuth: () => false });
    const result = await runClassifierChain(STAGES, INPUT, d, { ...OPTIONS, cache });
    assert.equal(result.features, undefined);
    assert.equal(cache.get(ClassificationCache.key(INPUT)).hit, false);
  });

  it("serves repeated input from the cache", async () => {
    const cache = new ClassificationCache();
    const d = deps();
    await runClassifierChain(STAGES, INPUT, d, { ...OPTIONS, cache });
    const second = await runClassifierChain(STAGES, INPUT, d, { ...OPTIONS, cache });
    assert.equal(second.cached, true);
    assert.equal(d.calls.length, 1);
  });

  it("treats an uncertain decisive answer as a hold", async () => {
    const d = deps({
      classify: async () => ({ stopReason: "stop", answers: { ...GOOD_ANSWERS, intent: choice("uncertain") } }),
    });
    const result = await runClassifierChain(STAGES, INPUT, d, OPTIONS);
    assert.equal(result.features, undefined);
    assert.equal(result.attempts[0]?.outcome, "hold");
  });
});

describe("answer conversion", () => {
  it("never mentions models in questions and always offers uncertain", () => {
    for (const question of Object.values(featureQuestions())) {
      assert.ok("uncertain" in question.criteria);
      assert.doesNotMatch(JSON.stringify(question), /gpt|kimi|sol|luna|jev/i);
    }
  });

  it("takes the lower of intent and horizon confidence", () => {
    const features = answersToFeatures(
      /** @type {any} */ ({ intent: choice("plan", 0.9), horizon: choice("large", 0.6) }),
      "x",
    );
    assert.equal(features?.confidence, 0.6);
    assert.equal(features?.risk, "low");
  });

  it("spreads chat confidence over the remaining choices", () => {
    const answers = chatReportToAnswers({ risk: { choice: "high", confidence: 0.7 } }, featureQuestions());
    const risk = /** @type {any} */ (answers.risk);
    assert.equal(risk.choice, "high");
    assert.equal(risk.probabilities.high, 0.7);
    assert.ok(Math.abs(risk.probabilities.low - 0.1) < 1e-9);
  });
});

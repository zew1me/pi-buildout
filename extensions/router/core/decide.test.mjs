import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_CONFIG } from "./config.ts";
import { decide, decideDirect, decideRetry, pickCandidate, targetTier } from "./decide.ts";

/** Catalog price per tier: higher tiers cost more. */
const PRICE = {
  micro: { input: 0.1, cacheRead: 0.01, cacheWrite: 0.125 },
  low: { input: 0.5, cacheRead: 0.05, cacheWrite: 0.625 },
  medium: { input: 1, cacheRead: 0.1, cacheWrite: 1.25 },
  high: { input: 3, cacheRead: 0.3, cacheWrite: 3.75 },
};

/**
 * Two candidates per tier; provider "a" models are listed first.
 * @param {Record<string, any>} [overrides]
 * @returns {any[]}
 */
function candidates(overrides = {}) {
  const tiers = ["micro", "low", "medium", "high"];
  return tiers.flatMap((tier) =>
    ["a", "b"].map((provider, index) => {
      const key = `${provider}/${tier}`;
      return {
        route: { provider, modelId: tier, effort: "medium" },
        tier,
        index,
        eligible: true,
        multiplier: 1,
        price: /** @type {Record<string, any>} */ (PRICE)[tier],
        ...overrides[key],
      };
    }),
  );
}

/** @param {string} intent @param {string} horizon @param {Record<string, any>} [extra] @returns {any} */
function features(intent, horizon, extra = {}) {
  return {
    intent,
    horizon,
    risk: "low",
    contextShape: "repo_local",
    toolDependence: "light",
    continuity: "uncertain",
    confidence: 0.9,
    source: "classifier",
    ...extra,
  };
}

/** @param {string} tier @param {Record<string, any>} [extra] @returns {any} */
function lease(tier, extra = {}) {
  return {
    version: 1,
    taskId: "t1",
    startedAt: 0,
    archetype: "standard",
    intent: "implement",
    tier,
    route: { provider: "a", modelId: tier, effort: "medium" },
    lowerStreak: 0,
    failureSignatures: [],
    lastMessageAt: 0,
    ...extra,
  };
}

/** @param {Record<string, any>} input */
function run(input) {
  return decide({
    config: DEFAULT_CONFIG,
    now: 1_000_000_000,
    lease: undefined,
    gate: { action: "new_task", reason: "test" },
    features: undefined,
    candidates: candidates(),
    context: { tokens: 10_000, cachedShare: 0.8 },
    newTaskId: "t2",
    ...input,
  });
}

describe("targetTier", () => {
  it("is micro for a confident one-reply answer", () => {
    assert.equal(targetTier(features("answer", "one_reply"), DEFAULT_CONFIG).tier, "micro");
  });

  it("escalates when P(higher) clears 1/R even if it is not the argmax", () => {
    const f = features("answer", "one_reply", {
      distributions: { intent: { answer: 0.6, plan: 0.4 }, horizon: { one_reply: 0.6, large: 0.4 } },
    });
    // P(high) = 1 - 0.6*0.6 = 0.64 ≥ 1/3
    assert.equal(targetTier(f, DEFAULT_CONFIG).tier, "high");
    // P(high) = 0.2 stays below θ = 1/3
    const g = features("answer", "one_reply", { distributions: { horizon: { one_reply: 0.8, large: 0.2 } } });
    assert.equal(targetTier(g, DEFAULT_CONFIG).tier, "micro");
  });
});

describe("decide", () => {
  it("starts a new task on the target tier's first candidate with the archetype effort", () => {
    const d = run({ features: features("implement", "multi_step") });
    assert.equal(d.reason, "new_task");
    assert.deepEqual(d.route, { provider: "a", modelId: "medium", effort: "medium" });
    assert.equal(d.lease.taskId, "t2");
    assert.equal(d.archetype, "standard");
  });

  it("is deterministic for identical input", () => {
    const input = { features: features("review", "short") };
    assert.deepEqual(run(input), run(input));
  });

  it("pins tier and effort over any classification", () => {
    const d = run({ features: features("answer", "one_reply"), pin: { tier: "high", effort: "max" } });
    assert.equal(d.reason, "pinned");
    assert.deepEqual(d.route, { provider: "a", modelId: "high", effort: "max" });
  });

  it("lets an explicit tier pin lower the lease without starting a new task", () => {
    const d = run({ lease: lease("high"), gate: { action: "continue", reason: "x" }, pin: { tier: "low" } });
    assert.equal(d.reason, "pinned");
    assert.equal(d.route.modelId, "low");
    assert.equal(d.tier, "low");
    assert.equal(d.lease.tier, "low");
    assert.equal(d.lease.taskId, "t1");
  });

  it("keeps a continuing task's identity when no candidate is eligible without features", () => {
    const d = run({
      lease: lease("medium", { failureFloor: "high" }),
      gate: { action: "continue", reason: "x" },
      candidates: candidates().map((c) => ({ ...c, eligible: false })),
    });
    assert.equal(d.reason, "no_candidate");
    assert.equal(d.lease.taskId, "t1");
    assert.equal(d.lease.failureFloor, "high");
  });

  it("keeps a continuing task's identity when a pinned tier has no candidate", () => {
    const d = run({
      lease: lease("medium", { failureFloor: "high" }),
      gate: { action: "continue", reason: "x" },
      pin: { tier: "high" },
      candidates: candidates().map((c) => ({ ...c, eligible: false })),
    });
    assert.equal(d.reason, "no_candidate");
    assert.equal(d.lease.taskId, "t1");
    assert.equal(d.lease.failureFloor, "high");
  });

  it("starts a new task under a tier pin when the classifier marks a new task", () => {
    const d = run({
      lease: lease("medium", { failureFloor: "high" }),
      gate: { action: "classify", reason: "x" },
      features: features("implement", "multi_step", { continuity: "new" }),
      pin: { tier: "low" },
    });
    assert.equal(d.reason, "pinned");
    assert.equal(d.route.modelId, "low");
    assert.equal(d.lease.taskId, "t2");
    assert.equal(d.lease.failureFloor, undefined);
  });

  it("keeps the task under a tier pin when the classifier marks a continuation", () => {
    const d = run({
      lease: lease("medium"),
      gate: { action: "classify", reason: "x" },
      features: features("implement", "multi_step", { continuity: "continue" }),
      pin: { tier: "low" },
    });
    assert.equal(d.reason, "pinned");
    assert.equal(d.lease.taskId, "t1");
  });

  it("holds the current route when the classifier gives nothing", () => {
    const d = run({ lease: lease("medium"), gate: { action: "classify", reason: "x" } });
    assert.equal(d.reason, "hold");
    assert.equal(d.route.modelId, "medium");
  });

  it("treats low-confidence answers as a hold, never a downgrade", () => {
    const d = run({
      lease: lease("high"),
      gate: { action: "classify", reason: "x" },
      features: features("answer", "one_reply", { confidence: 0.2, continuity: "new" }),
    });
    assert.equal(d.reason, "hold");
    assert.equal(d.tier, "high");
  });

  it("never lowers the tier within the same task", () => {
    const d = run({
      lease: lease("high"),
      gate: { action: "continue", reason: "x" },
      features: features("answer", "one_reply"),
    });
    assert.equal(d.reason, "continue");
    assert.equal(d.tier, "high");
  });

  it("escalates within a task when the cold-cache penalty is worth it", () => {
    const d = run({
      lease: lease("low"),
      gate: { action: "continue", reason: "x" },
      features: features("plan", "large"),
    });
    assert.equal(d.reason, "escalate");
    assert.equal(d.tier, "high");
    assert.equal(d.lease.taskId, "t1");
  });

  it("holds an escalation when the switch penalty outweighs the rework risk", () => {
    const expensive = candidates({ "a/high": { price: { input: 1000, cacheRead: 100, cacheWrite: 1000 } } });
    const d = run({
      lease: lease("low"),
      gate: { action: "continue", reason: "x" },
      features: features("answer", "large", {
        distributions: { horizon: { large: 0.34, short: 0.66 }, intent: { answer: 1 } },
      }),
      candidates: expensive,
      context: { tokens: 200_000, cachedShare: 0.99 },
    });
    assert.equal(d.reason, "hold");
    assert.equal(d.tier, "low");
  });

  it("defers a downgrade until the streak is met and the cache is cold", () => {
    const now = 1_000_000_000;
    const first = run({
      now,
      lease: lease("high", { lastMessageAt: now - 10 * 60_000 }),
      gate: { action: "new_task", reason: "x" },
      features: features("answer", "one_reply"),
    });
    assert.equal(first.reason, "downgrade_deferred");
    assert.equal(first.lease.lowerStreak, 1);
    const second = run({
      now,
      lease: { ...first.lease, lastMessageAt: now - 10 * 60_000 },
      gate: { action: "new_task", reason: "x" },
      features: features("answer", "one_reply"),
    });
    assert.equal(second.reason, "downgrade");
    assert.equal(second.tier, "micro");
    assert.equal(second.lease.tier, "micro");
    assert.equal(second.lease.taskId, "t2");
  });

  it("resets the downgrade streak when the classifier holds", () => {
    const d = run({ lease: lease("high", { lowerStreak: 1 }), gate: { action: "new_task", reason: "x" } });
    assert.equal(d.reason, "hold");
    assert.equal(d.lease.lowerStreak, 0);
  });

  it("blocks a downgrade while the prompt cache is warm", () => {
    const now = 1_000_000_000;
    const d = run({
      now,
      lease: lease("high", { lowerStreak: 5, lastMessageAt: now - 1_000 }),
      gate: { action: "new_task", reason: "x" },
      features: features("answer", "one_reply"),
    });
    assert.equal(d.reason, "downgrade_deferred");
    assert.ok(d.notes.some((note) => note.includes("warm")));
  });

  it("routes freely on a hard boundary", () => {
    const d = run({
      lease: lease("high", { lastMessageAt: 1_000_000_000 }),
      gate: { action: "new_task", reason: "x", hardBoundary: "post_compaction" },
      features: features("answer", "one_reply"),
    });
    assert.equal(d.reason, "new_task");
    assert.equal(d.tier, "micro");
  });

  it("keeps the incumbent model for a new task in the same tier", () => {
    const d = run({
      lease: lease("medium", { route: { provider: "b", modelId: "medium", effort: "medium" } }),
      gate: { action: "new_task", reason: "x" },
      features: features("implement", "multi_step"),
    });
    assert.equal(d.route.provider, "b");
  });

  it("uses switch cost for a same-tier band change unless the boundary is hard", () => {
    const incumbent = { ...lease("low").route, relativeIntelligence: 41 };
    const c = candidates({
      "a/low": { route: incumbent },
      "b/low": {
        route: { provider: "b", modelId: "low", effort: "medium", relativeIntelligence: 46 },
        price: { input: 100, cacheRead: 0.1, cacheWrite: 100 },
      },
    });
    const input = {
      lease: lease("low", { route: incumbent }),
      gate: { action: "new_task", reason: "explicit task boundary" },
      features: features("implement", "short"),
      candidates: c,
      context: { tokens: 100_000, cachedShare: 0.99 },
    };
    const held = run(input);
    assert.equal(held.route.relativeIntelligence, 41);
    assert.match(held.notes.join(" "), /switch gate/);
    assert.equal(run({ ...input, context: { tokens: 100_000, cachedShare: 0 } }).route.relativeIntelligence, 46);
    assert.equal(
      run({ ...input, gate: { ...input.gate, hardBoundary: "manual_reset" } }).route.relativeIntelligence,
      46,
    );
  });

  it("honours a repeated-failure floor", () => {
    const d = run({
      lease: lease("low", { failureFloor: "medium" }),
      gate: { action: "continue", reason: "x" },
      features: features("implement", "short"),
    });
    assert.equal(d.tier, "medium");
  });

  it("keeps a repeated-failure floor binding when the switch gate would hold", () => {
    // With P(medium) = 0.4 and a warm cache, an ordinary upgrade does not pass the switch gate.
    const input = {
      lease: lease("low"),
      gate: { action: "classify", reason: "x" },
      features: features("implement", "short", { distributions: { horizon: { short: 0.6, multi_step: 0.4 } } }),
      context: { tokens: 400_000, cachedShare: 0.99 },
    };
    assert.equal(run(input).reason, "hold");
    const d = run({ ...input, lease: lease("low", { failureFloor: "medium" }) });
    assert.equal(d.reason, "escalate");
    assert.equal(d.tier, "medium");
  });

  it("applies an effort pin on held and continued routes", () => {
    const held = run({ lease: lease("medium"), gate: { action: "continue", reason: "x" }, pin: { effort: "max" } });
    assert.equal(held.route.effort, "max");
    assert.equal(held.lease.route.effort, "max");
    assert.equal(held.tier, "medium");
  });

  it("escalates to a repeated-failure floor even when the classifier is bypassed", () => {
    const d = run({ lease: lease("low", { failureFloor: "medium" }), gate: { action: "continue", reason: "x" } });
    assert.equal(d.reason, "escalate");
    assert.equal(d.tier, "medium");
    assert.equal(d.lease.tier, "medium");
    assert.equal(d.lease.taskId, "t1");
  });

  it("retains the lease and failure floor when an unclassified escalation has only lower candidates", () => {
    const incumbent = lease("medium", { failureFloor: "high" });
    const d = run({
      lease: incumbent,
      gate: { action: "continue", reason: "x" },
      candidates: candidates().filter((c) => c.tier === "low"),
    });
    assert.equal(d.route.modelId, "low");
    assert.equal(d.tier, "low");
    assert.equal(d.lease.tier, "medium");
    assert.equal(d.lease.taskId, incumbent.taskId);
    assert.equal(d.lease.failureFloor, "high");
  });

  it("drops the failure floor across a hard boundary", () => {
    const d = run({
      lease: lease("low", { failureFloor: "high" }),
      gate: { action: "new_task", reason: "x", hardBoundary: "post_compaction" },
      features: features("implement", "short"),
    });
    assert.equal(d.tier, "low");
    assert.equal(d.lease.failureFloor, undefined);
  });

  it("escalates to a manual floor without features, bypasses the switch gate, and drops it on a new task", () => {
    const warm = {
      gate: { action: "classify", reason: "x" },
      features: features("implement", "short", { distributions: { horizon: { short: 0.6, multi_step: 0.4 } } }),
      context: { tokens: 400_000, cachedShare: 0.99 },
    };
    const held = run({ ...warm, lease: lease("low") });
    assert.equal(held.reason, "hold");

    const manual = run({ ...warm, lease: lease("low", { manualFloor: "medium" }) });
    assert.equal(manual.reason, "escalate");
    assert.equal(manual.tier, "medium");
    assert.equal(manual.lease.manualFloor, "medium");
    assert.ok(manual.notes.some((note) => note.includes("manual escalation raised the floor to medium")));

    const continued = run({ lease: manual.lease, gate: { action: "continue", reason: "x" } });
    assert.equal(continued.reason, "hold");
    assert.equal(continued.tier, "medium");

    const unclassified = run({
      lease: lease("low", { manualFloor: "medium" }),
      gate: { action: "continue", reason: "x" },
    });
    assert.equal(unclassified.reason, "escalate");
    assert.equal(unclassified.tier, "medium");
    assert.ok(unclassified.notes.some((note) => note.includes("manual escalation raised the floor to medium")));

    const fresh = run({
      lease: manual.lease,
      gate: { action: "new_task", reason: "x", hardBoundary: "manual_reset" },
      features: features("answer", "one_reply"),
    });
    assert.equal(fresh.tier, "micro");
    assert.equal(fresh.lease.manualFloor, undefined);
  });

  it("reports a lower-tier route as fallback and retains the manual floor for recovery", () => {
    const incumbent = lease("low", { manualFloor: "medium" });
    const gate = { action: "continue", reason: "x" };
    const fallback = run({
      lease: incumbent,
      gate,
      candidates: candidates().filter((c) => c.tier === "micro"),
    });
    assert.equal(fallback.reason, "fallback");
    assert.equal(fallback.tier, "micro");
    assert.equal(fallback.route.modelId, "micro");
    assert.equal(fallback.lease.tier, "low");
    assert.equal(fallback.lease.taskId, incumbent.taskId);
    assert.equal(fallback.lease.manualFloor, "medium");

    const recovered = run({ lease: fallback.lease, gate });
    assert.equal(recovered.reason, "escalate");
    assert.equal(recovered.tier, "medium");
    assert.equal(recovered.lease.taskId, incumbent.taskId);
    assert.equal(recovered.lease.manualFloor, "medium");
  });

  for (const leaseTier of ["micro", "high"]) {
    for (const [selectedTier, reason] of [
      ["low", "fallback"],
      ["medium", "escalate"],
      ["high", "escalate"],
    ]) {
      it(`reports a classified ${leaseTier} lease switching to ${selectedTier} against a medium floor as ${reason}`, () => {
        // A micro lease takes the upgrade path; a high lease serving micro takes the floor recovery path.
        const incumbent = lease(leaseTier, { route: lease("micro").route, manualFloor: "medium", failureFloor: "low" });
        const d = run({
          lease: incumbent,
          gate: { action: "classify", reason: "x" },
          features: features("answer", "one_reply"),
          candidates: candidates().filter((c) => c.tier === "micro" || c.tier === selectedTier),
          context: { tokens: 400_000, cachedShare: 0.99 },
        });
        assert.equal(d.route.modelId, selectedTier);
        assert.equal(d.tier, selectedTier);
        assert.equal(d.lease.tier, leaseTier === "high" ? "high" : selectedTier);
        assert.equal(d.lease.taskId, incumbent.taskId);
        assert.equal(d.lease.manualFloor, "medium");
        assert.equal(d.lease.failureFloor, "low");
        assert.equal(d.reason, reason);
      });
    }
  }

  it("holds a usable incumbent when an unclassified floor target is unavailable", () => {
    const incumbent = lease("medium", {
      route: { provider: "b", modelId: "medium", effort: "medium" },
      manualFloor: "high",
    });
    const d = run({
      lease: incumbent,
      gate: { action: "continue", reason: "x" },
      candidates: candidates({ "a/high": { eligible: false }, "b/high": { eligible: false } }),
    });
    assert.equal(d.reason, "hold");
    assert.equal(d.route.provider, "b");
    assert.equal(d.tier, "medium");
    assert.equal(d.lease.manualFloor, "high");
  });

  it("enforces manualFloor after a lower-tier retry fallback once the floor tier recovers", () => {
    const high = lease("high", { manualFloor: "high" });
    const unavailable = candidates({ "a/high": { eligible: false }, "b/high": { eligible: false } });
    const retry = decideRetry(unavailable, high, high.route, DEFAULT_CONFIG.baseline);
    assert.equal(retry.route.modelId, "medium");
    assert.equal(retry.tier, "high");

    const fallbackLease = { ...high, route: retry.route };

    // While high remains ineligible, both unclassified and classified turns keep the usable medium fallback.
    const stillHeldUnclassified = run({
      lease: fallbackLease,
      gate: { action: "continue", reason: "x" },
      candidates: unavailable,
    });
    assert.equal(stillHeldUnclassified.reason, "hold");
    assert.equal(stillHeldUnclassified.tier, "medium");

    const stillHeldClassified = run({
      lease: fallbackLease,
      gate: { action: "classify", reason: "x" },
      features: features("answer", "one_reply"),
      candidates: unavailable,
    });
    assert.equal(stillHeldClassified.reason, "continue");
    assert.equal(stillHeldClassified.tier, "medium");

    // Once high becomes eligible again, unclassified continuations restore high without a cache gate.
    const warmContext = { tokens: 400_000, cachedShare: 0.99 };
    const recoveredUnclassified = run({
      lease: fallbackLease,
      gate: { action: "continue", reason: "x" },
      context: warmContext,
    });
    assert.equal(recoveredUnclassified.reason, "escalate");
    assert.equal(recoveredUnclassified.tier, "high");
    assert.equal(recoveredUnclassified.route.modelId, "high");

    // Classified turns also bypass the cache gate to restore the manual floor.
    const expensive = candidates({ "a/high": { price: { input: 1000, cacheRead: 1, cacheWrite: 1000 } } });
    const recoveredClassified = run({
      lease: fallbackLease,
      gate: { action: "classify", reason: "x" },
      features: features("answer", "one_reply"),
      candidates: expensive,
      context: warmContext,
    });
    assert.equal(recoveredClassified.reason, "escalate");
    assert.equal(recoveredClassified.tier, "high");
    assert.equal(recoveredClassified.route.modelId, "high");

    // When manualFloor is below lease.tier (e.g. high lease, medium floor, low fallback), restore the floor.
    const lowerFloor = run({
      lease: lease("high", {
        manualFloor: "medium",
        route: { provider: "a", modelId: "low", effort: "medium" },
      }),
      gate: { action: "classify", reason: "x" },
      features: features("answer", "one_reply"),
      candidates: unavailable,
      context: warmContext,
    });
    assert.equal(lowerFloor.reason, "escalate");
    assert.equal(lowerFloor.tier, "medium");
    assert.equal(lowerFloor.lease.tier, "high");
  });

  it("uses the higher of manualFloor and failureFloor and credits manual on ties", () => {
    const manualHigher = run({
      lease: lease("low", { manualFloor: "high", failureFloor: "medium" }),
      gate: { action: "continue", reason: "x" },
    });
    assert.equal(manualHigher.tier, "high");
    assert.ok(manualHigher.notes.some((note) => note.includes("manual escalation raised the floor to high")));

    const tie = run({
      lease: lease("low", { manualFloor: "medium", failureFloor: "medium" }),
      gate: { action: "continue", reason: "x" },
    });
    assert.equal(tie.tier, "medium");
    assert.ok(tie.notes.some((note) => note.includes("manual escalation raised the floor to medium")));

    const failureHigher = run({
      lease: lease("low", { manualFloor: "medium", failureFloor: "high" }),
      gate: { action: "continue", reason: "x" },
    });
    assert.equal(failureHigher.tier, "high");
    assert.ok(failureHigher.notes.some((note) => note.includes("repeated failures raised the floor to high")));
  });

  it("records the replacement's own tier when a deferred downgrade cannot keep the incumbent", () => {
    const now = 1_000_000_000;
    const d = run({
      now,
      lease: lease("high", { lastMessageAt: now }),
      gate: { action: "new_task", reason: "x" },
      features: features("answer", "one_reply"),
      candidates: candidates({ "a/high": { eligible: false }, "b/high": { eligible: false } }),
    });
    assert.equal(d.reason, "downgrade_deferred");
    assert.equal(d.tier, "medium");
    assert.equal(d.route.modelId, "medium");
    assert.equal(d.lease.tier, "medium");
    assert.equal(d.lease.taskId, "t2");
  });

  for (const classified of [false, true]) {
    it(`keeps a high lease through a ${classified ? "classified" : "unclassified"} low fallback and follow-up`, () => {
      const high = lease("high");
      const input = {
        lease: high,
        gate: { action: "classify", reason: "x" },
        features: classified ? features("plan", "large") : undefined,
        candidates: candidates().filter((c) => c.tier === "low"),
      };
      const fallback = run(input);
      assert.equal(fallback.reason, "fallback");
      assert.equal(fallback.route.modelId, "low");
      assert.equal(fallback.tier, "low");
      assert.equal(fallback.lease.tier, "high");
      assert.equal(fallback.lease.taskId, high.taskId);
      assert.deepEqual(fallback.lease.route, fallback.route);

      const followUp = run({ ...input, lease: fallback.lease });
      assert.equal(followUp.reason, classified ? "continue" : "hold");
      assert.equal(followUp.tier, "low");
      assert.equal(followUp.lease.tier, "high");
      assert.equal(followUp.lease.taskId, high.taskId);

      if (classified) {
        const recovered = run({
          ...input,
          lease: followUp.lease,
          candidates: candidates(),
          context: { tokens: 10_000, cachedShare: 0 },
        });
        assert.equal(recovered.reason, "escalate");
        assert.equal(recovered.tier, "high");
        assert.equal(recovered.lease.taskId, high.taskId);
      }

      const fresh = run({ ...input, gate: { action: "new_task", reason: "x", hardBoundary: "manual_reset" } });
      assert.equal(fresh.tier, "low");
      assert.equal(fresh.lease.tier, "low");
      assert.equal(fresh.lease.taskId, "t2");
    });
  }

  it("reconsiders a recovered lease tier after a lower retry fallback without bypassing the cache gate", () => {
    const high = lease("high");
    const unavailable = candidates({ "a/high": { eligible: false }, "b/high": { eligible: false } });
    const retry = decideRetry(unavailable, high, high.route, DEFAULT_CONFIG.baseline);
    assert.equal(retry.route.modelId, "medium");
    assert.equal(retry.tier, "high");
    const afterRetry = {
      lease: { ...high, route: retry.route },
      gate: { action: "classify", reason: "x" },
      features: features("plan", "large"),
    };
    assert.equal(run({ ...afterRetry, candidates: unavailable }).route.modelId, "medium");
    assert.equal(run({ ...afterRetry, features: features("answer", "short") }).route.modelId, "medium");

    const recovered = run({ ...afterRetry, context: { tokens: 10_000, cachedShare: 0 } });
    assert.equal(recovered.route.modelId, "high");
    assert.equal(recovered.lease.taskId, high.taskId);
    assert.equal(recovered.reason, "escalate");

    const expensive = candidates({ "a/high": { price: { input: 1000, cacheRead: 1, cacheWrite: 1000 } } });
    const held = run({ ...afterRetry, candidates: expensive, context: { tokens: 200_000, cachedShare: 0.99 } });
    assert.equal(held.route.modelId, "medium");
    assert.equal(held.tier, "medium");
    assert.equal(held.lease.tier, "high");
    assert.match(held.notes.join(" "), /switch gate/);
  });

  it("can recover above the leased tier if the lease's own candidates remain ineligible", () => {
    const unavailable = candidates({
      "a/medium": { eligible: false },
      "b/medium": { eligible: false },
      "a/high": { eligible: false },
      "b/high": { eligible: false },
    });
    const medium = lease("medium");
    const retry = decideRetry(unavailable, medium, medium.route, DEFAULT_CONFIG.baseline);
    assert.equal(retry.route.modelId, "low");
    assert.equal(retry.tier, "medium");
    const recovered = run({
      lease: { ...medium, route: retry.route },
      gate: { action: "classify", reason: "x" },
      features: features("implement", "multi_step"),
      candidates: candidates({ "a/medium": { eligible: false }, "b/medium": { eligible: false } }),
      context: { tokens: 10_000, cachedShare: 0 },
    });
    assert.equal(recovered.reason, "escalate");
    assert.equal(recovered.route.modelId, "high");
    assert.equal(recovered.lease.tier, "high");
  });

  it("falls back within the tier when the current route is ineligible", () => {
    const d = run({
      lease: lease("medium"),
      gate: { action: "continue", reason: "x" },
      features: features("implement", "short"),
      candidates: candidates({ "a/medium": { eligible: false } }),
    });
    assert.equal(d.reason, "fallback");
    assert.equal(d.route.provider, "b");
  });

  it("resists a marginal task switch when reusable cache is significant", () => {
    const d = run({
      lease: lease("high"),
      gate: { action: "classify", reason: "x" },
      features: features("answer", "one_reply", { continuity: "new", confidence: 0.7 }),
      context: { tokens: 100_000, cachedShare: 0.9 },
    });
    assert.equal(d.reason, "continue");
  });
});

describe("candidate ranking", () => {
  it("lets quota tipping reorder within a tier", () => {
    // The first candidate at 0.33 (80 % used) loses to the second at 1 / 2 = 0.5.
    const c = candidates({ "a/medium": { multiplier: 0.33 } });
    assert.equal(pickCandidate(c, "medium")?.route.provider, "b");
  });

  it("moves to the nearest higher tier when a tier is empty", () => {
    const c = candidates({ "a/low": { eligible: false }, "b/low": { eligible: false } });
    assert.equal(pickCandidate(c, "low")?.tier, "medium");
  });

  it("routes direct requests to the cheapest tier", () => {
    assert.equal(decideDirect(candidates(), DEFAULT_CONFIG.baseline).modelId, "micro");
  });

  it("retries on the next candidate and reports exhaustion", () => {
    /** @type {import("./types.ts").RouteRef} */
    const failed = { provider: "a", modelId: "medium", effort: "high" };
    const next = decideRetry(candidates(), lease("medium", { route: failed }), failed, DEFAULT_CONFIG.baseline);
    assert.deepEqual(next, {
      route: { provider: "b", modelId: "medium", effort: "high" },
      tier: "medium",
      exhausted: false,
    });
    const none = decideRetry([], lease("medium"), failed, DEFAULT_CONFIG.baseline);
    assert.equal(none.exhausted, true);
  });

  it("keeps a retry escalation in the lease tier, but never lowers it", () => {
    /** @type {import("./types.ts").RouteRef} */
    const failed = { provider: "a", modelId: "medium", effort: "medium" };
    const up = decideRetry(candidates({ "b/medium": { eligible: false } }), lease("medium"), failed, failed);
    assert.equal(up.route.modelId, "high");
    assert.equal(up.tier, "high");
    const highOnly = candidates({ "a/high": { eligible: false }, "b/high": { eligible: false } });
    const down = decideRetry(highOnly, lease("high", { route: { ...failed, modelId: "high" } }), failed, failed);
    assert.equal(down.route.modelId, "medium");
    assert.equal(down.tier, "high");
  });
});

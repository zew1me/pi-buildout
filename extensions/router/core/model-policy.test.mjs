import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { DEFAULT_CONFIG, mergeConfigLayer } from "./config.ts";
import { decide, decideDirect, decideRetry, pickCandidate } from "./decide.ts";
import { defaultRoutes } from "./model-policy.ts";
import { isForbiddenRoute, TIERS } from "./types.ts";

const pool = TIERS.flatMap((tier) =>
  DEFAULT_CONFIG.tiers[tier].map((route, index) => ({
    route,
    tier,
    index,
    eligible: true,
    multiplier: 1,
    price: { input: 0, cacheRead: 0, cacheWrite: 0 },
  })),
);

/** @param {string} intent @param {string} horizon @param {"low"|"high"} risk @param {any} [pin] */
function run(intent, horizon, risk, pin) {
  const features = /** @type {import("./features.ts").TaskFeatures} */ ({
    intent,
    horizon,
    risk,
    contextShape: "repo_local",
    toolDependence: "light",
    continuity: "new",
    confidence: 1,
    source: "classifier",
  });
  return decide({
    config: DEFAULT_CONFIG,
    now: 0,
    lease: undefined,
    gate: { action: "new_task", reason: "test" },
    features,
    candidates: pool,
    context: { tokens: 0, cachedShare: 0 },
    newTaskId: "t1",
    ...(pin ? { pin } : {}),
  });
}

describe("relative intelligence policy", () => {
  it("keeps all 25 scored pairings, including ties and overlapping tier ranges", () => {
    const unique = new Map(pool.map(({ route }) => [`${route.provider}/${route.modelId}@${route.effort}`, route]));
    const scores = [...unique.values()]
      .map(({ relativeIntelligence }) => relativeIntelligence ?? 0)
      .sort((a, b) => a - b);
    assert.deepEqual(
      scores,
      [10, 18, 19, 27, 29, 30, 32, 34, 34, 36, 38, 40, 41, 43, 43, 46, 47, 51, 52, 55, 56, 57, 60, 62, 65],
    );
    assert.equal([...unique.values()].some(isForbiddenRoute), false);
    assert.deepEqual(
      pool.filter((c) => c.route.relativeIntelligence === 55).map((c) => c.tier),
      ["low", "medium"],
    );
  });

  it("scores hy4, step-5, and qwen4-max only at high effort", () => {
    const ids = ["hy4", "qwen4-max", "step-5"];
    const routes = pool.filter(({ route }) => ids.includes(route.modelId));
    assert.deepEqual([...new Set(routes.map(({ route }) => route.modelId))].sort(), ids);
    assert.deepEqual([...new Set(routes.map(({ route }) => route.effort))], ["high"]);
  });

  it("selects the intended model-effort pair for each score band", () => {
    // These are independent policy expectations, not a score list derived from the configured routes.
    /** @type {Array<[number, string, string, string]>} */
    const expected = [
      [29, "openai-codex", "gpt-6.1-terra", "low"],
      [30, "opencode-go", "mimo-v2.6-pro", "off"],
    ];
    for (const [score, provider, modelId, effort] of expected) {
      const picked = pickCandidate(pool, "micro", [score, score]);
      assert.deepEqual(
        [picked?.route.provider, picked?.route.modelId, picked?.route.effort, picked?.route.relativeIntelligence],
        [provider, modelId, effort, score],
      );
    }
  });

  it("selects from each archetype's own range without overwriting its chosen model's effort", () => {
    assert.deepEqual(
      [
        run("answer", "one_reply", "low"),
        run("research", "short", "low"),
        run("implement", "short", "low"),
        run("implement", "multi_step", "low"),
        run("review", "short", "low"),
        run("plan", "large", "high"),
      ].map((d) => [d.archetype, d.tier, d.route.effort, d.route.relativeIntelligence]),
      [
        ["trivial", "micro", "medium", 18],
        ["quick", "low", "xhigh", 34],
        ["light_edit", "low", "medium", 46],
        // Cost weights: Sol Medium is far cheaper per task than Gemini 4 Argon (51) in the standard band.
        ["standard", "medium", "medium", 52],
        ["review", "medium", "high", 55],
        ["deep", "high", "max", 57],
      ],
    );
    assert.equal(decideDirect(pool, DEFAULT_CONFIG.baseline).relativeIntelligence, 10);
  });

  it("falls back upward when no in-band routes are eligible before considering the direct-only score", () => {
    const eligible = pool.filter((c) => (c.route.relativeIntelligence ?? 0) < 18 || c.tier !== "micro");
    assert.equal(pickCandidate(eligible, "micro", [18, 33])?.route.relativeIntelligence, 34);
    assert.equal(
      pickCandidate(
        eligible.filter((c) => c.tier === "micro"),
        "micro",
        [18, 33],
      )?.route.relativeIntelligence,
      10,
    );
    const first = run("answer", "one_reply", "low");
    const retry = decideRetry(pool, first.lease, first.route, DEFAULT_CONFIG.baseline, [18, 33]);
    assert.equal(retry.route.relativeIntelligence, 19);
    assert.equal(retry.route.effort, "low");
  });

  it("prefers the archetype band for an effort-only pin", () => {
    const pinned = run("answer", "one_reply", "low", { effort: "low" });
    assert.equal(pinned.tier, "micro");
    assert.equal(pinned.route.effort, "low");
    assert.equal(pinned.route.relativeIntelligence, 19);
  });

  it("selects existing variants for pins instead of creating unscored or forbidden combinations", () => {
    const xhigh = run("answer", "one_reply", "low", { tier: "high", effort: "xhigh" });
    assert.equal(xhigh.route.relativeIntelligence, 62);
    assert.equal(xhigh.route.effort, "xhigh");
    const unavailable = run("answer", "one_reply", "low", { tier: "micro", effort: "xhigh" });
    assert.equal(unavailable.route.effort, "low");
    assert.match(unavailable.notes.at(-1) ?? "", /no eligible xhigh/);
    /** @type {import("./types.ts").RouteRef} */
    const terra = { provider: "openai-codex", modelId: "gpt-6.1-terra", effort: "high" };
    const d = decide({
      config: DEFAULT_CONFIG,
      now: 0,
      lease: undefined,
      gate: { action: "new_task", reason: "test" },
      features: undefined,
      candidates: pool.slice(0, 1).map((c) => ({ ...c, tier: "low", route: terra })),
      context: { tokens: 0, cachedShare: 0 },
      newTaskId: "t1",
      pin: { tier: "low", effort: "xhigh" },
    });
    assert.equal(d.route.effort, "high");
  });

  it("validates configured scores, ranges, and all forbidden variants", () => {
    const { config, warnings } = mergeConfigLayer(
      DEFAULT_CONFIG,
      {
        baseline: { provider: "openai", modelId: "gpt-6-astra", effort: "max" },
        tiers: {
          high: [
            { provider: "anthropic", modelId: "claude-fable-5-2", effort: "xhigh" },
            { provider: "p", modelId: "m", effort: "high", relativeIntelligence: -1 },
            { provider: "p", modelId: "m", effort: "low", relativeIntelligence: 25 },
          ],
        },
        archetypes: {
          quick: { tier: "low", effort: "low", intelligenceRange: [30, 40] },
          deep: { tier: "high", effort: "high", intelligenceRange: [70, 60] },
        },
      },
      "test",
    );
    assert.deepEqual(config.baseline, DEFAULT_CONFIG.baseline);
    assert.deepEqual(config.tiers.high, [{ provider: "p", modelId: "m", effort: "low", relativeIntelligence: 25 }]);
    assert.deepEqual(config.archetypes.quick.intelligenceRange, [30, 40]);
    assert.deepEqual(config.archetypes.deep.intelligenceRange, [57, 65]);
    assert.equal(warnings.length, 4);
  });
});

describe("built-in routes against Pi's model catalog", () => {
  it("only pair a model with an effort Pi supports for it", async () => {
    const { getSupportedThinkingLevels } = await import("@earendil-works/pi-ai/compat");
    const data = new URL("providers/data/", import.meta.resolve("@earendil-works/pi-ai/compat"));
    /** @type {Map<string, any>} */
    const catalog = new Map();
    for (const provider of ["openai-codex", "opencode-go", "opencode"]) {
      const apis = JSON.parse(readFileSync(new URL(`${provider}.json`, data), "utf8"));
      for (const models of Object.values(apis)) {
        for (const model of Object.values(models)) catalog.set(`${provider}/${model.id}`, model);
      }
    }
    for (const tier of TIERS) {
      for (const route of defaultRoutes(tier)) {
        const model = catalog.get(`${route.provider}/${route.modelId}`);
        // Models newer than the pinned Pi release are checked once Pi catalogs them.
        if (!model) continue;
        assert.ok(
          getSupportedThinkingLevels(model).includes(route.effort),
          `${route.provider}/${route.modelId}@${route.effort}: Pi supports ${getSupportedThinkingLevels(model).join(", ")}`,
        );
      }
    }
  });
});

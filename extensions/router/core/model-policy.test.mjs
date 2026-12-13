import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { DEFAULT_ARCHETYPE_POLICIES } from "./archetype.ts";
import { DEFAULT_CONFIG, mergeConfigLayer, quotaGroupFor } from "./config.ts";
import { costWeightKey } from "./cost-weights.ts";
import { bandCost, decide, decideDirect, decideRetry, pickCandidate } from "./decide.ts";
import { emptyQuotaState } from "./quota.ts";
import { isForbiddenRoute, sameRoute, TIERS } from "./types.ts";
import { buildCandidates } from "../helpers.ts";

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

/** Weakest to strongest, for "a higher effort never scores lower". */
const EFFORT_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Every distinct built-in route, whichever tiers carry it. */
const routes = [...new Map(pool.map(({ route }) => [costWeightKey(route), route])).values()];
const archetypes = /** @type {Array<keyof typeof DEFAULT_CONFIG.archetypes>} */ (
  Object.keys(DEFAULT_CONFIG.archetypes)
);

/** @param {{ relativeIntelligence?: number }} route @param {readonly [number, number]} range */
const inBand = (route, [min, max]) =>
  (route.relativeIntelligence ?? NaN) >= min && (route.relativeIntelligence ?? NaN) <= max;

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

describe("built-in route table invariants", () => {
  it("has no duplicate or forbidden provider/model/effort routes", () => {
    // The same route may sit in several tiers (overlapping bands) but never twice in one.
    for (const tier of TIERS) {
      const inTier = pool.filter((c) => c.tier === tier).map(({ route }) => costWeightKey(route));
      assert.equal(new Set(inTier).size, inTier.length, `${tier} lists a route twice`);
    }
    assert.deepEqual(routes.filter((route) => isForbiddenRoute(route)).map(costWeightKey), []);
  });

  it("scores every route with a plausible integer and a known effort", () => {
    for (const route of routes) {
      const score = route.relativeIntelligence;
      assert.ok(
        Number.isInteger(score) && (score ?? 0) > 0 && (score ?? 0) <= 100,
        `${costWeightKey(route)}: ${String(score)}`,
      );
      assert.ok(EFFORT_ORDER.includes(route.effort), costWeightKey(route));
    }
  });

  it("never scores a model's higher effort below its lower effort", () => {
    /** @type {Map<string, typeof routes>} */
    const byModel = new Map();
    for (const route of routes) {
      const key = `${route.provider}/${route.modelId}`;
      byModel.set(key, [...(byModel.get(key) ?? []), route]);
    }
    for (const [model, efforts] of byModel) {
      const sorted = [...efforts].sort((a, b) => EFFORT_ORDER.indexOf(a.effort) - EFFORT_ORDER.indexOf(b.effort));
      for (let i = 1; i < sorted.length; i++) {
        assert.ok(
          (sorted[i]?.relativeIntelligence ?? 0) >= (sorted[i - 1]?.relativeIntelligence ?? 0),
          `${model}: ${sorted[i - 1]?.effort} vs ${sorted[i]?.effort}`,
        );
      }
    }
  });

  it("classifies every route's provider as direct or a reseller so ties can prefer the maker's own service", () => {
    for (const tier of TIERS) {
      for (const { provider } of DEFAULT_CONFIG.tiers[tier]) {
        assert.ok(
          ["direct", "reseller"].includes(DEFAULT_CONFIG.providerKinds[provider] ?? ""),
          `${provider} has no kind`,
        );
      }
    }
    assert.equal(DEFAULT_CONFIG.providerKinds["opencode-go"], "reseller");
    assert.equal(DEFAULT_CONFIG.providerKinds["github-copilot"], "reseller");
    for (const provider of ["openai-codex", "claude-bridge", "antigravity"]) {
      assert.equal(DEFAULT_CONFIG.providerKinds[provider], "direct", provider);
    }
    const { config, warnings } = mergeConfigLayer(
      DEFAULT_CONFIG,
      { providerKinds: { "my-proxy": "reseller", "opencode-go": "direct", bad: "cheap" } },
      "test",
    );
    assert.equal(config.providerKinds["my-proxy"], "reseller");
    assert.equal(config.providerKinds["opencode-go"], "direct");
    assert.equal(config.providerKinds.bad, undefined);
    assert.equal(warnings.length, 1);
    assert.equal(DEFAULT_CONFIG.providerKinds["opencode-go"], "reseller");
  });

  it("tags every built candidate with its provider's kind", () => {
    const registry = { find: () => undefined, hasAuth: () => false };
    const options = { now: 0, contextTokens: 0, needsImage: false, goFraction: undefined };
    const candidates = buildCandidates(DEFAULT_CONFIG, registry, emptyQuotaState(), options);
    assert.ok(candidates.length > 0);
    for (const { route, kind } of candidates) assert.equal(kind, DEFAULT_CONFIG.providerKinds[route.provider]);
  });

  it("gives every route's provider a quota group so usage is attributed", () => {
    for (const { provider } of routes) {
      const group = quotaGroupFor(DEFAULT_CONFIG, provider);
      assert.ok(DEFAULT_CONFIG.quotaGroups[group]?.providers.includes(provider), `${provider} has no quota group`);
    }
  });

  it("weights every route inside an archetype band in the newest cost snapshot, and only those", () => {
    for (const archetype of archetypes) {
      const range = DEFAULT_CONFIG.archetypes[archetype].intelligenceRange ?? [0, 0];
      const weights = DEFAULT_CONFIG.costWeights[archetype] ?? {};
      const expected = routes.filter((route) => inBand(route, range)).map(costWeightKey);
      assert.deepEqual(Object.keys(weights).sort(), expected.sort(), `${archetype}: regenerate the snapshot`);
    }
  });

  it("routes every archetype band to at least one candidate in its own tier", () => {
    for (const archetype of archetypes) {
      const { tier, intelligenceRange: range } = DEFAULT_CONFIG.archetypes[archetype];
      assert.ok(
        pool.some((c) => c.tier === tier && range && inBand(c.route, range)),
        `${archetype} has no in-band candidate in ${tier}`,
      );
    }
  });

  it("picks a best-weighted route in each band, and the first one when cost scoring is off", () => {
    for (const archetype of archetypes) {
      const { tier, intelligenceRange: range } = DEFAULT_CONFIG.archetypes[archetype];
      const members = pool.filter((c) => c.tier === tier && range && inBand(c.route, range));
      const cost = bandCost(DEFAULT_CONFIG, archetype);
      const picked = pickCandidate(pool, tier, range, cost);
      const weights = members.map((c) => cost?.weights[costWeightKey(c.route)] ?? 0);
      assert.ok(picked, archetype);
      assert.equal(cost?.weights[costWeightKey(picked.route)], Math.max(...weights), archetype);
      assert.equal(pickCandidate(pool, tier, range)?.index, Math.min(...members.map((c) => c.index)), archetype);
    }
  });

  it("selects only routes of the requested score for a point range", () => {
    for (const score of new Set(pool.filter((c) => c.tier === "micro").map((c) => c.route.relativeIntelligence))) {
      const picked = pickCandidate(pool, "micro", [score ?? 0, score ?? 0]);
      assert.equal(picked?.route.relativeIntelligence, score);
    }
  });
});

describe("relative intelligence policy", () => {
  it("selects from each archetype's own range without overwriting its chosen model's effort", () => {
    const decisions = [
      run("answer", "one_reply", "low"),
      run("research", "short", "low"),
      run("implement", "short", "low"),
      run("implement", "multi_step", "low"),
      run("review", "short", "low"),
      run("plan", "large", "high"),
    ];
    assert.deepEqual(
      decisions.map((d) => d.archetype),
      ["trivial", "quick", "light_edit", "standard", "review", "deep"],
    );
    for (const d of decisions) {
      const policy = DEFAULT_ARCHETYPE_POLICIES[/** @type {keyof typeof DEFAULT_ARCHETYPE_POLICIES} */ (d.archetype)];
      assert.equal(d.tier, policy.tier);
      assert.ok(inBand(d.route, policy.intelligenceRange), `${d.archetype}: ${String(d.route.relativeIntelligence)}`);
      // The dispatched effort is the scored pair's own, not the archetype's default.
      assert.ok(
        pool.some((c) => sameRoute(c.route, d.route) && c.route.relativeIntelligence === d.route.relativeIntelligence),
      );
    }
  });

  it("starts compaction below the trivial band", () => {
    const direct = decideDirect(pool, DEFAULT_CONFIG.baseline);
    assert.ok((direct.relativeIntelligence ?? Infinity) < DEFAULT_ARCHETYPE_POLICIES.trivial.intelligenceRange[0]);
  });

  it("tips away from a provider whose quota is nearly spent", () => {
    for (const [intent, horizon, risk] of /** @type {const} */ ([
      ["answer", "one_reply", "low"],
      ["implement", "short", "low"],
      ["implement", "multi_step", "low"],
      ["review", "short", "low"],
      ["plan", "large", "high"],
    ])) {
      const first = run(intent, horizon, risk);
      const policy = DEFAULT_CONFIG.archetypes[/** @type {keyof typeof DEFAULT_CONFIG.archetypes} */ (first.archetype)];
      const alternative = pool.some(
        (c) =>
          c.tier === policy.tier &&
          c.route.provider !== first.route.provider &&
          inBand(c.route, policy.intelligenceRange ?? [0, 0]),
      );
      assert.ok(alternative, `${first.archetype} has only ${first.route.provider} in band`);
      const tipped = decide({
        config: DEFAULT_CONFIG,
        now: 0,
        lease: undefined,
        gate: { action: "new_task", reason: "test" },
        features: /** @type {any} */ ({
          intent,
          horizon,
          risk,
          contextShape: "repo_local",
          toolDependence: "light",
          continuity: "new",
          confidence: 1,
          source: "classifier",
        }),
        candidates: pool.map((c) => (c.route.provider === first.route.provider ? { ...c, multiplier: 0.01 } : c)),
        context: { tokens: 0, cachedShare: 0 },
        newTaskId: "t1",
      });
      assert.notEqual(tipped.route.provider, first.route.provider, first.archetype);
      assert.ok(inBand(tipped.route, policy.intelligenceRange ?? [0, 0]));
    }
  });

  it("falls back upward when no in-band routes are eligible before considering the direct-only score", () => {
    const [min, max] = DEFAULT_ARCHETYPE_POLICIES.trivial.intelligenceRange;
    const eligible = pool.filter((c) => (c.route.relativeIntelligence ?? 0) < min || c.tier !== "micro");
    const upward = pickCandidate(eligible, "micro", [min, max]);
    assert.ok((upward?.route.relativeIntelligence ?? 0) > max, "falls back above the band, not below it");
    const microOnly = eligible.filter((c) => c.tier === "micro");
    assert.ok((pickCandidate(microOnly, "micro", [min, max])?.route.relativeIntelligence ?? Infinity) < min);
    const first = run("answer", "one_reply", "low");
    const retry = decideRetry(pool, first.lease, first.route, DEFAULT_CONFIG.baseline, [min, max]);
    assert.ok(
      first.route.provider !== retry.route.provider || first.route.modelId !== retry.route.modelId,
      "a retry moves to another model",
    );
    assert.ok(inBand(retry.route, [min, max]));
  });

  it("prefers the archetype band for an effort-only pin", () => {
    const pinned = run("answer", "one_reply", "low", { effort: "low" });
    assert.equal(pinned.tier, "micro");
    assert.equal(pinned.route.effort, "low");
    assert.ok(inBand(pinned.route, DEFAULT_ARCHETYPE_POLICIES.trivial.intelligenceRange));
  });

  it("selects existing variants for pins instead of creating unscored or forbidden combinations", () => {
    const xhigh = run("answer", "one_reply", "low", { tier: "high", effort: "xhigh" });
    assert.equal(xhigh.route.effort, "xhigh");
    assert.equal(typeof xhigh.route.relativeIntelligence, "number");
    assert.equal(isForbiddenRoute(xhigh.route), false);
    const withoutMicroXhigh = pool.filter((c) => !(c.tier === "micro" && c.route.effort === "xhigh"));
    const unavailable = decide({
      config: DEFAULT_CONFIG,
      now: 0,
      lease: undefined,
      gate: { action: "new_task", reason: "test" },
      features: undefined,
      candidates: withoutMicroXhigh,
      context: { tokens: 0, cachedShare: 0 },
      newTaskId: "t1",
      pin: { tier: "micro", effort: "xhigh" },
    });
    assert.notEqual(unavailable.route.effort, "xhigh");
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
    assert.deepEqual(config.archetypes.deep.intelligenceRange, DEFAULT_CONFIG.archetypes.deep.intelligenceRange);
    assert.equal(warnings.length, 4);
  });
  it("routes only mai-code-2-flash on github-copilot at Luna intelligence with a 2% weight edge", () => {
    const copilotRoutes = routes.filter((route) => route.provider === "github-copilot");
    assert.deepEqual(
      copilotRoutes.map((r) => [r.modelId, r.effort, r.relativeIntelligence]),
      [
        ["mai-code-2-flash", "low", 10],
        ["mai-code-2-flash", "medium", 18],
      ],
    );
    const trivialWeights = DEFAULT_CONFIG.costWeights.trivial ?? {};
    assert.equal(trivialWeights["github-copilot/mai-code-2-flash:medium"], 1);
    assert.equal(trivialWeights["openai-codex/gpt-6-luna:medium"], 0.98);
    assert.equal(run("answer", "one_reply", "low").route.provider, "github-copilot");
    assert.equal(run("answer", "one_reply", "low").route.modelId, "mai-code-2-flash");
  });
});

describe("built-in routes against Pi's model catalog", () => {
  // claude-bridge serves Anthropic's models, so Pi's `anthropic` catalog says which efforts they accept.
  // antigravity is not in Pi's catalog, so its efforts follow ~/.pi/agent/antigravity-bridge/models-cache.json instead.
  /** @type {Record<string, string>} */
  const catalogProvider = { "claude-bridge": "anthropic" };
  const catalogProviders = ["openai-codex", "opencode-go", "opencode", "anthropic", "github-copilot"];

  it("only pair a model with an effort Pi supports for it", async () => {
    const { getSupportedThinkingLevels } = await import("@earendil-works/pi-ai/compat");
    const data = new URL("providers/data/", import.meta.resolve("@earendil-works/pi-ai/compat"));
    /** @type {Map<string, any>} */
    const catalog = new Map();
    for (const provider of catalogProviders) {
      const apis = JSON.parse(readFileSync(new URL(`${provider}.json`, data), "utf8"));
      for (const models of Object.values(apis)) {
        for (const model of Object.values(models)) catalog.set(`${provider}/${model.id}`, model);
      }
    }
    /** @type {Set<string>} */
    const checked = new Set();
    for (const route of routes) {
      const provider = catalogProvider[route.provider] ?? route.provider;
      const model = catalog.get(`${provider}/${route.modelId}`);
      // Models newer than the pinned Pi release are checked once Pi catalogs them.
      if (!model) continue;
      checked.add(route.provider);
      assert.ok(
        getSupportedThinkingLevels(model).includes(route.effort),
        `${route.provider}/${route.modelId}@${route.effort}: Pi supports ${getSupportedThinkingLevels(model).join(", ")}`,
      );
    }
    // Guard against the check passing vacuously for a provider whose catalog lookup broke.
    for (const provider of ["openai-codex", "opencode-go", "claude-bridge", "github-copilot"]) {
      assert.ok(checked.has(provider), provider);
    }
  });
});

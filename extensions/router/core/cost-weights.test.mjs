import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { DEFAULT_CONFIG, mergeConfigLayer } from "./config.ts";
import { costWeightKey, loadCostWeights, parseCostWeights } from "./cost-weights.ts";
import { bandCost, pickCandidate } from "./decide.ts";
import { quotaMultiplier } from "./quota.ts";

/** @param {string} modelId @param {number} index @param {number} [multiplier] */
function candidate(modelId, index, multiplier = 1) {
  return {
    route: { provider: "p", modelId, effort: /** @type {const} */ ("high"), relativeIntelligence: 50 },
    tier: /** @type {const} */ ("medium"),
    index,
    eligible: true,
    multiplier,
    price: { input: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

/** @param {any} t @param {Record<string, unknown>} files */
function snapshotDir(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "cost-weights-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
  }
  return pathToFileURL(`${dir}/`);
}

describe("cost weight snapshots", () => {
  it("keeps only known bands and weights in (0, 1]", () => {
    assert.deepEqual(
      parseCostWeights({
        bands: { deep: { a: 1, b: 0.5, c: 0, d: 2, e: "1" }, unknown: { a: 1 }, review: {} },
      }),
      { deep: { a: 1, b: 0.5 } },
    );
    assert.deepEqual(parseCostWeights(null), {});
  });

  it("loads the newest dated snapshot and ignores other files", (t) => {
    const dir = snapshotDir(t, {
      "2026-01-01.json": { bands: { deep: { old: 1 } } },
      "2026-12-05.json": { bands: { deep: { new: 1 } } },
      "notes.json": { bands: { deep: { notes: 1 } } },
    });
    assert.deepEqual(loadCostWeights(dir), { weights: { deep: { new: 1 } }, snapshot: "2026-12-05.json" });
  });

  it("falls back to no weights when the folder is missing or the snapshot is unreadable", (t) => {
    assert.deepEqual(loadCostWeights(new URL("file:///nonexistent-router-cost-weights/")), { weights: {} });
    assert.deepEqual(loadCostWeights(snapshotDir(t, { "2026-12-05.json": "{" })), { weights: {} });
  });

  it("ships a snapshot that weights every default archetype band", () => {
    for (const archetype of Object.keys(DEFAULT_CONFIG.archetypes)) {
      assert.ok(DEFAULT_CONFIG.costWeights[/** @type {keyof typeof DEFAULT_CONFIG.costWeights} */ (archetype)]);
    }
  });
});

/**
 * @param {string} provider @param {"direct" | "reseller" | undefined} kind @param {"micro"|"low"|"medium"|"high"} tier
 * @param {number} index @param {number} [multiplier]
 */
const route = (provider, kind, tier, index, multiplier = 1) => ({
  ...candidate("m", index, multiplier),
  route: { provider, modelId: "m", effort: /** @type {const} */ ("high"), relativeIntelligence: 50 },
  tier,
  ...(kind && { kind }),
});

describe("provider kind tie-break", () => {
  const range = /** @type {const} */ ([40, 60]);
  const weights = { "reseller/m:high": 1, "direct/m:high": 1, "peer/m:high": 1, "unknown/m:high": 1 };
  const cost = { weights, exponent: 0.5 };

  for (const tier of /** @type {const} */ (["micro", "low", "medium", "high"])) {
    it(`prefers a direct provider over a reseller on an exact tie in the ${tier} tier`, () => {
      const candidates = [route("reseller", "reseller", tier, 0), route("direct", "direct", tier, 1)];
      assert.equal(pickCandidate(candidates, tier, range, cost)?.route.provider, "direct");
      // The configured order decides only when kinds match.
      const same = [route("reseller", "reseller", tier, 1), route("peer", "reseller", tier, 0)];
      assert.equal(pickCandidate(same, tier, range, cost)?.route.provider, "peer");
    });
  }

  it("is only a tie-break: a better score or quota multiplier still wins", () => {
    const cheaperReseller = [route("direct", "direct", "medium", 0), route("reseller", "reseller", "medium", 1)];
    const cheaper = { weights: { "direct/m:high": 0.5, "reseller/m:high": 1 }, exponent: 0.5 };
    assert.equal(pickCandidate(cheaperReseller, "medium", range, cheaper)?.route.provider, "reseller");
    const tipped = [route("direct", "direct", "medium", 0, 0.5), route("reseller", "reseller", "medium", 1)];
    assert.equal(pickCandidate(tipped, "medium", range, cost)?.route.provider, "reseller");
  });

  it("ranks an unclassified provider between direct and reseller", () => {
    const candidates = [route("reseller", "reseller", "medium", 0), route("unknown", undefined, "medium", 1)];
    assert.equal(pickCandidate(candidates, "medium", range, cost)?.route.provider, "unknown");
    candidates.push(route("direct", "direct", "medium", 2));
    assert.equal(pickCandidate(candidates, "medium", range, cost)?.route.provider, "direct");
  });
});

describe("band cost scoring", () => {
  const weights = { "p/cheap:high": 1, "p/pricey:high": 0.25 };
  const cost = { weights, exponent: 0.5 };
  const range = /** @type {const} */ ([40, 60]);

  it("ranks by cost weight instead of position inside the band", () => {
    const candidates = [candidate("pricey", 0), candidate("cheap", 1)];
    assert.equal(pickCandidate(candidates, "medium", range)?.route.modelId, "pricey");
    assert.equal(pickCandidate(candidates, "medium", range, cost)?.route.modelId, "cheap");
  });

  it("applies the quota multiplier after the cost weight", () => {
    // 0.25 ** 0.5 = 0.5: the cheap route loses once its multiplier drops below half.
    const tipped = [candidate("pricey", 0), candidate("cheap", 1, 0.45)];
    assert.equal(pickCandidate(tipped, "medium", range, cost)?.route.modelId, "pricey");
    const held = [candidate("pricey", 0), candidate("cheap", 1, 0.55)];
    assert.equal(pickCandidate(held, "medium", range, cost)?.route.modelId, "cheap");
  });

  it("scores unweighted routes by position", () => {
    const candidates = [candidate("custom", 0), candidate("pricey", 1)];
    assert.equal(pickCandidate(candidates, "medium", range, cost)?.route.modelId, "custom");
  });

  it("does not weight an unscored route, whose dispatched effort can change", () => {
    const unscored = {
      ...candidate("cheap", 1),
      route: { provider: "p", modelId: "cheap", effort: /** @type {const} */ ("high") },
    };
    const candidates = [candidate("pricey", 0), unscored];
    assert.equal(pickCandidate(candidates, "medium", range, cost)?.route.modelId, "pricey");
  });

  it("does not apply band weights outside the band", () => {
    const outside = [
      { ...candidate("pricey", 0), route: { ...candidate("pricey", 0).route, relativeIntelligence: 70 } },
      { ...candidate("cheap", 1), route: { ...candidate("cheap", 1).route, relativeIntelligence: 70 } },
    ];
    assert.equal(pickCandidate(outside, "medium", range, cost)?.route.modelId, "pricey");
  });

  it("is configurable and disabled by an exponent of 0", () => {
    const { config, warnings } = mergeConfigLayer(DEFAULT_CONFIG, { costExponent: 0 }, "test");
    assert.deepEqual(warnings, []);
    assert.equal(bandCost(config, "deep"), undefined);
    assert.equal(bandCost(DEFAULT_CONFIG, "baseline"), undefined);
    assert.equal(bandCost(DEFAULT_CONFIG, "deep")?.exponent, DEFAULT_CONFIG.costExponent);
    const invalid = mergeConfigLayer(DEFAULT_CONFIG, { costExponent: -1 }, "test");
    assert.equal(invalid.config.costExponent, DEFAULT_CONFIG.costExponent);
    assert.match(invalid.warnings[0] ?? "", /costExponent >= 0/);
  });

  it("keys weights by provider, model and effort", () => {
    assert.equal(costWeightKey({ provider: "a", modelId: "b", effort: "max" }), "a/b:max");
  });
});

/**
 * The picked route when openai-codex has used `codexUsed` of its quota and every other provider is untouched.
 * @param {"low"|"medium"|"high"} tier
 * @param {keyof typeof DEFAULT_CONFIG.archetypes} archetype
 * @param {number} codexUsed
 */
function pickAt(tier, archetype, codexUsed) {
  const candidates = DEFAULT_CONFIG.tiers[tier].map((route, index) => ({
    route,
    tier,
    index,
    eligible: true,
    multiplier: route.provider === "openai-codex" ? quotaMultiplier(codexUsed) : 1,
    price: { input: 0, cacheRead: 0, cacheWrite: 0 },
  }));
  const policy = DEFAULT_CONFIG.archetypes[archetype];
  return pickCandidate(candidates, tier, policy.intelligenceRange, bandCost(DEFAULT_CONFIG, archetype))?.route;
}

/** Codex use (0-98 %, 0.5 % steps) at which the band's pick first leaves openai-codex, if it does. */
function crossover(
  /** @type {"low"|"medium"|"high"} */ tier,
  /** @type {keyof typeof DEFAULT_CONFIG.archetypes} */ archetype,
) {
  for (let used = 0; used <= 0.98; used += 0.005) {
    if (pickAt(tier, archetype, used)?.provider !== "openai-codex") return used;
  }
  return undefined;
}

describe("openai-codex crossover with the shipped snapshot", () => {
  it("starts every codex-led band on codex and hands it to a cheaper-quota provider for good", () => {
    for (const [tier, archetype] of /** @type {const} */ ([
      ["low", "light_edit"],
      ["medium", "standard"],
      ["medium", "review"],
      ["high", "deep"],
    ])) {
      assert.equal(pickAt(tier, archetype, 0)?.provider, "openai-codex", archetype);
      const used = crossover(tier, archetype);
      assert.ok(used !== undefined && used > 0, `${archetype} never leaves codex`);
      // Once the band has left codex it stays away as codex use rises.
      for (let more = used; more <= 0.98; more += 0.01) {
        assert.notEqual(pickAt(tier, archetype, more)?.provider, "openai-codex", `${archetype} at ${String(more)}`);
      }
    }
  });

  it("hands light_edit over earlier than standard because its cost exponent is lower", () => {
    const lightEdit = crossover("low", "light_edit");
    const standard = crossover("medium", "standard");
    assert.ok((DEFAULT_CONFIG.archetypes.light_edit.costExponent ?? Infinity) < DEFAULT_CONFIG.costExponent);
    assert.ok((lightEdit ?? Infinity) < (standard ?? Infinity));
    // The README's tuning table quotes these crossovers: a handover has to happen well before quota is nearly gone.
    assert.ok((lightEdit ?? Infinity) < 0.5);
    assert.ok((standard ?? Infinity) < 0.75);
  });

  it("lets an archetype override the exponent, and a global 0 still disables it", () => {
    const layered = mergeConfigLayer(
      DEFAULT_CONFIG,
      { archetypes: { deep: { tier: "high", effort: "high", costExponent: 1 } } },
      "test",
    );
    assert.deepEqual(layered.warnings, []);
    assert.equal(bandCost(layered.config, "deep")?.exponent, 1);
    assert.equal(bandCost(layered.config, "light_edit")?.exponent, DEFAULT_CONFIG.archetypes.light_edit.costExponent);
    const kept = mergeConfigLayer(
      DEFAULT_CONFIG,
      { archetypes: { light_edit: { tier: "low", effort: "medium" } } },
      "t",
    );
    assert.equal(bandCost(kept.config, "light_edit")?.exponent, DEFAULT_CONFIG.archetypes.light_edit.costExponent);
    const off = mergeConfigLayer(layered.config, { costExponent: 0 }, "test");
    assert.equal(bandCost(off.config, "deep"), undefined);
    const bad = mergeConfigLayer(
      DEFAULT_CONFIG,
      { archetypes: { deep: { tier: "high", effort: "high", costExponent: -1 } } },
      "t",
    );
    assert.match(bad.warnings[0] ?? "", /costExponent >= 0/);
  });
});

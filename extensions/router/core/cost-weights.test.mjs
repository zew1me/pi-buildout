import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { DEFAULT_CONFIG, mergeConfigLayer } from "./config.ts";
import { costWeightKey, loadCostWeights, parseCostWeights } from "./cost-weights.ts";
import { bandCost, pickCandidate } from "./decide.ts";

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
    assert.equal(bandCost(DEFAULT_CONFIG, "deep")?.exponent, 0.5);
    const invalid = mergeConfigLayer(DEFAULT_CONFIG, { costExponent: -1 }, "test");
    assert.equal(invalid.config.costExponent, 0.5);
    assert.match(invalid.warnings[0] ?? "", /costExponent must be a number >= 0/);
  });

  it("keys weights by provider, model and effort", () => {
    assert.equal(costWeightKey({ provider: "a", modelId: "b", effort: "max" }), "a/b:max");
  });
});

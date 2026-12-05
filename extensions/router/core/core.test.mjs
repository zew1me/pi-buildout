import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { deriveArchetype, probabilityAtLeast } from "./archetype.ts";
import { DEFAULT_CONFIG, loadConfig, mergeConfigLayer, quotaGroupFor } from "./config.ts";
import { classifyFailure, failureSignature } from "./fallback.ts";
import { rulesFeatures } from "./features.ts";
import { boundaryGate, normalizeRouterState } from "./lease.ts";
import { evaluateSwitch } from "./switch-cost.ts";

describe("archetypes", () => {
  it("maps the ordered if-chain", () => {
    assert.equal(deriveArchetype("answer", "one_reply", "low"), "trivial");
    assert.equal(deriveArchetype("implement", "short", "low"), "light_edit");
    assert.equal(deriveArchetype("implement", "multi_step", "low"), "standard");
    assert.equal(deriveArchetype("implement", "short", "high"), "deep");
    assert.equal(deriveArchetype("review", "short", "low"), "review");
    assert.equal(deriveArchetype("plan", "short", "low"), "deep");
    assert.equal(deriveArchetype("answer", "large", "low"), "deep");
  });

  it("treats rules-only features as a point mass", () => {
    const f = rulesFeatures("what does this function return?");
    assert.equal(f.intent, "answer");
    assert.equal(f.horizon, "one_reply");
    assert.equal(probabilityAtLeast(f, "low"), 0);
    assert.equal(probabilityAtLeast(f, "micro"), 1);
  });

  it("recognises common intents without a classifier", () => {
    assert.equal(rulesFeatures("design the caching layer").intent, "plan");
    assert.equal(rulesFeatures("why is this test failing").intent, "diagnose");
    assert.equal(rulesFeatures("refactor the whole codebase").horizon, "large");
  });
});

describe("config", () => {
  it("merges layers and ignores invalid values with warnings", () => {
    const { config, warnings } = mergeConfigLayer(
      DEFAULT_CONFIG,
      {
        mode: "active",
        switchHorizon: -1,
        tiers: { micro: [{ provider: "x", modelId: "y", effort: "low" }, { bad: 1 }] },
      },
      "layer",
    );
    assert.equal(config.mode, "active");
    assert.equal(config.switchHorizon, DEFAULT_CONFIG.switchHorizon);
    assert.deepEqual(config.tiers.micro, [{ provider: "x", modelId: "y", effort: "low" }]);
    assert.deepEqual(config.tiers.high, DEFAULT_CONFIG.tiers.high);
    assert.equal(warnings.length, 2);
  });

  it("defaults native OpenCode Go usage polling to 60 seconds", () => {
    const { config, warnings } = mergeConfigLayer(DEFAULT_CONFIG, {}, "layer");
    assert.equal(config.openCodeUsagePollMs, 60_000);
    assert.deepEqual(warnings, []);
  });

  it("accepts zero to disable Go usage polling and 10000 as the minimum interval", () => {
    for (const openCodeUsagePollMs of [0, 10_000]) {
      const { config, warnings } = mergeConfigLayer(DEFAULT_CONFIG, { openCodeUsagePollMs }, "layer");
      assert.equal(config.openCodeUsagePollMs, openCodeUsagePollMs);
      assert.deepEqual(warnings, []);
    }
  });

  it("warns about an invalid Go usage poll interval and preserves the previous layer", () => {
    const { config: previous } = mergeConfigLayer(DEFAULT_CONFIG, { openCodeUsagePollMs: 15_000 }, "global");
    for (const openCodeUsagePollMs of [-1, 9_999, 10_000.5, "10000", Number.MAX_SAFE_INTEGER + 1]) {
      const { config, warnings } = mergeConfigLayer(previous, { openCodeUsagePollMs }, "project");
      assert.equal(config.openCodeUsagePollMs, 15_000);
      assert.deepEqual(warnings, ["project: openCodeUsagePollMs must be 0 or an integer of at least 10000"]);
    }
  });

  it("applies global < project < environment", () => {
    const dir = mkdtempSync(join(tmpdir(), "router-config-"));
    const globalPath = join(dir, "global.json");
    const projectPath = join(dir, "project.json");
    writeFileSync(globalPath, JSON.stringify({ mode: "active", switchHorizon: 4, warmCacheMs: 1 }));
    writeFileSync(projectPath, JSON.stringify({ switchHorizon: 8 }));
    const { config } = loadConfig({
      globalPath,
      projectPath,
      env: { PI_ROUTER_MODE: "shadow" },
      defaultTelemetryPath: "/tmp/x.jsonl",
    });
    assert.equal(config.mode, "shadow");
    assert.equal(config.switchHorizon, 8);
    assert.equal(config.warmCacheMs, 1);
    assert.equal(config.telemetryPath, "/tmp/x.jsonl");
  });

  it("reports unreadable JSON instead of throwing", () => {
    const dir = mkdtempSync(join(tmpdir(), "router-config-"));
    const globalPath = join(dir, "global.json");
    writeFileSync(globalPath, "{");
    const { config, warnings } = loadConfig({ globalPath, env: {}, defaultTelemetryPath: "" });
    assert.equal(config.mode, "shadow");
    assert.equal(warnings.length, 1);
  });

  it("validates the native Go usage polling interval", () => {
    assert.equal(DEFAULT_CONFIG.openCodeUsagePollMs, 60_000);
    for (const value of [0, 10_000, 18_500]) {
      const { config, warnings } = mergeConfigLayer(DEFAULT_CONFIG, { openCodeUsagePollMs: value }, "valid");
      assert.equal(config.openCodeUsagePollMs, value);
      assert.deepEqual(warnings, []);
    }
    const configured = mergeConfigLayer(DEFAULT_CONFIG, { openCodeUsagePollMs: 12_000 }, "valid").config;
    for (const value of [-1, 9_999, 10_000.5, "10000", null]) {
      const { config, warnings } = mergeConfigLayer(configured, { openCodeUsagePollMs: value }, "invalid");
      assert.equal(config.openCodeUsagePollMs, 12_000);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0] ?? "", /invalid: openCodeUsagePollMs must be 0 or an integer of at least 10000/);
    }
  });

  it("lets a configured quota group claim providers and keeps budgets on invalid values", () => {
    const first = mergeConfigLayer(
      DEFAULT_CONFIG,
      { quotaGroups: { go: { providers: ["opencode-go"], budgets: { week: 100 } } } },
      "a",
    ).config;
    assert.equal(quotaGroupFor(first, "opencode-go"), "go");
    const { config, warnings } = mergeConfigLayer(
      first,
      { quotaGroups: { go: { providers: ["opencode-go"], budgets: { week: "ten", fiveHour: 5 } } } },
      "b",
    );
    assert.deepEqual(config.quotaGroups.go?.budgets, { week: 100, fiveHour: 5 });
    assert.match(warnings[0] ?? "", /b: quotaGroups\.go\.budgets\.week/);
  });

  it("resolves quota groups by provider", () => {
    assert.equal(quotaGroupFor(DEFAULT_CONFIG, "openai"), "openai-api");
    assert.equal(quotaGroupFor(DEFAULT_CONFIG, "unknown"), "unknown");
  });
});

describe("router state", () => {
  it("treats a null lease as no lease", () => {
    assert.deepEqual(normalizeRouterState({ version: 1, lease: null }), { version: 1 });
  });

  it("drops a lease whose route is missing or malformed", () => {
    for (const route of [null, {}, { provider: "openai-codex" }]) {
      assert.deepEqual(normalizeRouterState({ version: 1, lease: { version: 1, taskId: "t", route } }), { version: 1 });
    }
    const lease = { version: 1, taskId: "t", route: { provider: "p", modelId: "m", effort: "low" } };
    assert.deepEqual(normalizeRouterState({ version: 1, lease }), { version: 1, lease });
  });
});

describe("boundary gate", () => {
  /** @type {any} */
  const lease = { intent: "implement" };

  it("treats hard boundaries and missing leases as new tasks", () => {
    assert.equal(boundaryGate(lease, "yes", "post_compaction").action, "new_task");
    assert.equal(boundaryGate(undefined, "yes").action, "new_task");
  });

  it("recognises continuation and discontinuity phrases", () => {
    assert.equal(boundaryGate(lease, "go ahead").action, "continue");
    assert.equal(boundaryGate(lease, "run the tests").action, "continue");
    assert.equal(boundaryGate(lease, "new task: write docs").action, "new_task");
    assert.equal(boundaryGate(/** @type {any} */ ({ intent: "plan" }), "ok now implement it").action, "new_task");
    assert.equal(boundaryGate(lease, "and also handle the empty case").action, "classify");
  });
});

describe("failures", () => {
  it("classifies quota, rate limit, availability and client errors", () => {
    assert.equal(classifyFailure("GoUsageLimitError: weekly limit").kind, "quota");
    assert.equal(classifyFailure("429 Too Many Requests").kind, "rate_limit");
    assert.equal(classifyFailure("503 Service Unavailable").kind, "availability");
    assert.equal(classifyFailure("404 model not found").kind, "client");
    assert.equal(classifyFailure("something odd").kind, "model_error");
    assert.equal(classifyFailure(undefined, 402).groupWide, true);
  });

  it("normalises failure signatures", () => {
    assert.equal(failureSignature("bash", "Error at line 12"), failureSignature("bash", "error at  line 99"));
  });
});

/** @param {string} provider @param {any} [effort] */
function route(provider, effort = "medium") {
  return { provider, modelId: "m", effort };
}

describe("switch cost", () => {
  const cheap = { input: 1, cacheRead: 0.1, cacheWrite: 1.25 };

  it("treats effort-only changes as free only on OpenAI providers", () => {
    const base = { contextTokens: 100_000, cachedShare: 0.9, horizon: 5, motive: /** @type {const} */ ("downgrade") };
    const openai = evaluateSwitch({
      ...base,
      from: { route: route("openai-codex", "high"), price: cheap },
      to: { route: route("openai-codex", "low"), price: cheap },
    });
    assert.equal(openai.reason, "free_effort_change");
    const go = evaluateSwitch({
      ...base,
      from: { route: route("opencode-go", "high"), price: cheap },
      to: { route: route("opencode-go", "low"), price: cheap },
    });
    assert.equal(go.allow, false);
  });

  it("allows a downgrade only when it is cheaper over the horizon", () => {
    const from = { route: route("a"), price: { input: 10, cacheRead: 1, cacheWrite: 12.5 } };
    const to = { route: route("b"), price: cheap };
    const result = evaluateSwitch({
      from,
      to,
      contextTokens: 50_000,
      cachedShare: 0.8,
      horizon: 5,
      motive: "downgrade",
    });
    assert.equal(result.allow, true);
    assert.ok(result.switchUsd < result.stayUsd);
  });
});

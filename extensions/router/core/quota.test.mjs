import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_CONFIG, mergeConfigLayer } from "./config.ts";
import {
  COOLDOWN_CAP_MS,
  activeCooldown,
  applyCooldown,
  backoffMs,
  clearCooldowns,
  cooldownSnapshot,
  emptyQuotaState,
  mergeQuotaStates,
  normalizeQuotaState,
  parseRateLimitUsedFraction,
  parseRetryAfterMs,
  quotaMultiplier,
  recordObservedFraction,
  recordUsage,
  syncedBaseline,
  usedFraction,
} from "./quota.ts";

const HOUR = 3_600_000;
const config = mergeConfigLayer(
  DEFAULT_CONFIG,
  {
    quotaGroups: { "opencode-go": { providers: ["opencode-go"], budgets: { fiveHour: 10, week: 100 } } },
    modelWeights: { "opencode-go/kimi-k3.1-pro": 2 },
  },
  "test",
).config;

describe("usage ledger", () => {
  it("weights requests and takes the fullest window", () => {
    let state = emptyQuotaState();
    for (let i = 0; i < 3; i++) {
      state = recordUsage(state, config, { now: i, provider: "opencode-go", modelId: "kimi-k3.1-pro", tokens: 10 });
    }
    assert.equal(usedFraction(state, config, "opencode-go", 10), 0.6);
    // Five hours later the short window is empty; the weekly one still counts.
    assert.equal(usedFraction(state, config, "opencode-go", 6 * HOUR), 0.06);
  });

  it("reports no signal for groups without budgets or observations", () => {
    assert.equal(usedFraction(emptyQuotaState(), config, "openai-codex", 0), undefined);
  });

  it("prunes records older than a month", () => {
    let state = recordUsage(emptyQuotaState(), config, { now: 0, provider: "opencode-go", modelId: "m", tokens: 1 });
    state = recordUsage(state, config, { now: 31 * 24 * HOUR, provider: "opencode-go", modelId: "m", tokens: 1 });
    assert.equal(state.records.length, 1);
  });

  it("uses a fresh provider observation when it is higher", () => {
    const state = recordObservedFraction(emptyQuotaState(), "openai-api", 0.9, 0);
    assert.equal(usedFraction(state, config, "openai-api", 60_000), 0.9);
    assert.equal(usedFraction(state, config, "openai-api", HOUR), undefined);
  });

  it("decays the multiplier exponentially towards the 0.98 asymptote", () => {
    assert.equal(quotaMultiplier(undefined), 1);
    assert.equal(quotaMultiplier(0), 1);
    assert.ok(Math.abs(quotaMultiplier(0.5) - 0.771) < 0.01);
    assert.ok(Math.abs(quotaMultiplier(0.8) - 0.329) < 0.01);
    assert.ok(quotaMultiplier(0.9) < 0.07);
    assert.ok(quotaMultiplier(0.97) < 1e-9);
    assert.equal(quotaMultiplier(0.98), 0);
    assert.equal(quotaMultiplier(5), 0);
    let previous = 1;
    for (let f = 0.05; f < 0.98; f += 0.05) {
      assert.ok(quotaMultiplier(f) < previous);
      previous = quotaMultiplier(f);
    }
  });

  it("normalizes corrupt persisted state", () => {
    assert.deepEqual(normalizeQuotaState("nope"), emptyQuotaState());
    assert.equal(normalizeQuotaState({ version: 1, records: [{ at: "x" }] }).records.length, 0);
    const cooldowns = {
      ok: { until: 1, streak: 0, reason: "x" },
      bad: { until: 1e20, streak: 0, reason: "x" },
      empty: null,
    };
    assert.deepEqual(Object.keys(normalizeQuotaState({ version: 1, records: [], cooldowns }).cooldowns), ["ok"]);
  });
});

describe("cooldowns", () => {
  it("backs off by 4x and caps at a week", () => {
    assert.equal(backoffMs(0), 60_000);
    assert.equal(backoffMs(1), 240_000);
    assert.equal(backoffMs(20), COOLDOWN_CAP_MS);
    assert.equal(COOLDOWN_CAP_MS, 168 * HOUR);
  });

  it("extends on repeat failures and honours a longer retry-after", () => {
    let state = applyCooldown(emptyQuotaState(), "a/m", { now: 0, reason: "x" });
    assert.equal(state.cooldowns["a/m"]?.until, 60_000);
    state = applyCooldown(state, "a/m", { now: 0, reason: "x" });
    assert.equal(state.cooldowns["a/m"]?.until, 240_000);
    state = applyCooldown(state, "a/m", { now: 0, reason: "x", retryAfterMs: 10 * HOUR });
    assert.equal(state.cooldowns["a/m"]?.until, 10 * HOUR);
  });

  it("never shortens a longer hold already in place", () => {
    let state = applyCooldown(emptyQuotaState(), "k", { now: 0, reason: "quota", retryAfterMs: 10 * HOUR });
    state = applyCooldown(state, "k", { now: 1_000, reason: "x" });
    assert.equal(state.cooldowns.k?.until, 10 * HOUR);
  });

  it("starts client errors further up the ladder", () => {
    const state = applyCooldown(emptyQuotaState(), "k", { now: 0, reason: "x", initialStep: 2 });
    assert.equal(state.cooldowns.k?.until, 16 * 60_000);
  });

  it("applies group holds to every model in the group and clears on success", () => {
    let state = applyCooldown(emptyQuotaState(), "group:opencode-go", { now: 0, reason: "quota" });
    const route = { provider: "opencode-go", modelId: "glm-5.3" };
    assert.ok(activeCooldown(state, config, route, 1));
    assert.equal(activeCooldown(state, config, route, 61_000), undefined);
    state = clearCooldowns(state, config, "opencode-go", "glm-5.3");
    assert.equal(activeCooldown(state, config, route, 1), undefined);
  });
});

describe("header parsing", () => {
  it("reads retry-after in seconds, milliseconds and HTTP dates", () => {
    assert.equal(parseRetryAfterMs({ "Retry-After": "30" }, 0), 30_000);
    assert.equal(parseRetryAfterMs({ "retry-after-ms": "1500" }, 0), 1_500);
    assert.equal(parseRetryAfterMs({ "retry-after": new Date(90_000).toUTCString() }, 0), 90_000);
    assert.equal(parseRetryAfterMs({}, 0), undefined);
  });

  it("derives the used fraction from OpenAI rate-limit headers", () => {
    const headers = {
      "x-ratelimit-limit-requests": "100",
      "x-ratelimit-remaining-requests": "75",
      "x-ratelimit-limit-tokens": "1000",
      "x-ratelimit-remaining-tokens": "100",
    };
    assert.equal(parseRateLimitUsedFraction(headers), 0.9);
    assert.equal(parseRateLimitUsedFraction({}), undefined);
  });
});

/** @param {any} partial */
function state(partial) {
  return { ...emptyQuotaState(), ...partial };
}

describe("shared ledger merge", () => {
  const now = 10 * 86_400_000;
  /** @param {string} id @param {number} at */
  const record = (id, at = now) => ({ id, at, group: "g", key: "p/m", units: 1, tokens: 5 });

  it("unions records by id and drops those older than a month", () => {
    const merged = mergeQuotaStates(
      state({ records: [record("a"), record("b")] }),
      state({ records: [record("b"), record("c", now - 1), record("old", now - 31 * 86_400_000)] }),
      now,
    );
    assert.deepEqual(merged.records.map((r) => r.id).sort(), ["a", "b", "c"]);
  });

  it("keeps the later cooldown and adopts cooldowns this process never saw", () => {
    const ours = { until: now + 1_000, streak: 1, reason: "quota" };
    const theirs = { until: now + 5_000, streak: 2, reason: "quota" };
    const merged = mergeQuotaStates(
      state({ cooldowns: { a: ours, b: theirs } }),
      state({ cooldowns: { a: theirs, b: ours, c: theirs } }),
      now,
    );
    assert.deepEqual(merged.cooldowns, { a: theirs, b: theirs, c: theirs });
  });

  it("keeps a local clear unless the other process set a new cooldown since", () => {
    const old = { until: now + 1_000, streak: 1, reason: "quota" };
    const synced = cooldownSnapshot(state({ cooldowns: { a: old, b: old } }));
    const renewed = { ...old, until: now + 9_000 };
    const merged = mergeQuotaStates(state({}), state({ cooldowns: { a: old, b: renewed } }), now, synced);
    assert.deepEqual(merged.cooldowns, { b: renewed });
  });

  it("drops a cooldown another process cleared, but keeps one renewed here", () => {
    const old = { until: now + 1_000, streak: 1, reason: "quota" };
    const synced = cooldownSnapshot(state({ cooldowns: { a: old, b: old } }));
    const renewed = { ...old, until: now + 9_000 };
    const merged = mergeQuotaStates(state({ cooldowns: { a: old, b: renewed } }), state({}), now, synced);
    assert.deepEqual(merged.cooldowns, { b: renewed });
  });

  it("keeps the newest observation per group", () => {
    const merged = mergeQuotaStates(
      state({ observed: { g: { usedFraction: 0.2, at: 2 }, h: { usedFraction: 0.9, at: 9 } } }),
      state({ observed: { g: { usedFraction: 0.5, at: 5 }, h: { usedFraction: 0.1, at: 1 } } }),
      now,
    );
    assert.deepEqual(merged.observed, { g: { usedFraction: 0.5, at: 5 }, h: { usedFraction: 0.9, at: 9 } });
  });

  it("advances the cooldown baseline only where memory and the file agree", () => {
    const merged = { agreed: 5, local: 7, renewed: 9 };
    const disk = { agreed: 5, cleared: 3, renewed: 8, stale: 4 };
    const previous = { cleared: 3, local: 1, renewed: 8, gone: 2 };
    // agreed: on both sides, so it is in the file. cleared/renewed/local: changed here but not yet written, so
    // the old baseline stays. gone: on neither side any more, so it is dropped.
    assert.deepEqual(syncedBaseline(previous, merged, disk), { agreed: 5, cleared: 3, local: 1, renewed: 8 });
  });

  it("keeps a clear of a cooldown imported by a sync whose write failed", () => {
    const imported = { until: now + 5_000, streak: 1, reason: "quota" };
    const disk = state({ cooldowns: { a: imported } });
    const afterImport = mergeQuotaStates(state({}), disk, now, {});
    // The write fails, so only the keys the file already agrees on advance.
    const synced = syncedBaseline({}, cooldownSnapshot(afterImport), cooldownSnapshot(disk));
    const cleared = { ...afterImport, cooldowns: {} };
    assert.deepEqual(mergeQuotaStates(cleared, disk, now, synced).cooldowns, {});
  });

  it("drops malformed observations so a merge cannot throw on them", () => {
    const good = { usedFraction: 0.4, at: 7 };
    const disk = normalizeQuotaState({
      version: 1,
      records: [],
      observed: { g: good, n: null, s: { usedFraction: 0.5, at: "x" }, f: { usedFraction: Infinity, at: 1 } },
    });
    assert.deepEqual(disk.observed, { g: good });
    assert.deepEqual(mergeQuotaStates(state({}), disk, now).observed, { g: good });
  });

  it("gives records written before ids existed stable, distinct ids", () => {
    const row = { at: 1, group: "g", key: "k", units: 1, tokens: 2 };
    const legacy = { version: 1, records: [row, { ...row }] };
    const once = normalizeQuotaState(legacy).records.map((r) => r.id);
    assert.equal(new Set(once).size, 2);
    assert.deepEqual(
      normalizeQuotaState(legacy).records.map((r) => r.id),
      once,
    );
  });
});

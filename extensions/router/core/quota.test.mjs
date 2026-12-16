import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_CONFIG, mergeConfigLayer } from "./config.ts";
import {
  COOLDOWN_CAP_MS,
  activeCooldown,
  applyCooldown,
  backoffMs,
  clearCooldowns,
  compactUsage,
  emptyQuotaState,
  markProbe,
  nextProbeAt,
  PROBE_BASE_MS,
  parseRateLimitUsedFraction,
  parseRetryAfterMs,
  probeDue,
  quotaMultiplier,
  reconcileGroupHold,
  recordObservedFraction,
  recordUsage,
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

  it("prunes usage older than a month", () => {
    let state = recordUsage(emptyQuotaState(), config, { now: 0, provider: "opencode-go", modelId: "m", tokens: 1 });
    state = recordUsage(state, config, { now: 31 * 24 * HOUR, provider: "opencode-go", modelId: "m", tokens: 1 });
    assert.deepEqual(
      state.usage.map((b) => b.count),
      [1],
    );
  });

  it("buckets per minute, then per hour after six hours, keeping totals", () => {
    let state = emptyQuotaState();
    for (const at of [0, 30_000, 61_000, 2 * HOUR]) {
      state = recordUsage(state, config, { now: at, provider: "opencode-go", modelId: "m", tokens: 10 });
    }
    assert.deepEqual(
      state.usage.map((b) => [b.start, b.span, b.count]),
      [
        [0, 60_000, 2],
        [60_000, 60_000, 1],
        [2 * HOUR, 60_000, 1],
      ],
    );
    const later = compactUsage(state.usage, 9 * HOUR);
    assert.deepEqual(
      later.map((b) => [b.start, b.span, b.count, b.tokens]),
      [
        [0, HOUR, 3, 30],
        [2 * HOUR, HOUR, 1, 10],
      ],
    );
    // An hour bucket overlapping a window counts whole.
    assert.equal(usedFraction({ ...state, usage: later }, config, "opencode-go", 9 * HOUR), 0.04);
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
    state = applyCooldown(state, "a/m", { now: 60_000, reason: "x" });
    assert.equal(state.cooldowns["a/m"]?.until, 300_000);
    state = applyCooldown(state, "a/m", { now: 120_000, reason: "x", retryAfterMs: 10 * HOUR });
    assert.equal(state.cooldowns["a/m"]?.until, 120_000 + 10 * HOUR);
  });

  it("keeps burst failures on the same step without extending the hold", () => {
    let state = applyCooldown(emptyQuotaState(), "k", { now: 0, reason: "quota" });
    for (let now = 1_000; now <= 5_000; now += 1_000) {
      state = applyCooldown(state, "k", { now, reason: "rate_limit" });
    }
    assert.equal(state.cooldowns.k?.streak, 0);
    assert.equal(state.cooldowns.k?.until, 60_000);
    assert.equal(state.cooldowns.k?.reason, "rate_limit");
    assert.equal(state.cooldowns.k?.failedAt, 5_000);
    state = applyCooldown(state, "k", { now: 6_000, reason: "quota", retryAfterMs: HOUR });
    assert.equal(state.cooldowns.k?.streak, 0);
    assert.equal(state.cooldowns.k?.until, HOUR + 6_000);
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

describe("group hold probes", () => {
  const route = { provider: "opencode-go", modelId: "glm-5.3" };
  const key = "group:opencode-go";
  const held = () => applyCooldown(emptyQuotaState(), key, { now: 0, reason: "quota", retryAfterMs: 72 * HOUR });
  /** @param {import("./quota.ts").QuotaState} state */
  const hold = (state) => {
    const cooldown = state.cooldowns[key];
    assert.ok(cooldown);
    return cooldown;
  };

  it("records when a hold began and keeps it while the hold is extended", () => {
    let state = held();
    assert.equal(state.cooldowns[key]?.since, 0);
    state = applyCooldown(state, key, { now: HOUR, reason: "quota" });
    assert.equal(state.cooldowns[key]?.since, 0);
    // An expired hold starts afresh.
    state = applyCooldown(state, key, { now: 100 * HOUR, reason: "quota" });
    assert.equal(state.cooldowns[key]?.since, 100 * HOUR);
  });

  it("lets one request through once the hold has lasted a probe interval", () => {
    const state = held();
    assert.ok(activeCooldown(state, config, route, PROBE_BASE_MS - 1, true));
    assert.equal(activeCooldown(state, config, route, PROBE_BASE_MS, true), undefined);
    // Callers that cannot attribute the response never probe.
    assert.ok(activeCooldown(state, config, route, PROBE_BASE_MS, false));
  });

  it("never probes past a model's own hold", () => {
    const state = applyCooldown(held(), "opencode-go/glm-5.3", { now: PROBE_BASE_MS, reason: "x" });
    assert.ok(activeCooldown(state, config, route, PROBE_BASE_MS, true));
  });

  it("doubles the interval after each probe, up to four hours, and keeps it through a failed probe", () => {
    let state = markProbe(held(), key, PROBE_BASE_MS);
    assert.equal(probeDue(hold(state), PROBE_BASE_MS + 1), false);
    // The probe failed: the hold is re-applied, its probe count kept.
    state = applyCooldown(state, key, { now: PROBE_BASE_MS + 1_000, reason: "quota" });
    assert.equal(state.cooldowns[key]?.probes, 1);
    assert.equal(nextProbeAt(hold(state)), PROBE_BASE_MS + 2 * PROBE_BASE_MS);
    for (let probe = 0; probe < 10; probe++) state = markProbe(state, key, 0);
    assert.equal(nextProbeAt(hold(state)), 4 * HOUR);
  });

  it("treats a hold with no recorded start as due a probe", () => {
    const state = { ...emptyQuotaState(), cooldowns: { [key]: { until: 72 * HOUR, streak: 6, reason: "quota" } } };
    assert.equal(probeDue(hold(state), 1), true);
  });

  it("does not grow the streak past the step that reaches the cap", () => {
    let state = held();
    for (let failure = 1; failure <= 20; failure++) {
      state = applyCooldown(state, key, { now: failure * HOUR, reason: "quota" });
    }
    assert.equal(state.cooldowns[key]?.streak, 7);
    assert.equal(backoffMs(7), COOLDOWN_CAP_MS);
  });
});

describe("meter reconciliation", () => {
  const key = "group:openai-codex";
  const since = 10 * HOUR;
  const state = {
    ...emptyQuotaState(),
    cooldowns: { [key]: { until: since + 72 * HOUR, streak: 4, reason: "quota", since } },
  };
  const now = since + HOUR;

  it("clears a hold when a reading taken after it began shows room", () => {
    const steps = reconcileGroupHold(state, key, { fraction: 0.4, requestedAt: now - 1 }, now);
    assert.equal(steps.length, 1);
    assert.equal(steps[0]?.cooldowns[key], undefined);
  });

  it("keeps a hold that a reading sent before it began says has room", () => {
    assert.deepEqual(reconcileGroupHold(state, key, { fraction: 0.4, requestedAt: since }, now), []);
  });

  it("clears a hold with no recorded start on any reading with room", () => {
    const legacy = { ...state, cooldowns: { [key]: { until: since + 72 * HOUR, streak: 6, reason: "quota" } } };
    assert.equal(reconcileGroupHold(legacy, key, { fraction: 0, requestedAt: 0 }, now)[0]?.cooldowns[key], undefined);
  });

  it("lengthens a hold to when the exhausted windows reset", () => {
    const until = since + 100 * HOUR;
    const steps = reconcileGroupHold(state, key, { fraction: 1, requestedAt: now, exhaustedUntil: until }, now);
    assert.equal(steps.length, 1);
    assert.deepEqual(steps[0]?.cooldowns[key], { ...state.cooldowns[key], until });
  });

  it("shortens a hold with a clear, then the shorter hold", () => {
    const until = now + 2 * HOUR;
    const steps = reconcileGroupHold(state, key, { fraction: 1, requestedAt: now, exhaustedUntil: until }, now);
    assert.equal(steps.length, 2);
    assert.equal(steps[0]?.cooldowns[key], undefined);
    assert.equal(steps[1]?.cooldowns[key]?.until, until);
    assert.equal(steps[1]?.cooldowns[key]?.streak, 4);
  });

  it("ignores an exhausted reading sent before the hold began, so it cannot shorten it", () => {
    const sample = { fraction: 1, requestedAt: since - 1, exhaustedUntil: now + HOUR };
    assert.deepEqual(reconcileGroupHold(state, key, sample, now), []);
  });

  it("ignores a reading sent before a failed probe re-applied the hold, and takes the next one", () => {
    let probed = markProbe(state, key, since + 30 * 60_000);
    const failed = since + 31 * 60_000;
    probed = applyCooldown(probed, key, { now: failed, reason: "quota" });
    assert.equal(probed.cooldowns[key]?.since, since);
    assert.deepEqual(reconcileGroupHold(probed, key, { fraction: 0.2, requestedAt: failed - 1 }, failed + 1), []);
    const fresh = reconcileGroupHold(probed, key, { fraction: 0.2, requestedAt: failed + 1 }, failed + 2);
    assert.equal(fresh[0]?.cooldowns[key], undefined);
  });

  it("leaves things alone with no hold in force or no reset to move to", () => {
    assert.deepEqual(reconcileGroupHold(emptyQuotaState(), key, { fraction: 0, requestedAt: now }, now), []);
    assert.deepEqual(reconcileGroupHold(state, key, { fraction: 0.4, requestedAt: now }, since + 73 * HOUR), []);
    assert.deepEqual(reconcileGroupHold(state, key, { fraction: 1, requestedAt: now }, now), []);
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

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CLAUDE_BRIDGE_PROVIDER,
  ClaudeBridgeUsage,
  isNativeClaudeBridgeModel,
  parseClaudeBridgeRateLimitHeaders,
} from "./claude-bridge-usage.ts";
import { DEFAULT_CONFIG } from "./core/config.ts";
import {
  applyCooldown,
  emptyQuotaState,
  groupCooldownKey,
  reconcileGroupHold,
  recordObservedFraction,
  recordUsage,
  usedFraction,
} from "./core/quota.ts";

const NOW = Date.parse("2026-12-14T10:00:00Z");
const NOW_SEC = Math.floor(NOW / 1_000);

test("recognizes native claude-bridge models and rejects custom endpoints or other providers", () => {
  assert.equal(
    isNativeClaudeBridgeModel({
      provider: CLAUDE_BRIDGE_PROVIDER,
      api: "claude-bridge",
      baseUrl: "claude-bridge",
    }),
    true,
  );
  assert.equal(isNativeClaudeBridgeModel({ provider: CLAUDE_BRIDGE_PROVIDER }), true);
  assert.equal(
    isNativeClaudeBridgeModel({
      provider: CLAUDE_BRIDGE_PROVIDER,
      api: "claude-bridge",
      baseUrl: "https://proxy.example.com",
    }),
    false,
  );
  assert.equal(
    isNativeClaudeBridgeModel({
      provider: CLAUDE_BRIDGE_PROVIDER,
      api: "anthropic-messages",
      baseUrl: "claude-bridge",
    }),
    false,
  );
  assert.equal(isNativeClaudeBridgeModel({ provider: "anthropic" }), false);
  assert.equal(isNativeClaudeBridgeModel(undefined), false);
});

test("parses allowlisted unified headers, picks max fraction, earliest reset, and latest full reset", () => {
  const fiveHourResetSec = NOW_SEC + 3_600;
  const sevenDayResetSec = NOW_SEC + 86_400;
  const parsed = parseClaudeBridgeRateLimitHeaders(
    {
      "Anthropic-Ratelimit-Unified-Status": "allowed_warning",
      "Anthropic-Ratelimit-Unified-Representative-Claim": "seven_day",
      "Anthropic-Ratelimit-Unified-5h-Utilization": "0.42",
      "Anthropic-Ratelimit-Unified-5h-Reset": String(fiveHourResetSec),
      "Anthropic-Ratelimit-Unified-7d-Utilization": "0.99",
      "Anthropic-Ratelimit-Unified-7d-Reset": String(sevenDayResetSec),
      "Anthropic-Ratelimit-Unified-7d_oi-Utilization": "0.15",
    },
    NOW,
  );
  assert.deepEqual(parsed, {
    fraction: 0.99,
    rejected: false,
    resetAt: fiveHourResetSec * 1_000,
    exhaustedUntil: sevenDayResetSec * 1_000,
  });
  assert.deepEqual(Object.keys(parsed).sort(), ["exhaustedUntil", "fraction", "rejected", "resetAt"]);
});

test("falls back to top-level reset for matching claim and clamps utilization above 1", () => {
  const resetSec = NOW_SEC + 1_800;
  const parsed = parseClaudeBridgeRateLimitHeaders(
    {
      "anthropic-ratelimit-unified-status": "allowed",
      "anthropic-ratelimit-unified-representative-claim": "five_hour",
      "anthropic-ratelimit-unified-reset": String(resetSec),
      "anthropic-ratelimit-unified-5h-utilization": "1.12",
    },
    NOW,
  );
  assert.deepEqual(parsed, {
    fraction: 1,
    rejected: false,
    resetAt: resetSec * 1_000,
    exhaustedUntil: resetSec * 1_000,
  });
});

test("ignores overage headers when subscription status is allowed, and marks rejected status as full", () => {
  const overageOnly = parseClaudeBridgeRateLimitHeaders(
    {
      "anthropic-ratelimit-unified-status": "allowed",
      "anthropic-ratelimit-unified-overage-status": "rejected",
      "anthropic-ratelimit-unified-overage-utilization": "1",
      "anthropic-ratelimit-unified-overage-reset": String(NOW_SEC + 7_200),
      "anthropic-ratelimit-unified-5h-utilization": "0.25",
    },
    NOW,
  );
  assert.deepEqual(overageOnly, { fraction: 0.25, rejected: false });

  const noPlanWindows = parseClaudeBridgeRateLimitHeaders(
    {
      "anthropic-ratelimit-unified-status": "allowed",
      "anthropic-ratelimit-unified-overage-status": "rejected",
      "anthropic-ratelimit-unified-overage-utilization": "1",
    },
    NOW,
  );
  assert.equal(noPlanWindows, undefined);

  const rejectedHeaders = {
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-overage-status": "allowed",
    "anthropic-ratelimit-unified-representative-claim": "five_hour",
    "anthropic-ratelimit-unified-reset": String(NOW_SEC + 3_600),
  };
  assert.deepEqual(parseClaudeBridgeRateLimitHeaders(rejectedHeaders, NOW), {
    fraction: 1,
    rejected: true,
    resetAt: (NOW_SEC + 3_600) * 1_000,
    exhaustedUntil: (NOW_SEC + 3_600) * 1_000,
  });
});

test("holds a rejected plan window until its own reset, not the sooner reset of another window", () => {
  const fiveHourReset = NOW_SEC + 7_200;
  const weeklyReset = NOW_SEC + 3 * 86_400;
  // The weekly window was rejected but its utilization was not reported; only the 5-hour window (60 %) is.
  const weekly = parseClaudeBridgeRateLimitHeaders(
    {
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-representative-claim": "seven_day",
      "anthropic-ratelimit-unified-reset": String(weeklyReset),
      "anthropic-ratelimit-unified-5h-utilization": "0.6",
      "anthropic-ratelimit-unified-5h-reset": String(fiveHourReset),
    },
    NOW,
  );
  assert.deepEqual(weekly, {
    fraction: 1,
    rejected: true,
    // The reading is only good until the earliest window moves, but the hold must outlast the exhausted one.
    resetAt: fiveHourReset * 1_000,
    exhaustedUntil: weeklyReset * 1_000,
  });

  // Extra Usage is not a plan window: its far-off reset must not become the hold's end.
  const overage = parseClaudeBridgeRateLimitHeaders(
    {
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-representative-claim": "overage",
      "anthropic-ratelimit-unified-reset": String(NOW_SEC + 20 * 86_400),
      "anthropic-ratelimit-unified-5h-utilization": "0.6",
      "anthropic-ratelimit-unified-5h-reset": String(fiveHourReset),
    },
    NOW,
  );
  // Neither Extra Usage's reset nor the healthy 5-hour window's is when the rejection ends: there is none to hold until.
  assert.equal(overage?.exhaustedUntil, undefined);
});

test("expires a reading at the earliest reset, counting a named plan window whose utilization was not reported", () => {
  const soon = NOW_SEC + 1_200;
  const weekly = NOW_SEC + 3 * 86_400;
  const headers = {
    "anthropic-ratelimit-unified-status": "allowed_warning",
    "anthropic-ratelimit-unified-7d-utilization": "0.5",
    "anthropic-ratelimit-unified-7d-reset": String(weekly),
    "anthropic-ratelimit-unified-reset": String(soon),
  };
  // The event is about the 5-hour window, which resets first but has no utilization header of its own.
  const plan = parseClaudeBridgeRateLimitHeaders(
    { ...headers, "anthropic-ratelimit-unified-representative-claim": "five_hour" },
    NOW,
  );
  assert.equal(plan?.resetAt, soon * 1_000);
  // Extra Usage's reset is not the plan's: it neither shortens nor replaces the plan windows' resets.
  const overage = parseClaudeBridgeRateLimitHeaders(
    { ...headers, "anthropic-ratelimit-unified-representative-claim": "overage" },
    NOW,
  );
  assert.equal(overage?.resetAt, weekly * 1_000);
});

test("never ends a hold at Extra Usage's reset, which says nothing about the plan", () => {
  const monthEnd = NOW_SEC + 20 * 86_400;
  // Extra Usage rejected and no plan window reported a reset: the plan's own reset is unknown, so there is no end to
  // hold the group until. The reading still expires at the event's reset.
  const unknown = parseClaudeBridgeRateLimitHeaders(
    {
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-representative-claim": "overage",
      "anthropic-ratelimit-unified-reset": String(monthEnd),
    },
    NOW,
  );
  assert.deepEqual(unknown, { fraction: 1, rejected: true, resetAt: monthEnd * 1_000 });
  // An event with no representative claim at all cannot say whose reset it carries either.
  const unclaimed = parseClaudeBridgeRateLimitHeaders(
    {
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-reset": String(monthEnd),
    },
    NOW,
  );
  assert.equal(unclaimed?.exhaustedUntil, undefined);
});

test("ignores a rejection whose window has already reset, or whose reset cannot be read", () => {
  const rejected = {
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-representative-claim": "five_hour",
  };
  const expired = String(NOW_SEC - 5);
  // The bridge can hold an event until the next provider call, so a rejection can arrive after its window renewed.
  // Caching it would exclude the route for the whole TTL.
  assert.equal(
    parseClaudeBridgeRateLimitHeaders({ ...rejected, "anthropic-ratelimit-unified-reset": expired }, NOW),
    undefined,
  );
  // A healthy second window must not turn the expired rejection into a hold lasting until that window's reset.
  assert.equal(
    parseClaudeBridgeRateLimitHeaders(
      {
        ...rejected,
        "anthropic-ratelimit-unified-reset": expired,
        "anthropic-ratelimit-unified-7d-utilization": "0.3",
        "anthropic-ratelimit-unified-7d-reset": String(NOW_SEC + 3 * 86_400),
      },
      NOW,
    ),
    undefined,
  );
  assert.equal(
    parseClaudeBridgeRateLimitHeaders({ ...rejected, "anthropic-ratelimit-unified-reset": "soon" }, NOW),
    undefined,
  );
  // A rejection that is still in force, or an expired reset on an allowed event, is read as before.
  const live = parseClaudeBridgeRateLimitHeaders(
    { ...rejected, "anthropic-ratelimit-unified-reset": String(NOW_SEC + 600) },
    NOW,
  );
  assert.equal(live?.fraction, 1);
  const allowed = parseClaudeBridgeRateLimitHeaders(
    {
      "anthropic-ratelimit-unified-status": "allowed",
      "anthropic-ratelimit-unified-representative-claim": "five_hour",
      "anthropic-ratelimit-unified-reset": expired,
      "anthropic-ratelimit-unified-7d-utilization": "0.3",
    },
    NOW,
  );
  assert.equal(allowed?.fraction, 0.3);
});

test("ignores any rejection whose reset has passed, and never holds a rejection until a healthy window's reset", () => {
  const expired = String(NOW_SEC - 5);
  const healthy = {
    "anthropic-ratelimit-unified-7d-utilization": "0.3",
    "anthropic-ratelimit-unified-7d-reset": String(NOW_SEC + 3 * 86_400),
  };
  // Whatever window the event is about, a reset that has passed or cannot be read makes the rejection stale.
  for (const claim of ["overage", undefined]) {
    const headers = {
      "anthropic-ratelimit-unified-status": "rejected",
      ...(claim && { "anthropic-ratelimit-unified-representative-claim": claim }),
      ...healthy,
    };
    assert.equal(
      parseClaudeBridgeRateLimitHeaders({ ...headers, "anthropic-ratelimit-unified-reset": expired }, NOW),
      undefined,
      `${claim ?? "unclaimed"}, expired reset`,
    );
    assert.equal(
      parseClaudeBridgeRateLimitHeaders({ ...headers, "anthropic-ratelimit-unified-reset": "soon" }, NOW),
      undefined,
      `${claim ?? "unclaimed"}, unreadable reset`,
    );
  }
  // The rejected window's own reset is unknown (no top-level reset): the healthy 7-day window's reset is not its end.
  const unknownEnd = parseClaudeBridgeRateLimitHeaders(
    {
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-representative-claim": "five_hour",
      ...healthy,
    },
    NOW,
  );
  assert.equal(unknownEnd?.fraction, 1);
  assert.equal(unknownEnd?.exhaustedUntil, undefined);
});

test("expires a rejection at its own reset even when that reset is not a plan window's", () => {
  const soon = NOW_SEC + 120;
  const weekly = NOW_SEC + 3 * 86_400;
  const healthy = {
    "anthropic-ratelimit-unified-7d-utilization": "0.3",
    "anthropic-ratelimit-unified-7d-reset": String(weekly),
  };
  // The event's reset ends the rejection (and, as a stale reading, it counts for nothing after it) whichever window it
  // names; it ends no hold, since it may be Extra Usage's.
  for (const claim of ["overage", undefined]) {
    const headers = {
      "anthropic-ratelimit-unified-status": "rejected",
      ...(claim && { "anthropic-ratelimit-unified-representative-claim": claim }),
      "anthropic-ratelimit-unified-reset": String(soon),
      ...healthy,
    };
    const parsed = parseClaudeBridgeRateLimitHeaders(headers, NOW);
    assert.equal(parsed?.resetAt, soon * 1_000, claim ?? "unclaimed");
    assert.equal(parsed?.exhaustedUntil, undefined, claim ?? "unclaimed");
    let clock = NOW;
    const usage = new ClaudeBridgeUsage({ now: () => clock });
    usage.recordHeaders(headers);
    assert.equal(usage.fraction(), 1);
    clock = soon * 1_000 + 1;
    assert.equal(usage.fraction(), undefined, `${claim ?? "unclaimed"}: still cached after its own reset`);
  }
  // A reading that is not a rejection keeps expiring with the plan windows: an Extra Usage reset says nothing about them.
  const allowed = parseClaudeBridgeRateLimitHeaders(
    {
      "anthropic-ratelimit-unified-status": "allowed_warning",
      "anthropic-ratelimit-unified-representative-claim": "overage",
      "anthropic-ratelimit-unified-reset": String(soon),
      ...healthy,
    },
    NOW,
  );
  assert.equal(allowed?.resetAt, weekly * 1_000);
});

test("rejects malformed allowlisted headers and ignores expired windows", () => {
  assert.equal(
    parseClaudeBridgeRateLimitHeaders(
      {
        "anthropic-ratelimit-unified-status": "allowed",
        "anthropic-ratelimit-unified-5h-utilization": "bad",
        "anthropic-ratelimit-unified-7d-utilization": "0.5",
      },
      NOW,
    ),
    undefined,
  );
  assert.equal(
    parseClaudeBridgeRateLimitHeaders(
      {
        "anthropic-ratelimit-unified-status": "allowed",
        "anthropic-ratelimit-unified-5h-utilization": "-0.1",
      },
      NOW,
    ),
    undefined,
  );
  assert.equal(
    parseClaudeBridgeRateLimitHeaders(
      {
        "anthropic-ratelimit-unified-status": "allowed",
        "anthropic-ratelimit-unified-5h-utilization": "0.5",
        "anthropic-ratelimit-unified-5h-reset": "not-a-timestamp",
      },
      NOW,
    ),
    undefined,
  );
  assert.equal(
    parseClaudeBridgeRateLimitHeaders(
      {
        "anthropic-ratelimit-unified-status": "allowed",
        "anthropic-ratelimit-unified-5h-utilization": "0.5",
        "anthropic-ratelimit-unified-5h-reset": String(NOW_SEC - 10),
      },
      NOW,
    ),
    undefined,
  );
});

test("caches accepted readings, honors TTL and reset expiration, and accepts legitimate decreases", () => {
  let now = NOW;
  /** @type {any[]} */
  const samples = [];
  const usage = new ClaudeBridgeUsage({
    now: () => now,
    ttlMs: 10 * 60_000,
    onSample: (sample) => samples.push(sample),
  });

  const first = usage.recordHeaders({
    "anthropic-ratelimit-unified-status": "allowed_warning",
    "anthropic-ratelimit-unified-5h-utilization": "0.85",
    "anthropic-ratelimit-unified-5h-reset": String(NOW_SEC + 300),
  });
  assert.deepEqual(first, {
    fraction: 0.85,
    rejected: false,
    resetAt: (NOW_SEC + 300) * 1_000,
    requestedAt: NOW,
  });
  assert.equal(usage.fraction(), 0.85);
  assert.equal(samples.length, 1);

  // Unrelated headers do not emit or discard the cached reading.
  assert.equal(usage.recordHeaders({ "content-type": "application/json" }), undefined);
  assert.equal(usage.fraction(), 0.85);
  assert.equal(samples.length, 1);

  // Lower readings (e.g. account switch or reset grant) are accepted immediately.
  now += 60_000;
  usage.recordHeaders({
    "anthropic-ratelimit-unified-status": "allowed",
    "anthropic-ratelimit-unified-5h-utilization": "0.20",
    "anthropic-ratelimit-unified-5h-reset": String(NOW_SEC + 300),
  });
  assert.equal(usage.fraction(), 0.2);
  assert.equal(samples.length, 2);

  // Expires at the window reset (sooner than the 10-minute TTL).
  now = (NOW_SEC + 300) * 1_000;
  assert.equal(usage.fraction(), undefined);
  assert.equal(usage.sample(), undefined);

  // Reading without reset expires after ttlMs, and stop() clears immediately.
  usage.recordHeaders({
    "anthropic-ratelimit-unified-status": "allowed",
    "anthropic-ratelimit-unified-5h-utilization": "0.40",
  });
  assert.equal(usage.fraction(), 0.4);
  now += 10 * 60_000;
  assert.equal(usage.fraction(), undefined);

  usage.recordHeaders({
    "anthropic-ratelimit-unified-status": "allowed",
    "anthropic-ratelimit-unified-5h-utilization": "0.30",
  });
  assert.equal(usage.fraction(), 0.3);
  usage.stop();
  assert.equal(usage.fraction(), undefined);
});

test("integrates with core quota usedFraction and reconcileGroupHold", () => {
  let now = NOW;
  const config = {
    ...DEFAULT_CONFIG,
    quotaGroups: { "claude-bridge": { providers: ["claude-bridge"], budgets: { fiveHour: 1 } } },
  };
  let state = recordUsage(emptyQuotaState(), config, {
    now,
    provider: "claude-bridge",
    modelId: "claude-sonnet-5-5",
    tokens: 1_000,
  });
  assert.equal(usedFraction(state, config, "claude-bridge", now), 1);

  /** @type {any[]} */
  const emitted = [];
  const usage = new ClaudeBridgeUsage({ now: () => now, onSample: (sample) => emitted.push(sample) });
  usage.recordHeaders({
    "anthropic-ratelimit-unified-status": "allowed",
    "anthropic-ratelimit-unified-5h-utilization": "0.25",
    "anthropic-ratelimit-unified-5h-reset": String(NOW_SEC + 3_600),
  });
  assert.equal(usedFraction(state, config, "claude-bridge", now, usage.fraction()), 0.25);

  const observed = recordObservedFraction(state, "claude-bridge", 0.6, now);
  assert.equal(usedFraction(observed, config, "claude-bridge", now, usage.fraction()), 0.6);

  const key = groupCooldownKey("claude-bridge");
  state = applyCooldown(emptyQuotaState(), key, { now, reason: "quota" });
  now += 1_000;
  const rejected = usage.recordHeaders({
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-representative-claim": "five_hour",
    "anthropic-ratelimit-unified-reset": String(NOW_SEC + 3_600),
  });
  assert.ok(rejected);
  for (const step of reconcileGroupHold(state, key, rejected, now)) state = step;
  assert.equal(state.cooldowns[key]?.until, (NOW_SEC + 3_600) * 1_000);

  now += 1_000;
  const cleared = usage.recordHeaders({
    "anthropic-ratelimit-unified-status": "allowed",
    "anthropic-ratelimit-unified-5h-utilization": "0.10",
    "anthropic-ratelimit-unified-5h-reset": String(NOW_SEC + 18_000),
  });
  assert.ok(cleared);
  for (const step of reconcileGroupHold(state, key, cleared, now)) state = step;
  assert.equal(state.cooldowns[key], undefined);
  assert.equal(emitted.length, 3);
});

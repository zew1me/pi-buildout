import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CONFIG } from "./core/config.ts";
import { emptyQuotaState, recordObservedFraction, recordUsage, usedFraction } from "./core/quota.ts";
import { isNativeGoModel, OpenCodeUsage } from "./opencode-usage.ts";

const NOW = Date.parse("2026-11-30T10:00:00Z");
const INTERVAL = 60_000;
const KEY = "test-key";

// Frozen from @earendil-works/pi-ai 1.6.0, dist/providers/data/opencode-go.json
// (openai-responses["chat:gpt-6-luna"]). This is a complete upstream catalog entry, not a fabricated baseUrl.
const PI_16_NATIVE_GO_MODEL = {
  id: "gpt-6-luna",
  name: "GPT-6 Luna",
  api: "openai-responses",
  provider: "opencode-go",
  baseUrl: "https://opencode.ai/inference/go/openai/v1",
  reasoning: true,
  input: ["text", "image"],
  cost: {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    tiers: [{ inputTokensAbove: 272000, input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25 }],
  },
  contextWindow: 1050000,
  maxTokens: 128000,
  compat: {
    sessionAffinityFormat: "openai-nosession",
    supportsMidConvoSystemMessages: true,
    supportsAdditionalTools: true,
  },
  thinkingLevelMap: {
    off: "none",
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  },
  inputLimits: {
    images: { resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4718592, jpegQuality: 80 } },
  },
  type: "chat",
};

/** @param {number} now @param {number} [weekly] */
function usage(now, weekly = 84) {
  const resetsAt = new Date(now + 3 * INTERVAL).toISOString();
  return {
    usage: {
      rolling: { status: "ok", percent: 30, resetsAt },
      weekly: { status: "ok", percent: weekly, resetsAt },
      monthly: { status: "ok", percent: 40, resetsAt },
    },
  };
}

test("recognizes a real Pi 1.6.0 native Go catalog entry and rejects other endpoints", () => {
  assert.equal(isNativeGoModel(PI_16_NATIVE_GO_MODEL), true);
  assert.equal(isNativeGoModel({ ...PI_16_NATIVE_GO_MODEL, baseUrl: "https://opencode.ai/zen/go" }), false);
  assert.equal(isNativeGoModel({ ...PI_16_NATIVE_GO_MODEL, provider: "opencode" }), false);
  assert.equal(isNativeGoModel({ provider: PI_16_NATIVE_GO_MODEL.provider }), false);
  assert.equal(isNativeGoModel(undefined), false);
});

test("polls the official endpoint with the resolved key and throttles concurrent and repeated calls", async () => {
  let now = NOW;
  let calls = 0;
  const poll = new OpenCodeUsage({
    now: () => now,
    fetch: async (url, options) => {
      assert.equal(url, "https://opencode.ai/inference/go/v1/usage");
      assert.equal(new Headers(options?.headers).get("Authorization"), "Bearer test-key");
      assert.equal(options?.redirect, "error");
      calls++;
      return Response.json(usage(now));
    },
  });
  await Promise.all([poll.refresh(INTERVAL, KEY), poll.refresh(INTERVAL, KEY)]);
  assert.equal(poll.fraction(KEY), 0.84);
  now += INTERVAL - 1;
  await poll.refresh(INTERVAL, KEY);
  assert.equal(calls, 1);
  now++;
  await poll.refresh(INTERVAL, KEY);
  assert.equal(calls, 2);
});

test("uses the strongest provider meter and expires at the earliest reset, even during a network outage", async () => {
  let now = NOW;
  const sample = usage(now);
  sample.usage.rolling = { status: "rate-limited", percent: 98, resetsAt: new Date(now + 2_000).toISOString() };
  const poll = new OpenCodeUsage({
    now: () => now,
    fetch: async () => {
      if (now > NOW) throw new Error("offline");
      return Response.json(sample);
    },
  });
  await poll.refresh(INTERVAL, KEY);
  assert.equal(poll.fraction(KEY), 1);
  now += 2_000;
  assert.equal(poll.fraction(KEY), undefined);
  await poll.refresh(INTERVAL, KEY);
  assert.equal(poll.fraction(KEY), undefined);
});

test("malformed data cannot replace a fresh sample; unauthorized data invalidates the cache", async () => {
  let now = NOW;
  const malformed = { usage: { weekly: { percent: 100 } } };
  const poll = new OpenCodeUsage({
    now: () => now,
    fetch: async () =>
      now === NOW
        ? Response.json(usage(now))
        : now < NOW + 3 * INTERVAL
          ? Response.json(malformed)
          : new Response(null, { status: 403 }),
  });
  await poll.refresh(INTERVAL, KEY);
  now += INTERVAL;
  await poll.refresh(INTERVAL, KEY);
  assert.equal(poll.fraction(KEY), 0.84);
  now += INTERVAL;
  assert.equal(poll.fraction(KEY), undefined);
  const refresh = new OpenCodeUsage({
    now: () => now,
    fetch: async () => (now < NOW + 3 * INTERVAL ? Response.json(usage(now)) : new Response(null, { status: 403 })),
  });
  await refresh.refresh(INTERVAL, KEY);
  assert.equal(refresh.fraction(KEY), 0.84);
  now += INTERVAL;
  await refresh.refresh(INTERVAL, KEY);
  assert.equal(refresh.fraction(KEY), undefined);
});

test("skips disabled and unauthenticated polling", async () => {
  let calls = 0;
  const poll = new OpenCodeUsage({ now: () => NOW, fetch: async () => (calls++, Response.json(usage(NOW))) });
  await poll.refresh(0, KEY);
  await poll.refresh(INTERVAL, undefined);
  poll.stop();
  assert.equal(calls, 0);
  assert.equal(poll.fraction(KEY), undefined);
});

test("native usage supersedes local estimates without discarding a stronger live header signal", () => {
  const config = {
    ...DEFAULT_CONFIG,
    quotaGroups: { "opencode-go": { providers: ["opencode-go"], budgets: { fiveHour: 1 } } },
  };
  const local = recordUsage(emptyQuotaState(), config, { now: NOW, provider: "opencode-go", modelId: "go", tokens: 1 });
  assert.equal(usedFraction(local, config, "opencode-go", NOW), 1);
  assert.equal(usedFraction(local, config, "opencode-go", NOW, 0), 0);
  const withHeaders = recordObservedFraction(local, "opencode-go", 0.9, NOW);
  assert.equal(usedFraction(withHeaders, config, "opencode-go", NOW, 0.8), 0.9);
});

test("drops a sample when the credential changes, even if the new key's poll fails", async () => {
  let now = NOW;
  const poll = new OpenCodeUsage({
    now: () => now,
    fetch: async (_url, options) =>
      new Headers(options?.headers).get("Authorization") === "Bearer key-a"
        ? Response.json(usage(now, 100))
        : new Response("unavailable", { status: 500 }),
  });
  await poll.refresh(INTERVAL, "key-a");
  assert.equal(poll.fraction("key-a"), 1);
  now += INTERVAL;
  await poll.refresh(INTERVAL, "key-b");
  assert.equal(poll.fraction("key-b"), undefined);
});

test("keeps the sample through a transient failure with the same credential", async () => {
  let now = NOW;
  const poll = new OpenCodeUsage({
    now: () => now,
    fetch: async () => (now === NOW ? Response.json(usage(now)) : new Response("unavailable", { status: 500 })),
  });
  await poll.refresh(INTERVAL, KEY);
  now += INTERVAL;
  await poll.refresh(INTERVAL, KEY);
  assert.equal(poll.fraction(KEY), 0.84);
});

test("times out an unresponsive fetch and allows polling again", { timeout: 2_000 }, async () => {
  let now = NOW;
  let calls = 0;
  const poll = new OpenCodeUsage({
    now: () => now,
    fetch: async () => (++calls === 1 ? new Promise(() => {}) : Response.json(usage(now))),
    timeoutMs: 25,
  });
  await poll.refresh(INTERVAL, KEY);
  assert.equal(calls, 1);
  assert.equal(poll.fraction(KEY), undefined);
  now += INTERVAL;
  await poll.refresh(INTERVAL, KEY);
  assert.equal(calls, 2);
  assert.equal(poll.fraction(KEY), 0.84);
});

test("checks the current credential before reading a sample even if the poll is throttled", async () => {
  let calls = 0;
  const poll = new OpenCodeUsage({ now: () => NOW, fetch: async () => (calls++, Response.json(usage(NOW))) });
  await poll.refresh(INTERVAL, "key-a");
  assert.equal(poll.fraction("key-a"), 0.84);
  assert.equal(poll.fraction("key-b"), undefined);
  assert.equal(poll.fraction("key-a"), undefined);
  assert.equal(calls, 1);
});

test("ignores a late response from the previous credential", async () => {
  /** @type {((response: Response) => void) | undefined} */
  let respond;
  const poll = new OpenCodeUsage({
    now: () => NOW,
    fetch: (_url, options) => {
      if (new Headers(options?.headers).get("Authorization") === "Bearer key-b") {
        return Promise.resolve(Response.json(usage(NOW, 55)));
      }
      return new Promise((resolve) => {
        respond = resolve;
      });
    },
  });
  const previous = poll.refresh(INTERVAL, "key-a");
  await poll.refresh(INTERVAL, "key-b");
  assert.equal(poll.fraction("key-b"), 0.55);
  assert.ok(respond);
  respond(Response.json(usage(NOW, 100)));
  await previous;
  await new Promise(setImmediate);
  assert.equal(poll.fraction("key-b"), 0.55);
});

test("reports each new reading once, with when the exhausted windows reset", async () => {
  let now = NOW;
  /** @type {any[]} */
  const samples = [];
  const body = usage(now);
  const weeklyReset = new Date(now + 9 * INTERVAL).toISOString();
  body.usage.weekly = { status: "ok", percent: 99, resetsAt: weeklyReset };
  const poll = new OpenCodeUsage({
    now: () => now,
    fetch: async () => Response.json(body),
    onSample: (sample) => samples.push(sample),
  });
  await poll.refresh(INTERVAL, KEY);
  assert.deepEqual(samples, [
    { fraction: 0.99, resetAt: NOW + 3 * INTERVAL, exhaustedUntil: Date.parse(weeklyReset), requestedAt: NOW },
  ]);
  // A cached reading is never reported again.
  assert.equal(poll.fraction(KEY), 0.99);
  await poll.refresh(INTERVAL, KEY);
  assert.equal(samples.length, 1);
  now += INTERVAL;
  body.usage.weekly.percent = 50;
  await poll.refresh(INTERVAL, KEY);
  assert.equal(samples.length, 2);
  assert.equal(samples[1]?.exhaustedUntil, undefined);
});

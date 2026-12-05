import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CONFIG } from "./core/config.ts";
import { emptyQuotaState, recordObservedFraction, recordUsage, usedFraction } from "./core/quota.ts";
import { isNativeGoModel, OpenCodeUsage } from "./opencode-usage.ts";

const NOW = Date.parse("2026-11-30T10:00:00Z");
const INTERVAL = 60_000;
const getKey = async () => "test-key";
const getKeyA = async () => "key-a";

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
  await Promise.all([poll.refresh(INTERVAL, getKey), poll.refresh(INTERVAL, getKey)]);
  assert.equal(poll.fraction(), 0.84);
  now += INTERVAL - 1;
  await poll.refresh(INTERVAL, getKey);
  assert.equal(calls, 1);
  now++;
  await poll.refresh(INTERVAL, getKey);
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
  await poll.refresh(INTERVAL, getKey);
  assert.equal(poll.fraction(), 1);
  now += 2_000;
  assert.equal(poll.fraction(), undefined);
  await poll.refresh(INTERVAL, getKey);
  assert.equal(poll.fraction(), undefined);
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
  await poll.refresh(INTERVAL, getKey);
  now += INTERVAL;
  await poll.refresh(INTERVAL, getKey);
  assert.equal(poll.fraction(), 0.84);
  now += INTERVAL;
  assert.equal(poll.fraction(), undefined);
  const refresh = new OpenCodeUsage({
    now: () => now,
    fetch: async () => (now < NOW + 3 * INTERVAL ? Response.json(usage(now)) : new Response(null, { status: 403 })),
  });
  await refresh.refresh(INTERVAL, getKey);
  assert.equal(refresh.fraction(), 0.84);
  now += INTERVAL;
  await refresh.refresh(INTERVAL, getKey);
  assert.equal(refresh.fraction(), undefined);
});

test("skips disabled and unauthenticated polling and ignores credentials resolved after shutdown", async () => {
  let calls = 0;
  const poll = new OpenCodeUsage({ now: () => NOW, fetch: async () => (calls++, Response.json(usage(NOW))) });
  await poll.refresh(0, getKey);
  await poll.refresh(INTERVAL, async () => undefined);
  poll.stop();
  const delayed = poll.refresh(INTERVAL, getKey);
  poll.stop();
  await delayed;
  assert.equal(calls, 0);
  assert.equal(poll.fraction(), undefined);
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
  await poll.refresh(INTERVAL, async () => "key-a");
  assert.equal(poll.fraction(), 1);
  now += INTERVAL;
  await poll.refresh(INTERVAL, async () => "key-b");
  assert.equal(poll.fraction(), undefined);
});

test("keeps the sample through a transient failure with the same credential", async () => {
  let now = NOW;
  const poll = new OpenCodeUsage({
    now: () => now,
    fetch: async () => (now === NOW ? Response.json(usage(now)) : new Response("unavailable", { status: 500 })),
  });
  await poll.refresh(INTERVAL, getKey);
  now += INTERVAL;
  await poll.refresh(INTERVAL, getKey);
  assert.equal(poll.fraction(), 0.84);
});

test(
  "a credential lookup that never settles times out and leaves polling usable",
  // Without the lookup race this test fails by timeout instead of hanging the suite.
  { timeout: 2_000 },
  async () => {
    let now = NOW;
    let calls = 0;
    const poll = new OpenCodeUsage({
      now: () => now,
      fetch: async () => (calls++, Response.json(usage(now))),
      timeoutMs: 25,
    });
    await poll.refresh(INTERVAL, () => new Promise(() => {}));
    assert.equal(calls, 0);
    assert.equal(poll.fraction(), undefined);
    now += INTERVAL;
    await poll.refresh(INTERVAL, getKey);
    assert.equal(calls, 1);
    assert.equal(poll.fraction(), 0.84);
  },
);

test("validates credentials while throttled and hides the sample until validation completes", async () => {
  let now = NOW;
  let calls = 0;
  const poll = new OpenCodeUsage({
    now: () => now,
    fetch: async (_url, options) => {
      calls++;
      return new Headers(options?.headers).get("Authorization") === "Bearer key-a"
        ? Response.json(usage(now))
        : new Response("unavailable", { status: 500 });
    },
  });
  await poll.refresh(INTERVAL, async () => "key-a");
  assert.equal(poll.fraction(), 0.84);
  now += INTERVAL - 1;

  /** @type {((key: string) => void) | undefined} */
  let resolveSameKey;
  const sameKey = poll.refresh(
    INTERVAL,
    () =>
      new Promise((resolve) => {
        resolveSameKey = resolve;
      }),
  );
  assert.equal(poll.fraction(), undefined);
  assert.equal(calls, 1);
  resolveSameKey?.("key-a");
  await sameKey;
  assert.equal(poll.fraction(), 0.84);
  assert.equal(calls, 1);

  /** @type {((key: string) => void) | undefined} */
  let resolveNewKey;
  const newKey = poll.refresh(
    INTERVAL,
    () =>
      new Promise((resolve) => {
        resolveNewKey = resolve;
      }),
  );
  assert.equal(poll.fraction(), undefined);
  resolveNewKey?.("key-b");
  await newKey;
  assert.equal(poll.fraction(), undefined);
  assert.equal(calls, 2);
});

test("revalidates the latest credential after a fetch that finished during a newer refresh", async () => {
  let now = NOW;
  let calls = 0;
  /** @type {((response: Response) => void) | undefined} */
  let respond;
  const poll = new OpenCodeUsage({
    now: () => now,
    fetch: (_url, options) => {
      calls++;
      const authorization = new Headers(options?.headers).get("Authorization");
      if (authorization === "Bearer key-b") return Promise.resolve(new Response("unavailable", { status: 500 }));
      if (calls === 1) return Promise.resolve(Response.json(usage(now)));
      return new Promise((resolve) => {
        respond = resolve;
      });
    },
  });
  await poll.refresh(INTERVAL, getKeyA);
  assert.equal(poll.fraction(), 0.84);
  now += INTERVAL;

  const fetching = poll.refresh(INTERVAL, getKeyA);
  await new Promise(setImmediate);
  assert.ok(respond);
  const newer = poll.refresh(INTERVAL, async () => "key-b");
  assert.equal(poll.fraction(), undefined);
  respond?.(Response.json(usage(now)));
  await Promise.all([fetching, newer]);
  assert.equal(poll.fraction(), undefined);
  assert.equal(calls, 3);
});

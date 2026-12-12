import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CodexLogin, CodexUsage, isNativeCodexModel } from "./codex-usage.ts";

const NOW = Date.parse("2026-12-06T12:00:00Z");
const INTERVAL = 60_000;
const CREDENTIAL = { token: "test-token", accountId: "acct-1", expiresAt: NOW + 3_600_000 };
const seconds = (/** @type {number} */ ms) => Math.floor(ms / 1_000);

/** @param {number} usedPercent @param {number} [resetsInMs] */
function window(usedPercent, resetsInMs = 3 * INTERVAL, now = NOW) {
  return { used_percent: usedPercent, limit_window_seconds: 18_000, reset_at: seconds(now + resetsInMs) };
}

/** @param {Record<string, unknown>} [rateLimit] */
function usage(rateLimit = {}) {
  return {
    plan_type: "plus",
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: window(30),
      secondary_window: window(77),
      ...rateLimit,
    },
  };
}

/** Polls once against a canned body and returns the resulting fraction. */
async function sample(/** @type {unknown} */ body, status = 200) {
  const poll = new CodexUsage({ now: () => NOW, fetch: async () => Response.json(body, { status }) });
  await poll.refresh(INTERVAL, CREDENTIAL);
  return poll.fraction(CREDENTIAL);
}

test("recognizes only Pi's native ChatGPT backend", () => {
  const model = { provider: "openai-codex", baseUrl: "https://chatgpt.com/backend-api" };
  assert.equal(isNativeCodexModel(model), true);
  assert.equal(isNativeCodexModel({ ...model, baseUrl: "https://chatgpt.com/backend-api/" }), true);
  assert.equal(isNativeCodexModel({ ...model, baseUrl: "https://proxy.example/backend-api" }), false);
  assert.equal(isNativeCodexModel({ ...model, baseUrl: "https://user:pw@chatgpt.com/backend-api" }), false);
  assert.equal(isNativeCodexModel({ ...model, baseUrl: "https://chatgpt.com/other" }), false);
  assert.equal(isNativeCodexModel({ ...model, provider: "openai" }), false);
  assert.equal(isNativeCodexModel({ provider: "openai-codex" }), false);
  assert.equal(isNativeCodexModel(undefined), false);
});

test("sends the bearer token and account id and reads the strongest window", async () => {
  let calls = 0;
  const poll = new CodexUsage({
    now: () => NOW,
    fetch: async (url, options) => {
      calls++;
      assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
      const headers = new Headers(options?.headers);
      assert.equal(headers.get("Authorization"), "Bearer test-token");
      assert.equal(headers.get("ChatGPT-Account-Id"), "acct-1");
      assert.equal(options?.redirect, "error");
      return Response.json(usage());
    },
  });
  await Promise.all([poll.refresh(INTERVAL, CREDENTIAL), poll.refresh(INTERVAL, CREDENTIAL)]);
  await poll.refresh(INTERVAL, CREDENTIAL);
  assert.equal(calls, 1);
  assert.equal(poll.fraction(CREDENTIAL), 0.77);
});

test("reads windows by content, not position, and tolerates a plan with one window", async () => {
  assert.equal(await sample(usage({ primary_window: window(12), secondary_window: null })), 0.12);
  assert.equal(await sample(usage({ primary_window: null, secondary_window: window(40) })), 0.4);
  assert.equal(await sample(usage({ primary_window: window(90), secondary_window: window(5) })), 0.9);
});

test("a blocked account is exhausted whatever the window percentages say", async () => {
  assert.equal(await sample(usage({ allowed: false })), 1);
  assert.equal(await sample(usage({ limit_reached: true, primary_window: window(100) })), 1);
});

test("clamps an over-100 percentage", async () => {
  assert.equal(await sample(usage({ primary_window: window(130) })), 1);
});

for (const [name, rateLimit] of /** @type {[string, Record<string, unknown>][]} */ ([
  ["a malformed window beside a healthy one", { primary_window: { used_percent: "high" } }],
  ["a negative percentage", { primary_window: window(-1) }],
  ["a window that already reset", { secondary_window: window(10, -1_000) }],
  ["a window without a reset time", { secondary_window: { used_percent: 10 } }],
])) {
  test(`rejects a sample with ${name}`, async () => {
    assert.equal(await sample(usage(rateLimit)), undefined);
  });
}

test("rejects a body without rate limits", async () => {
  assert.equal(await sample({ plan_type: "plus" }), undefined);
  assert.equal(await sample("nope"), undefined);
});

test("an unblocked response with no windows stays rejected", async () => {
  assert.equal(await sample(usage({ primary_window: null, secondary_window: null })), undefined);
});

test("a blocked response with no windows is exhausted, with a bounded reset rather than Infinity", async () => {
  for (const blocked of [{ allowed: false }, { limit_reached: true }]) {
    let now = NOW;
    const poll = new CodexUsage({
      now: () => now,
      fetch: async () => Response.json(usage({ ...blocked, primary_window: null, secondary_window: null })),
    });
    await poll.refresh(INTERVAL, CREDENTIAL);
    assert.equal(poll.fraction(CREDENTIAL), 1);
    now += 59_999;
    assert.equal(poll.fraction(CREDENTIAL), 1);
    now += 1;
    assert.equal(poll.fraction(CREDENTIAL), undefined);
  }
});

test("expires at the earliest reset, and a failed or rejected poll keeps the local ledger in charge", async () => {
  let now = NOW;
  /** @type {Response | Error} */
  let next = Response.json(usage({ primary_window: window(50, 90_000), secondary_window: window(20, 10 * INTERVAL) }));
  /** @type {unknown[]} */
  const rejected = [];
  const poll = new CodexUsage({
    now: () => now,
    fetch: async () => {
      if (next instanceof Error) throw next;
      return next;
    },
    onAuthRejected: (credential) => rejected.push(credential),
  });
  await poll.refresh(INTERVAL, CREDENTIAL);
  assert.equal(poll.fraction(CREDENTIAL), 0.5);
  now += 89_000;
  assert.equal(poll.fraction(CREDENTIAL), 0.5);
  now += 2_000;
  assert.equal(poll.fraction(CREDENTIAL), undefined);

  next = new Error("offline");
  await poll.refresh(INTERVAL, CREDENTIAL);
  assert.equal(poll.fraction(CREDENTIAL), undefined);

  now += INTERVAL;
  next = Response.json(usage());
  await poll.refresh(INTERVAL, CREDENTIAL);
  assert.equal(poll.fraction(CREDENTIAL), 0.77);
  now += INTERVAL;
  next = new Response("denied", { status: 401 });
  await poll.refresh(INTERVAL, CREDENTIAL);
  assert.equal(poll.fraction(CREDENTIAL), undefined);
  assert.deepEqual(rejected, [CREDENTIAL]);
});

test("any failed poll clears a live sample, unlike Go", async () => {
  for (const [name, failure] of /** @type {[string, () => Response | Error][]} */ ([
    ["a malformed body", () => Response.json({ plan_type: "plus" })],
    ["a non-auth error status", () => new Response("oops", { status: 500 })],
    ["a network failure", () => new Error("offline")],
  ])) {
    let now = NOW;
    /** @type {Response | Error} */
    let next = Response.json(usage());
    const poll = new CodexUsage({
      now: () => now,
      fetch: async () => {
        if (next instanceof Error) throw next;
        return next;
      },
    });
    await poll.refresh(INTERVAL, CREDENTIAL);
    assert.equal(poll.fraction(CREDENTIAL), 0.77, name);
    now += INTERVAL;
    next = failure();
    await poll.refresh(INTERVAL, CREDENTIAL);
    assert.equal(poll.fraction(CREDENTIAL), undefined, name);
  }
});

test("an aborted stale poll does not clear a newer account's sample", async () => {
  /** @type {((error: Error) => void) | undefined} */
  let rejectFirst;
  let calls = 0;
  const poll = new CodexUsage({
    now: () => NOW,
    fetch: () => {
      calls++;
      if (calls === 1) {
        return new Promise((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      return Promise.resolve(Response.json(usage()));
    },
  });
  const first = poll.refresh(INTERVAL, CREDENTIAL);
  const other = { ...CREDENTIAL, accountId: "acct-2" };
  await poll.refresh(INTERVAL, other);
  assert.equal(poll.fraction(other), 0.77);
  assert.ok(rejectFirst);
  rejectFirst(new Error("aborted"));
  await first;
  assert.equal(poll.fraction(other), 0.77);
});

test("a rotated token for the same account keeps the sample; a different account drops it", async () => {
  const poll = new CodexUsage({ now: () => NOW, fetch: async () => Response.json(usage()) });
  await poll.refresh(INTERVAL, CREDENTIAL);
  assert.equal(poll.fraction({ ...CREDENTIAL, token: "rotated-token" }), 0.77);
  assert.equal(poll.fraction({ ...CREDENTIAL, accountId: "acct-2" }), undefined);
  assert.equal(poll.fraction(CREDENTIAL), undefined);
});

test("does not poll when disabled or without a credential, and never reveals a sample without one", async () => {
  let calls = 0;
  const poll = new CodexUsage({ now: () => NOW, fetch: async () => (calls++, Response.json(usage())) });
  await poll.refresh(0, CREDENTIAL);
  await poll.refresh(INTERVAL, undefined);
  assert.equal(calls, 0);
  await poll.refresh(INTERVAL, CREDENTIAL);
  assert.equal(poll.fraction(undefined), undefined);
  assert.equal(poll.fraction(CREDENTIAL), undefined);
});

test("keeps its sample through the margin before a login expires, without polling with that login", async () => {
  let calls = 0;
  let now = NOW;
  let authorization = "";
  const poll = new CodexUsage({
    now: () => now,
    fetch: async (_url, options) => {
      calls++;
      authorization = new Headers(options?.headers).get("Authorization") ?? "";
      return Response.json(usage());
    },
  });
  await poll.refresh(INTERVAL, CREDENTIAL);
  assert.equal(poll.fraction(CREDENTIAL), 0.77);

  // Inside the margin the login is not used to poll, but its sample for the same account stays valid.
  now = NOW + 90_000;
  const nearExpiry = { ...CREDENTIAL, expiresAt: now + 30_000 };
  await poll.refresh(INTERVAL, nearExpiry);
  assert.equal(calls, 1);
  assert.equal(poll.fraction(nearExpiry), 0.77);

  // The rotated token is used for the next poll, and the sample is kept across the rotation.
  const rotated = { ...CREDENTIAL, token: "rotated-token", expiresAt: now + 3_600_000 };
  await poll.refresh(INTERVAL, rotated);
  assert.equal(calls, 2);
  assert.equal(authorization, "Bearer rotated-token");
  assert.equal(poll.fraction(rotated), 0.77);
});

/** @param {Record<string, unknown>} entry @param {import("node:test").TestContext} t */
async function loginFor(entry, t) {
  const dir = await mkdtemp(join(tmpdir(), "router-codex-login-"));
  const login = new CodexLogin(dir, () => undefined);
  t.after(async () => {
    login.stop();
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, "auth.json"), JSON.stringify({ "openai-codex": entry }));
  await login.refresh();
  return login;
}

const OAUTH = {
  type: "oauth",
  access: "header.payload.sig",
  refresh: "r",
  expires: NOW + 3_600_000,
  accountId: "acct-1",
};

test("reads a stored OAuth login", async (t) => {
  const login = await loginFor(OAUTH, t);
  assert.deepEqual(login.current(), { token: "header.payload.sig", accountId: "acct-1", expiresAt: OAUTH.expires });
});

for (const [name, entry] of /** @type {[string, Record<string, unknown>][]} */ ([
  ["an api key entry", { type: "api_key", key: "sk-test" }],
  ["a command-style token", { ...OAUTH, access: "!op read secret" }],
  ["a token with whitespace", { ...OAUTH, access: "a b" }],
  ["a token with a newline", { ...OAUTH, access: "a\nb" }],
  ["an unsafe account id", { ...OAUTH, accountId: "a\r\nX-Evil: 1" }],
  ["a missing account id", { ...OAUTH, accountId: undefined }],
  ["a non-numeric expiry", { ...OAUTH, expires: "soon" }],
])) {
  test(`ignores ${name}`, async (t) => {
    assert.equal((await loginFor(entry, t)).current(), undefined);
  });
}

test("does not reuse a rejected token until the login file is read again", async (t) => {
  const login = await loginFor(OAUTH, t);
  const credential = login.current();
  assert.ok(credential);
  login.reject({ ...credential, token: "other" });
  assert.ok(login.current());
  login.reject(credential);
  assert.equal(login.current(), undefined);
  login.stop();
  await login.refresh();
  assert.ok(login.current());
});

test("reports when the exhausted windows reset, not the earliest reset", async () => {
  /** @type {any[]} */
  const samples = [];
  const poll = new CodexUsage({
    now: () => NOW,
    fetch: async () =>
      Response.json(usage({ primary_window: window(30, INTERVAL), secondary_window: window(100, 50 * INTERVAL) })),
    onSample: (sample) => samples.push(sample),
  });
  await poll.refresh(INTERVAL, CREDENTIAL);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].fraction, 1);
  assert.equal(samples[0].resetAt, seconds(NOW + INTERVAL) * 1_000);
  assert.equal(samples[0].exhaustedUntil, seconds(NOW + 50 * INTERVAL) * 1_000);
  assert.equal(samples[0].requestedAt, NOW);
});

test("holds a blocked account until its full windows reset, or else until the earliest reset", async () => {
  /** @param {Record<string, unknown>} rateLimit */
  const exhaustedUntil = async (rateLimit) => {
    /** @type {any[]} */
    const samples = [];
    const poll = new CodexUsage({
      now: () => NOW,
      fetch: async () => Response.json(usage(rateLimit)),
      onSample: (sample) => samples.push(sample),
    });
    await poll.refresh(INTERVAL, CREDENTIAL);
    return samples[0]?.exhaustedUntil;
  };
  // A five-hour block must not stretch to the weekly reset.
  const fiveHourBlock = {
    limit_reached: true,
    primary_window: window(100, 2 * INTERVAL),
    secondary_window: window(77, 10 * INTERVAL),
  };
  assert.equal(await exhaustedUntil(fiveHourBlock), seconds(NOW + 2 * INTERVAL) * 1_000);
  const unexplained = {
    allowed: false,
    primary_window: window(30, INTERVAL),
    secondary_window: window(60, 50 * INTERVAL),
  };
  assert.equal(await exhaustedUntil(unexplained), seconds(NOW + INTERVAL) * 1_000);
  assert.equal(await exhaustedUntil({}), undefined);
});

import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import routerExtension from "./index.ts";
import { JsonlTelemetry } from "./telemetry.ts";

/** Every event the instances sharing `agentDir` journaled. @param {string} agentDir @returns {any[]} */
function journaled(agentDir) {
  const dir = join(agentDir, "router", "quota", "journals");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) =>
    readFileSync(join(dir, name), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  );
}

/** @param {string} agentDir @returns {any} */
function aggregate(agentDir) {
  return JSON.parse(readFileSync(join(agentDir, "router", "quota", "aggregate.json"), "utf8"));
}

/** Lets a background ledger refresh finish. Only for asserting that something did not happen. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

/** Polls until `check` passes, for background ledger work that has no completion signal. @param {() => void} check */
async function eventually(check, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      check();
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

/** Polls `/route status` until its text passes `check`. @param {any} h @param {(text: string) => void} check */
async function eventuallyStatus(h, check, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await h.command().handler("status", h.ctx);
    try {
      check(h.notes.at(-1) ?? "");
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

/** @param {string} provider @param {string} id @param {Record<string, any>} [extra] */
function model(provider, id, extra = {}) {
  return {
    provider,
    id,
    contextWindow: 200_000,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1.25 },
    ...extra,
  };
}

const CATALOG = [
  model("openai-codex", "gpt-6.2-sol", {
    cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
    thinkingLevelMap: { xhigh: "xhigh", max: "max" },
  }),
  model("openai-codex", "gpt-6.2-astra", { thinkingLevelMap: { xhigh: "xhigh", max: "max" } }),
  model("openai-codex", "gpt-6.1-sol"),
  model("openai-codex", "gpt-6.1-terra"),
  model("openai-codex", "gpt-6-luna", { cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.1 } }),
  model("opencode-go", "gemini-4-argon"),
  model("opencode-go", "deepseek-v4.1-flash", { thinkingLevelMap: { max: "max" } }),
  model("opencode-go", "hy4", { thinkingLevelMap: { high: "high" } }),
  model("opencode", "muse-ember-1.0", { thinkingLevelMap: { xhigh: "xhigh", max: "max" } }),
];

/** @param {string} choice */
function answer(choice) {
  return { type: "choice", choice, probabilities: { [choice]: 0.95 }, confidence: 0.95 };
}

/** @param {number} timestamp */
function codexReply(timestamp) {
  return {
    role: "assistant",
    provider: "openai-codex",
    model: "gpt-6.2-sol",
    stopReason: "stop",
    content: [],
    timestamp,
    usage: { input: 10, output: 10, cacheRead: 80, cacheWrite: 0, totalTokens: 100 },
  };
}

/**
 * @param {{ answers?: Record<string, any>, authed?: string[], catalog?: any[], usageFetch?: typeof fetch, antigravityRun?: import("./antigravity-usage.ts").AntigravityCommandRunner, config?: Record<string, any>, goAuthSource?: string, codexAuthSource?: string, goBaseUrl?: string, env?: Record<string, string>, now?: () => number, agentDir?: string }} [options]
 * @returns {any}
 */
function harness(options = {}) {
  const agentDir = options.agentDir ?? mkdtempSync(join(tmpdir(), "router-ext-"));
  const authed = new Set(options.authed ?? ["openai-codex", "opencode-go", "opencode"]);
  const catalog = options.catalog ?? CATALOG;
  /** @type {Record<string, Function[]>} */
  const handlers = {};
  /** @type {any} */
  let virtualModel;
  /** @type {any} */
  let command;
  /** @type {any[]} */
  const entries = [];
  /** @type {Record<string, string | undefined>} */
  const status = {};
  /** @type {string[]} */
  const notes = [];
  /** @type {{ message: string, level: string }[]} */
  const notifications = [];
  let classifyCalls = 0;
  let credentialCalls = 0;
  function forbiddenCredentialLookup() {
    credentialCalls++;
    throw new Error("Polling must not call Pi's request-time auth resolvers");
  }
  const pi = {
    registerVirtualModel: (/** @type {any} */ definition) => {
      virtualModel = definition;
    },
    registerCommand: (/** @type {string} */ name, /** @type {any} */ options) => {
      command = { name, ...options };
    },
    on: (/** @type {string} */ event, /** @type {Function} */ handler) => {
      (handlers[event] ??= []).push(handler);
    },
    appendEntry: (/** @type {string} */ customType, /** @type {any} */ data) => {
      entries.push({ type: "custom", customType, data });
    },
  };
  const ctx = {
    cwd: agentDir,
    model: { provider: "router", id: "auto" },
    getContextUsage: () => ({ tokens: 30_000, contextWindow: 200_000, percent: 15 }),
    ui: {
      setStatus: (/** @type {string} */ key, /** @type {string | undefined} */ text) => {
        status[key] = text;
      },
      notify: (/** @type {string} */ message, /** @type {string} */ level = "info") => {
        notes.push(message);
        notifications.push({ message, level });
      },
    },
    sessionManager: { getBranch: () => entries },
    modelRegistry: {
      find: (/** @type {string} */ provider, /** @type {string} */ id) => {
        const found = catalog.find((m) => m.provider === provider && m.id === id);
        if (!found || !options.usageFetch) return found;
        if (provider === "openai-codex") return { ...found, baseUrl: "https://chatgpt.com/backend-api" };
        if (provider !== "opencode-go") return found;
        return { ...found, baseUrl: "https://opencode.ai/inference/go/openai/v1" };
      },
      getApiKeyAndHeaders: forbiddenCredentialLookup,
      getApiKeyForProvider: forbiddenCredentialLookup,
      getProviderAuth: forbiddenCredentialLookup,
      getRegisteredProviderIds: () => [],
      getProvider: () => ({ baseUrl: options.goBaseUrl }),
      hasConfiguredAuth: (/** @type {any} */ m) => authed.has(m.provider),
      getProviderAuthStatus: (/** @type {string} */ provider) => ({
        configured: authed.has(provider),
        ...(provider === "opencode-go" && { source: options.goAuthSource ?? "environment", label: "OPENCODE_API_KEY" }),
        ...(provider === "openai-codex" && { source: options.codexAuthSource ?? "stored" }),
      }),
      findOfType: (/** @type {string} */ _type, /** @type {string} */ provider, /** @type {string} */ id) => ({
        provider,
        id,
      }),
      classify: async () => {
        classifyCalls++;
        return { stopReason: "stop", answers: options.answers ?? {} };
      },
      streamSimple: () => ({ result: async () => ({ stopReason: "error", errorMessage: "unused", content: [] }) }),
    },
  };
  if (options.config) writeFileSync(join(agentDir, "router.json"), JSON.stringify(options.config));
  routerExtension(/** @type {any} */ (pi), {
    agentDir,
    env: options.env ?? {},
    now: options.now ?? (() => 1_000_000_000),
    ...(options.usageFetch && { usageFetch: options.usageFetch }),
    ...(options.antigravityRun && { antigravityRun: options.antigravityRun }),
  });
  const fire = async (/** @type {string} */ event, /** @type {any} */ payload = {}) => {
    for (const handler of handlers[event] ?? []) await handler(payload, ctx);
  };
  return {
    agentDir,
    ctx,
    entries,
    status,
    notes,
    notifications,
    fire,
    get classifyCalls() {
      return classifyCalls;
    },
    get credentialCalls() {
      return credentialCalls;
    },
    virtualModel: () => virtualModel,
    command: () => command,
    /** @param {Record<string, any>} request */
    route: (request) => virtualModel.route({ thinkingLevel: "off", messages: [], ...request }, ctx),
    /** @param {string} text */
    user: (text) => [{ role: "user", content: text }],
  };
}

const IMPLEMENT = {
  intent: answer("implement"),
  horizon: answer("multi_step"),
  risk: answer("low"),
  continuity: answer("new"),
};

function roomyUsage() {
  const meter = { status: "ok", percent: 10, resetsAt: new Date(1_000_000_000 + 3_600_000).toISOString() };
  return Response.json({ usage: { rolling: meter, weekly: meter, monthly: meter } });
}

function exhaustedUsage() {
  const meter = { status: "rate-limited", percent: 100, resetsAt: new Date(1_000_120_000).toISOString() };
  return Response.json({ usage: { rolling: meter, weekly: meter, monthly: meter } });
}

const BRIDGE_RESET_SECONDS = String(1_000_000 + 3_600); // Unix seconds, an hour after the harness clock.

/** @param {string} id */
function claudeBridgeModel(id) {
  return model("claude-bridge", id, { api: "claude-bridge", baseUrl: "claude-bridge" });
}

/** @param {string} id */
function antigravityModel(id) {
  return model("antigravity", id, { api: "agy-bridge", baseUrl: "agy-bridge://antigravity" });
}

/** The response pi-claude-bridge synthesizes from a Claude Code rate-limit event. @param {number} utilization */
function claudeRateLimit(utilization) {
  return {
    status: 200,
    headers: {
      "anthropic-ratelimit-unified-5h-utilization": String(utilization),
      "anthropic-ratelimit-unified-5h-reset": BRIDGE_RESET_SECONDS,
    },
  };
}

/** One `agy usage` bucket, resetting an hour after the harness clock. @param {string} id @param {number} used */
function agyBucket(id, used) {
  return {
    id,
    window: "5h",
    remaining_fraction: 1 - used,
    reset_time: new Date(1_000_000_000 + 3_600_000).toISOString(),
  };
}

/** `agy usage --output-format json` with each pool's used fraction. @param {number} gemini @param {number} thirdParty */
function agyUsage(gemini, thirdParty) {
  return JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          { name: "Gemini Models", buckets: [agyBucket("gemini-5h", gemini)] },
          { name: "Claude and GPT models", buckets: [agyBucket("3p-5h", thirdParty)] },
        ],
      },
    },
  });
}

function usageHarness(stored = false) {
  let now = 1_000_000_000;
  const env = { ...(!stored && { OPENCODE_API_KEY: "fake-go-key" }), PI_ROUTER_OPENCODE_USAGE: "1" };
  /** @type {{ respond: (response: Response) => void, signal: AbortSignal | null | undefined, authorization: string | null }[]} */
  const requests = [];
  const h = harness({
    env,
    ...(stored && { goAuthSource: "stored" }),
    now: () => now,
    answers: IMPLEMENT,
    // Position order, so the Go route leads its band; cost scoring has its own tests.
    config: { mode: "active", costExponent: 0 },
    usageFetch: (_url, options) =>
      new Promise((respond) =>
        requests.push({
          respond,
          signal: options?.signal,
          authorization: new Headers(options?.headers).get("Authorization"),
        }),
      ),
  });
  return { h, env, requests, advance: () => (now += 60_000) };
}

/** @param {ReturnType<typeof usageHarness>} fixture */
async function publishExhausted({ h, requests }) {
  assert.ok(requests[0]);
  requests[0].respond(exhaustedUsage());
  const expected = /OpenCode Go allowance \(API\): 100% used/;
  // Response.json() can take several event-loop turns under load.
  for (let attempt = 0; attempt < 100; attempt++) {
    await h.command().handler("status", h.ctx);
    if (expected.test(h.notes.at(-1))) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.match(h.notes.at(-1), expected);
}

/**
 * Holds the Go quota group for three days: a 429 carrying a long retry-after, then the quota error Pi retries on.
 * @param {any} h @param {any} first the route that went to Go
 */
async function holdGoGroup(h, first) {
  assert.equal(first.model.provider, "opencode-go");
  await h.fire("after_provider_response", { status: 429, headers: { "retry-after": String(3 * 86_400) } });
  const retry = await h.route({
    reason: "retry",
    state: first.state,
    failed: {
      model: first.model,
      thinkingLevel: first.thinkingLevel,
      message: { errorMessage: "GoUsageLimitError: weekly limit reached", timestamp: 1 },
    },
  });
  assert.equal(retry.model.provider, "openai-codex");
}

describe("router extension", () => {
  it("registers router/auto and /route", () => {
    const h = harness();
    assert.equal(h.virtualModel().provider, "router");
    assert.equal(h.virtualModel().id, "auto");
    assert.equal(h.command().name, "route");
  });

  it("falls back from an exhausted Go incumbent on a rule-only continue turn without waiting for its poll", async () => {
    const u = usageHarness();
    const { h } = u;
    await h.fire("session_start", { reason: "startup" });
    const incumbent = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    assert.equal(incumbent.model.provider, "opencode-go");
    await publishExhausted(u);
    u.advance();
    const classifyCalls = h.classifyCalls;
    const request = { reason: "user", messages: h.user("go ahead"), state: incumbent.state };
    const next = await h.route(request);
    assert.equal(next.model.provider, "openai-codex");
    assert.equal(next.state.lease.taskId, incumbent.state.lease.taskId);
    assert.equal(h.classifyCalls, classifyCalls);
    assert.equal(u.requests.length, 2); // The second fetch has not responded.
    assert.equal(h.credentialCalls, 0);

    u.env.OPENCODE_API_KEY = "other-test-key";
    const rotated = await h.route(request);
    assert.equal(rotated.model.provider, "opencode-go");
    assert.equal(u.requests[1]?.signal?.aborted, true);
    assert.equal(u.requests[2]?.authorization, "Bearer other-test-key");
    await h.fire("session_shutdown");
  });

  it("polls the stored ChatGPT login and leaves an exhausted Codex route without waiting for the poll", async (t) => {
    let now = 1_000_000_000;
    const agentDir = mkdtempSync(join(tmpdir(), "router-ext-"));
    const login = (/** @type {string} */ access, expires = now + 3_600_000) =>
      writeFileSync(
        join(agentDir, "auth.json"),
        JSON.stringify({ "openai-codex": { type: "oauth", access, refresh: "r", expires, accountId: "acct-1" } }),
      );
    login("first-token");
    /** @type {{ respond: (response: Response) => void, authorization: string | null, account: string | null, url: string }[]} */
    const requests = [];
    const h = harness({
      agentDir,
      env: { PI_ROUTER_CODEX_USAGE: "1" },
      now: () => now,
      answers: { ...IMPLEMENT, risk: answer("high") },
      config: { mode: "active", costExponent: 0 },
      usageFetch: (url, options) =>
        new Promise((respond) =>
          requests.push({
            respond,
            url: String(url),
            authorization: new Headers(options?.headers).get("Authorization"),
            account: new Headers(options?.headers).get("ChatGPT-Account-Id"),
          }),
        ),
    });
    t.after(() => h.fire("session_shutdown"));
    await h.fire("session_start", { reason: "startup" });
    assert.equal(requests.length, 0); // Nothing is read or polled until a prompt.

    const incumbent = await h.route({ reason: "user", messages: h.user("rewrite the scheduler") });
    assert.equal(incumbent.model.provider, "openai-codex");
    const exhausted = () =>
      Response.json({
        rate_limit: {
          allowed: false,
          limit_reached: true,
          primary_window: { used_percent: 100, reset_at: Math.floor((now + 120_000) / 1_000) },
          secondary_window: { used_percent: 77, reset_at: Math.floor((now + 600_000) / 1_000) },
        },
      });
    const expected = /ChatGPT\/Codex subscription \(undocumented API\): 100% used/;
    // Some watch backends deliver recent file events after subscription, which aborts the first poll.
    // Answer every request, and keep prompting until one survives.
    let answered = 0;
    for (let attempt = 0; attempt < 100; attempt++) {
      for (const request of requests.slice(answered)) {
        assert.equal(request.url, "https://chatgpt.com/backend-api/wham/usage");
        assert.equal(request.authorization, "Bearer first-token");
        assert.equal(request.account, "acct-1");
        request.respond(exhausted());
      }
      answered = requests.length;
      await h.command().handler("status", h.ctx);
      if (expected.test(h.notes.at(-1))) break;
      await h.fire("input", { text: "go ahead" });
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.match(h.notes.at(-1), expected);

    now += 1_000;
    const next = await h.route({ reason: "user", messages: h.user("go ahead"), state: incumbent.state });
    assert.notEqual(next.model.provider, "openai-codex");
    assert.equal(h.credentialCalls, 0);

    // Rotating the token for the same account keeps the live sample in /route status and on continue turns.
    const replaceLogin = (/** @type {string} */ access, accountId = "acct-1") => {
      const tmp = join(agentDir, "auth.json.tmp");
      writeFileSync(
        tmp,
        JSON.stringify({
          "openai-codex": { type: "oauth", access, refresh: "r", expires: now + 3_600_000, accountId },
        }),
      );
      renameSync(tmp, join(agentDir, "auth.json"));
    };
    const hasCodexStatus = async () => {
      await h.command().handler("status", h.ctx);
      return expected.test(h.notes.at(-1));
    };
    const waitForStatus = async (/** @type {boolean} */ present) => {
      for (let attempt = 0; attempt < 100 && (await hasCodexStatus()) !== present; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(await hasCodexStatus(), present);
    };
    replaceLogin("second-token", "acct-1");
    assert.equal(await hasCodexStatus(), true);
    const rotated = await h.route({ reason: "user", messages: h.user("keep going"), state: incumbent.state });
    assert.notEqual(rotated.model.provider, "openai-codex");

    // Once the watcher reloads the rotated token and the poll interval passes, the next poll sends it.
    /** @type {(typeof requests)[number] | undefined} */
    let rotatedRequest;
    for (let attempt = 0; attempt < 100 && !rotatedRequest; attempt++) {
      now += 60_000;
      await h.fire("input", { text: "check again" });
      for (const request of requests.slice(answered)) {
        if (request.authorization === "Bearer second-token") rotatedRequest = request;
        else request.respond(exhausted());
      }
      answered = requests.length;
      if (!rotatedRequest) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(rotatedRequest);
    assert.equal(rotatedRequest.account, "acct-1");
    rotatedRequest.respond(exhausted());
    await waitForStatus(true);

    // Switching to a different account drops the previous account's sample.
    replaceLogin("other-token", "acct-2");
    await waitForStatus(false);
  });

  it("does not poll the ChatGPT login without the opt-in, for an expired token, or for another auth source", async (t) => {
    for (const scenario of ["no opt-in", "expired token", "environment auth"]) {
      const now = 1_000_000_000;
      const agentDir = mkdtempSync(join(tmpdir(), "router-ext-"));
      writeFileSync(
        join(agentDir, "auth.json"),
        JSON.stringify({
          "openai-codex": {
            type: "oauth",
            access: "tok",
            refresh: "r",
            expires: scenario === "expired token" ? now - 1 : now + 3_600_000,
            accountId: "acct-1",
          },
        }),
      );
      let calls = 0;
      const h = harness({
        agentDir,
        env: scenario === "no opt-in" ? {} : { PI_ROUTER_CODEX_USAGE: "1" },
        ...(scenario === "environment auth" && { codexAuthSource: "environment" }),
        now: () => now,
        answers: IMPLEMENT,
        config: { mode: "active" },
        usageFetch: async () => (calls++, new Response("{}")),
      });
      t.after(() => h.fire("session_shutdown"));
      await h.fire("session_start", { reason: "startup" });
      await h.route({ reason: "user", messages: h.user("rewrite the scheduler") });
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(calls, 0, scenario);
    }
  });

  it("lazily reuses a stored Go login and drops its sample on rotation and logout", async (t) => {
    const u = usageHarness(true);
    const { h, requests } = u;
    t.after(() => h.fire("session_shutdown"));
    const authPath = join(h.agentDir, "auth.json");
    const replaceLogin = (/** @type {string} */ key) => {
      const replacement = `${authPath}.next`;
      writeFileSync(replacement, JSON.stringify({ "opencode-go": { type: "api_key", key } }));
      renameSync(replacement, authPath);
    };
    const input = () => h.fire("input", { text: "go ahead" });
    const waitFor = async (/** @type {() => boolean} */ ready) => {
      for (let attempt = 0; !ready() && attempt < 100; attempt++) {
        await input();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(ready());
    };
    const hasSample = async () => {
      await h.command().handler("status", h.ctx);
      return /OpenCode Go allowance \(API\)/u.test(h.notes.at(-1));
    };

    replaceLogin("first-test-key");
    await h.fire("session_start", { reason: "startup" });
    assert.equal(requests.length, 0);
    // Some watch backends deliver recent file events after subscription. Follow the
    // latest request until one settles, and never use an aborted request's sample.
    let answered = 0;
    for (let attempt = 0; !(await hasSample()) && attempt < 100; attempt++) {
      await input();
      for (const request of requests.slice(answered)) {
        assert.equal(request.authorization, "Bearer first-test-key");
        request.respond(exhaustedUsage());
      }
      answered = requests.length;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(await hasSample(), true);
    await input();
    assert.equal(requests.length, answered);

    u.advance();
    await waitFor(() => requests.length > answered);
    const oldRequest = requests.at(-1);
    assert.equal(oldRequest?.authorization, "Bearer first-test-key");
    replaceLogin("second-test-key");
    await waitFor(() => requests.at(-1)?.authorization === "Bearer second-test-key");
    const newRequest = requests.at(-1);
    assert.equal(oldRequest?.signal?.aborted, true);
    oldRequest?.respond(exhaustedUsage());
    assert.equal(await hasSample(), false);

    rmSync(authPath);
    await waitFor(() => newRequest?.signal?.aborted === true);
    assert.equal(await hasSample(), false);
    await input();
    assert.equal(requests.at(-1), newRequest);
    assert.equal(h.credentialCalls, 0);
  });

  it("disabling Go polling clears the live sample and aborts an in-flight refresh on reload", async () => {
    const u = usageHarness();
    const { h } = u;
    await h.fire("session_start", { reason: "startup" });
    await publishExhausted(u);
    u.advance();
    await h.fire("session_start", { reason: "reload" });
    assert.equal(u.requests.length, 2);
    const pending = u.requests[1];
    assert.ok(pending?.signal);
    assert.equal(pending.signal.aborted, false);

    const configPath = join(h.agentDir, "router.json");
    writeFileSync(configPath, JSON.stringify({ mode: "active", openCodeUsagePollMs: 0 }));
    await h.fire("session_start", { reason: "reload" });
    assert.equal(pending.signal.aborted, true);
    await h.command().handler("status", h.ctx);
    assert.doesNotMatch(h.notes.at(-1), /OpenCode Go allowance \(API\)/);
    pending.respond(exhaustedUsage()); // The test fetch deliberately ignores AbortSignal.
    await new Promise(setImmediate);

    writeFileSync(configPath, JSON.stringify({ mode: "active" }));
    await h.fire("session_start", { reason: "reload" });
    assert.equal(u.requests.length, 3);
    await h.command().handler("status", h.ctx);
    assert.doesNotMatch(h.notes.at(-1), /OpenCode Go allowance \(API\)/);
    await h.fire("session_shutdown");
  });

  for (const scenario of ["command key", "no opt-in", "stored key", "provider proxy"]) {
    it(`skips Go polling with ${scenario} without calling a Pi auth resolver`, async () => {
      let usageCalls = 0;
      const h = harness({
        env: { OPENCODE_API_KEY: "fake-go-key", PI_ROUTER_OPENCODE_USAGE: scenario === "no opt-in" ? "" : "1" },
        ...(scenario === "command key" && { goAuthSource: "models_json_command" }),
        ...(scenario === "stored key" && { goAuthSource: "stored" }),
        ...(scenario === "provider proxy" && { goBaseUrl: "https://proxy.example/inference/go/openai/v1" }),
        usageFetch: async () => {
          usageCalls++;
          return Response.json({});
        },
      });
      await h.fire("session_start", { reason: "startup" });
      await h.fire("input", { text: "show status" });
      const route = await h.route({ reason: "user", messages: h.user("show status") });
      assert.ok(route.model);
      assert.equal(h.credentialCalls, 0);
      assert.equal(usageCalls, 0);
    });
  }

  it("only downgrades the session that started the failed telemetry write", async (t) => {
    const h = harness();
    /** @type {{ fail?: () => void }} */
    const previousWrite = {};
    /** @type {Promise<boolean>} */
    let write = new Promise((resolve) => {
      previousWrite.fail = () => resolve(false);
    });
    const append = t.mock.method(JsonlTelemetry.prototype, "append", () => write);

    await h.fire("session_start", { reason: "startup" });
    const pendingCommand = h.command().handler("active", h.ctx);
    assert.equal(append.mock.callCount(), 1);

    await h.fire("session_shutdown");
    h.entries.length = 0;
    await h.fire("session_start", { reason: "new" });
    write = Promise.resolve(true);
    await h.command().handler("active", h.ctx);

    assert.ok(previousWrite.fail);
    previousWrite.fail();
    await pendingCommand;
    assert.doesNotMatch(h.notes.join("\n"), /telemetry write failed/);
    await h.command().handler("status", h.ctx);
    assert.match(h.notes.at(-1) ?? "", /^mode: active/);

    write = Promise.resolve(false);
    await h.command().handler("pin high", h.ctx);
    assert.match(h.notes.at(-1) ?? "", /telemetry write failed; switched to shadow mode/);
    await h.command().handler("status", h.ctx);
    assert.match(h.notes.at(-1) ?? "", /^mode: shadow/);
  });

  it("dispatches the baseline in shadow mode and shows the would-be route", async () => {
    const h = harness({ answers: IMPLEMENT });
    await h.fire("session_start", { reason: "startup" });
    await h.command().handler("shadow", h.ctx);
    assert.deepEqual(h.entries.at(-1)?.data, { mode: "shadow", pin: {} });
    const route = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    assert.equal(route.model.id, "gpt-6.2-sol");
    assert.equal(route.thinkingLevel, "medium");
    assert.match(h.status.router ?? "", /shadow → would medium:gpt-6.2-sol@medium/);
    assert.equal(route.state.lease.tier, "medium");
  });

  it("applies decisions by default and keeps continuations on the previous model", async () => {
    const h = harness({ answers: IMPLEMENT });
    await h.fire("session_start", { reason: "startup" });
    await h.command().handler("", h.ctx);
    assert.match(h.notes.at(-1) ?? "", /^mode: active/);
    assert.equal(h.entries.length, 0);
    const route = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    // Band cost weights rank Sol Medium ahead of the pricier Gemini 4 Argon in the standard band.
    assert.equal(`${route.model.provider}/${route.model.id}`, "openai-codex/gpt-6.2-sol");
    assert.equal(route.thinkingLevel, "medium");
    assert.equal(route.state.lease.route.relativeIntelligence, 52);
    const previous = { model: route.model, thinkingLevel: route.thinkingLevel };
    const next = await h.route({ reason: "continuation", previous, state: route.state });
    assert.equal(next.model, route.model);
    assert.deepEqual(next.state, { version: 1, lease: { ...route.state.lease, lastMessageAt: 1_000_000_000 } });
  });

  it("restarts the cache clock on tool-call continuations without re-routing", async () => {
    let clock = 1_000_000_000;
    const h = harness({ answers: IMPLEMENT, now: () => clock });
    await h.fire("session_start", { reason: "startup" });
    await h.command().handler("active", h.ctx);
    const route = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    const previous = { model: route.model, thinkingLevel: route.thinkingLevel };
    clock += 10 * 60_000;
    const next = await h.route({ reason: "continuation", previous, state: route.state });
    assert.equal(next.model, route.model);
    assert.equal(next.thinkingLevel, route.thinkingLevel);
    assert.deepEqual(next.state.lease, { ...route.state.lease, lastMessageAt: clock });
  });

  it("honors an explicit shadow override when resuming a session", async () => {
    const h = harness();
    h.entries.push({ type: "custom", customType: "router-settings", data: { mode: "shadow", pin: {} } });
    await h.fire("session_start", { reason: "resume" });
    await h.command().handler("status", h.ctx);
    assert.match(h.notes.at(-1) ?? "", /^mode: shadow/);
  });

  it("restores session settings from the branch", async () => {
    const h = harness();
    h.entries.push({
      type: "custom",
      customType: "router-settings",
      data: { mode: "active", pin: { tier: "high", effort: "xhigh" } },
    });
    await h.fire("session_start", { reason: "resume" });
    const route = await h.route({ reason: "user", messages: h.user("hi") });
    assert.equal(route.model.id, "gpt-6.2-astra");
    assert.equal(route.thinkingLevel, "xhigh");
  });

  it("routes compaction requests to the cheapest tier", async () => {
    const h = harness();
    await h.fire("session_start", { reason: "startup" });
    await h.command().handler("active", h.ctx);
    const route = await h.route({ reason: "direct" });
    assert.equal(route.model.id, "gpt-6-luna");
    assert.equal(route.thinkingLevel, "low");
  });

  it("dispatches hy4 at high effort", async () => {
    const answers = { ...IMPLEMENT, intent: answer("research"), horizon: answer("short") };
    const h = harness({ answers, authed: ["opencode-go", "openai-codex"], config: { costExponent: 0 } });
    await h.fire("session_start", { reason: "startup" });
    await h.command().handler("active", h.ctx);
    const route = await h.route({ reason: "user", messages: h.user("research this feature") });
    assert.equal(`${route.model.provider}/${route.model.id}`, "opencode-go/hy4");
    assert.equal(route.thinkingLevel, "high");
  });

  it("does not dispatch a scored effort unsupported by the registry", async () => {
    const catalog = CATALOG.map((entry) =>
      entry.id === "hy4" ? model("opencode-go", "hy4", { thinkingLevelMap: { high: null } }) : entry,
    );
    const h = harness({
      answers: { ...IMPLEMENT, intent: answer("research"), horizon: answer("short") },
      authed: ["opencode-go", "openai-codex"],
      catalog,
    });
    await h.fire("session_start", { reason: "startup" });
    await h.command().handler("active", h.ctx);
    const route = await h.route({ reason: "user", messages: h.user("research this feature") });
    assert.equal(route.model.id, "gpt-6.1-terra");
    assert.equal(route.thinkingLevel, "medium");
    await h.command().handler("status", h.ctx);
    assert.match(h.notes.at(-1) ?? "", /opencode-go\/hy4@high \(effort unavailable\)/);
  });

  it("reports the effective effort when Pi would clamp an unscored route or fallback", async () => {
    const h = harness({ authed: ["opencode-go"] });
    writeFileSync(
      join(h.agentDir, "router.json"),
      JSON.stringify({
        mode: "active",
        tiers: { micro: [{ provider: "opencode-go", modelId: "hy4", effort: "max" }] },
      }),
    );
    await h.fire("session_start", { reason: "startup" });
    const direct = await h.route({ reason: "direct" });
    assert.equal(direct.model.id, "hy4");
    assert.equal(direct.thinkingLevel, "high");

    const previous = model("opencode-go", "non-reasoning", { reasoning: false });
    const fallback = harness({ authed: [] });
    await fallback.fire("session_start", { reason: "startup" });
    const route = await fallback.route({ reason: "direct", previous: { model: previous } });
    assert.equal(route.model, previous);
    assert.equal(route.thinkingLevel, "off");
  });

  it("clears a held quota group within one poll once the meter reports room, but not on an older reading", async () => {
    const u = usageHarness();
    const { h, requests } = u;
    await h.fire("session_start", { reason: "startup" });
    const first = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    assert.equal(first.model.provider, "opencode-go");
    await holdGoGroup(h, first);
    // The poll in flight was sent before the hold began: its reading cannot show the hold was wrong.
    requests[0]?.respond(roomyUsage());
    await eventuallyStatus(h, (text) => assert.match(text, /OpenCode Go allowance \(API\): 10% used/));
    assert.match(h.notes.at(-1), /cooldowns: group:opencode-go/);

    u.advance();
    const held = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    assert.equal(held.model.provider, "openai-codex");
    assert.equal(requests.length, 2);
    requests[1]?.respond(roomyUsage());
    await eventuallyStatus(h, (text) => assert.doesNotMatch(text, /group:opencode-go/));
    const next = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    assert.equal(next.model.provider, "opencode-go");
    await h.fire("session_shutdown");
    assert.ok(journaled(h.agentDir).some((e) => e.t === "cooldown" && e.key === "group:opencode-go" && !e.value));
  });

  it("clears a held openai-codex group within one poll once the Codex meter reports room", async (t) => {
    let now = 1_000_000_000;
    const agentDir = mkdtempSync(join(tmpdir(), "router-ext-"));
    writeFileSync(
      join(agentDir, "auth.json"),
      JSON.stringify({
        "openai-codex": {
          type: "oauth",
          access: "test-token",
          refresh: "r",
          expires: now + 86_400_000,
          accountId: "a",
        },
      }),
    );
    /** @type {((response: Response) => void)[]} */
    const pending = [];
    const h = harness({
      agentDir,
      env: { PI_ROUTER_CODEX_USAGE: "1" },
      now: () => now,
      answers: { ...IMPLEMENT, risk: answer("high") },
      config: { mode: "active", costExponent: 0 },
      usageFetch: () => new Promise((respond) => pending.push(respond)),
    });
    t.after(() => h.fire("session_shutdown"));
    await h.fire("session_start", { reason: "startup" });
    const first = await h.route({ reason: "user", messages: h.user("rewrite the scheduler") });
    assert.equal(first.model.provider, "openai-codex");
    await h.fire("after_provider_response", { status: 429, headers: { "retry-after": String(3 * 86_400) } });
    await h.route({
      reason: "retry",
      state: first.state,
      failed: {
        model: first.model,
        thinkingLevel: first.thinkingLevel,
        message: { errorMessage: "You have hit your ChatGPT usage limit", timestamp: 1 },
      },
    });
    await h.command().handler("status", h.ctx);
    assert.match(h.notes.at(-1), /cooldowns: group:openai-codex/);

    now += 60_000;
    const room = () =>
      Response.json({
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: { used_percent: 10, reset_at: Math.floor((now + 3_600_000) / 1_000) },
          secondary_window: { used_percent: 20, reset_at: Math.floor((now + 86_400_000) / 1_000) },
        },
      });
    // Some watch backends abort the first poll; answer every request and prompt until a reading lands.
    await eventuallyStatus(h, (text) => {
      for (const respond of pending.splice(0)) respond(room());
      void h.fire("input", { text: "go ahead" });
      assert.doesNotMatch(text, /group:openai-codex/);
    });
    assert.equal(h.credentialCalls, 0);
  });

  it("uses the stated Go reset instead of guessing a quota cooldown", async () => {
    const { h } = usageHarness();
    await h.fire("session_start", { reason: "startup" });
    const first = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    assert.equal(first.model.provider, "opencode-go");
    const retry = await h.route({
      reason: "retry",
      state: first.state,
      failed: {
        model: first.model,
        thinkingLevel: first.thinkingLevel,
        message: { errorMessage: "OpenCode Go usage limit reached (weekly, resets in 3m)", timestamp: 1 },
      },
    });
    assert.equal(retry.model.provider, "openai-codex");
    await h.fire("session_shutdown");
    const holds = journaled(h.agentDir).filter((e) => e.t === "cooldown" && e.key === "group:opencode-go");
    assert.equal(holds.at(-1)?.value?.until, 1_000_180_000);
  });

  it("journals a shorter stated Go reset when a probe reports it", async () => {
    let now = 1_000_000_000;
    const h = harness({ answers: IMPLEMENT, config: { mode: "active", costExponent: 0 }, now: () => now });
    await h.fire("session_start", { reason: "startup" });
    const first = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    await holdGoGroup(h, first);
    now += 30 * 60_000;
    const probe = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    assert.equal(probe.model.provider, "opencode-go");
    await h.route({
      reason: "retry",
      state: probe.state,
      failed: {
        model: probe.model,
        thinkingLevel: probe.thinkingLevel,
        message: { errorMessage: "OpenCode Go usage limit reached (weekly, resets in 21h 3m)", timestamp: 2 },
      },
    });
    await h.fire("session_shutdown");
    const holds = journaled(h.agentDir).filter((e) => e.t === "cooldown" && e.key === "group:opencode-go");
    assert.deepEqual(
      holds.slice(-2).map((e) => e.value?.until ?? null),
      [null, now + 75_780_000],
    );
  });

  it("moves a held quota group's end to the reset the meter reports when it is exhausted", async () => {
    const u = usageHarness();
    const { h, requests } = u;
    await h.fire("session_start", { reason: "startup" });
    const first = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    await holdGoGroup(h, first);
    requests[0]?.respond(exhaustedUsage());
    await eventuallyStatus(h, (text) => assert.match(text, /OpenCode Go allowance \(API\): 100% used/));
    u.advance();
    await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    assert.equal(requests.length, 2);
    // Resets 2 minutes after the first poll: far sooner than the three-day retry-after.
    const reset = new Date(1_000_120_000).toISOString();
    requests[1]?.respond(exhaustedUsage());
    await eventuallyStatus(h, (text) => assert.ok(text.includes(`group:opencode-go until ${reset}`), text));
    await h.fire("session_shutdown");
    // Shortened with a clear and then the new hold, so the shared ledger does not keep the longer one.
    const events = journaled(h.agentDir).filter((e) => e.t === "cooldown" && e.key === "group:opencode-go");
    assert.deepEqual(
      events.slice(-2).map((e) => e.value?.until ?? null),
      [null, Date.parse(reset)],
    );
  });

  it("probes a held quota group after the probe interval and clears the hold when the probe succeeds", async () => {
    let now = 1_000_000_000;
    const h = harness({ answers: IMPLEMENT, config: { mode: "active", costExponent: 0 }, now: () => now });
    await h.fire("session_start", { reason: "startup" });
    const first = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    await holdGoGroup(h, first);
    await h.command().handler("status", h.ctx);
    const since = "set 1970-01-12T13:46:40.000Z";
    assert.match(h.notes.at(-1), /group:opencode-go until 1970-01-15T13:46:40\.000Z \(quota, streak 2, set /);
    assert.ok(h.notes.at(-1).includes(`${since}, next probe 1970-01-12T14:16:40.000Z)`));

    now += 29 * 60_000;
    const early = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    assert.equal(early.model.provider, "openai-codex");
    now += 60_000;
    const probe = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    assert.equal(probe.model.provider, "opencode-go");
    await eventuallyStatus(h, (text) => assert.match(text, /next probe 1970-01-12T15:16:40\.000Z/));
    // The probe's own response is the success that clears the hold.
    await h.fire("after_provider_response", { status: 200, headers: {} });
    await h.command().handler("status", h.ctx);
    assert.doesNotMatch(h.notes.at(-1), /group:opencode-go/);
    const next = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    assert.equal(next.model.provider, "opencode-go");
    await h.fire("session_shutdown");
    // The marker is journaled, so other instances hold off for the next interval too.
    const markers = journaled(h.agentDir).filter((e) => e.key === "group:opencode-go" && e.value?.probes);
    assert.deepEqual(
      markers.map((e) => [e.value.probes, e.value.probeAt]),
      [[1, 1_000_000_000 + 30 * 60_000]],
    );
  });

  it("re-holds a quota group when its probe fails and waits twice as long for the next", async () => {
    let now = 1_000_000_000;
    const h = harness({ answers: IMPLEMENT, config: { mode: "active", costExponent: 0 }, now: () => now });
    await h.fire("session_start", { reason: "startup" });
    const first = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    await holdGoGroup(h, first);
    now += 30 * 60_000;
    const probe = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    assert.equal(probe.model.provider, "opencode-go");
    const retry = await h.route({
      reason: "retry",
      state: probe.state,
      failed: {
        model: probe.model,
        thinkingLevel: probe.thinkingLevel,
        message: { errorMessage: "GoUsageLimitError: weekly limit reached", timestamp: 2 },
      },
    });
    assert.equal(retry.model.provider, "openai-codex");
    await h.command().handler("status", h.ctx);
    assert.match(h.notes.at(-1), /group:opencode-go until \S+ \(quota, streak 3, set 1970-01-12T13:46:40\.000Z/);

    now += 31 * 60_000;
    const held = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    assert.equal(held.model.provider, "openai-codex");
    now += 30 * 60_000;
    const next = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    assert.equal(next.model.provider, "opencode-go");
    await h.fire("session_shutdown");
  });

  it("keeps a probe's history when its stream fails after a 2xx status", async () => {
    let now = 1_000_000_000;
    const h = harness({ answers: IMPLEMENT, config: { mode: "active", costExponent: 0 }, now: () => now });
    await h.fire("session_start", { reason: "startup" });
    const first = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    await holdGoGroup(h, first);
    now += 30 * 60_000;
    const probe = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    assert.equal(probe.model.provider, "opencode-go");
    await h.fire("after_provider_response", { status: 200, headers: {} });
    await h.route({
      reason: "retry",
      state: probe.state,
      failed: {
        model: probe.model,
        thinkingLevel: probe.thinkingLevel,
        message: { errorMessage: "GoUsageLimitError: weekly limit reached", timestamp: 2 },
      },
    });
    await h.command().handler("status", h.ctx);
    // The streak, start and probe count carry on: the next probe waits the doubled interval.
    assert.ok(
      h.notes.at(-1).includes("(quota, streak 3, set 1970-01-12T13:46:40.000Z, next probe 1970-01-12T15:16:40.000Z)"),
      h.notes.at(-1),
    );
    await h.fire("session_shutdown");
  });

  it("starts a fresh hold when a later tool-call turn fails, not the hold a successful probe cleared", async () => {
    let now = 1_000_000_000;
    const h = harness({ answers: IMPLEMENT, config: { mode: "active", costExponent: 0 }, now: () => now });
    await h.fire("session_start", { reason: "startup" });
    const first = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    await holdGoGroup(h, first);
    now += 30 * 60_000;
    const probe = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    await h.fire("after_provider_response", { status: 200, headers: {} });
    const turn = await h.route({ reason: "continuation", state: probe.state, previous: { model: probe.model } });
    assert.equal(turn.model.provider, "opencode-go");
    await h.fire("after_provider_response", { status: 429, headers: {} });
    await h.route({
      reason: "retry",
      state: probe.state,
      failed: {
        model: probe.model,
        thinkingLevel: probe.thinkingLevel,
        message: { errorMessage: "429", timestamp: 3 },
      },
    });
    await h.command().handler("status", h.ctx);
    // A one-minute rate-limit hold of its own, not the old three-day hold and its probe history.
    assert.ok(
      h.notes.at(-1).includes("group:opencode-go until 1970-01-12T14:17:40.000Z (rate_limit, streak 0"),
      h.notes.at(-1),
    );
    await h.fire("session_shutdown");
  });

  it("never probes a held quota group from an out-of-loop request", async () => {
    let now = 1_000_000_000;
    const h = harness({ answers: IMPLEMENT, config: { mode: "active", costExponent: 0 }, now: () => now });
    await h.fire("session_start", { reason: "startup" });
    const first = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    await holdGoGroup(h, first);
    now += 60 * 60_000;
    const direct = await h.route({ reason: "direct" });
    assert.notEqual(direct.model.provider, "opencode-go");
    const probe = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    assert.equal(probe.model.provider, "opencode-go");
    await h.fire("session_shutdown");
  });

  it("holds the whole quota group after a quota error and falls back across providers", async () => {
    // Position order starts on opencode-go, so the fallback crosses providers.
    const h = harness({ answers: IMPLEMENT, config: { costExponent: 0 } });
    await h.fire("session_start", { reason: "startup" });
    await h.command().handler("active", h.ctx);
    const first = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    const retry = await h.route({
      reason: "retry",
      state: first.state,
      failed: {
        model: first.model,
        thinkingLevel: first.thinkingLevel,
        message: { errorMessage: "GoUsageLimitError: weekly limit reached", timestamp: 1 },
      },
    });
    assert.equal(retry.model.provider, "openai-codex");
    assert.equal(retry.thinkingLevel, "medium");
    assert.equal(retry.state.lease.route.relativeIntelligence, 52);
    await h.fire("session_shutdown");
    assert.ok(journaled(h.agentDir).some((e) => e.t === "cooldown" && e.key === "group:opencode-go" && e.value));
  });

  it("keeps context overflow out of cooldowns during both retry and agent_end", async () => {
    // Position order starts on opencode-go, so the fallback crosses providers.
    const h = harness({ answers: IMPLEMENT, config: { costExponent: 0 } });
    await h.fire("session_start", { reason: "startup" });
    await h.command().handler("active", h.ctx);
    const first = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    const overflow = {
      role: "assistant",
      provider: first.model.provider,
      model: first.model.id,
      stopReason: "error",
      errorMessage: "prompt is too long: 213462 tokens > 200000 maximum",
      timestamp: 1,
      usage: { input: 0, cacheRead: 0, totalTokens: 0 },
    };
    await h.fire("agent_end", { messages: [overflow] });
    await h.command().handler("status", h.ctx);
    assert.doesNotMatch(h.notes.at(-1) ?? "", /cooldowns:/);

    const retry = await h.route({
      reason: "retry",
      state: first.state,
      failed: { model: first.model, thinkingLevel: first.thinkingLevel, message: overflow },
    });
    assert.equal(retry.model, first.model);
    assert.equal(retry.thinkingLevel, first.thinkingLevel);
    await h.command().handler("status", h.ctx);
    assert.doesNotMatch(h.notes.at(-1) ?? "", /cooldowns:/);

    await h.fire("agent_end", { messages: [{ ...overflow, timestamp: 2, errorMessage: "gateway timeout" }] });
    await h.command().handler("status", h.ctx);
    assert.match(h.notes.at(-1) ?? "", /cooldowns: opencode-go\/gemini-4-argon/);
  });

  it("keeps an unsaved cooldown when a new session starts within the save delay", async () => {
    // Position order starts on opencode-go, so the fallback crosses providers.
    const h = harness({ answers: IMPLEMENT, config: { costExponent: 0 } });
    await h.fire("session_start", { reason: "startup" });
    await h.command().handler("active", h.ctx);
    const first = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    await h.route({
      reason: "retry",
      state: first.state,
      failed: {
        model: first.model,
        thinkingLevel: first.thinkingLevel,
        message: { errorMessage: "GoUsageLimitError: weekly limit reached", timestamp: 1 },
      },
    });
    await h.fire("session_start", { reason: "new" });
    await h.command().handler("status", h.ctx);
    assert.match(h.notes.at(-1) ?? "", /group:opencode-go/);
  });

  it("drops candidates without credentials and reports them", async () => {
    const h = harness({ answers: IMPLEMENT, authed: ["openai-codex"] });
    await h.fire("session_start", { reason: "startup" });
    await h.command().handler("active", h.ctx);
    const route = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    assert.equal(route.model.provider, "openai-codex");
    await h.command().handler("", h.ctx);
    assert.match(h.notes.at(-1) ?? "", /opencode-go\/gemini-4-argon@high \(no credentials\)/);
    assert.match(h.notes.at(-1) ?? "", /opencode\/jev-1\.13-free=skipped\(no credentials\)/);
  });

  for (const [text, retained, vision] of /** @type {const} */ ([
    ["What color was the label in that image?", true, true],
    ["What color was the label in the image?", true, true],
    ["What color was the label in that image?", false, false],
    ["What color was the label in the image?", false, false],
    ["new task: add a retry flag", true, false],
  ])) {
    it(`routes and retries ${JSON.stringify(text)} ${retained ? "with" : "without"} image history`, async () => {
      const h = harness({
        answers: IMPLEMENT,
        config: { mode: "active", costExponent: 0 },
        catalog: CATALOG.map((entry) => (entry.provider === "opencode-go" ? { ...entry, input: ["text"] } : entry)),
      });
      await h.fire("session_start", { reason: "startup" });
      const history = [{ role: "user", content: [{ type: "image", mimeType: "image/png", data: "AA==" }] }];
      const messages = [...(retained ? history : []), ...h.user(text)];
      const initial = await h.route({ reason: "user", messages });
      // Use the same failed vision route in every case so retry filtering is tested independently.
      const visual = await h.route({ reason: "user", messages: history });
      const retry = await h.route({
        reason: "retry",
        state: visual.state,
        messages,
        failed: {
          model: visual.model,
          thinkingLevel: visual.thinkingLevel,
          message: { errorMessage: "gateway timeout", timestamp: 1 },
        },
      });
      assert.notEqual(retry.model.id, visual.model.id);
      assert.deepEqual(
        { initial: initial.model.input.includes("image"), retry: retry.model.input.includes("image") },
        { initial: vision, retry: vision },
      );
    });
  }

  it("reuses the classification started by the input hook", async () => {
    const h = harness({ answers: IMPLEMENT });
    await h.fire("session_start", { reason: "startup" });
    await h.fire("input", { text: "add a retry flag across the client", source: "interactive" });
    await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    assert.equal(h.classifyCalls, 1);
  });

  it("keeps a queued follow-up in the task if Pi delivers it before settling", async () => {
    const h = harness({ answers: IMPLEMENT });
    await h.fire("session_start", { reason: "startup" });
    const first = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    const calls = h.classifyCalls;
    const text = "new task: document the build process";
    await h.fire("input", { text, source: "interactive", streamingBehavior: "followUp" });
    // Pi can start another agent run for queued input after an early agent_end.
    await h.fire("agent_end", { messages: [] });
    const next = await h.route({ reason: "user", state: first.state, messages: h.user(text) });
    assert.equal(next.state.lease.taskId, first.state.lease.taskId);
    assert.equal(h.classifyCalls, calls);
  });

  it("routes a new task normally after earlier steering was discarded", async () => {
    const h = harness({ answers: IMPLEMENT });
    await h.fire("session_start", { reason: "startup" });
    const first = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    await h.fire("input", { text: "also add logging", source: "interactive", streamingBehavior: "steer" });
    await h.fire("agent_end", { messages: [] });
    await h.fire("agent_settled", { aborted: true });
    const calls = h.classifyCalls;
    const text = "new task: document the build process";
    await h.fire("input", { text, source: "interactive" });
    const next = await h.route({ reason: "user", state: first.state, messages: h.user(text) });
    assert.notEqual(next.state.lease.taskId, first.state.lease.taskId);
    assert.equal(h.classifyCalls, calls + 1);
  });

  it("skips the classifier when the rules pre-pass settles the turn", async () => {
    const h = harness({ answers: IMPLEMENT });
    await h.fire("session_start", { reason: "startup" });
    const first = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    h.entries.push({
      type: "custom",
      customType: "pi.virtual-model-state",
      data: { provider: "router", modelId: "auto", state: first.state },
    });
    const calls = h.classifyCalls;
    await h.fire("input", { text: "go ahead", source: "interactive" });
    const next = await h.route({ reason: "user", state: first.state, messages: h.user("go ahead") });
    assert.equal(h.classifyCalls, calls);
    assert.equal(next.state.lease.taskId, first.state.lease.taskId);
  });

  it("writes JSONL route events without prompt text", async () => {
    const h = harness({ answers: IMPLEMENT });
    await h.fire("session_start", { reason: "startup" });
    await h.route({ reason: "user", messages: h.user("secret prompt text") });
    const path = join(h.agentDir, "router", "events.jsonl");
    for (
      let attempt = 0;
      attempt < 100 && !(existsSync(path) && readFileSync(path, "utf8").includes('"kind":"route"'));
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const log = readFileSync(path, "utf8");
    assert.match(log, /"kind":"route"/);
    assert.doesNotMatch(log, /secret prompt text/);
  });

  it("logs classifier failures as fixed kinds, never raw error text", async () => {
    const h = harness();
    h.ctx.modelRegistry.classify = async () => ({
      stopReason: "error",
      errorMessage: "429 echo: secret prompt",
      answers: {},
    });
    await h.fire("session_start", { reason: "startup" });
    await h.route({ reason: "user", messages: h.user("secret prompt") });
    const path = join(h.agentDir, "router", "events.jsonl");
    // appendFile can create the file before the line lands: wait for the line itself.
    for (
      let attempt = 0;
      attempt < 100 && !(existsSync(path) && readFileSync(path, "utf8").includes('"kind":"route"'));
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const log = readFileSync(path, "utf8");
    assert.match(log, /"failure":"rate_limit"/);
    assert.doesNotMatch(log, /secret prompt/);
  });

  it("only counts repeated tool errors and intervening edits while router/auto is selected", async () => {
    const h = harness({ answers: IMPLEMENT });
    await h.fire("session_start", { reason: "startup" });
    await h.command().handler("active", h.ctx);
    const first = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    const error = { toolName: "bash", isError: true, content: [{ type: "text", text: "compile failed" }] };
    const edit = { toolName: "edit", isError: false, content: [] };
    const resume = () => h.route({ reason: "user", state: first.state, messages: h.user("go ahead") });

    h.ctx.model = { provider: "openai-codex", id: "gpt-6.2-sol" };
    for (const result of [error, edit, error]) await h.fire("tool_result", result);
    h.ctx.model = { provider: "router", id: "auto" };
    assert.equal((await resume()).state.lease.tier, "medium");

    for (const result of [error, edit, error]) await h.fire("tool_result", result);
    assert.equal((await resume()).state.lease.tier, "high");
  });

  it("ignores provider responses while another model is selected", async () => {
    const h = harness({ answers: IMPLEMENT });
    await h.fire("session_start", { reason: "startup" });
    await h.command().handler("active", h.ctx);
    await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    h.ctx.model = { provider: "openai-codex", id: "gpt-6.2-sol" };
    await h.fire("after_provider_response", {
      status: 200,
      headers: { "x-ratelimit-limit-requests": "10", "x-ratelimit-remaining-requests": "0" },
    });
    await h.fire("session_shutdown");
    assert.deepEqual(journaled(h.agentDir), []);
  });

  it("captures Claude usage from the actual routed continuation, not the original selection", async () => {
    const claude = model("claude-bridge", "claude-opus-5-5", { api: "claude-bridge", baseUrl: "claude-bridge" });
    const h = harness({ catalog: [...CATALOG, claude] });
    const response = {
      status: 200,
      headers: {
        "anthropic-ratelimit-unified-5h-utilization": "0.43",
        "anthropic-ratelimit-unified-5h-reset": "4600000",
      },
    };
    await h.fire("session_start", { reason: "startup" });
    const first = await h.route({ reason: "user", messages: h.user("Fix the next bug") });
    await h.fire("after_provider_response", response);
    await h.command().handler("status", h.ctx);
    assert.doesNotMatch(h.notes.at(-1), /Claude Code subscription/);
    await h.route({ reason: "continuation", state: first.state, previous: { model: claude } });
    await h.fire("after_provider_response", response);
    await h.command().handler("status", h.ctx);
    assert.match(h.notes.at(-1), /Claude Code subscription \(bridge\): 43% used/);
    await h.fire("session_start", { reason: "new" });
    await h.command().handler("status", h.ctx);
    assert.doesNotMatch(h.notes.at(-1), /Claude Code subscription/);
    await h.fire("session_shutdown");
    assert.deepEqual(journaled(h.agentDir), []);
  });

  it("captures a directly selected Claude bridge by default and honors the opt-out", async () => {
    for (const enabled of [true, false]) {
      const h = harness({ config: enabled ? {} : { claudeBridgeUsage: false } });
      h.ctx.model = model("claude-bridge", "claude-opus-5-5", { api: "claude-bridge", baseUrl: "claude-bridge" });
      await h.fire("session_start", { reason: "startup" });
      await h.fire("after_provider_response", {
        status: 200,
        headers: {
          "anthropic-ratelimit-unified-7d-utilization": "0.72",
          "anthropic-ratelimit-unified-7d-reset": "4600000",
        },
      });
      await h.command().handler("status", h.ctx);
      assert.equal(/Claude Code subscription \(bridge\): 72% used/.test(h.notes.at(-1)), enabled);
      await h.fire("session_shutdown");
    }
  });

  it("stops routing to Claude while its plan window is used up, and resumes when the meter shows room", async () => {
    const sonnet = claudeBridgeModel("claude-sonnet-5-5");
    const h = harness({ answers: IMPLEMENT, authed: ["claude-bridge", "openai-codex"], catalog: [...CATALOG, sonnet] });
    const dropped = async () => {
      await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
      await h.command().handler("status", h.ctx);
      return h.notes.at(-1) ?? "";
    };
    /** Reports a rate-limit event to the Claude route currently serving the turn. @param {number} utilization */
    const report = async (utilization) => {
      await h.route({ reason: "continuation", previous: { model: sonnet, thinkingLevel: "medium" } });
      await h.fire("after_provider_response", claudeRateLimit(utilization));
    };
    await h.fire("session_start", { reason: "startup" });
    assert.doesNotMatch(await dropped(), /claude-sonnet-5-5@medium \(quota exhausted\)/);
    await report(0.99);
    assert.match(await dropped(), /claude-bridge\/claude-sonnet-5-5@medium \(quota exhausted\)/);
    await report(0.2);
    assert.doesNotMatch(await dropped(), /claude-sonnet-5-5@medium \(quota exhausted\)/);
    await h.fire("session_shutdown");
  });

  it("ignores Claude rate-limit headers for routing when capture is turned off", async () => {
    const sonnet = claudeBridgeModel("claude-sonnet-5-5");
    const h = harness({
      answers: IMPLEMENT,
      authed: ["claude-bridge", "openai-codex"],
      catalog: [...CATALOG, sonnet],
      config: { claudeBridgeUsage: false },
    });
    await h.fire("session_start", { reason: "startup" });
    await h.route({ reason: "continuation", previous: { model: sonnet, thinkingLevel: "medium" } });
    await h.fire("after_provider_response", claudeRateLimit(0.99));
    await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    await h.command().handler("status", h.ctx);
    assert.doesNotMatch(h.notes.at(-1), /claude-sonnet-5-5@medium \(quota exhausted\)/);
    assert.doesNotMatch(h.notes.at(-1), /Claude Code subscription/);
    await h.fire("session_shutdown");
  });

  it("lifts a Claude quota hold only for a meter reading taken after the failure that set it", async () => {
    let clock = 1_000_000_000;
    const sonnet = claudeBridgeModel("claude-sonnet-5-5");
    const h = harness({
      authed: ["claude-bridge", "openai-codex"],
      catalog: [...CATALOG, sonnet],
      now: () => clock,
    });
    const holds = async () => {
      await h.command().handler("status", h.ctx);
      return /cooldowns: .*group:claude-bridge/.test(h.notes.at(-1) ?? "");
    };
    const report = async (/** @type {number} */ utilization) => {
      await h.route({ reason: "continuation", previous: { model: sonnet, thinkingLevel: "medium" } });
      await h.fire("after_provider_response", claudeRateLimit(utilization));
    };
    await h.fire("session_start", { reason: "startup" });
    // The bridge words an exhausted plan window like this; it holds the whole group.
    await h.fire("agent_end", {
      messages: [
        {
          role: "assistant",
          provider: "claude-bridge",
          model: "claude-sonnet-5-5",
          stopReason: "error",
          errorMessage: "Claude quota exceeded — rate limit (five_hour): You're out of extra usage",
          content: [],
          timestamp: 1,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        },
      ],
    });
    assert.equal(await holds(), true);
    // A reading from the same instant cannot say whether it predates the failure.
    await report(0.3);
    assert.equal(await holds(), true);
    clock += 1_000;
    await report(0.3);
    assert.equal(await holds(), false);
    await h.fire("session_shutdown");
  });

  it("keeps a Claude quota hold through the HTTP 200 the bridge reports for an exhausted plan", async () => {
    const sonnet = claudeBridgeModel("claude-sonnet-5-5");
    const prompt = "add a retry flag across the client";
    const rejected = {
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-representative-claim": "five_hour",
      "anthropic-ratelimit-unified-reset": BRIDGE_RESET_SECONDS,
    };
    // The bridge answers 200 whatever the plan says, so a 200 only clears the hold when the plan has room.
    for (const { name, headers, config, held } of [
      { name: "rejected plan", headers: rejected, config: {}, held: true },
      { name: "allowed but at its limit", headers: claudeRateLimit(0.99).headers, config: {}, held: true },
      {
        name: "rejected plan, capture turned off",
        headers: rejected,
        config: { claudeBridgeUsage: false },
        held: true,
      },
      { name: "plan with room", headers: claudeRateLimit(0.2).headers, config: {}, held: false },
    ]) {
      let clock = 1_000_000_000;
      const h = harness({
        answers: IMPLEMENT,
        authed: ["claude-bridge", "openai-codex"],
        catalog: [...CATALOG, sonnet],
        now: () => clock,
        // Shadow mode sends every request to the baseline, so the router has dispatched to Claude.
        config: {
          mode: "shadow",
          baseline: { provider: "claude-bridge", modelId: "claude-sonnet-5-5", effort: "medium" },
          ...config,
        },
      });
      await h.fire("session_start", { reason: "startup" });
      await h.fire("agent_end", {
        messages: [
          {
            role: "assistant",
            provider: "claude-bridge",
            model: "claude-sonnet-5-5",
            stopReason: "error",
            errorMessage: "Claude quota exceeded \u2014 rate limit (five_hour): You're out of extra usage",
            content: [],
            timestamp: 1,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
          },
        ],
      });
      clock += 1_000;
      const routed = await h.route({ reason: "user", messages: h.user(prompt) });
      assert.equal(routed.model.provider, "claude-bridge", name);
      await h.fire("after_provider_response", { status: 200, headers });
      await h.command().handler("status", h.ctx);
      assert.equal(/cooldowns: .*group:claude-bridge/.test(h.notes.at(-1) ?? ""), held, name);
      await h.fire("session_shutdown");
    }
  });

  it("does not carry an earlier Retry-After into a later failure through a 200 for an exhausted plan", async () => {
    let clock = 1_000_000_000;
    const sonnet = claudeBridgeModel("claude-sonnet-5-5");
    const h = harness({
      answers: IMPLEMENT,
      authed: ["claude-bridge", "openai-codex"],
      catalog: [...CATALOG, sonnet],
      now: () => clock,
      config: {
        mode: "shadow",
        baseline: { provider: "claude-bridge", modelId: "claude-sonnet-5-5", effort: "medium" },
      },
    });
    await h.fire("session_start", { reason: "startup" });
    await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    // A 429 with a long Retry-After, then (a new request) a 200 reporting an exhausted plan, then a plain failure.
    await h.fire("after_provider_response", { status: 429, headers: { "retry-after": "3600" } });
    clock += 1_000;
    await h.fire("after_provider_response", {
      status: 200,
      headers: {
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-representative-claim": "five_hour",
        "anthropic-ratelimit-unified-reset": BRIDGE_RESET_SECONDS,
      },
    });
    await h.fire("agent_end", {
      messages: [
        {
          role: "assistant",
          provider: "claude-bridge",
          model: "claude-sonnet-5-5",
          stopReason: "error",
          errorMessage: "temporary upstream error",
          content: [],
          timestamp: 2,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        },
      ],
    });
    await h.command().handler("status", h.ctx);
    const until = /cooldowns: .*?claude-bridge\/claude-sonnet-5-5 until (\S+)/.exec(h.notes.at(-1) ?? "")?.[1];
    assert.ok(until, "the failure should cool the route down");
    // The 200 was a new request: the earlier request's hour-long Retry-After is not this failure's.
    assert.ok(Date.parse(until) - clock < 10 * 60_000, `cooled until ${until}`);
    await h.fire("session_shutdown");
  });

  it("keeps a Claude hold through a header-less 200 while a fresh reading says the plan is exhausted", async () => {
    let clock = 1_000_000_000;
    const sonnet = claudeBridgeModel("claude-sonnet-5-5");
    const h = harness({
      answers: IMPLEMENT,
      authed: ["claude-bridge", "openai-codex"],
      catalog: [...CATALOG, sonnet],
      now: () => clock,
      config: {
        mode: "shadow",
        baseline: { provider: "claude-bridge", modelId: "claude-sonnet-5-5", effort: "medium" },
      },
    });
    await h.fire("session_start", { reason: "startup" });
    await h.fire("agent_end", {
      messages: [
        {
          role: "assistant",
          provider: "claude-bridge",
          model: "claude-sonnet-5-5",
          stopReason: "error",
          errorMessage: "Claude quota exceeded \u2014 rate limit (five_hour): You're out of extra usage",
          content: [],
          timestamp: 1,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        },
      ],
    });
    clock += 1_000;
    await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    await h.fire("after_provider_response", claudeRateLimit(0.99));
    clock += 10_000;
    // A 200 with no rate-limit headers says nothing about the plan, so it cannot contradict the fresh reading.
    await h.fire("after_provider_response", { status: 200, headers: {} });
    await h.command().handler("status", h.ctx);
    assert.match(h.notes.at(-1) ?? "", /cooldowns: .*group:claude-bridge/);
    await h.fire("session_shutdown");
  });

  it("keeps a Claude probe's history when its stream fails after a healthy 200", async () => {
    let clock = 1_000_000_000;
    const sonnet = claudeBridgeModel("claude-sonnet-5-5");
    const h = harness({
      answers: IMPLEMENT,
      authed: ["claude-bridge", "openai-codex"],
      catalog: [...CATALOG, sonnet],
      now: () => clock,
      config: {
        mode: "shadow",
        baseline: { provider: "claude-bridge", modelId: "claude-sonnet-5-5", effort: "medium" },
      },
    });
    await h.fire("session_start", { reason: "startup" });
    await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    await h.fire("after_provider_response", { status: 429, headers: { "retry-after": String(3 * 86_400) } });
    await h.fire("agent_end", {
      messages: [
        {
          role: "assistant",
          provider: "claude-bridge",
          model: "claude-sonnet-5-5",
          stopReason: "error",
          errorMessage: "Claude quota exceeded \u2014 rate limit (five_hour): You're out of extra usage",
          content: [],
          timestamp: 1,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        },
      ],
    });
    // Probe once the first 30-minute probe interval elapses.
    clock += 30 * 60_000;
    await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    // A 200 reporting 20% usage synchronously clears the hold via onSample, then the same request's stream fails.
    await h.fire("after_provider_response", claudeRateLimit(0.2));
    await h.fire("agent_end", {
      messages: [
        {
          role: "assistant",
          provider: "claude-bridge",
          model: "claude-sonnet-5-5",
          stopReason: "error",
          errorMessage: "Claude quota exceeded \u2014 rate limit (five_hour): You're out of extra usage",
          content: [],
          timestamp: 2,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        },
      ],
    });
    await h.command().handler("status", h.ctx);
    // The streak, start and probe count carry on: the next probe waits the doubled 60-minute interval.
    assert.ok(
      (h.notes.at(-1) ?? "").includes(
        "(quota, streak 3, set 1970-01-12T13:46:40.000Z, next probe 1970-01-12T15:16:40.000Z)",
      ),
      h.notes.at(-1),
    );
    await h.fire("session_shutdown");
  });

  it("routes around an exhausted Gemini pool but not around an exhausted Claude/GPT pool", async () => {
    const neon = antigravityModel("gemini-4-neon");
    const prompt = "add a retry flag across the client";
    for (const { gemini, thirdParty, excluded } of [
      { gemini: 0.99, thirdParty: 0, excluded: true },
      { gemini: 0.2, thirdParty: 1, excluded: false },
    ]) {
      const h = harness({
        answers: IMPLEMENT,
        authed: ["antigravity", "openai-codex"],
        catalog: [...CATALOG, neon],
        antigravityRun: async ({ args }) => ({
          code: 0,
          stdout: args[0] === "--version" ? "1.5.22" : agyUsage(gemini, thirdParty),
          stderr: "",
          timedOut: false,
        }),
      });
      await h.fire("session_start", { reason: "startup" });
      // The prompt starts the poll; routing never waits for it, so the reading lands before the next prompt.
      await h.fire("input", { text: prompt });
      await eventuallyStatus(h, (text) => {
        assert.match(text, /Antigravity CLI quota/);
      });
      await h.route({ reason: "user", messages: h.user(prompt) });
      await h.command().handler("status", h.ctx);
      assert.equal(/antigravity\/gemini-4-neon@medium \(quota exhausted\)/.test(h.notes.at(-1) ?? ""), excluded);
      await h.fire("session_shutdown");
    }
  });

  it("scopes an Antigravity group hold to the pools the router routes", async () => {
    const neon = antigravityModel("gemini-4-neon");
    const sonnet = antigravityModel("claude-sonnet-5-5");
    const prompt = "add a retry flag across the client";
    const bothPools = {
      tiers: {
        medium: [
          { provider: "antigravity", modelId: "gemini-4-neon", effort: "medium" },
          { provider: "antigravity", modelId: "claude-sonnet-5-5", effort: "medium" },
        ],
      },
    };
    // Gemini is used up (99 %) and Claude/GPT has room (20 %), with a hold already on the group.
    for (const { config, catalog, lifted } of [
      // A Claude/GPT route shares the group's hold, and its pool has room: the hold lifts. Gemini routes stay out on
      // their own fraction.
      { config: bothPools, catalog: [...CATALOG, neon, sonnet], lifted: true },
      // Only Gemini routes exist (the default): the Claude/GPT pool's room is irrelevant and the hold stays.
      { config: {}, catalog: [...CATALOG, neon, sonnet], lifted: false },
      // The Claude/GPT route is configured but the router cannot use it (it is not in the catalog), so its pool's room
      // is irrelevant too.
      { config: bothPools, catalog: [...CATALOG, neon], lifted: false },
    ]) {
      let clock = 1_000_000_000;
      const h = harness({
        config,
        authed: ["antigravity", "openai-codex"],
        catalog,
        now: () => clock,
        antigravityRun: async ({ args }) => ({
          code: 0,
          stdout: args[0] === "--version" ? "1.5.22" : agyUsage(0.99, 0.2),
          stderr: "",
          timedOut: false,
        }),
      });
      await h.fire("session_start", { reason: "startup" });
      await h.fire("agent_end", {
        messages: [
          {
            role: "assistant",
            provider: "antigravity",
            model: "gemini-4-neon",
            stopReason: "error",
            errorMessage: "agy rate limit (ResourceExhausted): Antigravity quota exhausted; resets in 2h",
            content: [],
            timestamp: 1,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
          },
        ],
      });
      await h.command().handler("status", h.ctx);
      assert.match(h.notes.at(-1), /cooldowns: .*group:antigravity/, "the failure should hold the group");
      // The poll starts after the failure, so its reading can say something about it.
      clock += 1_000;
      await h.fire("input", { text: prompt });
      await eventuallyStatus(h, (text) => {
        assert.match(text, /Antigravity CLI quota/);
      });
      assert.equal(/cooldowns: .*group:antigravity/.test(h.notes.at(-1) ?? ""), !lifted);
      await h.fire("session_shutdown");
    }
  });

  it("refreshes Antigravity CLI quota in the background for native bridge routes only", async () => {
    const gemini = model("antigravity", "gemini-4-neon", { api: "agy-bridge", baseUrl: "agy-bridge://antigravity" });
    /** @type {string[][]} */
    const calls = [];
    const sample = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [{ name: "Gemini", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.69 }] }],
        },
      },
    });
    const h = harness({
      authed: ["antigravity"],
      catalog: [...CATALOG, gemini],
      antigravityRun: async ({ args }) => {
        calls.push([...args]);
        return { code: 0, stdout: args[0] === "--version" ? "1.5.22" : sample, stderr: "", timedOut: false };
      },
    });
    await h.fire("session_start", { reason: "startup" });
    await h.command().handler("status", h.ctx);
    assert.deepEqual(calls, []);
    // A steering input must not go through classifier preparation but can refresh the usage meter.
    await h.fire("input", { text: "continue", streamingBehavior: "steer" });
    await eventuallyStatus(h, (text) => {
      assert.match(text, /Antigravity CLI quota \(host account\): Gemini 31% used/);
    });
    await h.fire("input", { text: "continue", streamingBehavior: "steer" });
    assert.deepEqual(calls, [["--version"], ["usage", "--output-format", "json"]]);
    h.ctx.model = CATALOG[0];
    await h.fire("model_select");
    await h.command().handler("status", h.ctx);
    assert.doesNotMatch(h.notes.at(-1), /Antigravity CLI quota/);
    await h.fire("session_shutdown");
    assert.deepEqual(journaled(h.agentDir), []);
  });

  it("refreshes the Antigravity meter on a turn that never fires the input hook", async () => {
    const neon = antigravityModel("gemini-4-neon");
    const prompt = "add a retry flag across the client";
    const h = harness({
      answers: IMPLEMENT,
      authed: ["antigravity", "openai-codex"],
      catalog: [...CATALOG, neon],
      antigravityRun: async ({ args }) => ({
        code: 0,
        stdout: args[0] === "--version" ? "1.5.22" : agyUsage(0.3, 0),
        stderr: "",
        timedOut: false,
      }),
    });
    await h.fire("session_start", { reason: "startup" });
    // Programmatic turns (sendUserMessage, queued subagent deliveries) reach the router without an `input` event, as
    // they do for the Go and Codex meters, which `routeUser` refreshes itself.
    await h.route({ reason: "user", messages: h.user(prompt) });
    await eventuallyStatus(h, (text) => {
      assert.match(text, /Antigravity CLI quota/);
    });
    await h.fire("session_shutdown");
  });

  it("does not poll Antigravity when disabled even with the native model selected", async () => {
    let calls = 0;
    const h = harness({
      config: { antigravityUsagePollMs: 0 },
      antigravityRun: async () => {
        calls++;
        throw new Error("polling is disabled");
      },
    });
    h.ctx.model = model("antigravity", "gemini-4-neon", { api: "agy-bridge", baseUrl: "agy-bridge://antigravity" });
    await h.fire("session_start", { reason: "startup" });
    await h.fire("input", { text: "continue" });
    await h.fire("session_shutdown");
    assert.equal(calls, 0);
  });

  it("records usage while another model is selected, without routing side effects", async () => {
    const h = harness();
    await h.fire("session_start", { reason: "startup" });
    h.ctx.model = { provider: "openai-codex", id: "gpt-6.2-sol" };
    await h.fire("agent_end", { messages: [codexReply(1)] });
    await h.fire("session_shutdown");
    assert.deepEqual(
      journaled(h.agentDir).map((e) => [e.t, e.key, e.tokens]),
      [["usage", "openai-codex/gpt-6.2-sol", 100]],
    );
    assert.equal(existsSync(join(h.agentDir, "router", "events.jsonl")), false);
  });

  it("shares usage between processes through journals and one folded aggregate", async () => {
    const a = harness();
    const b = harness({ agentDir: a.agentDir });
    await a.fire("session_start", { reason: "startup" });
    await b.fire("session_start", { reason: "startup" });
    await a.fire("agent_end", { messages: [codexReply(1)] });
    await b.fire("agent_end", { messages: [codexReply(2), codexReply(3)] });
    await a.fire("session_shutdown");
    await b.fire("session_shutdown");
    assert.equal(readdirSync(join(a.agentDir, "router", "quota", "journals")).length, 2);
    // A later process folds both journals at startup.
    const c = harness({ agentDir: a.agentDir });
    await c.fire("session_start", { reason: "startup" });
    await eventually(() => {
      const usage = aggregate(a.agentDir).usage.reduce(
        (/** @type {number} */ sum, /** @type {any} */ b) => sum + b.count,
        0,
      );
      assert.equal(usage, 3);
      // The holder releases the lease just after its commit.
      assert.deepEqual(
        readdirSync(join(a.agentDir, "router", "quota")).filter((f) => f.endsWith(".tmp") || f.includes("lease")),
        [],
      );
    });
    await c.fire("session_shutdown");
  });

  it("keeps a local cooldown when the ledger cannot be written", async (t) => {
    const h = harness({ answers: IMPLEMENT, config: { costExponent: 0 } });
    const dir = join(h.agentDir, "router", "quota");
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o500); // neither journals nor the aggregate can be created
    t.after(() => chmodSync(dir, 0o700));
    try {
      writeFileSync(join(dir, "probe"), "");
      rmSync(join(dir, "probe"));
      t.skip("directory permissions are not enforced for this user");
      return;
    } catch {
      // Writes are denied, as the test needs.
    }
    await h.fire("session_start", { reason: "startup" });
    await h.command().handler("active", h.ctx);
    const first = await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    await h.route({
      reason: "retry",
      state: first.state,
      failed: {
        model: first.model,
        thinkingLevel: first.thinkingLevel,
        message: { errorMessage: "GoUsageLimitError: weekly limit reached", timestamp: 1 },
      },
    });
    await h.fire("session_shutdown");
    await h.fire("session_start", { reason: "new" });
    await settle(); // the refresh fails again in the background
    await h.command().handler("status", h.ctx);
    assert.match(h.notes.at(-1) ?? "", /group:opencode-go/);
    assert.ok(!journaled(h.agentDir).some((e) => e.key === "group:opencode-go"));
    // Once the directory is writable the same instance journals it.
    chmodSync(dir, 0o700);
    await h.fire("session_start", { reason: "new" });
    await eventually(() => assert.ok(journaled(h.agentDir).some((e) => e.key === "group:opencode-go")));
    await h.fire("session_shutdown");
  });

  it("does not overwrite an aggregate it cannot read", async (t) => {
    const h = harness();
    const path = join(h.agentDir, "router", "quota", "aggregate.json");
    mkdirSync(path, { recursive: true }); // reading a directory fails with EISDIR, not ENOENT
    t.after(() => rmSync(path, { recursive: true, force: true }));
    await h.fire("session_start", { reason: "startup" });
    await h.fire("agent_end", { messages: [codexReply(1)] });
    await settle();
    await h.fire("session_shutdown");
    assert.ok(statSync(path).isDirectory());
    assert.deepEqual(h.notes, []);
  });

  it("replaces a corrupt aggregate silently, folding again from the journals", async () => {
    const h = harness();
    mkdirSync(join(h.agentDir, "router", "quota"), { recursive: true });
    writeFileSync(join(h.agentDir, "router", "quota", "aggregate.json"), "{not json");
    await h.fire("session_start", { reason: "startup" });
    await h.fire("agent_end", { messages: [codexReply(1)] });
    await h.fire("session_shutdown");
    await h.fire("session_start", { reason: "new" });
    await eventually(() => assert.equal(aggregate(h.agentDir).usage[0]?.count, 1));
    assert.deepEqual(h.notes, []);
    await h.fire("session_shutdown");
  });

  it("migrates the single-file ledger of earlier versions", async () => {
    const h = harness();
    const legacy = join(h.agentDir, "router", "quota.json");
    mkdirSync(dirname(legacy), { recursive: true });
    const record = {
      id: "r",
      at: Date.now(),
      group: "openai-codex",
      key: "openai-codex/gpt-6.2-sol",
      units: 1,
      tokens: 1,
    };
    writeFileSync(legacy, JSON.stringify({ version: 1, records: [record], cooldowns: {}, observed: {} }));
    await h.fire("session_start", { reason: "startup" });
    await eventually(() => assert.ok(existsSync(`${legacy}.migrated`)));
    assert.equal(aggregate(h.agentDir).usage[0].count, 1);
    await h.fire("session_shutdown");
  });

  it("loads the new branch's settings on /tree navigation", async () => {
    const h = harness();
    await h.fire("session_start", { reason: "startup" });
    await h.command().handler("pin high", h.ctx);
    h.entries.length = 0;
    await h.fire("session_tree", {});
    await h.command().handler("status", h.ctx);
    assert.match(h.notes.at(-1) ?? "", /pin: auto\/auto/);
  });

  it("reads project config from .pi/router.json", async () => {
    const h = harness();
    const projectDir = join(h.agentDir, ".pi");
    (await import("node:fs")).mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, "router.json"),
      JSON.stringify({
        mode: "active",
        tiers: { micro: [{ provider: "opencode-go", modelId: "deepseek-v4.1-flash", effort: "max" }] },
      }),
    );
    await h.fire("session_start", { reason: "startup" });
    const route = await h.route({ reason: "direct" });
    assert.equal(route.model.id, "deepseek-v4.1-flash");
  });

  it("handles /route escalate errors before any route or while a tier is pinned", async () => {
    const h = harness({
      answers: {
        intent: answer("answer"),
        horizon: answer("one_reply"),
        risk: answer("low"),
        continuity: answer("new"),
      },
    });
    await h.fire("session_start", { reason: "startup" });

    await h.command().handler("escalate", h.ctx);
    assert.deepEqual(h.notifications.at(-1), { message: "Nothing routed yet", level: "warning" });

    await h.route({ reason: "user", messages: h.user("what is this?") });
    await h.command().handler("pin low", h.ctx);
    await h.command().handler("escalate", h.ctx);
    assert.equal(h.notifications.at(-1)?.level, "error");
    assert.match(h.notifications.at(-1)?.message ?? "", /pinned.*unpin first/i);

    await h.command().handler("status", h.ctx);
    assert.match(h.notes.at(-1) ?? "", /pin: low\/auto/);
    assert.doesNotMatch(h.notes.at(-1) ?? "", /floor:/);

    await h.command().handler("pin auto", h.ctx);
    await h.command().handler("effort medium", h.ctx);
    await h.command().handler("escalate", h.ctx);
    assert.deepEqual(h.notifications.at(-1), { message: "Escalated task tier from micro to low", level: "info" });
  });

  it("escalates one tier at a time for the current task without pinning and errors at high", async () => {
    const trivial = {
      intent: answer("answer"),
      horizon: answer("one_reply"),
      risk: answer("low"),
      continuity: answer("same"),
    };
    const h = harness({ answers: trivial });
    await h.fire("session_start", { reason: "startup" });
    const first = await h.route({ reason: "user", messages: h.user("what does foo return?") });
    assert.equal(first.state.lease.tier, "micro");

    await h.command().handler("escalate", h.ctx);
    assert.deepEqual(h.notifications.at(-1), { message: "Escalated task tier from micro to low", level: "info" });
    assert.match(h.status.router ?? "", /floor:low/);

    await h.command().handler("escalate", h.ctx);
    assert.deepEqual(h.notifications.at(-1), { message: "Escalated task tier from low to medium", level: "info" });
    assert.match(h.status.router ?? "", /floor:medium/);

    // /route status reports the floor without pinning; follow-up routes at medium.
    await h.command().handler("status", h.ctx);
    assert.match(h.notes.at(-1) ?? "", /pin: auto\/auto {2}floor: medium/);

    const followUp = await h.route({ reason: "user", state: first.state, messages: h.user("go ahead") });
    assert.equal(followUp.state.lease.tier, "medium");
    assert.equal(followUp.state.lease.taskId, first.state.lease.taskId);

    await h.command().handler("escalate", h.ctx);
    assert.deepEqual(h.notifications.at(-1), { message: "Escalated task tier from medium to high", level: "info" });

    await h.command().handler("escalate", h.ctx);
    assert.deepEqual(h.notifications.at(-1), { message: "Already at the maximum tier (high)", level: "error" });

    // Classified same-task follow-up also honors the escalated tier.
    const escalated = await h.route({
      reason: "user",
      state: followUp.state,
      messages: h.user("explain the edge cases too"),
    });
    assert.equal(escalated.state.lease.tier, "high");
    assert.equal(escalated.state.lease.taskId, first.state.lease.taskId);

    await h.command().handler("escalate", h.ctx);
    assert.deepEqual(h.notifications.at(-1), { message: "Already at the maximum tier (high)", level: "error" });

    // A new task drops the manual escalation rather than pinning across tasks.
    const nextTask = await h.route({
      reason: "user",
      state: escalated.state,
      messages: h.user("new task: what does bar return?"),
    });
    assert.equal(nextTask.state.lease.manualFloor, undefined);
    assert.notEqual(nextTask.state.lease.taskId, first.state.lease.taskId);

    // /route reset clears pending boundaries/escalations and starts the next turn at micro.
    await h.command().handler("reset", h.ctx);
    await h.command().handler("escalate", h.ctx);
    assert.deepEqual(h.notifications.at(-1), { message: "Nothing routed yet", level: "warning" });
    const afterReset = await h.route({
      reason: "user",
      state: nextTask.state,
      messages: h.user("what does baz return?"),
    });
    assert.equal(afterReset.state.lease.tier, "micro");
    assert.equal(afterReset.state.lease.manualFloor, undefined);

    // /route reset also clears a pending escalation before the next turn runs.
    await h.command().handler("escalate", h.ctx);
    assert.deepEqual(h.notifications.at(-1), { message: "Escalated task tier from micro to low", level: "info" });
    await h.command().handler("reset", h.ctx);
    const afterSecondReset = await h.route({
      reason: "user",
      state: afterReset.state,
      messages: h.user("what does qux return?"),
    });
    assert.equal(afterSecondReset.state.lease.tier, "micro");
    assert.equal(afterSecondReset.state.lease.manualFloor, undefined);
  });

  it("escalates a resumed branch lease and clears pending escalation on /tree", async () => {
    const h = harness({
      answers: {
        intent: answer("answer"),
        horizon: answer("one_reply"),
        risk: answer("low"),
        continuity: answer("new"),
      },
    });
    const lease = {
      version: 1,
      taskId: "resumed-task",
      startedAt: 1,
      archetype: "quick",
      intent: "research",
      tier: "low",
      route: { provider: "openai-codex", modelId: "gpt-6.1-terra", effort: "medium" },
      lowerStreak: 0,
      failureSignatures: [],
      lastMessageAt: 1,
    };
    h.entries.push({
      type: "custom",
      customType: "pi.virtual-model-state",
      data: { provider: "router", modelId: "auto", state: { version: 1, lease } },
    });
    await h.fire("session_start", { reason: "resume" });

    await h.command().handler("escalate", h.ctx);
    assert.deepEqual(h.notifications.at(-1), { message: "Escalated task tier from low to medium", level: "info" });
    assert.match(h.status.router ?? "", /floor:medium/);

    h.entries.length = 0;
    await h.fire("session_tree", {});
    await h.command().handler("escalate", h.ctx);
    assert.deepEqual(h.notifications.at(-1), { message: "Nothing routed yet", level: "warning" });
  });

  it("advances /route escalate above a pending failure floor", async () => {
    const h = harness({
      answers: {
        intent: answer("answer"),
        horizon: answer("one_reply"),
        risk: answer("low"),
        continuity: answer("same"),
      },
    });
    await h.fire("session_start", { reason: "startup" });
    const first = await h.route({ reason: "user", messages: h.user("what is this?") });
    assert.equal(first.state.lease.tier, "micro");

    // stopReason === "length" queues pendingFloor = "low"; escalating should advance to "medium".
    await h.fire("agent_end", {
      messages: [
        {
          role: "assistant",
          provider: first.model.provider,
          model: first.model.id,
          stopReason: "length",
          content: [],
          timestamp: 1,
          usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20 },
        },
      ],
    });
    await h.command().handler("escalate", h.ctx);
    assert.deepEqual(h.notifications.at(-1), { message: "Escalated task tier from low to medium", level: "info" });

    const next = await h.route({ reason: "user", state: first.state, messages: h.user("go ahead") });
    assert.equal(next.state.lease.tier, "medium");
  });

  it("clears floor status on compaction, /route pin, and /tree after reset, and logs escalate telemetry", async () => {
    const h = harness({
      answers: {
        intent: answer("answer"),
        horizon: answer("one_reply"),
        risk: answer("low"),
        continuity: answer("same"),
      },
    });
    assert.ok(
      h
        .command()
        .getArgumentCompletions("esc")
        .some((/** @type {any} */ c) => c.value === "escalate"),
    );

    await h.fire("session_start", { reason: "startup" });
    const first = await h.route({ reason: "user", messages: h.user("what is this?") });
    h.entries.push({
      type: "custom",
      customType: "pi.virtual-model-state",
      data: { provider: "router", modelId: "auto", state: first.state },
    });

    await h.command().handler("escalate", h.ctx);
    assert.match(h.status.router ?? "", /floor:low/);

    // Telemetry records the manual escalation event.
    const telemetryPath = join(h.agentDir, "router", "events.jsonl");
    await eventually(() => {
      const log = readFileSync(telemetryPath, "utf8");
      assert.match(log, /"escalate":\{"from":"micro","to":"low","taskId":"/);
    });

    // Setting a tier pin clears pendingManualFloor and suppresses floor display.
    await h.command().handler("pin medium", h.ctx);
    assert.doesNotMatch(h.status.router ?? "", /floor:/);
    assert.doesNotMatch(h.notes.at(-1) ?? "", /floor:/);
    await h.command().handler("pin auto", h.ctx);
    await h.command().handler("escalate", h.ctx);
    assert.match(h.status.router ?? "", /floor:low/);

    // Compaction clears pendingManualFloor and refreshes the status line.
    await h.fire("session_compact", {});
    assert.doesNotMatch(h.status.router ?? "", /floor:/);
    await h.command().handler("escalate", h.ctx);
    assert.deepEqual(h.notifications.at(-1), { message: "Nothing routed yet", level: "warning" });

    // /tree clears pendingBoundary from reset/compaction so a branch lease can be escalated again.
    await h.fire("session_tree", {});
    await h.command().handler("escalate", h.ctx);
    assert.deepEqual(h.notifications.at(-1), { message: "Escalated task tier from micro to low", level: "info" });
  });

  it("preserves pending manual escalation if routing fails before resolving a model", async () => {
    const authed = new Set(["openai-codex", "opencode-go", "opencode"]);
    const h = harness({
      answers: {
        intent: answer("answer"),
        horizon: answer("one_reply"),
        risk: answer("low"),
        continuity: answer("same"),
      },
    });
    h.ctx.modelRegistry.hasConfiguredAuth = (/** @type {any} */ m) => authed.has(m.provider);
    await h.fire("session_start", { reason: "startup" });
    const first = await h.route({ reason: "user", messages: h.user("what is this?") });
    assert.equal(first.state.lease.tier, "micro");

    await h.command().handler("escalate", h.ctx);
    authed.clear();
    await assert.rejects(() => h.route({ reason: "user", state: first.state, messages: h.user("go ahead") }));

    authed.add("openai-codex");
    const recovered = await h.route({ reason: "user", state: first.state, messages: h.user("go ahead") });
    assert.equal(recovered.state.lease.tier, "low");
    assert.equal(recovered.state.lease.manualFloor, "low");
  });

  it("keeps /route reset boundary active if routing fails before resolving a model", async () => {
    const authed = new Set(["openai-codex", "opencode-go", "opencode"]);
    const h = harness({
      answers: {
        intent: answer("answer"),
        horizon: answer("one_reply"),
        risk: answer("low"),
        continuity: answer("same"),
      },
    });
    h.ctx.modelRegistry.hasConfiguredAuth = (/** @type {any} */ m) => authed.has(m.provider);
    await h.fire("session_start", { reason: "startup" });
    const first = await h.route({ reason: "user", messages: h.user("what is this?") });
    await h.command().handler("escalate", h.ctx);
    const escalated = await h.route({ reason: "user", state: first.state, messages: h.user("go ahead") });
    assert.equal(escalated.state.lease.manualFloor, "low");
    h.entries.push({
      type: "custom",
      customType: "pi.virtual-model-state",
      data: { provider: "router", modelId: "auto", state: escalated.state },
    });

    await h.command().handler("reset", h.ctx);
    authed.clear();
    await assert.rejects(() => h.route({ reason: "user", state: escalated.state, messages: h.user("start fresh") }));

    await h.command().handler("status", h.ctx);
    assert.doesNotMatch(h.notifications.at(-1)?.message ?? "", /floor:/);
    await h.command().handler("escalate", h.ctx);
    assert.deepEqual(h.notifications.at(-1), { message: "Nothing routed yet", level: "warning" });

    authed.add("openai-codex");
    const afterReset = await h.route({ reason: "user", state: escalated.state, messages: h.user("go ahead") });
    assert.equal(afterReset.state.lease.tier, "micro");
    assert.equal(afterReset.state.lease.manualFloor, undefined);
    assert.notEqual(afterReset.state.lease.taskId, escalated.state.lease.taskId);
  });

  it("drops an in-flight /route escalate if the concurrent classification starts a new task", async () => {
    const h = harness();
    /** @type {((value: any) => void) | undefined} */
    let resolveClassify;
    let mode = "first";
    h.ctx.modelRegistry.classify = async () => {
      if (mode === "first") {
        return {
          stopReason: "stop",
          answers: {
            intent: answer("answer"),
            horizon: answer("one_reply"),
            risk: answer("low"),
            continuity: answer("same"),
          },
        };
      }
      return await new Promise((resolve) => {
        resolveClassify = resolve;
      });
    };
    await h.fire("session_start", { reason: "startup" });
    const first = await h.route({ reason: "user", messages: h.user("what is this?") });
    assert.equal(first.state.lease.tier, "micro");

    // Start routing a turn that awaits classification; /route escalate runs concurrently for task 1.
    mode = "deferred";
    const pendingRoute = h.route({ reason: "user", state: first.state, messages: h.user("unrelated new question") });
    await eventually(() => assert.ok(resolveClassify));
    await h.command().handler("escalate", h.ctx);
    assert.match(h.status.router ?? "", /floor:low/);

    // Classification starts a new task: task 1's in-flight manual escalation must not carry over.
    resolveClassify?.({
      stopReason: "stop",
      answers: {
        intent: answer("answer"),
        horizon: answer("one_reply"),
        risk: answer("low"),
        continuity: answer("new"),
      },
    });
    const nextTask = await pendingRoute;
    assert.notEqual(nextTask.state.lease.taskId, first.state.lease.taskId);
    assert.equal(nextTask.state.lease.manualFloor, undefined);
    assert.doesNotMatch(h.status.router ?? "", /floor:/);

    const continued = await h.route({ reason: "user", state: nextTask.state, messages: h.user("go ahead") });
    assert.equal(continued.state.lease.tier, "micro");
    assert.equal(continued.state.lease.manualFloor, undefined);
  });

  it("excludes a pending /route escalate canceled while classification waits", async () => {
    const h = harness();
    /** @type {((value: any) => void) | undefined} */
    let resolveClassify;
    let mode = "first";
    h.ctx.modelRegistry.classify = async () => {
      if (mode === "first") {
        return {
          stopReason: "stop",
          answers: {
            intent: answer("answer"),
            horizon: answer("one_reply"),
            risk: answer("low"),
            continuity: answer("same"),
          },
        };
      }
      return await new Promise((resolve) => {
        resolveClassify = resolve;
      });
    };
    await h.fire("session_start", { reason: "startup" });
    const first = await h.route({ reason: "user", messages: h.user("what is this?") });
    await h.command().handler("escalate", h.ctx);

    mode = "deferred";
    const pendingRoute = h.route({ reason: "user", state: first.state, messages: h.user("tell me more") });
    await eventually(() => assert.ok(resolveClassify));

    // Pinning then unpinning during classification clears the pending manual floor.
    await h.command().handler("pin medium", h.ctx);
    await h.command().handler("pin auto", h.ctx);
    resolveClassify?.({
      stopReason: "stop",
      answers: {
        intent: answer("answer"),
        horizon: answer("one_reply"),
        risk: answer("low"),
        continuity: answer("same"),
      },
    });
    const routed = await pendingRoute;
    assert.equal(routed.state.lease.tier, "micro");
    assert.equal(routed.state.lease.manualFloor, undefined);
  });

  it("preserves manualFloor through normalizeRouterState and restores the floor tier after a medium fallback", async () => {
    const h = harness();
    await h.fire("session_start", { reason: "startup" });
    const state = {
      version: 1,
      lease: {
        version: 1,
        taskId: "manual-high-fallback",
        startedAt: 1,
        archetype: "deep",
        intent: "implement",
        tier: "high",
        manualFloor: "high",
        route: { provider: "openai-codex", modelId: "gpt-6.2-sol", effort: "medium" },
        lowerStreak: 0,
        failureSignatures: [],
        lastMessageAt: 1,
      },
    };
    const recovered = await h.route({ reason: "user", state, messages: h.user("go ahead") });
    assert.equal(recovered.state.lease.taskId, "manual-high-fallback");
    assert.equal(recovered.state.lease.tier, "high");
    assert.equal(recovered.state.lease.manualFloor, "high");
    assert.equal(recovered.model.id, "gpt-6.2-sol");
    assert.equal(recovered.thinkingLevel, "max");
  });
});

describe("Pi contract canary", () => {
  it("still exposes the APIs the router relies on", () => {
    const root = dirname(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))));
    const virtualModels = readFileSync(join(root, "dist/core/virtual-models.d.ts"), "utf8");
    assert.match(virtualModels, /ModelRouteReason = "user" \| "continuation" \| "retry" \| "direct"/);
    assert.match(virtualModels, /failed\?:/);
    const registry = readFileSync(join(root, "dist/core/model-registry.d.ts"), "utf8");
    assert.match(registry, /classify\(model: ClassifierModel/);
    assert.match(registry, /findOfType</);
    assert.match(registry, /getProviderAuthStatus\(provider: string\)/);
    assert.match(registry, /hasConfiguredAuth\(model: Model<Api>\)/);
    assert.match(registry, /getProvider\(provider: string\)/);
    assert.match(registry, /getRegisteredProviderIds\(\)/);
    const providerComposer = readFileSync(join(root, "dist/core/provider-composer.d.ts"), "utf8");
    assert.match(providerComposer, /"models_json_command"/);
    const types = readFileSync(join(root, "dist/core/extensions/types.d.ts"), "utf8");
    assert.match(types, /registerVirtualModel<TState/);
    assert.match(types, /on\(event: "after_provider_response"/);
    assert.match(types, /on\(event: "agent_settled"/);
    assert.match(types, /streamingBehavior\?: "steer" \| "followUp"/);
  });
});

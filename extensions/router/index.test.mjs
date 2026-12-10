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
 * @param {{ answers?: Record<string, any>, authed?: string[], catalog?: any[], usageFetch?: typeof fetch, config?: Record<string, any>, goAuthSource?: string, goBaseUrl?: string, env?: Record<string, string>, now?: () => number, agentDir?: string }} [options]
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
        if (!found || !options.usageFetch || provider !== "opencode-go") return found;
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

function exhaustedUsage() {
  const meter = { status: "rate-limited", percent: 100, resetsAt: new Date(1_000_120_000).toISOString() };
  return Response.json({ usage: { rolling: meter, weekly: meter, monthly: meter } });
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

  it("reuses the classification started by the input hook", async () => {
    const h = harness({ answers: IMPLEMENT });
    await h.fire("session_start", { reason: "startup" });
    await h.fire("input", { text: "add a retry flag across the client", source: "interactive" });
    await h.route({ reason: "user", messages: h.user("add a retry flag across the client") });
    assert.equal(h.classifyCalls, 1);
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
    assert.match(types, /streamingBehavior\?: "steer" \| "followUp"/);
  });
});

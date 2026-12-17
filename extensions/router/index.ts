import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Api, AssistantMessage, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { buildCandidates, resolveRouteEffort } from "./helpers.ts";
import { ClassificationCache, runClassifierChain } from "./classifier/chain.ts";
import type { ChainResult, ClassifierDeps } from "./classifier/chain.ts";
import { POLICY_VERSION } from "./classifier/questions.ts";
import { nextTierUp } from "./core/archetype.ts";
import { loadConfig, quotaGroupFor } from "./core/config.ts";
import type { RouterConfig } from "./core/config.ts";
import { bandCost, decide, decideDirect, decideRetry } from "./core/decide.ts";
import type { Candidate, Decision } from "./core/decide.ts";
import { classifyFailure, failureSignature, parseGoQuotaResetMs } from "./core/fallback.ts";
import { rulesFeatures } from "./core/features.ts";
import type { TaskFeatures } from "./core/features.ts";
import { boundaryGate, normalizeRouterState } from "./core/lease.ts";
import type { HardBoundary, Lease, RouterState } from "./core/lease.ts";
import {
  addUsage,
  applyCooldown,
  clearCooldowns,
  emptyQuotaState,
  groupCooldownKey,
  markProbe,
  nextProbeAt,
  omitKeys,
  parseRateLimitUsedFraction,
  parseRetryAfterMs,
  probeDue,
  QUOTA_ASYMPTOTE,
  reconcileGroupHold,
  recordObservedFraction,
  usageEvent,
  usedFraction,
} from "./core/quota.ts";
import type { Cooldown, MeterSample, QuotaState } from "./core/quota.ts";
import { quotaDiffEvents } from "./core/quota-ledger.ts";
import type { QuotaEvent } from "./core/quota-ledger.ts";
import { buildSynopsis, hasImage, messageText } from "./core/synopsis.ts";
import type { SynopsisMessage } from "./core/synopsis.ts";
import { isEffort, isForbiddenRoute, isTier, maxTier, routeKey, TIERS } from "./core/types.ts";
import type { Effort, RouteRef, RouterMode, Tier } from "./core/types.ts";
import {
  ANTIGRAVITY_PROVIDER,
  AntigravityUsage,
  antigravityGroupMeter,
  isNativeAntigravityModel,
  resolveAntigravityBinary,
} from "./antigravity-usage.ts";
import type { AntigravityCommandRunner } from "./antigravity-usage.ts";
import {
  CLAUDE_BRIDGE_PROVIDER,
  ClaudeBridgeUsage,
  isNativeClaudeBridgeModel,
  parseClaudeBridgeRateLimitHeaders,
} from "./claude-bridge-usage.ts";
import { CODEX_PROVIDER, CodexLogin, CodexUsage, isNativeCodexModel } from "./codex-usage.ts";
import type { CodexCredential } from "./codex-usage.ts";
import { GoLogin } from "./go-login.ts";
import { isNativeGoModel, OpenCodeUsage } from "./opencode-usage.ts";
import { QuotaStore } from "./quota-store.ts";
import { JsonlTelemetry } from "./telemetry.ts";
import type { RouterEvent } from "./telemetry.ts";

export const ROUTER_PROVIDER = "router";
export const ROUTER_MODEL_ID = "auto";
const GO_PROVIDER = "opencode-go";
const GO_KEY_ENV = "OPENCODE_API_KEY";
const SETTINGS_ENTRY = "router-settings";
const VIRTUAL_MODEL_STATE_ENTRY = "pi.virtual-model-state";
const STATUS_KEY = "router";

type Settings = { mode?: RouterMode; pin: { tier?: Tier; effort?: Effort } };

export type RouterOptions = {
  agentDir?: string;
  env?: Record<string, string | undefined>;
  now?: () => number;
  usageFetch?: typeof fetch;
  antigravityRun?: AntigravityCommandRunner;
};

type LastDecision = {
  at: number;
  mode: RouterMode;
  decision: Decision;
  actual: RouteRef;
  attempts: ChainResult["attempts"];
  dropped: { route: string; reason: string }[];
};

function isRouterModel(model: { provider?: string; id?: string } | undefined): boolean {
  return model?.provider === ROUTER_PROVIDER && model.id === ROUTER_MODEL_ID;
}

function lastUser(messages: readonly SynopsisMessage[]): { index: number; text: string; image: boolean } {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role === "user")
      return { index, text: messageText(message.content), image: hasImage(message.content) };
  }
  return { index: messages.length, text: "", image: false };
}

// Limit history-based vision to explicit references so unrelated tasks can use text-only routes.
const EARLIER_IMAGE_REFERENCES = [
  /\b(?:that|this|the(?: (?:earlier|previous|first|last))?)\s+(?:image|photo|picture|screenshot)s?\b/i,
  /\b(?:image|photo|picture|screenshot)s?\s+(?:above|from earlier|(?:i|you) (?:sent|shared|uploaded))\b/i,
];

function needsVision(messages: readonly SynopsisMessage[], user = lastUser(messages)): boolean {
  return (
    user.image ||
    (EARLIER_IMAGE_REFERENCES.some((pattern) => pattern.test(user.text)) &&
      messages.slice(0, user.index).some((message) => message.role === "user" && hasImage(message.content)))
  );
}

/** Latest router state Pi stored on the branch (mirrors Pi's `getVirtualModelState`). */
function storedRouterState(branch: readonly { type: string; customType?: string; data?: unknown }[]): unknown {
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (entry?.type !== "custom" || entry.customType !== VIRTUAL_MODEL_STATE_ENTRY) continue;
    const data = entry.data as { provider?: unknown; modelId?: unknown; state?: unknown } | undefined;
    if (data?.provider === ROUTER_PROVIDER && data.modelId === ROUTER_MODEL_ID) return data.state;
  }
  return undefined;
}

function iso(at: number): string {
  return new Date(at).toISOString();
}

function classifierKey(provider: string, modelId: string): string {
  return `classifier:${provider}/${modelId}`;
}

function withoutKey<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  return Object.fromEntries(Object.entries(value).filter(([name]) => name !== key)) as Omit<T, K>;
}

function parseSettings(value: unknown): Settings | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as { mode?: unknown; pin?: { tier?: unknown; effort?: unknown } };
  const settings: Settings = { pin: {} };
  if (raw.mode === "shadow" || raw.mode === "active") settings.mode = raw.mode;
  if (isTier(raw.pin?.tier)) settings.pin.tier = raw.pin.tier;
  if (isEffort(raw.pin?.effort)) settings.pin.effort = raw.pin.effort;
  return settings;
}

/** How often an instance tries to fold the shared ledger and reloads it. */
const QUOTA_REFRESH_MS = 15_000;

export default function routerExtension(pi: ExtensionAPI, options: RouterOptions = {}) {
  const agentDir = options.agentDir ?? getAgentDir();
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const routerDir = join(agentDir, "router");
  const quotaStore = new QuotaStore({
    dir: join(routerDir, "quota"),
    legacyPath: join(routerDir, "quota.json"),
    now,
    // Routing reads `quota`; refresh it whenever the shared aggregate is read, not only when a refresh ends.
    onLoad: () => {
      quota = quotaStore.view();
    },
  });
  const goUsage = new OpenCodeUsage({
    now,
    fetch: options.usageFetch ?? globalThis.fetch,
    onAuthRejected: (key) => {
      goLogin.reject(key);
    },
    onSample: (sample) => {
      reconcileMeter(GO_PROVIDER, sample);
    },
  });
  const goLogin = new GoLogin(agentDir, () => {
    goUsage.stop();
  });
  const codexUsage = new CodexUsage({
    now,
    fetch: options.usageFetch ?? globalThis.fetch,
    onAuthRejected: (credential) => {
      codexLogin.reject(credential);
    },
    onSample: (sample) => {
      reconcileMeter(CODEX_PROVIDER, sample);
    },
  });
  // A file change is usually Pi rotating the same account's token. CodexLogin reloads in place so a still-valid
  // sample is kept across the rewrite, while onReload reconciles account changes or logout immediately and
  // onInvalidate still clears the sample on explicit stop or watcher failure.
  const codexLogin = new CodexLogin(
    agentDir,
    () => {
      codexUsage.stop();
    },
    () => {
      codexUsage.fraction(codexLogin.current());
    },
  );

  // Claude: read passively from the headers the bridge reports with its responses, so it is the same account that
  // served them. Antigravity: polled from the host `agy` login. Both feed candidate scoring and group holds like the
  // Go and Codex meters.
  const claudeBridgeUsage = new ClaudeBridgeUsage({
    now,
    onSample: (sample) => {
      reconcileMeter(CLAUDE_BRIDGE_PROVIDER, sample);
    },
  });
  const antigravityUsage = new AntigravityUsage({
    now,
    ...(options.antigravityRun && { runCommand: options.antigravityRun }),
    onSample: (snapshot) => {
      // The group's hold follows only the pools of the models the router can send there.
      const meter = antigravityGroupMeter(snapshot, antigravityRouted);
      if (meter) reconcileMeter(ANTIGRAVITY_PROVIDER, meter);
    },
  });

  let config: RouterConfig = loadConfig({
    globalPath: join(agentDir, "router.json"),
    env,
    defaultTelemetryPath: join(routerDir, "events.jsonl"),
  }).config;
  let warnings: string[] = [];
  let settings: Settings = { pin: {} };
  let quota: QuotaState = emptyQuotaState();
  let telemetry = new JsonlTelemetry(config.telemetryPath);
  let sessionGeneration = 0;
  const cache = new ClassificationCache();
  let pendingBoundary: HardBoundary | undefined;
  let steerPending = false;
  let prefetch: { prompt: string; promise: Promise<ChainResult> } | undefined;
  let lastDispatched: RouteRef | undefined;
  /** Actual request model, including continuations, direct (compaction) calls, and retries that keep the model. */
  let routedResponseModel: Model<Api> | undefined;
  /** Models of the Antigravity routes usable when the last refresh began: the pools a reading speaks for. */
  let antigravityRouted: readonly string[] = [];
  /** Cache share of the last response, tied to the route that produced it. */
  let lastCache: { key: string; share: number } | undefined;
  let lastRetryAfterMs: number | undefined;
  /**
   * The group hold the last request's 2xx status cleared. A stream can still fail after its status, and a failure
   * from that same request re-holds the group from this hold, keeping its streak, start and probe count. Every new
   * request (dispatch, continuation or direct) drops it, so a later request's failure starts a fresh hold.
   */
  let clearedHold: { key: string; hold: Cooldown } | undefined;
  let pendingFloor: Tier | undefined;
  let pendingManualFloor: { tier: Tier; taskId: string } | undefined;
  let last: LastDecision | undefined;
  const processedFailures = new Set<number>();
  const failureCounts = new Map<string, { count: number; editSince: boolean }>();
  let refreshTimer: NodeJS.Timeout | undefined;

  const mode = (): RouterMode => settings.mode ?? config.mode;

  // The ledger is shared by every Pi process on this machine and is an approximation. Routing reads only
  // `quota`, in memory. Local changes are journaled in the background; a refresh folds every instance's
  // journal when no other instance holds the lease, then reloads. File failures are silent.

  /** Applies a local change and journals it: `usage` events plus whatever cooldowns and observations changed. */
  function updateQuota(next: QuotaState, usage: readonly QuotaEvent[] = []): void {
    quotaStore.record([...usage, ...quotaDiffEvents(quota, next, now())]);
    quota = next;
  }

  /**
   * A fresh native meter reading is the only signal besides a probe that can lift a group hold early: room clears
   * the hold, exhaustion moves its end to when the exhausted windows reset.
   */
  function reconcileMeter(provider: string, sample: MeterSample): void {
    const key = groupCooldownKey(quotaGroupFor(config, provider));
    const meter = {
      fraction: sample.fraction,
      requestedAt: sample.requestedAt,
      ...(sample.exhaustedUntil === undefined ? {} : { exhaustedUntil: sample.exhaustedUntil }),
    };
    for (const step of reconcileGroupHold(quota, key, meter, now())) updateQuota(step);
  }

  /**
   * Records the route a request goes to. If it lies in a held group whose probe is due, the request is the probe:
   * the marker is journaled so this and other instances hold the group for the next, doubled interval. Success then
   * clears the hold in `after_provider_response`; failure re-holds it in `recordFailure`.
   */
  function dispatch(route: RouteRef): void {
    lastDispatched = route;
    clearedHold = undefined;
    const key = groupCooldownKey(quotaGroupFor(config, route.provider));
    const hold = quota.cooldowns[key];
    if (hold && probeDue(hold, now())) updateQuota(markProbe(quota, key, now()));
  }

  async function refreshQuota(): Promise<void> {
    await quotaStore.refresh();
    quota = quotaStore.view();
  }

  /**
   * Starts refreshing in the background; routing never waits for it. The first refresh loads the shared
   * aggregate before folding, so usage from earlier processes usually arrives within milliseconds, but a turn
   * routed before then sees only this instance's own events.
   */
  function startQuotaRefresh(): void {
    clearInterval(refreshTimer);
    void refreshQuota();
    refreshTimer = setInterval(() => void refreshQuota(), QUOTA_REFRESH_MS);
    refreshTimer.unref();
  }

  async function emit(event: Omit<RouterEvent, "v" | "ts">, ctx?: ExtensionContext): Promise<void> {
    const generation = sessionGeneration;
    const ok = await telemetry.append({ v: 1, ts: new Date(now()).toISOString(), ...event } as RouterEvent);
    // A delayed write must not change the mode of a different session.
    if (!ok && generation === sessionGeneration && mode() === "active") {
      settings = { ...settings, mode: "shadow" };
      ctx?.ui.notify("Router telemetry write failed; switched to shadow mode", "warning");
    }
  }

  function classifierDeps(ctx: ExtensionContext): ClassifierDeps {
    return {
      findClassifier: (provider, modelId) => ctx.modelRegistry.findOfType("classifier", provider, modelId),
      classify: (model, context, signal) => ctx.modelRegistry.classify(model, context, { signal }),
      findChat: (provider, modelId) => ctx.modelRegistry.find(provider, modelId),
      hasAuth: (provider) => ctx.modelRegistry.getProviderAuthStatus(provider).configured,
      completeChat: (model, context, opts) =>
        ctx.modelRegistry.streamSimple(model, context, { signal: opts.signal, reasoning: opts.reasoning }).result(),
      // Classifier stages cool down under their own key, so a classifier outage never excludes a work
      // model with the same id; a group-wide quota hold still skips classifiers in that group.
      isCoolingDown: (provider, modelId) => {
        const own = quota.cooldowns[classifierKey(provider, modelId)];
        const group = quota.cooldowns[groupCooldownKey(quotaGroupFor(config, provider))];
        return (own?.until ?? 0) > now() || (group?.until ?? 0) > now();
      },
      onFailure: (provider, modelId, errorMessage) => {
        const failure = classifyFailure(errorMessage);
        updateQuota(
          applyCooldown(quota, classifierKey(provider, modelId), {
            now: now(),
            reason: `classifier ${failure.kind}`,
            initialStep: failure.initialStep,
          }),
        );
      },
      onSuccess: (provider, modelId) => {
        const key = classifierKey(provider, modelId);
        if (quota.cooldowns[key]) updateQuota({ ...quota, cooldowns: omitKeys(quota.cooldowns, key) });
      },
      now,
    };
  }

  function classify(ctx: ExtensionContext, prompt: string, history: readonly SynopsisMessage[]): Promise<ChainResult> {
    const contextPercent = ctx.getContextUsage()?.percent ?? undefined;
    const session = buildSynopsis(history, contextPercent ?? undefined);
    return runClassifierChain(config.classifiers, { request: prompt, session }, classifierDeps(ctx), {
      stageTimeoutMs: config.classifierStageTimeoutMs,
      totalTimeoutMs: config.classifierTotalTimeoutMs,
      cache,
    });
  }

  function nativeGoAuth(ctx: ExtensionContext): "stored" | "environment" | undefined {
    // Pi's status does not expose loaded header overrides. Require opt-in outside project config.
    if (env.PI_ROUTER_OPENCODE_USAGE !== "1" || !isRouterModel(ctx.model) || config.openCodeUsagePollMs === 0) return;
    const registry = ctx.modelRegistry;
    const status = registry.getProviderAuthStatus(GO_PROVIDER);
    if (!status.configured) return;
    const source = status.source;
    if (source !== "stored" && (source !== "environment" || status.label !== GO_KEY_ENV)) return;
    // Neither the model nor provider-only Pi auth resolver is safe here: both can run
    // configured header commands. Check metadata and use only the native environment value.
    if (registry.getRegisteredProviderIds().includes(GO_PROVIDER)) return;
    const providerBase = registry.getProvider(GO_PROVIDER)?.baseUrl;
    if (providerBase !== undefined && !isNativeGoModel({ provider: GO_PROVIDER, baseUrl: providerBase })) return;
    const native = TIERS.some((tier) =>
      config.tiers[tier].some(
        (route) => route.provider === GO_PROVIDER && isNativeGoModel(registry.find(GO_PROVIDER, route.modelId)),
      ),
    );
    if (native) return source;
  }

  function nativeGoKey(ctx: ExtensionContext): string | undefined {
    const source = nativeGoAuth(ctx);
    if (source === "stored") return goLogin.key;
    const key = source === "environment" ? env[GO_KEY_ENV] : undefined;
    return key?.startsWith("!") ? undefined : key;
  }

  function refreshGoUsage(ctx: ExtensionContext, allowStored = true): void {
    if (nativeGoAuth(ctx) === "stored") {
      if (allowStored) {
        const generation = sessionGeneration;
        void goLogin.refresh().then(() => {
          if (generation === sessionGeneration && nativeGoAuth(ctx) === "stored" && goLogin.key) {
            void goUsage.refresh(config.openCodeUsagePollMs, goLogin.key);
          }
        });
      }
      return;
    }
    goLogin.stop();
    void goUsage.refresh(config.openCodeUsagePollMs, nativeGoKey(ctx));
  }

  /** Opt-in, stored ChatGPT login only, on Pi's native endpoint; Pi's auth resolvers are never called. */
  function nativeCodexAuth(ctx: ExtensionContext): boolean {
    if (env.PI_ROUTER_CODEX_USAGE !== "1" || !isRouterModel(ctx.model) || config.codexUsagePollMs === 0) return false;
    const registry = ctx.modelRegistry;
    const status = registry.getProviderAuthStatus(CODEX_PROVIDER);
    if (!status.configured || status.source !== "stored") return false;
    if (registry.getRegisteredProviderIds().includes(CODEX_PROVIDER)) return false;
    const providerBase = registry.getProvider(CODEX_PROVIDER)?.baseUrl;
    if (providerBase !== undefined && !isNativeCodexModel({ provider: CODEX_PROVIDER, baseUrl: providerBase })) {
      return false;
    }
    return TIERS.some((tier) =>
      config.tiers[tier].some(
        (route) =>
          route.provider === CODEX_PROVIDER && isNativeCodexModel(registry.find(CODEX_PROVIDER, route.modelId)),
      ),
    );
  }

  function nativeCodexCredential(ctx: ExtensionContext): CodexCredential | undefined {
    return nativeCodexAuth(ctx) ? codexLogin.current() : undefined;
  }

  function refreshCodexUsage(ctx: ExtensionContext, allowRead = true): void {
    if (!nativeCodexAuth(ctx)) {
      codexLogin.stop();
      codexUsage.stop();
      return;
    }
    if (!allowRead) return;
    const generation = sessionGeneration;
    void codexLogin.refresh().then(() => {
      if (generation === sessionGeneration && nativeCodexAuth(ctx)) {
        void codexUsage.refresh(config.codexUsagePollMs, codexLogin.current());
      }
    });
  }

  /**
   * The Antigravity routes the router can send a request to now: the baseline and every tier route that is in the
   * catalog, is the bridge's own model, has credentials and has its effort available. Candidate selection drops the
   * rest, so a reading must not speak for their pools.
   */
  function usableAntigravityRoutes(ctx: ExtensionContext): RouteRef[] {
    const registry = ctx.modelRegistry;
    return [config.baseline, ...TIERS.flatMap((tier) => config.tiers[tier])].filter((route) => {
      if (route.provider !== ANTIGRAVITY_PROVIDER) return false;
      const model = registry.find(route.provider, route.modelId);
      return (
        model !== undefined &&
        isNativeAntigravityModel(model) &&
        registry.hasConfiguredAuth(model) &&
        resolveRouteEffort(model, route) !== undefined
      );
    });
  }

  function antigravityBinary(ctx: ExtensionContext): string | undefined {
    if (config.antigravityUsagePollMs === 0) return undefined;
    if (isNativeAntigravityModel(ctx.model)) return resolveAntigravityBinary(env);
    if (!isRouterModel(ctx.model)) return undefined;
    return usableAntigravityRoutes(ctx).length > 0 ? resolveAntigravityBinary(env) : undefined;
  }

  /** Prompt-driven, like the other meters: routing never waits for it. */
  function refreshAntigravityUsage(ctx: ExtensionContext): void {
    const binary = antigravityBinary(ctx);
    // The reading arrives later and speaks for the pools of the routes usable now. A sample callback has no context.
    antigravityRouted = binary === undefined ? [] : usableAntigravityRoutes(ctx).map((route) => route.modelId);
    void antigravityUsage.refresh(config.antigravityUsagePollMs, binary, env);
  }

  /** `allowProbe`: a held group due a probe is eligible; only paths that `dispatch` the result may pass it. */
  function candidatesFor(ctx: ExtensionContext, needsImage: boolean, allowProbe = true): Candidate[] {
    const agy = antigravityBinary(ctx);
    return buildCandidates(
      config,
      {
        find: (provider, modelId) => ctx.modelRegistry.find(provider, modelId),
        hasAuth: (model) => ctx.modelRegistry.hasConfiguredAuth(model),
      },
      quota,
      {
        now: now(),
        contextTokens: ctx.getContextUsage()?.tokens ?? 0,
        needsImage,
        goFraction: goUsage.fraction(nativeGoKey(ctx)),
        codexFraction: codexUsage.fraction(nativeCodexCredential(ctx)),
        claudeFraction: config.claudeBridgeUsage ? claudeBridgeUsage.fraction() : undefined,
        antigravityFraction: (modelId) => antigravityUsage.fractionFor(agy, modelId),
        allowProbe,
      },
    );
  }

  /** Resolves a route to a catalog model with credentials, falling back to the baseline, then `fallback`. */
  function resolve(
    ctx: ExtensionContext,
    route: RouteRef,
    fallback?: { model: Model<Api>; thinkingLevel?: ModelThinkingLevel },
  ): { model: Model<Api>; thinkingLevel: ModelThinkingLevel; route: RouteRef } {
    for (const candidate of [route, config.baseline]) {
      const model = ctx.modelRegistry.find(candidate.provider, candidate.modelId);
      if (!model || !ctx.modelRegistry.hasConfiguredAuth(model)) continue;
      const resolved = resolveRouteEffort(model, candidate);
      if (resolved) return { model, thinkingLevel: resolved.effort, route: resolved };
    }
    if (fallback) {
      const { model, thinkingLevel = "medium" } = fallback;
      const resolved = resolveRouteEffort(model, {
        provider: model.provider,
        modelId: model.id,
        effort: thinkingLevel,
      });
      if (resolved) return { model, thinkingLevel: resolved.effort, route: resolved };
    }
    throw new Error(
      `router: neither ${routeKey(route)} nor baseline ${routeKey(config.baseline)} is available with credentials`,
    );
  }

  function setStatus(ctx: ExtensionContext): void {
    if (!isRouterModel(ctx.model)) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const shadow = mode() === "shadow";
    const pending = settings.pin.tier ? undefined : pendingManualFloor?.tier;
    if (!last) {
      const floor = pending ? ` (floor:${pending})` : "";
      ctx.ui.setStatus(STATUS_KEY, `router ${mode()}${floor}`);
      return;
    }
    const d = last.decision;
    const would = `${d.tier}:${d.route.modelId}@${d.route.effort}`;
    const floor = pending ? `, floor:${pending}` : "";
    ctx.ui.setStatus(
      STATUS_KEY,
      shadow ? `router shadow → would ${would} (${d.reason}${floor})` : `router ${would} (${d.reason}${floor})`,
    );
  }

  function activeTaskLease(ctx: ExtensionContext): Lease | undefined {
    if (pendingBoundary) return undefined;
    const branchLease = normalizeRouterState(storedRouterState(ctx.sessionManager.getBranch())).lease;
    if (branchLease && (!last || branchLease.taskId === last.decision.lease.taskId)) return branchLease;
    return last?.decision.lease;
  }

  function mergePendingFloors(
    lease: Lease | undefined,
    failure: Tier | undefined,
    manual: { tier: Tier; taskId: string } | undefined,
  ): Lease | undefined {
    const manualTier = lease && manual?.taskId === lease.taskId ? manual.tier : undefined;
    if (!lease || (!failure && !manualTier)) return lease;
    return {
      ...lease,
      ...(failure ? { failureFloor: maxTier(lease.failureFloor ?? "micro", failure) } : {}),
      ...(manualTier ? { manualFloor: maxTier(lease.manualFloor ?? "micro", manualTier) } : {}),
    };
  }

  function clearConsumedFloors(
    failure: Tier | undefined,
    manual: { tier: Tier; taskId: string } | undefined,
    nextTaskId: string,
  ): void {
    if (pendingFloor === failure) pendingFloor = undefined;
    if (pendingManualFloor === manual || (pendingManualFloor && pendingManualFloor.taskId !== nextTaskId)) {
      pendingManualFloor = undefined;
    }
  }

  async function routeUser(
    request: ModelRouteRequest<RouterState>,
    ctx: ExtensionContext,
  ): Promise<ModelRoute<RouterState>> {
    refreshGoUsage(ctx);
    refreshCodexUsage(ctx);
    refreshAntigravityUsage(ctx);
    const state = normalizeRouterState(request.state);
    const messages = request.messages as readonly SynopsisMessage[];
    const user = lastUser(messages);
    const history = messages.slice(0, user.index);
    const boundary = pendingBoundary;
    const steering = steerPending;
    steerPending = false;

    const gate = steering
      ? ({ action: "continue", reason: "steering/follow-up stays in the running task" } as const)
      : boundaryGate(state.lease, user.text, boundary);

    let attempts: ChainResult["attempts"] = [];
    let features: TaskFeatures | undefined;
    if (gate.action !== "continue") {
      const pending = prefetch?.prompt === user.text ? prefetch.promise : undefined;
      prefetch = undefined;
      const result = await (pending ?? classify(ctx, user.text, history));
      attempts = result.attempts;
      features = result.features;
      if (!features && !state.lease) features = rulesFeatures(user.text);
    }

    const failure = pendingFloor;
    const manual = pendingManualFloor;
    const lease = mergePendingFloors(state.lease, failure, manual);

    const candidates = candidatesFor(ctx, needsVision(messages, user));
    const decision = decide({
      config: config,
      now: now(),
      lease,
      gate,
      features,
      candidates,
      context: {
        tokens: ctx.getContextUsage()?.tokens ?? 0,
        // Only a measurement from the incumbent route describes the cache a switch would lose.
        cachedShare: lease && lastCache?.key === routeKey(lease.route) ? lastCache.share : 0,
      },
      ...(settings.pin.tier || settings.pin.effort ? { pin: settings.pin } : {}),
      newTaskId: randomUUID(),
    });

    const currentMode = mode();
    const target = currentMode === "active" ? decision.route : config.baseline;
    const resolved = resolve(ctx, target, request.previous);
    if (!steering && pendingBoundary === boundary) pendingBoundary = undefined;
    clearConsumedFloors(failure, manual, decision.lease.taskId);
    dispatch(resolved.route);
    if (decision.lease.taskId !== lease?.taskId) failureCounts.clear();
    last = {
      at: now(),
      mode: currentMode,
      decision,
      actual: resolved.route,
      attempts,
      dropped: candidates
        .filter((c) => !c.eligible)
        .map((c) => ({ route: `${routeKey(c.route)}@${c.route.effort}`, reason: c.exclusion ?? "" })),
    };
    setStatus(ctx);
    void emit(
      {
        kind: "route",
        mode: currentMode,
        policy: POLICY_VERSION,
        gate: gate.action,
        reason: decision.reason,
        archetype: decision.archetype,
        tier: decision.tier,
        decided: decision.route,
        actual: resolved.route,
        pHigher: decision.pHigher,
        taskId: decision.lease.taskId,
        notes: decision.notes,
        // Fixed failure kinds only: raw provider errors could echo request text.
        classifier: attempts.map((a) => ({
          stage: a.stage,
          outcome: a.outcome,
          ms: a.ms,
          ...(a.costUsd !== undefined ? { costUsd: a.costUsd } : {}),
          ...(a.outcome === "error" ? { failure: classifyFailure(a.detail).kind } : {}),
        })),
        features: features
          ? {
              intent: features.intent,
              horizon: features.horizon,
              risk: features.risk,
              confidence: features.confidence,
              source: features.source,
            }
          : null,
      },
      ctx,
    );
    return {
      model: resolved.model,
      thinkingLevel: resolved.thinkingLevel,
      state: { version: 1, lease: decision.lease },
    };
  }

  /** Tool-call turns of one prompt keep the model and its cache; only the cache clock moves. */
  function routeContinuation(request: ModelRouteRequest<RouterState>, ctx: ExtensionContext): ModelRoute<RouterState> {
    // A new request: a failure from here on is not the cleared request's own.
    clearedHold = undefined;
    const state = normalizeRouterState(request.state);
    // Each tool-call turn also refreshes the provider's prompt cache, so restart the cache clock.
    const refreshed = state.lease
      ? { state: { version: 1 as const, lease: { ...state.lease, lastMessageAt: now() } } }
      : {};
    if (request.previous) {
      const { model, thinkingLevel = "medium" } = request.previous;
      if (!isForbiddenRoute({ provider: model.provider, modelId: model.id, effort: thinkingLevel })) {
        return { model, thinkingLevel, ...refreshed };
      }
    }
    const resolved = resolve(ctx, mode() === "active" ? (state.lease?.route ?? config.baseline) : config.baseline);
    return { model: resolved.model, thinkingLevel: resolved.thinkingLevel, ...refreshed };
  }

  function routeRetry(request: ModelRouteRequest<RouterState>, ctx: ExtensionContext): ModelRoute<RouterState> {
    const failed = request.failed;
    const state = normalizeRouterState(request.state);
    if (!failed) {
      const route = state.lease?.route ?? config.baseline;
      const resolved = resolve(ctx, mode() === "active" ? route : config.baseline, request.previous);
      return { model: resolved.model, thinkingLevel: resolved.thinkingLevel };
    }
    const failedRoute: RouteRef = {
      provider: failed.model.provider,
      modelId: failed.model.id,
      effort: isEffort(failed.thinkingLevel) ? failed.thinkingLevel : "medium",
    };
    if (isForbiddenRoute(failedRoute)) {
      const resolved = resolve(ctx, config.baseline);
      return { model: resolved.model, thinkingLevel: resolved.thinkingLevel };
    }
    const errorMessage = failed.message.errorMessage;
    // Context overflow is handled by Pi compacting and retrying; keep the model.
    if (isContextOverflow(failed.message)) {
      return { model: failed.model, thinkingLevel: failed.thinkingLevel ?? "medium" };
    }
    recordFailure(failedRoute, errorMessage, failed.message.timestamp, ctx);
    if (mode() !== "active") return { model: failed.model, thinkingLevel: failed.thinkingLevel ?? "medium" };
    const needsImage = needsVision(request.messages);
    const archetype = state.lease?.archetype;
    const policy = archetype && archetype !== "baseline" ? config.archetypes[archetype] : undefined;
    const inBand = policy?.tier === state.lease?.tier;
    const range = inBand ? policy?.intelligenceRange : undefined;
    // Like decide(), a tier pin keeps position order.
    const cost = inBand && !settings.pin.tier ? bandCost(config, archetype) : undefined;
    const next = decideRetry(candidatesFor(ctx, needsImage), state.lease, failedRoute, config.baseline, range, cost);
    const resolved = resolve(ctx, next.route, {
      model: failed.model,
      ...(failed.thinkingLevel ? { thinkingLevel: failed.thinkingLevel } : {}),
    });
    dispatch(resolved.route);
    void emit(
      { kind: "outcome", outcome: "fallback", failed: failedRoute, next: resolved.route, exhausted: next.exhausted },
      ctx,
    );
    const lease = state.lease ? { ...state.lease, tier: next.tier, route: resolved.route } : undefined;
    return {
      model: resolved.model,
      thinkingLevel: resolved.thinkingLevel,
      ...(lease ? { state: { version: 1 as const, lease } } : {}),
    };
  }

  function recordFailure(
    route: RouteRef,
    errorMessage: string | undefined,
    timestamp: number,
    ctx: ExtensionContext,
  ): void {
    if (processedFailures.has(timestamp)) return;
    processedFailures.add(timestamp);
    const oldest = processedFailures.values().next();
    if (processedFailures.size > 100 && !oldest.done) processedFailures.delete(oldest.value);
    const failure = classifyFailure(errorMessage);
    const key = failure.groupWide ? groupCooldownKey(quotaGroupFor(config, route.provider)) : routeKey(route);
    const restored =
      clearedHold?.key === key && !quota.cooldowns[key]
        ? { ...quota, cooldowns: { ...quota.cooldowns, [key]: clearedHold.hold } }
        : quota;
    clearedHold = undefined;
    const resetAfterMs =
      route.provider === GO_PROVIDER && failure.kind === "quota" ? parseGoQuotaResetMs(errorMessage) : undefined;
    const next = applyCooldown(restored, key, {
      now: now(),
      reason: failure.kind,
      initialStep: failure.initialStep,
      ...(lastRetryAfterMs !== undefined ? { retryAfterMs: lastRetryAfterMs } : {}),
      ...(resetAfterMs !== undefined ? { resetAfterMs } : {}),
    });
    // As with meter reconciliation, journal a clear before replacing an older, longer hold.
    if ((quota.cooldowns[key]?.until ?? 0) > (next.cooldowns[key]?.until ?? 0)) {
      updateQuota({ ...quota, cooldowns: omitKeys(quota.cooldowns, key) });
    }
    updateQuota(next);
    lastRetryAfterMs = undefined;
    void emit({ kind: "cooldown", key, failure: failure.kind, until: quota.cooldowns[key]?.until }, ctx);
  }

  pi.registerVirtualModel<RouterState>({
    provider: ROUTER_PROVIDER,
    id: ROUTER_MODEL_ID,
    name: "Router (auto)",
    input: ["text", "image"],
    async route(request, ctx) {
      const result = await routeRequest(request, ctx);
      routedResponseModel = result.model;
      return result;
    },
  });

  function routeRequest(
    request: ModelRouteRequest<RouterState>,
    ctx: ExtensionContext,
  ): ModelRoute<RouterState> | Promise<ModelRoute<RouterState>> {
    switch (request.reason) {
      case "direct": {
        clearedHold = undefined;
        // Out-of-loop requests are not attributed to `lastDispatched`, so they never probe a held group.
        const route =
          mode() === "active" ? decideDirect(candidatesFor(ctx, false, false), config.baseline) : config.baseline;
        const resolved = resolve(ctx, route, request.previous);
        return { model: resolved.model, thinkingLevel: resolved.thinkingLevel };
      }
      case "continuation":
        return routeContinuation(request, ctx);
      case "retry":
        return routeRetry(request, ctx);
      default:
        return routeUser(request, ctx);
    }
  }

  pi.on("session_start", (event, ctx) => {
    sessionGeneration += 1;
    routedResponseModel = undefined;
    claudeBridgeUsage.stop();
    antigravityUsage.stop();
    const loaded = loadConfig({
      globalPath: join(agentDir, "router.json"),
      projectPath: join(ctx.cwd, ".pi", "router.json"),
      env,
      defaultTelemetryPath: join(routerDir, "events.jsonl"),
    });
    config = loaded.config;
    warnings = loaded.warnings;
    telemetry = new JsonlTelemetry(config.telemetryPath);
    startQuotaRefresh();
    settings = branchSettings(ctx);
    pendingBoundary =
      event.reason === "startup" || event.reason === "resume" || event.reason === "reload" ? undefined : "new_session";
    prefetch = undefined;
    pendingFloor = undefined;
    pendingManualFloor = undefined;
    failureCounts.clear();
    last = undefined;
    if (warnings.length && isRouterModel(ctx.model)) ctx.ui.notify(`Router config: ${warnings.join("; ")}`, "warning");
    setStatus(ctx);
    refreshGoUsage(ctx, false);
    refreshCodexUsage(ctx, false);
  });

  // Settings live on the branch: /tree navigation must load the new branch's settings.
  pi.on("session_tree", (_event, ctx) => {
    settings = branchSettings(ctx);
    pendingBoundary = undefined;
    pendingFloor = undefined;
    pendingManualFloor = undefined;
    last = undefined;
    setStatus(ctx);
  });

  pi.on("model_select", (_event, ctx) => {
    routedResponseModel = undefined;
    if (!antigravityBinary(ctx)) antigravityUsage.stop();
    setStatus(ctx);
    if (isRouterModel(ctx.model)) {
      refreshGoUsage(ctx, false);
      refreshCodexUsage(ctx, false);
    } else {
      goLogin.stop();
      goUsage.stop();
      codexLogin.stop();
      codexUsage.stop();
    }
  });

  pi.on("session_compact", (_event, ctx) => {
    pendingBoundary = "post_compaction";
    pendingFloor = undefined;
    pendingManualFloor = undefined;
    setStatus(ctx);
  });

  pi.on("session_shutdown", async () => {
    sessionGeneration += 1;
    routedResponseModel = undefined;
    claudeBridgeUsage.stop();
    antigravityUsage.stop();
    goLogin.stop();
    goUsage.stop();
    codexLogin.stop();
    codexUsage.stop();
    clearInterval(refreshTimer);
    // Pi awaits this: a journal append already in flight lands before the rest is written synchronously.
    await quotaStore.close();
  });

  pi.on("input", (event, ctx) => {
    refreshAntigravityUsage(ctx);
    if (!isRouterModel(ctx.model)) return { action: "continue" };
    refreshGoUsage(ctx);
    refreshCodexUsage(ctx);
    if (event.streamingBehavior) {
      steerPending = true;
      return { action: "continue" };
    }
    // Run the rules pre-pass first: turns it settles (e.g. "go ahead") never call a classifier.
    const branch = ctx.sessionManager.getBranch();
    const lease = normalizeRouterState(storedRouterState(branch)).lease;
    if (boundaryGate(lease, event.text, pendingBoundary).action === "continue") return { action: "continue" };
    // Start classifying while Pi prepares the request; route() awaits the same promise.
    const history = branch.flatMap((entry) =>
      entry.type === "message" ? [entry.message as unknown as SynopsisMessage] : [],
    );
    prefetch = { prompt: event.text, promise: classify(ctx, event.text, history) };
    prefetch.promise.catch(() => undefined);
    return { action: "continue" };
  });

  /**
   * Records a claude-bridge response's plan reading and says whether the plan is at its limit. The bridge answers HTTP
   * 200 whatever the plan says (it can serve a rejected plan from Extra Usage), so only the headers tell whether quota
   * is available; a response without them says nothing, so a fresh reading still stands.
   */
  function captureClaudePlan(model: Model<Api> | undefined, headers: Record<string, string>): boolean {
    if (!isNativeClaudeBridgeModel(model)) return false;
    const reading = config.claudeBridgeUsage
      ? claudeBridgeUsage.recordHeaders(headers)
      : parseClaudeBridgeRateLimitHeaders(headers, now());
    const fraction = reading?.fraction ?? (config.claudeBridgeUsage ? claudeBridgeUsage.fraction() : undefined);
    return (fraction ?? 0) >= QUOTA_ASYMPTOTE;
  }

  function liveGroupHold(
    route: RouteRef | undefined,
  ): { group: string; key: string; hold: Cooldown | undefined } | undefined {
    if (!route) return undefined;
    const group = quotaGroupFor(config, route.provider);
    const key = groupCooldownKey(group);
    return { group, key, hold: quota.cooldowns[key] };
  }

  pi.on("after_provider_response", (event, ctx) => {
    // Pi 1.9 omits the model from this event. Use the model returned by the current virtual request, not the user
    // route's bookkeeping (`lastDispatched`), which does not track direct/continuation calls or all retries.
    const routed = isRouterModel(ctx.model);
    const model = routed ? routedResponseModel : ctx.model;
    const dispatched = routed ? lastDispatched : undefined;
    // Snapshot any live hold before `captureClaudePlan` can clear it via `onSample`, so a same-request failure after
    // a healthy reading still keeps the probe's history.
    const before = liveGroupHold(dispatched);
    const planExhausted = captureClaudePlan(model, event.headers);
    // Only responses to requests this router dispatched can be attributed to `lastDispatched`.
    if (!dispatched || !before) return;
    const used = parseRateLimitUsedFraction(event.headers);
    let next = used === undefined ? quota : recordObservedFraction(quota, before.group, used, now());
    if (event.status >= 200 && event.status < 300) {
      // This is a new request: an earlier request's Retry-After is not its failure's, whatever the plan says.
      lastRetryAfterMs = undefined;
      if (!planExhausted) {
        const hold = next.cooldowns[before.key] ?? before.hold;
        clearedHold = hold ? { key: before.key, hold } : undefined;
        next = clearCooldowns(next, config, dispatched.provider, dispatched.modelId);
      }
    } else {
      if (before.hold && !next.cooldowns[before.key]) clearedHold = { key: before.key, hold: before.hold };
      lastRetryAfterMs = parseRetryAfterMs(event.headers, now());
    }
    updateQuota(next);
  });

  pi.on("tool_result", (event, ctx) => {
    if (!isRouterModel(ctx.model)) return;
    if (event.isError) {
      const text = event.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
      const signature = failureSignature(event.toolName, text);
      const seen = failureCounts.get(signature);
      if (seen?.editSince) pendingFloor = nextTierUp(last?.decision.tier ?? "medium");
      failureCounts.set(signature, { count: (seen?.count ?? 0) + 1, editSince: false });
    } else if (event.toolName === "edit" || event.toolName === "write") {
      for (const value of failureCounts.values()) value.editSince = true;
    }
  });

  pi.on("agent_settled", () => {
    // A queued follow-up can start another run after agent_end, before the session settles.
    steerPending = false;
  });

  pi.on("agent_end", (event, ctx) => {
    routedResponseModel = undefined;
    // Every response counts against its provider's quota, whichever model the user selected.
    const routed = isRouterModel(ctx.model);
    for (const message of event.messages) {
      if ((message as { role?: string }).role !== "assistant") continue;
      const assistant = message as AssistantMessage;
      if (assistant.provider === ROUTER_PROVIDER) continue;
      const usage = usageEvent(config, {
        now: now(),
        provider: assistant.provider,
        modelId: assistant.model,
        tokens: assistant.usage.totalTokens,
      });
      updateQuota(addUsage(quota, usage, now()), [usage]);
      if (!routed) continue;
      const promptTokens = assistant.usage.input + assistant.usage.cacheRead;
      if (promptTokens > 0) {
        lastCache = {
          key: routeKey({ provider: assistant.provider, modelId: assistant.model }),
          share: assistant.usage.cacheRead / promptTokens,
        };
      }
      if (assistant.stopReason === "error" && !isContextOverflow(assistant)) {
        recordFailure(
          { provider: assistant.provider, modelId: assistant.model, effort: "medium" },
          assistant.errorMessage,
          assistant.timestamp,
          ctx,
        );
      } else if (assistant.stopReason === "length") {
        pendingFloor = nextTierUp(last?.decision.tier ?? "medium");
      }
    }
    if (!routed) return;
    void emit({ kind: "outcome", outcome: "agent_end", taskId: last?.decision.lease.taskId }, ctx);
  });

  function branchSettings(ctx: ExtensionContext): Settings {
    let found: Settings = { pin: {} };
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === SETTINGS_ENTRY) found = parseSettings(entry.data) ?? found;
    }
    return found;
  }

  function persistSettings(): void {
    pi.appendEntry(SETTINGS_ENTRY, settings);
  }

  function describeCooldown(key: string, cooldown: Cooldown): string {
    const details = [
      cooldown.reason || "no reason",
      `streak ${String(cooldown.streak)}`,
      cooldown.since === undefined ? "set before start times were kept" : `set ${iso(cooldown.since)}`,
    ];
    if (key.startsWith("group:")) {
      const probeAt = nextProbeAt(cooldown);
      details.push(probeAt === undefined || probeAt <= now() ? "probe due" : `next probe ${iso(probeAt)}`);
    }
    return `${key} until ${iso(cooldown.until)} (${details.join(", ")})`;
  }

  function describeSettings(ctx: ExtensionContext): string {
    const floor = settings.pin.tier ? undefined : (pendingManualFloor?.tier ?? activeTaskLease(ctx)?.manualFloor);
    return `mode: ${mode()}${settings.mode ? " (session)" : ""}  pin: ${
      settings.pin.tier ?? "auto"
    }/${settings.pin.effort ?? "auto"}${floor ? `  floor: ${floor}` : ""}`;
  }

  function statusText(ctx: ExtensionContext): string {
    const lines = [describeSettings(ctx), `baseline: ${routeKey(config.baseline)}@${config.baseline.effort}`];
    if (last) {
      const d = last.decision;
      lines.push(
        `last: ${d.reason} → ${d.tier} ${routeKey(d.route)}@${d.route.effort} (${d.archetype}${
          d.pHigher !== undefined ? `, p=${d.pHigher.toFixed(2)}` : ""
        }); dispatched ${routeKey(last.actual)}@${last.actual.effort}`,
        `notes: ${d.notes.join("; ")}`,
        `classifier: ${last.attempts.map((a) => `${a.stage}=${a.outcome}${a.detail ? `(${a.detail})` : ""}`).join(", ") || "not run"}`,
      );
      if (last.dropped.length) lines.push(`dropped: ${last.dropped.map((d) => `${d.route} (${d.reason})`).join(", ")}`);
    }
    const groups = Object.keys(config.quotaGroups)
      .map((group) => {
        const fraction = usedFraction(quota, config, group, now());
        return fraction === undefined ? undefined : `${group} ${(fraction * 100).toFixed(0)}%`;
      })
      .filter(Boolean);
    // Only requests Pi sent on this machine count against the configured budgets; usage elsewhere is invisible.
    if (groups.length) lines.push(`quota (Pi-sent requests vs budget, rate-limit headers): ${groups.join(", ")}`);
    const goFraction = goUsage.fraction(nativeGoKey(ctx));
    if (goFraction !== undefined) lines.push(`OpenCode Go allowance (API): ${(goFraction * 100).toFixed(0)}% used`);
    const codexFraction = codexUsage.fraction(nativeCodexCredential(ctx));
    if (codexFraction !== undefined) {
      lines.push(`ChatGPT/Codex subscription (undocumented API): ${(codexFraction * 100).toFixed(0)}% used`);
    }
    const claudeFraction = config.claudeBridgeUsage ? claudeBridgeUsage.sample()?.fraction : undefined;
    if (claudeFraction !== undefined) {
      lines.push(`Claude Code subscription (bridge): ${(claudeFraction * 100).toFixed(0)}% used`);
    }
    const antigravityStatus = antigravityUsage.display(antigravityBinary(ctx));
    if (antigravityStatus) lines.push(antigravityStatus);
    const cooling = Object.entries(quota.cooldowns)
      .filter(([, c]) => c.until > now())
      .map(([key, c]) => describeCooldown(key, c));
    if (cooling.length) lines.push(`cooldowns: ${cooling.join(", ")}`);
    if (warnings.length) lines.push(`config warnings: ${warnings.join("; ")}`);
    return lines.join("\n");
  }

  async function escalateTask(ctx: ExtensionContext): Promise<void> {
    if (settings.pin.tier) {
      ctx.ui.notify(`Tier is pinned to "${settings.pin.tier}"; unpin first with /route pin auto`, "error");
      return;
    }
    const lease = activeTaskLease(ctx);
    if (!lease) {
      ctx.ui.notify("Nothing routed yet", "warning");
      return;
    }
    const baseTier = maxTier(
      maxTier(lease.tier, lease.manualFloor ?? "micro"),
      maxTier(lease.failureFloor ?? "micro", pendingFloor ?? "micro"),
    );
    const pendingManual = pendingManualFloor?.taskId === lease.taskId ? pendingManualFloor.tier : undefined;
    const currentTier = pendingManual ? maxTier(baseTier, pendingManual) : baseTier;
    const next = nextTierUp(currentTier);
    if (next === currentTier) {
      ctx.ui.notify(`Already at the maximum tier (${currentTier})`, "error");
      return;
    }
    pendingManualFloor = { tier: next, taskId: lease.taskId };
    setStatus(ctx);
    ctx.ui.notify(`Escalated task tier from ${currentTier} to ${next}`, "info");
    await emit(
      {
        kind: "settings",
        mode: mode(),
        pin: settings.pin,
        escalate: { from: currentTier, to: next, taskId: lease.taskId },
      },
      ctx,
    );
  }

  const SUBCOMMANDS = ["status", "shadow", "active", "reset", "pin", "effort", "escalate", "fail"];

  pi.registerCommand("route", {
    description:
      "Model router: status | shadow | active | reset | pin <tier|auto> | effort <level|auto> | escalate | fail",
    getArgumentCompletions: (prefix) =>
      SUBCOMMANDS.filter((name) => name.startsWith(prefix)).map((name) => ({ value: name, label: name })),
    handler: async (args, ctx) => {
      // "".split(/\s+/) is [""], so a bare /route needs an explicit default.
      const [token = "", value] = args.trim().split(/\s+/);
      const command = token === "" ? "status" : token;
      switch (command) {
        case "status":
          ctx.ui.notify(statusText(ctx), "info");
          return;
        case "shadow":
        case "active":
          settings = { ...settings, mode: command };
          break;
        case "reset":
          pendingBoundary = "manual_reset";
          pendingFloor = undefined;
          pendingManualFloor = undefined;
          settings = { pin: {} };
          break;
        case "pin":
          if (value === "auto" || value === undefined)
            settings = { ...settings, pin: withoutKey(settings.pin, "tier") };
          else if (isTier(value)) {
            pendingManualFloor = undefined;
            settings = { ...settings, pin: { ...settings.pin, tier: value } };
          } else {
            ctx.ui.notify(`Unknown tier "${value}" (micro, low, medium, high, auto)`, "error");
            return;
          }
          break;
        case "effort":
          if (value === "auto" || value === undefined)
            settings = { ...settings, pin: withoutKey(settings.pin, "effort") };
          else if (isEffort(value)) settings = { ...settings, pin: { ...settings.pin, effort: value } };
          else {
            ctx.ui.notify(`Unknown effort "${value}"`, "error");
            return;
          }
          break;
        case "escalate":
          await escalateTask(ctx);
          return;
        case "fail":
          if (!lastDispatched) {
            ctx.ui.notify("Nothing routed yet", "warning");
            return;
          }
          updateQuota(applyCooldown(quota, routeKey(lastDispatched), { now: now(), reason: "manual /route fail" }));
          ctx.ui.notify(`Cooling down ${routeKey(lastDispatched)}; the next turn falls back`, "info");
          return;
        default: {
          ctx.ui.notify(`Unknown /route subcommand "${command}"`, "error");
          return;
        }
      }
      persistSettings();
      setStatus(ctx);
      ctx.ui.notify(statusText(ctx).split("\n")[0] ?? "", "info");
      await emit({ kind: "settings", mode: mode(), pin: settings.pin }, ctx);
    },
  });
}

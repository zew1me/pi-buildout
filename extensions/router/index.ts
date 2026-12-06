import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
import { classifyFailure, failureSignature } from "./core/fallback.ts";
import { rulesFeatures } from "./core/features.ts";
import type { TaskFeatures } from "./core/features.ts";
import { boundaryGate, normalizeRouterState } from "./core/lease.ts";
import type { HardBoundary, Lease, RouterState } from "./core/lease.ts";
import {
  applyCooldown,
  clearCooldowns,
  cooldownSnapshot,
  emptyQuotaState,
  groupCooldownKey,
  mergeQuotaStates,
  normalizeQuotaState,
  omitKeys,
  parseRateLimitUsedFraction,
  parseRetryAfterMs,
  recordObservedFraction,
  recordUsage,
  syncedBaseline,
  usedFraction,
} from "./core/quota.ts";
import type { QuotaState } from "./core/quota.ts";
import { buildSynopsis, hasImage, messageText } from "./core/synopsis.ts";
import type { SynopsisMessage } from "./core/synopsis.ts";
import { isEffort, isForbiddenRoute, isTier, maxTier, routeKey, TIERS } from "./core/types.ts";
import type { Effort, RouteRef, RouterMode, Tier } from "./core/types.ts";
import { CODEX_PROVIDER, CodexLogin, CodexUsage, isNativeCodexModel } from "./codex-usage.ts";
import type { CodexCredential } from "./codex-usage.ts";
import { GoLogin } from "./go-login.ts";
import { isNativeGoModel, OpenCodeUsage } from "./opencode-usage.ts";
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

/** How often an idle process merges other processes' usage from the shared ledger. */
const QUOTA_REFRESH_MS = 30_000;

export default function routerExtension(pi: ExtensionAPI, options: RouterOptions = {}) {
  const agentDir = options.agentDir ?? getAgentDir();
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const routerDir = join(agentDir, "router");
  const quotaPath = join(routerDir, "quota.json");
  const goUsage = new OpenCodeUsage({
    now,
    fetch: options.usageFetch ?? globalThis.fetch,
    onAuthRejected: (key) => {
      goLogin.reject(key);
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
  });
  const codexLogin = new CodexLogin(agentDir, () => {
    codexUsage.stop();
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
  /** Cache share of the last response, tied to the route that produced it. */
  let lastCache: { key: string; share: number } | undefined;
  let lastRetryAfterMs: number | undefined;
  let pendingFloor: Tier | undefined;
  let last: LastDecision | undefined;
  const processedFailures = new Set<number>();
  const failureCounts = new Map<string, { count: number; editSince: boolean }>();
  let saveTimer: NodeJS.Timeout | undefined;
  let refreshTimer: NodeJS.Timeout | undefined;
  /** Ledger changes made in memory, and how many of them have reached the file. */
  let changes = 0;
  let written = 0;
  /** Set at shutdown so an in-flight background write never lands after the final one. */
  let closed = false;
  let syncing: Promise<void> | undefined;
  /** Cooldowns as of the last merge, to tell local clears from other processes' new cooldowns. */
  let synced: Record<string, number> = {};

  const mode = (): RouterMode => settings.mode ?? config.mode;

  // The ledger is shared by every Pi process on this machine and is an approximation. All file work is
  // best effort and asynchronous, off the request path; failures are silent and retried on the next sync.
  // Merging (never replacing) means a record lost to a concurrent write returns on its owner's next sync, which
  // shutdown always runs.

  function parseLedger(text: string): QuotaState {
    try {
      return normalizeQuotaState(JSON.parse(text));
    } catch {
      return emptyQuotaState();
    }
  }

  function tempPath(): string {
    return `${quotaPath}.${String(process.pid)}.${randomUUID()}.tmp`;
  }

  type LedgerRead = { disk: QuotaState; exists: boolean } | undefined;

  /** A missing file is an empty ledger; any other read failure skips this sync rather than overwrite the file. */
  function ledgerRead(read: () => string): LedgerRead {
    try {
      return { disk: parseLedger(read()), exists: true };
    } catch (error) {
      return (error as NodeJS.ErrnoException | null)?.code === "ENOENT"
        ? { disk: emptyQuotaState(), exists: false }
        : undefined;
    }
  }

  async function readLedger(): Promise<LedgerRead> {
    let text: string;
    try {
      text = await readFile(quotaPath, "utf8");
    } catch (error) {
      return ledgerRead(() => {
        throw error;
      });
    }
    return ledgerRead(() => text);
  }

  /** Read through a call: shutdown can set `closed` while a sync awaits I/O. */
  const isClosed = (): boolean => closed;

  /** Merge the file into memory and, when the result differs from it, write the union back. */
  async function syncQuota(): Promise<void> {
    while (syncing) {
      await syncing;
      if (changes === written) return;
    }
    if (closed) return;
    syncing = (async () => {
      const read = await readLedger();
      if (!read || isClosed()) return;
      quota = mergeQuotaStates(quota, read.disk, now(), synced);
      // Unwritten local cooldown changes keep their old baseline until a write lands; otherwise, after a failed
      // write, the next merge would misread a local cooldown as cleared elsewhere, or a local clear as renewed
      // elsewhere. Keys the file already agrees on advance now, so a clear of an imported cooldown sticks.
      const merged = cooldownSnapshot(quota);
      synced = syncedBaseline(synced, merged, cooldownSnapshot(read.disk));
      const target = changes;
      const json = JSON.stringify(quota);
      const differs = read.exists ? json !== JSON.stringify(read.disk) : target !== written;
      if (!differs) {
        written = target;
        synced = merged;
        return;
      }
      const temp = tempPath();
      try {
        await mkdir(dirname(quotaPath), { recursive: true });
        await writeFile(temp, json, "utf8");
        // Synchronous, with no await between the check and the rename: shutdown's final write cannot land
        // first and then be replaced by this older snapshot.
        if (isClosed()) return;
        renameSync(temp, quotaPath);
        written = target;
        synced = merged;
      } finally {
        await unlink(temp).catch(() => undefined);
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        syncing = undefined;
      });
    await syncing;
  }

  /**
   * Final merge at shutdown: synchronous so it completes, still silent. It reads and merges even with nothing
   * pending: another process may have renamed an older snapshot over this one's records, and after shutdown
   * there is no next sync to bring them back. It writes only when the merge differs from the file.
   */
  function syncQuotaNow(): void {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    closed = true;
    const temp = tempPath();
    try {
      const read = ledgerRead(() => readFileSync(quotaPath, "utf8"));
      if (!read) return;
      quota = mergeQuotaStates(quota, read.disk, now(), synced);
      const merged = cooldownSnapshot(quota);
      synced = syncedBaseline(synced, merged, cooldownSnapshot(read.disk));
      const json = JSON.stringify(quota);
      const differs = read.exists ? json !== JSON.stringify(read.disk) : changes !== written;
      if (differs) {
        mkdirSync(dirname(quotaPath), { recursive: true });
        writeFileSync(temp, json, "utf8");
        renameSync(temp, quotaPath);
      }
      written = changes;
      synced = merged;
    } catch {
      rmSync(temp, { force: true });
    }
  }

  function saveQuota(): void {
    changes += 1;
    if (saveTimer || closed) return;
    saveTimer = setTimeout(() => {
      saveTimer = undefined;
      void syncQuota();
    }, 1_000);
    saveTimer.unref();
  }

  /** Picks up other processes' usage in the background while this one is idle. */
  function startQuotaRefresh(): void {
    closed = false;
    clearInterval(refreshTimer);
    void syncQuota();
    refreshTimer = setInterval(() => void syncQuota(), QUOTA_REFRESH_MS);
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
        quota = applyCooldown(quota, classifierKey(provider, modelId), {
          now: now(),
          reason: `classifier ${failure.kind}`,
          initialStep: failure.initialStep,
        });
        saveQuota();
      },
      onSuccess: (provider, modelId) => {
        const key = classifierKey(provider, modelId);
        if (quota.cooldowns[key]) {
          quota = { ...quota, cooldowns: omitKeys(quota.cooldowns, key) };
          saveQuota();
        }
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
    return nativeCodexAuth(ctx) ? codexLogin.usable(now()) : undefined;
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
        void codexUsage.refresh(config.codexUsagePollMs, codexLogin.usable(now()));
      }
    });
  }

  function candidatesFor(ctx: ExtensionContext, needsImage: boolean): Candidate[] {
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
    if (!last) {
      ctx.ui.setStatus(STATUS_KEY, `router ${mode()}`);
      return;
    }
    const d = last.decision;
    const would = `${d.tier}:${d.route.modelId}@${d.route.effort}`;
    ctx.ui.setStatus(
      STATUS_KEY,
      shadow ? `router shadow → would ${would} (${d.reason})` : `router ${would} (${d.reason})`,
    );
  }

  async function routeUser(
    request: ModelRouteRequest<RouterState>,
    ctx: ExtensionContext,
  ): Promise<ModelRoute<RouterState>> {
    refreshGoUsage(ctx);
    refreshCodexUsage(ctx);
    const state = normalizeRouterState(request.state);
    const messages = request.messages as readonly SynopsisMessage[];
    const user = lastUser(messages);
    const history = messages.slice(0, user.index);
    const boundary = pendingBoundary;
    pendingBoundary = undefined;
    const steering = steerPending;
    steerPending = false;

    let lease: Lease | undefined = state.lease;
    if (lease && pendingFloor) lease = { ...lease, failureFloor: maxTier(lease.failureFloor ?? "micro", pendingFloor) };
    pendingFloor = undefined;

    const gate = steering
      ? ({ action: "continue", reason: "steering/follow-up stays in the running task" } as const)
      : boundaryGate(lease, user.text, boundary);

    let attempts: ChainResult["attempts"] = [];
    let features: TaskFeatures | undefined;
    if (gate.action !== "continue") {
      const pending = prefetch?.prompt === user.text ? prefetch.promise : undefined;
      prefetch = undefined;
      const result = await (pending ?? classify(ctx, user.text, history));
      attempts = result.attempts;
      features = result.features;
      if (!features && !lease) features = rulesFeatures(user.text);
    }

    const candidates = candidatesFor(ctx, user.image);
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
    lastDispatched = resolved.route;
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
    const needsImage = lastUser(request.messages).image;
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
    lastDispatched = resolved.route;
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
    quota = applyCooldown(quota, key, {
      now: now(),
      reason: failure.kind,
      initialStep: failure.initialStep,
      ...(lastRetryAfterMs !== undefined ? { retryAfterMs: lastRetryAfterMs } : {}),
    });
    lastRetryAfterMs = undefined;
    saveQuota();
    void emit({ kind: "cooldown", key, failure: failure.kind, until: quota.cooldowns[key]?.until }, ctx);
  }

  pi.registerVirtualModel<RouterState>({
    provider: ROUTER_PROVIDER,
    id: ROUTER_MODEL_ID,
    name: "Router (auto)",
    input: ["text", "image"],
    async route(request, ctx) {
      switch (request.reason) {
        case "direct": {
          const route =
            mode() === "active" ? decideDirect(candidatesFor(ctx, false), config.baseline) : config.baseline;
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
    },
  });

  pi.on("session_start", (event, ctx) => {
    sessionGeneration += 1;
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
    setStatus(ctx);
  });

  pi.on("model_select", (_event, ctx) => {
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

  pi.on("session_compact", () => {
    pendingBoundary = "post_compaction";
  });

  pi.on("session_shutdown", () => {
    sessionGeneration += 1;
    goLogin.stop();
    goUsage.stop();
    codexLogin.stop();
    codexUsage.stop();
    clearInterval(refreshTimer);
    syncQuotaNow();
  });

  pi.on("input", (event, ctx) => {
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

  pi.on("after_provider_response", (event, ctx) => {
    // Only responses to requests this router dispatched can be attributed to `lastDispatched`.
    if (!lastDispatched || !isRouterModel(ctx.model)) return;
    const group = quotaGroupFor(config, lastDispatched.provider);
    const used = parseRateLimitUsedFraction(event.headers);
    if (used !== undefined) quota = recordObservedFraction(quota, group, used, now());
    if (event.status >= 200 && event.status < 300) {
      const hadCooldown =
        quota.cooldowns[groupCooldownKey(group)] !== undefined ||
        quota.cooldowns[routeKey(lastDispatched)] !== undefined;
      if (hadCooldown) quota = clearCooldowns(quota, config, lastDispatched.provider, lastDispatched.modelId);
      if (hadCooldown || used !== undefined) saveQuota();
      lastRetryAfterMs = undefined;
    } else {
      lastRetryAfterMs = parseRetryAfterMs(event.headers, now());
    }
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

  pi.on("agent_end", (event, ctx) => {
    // Every response counts against its provider's quota, whichever model the user selected.
    const routed = isRouterModel(ctx.model);
    for (const message of event.messages) {
      if ((message as { role?: string }).role !== "assistant") continue;
      const assistant = message as AssistantMessage;
      if (assistant.provider === ROUTER_PROVIDER) continue;
      quota = recordUsage(quota, config, {
        now: now(),
        provider: assistant.provider,
        modelId: assistant.model,
        tokens: assistant.usage.totalTokens,
      });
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
    saveQuota();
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

  function statusText(ctx: ExtensionContext): string {
    const lines = [
      `mode: ${mode()}${settings.mode ? " (session)" : ""}  pin: ${
        settings.pin.tier ?? "auto"
      }/${settings.pin.effort ?? "auto"}`,
      `baseline: ${routeKey(config.baseline)}@${config.baseline.effort}`,
    ];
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
    if (groups.length) lines.push(`quota (local ledger/headers): ${groups.join(", ")}`);
    const goFraction = goUsage.fraction(nativeGoKey(ctx));
    if (goFraction !== undefined) lines.push(`OpenCode Go allowance (API): ${(goFraction * 100).toFixed(0)}% used`);
    const codexFraction = codexUsage.fraction(nativeCodexCredential(ctx));
    if (codexFraction !== undefined) {
      lines.push(`ChatGPT/Codex subscription (undocumented API): ${(codexFraction * 100).toFixed(0)}% used`);
    }
    const cooling = Object.entries(quota.cooldowns)
      .filter(([, c]) => c.until > now())
      .map(([key, c]) => `${key} until ${new Date(c.until).toISOString()}`);
    if (cooling.length) lines.push(`cooldowns: ${cooling.join(", ")}`);
    if (warnings.length) lines.push(`config warnings: ${warnings.join("; ")}`);
    return lines.join("\n");
  }

  const SUBCOMMANDS = ["status", "shadow", "active", "reset", "pin", "effort", "fail"];

  pi.registerCommand("route", {
    description: "Model router: status | shadow | active | reset | pin <tier|auto> | effort <level|auto> | fail",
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
          settings = { pin: {} };
          break;
        case "pin":
          if (value === "auto" || value === undefined)
            settings = { ...settings, pin: withoutKey(settings.pin, "tier") };
          else if (isTier(value)) settings = { ...settings, pin: { ...settings.pin, tier: value } };
          else {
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
        case "fail":
          if (!lastDispatched) {
            ctx.ui.notify("Nothing routed yet", "warning");
            return;
          }
          quota = applyCooldown(quota, routeKey(lastDispatched), { now: now(), reason: "manual /route fail" });
          saveQuota();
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

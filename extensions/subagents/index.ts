import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { completeSimple } from "@earendil-works/pi-ai/compat";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import type { Api, Model } from "@earendil-works/pi-ai/compat";
import {
  buildSessionContext,
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  CONTEXT_MODES,
  MAX_WAIT_TEXT_CHARS,
  THINKING_LEVELS,
  boundContextForModel,
  clampThinkingLevel,
  excludeCurrentDelegationTurn,
  extractTextContent,
  findRequestedModel,
  formatModelCatalog,
  parseClassifierDecision,
  parseLineage,
  parseModelRequest,
  safeTerminalText,
  truncateMiddle,
  withoutStderr,
} from "./helpers.ts";
import type { ThinkingLevel } from "./helpers.ts";
import { DESCENDANT_STATUS_KEY, ManagedSubagent } from "./rpc.ts";
import { SUBAGENT_NOTIFICATION_TYPE, isolatedChildArgs, notifyParentSession, registerSignaling } from "./signaling.ts";
import type { ChildSnapshot } from "./rpc.ts";

const MAX_CLASSIFIER_CONTEXT_CHARS = 24_000;
const MAX_STATUS_TEXT_CHARS = 45_000;
const MAX_ROOT_CHILDREN = 8;
const MAX_NESTED_CHILDREN = 2;
const MAX_RETAINED_CHILDREN = 32;
const MAX_DEPTH = 3;
const DEPTH_ENV = "PI_SIMPLE_SUBAGENT_DEPTH";
const LINEAGE_ENV = "PI_SIMPLE_SUBAGENT_LINEAGE";
const AUTH_PROVIDER_ENV = "PI_SIMPLE_SUBAGENT_AUTH_PROVIDER";
const AUTH_KEY_ENV = "PI_SIMPLE_SUBAGENT_API_KEY";
const AUTH_HEADERS_ENV = "PI_SIMPLE_SUBAGENT_AUTH_HEADERS";
const SELF_EXTENSION_PATH = fileURLToPath(import.meta.url);
const AUTH_BRIDGE_PATH = join(dirname(SELF_EXTENSION_PATH), "auth-bridge.ts");

// Pi 1.9.0's StringEnum returns a pi-schema Schema, which TypeBox's Type.Object cannot infer. This emits the same
// provider-safe `{ type: "string", enum }` shape as a TypeBox schema.
function StringEnum<T extends readonly string[]>(values: T, options: { description: string }) {
  return Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...options });
}

const SubagentParameters = Type.Object({
  action: StringEnum(["create", "list", "status", "wait", "steer", "follow_up", "interrupt", "stop"] as const, {
    description:
      "create a child; inspect transcript diagnostics with status; wait for only its final text and metadata (no partial output on timeout); steer now; queue follow_up; interrupt its current operation; or stop its process",
  }),
  task: Type.Optional(
    Type.String({
      description: "For create: the complete task. For steer/follow_up: the additional message.",
    }),
  ),
  id: Type.Optional(Type.String({ description: "Direct child id for status/control actions" })),
  name: Type.Optional(
    Type.String({ description: "Optional human-readable name when creating a child", maxLength: 120 }),
  ),
  model: Type.Optional(
    Type.String({
      description:
        "Optional model request, such as gpt-5.6-luna or openai/gpt-5.6-luna. Preserve a model explicitly requested by the user.",
    }),
  ),
  effort: Type.Optional(
    StringEnum(THINKING_LEVELS, {
      description: "Optional reasoning effort. Preserve an effort explicitly requested by the user, for example high.",
    }),
  ),
  contextMode: Type.Optional(
    StringEnum(CONTEXT_MODES, {
      description:
        "For create: task_compacted (default) seeds task-specific parent conversation context; none skips parent conversation and compaction, starting with only the task. This does not isolate files, credentials, project instructions, settings, skills, or extensions.",
    }),
  ),
  timeoutMs: Type.Optional(
    Type.Integer({
      description:
        "For wait only: maximum time in milliseconds without stopping the child. Settled waits return final assistant text and metadata only; timeouts return metadata without partial output. Wait again or use status for transcript diagnostics. Use 120000 for 120 seconds (default 120000, max 600000).",
      minimum: 1,
      maximum: 600_000,
    }),
  ),
});

type PiModel = NonNullable<ExtensionContext["model"]>;

// Parent extension registrations do not exist in the resource-isolated child.
// The auth bridge carries credentials/headers, not model or stream definitions.
function assertIsolatedModel(model: PiModel): void {
  const provider = getBuiltinProviders().find((candidate) => candidate === model.provider);
  // An extension can also override a bundled model's endpoint, which the child cannot reproduce.
  if (
    !provider ||
    !getBuiltinModels(provider).some(
      (candidate) => candidate.id === model.id && candidate.api === model.api && candidate.baseUrl === model.baseUrl,
    )
  ) {
    throw new Error(
      `Isolated spawn requires a built-in model at its bundled endpoint; '${model.provider}/${model.id}' may depend on a parent extension, custom catalog, or endpoint override that is not bridged.`,
    );
  }
}

type Selection = {
  model: PiModel;
  effort: ThinkingLevel;
  source: "explicit" | "classified" | "fallback";
  rationale?: string;
};

function currentDepth(): number {
  const value = Number(process.env[DEPTH_ENV] ?? "0");
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

/** Owner chain of this process: child ids from the root session's direct child down to this process. */
function currentLineage(): string[] {
  return parseLineage(process.env[LINEAGE_ENV], MAX_DEPTH);
}

/** Print and JSON modes answer one prompt and exit; session shutdown then stops every child. */
function isOneShotRun(ctx: ExtensionContext): boolean {
  return ctx.mode === "print" || ctx.mode === "json";
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  signal?.throwIfAborted();
}

function modelRuntimeFromContext(ctx: ExtensionContext): ModelRuntime {
  // Pi exposes a compatibility ModelRegistry facade to extensions while
  // createAgentSession accepts its underlying canonical ModelRuntime.
  const runtime = Reflect.get(ctx.modelRegistry, "runtime") as unknown;
  if (!runtime) throw new Error("Pi did not expose the active model runtime.");
  // The reflected field is Pi's own ModelRuntime instance; the type is only lost through Reflect.get.
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
  return runtime as ModelRuntime;
}

function textFromAssistant(response: { content: unknown }): string {
  return extractTextContent(response.content).trim();
}

function parentThinking(pi: ExtensionAPI): ThinkingLevel {
  const value = pi.getThinkingLevel();
  return THINKING_LEVELS.includes(value) ? value : "off";
}

async function utilityCompletion(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  prompt: string,
  maxTokens: number,
  signal: AbortSignal | undefined,
): Promise<string> {
  throwIfAborted(signal);
  if (!ctx.model) throw new Error("The parent session has no selected model.");
  const parentModel = ctx.model as unknown as Model<Api>;
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(parentModel);
  throwIfAborted(signal);
  if (!auth.ok) throw new Error(auth.error);
  const effort = clampThinkingLevel(parentThinking(pi), parentModel);
  const response = await completeSimple(
    parentModel,
    {
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: prompt }],
          timestamp: Date.now(),
        },
      ],
    },
    {
      maxTokens,
      ...(auth.apiKey ? { apiKey: auth.apiKey } : {}),
      ...(auth.headers ? { headers: auth.headers } : {}),
      ...(auth.env ? { env: auth.env } : {}),
      ...(signal ? { signal } : {}),
      ...(effort === "off" ? {} : { reasoning: effort }),
    },
  );
  throwIfAborted(signal);
  const text = textFromAssistant(response);
  if (!text) throw new Error("Utility model returned an empty response.");
  return text;
}

async function compactContextForTask(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  task: string,
  signal: AbortSignal | undefined,
): Promise<{ summary: string; fallback: boolean }> {
  throwIfAborted(signal);
  const built = buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId());
  // The current turn contains the user's orchestration request and this
  // subagent tool call. The delegated task is supplied separately; including
  // this turn in the seed can make a child recursively repeat orchestration.
  const parentMessages = excludeCurrentDelegationTurn(built.messages);
  if (parentMessages.length === 0) return { summary: "", fallback: false };

  const sessionManager = SessionManager.inMemory(ctx.cwd);
  for (const message of parentMessages) {
    if (message.role === "branchSummary" || message.role === "compactionSummary") {
      sessionManager.appendCustomMessageEntry("subagent-context-summary", message.summary, false);
    } else {
      sessionManager.appendMessage(message);
    }
  }
  // Pi compaction retains a recent boundary. A synthetic final boundary lets the
  // compactor summarize all real parent messages even when the parent is small.
  sessionManager.appendMessage({
    role: "user",
    content: [{ type: "text", text: "Compaction boundary for delegated work." }],
    timestamp: Date.now(),
  });
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true, reserveTokens: 8_192, keepRecentTokens: 1 },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: ctx.cwd,
    agentDir: getAgentDir(),
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  let compactSession: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  let abortCompaction: (() => void) | undefined;
  try {
    await resourceLoader.reload();
    throwIfAborted(signal);
    const created = await createAgentSession({
      cwd: ctx.cwd,
      agentDir: getAgentDir(),
      ...(ctx.model ? { model: ctx.model } : {}),
      thinkingLevel: parentThinking(pi),
      modelRuntime: modelRuntimeFromContext(ctx),
      resourceLoader,
      sessionManager,
      settingsManager,
      noTools: "all",
    });
    throwIfAborted(signal);
    compactSession = created.session;
    abortCompaction = () => compactSession?.abortCompaction();
    signal?.addEventListener("abort", abortCompaction, { once: true });
    const result = await compactSession.compact(
      `Create context specifically for this delegated task:\n\n${task}\n\nPreserve relevant user requirements, constraints, decisions and rationale, exact file paths and symbols, commands and results, repository state, unresolved questions, and failures. Omit unrelated discussion. Do not solve the task or add a persona.`,
    );
    throwIfAborted(signal);
    return { summary: result.summary, fallback: false };
  } catch (error) {
    if (signal?.aborted) throw error;
    // Context seeding is an optimization, not a launch dependency. Fail open
    // with a truly fresh child rather than forwarding an unreviewed raw transcript.
    return { summary: "", fallback: true };
  } finally {
    if (abortCompaction) signal?.removeEventListener("abort", abortCompaction);
    compactSession?.dispose();
  }
}

function resolveRequestedModel(
  ctx: ExtensionContext,
  request: string,
): { model?: PiModel; effort?: ThinkingLevel; error?: string } {
  const available = ctx.modelRegistry.getAvailable();
  const parsed = parseModelRequest(request);
  const result = findRequestedModel(parsed.reference, available, ctx.model?.provider);
  if (!result.model) return { error: result.error ?? `Model '${request}' was not found.` };
  const resolvedModel = result.model as unknown as Model<Api>;
  if (!ctx.modelRegistry.hasConfiguredAuth(resolvedModel)) {
    return { error: `Model '${resolvedModel.provider}/${resolvedModel.id}' is not authenticated.` };
  }
  return {
    model: resolvedModel,
    ...(parsed.effort ? { effort: parsed.effort } : {}),
  };
}

function parentFallback(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  explicitRequestedModel?: PiModel,
  explicitRequestedEffort?: ThinkingLevel,
): Selection {
  const fallbackModel = explicitRequestedModel ?? ctx.model;
  if (!fallbackModel) throw new Error("Cannot create a subagent because the parent has no selected model.");

  const fallbackEffort = clampThinkingLevel(explicitRequestedEffort ?? parentThinking(pi), fallbackModel);

  return {
    model: fallbackModel,
    effort: fallbackEffort,
    source: "fallback",
  };
}

// Model routing deliberately keeps explicit, classified, and fallback paths together.
// eslint-disable-next-line sonarjs/cognitive-complexity
async function selectModel(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  task: string,
  contextSummary: string,
  explicitModel?: string,
  explicitEffort?: ThinkingLevel,
  signal?: AbortSignal,
): Promise<Selection> {
  throwIfAborted(signal);
  let requestedModel: PiModel | undefined;
  let suffixEffort: ThinkingLevel | undefined;
  if (explicitModel) {
    const resolved = resolveRequestedModel(ctx, explicitModel);
    if (!resolved.model) throw new Error(resolved.error);
    requestedModel = resolved.model;
    suffixEffort = resolved.effort;
  }
  const requestedEffort = explicitEffort ?? suffixEffort;
  if (requestedModel && requestedEffort) {
    return {
      model: requestedModel,
      effort: clampThinkingLevel(requestedEffort, requestedModel),
      source: "explicit",
    };
  }

  // Classification is optional. A newer pi runtime can expose a registry
  // facade before its runtime is initialized; do not make delegation fail on
  // this best-effort lookup.
  let available: ReturnType<typeof ctx.modelRegistry.getAvailable>;
  try {
    available = ctx.modelRegistry.getAvailable();
  } catch {
    return parentFallback(pi, ctx, requestedModel, requestedEffort);
  }
  if (available.length === 0) return parentFallback(pi, ctx, requestedModel, requestedEffort);
  const catalog = formatModelCatalog(available);
  const fixedChoice = [
    requestedModel ? `model=${requestedModel.provider}/${requestedModel.id}` : undefined,
    requestedEffort ? `effort=${requestedEffort}` : undefined,
  ]
    .filter(Boolean)
    .join(", ");
  const classifierPrompt = `Classify the difficulty and complexity of a delegated coding-agent task, then choose the best authenticated model and reasoning effort from the exact catalog below. Balance capability, reliability, context needs, latency, and cost. Hard architecture, debugging, security, or broad implementation work generally deserves a stronger model and higher effort; simple lookups and mechanical edits do not. ${fixedChoice ? `The user fixed ${fixedChoice}; preserve those values and classify only what is missing. ` : ""}Return one JSON object only: {"model":"provider/id","effort":"off|minimal|low|medium|high|xhigh|max","rationale":"one short sentence"}.

Task:
${task}

Task-targeted context the child will receive:
${truncateMiddle(contextSummary, MAX_CLASSIFIER_CONTEXT_CHARS)}

Available authenticated models:
${catalog}`;
  try {
    const raw = await utilityCompletion(pi, ctx, classifierPrompt, 1_024, signal);
    throwIfAborted(signal);
    const decision = parseClassifierDecision(raw);
    if (!decision) throw new Error("Classifier did not return valid JSON.");
    let model = requestedModel;
    if (!model) {
      const classified = resolveRequestedModel(ctx, decision.model);
      if (!classified.model) throw new Error(classified.error);
      model = classified.model;
    }
    const effort = requestedEffort ?? decision.effort;
    return {
      model,
      effort: clampThinkingLevel(effort, model),
      source: "classified",
      ...(decision.rationale ? { rationale: decision.rationale } : {}),
    };
    // This catch deliberately also covers resolving the classifier's chosen
    // model: that resolution reads the registry again, which can throw on an
    // uninitialized facade, and a hallucinated model name is a classifier
    // failure. The caller's own explicit model resolves earlier and still
    // propagates. Do not narrow this to the completion call.
  } catch (error) {
    if (signal?.aborted) throw error;
    const fallback = parentFallback(pi, ctx, requestedModel, requestedEffort);
    return {
      model: fallback.model,
      effort: fallback.effort,
      source: "fallback",
      rationale: `Classification failed; used the ${requestedModel ? "requested" : "parent"} model and the ${requestedEffort ? "requested" : "parent"} effort (${error instanceof Error ? error.message : String(error)}).`,
    };
  }
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const currentScript = process.argv[1];
  if (currentScript && !currentScript.startsWith("/$bunfs/root/") && existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }
  const executable = basename(process.execPath).toLowerCase();
  if (!/^(node|bun)(\.exe)?$/.test(executable)) return { command: process.execPath, args };
  return { command: "pi", args };
}

function stringProviderHeaders(headers: Record<string, string | null> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const strings = Object.fromEntries(
    Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null),
  );
  return Object.keys(strings).length > 0 ? strings : undefined;
}

function childEnvironment(
  depth: number,
  lineage: string[],
  provider: string,
  auth: { apiKey?: string; headers?: Record<string, string> },
): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith("PI_SUBAGENT_") &&
        !key.startsWith("PI_INTERCOM_") &&
        key !== AUTH_PROVIDER_ENV &&
        key !== AUTH_KEY_ENV &&
        key !== AUTH_HEADERS_ENV,
    ),
  );
  env[DEPTH_ENV] = String(depth);
  env[LINEAGE_ENV] = JSON.stringify(lineage);
  // Bridge the API key together with the resolved request headers: registering a
  // provider replaces its whole stored request config, so an API key alone would
  // drop configured (or `authHeader`-derived) headers in the child.
  if (auth.apiKey || auth.headers) {
    env[AUTH_PROVIDER_ENV] = provider;
    if (auth.apiKey) env[AUTH_KEY_ENV] = auth.apiKey;
    if (auth.headers) env[AUTH_HEADERS_ENV] = JSON.stringify(auth.headers);
  }
  return env;
}

function shortId(): string {
  return randomUUID().replaceAll("-", "").slice(0, 10);
}

function childName(requested: string | undefined, id: string): string {
  const trimmed = requested?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : `subagent-${id}`;
}

function snapshotSummary(
  snapshot: ChildSnapshot,
): Omit<ChildSnapshot, "transcriptTail" | "stderr"> & { transcriptPreview?: string; stderrPreview?: string } {
  const { transcriptTail, stderr, ...rest } = snapshot;
  return {
    ...rest,
    ...(transcriptTail.trim() ? { transcriptPreview: truncateMiddle(transcriptTail.trim(), 1_000) } : {}),
    ...(stderr ? { stderrPreview: truncateMiddle(stderr, 500) } : {}),
  };
}

function formatTokenCount(value: number): string {
  if (value < 1_000) return String(value);
  if (value < 1_000_000) return `${(value / 1_000).toFixed(value < 10_000 ? 1 : 0)}k`;
  return `${(value / 1_000_000).toFixed(1)}m`;
}

// Status formatting conditionally includes every independently optional field.
// eslint-disable-next-line sonarjs/cognitive-complexity
function formatSnapshot(snapshot: ChildSnapshot): string {
  const age = Math.max(0, Math.round((Date.now() - snapshot.startedAt) / 1000));
  const lines = [
    `Subagent ${snapshot.id} (${truncateMiddle(snapshot.name, 200)})`,
    `state=${snapshot.state} model=${snapshot.model} effort=${snapshot.effort} age=${String(age)}s turns=${String(snapshot.turns)} tools=${String(snapshot.toolCalls)} queued=${String(snapshot.pendingMessages)}`,
    `contextMode=${snapshot.contextMode} lineage=${snapshot.lineage.join(">")} owedDescendants=${String(snapshot.activeDescendants)}`,
    `selection=${snapshot.classification}${snapshot.classificationRationale ? ` — ${snapshot.classificationRationale}` : ""}`,
    `task: ${truncateMiddle(snapshot.task, 4_000)}`,
  ];
  if (snapshot.currentTool) {
    lines.push(`current tool: ${snapshot.currentTool.name} ${snapshot.currentTool.argsPreview}`);
  }
  if (snapshot.stats) {
    const context = snapshot.stats.contextUsage
      ? ` context=${snapshot.stats.contextUsage.tokens === null ? "?" : formatTokenCount(snapshot.stats.contextUsage.tokens)}/${formatTokenCount(snapshot.stats.contextUsage.contextWindow)} (${snapshot.stats.contextUsage.percent === null ? "?" : `${snapshot.stats.contextUsage.percent.toFixed(1)}%`})`
      : "";
    lines.push(
      `usage: tokens=${formatTokenCount(snapshot.stats.tokens.total)} input=${formatTokenCount(snapshot.stats.tokens.input)} output=${formatTokenCount(snapshot.stats.tokens.output)} cost=$${snapshot.stats.cost.toFixed(4)}${context} compactions=${String(snapshot.compactions)}`,
    );
  } else if (snapshot.compactions > 0) {
    lines.push(`compactions=${String(snapshot.compactions)}`);
  }
  if (snapshot.sessionFile) lines.push(`session: ${snapshot.sessionFile}`);
  if (snapshot.error) lines.push(`error: ${snapshot.error}`);
  if (snapshot.stderr) lines.push(`stderr:\n${truncateMiddle(snapshot.stderr, 4_000)}`);
  if (snapshot.transcriptTail.trim())
    lines.push(`transcript tail:\n${truncateMiddle(snapshot.transcriptTail.trim(), MAX_STATUS_TEXT_CHARS)}`);
  else lines.push("transcript tail: (no output yet)");
  return lines.join("\n");
}

// Deliberately select metadata rather than spreading the diagnostic snapshot:
// wait must not return task echoes, tool arguments, stderr, or transcript previews.
function waitSnapshot(snapshot: ChildSnapshot, settled: boolean) {
  return {
    id: snapshot.id,
    name: snapshot.name,
    state: snapshot.state,
    model: snapshot.model,
    effort: snapshot.effort,
    contextMode: snapshot.contextMode,
    classification: snapshot.classification,
    pid: snapshot.pid,
    startedAt: snapshot.startedAt,
    updatedAt: snapshot.updatedAt,
    turns: snapshot.turns,
    toolCalls: snapshot.toolCalls,
    pendingMessages: snapshot.pendingMessages,
    activeDescendants: snapshot.activeDescendants,
    lineage: snapshot.lineage,
    compactions: snapshot.compactions,
    stats: snapshot.stats,
    sessionFile: snapshot.sessionFile,
    ...(snapshot.error ? { error: withoutStderr(snapshot.error) } : {}),
    ...(settled &&
    snapshot.state === "idle" &&
    snapshot.pendingMessages === 0 &&
    snapshot.activeDescendants === 0 &&
    snapshot.finalAssistantText?.trim()
      ? { lastAssistantText: truncateMiddle(snapshot.finalAssistantText.trim(), MAX_WAIT_TEXT_CHARS) }
      : {}),
  };
}

function formatWaitSnapshot(snapshot: ReturnType<typeof waitSnapshot>): string {
  const lines = [
    `state=${snapshot.state} model=${snapshot.model} effort=${snapshot.effort} contextMode=${snapshot.contextMode} turns=${String(snapshot.turns)} tools=${String(snapshot.toolCalls)} queued=${String(snapshot.pendingMessages)}`,
  ];
  if (snapshot.stats) {
    lines.push(
      `usage: tokens=${formatTokenCount(snapshot.stats.tokens.total)} cost=$${snapshot.stats.cost.toFixed(4)} compactions=${String(snapshot.compactions)}`,
    );
  }
  if (snapshot.activeDescendants > 0)
    lines.push(`waiting on ${String(snapshot.activeDescendants)} of its own subagent result(s)`);
  if (snapshot.error) lines.push(`error: ${snapshot.error}`);
  if (snapshot.lastAssistantText) lines.push(`\nFinal assistant text:\n${snapshot.lastAssistantText}`);
  return lines.join("\n");
}

export default function subagentsExtension(pi: ExtensionAPI) {
  const children = new Map<string, ManagedSubagent>();
  // One completion watcher per tool child operation. A newer operation or shutdown aborts the superseded watcher;
  // wait, interrupt and stop mark the current one consumed so its settlement is not also pushed.
  const toolWatches = new Map<string, { controller: AbortController; consumed: boolean }>();
  // In-flight wait calls per child. A settled watcher defers to them so a wait, not a push, delivers the result.
  const pendingWaits = new Map<string, Set<Promise<void>>>();
  let pendingCreates = 0;
  let shuttingDown = false;

  // Subtree idle, after pi-durable's owner edges: a nested child reports how many of its own children still owe it an
  // answer, so its parent does not take an interim "waiting on a subagent" reply as the child's result.
  let owedDescendants = 0;
  // Results already pushed into this session whose triggered turn has not started; they still owe this child's parent.
  let deliveredBeforeTurn = 0;
  // Delivered results whose message_start has fired but whose deferred release has not run yet.
  let startsPendingRelease = 0;
  // Dropped results a settlement has claimed but whose deferred release has not run yet.
  let settlesPendingRelease = 0;
  // Delivered results that no pending release has claimed.
  const unclaimedDelivered = () => deliveredBeforeTurn - startsPendingRelease - settlesPendingRelease;
  let reportedDescendants = 0;
  let statusUi: ExtensionContext["ui"] | undefined;
  const publishDescendants = () => {
    if (currentDepth() === 0) return;
    const owed = owedDescendants + deliveredBeforeTurn;
    if (owed === reportedDescendants) return;
    reportedDescendants = owed;
    try {
      statusUi?.setStatus(DESCENDANT_STATUS_KEY, owed > 0 ? String(owed) : undefined);
    } catch {
      // A closed session has no parent left to report to.
    }
  };
  /** Counts one delegated result as owed until it is consumed or delivered; the release is idempotent. */
  const trackDescendant = () => {
    owedDescendants++;
    publishDescendants();
    let released = false;
    return (delivered: boolean) => {
      if (released) return;
      released = true;
      owedDescendants--;
      if (delivered) deliveredBeforeTurn++;
      publishDescendants();
    };
  };
  // Release a delivered result only when the turn consuming that very message starts: a steering turn that runs
  // first while the result is still queued as a follow-up must not clear it.
  pi.on("message_start", (event) => {
    const message = event.message as { role?: string; customType?: string };
    if (message.role !== "custom" || message.customType !== SUBAGENT_NOTIFICATION_TYPE) return;
    if (unclaimedDelivered() <= 0) return;
    startsPendingRelease++;
    // Pi runs extension handlers before it writes the event, so clear only after it reaches the parent.
    setImmediate(() => {
      startsPendingRelease--;
      if (deliveredBeforeTurn > 0) deliveredBeforeTurn--;
      publishDescendants();
    });
  });
  // Backstop: an abort or queue reset can drop a queued result without a message_start. Pi settles only after its
  // queues drain, so anything still counted at settlement that has not started will never start a turn. Release only
  // those: a result delivered after settlement, before this deferred release runs, stays owed until its own turn. A
  // prompt deferred during settlement can settle again before this release runs, so each settlement claims only
  // results no pending release already covers.
  pi.on("agent_settled", () => {
    const dropped = unclaimedDelivered();
    if (dropped <= 0) return;
    settlesPendingRelease += dropped;
    setImmediate(() => {
      settlesPendingRelease -= dropped;
      deliveredBeforeTurn = Math.max(0, deliveredBeforeTurn - dropped);
      publishDescendants();
    });
  });

  const assertCreationActive = () => {
    if (shuttingDown) throw new Error("Session shutdown interrupted subagent creation.");
  };

  const pruneChildren = () => {
    if (children.size <= MAX_RETAINED_CHILDREN) return;
    const removable = [...children.entries()]
      .filter(([, child]) => !child.isAlive())
      .sort((left, right) => left[1].snapshot().updatedAt - right[1].snapshot().updatedAt);
    for (const [id] of removable) {
      if (children.size <= MAX_RETAINED_CHILDREN) break;
      children.delete(id);
      // Pruned children are dead, so their watcher has settled; it keeps its own record reference.
      toolWatches.delete(id);
    }
  };

  const launch = async (
    params: {
      task?: string;
      model?: string;
      effort?: ThinkingLevel;
      name?: string;
      contextMode?: "none" | "task_compacted";
      isolated?: boolean;
    },
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ) => {
    pruneChildren();
    if (!params.task?.trim()) throw new Error("Creating a subagent requires a non-empty task.");
    assertCreationActive();
    const depth = currentDepth();
    if (depth >= MAX_DEPTH) throw new Error(`Subagent depth limit (${String(MAX_DEPTH)}) reached.`);
    const childLimit = depth === 0 ? MAX_ROOT_CHILDREN : MAX_NESTED_CHILDREN;
    // Count live OS processes, including one still exiting after failure.
    // Reserve a slot before the first await so parallel create tool calls
    // cannot bypass the cap.
    const active = [...children.values()].filter((child) => child.isAlive());
    if (active.length + pendingCreates >= childLimit) {
      throw new Error(
        `This session already has ${String(childLimit)} active or starting direct children; stop one before creating another.`,
      );
    }

    pendingCreates++;
    try {
      const task = params.task.trim();
      const contextMode = params.contextMode ?? "task_compacted";
      const compacted =
        contextMode === "none" ? { summary: "", fallback: false } : await compactContextForTask(pi, ctx, task, signal);
      throwIfAborted(signal);
      assertCreationActive();
      const routingContext = truncateMiddle(compacted.summary, MAX_CLASSIFIER_CONTEXT_CHARS);
      const selection = await selectModel(pi, ctx, task, routingContext, params.model, params.effort, signal);
      throwIfAborted(signal);
      assertCreationActive();
      if (params.isolated) assertIsolatedModel(selection.model);
      // ExtensionContext exposes models as Model<any>, while the registry accepts Model<Api>.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
      const childAuth = await ctx.modelRegistry.getApiKeyAndHeaders(selection.model);
      throwIfAborted(signal);
      if (!childAuth.ok) throw new Error(`Could not resolve child model auth: ${childAuth.error}`);
      const childHeaders = stringProviderHeaders(childAuth.headers);
      const id = shortId();
      const lineage = [...currentLineage(), id];
      const name = childName(params.name, id);
      const existingSessionId = ctx.sessionManager.getSessionId();
      const parentSessionId = existingSessionId ? existingSessionId : "ephemeral";
      const sessionDir = join(getAgentDir(), "subagents", parentSessionId, id);
      await mkdir(sessionDir, { recursive: true, mode: 0o700 });
      throwIfAborted(signal);
      assertCreationActive();
      const args = [
        "--mode",
        "rpc",
        "--session-dir",
        sessionDir,
        "--name",
        name,
        "--model",
        `${selection.model.provider}/${selection.model.id}`,
        "--thinking",
        selection.effort,
        ...(params.isolated
          ? isolatedChildArgs(AUTH_BRIDGE_PATH)
          : ["--extension", SELF_EXTENSION_PATH, "--extension", AUTH_BRIDGE_PATH]),
        ctx.isProjectTrusted() ? "--approve" : "--no-approve",
      ];
      const invocation = getPiInvocation(args);
      throwIfAborted(signal);
      const child = new ManagedSubagent({
        id,
        name,
        task,
        model: `${selection.model.provider}/${selection.model.id}`,
        effort: selection.effort,
        contextMode,
        contextSummary: boundContextForModel(routingContext, task, selection.model, MAX_CLASSIFIER_CONTEXT_CHARS),
        cwd: ctx.cwd,
        command: invocation.command,
        args: invocation.args,
        env: childEnvironment(depth + 1, lineage, selection.model.provider, {
          ...(childAuth.apiKey ? { apiKey: childAuth.apiKey } : {}),
          ...(childHeaders ? { headers: childHeaders } : {}),
        }),
        ownsProcessGroup: depth === 0,
        lineage,
        classification: selection.source,
        ...(selection.rationale ? { classificationRationale: selection.rationale } : {}),
      });
      throwIfAborted(signal);
      children.set(id, child);
      // A startup RPC can be held indefinitely; cancellation must not wait for it to stop the new process.
      let started: boolean | undefined;
      let stopping: Promise<void> | undefined;
      const stopOnAbort = () => {
        stopping ??= child.stop();
      };
      signal?.addEventListener("abort", stopOnAbort, { once: true });
      try {
        throwIfAborted(signal);
        started = await child.start();
        throwIfAborted(signal);
        assertCreationActive();
      } catch (error) {
        await (stopping ?? child.stop());
        throw error;
      } finally {
        signal?.removeEventListener("abort", stopOnAbort);
      }
      return { child, contextMode, compactionFallback: compacted.fallback, started };
    } finally {
      pendingCreates--;
    }
  };

  const markConsumed = (id: string) => {
    const watch = toolWatches.get(id);
    if (watch) watch.consumed = true;
  };

  /** Registers an in-flight wait; the returned release must run once the wait has (or has not) consumed. */
  const trackWait = (id: string): (() => void) => {
    let resolveDone: (() => void) | undefined;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const waits = pendingWaits.get(id) ?? new Set<Promise<void>>();
    pendingWaits.set(id, waits);
    waits.add(done);
    return () => {
      waits.delete(done);
      if (waits.size === 0 && pendingWaits.get(id) === waits) pendingWaits.delete(id);
      resolveDone?.();
    };
  };

  /** True once the watched operation ended in an answer or failure that is still this watcher's to push. */
  const operationEnded = async (child: ManagedSubagent, current: () => boolean, signal: AbortSignal) => {
    for (;;) {
      while (current() && !(await child.waitForIdle(3_600_000, signal))) {
        /* Background task may run for hours. */
      }
      if (!current()) return false;
      await child.refresh();
      // A concurrent wait owns this settlement; let it consume the result before deciding to push.
      for (let waits = pendingWaits.get(child.id); waits?.size; waits = pendingWaits.get(child.id)) {
        await Promise.all(waits);
      }
      if (!current()) return false;
      if (child.snapshot().state === "stopped") return false;
      // Same predicate as wait: an idle child still owing a descendant result has only an interim answer.
      if (child.settled()) return true;
      // Queued or restarted work still belongs to this operation; keep watching instead of dropping it.
    }
  };

  const watchToolChild = (child: ManagedSubagent, childCtx: ExtensionContext) => {
    // One-shot runs must consume results explicitly; a racing push could enqueue another model turn.
    if (isOneShotRun(childCtx)) return;
    toolWatches.get(child.id)?.controller.abort();
    const watch = { controller: new AbortController(), consumed: false };
    toolWatches.set(child.id, watch);
    const current = () => !shuttingDown && !watch.consumed && !watch.controller.signal.aborted;
    const release = trackDescendant();
    void (async () => {
      let delivered = false;
      try {
        if (!(await operationEnded(child, current, watch.controller.signal))) return;
        watch.consumed = true;
        const snapshot = child.snapshot();
        const settled = waitSnapshot(snapshot, true);
        delivered = notifyParentSession(childCtx, pi, {
          id: child.id,
          name: child.name,
          status: snapshot.state === "idle" ? "completed" : snapshot.state,
          result: settled.lastAssistantText,
          error: settled.error,
          stats: snapshot.stats,
          lineage: snapshot.lineage,
        });
      } catch {
        /* Superseded or shut down while waiting. */
      } finally {
        release(delivered);
      }
    })();
  };

  let closeSignaling: (() => Promise<void>) | undefined;
  pi.on("session_start", async (_event, ctx) => {
    statusUi = ctx.ui;
    await closeSignaling?.();
    closeSignaling = registerSignaling(
      pi.events,
      ctx,
      async (request, childCtx, signal) => (await launch(request, childCtx, signal)).child,
      isOneShotRun(ctx) ? undefined : { pi, trackDescendant },
    );
  });

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description:
      "Create and control isolated, asynchronous child Pi sessions. Use action=create whenever the user naturally asks to create a subagent, ask a subagent to do work, or delegate work. Preserve any user-requested model and effort. Creation defaults to contextMode=task_compacted for task-specific parent conversation context; contextMode=none skips parent conversation and compaction, starting with only the supplied task. Neither mode isolates files, credentials, project instructions, settings, skills, or extensions. Creation automatically classifies model/effort when either is omitted and returns immediately with an id. Use status to spy on a direct child's transcript and usage, wait only when the current request needs its result synchronously (status metadata and bounded final assistant text only; timeout returns metadata without partial output, and can be followed by another wait), steer to interrupt its direction at the next turn boundary, follow_up to queue later work, interrupt to abort the current operation while retaining the session, and stop to terminate it. Each process can see and control only children it created; child completion results are automatically pushed to the parent session when settled, or can be inspected synchronously with status or wait.",
    promptSnippet:
      "Create, inspect, wait for, steer, queue messages for, interrupt, or stop isolated asynchronous child Pi sessions",
    promptGuidelines: [
      "Use subagent with action=create when the user asks in natural language to create, ask, launch, or delegate to a subagent; pass through any explicit model and reasoning effort.",
      "For creation without parent conversation, set contextMode=none and supply the complete task. The default task_compacted preserves task-specific context; none skips compaction but does not isolate files, credentials, project instructions, settings, skills, or extensions.",
      "Use subagent status for transcript diagnostics. Use subagent wait only when this turn must consume the result synchronously: it returns status metadata and bounded final assistant text, never the task or working transcript. A timeout returns metadata only without stopping the child; wait again as needed. Settled background subagents push their completion message into the parent conversation when not waited on. In one-shot print or JSON runs there is no later turn and exit stops every child, so always wait for each child's result before the final reply.",
    ],
    parameters: SubagentParameters,

    // This is a tagged action dispatcher; splitting it would obscure the shared ownership checks.
    // eslint-disable-next-line sonarjs/cognitive-complexity
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      statusUi = ctx.ui;
      if (params.action === "create") {
        // The ordinary tool never isolates resources; only the signaling subset does.
        const { child, contextMode, compactionFallback, started } = await launch(
          { ...params, isolated: false },
          ctx,
          signal,
        );
        // A watcher armed for a handled kickoff would see idle at once and push a completion with no answer.
        if (started) watchToolChild(child, ctx);
        const warning = compactionFallback
          ? " Targeted compaction failed open, so the child started with fresh context."
          : "";
        const created = `Created ${child.id} (${child.name}) with ${child.model} at ${child.effort} effort.${warning}`;
        // Print and JSON runs end after one reply and shutdown stops every child, so no push can ever arrive.
        const delivery = isOneShotRun(ctx)
          ? `This is a one-shot run: Pi exits after your final reply and stops every subagent, so its result is never pushed back. Call subagent wait with id ${child.id} (repeat it if it times out) before replying, or the subagent is killed and its work is lost. You can create other subagents first and wait for each.`
          : "It is running asynchronously in the background. When it finishes, its result will be automatically pushed into this conversation. You can create other subagents in parallel, continue with other tasks, or use wait only if this turn strictly requires the result.";
        return {
          content: [{ type: "text", text: `${created} ${delivery}` }],
          details: { action: "create", child: snapshotSummary(child.snapshot()), contextMode, compactionFallback },
        };
      }

      if (params.action === "list") {
        pruneChildren();
        const snapshots = [...children.values()].map((child) => snapshotSummary(child.snapshot()));
        const text = snapshots.length
          ? snapshots
              .map(
                (child) =>
                  `${child.id} ${child.state} ${child.model} ${child.effort} contextMode=${child.contextMode} — ${truncateMiddle(child.task, 500)}`,
              )
              .join("\n")
          : "No direct subagents have been created by this session.";
        return { content: [{ type: "text", text }], details: { action: "list", children: snapshots } };
      }

      if (!params.id) throw new Error(`${params.action} requires a direct child id.`);
      const child = children.get(params.id);
      if (!child)
        throw new Error(
          `Unknown direct child '${params.id}'. Use subagent list to see children owned by this session.`,
        );

      if (params.action === "status") {
        await child.refresh();
        const snapshot = child.snapshot();
        return {
          content: [{ type: "text", text: formatSnapshot(snapshot) }],
          details: { action: "status", child: snapshot },
        };
      }
      if (params.action === "wait") {
        // Register before the first await: the background watcher must see this wait before it can push.
        const release = trackWait(child.id);
        try {
          const deadline = Date.now() + (params.timeoutMs ?? 120_000);
          let settled = false;
          // Decide from the post-refresh state: a prompt accepted during the refresh is new work, not this answer.
          for (;;) {
            const idle = await child.waitForIdle(Math.max(0, deadline - Date.now()), signal);
            await child.refresh();
            // A timed-out wait never consumes: it returned no answer, so the background push stays owed.
            settled = idle && child.settled();
            if (settled || !idle || Date.now() >= deadline) break;
          }
          const snapshot = waitSnapshot(child.snapshot(), settled);
          if (settled) markConsumed(child.id);
          const heading = settled
            ? `Subagent ${params.id} settled.`
            : `Wait timed out; subagent ${params.id} is still active. Wait again for its result.`;
          return {
            content: [{ type: "text", text: `${heading}\n\n${formatWaitSnapshot(snapshot)}` }],
            details: { action: "wait", settled, child: snapshot },
          };
        } finally {
          release();
        }
      }
      if (params.action === "steer" || params.action === "follow_up") {
        if (!params.task?.trim()) throw new Error(`${params.action} requires a non-empty task/message.`);
        const accepted =
          params.action === "steer" ? await child.steer(params.task.trim()) : await child.followUp(params.task.trim());
        // A handled message started no work, so the existing watcher (if any) still owns the current operation.
        if (accepted) watchToolChild(child, ctx);
        return {
          content: [
            { type: "text", text: `${params.action === "steer" ? "Steered" : "Queued a follow-up for"} ${params.id}.` },
          ],
          details: { action: params.action, child: snapshotSummary(child.snapshot()) },
        };
      }
      if (params.action === "interrupt") {
        await child.interrupt();
        // The parent asked for the abort; the now-idle child has no answer, so do not push a "completed" turn.
        markConsumed(child.id);
        return {
          content: [
            {
              type: "text",
              text: `Interrupted ${params.id}; its isolated session remains available for steering or follow-up.`,
            },
          ],
          details: { action: "interrupt", child: snapshotSummary(child.snapshot()) },
        };
      }
      markConsumed(child.id);
      await child.stop();
      const stoppedSnapshot = snapshotSummary(child.snapshot());
      pruneChildren();
      return {
        content: [{ type: "text", text: `Stopped ${params.id}.` }],
        details: { action: "stop", child: stoppedSnapshot },
      };
    },

    renderCall(args, theme) {
      const rawTarget = args.id ? ` ${args.id}` : args.name ? ` ${args.name}` : "";
      const target = safeTerminalText(rawTarget);
      return new Text(
        `${theme.fg("toolTitle", theme.bold("subagent "))}${theme.fg("accent", args.action)}${theme.fg("muted", target)}`,
        0,
        0,
      );
    },

    renderResult(result, _options, theme) {
      const content = result.content.find((entry) => entry.type === "text");
      return new Text(
        theme.fg("toolOutput", safeTerminalText(content?.type === "text" ? content.text : "(no output)")),
        0,
        0,
      );
    },
  });

  pi.on("session_shutdown", async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const watch of toolWatches.values()) watch.controller.abort();
    toolWatches.clear();
    await closeSignaling?.();
    await Promise.allSettled([...children.values()].map((child) => child.stop()));
    children.clear();
  });
}

export const CONTEXT_MODES = ["task_compacted", "none"] as const;
export type ContextMode = (typeof CONTEXT_MODES)[number];

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export type ClassifierDecision = {
  model: string;
  effort: ThinkingLevel;
  rationale?: string;
};

export type ParsedModelRequest = {
  reference: string;
  effort?: ThinkingLevel;
};

export type ModelLike = {
  provider: string;
  id: string;
  name?: string;
  reasoning?: boolean;
  contextWindow?: number;
  cost?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null | undefined>>;
};

/** Keep both the beginning and the newest context when a utility prompt needs a hard bound. */
export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars < 80) return text.slice(0, Math.max(0, maxChars));
  const marker = `\n\n[... ${String(text.length - maxChars)} context characters omitted ...]\n\n`;
  const remaining = Math.max(0, maxChars - marker.length);
  const head = Math.floor(remaining * 0.35);
  return text.slice(0, head) + marker + text.slice(text.length - (remaining - head));
}

/** Bound for a child's final answer whenever it enters parent model context (wait or completion push). */
export const MAX_WAIT_TEXT_CHARS = 45_000;

const MAX_LINEAGE_ID_CHARS = 64;

/**
 * Parses the owner chain a parent passed to this process: child ids from the root session's direct child down to this
 * process. Malformed or oversized input yields an empty lineage rather than trusting it.
 */
export function parseLineage(raw: string | undefined, maxDepth: number): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      Array.isArray(parsed) &&
      parsed.length <= maxDepth &&
      parsed.every((id) => typeof id === "string" && /^[\w-]+$/.test(id) && id.length <= MAX_LINEAGE_ID_CHARS)
    )
      return parsed as string[];
  } catch {
    // Fall through: an unreadable lineage is treated as absent.
  }
  return [];
}

/** Process diagnostics embed the child's stderr as a JSON string; parent context keeps the summary, status keeps all. */
export function withoutStderr(error: string): string {
  return error.replace(/, stderr="(?:[^"\\]|\\.)*"/g, "");
}

export function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part): part is { type: "text"; text: string } =>
        Boolean(part) &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string",
    )
    .map((part) => part.text)
    .join("\n");
}

function firstJsonObject(text: string): string | undefined {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)?.[1];
  const candidate = fenced ?? text;
  const start = candidate.indexOf("{");
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < candidate.length; index++) {
    const char = candidate.charAt(index);
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return candidate.slice(start, index + 1);
  }
  return undefined;
}

export function parseClassifierDecision(text: string): ClassifierDecision | undefined {
  const object = firstJsonObject(text);
  if (!object) return undefined;
  try {
    const parsed = JSON.parse(object) as Record<string, unknown>;
    if (typeof parsed.model !== "string" || !parsed.model.trim()) return undefined;
    if (typeof parsed.effort !== "string" || !THINKING_LEVELS.includes(parsed.effort as ThinkingLevel))
      return undefined;
    return {
      model: parsed.model.trim(),
      effort: parsed.effort as ThinkingLevel,
      ...(typeof parsed.rationale === "string" && parsed.rationale.trim()
        ? { rationale: parsed.rationale.trim() }
        : {}),
    };
  } catch {
    return undefined;
  }
}

export function parseModelRequest(request: string): ParsedModelRequest {
  const trimmed = request.trim();
  const separator = trimmed.lastIndexOf(":");
  if (separator <= 0) return { reference: trimmed };
  const suffix = trimmed.slice(separator + 1);
  if (!THINKING_LEVELS.includes(suffix as ThinkingLevel)) return { reference: trimmed };
  return { reference: trimmed.slice(0, separator), effort: suffix as ThinkingLevel };
}

function modelRef(model: ModelLike): string {
  return `${model.provider}/${model.id}`;
}

export function findRequestedModel(
  request: string,
  models: ModelLike[],
  preferredProvider?: string,
): { model?: ModelLike; error?: string } {
  const { reference } = parseModelRequest(request);
  if (!reference) return { error: "Model request is empty." };
  const providerSeparator = reference.indexOf("/");
  if (providerSeparator > 0) {
    const provider = reference.slice(0, providerSeparator);
    const id = reference.slice(providerSeparator + 1);
    const model = models.find((candidate) => candidate.provider === provider && candidate.id === id);
    return model ? { model } : { error: `Model '${reference}' was not found.` };
  }
  const exact = models.filter((candidate) => candidate.id === reference);
  const onlyExact = exact[0];
  if (exact.length === 1 && onlyExact) return { model: onlyExact };
  const preferred = exact.find((candidate) => candidate.provider === preferredProvider);
  if (preferred) return { model: preferred };
  if (exact.length > 1) {
    return {
      error: `Model '${reference}' is ambiguous; use a provider-qualified model: ${exact.map(modelRef).join(", ")}.`,
    };
  }
  return { error: `Model '${reference}' was not found.` };
}

export function supportedThinkingLevels(model: ModelLike): ThinkingLevel[] {
  if (model.reasoning === false) return ["off"];
  // OpenAI's direct GPT-5.6 endpoint currently rejects `minimal` and `max`
  // even though Pi's generated metadata leaves minimal implicit and
  // maps max. Keep routing from selecting values the live API rejects.
  if (model.provider.toLowerCase() === "openai" && /^gpt-5\.6(?:[-.]|$)/i.test(model.id)) {
    return ["off", "low", "medium", "high", "xhigh"];
  }
  const map = model.thinkingLevelMap;
  if (!map) return ["off", "minimal", "low", "medium", "high"];
  return THINKING_LEVELS.filter((level) => {
    const mapped = map[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

export function clampThinkingLevel(requested: ThinkingLevel, model: ModelLike): ThinkingLevel {
  const supported = supportedThinkingLevels(model);
  if (supported.includes(requested)) return requested;
  const requestedIndex = THINKING_LEVELS.indexOf(requested);
  // Match Pi's clamp policy: preserve at least the requested capability by
  // searching upward first, then fall back downward only when necessary.
  for (let index = requestedIndex + 1; index < THINKING_LEVELS.length; index++) {
    const higher = THINKING_LEVELS[index];
    if (higher && supported.includes(higher)) return higher;
  }
  for (let index = requestedIndex - 1; index >= 0; index--) {
    const lower = THINKING_LEVELS[index];
    if (lower && supported.includes(lower)) return lower;
  }
  return "off";
}

function cost(value: number | undefined): string {
  return Number.isFinite(value) ? String(value) : "?";
}

export function formatModelCatalog(models: ModelLike[]): string {
  return models
    .map((model) => {
      const levels = supportedThinkingLevels(model).join("|");
      const prices = model.cost
        ? `input=$${cost(model.cost.input)}/M output=$${cost(model.cost.output)}/M`
        : "pricing=unknown";
      const context = model.contextWindow === undefined ? "?" : String(model.contextWindow);
      return `- ${model.provider}/${model.id}${model.name && model.name !== model.id ? ` (${model.name})` : ""}; effort=${levels}; context=${context}; ${prices}`;
    })
    .join("\n");
}

export function boundContextForModel(
  summary: string,
  task: string,
  model: ModelLike,
  absoluteMaxChars = 24_000,
): string {
  if (!summary.trim()) return "";
  const contextWindow = model.contextWindow ?? 128_000;
  // Use at most ~40% of the child window for inherited context, leaving room
  // for its system prompt, task, tools, and actual work. Three characters per
  // token is intentionally conservative for code-heavy context.
  const modelBound = Math.floor(contextWindow * 3 * 0.4) - task.length;
  const maxChars = Math.min(absoluteMaxChars, Math.max(0, modelBound));
  return maxChars < 256 ? "" : truncateMiddle(summary, maxChars);
}

export function excludeCurrentDelegationTurn<T extends { role?: string }>(messages: T[]): T[] {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === "user") return messages.slice(0, index);
  }
  return [...messages];
}

export function appendBoundedTail(current: string, addition: string, maxChars: number): string {
  const combined = current + addition;
  if (combined.length <= maxChars) return combined;
  return combined.slice(combined.length - maxChars);
}

function unsafeTerminalCodePoint(codePoint: number): boolean {
  if (codePoint <= 0x1f) return codePoint !== 0x09 && codePoint !== 0x0a;
  if (codePoint >= 0x7f && codePoint <= 0x9f) return true;

  const directionalFormatting =
    codePoint === 0x061c ||
    codePoint === 0x200e ||
    codePoint === 0x200f ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069);
  if (directionalFormatting) return true;

  const privateUse = (codePoint >= 0xe000 && codePoint <= 0xf8ff) || (codePoint >= 0xf0000 && codePoint <= 0x10fffd);
  const invalidScalar = codePoint >= 0xd800 && codePoint <= 0xdfff;
  const nonCharacter =
    (codePoint >= 0xfdd0 && codePoint <= 0xfdef) || (codePoint & 0xffff) === 0xfffe || (codePoint & 0xffff) === 0xffff;
  return privateUse || invalidScalar || nonCharacter;
}

/** Escape untrusted child text for terminal display without changing the model-facing result. */
export function safeTerminalText(value: string): string {
  let safe = "";
  for (const character of value.replaceAll("\r\n", "\n")) {
    const codePoint = character.codePointAt(0) ?? 0;
    safe += unsafeTerminalCodePoint(codePoint)
      ? `[U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}]`
      : character;
  }
  return safe;
}

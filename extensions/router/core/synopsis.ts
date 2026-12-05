/**
 * Bounded, deterministic session digest for the classifier. Simplified port of
 * nigel-upstart/pi-buildout `core/synopsis.ts`: recent goals and outcomes, touched files and failed
 * tools, newest first, within a byte budget. Content is untrusted data for the classifier.
 */
export type SynopsisMessage = {
  role: string;
  content?: unknown;
  stopReason?: string;
  toolName?: string;
  isError?: boolean;
};

export type Synopsis = {
  recentGoals: string[];
  recentOutcomes: string[];
  modifiedFiles: string[];
  readFiles: string[];
  failedTools: string[];
  contextPercent?: number;
};

const MAX_BYTES = 4_000;

function clean(value: string, maximum: number): string {
  const text = Array.from(value, (c) => ((c.codePointAt(0) ?? 0) < 32 ? " " : c))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > maximum ? `${text.slice(0, maximum - 1)}…` : text;
}

/** Plain text of a message's content (string or text blocks). */
export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block: unknown) => {
      const { type, text } = (block ?? {}) as { type?: unknown; text?: unknown };
      return type === "text" && typeof text === "string" ? [text] : [];
    })
    .join("\n");
}

function toolCalls(content: unknown): { name: string; path?: string }[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((block: unknown) => {
    if (typeof block !== "object" || block === null) return [];
    const call = block as { type?: unknown; name?: unknown; arguments?: unknown };
    if (call.type !== "toolCall" || typeof call.name !== "string") return [];
    const args = (call.arguments ?? {}) as { path?: unknown; file_path?: unknown };
    const path =
      typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : undefined;
    return [{ name: call.name, ...(path ? { path } : {}) }];
  });
}

function pushUnique(list: string[], value: string, limit: number): void {
  if (value && !list.includes(value) && list.length < limit) list.push(value);
}

export function hasImage(content: unknown): boolean {
  return (
    Array.isArray(content) && content.some((block: unknown) => (block as { type?: unknown } | null)?.type === "image")
  );
}

function addAssistant(synopsis: Synopsis, message: SynopsisMessage): void {
  const text = clean(messageText(message.content), 360);
  const prefix = message.stopReason ? `[${message.stopReason}] ` : "";
  if (text) pushUnique(synopsis.recentOutcomes, `${prefix}${text}`, 2);
  for (const call of toolCalls(message.content)) {
    if (!call.path) continue;
    const path = clean(call.path, 200);
    if (call.name === "edit" || call.name === "write") pushUnique(synopsis.modifiedFiles, path, 20);
    else if (call.name === "read") pushUnique(synopsis.readFiles, path, 20);
  }
}

/** Drops the oldest entries, list by list, until the synopsis fits the byte budget. */
function trimToBudget(synopsis: Synopsis): Synopsis {
  const lists = [synopsis.readFiles, synopsis.modifiedFiles, synopsis.recentOutcomes, synopsis.recentGoals];
  while (Buffer.byteLength(JSON.stringify(synopsis), "utf8") > MAX_BYTES) {
    const list = lists.find((l) => l.length > 1) ?? lists.find((l) => l.length > 0);
    if (!list) break;
    list.pop();
  }
  return synopsis;
}

/** Builds the synopsis from messages before the current request (oldest first in input). */
export function buildSynopsis(messages: readonly SynopsisMessage[], contextPercent?: number): Synopsis {
  const synopsis: Synopsis = {
    recentGoals: [],
    recentOutcomes: [],
    modifiedFiles: [],
    readFiles: [],
    failedTools: [],
    ...(contextPercent !== undefined ? { contextPercent: Math.round(contextPercent) } : {}),
  };
  for (const message of [...messages].reverse()) {
    if (message.role === "user") pushUnique(synopsis.recentGoals, clean(messageText(message.content), 360), 3);
    else if (message.role === "assistant") addAssistant(synopsis, message);
    else if (message.role === "toolResult" && message.isError && message.toolName) {
      pushUnique(synopsis.failedTools, clean(message.toolName, 80), 10);
    }
  }
  return trimToBudget(synopsis);
}

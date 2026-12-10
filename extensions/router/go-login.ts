import { StoredLogin } from "./stored-login.ts";

function literalGoKey(contents: string): string | undefined {
  const auth = JSON.parse(contents) as { "opencode-go"?: { type?: unknown; key?: unknown } } | null;
  const entry = auth?.["opencode-go"];
  if (entry?.type !== "api_key" || typeof entry.key !== "string") return;
  // Do not resolve Pi's command or template syntax, or forward malformed header values.
  if (!entry.key || entry.key.startsWith("!") || /[$\s]/u.test(entry.key)) return;
  return entry.key;
}

/** The stored OpenCode Go API key. */
export class GoLogin extends StoredLogin<string> {
  constructor(agentDir: string, onInvalidate: () => void) {
    super(agentDir, onInvalidate, literalGoKey);
  }

  get key(): string | undefined {
    return this.credential;
  }
}

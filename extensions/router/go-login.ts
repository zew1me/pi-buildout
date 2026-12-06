import { watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const AUTH_FILE = "auth.json";

function literalGoKey(contents: string): string | undefined {
  const auth = JSON.parse(contents) as { "opencode-go"?: { type?: unknown; key?: unknown } } | null;
  const entry = auth?.["opencode-go"];
  if (entry?.type !== "api_key" || typeof entry.key !== "string") return;
  // Do not resolve Pi's command or template syntax, or forward malformed header values.
  if (!entry.key || entry.key.startsWith("!") || /[$\s]/u.test(entry.key)) return;
  return entry.key;
}

/** A per-router raw login cache. Filesystem changes invalidate the key and its quota sample together. */
export class GoLogin {
  private watcher: FSWatcher | undefined;
  private generation = 0;
  private load: Promise<void> | undefined;
  private loaded = false;
  private cachedKey: string | undefined;
  private readonly agentDir: string;
  private readonly onInvalidate: () => void;

  constructor(agentDir: string, onInvalidate: () => void) {
    this.agentDir = agentDir;
    this.onInvalidate = onInvalidate;
  }

  get key(): string | undefined {
    return this.cachedKey;
  }

  async refresh(): Promise<void> {
    if (!this.watcher && !this.startWatching()) return;
    if (this.loaded) return;
    this.load ??= this.read(this.generation);
    await this.load;
  }

  reject(key: string): void {
    // Do not retry a rejected login until it is replaced or the router is restarted.
    if (key === this.cachedKey) this.cachedKey = undefined;
  }

  stop(): void {
    if (!this.watcher) return;
    const watcher = this.watcher;
    this.watcher = undefined;
    watcher.close();
    this.invalidate();
  }

  private invalidate(): void {
    this.generation++;
    this.cachedKey = undefined;
    this.loaded = false;
    this.load = undefined;
    this.onInvalidate();
  }

  private startWatching(): boolean {
    try {
      // Watch the directory, not the inode: Pi can replace auth.json atomically.
      const watcher = watch(this.agentDir, { persistent: false }, (_event, name) => {
        if (this.watcher === watcher && (name === AUTH_FILE || name === null)) this.invalidate();
      });
      watcher.on("error", () => {
        if (this.watcher === watcher) this.stop();
      });
      watcher.on("close", () => {
        if (this.watcher === watcher) {
          this.watcher = undefined;
          this.invalidate();
        }
      });
      this.watcher = watcher;
      return true;
    } catch {
      return false;
    }
  }

  private async read(generation: number): Promise<void> {
    try {
      const key = literalGoKey(await readFile(join(this.agentDir, AUTH_FILE), "utf8"));
      if (generation === this.generation) this.cachedKey = key;
    } catch {
      // No raw credential data or filesystem errors are logged.
    } finally {
      if (generation === this.generation) {
        this.loaded = true;
        this.load = undefined;
      }
    }
  }
}

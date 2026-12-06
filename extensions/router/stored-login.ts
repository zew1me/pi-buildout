import { watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const AUTH_FILE = "auth.json";

/**
 * A per-router raw login cache for one `auth.json` entry. Filesystem changes invalidate the credential and its quota
 * sample together. `extract` parses the file and returns a credential only when it is safe to forward.
 */
export class StoredLogin<Credential> {
  private watcher: FSWatcher | undefined;
  private generation = 0;
  private load: Promise<void> | undefined;
  private loaded = false;
  private cached: Credential | undefined;
  private readonly agentDir: string;
  private readonly onInvalidate: () => void;
  private readonly extract: (contents: string) => Credential | undefined;
  private readonly same: (a: Credential, b: Credential) => boolean;

  constructor(
    agentDir: string,
    onInvalidate: () => void,
    extract: (contents: string) => Credential | undefined,
    same: (a: Credential, b: Credential) => boolean = Object.is,
  ) {
    this.agentDir = agentDir;
    this.onInvalidate = onInvalidate;
    this.extract = extract;
    this.same = same;
  }

  protected get credential(): Credential | undefined {
    return this.cached;
  }

  async refresh(): Promise<void> {
    if (!this.watcher && !this.startWatching()) return;
    if (this.loaded) return;
    this.load ??= this.read(this.generation);
    await this.load;
  }

  reject(credential: Credential): void {
    // Do not retry a rejected login until it is replaced or the router is restarted.
    if (this.cached !== undefined && this.same(credential, this.cached)) this.cached = undefined;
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
    this.cached = undefined;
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
      const credential = this.extract(await readFile(join(this.agentDir, AUTH_FILE), "utf8"));
      if (generation === this.generation) this.cached = credential;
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

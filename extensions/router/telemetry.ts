import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

/** One JSONL line per routing event. Never contains prompt or response text. */
export type RouterEvent = { v: 1; ts: string; kind: "route" | "outcome" | "cooldown" | "settings" } & Record<
  string,
  unknown
>;

const WRITE_DEADLINE_MS = 250;

/**
 * Appends events to a JSONL file. A write that fails or misses its deadline reports false so the
 * caller can drop to shadow mode, as nigel-upstart/pi-buildout's telemetry store does.
 */
export class JsonlTelemetry {
  private readonly path: string;
  private ready: Promise<void> | undefined;

  constructor(path: string) {
    this.path = path;
  }

  async append(event: RouterEvent): Promise<boolean> {
    if (!this.path) return true;
    const write = async () => {
      this.ready ??= mkdir(dirname(this.path), { recursive: true }).then(
        () => undefined,
        (error: unknown) => {
          // Let a later append retry directory creation.
          this.ready = undefined;
          throw error;
        },
      );
      await this.ready;
      await appendFile(this.path, `${JSON.stringify(event)}\n`, "utf8");
      return true;
    };
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        resolve(false);
      }, WRITE_DEADLINE_MS);
    });
    try {
      return await Promise.race([write(), timeout]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}

import { randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  applyQuotaEvents,
  emptyAggregate,
  legacyQuotaEvents,
  normalizeAggregate,
  parseJournal,
  pruneAggregate,
  quotaView,
} from "./core/quota-ledger.ts";
import type { JournalMark, QuotaAggregate, QuotaEvent } from "./core/quota-ledger.ts";
import { QUOTA_WINDOW_MS } from "./core/config.ts";
import type { QuotaState } from "./core/quota.ts";

/** How long a lease holds without renewal: a fold takes milliseconds, a crash must not block others long. */
export const QUOTA_LEASE_TTL_MS = 30_000;
/** A holder commits only with at least this much lease left, so a slow fold never writes after expiry. */
const LEASE_COMMIT_MARGIN_MS = 5_000;
/** An idle aggregate is still rewritten this often, to compact and prune it. */
const AGGREGATE_MAINTENANCE_MS = 3_600_000;
/** The longest shutdown waits for an append or fold already in flight. */
const SHUTDOWN_DRAIN_MS = 1_000;
/**
 * A fully folded journal untouched this long, whose process is gone, is deleted. Past the longest quota window
 * none of its usage counts any more, so the aggregate can always be rebuilt from the journals left. Legacy usage
 * is in no journal: a rebuild recovers only what the last archived snapshot holds, if it is readable.
 */
const JOURNAL_GC_MS = QUOTA_WINDOW_MS.month + 86_400_000;

/**
 * `sent`: a write carrying the event has been issued; until then shutdown may write it instead.
 * `unmeasured`: written, but its end offset is not known yet (the stat after the write failed). It is never
 * written again; the next successful stat of the journal gives it a conservative end offset.
 */
type OwnEvent = { event: QuotaEvent; written?: JournalMark; sent?: boolean; unmeasured?: boolean };
type Lease = { token: string; text: string };

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | null)?.code;

function sameMarks(a: Record<string, JournalMark>, b: Record<string, JournalMark>): boolean {
  const names = Object.keys(a);
  return (
    names.length === Object.keys(b).length &&
    names.every((name) => a[name]?.ino === b[name]?.ino && a[name]?.offset === b[name]?.offset)
  );
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else.
    return errorCode(error) !== "ESRCH";
  }
}

/**
 * File side of the shared quota ledger (see `core/quota-ledger.ts`). Layout under `dir`:
 *
 *   journals/<pid>-<id>.jsonl  one append-only journal per Pi instance (this object)
 *   aggregate.json             folded state plus a watermark per journal
 *   aggregate.lease            held while one instance folds; others skip rather than wait
 *
 * Everything is best effort and silent. Routing reads only `view()`, which is in memory.
 */
export class QuotaStore {
  readonly dir: string;
  readonly journalName: string;
  private readonly journalsDir: string;
  private readonly journalPath: string;
  private readonly aggregatePath: string;
  private readonly leasePath: string;
  private readonly legacyPath: string | undefined;
  private readonly now: () => number;
  private own: OwnEvent[] = [];
  private aggregate: QuotaAggregate = emptyAggregate();
  private writeTail: Promise<void> = Promise.resolve();
  private refreshing: Promise<void> | undefined;
  /** Refresh requests so far, and how many the running refresh has served. */
  private requested = 0;
  private served = 0;
  /** After a failed append the file may end mid-line, so the next append starts a fresh one. */
  private torn = false;
  private loaded = false;
  /** The lease held by a fold in progress, so shutdown can release it. */
  private held: Lease | undefined;
  /** Set by `close()`: the refresh worker finishes what it is doing but starts no fold. */
  private closing = false;
  /** The newest cooldown time this instance has journaled, per key. */
  private readonly cooldownAt = new Map<string, number>();

  /** Called after each reload of the aggregate, so the caller can take a fresh `view()` without waiting. */
  private readonly onLoad: (() => void) | undefined;

  constructor(options: {
    dir: string;
    now: () => number;
    legacyPath?: string;
    instanceId?: string;
    onLoad?: () => void;
  }) {
    this.onLoad = options.onLoad;
    this.dir = options.dir;
    this.now = options.now;
    this.legacyPath = options.legacyPath;
    this.journalName = `${String(process.pid)}-${options.instanceId ?? randomUUID().slice(0, 8)}.jsonl`;
    this.journalsDir = join(this.dir, "journals");
    this.journalPath = join(this.journalsDir, this.journalName);
    this.aggregatePath = join(this.dir, "aggregate.json");
    this.leasePath = join(this.dir, "aggregate.lease");
  }

  /** The aggregate plus this instance's events it has not folded yet. */
  view(): QuotaState {
    return quotaView(
      this.aggregate,
      this.unfolded().map((entry) => entry.event),
      this.now(),
    );
  }

  /**
   * Journals local events in the background. They count in `view()` immediately. Each key's cooldown events get
   * strictly increasing times, so a hold and the clear that follows it in the same millisecond keep their order.
   */
  record(events: readonly QuotaEvent[]): void {
    if (!events.length) return;
    this.own.push(...events.map((event) => ({ event: this.ordered(event) })));
    this.writeTail = this.writeTail.then(() => this.append()).catch(() => undefined);
  }

  /**
   * Writes pending events, folds if the lease is free, and reloads the aggregate. Never throws. A call made
   * while a refresh runs gets one more run after it, since the running one may have started too early. A call
   * after `close()`, from the next session, resumes folding.
   */
  async refresh(): Promise<void> {
    this.closing = false;
    this.requested += 1;
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      try {
        while (this.served < this.requested) {
          this.served = this.requested;
          // Also retries events an earlier append failed to write.
          this.writeTail = this.writeTail.then(() => this.append()).catch(() => undefined);
          await this.writeTail;
          if (this.closing) break;
          // The first refresh reads the shared aggregate before folding, which can take longer.
          if (!this.loaded) await this.load().catch(() => undefined);
          await this.fold().catch(() => undefined);
          await this.measureUnmeasured().catch(() => undefined);
          await this.load().catch(() => undefined);
        }
      } finally {
        // In the same step as the last loop check: a request arriving after it starts a new worker instead of
        // joining one that is already done.
        this.refreshing = undefined;
      }
    })();
    return this.refreshing;
  }

  /**
   * At shutdown. Starts no fold. Waits, at most `timeoutMs`, for an append already issued and for a fold already
   * running, then journals whatever is still pending synchronously. Pi awaits shutdown handlers. If the wait
   * times out, a lease still held is released, so the fold left running cannot commit and others need not wait
   * for it to expire.
   */
  async close(timeoutMs = SHUTDOWN_DRAIN_MS): Promise<void> {
    this.closing = true;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref();
    });
    await Promise.race([Promise.all([this.writeTail, this.refreshing]), deadline]);
    clearTimeout(timer);
    if (this.held) this.releaseLease(this.held);
    this.flushSync();
  }

  /** Journals what is still pending, synchronously. Events in an append still in flight are left to it. */
  flushSync(): void {
    const pending = this.own.filter((entry) => !entry.written && !entry.sent);
    if (!pending.length) return;
    for (const entry of pending) entry.sent = true;
    try {
      mkdirSync(this.journalsDir, { recursive: true });
      const fd = openSync(this.journalPath, "a");
      try {
        // writeFileSync on a descriptor loops until every byte is written; a bare writeSync may stop short.
        writeFileSync(fd, this.lines(pending.map((entry) => entry.event)));
        this.torn = false;
        for (const entry of pending) entry.unmeasured = true;
        const { ino, size } = fstatSync(fd);
        this.measured(ino, size);
      } finally {
        closeSync(fd);
      }
    } catch {
      for (const entry of pending) {
        if (entry.unmeasured) continue;
        this.torn = true;
        entry.sent = false;
      }
    }
  }

  private ordered(event: QuotaEvent): QuotaEvent {
    if (event.t !== "cooldown") return event;
    const at = Math.max(event.at, (this.cooldownAt.get(event.key) ?? -Infinity) + 1);
    this.cooldownAt.set(event.key, at);
    return at === event.at ? event : { ...event, at };
  }

  private unfolded(): OwnEvent[] {
    const mark = this.aggregate.journals[this.journalName];
    const folded = (entry: OwnEvent): boolean =>
      entry.written !== undefined && mark?.ino === entry.written.ino && mark.offset >= entry.written.offset;
    return this.own.filter((entry) => !folded(entry));
  }

  /**
   * Gives written events without an offset this journal size. It must be taken after they were written, so it is
   * at or past their real end, never early.
   */
  private measured(ino: number, size: number, entries: readonly OwnEvent[] = this.own): void {
    for (const entry of entries) {
      if (!entry.unmeasured) continue;
      entry.written = { ino, offset: size };
      entry.unmeasured = false;
    }
  }

  /** Measures events whose stat failed when they were written, before the view is computed against a watermark. */
  private async measureUnmeasured(): Promise<void> {
    // Only these: an append that lands during the stat may end past the size it returns.
    const entries = this.own.filter((entry) => entry.unmeasured);
    if (!entries.length) return;
    const info = await stat(this.journalPath);
    this.measured(info.ino, info.size, entries);
  }

  private lines(events: readonly QuotaEvent[]): string {
    return `${this.torn ? "\n" : ""}${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
  }

  private async append(): Promise<void> {
    if (!this.own.some((entry) => !entry.written && !entry.sent)) return;
    let pending: OwnEvent[] = [];
    try {
      await mkdir(this.journalsDir, { recursive: true });
      // Opened by path each time: if the journal was collected, the append recreates it under a new inode.
      const handle = await open(this.journalPath, "a");
      try {
        // Chosen only now, with no await before the write is issued: shutdown may have written some meanwhile.
        pending = this.own.filter((entry) => !entry.written && !entry.sent);
        if (!pending.length) return;
        for (const entry of pending) entry.sent = true;
        // FileHandle.writeFile loops until every byte is written; a bare write may stop short.
        await handle.writeFile(this.lines(pending.map((entry) => entry.event)));
        // Written: whatever happens next, these events are never written again.
        this.torn = false;
        for (const entry of pending) entry.unmeasured = true;
        const { ino, size } = await handle.stat();
        this.measured(ino, size);
      } finally {
        await handle.close();
      }
    } catch {
      for (const entry of pending) {
        if (entry.unmeasured) continue;
        this.torn = true;
        entry.sent = false;
      }
    }
  }

  private async load(): Promise<void> {
    this.loaded = true;
    let text: string;
    try {
      text = await readFile(this.aggregatePath, "utf8");
    } catch (error) {
      if (errorCode(error) === "ENOENT") this.aggregate = emptyAggregate();
      return;
    }
    try {
      this.aggregate = normalizeAggregate(JSON.parse(text));
    } catch {
      this.aggregate = emptyAggregate();
    }
    // Events the aggregate now holds need not be kept.
    const unfolded = new Set(this.unfolded());
    this.own = this.own.filter((entry) => unfolded.has(entry));
    this.onLoad?.();
  }

  /** Non-blocking: if another instance holds the lease, this returns at once. */
  private async fold(): Promise<void> {
    // Shutdown may have begun while the first refresh was loading.
    if (this.closing) return;
    const lease = this.acquireLease();
    if (!lease) return;
    this.held = lease;
    const temp = `${this.aggregatePath}.${lease.token}.tmp`;
    try {
      let base: QuotaAggregate;
      try {
        base = normalizeAggregate(JSON.parse(await readFile(this.aggregatePath, "utf8")));
      } catch (error) {
        // Missing or corrupt: start over from the journals. Unreadable for another reason: leave it alone.
        if (errorCode(error) !== "ENOENT" && !(error instanceof SyntaxError)) return;
        base = emptyAggregate();
      }
      const now = this.now();
      const journals = await this.foldJournals(base, now);
      // A generation-0 base was never committed, or was missing or corrupt: it is being rebuilt from scratch.
      const legacy = await this.foldLegacy(journals.aggregate, now, lease.token, base.generation === 0);
      // Nothing new: leave the file alone, so idle instances don't keep rewriting what every other one re-reads.
      // An hourly rewrite still compacts and prunes it, so expired usage does not linger on disk.
      const idle =
        base.generation > 0 &&
        now - base.writtenAt < AGGREGATE_MAINTENANCE_MS &&
        !legacy.staged.length &&
        !journals.collectable.length &&
        sameMarks(base.journals, journals.aggregate.journals);
      if (idle) {
        this.aggregate = base;
        return;
      }
      const next = pruneAggregate({ ...legacy.aggregate, generation: base.generation + 1, writtenAt: now }, now);
      await mkdir(this.dir, { recursive: true });
      await writeFile(temp, JSON.stringify(next), "utf8");
      // Synchronous from the check to the rename: no await lets the lease lapse in between.
      if (!this.holdsLease(lease)) return;
      renameSync(temp, this.aggregatePath);
      this.aggregate = next;
      // Only after the commit. The watermark stays until a later fold finds the file gone, so a failed delete
      // never leads to reading it again from the start.
      for (const path of journals.collectable) await rm(path, { force: true }).catch(() => undefined);
      // Archived only once imported: a staged snapshot whose commit failed is imported again next fold.
      for (const path of legacy.staged)
        await rename(path, `${this.legacyPath ?? path}.migrated`).catch(() => undefined);
    } finally {
      await rm(temp, { force: true }).catch(() => undefined);
      this.releaseLease(lease);
      if (this.held === lease) this.held = undefined;
    }
  }

  /** Folds every journal past its watermark. `collectable` lists journals the committed aggregate already covers. */
  private async foldJournals(
    base: QuotaAggregate,
    now: number,
  ): Promise<{ aggregate: QuotaAggregate; collectable: string[] }> {
    let names: string[];
    try {
      names = (await readdir(this.journalsDir)).filter((name) => name.endsWith(".jsonl"));
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      names = [];
    }
    const journals: Record<string, JournalMark> = {};
    const events: QuotaEvent[] = [];
    const collectable: string[] = [];
    for (const name of names) {
      const previous = base.journals[name];
      const read = await this.readJournal(name, previous).catch(() => undefined);
      // Unreadable now: keep its watermark and try again next fold.
      const mark = read?.mark ?? previous;
      // A loop, not push(...): a journal's first fold can exceed the argument limit.
      if (read) for (const event of read.events) events.push(event);
      if (read?.collectable) collectable.push(join(this.journalsDir, name));
      if (mark) journals[name] = mark;
    }
    return { aggregate: { ...applyQuotaEvents(base, events, now), journals }, collectable };
  }

  /** Complete lines past the watermark. A new inode, or a file shorter than its watermark, is read from the start. */
  private async readJournal(
    name: string,
    previous: JournalMark | undefined,
  ): Promise<{ events: QuotaEvent[]; mark: JournalMark; collectable: boolean }> {
    const handle = await open(join(this.journalsDir, name), "r");
    try {
      const info = await handle.stat();
      const covered = previous?.ino === info.ino && previous.offset === info.size;
      const collectable = covered && this.collectable(name, info.mtimeMs);
      const start = previous?.ino === info.ino && previous.offset <= info.size ? previous.offset : 0;
      if (start >= info.size) return { events: [], mark: { ino: info.ino, offset: start }, collectable };
      const buffer = Buffer.alloc(info.size - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      const { events, end } = parseJournal(buffer.subarray(0, bytesRead), start);
      return { events, mark: { ino: info.ino, offset: end }, collectable };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  private collectable(name: string, mtimeMs: number): boolean {
    if (name === this.journalName || Date.now() - mtimeMs < JOURNAL_GC_MS) return false;
    const pid = Number(name.split("-")[0]);
    return Number.isInteger(pid) && pid > 0 && !processAlive(pid);
  }

  /**
   * Imports the single-file ledger of earlier versions. The file is first renamed to a unique staging name, so
   * the snapshot imported is exactly the one archived later, even if an older process writes a new `quota.json`
   * meanwhile; that new file is staged and imported by a later fold. An aggregate rebuilt from scratch imports
   * the archived snapshot again first: its usage was never journaled. Each snapshot archived, a corrupt one
   * included, replaces the last, so this is best effort; usage only an earlier snapshot held is not recovered.
   */
  private async foldLegacy(
    aggregate: QuotaAggregate,
    now: number,
    token: string,
    rebuild: boolean,
  ): Promise<{ aggregate: QuotaAggregate; staged: string[] }> {
    if (!this.legacyPath) return { aggregate, staged: [] };
    const legacyPath = this.legacyPath;
    let next = aggregate;
    if (rebuild && !next.legacy) {
      const archived = await readFile(`${legacyPath}.migrated`, "utf8")
        .then((text) => legacyQuotaEvents(JSON.parse(text), undefined, now))
        .catch((error: unknown) => {
          // Missing or corrupt: there is nothing to import. Unreadable for another reason: commit nothing, so a
          // later fold tries again rather than committing a rebuild without it.
          if (errorCode(error) !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
          return undefined;
        });
      if (archived) next = { ...applyQuotaEvents(next, archived.events, now), legacy: archived.progress };
    }
    await rename(legacyPath, `${legacyPath}.${token}.staging`).catch(() => undefined);
    const prefix = `${basename(legacyPath)}.`;
    let staged: string[];
    try {
      staged = (await readdir(dirname(legacyPath)))
        .filter((name) => name.startsWith(prefix) && name.endsWith(".staging"))
        .map((name) => join(dirname(legacyPath), name));
    } catch {
      return { aggregate: next, staged: [] };
    }
    const imported: string[] = [];
    for (const path of staged) {
      let value: unknown;
      try {
        value = JSON.parse(await readFile(path, "utf8"));
      } catch (error) {
        // Corrupt: archive it rather than retry forever. Unreadable: leave it staged for a later fold.
        if (error instanceof SyntaxError) imported.push(path);
        continue;
      }
      const result = legacyQuotaEvents(value, next.legacy, now);
      imported.push(path);
      if (!result) continue;
      next = { ...applyQuotaEvents(next, result.events, now), legacy: result.progress };
    }
    return { aggregate: next, staged: imported };
  }

  /**
   * Creates the lease atomically: the content is written to a temp file and hard-linked into place, so no
   * reader ever sees a half-written lease. An expired lease is stolen by renaming it aside and checking the
   * renamed file is the one judged expired; a fresh lease displaced instead is linked back into place.
   */
  private acquireLease(): Lease | undefined {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = randomUUID();
      const text = JSON.stringify({
        token,
        pid: process.pid,
        journal: this.journalName,
        expiresAt: this.now() + QUOTA_LEASE_TTL_MS,
      });
      const temp = `${this.leasePath}.${token}.tmp`;
      try {
        mkdirSync(this.dir, { recursive: true });
        writeFileSync(temp, text, { encoding: "utf8", flag: "wx" });
        linkSync(temp, this.leasePath);
        return { token, text };
      } catch (error) {
        if (errorCode(error) !== "EEXIST") return undefined;
      } finally {
        rmSync(temp, { force: true });
      }
      if (!this.stealExpiredLease()) return undefined;
    }
    return undefined;
  }

  private stealExpiredLease(): boolean {
    let seen: string;
    try {
      seen = readFileSync(this.leasePath, "utf8");
    } catch (error) {
      return errorCode(error) === "ENOENT";
    }
    if (!this.leaseExpired(seen)) return false;
    const tombstone = `${this.leasePath}.${randomUUID()}.stale`;
    try {
      renameSync(this.leasePath, tombstone);
    } catch {
      return false; // someone else took it first
    }
    try {
      if (readFileSync(tombstone, "utf8") === seen) return true;
      // A fresh lease replaced the expired one between the read and the rename. Put it back, unless yet
      // another lease has taken the path since: link fails rather than overwrite it.
      linkSync(tombstone, this.leasePath);
      return false;
    } catch {
      return false;
    } finally {
      rmSync(tombstone, { force: true });
    }
  }

  private leaseExpired(text: string): boolean {
    try {
      const expiresAt = (JSON.parse(text) as { expiresAt?: unknown }).expiresAt;
      if (typeof expiresAt === "number") return expiresAt <= this.now();
    } catch {
      // Unparseable: judged by age below.
    }
    try {
      return Date.now() - statSync(this.leasePath).mtimeMs >= QUOTA_LEASE_TTL_MS;
    } catch {
      return true;
    }
  }

  private holdsLease(lease: Lease): boolean {
    try {
      const current = readFileSync(this.leasePath, "utf8");
      const expiresAt = (JSON.parse(current) as { expiresAt?: unknown }).expiresAt;
      return (
        current === lease.text && typeof expiresAt === "number" && expiresAt - this.now() >= LEASE_COMMIT_MARGIN_MS
      );
    } catch {
      return false;
    }
  }

  private releaseLease(lease: Lease): void {
    try {
      if (readFileSync(this.leasePath, "utf8") === lease.text) rmSync(this.leasePath, { force: true });
    } catch {
      // Already gone or taken over.
    }
  }
}

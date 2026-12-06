import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { QUOTA_LEASE_TTL_MS, QuotaStore } from "./quota-store.ts";

const NOW = 10 * 86_400_000;
const now = () => NOW;

/** @param {string} id @returns {import("./core/quota-ledger.ts").QuotaEvent} */
const usage = (id) => ({ t: "usage", id, at: NOW, group: "g", key: "p/m", units: 1, tokens: 5 });

/** @param {QuotaStore} store */
const count = (store) => store.view().usage.reduce((sum, b) => sum + b.count, 0);

function setup() {
  const root = mkdtempSync(join(tmpdir(), "quota-store-"));
  const dir = join(root, "quota");
  /** @param {string} instanceId */
  const store = (instanceId) => new QuotaStore({ dir, now, legacyPath: join(root, "quota.json"), instanceId });
  const aggregate = () => JSON.parse(readFileSync(join(dir, "aggregate.json"), "utf8"));
  return { root, dir, store, aggregate };
}

describe("quota store", () => {
  it("shares usage between instances without counting anything twice", async () => {
    const { store, aggregate } = setup();
    const a = store("a");
    const b = store("b");
    a.record([usage("1")]);
    b.record([usage("2"), usage("3")]);
    assert.equal(count(a), 1); // own events count before any file work
    await a.refresh();
    await b.refresh();
    await a.refresh();
    assert.equal(count(a), 3);
    assert.equal(count(b), 3);
    assert.equal(aggregate().usage[0].count, 3);
    // Folding again finds nothing new.
    await b.refresh();
    await a.refresh();
    assert.equal(count(a), 3);
    a.record([usage("4")]);
    assert.equal(count(a), 4);
    await a.refresh();
    assert.equal(count(a), 4);
  });

  it("keeps a clear that follows a hold in the same millisecond", async () => {
    const { store } = setup();
    const a = store("a");
    const hold = { until: NOW + 60_000, streak: 1, reason: "quota" };
    a.record([{ t: "cooldown", at: NOW, key: "k", value: hold }]);
    a.record([{ t: "cooldown", at: NOW, key: "k", value: null }]);
    assert.deepEqual(a.view().cooldowns, {});
    await a.refresh();
    assert.deepEqual(a.view().cooldowns, {});
    const b = store("b");
    await b.refresh();
    assert.deepEqual(b.view().cooldowns, {});
  });

  it("rewrites an idle aggregate only for hourly maintenance", async () => {
    let clock = NOW;
    const { dir } = setup();
    const a = new QuotaStore({ dir, now: () => clock, instanceId: "a" });
    a.record([usage("1")]);
    await a.refresh();
    const generation = () => JSON.parse(readFileSync(join(dir, "aggregate.json"), "utf8")).generation;
    const first = generation();
    await a.refresh();
    assert.equal(generation(), first);
    clock += 3_600_000;
    await a.refresh();
    assert.equal(generation(), first + 1);
  });

  it("skips folding while another instance holds the lease, and never waits", async () => {
    const { dir, store } = setup();
    mkdirSync(dir, { recursive: true });
    const lease = JSON.stringify({ token: "other", expiresAt: NOW + QUOTA_LEASE_TTL_MS });
    writeFileSync(join(dir, "aggregate.lease"), lease);
    const a = store("a");
    a.record([usage("1")]);
    await a.refresh();
    assert.equal(existsSync(join(dir, "aggregate.json")), false);
    assert.equal(readFileSync(join(dir, "aggregate.lease"), "utf8"), lease);
    assert.equal(count(a), 1);
  });

  it("takes over an expired lease and releases it after folding", async () => {
    const { dir, store, aggregate } = setup();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "aggregate.lease"), JSON.stringify({ token: "dead", expiresAt: NOW - 1 }));
    const a = store("a");
    a.record([usage("1")]);
    await a.refresh();
    assert.equal(aggregate().generation, 1);
    assert.equal(count(a), 1);
    assert.deepEqual(
      readdirSync(dir).filter((f) => f.includes("lease") || f.endsWith(".tmp")),
      [],
    );
  });

  it("treats a fresh unparseable lease as busy", async () => {
    const { dir, store } = setup();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "aggregate.lease"), "");
    await store("a").refresh();
    assert.equal(existsSync(join(dir, "aggregate.json")), false);
  });

  it("counts the events after a torn line", async () => {
    const { dir, store } = setup();
    mkdirSync(join(dir, "journals"), { recursive: true });
    const lines = [JSON.stringify(usage("1")), '{"t":"usa', JSON.stringify(usage("2")), ""].join("\n");
    writeFileSync(join(dir, "journals", "1-crashed.jsonl"), lines);
    const a = store("a");
    await a.refresh();
    assert.equal(count(a), 2);
  });

  it("folds a recreated journal from its start", async () => {
    const { dir, store } = setup();
    const journal = join(dir, "journals", "1-other.jsonl");
    mkdirSync(join(dir, "journals"), { recursive: true });
    writeFileSync(journal, `${JSON.stringify(usage("1"))}\n${JSON.stringify(usage("2"))}\n`);
    const a = store("a");
    await a.refresh();
    rmSync(journal);
    writeFileSync(journal, `${JSON.stringify(usage("3"))}\n`);
    await a.refresh();
    // A new inode, or a file shorter than its watermark, is read from the start.
    assert.equal(count(a), 3);
  });

  it("keeps a dead process's journal while its usage can still count", async () => {
    const { dir, store } = setup();
    const journal = join(dir, "journals", "999999-recent.jsonl");
    mkdirSync(join(dir, "journals"), { recursive: true });
    writeFileSync(journal, `${JSON.stringify(usage("1"))}\n`);
    const old = (Date.now() - 2 * 86_400_000) / 1000;
    utimesSync(journal, old, old);
    const a = store("a");
    await a.refresh();
    await a.refresh();
    assert.ok(existsSync(journal));
  });

  it("collects fully folded journals of exited processes", async () => {
    const { dir, store, aggregate } = setup();
    const journal = join(dir, "journals", "999999-gone.jsonl");
    mkdirSync(join(dir, "journals"), { recursive: true });
    writeFileSync(journal, `${JSON.stringify(usage("1"))}\n`);
    const old = (Date.now() - 32 * 86_400_000) / 1000; // past the month window, so none of it still counts
    utimesSync(journal, old, old);
    const a = store("a");
    await a.refresh(); // folds it
    assert.ok(existsSync(journal));
    await a.refresh(); // the committed aggregate covers it, it is old, and its process is gone
    assert.equal(existsSync(journal), false);
    assert.ok(aggregate().journals["999999-gone.jsonl"]);
    await a.refresh(); // the watermark goes once the file is gone
    assert.equal(aggregate().journals["999999-gone.jsonl"], undefined);
    assert.equal(count(a), 1);
  });

  it("migrates the single-file ledger once, and picks up records older processes add", async () => {
    const { root, store } = setup();
    const legacy = {
      version: 1,
      records: [{ id: "x", at: NOW - 1, group: "g", key: "p/m", units: 1, tokens: 1 }],
      cooldowns: { "group:g": { until: NOW + 60_000, streak: 0, reason: "quota" } },
      observed: {},
    };
    writeFileSync(join(root, "quota.json"), JSON.stringify(legacy));
    const a = store("a");
    await a.refresh();
    assert.equal(count(a), 1);
    assert.ok(a.view().cooldowns["group:g"]);
    assert.equal(existsSync(join(root, "quota.json")), false);
    assert.ok(existsSync(join(root, "quota.json.migrated")));
    // An older process rewrites its whole ledger, with one new record.
    legacy.records.push({ id: "y", at: NOW, group: "g", key: "p/m", units: 1, tokens: 1 });
    writeFileSync(join(root, "quota.json"), JSON.stringify(legacy));
    await a.refresh();
    assert.equal(count(a), 2);
  });

  it("imports the archived legacy snapshot again when the aggregate is rebuilt", async () => {
    const { root, dir, store, aggregate } = setup();
    const record = { id: "x", at: NOW - 1, group: "g", key: "p/m", units: 1, tokens: 1 };
    writeFileSync(join(root, "quota.json"), JSON.stringify({ version: 1, records: [record], observed: {} }));
    const a = store("a");
    a.record([usage("1")]);
    await a.refresh();
    assert.equal(count(a), 2);
    writeFileSync(join(dir, "aggregate.json"), "{corrupt");
    await a.refresh();
    assert.equal(
      aggregate().usage.reduce((/** @type {number} */ sum, /** @type {any} */ b) => sum + b.count, 0),
      2,
    );
    // Imported once: a later fold does not read the archive again.
    await a.refresh();
    assert.equal(count(a), 2);
  });

  it("rebuilds nothing while the legacy archive cannot be read", async (t) => {
    const { root, dir, store, aggregate } = setup();
    const record = { id: "x", at: NOW - 1, group: "g", key: "p/m", units: 1, tokens: 1 };
    writeFileSync(join(root, "quota.json"), JSON.stringify({ version: 1, records: [record], observed: {} }));
    const a = store("a");
    await a.refresh();
    const archive = join(root, "quota.json.migrated");
    chmodSync(archive, 0o000);
    t.after(() => chmodSync(archive, 0o600));
    try {
      readFileSync(archive);
      t.skip("file permissions are not enforced for this user");
      return;
    } catch {
      // Reads are denied, as the test needs.
    }
    writeFileSync(join(dir, "aggregate.json"), "{corrupt");
    await a.refresh();
    assert.equal(readFileSync(join(dir, "aggregate.json"), "utf8"), "{corrupt");
    chmodSync(archive, 0o600);
    await a.refresh();
    assert.equal(aggregate().usage[0].count, 1);
  });

  it("imports exactly the legacy snapshot it archives, and retries one whose commit failed", async () => {
    const { root, dir, store } = setup();
    const legacy = {
      version: 1,
      records: [{ id: "x", at: NOW - 1, group: "g", key: "p/m", units: 1, tokens: 1 }],
      cooldowns: {},
      observed: {},
    };
    // A snapshot staged by a fold that never committed.
    writeFileSync(join(root, "quota.json.dead.staging"), JSON.stringify(legacy));
    mkdirSync(dir, { recursive: true });
    const a = store("a");
    await a.refresh();
    assert.equal(count(a), 1);
    assert.deepEqual(
      readdirSync(root).filter((f) => f.startsWith("quota.json")),
      ["quota.json.migrated"],
    );
  });

  it("leaves an unreadable aggregate alone", async () => {
    const { dir, store } = setup();
    mkdirSync(join(dir, "aggregate.json"), { recursive: true });
    const a = store("a");
    a.record([usage("1")]);
    await a.refresh();
    assert.ok(statSync(join(dir, "aggregate.json")).isDirectory());
    assert.equal(count(a), 1);
  });

  it("never writes an event twice when the stat after its write fails", async (t) => {
    const { dir, store } = setup();
    const probe = await open(join(dir, "..", "probe"), "w");
    const proto = Object.getPrototypeOf(probe);
    await probe.close();
    const original = proto.stat;
    let failures = 1;
    proto.stat = function (/** @type {any[]} */ ...args) {
      if (failures-- > 0) return Promise.reject(new Error("EIO"));
      return original.apply(this, args);
    };
    t.after(() => {
      proto.stat = original;
    });
    const a = store("a");
    a.record([usage("1")]);
    await a.refresh();
    proto.stat = original;
    await a.refresh();
    const lines = readFileSync(join(dir, "journals", a.journalName), "utf8")
      .trim()
      .split("\n");
    assert.equal(lines.length, 1);
    assert.equal(count(a), 1);
  });

  it("lets an append already in flight land at shutdown, and leaves no lease", async () => {
    const { dir, store } = setup();
    const a = store("a");
    a.record([usage("1")]); // issues an async append
    const refresh = a.refresh(); // and a refresh that waits for it
    a.record([usage("2")]);
    await a.close();
    await refresh;
    const lines = readFileSync(join(dir, "journals", a.journalName), "utf8")
      .trim()
      .split("\n");
    assert.equal(lines.length, 2);
    assert.equal(existsSync(join(dir, "aggregate.lease")), false);
  });

  it("starts no fold once shutdown begins, and folds again in the next session", async () => {
    const { dir, store, aggregate } = setup();
    const a = store("a");
    a.record([usage("1")]); // issues an async append
    const refresh = a.refresh(); // which would fold once the append lands
    await a.close();
    await refresh;
    assert.equal(existsSync(join(dir, "aggregate.json")), false);
    assert.equal(existsSync(join(dir, "aggregate.lease")), false);
    await a.refresh(); // the next session
    assert.equal(aggregate().usage[0].count, 1);
  });

  it("starts no fold when shutdown begins during the first load", async () => {
    const { dir, store, aggregate } = setup();
    const a = store("a");
    a.record([usage("1")]);
    await a.refresh();
    const generation = aggregate().generation;
    /** @type {Promise<void> | undefined} */
    let closed;
    const b = new QuotaStore({ dir, now, instanceId: "b", onLoad: () => (closed ??= b.close()) });
    b.record([usage("2")]);
    await b.refresh();
    await closed;
    assert.equal(aggregate().generation, generation);
  });

  it("releases the lease of a fold still running when the shutdown wait times out", async () => {
    const { dir, store } = setup();
    const a = store("a");
    a.record([usage("1")]);
    const refresh = a.refresh();
    const lease = join(dir, "aggregate.lease");
    while (!existsSync(lease)) await new Promise((resolve) => setImmediate(resolve));
    await a.close(0);
    assert.equal(existsSync(lease), false);
    await refresh;
    assert.equal(count(a), 1);
  });

  it("reads the shared aggregate before its first fold, and reports each load", async () => {
    const { dir, store } = setup();
    const a = store("a");
    a.record([usage("1")]);
    await a.refresh();
    let loads = 0;
    let seen = 0;
    const b = new QuotaStore({
      dir,
      now,
      instanceId: "b",
      onLoad: () => {
        loads += 1;
        seen = count(b);
      },
    });
    await b.refresh();
    assert.equal(seen, 1);
    assert.equal(loads, 2); // once before folding, once after
  });

  it("writes pending events synchronously at shutdown", () => {
    const { dir, store } = setup();
    const a = store("a");
    a.record([usage("1")]);
    a.flushSync();
    const [name] = readdirSync(join(dir, "journals"));
    assert.equal(name, a.journalName);
    assert.equal(
      readFileSync(join(dir, "journals", a.journalName), "utf8")
        .trim()
        .split("\n").length,
      1,
    );
  });

  it("counts every event exactly once when separate processes contend for the lease", async () => {
    const { dir } = setup();
    const processes = 4;
    const rounds = 25;
    const module = pathToFileURL(join(import.meta.dirname, "quota-store.ts")).href;
    // Each child records and refreshes in a loop, with real time, so leases are contended and stolen for real.
    const child = `
      import { QuotaStore } from ${JSON.stringify(module)};
      const store = new QuotaStore({ dir: process.argv[1], now: Date.now });
      for (let i = 0; i < ${String(rounds)}; i++) {
        store.record([{ t: "usage", id: process.pid + ":" + i, at: Date.now(), group: "g", key: "p/m", units: 1, tokens: 1 }]);
        if (i % 3 === 0) await store.refresh();
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 3));
      }
      await store.refresh();
      store.flushSync();
    `;
    const runs = Array.from(
      { length: processes },
      () =>
        new Promise((resolve, reject) => {
          const proc = spawn(process.execPath, ["--input-type=module", "-e", child, dir], { stdio: "inherit" });
          proc.on("error", reject);
          proc.on("exit", (code) => (code === 0 ? resolve(code) : reject(new Error(`child exited ${String(code)}`))));
        }),
    );
    await Promise.all(runs);
    const last = new QuotaStore({ dir, now: Date.now, instanceId: "final" });
    await last.refresh();
    assert.equal(count(last), processes * rounds);
    assert.equal(readdirSync(join(dir, "journals")).length, processes);
    assert.deepEqual(
      readdirSync(dir).filter((f) => f.endsWith(".tmp") || f.endsWith(".stale") || f.endsWith(".lease")),
      [],
    );
  });
});
